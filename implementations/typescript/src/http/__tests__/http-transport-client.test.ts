import { once } from 'node:events';
import { createServer, type IncomingMessage, request as requestHTTP, type Server } from 'node:http';
import { createSecureServer } from 'node:http2';
import type { AddressInfo, Socket } from 'node:net';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { expect, test } from '@playwright/test';
import type { HTTP2TestServer } from './http-transport-server-fixtures';
import {
  createHTTPTransportServer,
  ENVELOPE_KINDS,
  type HTTPTransportServer,
} from '../http-transport-server';
import type { TransportServerConnectionHandle } from '../../transport/server-types';
import {
  CancelError,
  ConnectError,
  DisconnectError,
  GenericError,
  ProgrammerError,
  ReadyStateError,
  ReconnectError,
  TimeoutError,
} from '../../transport/errors';
import { type IClock, LONGEST_TIMER, PLATFORM } from '../../runtime/clock';
import {
  createTestClock,
  delaysOn,
  reachedByLocalhost,
  sendRefusalOf,
  tcpSocketsClosed,
  timersUntil,
} from '../../transport/__tests__/fixtures';
import { ReadyState } from '../../transport/ready-state';
import {
  AFTER_HEADER,
  BEAD_BATCH_MEDIA_TYPE,
  BEAD_MEDIA_TYPE,
  CONNECT_DEFAULTS,
  CONNECTION_TOKEN_HEADER,
  CONNECTION_UNKNOWN,
  DISCONNECT_TIMEOUT,
  INACTIVITY_TIMEOUT,
  createHTTPTransportClient,
  LISTEN_HEADER,
  REFUSAL_HEADER,
  RETRY_DELAYS,
  SEQUENCE_HEADER,
  WAIT,
  WAIT_HEADER,
  type FetchLike,
  type HTTPTransportClient,
  type IHTTPTransportClientConnectOptions,
  type IHTTPTransportClientOptions,
} from '../http-transport-client';
import { dispose } from '../../transport/client-symbols';
import type { ITransportMessage } from '../../transport/types';
import type { ITransportClientInternal } from '../../transport/client-types';
import {
  countsOf,
  createRefusingClock,
  type IPlayed,
  playCancelledAsItOpens,
  playCrossing,
  playFirstEnd,
  playReconnectDisposed,
  playReconnectionEnded,
  playReconnectTold,
  playUnarmedConnect,
  toldOf,
  twoSeconds,
} from '../../transport/__tests__/client-plays';
import { createFakeFetch, type IFakeCall, responseOf } from './fake-fetch';
import { codesOf, createTlsFront, PKI, TLS_VERSIONS } from '../../net/__tests__/tls-front';
import { VECTORS } from '../../envelope/__tests__/vectors';
import {
  closedPort,
  PROBE,
  replaceResolver,
  settledOf,
  startCounting,
  startDropping,
  startHeard,
  startPlatformProxy,
  startedAloneOn,
  watchResolver,
  withoutUndici,
} from '../../net/__tests__/loopbacks-fixtures';

// helpers

const host = '127.0.0.1';

/** A bearer credential, RFC 6750's own example, its auth-scheme included. */
const BEARER = 'Bearer mF_9.B5f-4.1JqM';

/** The words of a host's refusal, which name nothing of it (spec 13.4). */
const NO_HOST = 'the host given is no host name a client dials';

/** The connect target refusals of the vectors this side plays: those no row excuses it from. */
const CONNECT_TARGET_REFUSALS = VECTORS.connectTargetRefusals.filter(({ differs }) => {
  return !(
    differs?.some(({ language }) => {
      return language === 'TypeScript';
    }) === true
  );
});

/** The class and the words a connect target refusal of the vectors is refused with (spec 15.15). */
const connectRefusalOf = ({ port, refused }: { port: number; refused: 'host' | 'port' }) => {
  return refused === 'port'
    ? [ProgrammerError, `a connect's port is a whole number from 1 to 65535, not ${String(port)}`]
    : [ConnectError, NO_HOST];
};

/** A `pathname`, and the path it writes, octet for octet (spec 15.40), as every side's twin plays it. */
const PATHS_WRITTEN = [
  ['bead path ', '/bead%20path%20'],
  ['bead%41path', '/bead%41path'],
  ['bead|path', '/bead%7Cpath'],
  ['bead%zzpath', '/bead%25zzpath'],
  ['bead[path]%', '/bead%5Bpath%5D%25'],
  ['//bead', '//bead'],
  ['beadé"path', '/bead%C3%A9%22path'],
  ['a/../bead\\x', '/bead/x'],
  ['bead?x#y', '/bead%3Fx%23y'],
] as const;

/** An envelope as the transports read it: its layout, its kind, its call id, and `extra` bytes. */
const envelopeOf = (kind: number, { callId, extra = 0 }: { callId: number; extra?: number }) => {
  const bytes = new Uint8Array(8 + extra).fill(3);
  const view = new DataView(bytes.buffer);

  view.setUint8(0, 0xa1);
  view.setUint8(1, kind);
  view.setUint32(4, callId);

  return bytes;
};

/** A transport server on a free port, and the handles of the connections it drew. */
const startServer = async () => {
  const server = createHTTPTransportServer({
    createServer: (listener) => {
      return createServer(listener);
    },
  });
  const { port } = await server.start({ address: host, findOpenPort: true });
  const closes: [boolean, TransportServerConnectionHandle][] = [];
  const connections: TransportServerConnectionHandle[] = [];

  server.on('connection', (...[, connectionHandle]) => {
    connections.push(connectionHandle);
  });

  server.on('close', (wasClean, connectionHandle) => {
    closes.push([wasClean, connectionHandle]);
  });

  return {
    closes,
    connections,
    port,
    server,
    [Symbol.asyncDispose]: () => {
      return server.stop();
    },
  };
};

/** A server and a client of it, on `clock`, for what every transport's client does. */
const startPlayed = async (clock?: IClock): Promise<IPlayed> => {
  const { port, server } = await startServer();
  const client = createHTTPTransportClient({ clock });

  return {
    client,
    connect: (options) => {
      return client.connect({ ...options, host, port });
    },
    counts: countsOf(server),
    pass: twoSeconds,
    [Symbol.asyncDispose]: async () => {
      await client[Symbol.asyncDispose]();
      await server.stop();
    },
  };
};

const nextEvent = (client: HTTPTransportClient, event: 'close' | 'message') => {
  return new Promise<unknown[]>((resolve) => {
    client.once(event, (...params) => {
      resolve(params);
    });
  });
};

/**
 * Whether a client carries a credential, and is secure, once a connect to `target` was tried — the
 * judgement made from the URL it was given, the network down.
 */
const judgedOf = async (target: { host: string; secured?: boolean }) => {
  const client = createHTTPTransportClient({
    fetch: () => {
      return Promise.reject(new Error('the network is down'));
    },
    isListening: false,
  });

  await client.connect({ ...target, port: 8_080 }).catch(() => {});

  return [client.carries('Bearer mF_9.B5f-4.1JqM'), client.isSecure];
};

const handleOf = (server: HTTPTransportServer) => {
  return server.clients.at(-1)?.connectionHandle as TransportServerConnectionHandle;
};

/** A client on a fake fetch, connected: its first call drew the connection. */
const connectFake = async (respond?: Parameters<typeof createFakeFetch>[0]) => {
  const fake = createFakeFetch(respond);
  const client = createHTTPTransportClient({ isListening: false, fetch: fake.fetch });
  const connecting = client.connect({ host, port: 8_080 });

  if (respond === undefined) {
    fake.calls[0]?.answer({ headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) }, status: 201 });
  }

  await connecting;

  return { client, fake };
};

// definition

test('bounds the DELETE of its disconnect on the real clock, never on the one it is given', async () => {
  test.setTimeout(DISCONNECT_TIMEOUT * 4);
  const clock = createTestClock();
  const fake = createFakeFetch();
  await using client = createHTTPTransportClient({ clock, fetch: fake.fetch, isListening: false });
  const connecting = client.connect({ host, port: 8_080 });

  fake.calls[0]?.answer({ status: 201, headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) } });
  await connecting;
  const began = performance.now();
  const disconnecting = client.disconnect();

  await clock.tickAsync(86_400_000);
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 100);
  });
  expect(client.isClosing()).toBe(true);
  await disconnecting;
  expect(performance.now() - began).toBeGreaterThanOrEqual(4_500);
  expect(performance.now() - began).toBeLessThan(10_000);
  expect(client.isClosed()).toBe(true);
});

test('refuses a connect while open, reaching no server', async () => {
  const { client, fake } = await connectFake();
  await using _held = client;

  await expect(client.connect({ host, port: 8_080 })).rejects.toThrow(
    new ProgrammerError('the transport client is already open')
  );
  expect(client.isOpen()).toBe(true);
  expect(fake.calls).toHaveLength(1);
});

test('refuses a second connect while the first is connecting, opening one socket only', async () => {
  const fake = createFakeFetch();
  await using client = createHTTPTransportClient({ isListening: false, fetch: fake.fetch });
  const first = client.connect({ host, port: 8_080 });

  await expect(client.connect({ host, port: 8_080 })).rejects.toThrow(
    new ProgrammerError('the transport client is already connecting')
  );
  fake.calls[0]?.answer({ status: 201, headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) } });
  await first;
  expect(client.isOpen()).toBe(true);
  expect(fake.calls).toHaveLength(1);
});

// spec 15.40
test('sends the path its pathname writes, octet for octet, in its POST and its DELETE', async () => {
  await using heard = await startHeard((request) => {
    return request.method === 'POST'
      ? { headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) }, status: 201 }
      : { status: 204 };
  });

  for (const [pathname, path] of PATHS_WRITTEN) {
    const client = createHTTPTransportClient({ isListening: false });

    heard.heard.length = 0;
    await client.connect({ host, pathname, port: heard.port });
    expect(client.isOpen(), JSON.stringify(pathname)).toBe(true);
    await client[Symbol.asyncDispose]();
    expect(
      heard.heard.map(({ line }) => {
        return line;
      }),
      JSON.stringify(pathname)
    ).toEqual([`POST ${path}`, `DELETE ${path}`]);
  }
});

// docs/support.md
test('dials a port that Fetch blocks as its platform does', async () => {
  await using listener = await startCounting(true);
  await using client = createHTTPTransportClient({ isListening: false });

  // the client's words, then fetch's own, then its reason
  await expect(client.connect({ host, port: listener.port })).rejects.toMatchObject({
    cause: { cause: { message: 'bad port' } },
  });
  expect(listener.counted.sockets).toBe(0);
});

// docs/support.md
test('dials an IPv4-mapped address as its platform does', async () => {
  await using listener = await startCounting();
  await using client = createHTTPTransportClient({ isListening: false });

  await expect(
    client.connect({ host: '::ffff:127.0.0.1', port: listener.port })
  ).rejects.toBeInstanceOf(ConnectError);
  // reached: its listener closes what it accepts
  expect(listener.counted.sockets).toBeGreaterThan(0);
});

// spec 15.40
test('connects to a server given the same pathname, however it is written', async () => {
  for (const pathname of [
    '/bead path ',
    'bead%41path',
    'bead|path',
    'bead[path]%',
    'bead%zz',
    'a/../bead',
    'bead?x',
    '//bead',
    'beadé{path}',
  ]) {
    await using server = createHTTPTransportServer({ createServer, pathname });
    const { port } = await server.start({ address: host, findOpenPort: true });
    await using client = createHTTPTransportClient({ isListening: false });

    await client.connect({ host, pathname, port });
    expect(client.isOpen(), JSON.stringify(pathname)).toBe(true);
  }
});

test('refuses a connect while its close is under way, and connects again once closed', async () => {
  const { client, fake } = await connectFake();
  await using _held = client;
  const closing = client.disconnect();

  await expect(client.connect({ host, port: 8_080 })).rejects.toThrow(
    new ProgrammerError('the transport client is already closing')
  );
  fake.calls[1]?.answer({ status: 204 });
  await closing;
  const connecting = client.connect({ host, port: 8_080 });

  fake.calls[2]?.answer({ status: 201, headers: { [CONNECTION_TOKEN_HEADER]: 'U'.repeat(22) } });
  await connecting;
  expect(client.isOpen()).toBe(true);
  expect(fake.calls).toHaveLength(3);
});

test('says whether it is open, through its connect, its reconnection and its close', async () => {
  await using started = await startServer();
  await using client = createHTTPTransportClient({ isListening: false });
  const reconnecting: boolean[] = [];
  client.on('reconnect', () => {
    reconnecting.push(client.isOpen());
  });

  expect(client.isOpen()).toBe(false);
  await client.connect({ host, port: started.port });
  expect(client.isOpen()).toBe(true);
  await client.reconnect();
  expect(client.isOpen()).toBe(true);
  expect(reconnecting).toEqual([false]);
  await client.disconnect();
  expect(client.isOpen()).toBe(false);
});

test('reconnects after a close', async () => {
  await using started = await startServer();
  await using client = createHTTPTransportClient({ isListening: false });

  await client.connect({ host, port: started.port });
  await client.disconnect();
  await client.reconnect({ delay: 10, maximumAttempts: 1 });
  expect(client.isOpen()).toBe(true);
  expect(started.connections).toHaveLength(2);
});

test('keeps no token of a connect for its reconnections', async () => {
  await using started = await startServer();
  await using client = createHTTPTransportClient({ isListening: false });
  const cancelling = new AbortController();

  await client.connect({ host, port: started.port, signal: cancelling.signal });
  cancelling.abort();
  await client.reconnect({ delay: 0 });
  expect(client.isOpen()).toBe(true);
  expect(started.connections).toHaveLength(2);
});

test('refuses to reconnect a client never connected, leaving it uninitialized', async () => {
  const fake = createFakeFetch();
  await using client = createHTTPTransportClient({ isListening: false, fetch: fake.fetch });

  await expect(client.reconnect()).rejects.toThrow(
    new ProgrammerError('the transport client was never connected')
  );
  expect(client.isUninitialized()).toBe(true);
  expect(fake.calls).toEqual([]);
});

test('refuses to reconnect while a close is under way', async () => {
  const { client, fake } = await connectFake();
  await using _held = client;
  const closing = client.disconnect();

  await expect(client.reconnect()).rejects.toThrow(
    new ProgrammerError('the transport client cannot reconnect while closing')
  );
  expect(fake.calls).toHaveLength(2);
  fake.calls[1]?.answer({ status: 204 });
  await closing;
  expect(client.isClosed()).toBe(true);
});

test('refuses to reconnect while a connect is under way, and that connect still opens', async () => {
  const fake = createFakeFetch();
  await using client = createHTTPTransportClient({ isListening: false, fetch: fake.fetch });
  const connecting = client.connect({ host, port: 8_080 });

  await expect(client.reconnect()).rejects.toThrow(
    new ProgrammerError('the transport client cannot reconnect while connecting')
  );
  fake.calls[0]?.answer({ status: 201, headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) } });
  await connecting;
  expect(client.isOpen()).toBe(true);
  expect(fake.calls).toHaveLength(1);
});

test('refuses a second reconnection, leaving the first alone', async () => {
  const clock = createTestClock();
  const fake = createFakeFetch();
  await using client = createHTTPTransportClient({ clock, isListening: false, fetch: fake.fetch });
  const initial = client.connect({ host, port: 8_080 });

  fake.calls[0]?.answer({ status: 503 });
  await expect(initial).rejects.toBeInstanceOf(ConnectError);
  const first = client.reconnect({ delay: 20 });

  await expect(client.reconnect()).rejects.toThrow(
    new ProgrammerError('the transport client is already reconnecting')
  );
  expect(client.isReconnecting()).toBe(true);
  fake.calls[1]?.answer({ status: 503 });
  await expect
    .poll(() => {
      return delaysOn(clock);
    })
    .toEqual([20]);
  await clock.tickAsync(20);
  fake.calls[2]?.answer({ status: 201, headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) } });
  await first;
  expect(client.isOpen()).toBe(true);
  expect(fake.calls).toHaveLength(3);
});

test('refuses a connect while it waits to attempt again', async () => {
  const clock = createTestClock();
  const fake = createFakeFetch();
  await using client = createHTTPTransportClient({ clock, isListening: false, fetch: fake.fetch });
  const cancelling = new AbortController();
  const initial = client.connect({ host, port: 8_080 });

  fake.calls[0]?.answer({ status: 503 });
  await expect(initial).rejects.toBeInstanceOf(ConnectError);
  const reconnecting = client.reconnect({ delay: 60_000, signal: cancelling.signal });
  const outcome = reconnecting.catch((reason: unknown) => {
    return reason;
  });

  fake.calls[1]?.answer({ status: 503 });
  await expect
    .poll(() => {
      return delaysOn(clock);
    })
    .toEqual([60_000]);
  await expect(client.connect({ host, port: 8_080 })).rejects.toThrow(
    new ProgrammerError('the transport client is already reconnecting')
  );
  cancelling.abort();
  expect(await outcome).toMatchObject({
    name: 'CancelError',
    message: 'the reconnection was cancelled',
  });
  expect(client.isClosed()).toBe(true);
  expect(fake.calls).toHaveLength(2);
  expect(delaysOn(clock)).toEqual([]);
});

test('raises reconnect once as it starts, open or closed, and not on a misuse', async () => {
  await using started = await startServer();
  await using client = createHTTPTransportClient({ isListening: false });
  let reconnects = 0;

  client.on('reconnect', () => {
    reconnects += 1;
  });
  await expect(client.reconnect()).rejects.toBeInstanceOf(ProgrammerError);
  expect(reconnects).toBe(0);
  await client.connect({ host, port: started.port });
  await client.reconnect();
  await client.disconnect();
  await client.reconnect();
  expect(reconnects).toBe(2);
  expect(client.isOpen()).toBe(true);
});

test('cancels a reconnection before its first attempt when its start listener cancels', async () => {
  await using started = await startServer();
  await using client = createHTTPTransportClient({ isListening: false });
  const cancelling = new AbortController();
  const told: string[] = [];

  client.on('close', () => {
    told.push('close');
  });
  client.on('reconnect', () => {
    told.push('reconnect');
    cancelling.abort();
  });
  await client.connect({ host, port: started.port });
  await expect(
    client.reconnect({ maximumAttempts: 1, signal: cancelling.signal })
  ).rejects.toMatchObject({ name: 'CancelError', message: 'the reconnection was cancelled' });
  // the connection it replaced let go of, which its server hears
  await expect
    .poll(() => {
      return started.server.clients.length;
    })
    .toBe(0);

  // its start told and no close, no attempt made
  expect([client.isClosed(), told, started.connections.length]).toEqual([true, ['reconnect'], 1]);
});

test('throws a ReconnectException carrying the last failure, ending closed', async () => {
  const fake = createFakeFetch();
  await using client = createHTTPTransportClient({ isListening: false, fetch: fake.fetch });
  const initial = client.connect({ host, port: 8_080 });

  fake.calls[0]?.answer({ status: 503 });
  await expect(initial).rejects.toBeInstanceOf(ConnectError);
  const outcome = client.reconnect({ delay: 0, maximumAttempts: 2 }).catch((reason: unknown) => {
    return reason;
  });

  fake.calls[1]?.answer({ status: 501 });
  await expect
    .poll(() => {
      return fake.calls.length;
    })
    .toBe(3);
  fake.calls[2]?.answer({ status: 502 });
  const failure = await outcome;

  expect(failure).toBeInstanceOf(ReconnectError);
  expect(failure).toMatchObject({
    message: 'attempt 2 reached',
    cause: { message: 'the server drew no connection: 502' },
  });
  expect((failure as ReconnectError).cause).toBeInstanceOf(ConnectError);
  expect(client.isClosed()).toBe(true);
  expect(fake.calls).toHaveLength(3);
});

