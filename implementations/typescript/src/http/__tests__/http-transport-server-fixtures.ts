import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import {
  type ClientHttp2Session,
  type ClientHttp2Stream,
  type ClientSessionOptions,
  type ClientSessionRequestOptions,
  connect as connectNodeHTTP2,
  type Http2SecureServer,
  type IncomingHttpHeaders,
  type IncomingHttpStatusHeader,
  type OutgoingHttpHeaders,
  type SecureClientSessionOptions,
  type ServerHttp2Stream,
} from 'node:http2';
import { connect as connectTcp, type Socket } from 'node:net';
import type { TLSSocket } from 'node:tls';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect } from '@playwright/test';
import {
  AFTER_HEADER,
  BEAD_MEDIA_TYPE,
  CONNECTION_TOKEN_HEADER,
  createHTTPTransportServer,
  LISTEN_HEADER,
  REFUSAL_HEADER,
  WAIT_HEADER,
  type HTTPRequestListener,
  type HTTPTransportServer,
  type IHTTPServerLike,
  type IHTTPTransportServerOptions,
} from '../http-transport-server';
import { routeExpectations } from '../server-fields';
import type {
  IHTTPRequestLike,
  IHTTPResponseLike,
  ITransportServerRefusal,
  TransportServerConnectionHandle,
} from '../../transport/server-types';
import type { Listened } from '../../runtime/listened';
import { createFakeHTTPServer } from './fake-http-server';

/**
 * What the HTTP server's suites share: a transport started, its requests, and what reads what
 * it answered and emitted.
 */

interface IHTTP2ClientStreamEvents {
  close: [];
  continue: [];
  data: [chunk: Buffer];
  end: [];
  error: [error: Error];
  response: [
    headers: IncomingHttpHeaders & IncomingHttpStatusHeader,
    flags: number,
    rawHeaders: string[],
  ];
}

interface IHTTP2ClientSessionEvents {
  close: [];
  connect: [session: ClientHttp2Session, socket: Socket | TLSSocket];
  error: [error: Error];
  goaway: [errorCode: number, lastStreamID: number, opaqueData?: Buffer];
}

interface IHTTP2SecureServerEvents {
  connection: [socket: Socket];
  secureConnection: [socket: TLSSocket];
  stream: [
    stream: ServerHttp2Stream,
    headers: IncomingHttpHeaders,
    flags: number,
    rawHeaders: string[],
  ];
}

interface IExpectationEvents<Response> {
  checkContinue: [request: IHTTPRequestLike, response: Response];
  checkExpectation: [request: IHTTPRequestLike, response: Response];
  request: [request: IHTTPRequestLike, response: Response];
}

export type ExpectedRequestEmitter<Response> = Listened<EventEmitter, IExpectationEvents<Response>>;
export type HTTP2TestServer = Listened<Http2SecureServer, IHTTP2SecureServerEvents>;
type HTTP2TestStream = Listened<ClientHttp2Stream, IHTTP2ClientStreamEvents>;
export type HTTP2TestSession = Listened<
  Omit<ClientHttp2Session, 'request'>,
  IHTTP2ClientSessionEvents
> & {
  request(
    headers?: OutgoingHttpHeaders | readonly string[],
    options?: ClientSessionRequestOptions
  ): HTTP2TestStream;
};

// helpers

/** Node's HTTP/2 client, with its stream and session events available together. */
export const connectHTTP2 = (
  authority: string,
  options?: ClientSessionOptions | SecureClientSessionOptions
): HTTP2TestSession => {
  return connectNodeHTTP2(authority, options) as HTTP2TestSession;
};

export const host = '127.0.0.1';

/**
 * A request as Node hands it over, of `fields` in their order and nothing else: `headers` keeps a
 * field's first line, as Node's HTTP/2 keeps one it holds to one value, and `rawHeaders` every one.
 * Where Node's HTTP/1.1 joins other fields' lines in `headers`, this keeps the first: a judged field
 * is read from `rawHeaders` alone, `headers` for a field's presence and its length.
 */
export const requestLikeOf = (fields: readonly (readonly [string, string])[]): IHTTPRequestLike => {
  const headers: Record<string, string> = {};

  for (const [name, value] of fields) {
    headers[name.toLowerCase()] ??= value;
  }

  return {
    destroy: () => {
      return undefined;
    },
    headers,
    httpVersion: '1.1',
    httpVersionMajor: 1,
    on: () => {
      return undefined;
    },
    rawHeaders: fields.flat(),
    socket: {},
  };
};

