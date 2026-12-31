import { EventEmitter, once } from 'node:events';
import {
  createServer,
  type IncomingHttpHeaders,
  ClientRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import {
  constants as http2Constants,
  createSecureServer,
  createServer as createClearServer,
  createServer as createHTTP2Server,
} from 'node:http2';
import { Agent, request as requestHTTPS } from 'node:https';
import { connect as connectTcp, type Socket } from 'node:net';
import type { Duplex, Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { gzipSync } from 'node:zlib';
import { expect, test } from '@playwright/test';
import { WebSocketServer } from 'ws';
import { createRouterServer } from '../../router/router-server';
import { EnvelopeKind, LIMIT_DEFAULTS, RESERVATION_MILLISECONDS } from '../../envelope/constants';
import { healthOf, layerGaugesOf } from '../../health';
import { createHTTPTransportClient } from '../http-transport-client';
import { outcomeOf } from '../../router/__tests__/acting';
import { CancelError, GenericError, ProgrammerError } from '../../transport/errors';
import {
  createTestClock,
  tcpSocketsClosed,
  timersBy,
  trapUncaught,
} from '../../transport/__tests__/fixtures';
import {
  AFTER_HEADER,
  BEAD_BATCH_MEDIA_TYPE,
  BEAD_MEDIA_TYPE,
  BODY_BYTES_BUDGET,
  BODY_GRACE_PERIOD,
  BURIAL_MILLISECONDS,
  CONNECTION_TOKEN_HEADER,
  createHTTPTransportServer,
  ENVELOPE_KINDS,
  EXCHANGE_TIMEOUT,
  HEAD_DELAY_MILLISECONDS,
  INACTIVITY_TIMEOUT,
  LISTEN_HEADER,
  MAXIMUM_BODY_BYTES,
  MAXIMUM_CONNECTIONS,
  MAXIMUM_CONNECTIONS_PER_ADDRESS,
  MAXIMUM_OUTBOX_BYTES,
  MAXIMUM_WAIT,
  MAXIMUM_WAITING_EXCHANGES,
  PATHNAME,
  REFUSAL_HEADER,
  HTTP_REFUSALS,
  SEQUENCE_HEADER,
  START_DEFAULTS,
  WAIT_HEADER,
  type IHTTPTransportServerOptions,
} from '../http-transport-server';
import type {
  ITransportServerRefusal,
  TransportServerConnectionHandle,
} from '../../transport/server-types';
import { type IHeadBoundServerLike, LINGER_MILLISECONDS } from '../../transport/server-bounds';
import { createWebSocketTransportServer } from '../../websocket/websocket-transport-server';
import {
  bindError,
  drawnNonEphemeral,
  hasIPv6Loopback,
  holdIPv6Listen,
  holdIPv6Loopback,
  isFreeOn,
  LISTENING_ADDRESSES,
  LISTENING_NAMES,
  NO_LISTENING_ADDRESSES,
} from '../../net/__tests__/addresses';
import { createFakeHTTPServer } from './fake-http-server';
import { httpPolicyOf } from '../../screening/http-policy';
import { NO_HOST_FORMS } from '../../screening/__tests__/no-host-forms';
import {
  bodyOctetsOf,
  connectTestTLS,
  HEADERS_NEVER_WHOLE,
  idleEndsOverHTTP2,
  PING,
  PREFACE_AND_SETTINGS,
  rawResetOverHTTP2,
  rawSessionOverHTTP2,
  streamEndOf,
  tlsSocketOn,
} from './raw-http2';
import { createSlowRelay } from './slow-relay';
import { TLS_FIXTURE } from '../../net/__tests__/tls-fixture';
import {
  type HTTP2TestSession,
  answeredOn,
  connectHTTP2,
  BEARER,
  PAGE,
  batchOf,
  bytesOf,
  closedAfter,
  closingAnswerOf,
  connect,
  continuedOn,
  envelopeOf,
  expectIdleEnd,
  fieldsOf,
  host,
  MOST_TAKEN,
  namesOf,
  post,
  preflightAnswerOf,
  rawAnswerOf,
  rawConnectOf,
  recordOf,
  refusalOf,
  portOf,
  postHeadOf,
  rawSocketOn,
  refusalsOf,
  routedHeadOf,
  routeOfTheApplication,
  settled,
  startScripted,
  startTransport,
  statusesOf,
  takenUntilStalled,
} from './http-transport-server-fixtures';

// interfaces

/** What a raw socket read, as it came, and whether it closed. */
interface IRead {
  isClosed: boolean;
  text: string;
}

/** A `pathname`, a target's path, and what its server answers there, as every side's twin plays it. */
const PATHS_ANSWERED = [
  ['/bead path', '/bead%20path', [201, null]],
  ['a/../bead', '/bead', [201, null]],
  ['bead|path', '/bead%7Cpath', [201, null]],
  ['bead|path', '/bead|path', [404, HTTP_REFUSALS.PATH]],
  ['bead[path]', '/bead%5Bpath%5D', [201, null]],
  ['bead[path]', '/bead[path]', [404, HTTP_REFUSALS.PATH]],
  ['bead[path]', '/bead%5bpath%5d', [404, HTTP_REFUSALS.PATH]],
  ['bead%', '/bead%25', [201, null]],
  ['bead%', '/bead%', [404, HTTP_REFUSALS.PATH]],
  ['bead%', '/bead%2525', [404, HTTP_REFUSALS.PATH]],
  ['bead%zz', '/bead%zz', [404, HTTP_REFUSALS.PATH]],
  ['/bead', '/b%65ad', [404, HTTP_REFUSALS.PATH]],
  ['/bead%41path', '/bead%41path', [201, null]],
  ['/bead%41path', '/beadApath', [404, HTTP_REFUSALS.PATH]],
  ['/bead%7cpath', '/bead%7cpath', [201, null]],
  ['/bead%7cpath', '/bead%7Cpath', [404, HTTP_REFUSALS.PATH]],
  ['/a%2fb', '/a/b', [404, HTTP_REFUSALS.PATH]],
  ['/b', '/a/%2e%2e/b', [404, HTTP_REFUSALS.PATH]],
] as const;

// spec 15.40; RFC 3986 §6.2.1
test('answers at the path its pathname writes, octet for octet', async () => {
  for (const [pathname, target, answer] of PATHS_ANSWERED) {
    await using server = createHTTPTransportServer({ createServer, pathname });
    const { port } = await server.start({ address: host, findOpenPort: true });
    const response = await rawAnswerOf(
      port,
      `POST ${target} HTTP/1.1\r\nHost: localhost\r\nContent-Type: ${BEAD_MEDIA_TYPE}\r\nContent-Length: 0\r\n\r\n`
    );

    expect(response.answer, JSON.stringify({ pathname, target })).toEqual(answer);
  }
});

// spec 15.40
test('refuses as it is built a pathname whose path holds %00, naming it escaped', () => {
  for (const [pathname, escaped] of [
    ['bead\u0000path', 'bead\\u0000path'],
    ['bead%00path', 'bead%00path'],
    ['bead/%00/a/..', 'bead/%00/a/..'],
  ] as const) {
    expect(() => {
      return createHTTPTransportServer({ createServer, pathname });
    }, pathname).toThrow(
      new ProgrammerError(
        `the pathname "${escaped}" writes a path that holds %00, which no Bead server takes`
      )
    );
  }

  // * the written path is what is judged: a dot segment takes the NUL away with its segment
  expect(() => {
    return createHTTPTransportServer({ createServer, pathname: '\u0000/..' });
  }).not.toThrow();
});

// helpers

/** HTTP/2's error code of a malformed request (RFC 9113 §7). */
const PROTOCOL_ERROR = http2Constants.NGHTTP2_PROTOCOL_ERROR;
const INTERNAL_ERROR = http2Constants.NGHTTP2_INTERNAL_ERROR;

/** Whether Node's HTTP parser is llhttp 9.5.0 or later, which takes whitespace around a coding. */
const isWhitespaceAroundACodingTaken = (() => {
  const [major = 0, minor = 0] = (process.versions['llhttp'] ?? '0.0').split('.').map(Number);

  return major > 9 || (major === 9 && minor >= 5);
})();

// A CANCEL in one chunk, followed by a canary: each platform's outcome is a support matrix row.
const platformFramingOf = async ({
  coding = 'chunked',
  ending = '\r\n',
  isTaken = false,
  size = '8',
}: {
  coding?: string;
  ending?: string;
  isTaken?: boolean;
  size?: string;
} = {}): Promise<void> => {
  await using started = await startTransport();
  const { connectionHandle, connectionToken } = await connect(started.url, started.server);
  const cancel = envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 5 });
  const head = [
    'POST /bead HTTP/1.1',
    `Host: ${host}`,
    `Content-Type: ${BEAD_MEDIA_TYPE}`,
    `${CONNECTION_TOKEN_HEADER}: ${connectionToken}`,
    `Transfer-Encoding: ${coding}`,
    '',
    '',
  ].join(ending);
  const { read, socket } = await rawSocketOn(portOf(started.url));

  try {
    socket.write(
      `${head}${size}\r\n${Buffer.from(cancel).toString('latin1')}\r\n0\r\n\r\n` +
        `GET /other HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
      'latin1'
    );
    await expect
      .poll(() => {
        return read.isClosed;
      })
      .toBe(true);
    expect(statusesOf(read.text)).toEqual(isTaken ? ['204', '404'] : ['400']);
    const first = read.text.split('\r\n\r\n')[0]?.toLowerCase() ?? '';

    expect(first).not.toContain(REFUSAL_HEADER);
    expect(namesOf(started.events, 'message')).toEqual(
      isTaken ? [['message', [...cancel], connectionHandle]] : []
    );
    if (isTaken) {
      expect(read.text.toLowerCase()).toContain(`${REFUSAL_HEADER}: path-unknown`);
    } else {
      expect(first).toContain('connection: close');
    }
  } finally {
    socket.destroy();
  }
};

// definition

// what collects what this process no longer holds
const createCollector = (): (() => void) => {
  setFlagsFromString('--expose_gc');

  const collect = runInNewContext('gc') as () => void;

  setFlagsFromString('--no-expose_gc');

  return collect;
};

// a server whose route answers at once, reads a part of its body and stops
const createAbandoningServer = (): Server => {
  return createServer((request, response) => {
    response.end('taken');
    request.once('data', () => {
      request.pause();
    });
  });
};

// a request to that route, its body's last byte written once the route stopped reading
const writeAbandoned = async (socket: Socket, read: { readonly text: string }): Promise<void> => {
  socket.write(`POST /upload HTTP/1.1\r\nHost: ${host}\r\nContent-Length: 2\r\n\r\n`);
  await expect
    .poll(() => {
      return statusesOf(read.text);
    })
    .toEqual(['200']);
  socket.write('x');
  await sleep(200);
  socket.write('x');
};

test.describe('createHTTPTransportServer', () => {
  test.afterAll(async () => {
    await tcpSocketsClosed();
  });

  test('listens on the port it was asked for', async () => {
    await using server = createHTTPTransportServer({ createServer });
    const bound = await server.start({ address: host, port: 0 });

    expect(bound.address).toBe(host);
    expect(bound.port).not.toBe(0);
    const socket = connectTcp(bound.port, host);
    try {
      await once(socket, 'connect');
      expect(socket.remotePort).toBe(bound.port);
      expect(server.isOpen()).toBe(true);
    } finally {
      socket.destroy();
    }
    await server.stop();
  });

  test("listens by node:http's own server when it is given none", async () => {
    await using server = createHTTPTransportServer();
    const { port } = await server.start({ address: host, findOpenPort: true });
    const response = await post(`http://${host}:${String(port)}/bead`);

    expect([response.status, server.clients.length]).toEqual([201, 1]);
    await response.arrayBuffer();
    await server.stop();
  });

  test('serves every address it binds by one configuration', async () => {
    const ipv6 = await hasIPv6Loopback();
    await using server = createHTTPTransportServer({ createServer, pathname: '/elsewhere' });
    const { port } = await server.start({ findOpenPort: true });

    for (const address of ipv6 ? ['127.0.0.1', '::1'] : ['127.0.0.1']) {
      const authority = address.includes(':') ? `[${address}]` : address;
      const response = await post(`http://${authority}:${String(port)}/bead`, {
        headers: { host: 'localhost' },
      });

      expect(response.status).toBe(404);
      expect(response.headers.get(REFUSAL_HEADER)).toBe(HTTP_REFUSALS.PATH);
      await response.arrayBuffer();
    }
    await server.stop();
  });

  test('listens on port 80 when its start names none and on the port it names otherwise', async () => {
    for (const [options, expected] of [
      [{}, 80],
      [{ port: 8080 }, 8080],
    ] as const) {
      const fake = createFakeHTTPServer();
      await using server = createHTTPTransportServer({ createServer: fake.createServer });
      const starting = server.start({ address: host, ...options });

      fake.listen();
      await starting;
      expect(fake.servers[0]?.listened).toEqual([expected, host]);
      await server.stop();
    }
  });

  // spec 15.12
  test("answers a request an answer comes for between its body's end and its hand-on, never handing it on", async () => {
    await using started = await startTransport();
    const { server, url, events } = started;
    const { connectionHandle, connectionToken } = await connect(url, server);
    const request = envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 });
    const answer = envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1 });

    server.pause(connectionHandle);
    const coming = post(url, { body: request, connectionToken });
    await expect
      .poll(() => {
        return server.gauges().counts['waitingExchanges'];
      })
      .toBe(1);
    await server.send({ data: answer }, connectionHandle);
    const response = await coming;

    expect(response.status).toBe(200);
    expect(await bytesOf(response)).toEqual([...answer]);
    server.resume(connectionHandle);
    await sleep(50);
    expect(namesOf(events, 'message')).toEqual([]);
  });

  test('shows how the platform reads chunked with trailing space and tab', async () => {
    await platformFramingOf({ coding: 'chunked \t', isTaken: isWhitespaceAroundACodingTaken });
  });

  test('shows how the platform reads a chunk extension after whitespace', async () => {
    await platformFramingOf({ size: '8 ;name' });
  });

  test('shows how the platform reads leading zeros in a nine digit chunk size', async () => {
    for (const size of ['00000008', '000000008', '0000000008', '0000000000000000000008']) {
      await platformFramingOf({ isTaken: true, size });
    }
  });

  test('shows how the platform reads bare LF head lines', async () => {
    await platformFramingOf({ ending: '\n' });
  });

  test("refuses 431 a head past 16 KiB, its request line among it, as Node's maxHeaderSize bounds it, and takes 101 fields, over HTTP", async () => {
    await using started = await startTransport();
    const port = portOf(started.url);

    for (const head of [
      rawConnectOf(host, `X-Large: ${'x'.repeat(16_384)}\r\n`),
      `POST /${'x'.repeat(16_384)} HTTP/1.1\r\nHost: ${host}\r\n\r\n`,
    ]) {
      expect((await rawAnswerOf(port, head)).answer).toEqual([431, null]);
    }
    const fields = Array.from({ length: 101 }, (_, index) => {
      return `X-${String(index)}: x\r\n`;
    }).join('');

    expect((await rawAnswerOf(port, rawConnectOf(host, fields))).answer).toEqual([201, null]);
  });

  test('refuses an extension method on the wire 400 unmarked', async () => {
    await using started = await startTransport();

    for (const method of ['BEAD', 'get']) {
      const head = `${method} /bead HTTP/1.1\r\nHost: ${host}\r\nContent-Length: 0\r\n\r\n`;

      expect((await rawAnswerOf(portOf(started.url), head)).answer).toEqual([400, null]);
    }
    expect(started.server.clients).toEqual([]);
    expect(namesOf(started.events, 'refusal')).toEqual([]);
  });

  test('answers 400 unmarked an HTTP/2 preface where HTTP/1.1 alone is served', async () => {
    await using started = await startTransport();

    expect(
      (await rawAnswerOf(portOf(started.url), 'PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n')).answer
    ).toEqual([400, null]);
    expect(started.server.clients).toEqual([]);
  });

  // spec 15.12
  test('closes a kept-alive socket idle past headers timeout without another response', async () => {
    // * in clear, and under TLS over ALPN http/1.1 on HTTP/2's secure server, no keepAliveTimeout set
    await using clear = await startTransport({ headersTimeout: 1_000 });
    await using secure = await startSecure({ headersTimeout: 1_000 });
    const idleEndOf = async ({ read, socket }: { read: IRead; socket: Socket }) => {
      try {
        // its close is timed from its answer's first byte
        const answeredAt = once(socket, 'data').then(() => {
          return performance.now();
        });

        socket.write(rawConnectOf(host));
        await expect
          .poll(() => {
            return read.text.includes('\r\n\r\n');
          })
          .toBe(true);
        expect(read.text).toMatch(/^HTTP\/1\.1 201 /u);
        const answer = read.text;
        const polledAt = performance.now();
        const closedIn = await closedAfter(socket);
        const elapsed =
          closedIn === undefined ? undefined : polledAt - (await answeredAt) + closedIn;

        return { elapsed, isAnswerAlone: read.text === answer };
      } finally {
        socket.destroy();
      }
    };

    const clearEnd = idleEndOf(await rawSocketOn(portOf(clear.url)));
    const secureEnd = idleEndOf(await tlsSocketOn(secure.port, 'http/1.1'));
    const ends = await Promise.all([clearEnd, secureEnd]);

    for (const { elapsed, isAnswerAlone } of ends) {
      expectIdleEnd(elapsed);
      // within spec 15.12's 2 seconds past its headersTimeout, from its answer
      expect(elapsed).toBeLessThanOrEqual(1_000 + 2_000);
      expect(isAnswerAlone).toBe(true);
    }
  });

  // spec 15.12
  test("answers 408 a head begun late in a kept-alive socket's idle span that does not come whole within headers timeout", async () => {
    await using started = await startTransport({ headersTimeout: 1_000 });
    const { read, socket } = await rawSocketOn(portOf(started.url));

    try {
      socket.write(rawConnectOf(host));
      await expect
        .poll(() => {
          return read.text.includes('\r\n\r\n');
        })
        .toBe(true);
      expect(read.text).toMatch(/^HTTP\/1\.1 201 /u);
      const answer = read.text;

      await sleep(800);
      // its next head a byte each 300 ms, never whole before its bound
      const firstByteAt = performance.now();

      for (const byte of rawConnectOf(host)) {
        if (read.isClosed || read.text !== answer) {
          break;
        }

        socket.write(byte);
        await sleep(300);
      }
      await expect
        .poll(() => {
          return read.text.slice(answer.length).includes('\r\n\r\n');
        })
        .toBe(true);

      expect(performance.now() - firstByteAt).toBeLessThanOrEqual(5_000);
      expect(read.text.slice(answer.length).split('\r\n')[0]).toBe('HTTP/1.1 408 Request Timeout');
      // nothing of it handed on: the one connection is the first head's
      expect(started.server.clients).toHaveLength(1);
    } finally {
      socket.destroy();
    }
  });

  // spec 15.12
  test('answers a head begun within keep-alive timeout and whole past it, within headers timeout', async () => {
    await using started = await startTransport({ headersTimeout: 10_000, keepAliveTimeout: 1_000 });
    const { read, socket } = await rawSocketOn(portOf(started.url));

    try {
      const head = rawConnectOf(host);

      socket.write(head);
      await expect
        .poll(() => {
          return statusesOf(read.text);
        })
        .toEqual(['201']);
      socket.write(head.slice(0, 20));
      // past keepAliveTimeout, spec 15.12's 2 seconds, a platform's second and half a second more
      await sleep(4_500);
      socket.write(head.slice(20));
      await expect
        .poll(() => {
          return statusesOf(read.text);
        })
        .toEqual(['201', '201']);
    } finally {
      socket.destroy();
    }
  });

  // spec 15.12
  test('answers 408 a head begun behind the answer under way that does not come whole', async () => {
    await using started = await startTransport({ headersTimeout: 3_000, keepAliveTimeout: 1_000 });
    const drawn = await post(started.url, { headers: { [LISTEN_HEADER]: '?1' } });
    const connectionToken = drawn.headers.get(CONNECTION_TOKEN_HEADER) ?? '';
    const { read, socket } = await rawSocketOn(portOf(started.url));

    try {
      socket.write(listenOf(connectionToken, 1_000));
      await expect
        .poll(() => {
          return started.server.gauges().counts['listens'];
        })
        .toBe(1);
      socket.write(rawConnectOf(host).slice(0, 20));
      await expect
        .poll(
          () => {
            return read.isClosed;
          },
          { timeout: 8_000 }
        )
        .toBe(true);
      expect(statusesOf(read.text)).toEqual(['204', '408']);
    } finally {
      socket.destroy();
    }
  });

  // spec 15.12
  test('gives a head begun behind the answer to a request with a body its headers timeout', async () => {
    await using started = await startTransport({ headersTimeout: 8_000, keepAliveTimeout: 1_000 });
    const { connectionHandle, connectionToken } = await connect(started.url, started.server);
    const { read, socket } = await rawSocketOn(portOf(started.url));
    const asked = envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 });

    try {
      socket.write(postHeadOf(connectionToken, asked.length));
      socket.write(asked);
      await expect
        .poll(() => {
          return namesOf(started.events, 'message').length;
        })
        .toBe(1);
      socket.write(rawConnectOf(host).slice(0, 20));
      await sleep(300);
      await started.server.send(
        { data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1 }) },
        connectionHandle
      );
      await expect
        .poll(() => {
          return statusesOf(read.text);
        })
        .toEqual(['200']);
      const answered = performance.now();

      await closedAfter(socket, 12_000);
      expect(statusesOf(read.text)).toEqual(['200', '408']);
      // past its keep-alive timeout, 15.12's 2 seconds, a platform's check and a second more, where Node
      // counts its headers timeout from the head's first byte, before that answer
      expect(performance.now() - answered).toBeGreaterThan(5_000);
    } finally {
      socket.destroy();
    }
  });

  // spec 15.12, RFC 9112 §2.2: an empty line before a request line begins no head
  test('closes a kept-alive socket that sends empty lines alone, without another response', async () => {
    await using started = await startTransport({ headersTimeout: 1_000 });
    const { read, socket } = await rawSocketOn(portOf(started.url));

    try {
      socket.write(rawConnectOf(host));
      await expect
        .poll(() => {
          return statusesOf(read.text);
        })
        .toEqual(['201']);
      const answer = read.text;
      const from = performance.now();

      while (!read.isClosed && performance.now() - from < 10_000) {
        socket.write('\r\n');
        await sleep(300);
      }

      expect(read.isClosed).toBe(true);
      expect(read.text).toBe(answer);
    } finally {
      socket.destroy();
    }
  });

  // spec 15.12
  test('holds a socket silent from its open to headers timeout, whatever its keep-alive timeout', async () => {
    await using held = await startTransport({ headersTimeout: 1_000, keepAliveTimeout: 10_000 });
    await using kept = await startTransport({ headersTimeout: 10_000, keepAliveTimeout: 1_000 });
    const ended = await rawSocketOn(portOf(held.url));
    const open = await rawSocketOn(portOf(kept.url));

    try {
      const staying = closedAfter(open.socket, 4_500);

      expectIdleEnd(await closedAfter(ended.socket));
      expect(await staying).toBeUndefined();
    } finally {
      ended.socket.destroy();
      open.socket.destroy();
    }
  });

  // spec 15.12
  test("reads whole, at its address and its WebSocket's, a first head begun late in its socket's silence, within headers timeout of its first byte", async () => {
    await using started = await startTransport({ headersTimeout: 3_000 });
    const webSocket = createWebSocketTransportServer({ headersTimeout: 3_000, WebSocketServer });
    const { port: webSocketPort } = await webSocket.start({ address: host, findOpenPort: true });
    const statusOf = async (port: number, head: string): Promise<string[]> => {
      const { read, socket } = await rawSocketOn(port);

      try {
        await sleep(2_000);
        socket.write(head.slice(0, 1));
        await sleep(2_000);
        socket.write(head.slice(1));
        await expect
          .poll(() => {
            return statusesOf(read.text);
          })
          .toHaveLength(1);

        return statusesOf(read.text);
      } finally {
        socket.destroy();
      }
    };

    try {
      expect(
        await Promise.all([
          statusOf(portOf(started.url), rawConnectOf(host)),
          // no upgrade, refused once its head is whole
          statusOf(webSocketPort, `GET / HTTP/1.1\r\nHost: ${host}\r\n\r\n`),
        ])
      ).toEqual([['201'], ['426']]);
    } finally {
      await webSocket.stop();
    }
  });

  // spec 15.12: what a socket idles on is its silence, never the request answered before it
  test('keeps nothing of a request it answered while its socket idles', async () => {
    const collect = createCollector();
    const requests: WeakRef<object>[] = [];

    await using started = await startTransport({
      createServer: (listener) => {
        return createServer((request, response) => {
          requests.push(new WeakRef(request));
          listener(request, response);
        });
      },
    });
    const { read, socket } = await rawSocketOn(portOf(started.url));

    try {
      socket.write(rawConnectOf(host));
      await expect
        .poll(() => {
          return statusesOf(read.text);
        })
        .toEqual(['201']);
      await expect
        .poll(async () => {
          collect();
          await sleep(0);

          return requests.map((request) => {
            return request.deref() === undefined;
          });
        })
        .toEqual([true]);
      expect(read.isClosed).toBe(false);
    } finally {
      socket.destroy();
    }
  });

  // spec 15.12
  test("reads on, past both timeouts, a body whose route of the application's own answered at once", async () => {
    const body = { bytes: 0, isWhole: false };

    await using started = await startTransport({
      createServer: () => {
        return createServer((request, response) => {
          response.end('taken');
          request.on('data', (chunk: Buffer) => {
            body.bytes += chunk.length;
          });
          request.on('end', () => {
            body.isWhole = true;
          });
        });
      },
      headersTimeout: 1_000,
    });
    const { read, socket } = await rawSocketOn(portOf(started.url));

    try {
      socket.write(`POST /upload HTTP/1.1\r\nHost: ${host}\r\nContent-Length: 12\r\n\r\n`);

      // 6 s of it, past the 4 s that both timeouts and a check of each take
      for (let index = 0; index < 12; index += 1) {
        socket.write('x');
        await sleep(500);
      }

      await expect
        .poll(() => {
          return body;
        })
        .toEqual({ bytes: 12, isWhole: true });
      // its socket is kept from its end, and closes in its turn
      expectIdleEnd(await closedAfter(socket));
      expect(statusesOf(read.text)).toEqual(['200']);
    } finally {
      socket.destroy();
    }
  });

  // spec 15.12
  test("holds to keep-alive timeout a socket whose route of the application's own answered at once and stops reading its body, empty lines or none", async () => {
    await using started = await startTransport({
      createServer: createAbandoningServer,
      headersTimeout: 3_000,
      keepAliveTimeout: 3_000,
    });

    const [silent, spoken] = await Promise.all(
      [false, true].map(async (isSpeaking) => {
        const { read, socket } = await rawSocketOn(portOf(started.url));

        try {
          await writeAbandoned(socket, read);
          const whole = performance.now();

          if (isSpeaking) {
            await sleep(1_000);
            socket.write('\r\n');
            await sleep(3_000);
            socket.write('\r\n');
          }

          await closedAfter(socket, 12_000);
          expect(statusesOf(read.text)).toEqual(['200']);

          return performance.now() - whole;
        } finally {
          socket.destroy();
        }
      })
    );

    // Node's own time would take 8 s, from the last line where there is one
    expect(silent).toBeGreaterThan(3_000);
    expect(silent).toBeLessThan(6_500);
    expect(spoken).toBeLessThan(10_500);
  });

  // spec 15.12
  test("gives a head begun just behind a body its route of the application's own stopped reading its headers timeout", async () => {
    await using started = await startTransport({
      createServer: createAbandoningServer,
      headersTimeout: 8_000,
      keepAliveTimeout: 1_000,
    });
    const { read, socket } = await rawSocketOn(portOf(started.url));

    try {
      await writeAbandoned(socket, read);
      await sleep(50);
      socket.write('GET /next HTTP/1.1\r\n');
      // past its keep-alive timeout, a check and a second more
      await sleep(4_000);
      socket.write(`Host: ${host}\r\n\r\n`);
      await expect
        .poll(() => {
          return statusesOf(read.text);
        })
        .toEqual(['200', '200']);
    } finally {
      socket.destroy();
    }
  });

  // docs/support.md, "An idle socket's close": Node reads no further than that buffer
  test("leaves to Node's own time a socket whose route of the application's own stopped reading a body its request's buffer does not hold", async () => {
    await using started = await startTransport({
      createServer: createAbandoningServer,
      headersTimeout: 1_000,
    });
    const { read, socket } = await rawSocketOn(portOf(started.url));

    try {
      const body = 'x'.repeat(1_000_000);

      socket.write(
        `POST /upload HTTP/1.1\r\nHost: ${host}\r\nContent-Length: ${String(body.length)}\r\n\r\n${body}`
      );
      const written = performance.now();

      await closedAfter(socket, 8_000);
      const elapsed = performance.now() - written;

      expect(statusesOf(read.text)).toEqual(['200']);
      // both times and 2 s; a body found whole has 2.5 s at most
      expect(elapsed).toBeGreaterThan(3_000);
      expect(elapsed).toBeLessThan(6_000);
    } finally {
      socket.destroy();
    }
  });

  test("keeps nothing of a request whose route of the application's own stopped reading its body once its socket is upgraded", async () => {
    const collect = createCollector();
    const taken: { request?: WeakRef<object>; upgraded?: Duplex } = {};

    await using started = await startTransport({
      createServer: () => {
        const server = createAbandoningServer();

        server.once('request', (request) => {
          taken.request = new WeakRef(request);
        });

        return server.on('upgrade', (_request, socket) => {
          taken.upgraded = socket;
          socket.write(
            'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: probe\r\n\r\n'
          );
        });
      },
      headersTimeout: 1_000,
    });
    const { read, socket } = await rawSocketOn(portOf(started.url));

    try {
      await writeAbandoned(socket, read);
      socket.write(
        `GET /socket HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: probe\r\n\r\n`
      );
      await expect
        .poll(() => {
          return statusesOf(read.text);
        })
        .toEqual(['200', '101']);
      await expect
        .poll(async () => {
          collect();
          await sleep(0);

          return taken.request?.deref() === undefined;
        })
        .toBe(true);
      expect(taken.upgraded?.destroyed).toBe(false);
    } finally {
      taken.upgraded?.destroy();
      socket.destroy();
    }
  });

  // spec 15.12
  test("holds to keep-alive timeout a socket whose last answer is an Expect listener's own, empty lines or none", async () => {
    await using started = await startTransport({
      createServer: (listener) => {
        const server = createServer(listener);

        server.on('checkContinue', (request, response) => {
          response.writeContinue();
          request.resume();
          response.end('own');
        });
        server.on('checkExpectation', (request, response) => {
          request.resume();
          response.end('own');
        });

        return server;
      },
      headersTimeout: 5_000,
      keepAliveTimeout: 1_000,
    });

    // how long a socket is kept past the answer to one `Expect`, `line` written to it meanwhile
    const keptFor = async (expectation: string, line: string): Promise<number> => {
      const { read, socket } = await rawSocketOn(portOf(started.url));

      try {
        socket.write(
          `POST /own HTTP/1.1\r\nHost: ${host}\r\nExpect: ${expectation}\r\nContent-Length: 1\r\n\r\nx`
        );
        await expect
          .poll(() => {
            return statusesOf(read.text).at(-1);
          })
          .toBe('200');
        const from = performance.now();

        while (!read.isClosed && performance.now() - from < 14_000) {
          socket.write(line);
          await sleep(300);
        }

        expect(read.isClosed, expectation).toBe(true);

        return performance.now() - from;
      } finally {
        socket.destroy();
      }
    };

    const silent = ['100-continue', 'its-own'].map((expectation) => {
      return keptFor(expectation, '');
    });
    const dribbling = ['100-continue', 'its-own'].map((expectation) => {
      return keptFor(expectation, '\r\n');
    });

    // 15.12's 2 seconds past its time, where Node's own time would take 8 s
    for (const took of await Promise.all(silent)) {
      expect(took).toBeGreaterThan(900);
      expect(took).toBeLessThanOrEqual(5_000);
    }

    // an empty line's `headersTimeout` and a check more, where nothing else would end it
    for (const took of await Promise.all(dribbling)) {
      expect(took).toBeGreaterThan(900);
      expect(took).toBeLessThanOrEqual(10_000);
    }
  });

  // spec 15.12
  test("takes its policy's headersTimeout for a keepAliveTimeout neither gives", async () => {
    await using started = await startTransport({
      policy: httpPolicyOf({ headersTimeout: 1_000 }),
    });
    const { read, socket } = await rawSocketOn(portOf(started.url));

    try {
      socket.write(rawConnectOf(host));
      await expect
        .poll(() => {
          return statusesOf(read.text);
        })
        .toEqual(['201']);
      expect(await closedAfter(socket)).toBeLessThanOrEqual(5_000);
      expect(statusesOf(read.text)).toEqual(['201']);
    } finally {
      socket.destroy();
    }
  });

  // spec 15.12.4
  test("keeps its constants in step with the router's", () => {
    expect(ENVELOPE_KINDS).toEqual({
      CANCEL: EnvelopeKind.CANCEL,
      FAILURE: EnvelopeKind.FAILURE,
      REQUEST: EnvelopeKind.REQUEST,
      RESULT: EnvelopeKind.RESULT,
    });
    expect(BURIAL_MILLISECONDS).toBe(RESERVATION_MILLISECONDS);
    expect(MAXIMUM_BODY_BYTES).toBe(LIMIT_DEFAULTS.maximumEnvelopeBytes);
    expect([
      ENVELOPE_KINDS.REQUEST,
      ENVELOPE_KINDS.RESULT,
      ENVELOPE_KINDS.FAILURE,
      ENVELOPE_KINDS.CANCEL,
    ]).toEqual([0x10, 0x11, 0x12, 0x16]);
    expect(MAXIMUM_OUTBOX_BYTES).toBe(2 * LIMIT_DEFAULTS.maximumEnvelopeBytes);
    expect(BODY_BYTES_BUDGET).toBe(268_435_456);
    expect([EXCHANGE_TIMEOUT, INACTIVITY_TIMEOUT, MAXIMUM_WAIT]).toEqual([
      300_000, 300_000, 30_000,
    ]);
    expect([
      MAXIMUM_CONNECTIONS,
      MAXIMUM_CONNECTIONS_PER_ADDRESS,
      MAXIMUM_WAITING_EXCHANGES,
    ]).toEqual([10_000, 64, 64]);
    expect(PATHNAME).toBe('/bead');
    expect(START_DEFAULTS).toEqual({ address: 'localhost', findOpenPort: false, port: 80 });
  });

  // spec 9.11
  test('an HTTP server transport takes the procedures it is given', async () => {
    await using started = await startTransport({ procedures: [{ procedureId: 1, serviceId: 2 }] });
    const { server, url } = started;
    const { connectionHandle } = await connect(url, server);

    expect([
      server.takesProcedure?.(connectionHandle, { procedureId: 1, serviceId: 2 }),
      server.takesProcedure?.(connectionHandle, { procedureId: 2, serviceId: 2 }),
      server.takesProcedure?.(connectionHandle, { procedureId: 1, serviceId: 3 }),
    ]).toEqual([true, false, false]);
    // given none, it names none: its router never asks
    expect(
      createHTTPTransportServer({
        createServer: (listener) => {
          return createServer(listener);
        },
      }).takesProcedure
    ).toBeUndefined();
  });

  test('draws a connection on a connect: a token of 16 bytes, a 201, and "connection" first, showing neither', async () => {
    await using started = await startTransport();
    const { events, server, url } = started;
    const order: string[] = [];

    server.on('connection', () => {
      order.push('connection');
    });

    const { connectionHandle, connectionToken, response } = await connect(url, server);

    order.push('answered');

    expect(response.status).toBe(201);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(connectionToken).toMatch(/^[\w-]{22}$/u);
    expect(Buffer.from(connectionToken, 'base64url')).toHaveLength(16);
    expect(connectionHandle).toBe('type=HTTP;ip=127.0.0.1;ordinal=1');
    expect(events).toEqual([
      [
        'connection',
        { ordinal: 1 },
        { method: 'POST', remoteAddress: host, remotePort: expect.any(Number), url: '/bead' },
        connectionHandle,
      ],
    ]);
    expect(order).toEqual(['connection', 'answered']);
    expect(server.isTwoWay(connectionHandle)).toBe(false);
    expect(server.clients).toMatchObject([{ address: host, connectionHandle, type: 'HTTP' }]);
    expect(namesOf(events, 'message')).toEqual([]);
    expect(namesOf(events, 'close')).toEqual([]);
    expect(server.gauges().connectionHandles).toEqual(new Set([connectionHandle]));
    // the token reaches no event, and no client listed
    expect(JSON.stringify([events, server.clients])).not.toContain(connectionToken);

    const second = await connect(url, server);

    expect(second.connectionHandle).toBe('type=HTTP;ip=127.0.0.1;ordinal=2');
    expect(second.connectionToken).not.toBe(connectionToken);
  });

  test('pairs each answer with the exchange of its request, whatever the order, the head going 40 ms after the request is handed on', async () => {
    await using started = await startTransport();
    const { events, server, url } = started;
    const { connectionHandle, connectionToken } = await connect(url, server);
    const first = post(url, {
      body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }),
      connectionToken,
    });
    const second = post(url, {
      body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 3, extra: 2 }),
      connectionToken,
    });

    // both heads arrive before any answer: the router has both
    const [firstHead, secondHead] = await Promise.all([first, second]);

    expect([firstHead.status, secondHead.status]).toEqual([200, 200]);
    expect(firstHead.headers.get('content-type')).toBe(BEAD_MEDIA_TYPE);
    expect(namesOf(events, 'message')).toHaveLength(2);

    await server.send(
      { data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 3, extra: 1 }) },
      connectionHandle
    );
    await server.send(
      { data: envelopeOf(ENVELOPE_KINDS.FAILURE, { callId: 1 }) },
      connectionHandle
    );

    expect(await bytesOf(secondHead)).toEqual([
      ...envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 3, extra: 1 }),
    ]);
    expect(await bytesOf(firstHead)).toEqual([
      ...envelopeOf(ENVELOPE_KINDS.FAILURE, { callId: 1 }),
    ]);
    // an answer whose exchange ended is dropped, as one to a connection gone
    await expect(
      server.send({ data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1 }) }, connectionHandle)
    ).resolves.toBeUndefined();
  });

  test('answers an answer sent as its request is handed on in one go', async () => {
    await using started = await startTransport();
    const { server, url } = started;
    const { connectionHandle, connectionToken } = await connect(url, server);

    server.on('message', () => {
      void server.send(
        { data: envelopeOf(ENVELOPE_KINDS.FAILURE, { callId: 5 }) },
        connectionHandle
      );
    });

    const response = await post(url, {
      body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 5 }),
      connectionToken,
    });

    expect(response.headers.get('content-length')).toBe('8');
    expect(await bytesOf(response)).toEqual([...envelopeOf(ENVELOPE_KINDS.FAILURE, { callId: 5 })]);
  });

  test('hands on any other envelope, and ends its exchange 204 at once', async () => {
    await using started = await startTransport();
    const { events, server, url } = started;
    const { connectionHandle, connectionToken } = await connect(url, server);

    for (const kind of [ENVELOPE_KINDS.RESULT, 0x80]) {
      const response = await post(url, { body: envelopeOf(kind, { callId: 2 }), connectionToken });

      expect(response.status, String(kind)).toBe(204);
    }

    expect(namesOf(events, 'message')).toEqual([
      ['message', [...envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 2 })], connectionHandle],
      ['message', [...envelopeOf(0x80, { callId: 2 })], connectionHandle],
    ]);
  });

  test('hands a request on with its Authorization, whole, and any other envelope with none', async () => {
    await using started = await startTransport();
    const { server, url } = started;
    const { connectionHandle, connectionToken } = await connect(url, server);
    const taken: unknown[] = [];

    server.on('message', ({ credential, data }) => {
      const kind = (data as Uint8Array)[1];

      taken.push([kind, credential]);

      if (kind === ENVELOPE_KINDS.REQUEST) {
        void server.send(
          { credential: BEARER, data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1 }) },
          connectionHandle
        );
      }
    });

    const answered = await post(url, {
      body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }),
      connectionToken,
      headers: { authorization: BEARER },
    });
    const cancelled = await post(url, {
      body: envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 1 }),
      connectionToken,
      headers: { authorization: BEARER },
    });

    await answered.arrayBuffer();

    // an answer carries none
    expect([answered.status, answered.headers.get('authorization'), cancelled.status]).toEqual([
      200,
      null,
      204,
    ]);
    expect(taken).toEqual([
      [ENVELOPE_KINDS.REQUEST, BEARER],
      [ENVELOPE_KINDS.CANCEL, undefined],
    ]);
  });

  test('takes an Authorization as it came, an empty one carrying none', async () => {
    const { connectScripted, exchangeOf, fake, server } = await startScripted();
    const { connectionToken } = connectScripted();
    const taken: unknown[] = [];

    server.on('message', ({ credential }) => {
      taken.push(credential);
    });

    for (const [callId, authorization] of [
      [1, 'Bearer  mF_9.B5f-4.1JqM'],
      [3, 'basic QWxhZGRpbjpvcGVuIHNlc2FtZQ=='],
      [5, ''],
    ] as const) {
      fake.feed(exchangeOf(connectionToken, { authorization }).request, [
        envelopeOf(ENVELOPE_KINDS.REQUEST, { callId }),
      ]);
    }

    fake.feed(exchangeOf(connectionToken).request, [
      envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 7 }),
    ]);

    expect(taken).toEqual([
      'Bearer  mF_9.B5f-4.1JqM',
      'basic QWxhZGRpbjpvcGVuIHNlc2FtZQ==',
      undefined,
      undefined,
    ]);
    await server.stop();
  });

  test('ends the exchange a cancel names, empty, and drops a request its cancel came before', async () => {
    await using started = await startTransport();
    const { events, server, url } = started;
    const { connectionHandle, connectionToken } = await connect(url, server);
    const head = await post(url, {
      body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }),
      connectionToken,
    });
    const cancel = await post(url, {
      body: envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 1 }),
      connectionToken,
    });

    // its head gone already: a 200 that ends with no body
    expect([head.status, cancel.status]).toEqual([200, 204]);
    expect(await bytesOf(head)).toEqual([]);

    // its cancel first, then the request: buried, never handed on
    const early = await post(url, {
      body: envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 3 }),
      connectionToken,
    });
    const late = await post(url, {
      body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 3 }),
      connectionToken,
    });

    expect([early.status, late.status]).toEqual([204, 204]);
    expect(
      namesOf(events, 'message').map(([, bytes]) => {
        return (bytes as number[])[1];
      })
    ).toEqual([ENVELOPE_KINDS.REQUEST, ENVELOPE_KINDS.CANCEL, ENVELOPE_KINDS.CANCEL]);

    // the burial is spent: the call id may come again
    const again = await post(url, {
      body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 3 }),
      connectionToken,
    });

    expect(again.status).toBe(200);
    await server.send({ data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 3 }) }, connectionHandle);
    await again.arrayBuffer();
  });

  test('refuses what is not a Bead exchange with a status of its own, marked, and hands the router nothing', async () => {
    await using started = await startTransport({ origins: ['https://app.example'] });
    const { events, server, url } = started;
    const { connectionToken } = await connect(url, server);

    const refusals = [
      refusalOf(fetch(`${url}/else`, { method: 'POST' })),
      refusalOf(fetch(url, { method: 'PUT' })),
      refusalOf(post(url, { connectionToken, headers: { origin: 'https://elsewhere.example' } })),
      refusalOf(
        post(url, { connectionToken, headers: { 'content-type': 'application/octet-stream' } })
      ),
      refusalOf(post(url, { headers: { 'content-type': 'text/plain' } })),
      refusalOf(post(url, { connectionToken, headers: { 'content-encoding': 'gzip' } })),
      refusalOf(post(url, { body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }) })),
      refusalOf(post(url, { connectionToken: 'not-a-token' })),
      refusalOf(post(url, { connectionToken: 'A'.repeat(22) })),
      refusalOf(fetch(url, { method: 'DELETE' })),
      refusalOf(post(url, { body: Uint8Array.of(0xa1, 0x10), connectionToken })),
      refusalOf(
        post(url, {
          body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1, layout: 0x20 }),
          connectionToken,
        })
      ),
      refusalOf(
        post(url, { body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 2 }), connectionToken })
      ),
      refusalOf(
        post(url, { body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 0 }), connectionToken })
      ),
    ];

    expect(await Promise.all(refusals)).toEqual([
      [404, HTTP_REFUSALS.PATH],
      [405, HTTP_REFUSALS.METHOD],
      [403, HTTP_REFUSALS.ORIGIN],
      [415, HTTP_REFUSALS.TYPE],
      [415, HTTP_REFUSALS.TYPE],
      [415, HTTP_REFUSALS.TYPE],
      [400, HTTP_REFUSALS.MALFORMED],
      [400, HTTP_REFUSALS.MALFORMED],
      [404, HTTP_REFUSALS.CONNECTION_UNKNOWN],
      [400, HTTP_REFUSALS.MALFORMED],
      [400, HTTP_REFUSALS.MALFORMED],
      [400, HTTP_REFUSALS.MALFORMED],
      [400, HTTP_REFUSALS.MALFORMED],
      [400, HTTP_REFUSALS.MALFORMED],
    ]);

    const method = await fetch(url, { method: 'PUT' });

    expect(method.headers.get('allow')).toBe('GET, POST, DELETE');

    // its own origin, and one it was told of, pass
    for (const origin of [new URL(url).origin, 'https://app.example']) {
      const response = await post(url, {
        body: envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 1 }),
        connectionToken,
        headers: { origin },
      });

      expect(response.status, origin).toBe(204);
    }

    expect(namesOf(events, 'message')).toHaveLength(2);
    // the connection stays: a refusal ends its exchange alone
    expect(namesOf(events, 'close')).toEqual([]);
  });

  test("reads the Host as it came: an IDN page's own in punycode, and one of invalid punycode taken, or refused host-refused, never a 500", async () => {
    // the status and the mark of a connect from each `[Host, Origin]`, on a server given `hosts`
    const answersOf = async (
      hosts: readonly string[] | undefined,
      connects: readonly (readonly [string, string?])[]
    ) => {
      await using started = await startTransport({ hosts });
      const { port } = new URL(started.url);
      const answers: [number, string | null][] = [];

      for (const [authority, origin] of connects) {
        const socket = connectTcp(Number(port), host);
        let text = '';

        socket.on('data', (chunk: Buffer) => {
          text += chunk.toString('latin1');
        });
        await once(socket, 'connect');
        socket.write(
          `POST /bead HTTP/1.1\r\nHost: ${authority}\r\n` +
            (origin === undefined ? '' : `Origin: ${origin}\r\n`) +
            `Content-Type: ${BEAD_MEDIA_TYPE}\r\nContent-Length: 0\r\n\r\n`
        );
        await expect
          .poll(() => {
            return text.includes('\r\n\r\n');
          })
          .toBe(true);
        socket.destroy();

        answers.push([
          Number(text.split(' ')[1]),
          new RegExp(`${REFUSAL_HEADER}: (.*)\r\n`, 'iu').exec(text)?.[1] ?? null,
        ]);
      }

      return answers;
    };

    // a page on an IDN host, its Host and its Origin in punycode as a browser writes them both,
    // and a Host of punycode that decodes to none, taken where every host is; under *, no page is
    // the server's own by a host * alone takes (spec 15.12)
    const page = ['xn--bad-bma.test:8080', 'http://xn--bad-bma.test:8080'] as const;

    expect(
      await answersOf(
        ['*'],
        [page, ['xn--a', 'http://xn--a'], ['xn--a'], ['xn--a.test'], ['xn---bad-cpa.test']]
      )
    ).toEqual([
      [403, HTTP_REFUSALS.ORIGIN],
      [403, HTTP_REFUSALS.ORIGIN],
      [201, null],
      [201, null],
      [201, null],
    ]);

    // hosts name an IDN host as the field carries it, in punycode, and none past them is taken
    expect(
      await answersOf(
        ['xn--bad-bma.test'],
        [page, ['XN--BAD-BMA.test:8080'], ['xn--a.test'], ['xn---bad-cpa.test'], ['xn--a']]
      )
    ).toEqual([
      [201, null],
      [201, null],
      [403, HTTP_REFUSALS.HOST],
      [403, HTTP_REFUSALS.HOST],
      [403, HTTP_REFUSALS.HOST],
    ]);
  });

  test('refuses a request on a call id already waiting, 409', async () => {
    await using started = await startTransport();
    const { server, url } = started;
    const { connectionHandle, connectionToken } = await connect(url, server);
    const first = await post(url, {
      body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 7 }),
      connectionToken,
    });
    const again = await refusalOf(
      post(url, { body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 7 }), connectionToken })
    );

    expect([first.status, again]).toEqual([200, [409, HTTP_REFUSALS.CALL_WAITING]]);
    await server.send({ data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 7 }) }, connectionHandle);
    expect(await bytesOf(first)).toEqual([...envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 7 })]);
  });

  // spec 15.12.4
  test('bounds its connections, and those of one address; the requests one waits on, and the bytes of body under way', async () => {
    await using started = await startTransport({
      bodyBytesBudget: 32,
      maximumConnections: 2,
      maximumConnectionsPerAddress: 1,
      maximumWaitingExchanges: 1,
    });
    const { server, url } = started;
    const { connectionHandle, connectionToken } = await connect(url, server);
    const response = await post(url);

    // one address, one connection: busy, and told when to come back
    expect([response.status, response.headers.get('retry-after')]).toEqual([503, '1']);
    expect(response.headers.get(REFUSAL_HEADER)).toBe(HTTP_REFUSALS.BUSY);

    const waiting = await post(url, {
      body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }),
      connectionToken,
    });
    const crowded = await refusalOf(
      post(url, { body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 3 }), connectionToken })
    );
    // a cancel takes no place: it is never refused for the requests waiting
    const cancel = await post(url, {
      body: envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 9 }),
      connectionToken,
    });

    expect([waiting.status, crowded, cancel.status]).toEqual([200, [429, HTTP_REFUSALS.BUSY], 204]);
    await server.send({ data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1 }) }, connectionHandle);
    await waiting.arrayBuffer();

    const heavy = await refusalOf(
      post(url, {
        body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 5, extra: 32 }),
        connectionToken,
      })
    );

    expect(heavy).toEqual([503, HTTP_REFUSALS.BUSY]);
  });

  // spec 15.5.2, 15.6.13, 15.12.17
  test('hands on no envelope of a paused connection, its 204 going once handed on, and 429 busy with Retry-After past the exchanges under way', async () => {
    await using started = await startTransport({ maximumWaitingExchanges: 2 });
    const { events, server, url } = started;
    const { connectionHandle, connectionToken } = await connect(url, server);
    const settled: string[] = [];
    const sent = (label: string, body: Uint8Array) => {
      return post(url, { body, connectionToken }).then((response) => {
        settled.push(`${label} ${String(response.status)}`);

        return response;
      });
    };

    server.pause(connectionHandle);

    // * four under way, twice the requests that may wait: each read whole, and held at its gate
    const request = sent('request', envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }));
    const cancels = [9, 11, 13].map((callId) => {
      return sent(`cancel ${String(callId)}`, envelopeOf(ENVELOPE_KINDS.CANCEL, { callId }));
    });

    await expect
      .poll(() => {
        return server.gauges().counts['bodyBytes'] ?? 0;
      })
      .toBe(32);
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });

    expect([namesOf(events, 'message'), settled]).toEqual([[], []]);

    // past the exchanges under way: busy, told when to come back
    const crowded = await post(url, {
      body: envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 15 }),
      connectionToken,
    });

    expect([
      crowded.status,
      crowded.headers.get(REFUSAL_HEADER),
      crowded.headers.get('retry-after'),
    ]).toEqual([429, HTTP_REFUSALS.BUSY, '1']);

    server.resume(connectionHandle);

    // handed on in order, each non-request's 204 once it was, the request's head once it was
    expect(
      (await Promise.all(cancels)).map(({ status }) => {
        return status;
      })
    ).toEqual([204, 204, 204]);
    expect((await request).status).toBe(200);
    expect(
      namesOf(events, 'message').map(([, bytes]) => {
        return new DataView(Uint8Array.from(bytes as number[]).buffer).getUint32(4);
      })
    ).toEqual([1, 9, 11, 13]);
    expect(server.gauges().counts['bodyBytes'] ?? 0).toBe(0);
    await server.send({ data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1 }) }, connectionHandle);
    await (await request).arrayBuffer();
  });

  // spec 15.12.17
  test('tells an exchange held at the gate of a paused connection that its connection is gone as it closes', async () => {
    await using started = await startTransport();
    const { events, server, url } = started;
    const { connectionHandle, connectionToken } = await connect(url, server);

    server.pause(connectionHandle);

    const held = post(url, {
      body: envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 9 }),
      connectionToken,
    });

    await expect
      .poll(() => {
        return server.gauges().counts['bodyBytes'] ?? 0;
      })
      .toBe(8);
    await server.close(connectionHandle);

    // * what waited at its gate goes with it, its charge released, and nothing of it handed on
    expect(await refusalOf(held)).toEqual([404, HTTP_REFUSALS.CONNECTION_UNKNOWN]);
    expect([namesOf(events, 'message'), server.gauges().counts['bodyBytes'] ?? 0]).toEqual([[], 0]);
  });

  test('closes a connection on its DELETE; a request handed on learns it by its exchange cut', async () => {
    await using started = await startTransport();
    const { events, server, url } = started;
    const { connectionHandle, connectionToken } = await connect(url, server);
    const waiting = await post(url, {
      body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }),
      connectionToken,
    });
    const deleted = await fetch(url, {
      headers: { [CONNECTION_TOKEN_HEADER]: connectionToken },
      method: 'DELETE',
    });

    expect(deleted.status).toBe(204);
    // its head was out: nothing of a 404 can follow, so its body is cut, as a lost one's is
    await expect(waiting.arrayBuffer()).rejects.toThrow();
    expect(events.at(-1)).toEqual(['close', true, connectionHandle]);
    expect(server.clients).toEqual([]);
    expect(server.gauges().connectionHandles).toEqual(new Set());
    expect(JSON.stringify(events)).not.toContain(connectionToken);

    const after = await refusalOf(
      post(url, { body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 3 }), connectionToken })
    );

    expect(after).toEqual([404, HTTP_REFUSALS.CONNECTION_UNKNOWN]);
    // an answer for it goes nowhere
    await expect(
      server.send({ data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1 }) }, connectionHandle)
    ).resolves.toBeUndefined();
  });

  test('closes a connection the server closes, cutting the exchange of a request it handed on', async () => {
    await using started = await startTransport();
    const { events, server, url } = started;
    const { connectionHandle, connectionToken } = await connect(url, server);
    const waiting = await post(url, {
      body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }),
      connectionToken,
    });

    await expect(server.close(connectionHandle)).resolves.toBe(true);
    await expect(waiting.arrayBuffer()).rejects.toThrow();
    expect(namesOf(events, 'message')).toHaveLength(1);
    expect(events.at(-1)).toEqual(['close', true, connectionHandle]);
  });

  test('closes a connection the server closes as the request is handed on, cutting its exchange after its head', async () => {
    await using started = await startTransport();
    const { events, server, url } = started;
    const { connectionHandle, connectionToken } = await connect(url, server);

    server.on('message', () => {
      void server.close(connectionHandle);
    });

    const waiting = await post(url, {
      body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }),
      connectionToken,
    }).catch(() => {
      return undefined;
    });

    // the router had it, so never a refusal, which says nothing was tried: a 200 whose body is cut,
    // or, the cut overtaking its head, an exchange lost before any status, which its client counts so
    if (waiting !== undefined) {
      expect(waiting.status).toBe(200);
      expect(waiting.headers.get('content-type')).toBe(BEAD_MEDIA_TYPE);
      expect(waiting.headers.get('cache-control')).toBe('no-store');
      expect(waiting.headers.get(REFUSAL_HEADER)).toBeNull();
      await expect(waiting.arrayBuffer()).rejects.toThrow();
    }

    expect(namesOf(events, 'message')).toHaveLength(1);
    expect(events.at(-1)).toEqual(['close', true, connectionHandle]);
  });

  test('closes a connection whose exchange was lost before its answer', async () => {
    await using started = await startTransport();
    const { events, server, url } = started;
    const { connectionHandle, connectionToken } = await connect(url, server);
    const controller = new AbortController();
    const head = await post(url, {
      body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }),
      connectionToken,
      signal: controller.signal,
    });

    void head.arrayBuffer().catch(() => {});
    controller.abort();

    await expect
      .poll(() => {
        return events.at(-1);
      })
      .toEqual(['close', false, connectionHandle]);
    // nor does a connection's end show its token: no event, message, close or error
    expect(JSON.stringify([events, server.clients])).not.toContain(connectionToken);
  });

  test("sends a connection that does not listen its answers alone: anything else of the server's own rejects", async () => {
    await using started = await startTransport();
    const { server, url } = started;
    const { connectionHandle } = await connect(url, server);

    for (const kind of [EnvelopeKind.NOTIFICATION, EnvelopeKind.REQUEST, EnvelopeKind.CREDIT]) {
      await expect(
        server.send({ data: envelopeOf(kind, { callId: 2 }) }, connectionHandle),
        String(kind)
      ).rejects.toThrow('this connection does not listen');
    }

    await expect(server.send({ data: 'text' }, connectionHandle)).rejects.toBeInstanceOf(
      ProgrammerError
    );
    await expect(
      server.send({ data: new ArrayBuffer(4) }, connectionHandle)
    ).rejects.toBeInstanceOf(ProgrammerError);
  });

  test('stops with a client keeping its socket alive, each waiting exchange cut', async () => {
    await using started = await startTransport();
    const { events, server, url } = started;
    const { connectionHandle, connectionToken } = await connect(url, server);
    const waiting = await post(url, {
      body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }),
      connectionToken,
    });
    const body = waiting.arrayBuffer().then(
      () => {
        return 'whole';
      },
      () => {
        return 'cut';
      }
    );

    const { read, socket } = await rawSocketOn(portOf(url));

    try {
      socket.write(postHeadOf(connectionToken, 16));
      socket.write(Buffer.from([0xa1, 0x10]));
      await expect
        .poll(() => {
          return server.gauges().counts['bodyBytes'];
        })
        .toBe(2);

      const began = performance.now();

      await server.stop();

      expect(performance.now() - began).toBeLessThan(5_000);
      await expect
        .poll(() => {
          return read.isClosed;
        })
        .toBe(true);
    } finally {
      socket.destroy();
    }

    expect(events.at(-1)).toEqual(['close', false, connectionHandle]);
    expect(await body).toBe('cut');
    expect(server.isClosed()).toBe(true);
    expect((await server.start({ address: host, port: portOf(url) })).port).toBe(portOf(url));
  });

  test('draws a connection whose connection listener throws, the next listener told, the throw reported with it', async () => {
    const { events, fake, server } = await startScripted();
    const thrown = new Error('a connection listener that throws');
    const told: TransportServerConnectionHandle[] = [];
    const errors: unknown[][] = [];

    server.on('error', (...args) => {
      errors.push(args);
    });

    server.on('connection', () => {
      throw thrown;
    });
    server.on('connection', (...[, connectionHandle]) => {
      told.push(connectionHandle);
    });

    const { response } = fake.exchange({ headers: { 'content-type': BEAD_MEDIA_TYPE } });
    const connectionHandle = server.clients.at(-1)?.connectionHandle;

    // drawn and given out: its 201 and its token, the connection among those it holds
    expect(response.status).toBe(201);
    expect(response.headers?.[CONNECTION_TOKEN_HEADER]).toMatch(/^[\w-]{22}$/u);
    expect(connectionHandle).toBeDefined();
    expect(told).toEqual([connectionHandle]);
    expect(namesOf(events, 'error')).toEqual([['error', thrown.message, connectionHandle]]);
    expect(errors).toEqual([[thrown, connectionHandle]]);
    expect(errors[0]?.[0]).toBe(thrown);
    expect(server.gauges().counts).toMatchObject({ connections: 1, addresses: 1 });
    expect(server.gauges().connectionHandles).toEqual(new Set([connectionHandle]));
    expect(namesOf(events, 'close')).toEqual([]);
  });

  test('hands on a request whose message listener throws, its answer still written, the throw reported with its connection', async () => {
    const { connectScripted, events, exchangeOf, fake, server } = await startScripted();
    const { connectionHandle, connectionToken } = connectScripted();
    const thrown = new Error('a message listener that throws');
    const heard: TransportServerConnectionHandle[] = [];

    server.on('message', () => {
      throw thrown;
    });
    server.on('message', (_, handle) => {
      heard.push(handle);
    });

    const asking = exchangeOf(connectionToken);

    fake.feed(asking.request, [envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 })]);

    // the listener after it heard it, and its exchange still waits for its answer
    expect(heard).toEqual([connectionHandle]);
    expect(server.gauges().counts['waitingExchanges']).toBe(1);

    await server.send(
      { data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1, extra: 3 }) },
      connectionHandle
    );

    expect(asking.response.status).toBe(200);
    expect([...(asking.response.body ?? [])]).toEqual([
      ...envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1, extra: 3 }),
    ]);
    expect(namesOf(events, 'error')).toEqual([['error', thrown.message, connectionHandle]]);
    expect(server.clients).toHaveLength(1);
    expect(server.gauges().counts['waitingExchanges']).toBe(0);
    expect(namesOf(events, 'close')).toEqual([]);

    const second = exchangeOf(connectionToken);

    fake.feed(second.request, [envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 3 })]);
    expect(heard).toEqual([connectionHandle, connectionHandle]);
    expect(server.gauges().counts['waitingExchanges']).toBe(1);
    await server.send(
      { data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 3, extra: 1 }) },
      connectionHandle
    );
    expect(second.response.status).toBe(200);
    expect([...(second.response.body ?? [])]).toEqual([
      ...envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 3, extra: 1 }),
    ]);
    expect(namesOf(events, 'error')).toEqual([
      ['error', thrown.message, connectionHandle],
      ['error', thrown.message, connectionHandle],
    ]);
    expect(server.gauges().counts['waitingExchanges']).toBe(0);
    expect(server.clients).toHaveLength(1);
    expect(namesOf(events, 'close')).toEqual([]);

    let answered: Promise<void> | undefined;

    server.on('message', (_, handle) => {
      answered = server.send(
        { data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 5, extra: 3 }) },
        handle
      );
    });

    const immediate = exchangeOf(connectionToken);

    fake.feed(immediate.request, [envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 5 })]);
    await answered;
    expect(heard).toEqual([connectionHandle, connectionHandle, connectionHandle]);
    expect(immediate.response.status).toBe(200);
    expect([...(immediate.response.body ?? [])]).toEqual([
      ...envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 5, extra: 3 }),
    ]);
    expect(namesOf(events, 'error')).toEqual([
      ['error', thrown.message, connectionHandle],
      ['error', thrown.message, connectionHandle],
      ['error', thrown.message, connectionHandle],
    ]);
    expect(server.gauges().counts['waitingExchanges']).toBe(0);
    expect(server.clients).toHaveLength(1);
    expect(namesOf(events, 'close')).toEqual([]);
  });

  test('stops though a close listener throws: each connection still ends, its close told, the throw reported', async () => {
    const { connectScripted, events, server } = await startScripted();
    const first = connectScripted();
    const second = connectScripted();
    const thrown = new Error('a close listener that throws');
    const told: TransportServerConnectionHandle[] = [];
    const errors: unknown[][] = [];

    server.on('error', (...args) => {
      errors.push(args);
    });

    server.on('close', () => {
      throw thrown;
    });
    server.on('close', (_, connectionHandle) => {
      told.push(connectionHandle);
    });

    await server.stop();

    expect(told).toEqual([first.connectionHandle, second.connectionHandle]);
    expect(namesOf(events, 'error')).toEqual([
      ['error', thrown.message, first.connectionHandle],
      ['error', thrown.message, second.connectionHandle],
    ]);
    expect(server.isClosed()).toBe(true);
    expect(namesOf(events, 'close')).toEqual([
      ['close', false, first.connectionHandle],
      ['close', false, second.connectionHandle],
    ]);
    expect(server.gauges().connectionHandles).toEqual(new Set());
    expect(errors).toEqual([
      [thrown, first.connectionHandle],
      [thrown, second.connectionHandle],
    ]);
    expect(errors[0]?.[0]).toBe(thrown);
    expect(errors[1]?.[0]).toBe(thrown);
  });

  test('closes a connection idle past its timeout though a close listener throws, the throw reported', async () => {
    const clock = createTestClock();
    const { connectScripted, events, server } = await startScripted({
      clock,
      inactivityTimeout: 2_000,
    });
    const thrown = new Error('a close listener that throws');
    const errors: unknown[][] = [];

    server.on('error', (...args) => {
      errors.push(args);
    });

    try {
      const { connectionHandle } = connectScripted();

      server.on('close', () => {
        throw thrown;
      });

      clock.tick(2_000);

      expect(server.clients).toEqual([]);
      expect(namesOf(events, 'close')).toEqual([['close', false, connectionHandle]]);
      expect(namesOf(events, 'error')).toEqual([['error', thrown.message, connectionHandle]]);
      expect(errors).toEqual([[thrown, connectionHandle]]);
      expect(errors[0]?.[0]).toBe(thrown);
      expect(server.gauges().counts).toMatchObject({ connections: 0, addresses: 0 });
      expect(server.gauges().connectionHandles).toEqual(new Set());
    } finally {
      await server.stop();
    }
  });

  test('stops as it starts, its start failed and its port free once the stop settled', async () => {
    for (const how of ['stop', 'dispose'] as const) {
      const { asked, hold, release } = holdIPv6Listen();
      const server = createHTTPTransportServer({
        createServer: (listener) => {
          const instance = createServer(listener);

          hold(instance);

          return instance;
        },
      });
      const port = await drawnNonEphemeral();
      const starting = expect(server.start({ port }), how).rejects.toThrow(
        new GenericError('the transport server stopped as it started')
      );
      let isStopped = false;

      await asked;

      const stopping = (how === 'stop' ? server.stop() : server[Symbol.asyncDispose]()).then(() => {
        isStopped = true;
      });

      expect(server.isClosing(), how).toBe(true);
      await sleep(100);
      expect(isStopped, `${how}, its bind under way`).toBe(false);
      release();
      expect(await outcomeOf(stopping), how).toBe('settled');
      expect(await isFreeOn('127.0.0.1', port), `${how}, at once`).toBe(true);
      await starting;
      // * past the 2 s of spec 15.12 and Node's one-second check
      await sleep(2_500);
      expect(await isFreeOn('127.0.0.1', port), `${how}, later`).toBe(true);
    }
  });

  test('refuses a connect that comes before its start settled, busy, told when to come back, drawing nothing', async () => {
    const { asked, hold, release } = holdIPv6Listen();
    await using server = createHTTPTransportServer({
      createServer: (listener) => {
        const instance = createServer(listener);

        hold(instance);

        return instance;
      },
    });
    const port = await drawnNonEphemeral();
    const starting = server.start({ port });
    const connections: string[] = [];

    server.on('connection', (...[, connectionHandle]) => {
      connections.push(connectionHandle);
    });
    await asked;

    try {
      const { answer, fields } = await rawAnswerOf(port, rawConnectOf(host));

      expect([...answer, fields.get('retry-after')]).toEqual([503, HTTP_REFUSALS.BUSY, '1']);
      // * a connection told late would be told by now
      await sleep(2_500);
      expect([connections, server.clients, server.isConnecting()]).toEqual([[], [], true]);
      expect(server.gauges().counts['connections']).toBe(0);
    } finally {
      // ! its stop would wait for the bind held
      release();
    }

    await starting;
    expect((await rawAnswerOf(port, rawConnectOf(host))).answer).toEqual([201, null]);
  });

  test('refuses a connect that comes as it stops, busy, told when to come back, drawing nothing', async () => {
    const { connectScripted, events, fake, server } = await startScripted();
    const answers: unknown[][] = [];

    const { connectionHandle } = connectScripted();

    // the stop calls it as it closes the connection it held, its own stop under way
    server.on('close', () => {
      const { response } = fake.exchange({ headers: { 'content-type': BEAD_MEDIA_TYPE } });

      answers.push([
        response.status,
        response.headers?.[REFUSAL_HEADER],
        response.headers?.['retry-after'],
        server.gauges().counts['connections'],
      ]);

      // what a connect is comes before when it came: another type, then a body
      for (const headers of [
        { 'content-type': 'text/plain' },
        { 'content-length': '5', 'content-type': BEAD_MEDIA_TYPE },
      ]) {
        const refused = fake.exchange({ headers }).response;

        answers.push([refused.status, refused.headers?.[REFUSAL_HEADER]]);
      }
    });

    await server.stop();

    expect(answers).toEqual([
      [503, HTTP_REFUSALS.BUSY, '1', 0],
      [415, HTTP_REFUSALS.TYPE],
      [400, HTTP_REFUSALS.MALFORMED],
    ]);
    expect(
      namesOf(events, 'connection').map((event) => {
        return event.at(-1);
      })
    ).toEqual([connectionHandle]);
    expect(namesOf(events, 'close')).toEqual([['close', false, connectionHandle]]);
    expect(server.gauges().connectionHandles).toEqual(new Set());
    expect(server.isClosed()).toBe(true);
  });

  test('answers the 404 marked connection-unknown an exchange that comes as it stops, its connection not yet closed, nothing handed on', async () => {
    const { connectScripted, events, exchangeOf, fake, listenOf, server } = await startScripted({
      origins: ['https://app.example'],
    });
    const answers: unknown[][] = [];

    connectScripted();

    const second = connectScripted();

    // the stop calls it as it closes the first connection, the second still held
    server.once('close', () => {
      const isHeld = server.clients.some(({ connectionHandle }) => {
        return connectionHandle === second.connectionHandle;
      });
      const asking = exchangeOf(second.connectionToken);

      fake.feed(asking.request, [envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 })]);
      answers.push([isHeld, asking.response.status, asking.response.headers?.[REFUSAL_HEADER]]);

      // what a request is comes before when it came; what is judged of an exchange against its
      // connection comes after the lookup a stopping server answers, in spec 15.6's order
      for (const { response } of [
        exchangeOf('not-a-token'),
        exchangeOf(second.connectionToken, { origin: 'https://elsewhere.example' }),
        exchangeOf(second.connectionToken, { 'content-type': 'text/plain' }),
        fake.exchange({
          headers: {
            authorization: ['Bearer a', 'Bearer b'],
            'content-type': BEAD_MEDIA_TYPE,
            [CONNECTION_TOKEN_HEADER]: second.connectionToken,
          },
        }),
        exchangeOf(second.connectionToken, { 'content-length': String(2 ** 31) }),
        listenOf(second.connectionToken, { after: 'x' }),
      ]) {
        answers.push([response.status, response.headers?.[REFUSAL_HEADER]]);
      }
    });

    await server.stop();

    expect(answers).toEqual([
      [true, 404, HTTP_REFUSALS.CONNECTION_UNKNOWN],
      [400, HTTP_REFUSALS.MALFORMED],
      [403, HTTP_REFUSALS.ORIGIN],
      [404, HTTP_REFUSALS.CONNECTION_UNKNOWN],
      [404, HTTP_REFUSALS.CONNECTION_UNKNOWN],
      [404, HTTP_REFUSALS.CONNECTION_UNKNOWN],
      [404, HTTP_REFUSALS.CONNECTION_UNKNOWN],
    ]);
    expect(namesOf(events, 'message')).toEqual([]);
  });

  test('answers each listen it holds the marked 404 as it stops, however many', async () => {
    const { server, url } = await startTransport();
    const held: Promise<Response>[] = [];

    for (let connection = 0; connection < 32; connection += 1) {
      const response = await post(url, { headers: { [LISTEN_HEADER]: '?1' } });

      held.push(
        fetch(url, {
          headers: {
            [AFTER_HEADER]: '0',
            [CONNECTION_TOKEN_HEADER]: response.headers.get(CONNECTION_TOKEN_HEADER) ?? '',
            [WAIT_HEADER]: '20000',
          },
        })
      );
    }

    await expect
      .poll(() => {
        return server.gauges().counts['listens'];
      })
      .toBe(32);
    await server.stop();

    for (const listen of held) {
      expect(await refusalOf(listen)).toEqual([404, HTTP_REFUSALS.CONNECTION_UNKNOWN]);
    }
  });

  test('refuses options it cannot hold', () => {
    for (const [name, value] of [
      ['bodyBytesBudget', 0],
      ['exchangeTimeout', 2 ** 31],
      ['exchangeTimeout', 0.5],
      ['inactivityTimeout', 0],
      ['inactivityTimeout', -2],
      ['maximumWait', 0.5],
      ['maximumBodyBytes', 1.5],
      ['maximumBodyBytes', 0],
      ['maximumBodyBytes', 2 ** 53],
      ['maximumConnections', -1],
      ['maximumConnectionsPerAddress', 0],
      ['maximumOutboxBytes', 0],
      ['maximumWait', Infinity],
      ['maximumWaitingExchanges', -2_147_483_648],
      ['maximumWaitingExchanges', Number.NaN],
    ] as const) {
      expect(
        () => {
          return createHTTPTransportServer({
            createServer: (listener) => {
              return createServer(listener);
            },
            [name]: value,
          });
        },
        `${name} ${String(value)}`
      ).toThrow(ProgrammerError);
    }

    for (const timers of [
      { exchangeTimeout: Infinity, inactivityTimeout: Infinity },
      { exchangeTimeout: 1, inactivityTimeout: 1, maximumWait: 1 },
    ]) {
      expect(() => {
        return createHTTPTransportServer({
          createServer: (listener) => {
            return createServer(listener);
          },
          ...timers,
        });
      }).not.toThrow();
    }

    expect(EXCHANGE_TIMEOUT).toBe(300_000);
  });

  // spec 15.12
  test('refuses as it is built a hosts entry with a port, and an origins entry that is * or null', () => {
    const built = (options: Partial<IHTTPTransportServerOptions>) => {
      return () => {
        return createHTTPTransportServer({
          createServer: (listener) => {
            return createServer(listener);
          },
          ...options,
        });
      };
    };

    expect(built({ hosts: ['bead.test:8080'] })).toThrow(ProgrammerError);
    expect(built({ hosts: ['bead.test', 'bead.test:8080'] })).toThrow(ProgrammerError);
    expect(built({ hosts: ['bead.test', '*'] })).toThrow(ProgrammerError);
    expect(built({ origins: ['*'] })).toThrow(ProgrammerError);
    expect(built({ origins: ['https://bead.test/'] })).toThrow(ProgrammerError);
    expect(built({ hosts: ['*'], origins: ['https://bead.test', 'null'] })).toThrow(
      ProgrammerError
    );
    expect(built({ hosts: ['*'], origins: ['https://bead.test'] })).not.toThrow();
  });
});