test('never attempts with a token cancelled already, and stops at the wait when its tap cancels', async () => {
  const opened = await connectFake();
  await using _held = opened.client;
  let reconnects = 0;

  opened.client.on('reconnect', () => {
    reconnects += 1;
  });
  await expect(
    opened.client.reconnect({ delay: 0, signal: AbortSignal.abort() })
  ).rejects.toBeInstanceOf(CancelError);
  expect(opened.client.isOpen()).toBe(true);
  expect(opened.fake.calls).toHaveLength(1);
  expect(reconnects).toBe(0);

  const fake = createFakeFetch();
  await using client = createHTTPTransportClient({ isListening: false, fetch: fake.fetch });
  const cancelling = new AbortController();
  const initial = client.connect({ host, port: 8_080 });

  fake.calls[0]?.answer({ status: 503 });
  await expect(initial).rejects.toBeInstanceOf(ConnectError);
  const outcome = client
    .reconnect({
      delay: 60_000,
      signal: cancelling.signal,
      tap: () => {
        cancelling.abort();
      },
    })
    .catch((reason: unknown) => {
      return reason;
    });

  fake.calls[1]?.answer({ status: 503 });
  expect(await outcome).toMatchObject({
    name: 'CancelError',
    message: 'the reconnection was cancelled',
  });
  expect(client.isClosed()).toBe(true);
  expect(fake.calls).toHaveLength(2);
});

test('releases a late reconnection answer without opening after cancellation', async () => {
  const fake = createFakeFetch();
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const cancelling = new AbortController();
  await using client = createHTTPTransportClient({
    isListening: false,
    fetch: (url, init) => {
      const pending = fake.fetch(url, { ...init, signal: undefined });
      if (fake.calls.length === 3) {
        entered.resolve();
      }
      if (fake.calls.length === 4) {
        released.resolve();
      }
      return pending;
    },
  });
  const first = client.connect({ host, port: 8080 });
  fake.calls[0]?.answer({ status: 201, headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) } });
  await first;
  const closes: boolean[][] = [];
  client.on('close', (...flags) => {
    closes.push(flags);
  });
  const outcome = client
    .reconnect({ signal: cancelling.signal, delay: 0 })
    .catch((reason: unknown) => {
      return reason;
    });
  await entered.promise;
  cancelling.abort();
  expect(await outcome).toBeInstanceOf(CancelError);
  expect(client.isClosed()).toBe(true);
  fake.calls[2]?.answer({ status: 201, headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) } });
  await released.promise;
  expect(closes).toEqual([]);
  expect(
    fake.calls.map((call) => {
      return call.init.method;
    })
  ).toEqual(['POST', 'DELETE', 'POST', 'DELETE']);
});

// spec 15.15
test('bounds an unresponsive HTTP connect by cancellation timeout and disposal', async () => {
  for (const ending of ['cancel', 'timeout', 'dispose']) {
    const clock = createTestClock();
    const answer = Promise.withResolvers<ReturnType<typeof responseOf>>();
    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const methods: string[] = [];
    const cancelling = new AbortController();
    await using client = createHTTPTransportClient({
      clock,
      isListening: false,
      fetch: (_url, init) => {
        methods.push(init.method);
        if (init.method === 'DELETE') {
          released.resolve();
          return Promise.resolve(responseOf({ status: 204 }));
        }
        entered.resolve();
        return answer.promise;
      },
    });
    const outcome = client
      .connect({ host, port: 8080, timeout: 100, signal: cancelling.signal })
      .catch((reason: unknown) => {
        return reason;
      });
    await entered.promise;
    if (ending === 'cancel') {
      cancelling.abort();
    } else if (ending === 'timeout') {
      await clock.tickAsync(100);
    } else {
      (client as ITransportClientInternal<object, never>)[dispose]();
    }
    const failure = await outcome;
    expect(failure).toBeInstanceOf(
      ending === 'cancel' ? CancelError : ending === 'timeout' ? TimeoutError : ConnectError
    );
    expect(client.isClosed()).toBe(true);
    expect(client.socket).toBeNull();
    answer.resolve(
      responseOf({ status: 201, headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) } })
    );
    await released.promise;
    expect(methods).toEqual(['POST', 'DELETE']);
    expect(client.isClosed()).toBe(true);
  }
});

test('settles a send and loses its connection when a supplied answer throws as it is read', async () => {
  for (const field of ['redirected', 'refusal', 'content-length']) {
    const reason = new Error('answer read failed');
    let calls = 0;
    await using client = createHTTPTransportClient({
      isListening: false,
      fetch: () => {
        calls += 1;
        const response = responseOf({
          status: calls === 1 ? 201 : field === 'refusal' ? 400 : 200,
          headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22), 'content-type': BEAD_MEDIA_TYPE },
        });
        if (calls === 2) {
          if (field === 'redirected') {
            Object.defineProperty(response, 'redirected', {
              get: () => {
                throw reason;
              },
            });
          } else {
            response.headers.get = () => {
              throw reason;
            };
          }
        }
        return Promise.resolve(response);
      },
    });
    await client.connect({ host, port: 8080 });
    const told: string[] = [];
    const errors: Error[] = [];
    client.on('error', (error) => {
      errors.push(error);
      told.push('error');
    });
    client.on('close', () => {
      told.push('close');
    });
    const closed = nextEvent(client, 'close');
    await expect(
      client.send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }) })
    ).resolves.toBeUndefined();
    expect(await closed).toEqual([false, false]);
    expect(client.isClosed()).toBe(true);
    expect(told).toEqual(['error', 'close']);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      message: 'the HTTP executor failed: answer read failed',
      cause: reason,
    });
    expect(calls).toBe(3);
  }
});

test('loses an exchange whose executor fails and reports it once before closing', async () => {
  for (const path of ['send', 'answer', 'listen', 'listen-body', 'close']) {
    for (const reason of [
      new Error('executor refused'),
      new DOMException('executor refused', 'AbortError'),
    ]) {
      const fake = createFakeFetch();
      const listening = path.startsWith('listen');
      await using client = createHTTPTransportClient({ fetch: fake.fetch, isListening: listening });
      const connecting = client.connect({ host, port: 8080 });
      fake.calls[0]?.answer({
        status: 201,
        headers: {
          [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22),
          ...(listening ? { [LISTEN_HEADER]: '?1' } : {}),
        },
      });
      await connecting;
      const told: string[] = [];
      const errors: Error[] = [];
      client.on('error', (error) => {
        errors.push(error);
        told.push('error');
      });
      client.on('close', () => {
        told.push('close');
      });
      const closed = nextEvent(client, 'close');
      if (path === 'close') {
        const closing = client.disconnect();
        fake.calls[1]?.fail(reason);
        await closing;
      } else if (path === 'listen') {
        fake.calls[1]?.fail(reason);
      } else if (path === 'listen-body') {
        fake.calls[1]?.answer({
          status: 200,
          headers: { 'content-type': BEAD_BATCH_MEDIA_TYPE, [SEQUENCE_HEADER]: '1' },
          pieces: [reason],
        });
      } else {
        const sending = client.send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }) });
        if (path === 'send') {
          fake.calls[1]?.fail(reason);
        } else {
          fake.calls[1]?.answer({
            status: 200,
            headers: { 'content-type': BEAD_MEDIA_TYPE },
            later: Promise.reject(reason),
          });
        }
        await expect(sending).resolves.toBeUndefined();
      }
      expect(await closed).toEqual([false, false]);
      expect(client.isClosed()).toBe(true);
      expect(told).toEqual(['error', 'close']);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({
        message: 'the HTTP executor failed: executor refused',
        cause: reason,
      });
      expect(
        fake.calls.map((call) => {
          return call.init.method;
        })
      ).toEqual([
        'POST',
        listening ? 'GET' : path === 'close' ? 'DELETE' : 'POST',
        ...(path === 'close' ? [] : ['DELETE']),
      ]);
    }
  }
});

test('counts a synchronous executor throw as handed over and observes a failed release', async () => {
  const reason = new Error('executor refused');
  let calls = 0;
  await using client = createHTTPTransportClient({
    isListening: false,
    fetch: () => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve(
          responseOf({ status: 201, headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) } })
        );
      }
      throw reason;
    },
  });
  await client.connect({ host, port: 8080 });
  const errors: Error[] = [];
  client.on('error', (error) => {
    errors.push(error);
  });
  const closed = nextEvent(client, 'close');
  await expect(
    client.send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }) })
  ).resolves.toBeUndefined();
  expect(await closed).toEqual([false, false]);
  expect(client.isClosed()).toBe(true);
  expect(calls).toBe(3);
  expect(errors).toHaveLength(1);
  expect(errors[0]).toMatchObject({
    message: 'the HTTP executor failed: executor refused',
    cause: reason,
  });
});

test('cancels a reconnection whose last attempt closes before cancellation is checked', async () => {
  const { client: transport, fake } = await connectFake((init) => {
    return responseOf(
      init.method === 'POST'
        ? { headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) }, status: 201 }
        : { status: 204 }
    );
  });
  await using client = transport;
  const cancelling = new AbortController();
  const reason = new Error('the attempt closes before the cancellation check');
  const closes: boolean[][] = [];
  const errors: Error[] = [];
  const connect = client.connect;
  let attempts = 0;

  client.on('close', (...flags) => {
    closes.push(flags);
  });
  client.on('error', (error) => {
    errors.push(error);
  });
  client.connect = async (options) => {
    await connect(options);
    attempts += 1;
    expect(client.isOpen()).toBe(true);
    await client.disconnect({ isQuick: true });
    cancelling.abort(reason);
  };

  const cancelled: unknown = await client
    .reconnect({ maximumAttempts: 1, signal: cancelling.signal })
    .catch((error: unknown) => {
      return error;
    });

  expect(cancelled).toBeInstanceOf(CancelError);
  expect(cancelled).toMatchObject({ cause: reason, message: 'the reconnection was cancelled' });
  expect([attempts, client.isClosed(), closes, errors]).toEqual([1, true, [[true, true]], []]);
  expect(
    fake.calls.map(({ init }) => {
      return init.method;
    })
  ).toEqual(['POST', 'DELETE', 'POST', 'DELETE']);
});

// spec 15.15
test('refuses a connection disposed between its answer and the end of connect', async () => {
  const fake = createFakeFetch();
  const client = createHTTPTransportClient({ isListening: false, fetch: fake.fetch });
  const closes: boolean[][] = [];
  const errors: Error[] = [];

  client.on('close', (...flags) => {
    closes.push(flags);
  });
  client.on('error', (error) => {
    errors.push(error);
  });

  try {
    const connecting = client.connect({ host, port: 8_080 });
    const outcome = connecting.catch((reason: unknown) => {
      return reason;
    });

    fake.calls[0]?.answer({ headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) }, status: 201 });
    queueMicrotask(() => {
      (client as ITransportClientInternal<object, never>)[dispose]();
    });

    expect(await outcome).toMatchObject({
      message: 'the transport client was disposed as it connected',
      name: 'ConnectError',
    });
    expect([client.isClosed(), client.socket, closes, errors]).toEqual([true, null, [], []]);
    expect(fake.calls[0]?.init.signal?.aborted).toBe(true);
    expect(fake.calls[1]?.init).toMatchObject({ keepalive: true, method: 'DELETE' });

    const again = client.connect({ host, port: 8_080 });

    fake.calls[2]?.answer({ headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) }, status: 201 });
    await again;
    expect(client.isOpen()).toBe(true);
    await client.disconnect({ isQuick: true });
    expect([client.isClosed(), closes, errors]).toEqual([true, [[true, true]], []]);
    expect(fake.calls[3]?.init).toMatchObject({ keepalive: true, method: 'DELETE' });
  } finally {
    (client as ITransportClientInternal<object, never>)[dispose]();
  }
});

test('refuses a replacement its close listener asks for before dispose completes', async () => {
  const { client, fake } = await connectFake((init) => {
    return responseOf(
      init.method === 'POST'
        ? { headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) }, status: 201 }
        : { status: 204 }
    );
  });
  const closes: boolean[][] = [];
  const errors: Error[] = [];
  let replacement: Promise<unknown> | undefined;

  client.on('close', (...flags) => {
    closes.push(flags);
    replacement = client.connect({ host, port: 8_080 }).catch((reason: unknown) => {
      return reason;
    });
  });
  client.on('error', (error) => {
    errors.push(error);
  });

  try {
    await client[Symbol.asyncDispose]();
    expect(client.isClosed()).toBe(true);
    expect(replacement).toBeDefined();
    const outcome = await replacement;

    // * its dispose final: the replacement refused before anything moves (spec 15.15)
    expect(outcome).toEqual(new ProgrammerError('the transport client is disposed'));
    expect(outcome).toBeInstanceOf(ProgrammerError);
    expect([client.isClosed(), client.socket, closes, errors]).toEqual([
      true,
      null,
      [[true, false]],
      [],
    ]);
    expect(
      fake.calls.map(({ init }) => {
        return init.method;
      })
    ).toEqual(['POST', 'DELETE']);
  } finally {
    (client as ITransportClientInternal<object, never>)[dispose]();
  }
});

test.describe('createHTTPTransportClient, what it carries', () => {
  test("carries a credential beside an envelope, in its POST's Authorization, and is secure under https or to a loopback host, judged by the URL it was given", async () => {
    expect(createHTTPTransportClient().isSecure).toBe(false);
    expect(
      await Promise.all([
        judgedOf({ host: 'bead.example', secured: true }),
        judgedOf({ host: 'localhost' }),
        judgedOf({ host: '127.0.0.1' }),
        judgedOf({ host: '::1' }),
        judgedOf({ host: 'bead.example' }),
        judgedOf({ host: '192.0.2.1' }),
      ])
    ).toEqual([
      [true, true],
      [true, true],
      [true, true],
      [true, true],
      [true, false],
      [true, false],
    ]);
  });
});