/** A bearer credential, RFC 6750's own example, its auth-scheme included. */
export const BEARER = 'Bearer mF_9.B5f-4.1JqM';

/** A page of another origin, which a server answers CORS to when `origins` names it. */
export const PAGE = 'https://page.test';

/** What a preflight from {@link PAGE} is answered beside its 204, whatever it asks for, but the fields it allows. */
const PREFLIGHT_ANSWER = Object.freeze({
  'access-control-allow-credentials': null,
  'access-control-allow-methods': 'GET, POST, DELETE',
  'access-control-allow-origin': PAGE,
  'access-control-expose-headers': '*',
  'access-control-max-age': '7200',
  'bead-refusal': null,
  'cache-control': 'no-store',
  vary: 'Origin',
  'x-content-type-options': 'nosniff',
});

/**
 * What a preflight from {@link PAGE} is answered beside its 204, whatever method it asks for:
 * `authorization`, the fields it asks for as they came, then any.
 */
export const preflightAnswerOf = (asked?: string) => {
  const allowed = ['authorization', ...(asked === undefined ? [] : [asked]), '*'];

  return { ...PREFLIGHT_ANSWER, 'access-control-allow-headers': allowed.join(', ') };
};

/** The fields `expected` names, as `headers` carries them: each one's value, or null when absent. */
export const fieldsOf = (
  headers: { get(name: string): string | null | undefined },
  expected: Readonly<Record<string, string | null>>
) => {
  return Object.fromEntries(
    Object.keys(expected).map((name) => {
      return [name, headers.get(name) ?? null];
    })
  );
};

/** An envelope as the transport reads it: its layout, its kind, its call id, and `extra` bytes. */
export const envelopeOf = (
  kind: number,
  { callId, extra = 0, layout = 0xa1 }: { callId: number; extra?: number; layout?: number }
): Uint8Array => {
  const bytes = new Uint8Array(8 + extra).fill(7);
  const view = new DataView(bytes.buffer);

  view.setUint8(0, layout);
  view.setUint8(1, kind);
  view.setUint32(4, callId);

  return bytes;
};

/** What a listen brings back of `envelopes`: each after its length in 4 bytes. */
export const batchOf = (...envelopes: Uint8Array[]): number[] => {
  return envelopes.flatMap((envelope) => {
    const length = new Uint8Array(4);

    new DataView(length.buffer).setUint32(0, envelope.length);

    return [...length, ...envelope];
  });
};

/** The events a transport server emits, each as its name and what it carries. */
export const recordOf = (server: HTTPTransportServer) => {
  const events: [string, ...unknown[]][] = [];

  server.on('connection', (...[{ request: drawing, socket: shown }, connectionHandle]) => {
    events.push(['connection', shown, drawing, connectionHandle]);
  });
  server.on('message', ({ data }, connectionHandle) => {
    events.push(['message', [...(data as Uint8Array)], connectionHandle]);
  });
  server.on('close', (wasClean, connectionHandle) => {
    events.push(['close', wasClean, connectionHandle]);
  });
  server.on('error', (error, connectionHandle) => {
    events.push(['error', error.message, connectionHandle]);
  });

  return events;
};

export const namesOf = (events: [string, ...unknown[]][], name: string) => {
  return events.filter(([each]) => {
    return each === name;
  });
};

/** A transport server on a free port, with the events it emitted, and its URL. */
export const startTransport = async (options?: Partial<IHTTPTransportServerOptions>) => {
  const server = createHTTPTransportServer({
    createServer: (listener) => {
      return createServer(listener);
    },
    ...options,
  });
  const { port } = await server.start({ address: host, findOpenPort: true });
  const events = recordOf(server);

  return {
    events,
    server,
    url: `http://${host}:${String(port)}/bead`,
    [Symbol.asyncDispose]: () => {
      return server.stop();
    },
  };
};

export const post = (
  url: string,
  {
    body,
    connectionToken,
    headers,
    signal,
  }: {
    body?: Uint8Array | ReadableStream<Uint8Array>;
    connectionToken?: string;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  } = {}
) => {
  return fetch(url, {
    body,
    // a stream goes chunked, its length unknown
    ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
    headers: {
      'content-type': BEAD_MEDIA_TYPE,
      ...(connectionToken === undefined ? {} : { [CONNECTION_TOKEN_HEADER]: connectionToken }),
      ...headers,
    },
    method: 'POST',
    signal,
  } as RequestInit);
};