test.describe('createHTTPTransportServer, over HTTP/2', () => {
  test("draws a connection, pairs an answer, takes a same-origin browser's exchange by its authority, and closes on a stream reset", async () => {
    const server = createHTTPTransportServer({
      createServer: (listener) => {
        return createHTTP2Server((request, response) => {
          listener(request, response);
        });
      },
    });
    const { port } = await server.start({ address: host, findOpenPort: true });
    const events = recordOf(server);
    const session = connectHTTP2(`http://${host}:${String(port)}`);
    const exchange = (headers: Record<string, string>, body?: Uint8Array) => {
      const stream = session.request({
        ':method': 'POST',
        ':path': '/bead',
        'content-type': BEAD_MEDIA_TYPE,
        ...headers,
      });
      const head = new Promise<Record<string, unknown>>((resolve) => {
        stream.once('response', resolve);
      });
      const chunks: Buffer[] = [];

      stream.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });

      const whole = new Promise<number[]>((resolve) => {
        stream.once('end', () => {
          resolve(Array.from(Buffer.concat(chunks)));
        });
      });

      stream.on('error', () => {});
      stream.end(body);

      return { head, stream, whole };
    };

    try {
      const drawing = exchange({ origin: `http://${host}:${String(port)}` });
      const drew = await drawing.head;
      const connectionToken = String(drew[CONNECTION_TOKEN_HEADER]);
      const connectionHandle = server.clients[0]
        ?.connectionHandle as TransportServerConnectionHandle;

      expect(drew[':status']).toBe(201);

      const asking = exchange(
        { [CONNECTION_TOKEN_HEADER]: connectionToken },
        envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 })
      );

      expect((await asking.head)[':status']).toBe(200);
      await server.send(
        { data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1 }) },
        connectionHandle
      );
      expect(await asking.whole).toEqual([...envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1 })]);

      // a request waiting, its stream reset by its client: lost, and its connection with it
      const waiting = exchange(
        { [CONNECTION_TOKEN_HEADER]: connectionToken },
        envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 3 })
      );

      await waiting.head;
      waiting.stream.close();

      await expect
        .poll(() => {
          return events.at(-1);
        })
        .toEqual(['close', false, connectionHandle]);
      // an answer after it goes nowhere, and never hangs
      await expect(
        server.send({ data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 3 }) }, connectionHandle)
      ).resolves.toBeUndefined();
    } finally {
      session.close();
      await server.stop();
    }
  });
});