test.describe('createHTTPTransportClient', () => {
  test.afterAll(async () => {
    await tcpSocketsClosed();
  });

  // spec 15.15
  test('draws its connection, sends an envelope settled on the head of its answer, and hears the answer as a message', async () => {
    await using started = await startServer();
    const { port, server } = started;
    const client = createHTTPTransportClient({ isListening: false });
    const heard: unknown[] = [];

    client.on('message', ({ data }) => {
      heard.push([...new Uint8Array(data as ArrayBuffer)]);
    });
    await client.connect({ host, port });

    expect(client.isOpen()).toBe(true);
    expect(client.socket).toEqual({ url: `http://${host}:${String(port)}/bead` });
    expect(JSON.stringify(client.socket)).not.toContain(CONNECTION_TOKEN_HEADER);

    // settled once the server has it, before any answer
    await client.send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }) });

    expect(heard).toEqual([]);

    const message = nextEvent(client, 'message');

    await server.send(
      { data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1, extra: 2 }) },
      handleOf(server)
    );
    await message;

    expect(heard).toEqual([[...envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1, extra: 2 })]]);

    // a cancel ends empty: nothing is heard
    await client.send({ data: envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 1 }) });
    await client.disconnect();

    expect(heard).toHaveLength(1);
  });

  test('rejects an exchange the server refused, nothing tried, and stays open', async () => {
    await using started = await startServer();
    const client = createHTTPTransportClient({ isListening: false });

    await client.connect({ host, port: started.port });

    // a request on the server's own parity
    await expect(
      client.send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 2 }) })
    ).rejects.toThrow(new GenericError('the server refused the exchange: 400 malformed'));
    expect(client.isOpen()).toBe(true);
    await client.disconnect();
  });

  test('carries its credential in the Authorization of its POST, which the server hands on with the request, and hears the answer with none', async () => {
    await using started = await startServer();
    const { port, server } = started;
    const client = createHTTPTransportClient({ isListening: false });
    const taken: unknown[] = [];

    server.on('message', ({ credential }, connectionHandle) => {
      taken.push(credential);
      void server.send(
        { credential: BEARER, data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1 }) },
        connectionHandle
      );
    });
    await client.connect({ host, port });

    const message = nextEvent(client, 'message');

    await client.send({
      credential: BEARER,
      data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }),
    });

    const [{ credential }] = (await message) as [ITransportMessage];

    expect([taken, credential]).toEqual([[BEARER], undefined]);
    await client.disconnect();
  });

  // spec 15.5
  test('writes no Origin on a connect, a POST, a listen or a DELETE', async () => {
    const seen: [string | undefined, string | undefined][] = [];
    const server = createHTTPTransportServer({
      createServer: (listener) => {
        return createServer((request, response) => {
          seen.push([request.method, request.headers.origin]);
          listener(request, response);
        });
      },
    });
    const { port } = await server.start({ address: host, findOpenPort: true });

    try {
      const client = createHTTPTransportClient();

      await client.connect({ host, port });
      await client.send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }) });
      // the listen it holds, once the connect said it listens
      await expect
        .poll(() => {
          return seen.some(([method]) => {
            return method === 'GET';
          });
        })
        .toBe(true);
      await client.disconnect();

      // a page's browser writes its own, which the server judges; the client, none
      expect(
        new Set(
          seen.map(([method]) => {
            return method;
          })
        )
      ).toEqual(new Set(['DELETE', 'GET', 'POST']));
      expect(
        seen.filter(([, origin]) => {
          return origin !== undefined;
        })
      ).toEqual([]);
    } finally {
      await server.stop();
    }
  });

  test('writes Authorization only with a credential, and refuses one no field carries before it goes, its connection kept', async () => {
    const { client, fake } = await connectFake();
    const carrying = client.send({
      credential: BEARER,
      data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }),
    });

    fake.calls[1]?.answer({ status: 204 });
    await carrying;

    const bare = client.send({ data: envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 1 }) });

    fake.calls[2]?.answer({ status: 204 });
    await bare;

    // an empty one is none
    const empty = client.send({
      credential: '',
      data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 2 }),
    });

    fake.calls[3]?.answer({ status: 204 });
    await empty;

    expect(fake.calls[1]?.init.headers).toMatchObject({ authorization: BEARER });
    expect(fake.calls[2]?.init.headers).not.toHaveProperty('authorization');
    expect(fake.calls[3]?.init.headers).not.toHaveProperty('authorization');

    for (const credential of ['Bearer a\r\nb', 'Bearer é', 'Bearer \u0000']) {
      await expect(
        client.send({ credential, data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 3 }) }),
        JSON.stringify(credential)
      ).rejects.toThrow(
        new ProgrammerError(
          'a credential holds visible ASCII, spaces and tabs alone, none first or last'
        )
      );
    }

    expect([fake.calls.length, client.isOpen()]).toEqual([4, true]);
  });

  // spec 15.5
  test('refuses a credential with a space or a tab first or last before its send goes', async () => {
    const { client, fake } = await connectFake();

    for (const credential of [` ${BEARER}`, `${BEARER} `, `\t${BEARER}`, `${BEARER}\t`, ' ']) {
      await expect(
        client.send({ credential, data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }) }),
        JSON.stringify(credential)
      ).rejects.toThrow(
        new ProgrammerError(
          'a credential holds visible ASCII, spaces and tabs alone, none first or last'
        )
      );
      // nor does it say it carries one, which a call presenting ELSEWHERE then fails before it goes
      expect(client.carries(credential), JSON.stringify(credential)).toBe(false);
    }

    // a space or a tab within it is a field's
    expect([client.carries(BEARER), client.carries('Bearer\ta b')]).toEqual([true, true]);
    expect([fake.calls.length, client.isOpen()]).toEqual([1, true]);
  });

  test('disconnects by a DELETE, the server closing first, and closes clean', async () => {
    await using started = await startServer();
    const { closes, port, server } = started;
    const client = createHTTPTransportClient({ isListening: false });

    await client.connect({ host, port });

    const connectionHandle = handleOf(server);
    const closed = nextEvent(client, 'close');

    await client.disconnect({ isClean: true });

    expect(await closed).toEqual([true, false]);
    expect(closes).toEqual([[true, connectionHandle]]);
    expect(client.isClosed()).toBe(true);
    expect(client.socket).toBeNull();
    await expect(client.disconnect()).rejects.toBeInstanceOf(ReadyStateError);
    await expect(client.send({ data: new Uint8Array(8) })).rejects.toBeInstanceOf(DisconnectError);
  });

  test('closes once the server says the connection is gone, after rejecting the exchange that learned it', async () => {
    await using started = await startServer();
    const { port, server } = started;
    const client = createHTTPTransportClient({ isListening: false });
    const order: string[] = [];

    await client.connect({ host, port });
    client.on('close', (...params) => {
      order.push(`close ${JSON.stringify(params)}`);
    });
    await server.close(handleOf(server));

    await client
      .send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }) })
      .catch((reason: unknown) => {
        order.push(`rejected ${(reason as Error).message}`);
      });
    await expect
      .poll(() => {
        return order;
      })
      .toEqual([
        'rejected the server refused the exchange: 404 connection-unknown',
        'close [false,false]',
      ]);
    expect(client.isClosed()).toBe(true);
  });

  test('closes, and tells the server, when the server is lost under an exchange, which counts as handed over', async () => {
    const { client, fake } = await connectFake();
    const closed = nextEvent(client, 'close');
    const sending = client.send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }) });

    fake.calls[1]?.fail();

    await expect(sending).resolves.toBeUndefined();
    expect(await closed).toEqual([false, false]);
    expect(
      fake.calls.map(({ init }) => {
        return [init.method, init.headers[CONNECTION_TOKEN_HEADER], init.keepalive];
      })
    ).toEqual([
      ['POST', undefined, undefined],
      ['POST', 'T'.repeat(22), undefined],
      ['DELETE', 'T'.repeat(22), true],
    ]);
  });

  test("counts a status nothing marked — a gateway's, a proxy's — as an exchange lost, which may have run", async () => {
    for (const status of [404, 502, 504]) {
      const { client, fake } = await connectFake();
      const closed = nextEvent(client, 'close');
      const sending = client.send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }) });

      fake.calls[1]?.answer({ status });

      await expect(sending, String(status)).resolves.toBeUndefined();
      expect(await closed).toEqual([false, false]);
      // the server is told, when it can be
      expect(fake.calls[2]?.init).toMatchObject({ keepalive: true, method: 'DELETE' });
    }
  });

  test('rejects a refusal the server marked, and keeps its connection', async () => {
    const { client, fake } = await connectFake();
    const sending = client.send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }) });

    fake.calls[1]?.answer({ headers: { [REFUSAL_HEADER]: 'busy' }, status: 429 });

    await expect(sending).rejects.toThrow('the server refused the exchange: 429 busy');
    expect(client.isOpen()).toBe(true);
  });

  test('closes on an answer that is no envelope, or larger than an envelope, and hears nothing of it', async () => {
    for (const answer of [
      { body: new TextEncoder().encode('<html>'), headers: { 'content-type': 'text/html' } },
      {
        body: new Uint8Array(9),
        headers: { 'content-length': '9', 'content-type': BEAD_MEDIA_TYPE },
      },
      { body: new Uint8Array(9), headers: { 'content-type': BEAD_MEDIA_TYPE } },
    ]) {
      const fake = createFakeFetch();
      const client = createHTTPTransportClient({
        isListening: false,
        fetch: fake.fetch,
        maximumBodyBytes: 8,
      });
      const heard: unknown[] = [];
      const connecting = client.connect({ host, port: 80 });

      fake.calls[0]?.answer({
        headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) },
        status: 201,
      });
      await connecting;
      client.on('message', ({ data }) => {
        heard.push(data);
      });

      const closed = nextEvent(client, 'close');

      const sending = client.send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }) });

      fake.calls[1]?.answer({ ...answer, status: 200 });
      await sending;

      expect(await closed).toEqual([false, false]);
      expect(heard).toEqual([]);
    }
  });

  test('reads an answer of its type whatever its case or parameters, up to its limit exactly, and closes on one declared past it, unread', async () => {
    const answers = [
      {
        body: new Uint8Array(16).fill(1),
        headers: { 'content-length': '16', 'content-type': 'Application/PRS.Bead; charset=binary' },
      },
      // its length said wrong: past the limit, whatever comes
      {
        body: new Uint8Array(16).fill(2),
        headers: { 'content-length': '17', 'content-type': BEAD_MEDIA_TYPE },
      },
    ];
    const heard: number[] = [];
    let isClosed = false;

    for (const answer of answers) {
      const fake = createFakeFetch();
      const client = createHTTPTransportClient({
        isListening: false,
        fetch: fake.fetch,
        maximumBodyBytes: 16,
      });
      const connecting = client.connect({ host, port: 80 });

      fake.calls[0]?.answer({
        headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) },
        status: 201,
      });
      await connecting;
      client.on('message', ({ data }) => {
        heard.push(new Uint8Array(data as ArrayBuffer)[0] ?? 0);
      });
      client.on('close', () => {
        isClosed = true;
      });

      const sending = client.send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }) });

      fake.calls[1]?.answer({ ...answer, status: 200 });
      await sending;
      await expect
        .poll(() => {
          return heard.length > 0 || isClosed;
        })
        .toBe(true);
    }

    expect([heard, isClosed]).toEqual([[1], true]);
  });

  test('hears nothing of an answer ended empty, nor of one whose connection went while it came', async () => {
    const { client, fake } = await connectFake();
    const heard: unknown[] = [];

    client.on('message', ({ data }) => {
      heard.push(data);
    });

    // cancelled: its exchange ends with no body
    const cancelled = client.send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }) });

    fake.calls[1]?.answer({ headers: { 'content-type': BEAD_MEDIA_TYPE }, status: 200 });
    await cancelled;

    const { promise: later, resolve: bodyCame } = Promise.withResolvers<Uint8Array>();
    const coming = client.send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 3 }) });

    fake.calls[2]?.answer({ headers: { 'content-type': BEAD_MEDIA_TYPE }, later, status: 200 });
    await coming;

    // another exchange lost: the connection goes, and the answer still coming with it
    const closed = nextEvent(client, 'close');
    const lost = client.send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 5 }) });

    fake.calls[3]?.fail();
    await lost;
    await closed;
    bodyCame(envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 3 }));
    await later;
    await Promise.resolve();

    expect(heard).toEqual([]);
  });

  test('reports a listener that throws on an answer, and stays open', async () => {
    const { client, fake } = await connectFake();
    const thrown = new Error('a listener that throws');
    const reported: Error[] = [];
    const told: unknown[] = [];

    client.on('message', () => {
      throw thrown;
    });
    client.on('message', ({ data }) => {
      told.push(data);
    });
    client.on('error', (error) => {
      reported.push(error);
    });

    const sent = client.send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }) });

    fake.calls[1]?.answer({
      body: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1 }),
      headers: { 'content-type': BEAD_MEDIA_TYPE },
      status: 200,
    });
    await sent;
    await expect
      .poll(() => {
        return told.length;
      })
      .toBe(1);

    // the listener after it told all the same, the throw reported as it was thrown
    expect(reported).toHaveLength(1);
    expect(reported[0]).toBe(thrown);
    expect(client.isOpen()).toBe(true);
    await client.disconnect({ isQuick: true });
  });

  test('closes once, telling the server once, however many exchanges learn it is lost; tells a server that said it is gone nothing', async () => {
    const { client, fake } = await connectFake();
    const closes: unknown[] = [];

    client.on('close', (...params) => {
      closes.push(params);
    });

    const first = client.send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }) });
    const second = client.send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 3 }) });

    fake.calls[1]?.fail();
    fake.calls[2]?.fail();
    await Promise.all([first, second]);

    const deletes = fake.calls.filter(({ init }) => {
      return init.method === 'DELETE';
    });

    expect([closes, deletes.length]).toEqual([[[false, false]], 1]);

    const told = await connectFake();
    const closed = nextEvent(told.client, 'close');
    const refused = told.client.send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }) });

    told.fake.calls[1]?.answer({
      headers: { [REFUSAL_HEADER]: CONNECTION_UNKNOWN },
      status: 404,
    });

    await expect(refused).rejects.toBeInstanceOf(GenericError);
    await closed;
    expect(
      told.fake.calls.map(({ init }) => {
        return init.method;
      })
    ).toEqual(['POST', 'POST']);
  });

  test('closes on an answer with no type, or whose body is lost on its way', async () => {
    for (const answer of [
      { headers: {} },
      { headers: { 'content-type': BEAD_MEDIA_TYPE }, isBodyLost: true },
    ]) {
      const { client, fake } = await connectFake();
      const closed = nextEvent(client, 'close');
      const sending = client.send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }) });

      fake.calls[1]?.answer({ ...answer, status: 200 });
      await sending;

      expect(await closed).toEqual([false, false]);
    }
  });

  // spec 15.15
  test('lets go of a connection drawn as its connect gave up, and closes even when the server cannot hear its DELETE', async () => {
    expect(DISCONNECT_TIMEOUT).toBe(5_000);

    const drawn = createFakeFetch();
    const client = createHTTPTransportClient({ isListening: false, fetch: drawn.fetch });
    const connecting = client.connect({ host, port: 80 });

    // drawn, then dropped before the connect heard it
    drawn.calls[0]?.answer({ headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) }, status: 201 });
    (client as ITransportClientInternal<object, never>)[dispose]();

    await expect(connecting).rejects.toThrow(
      new ConnectError('the transport client was disposed as it connected')
    );
    expect(drawn.calls[1]?.init).toMatchObject({
      headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) },
      method: 'DELETE',
    });

    // * how long it waits on the server, at most: a bound on its platform's clock, here a test's
    const platform = createTestClock();
    const fake = createFakeFetch();
    const connected = createHTTPTransportClient({
      [PLATFORM]: platform,
      clock: createTestClock(),
      fetch: fake.fetch,
      isListening: false,
    });
    const opening = connected.connect({ host, port: 8_080 });

    fake.calls[0]?.answer({ headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) }, status: 201 });
    await opening;

    const { armed, cleared } = await timersUntil(platform, async () => {
      const disconnecting = connected.disconnect();

      fake.calls[1]?.fail();

      await disconnecting;
    });

    // armed for the DELETE alone, and let go once it settled
    expect([
      connected.isClosed(),
      armed.map(({ delay }) => {
        return delay;
      }),
      cleared,
    ]).toEqual([true, [DISCONNECT_TIMEOUT], [armed[0]?.handle]]);
  });

  test('bounds its disconnect on the real clock, whatever its own: a server that never answers the DELETE is let go once DISCONNECT_TIMEOUT has passed', async () => {
    // played in real time, as a platform's own bound is: no clock given moves it
    test.setTimeout(DISCONNECT_TIMEOUT * 4);

    const clock = createTestClock();
    const fake = createFakeFetch();
    const client = createHTTPTransportClient({ clock, fetch: fake.fetch, isListening: false });
    const connecting = client.connect({ host, port: 8_080 });

    fake.calls[0]?.answer({ headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) }, status: 201 });
    await connecting;

    const started = performance.now();
    const { armed } = await timersUntil(clock, () => {
      return client.disconnect();
    });

    expect(fake.calls[1]?.init.method).toBe('DELETE');
    expect(fake.calls[1]?.init.signal?.aborted).toBe(true);
    expect(performance.now() - started).toBeGreaterThanOrEqual(DISCONNECT_TIMEOUT - 50);
    expect([client.isClosed(), armed]).toEqual([true, []]);
  });

  test('settles its send on the head of the answer, before its body is in, and hears the answer once it is', async () => {
    const answer = envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1 });
    const { promise: later, resolve: bodyCame } = Promise.withResolvers<Uint8Array>();
    const { client } = await connectFake((init) => {
      return init.body === undefined
        ? responseOf({ headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) }, status: 201 })
        : responseOf({ headers: { 'content-type': BEAD_MEDIA_TYPE }, later, status: 200 });
    });
    const heard: string[] = [];

    client.on('message', () => {
      heard.push('message');
    });

    const sending = client
      .send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }) })
      .then(() => {
        heard.push('settled');
      });

    heard.push('sent');
    await sending;

    expect(heard).toEqual(['sent', 'settled']);

    bodyCame(answer);

    await expect
      .poll(() => {
        return heard;
      })
      .toEqual(['sent', 'settled', 'message']);
  });

  // spec 15.15
  // debugging 9.7
  test('refuses a send by its ready state before the open and as a disconnection after it, in each state it holds', async () => {
    // * a server whose every answer the test gives
    const fake = createFakeFetch();
    await using client = createHTTPTransportClient({ isListening: false, fetch: fake.fetch });
    const refusals: Awaited<ReturnType<typeof sendRefusalOf>>[] = [];
    const callOf = async (index: number): Promise<IFakeCall | undefined> => {
      await expect
        .poll(() => {
          return fake.calls.length;
        })
        .toBeGreaterThan(index);

      return fake.calls[index];
    };
    const answer = async (index: number, response: Parameters<IFakeCall['answer']>[0]) => {
      (await callOf(index))?.answer(response);
    };

    // never connected: a disconnect refused by its state too
    refusals.push(await sendRefusalOf(client));
    await expect(client.disconnect()).rejects.toMatchObject({
      got: ReadyState.UNINITIALIZED,
      name: 'ReadyStateError',
    });

    // connecting, its POST held
    const connecting = client.connect({ host, port: 8_080 });

    refusals.push(await sendRefusalOf(client));
    await answer(0, { headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) }, status: 201 });
    await connecting;

    // open, the send going
    const sending = sendRefusalOf(client);

    await answer(1, { status: 204 });
    refusals.push(await sending);

    // closing, its DELETE held
    const disconnecting = client.disconnect();

    refusals.push(await sendRefusalOf(client));
    await answer(2, { status: 204 });
    await disconnecting;

    // closed by its own disconnect
    refusals.push(await sendRefusalOf(client));

    // reconnecting, its POST held, then ended by its signal
    const ending = new AbortController();
    const reconnecting = client.reconnect({ signal: ending.signal });

    refusals.push(await sendRefusalOf(client));
    ending.abort();
    await expect(reconnecting).rejects.toBeInstanceOf(CancelError);

    // closed by a connect that started and failed: its network failed
    const failing = client.connect({ host, port: 8_080 });

    (await callOf(4))?.fail();
    await expect(failing).rejects.toBeInstanceOf(ConnectError);
    refusals.push(await sendRefusalOf(client));

    // ! a DELETE left unanswered is let go at its bound, on the real clock: the wait past it
    test.setTimeout(DISCONNECT_TIMEOUT * 4);

    // closed by a dispose: before any connect, as a connect is under way, during a reconnection,
    // each read as the dispose settles, then once what it interrupted ended, with no close told
    for (const phase of ['never connected', 'connecting', 'reconnecting'] as const) {
      const held = createFakeFetch();
      const disposed = createHTTPTransportClient({ fetch: held.fetch, isListening: false });
      let interrupted: Promise<unknown> | undefined;

      if (phase === 'reconnecting') {
        const opened = disposed.connect({ host, port: 8_080 });

        held.calls[0]?.answer({
          headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) },
          status: 201,
        });
        await opened;
        interrupted = disposed.reconnect().catch((reason: unknown) => {
          return reason;
        });
      } else if (phase === 'connecting') {
        interrupted = disposed.connect({ host, port: 8_080 }).catch((reason: unknown) => {
          return reason;
        });
      }

      const closes: unknown[] = [];

      disposed.on('close', (...given) => {
        closes.push(given);
      });
      await disposed[Symbol.asyncDispose]();
      expect.soft(disposed.isClosed(), phase).toBe(true);
      refusals.push(await sendRefusalOf(disposed));

      if (interrupted !== undefined) {
        expect(await interrupted, phase).toBeInstanceOf(
          phase === 'connecting' ? ConnectError : CancelError
        );
      }

      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
      expect.soft([disposed.isClosed(), closes], phase).toEqual([true, []]);
    }

    // * closed by a dispose during a disconnect: one waiting on its DELETE is dropped, its close
    // told once before the dispose settles and nothing of the DELETE's end, which goes on unaborted;
    // a quick one, an exchange in flight, has told its own close already
    for (const ending of ['answered', 'failed', 'unanswered', 'quick'] as const) {
      const held = createFakeFetch();
      const disposed = createHTTPTransportClient({ fetch: held.fetch, isListening: false });
      const opened = disposed.connect({ host, port: 8_080 });
      const isQuick = ending === 'quick';

      held.calls[0]?.answer({
        headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) },
        status: 201,
      });
      await opened;

      if (isQuick) {
        void disposed.send({ data: Uint8Array.of(0xa1) }).catch(() => {});
      }

      const closes: unknown[] = [];
      const errors: unknown[] = [];

      disposed.on('close', (...given) => {
        closes.push(given);
      });
      disposed.on('error', (reason) => {
        errors.push(reason);
      });

      const disconnecting = disposed.disconnect({ isQuick });

      await disposed[Symbol.asyncDispose]();
      expect
        .soft([disposed.isClosed(), closes, errors], ending)
        .toEqual([true, [[true, isQuick]], []]);

      const deleting = held.calls.at(-1);

      expect.soft(deleting?.init.method, ending).toBe('DELETE');
      expect.soft(deleting?.init.signal?.aborted, ending).not.toBe(true);
      await disconnecting;
      refusals.push(await sendRefusalOf(disposed));

      if (ending === 'failed') {
        deleting?.fail(new Error('executor refused'));
      } else if (ending !== 'unanswered') {
        deleting?.answer({ status: 204 });
      }

      await new Promise((resolve) => {
        setTimeout(resolve, ending === 'unanswered' ? DISCONNECT_TIMEOUT + 1_000 : 0);
      });
      expect
        .soft([disposed.isClosed(), closes, errors], `${ending}, at its late end`)
        .toEqual([true, [[true, isQuick]], []]);
    }

    expect(refusals).toEqual([
      [
        'ReadyStateError',
        ReadyState.UNINITIALIZED,
        'the transport client is uninitialized, not open',
      ],
      ['ReadyStateError', ReadyState.CONNECTING, 'the transport client is connecting, not open'],
      'sent',
      ['DisconnectError', undefined, 'the transport client is closing, not open'],
      ['DisconnectError', undefined, 'the transport client is closed, not open'],
      ['DisconnectError', undefined, 'the transport client is reconnecting, not open'],
      ['DisconnectError', undefined, 'the transport client is closed, not open'],
      ['DisconnectError', undefined, 'the transport client is closed, not open'],
      ['DisconnectError', undefined, 'the transport client is closed, not open'],
      ['DisconnectError', undefined, 'the transport client is closed, not open'],
      ['DisconnectError', undefined, 'the transport client is closed, not open'],
      ['DisconnectError', undefined, 'the transport client is closed, not open'],
      ['DisconnectError', undefined, 'the transport client is closed, not open'],
      ['DisconnectError', undefined, 'the transport client is closed, not open'],
    ]);
  });

  test('refuses to connect where no connection is drawn, and lets go of one drawn as it gave up', async () => {
    const refused = createFakeFetch();
    const client = createHTTPTransportClient({ isListening: false, fetch: refused.fetch });
    const connecting = client.connect({ host: '::1', pathname: 'api', port: 8_080, secured: true });

    refused.calls[0]?.answer({ status: 503 });

    await expect(connecting).rejects.toThrow(
      new ConnectError('the server drew no connection: 503')
    );

    // a refusal the server marked is named by its status and its reason; a gateway's, unmarked,
    // by its status alone
    for (const [answer, message] of [
      [
        { headers: { [REFUSAL_HEADER]: 'busy' }, status: 503 },
        'the server drew no connection: 503 busy',
      ],
      [
        { headers: { [REFUSAL_HEADER]: 'host-refused' }, status: 403 },
        'the server drew no connection: 403 host-refused',
      ],
      [{ status: 502 }, 'the server drew no connection: 502'],
    ] as const) {
      const named = createFakeFetch();
      const naming = createHTTPTransportClient({ isListening: false, fetch: named.fetch }).connect({
        host,
        port: 80,
      });

      named.calls[0]?.answer(answer);

      await expect(naming).rejects.toThrow(new ConnectError(message));
    }

    // a token without its 201, or a 201 without its token, draws nothing
    for (const answer of [
      { headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) }, status: 200 },
      { status: 201 },
    ]) {
      const odd = createFakeFetch();
      const oddly = createHTTPTransportClient({ isListening: false, fetch: odd.fetch }).connect({
        host,
        port: 80,
      });

      odd.calls[0]?.answer(answer);

      await expect(oddly).rejects.toThrow(
        new ConnectError(`the server drew no connection: ${String(answer.status)}`)
      );
    }
    expect(refused.calls[0]?.url).toBe('https://[::1]:8080/api');
    expect(client.isClosed()).toBe(true);

    const unreachable = createFakeFetch();
    const failed = createHTTPTransportClient({ isListening: false, fetch: unreachable.fetch });
    const failing = failed.connect({ host, port: 1 });

    unreachable.calls[0]?.fail(new TypeError('connect ECONNREFUSED'));

    await expect(failing).rejects.toThrow('connect ECONNREFUSED');
    await expect(failing).rejects.toBeInstanceOf(ConnectError);

    // * Node's fetch names no cause, which its error holds: the connect's says it
    const uncaused = failed.connect({ host, port: 59_987 });

    unreachable.calls[1]?.fail(
      new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 127.0.0.1:59987') })
    );

    await expect(uncaused).rejects.toThrow('fetch failed: connect ECONNREFUSED 127.0.0.1:59987');

    // timed out: its fetch aborted, and a token drawn meanwhile deleted
    const slow = createFakeFetch();
    const late = createHTTPTransportClient({ isListening: false, fetch: slow.fetch });

    const lateConnecting = late.connect({ host, port: 80, timeout: 20 });

    await expect(lateConnecting).rejects.toBeInstanceOf(TimeoutError);
    await expect(lateConnecting).rejects.toThrow(new TimeoutError(20));
    expect(slow.calls[0]?.init.signal?.aborted).toBe(true);
    expect(CONNECT_DEFAULTS).toEqual({ pathname: '/bead', secured: false, timeout: 30_000 });

    // no host or no port, which its type requires and a caller in JavaScript may still leave out:
    // refused before anything moves, nothing fetched
    const unnamed = createFakeFetch();
    const unaddressed = createHTTPTransportClient({ isListening: false, fetch: unnamed.fetch });

    for (const given of [{ port: 80 }, { host }, {}]) {
      await expect(
        unaddressed.connect(given as unknown as IHTTPTransportClientConnectOptions)
      ).rejects.toThrow(new ProgrammerError('a connect names the host and the port it reaches'));
    }
    expect([unaddressed.isUninitialized(), unnamed.calls]).toEqual([true, []]);
  });

  test('a drop aborts what is in flight, tells the server, and a dispose while connecting rejects the connect', async () => {
    const { client, fake } = await connectFake();
    const sending = client.send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }) });

    (client as ITransportClientInternal<object, never>)[dispose]();

    await expect(sending).resolves.toBeUndefined();
    expect(fake.calls[1]?.init.signal?.aborted).toBe(true);
    expect(fake.calls[2]?.init).toMatchObject({ keepalive: true, method: 'DELETE' });
    expect(client.socket).toBeNull();

    const connecting = createFakeFetch();
    const disposed = createHTTPTransportClient({ isListening: false, fetch: connecting.fetch });
    const attempt = disposed.connect({ host, port: 80 });

    (disposed as ITransportClientInternal<object, never>)[dispose]();

    await expect(attempt).rejects.toThrow(
      new ConnectError('the transport client was disposed as it connected')
    );
  });

  test('disconnects quickly without waiting on the server, which is told all the same', async () => {
    const { client, fake } = await connectFake();
    const closed = nextEvent(client, 'close');

    // * it ends at its tell: a listener of `close` that connects again keeps its connect
    let connecting: Promise<void> | undefined;

    client.once('close', () => {
      connecting = client.connect({ host, port: 8_080 });
    });
    await client.disconnect({ isClean: false, isQuick: true });
    expect(client.isConnecting()).toBe(true);
    await expect(client.connect({ host, port: 8_080 })).rejects.toThrow(
      new ProgrammerError('the transport client is already connecting')
    );
    expect(await closed).toEqual([false, true]);
    expect(fake.calls[1]?.init).toMatchObject({ keepalive: true, method: 'DELETE' });
    expect(fake.calls).toHaveLength(3);
    expect(fake.calls[2]?.init.method).toBe('POST');
    fake.calls[1]?.answer({ status: 204 });
    fake.calls[2]?.answer({ status: 201, headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) } });
    expect(connecting).toBeDefined();
    await connecting;
    expect(client.isOpen()).toBe(true);
    const closing = client.disconnect();
    fake.calls[3]?.answer({ status: 204 });
    await closing;
    await client[Symbol.asyncDispose]();
  });

  test('reconnects to a connection drawn anew', async () => {
    await using started = await startServer();
    const { closes, port, server } = started;
    const client = createHTTPTransportClient({ isListening: false });

    const clientCloses: unknown[] = [];

    client.on('close', (...args) => {
      clientCloses.push(args);
    });
    await client.connect({ host, port });

    const first = handleOf(server);

    await client.reconnect();

    expect(client.isOpen()).toBe(true);
    expect(handleOf(server)).not.toBe(first);
    const opened = handleOf(server);

    await expect
      .poll(() => {
        return closes;
      })
      .toEqual([[true, first]]);
    expect(server.gauges().connectionHandles).toEqual(new Set([opened]));
    expect(clientCloses).toEqual([]);
    await client.disconnect();
  });

  test('throws a ReconnectException from what its connect threw when the server is gone', async () => {
    await using started = await startServer();
    const { port, server } = started;
    await using client = createHTTPTransportClient();
    const failed = new Promise<unknown>((resolve) => {
      client.once('close', () => {
        client.reconnect({ maximumAttempts: 1 }).then(resolve, resolve);
      });
    });
    await client.connect({ host, port });
    await expect
      .poll(() => {
        return server.gauges().counts['listens'];
      })
      .toBe(1);
    await server.stop();
    const failure = await failed;

    expect(failure).toBeInstanceOf(ReconnectError);
    expect((failure as ReconnectError).cause).toBeInstanceOf(ConnectError);
    expect(client.isClosed()).toBe(true);
  });

  test('rejects with a ReconnectError caused by a ConnectError when the server is gone', async () => {
    await using started = await startServer();
    const { port, server } = started;
    const client = createHTTPTransportClient();
    const closed = new Promise<void>((resolve) => {
      client.once('close', () => {
        resolve();
      });
    });

    await using refused = await closedPort();

    await client.connect({ host, port });
    await expect
      .poll(() => {
        return server.gauges().counts['listens'];
      })
      .toBe(1);
    await server.stop();
    await closed;
    await expect(client.connect({ host, port: refused.port })).rejects.toBeInstanceOf(ConnectError);

    // one attempt, for a port nothing listens on takes some systems two seconds to refuse
    const reason = await client.reconnect({ maximumAttempts: 1 }).catch((error: unknown) => {
      return error;
    });

    expect(reason).toBeInstanceOf(ReconnectError);
    expect((reason as ReconnectError).cause).toBeInstanceOf(ConnectError);
    expect(client.isClosed()).toBe(true);
  });

  test('reconnects though a reconnect listener throws, the throw reported, the next listener told', async () => {
    await using started = await startServer();
    const { port, server } = started;
    const client = createHTTPTransportClient({ isListening: false });
    const reported: Error[] = [];
    const thrown = new Error('a reconnect listener that throws');
    let told = 0;

    client.on('reconnect', () => {
      throw thrown;
    });
    client.on('reconnect', () => {
      told += 1;
    });
    client.on('error', (error) => {
      reported.push(error);
    });
    await client.connect({ host, port });

    const first = handleOf(server);

    await client.reconnect();

    expect(client.isOpen()).toBe(true);
    expect(handleOf(server)).not.toBe(first);
    expect(told).toBe(1);
    expect(reported).toEqual([thrown]);
    expect(reported[0]).toBe(thrown);
    expect(
      reported.map((error) => {
        return error.message;
      })
    ).toEqual(['a reconnect listener that throws']);
    await client.disconnect();
  });

  test('marks its refusals as the server does', () => {
    expect([REFUSAL_HEADER, CONNECTION_UNKNOWN]).toEqual(['bead-refusal', 'connection-unknown']);
  });
});