/** Connects: the token the server drew, and the handle it named the connection by. */
export const connect = async (url: string, server: HTTPTransportServer) => {
  const response = await post(url);

  return {
    connectionHandle: server.clients.at(-1)?.connectionHandle as TransportServerConnectionHandle,
    connectionToken: response.headers.get(CONNECTION_TOKEN_HEADER) ?? '',
    response,
  };
};

export const bytesOf = async (response: Response) => {
  return [...new Uint8Array(await response.arrayBuffer())];
};

/** What a response says of itself: its status and its refusal's reason. */
export const refusalOf = async (answered: Promise<Response>) => {
  const response = await answered;

  await response.arrayBuffer().catch(() => {});

  return [response.status, response.headers.get(REFUSAL_HEADER)];
};

/**
 * A listener that hands each request on to `listener` as Node's server does, one that carries an
 * `Expect` through `checkExpectation`, which `routeExpectations` takes: the transport or the gateway
 * judges its `Expect` only then.
 */
export const expectingListenerOf = (listener: HTTPRequestListener): HTTPRequestListener => {
  const server: ExpectedRequestEmitter<IHTTPResponseLike> = new EventEmitter();

  server.on('request', listener);
  routeExpectations(server as unknown as IHTTPServerLike);

  return (request, response) => {
    server.emit(
      request.headers['expect'] === undefined ? 'request' : 'checkExpectation',
      request,
      response
    );
  };
};

/**
 * A scripted transport server, listening, with the events it emitted; `isExpecting`, its requests
 * handed on by {@link expectingListenerOf}.
 */
export const startScripted = async ({
  isExpecting = false,
  ...options
}: Partial<IHTTPTransportServerOptions> & { isExpecting?: boolean } = {}) => {
  const fake = createFakeHTTPServer();
  const server = createHTTPTransportServer({
    createServer: (listener, address) => {
      return fake.createServer(isExpecting ? expectingListenerOf(listener) : listener, address);
    },
    ...options,
  });
  const starting = server.start({ address: host, port: 4_321 });

  fake.listen();
  await starting;

  const events = recordOf(server);

  // a connect: its token, and the handle it drew; `isListening`, its client listens
  const connectScripted = ({
    isListening = false,
    socket,
  }: {
    isListening?: boolean;
    socket?: { remoteAddress?: string; remotePort?: number };
  } = {}) => {
    const { response } = fake.exchange({
      headers: {
        'content-type': BEAD_MEDIA_TYPE,
        ...(isListening ? { [LISTEN_HEADER]: '?1' } : {}),
      },
      ...(socket === undefined ? {} : { socket }),
    });

    return {
      connectionHandle: server.clients.at(-1)?.connectionHandle as TransportServerConnectionHandle,
      connectionToken: response.headers?.[CONNECTION_TOKEN_HEADER] ?? '',
    };
  };

  // an exchange on a connection, its body fed by the test
  const exchangeOf = (connectionToken: string, headers: Record<string, string> = {}) => {
    return fake.exchange({
      headers: {
        'content-type': BEAD_MEDIA_TYPE,
        [CONNECTION_TOKEN_HEADER]: connectionToken,
        ...headers,
      },
    });
  };

  // a listen, its counts in their fields (spec 15.9): `bead-after` 0 unless given, `null` leaving it
  // out, and `bead-wait` left out unless given
  const listenOf = (
    connectionToken: string,
    {
      after = '0',
      wait,
    }: { after?: string | string[] | null; wait?: string | string[] | undefined } = {}
  ) => {
    return fake.exchange({
      headers: {
        [CONNECTION_TOKEN_HEADER]: connectionToken,
        ...(after === null ? {} : { [AFTER_HEADER]: after }),
        ...(wait === undefined ? {} : { [WAIT_HEADER]: wait }),
      },
      method: 'GET',
      url: '/bead',
    });
  };

  return { connectScripted, events, exchangeOf, fake, listenOf, server };
};

/**
 * What a request written raw as `head` is answered: its status and its mark, the fields its head
 * carries by their names in lower case, and the port it came from.
 */
export const rawAnswerOf = async (port: number, head: string) => {
  const socket = connectTcp(port, host);
  let text = '';
  let isClosed = false;

  socket.on('data', (chunk: Buffer) => {
    text += chunk.toString('latin1');
  });
  socket.on('error', () => {});
  socket.on('close', () => {
    isClosed = true;
  });
  await once(socket, 'connect');

  const { localPort } = socket;

  socket.write(Buffer.from(head, 'latin1'));
  await expect
    .poll(() => {
      return text.includes('\r\n\r\n') || isClosed;
    })
    .toBe(true);
  socket.destroy();

  const lines = text.split('\r\n\r\n')[0]?.split('\r\n').slice(1) ?? [];

  return {
    answer: [
      Number(text.split(' ')[1]),
      new RegExp(`${REFUSAL_HEADER}: (.*)\r\n`, 'iu').exec(text)?.[1] ?? null,
    ],
    fields: new Map(
      lines.map((line) => {
        const colon = line.indexOf(':');

        return [line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim()];
      })
    ),
    localPort,
  };
};