/** A listen on the connection of `connectionToken`, from its start, held `wait` milliseconds. */
const listenOf = (connectionToken: string, wait: number): string => {
  return (
    `GET /bead HTTP/1.1\r\nHost: ${host}\r\n${CONNECTION_TOKEN_HEADER}: ${connectionToken}\r\n` +
    `${AFTER_HEADER}: 0\r\n${WAIT_HEADER}: ${String(wait)}\r\n\r\n`
  );
};

// the requests pipelined behind a held listen, in one write: past one read of Node's, so that its
// socket's read stops and resumes
const PIPELINED = 6_000;

/**
 * Writes a listen held a second on `socket`, then {@link PIPELINED} requests behind it in one write,
 * and checks each is answered in its turn once the listen ends, then one more on the same socket.
 */
const pipelinedBehindListen = async ({
  connectionToken,
  read,
  socket,
}: {
  connectionToken: string;
  read: { isClosed: boolean; text: string };
  socket: Socket;
}): Promise<void> => {
  const other = `GET /other HTTP/1.1\r\nHost: ${host}\r\n\r\n`;

  socket.write(`${listenOf(connectionToken, 1_000)}${other.repeat(PIPELINED)}`, 'latin1');
  expect(await answeredOn(read, PIPELINED + 1)).toHaveLength(PIPELINED + 1);

  // the socket kept: one more answered on it
  socket.write(other, 'latin1');
  expect(await answeredOn(read, PIPELINED + 2)).toHaveLength(PIPELINED + 2);

  expect(statusesOf(read.text)).toEqual([
    '204',
    ...Array.from({ length: PIPELINED + 1 }, () => {
      return '404';
    }),
  ]);
  expect(read.isClosed).toBe(false);
  socket.destroy();
};

/** A `POST` over HTTP/1.1 and TLS, trusting the fixture's certificate alone: its status, head and body. */
const postHTTPS = (
  port: number,
  { body, headers }: { body?: Uint8Array; headers: Record<string, string> }
) => {
  return new Promise<{ body: number[]; headers: IncomingHttpHeaders; status: number | undefined }>(
    (resolve, reject) => {
      const request = requestHTTPS(
        {
          ca: TLS_FIXTURE.cert,
          headers: { 'content-type': BEAD_MEDIA_TYPE, ...headers },
          host,
          method: 'POST',
          path: '/bead',
          port,
        },
        (response) => {
          const chunks: Buffer[] = [];

          response.on('data', (chunk: Buffer) => {
            chunks.push(chunk);
          });
          response.on('end', () => {
            resolve({
              body: Array.from(Buffer.concat(chunks)),
              headers: response.headers,
              status: response.statusCode,
            });
          });
        }
      );

      request.on('error', reject);
      request.end(body);
    }
  );
};

/**
 * How the server ends a `POST` over HTTP/2 of `headers`: its status and its `bead-refusal`, or the
 * code its stream was reset with, nothing written.
 */
const answerOverHTTP2 = (session: HTTP2TestSession, headers: Record<string, string | string[]>) => {
  return new Promise<[number | undefined, unknown] | number>((resolve) => {
    const stream = session.request({
      ':method': 'POST',
      ':path': '/bead',
      'content-type': BEAD_MEDIA_TYPE,
      ...headers,
    });
    let head: [number | undefined, unknown] | undefined;

    stream.once('response', (response) => {
      head = [response[':status'], response[REFUSAL_HEADER]];
    });
    stream.on('data', () => {});
    stream.on('error', () => {});
    stream.once('close', () => {
      resolve(head ?? stream.rstCode);
    });
    stream.end();
  });
};

/** The code the server reset a `POST` over HTTP/2 of `headers` with; none when it answered it. */
const resetOf = async (session: HTTP2TestSession, headers: Record<string, string>) => {
  const answer = await answerOverHTTP2(session, headers);

  return typeof answer === 'number' ? answer : undefined;
};

/**
 * How the server meets a `POST` over HTTP/2 of `headers` whose body never comes, its HEADERS alone
 * with no END_STREAM: its status and its `bead-refusal`, or the code its stream was reset with.
 */
const openAnswerOverHTTP2 = (session: HTTP2TestSession, headers: Record<string, string>) => {
  return new Promise<[number | undefined, unknown] | number>((resolve) => {
    const stream = session.request(
      { ':method': 'POST', ':path': '/bead', 'content-type': BEAD_MEDIA_TYPE, ...headers },
      { endStream: false }
    );

    stream.once('response', (response) => {
      resolve([response[':status'], response[REFUSAL_HEADER]]);
      stream.close();
    });
    stream.on('data', () => {});
    stream.on('error', () => {});
    stream.once('close', () => {
      resolve(stream.rstCode);
    });
  });
};

/** A connection drawn over HTTP/2 on `session`: its token. */
const drawnOverHTTP2 = async (
  session: HTTP2TestSession,
  fields: Record<string, string> = {}
): Promise<string> => {
  const drawing = session.request({
    ':method': 'POST',
    ':path': '/bead',
    'content-type': BEAD_MEDIA_TYPE,
    'content-length': '0',
    ...fields,
  });
  const drew = new Promise<IncomingHttpHeaders>((resolve) => {
    drawing.once('response', resolve);
  });

  drawing.resume();
  drawing.end();
  const headers = await drew;

  expect(headers[':status']).toBe(201);

  return String(headers[CONNECTION_TOKEN_HEADER]);
};

/**
 * A request of `callId` over HTTP/2 on `session`, on the connection of `token`, once its answer's
 * head came: its stream, and its body once it ends.
 */
const askedOverHTTP2 = async (
  session: HTTP2TestSession,
  { callId, token }: { callId: number; token: string }
) => {
  const request = envelopeOf(ENVELOPE_KINDS.REQUEST, { callId });
  const stream = session.request({
    ':method': 'POST',
    ':path': '/bead',
    'content-type': BEAD_MEDIA_TYPE,
    'content-length': String(request.length),
    [CONNECTION_TOKEN_HEADER]: token,
  });
  const responding = new Promise<IncomingHttpHeaders>((resolve) => {
    stream.once('response', resolve);
  });
  const body = new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];

    stream.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    stream.once('end', () => {
      resolve(Buffer.concat(chunks));
    });
    stream.once('error', reject);
  });

  stream.end(request);
  const response = await responding;

  expect([response[':status'], response[REFUSAL_HEADER]]).toEqual([200, undefined]);

  return { body, stream };
};

/** The handle of the connection `server` drew last. */
const handleOfLast = ({
  clients,
}: Pick<
  ReturnType<typeof createHTTPTransportServer>,
  'clients'
>): TransportServerConnectionHandle => {
  const last = clients.at(-1);

  if (last === undefined) {
    throw new Error('the connection is drawn');
  }

  return last.connectionHandle;
};

/** A transport server under TLS, HTTP/2 and HTTP/1.1 on one port, and a session to it. */
const startSecure = async (options: Partial<IHTTPTransportServerOptions> = {}) => {
  const server = createHTTPTransportServer({
    createServer: (listener) => {
      return createSecureServer({ ...TLS_FIXTURE, allowHTTP1: true }, (request, response) => {
        listener(request, response);
      });
    },
    ...options,
  });
  const { port } = await server.start({ address: host, findOpenPort: true });
  const session = connectHTTP2(`https://${host}:${String(port)}`, { ca: TLS_FIXTURE.cert });

  session.on('error', () => {});

  return {
    port,
    server,
    session,
    [Symbol.asyncDispose]: async () => {
      session.close();
      await server.stop();
    },
  };
};