/** What a listen brings back of `envelopes`: each after its length in 4 bytes. */
const batchOf = (...envelopes: Uint8Array[]): Uint8Array => {
  return Uint8Array.from(
    envelopes.flatMap((envelope) => {
      const length = new Uint8Array(4);

      new DataView(length.buffer).setUint32(0, envelope.length);

      return [...length, ...envelope];
    })
  );
};

/** A client that listens, on a fake fetch, connected; what it heard; the call of rank `index`, once made. */
const connectListening = async (options?: Partial<IHTTPTransportClientOptions>) => {
  const fake = createFakeFetch();
  const client = createHTTPTransportClient({ fetch: fake.fetch, ...options });
  const heard: number[][] = [];
  const connecting = client.connect({ host, port: 8_080 });

  fake.calls[0]?.answer({
    headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22), [LISTEN_HEADER]: '?1' },
    status: 201,
  });
  await connecting;
  client.on('message', ({ data }) => {
    heard.push([...new Uint8Array(data as ArrayBuffer)]);
  });

  const callOf = async (index: number) => {
    await expect
      .poll(() => {
        return fake.calls.length;
      })
      .toBeGreaterThan(index);

    return fake.calls[index];
  };

  return { callOf, client, fake, heard };
};

/** A batch of `envelopes`, the first numbered `first`. */
const batch = (first: number, ...envelopes: Uint8Array[]) => {
  return {
    body: batchOf(...envelopes),
    headers: { 'content-type': BEAD_BATCH_MEDIA_TYPE, [SEQUENCE_HEADER]: String(first) },
    status: 200,
  };
};

/**
 * A fake fetch on which the first `lost` listens are lost, and any after is told its connection is
 * gone: it draws a listening connection, and takes its DELETE.
 */
const losingFetch = (lost = Infinity) => {
  let listens = 0;

  return createFakeFetch((init) => {
    if (init.method === 'GET') {
      listens += 1;

      if (listens > lost) {
        return responseOf({ headers: { [REFUSAL_HEADER]: CONNECTION_UNKNOWN }, status: 404 });
      }

      throw new TypeError('fetch failed');
    }

    return init.method === 'POST'
      ? responseOf({
          headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22), [LISTEN_HEADER]: '?1' },
          status: 201,
        })
      : responseOf({ status: 204 });
  });
};

/** The methods of `fake`'s calls, and how many listens of them there were. */
const methodsOf = (fake: ReturnType<typeof createFakeFetch>) => {
  const methods = fake.calls.map(({ init }) => {
    return init.method;
  });
  const listens = methods.filter((method) => {
    return method === 'GET';
  }).length;

  return { last: methods.at(-1), listens };
};

/** What `client` tells as its connection ends, in order: each error's message, then its close. */
const endOf = (client: HTTPTransportClient): unknown[][] => {
  const told: unknown[][] = [];

  client.on('error', (error) => {
    told.push(['error', error.message]);
  });
  client.on('close', (wasClean, wasQuick) => {
    told.push(['close', wasClean, wasQuick]);
  });

  return told;
};

/** The closes `client` tells, as they come: read when wanted, never waited on. */
const closesOf = (client: HTTPTransportClient) => {
  const closes: unknown[][] = [];

  client.on('close', (...params) => {
    closes.push(params);
  });

  return closes;
};

/**
 * A test clock whose timers end a millisecond before they are due, as a timer can against a clock
 * read on a loaded machine.
 */
const hastyClockOf = () => {
  const clock = createTestClock();
  const { setTimeout: onTime } = clock;

  clock.setTimeout = (callback, delay = 0) => {
    return onTime(callback, delay > 0 ? delay - 1 : delay);
  };

  return clock;
};