/** A connect written raw, naming `authority`, with the field lines `fields` before its own. */
export const rawConnectOf = (authority: string, fields = '') => {
  return (
    `POST /bead HTTP/1.1\r\nHost: ${authority}\r\n${fields}` +
    `Content-Type: ${BEAD_MEDIA_TYPE}\r\nContent-Length: 0\r\n\r\n`
  );
};

/** Each refusal `server` tells from now on. */
export const refusalsOf = (server: HTTPTransportServer) => {
  const refusals: ITransportServerRefusal[] = [];

  server.on('refusal', (refusal) => {
    refusals.push(refusal);
  });

  return refusals;
};

/** The port of a transport's URL. */
export const portOf = (url: string): number => {
  return Number(new URL(url).port);
};

/**
 * The most octets a server may take of requests pipelined behind an answer it holds, before its
 * read stops: 64 MiB, far past what any side holds and the host's buffers take, as the C# and Rust
 * twins write it.
 */
export const MOST_TAKEN = 64 * 1024 * 1024;

/**
 * Writes `batch` on `socket` again and again until a write is not taken within a second, or
 * {@link MOST_TAKEN} octets were: the octets taken, those of each write whose callback came, counted
 * on as later callbacks come.
 */
export const takenUntilStalled = async (
  socket: Socket,
  batch: string
): Promise<{ readonly octets: number }> => {
  const taken = { octets: 0 };

  while (taken.octets < MOST_TAKEN) {
    const isTaken = socket.write(batch, 'latin1', (error) => {
      taken.octets += error === undefined || error === null ? batch.length : 0;
    });

    if (!isTaken) {
      // * a server that stopped reading leaves a full buffer that never drains
      const isDrained = await Promise.race([
        once(socket, 'drain').then(
          () => {
            return true;
          },
          () => {
            return false;
          }
        ),
        sleep(1_000).then(() => {
          return false;
        }),
      ]);

      if (!isDrained) {
        break;
      }
    }
  }

  return taken;
};

/**
 * Settles once the process's event loop is free again, three timers of 10 ms in a row each coming
 * within 20 ms of due: a server in the same process has then caught up with what it read, and what
 * it did of it reached its peer.
 */
export const settled = async (): Promise<void> => {
  for (let free = 0; free < 3;) {
    const before = performance.now();

    await sleep(10);
    free = performance.now() - before < 30 ? free + 1 : 0;
  }
};

/** The statuses of the responses in `text`, in their order. */
export const statusesOf = (text: string): string[] => {
  return [...text.matchAll(/HTTP\/1\.1 (\d{3}) /gu)].map(([, status]) => {
    return status ?? '';
  });
};

/**
 * The statuses `read` holds once it holds `count`, or once none came for 5 s: a loaded machine
 * answers thousands of pipelined requests at its own pace.
 */
export const answeredOn = async (
  read: { readonly text: string },
  count: number
): Promise<string[]> => {
  let statuses = statusesOf(read.text);
  let cameAt = performance.now();

  while (statuses.length < count && performance.now() - cameAt < 5_000) {
    await sleep(20);

    const now = statusesOf(read.text);

    if (now.length > statuses.length) {
      cameAt = performance.now();
    }

    statuses = now;
  }

  return statuses;
};

/** A raw socket on `port`, what it reads kept as text, and whether it closed. */
export const rawSocketOn = async (port: number) => {
  const socket = connectTcp(port, host);
  const read = { isClosed: false, text: '' };

  socket.on('data', (chunk: Buffer) => {
    read.text += chunk.toString('latin1');
  });
  socket.on('error', () => {});
  socket.on('close', () => {
    read.isClosed = true;
  });
  await once(socket, 'connect');

  return { read, socket };
};

/**
 * What `octets`, written on a raw socket of its own to `port`, are answered: its status and its
 * mark, once its socket closed.
 */
export const closingAnswerOf = async (port: number, octets: string) => {
  const { read, socket } = await rawSocketOn(port);

  socket.write(octets, 'latin1');
  await expect
    .poll(() => {
      return read.isClosed;
    })
    .toBe(true);

  return [
    Number(read.text.split(' ')[1]),
    /\r\nbead-refusal: (?<mark>[^\r]*)\r\n/iu.exec(read.text)?.groups?.['mark'] ?? null,
  ];
};