test.describe('createHTTPTransportServer, over TLS', () => {
  // spec 15.12
  test('keeps an HTTP/2 session past headers timeout while an answer is under way', async () => {
    await using started = await startSecure({ headersTimeout: 1_000 });
    const { server, session } = started;
    const token = await drawnOverHTTP2(session);
    const [client] = server.clients;
    if (client === undefined) {
      throw new Error('the connection is drawn');
    }
    const answer = envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1 });
    const asking = await askedOverHTTP2(session, { callId: 1, token });

    // * the answer waits past the head's timeout many times over, and its linger
    await sleep(3_500);
    expect([session.closed, session.destroyed, asking.stream.closed]).toEqual([
      false,
      false,
      false,
    ]);
    await server.send({ data: answer }, client.connectionHandle);
    expect(await asking.body).toEqual(Buffer.from(answer));
  });

  // spec 15.7; RFC 9113 §8.1
  test('resets over HTTP/2 the stream of a request handed on whose connection closes before its answer, INTERNAL_ERROR', async () => {
    await using started = await startSecure();
    const { server, session } = started;
    const token = await drawnOverHTTP2(session);
    const [client] = server.clients;
    if (client === undefined) {
      throw new Error('the connection is drawn');
    }
    const { body, stream } = await askedOverHTTP2(session, { callId: 1, token });

    await Promise.all([
      // * its read fails: `NO_ERROR` would end it as a whole answer does
      expect(body).rejects.toThrow('NGHTTP2_INTERNAL_ERROR'),
      server.close(client.connectionHandle),
    ]);
    expect(stream.rstCode).toBe(INTERNAL_ERROR);
  });

  // spec 15.7, 15.12; RFC 9113 §8.1
  test("resets over HTTP/2 the stream of an answer and of a listen's batch that its client takes too slowly, INTERNAL_ERROR", async () => {
    await using started = await startSecure({
      minimumSendBytesPerSecond: 1_000,
      sendGracePeriod: 200,
    });
    const { port, server } = started;

    for (const kind of ['answer', 'batch']) {
      // ! a window of 0: the client takes no byte of a body, whatever the platform's buffers hold
      const session = connectHTTP2(`https://${host}:${String(port)}`, {
        ca: TLS_FIXTURE.cert,
        settings: { initialWindowSize: 0 },
      });

      session.on('error', () => {});

      try {
        const token = await drawnOverHTTP2(session, { [LISTEN_HEADER]: '?1' });
        const [client] = server.clients;
        if (client === undefined) {
          throw new Error('the connection is drawn');
        }
        const request = envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 });
        const stream = session.request({
          ':method': kind === 'answer' ? 'POST' : 'GET',
          ':path': '/bead',
          [CONNECTION_TOKEN_HEADER]: token,
          ...(kind === 'answer'
            ? { 'content-type': BEAD_MEDIA_TYPE, 'content-length': String(request.length) }
            : { [AFTER_HEADER]: '0', [WAIT_HEADER]: '20000' }),
        });
        const read = { hasEnded: false, hasFailed: false };

        stream.on('data', () => {});
        stream.on('end', () => {
          read.hasEnded = true;
        });
        stream.on('error', () => {
          read.hasFailed = true;
        });
        const closed = once(stream, 'close').catch(() => {});

        if (kind === 'answer') {
          const heard = new Promise((resolve) => {
            server.on('message', resolve);
          });

          stream.end(request);
          await heard;
        }

        const sent = await outcomeOf(
          server.send(
            {
              data:
                kind === 'answer'
                  ? envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1, extra: 92 })
                  : envelopeOf(NOTIFICATION, { callId: 2, extra: 40 }),
            },
            client.connectionHandle
          )
        );

        // an answer's send fails with it, and a notification's settled as its outbox took it
        expect([kind, sent]).toEqual([
          kind,
          kind === 'answer' ? 'the exchange closed before its answer went out' : 'settled',
        ]);
        await closed;
        await expect
          .poll(() => {
            return stream.closed;
          })
          .toBe(true);
        expect([kind, stream.rstCode, read.hasFailed, read.hasEnded]).toEqual([
          kind,
          INTERNAL_ERROR,
          true,
          false,
        ]);
      } finally {
        session.destroy();
      }
    }
  });

  // spec 15.12; RFC 9113 §6.9.1
  test("resets over HTTP/2 the answer left unread past its deadline, and keeps one that waits behind it for their session's window", async () => {
    // 1 MiB takes 2.1 s at the rate, and 20,000 bytes have the grace alone
    await using started = await startSecure({
      minimumSendBytesPerSecond: 500_000,
      sendGracePeriod: 200,
    });
    const { port, server, session } = started;
    const closes: [boolean, string][] = [];
    const sends: Promise<unknown>[] = [];

    server.on('close', (wasClean, connectionHandle) => {
      closes.push([wasClean, connectionHandle]);
    });

    // ! its streams' windows are wide, so what holds an answer is its session's, 65,535 octets
    await using raw = await rawSessionOverHTTP2(port, { initialWindowSize: 8 * 1_048_576 });
    const handles: TransportServerConnectionHandle[] = [];

    for (const [stream, extra] of [
      [1, 1_048_576],
      [3, 20_000],
    ] as const) {
      const token = await drawnOverHTTP2(session);
      const handle = handleOfLast(server);
      const heard = new Promise((resolve) => {
        server.on('message', resolve);
      });

      handles.push(handle);
      raw.request(stream, {
        body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }),
        fields: [
          ['content-type', BEAD_MEDIA_TYPE],
          [CONNECTION_TOKEN_HEADER, token],
        ],
        path: '/bead',
      });
      await heard;
      sends.push(
        server.send({ data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1, extra }) }, handle).then(
          () => {
            return 'settled';
          },
          (reason: unknown) => {
            return (reason as Error).message;
          }
        )
      );
      // the first fills the session's window before the second is handed
      await raw.until((frames) => {
        return bodyOctetsOf(frames, 1) === 65_535;
      }, 5_000);
    }

    await raw.until((frames) => {
      return (
        streamEndOf(frames, 1).reset !== undefined || streamEndOf(frames, 3).reset !== undefined
      );
    }, 8_000);
    expect([streamEndOf(raw.frames, 1).reset, streamEndOf(raw.frames, 3).reset]).toEqual([
      INTERNAL_ERROR,
      undefined,
    ]);

    // its client gives the window back, and the second is read whole
    raw.widen(0, 65_535);
    await raw.until((frames) => {
      return streamEndOf(frames, 3).isWhole;
    }, 5_000);
    expect(streamEndOf(raw.frames, 3)).toEqual({
      isAfterReset: false,
      isWhole: true,
      reset: undefined,
      status: 200,
    });
    expect(bodyOctetsOf(raw.frames, 3)).toBe(20_008);
    expect(await Promise.all(sends)).toEqual([
      'the exchange closed before its answer went out',
      'settled',
    ]);
    expect(closes).toEqual([[false, handles[0]]]);
  });

  // spec 15.12; RFC 9113 §6.9.1, §9.1
  test("ends an HTTP/2 session whose client never gives its window back within 2 seconds of headers timeout past its last answer's drop, an answer it read whole told as sent", async () => {
    await using started = await startSecure({
      headersTimeout: 2_000,
      minimumSendBytesPerSecond: 1_000_000_000,
      sendGracePeriod: 200,
    });
    const { port, server, session } = started;
    // ! a session's window is 65,535 octets, which the second answer fills and its client never
    // gives back
    await using raw = await rawSessionOverHTTP2(port);
    const handles: TransportServerConnectionHandle[] = [];

    for (const stream of [1, 3]) {
      const token = await drawnOverHTTP2(session);
      const heard = new Promise((resolve) => {
        server.once('message', resolve);
      });

      handles.push(handleOfLast(server));
      raw.request(stream, {
        body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }),
        fields: [
          ['content-type', BEAD_MEDIA_TYPE],
          [CONNECTION_TOKEN_HEADER, token],
        ],
        path: '/bead',
      });
      await heard;
    }

    session.destroy();
    await expect
      .poll(() => {
        return server.gauges().counts['http2Sessions'];
      })
      .toBe(1);

    const sends = [1_000, 100_000].map((extra, index) => {
      return server
        .send(
          { data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1, extra }) },
          handles[index] as TransportServerConnectionHandle
        )
        .then(
          () => {
            return 'settled';
          },
          (reason: unknown) => {
            return (reason as Error).message;
          }
        );
    });

    // the first told as sent once it was written, its session open
    expect([await sends[0], server.gauges().counts['http2Sessions']]).toEqual(['settled', 1]);
    expect(await sends[1]).toBe('the exchange closed before its answer went out');

    const dropped = performance.now();

    await expect
      .poll(
        () => {
          return server.gauges().counts['http2Sessions'];
        },
        { timeout: 10_000 }
      )
      .toBe(0);

    const took = performance.now() - dropped;

    // headers timeout, the 2 s of 15.12 and those of its close
    expect([took > 1_900, took < 7_000]).toEqual([true, true]);
    expect(bodyOctetsOf(raw.frames, 1)).toBe(1_008);
  });

  // RFC 9113 §6.9.1; a row of docs/support.md
  test("holds the end of an HTTP/2 answer that fills its session's window or its stream's, read whole and its send settled, until its client gives that window back", async () => {
    await using started = await startSecure();
    const { port, server, session } = started;

    // the window its answer fills, at 65,535 octets, the other wide
    for (const full of ['session', 'stream']) {
      const isSession = full === 'session';
      await using raw = await rawSessionOverHTTP2(port, {
        initialWindowSize: isSession ? 1_048_576 : 65_535,
      });

      if (!isSession) {
        raw.widen(0, 1_048_576);
      }

      const token = await drawnOverHTTP2(session);
      const heard = new Promise((resolve) => {
        server.once('message', resolve);
      });

      raw.request(1, {
        body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }),
        fields: [
          ['content-type', BEAD_MEDIA_TYPE],
          [CONNECTION_TOKEN_HEADER, token],
        ],
        path: '/bead',
      });
      await heard;
      await server.send(
        { data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1, extra: 65_527 }) },
        handleOfLast(server)
      );
      await raw.until((frames) => {
        return bodyOctetsOf(frames, 1) === 65_535;
      }, 5_000);

      // past the 2 seconds of 15.12 and a check
      await sleep(3_000);
      expect(streamEndOf(raw.frames, 1), full).toEqual({
        isAfterReset: false,
        isWhole: false,
        reset: undefined,
        status: 200,
      });

      raw.widen(isSession ? 0 : 1, 1);
      await raw.until((frames) => {
        return streamEndOf(frames, 1).isWhole;
      }, 5_000);
      expect(bodyOctetsOf(raw.frames, 1)).toBe(65_535);
    }
  });

  // spec 15.7, 15.12; RFC 9113 §9.1
  test("ends an HTTP/2 session whose socket takes nothing more within 2 seconds of headers timeout past its last answer's drop, each send failed at its deadline", async () => {
    test.skip(process.platform === 'win32', 'Windows takes the one write of any answer whole');
    await using started = await startSecure({
      headersTimeout: 2_000,
      minimumSendBytesPerSecond: 1_000_000_000,
      sendGracePeriod: 200,
    });
    const { port, server } = started;

    started.session.destroy();
    await using relay = await createSlowRelay(port, { bytesPerSecond: 100_000_000 });
    const session = connectHTTP2(`https://${host}:${String(relay.port)}`, {
      ca: TLS_FIXTURE.cert,
      settings: { initialWindowSize: 134_217_728 },
    });

    session.on('error', () => {});
    session.on('connect', () => {
      session.setLocalWindowSize(134_217_728);
    });

    try {
      const answers: { extra: number; handle: TransportServerConnectionHandle }[] = [];
      const closes: unknown[] = [];

      server.on('close', (...close) => {
        closes.push(close);
      });

      for (const extra of [67_108_864, 16_777_216]) {
        const token = await drawnOverHTTP2(session);
        const heard = new Promise((resolve) => {
          server.once('message', resolve);
        });
        const asking = session.request({
          ':method': 'POST',
          ':path': '/bead',
          'content-type': BEAD_MEDIA_TYPE,
          'content-length': '8',
          [CONNECTION_TOKEN_HEADER]: token,
        });

        asking.on('error', () => {});
        asking.end(envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }));
        await heard;
        answers.push({ extra, handle: handleOfLast(server) });
      }

      await expect
        .poll(() => {
          return server.gauges().counts['http2Sessions'];
        })
        .toBe(1);

      // * its client reads its socket no more
      relay.hold();

      const sends = answers.map(({ extra, handle }) => {
        return server
          .send({ data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1, extra }) }, handle)
          .then(
            () => {
              return 'settled';
            },
            (reason: unknown) => {
              return (reason as Error).message;
            }
          );
      });
      let dropped = performance.now();

      for (const [index, sent] of sends.entries()) {
        expect(await sent).toBe('the exchange closed before its answer went out');

        // its deadline, a second of check and the 2 s of 15.12 past the one ahead of it
        expect(performance.now() - dropped).toBeLessThan(3_200);
        dropped = performance.now();

        // its connection alone, its session kept
        expect([closes, server.gauges().counts['http2Sessions']]).toEqual([
          answers.slice(0, index + 1).map(({ handle }) => {
            return [false, handle];
          }),
          1,
        ]);
      }

      await expect
        .poll(
          () => {
            return server.gauges().counts['http2Sessions'];
          },
          { intervals: [20], timeout: 10_000 }
        )
        .toBe(0);

      // headers timeout, the 2 s of 15.12 and those of its close
      expect(performance.now() - dropped).toBeGreaterThan(1_900);
      expect(performance.now() - dropped).toBeLessThan(7_000);
    } finally {
      session.destroy();
    }
  });

  // spec 15.7, 15.12; RFC 9113 §6.9.1, §9.1
  test('loses with an HTTP/2 answer past its deadline each other its connection still writes, reported once, and ends their session within 2 seconds of headers timeout past it', async () => {
    await using started = await startSecure({
      headersTimeout: 2_000,
      minimumSendBytesPerSecond: 1_000_000_000,
      sendGracePeriod: 200,
    });
    const { port, server, session } = started;
    // ! a session's window is 65,535 octets, which the first answer fills and its client never gives
    // back
    await using raw = await rawSessionOverHTTP2(port);
    const token = await drawnOverHTTP2(session);
    const handle = handleOfLast(server);
    const callIds = [1, 3, 5, 7, 9, 11, 13, 15];
    const told: unknown[] = [];
    let heard = 0;

    server.on('message', () => {
      heard += 1;
    });
    server.on('error', (error) => {
      told.push(error.message);
    });
    server.on('close', (...close) => {
      told.push(close);
    });

    for (const callId of callIds) {
      raw.request(callId, {
        body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId }),
        fields: [
          ['content-type', BEAD_MEDIA_TYPE],
          [CONNECTION_TOKEN_HEADER, token],
        ],
        path: '/bead',
      });
    }

    session.destroy();
    await expect
      .poll(() => {
        return [heard, server.gauges().counts['http2Sessions']];
      })
      .toEqual([callIds.length, 1]);

    const dropped = await Promise.all(
      callIds.map((callId) => {
        return server
          .send({ data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId, extra: 100_000 }) }, handle)
          .then(
            () => {
              throw new Error(`the answer to ${String(callId)} was taken`);
            },
            () => {
              return performance.now();
            }
          );
      })
    );
    const first = Math.min(...dropped);

    // one after another, a second's check would part each from the next
    expect(Math.max(...dropped) - first).toBeLessThan(900);
    expect(told).toEqual([expect.stringContaining('minimumSendBytesPerSecond'), [false, handle]]);
    await expect
      .poll(
        () => {
          return server.gauges().counts['http2Sessions'];
        },
        { intervals: [20], timeout: 10_000 }
      )
      .toBe(0);

    // headers timeout, the 2 s of 15.12 and those of its close
    expect(performance.now() - first).toBeGreaterThan(1_900);
    expect(performance.now() - first).toBeLessThan(7_000);
  });

  // spec 15.7, 15.12; RFC 9113 §5.4.2
  test("keeps an HTTP/2 session past another connection's drop, headers timeout and 2 seconds, each answer its client reads told as sent", async () => {
    await using started = await startSecure({
      headersTimeout: 1_000,
      minimumSendBytesPerSecond: 1_000_000_000,
      sendGracePeriod: 200,
    });
    const { port, server, session } = started;
    // ! the windows of its streams alone hold an answer, 65,535 octets never given back
    await using raw = await rawSessionOverHTTP2(port);
    const closes: unknown[] = [];

    raw.widen(0, 8 * 1_048_576);
    server.on('close', (...close) => {
      closes.push(close);
    });

    const stuck = { token: await drawnOverHTTP2(session), handle: handleOfLast(server) };
    const read = { token: await drawnOverHTTP2(session), handle: handleOfLast(server) };
    let stream = -1;

    // one exchange: heard, then answered, its send's outcome to come
    const exchange = async (
      { handle, token }: typeof stuck,
      extra: number
    ): Promise<{ sent: Promise<boolean>; stream: number }> => {
      stream += 2;

      const callId = stream;
      const heard = new Promise((resolve) => {
        server.once('message', resolve);
      });

      raw.request(callId, {
        body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId }),
        fields: [
          ['content-type', BEAD_MEDIA_TYPE],
          [CONNECTION_TOKEN_HEADER, token],
        ],
        path: '/bead',
      });
      await heard;

      return {
        sent: server
          .send({ data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId, extra }) }, handle)
          .then(
            () => {
              return true;
            },
            () => {
              return false;
            }
          ),
        stream: callId,
      };
    };

    const lost = [await exchange(stuck, 100_000), await exchange(stuck, 100_000)];

    session.destroy();

    for (const { sent, stream: reset } of lost) {
      expect(await sent).toBe(false);
      await raw.until((frames) => {
        return streamEndOf(frames, reset).reset === INTERNAL_ERROR;
      }, 5_000);
    }

    const dropped = performance.now();

    // headers timeout, the 2 s of 15.12, the 2 s of a close and a second of a platform's check
    while (performance.now() - dropped < 6_000) {
      const { sent, stream: answered } = await exchange(read, 1_000);

      expect(await sent).toBe(true);
      await raw.until((frames) => {
        return streamEndOf(frames, answered).isWhole;
      }, 5_000);
      await sleep(250);
    }

    expect([closes, server.gauges().counts['http2Sessions']]).toEqual([[[false, stuck.handle]], 1]);
    expect(
      raw.frames.some(({ type }) => {
        return type === 'GOAWAY';
      })
    ).toBe(false);
  });

  // spec 15.12; RFC 9113 §9.1
  test("ends an HTTP/2 session in clear whose socket takes nothing more within 2 seconds of headers timeout past its last answer's drop", async () => {
    test.skip(process.platform === 'win32', 'Windows takes the one write of any answer whole');
    await using started = await startSecure({
      createServer: (listener) => {
        return createClearServer((request, response) => {
          listener(request, response);
        });
      },
      headersTimeout: 2_000,
      minimumSendBytesPerSecond: 1_000_000_000,
      sendGracePeriod: 200,
    });
    const { port, server } = started;

    started.session.destroy();
    await using relay = await createSlowRelay(port, { bytesPerSecond: 100_000_000 });
    const session = connectHTTP2(`http://${host}:${String(relay.port)}`, {
      settings: { initialWindowSize: 134_217_728 },
    });

    session.on('error', () => {});
    session.on('connect', () => {
      session.setLocalWindowSize(134_217_728);
    });

    try {
      const token = await drawnOverHTTP2(session);
      const heard = new Promise((resolve) => {
        server.once('message', resolve);
      });
      const asking = session.request({
        ':method': 'POST',
        ':path': '/bead',
        'content-type': BEAD_MEDIA_TYPE,
        'content-length': '8',
        [CONNECTION_TOKEN_HEADER]: token,
      });

      asking.on('error', () => {});
      asking.end(envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }));
      await heard;
      // * its client reads its socket no more
      relay.hold();
      await expect(
        server.send(
          { data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1, extra: 67_108_864 }) },
          handleOfLast(server)
        )
      ).rejects.toThrow('the exchange closed before its answer went out');
      await expect
        .poll(
          () => {
            return server.gauges().counts['http2Sessions'];
          },
          { intervals: [20], timeout: 10_000 }
        )
        .toBe(0);
    } finally {
      session.destroy();
    }
  });

  // spec 15.12
  test('keeps a client that reads all along through a small answer and a large one, over HTTP/1.1 and HTTP/2, whichever goes first', async () => {
    test.setTimeout(60_000);
    await using started = await startSecure({
      minimumSendBytesPerSecond: 100_000,
      sendGracePeriod: 1_000,
    });
    const { port, server } = started;
    const told: unknown[] = [];

    server.on('error', (error) => {
      told.push(error);
    });
    server.on('close', (...close) => {
      told.push(close);
    });

    // 100 bytes have 1 s, and 16 MiB 168 s. The client reads 300,000 bytes a second for 5 s, then
    // freely: the grace, a second of check, one of a platform's heartbeat and the 2 s of 15.12
    await using relays = new AsyncDisposableStack();
    const reading = async ({
      extras,
      isHTTP2,
    }: {
      extras: readonly number[];
      isHTTP2: boolean;
    }) => {
      const relay = relays.use(await createSlowRelay(port, { bytesPerSecond: 300_000 }));
      const url = `https://${host}:${String(relay.port)}`;
      const agent = new Agent({ ca: TLS_FIXTURE.cert, keepAlive: true, maxSockets: 1 });
      const session = isHTTP2
        ? connectHTTP2(url, { ca: TLS_FIXTURE.cert, settings: { initialWindowSize: 16_777_216 } })
        : undefined;

      session?.on('error', () => {});
      session?.on('connect', () => {
        session.setLocalWindowSize(67_108_864);
      });

      // one exchange: its answer's connection token, and the length of its body
      const exchange = async (
        body: Uint8Array,
        token?: string
      ): Promise<{ length: number; token: string }> => {
        const fields = {
          'content-type': BEAD_MEDIA_TYPE,
          'content-length': String(body.length),
          ...(token === undefined ? {} : { [CONNECTION_TOKEN_HEADER]: token }),
        };
        const asking =
          session?.request({ ':method': 'POST', ':path': '/bead', ...fields }) ??
          requestHTTPS(`${url}/bead`, { agent, headers: fields, method: 'POST' });
        const answered = new Promise<{ fields: IncomingHttpHeaders; from: Readable }>((resolve) => {
          if (asking instanceof ClientRequest) {
            asking.once('response', (response) => {
              resolve({ fields: response.headers, from: response });
            });
          } else {
            asking.once('response', (headers) => {
              resolve({ fields: headers, from: asking });
            });
          }
        });

        asking.on('error', () => {});
        asking.end(body);

        const answer = await answered;
        let length = 0;

        for await (const chunk of answer.from) {
          length += (chunk as Buffer).length;
        }

        return { length, token: String(answer.fields[CONNECTION_TOKEN_HEADER]) };
      };

      const drawn: { extra: number; handle: TransportServerConnectionHandle; token: string }[] = [];

      for (const extra of extras) {
        const { token } = await exchange(new Uint8Array(0));

        drawn.push({ extra, handle: handleOfLast(server), token });
      }

      return async (): Promise<number[]> => {
        const freed = setTimeout(relay.free, 5_000);
        const lengths: Promise<{ length: number }>[] = [];

        for (const { extra, handle, token } of drawn) {
          const heard = new Promise<void>((resolve) => {
            server.on('message', (_, from) => {
              if (from === handle) {
                resolve();
              }
            });
          });

          lengths.push(exchange(envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }), token));
          await heard;
          void outcomeOf(
            server.send({ data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1, extra }) }, handle)
          );

          // a small one that goes first is read before the large one is asked for
          if (extra < 1_000 && lengths.length === 1) {
            await lengths[0];
          }

          await sleep(200);
        }

        const read = await Promise.all(lengths);

        clearTimeout(freed);
        session?.destroy();
        agent.destroy();

        return read.map(({ length }) => {
          return length;
        });
      };
    };

    const small = 92;
    const large = 16 * 1_048_576;

    // ! drawn one after another, since a connection is told by its handle alone, then read at once
    const reads = [
      await reading({ extras: [small, large], isHTTP2: false }),
      await reading({ extras: [small, large], isHTTP2: true }),
      await reading({ extras: [large, small], isHTTP2: true }),
    ];

    expect(
      await Promise.all(
        reads.map((read) => {
          return read();
        })
      )
    ).toEqual([
      [small + 8, large + 8],
      [small + 8, large + 8],
      [large + 8, small + 8],
    ]);
    expect(told).toEqual([]);
  });

  // spec 15.12
  test('keeps an HTTP/2 session for headers timeout past its last answer', async () => {
    await using started = await startSecure({ headersTimeout: 1_000 });
    const { server, session } = started;
    const token = await drawnOverHTTP2(session);
    const [client] = server.clients;
    if (client === undefined) {
      throw new Error('the connection is drawn');
    }
    const answerTo = async (callId: number, after: number) => {
      const asking = await askedOverHTTP2(session, { callId, token });

      await sleep(after);
      await server.send(
        { data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId }) },
        client.connectionHandle
      );
      await asking.body;
      await once(asking.stream, 'close');
    };

    // its answer under way 1500 ms past its head, then another exchange on the session 800 ms later
    await answerTo(1, 1_500);
    await sleep(800);
    await answerTo(3, 0);
    expectIdleEnd(await closedAfter(session));
  });

  // spec 15.12
  test('holds an HTTP/1.1 socket to both timeouts as one in clear, a first head begun late among them', async () => {
    test.setTimeout(20_000);

    await using started = await startSecure({ headersTimeout: 5_000, keepAliveTimeout: 1_000 });
    const socket = connectTestTLS({
      ALPNProtocols: ['http/1.1'],
      ca: TLS_FIXTURE.cert,
      host,
      port: started.port,
      servername: 'localhost',
    });
    const read = { text: '' };

    socket.on('error', () => {});
    socket.on('data', (chunk: Buffer) => {
      read.text += chunk.toString('latin1');
    });
    await once(socket, 'secureConnect');

    const statusesPast = async (head: string): Promise<string[]> => {
      const from = statusesOf(read.text).length;

      socket.write(head.slice(0, 20));
      await sleep(2_000);
      socket.write(head.slice(20));
      await expect
        .poll(() => {
          return statusesOf(read.text);
        })
        .toHaveLength(from + 1);

      return statusesOf(read.text);
    };

    try {
      await sleep(4_000);
      expect(await statusesPast(rawConnectOf(host))).toEqual(['201']);
      expect(await statusesPast(rawConnectOf(host))).toEqual(['201', '201']);

      const answer = read.text;

      expectIdleEnd(await closedAfter(socket));
      expect(read.text).toBe(answer);
    } finally {
      socket.destroy();
    }
  });

  // spec 15.12
  test('holds an HTTP/2 session to keep-alive timeout, whatever its headers timeout', async () => {
    await using held = await startSecure({ headersTimeout: 10_000, keepAliveTimeout: 1_000 });
    await using kept = await startSecure({ headersTimeout: 1_000, keepAliveTimeout: 10_000 });
    const staying = sleep(4_500);

    // from its handshake's end, no head read yet
    expectIdleEnd(await closedAfter(held.session));
    await staying;
    expect(await drawnOverHTTP2(kept.session)).not.toBe('');
  });

  // spec 15.12
  test("ends an HTTP/2 session that reads no request's head within headers timeout, its preface, its settings or its head never whole", async () => {
    await using started = await startSecure({ headersTimeout: 1_000 });
    const ends = await idleEndsOverHTTP2(started.port, [
      Buffer.alloc(0),
      PREFACE_AND_SETTINGS,
      Buffer.concat([PREFACE_AND_SETTINGS, HEADERS_NEVER_WHOLE]),
    ]);

    for (const [index, elapsed] of ends.entries()) {
      expectIdleEnd(elapsed, `socket ${String(index)}`);
    }
  });

  // RFC 9113 §6.8: a request behind it did not run, so its client may ask again
  test('names the last stream it took in the GOAWAY of an idle HTTP/2 session', async () => {
    await using started = await startSecure({ headersTimeout: 1_000 });
    const named: number[] = [];

    started.session.on('goaway', (_code, lastStream) => {
      named.push(lastStream);
    });
    await drawnOverHTTP2(started.session);
    expectIdleEnd(await closedAfter(started.session));
    expect(new Set(named)).toEqual(new Set([1]));
  });

  // spec 15.12
  test('ends an HTTP/2 session that only pings within headers timeout', async () => {
    await using started = await startSecure({ headersTimeout: 1_000 });
    const { socket } = await tlsSocketOn(started.port, 'h2');
    const ending = closedAfter(socket);

    socket.write(PREFACE_AND_SETTINGS);
    const pinging = setInterval(() => {
      if (socket.writable) {
        socket.write(PING);
      }
    }, 100);

    try {
      expectIdleEnd(await ending);
    } finally {
      clearInterval(pinging);
      socket.destroy();
    }
  });

  // spec 15.12
  test('closes a TLS socket whose handshake does not end within headers timeout without a word', async () => {
    await using started = await startSecure({ headersTimeout: 1_000 });
    const { read, socket } = await rawSocketOn(started.port);

    try {
      expectIdleEnd(await closedAfter(socket));
      expect(read.text).toBe('');
    } finally {
      socket.destroy();
    }
  });

  // spec 15.12
  test('answers a preflight over HTTP/2 as over HTTP/1.1', async () => {
    await using started = await startSecure({ origins: [PAGE] });
    const { port, server, session } = started;
    const refusals: unknown[] = [];
    const connections: string[] = [];

    server.on('refusal', (refusal) => {
      refusals.push(refusal);
    });
    server.on('connection', (...[, connectionHandle]) => {
      connections.push(connectionHandle);
    });

    type Answer = {
      protocol: string | false | undefined;
      status: number | undefined;
      headers: IncomingHttpHeaders;
      bodyLength: number;
    };

    const overHTTP2 = (method: 'OPTIONS' | 'POST', asked: Record<string, string>) => {
      return new Promise<Answer>((resolve, reject) => {
        const stream = session.request({
          ':method': method,
          ':path': '/bead',
          ...(method === 'POST' ? { 'content-type': BEAD_MEDIA_TYPE } : {}),
          ...asked,
        });
        let headers: IncomingHttpHeaders = {};
        let status: number | undefined;
        let bodyLength = 0;

        stream.once('response', (given) => {
          headers = given;
          status = given[':status'];
        });
        stream.on('data', (chunk: Buffer) => {
          bodyLength += chunk.length;
        });
        stream.once('end', () => {
          resolve({ protocol: session.alpnProtocol, status, headers, bodyLength });
        });
        stream.once('error', reject);
        stream.end();
      });
    };
    const overHTTP1 = (method: 'OPTIONS' | 'POST', asked: Record<string, string>) => {
      return new Promise<Answer>((resolve, reject) => {
        const request = requestHTTPS(
          {
            ca: TLS_FIXTURE.cert,
            headers: {
              ...(method === 'POST' ? { 'content-type': BEAD_MEDIA_TYPE } : {}),
              ...asked,
            },
            host,
            method,
            path: '/bead',
            port,
          },
          (response) => {
            let bodyLength = 0;

            response.on('data', (chunk: Buffer) => {
              bodyLength += chunk.length;
            });
            response.once('end', () => {
              resolve({
                protocol: response.httpVersion,
                status: response.statusCode,
                headers: response.headers,
                bodyLength,
              });
            });
            response.once('error', reject);
          }
        );

        request.once('error', reject);
        request.end();
      });
    };
    const fields = (headers: IncomingHttpHeaders) => {
      return {
        get: (name: string) => {
          return headers[name] as string | undefined;
        },
      };
    };

    for (const requested of [
      'authorization,content-type',
      'bead-listen,content-type,traceparent',
    ]) {
      for (const [protocol, request] of [
        ['h2', overHTTP2],
        ['1.1', overHTTP1],
      ] as const) {
        const preflight = await request('OPTIONS', {
          'access-control-request-headers': requested,
          'access-control-request-method': 'POST',
          origin: PAGE,
        });
        const connected = await request('POST', { origin: PAGE });
        const expected = preflightAnswerOf(requested);
        const drawn = {
          ...preflightAnswerOf(),
          'access-control-allow-headers': null,
          'access-control-allow-methods': null,
          'access-control-max-age': null,
        };

        expect([
          preflight.protocol,
          preflight.status,
          preflight.bodyLength,
          fieldsOf(fields(preflight.headers), expected),
        ]).toEqual([protocol, 204, 0, expected]);
        expect([
          connected.protocol,
          connected.status,
          connected.bodyLength,
          fieldsOf(fields(connected.headers), drawn),
        ]).toEqual([protocol, 201, 0, drawn]);
      }
    }

    expect(connections).toHaveLength(4);
    expect(server.clients).toHaveLength(4);
    expect(refusals).toEqual([]);
  });

  test('names its host over HTTP/2 by its :authority, a host beside it ignored, for the host and the own origin', async () => {
    await using started = await startSecure();
    const { session, port, server } = started;
    const connections: unknown[] = [];

    server.on('connection', (...args) => {
      connections.push(args);
    });
    const own = `${host}:${String(port)}`;

    expect(
      await Promise.all([
        answerOverHTTP2(session, { ':authority': own }),
        answerOverHTTP2(session, { ':authority': own, host: 'rebind.example:8080' }),
        answerOverHTTP2(session, { ':authority': 'rebind.example:8080', host: own }),
        answerOverHTTP2(session, {
          ':authority': own,
          host: 'rebind.example:8080',
          origin: `https://${own}`,
        }),
        answerOverHTTP2(session, {
          ':authority': own,
          host: 'rebind.example:8080',
          origin: 'https://rebind.example:8080',
        }),
        answerOverHTTP2(session, {
          ':authority': 'Bead.LocalHost:443',
          origin: 'https://bead.localhost:443',
        }),
        answerOverHTTP2(session, { host: own, origin: `https://${own}` }),
        answerOverHTTP2(session, { host: 'rebind.example:8080' }),
      ])
    ).toEqual([
      [201, undefined],
      [201, undefined],
      [403, HTTP_REFUSALS.HOST],
      [201, undefined],
      [403, HTTP_REFUSALS.ORIGIN],
      [201, undefined],
      [201, undefined],
      [403, HTTP_REFUSALS.HOST],
    ]);

    await using named = await startSecure({ hosts: ['bead.test'] });

    expect(
      await Promise.all([
        answerOverHTTP2(named.session, { ':authority': 'bead.test:8443', host: 'rebind.example' }),
        answerOverHTTP2(named.session, { ':authority': 'rebind.example:8443', host: 'bead.test' }),
        answerOverHTTP2(named.session, {
          ':authority': 'bead.test:8443',
          host: 'rebind.example:8443',
          origin: 'https://bead.test:8443',
        }),
        answerOverHTTP2(named.session, {
          ':authority': 'bead.test:8443',
          host: 'rebind.example:8443',
          origin: 'https://rebind.example:8443',
        }),
      ])
    ).toEqual([
      [201, undefined],
      [403, HTTP_REFUSALS.HOST],
      [201, undefined],
      [403, HTTP_REFUSALS.ORIGIN],
    ]);

    const before = connections.length;

    // * an empty array omits :authority and suppresses Node's default authority
    expect(
      await answerOverHTTP2(session, { ':authority': [] }),
      'an HTTP/2 POST without :authority or Host resets without a response'
    ).toBe(PROTOCOL_ERROR);
    expect(connections).toHaveLength(before);
  });

  // spec 15.12: each field read as over HTTP/1.1, its lines joined, a type in one line alone
  test('refuses over HTTP/2 a connect whose Origin or Content-Encoding comes in two lines, 403 and 415', async () => {
    await using started = await startSecure();
    const own = `https://${host}:${String(started.port)}`;

    expect(
      await Promise.all([
        answerOverHTTP2(started.session, { origin: [own, 'https://elsewhere.test'] }),
        answerOverHTTP2(started.session, { origin: own, 'content-encoding': 'identity' }),
      ])
    ).toEqual([
      [403, HTTP_REFUSALS.ORIGIN],
      [201, undefined],
    ]);

    // ! Node's client sends no field it holds to one value in two lines, Content-Encoding among
    // them: the request as Node's server hands it over, `headers` keeping its first line
    const { fake } = await startScripted();
    const encodedOf = (encodings: string[]) => {
      const { response } = fake.exchange({
        headers: {
          ':authority': 'bead.localhost',
          'content-encoding': encodings,
          'content-type': BEAD_MEDIA_TYPE,
        },
        httpVersionMajor: 2,
      });

      return [response.status, response.headers?.[REFUSAL_HEADER]];
    };

    expect([encodedOf(['identity', 'identity']), encodedOf(['identity', 'gzip'])]).toEqual([
      [415, HTTP_REFUSALS.TYPE],
      [415, HTTP_REFUSALS.TYPE],
    ]);
  });

  test('resets over HTTP/2 the stream of a request whose :authority is no host, PROTOCOL_ERROR, nothing written', async () => {
    for (const hosts of [['*'], ['localhost']]) {
      await using started = await startSecure({ hosts });
      const { port, server, session } = started;
      const connections: unknown[] = [];
      const told: unknown[] = [];

      server.on('connection', (...params) => {
        connections.push(params);
      });
      server.on('refusal', (refusal) => {
        told.push(refusal);
      });

      const resets = await Promise.all(
        NO_HOST_FORMS.map(({ authority, fields }) => {
          const headers = Object.fromEntries(fields);

          // ! Node's client sends no host in two lines
          if (Object.keys(headers).length !== fields.length) {
            return rawResetOverHTTP2(port, fields, { authority });
          }
          if (authority === null && Object.hasOwn(headers, 'host')) {
            return answerOverHTTP2(session, headers);
          }
          // * an empty array omits :authority and suppresses Node's default authority
          return answerOverHTTP2(session, { ':authority': authority ?? [], ...headers });
        })
      );

      expect(resets, String(hosts)).toEqual(
        Array.from({ length: NO_HOST_FORMS.length }, () => {
          return PROTOCOL_ERROR;
        })
      );
      expect(connections).toEqual([]);
      expect(told).toEqual([]);
      expect(await answerOverHTTP2(session, { ':authority': 'localhost' })).toEqual([
        201,
        undefined,
      ]);
      expect(connections).toHaveLength(1);
      expect(told).toEqual([]);

      // ! Node resets each over the socket before the transport reads it: the request as Node's
      // server would hand it over, so the transport's own reading and its order are held
      const scripted = await startScripted({ hosts, isExpecting: true });
      const toldScripted: unknown[] = [];

      scripted.server.on('refusal', (refusal) => {
        toldScripted.push(refusal);
      });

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
          const { response } = scripted.fake.exchange({
            headers: { 'content-type': BEAD_MEDIA_TYPE, ...headers },
            httpVersionMajor: 2,
          });

          return [response.status, response.isDestroyed];
        }),
        String(hosts)
      ).toEqual(
        Array.from({ length: 9 }, () => {
          return [undefined, true];
        })
      );
      expect(scripted.server.clients).toEqual([]);
      expect(toldScripted).toEqual([]);
    }
  });

  test('resets over HTTP/2 the stream of a request whose :scheme is empty, PROTOCOL_ERROR, nothing written', async () => {
    await using started = await startSecure();
    const { port, server } = started;

    expect(await rawResetOverHTTP2(port, [], { scheme: '' })).toBe(PROTOCOL_ERROR);
    expect(server.clients).toEqual([]);
    expect(await rawResetOverHTTP2(port, [])).toBeUndefined();
    expect(server.clients).toHaveLength(1);
  });

  // docs/support.md
  test("answers over HTTP/2 what its platform's parser reads its own way as that platform does", async () => {
    await using started = await startSecure();
    const { port, session } = started;
    const answers: unknown[] = [];

    for (const headers of [
      { ':authority': '[::]' },
      { ':scheme': 'http' },
      { ':scheme': 'ftp' },
      { ':scheme': 'ws' },
      { ':path': '*' },
    ]) {
      answers.push([headers, await answerOverHTTP2(session, headers)]);
    }

    expect(answers).toEqual([
      [{ ':authority': '[::]' }, [201, undefined]],
      [{ ':scheme': 'http' }, [201, undefined]],
      [{ ':scheme': 'ftp' }, [201, undefined]],
      [{ ':scheme': 'ws' }, [201, undefined]],
      [{ ':path': '*' }, PROTOCOL_ERROR],
    ]);
    expect(
      await rawResetOverHTTP2(port, [['host', 'localhost']], { authority: null, scheme: '' })
    ).toBe(PROTOCOL_ERROR);
  });

  test('resets over HTTP/2 the stream of a request whose empty :authority comes beside a host, PROTOCOL_ERROR, nothing written', async () => {
    for (const hosts of [['*'], ['localhost']]) {
      await using started = await startSecure({ hosts });
      const { server, session } = started;
      const connections: unknown[] = [];
      const told: unknown[] = [];

      server.on('connection', (...params) => {
        connections.push(params);
      });
      server.on('refusal', (refusal) => {
        told.push(refusal);
      });

      expect(
        await answerOverHTTP2(session, { ':authority': '', host: 'localhost' }),
        String(hosts)
      ).toBe(PROTOCOL_ERROR);

      // ! Node resets it before the transport reads it: the request as Node's server would hand
      // it over
      const scripted = await startScripted({ hosts });

      scripted.server.on('refusal', (refusal) => {
        told.push(refusal);
      });

      const { response } = scripted.fake.exchange({
        headers: { ':authority': '', 'content-type': BEAD_MEDIA_TYPE, host: 'localhost' },
        httpVersionMajor: 2,
      });

      expect([response.status, response.isDestroyed], String(hosts)).toEqual([undefined, true]);
      expect(scripted.server.clients).toEqual([]);
      expect(connections).toEqual([]);
      expect(told).toEqual([]);
    }
  });

  test('resets over HTTP/2 by Node the stream of a request whose host beside its :authority is empty or in two lines, a host its own reading ignores', async () => {
    await using started = await startSecure();
    const { port, server } = started;
    const connections: unknown[] = [];
    const told: unknown[] = [];

    server.on('connection', (...params) => {
      connections.push(params);
    });
    server.on('refusal', (refusal) => {
      told.push(refusal);
    });

    // ! nghttp2 resets each before the transport reads it, its :authority the server's own
    expect(
      await Promise.all([
        rawResetOverHTTP2(port, [['host', '']]),
        rawResetOverHTTP2(port, [
          ['host', 'localhost'],
          ['host', 'elsewhere.test'],
        ]),
      ])
    ).toEqual([PROTOCOL_ERROR, PROTOCOL_ERROR]);
    expect(connections).toEqual([]);

    // the transport's own reading names its host by its :authority, the host beside it ignored
    const { fake } = await startScripted();

    expect(
      [{ host: '' }, { host: ['localhost', 'elsewhere.test'] }].map((headers) => {
        const { response } = fake.exchange({
          headers: { ':authority': 'localhost', 'content-type': BEAD_MEDIA_TYPE, ...headers },
          httpVersionMajor: 2,
        });

        return [response.status, response.headers?.[REFUSAL_HEADER]];
      })
    ).toEqual([
      [201, undefined],
      [201, undefined],
    ]);
    expect(told).toEqual([]);
  });

  test('serves over HTTP/2 a request whose host beside its :authority starts or ends with a space or holds a character past ASCII, as Node drops it, a host its own reading resets', async () => {
    await using started = await startSecure();
    const { port, server } = started;
    const told: unknown[] = [];

    server.on('refusal', (refusal) => {
      told.push(refusal);
    });

    // a host padded at its start and at its end, and one holding é in UTF-8, its octets written as
    // they are
    const padded = [' localhost', 'localhost ', Buffer.from('b\u00e9.test').toString('latin1')];
    await using raw = await rawSessionOverHTTP2(port);

    // ! nghttp2 drops each before the transport reads the request, which its :authority names
    for (const [index, value] of padded.entries()) {
      const stream = 2 * index + 1;

      raw.request(stream, {
        fields: [
          ['content-type', BEAD_MEDIA_TYPE],
          ['host', value],
        ],
        path: '/bead',
      });
      await raw.until((frames) => {
        return (
          streamEndOf(frames, stream).isWhole || streamEndOf(frames, stream).reset !== undefined
        );
      }, 10_000);
    }

    expect(
      padded.map((_, index) => {
        return streamEndOf(raw.frames, 2 * index + 1).status;
      })
    ).toEqual([201, 201, 201]);

    // the transport's own reading resets each by the rule on every field's value
    const scripted = await startScripted();
    const toldScripted: unknown[] = [];

    scripted.server.on('refusal', (refusal) => {
      toldScripted.push(refusal);
    });

    expect(
      [' localhost', 'localhost ', 'b\u00e9.test'].map((value) => {
        const { response } = scripted.fake.exchange({
          headers: { ':authority': 'localhost', 'content-type': BEAD_MEDIA_TYPE, host: value },
          httpVersionMajor: 2,
        });

        return [response.status, response.isDestroyed];
      })
    ).toEqual([
      [undefined, true],
      [undefined, true],
      [undefined, true],
    ]);
    expect(scripted.server.clients).toEqual([]);
    expect(toldScripted).toEqual([]);
    expect(told).toEqual([]);
  });

  test('resets over HTTP/2 the stream of a request with an octet past ASCII in a field it reads, PROTOCOL_ERROR, and tells nothing', async () => {
    await using started = await startSecure();
    const { server, session } = started;
    const told: unknown[] = [];

    server.on('refusal', (refusal) => {
      told.push(refusal);
    });

    expect(
      await Promise.all([
        resetOf(session, { accept: 'café' }),
        resetOf(session, { origin: 'http://café.example' }),
      ])
    ).toEqual([PROTOCOL_ERROR, PROTOCOL_ERROR]);
    expect(await rawResetOverHTTP2(started.port, [['content-length', '0\u00e9']])).toBe(
      PROTOCOL_ERROR
    );
    expect(told).toEqual([]);
    // a tab is taken
    expect(await answerOverHTTP2(session, { 'x-other': 'a\tb' })).toEqual([201, undefined]);
  });

  // spec 15.40; RFC 3986 §6.2.1; RFC 9113 §8.3.1
  test('answers over HTTP/2 at the path its pathname writes, octet for octet', async () => {
    for (const [pathname, target, [status, refusal]] of PATHS_ANSWERED) {
      await using started = await startSecure({ pathname });

      expect(
        await answerOverHTTP2(started.session, { ':path': target }),
        JSON.stringify({ pathname, target })
      ).toEqual([status, refusal ?? undefined]);
    }
  });

  test('takes over HTTP/2 a request with an octet past ASCII in a field it does not read, its session kept', async () => {
    await using started = await startSecure();
    const { session } = started;

    expect(await answerOverHTTP2(session, { cookie: 'city=Montréal' })).toEqual([201, undefined]);
    expect(await answerOverHTTP2(session, {})).toEqual([201, undefined]);
  });

  // Node's own (docs/support.md, "Differences"): nghttp2 drops a field that holds a
  // control character, where the other sides end the session
  test("answers over HTTP/2 an exchange whose trailer holds a control character as one without it, as Node's parser does, and one whose trailer holds an octet past ASCII", async () => {
    await using started = await startSecure();
    const token = await drawnOverHTTP2(started.session);
    await using raw = await rawSessionOverHTTP2(started.port);
    const values = ['\u00e9', 'a\u0000b', 'a\u0001b', 'a\u007fb'];

    for (const [index, value] of values.entries()) {
      const stream = 2 * index + 1;

      raw.request(stream, {
        body: envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 5 }),
        fields: [
          ['content-type', BEAD_MEDIA_TYPE],
          [CONNECTION_TOKEN_HEADER, token],
        ],
        isOpen: true,
        path: '/bead',
      });
      raw.trailers(stream, [['x-other', value]]);
      await raw.until((frames) => {
        return streamEndOf(frames, stream).isWhole;
      }, 10_000);
    }

    expect(
      values.map((_, index) => {
        return streamEndOf(raw.frames, 2 * index + 1).status;
      })
    ).toEqual([204, 204, 204, 204]);
  });

  test('resets over HTTP/2 the stream of a request whose target holds a control character, a space, DEL or an octet past ASCII, PROTOCOL_ERROR, and tells nothing', async () => {
    await using started = await startSecure();
    const { server, session } = started;
    const told: unknown[] = [];

    server.on('refusal', (refusal) => {
      told.push(refusal);
    });

    // ! nghttp2 resets the stream of a control character, a space or DEL in :path before the
    // transport reads the request; é, the one octet of its Latin-1 code, which Node hands on, and a
    // NUL percent-encoded in its path the transport resets
    expect(
      await Promise.all(
        [
          '/be\u0001ad',
          '/bead?a\u0001b',
          '/bead?a\tb',
          '/bead?a b',
          '/bead?a\u007Fb',
          '/bead?é',
          '/be%00ad',
          '/be\u0000ad',
        ].map((path) => {
          return resetOf(session, { ':path': path });
        })
      )
    ).toEqual(
      Array.from({ length: 8 }, () => {
        return PROTOCOL_ERROR;
      })
    );
    expect(told).toEqual([]);
    // what its target percent-encodes is no octet of it, NUL in a query among them
    expect(await answerOverHTTP2(session, { ':path': '/bead?a%01b%7F%00' })).toEqual([
      201,
      undefined,
    ]);
  });

  // spec 15.12
  test('resets over HTTP/2 the stream of a request whose Content-Length names one number twice', async () => {
    await using started = await startSecure();
    const { port, server, session } = started;
    const told: unknown[] = [];
    const connections: unknown[] = [];

    server.on('refusal', (refusal) => {
      told.push(refusal);
    });
    server.on('connection', (...params) => {
      connections.push(params);
    });

    // ! nghttp2 resets the stream before the transport reads the request, of one number in two
    // lines, of a list in one line, and of two numbers
    expect(
      await Promise.all(
        [['0', '0'], ['0', '00'], ['0, 0'], ['0', '1']].map((lengths) => {
          return rawResetOverHTTP2(
            port,
            lengths.map((length) => {
              return ['content-length', length] as const;
            })
          );
        })
      )
    ).toEqual(
      Array.from({ length: 4 }, () => {
        return PROTOCOL_ERROR;
      })
    );
    expect(told).toEqual([]);
    expect(connections).toEqual([]);
    // one line is a length
    expect(await answerOverHTTP2(session, { 'content-length': '0' })).toEqual([201, undefined]);
  });

  // spec 15.12; RFC 9110 §8.6
  test('resets over HTTP/2 the stream of a request whose Content-Length passes 2⁶³ − 1', async () => {
    await using started = await startSecure();
    const { server, session } = started;
    const told: unknown[] = [];
    const connections: unknown[] = [];

    server.on('refusal', (refusal) => {
      told.push(refusal);
    });
    server.on('connection', (...params) => {
      connections.push(params);
    });

    // ! nghttp2 resets the stream before the transport reads the request: 2⁶³, in 19 digits and in
    // 23, 19 nines and 2⁶⁴ − 1, each on a connect whose body never comes
    expect(
      await Promise.all(
        [
          '9223372036854775808',
          '00009223372036854775808',
          '9'.repeat(19),
          '18446744073709551615',
        ].map((length) => {
          return openAnswerOverHTTP2(session, { 'content-length': length });
        })
      )
    ).toEqual(
      Array.from({ length: 4 }, () => {
        return PROTOCOL_ERROR;
      })
    );
    expect(told).toEqual([]);
    expect(connections).toEqual([]);
  });

  // spec 15.12; RFC 9110 §8.6
  test('judges over HTTP/2 a Content-Length of more than nineteen digits by its number', async () => {
    await using started = await startSecure();
    const { session } = started;

    // 2⁶³ − 1, in 19 digits and in 23, on a connect whose body never comes: a length, so the
    // transport answers the connect that declares a body as its own
    expect(
      await Promise.all(
        ['9223372036854775807', '00009223372036854775807'].map((length) => {
          return openAnswerOverHTTP2(session, { 'content-length': length });
        })
      )
    ).toEqual([
      [400, 'malformed'],
      [400, 'malformed'],
    ]);
  });

  // spec 15.12
  test('resets over HTTP/2 the stream of a request carrying a connection-specific field, a transfer-encoding with a content-length beside it or none, a keep-alive, a proxy-connection or an upgrade', async () => {
    await using started = await startSecure();
    const { port, server, session } = started;
    const told: unknown[] = [];
    const connections: unknown[] = [];

    server.on('refusal', (refusal) => {
      told.push(refusal);
    });
    server.on('connection', (...params) => {
      connections.push(params);
    });

    // ! nghttp2 resets each before the transport reads the request (RFC 9113 §8.2.2)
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
          return rawResetOverHTTP2(port, fields as [string, string][]);
        })
      )
    ).toEqual(
      Array.from({ length: 7 }, () => {
        return PROTOCOL_ERROR;
      })
    );
    expect(told).toEqual([]);
    expect(connections).toEqual([]);
    // none of them, a connect drawn
    expect(await answerOverHTTP2(session, {})).toEqual([201, undefined]);
  });

  // spec 15.12
  test('resets over HTTP/2 the stream of a request carrying a connection, or a te other than trailers in lower case, and serves one whose te is trailers', async () => {
    await using started = await startSecure();
    const { port, server, session } = started;
    const told: unknown[] = [];
    const connections: unknown[] = [];

    server.on('refusal', (refusal) => {
      told.push(refusal);
    });
    server.on('connection', (...params) => {
      connections.push(params);
    });

    // ! nghttp2 resets a connection and a te other than trailers before the transport reads the
    // request, but hands trailers on in any case: the transport resets Trailers (RFC 9113 §8.2.2)
    expect(
      await Promise.all(
        [
          ['connection', 'keep-alive'],
          ['connection', 'close'],
          ['te', 'gzip'],
          ['te', 'trailers, gzip'],
          ['te', 'Trailers'],
        ].map((field) => {
          return rawResetOverHTTP2(port, [field as [string, string]]);
        })
      )
    ).toEqual(
      Array.from({ length: 5 }, () => {
        return PROTOCOL_ERROR;
      })
    );
    expect(told).toEqual([]);
    expect(connections).toEqual([]);
    // trailers in lower case, a connect drawn
    expect(await answerOverHTTP2(session, { te: 'trailers' })).toEqual([201, undefined]);
  });

  // spec 15.12
  test('resets over HTTP/2 the stream of a request whose Content-Length is signed, a plus or a minus before its 0', async () => {
    await using started = await startSecure();
    const { port, server, session } = started;
    const told: unknown[] = [];
    const connections: unknown[] = [];

    server.on('refusal', (refusal) => {
      told.push(refusal);
    });
    server.on('connection', (...params) => {
      connections.push(params);
    });

    // a sign is no digit (RFC 9110 §8.6)
    expect(
      await Promise.all(
        ['+0', '-0'].map((length) => {
          return rawResetOverHTTP2(port, [['content-length', length]]);
        })
      )
    ).toEqual([PROTOCOL_ERROR, PROTOCOL_ERROR]);
    expect(told).toEqual([]);
    expect(connections).toEqual([]);
    // its digits alone, a connect drawn
    expect(await answerOverHTTP2(session, { 'content-length': '0' })).toEqual([201, undefined]);
  });

  test('resets over HTTP/2 the stream of a request whose target holds a #, PROTOCOL_ERROR, nothing written, and serves one that holds an encoded #', async () => {
    await using started = await startSecure();
    const { server, session } = started;
    const told: unknown[] = [];
    const connections: unknown[] = [];

    server.on('refusal', (refusal) => {
      told.push(refusal);
    });
    server.on('connection', (...params) => {
      connections.push(params);
    });

    // ! nghttp2 hands a # in :path on, and Node with it: the transport alone resets it
    expect(
      await Promise.all(
        ['/bead#x', '/bead#', '/bead?x#y', '/elsewhere#/bead'].map((path) => {
          return resetOf(session, { ':path': path });
        })
      )
    ).toEqual(
      Array.from({ length: 4 }, () => {
        return PROTOCOL_ERROR;
      })
    );
    expect(told).toEqual([]);
    expect(connections).toEqual([]);
    // %23 is a character of its query, and of its path
    expect(await answerOverHTTP2(session, { ':path': '/bead?a%23b' })).toEqual([201, undefined]);
    expect(await answerOverHTTP2(session, { ':path': '/bead%23' })).toEqual([
      404,
      HTTP_REFUSALS.PATH,
    ]);
    expect(connections).toHaveLength(1);
  });

  test("takes over HTTP/2 a request with a field holding a control character but a tab, or whose value starts or ends with a space or a tab, which Node's parser drops before the transport reads the request", async () => {
    await using started = await startSecure();
    const { server, session } = started;
    const told: unknown[] = [];

    server.on('refusal', (refusal) => {
      told.push(refusal);
    });

    // ! nghttp2 drops a regular field whose value holds one, or is padded, and Node gives the
    // request without it: an Origin judged as none, where the C# side's transport resets the stream
    expect(
      await Promise.all([
        answerOverHTTP2(session, { origin: 'http://a.example\u001B[2J' }),
        answerOverHTTP2(session, { 'x-other': 'a\u0007b' }),
        answerOverHTTP2(session, { origin: ' http://a.example' }),
        answerOverHTTP2(session, { origin: 'http://a.example\t' }),
        answerOverHTTP2(session, { 'x-other': ' a ' }),
      ])
    ).toEqual(
      Array.from({ length: 5 }, () => {
        return [201, undefined];
      })
    );
    expect(told).toEqual([]);
  });

  test('resets over HTTP/2 the stream of a request with a field whose value starts or ends with a space or a tab, PROTOCOL_ERROR, when its server hands it on, and tells nothing', async () => {
    // * a server that hands a padded value on, as Kestrel does, rather than drop the field
    await using started = await startSecure({
      createServer: (listener) => {
        return createSecureServer(
          { ...TLS_FIXTURE, allowHTTP1: true, strictFieldWhitespaceValidation: false },
          (request, response) => {
            listener(request, response);
          }
        );
      },
    });
    const { server, session } = started;
    const told: unknown[] = [];
    const connections: unknown[] = [];

    server.on('connection', (...args) => {
      connections.push(args);
    });

    server.on('refusal', (refusal) => {
      told.push(refusal);
    });

    expect(
      await Promise.all([
        resetOf(session, { authorization: '  Bearer x ' }),
        resetOf(session, { authorization: ` ${BEARER}` }),
        resetOf(session, { authorization: `${BEARER}\t` }),
        resetOf(session, { 'content-type': `${BEAD_MEDIA_TYPE} ` }),
        resetOf(session, { origin: ` ${PAGE}` }),
        resetOf(session, { origin: `\t${PAGE}` }),
        resetOf(session, { [AFTER_HEADER]: '\t0' }),
        resetOf(session, { [AFTER_HEADER]: ' 0' }),
        resetOf(session, { [AFTER_HEADER]: '0 ' }),
      ])
    ).toEqual(
      Array.from({ length: 9 }, () => {
        return PROTOCOL_ERROR;
      })
    );
    expect(told).toEqual([]);
    expect(connections).toEqual([]);
    // a space within a value is taken
    expect(await answerOverHTTP2(session, { 'x-other': 'a b' })).toEqual([201, undefined]);
  });

  test('serves HTTP/2 and HTTP/1.1 on one port, a call over each, and closes its sessions as it stops', async () => {
    const server = createHTTPTransportServer({
      createServer: (listener) => {
        return createSecureServer({ ...TLS_FIXTURE, allowHTTP1: true }, (request, response) => {
          listener(request, response);
        });
      },
    });
    const { port } = await server.start({ address: host, findOpenPort: true });
    const session = connectHTTP2(`https://${host}:${String(port)}`, { ca: TLS_FIXTURE.cert });
    const sessionClosed = new Promise<void>((resolve) => {
      session.once('close', resolve);
    });

    // each request answered by its result, as a router would
    server.on('message', ({ data }, connectionHandle) => {
      const envelope = data as Uint8Array;
      const callId = new DataView(envelope.buffer, envelope.byteOffset).getUint32(4);

      void server.send({ data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId }) }, connectionHandle);
    });
    session.on('error', () => {});

    const overHTTP2 = (headers: Record<string, string>, body?: Uint8Array) => {
      const stream = session.request({
        ':method': 'POST',
        ':path': '/bead',
        'content-type': BEAD_MEDIA_TYPE,
        ...headers,
      });
      const chunks: Buffer[] = [];

      stream.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });
      stream.end(body);

      return Promise.all([
        new Promise<Record<string, unknown>>((resolve) => {
          stream.once('response', resolve);
        }),
        new Promise<number[]>((resolve) => {
          stream.once('end', () => {
            resolve(Array.from(Buffer.concat(chunks)));
          });
        }),
      ]);
    };

    try {
      const [drew] = await overHTTP2({});
      const [asked, answer] = await overHTTP2(
        { [CONNECTION_TOKEN_HEADER]: String(drew[CONNECTION_TOKEN_HEADER]) },
        envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 })
      );

      expect([drew[':status'], asked[':status'], answer]).toEqual([
        201,
        200,
        [...envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1 })],
      ]);

      const drawn = await postHTTPS(port, { headers: {} });
      const called = await postHTTPS(port, {
        body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 3 }),
        headers: { [CONNECTION_TOKEN_HEADER]: String(drawn.headers[CONNECTION_TOKEN_HEADER]) },
      });

      expect([drawn.status, called.status, called.body]).toEqual([
        201,
        200,
        [...envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 3 })],
      ]);
      expect(
        server.clients.map(({ connectionHandle }) => {
          return connectionHandle;
        })
      ).toEqual(['type=HTTP;ip=127.0.0.1;ordinal=1', 'type=HTTP;ip=127.0.0.1;ordinal=2']);

      // an authority that is no host: HTTP/2's stream reset, HTTP/1.1's 400
      expect([
        await resetOf(session, { ':authority': 'localhost:' }),
        (await postHTTPS(port, { headers: { host: 'localhost:' } })).status,
      ]).toEqual([PROTOCOL_ERROR, 400]);
    } finally {
      const before = performance.now();

      await server.stop();
      expect(performance.now() - before).toBeLessThan(5_000);
    }

    // the HTTP/2 session the server held is closed as it stops
    await sessionClosed;
    expect(session.closed).toBe(true);
    await expect(
      new Promise((resolve, reject) => {
        const stream = session.request({ ':method': 'POST', ':path': '/bead' });

        stream.once('error', reject);
        stream.once('response', resolve);
        stream.end();
      })
    ).rejects.toThrow('The session has been destroyed');
  });

  test('draws a connection over HTTP/2 before its empty body ends', async () => {
    const server = createHTTPTransportServer({
      createServer: (listener) => {
        return createSecureServer({ ...TLS_FIXTURE, allowHTTP1: true }, (request, response) => {
          listener(request, response);
        });
      },
    });
    const { port } = await server.start({ address: host, findOpenPort: true });
    const session = connectHTTP2(`https://${host}:${String(port)}`, { ca: TLS_FIXTURE.cert });

    session.on('error', () => {});

    try {
      // its head says its body is empty, and its stream ends later: whether a connect has a body is
      // read from its head, never from an end of stream still to come
      const stream = session.request({
        ':method': 'POST',
        ':path': '/bead',
        'content-type': BEAD_MEDIA_TYPE,
        'content-length': '0',
      });
      const drew = await new Promise<Record<string, unknown>>((resolve) => {
        stream.once('response', resolve);
      });

      expect(drew[':status']).toBe(201);
      stream.end();
    } finally {
      session.close();
      await server.stop();
    }
  });
});