test.describe('createHTTPTransportClient, listening', () => {
  // spec 15.10
  test('says at connect that it listens, then listens: a batch heard in order, acknowledged by the next listen', async () => {
    const { callOf, client, fake, heard } = await connectListening({ wait: 1_000 });
    const first = envelopeOf(0x13, { callId: 1 });
    const second = envelopeOf(0x10, { callId: 2, extra: 2 });
    const credentials: unknown[] = [];

    // what a listen brings back carries no credential
    client.on('message', ({ credential }) => {
      credentials.push(credential);
    });

    expect(fake.calls[0]?.init.headers).toMatchObject({ [LISTEN_HEADER]: '?1' });
    expect([(await callOf(1))?.url, (await callOf(1))?.init]).toMatchObject([
      `http://${host}:8080/bead`,
      {
        headers: {
          [AFTER_HEADER]: '0',
          [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22),
          [WAIT_HEADER]: '1000',
        },
        method: 'GET',
        redirect: 'manual',
      },
    ]);

    (await callOf(1))?.answer(batch(1, first, second));

    expect((await callOf(2))?.init.headers).toMatchObject({ [AFTER_HEADER]: '2' });
    expect([heard, credentials]).toEqual([
      [[...first], [...second]],
      [undefined, undefined],
    ]);

    // nothing, and it listens again at the same point
    (await callOf(2))?.answer({ status: 204 });

    expect((await callOf(3))?.init.headers).toMatchObject({ [AFTER_HEADER]: '2' });
    await client.disconnect({ isQuick: true });
    expect(fake.calls[3]?.init.signal?.aborted).toBe(true);
    expect(WAIT).toBe(25_000);
  });

  // spec 15.9
  test("listens at its connection's URL alone, its cursor in bead-after and its wait in bead-wait", async () => {
    const fake = createFakeFetch();
    const client = createHTTPTransportClient({ fetch: fake.fetch, wait: 0 });
    const connecting = client.connect({ host, pathname: '/api/bead', port: 8_080 });
    const envelope = envelopeOf(0x13, { callId: 1 });

    fake.calls[0]?.answer({
      headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22), [LISTEN_HEADER]: '?1' },
      status: 201,
    });
    await connecting;

    const callOf = async (index: number) => {
      await expect
        .poll(() => {
          return fake.calls.length;
        })
        .toBeGreaterThan(index);

      return fake.calls[index];
    };

    (await callOf(1))?.answer(batch(1, envelope));
    (await callOf(2))?.answer({ status: 204 });
    await callOf(3);
    await client.disconnect({ isQuick: true });

    // the connect, the listens, the DELETE: one URL, which a browser's preflight cache keys
    expect(
      new Set(
        fake.calls.map(({ url }) => {
          return url;
        })
      )
    ).toEqual(new Set([`http://${host}:8080/api/bead`]));
    expect(
      fake.calls.slice(1, 4).map(({ init }) => {
        return [init.headers[AFTER_HEADER], init.headers[WAIT_HEADER]];
      })
    ).toEqual([
      ['0', '0'],
      ['1', '0'],
      ['1', '0'],
    ]);
  });

  test("reads the 201's bead-listen and a batch's bead-sequence as RFC 9651 Items, their parameters ignored", async () => {
    const fake = createFakeFetch();
    const client = createHTTPTransportClient({ fetch: fake.fetch });
    const connecting = client.connect({ host, port: 8_080 });
    const heard: number[][] = [];
    const envelope = envelopeOf(0x13, { callId: 1 });

    fake.calls[0]?.answer({
      headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22), [LISTEN_HEADER]: '?1;x' },
      status: 201,
    });
    await connecting;
    client.on('message', ({ data }) => {
      heard.push([...new Uint8Array(data as ArrayBuffer)]);
    });

    await expect
      .poll(() => {
        return fake.calls.length;
      })
      .toBeGreaterThan(1);
    fake.calls[1]?.answer({
      ...batch(1, envelope),
      headers: { 'content-type': BEAD_BATCH_MEDIA_TYPE, [SEQUENCE_HEADER]: '1;x=2' },
    });
    await expect
      .poll(() => {
        return fake.calls.length;
      })
      .toBeGreaterThan(2);

    expect(heard).toEqual([[...envelope]]);
    expect(fake.calls[2]?.init.headers).toMatchObject({ [AFTER_HEADER]: '1' });
    await client.disconnect({ isQuick: true });
  });

  test("marks what a listen brings back as what may overtake, and never what a POST's body brings", async () => {
    const { client, fake } = await connectListening({ wait: 1_000 });
    const marks: unknown[] = [];
    const callBy = async (method: string) => {
      await expect
        .poll(() => {
          return fake.calls.slice(1).some(({ init }) => {
            return init.method === method;
          });
        })
        .toBe(true);

      return fake.calls.slice(1).find(({ init }) => {
        return init.method === method;
      });
    };

    client.on('message', ({ mayOvertake }) => {
      marks.push(mayOvertake);
    });

    const sending = client.send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }) });

    (await callBy('POST'))?.answer({
      body: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1 }),
      headers: { 'content-type': BEAD_MEDIA_TYPE },
      status: 200,
    });
    await sending;
    await expect
      .poll(() => {
        return marks.length;
      })
      .toBe(1);
    (await callBy('GET'))?.answer(
      batch(
        1,
        envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 3 }),
        envelopeOf(ENVELOPE_KINDS.FAILURE, { callId: 3 }),
        envelopeOf(0x13, { callId: 1 })
      )
    );
    await expect
      .poll(() => {
        return marks.length;
      })
      .toBe(4);

    expect(marks).toEqual([undefined, true, true, true]);
    await client.disconnect({ isQuick: true });
  });

  // spec 15.10
  test('listens again from where it was when a listen is lost — at once, then later and later, drawn apart — and one that reaches the server ends the losses', async () => {
    const clock = createTestClock();
    const { callOf, client, fake, heard } = await connectListening({ clock });
    // what the connect armed, its timeout, stays out of what the listens arm
    const connected = clock.armed.length;
    const first = await callOf(1);
    const envelope = envelopeOf(0x13, { callId: 1 });
    // each wait drawn between half of what it may be and all of it: short of its half, no listen;
    // at all of it, the next
    const waitOut = async (wait: number) => {
      const calls = fake.calls.length;

      await clock.tickAsync(wait / 2 - 1);

      expect(fake.calls.length).toBe(calls);

      await clock.tickAsync(wait / 2 + 1);
      await callOf(calls);
    };

    first?.fail();
    await callOf(2);

    for (const [losses, wait] of [
      [2, 1_000],
      [3, 2_000],
      [4, 4_000],
      [5, 8_000],
      [6, 16_000],
      [7, 30_000],
      [8, 30_000],
    ] as const) {
      // a batch cut before anything came whole is a loss as well
      if (losses === 3) {
        fake.calls.at(-1)?.answer({ ...batch(1, envelope), isBodyLost: true });
      } else {
        fake.calls.at(-1)?.fail();
      }

      await waitOut(wait);
    }

    // a 200 of another type — a proxy's page — is lost too, its body unread
    let reads = 0;

    fake.calls.at(-1)?.answer({
      body: new TextEncoder().encode('<html>'),
      headers: { 'content-type': 'text/html' },
      onRead: () => {
        reads += 1;
      },
      status: 200,
    });
    await waitOut(30_000);

    // it reaches the server: the losses end, and the next is listened again at once
    fake.calls.at(-1)?.answer({ status: 204 });
    await callOf(11);
    fake.calls.at(-1)?.fail();
    await callOf(12);

    // the inactivity timeout armed at the first loss of each count, then the waits between, each
    // within its bounds
    const delays = clock.armed.slice(connected).map(({ delay }) => {
      return delay;
    });

    expect([delays[0], delays.at(-1), delays.length]).toEqual([
      INACTIVITY_TIMEOUT,
      INACTIVITY_TIMEOUT,
      10,
    ]);
    expect(
      delays.slice(1, -1).map((delay, index) => {
        const wait = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000][index] ?? 0;

        return delay >= wait / 2 && delay <= wait;
      })
    ).toEqual(
      Array.from({ length: 8 }, () => {
        return true;
      })
    );
    expect(
      delays.slice(1, -1).some((delay, index) => {
        const wait = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000][index] ?? 0;

        return delay > wait / 2 + 1 && delay < wait;
      })
    ).toBe(true);
    expect(reads).toBe(0);
    expect([client.isOpen(), fake.calls.length]).toEqual([true, 13]);

    // what was cut on its way comes whole at last, and is heard once
    (await callOf(12))?.answer({
      ...batch(1, envelope),
      onRead: () => {
        reads += 1;
      },
    });

    expect((await callOf(13))?.init.headers).toMatchObject({ [AFTER_HEADER]: '1' });
    expect(heard).toEqual([[...envelope]]);
    expect(reads).toBeGreaterThan(0);
    expect(RETRY_DELAYS).toEqual({ ceiling: 30_000, first: 1_000 });
    await client.disconnect({ isQuick: true });
  });

  // spec 15.10
  test('counts its connection lost once its listens were lost for its inactivity timeout, and tells the server', async () => {
    const fake = losingFetch();
    const clock = createTestClock();
    const client = createHTTPTransportClient({ clock, fetch: fake.fetch, inactivityTimeout: 40 });
    const closes = closesOf(client);

    await client.connect({ host, port: 80 });

    // its last wait ends at its timeout, never after it
    await clock.tickAsync(39);

    expect([client.isOpen(), methodsOf(fake).listens]).toEqual([true, 2]);

    await clock.tickAsync(1);

    expect(closes).toEqual([[false, false]]);
    // at once, then no later than its timeout, then no more
    expect(methodsOf(fake)).toEqual({ last: 'DELETE', listens: 3 });
    expect(INACTIVITY_TIMEOUT).toBe(300_000);

    // a timeout within the second wait's range: whichever is drawn, it ends at its timeout
    for (let draws = 0; draws < 20; draws += 1) {
      const drawn = createHTTPTransportClient({
        clock,
        fetch: fake.fetch,
        inactivityTimeout: 700,
      });
      const closesDrawn = closesOf(drawn);

      await drawn.connect({ host, port: 80 });
      await clock.tickAsync(699);

      expect(drawn.isOpen()).toBe(true);

      await clock.tickAsync(1);

      expect(closesDrawn).toEqual([[false, false]]);
    }
  });

  test('times its inactivity on a timer, never on a reading of the wall clock: whether that leaps or goes back, the connection is lost at its timeout', async () => {
    for (const leap of [3_600_000, -3_600_000]) {
      // a wall clock moved an hour at each step — a machine woken from sleep, a clock set — buys
      // nothing and costs nothing: three listens, the last at its timeout
      const clock = createTestClock(Date.UTC(2026, 0, 1));
      const leaping = losingFetch();
      const client = createHTTPTransportClient({
        clock,
        fetch: leaping.fetch,
        inactivityTimeout: 40,
      });
      const closes = closesOf(client);

      await client.connect({ host, port: 80 });

      for (let step = 0; step < 39; step += 1) {
        clock.setSystemTime(clock.Date.now() + leap);
        await clock.tickAsync(1);
      }

      expect([client.isOpen(), methodsOf(leaping).listens]).toEqual([true, 2]);

      clock.setSystemTime(clock.Date.now() + leap);
      await clock.tickAsync(1);

      expect([closes, methodsOf(leaping)]).toEqual([
        [[false, false]],
        { last: 'DELETE', listens: 3 },
      ]);
    }
  });

  test('times its inactivity on a timer, never on its clock, whether the clock leaps or stands still', async () => {
    for (const { leap, timeout } of [
      { leap: 3_600_000, timeout: 40 },
      { leap: 0, timeout: 700 },
    ]) {
      const clock = createTestClock(Date.UTC(2026, 0, 1));
      let wall = clock.Date.now();
      clock.Date.now = () => {
        wall += leap;
        return wall;
      };
      const fetch = losingFetch();
      await using client = createHTTPTransportClient({
        clock,
        fetch: fetch.fetch,
        inactivityTimeout: timeout,
      });
      const closes = closesOf(client);

      await client.connect({ host, port: 80 });
      await clock.tickAsync(timeout - 1);
      expect(client.isOpen()).toBe(true);
      if (leap !== 0) {
        expect(methodsOf(fetch).listens).toBe(2);
      }
      await clock.tickAsync(1);
      expect(closes).toEqual([[false, false]]);
      expect(methodsOf(fetch).last).toBe('DELETE');
      if (leap !== 0) {
        expect(methodsOf(fetch).listens).toBe(3);
      }
    }
  });

  // its timeout ends on its own timer, so a timer that ends early ends it early, and buys no listen
  // more
  test('listens three times within its inactivity timeout, even on timers that end early, and never a fourth', async () => {
    // a fourth is one too many: told gone, so that a burst ends there
    const fake = losingFetch(3);
    const clock = hastyClockOf();
    const client = createHTTPTransportClient({ clock, fetch: fake.fetch, inactivityTimeout: 40 });
    const closes = closesOf(client);

    await client.connect({ host, port: 80 });
    await clock.tickAsync(38);

    expect([client.isOpen(), methodsOf(fake).listens]).toEqual([true, 2]);

    await clock.tickAsync(1);

    expect(closes).toEqual([[false, false]]);

    // and nothing after it
    await clock.tickAsync(60_000);

    expect(methodsOf(fake)).toEqual({ last: 'DELETE', listens: 3 });
  });

  test('a listen heard ends the count, and its inactivity timeout runs again from the next first loss', async () => {
    const clock = createTestClock();
    const { callOf, client, fake } = await connectListening({ clock, inactivityTimeout: 40 });
    const first = await callOf(1);
    const closes = closesOf(client);

    // lost, listened again at once, and heard 30 ms later
    first?.fail();
    await clock.tickAsync(30);
    fake.calls[2]?.answer(batch(1, envelopeOf(0x13, { callId: 1 })));
    await clock.tickAsync(0);

    // past where the first count would have ended, lost twice again
    await clock.tickAsync(20);
    fake.calls[3]?.fail();
    await clock.tickAsync(0);
    fake.calls[4]?.fail();

    // 40 ms from this first loss, not from the one before
    await clock.tickAsync(39);

    expect([client.isOpen(), fake.calls.length]).toEqual([true, 5]);

    await clock.tickAsync(1);
    fake.calls[5]?.fail();
    await clock.tickAsync(0);

    expect(closes).toEqual([[false, false]]);
    expect(fake.calls[6]?.init.method).toBe('DELETE');
  });

  test('loses the connection on a batch that does not read, and on a refusal of its listen; told it is gone, it tells the server nothing', async () => {
    const envelope = envelopeOf(0x13, { callId: 1 });
    const framed = batchOf(envelope);
    const numbered = (first: string) => {
      return {
        ...batch(1, envelope),
        headers: { 'content-type': BEAD_BATCH_MEDIA_TYPE, [SEQUENCE_HEADER]: first },
      };
    };
    const answers = [
      { ...batch(1, envelope), headers: { 'content-type': BEAD_BATCH_MEDIA_TYPE } },
      // numbered other than from the one after the last it heard
      numbered('one'),
      numbered('1.0'),
      numbered('1, 1'),
      numbered('2'),
      { ...batch(1), body: Uint8Array.of(0, 0, 0, 0, ...framed) },
      { ...batch(1), body: new Uint8Array(0) },
      { ...batch(1), isBodiless: true },
      // ended in the middle of a length, or of an envelope
      { ...batch(1), body: Uint8Array.of(...framed, 0, 0) },
      { ...batch(1), body: Uint8Array.of(...framed, ...framed.slice(0, 6)) },
      // an envelope past the client's limit, however whole
      { ...batch(1), body: Uint8Array.of(0, 0, 0, 25, ...new Uint8Array(25)) },
      { headers: { [REFUSAL_HEADER]: 'listen-undeclared' }, status: 409 },
      { headers: { [REFUSAL_HEADER]: CONNECTION_UNKNOWN }, status: 404 },
    ];
    const told: boolean[] = [];
    const heardOf: number[] = [];

    for (const answer of answers) {
      const { callOf, client, fake, heard } = await connectListening({ maximumBodyBytes: 24 });
      const closed = nextEvent(client, 'close');

      (await callOf(1))?.answer(answer);

      expect(await closed, JSON.stringify(answer.headers)).toEqual([false, false]);
      heardOf.push(heard.length);
      told.push(
        fake.calls.some(({ init }) => {
          return init.method === 'DELETE';
        })
      );
    }

    expect(told).toEqual([
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      false,
    ]);
    // what came whole before what does not read was heard, as it came
    expect(heardOf).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 0]);

    // one of the limit exactly is heard
    const atLimit = await connectListening({ maximumBodyBytes: 24 });
    const largest = envelopeOf(0x13, { callId: 1, extra: 16 });

    (await atLimit.callOf(1))?.answer(batch(1, largest));

    expect((await atLimit.callOf(2))?.init.headers).toMatchObject({ [AFTER_HEADER]: '1' });
    expect(atLimit.heard).toEqual([[...largest]]);
    await atLimit.client.disconnect({ isQuick: true });
  });

  // spec 15.12
  test('refuses a maximumBodyBytes that is no whole number above 0, as it is built', async () => {
    // ! NaN taken would bound nothing: no length is past it
    for (const [value, written] of [
      [0, '0'],
      [-1, '-1'],
      [1.5, '1.5'],
      [Number.NaN, 'NaN'],
      [Infinity, 'Infinity'],
      [2 ** 53, '9007199254740992'],
    ] as const) {
      expect(() => {
        return createHTTPTransportClient({ maximumBodyBytes: value });
      }).toThrow(new ProgrammerError(`maximumBodyBytes is a whole number above 0, not ${written}`));
    }

    await using client = createHTTPTransportClient({ maximumBodyBytes: 1 });

    expect(client.isUninitialized()).toBe(true);
  });

  // spec 15.1
  test("tells an envelope past maximumBodyBytes, an answer's or a batch's, on error before its close, naming the bound and its value", async () => {
    const answers = [
      {
        body: new Uint8Array(17),
        headers: { 'content-length': '17', 'content-type': BEAD_MEDIA_TYPE },
      },
      { body: new Uint8Array(17), headers: { 'content-type': BEAD_MEDIA_TYPE } },
      // an answer of another type, a gateway's: its close alone
      { body: new TextEncoder().encode('<html>'), headers: { 'content-type': 'text/html' } },
    ];
    const toldOf: unknown[][][] = [];

    for (const answer of answers) {
      const fake = createFakeFetch();
      const client = createHTTPTransportClient({
        fetch: fake.fetch,
        isListening: false,
        maximumBodyBytes: 16,
      });
      const connecting = client.connect({ host, port: 80 });

      fake.calls[0]?.answer({
        headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) },
        status: 201,
      });
      await connecting;

      const told = endOf(client);
      const closed = nextEvent(client, 'close');
      const sending = client.send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }) });

      fake.calls[1]?.answer({ ...answer, status: 200 });
      await sending;
      await closed;
      toldOf.push(told);
    }

    const listening = await connectListening({ maximumBodyBytes: 24 });
    const told = endOf(listening.client);
    const closed = nextEvent(listening.client, 'close');

    (await listening.callOf(1))?.answer({
      ...batch(1),
      body: Uint8Array.of(0, 0, 0, 25, ...new Uint8Array(25)),
    });
    await closed;
    toldOf.push(told);

    const pastOf = (bytes: number) => {
      return [
        [
          'error',
          `the connection is closed: an envelope past its maximumBodyBytes, ${String(bytes)} bytes`,
        ],
        ['close', false, false],
      ];
    };

    expect(toldOf).toEqual([pastOf(16), pastOf(16), [['close', false, false]], pastOf(24)]);
  });

  test('writes 1 byte for a maximumBodyBytes of 1', async () => {
    const fake = createFakeFetch();
    const client = createHTTPTransportClient({
      fetch: fake.fetch,
      isListening: false,
      maximumBodyBytes: 1,
    });
    const connecting = client.connect({ host, port: 80 });

    fake.calls[0]?.answer({
      headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) },
      status: 201,
    });
    await connecting;

    const told = endOf(client);
    const closed = nextEvent(client, 'close');
    const sending = client.send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }) });

    fake.calls[1]?.answer({
      body: new Uint8Array(2),
      headers: { 'content-length': '2', 'content-type': BEAD_MEDIA_TYPE },
      status: 200,
    });
    await sending;
    await closed;

    expect(told).toEqual([
      ['error', 'the connection is closed: an envelope past its maximumBodyBytes, 1 byte'],
      ['close', false, false],
    ]);
  });

  // spec 15.1
  test('tells a batch that does not read on error before its close, saying what of it does not, and a refusal of its listen by its close alone', async () => {
    const envelope = envelopeOf(0x13, { callId: 1 });
    const framed = batchOf(envelope);
    const answers = [
      { ...batch(1, envelope), headers: { 'content-type': BEAD_BATCH_MEDIA_TYPE } },
      {
        ...batch(1, envelope),
        headers: { 'content-type': BEAD_BATCH_MEDIA_TYPE, [SEQUENCE_HEADER]: '2' },
      },
      { ...batch(1), body: Uint8Array.of(0, 0, 0, 0, ...framed) },
      { ...batch(1), body: new Uint8Array(0) },
      { ...batch(1), isBodiless: true },
      { ...batch(1), body: Uint8Array.of(...framed, 0, 0) },
      { ...batch(1), body: Uint8Array.of(...framed, ...framed.slice(0, 6)) },
      { headers: { [REFUSAL_HEADER]: 'listen-undeclared' }, status: 409 },
      { headers: { [REFUSAL_HEADER]: CONNECTION_UNKNOWN }, status: 404 },
    ];
    const toldOf: unknown[][][] = [];

    for (const answer of answers) {
      const { callOf, client } = await connectListening({ maximumBodyBytes: 24 });
      const told = endOf(client);
      const closed = nextEvent(client, 'close');

      (await callOf(1))?.answer(answer);
      await closed;
      toldOf.push(told);
    }

    const unread = (why: string) => {
      return [
        ['error', `the connection is closed: a batch that does not read, ${why}`],
        ['close', false, false],
      ];
    };

    expect(toldOf).toEqual([
      unread('its bead-sequence not 1'),
      unread('its bead-sequence not 1'),
      unread('an envelope of 0 bytes'),
      unread('it holds no envelope'),
      unread('it holds no envelope'),
      unread('it ends within an envelope'),
      unread('it ends within an envelope'),
      [['close', false, false]],
      [['close', false, false]],
    ]);
  });

  test('asks the server to wait its wait held, a fraction rounded to the nearest whole millisecond', async () => {
    const { callOf, client } = await connectListening({ wait: 1.5 });

    expect((await callOf(1))?.init.headers).toMatchObject({ [WAIT_HEADER]: '2' });
    await client.disconnect({ isQuick: true });
  });

  test('pauses between listens that bring nothing, and listens no more once its connection went', async () => {
    const clock = createTestClock();
    const { callOf, client, fake, heard } = await connectListening({ clock, pause: 60, wait: 0 });

    expect((await callOf(1))?.init.headers).toMatchObject({ [WAIT_HEADER]: '0' });
    (await callOf(1))?.answer({ status: 204 });
    await expect
      .poll(() => {
        return clock.armed.some(({ delay }) => {
          return delay === 60;
        });
      })
      .toBe(true);
    await clock.tickAsync(20);
    expect(fake.calls).toHaveLength(2);
    await clock.tickAsync(39);

    // not yet
    expect(fake.calls).toHaveLength(2);
    await clock.tickAsync(1);
    await callOf(2);

    // gone while it listens: what its listen brings back is heard by nobody, and it listens no more
    const closed = nextEvent(client, 'close');
    const lost = client.send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }) });

    (await callOf(3))?.fail();
    await lost;
    await closed;
    fake.calls[2]?.answer(batch(1, envelopeOf(0x13, { callId: 1 })));
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });

    expect(
      fake.calls.map(({ init }) => {
        return init.method;
      })
    ).toEqual(['POST', 'GET', 'GET', 'POST', 'DELETE']);
    expect(heard).toEqual([]);
  });

  test('hears the rest of a batch when a listener throws, the throw reported', async () => {
    const { callOf, client, heard } = await connectListening();
    const thrown = new Error('a listener that throws');
    const reported: Error[] = [];
    const told: unknown[] = [];
    let isFirst = true;

    client.on('message', () => {
      if (isFirst) {
        isFirst = false;

        throw thrown;
      }
    });
    client.on('message', ({ data }) => {
      told.push(data);
    });
    client.on('error', (error) => {
      reported.push(error);
    });

    (await callOf(1))?.answer(
      batch(1, envelopeOf(0x13, { callId: 1 }), envelopeOf(0x13, { callId: 3 }))
    );
    await expect
      .poll(() => {
        return heard.length;
      })
      .toBe(2);

    // the listener after it told of both, the throw reported once, as it was thrown
    expect((await callOf(2))?.init.headers).toMatchObject({ [AFTER_HEADER]: '2' });
    expect(heard).toHaveLength(2);
    expect(told).toHaveLength(2);
    expect(reported).toHaveLength(1);
    expect(reported[0]).toBe(thrown);
    await client.disconnect({ isQuick: true });
  });

  test('hears no more of a batch once its connection went while it was heard', async () => {
    const { callOf, client, heard } = await connectListening();
    const first = envelopeOf(0x13, { callId: 1 });

    client.once('message', () => {
      void client.disconnect({ isQuick: true });
    });
    (await callOf(1))?.answer(batch(1, first, envelopeOf(0x13, { callId: 3 })));

    await expect
      .poll(() => {
        return client.isClosed();
      })
      .toBe(true);
    expect(heard).toEqual([[...first]]);
  });

  test("listens again after a status nothing marked — a gateway's 502 — as after a listen lost", async () => {
    const { callOf, client, heard } = await connectListening();
    const envelope = envelopeOf(0x13, { callId: 1 });

    (await callOf(1))?.answer({ status: 502 });
    (await callOf(2))?.answer(batch(1, envelope));

    expect((await callOf(3))?.init.headers).toMatchObject({ [AFTER_HEADER]: '1' });
    expect([heard, client.isOpen()]).toEqual([[[...envelope]], true]);
    await client.disconnect({ isQuick: true });
  });

  test('reads a batch as it comes, a byte at a time, each envelope heard as soon as it is whole', async () => {
    const { callOf, client, heard } = await connectListening();
    const first = envelopeOf(0x13, { callId: 1 });
    const second = envelopeOf(0x13, { callId: 3, extra: 5 });
    const pieces = Array.from(batchOf(first, second), (byte) => {
      return Uint8Array.of(byte);
    });
    // the first envelope's length and bytes, then the batch ends
    const cut = 4 + first.length;

    (await callOf(1))?.answer({ ...batch(1), pieces: pieces.slice(0, cut) });

    await expect
      .poll(() => {
        return heard;
      })
      .toEqual([[...first]]);

    // the rest, in the next listen: from the one after the first
    expect((await callOf(2))?.init.headers).toMatchObject({ [AFTER_HEADER]: '1' });
    (await callOf(2))?.answer({ ...batch(2), pieces: pieces.slice(cut) });

    await expect
      .poll(() => {
        return heard;
      })
      .toEqual([[...first], [...second]]);
    expect((await callOf(3))?.init.headers).toMatchObject({ [AFTER_HEADER]: '2' });
    await client.disconnect({ isQuick: true });
  });

  test('hears what came whole of a batch cut on its way, and listens again from there, as no loss', async () => {
    const { callOf, client, heard } = await connectListening();
    const first = envelopeOf(0x13, { callId: 1 });
    const framed = batchOf(first, envelopeOf(0x13, { callId: 3 }));

    (await callOf(1))?.answer({
      ...batch(1),
      pieces: [framed.slice(0, 4 + first.length + 2), new TypeError('terminated')],
    });

    expect((await callOf(2))?.init.headers).toMatchObject({ [AFTER_HEADER]: '1' });

    // one loss after it is the first in a row: listened again
    (await callOf(2))?.fail();

    expect((await callOf(3))?.init.headers).toMatchObject({ [AFTER_HEADER]: '1' });
    expect([heard, client.isOpen()]).toEqual([[[...first]], true]);
    await client.disconnect({ isQuick: true });
  });

  test('never listens where the server did not say its listen back', async () => {
    const fake = createFakeFetch();
    const client = createHTTPTransportClient({ fetch: fake.fetch });
    const connecting = client.connect({ host, port: 80 });

    fake.calls[0]?.answer({ headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) }, status: 201 });
    await connecting;
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });

    expect([fake.calls[0]?.init.headers[LISTEN_HEADER], fake.calls.length]).toEqual(['?1', 1]);
    await client.disconnect({ isQuick: true });
  });

  test('says nothing of listening, and never listens, when told not to', async () => {
    const fake = createFakeFetch();
    const client = createHTTPTransportClient({ fetch: fake.fetch, isListening: false });
    const connecting = client.connect({ host, port: 80 });

    // a server that says a listen back all the same takes none from a client that asked for none
    fake.calls[0]?.answer({
      headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22), [LISTEN_HEADER]: '?1' },
      status: 201,
    });
    await connecting;
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });

    expect([fake.calls.length, fake.calls[0]?.init.headers[LISTEN_HEADER]]).toEqual([1, undefined]);
    await client.disconnect({ isQuick: true });
  });
});