/**
 * When `socket` closes, in milliseconds from the call, or `undefined` when it is still open
 * `within` milliseconds later: what a test of an idle bound reads against its floor and its
 * ceiling.
 */
export const closedAfter = (
  socket: { once(event: 'close', listener: () => void): unknown },
  within = 5_000
): Promise<number | undefined> => {
  const from = performance.now();

  return Promise.race([
    new Promise<number>((resolve) => {
      socket.once('close', () => {
        resolve(performance.now() - from);
      });
    }),
    sleep(within, undefined, { ref: false }),
  ]);
};

/** Whether `elapsed`, what {@link closedAfter} read, is within an idle bound of 1 s: 900 to 5000. */
export const expectIdleEnd = (elapsed: number | undefined, what = 'its end'): void => {
  expect(elapsed, what).toBeGreaterThanOrEqual(900);
  expect(elapsed, what).toBeLessThanOrEqual(5_000);
};

/** A POST's head on a connection, declaring `length` bytes of body. */
export const postHeadOf = (connectionToken: string, length: number): string => {
  return (
    `POST /bead HTTP/1.1\r\nHost: ${host}\r\nContent-Type: ${BEAD_MEDIA_TYPE}\r\n` +
    `${CONNECTION_TOKEN_HEADER}: ${connectionToken}\r\nContent-Length: ${String(length)}\r\n\r\n`
  );
};

/** The part of a request a route of the application's own reads, over HTTP/1 or HTTP/2. */
export interface IRoutedRequestLike {
  readonly url?: string | undefined;
  on(event: 'data', listener: (chunk: Buffer) => void): unknown;
  on(event: 'end', listener: () => void): unknown;
  resume(): unknown;
}

/** The part of a response a route of the application's own writes. */
export interface IRoutedResponseLike {
  end(body: Uint8Array): unknown;
  writeHead(status: number, headers: Record<string, string>): unknown;
}

/**
 * A route of the application's own, beside a transport or a gateway on the server its
 * `createServer` builds: `/app/read` reads its body and gives it back in a 200; any other answers
 * 200 from its head, then reads its body.
 */
export const routeOfTheApplication = (
  request: IRoutedRequestLike,
  response: IRoutedResponseLike
): void => {
  if (request.url === '/app/read') {
    const chunks: Buffer[] = [];

    request.on('data', (chunk) => {
      chunks.push(chunk);
    });
    request.on('end', () => {
      const body = Buffer.concat(chunks);

      response.writeHead(200, {
        'content-length': String(body.length),
        'content-type': 'text/plain',
      });
      response.end(body);
    });

    return;
  }

  response.writeHead(200, { 'content-length': '0' });
  response.end(new Uint8Array(0));
  request.resume();
};

/**
 * The head of a `POST` to `path` of a route of the application's own, which expects 100 and
 * declares a body of 2 bytes, its connection closed when `isClosing` says so.
 */
export const routedHeadOf = (path: string, { isClosing }: { isClosing: boolean }): string => {
  return [
    `POST ${path} HTTP/1.1`,
    `Host: ${host}`,
    'Expect: 100-continue',
    'Content-Length: 2',
    ...(isClosing ? ['Connection: close'] : []),
    '',
    '',
  ].join('\r\n');
};

// how long a client waits for a 100 owed, or for its socket's close after it: past it, it fails
const CONTINUE_PATIENCE = 10_000;

/**
 * Writes `head` on a raw socket to `port`, its body withheld until a 100 comes, then `body`, and
 * gives what came by the socket's close, as text. Neither within 10 seconds fails it, rather than
 * wait for the server's own bound.
 */
export const continuedOn = async (
  port: number,
  { body, head }: { body: Uint8Array | string; head: string }
): Promise<string> => {
  const { read, socket } = await rawSocketOn(port);

  try {
    socket.write(head, 'latin1');
    await expect
      .poll(
        () => {
          return read.text.includes('\r\n\r\n') || read.isClosed;
        },
        { timeout: CONTINUE_PATIENCE }
      )
      .toBe(true);
    expect(statusesOf(read.text)[0], 'the first response').toBe('100');
    socket.write(typeof body === 'string' ? Buffer.from(body, 'latin1') : body);
    await expect
      .poll(
        () => {
          return read.isClosed;
        },
        { timeout: CONTINUE_PATIENCE }
      )
      .toBe(true);

    return read.text;
  } finally {
    socket.destroy();
  }
};