test.describe('createHTTPTransportServer, its edges', () => {
  // Node's own (docs/support.md, "Differences"): the other sides take the same trailer
  test("answers 400 unmarked a chunked request whose trailer names a Content-Length or a Transfer-Encoding, as Node's parser does, and its connection closes", async () => {
    await using started = await startTransport();
    const cancel = Buffer.from(envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 5 })).toString('latin1');

    // a connection for each, which a request cut before its end closes
    for (const trailer of ['Content-Length: 8', 'Transfer-Encoding: chunked']) {
      const { connectionToken } = await connect(started.url, started.server);
      const { read, socket } = await rawSocketOn(portOf(started.url));

      socket.write(
        `POST /bead HTTP/1.1\r\nHost: ${host}\r\nContent-Type: ${BEAD_MEDIA_TYPE}\r\n` +
          `${CONNECTION_TOKEN_HEADER}: ${connectionToken}\r\nTransfer-Encoding: chunked\r\n\r\n` +
          `${cancel.length.toString(16)}\r\n${cancel}\r\n0\r\n${trailer}\r\n\r\n`,
        'latin1'
      );
      await expect
        .poll(() => {
          return read.isClosed;
        })
        .toBe(true);

      expect(read.text).toMatch(/^HTTP\/1\.1 400 /u);
      expect(read.text.toLowerCase()).not.toContain(REFUSAL_HEADER);
    }

    expect(namesOf(started.events, 'message')).toEqual([]);
  });

  // spec 15.12
  test('refuses 400 unmarked a Content-Length beside a Transfer-Encoding, in either order, over HTTP/1.0 too, and closes its connection before a request smuggled behind it is read', async () => {
    await using started = await startTransport();
    const { connectionToken } = await connect(started.url, started.server);
    const cancel = Buffer.from(envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 5 })).toString('latin1');
    // * a connect behind the chunked body, which the Content-Length covers and the
    // Transfer-Encoding leaves to be read as the next request (RFC 9112 §11.2)
    const smuggled = `POST /bead HTTP/1.1\r\nHost: ${host}\r\nContent-Type: ${BEAD_MEDIA_TYPE}\r\nContent-Length: 0\r\n\r\n`;
    const body = `${cancel.length.toString(16)}\r\n${cancel}\r\n0\r\n\r\n${smuggled}`;
    const length = `Content-Length: ${String(body.length)}`;

    for (const [version, framing] of [
      ['HTTP/1.1', `Transfer-Encoding: chunked\r\n${length}`],
      ['HTTP/1.1', `${length}\r\nTransfer-Encoding: chunked`],
      ['HTTP/1.0', `Transfer-Encoding: chunked\r\n${length}`],
    ] as const) {
      const { read, socket } = await rawSocketOn(portOf(started.url));

      socket.write(
        `POST /bead ${version}\r\nHost: ${host}\r\nContent-Type: ${BEAD_MEDIA_TYPE}\r\n` +
          `${CONNECTION_TOKEN_HEADER}: ${connectionToken}\r\n${framing}\r\n\r\n${body}`,
        'latin1'
      );
      await expect
        .poll(() => {
          return read.isClosed;
        })
        .toBe(true);

      // one answer, unmarked
      expect(read.text).toMatch(/^HTTP\/1\.1 400 /u);
      expect(read.text.split('HTTP/1.1 ')).toHaveLength(2);
      expect(read.text.toLowerCase()).not.toContain(REFUSAL_HEADER);
    }

    // neither the cancel handed on, nor the smuggled connect drawn
    expect(namesOf(started.events, 'message')).toEqual([]);
    expect(started.server.clients).toHaveLength(1);
  });

  // spec 15.12; RFC 9112 §6.1
  test("refuses 400 unmarked a Content-Length beside a Transfer-Encoding on a server whose parser is insecureHTTPParser's, in either order, and closes its connection before a request smuggled behind it is read", async () => {
    await using started = await startTransport({
      createServer: (listener) => {
        return createServer({ insecureHTTPParser: true }, listener);
      },
    });
    const { connectionToken } = await connect(started.url, started.server);
    const cancel = Buffer.from(envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 5 })).toString('latin1');
    // * a connect behind the chunked body, which the Content-Length covers and the
    // Transfer-Encoding leaves to be read as the next request (RFC 9112 §11.2)
    const smuggled = `POST /bead HTTP/1.1\r\nHost: ${host}\r\nContent-Type: ${BEAD_MEDIA_TYPE}\r\nContent-Length: 0\r\n\r\n`;
    const body = `${cancel.length.toString(16)}\r\n${cancel}\r\n0\r\n\r\n${smuggled}`;
    const length = `Content-Length: ${String(body.length)}`;

    for (const framing of [
      `Transfer-Encoding: chunked\r\n${length}`,
      `${length}\r\nTransfer-Encoding: chunked`,
    ]) {
      const { read, socket } = await rawSocketOn(portOf(started.url));

      socket.write(
        `POST /bead HTTP/1.1\r\nHost: ${host}\r\nContent-Type: ${BEAD_MEDIA_TYPE}\r\n` +
          `${CONNECTION_TOKEN_HEADER}: ${connectionToken}\r\n${framing}\r\n\r\n${body}`,
        'latin1'
      );
      await expect
        .poll(() => {
          return read.isClosed;
        })
        .toBe(true);

      // one answer, unmarked, which closes its connection
      expect(read.text).toMatch(/^HTTP\/1\.1 400 /u);
      expect(read.text.split('HTTP/1.1 ')).toHaveLength(2);
      expect(read.text.toLowerCase()).toContain('connection: close');
      expect(read.text.toLowerCase()).not.toContain(REFUSAL_HEADER);
    }

    // neither the cancel handed on, nor the smuggled connect drawn
    expect(namesOf(started.events, 'message')).toEqual([]);
    expect(started.server.clients).toHaveLength(1);
  });

  // spec 15.12; RFC 9112 §6.3
  test("refuses 400 unmarked a Transfer-Encoding whose final coding is not chunked on a server whose parser is insecureHTTPParser's, gzip or identity, and closes its connection before a request pipelined behind it is read", async () => {
    await using started = await startTransport({
      createServer: (listener) => {
        return createServer({ insecureHTTPParser: true }, listener);
      },
    });
    const { connectionToken } = await connect(started.url, started.server);
    const cancel = Buffer.from(envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 5 })).toString('latin1');
    // * a connect pipelined behind a chunked body, which a final coding other than chunked leaves
    // unframed: Node's parser hands such a request on under `insecureHTTPParser`
    const pipelined = `POST /bead HTTP/1.1\r\nHost: ${host}\r\nContent-Type: ${BEAD_MEDIA_TYPE}\r\nContent-Length: 0\r\n\r\n`;

    for (const coding of ['gzip', 'identity']) {
      const { read, socket } = await rawSocketOn(portOf(started.url));

      socket.write(
        `POST /bead HTTP/1.1\r\nHost: ${host}\r\nContent-Type: ${BEAD_MEDIA_TYPE}\r\n` +
          `${CONNECTION_TOKEN_HEADER}: ${connectionToken}\r\nTransfer-Encoding: ${coding}\r\n\r\n` +
          `${cancel.length.toString(16)}\r\n${cancel}\r\n0\r\n\r\n${pipelined}`,
        'latin1'
      );
      await expect
        .poll(() => {
          return read.isClosed;
        })
        .toBe(true);

      // one answer, unmarked, which closes its connection
      expect(read.text).toMatch(/^HTTP\/1\.1 400 /u);
      expect(read.text.split('HTTP/1.1 ')).toHaveLength(2);
      expect(read.text.toLowerCase()).toContain('connection: close');
      expect(read.text.toLowerCase()).not.toContain(REFUSAL_HEADER);
    }

    // neither the cancel handed on, nor the pipelined connect drawn
    expect(namesOf(started.events, 'message')).toEqual([]);
    expect(started.server.clients).toHaveLength(1);
  });

  // spec 15.12
  test('refuses 400 unmarked an HTTP/1.0 request carrying a Transfer-Encoding under keep-alive, before its host is judged, and closes its connection before a request pipelined behind it is read', async () => {
    await using started = await startTransport();
    const { connectionToken } = await connect(started.url, started.server);
    const cancel = Buffer.from(envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 5 })).toString('latin1');
    // * a connect pipelined behind the chunked body, on a socket the request asks kept alive
    const pipelined = `POST /bead HTTP/1.1\r\nHost: ${host}\r\nContent-Type: ${BEAD_MEDIA_TYPE}\r\nContent-Length: 0\r\n\r\n`;

    for (const [authority, fields, chunks] of [
      [
        host,
        `${CONNECTION_TOKEN_HEADER}: ${connectionToken}\r\n`,
        `${cancel.length.toString(16)}\r\n${cancel}\r\n`,
      ],
      ['elsewhere.test', '', ''],
    ] as const) {
      const { read, socket } = await rawSocketOn(portOf(started.url));

      socket.write(
        `POST /bead HTTP/1.0\r\nHost: ${authority}\r\nContent-Type: ${BEAD_MEDIA_TYPE}\r\n${fields}` +
          `Connection: keep-alive\r\nTransfer-Encoding: chunked\r\n\r\n${chunks}0\r\n\r\n${pipelined}`,
        'latin1'
      );
      await expect
        .poll(() => {
          return read.isClosed;
        })
        .toBe(true);

      // one answer, unmarked, its connection closed behind it
      expect(read.text).toMatch(/^HTTP\/1\.1 400 /u);
      expect(read.text.split('HTTP/1.1 ')).toHaveLength(2);
      expect(read.text.toLowerCase()).toContain('connection: close');
      expect(read.text.toLowerCase()).not.toContain(REFUSAL_HEADER);
    }

    // neither the cancel handed on, nor the pipelined connect drawn
    expect(namesOf(started.events, 'message')).toEqual([]);
    expect(started.server.clients).toHaveLength(1);
  });

  // spec 15.12
  test('refuses 400 unmarked a request whose Transfer-Encoding lists anything after its first chunked, in one line or two, an empty element among it, before its host is judged, and closes its connection before a request pipelined behind it is read', async () => {
    await using started = await startTransport();
    const { connectionToken } = await connect(started.url, started.server);
    const cancel = Buffer.from(envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 5 })).toString('latin1');
    const pipelined = `POST /bead HTTP/1.1\r\nHost: ${host}\r\nContent-Type: ${BEAD_MEDIA_TYPE}\r\nContent-Length: 0\r\n\r\n`;

    // ! Node's parser refuses each before the transport reads the request; this pins it, so that
    // a Node that hands one on shows here
    for (const [authority, codings] of [
      [host, 'Transfer-Encoding: chunked, chunked'],
      [host, 'Transfer-Encoding: chunked\r\nTransfer-Encoding: chunked'],
      [host, 'Transfer-Encoding: Chunked, CHUNKED'],
      [host, 'Transfer-Encoding: chunked, gzip, chunked'],
      [host, 'Transfer-Encoding: chunked,'],
      ['elsewhere.test', 'Transfer-Encoding: chunked, chunked'],
      ['elsewhere.test', 'Transfer-Encoding: chunked ,  '],
    ] as const) {
      const { read, socket } = await rawSocketOn(portOf(started.url));

      socket.write(
        `POST /bead HTTP/1.1\r\nHost: ${authority}\r\nContent-Type: ${BEAD_MEDIA_TYPE}\r\n` +
          `${CONNECTION_TOKEN_HEADER}: ${connectionToken}\r\n${codings}\r\n\r\n` +
          `${cancel.length.toString(16)}\r\n${cancel}\r\n0\r\n\r\n${pipelined}`,
        'latin1'
      );
      await expect
        .poll(() => {
          return read.isClosed;
        })
        .toBe(true);

      // one answer, unmarked
      expect(read.text).toMatch(/^HTTP\/1\.1 400 /u);
      expect(read.text.split('HTTP/1.1 ')).toHaveLength(2);
      expect(read.text.toLowerCase()).not.toContain(REFUSAL_HEADER);
    }

    // neither the cancel handed on, nor the pipelined connect drawn
    expect(namesOf(started.events, 'message')).toEqual([]);
    expect(started.server.clients).toHaveLength(1);
  });

  // spec 15.12; RFC 9112 §6.1
  test('refuses 400 unmarked a request whose Transfer-Encoding lists a coding before its chunked, in one line or two, before its host is judged, and closes its connection before a request pipelined behind it is read', async () => {
    await using started = await startTransport();
    const { connectionToken } = await connect(started.url, started.server);
    const cancel = Buffer.from(envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 5 }));
    const chunkedOf = (body: Buffer): string => {
      return `${body.length.toString(16)}\r\n${body.toString('latin1')}\r\n0\r\n\r\n`;
    };
    // * a body still gzip-coded once its chunks are read, which no side decodes
    const gzipped = chunkedOf(gzipSync(cancel));
    const plain = chunkedOf(cancel);
    const pipelined = `POST /bead HTTP/1.1\r\nHost: ${host}\r\nContent-Type: ${BEAD_MEDIA_TYPE}\r\nContent-Length: 0\r\n\r\n`;

    for (const [authority, codings, chunks] of [
      [host, 'Transfer-Encoding: gzip, chunked', gzipped],
      [host, 'Transfer-Encoding: x-unknown, chunked', plain],
      [host, 'Transfer-Encoding: gzip\r\nTransfer-Encoding: chunked', gzipped],
      ['elsewhere.test', 'Transfer-Encoding: gzip, chunked', gzipped],
    ] as const) {
      const { read, socket } = await rawSocketOn(portOf(started.url));

      socket.write(
        `POST /bead HTTP/1.1\r\nHost: ${authority}\r\nContent-Type: ${BEAD_MEDIA_TYPE}\r\n` +
          `${CONNECTION_TOKEN_HEADER}: ${connectionToken}\r\n${codings}\r\n\r\n${chunks}${pipelined}`,
        'latin1'
      );
      await expect
        .poll(() => {
          return read.isClosed;
        })
        .toBe(true);

      // one answer, unmarked, with none of the fields every response on the path carries, which
      // closes its connection
      const head = (read.text.split('\r\n\r\n')[0] ?? '').toLowerCase();

      expect(read.text).toMatch(/^HTTP\/1\.1 400 /u);
      expect(read.text.split('HTTP/1.1 ')).toHaveLength(2);
      expect(head).toContain('connection: close');
      expect(head).not.toContain(REFUSAL_HEADER);
      expect(head).not.toMatch(/\r\n(?:cache-control|vary):/u);
    }

    // neither the cancel handed on, nor the pipelined connect drawn
    expect(namesOf(started.events, 'message')).toEqual([]);
    expect(started.server.clients).toHaveLength(1);
  });

  // spec 15.12; RFC 9112 §9.6
  test('serves no request pipelined behind an answer that closes its connection, whatever closes it, and closes that connection', async () => {
    await using started = await startTransport({ exchangeTimeout: 300, maximumBodyBytes: 16 });
    const { connectionToken } = await connect(started.url, started.server);
    const { connectionToken: dropped } = await connect(started.url, started.server);
    const drawn = namesOf(started.events, 'connection').length;
    const bead = `Content-Type: ${BEAD_MEDIA_TYPE}\r\n`;
    const sendOn = (token: string, version: string): string => {
      return `POST /bead ${version}\r\nHost: ${host}\r\n${bead}${CONNECTION_TOKEN_HEADER}: ${token}\r\n`;
    };
    const call = Buffer.from(envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 7 })).toString('latin1');
    // * a connect pipelined behind each, in the same write
    const pipelined = `POST /bead HTTP/1.1\r\nHost: ${host}\r\n${bead}Content-Length: 0\r\n\r\n`;

    for (const [first, status] of [
      // a refusal of a body that still comes, its connection closed in stages
      [`POST /other HTTP/1.1\r\nHost: ${host}\r\nContent-Length: 4\r\n\r\nabcd`, 404],
      // a body declared past maximumBodyBytes, then one past it as it comes
      [`${sendOn(connectionToken, 'HTTP/1.1')}Content-Length: 17\r\n\r\n${'a'.repeat(17)}`, 413],
      [
        `${sendOn(connectionToken, 'HTTP/1.1')}Transfer-Encoding: chunked\r\n\r\n` +
          `11\r\n${'a'.repeat(17)}\r\n0\r\n\r\n`,
        413,
      ],
      // an HTTP/1.0 call kept alive, whose head Node closes for want of a length, then dropped past
      // its exchangeTimeout
      [
        `${sendOn(dropped, 'HTTP/1.0')}Connection: keep-alive\r\n` +
          `Content-Length: ${String(call.length)}\r\n\r\n${call}`,
        200,
      ],
    ] as const) {
      const { read, socket } = await rawSocketOn(portOf(started.url));

      socket.write(`${first}${pipelined}`, 'latin1');
      await expect
        .poll(() => {
          return read.isClosed;
        })
        .toBe(true);

      // one answer, which closes its connection
      expect(read.text).toMatch(new RegExp(`^HTTP/1\\.1 ${String(status)} `, 'u'));
      expect(read.text.split('HTTP/1.1 ')).toHaveLength(2);
      expect(read.text.toLowerCase()).toContain('connection: close');
    }

    // no pipelined connect drawn
    expect(namesOf(started.events, 'connection')).toHaveLength(drawn);
  });

  // RFC 9112 §9.3
  test('serves a request pipelined behind an answer that keeps its connection, in its turn', async () => {
    await using started = await startTransport();
    const { read, socket } = await rawSocketOn(portOf(started.url));

    socket.write(
      `POST /other HTTP/1.1\r\nHost: ${host}\r\nContent-Length: 0\r\n\r\n` +
        `POST /bead HTTP/1.1\r\nHost: ${host}\r\nContent-Type: ${BEAD_MEDIA_TYPE}\r\nContent-Length: 0\r\n\r\n`,
      'latin1'
    );
    await expect
      .poll(() => {
        return read.text.split('HTTP/1.1 ').length;
      })
      .toBe(3);
    socket.end();

    // the refusal, then the connect it drew
    expect(read.text).toMatch(/^HTTP\/1\.1 404 [^]*HTTP\/1\.1 201 /u);
    expect(started.server.clients).toHaveLength(1);
  });

  // spec 15.12; RFC 9112 §3.2; RFC 3986 §3.2.2
  test('answers 400 unmarked a Host whose brackets hold no IPv6 address and closes its connection, whatever its hosts', async () => {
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

    for (const hosts of [['*'], ['bead.test']]) {
      await using started = await startTransport({ hosts });
      const answers: unknown[] = [];

      for (const authority of authorities) {
        answers.push([
          authority,
          await closingAnswerOf(portOf(started.url), rawConnectOf(authority)),
        ]);
      }

      expect(answers).toEqual(
        authorities.map((authority) => {
          return [authority, [400, null]];
        })
      );
      // brackets that hold one are a host
      expect(
        (
          await rawAnswerOf(
            portOf(started.url),
            rawConnectOf('[::1.2.3.4]', 'Connection: close\r\n')
          )
        ).answer
      ).toEqual([201, null]);
      expect(started.server.clients).toHaveLength(1);
    }
  });

  // docs/support.md
  test("answers over HTTP/1.1 what its platform's parser reads its own way as that platform does", async () => {
    await using started = await startTransport();
    const port = portOf(started.url);
    const answers: unknown[] = [];

    for (const [line, authority] of [
      ['POST /bead HTTP/1.1', '[::]'],
      ['POST http://localhost:65536/bead HTTP/1.1', 'localhost'],
      ['POST http://~/bead HTTP/1.1', 'localhost'],
      ['POST * HTTP/1.1', 'localhost'],
      ['POST /bead  HTTP/1.1', 'localhost'],
      ['POST /bead HTTP/2.0', 'localhost'],
      ['POST /bead HTTP/1.2', 'localhost'],
    ] as const) {
      const { answer } = await rawAnswerOf(
        port,
        `${line}\r\nHost: ${authority}\r\nContent-Type: ${BEAD_MEDIA_TYPE}\r\n` +
          'Content-Length: 0\r\nConnection: close\r\n\r\n'
      );

      answers.push([line, ...answer]);
    }

    expect(answers).toEqual([
      ['POST /bead HTTP/1.1', 201, null],
      ['POST http://localhost:65536/bead HTTP/1.1', 201, null],
      ['POST http://~/bead HTTP/1.1', 403, 'host-refused'],
      ['POST * HTTP/1.1', 404, 'path-unknown'],
      ['POST /bead  HTTP/1.1', 201, null],
      ['POST /bead HTTP/2.0', 201, null],
      ['POST /bead HTTP/1.2', 400, null],
    ]);
  });

  // docs/support.md
  test('answers a CONNECT at an HTTP address as its platform hands it on', async () => {
    await using started = await startTransport();

    // ! Node's server listens for no connect here, and closes the socket with no byte
    for (const target of ['/bead', 'localhost:80']) {
      const { read, socket } = await rawSocketOn(portOf(started.url));

      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: localhost:80\r\n\r\n`);
      await expect
        .poll(() => {
          return read.isClosed;
        })
        .toBe(true);
      expect(read.text, target).toBe('');
    }

    await using secure = await startSecure();

    // over HTTP/2, Node answers it itself
    const stream = secure.session.request({ ':authority': 'localhost', ':method': 'CONNECT' });
    const [response] = (await once(stream, 'response')) as [Record<string, unknown>];

    expect([response[':status'], response[REFUSAL_HEADER]]).toEqual([405, undefined]);
    stream.destroy();
  });

  // RFC 9112 §3.2; spec 15.12
  test("serves no request whose target is in none of HTTP's four forms", async () => {
    await using started = await startTransport();
    const port = portOf(started.url);
    const connectTo = (target: string): string => {
      return (
        `POST ${target} HTTP/1.1\r\nHost: localhost\r\nContent-Type: ${BEAD_MEDIA_TYPE}\r\n` +
        'Content-Length: 0\r\nConnection: close\r\n\r\n'
      );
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
      answers.push([target, await closingAnswerOf(port, connectTo(target))]);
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
    expect(started.server.clients).toHaveLength(0);
    expect((await rawAnswerOf(port, connectTo('http://localhost/bead'))).answer).toEqual([
      201,
      null,
    ]);
  });

  // spec 15.12; RFC 9110 §8.6
  test('answers 400 unmarked a Content-Length past 2⁶³ − 1, before its host is judged, and closes its connection', async () => {
    await using started = await startTransport();
    const connectOf = (length: string, fields = ''): string => {
      return (
        `POST /bead HTTP/1.1\r\nHost: elsewhere.test\r\nContent-Type: ${BEAD_MEDIA_TYPE}\r\n` +
        `${fields}Content-Length: ${length}\r\n\r\n`
      );
    };

    // 2⁶³ − 1 is a length: the host is judged
    expect(
      (
        await rawAnswerOf(
          portOf(started.url),
          connectOf('9223372036854775807', 'Connection: close\r\n')
        )
      ).answer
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
      answers.push(await closingAnswerOf(portOf(started.url), connectOf(length)));
    }

    expect(answers).toEqual(
      Array.from({ length: 7 }, () => {
        return [400, null];
      })
    );
    expect(started.server.clients).toHaveLength(0);
  });

  // spec 15.12; RFC 9112 §9.3
  test('stops reading requests pipelined behind a held listen, and keeps its socket', async () => {
    await using started = await startTransport();
    const drawn = await post(started.url, { headers: { [LISTEN_HEADER]: '?1' } });
    const connectionToken = drawn.headers.get(CONNECTION_TOKEN_HEADER) ?? '';
    const { read, socket } = await rawSocketOn(portOf(started.url));

    // * a listen held 30 s, then a thousand requests pipelined behind it at a time, until a write is
    // not taken
    socket.write(listenOf(connectionToken, 30_000), 'latin1');

    const taken = await takenUntilStalled(
      socket,
      `GET /other HTTP/1.1\r\nHost: ${host}\r\n\r\n`.repeat(1_000)
    );

    const stalledAt = taken.octets;

    expect(stalledAt).toBeLessThan(MOST_TAKEN);

    // its socket neither ended nor reset, nothing more taken of it, and the transport still serves
    await sleep(1_000);
    await settled();

    expect([read.isClosed, taken.octets]).toEqual([false, stalledAt]);
    expect((await post(started.url)).status).toBe(201);
    socket.destroy();
  });

  // spec 15.12: a listen's answer frees its place even when the read stop hides its client's close
  test('frees a listen within maximumWait once its client leaves with requests pipelined past the read stop', async () => {
    const clock = createTestClock();
    await using started = await startTransport({ clock, maximumWait: 1_000 });
    const drawn = await post(started.url, { headers: { [LISTEN_HEADER]: '?1' } });
    const connectionToken = drawn.headers.get(CONNECTION_TOKEN_HEADER) ?? '';
    const { read, socket } = await rawSocketOn(portOf(started.url));

    try {
      socket.write(listenOf(connectionToken, 60_000), 'latin1');
      await expect
        .poll(() => {
          return started.server.gauges().counts['listens'];
        })
        .toBe(1);
      expect(
        clock.armed.some(({ delay }) => {
          return delay === 1_000;
        })
      ).toBe(true);

      const taken = await takenUntilStalled(
        socket,
        `GET /other HTTP/1.1\r\nHost: ${host}\r\n\r\n`.repeat(1_000)
      );

      expect(taken.octets).toBeLessThan(MOST_TAKEN);
      expect(read.isClosed).toBe(false);
      socket.destroy();
      clock.tick(1_000);
      await expect
        .poll(() => {
          return started.server.gauges().counts['listens'];
        })
        .toBe(0);

      const gauges = started.server.gauges();

      expect([
        gauges.counts['connections'],
        gauges.counts['waitingExchanges'],
        gauges.counts['bodyBytes'],
      ]).toEqual([1, 0, 0]);
      expect(gauges.anomalies).toEqual([]);
      const next = await fetch(started.url, {
        headers: {
          [CONNECTION_TOKEN_HEADER]: connectionToken,
          [AFTER_HEADER]: '0',
          [WAIT_HEADER]: '0',
        },
      });

      expect(next.status).toBe(204);
      await started.server.stop();
      expect(started.server.gauges().counts['connections']).toBe(0);
    } finally {
      socket.destroy();
    }
  });

  // spec 15.12; RFC 9112 §9.3
  test('answers every request pipelined behind a held listen in its turn once the listen ends, and keeps its socket', async () => {
    await using started = await startTransport();
    const drawn = await post(started.url, { headers: { [LISTEN_HEADER]: '?1' } });
    const connectionToken = drawn.headers.get(CONNECTION_TOKEN_HEADER) ?? '';
    const { read, socket } = await rawSocketOn(portOf(started.url));

    await pipelinedBehindListen({ connectionToken, read, socket });
  });

  // spec 15.12; RFC 9112 §9.3
  test('answers every request pipelined behind a held listen over TLS in its turn once the listen ends', async () => {
    await using started = await startSecure();
    const drawn = await postHTTPS(started.port, { headers: { [LISTEN_HEADER]: '?1' } });
    const connectionToken = String(drawn.headers[CONNECTION_TOKEN_HEADER] ?? '');
    const socket = connectTestTLS({
      ALPNProtocols: ['http/1.1'],
      ca: TLS_FIXTURE.cert,
      host,
      port: started.port,
      servername: 'localhost',
    });
    const read = { isClosed: false, text: '' };

    socket.on('data', (chunk: Buffer) => {
      read.text += chunk.toString('latin1');
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      read.isClosed = true;
    });
    await once(socket, 'secureConnect');

    // * Node's TLS socket reaches its parser by its `data` events, never consumed by it
    await pipelinedBehindListen({ connectionToken, read, socket });
  });

  // spec 15.12; docs/support.md, Differences, platform row `What a server reads of an HTTP/1.1
  // socket behind the answer under way, and when it sees its client leave`
  test('resets a socket whose listen is held past headersTimeout with more requests pipelined behind it than it holds unserved, a head cut across its reads still timed', async () => {
    const parsed = { count: 0 };

    await using started = await startTransport({
      createServer: (listener) => {
        const server = createServer(listener);

        server.on('request', () => {
          parsed.count += 1;
        });

        return server;
      },
      headersTimeout: 1_000,
    });
    const drawn = await post(started.url, { headers: { [LISTEN_HEADER]: '?1' } });
    const connectionToken = drawn.headers.get(CONNECTION_TOKEN_HEADER) ?? '';
    const { read, socket } = await rawSocketOn(portOf(started.url));
    const other = `GET /other HTTP/1.1\r\nHost: ${host}\r\n\r\n`;

    parsed.count = 0;

    // * a listen held 8 s and 40 requests behind it in one read, its socket's read stopped past 32,
    // then the start of a head, which Node's parser holds; its end written once that read was
    // parsed, and never read
    socket.write(
      `${listenOf(connectionToken, 8_000)}${other.repeat(40)}GET /other HTTP/1.1\r\n`,
      'latin1'
    );
    await expect
      .poll(() => {
        return parsed.count;
      })
      .toBe(41);
    socket.write(`Host: ${host}\r\n\r\n`, 'latin1');

    // Node's head timer, judged each second, ends the socket before the listen does
    await expect
      .poll(
        () => {
          return read.isClosed;
        },
        { timeout: 6_000 }
      )
      .toBe(true);
    expect(statusesOf(read.text)).not.toContain('204');
  });

  // spec 15.12; RFC 9110 §8.6; RFC 9112 §9.3
  test("writes content-length: 0 on an empty answer but a 204 or a HEAD's, and keeps an HTTP/1.0 connection kept alive behind each", async () => {
    await using started = await startTransport();
    const { connectionToken } = await connect(started.url, started.server);
    const bead = `Content-Type: ${BEAD_MEDIA_TYPE}\r\n`;
    const pipelined = `POST /bead HTTP/1.1\r\nHost: ${host}\r\n${bead}Content-Length: 0\r\n\r\n`;
    const kept = 'Connection: keep-alive\r\n';
    const cancel = Buffer.from(envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 5 })).toString('latin1');

    // each answer's length: 0, none on a 204 or a HEAD's
    for (const [first, status, lengths] of [
      [
        `POST /bead HTTP/1.0\r\nHost: ${host}\r\n${bead}${kept}Content-Length: 0\r\n\r\n`,
        '201',
        ['0'],
      ],
      [`HEAD /bead HTTP/1.0\r\nHost: ${host}\r\n${kept}\r\n`, '405', [undefined]],
      [`GET /other HTTP/1.0\r\nHost: ${host}\r\n${kept}\r\n`, '404', ['0']],
      [
        `POST /bead HTTP/1.0\r\nHost: ${host}\r\n${bead}${kept}` +
          `${CONNECTION_TOKEN_HEADER}: ${connectionToken}\r\n` +
          `Content-Length: ${String(cancel.length)}\r\n\r\n${cancel}`,
        '204',
        [undefined],
      ],
    ] as const) {
      const { read, socket } = await rawSocketOn(portOf(started.url));
      const statuses = (): string[] => {
        return [...read.text.matchAll(/HTTP\/1\.[01] (\d{3}) /gu)].map(([, each]) => {
          return each ?? '';
        });
      };

      socket.write(`${first}${pipelined}`, 'latin1');
      await expect.poll(statuses).toHaveLength(2);
      socket.end();

      // the empty answer, kept alive, then the connect behind it
      const [answer = ''] = read.text.split(/(?=HTTP\/1\.[01] \d{3} )/u);

      expect(statuses()).toEqual([status, '201']);
      expect(lengths).toContain(/\r\ncontent-length: (\S*)\r\n/iu.exec(answer)?.[1]);
      expect(answer.toLowerCase()).not.toContain('transfer-encoding');
      expect(read.text.toLowerCase()).not.toContain('connection: close');
    }
  });

  // spec 15.12; RFC 9112 §9.6
  test('answers a request that carries close with its own answer, and reads nothing behind it', async () => {
    await using started = await startTransport();
    const { connectionToken } = await connect(started.url, started.server);
    const drawn = namesOf(started.events, 'connection').length;
    const bead = `Content-Type: ${BEAD_MEDIA_TYPE}\r\n`;
    const sendOn = `POST /bead HTTP/1.1\r\nHost: ${host}\r\n${bead}${CONNECTION_TOKEN_HEADER}: ${connectionToken}\r\nConnection: close\r\n`;
    const cancel = Buffer.from(envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 5 })).toString('latin1');
    // * a connect pipelined behind each, in the same write
    const pipelined = `POST /bead HTTP/1.1\r\nHost: ${host}\r\n${bead}Content-Length: 0\r\n\r\n`;

    for (const [first, status] of [
      [`${sendOn}Content-Length: ${String(cancel.length)}\r\n\r\n${cancel}`, '204'],
      [`${sendOn}Content-Length: 5\r\n\r\nabcde`, '400'],
      [`GET /other HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`, '404'],
    ] as const) {
      const { read, socket } = await rawSocketOn(portOf(started.url));

      socket.write(`${first}${pipelined}`, 'latin1');
      await expect
        .poll(() => {
          return read.isClosed;
        })
        .toBe(true);

      // its own answer alone, which closes its connection
      expect(read.text).toMatch(new RegExp(`^HTTP/1\\.1 ${status} `, 'u'));
      expect(read.text.split('HTTP/1.1 ')).toHaveLength(2);
      expect(read.text.toLowerCase()).toContain('connection: close');
    }

    // no pipelined connect drawn
    expect(namesOf(started.events, 'connection')).toHaveLength(drawn);
  });

  test('is secure under TLS whatever it listens on, or on a loopback host alone, and carries no credential toward a connection', async () => {
    const securedBy = async ({ address, isTls }: { address: string; isTls: boolean }) => {
      const fake = createFakeHTTPServer({ address: { address, port: 50_000 } });
      const server = createHTTPTransportServer({
        createServer: (listener, options) => {
          const created = fake.createServer(listener, options);

          // a server under TLS has its contexts, as Node's https server does
          return isTls ? Object.assign(created, { addContext: () => {} }) : created;
        },
      });
      const starting = server.start({ address, port: 50_000 });

      fake.listen();
      await starting;

      try {
        const drawn = 'type=HTTP;ip=192.0.2.9;ordinal=1' as const;

        return [server.carriesCredential(drawn), server.isSecure(drawn)];
      } finally {
        await server.stop();
      }
    };

    expect(
      await Promise.all([
        securedBy({ address: '192.0.2.1', isTls: true }),
        securedBy({ address: '192.0.2.1', isTls: false }),
        securedBy({ address: '0.0.0.0', isTls: true }),
        securedBy({ address: '0.0.0.0', isTls: false }),
        securedBy({ address: '127.0.0.1', isTls: false }),
      ])
    ).toEqual([
      [false, true],
      [false, false],
      [false, true],
      [false, false],
      [false, true],
    ]);
  });

  test('is secure as its application says what stands in front of it, whatever it listens on, and by what it listens on when it says nothing', async () => {
    const securedBy = async ({
      address,
      isTls = false,
      secure,
    }: {
      address: string;
      isTls?: boolean;
      secure?: boolean;
    }) => {
      const fake = createFakeHTTPServer({ address: { address, port: 50_000 } });
      const server = createHTTPTransportServer({
        createServer: (listener, options) => {
          const created = fake.createServer(listener, options);

          return isTls ? Object.assign(created, { addContext: () => {} }) : created;
        },
        ...(secure === undefined ? {} : { secure }),
      });
      const starting = server.start({ address, port: 50_000 });

      fake.listen();
      await starting;

      try {
        return server.isSecure('type=HTTP;ip=192.0.2.9;ordinal=1');
      } finally {
        await server.stop();
      }
    };

    expect(
      await Promise.all([
        securedBy({ address: '127.0.0.1' }),
        securedBy({ address: '0.0.0.0' }),
        // TLS terminated before it, on another host
        securedBy({ address: '0.0.0.0', secure: true }),
        // a proxy on the machine, or a server of its own under TLS, that serves the network in the
        // clear
        securedBy({ address: '127.0.0.1', secure: false }),
        securedBy({ address: '192.0.2.1', isTls: true, secure: false }),
        securedBy({ address: '127.0.0.1', secure: true }),
        securedBy({ address: '0.0.0.0', isTls: true, secure: false }),
        securedBy({ address: '0.0.0.0', secure: false }),
      ])
    ).toEqual([true, false, true, false, false, true, false, false]);

    for (const [secure, expected] of [
      [undefined, false],
      [true, true],
      [false, false],
    ] as const) {
      const unbound = createHTTPTransportServer({
        createServer: (listener) => {
          return createServer(listener);
        },
        ...(secure === undefined ? {} : { secure }),
      });

      try {
        expect(unbound.isSecure('type=HTTP;ip=192.0.2.9;ordinal=1')).toBe(expected);
      } finally {
        await unbound.stop();
      }
    }
  });

  test('listens on the port it was asked for, reports it when the server reports none, takes a late error as its own, and closes its sessions as it stops', async () => {
    const fake = createFakeHTTPServer({ address: null });
    const server = createHTTPTransportServer({ createServer: fake.createServer });
    const errors: [string, string | undefined][] = [];
    const starting = server.start({ address: host, port: 4_321 });
    let closed = 0;

    fake.listen();

    await expect(starting).resolves.toEqual({ address: host, port: 4_321 });
    expect(fake.servers[0]?.listened).toEqual([4_321, host]);

    server.on('error', (error, connectionHandle) => {
      errors.push([error.message, connectionHandle]);
    });
    fake.servers[0]?.emit('error', new Error('late'));

    // an HTTP/2 session is kept until it ends, or the server stops
    const sessionOf = () => {
      const session = Object.assign(new EventEmitter(), {
        close: () => {
          closed += 1;
          // as Node's ends, with nothing under way
          session.emit('close');
        },
        destroy: () => {},
      });

      return session;
    };
    const ended = sessionOf();

    fake.servers[0]?.emit('session', ended);
    fake.servers[0]?.emit('session', sessionOf());

    expect(server.gauges().counts['http2Sessions']).toBe(2);

    ended.emit('close');

    expect(errors).toEqual([['late', undefined]]);
    expect(server.isOpen()).toBe(true);
    expect(server.gauges().counts['http2Sessions']).toBe(1);

    await server.stop();

    expect([fake.servers[0]?.closes, closed]).toEqual([1, 1]);
  });

  test('an error before listening, or an abort, rejects the start and closes what was opened', async () => {
    const failing = createFakeHTTPServer();
    const server = createHTTPTransportServer({ createServer: failing.createServer });
    const refused = new Error('EADDRINUSE');
    const starting = server.start({ port: 4_321 });

    failing.servers[0]?.emit('error', refused);

    await expect(starting).rejects.toBe(refused);
    expect([failing.servers[0]?.closes, server.isClosed()]).toEqual([1, true]);

    const restarted = server.start({ findOpenPort: true });

    await failing.listenEach(2);
    expect((await restarted).port).not.toBe(4_321);
    await server.stop();

    const aborting = createFakeHTTPServer();
    const aborted = createHTTPTransportServer({ createServer: aborting.createServer });
    const controller = new AbortController();
    const abortedStart = aborted.start({ port: 4_321, signal: controller.signal });

    controller.abort();

    await expect(abortedStart).rejects.toBeInstanceOf(CancelError);
    expect([aborting.servers[0]?.closes, aborted.isClosed()]).toEqual([1, true]);

    const resumed = aborted.start({ findOpenPort: true });

    await aborting.listenEach(2);
    expect((await resumed).port).not.toBe(0);
    await aborted.stop();

    // a signal cancelled before the start opens nothing
    const cancelled = createFakeHTTPServer();
    const before = createHTTPTransportServer({ createServer: cancelled.createServer });
    const signal = AbortSignal.abort();

    await expect(before.start({ port: 4_321, signal })).rejects.toBeInstanceOf(CancelError);
    expect([cancelled.servers.length, before.isClosed()]).toEqual([0, true]);

    const retrying = before.start({ findOpenPort: true });

    await cancelled.listenEach(2);
    expect((await retrying).port).not.toBe(0);
    await before.stop();
  });

  // spec 15.12
  test('hands on no request whose socket was reset, which no longer reports its address: lost with its connection', async () => {
    const { connectScripted, events, fake, server } = await startScripted();

    // over HTTP/2: its own end alone, then closed, then its stream destroyed
    for (const socket of [
      { localAddress: '127.0.0.1' },
      { readyState: 'closed' },
      { destroyed: true },
    ]) {
      const { connectionToken } = connectScripted();
      const { request } = fake.exchange({
        headers: {
          'content-type': BEAD_MEDIA_TYPE,
          host: 'bead.localhost',
          [CONNECTION_TOKEN_HEADER]: connectionToken,
        },
        httpVersionMajor: 2,
        socket,
      });

      fake.feed(request, [envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 })]);

      expect(
        events.filter(([name]) => {
          return name === 'message';
        })
      ).toEqual([]);
      expect(server.clients).toEqual([]);
    }

    await server.stop();
  });

  // spec 15.1
  test('hands on with no address a call that comes over a Unix socket, its connection kept', async () => {
    const { connectScripted, fake, server } = await startScripted();
    const { connectionHandle, connectionToken } = connectScripted();
    const handed: unknown[] = [];

    server.on('message', ({ clientAddress }, handle) => {
      handed.push([clientAddress, handle]);
    });

    const { request } = fake.exchange({
      headers: { 'content-type': BEAD_MEDIA_TYPE, [CONNECTION_TOKEN_HEADER]: connectionToken },
      // what Node gives of one, open
      socket: { readyState: 'open' },
    });

    fake.feed(request, [envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 })]);

    expect(handed).toEqual([[undefined, connectionHandle]]);
    expect(
      server.clients.map((client) => {
        return client.connectionHandle;
      })
    ).toEqual([connectionHandle]);
    await server.stop();
  });

  // spec 15.12
  test("takes a client's address from X-Forwarded-For only from a proxy it names, and bounds the connections of each address", async () => {
    const { connectScripted, fake, server } = await startScripted({
      maximumConnectionsPerAddress: 1,
      trustedProxies: ['127.0.0.1'],
    });
    const behind = { remoteAddress: '127.0.0.1', remotePort: 40_001 };
    const drawOf = (forwarded: string, socket = behind) => {
      const { response } = fake.exchange({
        headers: { 'content-type': BEAD_MEDIA_TYPE, 'x-forwarded-for': forwarded },
        socket,
      });

      return [response.status, server.clients.at(-1)?.connectionHandle];
    };

    expect(drawOf('203.0.113.9, 198.51.100.7')).toEqual([
      201,
      'type=HTTP;ip=198.51.100.7;ordinal=1',
    ]);
    // one address, one connection
    expect(drawOf('198.51.100.7')[0]).toBe(503);
    // what is no address is not taken, nor what a peer it does not name forwards
    expect(drawOf('evil;ordinal=1')).toEqual([201, 'type=HTTP;ip=127.0.0.1;ordinal=2']);
    expect(drawOf('1')[0]).toBe(503);
    expect(drawOf('192.0.2.1', { remoteAddress: '127.0.0.2', remotePort: 1 })).toEqual([
      201,
      'type=HTTP;ip=127.0.0.2;ordinal=3',
    ]);
    expect(drawOf('192.0.2.1', { remoteAddress: '10.0.0.3', remotePort: 1 })).toEqual([
      201,
      'type=HTTP;ip=10.0.0.3;ordinal=4',
    ]);

    // a socket gone before its address was read cannot connect; one with no port is port 0
    expect(
      fake.exchange({ headers: { 'content-type': BEAD_MEDIA_TYPE }, socket: {} }).response.status
    ).toBe(400);
    connectScripted({ socket: { remoteAddress: '10.0.0.4' } });

    expect(server.clients.at(-1)?.port).toBe(0);

    // and a refusal of its own to one with no port is told port 0
    const ports: number[] = [];

    server.on('refusal', ({ port }) => {
      ports.push(port);
    });
    fake.exchange({
      headers: { 'content-type': 'text/plain' },
      socket: { remoteAddress: '10.0.0.5' },
    });

    expect(ports).toEqual([0]);
    await server.stop();
  });

  // spec 15.12
  test('gauges the connections its busiest address holds against maximumConnectionsPerAddress, which its health warns on at 80%', async () => {
    const { connectScripted, fake, server } = await startScripted({
      maximumConnectionsPerAddress: 5,
    });
    const none = { anomalies: [], ceilings: {}, counts: {}, orphans: 0 };
    // a proxy no trustedProxies entry holds: every client behind it is its address
    const proxy = '10.0.0.3';
    let remotePort = 40_000;
    const draw = (remoteAddress: string) => {
      remotePort += 1;
      connectScripted({ socket: { remoteAddress, remotePort } });
    };
    const checkOf = () => {
      const gauges = server.gauges();

      return healthOf({
        router: none,
        server: none,
        sessions: none,
        transport: layerGaugesOf(gauges, gauges.connectionHandles),
      }).checks['transport:largestAddressConnections'];
    };

    expect([
      server.gauges().counts['largestAddressConnections'],
      server.gauges().ceilings['largestAddressConnections'],
    ]).toEqual([0, 5]);

    for (const remoteAddress of [proxy, proxy, proxy, '10.0.0.4']) {
      draw(remoteAddress);
    }

    expect(checkOf()).toEqual([{ observedValue: 3, output: '3 of 5', status: 'pass' }]);
    // the busiest address at 80% of its ceiling warns, before its first 503
    draw(proxy);
    expect(checkOf()).toEqual([{ observedValue: 4, output: '4 of 5', status: 'warn' }]);
    draw(proxy);

    const { response } = fake.exchange({
      headers: { 'content-type': BEAD_MEDIA_TYPE },
      socket: { remoteAddress: proxy, remotePort: 1 },
    });

    expect([response.status, response.headers?.[REFUSAL_HEADER], checkOf()]).toEqual([
      503,
      HTTP_REFUSALS.BUSY,
      [{ observedValue: 5, output: '5 of 5', status: 'warn' }],
    ]);
    await server.stop();
    expect(server.gauges().counts['largestAddressConnections']).toBe(0);
  });

  test('names a client that comes over IPv4 to a dual-stack listener by its IPv4 address', async () => {
    const server = createHTTPTransportServer({
      createServer: (listener) => {
        return createServer(listener);
      },
      trustedProxies: ['127.0.0.1'],
    });
    const { port } = await server.start({ address: '::', findOpenPort: true });
    const url = `http://${host}:${String(port)}/bead`;

    try {
      const drawn = await connect(url, server);
      // the socket's address, IPv4 mapped into IPv6, read as the loopback the proxy it names comes
      // from
      const forwarded = await post(url, { headers: { 'x-forwarded-for': '203.0.113.9' } });

      expect(forwarded.status).toBe(201);
      expect(server.clients).toMatchObject([
        { address: host, connectionHandle: drawn.connectionHandle },
        { address: '203.0.113.9', connectionHandle: 'type=HTTP;ip=203.0.113.9;ordinal=2' },
      ]);
      expect(drawn.connectionHandle).toBe('type=HTTP;ip=127.0.0.1;ordinal=1');
    } finally {
      await server.stop();
    }
  });

  test("lets a burial lapse, buries only the client's call ids and so many of them, and answers a body still coming as its connection closes", async () => {
    const clock = createTestClock();
    // a body's grace apart from a burial's, so the burials are counted alone
    const { connectScripted, events, exchangeOf, fake, server } = await startScripted({
      bodyGracePeriod: 6_000,
      clock,
      maximumWaitingExchanges: 2,
    });
    const { connectionHandle, connectionToken } = connectScripted();

    // a cancel before its request, whose burial lapses on its clock: the request that comes after
    // goes on
    const firstCancel = exchangeOf(connectionToken);

    fake.feed(firstCancel.request, [envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 5 })]);
    expect(firstCancel.response.status).toBe(204);
    expect(server.gauges().counts['buriedCallIds']).toBe(1);
    expect(
      clock.armed.filter(({ delay }) => {
        return delay === BURIAL_MILLISECONDS;
      })
    ).toHaveLength(1);
    clock.tick(BURIAL_MILLISECONDS);
    expect(server.gauges().counts['buriedCallIds']).toBe(0);

    // an even call id is no client's, and two burials are all a connection holds here
    for (const callId of [2, 7, 9, 11]) {
      const cancel = exchangeOf(connectionToken);

      fake.feed(cancel.request, [envelopeOf(ENVELOPE_KINDS.CANCEL, { callId })]);
      expect(cancel.response.status).toBe(204);
    }

    expect(server.gauges().counts['buriedCallIds']).toBe(2);

    const burials = clock.armed.filter(({ delay }) => {
      return delay === BURIAL_MILLISECONDS;
    }).length;

    const late = exchangeOf(connectionToken);

    fake.feed(late.request, [envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 5 })]);
    // its head, once it waited 40 ms for its answer (spec 15.7)
    clock.tick(HEAD_DELAY_MILLISECONDS);

    expect([late.response.status, burials]).toEqual([200, 3]);

    // a cancel still coming as its connection closes learns the connection is gone
    const coming = exchangeOf(connectionToken, { 'content-length': '16' });

    coming.request.emit('data', envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 13 }));
    await server.close(connectionHandle);
    fake.feed(coming.request, [new Uint8Array(8)]);

    expect([
      late.response.isDestroyed,
      coming.response.status,
      coming.response.headers?.[REFUSAL_HEADER],
    ]).toEqual([true, 404, HTTP_REFUSALS.CONNECTION_UNKNOWN]);
    expect(namesOf(events, 'close')).toEqual([['close', true, connectionHandle]]);
    await server.stop();
  });

  test('closes, as lost, a connection whose request waited past its timeout, and one idle past its own, never while an exchange is under way', async () => {
    const clock = createTestClock();
    const started = await startScripted({
      clock,
      exchangeTimeout: 1_000,
      inactivityTimeout: 2_000,
    });
    const { connectScripted, events, exchangeOf, fake, server } = started;

    try {
      const unanswered = connectScripted();
      const idle = connectScripted();
      const asking = exchangeOf(unanswered.connectionToken);

      fake.feed(asking.request, [envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 })]);

      // one idle timer per connection as drawn; the one asking lost its own as its exchange came,
      // and its body's pace, armed at its head and again at its bytes, went once it was whole; its
      // exchange timer counts from its hand-off, its head's 40 ms first (spec 15.7)
      const delays = clock.armed.map(({ delay }) => {
        return delay;
      });

      expect(delays).toEqual([
        2_000,
        2_000,
        BODY_GRACE_PERIOD,
        BODY_GRACE_PERIOD,
        HEAD_DELAY_MILLISECONDS,
      ]);
      expect(clock.cleared).toEqual(
        [0, 2, 3].map((index) => {
          return clock.armed[index]?.handle;
        })
      );

      // its head goes, and the rest of its timeout is armed
      clock.tick(HEAD_DELAY_MILLISECONDS);

      expect([asking.response.status, clock.armed.at(-1)?.delay]).toEqual([
        200,
        1_000 - HEAD_DELAY_MILLISECONDS,
      ]);

      clock.tick(999 - HEAD_DELAY_MILLISECONDS);

      expect(namesOf(events, 'close')).toEqual([]);

      clock.tick(1_001);

      expect(asking.response.isDestroyed).toBe(true);
      expect(namesOf(events, 'close')).toEqual([
        ['close', false, unanswered.connectionHandle],
        ['close', false, idle.connectionHandle],
      ]);
    } finally {
      await server.stop();
    }
  });

  test('keeps a connection whose refused exchange lost its socket, and closes one whose answer could not be written', async () => {
    const { connectScripted, events, exchangeOf, fake, server } = await startScripted();
    const { connectionHandle, connectionToken } = connectScripted();
    const refused = exchangeOf(connectionToken);

    refused.response.isFinishing = false;
    fake.feed(refused.request, [envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 2 })]);
    refused.response.close();

    expect([refused.response.status, namesOf(events, 'close')]).toEqual([400, []]);

    const asking = exchangeOf(connectionToken);

    fake.feed(asking.request, [envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 })]);
    asking.response.isFinishing = false;

    const sending = server.send(
      { data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1 }) },
      connectionHandle
    );

    asking.response.close();

    await expect(sending).rejects.toThrow('the exchange closed before its answer went out');

    // a request that failed as it came lets go of what it held, and its connection is lost
    const broken = exchangeOf(connectionToken);

    broken.request.emit('data', envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 3 }));
    broken.request.emit('error', new Error('reset'));
    broken.response.close();

    expect(namesOf(events, 'close')).toEqual([['close', false, connectionHandle]]);
    await server.stop();
  });

  test('bounds the exchanges under way on one connection, bodies still coming included, and closes it once, however many it loses after', async () => {
    const { connectScripted, events, exchangeOf, server } = await startScripted({
      maximumWaitingExchanges: 1,
    });
    const { connectionHandle, connectionToken } = connectScripted();
    // two bodies still coming, their prefix unread: under way, waiting for nothing yet
    const first = exchangeOf(connectionToken);
    const second = exchangeOf(connectionToken);
    const third = exchangeOf(connectionToken);

    expect([third.response.status, third.response.headers?.[REFUSAL_HEADER]]).toEqual([
      429,
      HTTP_REFUSALS.BUSY,
    ]);

    // closed, then each body's socket gone: the connection closes once
    await server.close(connectionHandle);
    first.response.close();
    second.response.close();

    expect(namesOf(events, 'close')).toEqual([['close', true, connectionHandle]]);
    await server.stop();
  });

  test('closes the socket behind a refusal of a body it will not read, over HTTP/1 alone', async () => {
    const { fake, server } = await startScripted();
    const headersOf = (httpVersionMajor: number, headers: Record<string, string>) => {
      return fake.exchange({
        headers: { 'content-type': 'text/plain', ...headers },
        httpVersionMajor,
      }).response.headers;
    };

    // a 400 is a refusal too
    const malformed = headersOf(1, {
      'content-length': '8',
      'content-type': BEAD_MEDIA_TYPE,
      [CONNECTION_TOKEN_HEADER]: 'not-a-token',
    });

    expect([
      headersOf(1, { 'content-length': '8' })?.['connection'],
      headersOf(2, { 'content-length': '8' })?.['connection'],
      // a body of no declared length, chunked, is a body all the same
      headersOf(1, { 'transfer-encoding': 'chunked' })?.['connection'],
      [malformed?.[REFUSAL_HEADER], malformed?.['connection']],
    ]).toEqual(['close', undefined, 'close', [HTTP_REFUSALS.MALFORMED, 'close']]);
    await server.stop();
  });

  test('bounds its connections all together, whichever address each comes from', async () => {
    const { connectScripted, fake, server } = await startScripted({ maximumConnections: 1 });

    connectScripted({ socket: { remoteAddress: '10.0.0.1', remotePort: 40_000 } });

    const { response } = fake.exchange({
      headers: { 'content-type': BEAD_MEDIA_TYPE },
      socket: { remoteAddress: '10.0.0.2', remotePort: 40_001 },
    });

    expect([response.status, response.headers?.[REFUSAL_HEADER]]).toEqual([
      503,
      HTTP_REFUSALS.BUSY,
    ]);
    await server.stop();
  });

  test("buries the client's call ids alone: a cancel of the server's takes no place", async () => {
    const { connectScripted, events, exchangeOf, fake, server } = await startScripted({
      maximumWaitingExchanges: 1,
    });
    const { connectionToken } = connectScripted();
    const post = (envelope: Uint8Array) => {
      const exchange = exchangeOf(connectionToken);

      fake.feed(exchange.request, [envelope]);

      return exchange.response.status;
    };

    expect([
      post(envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 2 })),
      post(envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 3 })),
      // its cancel came first: dropped
      post(envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 3 })),
    ]).toEqual([204, 204, 204]);
    // the two cancels, handed on; the request, never
    expect(namesOf(events, 'message')).toHaveLength(2);
    await server.stop();
  });

  test('ends a request whose connection closes as its body comes with the marked 404, its head not out yet', async () => {
    const { connectScripted, events, exchangeOf, server } = await startScripted();
    const { connectionHandle, connectionToken } = connectScripted();
    const coming = exchangeOf(connectionToken);

    // its prefix read: it waits under its call id, its body not whole
    coming.request.emit(
      'data',
      envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1, extra: 8 }).subarray(0, 12)
    );
    expect(coming.response.headersSent).toBe(false);
    expect(server.gauges().counts['waitingExchanges']).toBe(1);
    await server.close(connectionHandle);

    expect([
      coming.response.status,
      coming.response.headers?.[REFUSAL_HEADER],
      coming.response.isDestroyed,
    ]).toEqual([404, HTTP_REFUSALS.CONNECTION_UNKNOWN, false]);

    // the rest of it changes nothing
    coming.request.emit(
      'data',
      envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1, extra: 8 }).subarray(12)
    );
    coming.request.emit('end');

    expect(coming.response.status).toBe(404);
    expect(coming.response.isDestroyed).toBe(false);
    expect([...(coming.response.body ?? [])]).toEqual([]);
    expect(namesOf(events, 'message')).toEqual([]);
    await server.stop();

    await using started = await startTransport();
    const drawn = await connect(started.url, started.server);
    const { read, socket } = await rawSocketOn(portOf(started.url));
    const envelope = envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1, extra: 8 });

    try {
      socket.write(postHeadOf(drawn.connectionToken, envelope.length));
      socket.write(envelope.subarray(0, 12));
      await expect
        .poll(() => {
          return started.server.gauges().counts['waitingExchanges'];
        })
        .toBe(1);
      expect(read.text).toBe('');
      await started.server.close(drawn.connectionHandle);
      await expect
        .poll(() => {
          return read.text.includes('\r\n\r\n');
        })
        .toBe(true);
      expect(read.text).toMatch(/^HTTP\/1\.1 404/u);
      expect(read.text).toContain(`${REFUSAL_HEADER}: ${HTTP_REFUSALS.CONNECTION_UNKNOWN}`);
      socket.write(envelope.subarray(12));
      await expect
        .poll(() => {
          return read.isClosed;
        })
        .toBe(true);
      // an empty body, its length 0 (RFC 9110 §8.6)
      expect(read.text.toLowerCase()).toContain('\r\ncontent-length: 0\r\n');
      expect(read.text.slice(read.text.indexOf('\r\n\r\n') + 4)).toBe('');
      expect(namesOf(started.events, 'message')).toEqual([]);
    } finally {
      socket.destroy();
    }
  });

  // ! an envelope read whole and its connection's DELETE: the envelope told before the close, or
  // never, so the router never holds a connection closed; one turn hands it on as its body ends
  test('answers the marked 404 an envelope whose connection a DELETE closes as it is handed on, and tells nothing of it after its close', async () => {
    const { connectScripted, events, exchangeOf, fake, server } = await startScripted();
    using router = createRouterServer(server);
    const refusals = refusalsOf(server);
    const deleted: number[] = [];
    const handles: TransportServerConnectionHandle[] = [];

    for (const kind of [ENVELOPE_KINDS.CANCEL, ENVELOPE_KINDS.REQUEST]) {
      const { connectionHandle, connectionToken } = connectScripted();
      const coming = exchangeOf(connectionToken);

      // its body read whole, before it is handed on: its client's DELETE comes, and is answered
      coming.request.emit('data', envelopeOf(kind, { callId: 1 }));

      const { response } = fake.exchange({
        headers: { [CONNECTION_TOKEN_HEADER]: connectionToken },
        method: 'DELETE',
      });

      deleted.push(response.status ?? 0);
      handles.push(connectionHandle);
      coming.request.emit('end');

      expect([coming.response.status, coming.response.headers?.[REFUSAL_HEADER]]).toEqual([
        404,
        HTTP_REFUSALS.CONNECTION_UNKNOWN,
      ]);
    }

    expect(deleted).toEqual([204, 204]);
    expect(namesOf(events, 'message')).toEqual([]);
    expect(namesOf(events, 'close')).toEqual([
      ['close', true, handles[0]],
      ['close', true, handles[1]],
    ]);
    // the 404 that ends an exchange as its connection closes is no refusal its server judged
    expect(refusals).toEqual([]);
    expect([
      server.gauges().counts['connections'],
      server.gauges().counts['waitingExchanges'],
    ]).toEqual([0, 0]);
    expect(router.gauges().counts['connections']).toBe(0);
    await server.stop();
  });

  test('rests a connection once none of its exchanges is under way, and arms no timer that is Infinity', async () => {
    const clock = createTestClock();
    const started = await startScripted({ clock, inactivityTimeout: 2_000 });
    const { connectScripted, exchangeOf, fake, server } = started;
    const { connectionHandle, connectionToken } = connectScripted();
    const first = exchangeOf(connectionToken);
    const second = exchangeOf(connectionToken);

    fake.feed(first.request, [envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 })]);
    fake.feed(second.request, [envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 3 })]);

    const before = clock.armed.length;

    // one answered, the other still waiting: no rest yet
    await server.send({ data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1 }) }, connectionHandle);

    expect(clock.armed.slice(before)).toEqual([]);

    await server.send({ data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 3 }) }, connectionHandle);

    expect(
      clock.armed.slice(before).map(({ delay }) => {
        return delay;
      })
    ).toEqual([2_000]);
    await server.stop();

    // a request waits for its answer for ever, and a connection rests for ever: no timer but its
    // head's delay (spec 15.7)
    const foreverClock = createTestClock();
    const forever = await startScripted({
      clock: foreverClock,
      exchangeTimeout: Infinity,
      inactivityTimeout: Infinity,
    });
    const { connectionToken: foreverToken } = forever.connectScripted();
    const asking = forever.exchangeOf(foreverToken);
    const { armed: armedForever, cleared } = timersBy(foreverClock, () => {
      forever.fake.feed(asking.request, [envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 })]);
    });

    // its body's pace, which went once its body was whole, and its head's delay
    expect([
      asking.response.status,
      armedForever
        .filter(({ handle }) => {
          return !cleared.includes(handle);
        })
        .map(({ delay }) => {
          return delay;
        }),
    ]).toEqual([undefined, [HEAD_DELAY_MILLISECONDS]]);

    // its head goes, and nothing is armed for the rest of an exchange timeout of never
    const { armed: armedAfter } = timersBy(foreverClock, () => {
      foreverClock.tick(HEAD_DELAY_MILLISECONDS);
    });

    expect([asking.response.status, armedAfter]).toEqual([200, []]);
    await forever.server.stop();
  });

  test('keeps the socket of an exchange whose connection closed as its body came, read whole, and closes the one of a refusal whose body goes unread', async () => {
    const { connectScripted, exchangeOf, fake, server } = await startScripted();
    const { connectionHandle, connectionToken } = connectScripted();
    const coming = exchangeOf(connectionToken, { 'content-length': '16' });

    coming.request.emit('data', envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 3 }));
    await server.close(connectionHandle);
    fake.feed(coming.request, [new Uint8Array(8)]);

    // what comes after on its token, a body it will not read
    const after = exchangeOf(connectionToken, { 'content-length': '8' });

    expect(
      [coming, after].map(({ response }) => {
        return [
          response.status,
          response.headers?.[REFUSAL_HEADER],
          response.headers?.['connection'],
        ];
      })
    ).toEqual([
      [404, HTTP_REFUSALS.CONNECTION_UNKNOWN, undefined],
      [404, HTTP_REFUSALS.CONNECTION_UNKNOWN, 'close'],
    ]);
    await server.stop();

    await using started = await startTransport();
    const drawn = await connect(started.url, started.server);
    const comingOnWire = await rawSocketOn(portOf(started.url));
    const afterOnWire = await rawSocketOn(portOf(started.url));

    try {
      comingOnWire.socket.write(postHeadOf(drawn.connectionToken, 16));
      comingOnWire.socket.write(envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 3 }));
      await expect
        .poll(() => {
          return started.server.gauges().counts['bodyBytes'];
        })
        .toBe(8);
      await started.server.close(drawn.connectionHandle);
      comingOnWire.socket.write(new Uint8Array(8));
      await expect
        .poll(() => {
          return comingOnWire.read.text.includes('\r\n\r\n');
        })
        .toBe(true);

      afterOnWire.socket.write(postHeadOf(drawn.connectionToken, 8));
      afterOnWire.socket.write(envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }));
      await expect
        .poll(() => {
          return afterOnWire.read.isClosed;
        })
        .toBe(true);

      for (const [wire, connection] of [
        [comingOnWire, false],
        [afterOnWire, true],
      ] as const) {
        const head = wire.read.text.split('\r\n\r\n')[0] ?? '';

        expect(head).toMatch(/^HTTP\/1\.1 404/u);
        expect(head).toContain(`${REFUSAL_HEADER}: ${HTTP_REFUSALS.CONNECTION_UNKNOWN}`);
        expect(/\r\nconnection: close\r?$/imu.test(head)).toBe(connection);
      }

      comingOnWire.socket.write(`GET /else HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
      await expect
        .poll(() => {
          return comingOnWire.read.text.match(/HTTP\/1\.1 404/gu)?.length;
        })
        .toBe(2);
      expect(comingOnWire.read.isClosed).toBe(false);
    } finally {
      comingOnWire.socket.destroy();
      afterOnWire.socket.destroy();
    }
  });
});

test.describe('createHTTPTransportServer, listening', () => {
  test.afterAll(async () => {
    await tcpSocketsClosed();
  });

  test('brings back what the server sent of its own, in order and numbered, again until a listen acknowledges it', async () => {
    await using started = await startTransport();
    const { server, url } = started;
    const drawn = await post(url, { headers: { [LISTEN_HEADER]: '?1' } });
    const connectionToken = drawn.headers.get(CONNECTION_TOKEN_HEADER) ?? '';
    const connectionHandle = server.clients.at(-1)
      ?.connectionHandle as TransportServerConnectionHandle;
    const first = envelopeOf(EnvelopeKind.NOTIFICATION, { callId: 1 });
    const second = envelopeOf(EnvelopeKind.REQUEST, { callId: 2, extra: 3 });
    const listen = (counts: Record<string, string>) => {
      return fetch(url, { headers: { [CONNECTION_TOKEN_HEADER]: connectionToken, ...counts } });
    };

    // the listen taken, said back
    expect([drawn.headers.get(LISTEN_HEADER), server.isTwoWay(connectionHandle)]).toEqual([
      '?1',
      true,
    ]);
    await server.send({ data: first }, connectionHandle);
    await server.send({ data: second }, connectionHandle);

    const brought = await listen({ [AFTER_HEADER]: '0', [WAIT_HEADER]: '0' });

    expect([
      brought.status,
      brought.headers.get('content-type'),
      brought.headers.get(SEQUENCE_HEADER),
      brought.headers.get('cache-control'),
    ]).toEqual([200, BEAD_BATCH_MEDIA_TYPE, '1', 'no-store']);
    expect(await bytesOf(brought)).toEqual(batchOf(first, second));

    // not acknowledged: brought back again
    expect(await bytesOf(await listen({ [AFTER_HEADER]: '0' }))).toEqual(batchOf(first, second));

    // acknowledged: gone, and nothing left
    const empty = await listen({ [AFTER_HEADER]: '2', [WAIT_HEADER]: '0' });

    expect([empty.status, await bytesOf(empty)]).toEqual([204, []]);
  });

  test('holds a listen until something comes within its wait, no longer than its limit, and ends it empty past it', async () => {
    const clock = createTestClock();
    const { connectScripted, listenOf, server } = await startScripted({
      clock,
      inactivityTimeout: Infinity,
      maximumWait: 1_000,
    });
    const { connectionHandle, connectionToken } = connectScripted({ isListening: true });
    const lapsing = listenOf(connectionToken, { wait: '60000' });

    // waiting, as long as the server lets it
    expect([
      lapsing.response.status,
      clock.armed.map(({ delay }) => {
        return delay;
      }),
    ]).toEqual([undefined, [1_000]]);

    clock.tick(1_000);

    expect(lapsing.response.status).toBe(204);

    const held = listenOf(connectionToken, { after: '0', wait: '500' });
    const envelope = envelopeOf(EnvelopeKind.NOTIFICATION, { callId: 1 });

    await server.send({ data: envelope }, connectionHandle);

    expect([
      held.response.status,
      held.response.headers?.[SEQUENCE_HEADER],
      [...(held.response.body ?? [])],
    ]).toEqual([200, '1', batchOf(envelope)]);
    // its timer went with it
    expect(clock.armed[1]?.delay).toBe(500);
    expect(clock.cleared).toContain(clock.armed[1]?.handle);
    await server.stop();
  });

  test('lets a second listen take the place of the first, which ends empty; a listen lost closes nothing, and what it carried comes again', async () => {
    const { connectScripted, events, listenOf, server } = await startScripted();
    const { connectionHandle, connectionToken } = connectScripted({ isListening: true });
    const first = listenOf(connectionToken, { wait: '20000' });
    const second = listenOf(connectionToken, { wait: '20000' });

    expect([first.response.status, second.response.status]).toEqual([204, undefined]);
    expect([...(first.response.body ?? [])]).toEqual([]);
    expect(server.gauges().counts['listens']).toBe(1);

    // what the second brings back goes nowhere: it is lost, and brought back to the next
    const envelope = envelopeOf(EnvelopeKind.NOTIFICATION, { callId: 1 });

    second.response.isFinishing = false;
    await server.send({ data: envelope }, connectionHandle);
    second.response.close();

    const third = listenOf(connectionToken, { after: '0', wait: '0' });

    expect([third.response.status, [...(third.response.body ?? [])]]).toEqual([
      200,
      batchOf(envelope),
    ]);

    // a listen held, lost: what comes next waits for the one after it
    const dropped = listenOf(connectionToken, { after: '1', wait: '20000' });

    dropped.response.close();
    expect(server.gauges().counts['listens']).toBe(0);
    await server.send({ data: envelope }, connectionHandle);

    const next = listenOf(connectionToken, { after: '1', wait: '0' });

    expect([
      next.response.status,
      next.response.headers?.[SEQUENCE_HEADER],
      [...(next.response.body ?? [])],
    ]).toEqual([200, '2', batchOf(envelope)]);
    expect(dropped.response.status).toBeUndefined();
    expect(namesOf(events, 'close')).toEqual([]);
    await server.stop();
  });

  test('brings back all that waits in one batch, however large, numbered from its first', async () => {
    const { connectScripted, listenOf, server } = await startScripted({ maximumBodyBytes: 32 });
    const { connectionHandle, connectionToken } = connectScripted({ isListening: true });
    const envelopes = [8, 8, 32].map((extra, index) => {
      return envelopeOf(EnvelopeKind.NOTIFICATION, { callId: 2 * index + 1, extra });
    });

    for (const envelope of envelopes) {
      await server.send({ data: envelope }, connectionHandle);
    }

    // past the body limit together, and one alone: a batch is read as it comes, each bounded alone
    const all = listenOf(connectionToken, { wait: '0' }).response;
    const rest = listenOf(connectionToken, { after: '1', wait: '0' }).response;

    expect([
      [all.headers?.[SEQUENCE_HEADER], [...(all.body ?? [])]],
      [rest.headers?.[SEQUENCE_HEADER], [...(rest.body ?? [])]],
      rest.headers?.['content-length'],
    ]).toEqual([
      ['1', batchOf(...envelopes)],
      ['2', batchOf(...envelopes.slice(1))],
      String(4 + 16 + 4 + 40),
    ]);
    await server.stop();
  });

  test('keeps for a listen an answer whose exchange ended, and anything else the server sends; one that does not listen drops the one, and rejects the other', async () => {
    const { connectScripted, listenOf, server } = await startScripted();
    const listening = connectScripted({ isListening: true });
    const deaf = connectScripted();
    const late = envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1 });
    const command = envelopeOf(EnvelopeKind.REQUEST, { callId: 2 });

    await server.send({ data: late }, listening.connectionHandle);
    await server.send({ data: command }, listening.connectionHandle);
    await expect(server.send({ data: late }, deaf.connectionHandle)).resolves.toBeUndefined();
    await expect(server.send({ data: command }, deaf.connectionHandle)).rejects.toThrow(
      'this connection does not listen: an envelope of kind 0x10 goes nowhere'
    );

    const { response } = listenOf(listening.connectionToken, { wait: '0' });

    expect([...(response.body ?? [])]).toEqual(batchOf(late, command));
    expect([
      server.isTwoWay(listening.connectionHandle),
      server.isTwoWay(deaf.connectionHandle),
      server.isTwoWay('type=HTTP;ip=127.0.0.1;ordinal=99'),
    ]).toEqual([true, false, false]);
    await server.stop();
  });

  test('refuses a listen where none was declared, 409, and one that asks what it cannot, 400; a connect that says it listens in any other way', async () => {
    const { connectScripted, fake, listenOf, server } = await startScripted();
    const listening = connectScripted({ isListening: true });
    const deaf = connectScripted();
    const statusOf = (exchange: ReturnType<typeof listenOf>) => {
      return [exchange.response.status, exchange.response.headers?.[REFUSAL_HEADER]];
    };
    const withBody = fake.exchange({
      headers: {
        [AFTER_HEADER]: '0',
        [CONNECTION_TOKEN_HEADER]: listening.connectionToken,
        'content-length': '8',
      },
      method: 'GET',
    });
    const oddly = fake.exchange({
      headers: { 'content-type': BEAD_MEDIA_TYPE, [LISTEN_HEADER]: 'yes' },
    });
    const untold = fake.exchange({ headers: {}, method: 'GET' });

    expect([
      statusOf(listenOf(deaf.connectionToken)),
      statusOf(withBody),
      statusOf(listenOf(listening.connectionToken, { after: 'one' })),
      statusOf(listenOf(listening.connectionToken, { wait: '-1' })),
      statusOf(listenOf(listening.connectionToken, { after: '1' })),
      statusOf(oddly),
      statusOf(untold),
    ]).toEqual([
      [409, HTTP_REFUSALS.LISTEN_UNDECLARED],
      [400, HTTP_REFUSALS.MALFORMED],
      [400, HTTP_REFUSALS.MALFORMED],
      [400, HTTP_REFUSALS.MALFORMED],
      [400, HTTP_REFUSALS.MALFORMED],
      [400, HTTP_REFUSALS.MALFORMED],
      [400, HTTP_REFUSALS.MALFORMED],
    ]);

    // `?0` says it does not
    const declined = fake.exchange({
      headers: { 'content-type': BEAD_MEDIA_TYPE, [LISTEN_HEADER]: '?0' },
    });

    expect([declined.response.status, declined.response.headers?.[LISTEN_HEADER]]).toEqual([
      201,
      undefined,
    ]);
    expect(
      server.isTwoWay(server.clients.at(-1)?.connectionHandle as TransportServerConnectionHandle)
    ).toBe(false);
    await server.stop();
  });

  test("stamps a connection's activity as an exchange of an envelope or a listen begins, never at its connect nor at a listen refused", async () => {
    const clock = createTestClock(1_000_250);
    const { connectScripted, exchangeOf, fake, listenOf, server } = await startScripted({ clock });
    const stampsOf = () => {
      return server.clients.map(({ lastActivity }) => {
        return lastActivity;
      });
    };
    const deaf = connectScripted();
    const listening = connectScripted({ isListening: true });

    expect([listenOf(deaf.connectionToken).response.status, stampsOf()]).toEqual([
      409,
      [undefined, undefined],
    ]);

    // an envelope's, as its exchange begins: not as its body ends
    clock.tick(1_000);
    const coming = exchangeOf(listening.connectionToken);
    clock.tick(1_000);
    fake.feed(coming.request, [envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 2 })]);

    expect([coming.response.status, stampsOf()]).toEqual([204, [undefined, 1_001_250]]);

    // a listen's, as it is held
    clock.tick(1_000);
    listenOf(listening.connectionToken, { wait: '0' });

    expect(stampsOf()).toEqual([undefined, 1_003_250]);

    await server.stop();
  });

  test('tells a listen held, once past its refusals, and its end while its connection stands: one refused tells nothing and restarts nothing, and a second and the first it replaces each tell theirs', async () => {
    const clock = createTestClock();
    const { connectScripted, listenOf, server } = await startScripted({
      clock,
      inactivityTimeout: 2_000,
    });
    const told: unknown[] = [];

    server.on('listen', (isHeld, connectionHandle) => {
      told.push([isHeld, connectionHandle]);
    });

    const deaf = connectScripted();
    const { connectionHandle, connectionToken } = connectScripted({ isListening: true });

    // undeclared, 409, and asking what it cannot, 400: no timer stopped nor armed
    const refused = timersBy(clock, () => {
      expect(
        [
          listenOf(deaf.connectionToken),
          listenOf(connectionToken, { wait: 'soon' }),
          listenOf(connectionToken, { after: '1' }),
        ].map(({ response }) => {
          return [response.status, response.headers?.[REFUSAL_HEADER]];
        })
      ).toEqual([
        [409, HTTP_REFUSALS.LISTEN_UNDECLARED],
        [400, HTTP_REFUSALS.MALFORMED],
        [400, HTTP_REFUSALS.MALFORMED],
      ]);
    });

    expect([told, refused]).toEqual([[], { armed: [], cleared: [] }]);

    // a second in the place of the first, which ends empty: each tells its own, the second first,
    // so a server's count never falls to none between them
    const first = listenOf(connectionToken, { wait: '20000' });
    const second = listenOf(connectionToken, { wait: '20000' });

    expect(told).toEqual([
      [true, connectionHandle],
      [true, connectionHandle],
      [false, connectionHandle],
    ]);
    expect(first.response.status).toBe(204);

    // its connection closed: the listen it held ends untold
    await expect(server.close(connectionHandle)).resolves.toBe(true);

    expect(second.response.status).toBe(404);
    expect(told).toHaveLength(3);
    await server.stop();
  });

  test('closes a connection whose outbox holds more than its bound, and its listen learns it is gone', async () => {
    const { connectScripted, events, listenOf, server } = await startScripted({
      maximumOutboxBytes: 20,
    });
    const { connectionHandle, connectionToken } = connectScripted({ isListening: true });
    const envelope = envelopeOf(EnvelopeKind.NOTIFICATION, { callId: 1, extra: 2 });

    // 10 bytes, then 20: held
    await server.send({ data: envelope }, connectionHandle);
    await server.send({ data: envelope }, connectionHandle);

    expect(namesOf(events, 'close')).toEqual([]);

    // acknowledged, 10 bytes again; then 30: past it
    listenOf(connectionToken, { after: '2', wait: '0' });
    await server.send({ data: envelope }, connectionHandle);

    const held = listenOf(connectionToken, { after: '3', wait: '20000' });

    await server.send({ data: envelope }, connectionHandle);
    held.response.isFinishing = true;

    expect(held.response.status).toBe(200);

    await server.send({ data: envelope }, connectionHandle);
    await server.send({ data: envelope }, connectionHandle);

    expect(namesOf(events, 'close')).toEqual([['close', false, connectionHandle]]);

    // a listen held as its connection closes learns it is gone
    const other = connectScripted({ isListening: true });
    const waiting = listenOf(other.connectionToken, { wait: '20000' });

    await server.close(other.connectionHandle);

    expect([waiting.response.status, waiting.response.headers?.[REFUSAL_HEADER]]).toEqual([
      404,
      HTTP_REFUSALS.CONNECTION_UNKNOWN,
    ]);
    expect([MAXIMUM_OUTBOX_BYTES, MAXIMUM_WAIT]).toEqual([2 * MAXIMUM_BODY_BYTES, 30_000]);
    await server.stop();
  });

  test('answers a listen held once: what comes after, or its wait running out, before its response closes, waits for the next', async () => {
    const clock = createTestClock();
    let started: Awaited<ReturnType<typeof startScripted>> | undefined;

    try {
      started = await startScripted({ clock, inactivityTimeout: Infinity });

      const { connectScripted, listenOf, server } = started;
      const { connectionHandle, connectionToken } = connectScripted({ isListening: true });
      const held = listenOf(connectionToken, { wait: '20000' });
      const first = envelopeOf(EnvelopeKind.NOTIFICATION, { callId: 1 });
      const second = envelopeOf(EnvelopeKind.NOTIFICATION, { callId: 3 });
      const third = envelopeOf(EnvelopeKind.NOTIFICATION, { callId: 5 });
      const changing = new Uint8Array(third);

      // its response closes later, as a real one does
      held.response.isFinishing = false;
      await server.send({ data: first }, connectionHandle);
      await server.send({ data: second }, connectionHandle);

      expect([...(held.response.body ?? [])]).toEqual(batchOf(first));
      expect(clock.cleared).toContain(clock.armed[0]?.handle);

      // what waits is a copy: changed after its send, it goes as it was
      await server.send({ data: changing }, connectionHandle);
      changing.fill(0);

      expect([
        ...(listenOf(connectionToken, { after: '1', wait: '0' }).response.body ?? []),
      ]).toEqual(batchOf(second, third));
    } finally {
      await started?.server.stop();
    }
  });

  test('ends a listen asked not to wait at once, with nothing, arming no timer', async () => {
    const clock = createTestClock();
    const { connectScripted, listenOf, server } = await startScripted({
      clock,
      inactivityTimeout: Infinity,
    });
    const { connectionToken } = connectScripted({ isListening: true });
    let status: number | undefined;
    const { armed } = timersBy(clock, () => {
      status = listenOf(connectionToken, { wait: '0' }).response.status;
    });

    expect([status, armed]).toEqual([204, []]);
    await server.stop();
  });

  test('keeps a notification for a listen, even on the call id of a request still waiting, which it never answers', async () => {
    const clock = createTestClock();
    const { connectScripted, exchangeOf, fake, listenOf, server } = await startScripted({ clock });
    const { connectionHandle, connectionToken } = connectScripted({ isListening: true });
    const asking = exchangeOf(connectionToken);
    const notification = envelopeOf(EnvelopeKind.NOTIFICATION, { callId: 1 });

    fake.feed(asking.request, [envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 })]);
    // its head, once it waited 40 ms for its answer (spec 15.7)
    clock.tick(HEAD_DELAY_MILLISECONDS);
    await server.send({ data: notification }, connectionHandle);

    expect([asking.response.status, asking.response.body]).toEqual([200, undefined]);
    expect([...(listenOf(connectionToken, { wait: '0' }).response.body ?? [])]).toEqual(
      batchOf(notification)
    );
    await server.stop();
  });

  test('does not rest a connection whose listen is held when another of its exchanges ends', async () => {
    const clock = createTestClock();
    const { connectScripted, exchangeOf, fake, listenOf, server } = await startScripted({
      clock,
      inactivityTimeout: 2_000,
    });
    const { connectionToken } = connectScripted({ isListening: true });

    listenOf(connectionToken, { wait: '20000' });

    const cancel = exchangeOf(connectionToken);
    // a cancel, handed on and ended at once: the listen still holds the connection awake, and
    // its body's pace went once it was whole
    const { armed, cleared } = timersBy(clock, () => {
      fake.feed(cancel.request, [envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 1 })]);
    });

    expect([
      cancel.response.status,
      armed
        .filter(({ handle }) => {
          return !cleared.includes(handle);
        })
        .map(({ delay }) => {
          return delay;
        }),
    ]).toEqual([204, [BURIAL_MILLISECONDS]]);
    await server.stop();
  });

  test('counts a listen held as an exchange under way: its connection does not rest while it waits', async () => {
    const clock = createTestClock();
    const { connectScripted, listenOf, server } = await startScripted({
      clock,
      inactivityTimeout: 2_000,
    });
    const { connectionHandle, connectionToken } = connectScripted({ isListening: true });
    const before = clock.armed.length;
    const held = listenOf(connectionToken, { wait: '20000' });
    const delays = () => {
      return clock.armed.slice(before).map(({ delay }) => {
        return delay;
      });
    };

    // its wait alone, no rest
    expect(delays()).toEqual([20_000]);

    await server.send(
      { data: envelopeOf(EnvelopeKind.NOTIFICATION, { callId: 1 }) },
      connectionHandle
    );

    // answered: the connection rests
    expect([held.response.status, delays()]).toEqual([200, [20_000, 2_000]]);
    await server.stop();
  });

  test('counts what it keeps of its connections, at the ceilings it has', async () => {
    const { connectScripted, exchangeOf, fake, listenOf, server } = await startScripted({
      maximumOutboxBytes: 64,
    });
    const listening = connectScripted({ isListening: true });
    const queued = connectScripted({
      isListening: true,
      socket: { remoteAddress: '10.0.0.1', remotePort: 40_001 },
    });
    const other = connectScripted({ socket: { remoteAddress: '10.0.0.2', remotePort: 40_002 } });
    const smaller = connectScripted({
      isListening: true,
      socket: { remoteAddress: '10.0.0.1', remotePort: 40_003 },
    });
    const asking = exchangeOf(other.connectionToken);
    const cancelling = exchangeOf(other.connectionToken);
    const coming = exchangeOf(other.connectionToken);

    // a request waiting, a cancel before its request, a body still coming, a listen held, and an
    // outbox of two envelopes
    fake.feed(asking.request, [envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 })]);
    fake.feed(cancelling.request, [envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 3 })]);
    coming.request.emit('data', Uint8Array.of(0xa1, 0x10, 0, 0));
    listenOf(listening.connectionToken, { wait: '20000' });
    await server.send(
      { data: envelopeOf(EnvelopeKind.NOTIFICATION, { callId: 1 }) },
      queued.connectionHandle
    );
    await server.send(
      { data: envelopeOf(EnvelopeKind.NOTIFICATION, { callId: 3, extra: 4 }) },
      queued.connectionHandle
    );
    await server.send(
      { data: envelopeOf(EnvelopeKind.NOTIFICATION, { callId: 5 }) },
      smaller.connectionHandle
    );

    expect(server.gauges()).toEqual({
      anomalies: [],
      ceilings: {
        bodyBytes: BODY_BYTES_BUDGET,
        connections: MAXIMUM_CONNECTIONS,
        largestAddressConnections: MAXIMUM_CONNECTIONS_PER_ADDRESS,
        largestOutboxBytes: 64,
      },
      connectionHandles: new Set([
        listening.connectionHandle,
        queued.connectionHandle,
        other.connectionHandle,
        smaller.connectionHandle,
      ]),
      counts: {
        addresses: 2,
        bodyBytes: 4,
        buriedCallIds: 1,
        connections: 4,
        http2Sessions: 0,
        largestAddressConnections: 3,
        largestOutboxBytes: 20,
        listens: 1,
        outboxBytes: 28,
        outboxEnvelopes: 3,
        waitingExchanges: 1,
      },
    });

    // what a body held goes back as its request ends; what the connections held goes with them
    coming.request.emit('close');
    await server.stop();

    expect(server.gauges().counts).toMatchObject({
      addresses: 0,
      bodyBytes: 0,
      connections: 0,
      largestAddressConnections: 0,
      listens: 0,
      outboxBytes: 0,
      waitingExchanges: 0,
    });
  });

  test('refuses a listen on a connection gone, 404, as any exchange on it', async () => {
    const { connectScripted, listenOf, server } = await startScripted();
    const { connectionHandle, connectionToken } = connectScripted({ isListening: true });

    await server.close(connectionHandle);

    const { response } = listenOf(connectionToken, { wait: '20000' });

    expect([response.status, response.headers?.[REFUSAL_HEADER]]).toEqual([
      404,
      HTTP_REFUSALS.CONNECTION_UNKNOWN,
    ]);
    const deaf = connectScripted();

    await server.close(deaf.connectionHandle);

    const afterDeaf = listenOf(deaf.connectionToken, { wait: '20000' });

    expect([afterDeaf.response.status, afterDeaf.response.headers?.[REFUSAL_HEADER]]).toEqual([
      404,
      HTTP_REFUSALS.CONNECTION_UNKNOWN,
    ]);
    await server.stop();
  });
});

test.describe('createHTTPTransportServer, the refusals it tells', () => {
  test.afterAll(async () => {
    await tcpSocketsClosed();
  });

  test("tells each refusal it judges of its own, its status, its reason, the request's authority and origin and the client's address and port, and nothing of HTTP's own", async () => {
    const { connectScripted, exchangeOf, fake, server } = await startScripted({
      hosts: ['bead.test'],
      maximumBodyBytes: 16,
    });
    const refusals = refusalsOf(server);
    // an IPv4 client an IPv6 socket carries mapped, read as itself
    const socket = { remoteAddress: '::ffff:192.0.2.7', remotePort: 40_001 };
    const told = (refusal: Partial<ITransportServerRefusal>) => {
      return {
        address: '192.0.2.7',
        authority: 'bead.test',
        origin: undefined,
        port: 40_001,
        ...refusal,
      };
    };

    try {
      // a host it does not take, its origin in two field lines; then one named by its target
      fake.exchange({
        headers: { host: 'rebind.example:8080', origin: ['http://rebind.example:8080', 'null'] },
        socket,
      });
      fake.exchange({ headers: { host: 'bead.test' }, socket, url: 'http://elsewhere.test:81/' });
      // an HTTP/1.0 request names none
      fake.exchange({ headers: {}, httpVersion: '1.0', socket });
      fake.exchange({ headers: { host: 'bead.test' }, socket, url: '/other' });
      fake.exchange({ headers: { host: 'bead.test', origin: 'https://elsewhere.test' }, socket });
      fake.exchange({ headers: { host: 'bead.test' }, method: 'PUT', socket });
      fake.exchange({ headers: { host: 'bead.test', 'content-type': 'text/plain' }, socket });
      // a token no connection holds, as it arrives
      fake.exchange({
        headers: {
          host: 'bead.test',
          'content-type': BEAD_MEDIA_TYPE,
          [CONNECTION_TOKEN_HEADER]: 'A'.repeat(22),
        },
        socket,
      });

      // a body refused as it comes, past its bound
      const { connectionToken } = connectScripted();
      const large = exchangeOf(connectionToken);

      fake.feed(large.request, [new Uint8Array(17)]);

      // what HTTP refuses of its own, told by none: two hosts, an octet past ASCII
      fake.exchange({ headers: { host: ['bead.test', 'bead.test'] }, socket });
      fake.exchange({ headers: { host: 'bead.test', accept: 'café' }, socket });
      // nor what is no refusal: a connect drawn, a DELETE
      fake.exchange({
        headers: { [CONNECTION_TOKEN_HEADER]: connectionToken },
        method: 'DELETE',
        socket,
      });

      expect(refusals).toEqual([
        told({
          authority: 'rebind.example:8080',
          origin: 'http://rebind.example:8080, null',
          reason: HTTP_REFUSALS.HOST,
          status: 403,
        }),
        told({ authority: 'elsewhere.test:81', reason: HTTP_REFUSALS.HOST, status: 403 }),
        told({ authority: undefined, reason: HTTP_REFUSALS.HOST, status: 403 }),
        told({ reason: HTTP_REFUSALS.PATH, status: 404 }),
        told({ origin: 'https://elsewhere.test', reason: HTTP_REFUSALS.ORIGIN, status: 403 }),
        told({ reason: HTTP_REFUSALS.METHOD, status: 405 }),
        told({ reason: HTTP_REFUSALS.TYPE, status: 415 }),
        told({ reason: HTTP_REFUSALS.CONNECTION_UNKNOWN, status: 404 }),
        {
          address: '10.0.0.1',
          authority: 'bead.localhost',
          origin: undefined,
          port: 40_000,
          reason: HTTP_REFUSALS.TOO_LARGE,
          status: 413,
        },
      ]);
    } finally {
      await server.stop();
    }

    // on the wire, every refusal names its socket's port and the loopback address
    await using started = await startTransport({ trustedProxies: ['127.0.0.1'] });
    const wire = refusalsOf(started.server);
    const port = portOf(started.url);
    const own = `${host}:${String(port)}`;
    const cases: [string, number, string, string | undefined, string | undefined][] = [
      [
        'POST /bead HTTP/1.1\r\nHost: rebind.example:8080\r\nOrigin: http://a.example\r\nOrigin: http://b.example\r\nContent-Length: 0\r\n\r\n',
        403,
        HTTP_REFUSALS.HOST,
        'rebind.example:8080',
        'http://a.example, http://b.example',
      ],
      [
        `POST http://rebind.example/bead HTTP/1.1\r\nHost: ${own}\r\nContent-Length: 0\r\n\r\n`,
        403,
        HTTP_REFUSALS.HOST,
        'rebind.example',
        undefined,
      ],
      [
        'POST /bead HTTP/1.1\r\nHost: \r\nContent-Length: 0\r\n\r\n',
        403,
        HTTP_REFUSALS.HOST,
        '',
        undefined,
      ],
      [
        'POST /bead HTTP/1.0\r\nContent-Length: 0\r\n\r\n',
        403,
        HTTP_REFUSALS.HOST,
        undefined,
        undefined,
      ],
      [
        `POST /other HTTP/1.1\r\nHost: ${own}\r\nContent-Length: 0\r\n\r\n`,
        404,
        HTTP_REFUSALS.PATH,
        own,
        undefined,
      ],
      [
        `POST /bead HTTP/1.1\r\nHost: ${own}\r\nOrigin: http://elsewhere.example\r\nContent-Length: 0\r\n\r\n`,
        403,
        HTTP_REFUSALS.ORIGIN,
        own,
        'http://elsewhere.example',
      ],
      [
        `PUT /bead HTTP/1.1\r\nHost: ${own}\r\nContent-Length: 0\r\n\r\n`,
        405,
        HTTP_REFUSALS.METHOD,
        own,
        undefined,
      ],
      [
        `POST /bead HTTP/1.1\r\nHost: ${own}\r\nContent-Type: text/plain\r\nContent-Length: 0\r\n\r\n`,
        415,
        HTTP_REFUSALS.TYPE,
        own,
        undefined,
      ],
      [
        rawConnectOf(own, `${CONNECTION_TOKEN_HEADER}: ${'A'.repeat(22)}\r\n`),
        404,
        HTTP_REFUSALS.CONNECTION_UNKNOWN,
        own,
        undefined,
      ],
    ];
    const expected: ITransportServerRefusal[] = [];

    for (const [head, status, reason, authority, origin] of cases) {
      const result = await rawAnswerOf(port, head);

      expect(result.answer).toEqual([status, reason]);
      expect(result.localPort).toBeGreaterThan(0);
      expected.push({
        address: host,
        authority,
        origin,
        port: Number(result.localPort),
        reason,
        status,
      });
    }

    for (const head of [
      'POST /bead HTTP/1.1\r\nHost: localhost:\r\nContent-Length: 0\r\n\r\n',
      'POST /bead HTTP/1.1\r\nHost: a.test\r\nHost: b.test\r\nContent-Length: 0\r\n\r\n',
    ]) {
      expect((await rawAnswerOf(port, head)).answer).toEqual([400, null]);
    }

    const { answer, localPort } = await rawAnswerOf(port, rawConnectOf('rebind.example'));
    const behind = await rawAnswerOf(
      port,
      rawConnectOf('rebind.example', 'X-Forwarded-For: 203.0.113.9\r\n')
    );

    expect([answer, behind.answer]).toEqual([
      [403, HTTP_REFUSALS.HOST],
      [403, HTTP_REFUSALS.HOST],
    ]);
    expect(localPort).toBeGreaterThan(0);
    expect(behind.localPort).toBeGreaterThan(0);
    expected.push(
      {
        address: host,
        authority: 'rebind.example',
        origin: undefined,
        port: Number(localPort),
        reason: HTTP_REFUSALS.HOST,
        status: 403,
      },
      {
        address: '203.0.113.9',
        authority: 'rebind.example',
        origin: undefined,
        port: Number(behind.localPort),
        reason: HTTP_REFUSALS.HOST,
        status: 403,
      }
    );
    expect(wire).toEqual(expected);
    expect(started.server.clients).toEqual([]);
  });

  test('tells no refusal of the 404 that ends an exchange or a listen as its connection closes, by a DELETE, a timeout, an outbox past its bound, a close and a stop', async () => {
    const clock = createTestClock();
    const { connectScripted, events, exchangeOf, fake, listenOf, server } = await startScripted({
      clock,
      exchangeTimeout: 1_000,
      maximumOutboxBytes: 20,
    });
    const refusals = refusalsOf(server);
    const ends: unknown[] = [];
    // a listen held on a connection that listens, its end read once it ended
    const holding = () => {
      const drawn = connectScripted({ isListening: true });
      const held = listenOf(drawn.connectionToken, { wait: '20000' });

      return {
        ...drawn,
        read: () => {
          ends.push([held.response.status, held.response.headers?.[REFUSAL_HEADER]]);
        },
      };
    };

    // its client's DELETE
    const deleted = holding();

    const deleting = fake.exchange({
      headers: { [CONNECTION_TOKEN_HEADER]: deleted.connectionToken },
      method: 'DELETE',
    });

    expect(deleting.response.status).toBe(204);
    deleted.read();

    // a request unanswered past its timeout
    const timed = holding();

    const asking = exchangeOf(timed.connectionToken);

    fake.feed(asking.request, [envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 })]);
    clock.tick(1_000);
    expect(asking.response.isDestroyed).toBe(true);
    timed.read();

    // an outbox past its bound, by one envelope larger than it
    const overflowing = holding();
    const notification = envelopeOf(EnvelopeKind.NOTIFICATION, { callId: 1, extra: 20 });

    await server.send({ data: notification }, overflowing.connectionHandle);
    overflowing.read();

    // three small envelopes pass the same bound while a request's body is still coming
    const accumulated = connectScripted({ isListening: true });
    const partial = exchangeOf(accumulated.connectionToken, { 'content-length': '16' });

    partial.request.emit(
      'data',
      envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 3, extra: 8 }).subarray(0, 12)
    );

    for (let sent = 0; sent < 3; sent += 1) {
      await server.send(
        { data: envelopeOf(EnvelopeKind.NOTIFICATION, { callId: 5, extra: 2 }) },
        accumulated.connectionHandle
      );
    }

    ends.push([partial.response.status, partial.response.headers?.[REFUSAL_HEADER]]);

    // its application's close
    const closed = holding();

    await server.close(closed.connectionHandle);
    closed.read();

    // a body still coming as its connection closes
    const coming = connectScripted();
    const body = exchangeOf(coming.connectionToken);

    body.request.emit('data', envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 3 }).subarray(0, 4));
    await server.close(coming.connectionHandle);
    body.request.emit('end');
    ends.push([body.response.status, body.response.headers?.[REFUSAL_HEADER]]);

    // a stop
    const stopped = holding();

    expect(refusals).toEqual([]);

    const refused = fake.exchange({
      headers: { [CONNECTION_TOKEN_HEADER]: deleted.connectionToken },
      method: 'DELETE',
    });

    expect([refused.response.status, refused.response.headers?.[REFUSAL_HEADER]]).toEqual([
      404,
      HTTP_REFUSALS.CONNECTION_UNKNOWN,
    ]);
    await server.stop();
    stopped.read();

    expect(ends).toEqual(
      Array.from({ length: 7 }, () => {
        return [404, HTTP_REFUSALS.CONNECTION_UNKNOWN];
      })
    );
    expect(
      refusals.map(({ reason }) => {
        return reason;
      })
    ).toEqual([HTTP_REFUSALS.CONNECTION_UNKNOWN]);
    expect(namesOf(events, 'close')).toHaveLength(7);
  });

  test('refuses as it would though a refusal listener throws, the throw reported with no connection', async () => {
    await using started = await startTransport();
    const { events, server, url } = started;

    server.on('refusal', () => {
      throw new Error('a refusal listener that throws');
    });

    // a listener after it is told all the same
    const after = refusalsOf(server);

    expect(await refusalOf(post(url, { headers: { origin: 'http://elsewhere.example' } }))).toEqual(
      [403, HTTP_REFUSALS.ORIGIN]
    );
    expect(await refusalOf(fetch(`${url}/other`, { method: 'POST' }))).toEqual([
      404,
      HTTP_REFUSALS.PATH,
    ]);
    expect(await refusalOf(post(url, { connectionToken: 'A'.repeat(22) }))).toEqual([
      404,
      HTTP_REFUSALS.CONNECTION_UNKNOWN,
    ]);
    expect(
      after.map((refusal) => {
        return refusal.reason;
      })
    ).toEqual([HTTP_REFUSALS.ORIGIN, HTTP_REFUSALS.PATH, HTTP_REFUSALS.CONNECTION_UNKNOWN]);
    expect(namesOf(events, 'error')).toEqual([
      ['error', 'a refusal listener that throws', undefined],
      ['error', 'a refusal listener that throws', undefined],
      ['error', 'a refusal listener that throws', undefined],
    ]);
    // and it draws a connection as before
    expect((await post(url)).status).toBe(201);
  });
});