/** Where a redirect points: a listener that notes each request's method and answers as a server would. */
const startTarget = async () => {
  const heard: string[] = [];
  const server = createServer((request, reply) => {
    heard.push(request.method ?? '');
    request.resume();

    // a connection drawn, a listen's batch, an exchange's answer: what would be heard, were it read
    if (request.headers[CONNECTION_TOKEN_HEADER] === undefined) {
      reply.writeHead(201, { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22), [LISTEN_HEADER]: '?1' });
      reply.end();
    } else if (request.method === 'GET') {
      reply.writeHead(200, { 'content-type': BEAD_BATCH_MEDIA_TYPE, [SEQUENCE_HEADER]: '1' });
      reply.end(batchOf(envelopeOf(0x13, { callId: 1 })));
    } else {
      reply.writeHead(200, { 'content-type': BEAD_MEDIA_TYPE });
      reply.end(envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1 }));
    }
  });

  return listenedOn(server, { heard });
};

/**
 * A listener in front of the server at `upstream`, which answers each request `redirectOf` gives a
 * redirect for with it, its `Location` the target at `location`, and forwards the rest; the methods
 * it forwarded.
 */
const startRedirecting = async ({
  location,
  redirectOf,
  upstream,
}: {
  location: number;
  redirectOf: (
    request: IncomingMessage
  ) => { headers?: Record<string, string>; status: number } | undefined;
  upstream?: number;
}) => {
  const forwarded: string[] = [];
  const server = createServer((request, reply) => {
    const redirect = redirectOf(request);

    if (redirect !== undefined || upstream === undefined) {
      request.resume();
      reply.writeHead(redirect?.status ?? 502, {
        location: `http://${host}:${String(location)}/bead`,
        ...redirect?.headers,
      });
      reply.end('moved');

      return;
    }

    forwarded.push(request.method ?? '');

    const forwarding = requestHTTP(
      { headers: request.headers, host, method: request.method, path: request.url, port: upstream },
      (answer) => {
        reply.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(reply);
      }
    );

    forwarding.on('error', () => {
      reply.destroy();
    });
    request.pipe(forwarding);
  });

  return listenedOn(server, { forwarded });
};

/** `server` listening on a free port, with what it notes, and its close. */
const listenedOn = async <T extends object>(server: Server, noted: T) => {
  server.listen(0, host);
  await once(server, 'listening');

  return {
    ...noted,
    port: (server.address() as AddressInfo).port,
    [Symbol.asyncDispose]: () => {
      server.closeAllConnections();

      return new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
};

/** Whether `request` is an exchange of `method` on a connection drawn: one that presents its token. */
const isExchange = (request: IncomingMessage, method: string): boolean => {
  return request.method === method && request.headers[CONNECTION_TOKEN_HEADER] !== undefined;
};

/**
 * The platform's fetch, told to follow every redirect whatever it is handed. Its bytes go as a
 * `Blob`, which Node 24.9's fetch sends again on a 307 or a 308, where bytes fail it, detached.
 */
const followingFetch: FetchLike = (url, init) => {
  const { body } = init;

  return fetch(url, {
    ...init,
    ...(body instanceof Uint8Array ? { body: new Blob([body]) } : {}),
    redirect: 'follow',
  } as RequestInit);
};

/** Fetch's redirect statuses. */
const REDIRECTS = [301, 302, 303, 307, 308] as const;

// spec 15.6
test.describe('createHTTPTransportClient, a server busy or a router behind', () => {
  // spec 15.6, 15.7, 15.12.8
  test('a client sends again a non-request refused busy once its Retry-After passed', async () => {
    const clock = createTestClock(Date.UTC(2026, 0, 1));
    const fake = createFakeFetch();
    const client = createHTTPTransportClient({
      clock,
      exchangeTimeout: 10_000,
      fetch: fake.fetch,
      isListening: false,
    });
    const connecting = client.connect({ host, port: 8_080 });
    const posted = async (index: number) => {
      await expect
        .poll(() => {
          return fake.calls.length;
        })
        .toBeGreaterThan(index);

      return fake.calls[index];
    };
    const busy = (status: number, retryAfter: string) => {
      return { headers: { [REFUSAL_HEADER]: 'busy', 'retry-after': retryAfter }, status };
    };

    (await posted(0))?.answer({
      headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) },
      status: 201,
    });
    await connecting;

    // * a cancel refused 429, then 503 with a date: sent again each time its Retry-After passed
    const cancel = envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 1 });
    let isSettled = false;
    const sending = client.send({ data: cancel }).then(() => {
      isSettled = true;
    });

    (await posted(1))?.answer(busy(429, '2'));
    await clock.tickAsync(1_999);

    expect([fake.calls.length, isSettled]).toEqual([2, false]);

    await clock.tickAsync(1);
    (await posted(2))?.answer(busy(503, new Date(clock.Date.now() + 3_000).toUTCString()));
    await clock.tickAsync(3_000);
    // * a date far off waits no longer than what is left of its exchange's time
    (await posted(3))?.answer(busy(503, 'Thu, 01 Jan 2099 00:00:00 GMT'));
    await clock.tickAsync(4_999);

    expect([fake.calls.length, isSettled]).toEqual([4, false]);

    await clock.tickAsync(1);
    (await posted(4))?.answer({ status: 204 });
    await sending;

    expect(
      fake.calls.slice(1).map(({ init }) => {
        return [init.method, [...(init.body as Uint8Array)]];
      })
    ).toEqual([
      ['POST', [...cancel]],
      ['POST', [...cancel]],
      ['POST', [...cancel]],
      ['POST', [...cancel]],
    ]);

    // a request refused busy rejects its send at once: the application decides
    const request = client
      .send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 3 }) })
      .catch((reason: unknown) => {
        return reason;
      });

    (await posted(5))?.answer(busy(429, '1'));

    expect(await request).toEqual(new GenericError('the server refused the exchange: 429 busy'));
    await clock.tickAsync(5_000);

    expect([fake.calls.length, client.isOpen()]).toEqual([6, true]);

    // * still refused past its exchange timeout from its first send: its exchange lost, and the
    // connection with it
    const closed = nextEvent(client, 'close');
    const lost = client
      .send({ data: envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 5 }) })
      .catch((reason: unknown) => {
        return reason;
      });

    // * the first with no Retry-After, which waits the server's own second (RFC 9110 §10.2.3)
    for (let index = 6; index < 17; index += 1) {
      (await posted(index))?.answer(
        index === 6 ? { headers: { [REFUSAL_HEADER]: 'busy' }, status: 429 } : busy(429, '1')
      );
      await clock.tickAsync(1_000);
    }

    expect(await lost).toEqual(new GenericError('the server refused the exchange: 429 busy'));
    expect(await closed).toEqual([false, false]);
    expect(fake.calls.at(-1)?.init.method).toBe('DELETE');
  });

  // spec 15.6, 15.7, 15.12
  test('a client whose exchange timeout is never sends again a non-request refused busy past 2³¹ minus 1 ms', async () => {
    const clock = createTestClock(Date.UTC(2026, 0, 1));
    const fake = createFakeFetch();
    const client = createHTTPTransportClient({
      clock,
      exchangeTimeout: Infinity,
      fetch: fake.fetch,
      isListening: false,
    });
    const connecting = client.connect({ host, port: 8_080 });
    const posted = async (index: number) => {
      await expect
        .poll(() => {
          return fake.calls.length;
        })
        .toBeGreaterThan(index);

      return fake.calls[index];
    };

    (await posted(0))?.answer({
      headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) },
      status: 201,
    });
    await connecting;

    // * a cancel refused busy, its Retry-After past what a timer holds: each wait the longest a
    // timer holds, and sent again past it, its exchange never lost
    const cancel = envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 1 });
    let isSettled = false;
    const sending = client.send({ data: cancel }).then(() => {
      isSettled = true;
    });

    for (let index = 1; index < 3; index += 1) {
      (await posted(index))?.answer({
        headers: { [REFUSAL_HEADER]: 'busy', 'retry-after': '2147484' },
        status: 429,
      });
      await expect
        .poll(() => {
          return delaysOn(clock);
        })
        .toEqual([LONGEST_TIMER]);
      await clock.tickAsync(LONGEST_TIMER - 1);

      expect([fake.calls.length, isSettled]).toEqual([index + 1, false]);

      await clock.tickAsync(1);
    }

    (await posted(3))?.answer({ status: 204 });
    await sending;

    expect(client.isOpen()).toBe(true);
    expect(
      fake.calls.slice(1).map(({ init }) => {
        return [init.method, [...(init.body as Uint8Array)]];
      })
    ).toEqual([
      ['POST', [...cancel]],
      ['POST', [...cancel]],
      ['POST', [...cancel]],
    ]);
  });

  // spec 15.12.17
  test('a paused HTTP client asks no listen and holds the rest of a batch', async () => {
    const { callOf, client, fake, heard } = await connectListening();
    const envelopes = [1, 3, 5].map((callId) => {
      return envelopeOf(ENVELOPE_KINDS.CANCEL, { callId });
    });

    // * a router at its bound pauses within the hand: the rest of the batch it read is held
    client.on('message', () => {
      if (heard.length === 1) {
        client.pause();
      }
    });
    (await callOf(1))?.answer(batch(1, ...envelopes));
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });

    expect([heard, fake.calls.length]).toEqual([[[...envelopes[0]!]], 2]);

    client.resume();

    expect(heard).toHaveLength(1);

    // what it held handed on in order, then its listen asked again, acknowledging the batch
    const next = await callOf(2);

    expect(heard).toEqual(
      envelopes.map((envelope) => {
        return [...envelope];
      })
    );
    expect(next?.init.headers).toMatchObject({ [AFTER_HEADER]: '3' });
    await client.disconnect({ isQuick: true });
  });

  // spec 15.6
  test('reads whether what it sends is a request from its bytes, given as an ArrayBuffer too, and takes a Blob for one', async () => {
    const clock = createTestClock(Date.UTC(2026, 0, 1));
    const fake = createFakeFetch();
    const client = createHTTPTransportClient({ clock, fetch: fake.fetch, isListening: false });
    const connecting = client.connect({ host, port: 8_080 });
    const posted = async (index: number) => {
      await expect
        .poll(() => {
          return fake.calls.length;
        })
        .toBeGreaterThan(index);

      return fake.calls[index];
    };
    const busy = { headers: { [REFUSAL_HEADER]: 'busy', 'retry-after': '2' }, status: 429 };

    (await posted(0))?.answer({
      headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) },
      status: 201,
    });
    await connecting;

    // * a request refused busy rejects its send at once, whatever holds its bytes
    const request = client
      .send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }).slice().buffer })
      .catch((reason: unknown) => {
        return reason;
      });

    (await posted(1))?.answer(busy);

    expect(await request).toEqual(new GenericError('the server refused the exchange: 429 busy'));

    // and a cancel is sent again once its Retry-After passed
    const cancel = client.send({
      data: envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 1 }).slice().buffer,
    });

    (await posted(2))?.answer(busy);
    await clock.tickAsync(2_000);
    (await posted(3))?.answer({ status: 204 });

    await expect(cancel).resolves.toBeUndefined();

    // ! what holds bytes it does not read, a Blob, it takes for a request: refused busy, it rejects
    const blob = client
      .send({ data: new Blob([envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 1 }).slice()]) })
      .catch((reason: unknown) => {
        return reason;
      });

    (await posted(4))?.answer(busy);

    expect(await blob).toEqual(new GenericError('the server refused the exchange: 429 busy'));
    await client.disconnect({ isQuick: true });
  });

  // spec 15.6
  test('a non-request waiting its Retry-After as its connection goes is sent no more', async () => {
    const clock = createTestClock(Date.UTC(2026, 0, 1));
    const fake = createFakeFetch();
    const client = createHTTPTransportClient({ clock, fetch: fake.fetch, isListening: false });
    const connecting = client.connect({ host, port: 8_080 });
    const posted = async (index: number) => {
      await expect
        .poll(() => {
          return fake.calls.length;
        })
        .toBeGreaterThan(index);

      return fake.calls[index];
    };
    const busy = { headers: { [REFUSAL_HEADER]: 'busy', 'retry-after': '2' }, status: 429 };

    (await posted(0))?.answer({
      headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) },
      status: 201,
    });
    await connecting;

    const cancel = client.send({ data: envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 1 }) });

    (await posted(1))?.answer(busy);
    await clock.tickAsync(1_000);

    // * as any send whose connection drops: settled, and sent no more
    await client.disconnect({ isQuick: true });
    await clock.tickAsync(5_000);

    await expect(cancel).resolves.toBeUndefined();
    expect(
      fake.calls.map(({ init }) => {
        return init.method;
      })
    ).toEqual(['POST', 'POST', 'DELETE']);
  });

  // spec 15.12.17
  test('a paused HTTP client whose connection goes while it holds a batch asks no listen after it', async () => {
    const { callOf, client, fake, heard } = await connectListening();

    client.pause();
    (await callOf(1))?.answer(batch(1, envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 1 })));
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });

    expect([heard, fake.calls.length]).toEqual([[], 2]);

    // * its listen waits on its pause, and ends with its connection: its DELETE alone goes after
    await client.disconnect({ isQuick: true });
    client.resume();
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });

    expect([
      heard,
      fake.calls.map(({ init }) => {
        return init.method;
      }),
    ]).toEqual([[], ['POST', 'GET', 'DELETE']]);
  });
});

test.describe('createHTTPTransportClient, redirects', () => {
  test.afterAll(async () => {
    await tcpSocketsClosed();
  });

  test('fails its connect on a redirect, 301, 302, 303, 307 or 308, naming its status, its target hearing nothing', async () => {
    await using target = await startTarget();

    // its status alone, a mark it carries unread
    for (const status of REDIRECTS) {
      for (const headers of [{}, { [REFUSAL_HEADER]: 'busy' }]) {
        await using redirecting = await startRedirecting({
          location: target.port,
          redirectOf: () => {
            return { headers, status };
          },
        });
        const client = createHTTPTransportClient();

        await expect(client.connect({ host, port: redirecting.port })).rejects.toThrow(
          new ConnectError(`the server drew no connection: ${String(status)}`)
        );
        expect(client.isClosed()).toBe(true);
      }
    }

    expect(target.heard).toEqual([]);
  });

  test('counts a send answered with a redirect, 301, 302, 303, 307 or 308, lost, its target hearing nothing', async () => {
    await using target = await startTarget();

    for (const status of REDIRECTS) {
      await using started = await startServer();
      await using redirecting = await startRedirecting({
        location: target.port,
        redirectOf: (request) => {
          return isExchange(request, 'POST') ? { status } : undefined;
        },
        upstream: started.port,
      });
      const client = createHTTPTransportClient({ isListening: false });
      const heard: unknown[] = [];

      client.on('message', ({ data }) => {
        heard.push(data);
      });

      await client.connect({ host, port: redirecting.port });

      const connectionHandle = started.connections[0];
      const closed = nextEvent(client, 'close');

      await expect(
        client.send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }) }),
        String(status)
      ).resolves.toBeUndefined();
      expect(await closed).toEqual([false, false]);
      // the connection released, at the origin
      await expect
        .poll(() => {
          return redirecting.forwarded;
        })
        .toEqual(['POST', 'DELETE']);
      await expect
        .poll(() => {
          return started.closes;
        })
        .toEqual([[true, connectionHandle]]);
      expect([client.isClosed(), started.server.clients, heard]).toEqual([true, [], []]);
    }

    expect(target.heard).toEqual([]);
  });

  test('listens again after a listen answered with a redirect, its target hearing nothing', async () => {
    await using target = await startTarget();
    await using started = await startServer();
    let listens = 0;
    await using redirecting = await startRedirecting({
      location: target.port,
      redirectOf: (request) => {
        if (!isExchange(request, 'GET')) {
          return undefined;
        }

        listens += 1;

        return [undefined, { status: 302 }, { status: 307 }][listens];
      },
      upstream: started.port,
    });
    const client = createHTTPTransportClient();
    const envelope = envelopeOf(0x13, { callId: 1 });

    await client.connect({ host, port: redirecting.port });

    let listensAtMessage: number | undefined;

    client.once('message', () => {
      listensAtMessage = listens;
    });
    const message = nextEvent(client, 'message');

    void started.server.send({ data: envelope }, handleOf(started.server));

    // lost at once, listened again at once, lost, then after a wait drawn between 0.5 and 1 s heard
    const [{ data }] = (await message) as [ITransportMessage];

    expect([[...new Uint8Array(data as ArrayBuffer)], client.isOpen(), listensAtMessage]).toEqual([
      [...envelope],
      true,
      3,
    ]);
    expect(target.heard).toEqual([]);
    await client.disconnect();
    expect(target.heard).toEqual([]);
  });

  test("leaves a redirect's bead-refusal unread: a send so answered is lost, and a listen listened again", async () => {
    await using target = await startTarget();
    const marked = { headers: { [REFUSAL_HEADER]: CONNECTION_UNKNOWN }, status: 307 };

    // a send: resolved, its connection lost and released, as no connection told gone is
    {
      await using started = await startServer();
      await using redirecting = await startRedirecting({
        location: target.port,
        redirectOf: (request) => {
          return isExchange(request, 'POST') ? marked : undefined;
        },
        upstream: started.port,
      });
      const client = createHTTPTransportClient({ isListening: false });

      await client.connect({ host, port: redirecting.port });

      const connectionHandle = handleOf(started.server);
      const closed = nextEvent(client, 'close');

      await expect(
        client.send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }) })
      ).resolves.toBeUndefined();
      expect(await closed).toEqual([false, false]);
      await expect
        .poll(() => {
          return redirecting.forwarded;
        })
        .toEqual(['POST', 'DELETE']);
      await expect
        .poll(() => {
          return started.closes;
        })
        .toEqual([[true, connectionHandle]]);
    }

    // a listen: listened again, its connection kept
    {
      await using started = await startServer();
      let listens = 0;
      await using redirecting = await startRedirecting({
        location: target.port,
        redirectOf: (request) => {
          if (!isExchange(request, 'GET')) {
            return undefined;
          }

          listens += 1;

          return listens === 1 ? marked : undefined;
        },
        upstream: started.port,
      });
      const client = createHTTPTransportClient();
      const envelope = envelopeOf(0x13, { callId: 1 });

      await client.connect({ host, port: redirecting.port });

      const message = nextEvent(client, 'message');

      void started.server.send({ data: envelope }, handleOf(started.server));

      const [{ data }] = (await message) as [ITransportMessage];

      expect([[...new Uint8Array(data as ArrayBuffer)], client.isOpen()]).toEqual([
        [...envelope],
        true,
      ]);
      await client.disconnect();
    }

    expect(target.heard).toEqual([]);
  });

  test('catches a redirect followed all the same: its connect fails, and a send or a listen loses its connection', async () => {
    const exchanges: string[] = [];
    // a 302 turns a POST into a GET, a 307 keeps it a POST
    for (const [status, method] of [
      [302, 'GET'],
      [307, 'POST'],
    ] as const) {
      // a connect: what the target drew is never taken
      {
        await using target = await startTarget();
        await using redirecting = await startRedirecting({
          location: target.port,
          redirectOf: () => {
            return { status };
          },
        });
        const client = createHTTPTransportClient({ fetch: followingFetch });

        await expect(client.connect({ host, port: redirecting.port })).rejects.toThrow(
          new ConnectError('the server drew no connection: a redirect followed')
        );
        expect([client.isClosed(), target.heard]).toEqual([true, [method]]);
        exchanges.push(...target.heard);
      }

      // a send: the target's answer unheard, and the connection released at the origin
      {
        await using target = await startTarget();
        await using started = await startServer();
        await using redirecting = await startRedirecting({
          location: target.port,
          redirectOf: (request) => {
            return isExchange(request, 'POST') ? { status } : undefined;
          },
          upstream: started.port,
        });
        const client = createHTTPTransportClient({ fetch: followingFetch, isListening: false });
        const heard: unknown[] = [];

        client.on('message', ({ data }) => {
          heard.push(data);
        });
        await client.connect({ host, port: redirecting.port });

        const connectionHandle = started.connections[0];
        const closed = nextEvent(client, 'close');

        await expect(
          client.send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }) })
        ).resolves.toBeUndefined();
        expect(await closed).toEqual([false, false]);
        await expect
          .poll(() => {
            return redirecting.forwarded;
          })
          .toEqual(['POST', 'DELETE']);
        expect([heard, target.heard]).toEqual([[], [method]]);
        await expect
          .poll(() => {
            return started.closes;
          })
          .toEqual([[true, connectionHandle]]);
        expect([client.isClosed(), started.server.clients]).toEqual([true, []]);
        exchanges.push(...target.heard);
      }

      // a listen, a GET either way: the target's batch unheard, and the connection released at
      // the origin, where a 404 the target marked gone would have released nothing
      {
        await using target = await startTarget();
        await using started = await startServer();
        await using redirecting = await startRedirecting({
          location: target.port,
          redirectOf: (request) => {
            return isExchange(request, 'GET') ? { status } : undefined;
          },
          upstream: started.port,
        });
        const client = createHTTPTransportClient({ fetch: followingFetch });
        const heard: unknown[] = [];

        client.on('message', ({ data }) => {
          heard.push(data);
        });

        const closed = nextEvent(client, 'close');

        await client.connect({ host, port: redirecting.port });

        const connectionHandle = started.connections[0];
        expect(await closed).toEqual([false, false]);
        await expect
          .poll(() => {
            return redirecting.forwarded;
          })
          .toEqual(['POST', 'DELETE']);
        expect([heard, target.heard]).toEqual([[], ['GET']]);
        await expect
          .poll(() => {
            return started.closes;
          })
          .toEqual([[true, connectionHandle]]);
        expect([client.isClosed(), started.server.clients]).toEqual([true, []]);
        exchanges.push(...target.heard);
      }
    }
    expect(exchanges).toEqual(['GET', 'GET', 'GET', 'POST', 'POST', 'GET']);
    expect(
      exchanges.filter((method) => {
        return method === 'DELETE';
      })
    ).toHaveLength(0);
  });

  test("judges a redirect before its mark, and a status of 0, a page's opaque redirect, as one: its connect fails, a send is lost and a listen listened again", async () => {
    for (const [answer, message] of [
      [
        { headers: { [REFUSAL_HEADER]: 'busy' }, status: 307 },
        'the server drew no connection: 307',
      ],
      [{ status: 0 }, 'the server drew no connection: a redirect'],
    ] as const) {
      const fake = createFakeFetch();
      const connecting = createHTTPTransportClient({ fetch: fake.fetch }).connect({
        host,
        port: 80,
      });

      fake.calls[0]?.answer(answer);

      await expect(connecting).rejects.toThrow(new ConnectError(message));
      expect(fake.calls).toHaveLength(1);
    }

    // a send: resolved, its connection lost and released
    {
      const { client, fake } = await connectFake();
      const closed = nextEvent(client, 'close');
      const sending = client.send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }) });

      fake.calls[1]?.answer({ status: 0 });

      await expect(sending).resolves.toBeUndefined();
      expect(await closed).toEqual([false, false]);
      expect(fake.calls[2]?.init).toMatchObject({ keepalive: true, method: 'DELETE' });
    }

    // a listen: listened again at once, from where it was
    {
      const { callOf, client } = await connectListening();

      (await callOf(1))?.answer({ status: 0 });

      expect((await callOf(2))?.init).toMatchObject({
        headers: { [AFTER_HEADER]: '0' },
        method: 'GET',
      });
      expect(client.isOpen()).toBe(true);
      await client.disconnect({ isQuick: true });
    }
  });

  test('catches a fetch whose answer says it followed a redirect: its connect fails, nothing released, and a send or a listen loses its connection, released, nothing of the answer heard', async () => {
    const envelope = envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1 });

    // a connect: the connection that answer drew is none of its own
    {
      const fake = createFakeFetch();
      const client = createHTTPTransportClient({ fetch: fake.fetch });
      const connecting = client.connect({ host, port: 80 });

      fake.calls[0]?.answer({
        headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22), [LISTEN_HEADER]: '?1' },
        redirected: true,
        status: 201,
      });

      await expect(connecting).rejects.toThrow(
        new ConnectError('the server drew no connection: a redirect followed')
      );
      expect([client.isClosed(), fake.calls.length]).toEqual([true, 1]);
    }

    // a send: its answer unheard
    {
      const { client, fake } = await connectFake();
      const heard: unknown[] = [];

      client.on('message', ({ data }) => {
        heard.push(data);
      });

      const closed = nextEvent(client, 'close');
      const sending = client.send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }) });

      fake.calls[1]?.answer({
        body: envelope,
        headers: { 'content-type': BEAD_MEDIA_TYPE },
        redirected: true,
        status: 200,
      });

      await expect(sending).resolves.toBeUndefined();
      expect(await closed).toEqual([false, false]);
      expect([heard, fake.calls[2]?.init]).toMatchObject([
        [],
        { keepalive: true, method: 'DELETE' },
      ]);
    }

    // a listen: its batch unheard, and never listened again
    {
      const { callOf, client, fake, heard } = await connectListening();
      const closed = nextEvent(client, 'close');

      (await callOf(1))?.answer({ ...batch(1, envelope), redirected: true });

      expect(await closed).toEqual([false, false]);
      expect([
        heard,
        fake.calls.slice(2).map(({ init }) => {
          return init.method;
        }),
      ]).toEqual([[], ['DELETE']]);
    }
  });
});

test.describe('createHTTPTransportClient, by a name', () => {
  test.afterAll(async () => {
    await tcpSocketsClosed();
  });

  test('connects by a name to a server that listens on one loopback family alone, whichever it is', async () => {
    for (const address of await reachedByLocalhost()) {
      const server = createHTTPTransportServer({
        createServer: (listener) => {
          return createServer(listener);
        },
      });
      await using held = await startedAloneOn(server, address);
      const { port } = held;
      const client = createHTTPTransportClient({ isListening: false });

      try {
        const began = performance.now();

        await client.connect({ host: 'localhost', port });

        // the families raced, as RFC 8305 asks: no wait on the one that is refused
        expect([address, client.isOpen(), performance.now() - began < 1_500]).toEqual([
          address,
          true,
          true,
        ]);
        await client.disconnect();
      } finally {
        await server.stop();
      }
    }
  });
});

// spec 15.39: a client's TLS, against a front over the spec's test PKI that pipes to a plain server
test.describe('createHTTPTransportClient, a client certificate', () => {
  const TLS = Object.freeze({
    authorities: PKI.root,
    certificate: PKI.clientChain,
    key: PKI.clientKey,
  });

  /** Connects `client` to `port`, sends an envelope each way, and disconnects. */
  const exchangeOver = async (
    client: HTTPTransportClient,
    { port, secured, server }: { port: number; secured: boolean; server: HTTPTransportServer }
  ) => {
    const heard = nextEvent(client, 'message');

    await client.connect({ host, port, secured });
    await client.send({ data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }) });
    await server.send(
      { data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1, extra: 2 }) },
      handleOf(server)
    );

    const [{ data }] = (await heard) as [ITransportMessage];

    expect([...new Uint8Array(data as ArrayBuffer)]).toEqual([
      ...envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1, extra: 2 }),
    ]);
    await client.disconnect();
  };

  /** What a connect through `port` under TLS rejected with. */
  const refusedOf = async (client: HTTPTransportClient, port: number) => {
    return client.connect({ host, port, secured: true }).then(
      () => {
        return 'connected';
      },
      (reason: unknown) => {
        return reason;
      }
    );
  };

  test.afterAll(async () => {
    await tcpSocketsClosed();
  });

  // spec 15.39
  test('connects presenting a client certificate under an intermediate to a server that requires one, trusting the server by the authorities it is given, over TLS 1.2 and TLS 1.3', async () => {
    await using started = await startServer();

    for (const maxVersion of TLS_VERSIONS) {
      await using front = await createTlsFront(started.port, {
        maxVersion,
        requiresCertificate: true,
      });
      await using client = createHTTPTransportClient({ isListening: false, tls: TLS });

      await exchangeOver(client, { port: front.port, secured: true, server: started.server });
      expect(client.isSecure).toBe(true);
    }
  });

  // spec 15.39
  test('fails its connect presenting a client certificate its server does not trust, or none, over TLS 1.2 and TLS 1.3', async () => {
    await using started = await startServer();

    for (const maxVersion of TLS_VERSIONS) {
      await using front = await createTlsFront(started.port, {
        maxVersion,
        requiresCertificate: true,
      });

      for (const tls of [
        { ...TLS, certificate: PKI.strangerClient, key: PKI.strangerClientKey },
        { authorities: PKI.root },
      ]) {
        await using client = createHTTPTransportClient({ isListening: false, tls });

        expect(await refusedOf(client, front.port)).toBeInstanceOf(ConnectError);
        expect(client.isClosed()).toBe(true);
      }
    }
  });

  // spec 15.39
  test('fails its connect to a server under no authority it trusts, given or of its platform', async () => {
    await using started = await startServer();

    for (const [serves, tls] of [
      ['stranger', TLS],
      ['server', { certificate: PKI.clientChain, key: PKI.clientKey }],
    ] as const) {
      await using front = await createTlsFront(started.port, { serves });
      await using client = createHTTPTransportClient({ isListening: false, tls });

      expect(await refusedOf(client, front.port)).toBeInstanceOf(ConnectError);
    }
  });

  // spec 15.39
  test('connects to a server by a host its certificate names, and fails its connect by one it does not', async () => {
    await using started = await startServer();

    for (const maxVersion of TLS_VERSIONS) {
      // * each leaf names one host alone, which takes it, and the other host of the same front
      // refuses it
      for (const [serves, named, other] of [
        ['named', 'localhost', '127.0.0.1'],
        ['addressed', '127.0.0.1', 'localhost'],
      ] as const) {
        await using front = await createTlsFront(started.port, { maxVersion, serves });
        await using taken = createHTTPTransportClient({
          isListening: false,
          tls: { authorities: PKI.root },
        });

        await taken.connect({ host: named, port: front.port, secured: true });
        expect(taken.isSecure).toBe(true);
        await taken.disconnect();

        await using refused = createHTTPTransportClient({
          isListening: false,
          tls: { authorities: PKI.root },
        });
        const outcome = await refused
          .connect({ host: other, port: front.port, secured: true })
          .then(
            () => {
              return 'connected';
            },
            (reason: unknown) => {
              return reason;
            }
          );

        expect(outcome).toBeInstanceOf(ConnectError);
        expect(refused.isClosed()).toBe(true);
      }
    }
  });

  // spec 15.39
  test('connects in the clear with tls given, which a secured connect alone uses', async () => {
    await using started = await startServer();
    await using client = createHTTPTransportClient({ isListening: false, tls: TLS });

    await exchangeOver(client, { port: started.port, secured: false, server: started.server });
  });

  // spec 15.39
  test('refuses tls beside what it is given that keeps a TLS of its own', () => {
    expect(() => {
      return createHTTPTransportClient({ fetch: globalThis.fetch as FetchLike, tls: TLS });
    }).toThrow(new ProgrammerError('tls is refused beside a fetch, which keeps a TLS of its own'));

    // a tls of no member is none, and stands beside it
    expect(() => {
      return createHTTPTransportClient({ fetch: globalThis.fetch as FetchLike, tls: {} });
    }).not.toThrow();
  });

  test('closes its agent as it is dropped, its DELETE sent, and draws another at its next connect', async () => {
    await using started = await startServer();
    await using front = await createTlsFront(started.port, { requiresCertificate: true });
    await using client = createHTTPTransportClient({ isListening: false, tls: TLS });

    await client.connect({ host, port: front.port, secured: true });
    // * dropped while open: its DELETE goes through the agent before the agent closes
    (client as ITransportClientInternal<object, never>)[dispose]();
    await expect
      .poll(() => {
        return started.closes.length;
      })
      .toBe(1);
    await exchangeOver(client, { port: front.port, secured: true, server: started.server });
  });

  test('refuses tls where undici does not resolve, naming the package', () => {
    const { getBuiltinModule } = process;

    // * a Node whose module resolution finds no undici
    process.getBuiltinModule = (id: string) => {
      return id === 'node:module'
        ? {
            createRequire: () => {
              return {
                resolve: () => {
                  throw new Error('Cannot find module undici');
                },
              };
            },
          }
        : getBuiltinModule(id);
    };

    try {
      expect(() => {
        return createHTTPTransportClient({ tls: TLS });
      }).toThrow(
        new ProgrammerError("tls over HTTP in Node takes undici's fetch: add the package undici")
      );
    } finally {
      process.getBuiltinModule = getBuiltinModule;
    }
  });
});