test.describe('createHTTPTransportServer, the address it listens on', () => {
  test.afterAll(async () => {
    await tcpSocketsClosed();
  });

  test('listens on localhost when given no address, both loopbacks on one port, reached by 127.0.0.1, by [::1] and by localhost, reports localhost, and is secure there', async () => {
    const server = createHTTPTransportServer({
      createServer: (listener) => {
        return createServer(listener);
      },
    });

    try {
      const { address, port } = await server.start({ findOpenPort: true });

      expect([address, server.address, START_DEFAULTS.address]).toEqual([
        'localhost',
        'localhost',
        'localhost',
      ]);

      for (const name of [host, '[::1]', 'localhost']) {
        const response = await post(`http://${name}:${String(port)}/bead`);

        expect([name, response.status]).toEqual([name, 201]);
      }

      expect(
        server.clients.map(({ address: from, connectionHandle }) => {
          return [from, server.isSecure(connectionHandle)];
        })
      ).toEqual([
        ['127.0.0.1', true],
        ['::1', true],
        [expect.stringMatching(/^(?:127\.0\.0\.1|::1)$/u), true],
      ]);
    } finally {
      await server.stop();
    }

    // both let go
    expect(await isFreeOn('::1', server.port)).toBe(true);
  });

  // decision 0024
  test("calls the application's createServer once per address it binds, 127.0.0.1 then ::1 on localhost, each told its address", async () => {
    const told: string[] = [];
    const server = createHTTPTransportServer({
      createServer: (listener, { address }) => {
        told.push(address);

        return createServer(listener);
      },
    });

    try {
      await server.start({ findOpenPort: true });
      expect(told).toEqual(['127.0.0.1', '::1']);
      await server.stop();

      // an address given, alone
      await server.start({ address: '::1', findOpenPort: true });
      expect(told).toEqual(['127.0.0.1', '::1', '::1']);
    } finally {
      await server.stop();
    }
  });

  test("refuses to start on localhost when another socket holds the other loopback's port, ending closed", async () => {
    await using held = await holdIPv6Loopback();
    const server = createHTTPTransportServer({
      createServer: (listener) => {
        return createServer(listener);
      },
    });

    await expect(server.start({ port: held.port })).rejects.toMatchObject({ code: 'EADDRINUSE' });
    // the IPv4 loopback's port let go
    expect([server.isClosed(), await isFreeOn(host, held.port)]).toEqual([true, true]);
  });

  test('draws a port on localhost again when the IPv6 loopback holds the one drawn on IPv4', async () => {
    const fake = createFakeHTTPServer();
    const server = createHTTPTransportServer({ createServer: fake.createServer });
    const starting = server.start({ findOpenPort: true });

    // the port drawn on 127.0.0.1 is held on ::1: both let go, and both listen again
    await fake.listenEach(1);
    await fake.told();
    fake.servers[1]?.emit('error', bindError('EADDRINUSE'));
    await fake.listenEach(2);

    expect(await starting).toEqual({ address: 'localhost', port: 50_000 });
    // built once each, never asked of the application again
    expect(
      fake.servers.map(({ built, closes, listened }) => {
        return [built, closes, listened];
      })
    ).toEqual([
      ['127.0.0.1', 1, [0, '127.0.0.1']],
      ['::1', 1, [50_000, '::1']],
    ]);
    await server.stop();
    expect(
      fake.servers.map(({ closes }) => {
        return closes;
      })
    ).toEqual([2, 2]);

    // eight draws at most, then the last error
    const held = createFakeHTTPServer();
    const refused = createHTTPTransportServer({ createServer: held.createServer });
    const refusing = refused.start({ findOpenPort: true });

    for (let draw = 1; draw <= 8; draw += 1) {
      await held.listenEach(1);
      await held.told();
      held.servers[1]?.emit('error', bindError('EADDRINUSE'));
    }

    await expect(refusing).rejects.toMatchObject({ code: 'EADDRINUSE' });
    expect([refused.isClosed(), held.servers[0]?.closes, held.servers[1]?.closes]).toEqual([
      true,
      8,
      8,
    ]);

    // a port it was given is never drawn again
    const given = createFakeHTTPServer();
    const fixed = createHTTPTransportServer({ createServer: given.createServer });
    const fixing = fixed.start({ port: 4_321 });

    await given.listenEach(1);
    await given.told();
    given.servers[1]?.emit('error', bindError('EADDRINUSE'));

    await expect(fixing).rejects.toMatchObject({ code: 'EADDRINUSE' });
    expect([fixed.isClosed(), given.servers.length, given.servers[0]?.closes]).toEqual([
      true,
      2,
      1,
    ]);
    expect(given.servers[1]?.closes).toBe(1);
  });

  test('listens on 127.0.0.1 alone where the IPv6 loopback is absent, and reports 127.0.0.1', async () => {
    for (const code of ['EADDRNOTAVAIL', 'EAFNOSUPPORT']) {
      const fake = createFakeHTTPServer();
      const server = createHTTPTransportServer({ createServer: fake.createServer });
      const starting = server.start({ findOpenPort: true });

      await fake.listenEach(1);
      await fake.told();
      fake.servers[1]?.emit('error', bindError(code));

      expect([code, await starting, server.address]).toEqual([
        code,
        { address: '127.0.0.1', port: 50_000 },
        '127.0.0.1',
      ]);
      // the IPv6 server let go, the IPv4 one serving, secure there
      expect([
        fake.servers[0]?.closes,
        fake.servers[1]?.closes,
        server.isSecure('type=HTTP;ip=127.0.0.1;ordinal=1'),
      ]).toEqual([0, 1, true]);
      await server.stop();
    }

    for (const code of ['EADDRNOTAVAIL', 'EAFNOSUPPORT']) {
      const absent = createFakeHTTPServer();
      let closedIPv4 = 0;
      const server = createHTTPTransportServer({
        createServer: (listener, options) => {
          if (options.address === '::1') {
            const created = absent.createServer(listener, options);

            return {
              ...created,
              listen: () => {
                queueMicrotask(() => {
                  absent.servers[0]?.emit('error', bindError(code));
                });
              },
            };
          }

          const created = createServer(listener);

          created.on('close', () => {
            closedIPv4 += 1;
          });

          return created;
        },
      });

      try {
        const bound = await server.start({ findOpenPort: true });

        expect(bound.address).toBe('127.0.0.1');
        expect(server.address).toBe('127.0.0.1');
        expect(server.isSecure('type=HTTP;ip=127.0.0.1;ordinal=1')).toBe(true);
        expect(
          (await connect(`http://${host}:${String(bound.port)}/bead`, server)).response.status
        ).toBe(201);
        expect([closedIPv4, absent.servers[0]?.closes]).toEqual([0, 1]);

        if (await hasIPv6Loopback()) {
          expect(await isFreeOn('::1', bound.port)).toBe(true);
        }
      } finally {
        await server.stop();
      }

      await expect
        .poll(() => {
          return closedIPv4;
        })
        .toBe(1);
      expect(server.isClosed()).toBe(true);
      expect(absent.servers[0]?.closes).toBe(1);
    }
  });

  test('refuses to start on an address that is no bare IP address, ending closed', async () => {
    const startedOn = async (address: string) => {
      const fake = createFakeHTTPServer({ address: { address, port: 50_000 } });
      const server = createHTTPTransportServer({ createServer: fake.createServer });
      // localhost binds both loopbacks
      const outcome = server.start({ address, port: 50_000 }).then(
        () => {
          return 'listening';
        },
        (reason: unknown) => {
          return reason instanceof ProgrammerError ? reason.message : String(reason);
        }
      );

      await fake.listenEach(LISTENING_NAMES.includes(address) ? 2 : 1);

      const told = await outcome;

      await server.stop();

      // a server refused opened nothing
      return [address, told, server.isClosed(), fake.servers.length];
    };

    expect(await Promise.all(LISTENING_ADDRESSES.map(startedOn))).toEqual(
      LISTENING_ADDRESSES.map((address) => {
        return [address, 'listening', true, 1];
      })
    );
    expect(await Promise.all(LISTENING_NAMES.map(startedOn))).toEqual(
      LISTENING_NAMES.map((address) => {
        return [address, 'listening', true, 2];
      })
    );
    expect(await Promise.all(NO_LISTENING_ADDRESSES.map(startedOn))).toEqual(
      NO_LISTENING_ADDRESSES.map((address) => {
        return [
          address,
          address === '[::1]'
            ? 'a server listens on an IP address, or on localhost, both loopbacks, not "[::1]": write ::1, not [::1]'
            : `a server listens on an IP address, or on localhost, both loopbacks, not "${address}"`,
          true,
          0,
        ];
      })
    );
  });

  test('is secure on the IPv6 loopback or an address in 127.0.0.0/8, and not on a wildcard', async () => {
    const securedOn = async (address: string) => {
      const fake = createFakeHTTPServer({ address: { address, port: 50_000 } });
      const server = createHTTPTransportServer({ createServer: fake.createServer });
      const starting = server.start({ address, port: 50_000 });

      fake.listen();
      await starting;

      try {
        return [address, server.isSecure('type=HTTP;ip=192.0.2.9;ordinal=1')];
      } finally {
        await server.stop();
      }
    };

    expect(
      await Promise.all(['::1', '127.0.0.1', '127.0.0.2', '0.0.0.0', '::'].map(securedOn))
    ).toEqual([
      ['::1', true],
      ['127.0.0.1', true],
      ['127.0.0.2', true],
      ['0.0.0.0', false],
      ['::', false],
    ]);
  });
});