// spec 13.4.2: a client connects a host it judges on the loopback to the loopback itself
test.describe('createHTTPTransportClient, on the loopback', () => {
  /** A server on 127.0.0.1 that draws a connection on a POST, answers an exchange on it with 204, and notes each. */
  const startDrawing = () => {
    return startHeard((request) => {
      return request.headers[CONNECTION_TOKEN_HEADER] === undefined
        ? { headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) }, status: 201 }
        : { status: 204 };
    });
  };

  /** Connects a client of the default fetch to `target`, sends one envelope with a credential, and disconnects. */
  const exchangeWith = async (target: { host: string; port: number }) => {
    await using client = createHTTPTransportClient({ isListening: false });

    await client.connect(target);
    await client.send({
      credential: BEARER,
      data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }),
    });
    await client.disconnect({ isQuick: true });
  };

  test.afterAll(async () => {
    await tcpSocketsClosed();
  });

  test("reaches a localhost name on the loopback whatever the platform's resolver answers", async () => {
    await using server = await startDrawing();
    using resolver = replaceResolver();

    await exchangeWith({ host: PROBE, port: server.port });

    expect(resolver.asked).toEqual([]);
    expect(
      server.heard.slice(0, 2).map(({ authorization, host: named, line }) => {
        return [line.split(' ')[0], named, authorization];
      })
    ).toEqual([
      ['POST', `${PROBE}:${String(server.port)}`, undefined],
      ['POST', `${PROBE}:${String(server.port)}`, BEARER],
    ]);
  });

  // spec 13.4; the WHATWG URL Standard, host parsing
  test('connects a host written 127.0.0.1. or 127.1 to the loopback, asking no resolver, and names it 127.0.0.1', async () => {
    await using server = await startDrawing();
    using resolver = watchResolver();

    for (const written of ['127.0.0.1.', '127.1']) {
      await exchangeWith({ host: written, port: server.port });
    }

    expect(resolver.asked).toEqual([]);
    expect(
      new Set(
        server.heard.map(({ host: named }) => {
          return named;
        })
      )
    ).toEqual(new Set([`127.0.0.1:${String(server.port)}`]));
  });

  // spec 13.4, 15.15
  test('refuses each connect target refusal of the vectors before anything moves, its state, its security and its target as they were', async () => {
    const asked: string[] = [];
    const spied: FetchLike = (url, init) => {
      asked.push(url);

      return (globalThis.fetch as FetchLike)(url, init);
    };

    for (const entry of CONNECT_TARGET_REFUSALS) {
      await using client = createHTTPTransportClient({ fetch: spied, isListening: false });
      const refused = (await settledOf(() => {
        return client.connect({ host: entry.host, port: entry.port });
      })) as Error;

      // * read once the refusal settled: a connect that moved hands its URL on before it does
      expect(
        [
          refused.constructor,
          refused.message,
          refused.cause,
          client.isUninitialized(),
          client.isSecure,
          asked,
        ],
        entry.name
      ).toEqual([...connectRefusalOf(entry), undefined, true, false, []]);
      await expect(client.reconnect(), entry.name).rejects.toThrow(
        'the transport client was never connected'
      );
    }
  });

  // spec 13.4, 15.15
  test('refuses a secured connect to a host no TLS server name holds before anything moves, as -a.localhost', async () => {
    const asked: string[] = [];
    const spied: FetchLike = (url, init) => {
      asked.push(url);

      return (globalThis.fetch as FetchLike)(url, init);
    };
    await using client = createHTTPTransportClient({ fetch: spied, isListening: false });
    const refused = (await settledOf(() => {
      return client.connect({ host: '-a.localhost', port: 8_443, secured: true });
    })) as Error;

    // * read once the refusal settled: the host is judged before a dial or a state moves
    expect([
      refused.constructor,
      refused.message,
      refused.cause,
      client.isUninitialized(),
      client.isSecure,
      asked,
    ]).toEqual([ConnectError, NO_HOST, undefined, true, false, []]);
  });

  // spec 15.15
  test('refuses a connect whose signal has already ended before anything moves, its state, its security and its target as they were', async () => {
    const fake = createFakeFetch();
    await using client = createHTTPTransportClient({ fetch: fake.fetch, isListening: false });
    const signal = AbortSignal.abort();

    expect(client.isSecure).toBe(false);
    await expect(client.connect({ host: '127.0.0.1', port: 8_080, signal })).rejects.toBeInstanceOf(
      CancelError
    );
    await expect(client.reconnect({ signal })).rejects.toThrow(
      new ProgrammerError('the transport client was never connected')
    );
    expect([client.isUninitialized(), client.isSecure, fake.calls]).toEqual([true, false, []]);
  });

  // spec 15.15
  test("refuses what a connect is given in 15.15's order, the first that fails", async () => {
    const asked: string[] = [];
    const spied: FetchLike = (url, init) => {
      asked.push(url);

      return (globalThis.fetch as FetchLike)(url, init);
    };

    for (const [given, refusal] of [
      // its timeout before its port
      [
        { host: 'localhost', port: 65_536, timeout: 0 },
        "a connect's timeout is a number of milliseconds from 1 to 2147483647, or Infinity for never, not 0",
      ],
      // its port before its host
      [
        { host: 'x y', port: 65_536 },
        "a connect's port is a whole number from 1 to 65535, not 65536",
      ],
      // its host before its path
      [{ host: 'x y', pathname: 'bead%00path', port: 8_080 }, NO_HOST],
    ] as const) {
      await using client = createHTTPTransportClient({ fetch: spied, isListening: false });
      const refused = (await settledOf(() => {
        return client.connect(given);
      })) as Error;

      expect([refused.message, client.isUninitialized()]).toEqual([refusal, true]);
    }

    expect(asked).toEqual([]);
  });

  // spec 13.4, 15.40
  test('refuses a pathname whose path holds %00 at its connect, after its host and before anything moves', async () => {
    await using heard = await startHeard();
    const asked: string[] = [];
    const spied: FetchLike = (url, init) => {
      asked.push(url);

      return (globalThis.fetch as FetchLike)(url, init);
    };

    for (const [named, pathname, message] of [
      [
        host,
        'bead\u0000path',
        'the pathname "bead\\u0000path" writes a path that holds %00, which no Bead server takes',
      ],
      [
        host,
        'bead%00path',
        'the pathname "bead%00path" writes a path that holds %00, which no Bead server takes',
      ],
      ['foo.123', 'bead%00path', NO_HOST],
    ] as const) {
      await using client = createHTTPTransportClient({ fetch: spied, isListening: false });
      const refused = await settledOf(() => {
        return client.connect({ host: named, pathname, port: heard.port });
      });

      // * the loopback it names is secure, yet the refusal leaves the client as it was
      expect([
        refused instanceof ConnectError,
        (refused as Error).message,
        client.isUninitialized(),
        client.isSecure,
      ]).toEqual([true, message, true, false]);
    }

    expect([asked, heard.heard]).toEqual([[], []]);
  });

  // spec 13.4.2; RFC 7301
  test("shows Node's native fetch HTTP version against a TLS server that offers both", async () => {
    const expectedVersion = new Map([
      ['7', '1.1'],
      ['8', '2.0'],
    ]).get(process.versions['undici']?.split('.')[0] ?? '');
    expect(expectedVersion, 'the bundled undici major has a measured expectation').toBeDefined();
    const roots = getCACertificates('default');
    const versions: string[] = [];
    const sockets = new Set<Socket>();
    const server = createSecureServer(
      { allowHTTP1: true, cert: PKI.server, key: PKI.serverKey },
      (request, response) => {
        versions.push(`${request.method} ${request.httpVersion}`);
        request.resume();
        response.writeHead(request.method === 'POST' ? 201 : 204, {
          [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22),
        });
        response.end();
      }
    ) as HTTP2TestServer;

    server.on('connection', (socket) => {
      sockets.add(socket);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    setDefaultCACertificates([...roots, PKI.root]);
    try {
      await using client = createHTTPTransportClient({
        isListening: false,
        fetch: globalThis.fetch as FetchLike,
      });
      await client.connect({
        host: '127.0.0.1',
        port: (server.address() as AddressInfo).port,
        secured: true,
      });
      await client.disconnect();
      expect(versions).toEqual([`POST ${expectedVersion}`, `DELETE ${expectedVersion}`]);
    } finally {
      setDefaultCACertificates(roots);
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });

  test('negotiates the HTTP version with a localhost name that it negotiates with 127.0.0.1', async () => {
    // * a server that offers h2 and http/1.1 by ALPN, its certificate naming both
    const versions: string[] = [];
    const server = createSecureServer(
      { allowHTTP1: true, cert: PKI.server, key: PKI.serverKey },
      (request, response) => {
        const isConnect = request.headers[CONNECTION_TOKEN_HEADER] === undefined;

        versions.push(`${request.method} ${request.httpVersion}`);
        request.resume();
        response.writeHead(
          isConnect && request.method === 'POST' ? 201 : 204,
          isConnect ? { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) } : {}
        );
        response.end();
      }
    );

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');

    try {
      for (const named of ['127.0.0.1', 'localhost']) {
        await using client = createHTTPTransportClient({
          isListening: false,
          tls: { authorities: PKI.root },
        });

        await client.connect({
          host: named,
          port: (server.address() as AddressInfo).port,
          secured: true,
        });
        await client.disconnect({ isQuick: true });
      }

      expect(versions.slice(0, 1)).toEqual(['POST 2.0']);
      expect(new Set(versions)).toEqual(new Set(['POST 2.0', 'DELETE 2.0']));
    } finally {
      server.close();
    }
  });

  // spec 15.40; RFC 9113 §8.3.1
  test('sends the path its pathname writes over HTTP/2, in its POST and its DELETE', async () => {
    const asked: string[] = [];
    const server = createSecureServer(
      { cert: PKI.server, key: PKI.serverKey },
      (request, response) => {
        const isConnect = request.headers[CONNECTION_TOKEN_HEADER] === undefined;

        asked.push(`${request.method} ${request.httpVersion} ${request.url}`);
        request.resume();
        response.writeHead(
          isConnect ? 201 : 204,
          isConnect ? { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) } : {}
        );
        response.end();
      }
    );

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');

    try {
      for (const [pathname, path] of PATHS_WRITTEN) {
        const client = createHTTPTransportClient({
          isListening: false,
          tls: { authorities: PKI.root },
        });

        asked.length = 0;
        await client.connect({
          host,
          pathname,
          port: (server.address() as AddressInfo).port,
          secured: true,
        });
        await client[Symbol.asyncDispose]();
        expect(asked, JSON.stringify(pathname)).toEqual([`POST 2.0 ${path}`, `DELETE 2.0 ${path}`]);
      }
    } finally {
      server.close();
    }
  });

  test("sends nothing through the platform's proxy to a host on the loopback", async () => {
    await using server = await startDrawing();
    await using proxy = await startPlatformProxy();

    for (const named of [PROBE, host]) {
      await exchangeWith({ host: named, port: server.port });
    }

    // * the proxy stands for every request of the platform's, one off the machine among them, in the
    // clear so that it reads its line
    // nosemgrep: typescript.react.security.react-insecure-request.react-insecure-request
    expect((await fetch('http://bead.invalid/')).status).toBe(502);
    expect(proxy.received).toEqual(['GET http://bead.invalid/ HTTP/1.1']);
    expect(
      server.heard.filter(({ authorization }) => {
        return authorization === BEARER;
      }).length
    ).toBe(2);
  });

  test('says that a localhost name it could not connect went to the loopback, no resolver asked', async () => {
    await using closed = await closedPort();
    using resolver = replaceResolver();
    await using client = createHTTPTransportClient({ isListening: false });
    const refused = await settledOf(() => {
      return client.connect({ host: PROBE, port: closed.port });
    });

    expect(refused).toBeInstanceOf(ConnectError);
    // * its cause, said once, then where it went
    expect((refused as ConnectError).message.replace(/ECONNREFUSED [^;]+;/u, 'ECONNREFUSED;')).toBe(
      `fetch failed: connect ECONNREFUSED; ${PROBE} names the loopback: connected to 127.0.0.1 and ::1, no resolver asked`
    );
    expect(resolver.asked).toEqual([]);
  });

  // spec 13.4; UTS #46, whose first step maps an ASCII letter to its lower case
  test('judges, dials, names and hands on the host it read: XN--LS8H.LOCALHOST as xn--ls8h.localhost on the loopback', async () => {
    const written = 'XN--LS8H.LOCALHOST';
    const read = 'xn--ls8h.localhost';
    await using server = await startDrawing();
    await using closed = await closedPort();
    using resolver = replaceResolver();

    // * judged on the loopback, and dialed there by its localhost name, asking no resolver
    await using client = createHTTPTransportClient({ isListening: false });

    await client.connect({ host: written, port: server.port });
    await client.send({
      credential: BEARER,
      data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }),
    });
    const opened = [client.isSecure, client.socket];
    await client.disconnect({ isQuick: true });

    // * handed on as it was read, to a fetch given, its credential beside it
    const fake = createFakeFetch(() => {
      return fake.calls.length === 1
        ? responseOf({ headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) }, status: 201 })
        : responseOf({ isBodiless: true, status: 204 });
    });
    await using given = createHTTPTransportClient({ fetch: fake.fetch, isListening: false });

    await given.connect({ host: written, port: 8_080 });
    await given.send({
      credential: BEARER,
      data: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }),
    });

    // * named as it was read where every attempt failed
    await using failing = createHTTPTransportClient({ isListening: false });
    const refused = (await settledOf(() => {
      return failing.connect({ host: written, port: closed.port });
    })) as Error;

    expect([
      opened,
      server.heard.slice(0, 2).map(({ authorization, host: named }) => {
        return [named, authorization];
      }),
      resolver.asked,
      fake.calls.slice(0, 2).map(({ init, url }) => {
        return [url, init.headers['authorization']];
      }),
      given.isSecure,
      refused.message.includes(
        `${read} names the loopback: connected to 127.0.0.1 and ::1, no resolver asked`
      ),
    ]).toEqual([
      [true, { url: `http://${read}:${String(server.port)}/bead` }],
      [
        [`${read}:${String(server.port)}`, undefined],
        [`${read}:${String(server.port)}`, BEARER],
      ],
      [],
      [
        [`http://${read}:8080/bead`, undefined],
        [`http://${read}:8080/bead`, BEARER],
      ],
      true,
      true,
    ]);
  });

  test("says nothing of the loopback once a localhost name's connect opened a socket", async () => {
    // * its socket closed unanswered
    await using dropping = await startDropping();
    using resolver = replaceResolver();
    await using client = createHTTPTransportClient({ isListening: false });
    const failed = await settledOf(() => {
      return client.connect({ host: PROBE, port: dropping.port });
    });

    expect(failed).toBeInstanceOf(ConnectError);
    expect((failed as ConnectError).message).not.toContain('no resolver asked');
    expect(resolver.asked).toEqual([]);
  });

  // spec 13.4.2, 15.39
  test('keeps a localhost name in its Host and its TLS server name while it connects the loopback', async () => {
    await using server = await startDrawing();
    await using front = await createTlsFront(server.port, { serves: 'named' });
    using resolver = replaceResolver();
    await using client = createHTTPTransportClient({
      isListening: false,
      tls: { authorities: PKI.root },
    });

    // * the front's certificate names localhost alone, which the handshake checked
    await client.connect({ host: 'localhost', port: front.port, secured: true });
    await client.disconnect({ isQuick: true });

    expect([resolver.asked, server.heard[0]?.host]).toEqual([
      [],
      `localhost:${String(front.port)}`,
    ]);
  });

  // spec 13.4, 15.39; RFC 6066 §3
  test('connects over TLS naming its host without its final dot', async () => {
    await using server = await startDrawing();
    // * `localhost.` is off the loopback, so a resolver is asked, which answers the loopback
    using resolver = replaceResolver('127.0.0.1');
    const tls = { authorities: PKI.root };

    // * the leaf names `localhost` alone, which the handshake checked
    {
      await using front = await createTlsFront(server.port, { serves: 'named' });
      await using client = createHTTPTransportClient({ isListening: false, tls });

      await client.connect({ host: 'localhost.', port: front.port, secured: true });
      await client.disconnect({ isQuick: true });

      expect([
        [...new Set(resolver.asked)],
        [...new Set(front.serverNames)],
        server.heard[0]?.host,
      ]).toEqual([['localhost.'], ['localhost'], `localhost.:${String(front.port)}`]);
    }

    // * a name the leaf does not hold refused on it, the front reading no request
    {
      await using front = await createTlsFront(server.port, { serves: 'named' });
      await using client = createHTTPTransportClient({ isListening: false, tls });
      const heard = server.heard.length;
      const refused = await settledOf(() => {
        return client.connect({ host: 'other.localhost.', port: front.port, secured: true });
      });

      await front.ended(1);
      expect([
        refused instanceof ConnectError,
        codesOf(refused).includes('ERR_TLS_CERT_ALTNAME_INVALID'),
        [...new Set(front.serverNames)],
        server.heard.length,
      ]).toEqual([true, true, ['other.localhost'], heard]);
    }

    // * over HTTP/2, which undici's agent asks of a server that offers it, its :authority keeps the
    // dot as its Host does
    const serverNames: string[] = [];
    const heard: string[] = [];
    const sockets = new Set<Socket>();
    const h2 = createSecureServer(
      {
        allowHTTP1: true,
        cert: PKI.namedServer,
        key: PKI.namedServerKey,
        SNICallback: (serverName, done) => {
          serverNames.push(serverName);
          done(null, undefined);
        },
      },
      (request, response) => {
        const isConnect = request.headers[CONNECTION_TOKEN_HEADER] === undefined;

        heard.push(`${request.method} ${request.httpVersion} ${request.authority}`);
        request.resume();
        response.writeHead(
          isConnect && request.method === 'POST' ? 201 : 204,
          isConnect ? { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) } : {}
        );
        response.end();
      }
    ) as HTTP2TestServer;

    h2.on('connection', (socket) => {
      sockets.add(socket);
    });
    h2.listen(0, '127.0.0.1');
    await once(h2, 'listening');

    try {
      const port = (h2.address() as AddressInfo).port;
      await using client = createHTTPTransportClient({ isListening: false, tls });

      await client.connect({ host: 'localhost.', port, secured: true });
      await client.disconnect({ isQuick: true });

      expect([[...new Set(serverNames)], heard[0]]).toEqual([
        ['localhost'],
        `POST 2.0 localhost.:${String(port)}`,
      ]);
    } finally {
      for (const socket of sockets) {
        socket.destroy();
      }

      await new Promise<void>((resolve) => {
        h2.close(() => {
          resolve();
        });
      });
    }
  });

  // spec 13.4; docs/support.md, Differences
  test("keeps a host's final dot in its TLS server name through Node's global dialer", async () => {
    await using server = await startDrawing();
    await using front = await createTlsFront(server.port, { serves: 'named' });
    using resolver = replaceResolver('127.0.0.1');
    // * no tls: a host off the machine through Node's global fetch, whose roots hold no test root,
    // so its handshake fails after its ClientHello came
    await using client = createHTTPTransportClient({ isListening: false });
    const refused = await settledOf(() => {
      return client.connect({ host: 'localhost.', port: front.port, secured: true });
    });

    await front.ended(1);
    expect([
      refused instanceof ConnectError,
      [...new Set(resolver.asked)],
      [...new Set(front.serverNames)],
      front.piped,
      server.heard,
    ]).toEqual([true, ['localhost.'], ['localhost.'], 0, []]);
  });

  test("reaches a host on the loopback through undici's own dialer where undici resolves, and through Node's global one where it does not", async () => {
    await using server = await startDrawing();
    // * a resolver that answers the loopback, so that the global fetch connects all the same
    using resolver = replaceResolver('127.0.0.1');

    await exchangeWith({ host: PROBE, port: server.port });
    expect(resolver.asked).toEqual([]);

    {
      using _absent = withoutUndici();

      await exchangeWith({ host: PROBE, port: server.port });
    }

    // * asked by the global fetch, once for each connection it opened
    expect([...new Set(resolver.asked)]).toEqual([PROBE]);
    expect(
      server.heard.filter(({ authorization }) => {
        return authorization === BEARER;
      }).length
    ).toBe(2);
  });
});

test('refuses application TLS options in a browser before it chooses a fetch', () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'process');
  expect(descriptor).toBeDefined();
  Object.defineProperty(globalThis, 'process', { configurable: true, value: undefined });

  try {
    expect(() => {
      return createHTTPTransportClient({ tls: { authorities: PKI.root } });
    }).toThrow(new ProgrammerError('a page chooses no TLS client certificate, its browser does'));
  } finally {
    if (descriptor !== undefined) {
      Object.defineProperty(globalThis, 'process', descriptor);
    }
  }
});

// spec 15.15
test('tells reconnect once its client is reconnecting: a send, a disconnect, a connect and a second reconnect its listener asks are refused, and no close is told', async () => {
  await playReconnectTold(startPlayed);
});

test('a dispose made by a listener of reconnect leaves its client closed, the reconnection cancelled', async () => {
  await playReconnectDisposed(startPlayed);
});

test('closes what the last attempt of a reconnection opened as it was ended, and nothing its client opened since', async () => {
  await playReconnectionEnded(startPlayed);
});

test('fails a connect whose timeout its clock cannot arm, its client closed, its server never reached', async () => {
  await playUnarmedConnect(async (clock) => {
    const { counted, port, ...listener } = await startCounting();
    const client = createHTTPTransportClient({ clock });

    return {
      client,
      connect: (options) => {
        return client.connect({ ...options, host, port });
      },
      counts: {
        get drawn() {
          return counted.sockets;
        },
        ended: 0,
      },
      pass: twoSeconds,
      ...listener,
    };
  });
});

test('fails a connect by the first of its ends to come, cancelled, disposed or timed out', async () => {
  await playFirstEnd(startPlayed);
});

test('loses its connection when its clock arms none of its waits, what the clock refused told before its close', async () => {
  await Promise.all(
    (['pause', 'inactivity', 'busy'] as const).map(async (wait) => {
      const { clock, reason } = createRefusingClock();
      const fake = createFakeFetch();
      const isListening = wait !== 'busy';
      await using client = createHTTPTransportClient({
        clock,
        fetch: fake.fetch,
        isListening,
        pause: 50,
      });
      const told: unknown[][] = [];

      client.on('error', (error) => {
        told.push(['error', error.name, error.message, error.cause === reason]);
      });
      client.on('close', (...flags) => {
        told.push(['close', ...flags]);
      });

      // without end, so that its connect arms nothing
      const connecting = client.connect({ host, port: 8_080, timeout: Infinity });

      fake.calls[0]?.answer({
        headers: {
          [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22),
          ...(isListening ? { [LISTEN_HEADER]: '?1' } : {}),
        },
        status: 201,
      });
      await connecting;

      const sending = isListening
        ? undefined
        : client.send({ data: envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 1 }) });

      await expect
        .poll(() => {
          return fake.calls.length;
        })
        .toBe(2);

      if (wait === 'inactivity') {
        fake.calls[1]?.fail();
      } else {
        fake.calls[1]?.answer(
          wait === 'pause'
            ? { status: 204 }
            : { headers: { [REFUSAL_HEADER]: 'busy', 'retry-after': '1' }, status: 503 }
        );
      }

      // the send that waited settles, as any whose connection drops
      await sending;
      await expect
        .poll(() => {
          return told.length;
        })
        .toBe(2);
      await twoSeconds();
      expect([wait, told, client.isClosed()]).toEqual([
        wait,
        [
          ['error', 'ProgrammerError', reason.message, true],
          ['close', false, false],
        ],
        true,
      ]);
      expect(
        fake.calls.map(({ init }) => {
          return init.method;
        }),
        wait
      ).toEqual(['POST', isListening ? 'GET' : 'POST', 'DELETE']);
    })
  );
});

const crossing = () => {
  const answered = Promise.withResolvers<void>();
  const asked: string[] = [];
  const client = createHTTPTransportClient({
    // its DELETE answered as it is asked, its POST as the test says
    fetch: async (_url, { method }) => {
      asked.push(method);

      if (method === 'POST') {
        await answered.promise;
      }

      return responseOf({
        headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) },
        status: method === 'POST' ? 201 : 204,
      });
    },
    isListening: false,
  });

  return Promise.resolve({
    answer: () => {
      answered.resolve();
    },
    clean: ['POST', 'DELETE'],
    client,
    connect: (signal?: AbortSignal) => {
      return client.connect({ host, port: 8_080, signal });
    },
    heard: () => {
      return asked;
    },
  });
};

test('a dispose as its connect opens leaves no connection open behind it', async () => {
  await playCrossing(crossing);
});

test('fails a connect cancelled as it opens, its client closed, and never opens past its cancel', async () => {
  await playCancelledAsItOpens(crossing);
});

test('refuses a text message before it goes, its connection kept (spec 15.2)', async () => {
  await using started = await startServer();
  const { port, server } = started;
  await using client = createHTTPTransportClient();
  const heard: number[][] = [];

  server.on('message', ({ data }) => {
    heard.push([...new Uint8Array(data as ArrayBuffer)]);
  });

  // its state is judged first
  expect(await toldOf(client.send({ data: 'text' }))).toEqual([
    'ReadyStateError',
    'the transport client is uninitialized, not open',
  ]);
  await client.connect({ host, port });
  // the text ahead of its credential
  expect(await toldOf(client.send({ credential: ' padded', data: 'text' }))).toEqual([
    'ProgrammerError',
    'an HTTP exchange carries one envelope, as bytes',
  ]);

  const envelope = envelopeOf(ENVELOPE_KINDS.CANCEL, { callId: 1 });

  await client.send({ data: envelope });
  expect([heard, client.isOpen(), server.clients.length]).toEqual([[[...envelope]], true, 1]);
});

test("refuses a connect its supplied executor makes within a reconnection's attempt, the attempt going on", async () => {
  const fake = createFakeFetch(({ method }) => {
    return responseOf({
      headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) },
      status: method === 'POST' ? 201 : 204,
    });
  });
  const nested: Promise<unknown>[] = [];
  await using client: HTTPTransportClient = createHTTPTransportClient({
    fetch: (url, init) => {
      if (init.method === 'POST' && client.isReconnecting()) {
        nested.push(toldOf(client.connect({ host: '127.0.0.2', port: 8_081 })));
      }

      return fake.fetch(url, init);
    },
    isListening: false,
  });

  await client.connect({ host, port: 8_080 });
  await client.reconnect();
  expect(await Promise.all(nested)).toEqual([
    ['ProgrammerError', 'the transport client is already reconnecting'],
  ]);
  expect(client.isOpen()).toBe(true);
  expect(
    fake.calls.map(({ init, url }) => {
      return [init.method, new URL(url).host];
    })
  ).toEqual([
    ['POST', '127.0.0.1:8080'],
    ['DELETE', '127.0.0.1:8080'],
    ['POST', '127.0.0.1:8080'],
  ]);
});