// a notification's kind, which the transport reads no differently from any envelope of its own
const NOTIFICATION = 0x13;

test.describe('createHTTPTransportServer, its bounds', () => {
  test('loses an answer whose client reads slower than minimumSendBytesPerSecond, its connection closed at both ends, and reports it', async () => {
    const { connectScripted, events, exchangeOf, fake, server } = await startScripted({
      minimumSendBytesPerSecond: 1_000,
      sendGracePeriod: 200,
    });
    const { connectionHandle, connectionToken } = connectScripted();
    const asking = exchangeOf(connectionToken);

    fake.feed(asking.request, [envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 })]);
    // * its client takes nothing of the answer: the platform's socket holds it, on any platform,
    // which a loopback's buffers would hide where they take it all
    asking.response.isFinishing = false;

    const sending = server
      .send({ data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1, extra: 92 }) }, connectionHandle)
      .catch((error: unknown) => {
        return error;
      });

    await expect
      .poll(() => {
        return namesOf(events, 'close');
      })
      .toEqual([['close', false, connectionHandle]]);
    expect(namesOf(events, 'error')).toEqual([
      [
        'error',
        `${connectionHandle} is dropped: what waits for its socket was not taken by its deadline, at minimumSendBytesPerSecond 1000 past sendGracePeriod 200 ms`,
        connectionHandle,
      ],
    ]);
    // its exchange lost at its client's end, its connection gone at the server's
    expect([asking.response.isDestroyed, await sending]).toEqual([true, expect.any(Error)]);

    const after = exchangeOf(connectionToken);

    fake.feed(after.request, [envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 3 })]);

    expect([after.response.status, after.response.headers?.[REFUSAL_HEADER]]).toEqual([
      404,
      HTTP_REFUSALS.CONNECTION_UNKNOWN,
    ]);
    await server.stop();
  });

  test("drops a connection whose client reads its listen's batch slower than minimumSendBytesPerSecond, and reports it", async () => {
    const { connectScripted, events, listenOf, server } = await startScripted({
      minimumSendBytesPerSecond: 1_000,
      sendGracePeriod: 200,
    });
    const { connectionHandle, connectionToken } = connectScripted({ isListening: true });
    const stalled = listenOf(connectionToken, { wait: '20000' });
    const envelope = envelopeOf(NOTIFICATION, { callId: 2, extra: 40 });

    // * its client takes nothing of the batch: the platform's socket holds it
    stalled.response.isFinishing = false;
    await server.send({ data: envelope }, connectionHandle);

    await expect
      .poll(() => {
        return namesOf(events, 'close');
      })
      .toEqual([['close', false, connectionHandle]]);
    expect(namesOf(events, 'error')).toEqual([
      [
        'error',
        `${connectionHandle} is dropped: what waits for its socket was not taken by its deadline, at minimumSendBytesPerSecond 1000 past sendGracePeriod 200 ms`,
        connectionHandle,
      ],
    ]);
    // its exchange lost at its client's end, its connection gone at the server's (spec 15.7)
    expect(stalled.response.isDestroyed).toBe(true);

    const next = listenOf(connectionToken, { after: '0', wait: '0' });

    expect([next.response.status, next.response.headers?.[REFUSAL_HEADER]]).toEqual([
      404,
      HTTP_REFUSALS.CONNECTION_UNKNOWN,
    ]);
    await server.stop();
  });

  // spec 15.7, 15.12
  test("loses with an answer past its deadline the batch its connection's listen still writes, over a socket of its own", async () => {
    const { connectScripted, events, exchangeOf, fake, listenOf, server } = await startScripted({
      minimumSendBytesPerSecond: 1_000,
      sendGracePeriod: 200,
    });
    const { connectionHandle, connectionToken } = connectScripted({ isListening: true });
    const listening = listenOf(connectionToken, { wait: '20000' });
    const asking = exchangeOf(connectionToken);

    fake.feed(asking.request, [envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 })]);
    // * its client takes nothing of either; the batch alone would have a minute
    listening.response.isFinishing = false;
    asking.response.isFinishing = false;
    await server.send(
      { data: envelopeOf(NOTIFICATION, { callId: 2, extra: 60_000 }) },
      connectionHandle
    );

    const sending = server
      .send({ data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1 }) }, connectionHandle)
      .catch((error: unknown) => {
        return error;
      });

    await expect
      .poll(() => {
        return namesOf(events, 'close');
      })
      .toEqual([['close', false, connectionHandle]]);
    expect([
      asking.response.isDestroyed,
      listening.response.isDestroyed,
      await sending,
      namesOf(events, 'error').length,
    ]).toEqual([true, true, expect.any(Error), 1]);
    await server.stop();
  });

  // spec 15.7, 15.12
  test('loses with an answer past its deadline each other of a connection closed before, told by its close alone', async () => {
    const { connectScripted, events, exchangeOf, fake, server } = await startScripted({
      minimumSendBytesPerSecond: 1_000,
      sendGracePeriod: 200,
    });
    const { connectionHandle, connectionToken } = connectScripted();
    // * its client takes nothing of either; the second alone would have a minute
    const answers = [
      { callId: 1, extra: 0 },
      { callId: 3, extra: 60_000 },
    ].map(({ callId, extra }) => {
      const { request, response } = exchangeOf(connectionToken);

      fake.feed(request, [envelopeOf(ENVELOPE_KINDS.REQUEST, { callId })]);
      response.isFinishing = false;

      const sending = server
        .send({ data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId, extra }) }, connectionHandle)
        .catch((error: unknown) => {
          return error;
        });

      return { response, sending };
    });

    await expect(server.close(connectionHandle)).resolves.toBe(true);
    await expect
      .poll(() => {
        return answers.map(({ response }) => {
          return response.isDestroyed;
        });
      })
      .toEqual([true, true]);
    expect(
      await Promise.all(
        answers.map(({ sending }) => {
          return sending;
        })
      )
    ).toEqual([expect.any(Error), expect.any(Error)]);
    expect([namesOf(events, 'error'), namesOf(events, 'close')]).toEqual([
      [],
      [['close', true, connectionHandle]],
    ]);
    await server.stop();
  });

  test('keeps an answer whose client takes it within its deadline, and times nothing once it is taken', async () => {
    await using started = await startTransport({
      minimumSendBytesPerSecond: 240,
      sendGracePeriod: 200,
    });
    const { events, server, url } = started;
    const { connectionHandle, connectionToken } = await connect(url, server);
    const answered = post(url, {
      body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }),
      connectionToken,
    });

    await expect
      .poll(() => {
        return namesOf(events, 'message').length;
      })
      .toBe(1);
    await server.send(
      { data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1, extra: 1_048_576 }) },
      connectionHandle
    );

    expect((await bytesOf(await answered)).length).toBe(1_048_584);

    // past what its grace and its rate would have judged, nothing was dropped
    await new Promise((resolve) => {
      setTimeout(resolve, 1_200);
    });

    expect([namesOf(events, 'error'), namesOf(events, 'close')]).toEqual([[], []]);
  });

  test('reports an outbox that passes maximumOutboxBytes as it closes its connection', async () => {
    const { connectScripted, events, server } = await startScripted({ maximumOutboxBytes: 64 });
    const { connectionHandle } = connectScripted({ isListening: true });

    await server.send(
      { data: envelopeOf(NOTIFICATION, { callId: 2, extra: 40 }) },
      connectionHandle
    );
    await server.send(
      { data: envelopeOf(NOTIFICATION, { callId: 2, extra: 40 }) },
      connectionHandle
    );

    expect(
      events.filter(([name]) => {
        return name === 'error' || name === 'close';
      })
    ).toEqual([
      [
        'error',
        `${connectionHandle} is dropped: its outbox would pass maximumOutboxBytes, 64 bytes`,
        connectionHandle,
      ],
      ['close', false, connectionHandle],
    ]);
    await server.stop();
  });

  test('writes 1 byte for a maximumOutboxBytes of 1', async () => {
    const { connectScripted, events, server } = await startScripted({ maximumOutboxBytes: 1 });
    const { connectionHandle } = connectScripted({ isListening: true });

    await server.send({ data: envelopeOf(NOTIFICATION, { callId: 2 }) }, connectionHandle);

    expect(
      events.filter(([name]) => {
        return name === 'error';
      })
    ).toEqual([
      [
        'error',
        `${connectionHandle} is dropped: its outbox would pass maximumOutboxBytes, 1 byte`,
        connectionHandle,
      ],
    ]);
    await server.stop();
  });

  // spec 15.1
  test('drops behind maximumOutboxBytes a connection whose error listener throws, telling its close all the same and dropping what it threw', async () => {
    using uncaught = trapUncaught();
    const { connectScripted, events, exchangeOf, fake, server } = await startScripted({
      maximumOutboxBytes: 64,
    });
    const { connectionHandle, connectionToken } = connectScripted({ isListening: true });
    const heard: string[] = [];

    server.on('error', () => {
      throw new Error('an error listener that throws');
    });
    server.on('error', (error) => {
      heard.push(error.message);
    });

    await server.send(
      { data: envelopeOf(NOTIFICATION, { callId: 2, extra: 40 }) },
      connectionHandle
    );

    // * what the listener threw is dropped: the send settles as with no listener, the listener
    // after it told the drop and nothing else
    await expect(
      server.send({ data: envelopeOf(NOTIFICATION, { callId: 2, extra: 40 }) }, connectionHandle)
    ).resolves.toBeUndefined();
    expect(heard).toEqual([
      `${connectionHandle} is dropped: its outbox would pass maximumOutboxBytes, 64 bytes`,
    ]);
    expect(
      events.filter(([name]) => {
        return name === 'error' || name === 'close';
      })
    ).toEqual([
      [
        'error',
        `${connectionHandle} is dropped: its outbox would pass maximumOutboxBytes, 64 bytes`,
        connectionHandle,
      ],
      ['close', false, connectionHandle],
    ]);
    expect([server.clients, uncaught.thrown]).toEqual([[], []]);

    const after = exchangeOf(connectionToken);

    fake.feed(after.request, [envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 3 })]);

    expect([after.response.status, after.response.headers?.[REFUSAL_HEADER]]).toEqual([
      404,
      HTTP_REFUSALS.CONNECTION_UNKNOWN,
    ]);
    await server.stop();
  });

  test("answers 408 a head that does not come whole within headersTimeout, at its address and its WebSocket's, past it and within 2 seconds of it", async () => {
    await using started = await startTransport({ headersTimeout: 500 });
    const webSocket = createWebSocketTransportServer({ headersTimeout: 500, WebSocketServer });
    const { port: webSocketPort } = await webSocket.start({ address: host, findOpenPort: true });

    try {
      for (const [port, head] of [
        [portOf(started.url), `POST /bead HTTP/1.1\r\nHost: ${host}\r\n`],
        [webSocketPort, `GET / HTTP/1.1\r\nHost: ${host}\r\n`],
      ] as const) {
        // timed from before its dial, since Node counts a socket's first head from its open, so its
        // 408 comes strictly past its time
        const startedAt = performance.now();
        const { read, socket } = await rawSocketOn(port);

        socket.write(head);
        await expect
          .poll(
            () => {
              return read.text.includes('\r\n\r\n');
            },
            { timeout: 5_000 }
          )
          .toBe(true);

        const tookFor = performance.now() - startedAt;

        expect(read.text.split('\r\n')[0], head).toBe('HTTP/1.1 408 Request Timeout');
        expect(read.text, head).not.toContain('bead-refusal');
        expect(tookFor, head).toBeGreaterThan(500);
        expect(tookFor, head).toBeLessThan(500 + 1_000 + 500);
        socket.destroy();
      }
    } finally {
      await webSocket.stop();
    }
  });

  test('sets headersTimeout, keepAliveTimeout, no requestTimeout and a connectionsCheckingInterval of a second on every server createServer builds, its 408 within a second of its time', async () => {
    const built: ReturnType<typeof createServer>[] = [];
    const server = createHTTPTransportServer({
      createServer: (listener) => {
        const instance = createServer(listener);

        built.push(instance);

        return instance;
      },
      headersTimeout: 700,
    });
    const { port } = await server.start({ findOpenPort: true });

    try {
      // on localhost, one for each loopback
      expect(
        built.map((instance) => {
          const { connectionsCheckingInterval, headersTimeout, keepAliveTimeout, requestTimeout } =
            instance as IHeadBoundServerLike;

          return [headersTimeout, keepAliveTimeout, requestTimeout, connectionsCheckingInterval];
        })
      ).toEqual([
        [700, 700, 0, 1_000],
        [700, 700, 0, 1_000],
      ]);

      const { read, socket } = await rawSocketOn(port);
      const sentAt = Date.now();

      socket.write(`POST /bead HTTP/1.1\r\nHost: ${host}\r\n`);
      await expect
        .poll(() => {
          return read.text.includes('\r\n\r\n');
        })
        .toBe(true);

      expect(read.text.split('\r\n')[0]).toBe('HTTP/1.1 408 Request Timeout');
      expect(Date.now() - sentAt).toBeLessThan(700 + 1_000 + 500);
      socket.destroy();
    } finally {
      await server.stop();
    }
  });

  test('refuses a headersTimeout, a sendGracePeriod, a bodyGracePeriod, a minimumSendBytesPerSecond or a minimumBodyBytesPerSecond it cannot hold, as it is built', () => {
    for (const [options, refusal] of [
      [
        { headersTimeout: 0 },
        'headersTimeout is a number of milliseconds from 1 to 2147483647, not 0',
      ],
      [
        { sendGracePeriod: Infinity },
        'sendGracePeriod is a number of milliseconds from 1 to 2147483647, not Infinity',
      ],
      [
        { bodyGracePeriod: -1 },
        'bodyGracePeriod is a number of milliseconds from 1 to 2147483647, not -1',
      ],
      [{ minimumSendBytesPerSecond: 1.5 }, 'minimumSendBytesPerSecond is a whole number, not 1.5'],
      [
        { minimumBodyBytesPerSecond: 0 },
        'minimumBodyBytesPerSecond is a whole number above 0, not 0',
      ],
    ] as const) {
      expect(() => {
        return createHTTPTransportServer({
          createServer: (listener) => {
            return createServer(listener);
          },
          ...options,
        });
      }).toThrow(new ProgrammerError(refusal));
    }
  });
});

test.describe("createHTTPTransportServer, its head's delay", () => {
  test.afterAll(async () => {
    await tcpSocketsClosed();
  });

  // a request handed on, on a raw socket of its own, its timers on the test clock
  const handOn = async (
    started: Awaited<ReturnType<typeof startTransport>>,
    { callId, connectionToken }: { callId: number; connectionToken: string }
  ) => {
    const { events, server, url } = started;
    const handed = namesOf(events, 'message').length;
    const raw = await rawSocketOn(portOf(url));
    const request = envelopeOf(ENVELOPE_KINDS.REQUEST, { callId });

    raw.socket.write(postHeadOf(connectionToken, request.length));
    raw.socket.write(request);
    await expect
      .poll(() => {
        return namesOf(events, 'message').length;
      })
      .toBe(handed + 1);
    expect(server.gauges().counts['waitingExchanges']).toBe(1);

    return raw;
  };

  // the head a raw socket read, in lower case, once it came whole
  const headOf = async (read: { text: string }) => {
    await expect
      .poll(() => {
        return read.text.includes('\r\n\r\n');
      })
      .toBe(true);

    return read.text.slice(0, read.text.indexOf('\r\n\r\n')).toLowerCase();
  };

  const afterHeadOf = (read: { text: string }) => {
    return read.text.slice(read.text.indexOf('\r\n\r\n') + 4);
  };

  test('answers a request whole when its answer comes before 40 ms passed from its hand-off, its content-length with its head, over HTTP/1.1 (spec 15.7)', async () => {
    const clock = createTestClock();

    await using started = await startTransport({ clock });
    const { server, url } = started;
    const { connectionHandle, connectionToken } = await connect(url, server);
    const answer = envelopeOf(ENVELOPE_KINDS.FAILURE, { callId: 5 });

    // a turn after its hand-off, as the router answers it, the clock never advanced
    server.on('message', () => {
      setImmediate(() => {
        void server.send({ data: answer }, connectionHandle);
      });
    });

    const response = await post(url, {
      body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 5 }),
      connectionToken,
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(BEAD_MEDIA_TYPE);
    expect(response.headers.get('content-length')).toBe(String(answer.length));
    expect(response.headers.get('transfer-encoding')).toBeNull();
    expect(await bytesOf(response)).toEqual([...answer]);
  });

  test('sends the head of a request still unanswered 40 ms after its hand-off, then its answer chunked, over HTTP/1.1 (spec 15.7)', async () => {
    const clock = createTestClock();

    await using started = await startTransport({ clock });
    const { server, url } = started;
    const { connectionHandle, connectionToken } = await connect(url, server);
    const answer = envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 7 });
    const { read, socket } = await handOn(started, { callId: 7, connectionToken });

    try {
      // one timer for its head and its exchange: its head's delay first
      expect(clock.armed.at(-1)?.delay).toBe(HEAD_DELAY_MILLISECONDS);

      await clock.tickAsync(HEAD_DELAY_MILLISECONDS - 1);

      expect(read.text).toBe('');

      await clock.tickAsync(1);

      const head = await headOf(read);

      expect(head).toMatch(/^http\/1\.1 200 /u);
      expect(head).toContain(`\r\ncontent-type: ${BEAD_MEDIA_TYPE}`);
      expect(head).toContain('\r\ntransfer-encoding: chunked');
      expect(head).not.toContain('content-length');
      // then armed again, for what is left of its exchange timeout
      expect(clock.armed.at(-1)?.delay).toBe(EXCHANGE_TIMEOUT - HEAD_DELAY_MILLISECONDS);

      await server.send({ data: answer }, connectionHandle);
      await expect
        .poll(() => {
          return read.text.endsWith('\r\n0\r\n\r\n');
        })
        .toBe(true);
      expect(afterHeadOf(read)).toBe(`8\r\n${Buffer.from(answer).toString('latin1')}\r\n0\r\n\r\n`);
    } finally {
      socket.destroy();
    }
  });

  test("counts a request's exchange timeout from its hand-off, the 40 ms of its head within it (spec 15.7)", async () => {
    const clock = createTestClock();

    await using started = await startTransport({ clock, exchangeTimeout: 100 });
    const { events, server, url } = started;
    const { connectionHandle, connectionToken } = await connect(url, server);
    const { read, socket } = await handOn(started, { callId: 9, connectionToken });

    try {
      await clock.tickAsync(HEAD_DELAY_MILLISECONDS);

      expect(await headOf(read)).toMatch(/^http\/1\.1 200 /u);

      await clock.tickAsync(100 - HEAD_DELAY_MILLISECONDS - 1);

      expect(server.gauges().connectionHandles).toEqual(new Set([connectionHandle]));
      expect(namesOf(events, 'close')).toEqual([]);

      await clock.tickAsync(1);

      // its connection lost, and its exchange cut after its head, never ended
      expect(namesOf(events, 'close')).toEqual([['close', false, connectionHandle]]);
      await expect
        .poll(() => {
          return read.isClosed;
        })
        .toBe(true);
      expect(read.text).not.toContain('\r\n0\r\n\r\n');
    } finally {
      socket.destroy();
    }
  });

  test('cuts a request whose exchange timeout is 40 ms or less at that timeout, its head going with its cut (spec 15.7)', async () => {
    const clock = createTestClock();

    await using started = await startTransport({ clock, exchangeTimeout: 10 });
    const { events, server, url } = started;
    const { connectionHandle, connectionToken } = await connect(url, server);
    const { read, socket } = await handOn(started, { callId: 11, connectionToken });
    const armedAt = clock.armed.length - 1;

    try {
      // its exchange timer alone, at its timeout
      expect(clock.armed[armedAt]?.delay).toBe(10);

      await clock.tickAsync(9);

      expect(read.text).toBe('');

      await clock.tickAsync(1);

      expect(await headOf(read)).toMatch(/^http\/1\.1 200 /u);
      expect(namesOf(events, 'close')).toEqual([['close', false, connectionHandle]]);
      await expect
        .poll(() => {
          return read.isClosed;
        })
        .toBe(true);
      expect(read.text).not.toContain('\r\n0\r\n\r\n');
      // one timer armed for it, at 10 ms, and none after
      expect(
        clock.armed.slice(armedAt).map(({ delay }) => {
          return delay;
        })
      ).toEqual([10]);
    } finally {
      socket.destroy();
    }
  });

  test('ends a request cancelled before its head went 204, empty, and one cancelled after it 200, empty (spec 15.6, 15.7)', async () => {
    const clock = createTestClock();

    await using started = await startTransport({ clock });
    const { server, url } = started;
    const { connectionToken } = await connect(url, server);
    const cancelOf = (callId: number) => {
      return post(url, { body: envelopeOf(ENVELOPE_KINDS.CANCEL, { callId }), connectionToken });
    };

    // cancelled with the clock unadvanced: its head never went, and it ends 204, empty
    const early = await handOn(started, { callId: 13, connectionToken });

    try {
      expect((await cancelOf(13)).status).toBe(204);

      const head = await headOf(early.read);

      expect(head).toMatch(/^http\/1\.1 204 /u);
      expect(head).not.toContain('transfer-encoding');
      expect(afterHeadOf(early.read)).toBe('');
    } finally {
      early.socket.destroy();
    }

    // cancelled once its head went, 40 ms after its hand-off: its 200 ends with no body
    const late = await handOn(started, { callId: 15, connectionToken });

    try {
      await clock.tickAsync(HEAD_DELAY_MILLISECONDS);

      expect(await headOf(late.read)).toMatch(/^http\/1\.1 200 /u);
      expect((await cancelOf(15)).status).toBe(204);
      await expect
        .poll(() => {
          return late.read.text.endsWith('\r\n\r\n0\r\n\r\n');
        })
        .toBe(true);
      expect(afterHeadOf(late.read)).toBe('0\r\n\r\n');
    } finally {
      late.socket.destroy();
    }
  });
});

test.describe("createHTTPTransportServer, on a request's Expect", () => {
  // how long a client waits for what it expects before it fails: past every bound of the server's
  const EXPECT_PATIENCE = 10_000;

  // * past a client's own patience, so that a 100 that never comes fails by its poll
  test.describe.configure({ timeout: 3 * EXPECT_PATIENCE });

  /** A POST's head on a connection, its `Expect` lines in their order, closing its connection. */
  const expectingHeadOf = (
    connectionToken: string,
    { expects, length }: { expects: readonly string[]; length: number }
  ): string => {
    return [
      'POST /bead HTTP/1.1',
      `Host: ${host}`,
      `Content-Type: ${BEAD_MEDIA_TYPE}`,
      `${CONNECTION_TOKEN_HEADER}: ${connectionToken}`,
      ...expects.map((value) => {
        return `Expect: ${value}`;
      }),
      `Content-Length: ${String(length)}`,
      'Connection: close',
      '',
      '',
    ].join('\r\n');
  };

  /** What `octets`, written at once on a raw socket to `port`, brought back by its close. */
  const closedTextOf = async (port: number, octets: string | Uint8Array): Promise<string> => {
    const { read, socket } = await rawSocketOn(port);

    try {
      socket.write(typeof octets === 'string' ? Buffer.from(octets, 'latin1') : octets);
      await expect
        .poll(
          () => {
            return read.isClosed;
          },
          { timeout: EXPECT_PATIENCE }
        )
        .toBe(true);

      return read.text;
    } finally {
      socket.destroy();
    }
  };

  /**
   * A POST's head on a connection from `authority`, its `Expect` lines in their order and the lines
   * of `fields`, declaring `length` bytes of body, its connection not asked closed.
   */
  const withheldHeadOf = (
    connectionToken: string,
    {
      authority = host,
      expects,
      fields = [],
      length,
    }: { authority?: string; expects: readonly string[]; fields?: string[]; length: number }
  ): string => {
    return [
      'POST /bead HTTP/1.1',
      `Host: ${authority}`,
      `Content-Type: ${BEAD_MEDIA_TYPE}`,
      `${CONNECTION_TOKEN_HEADER}: ${connectionToken}`,
      ...fields,
      ...expects.map((value) => {
        return `Expect: ${value}`;
      }),
      `Content-Length: ${String(length)}`,
      '',
      '',
    ].join('\r\n');
  };

  /** The status of a connect on `stream` of a raw session, its session ended by no GOAWAY. */
  const connectedOn = async (
    raw: Awaited<ReturnType<typeof rawSessionOverHTTP2>>,
    stream: number
  ): Promise<number | undefined> => {
    raw.request(stream, {
      fields: [
        ['content-type', BEAD_MEDIA_TYPE],
        ['content-length', '0'],
      ],
      path: '/bead',
    });
    await raw.until((frames) => {
      return streamEndOf(frames, stream).isWhole;
    }, EXPECT_PATIENCE);
    expect(
      raw.frames.filter(({ type }) => {
        return type === 'GOAWAY';
      })
    ).toEqual([]);

    return streamEndOf(raw.frames, stream).status;
  };

  /**
   * A transport under TLS, HTTP/2 and HTTP/1.1 on one port, of `options` besides, and an HTTP/2
   * session to it.
   */
  const startOverHTTP2 = async (options: Partial<IHTTPTransportServerOptions> = {}) => {
    const started = await startTransport({
      createServer: (listener) => {
        return createSecureServer({ ...TLS_FIXTURE, allowHTTP1: true }, (request, response) => {
          listener(request, response);
        });
      },
      ...options,
    });
    const session = connectHTTP2(`https://${host}:${String(portOf(started.url))}`, {
      ca: TLS_FIXTURE.cert,
    });

    session.on('error', () => {});

    return {
      session,
      started,
      [Symbol.asyncDispose]: async () => {
        session.close();
        await started[Symbol.asyncDispose]();
      },
    };
  };

  /** The token of a connection drawn over HTTP/2. */
  const drawnOverHTTP2 = async (session: HTTP2TestSession): Promise<string> => {
    const stream = session.request({
      ':method': 'POST',
      ':path': '/bead',
      'content-type': BEAD_MEDIA_TYPE,
      'content-length': '0',
    });
    const [headers] = (await Promise.all([
      once(stream, 'response'),
      new Promise<void>((resolve) => {
        stream.on('data', () => {});
        stream.once('close', resolve);
        stream.end();
      }),
    ])) as [Record<string, unknown>[], unknown];

    return String(headers[0]?.[CONNECTION_TOKEN_HEADER]);
  };

  /**
   * An exchange over HTTP/2 that expects 100, its body withheld: each status heard in order, 100 for
   * a `continue`, and its stream's code once it closed.
   */
  const expectingOverHTTP2 = (session: HTTP2TestSession, headers: Record<string, string>) => {
    const heard: string[] = [];
    const stream = session.request({
      ':method': 'POST',
      ':path': '/bead',
      'content-type': BEAD_MEDIA_TYPE,
      ...headers,
    });
    const closed = new Promise<number>((resolve) => {
      stream.once('close', () => {
        resolve(stream.rstCode);
      });
    });

    stream.on('continue', () => {
      heard.push('100');
    });
    stream.on('response', (fields) => {
      heard.push(String(fields[':status']));
    });
    stream.on('data', () => {});
    stream.on('error', () => {});

    return {
      closed,
      heard,
      stream,
      until: async (count: number): Promise<void> => {
        await expect
          .poll(
            () => {
              return heard.length >= count;
            },
            { timeout: EXPECT_PATIENCE }
          )
          .toBe(true);
      },
    };
  };

  // spec 15.12; RFC 9110 §10.1.1
  test('sends 100 over HTTP/2 to an admitted request that expects it, in any case, before its body comes, and none to one whose content-length is 0', async () => {
    await using over = await startOverHTTP2({ bodyGracePeriod: 5_000 });
    const { session } = over;
    const connectionToken = await drawnOverHTTP2(session);

    for (const [index, value] of ['100-continue', '100-Continue'].entries()) {
      const cancel = envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 3 + index });
      const exchange = expectingOverHTTP2(session, {
        [CONNECTION_TOKEN_HEADER]: connectionToken,
        'content-length': String(cancel.length),
        expect: value,
      });

      // * the body goes once the 100 came, never before: with none, the poll fails at its bound
      await exchange.until(1);
      expect(exchange.heard, value).toEqual(['100']);
      exchange.stream.end(cancel);
      await exchange.until(2);
      expect(exchange.heard, value).toEqual(['100', '204']);
    }

    // a stream its HEADERS frame did not end, of a length of 0: the answer is the first status
    const empty = expectingOverHTTP2(session, {
      [CONNECTION_TOKEN_HEADER]: connectionToken,
      'content-length': '0',
      expect: '100-continue',
    });

    // * its end in a frame of its own, after its HEADERS
    if (empty.stream.pending) {
      await once(empty.stream, 'ready');
    }

    await sleep(1_500);
    expect(empty.heard).toEqual([]);
    empty.stream.end();
    await empty.until(1);
    expect(empty.heard).toEqual(['400']);
  });

  // spec 15.12; RFC 9110 §10.1.1
  test('sends 100 to an admitted request that expects it and sent its body with its head, then answers it', async () => {
    await using started = await startTransport();
    const { connectionToken } = await connect(started.url, started.server);
    const cancel = envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 5 });
    const text = await closedTextOf(
      portOf(started.url),
      Buffer.concat([
        Buffer.from(
          expectingHeadOf(connectionToken, { expects: ['100-continue'], length: cancel.length }),
          'latin1'
        ),
        cancel,
      ])
    );

    expect(statusesOf(text)).toEqual(['100', '204']);
  });

  // spec 15.12
  test("hands a request that expects 100 to the listener the application's createServer wraps", async () => {
    let seen = 0;
    await using started = await startTransport({
      createServer: (listener) => {
        return createServer((request, response) => {
          if (request.headers.expect !== undefined) {
            seen += 1;
          }

          listener(request, response);
        });
      },
    });
    const port = portOf(started.url);
    const { connectionToken } = await connect(started.url, started.server);
    const cancel = envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 7 });
    const statuses: string[][] = [
      statusesOf(
        await closedTextOf(
          port,
          rawConnectOf(host, 'Expect: 100-continue\r\nConnection: close\r\n')
        )
      ),
    ];

    for (const value of ['100-continue', '100-Continue', '100-continue, foo']) {
      const head = expectingHeadOf(connectionToken, { expects: [value], length: cancel.length });

      statuses.push(
        statusesOf(await closedTextOf(port, Buffer.concat([Buffer.from(head, 'latin1'), cancel])))
      );
    }

    expect(statuses).toEqual([['201'], ['100', '204'], ['100', '204'], ['417']]);
    expect(seen, 'the requests its listener saw').toBe(4);
  });

  // spec 15.12; RFC 9110 §10.1.1
  test('leaves Expect to an application whose server listens to checkContinue itself, its listener added before or after start: one 100, the request handed on once', async () => {
    for (const isLate of [false, true]) {
      let viaCheck = 0;
      let viaRequest = 0;
      let addLate = (): void => {};
      await using started = await startTransport({
        createServer: (listener) => {
          const server = createServer((request, response) => {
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

      const { connectionToken } = await connect(started.url, started.server);
      const cancel = envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 43 });
      const text = await continuedOn(portOf(started.url), {
        body: cancel,
        head: expectingHeadOf(connectionToken, {
          expects: ['100-continue'],
          length: cancel.length,
        }),
      });

      // * read once the answer is read and the socket ended: a second hand-on comes in the same turn
      expect(statusesOf(text), isLate ? 'added after start' : 'added before').toEqual([
        '100',
        '204',
      ]);
      expect(viaCheck + viaRequest, 'the times the transport took the request').toBe(1);
      expect(namesOf(started.events, 'message')).toHaveLength(1);
    }
  });

  // spec 15.6, 15.12; RFC 9110 §5.6.1.2, §10.1.1, §15.5.18; RFC 9113 §8.1
  test("answers 417 to an Expect other than 100-continue alone after HTTP's own refusals and before its host, serves one that holds no member, and over HTTP/2 resets its stream NO_ERROR after the 417, its session kept", async () => {
    await using started = await startTransport();
    const port = portOf(started.url);
    const refusals = refusalsOf(started.server);
    const { connectionToken } = await connect(started.url, started.server);
    const cancel = envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 3 });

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
      const text = await closedTextOf(
        port,
        withheldHeadOf(connectionToken, { expects, length: cancel.length })
      );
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
      const text = await closedTextOf(
        port,
        Buffer.concat([
          Buffer.from(
            expectingHeadOf(connectionToken, { expects: [value], length: cancel.length }),
            'latin1'
          ),
          cancel,
        ])
      );

      expect(statusesOf(text), `Expect: ${value}`).toEqual(['204']);
    }

    // `100-continue` alone in any case: 100, then its body, then its answer
    const cased = await continuedOn(port, {
      body: cancel,
      head: expectingHeadOf(connectionToken, { expects: ['100-Continue'], length: cancel.length }),
    });

    expect(statusesOf(cased)).toEqual(['100', '204']);

    // HTTP's own 400 before it; the 417 before the host is judged, the lone token's 403 after it
    const answers: (string | undefined)[][] = [];

    for (const [authority, value] of [
      ['a@b', 'foo'],
      ['elsewhere.test', 'foo'],
      ['elsewhere.test', '100-continue'],
    ] as const) {
      const text = await closedTextOf(
        port,
        withheldHeadOf(connectionToken, { authority, expects: [value], length: cancel.length })
      );

      answers.push([...statusesOf(text), /\r\nbead-refusal: ([^\r]*)/iu.exec(text)?.[1]]);
    }

    expect(answers).toEqual([
      ['400', undefined],
      ['417', undefined],
      ['403', HTTP_REFUSALS.HOST],
    ]);
    // * read once each answer was read and its socket ended: a refusal is told as it is written
    expect(
      refusals.map(({ reason, status }) => {
        return `${String(status)} ${reason}`;
      })
    ).toEqual([`403 ${HTTP_REFUSALS.HOST}`]);

    // over HTTP/2, the stream left open: a whole 417, then its reset, then a connect on its session
    await using over = await startOverHTTP2();
    const token = await drawnOverHTTP2(over.session);
    await using raw = await rawSessionOverHTTP2(portOf(over.started.url));

    raw.request(1, {
      fields: [
        ['content-type', BEAD_MEDIA_TYPE],
        [CONNECTION_TOKEN_HEADER, token],
        ['content-length', '8'],
        ['expect', 'foo'],
      ],
      isOpen: true,
      path: '/bead',
    });
    await raw.until((frames) => {
      return streamEndOf(frames, 1).isWhole;
    }, EXPECT_PATIENCE);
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
    expect(await connectedOn(raw, 3)).toBe(201);
  });

  // spec 15.12; RFC 9112 §9.6
  test('reads on behind a 417 to an Expect whose request sends a large body at once, its client reading the 417', async () => {
    await using started = await startTransport();
    const port = portOf(started.url);
    const { connectionToken } = await connect(started.url, started.server);
    const body = Buffer.alloc(8_000_000);

    // * its 417 read whole, then its socket's end, a FIN or a reset: what it read on is dropped
    for (let run = 1; run <= 5; run += 1) {
      const text = await closedTextOf(
        port,
        Buffer.concat([
          Buffer.from(
            withheldHeadOf(connectionToken, { expects: ['foo'], length: body.length }),
            'latin1'
          ),
          body,
        ])
      );
      const [head = '', rest] = text.split('\r\n\r\n');

      expect([statusesOf(text), rest], `run ${String(run)}`).toEqual([['417'], '']);
      expect(head.toLowerCase().split('\r\n'), `run ${String(run)}`).toContain('connection: close');
    }
  });

  // spec 15.6, 15.9, 15.12; RFC 9110 §10.1.1
  test('judges a stop under way and a listen before any 100 its request expects', async () => {
    const held: (() => void)[] = [];
    // * the application's server holds what names /held until the stop began
    await using started = await startTransport({
      createServer: (listener) => {
        return createServer((request, response) => {
          if (request.headers['bead-test-hold'] === undefined) {
            return (listener(request, response), undefined);
          }

          held.push(() => {
            listener(request, response);
          });

          return undefined;
        });
      },
    });
    const port = portOf(started.url);
    const deaf = await connect(started.url, started.server);
    const listening = (await post(started.url, { headers: { [LISTEN_HEADER]: '?1' } })).headers.get(
      CONNECTION_TOKEN_HEADER
    );
    const listenOf = (connectionToken: string): string => {
      return [
        'GET /bead HTTP/1.1',
        `Host: ${host}`,
        `${CONNECTION_TOKEN_HEADER}: ${connectionToken}`,
        `${AFTER_HEADER}: 0`,
        'Expect: 100-continue',
        'Content-Length: 8',
        '',
        '',
      ].join('\r\n');
    };
    const answers: (string | undefined)[][] = [];

    // a listen that declares a body: 400 on a connection that said it listens, 409 on one that did
    // not, each first, its body withheld
    for (const connectionToken of [listening ?? '', deaf.connectionToken]) {
      const text = await closedTextOf(port, listenOf(connectionToken));

      answers.push([...statusesOf(text), /\r\nbead-refusal: ([^\r]*)/iu.exec(text)?.[1]]);
    }

    // a POST of a connection the stop under way closes: 404 connection-unknown first
    const { read, socket } = await rawSocketOn(port);

    try {
      socket.write(
        withheldHeadOf(deaf.connectionToken, {
          expects: ['100-continue'],
          fields: ['Bead-Test-Hold: 1'],
          length: 8,
        })
      );
      await expect
        .poll(() => {
          return held.length;
        })
        .toBe(1);
      started.server.once('close', () => {
        held.shift()?.();
      });
      await started.server.stop();
      await expect
        .poll(
          () => {
            return read.isClosed;
          },
          { timeout: EXPECT_PATIENCE }
        )
        .toBe(true);
      answers.push([...statusesOf(read.text), /\r\nbead-refusal: ([^\r]*)/iu.exec(read.text)?.[1]]);
    } finally {
      socket.destroy();
    }

    expect(answers).toEqual([
      ['400', HTTP_REFUSALS.MALFORMED],
      ['409', HTTP_REFUSALS.LISTEN_UNDECLARED],
      ['404', HTTP_REFUSALS.CONNECTION_UNKNOWN],
    ]);
  });

  // spec 15.12; RFC 9113 §8.1
  test('resets over HTTP/2 NO_ERROR the stream of a body refused 408 as it stops after its answer, its session kept', async () => {
    await using over = await startOverHTTP2({ bodyGracePeriod: 1_000 });
    const refusals = refusalsOf(over.started.server);
    const token = await drawnOverHTTP2(over.session);
    await using raw = await rawSessionOverHTTP2(portOf(over.started.url));

    // half its body, then nothing: its 408 once its grace passed, whole, then its reset
    raw.request(1, {
      body: envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 3 }).subarray(0, 4),
      fields: [
        ['content-type', BEAD_MEDIA_TYPE],
        [CONNECTION_TOKEN_HEADER, token],
        ['content-length', '8'],
      ],
      isOpen: true,
      path: '/bead',
    });
    await raw.until((frames) => {
      return streamEndOf(frames, 1).isWhole;
    }, EXPECT_PATIENCE);
    await raw.until((frames) => {
      return streamEndOf(frames, 1).reset !== undefined;
    }, LINGER_MILLISECONDS);
    expect(streamEndOf(raw.frames, 1)).toEqual({
      isAfterReset: false,
      isWhole: true,
      reset: http2Constants.NGHTTP2_NO_ERROR,
      status: 408,
    });
    expect(
      refusals.map(({ reason, status }) => {
        return `${String(status)} ${reason}`;
      })
    ).toEqual([`408 ${HTTP_REFUSALS.TOO_SLOW}`]);
    expect(await connectedOn(raw, 3)).toBe(201);
  });

  // spec 15.12; RFC 9110 §10.1.1
  test("sends 100 as a route of the application's own beside the transport first reads its body and none after a final response", async () => {
    // over HTTP/1.1: a 100 as the route reads, then its answer; the answer alone from its head,
    // then the socket's end
    await using started = await startTransport({
      createServer: (listener) => {
        return createServer((request, response) => {
          if (request.url?.startsWith('/app/') === true) {
            return (routeOfTheApplication(request, response), undefined);
          }

          listener(request, response);

          return undefined;
        });
      },
    });
    const port = portOf(started.url);
    const read = await continuedOn(port, {
      body: 'hi',
      head: routedHeadOf('/app/read', { isClosing: true }),
    });

    expect([statusesOf(read), read.endsWith('\r\n\r\nhi')]).toEqual([['100', '200'], true]);
    expect(
      statusesOf(await closedTextOf(port, routedHeadOf('/app/head', { isClosing: false })))
    ).toEqual(['200']);

    // over HTTP/2, by order alone: a stream that answers from its head is never ended
    await using over = await startOverHTTP2({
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
    const routed = { 'content-length': '2', expect: '100-continue' };
    const reading = expectingOverHTTP2(over.session, { ...routed, ':path': '/app/read' });

    reading.stream.once('continue', () => {
      reading.stream.end('hi');
    });
    await reading.until(2);
    expect(reading.heard).toEqual(['100', '200']);

    const heading = expectingOverHTTP2(over.session, { ...routed, ':path': '/app/head' });

    await heading.until(1);
    expect(heading.heard).toEqual(['200']);
    heading.stream.close();
  });
});

test('refuses a text message before it goes, its connection kept (spec 15.2)', async () => {
  await using started = await startTransport();
  const { server, url } = started;
  await using client = createHTTPTransportClient();
  const heard = Promise.withResolvers<number[]>();
  const refusal = new ProgrammerError('an HTTP exchange carries one envelope, as bytes');

  client.on('message', ({ data }) => {
    heard.resolve([...new Uint8Array(data as ArrayBuffer)]);
  });
  await client.connect({ host: '127.0.0.1', port: Number(new URL(url).port) });

  const connectionHandle = server.clients[0]!.connectionHandle;

  await expect(server.send({ data: 'text' }, connectionHandle)).rejects.toThrow(refusal);
  // judged before its handle is looked for
  await expect(server.send({ data: 'text' }, 'type=HTTP;ip=127.0.0.1;ordinal=999')).rejects.toThrow(
    refusal
  );

  const envelope = envelopeOf(EnvelopeKind.NOTIFICATION, { callId: 1 });

  await server.send({ data: envelope }, connectionHandle);
  expect(await heard.promise).toEqual([...envelope]);
  expect([client.isOpen(), server.clients.length]).toEqual([true, 1]);
});
