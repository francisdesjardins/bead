import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, test } from '@playwright/test';
import { WebSocket, WebSocketServer } from 'ws';
import { createHTTPClient, type HTTPClient } from '../http-client';
import { createWebSocketClient } from '../../websocket/websocket-client';
import { envelopeOf } from '../../router/__tests__/fixtures';
import { CredentialScheme, EnvelopeKind } from '../../envelope/constants';
import { AUTHENTICATE } from '../../envelope/authenticate';
import type { IProcedure } from '../../router/types';
import type {
  HTTPTransportServer,
  ITransportServerInternal,
  TransportServerConnectionHandle,
} from '../../transport/server-types';
import type { ITransportClientInternal } from '../../transport/client-types';
import { createFakeFetch } from './fake-fetch';
import { createTestClock, timersBy } from '../../transport/__tests__/fixtures';
import { BEAD_MEDIA_TYPE, CONNECTION_TOKEN_HEADER, REFUSAL_HEADER } from '../http-transport-client';
import { allClosed, IMPLEMENTATIONS, tcpSocketsClosed } from '../../transport/__tests__/fixtures';
import {
  CancelError,
  CONNECTION_INACTIVITY_TIMEOUT,
  createHTTPServer,
  FailureError,
  ProgrammerError,
  ProtocolCode,
  shareLegBSession,
  type HTTPServer,
  type IAccessRefusal,
} from '../http-server';
import { createWebSocketServer } from '../../websocket/websocket-server';
import { createHTTPTransportServer } from '../http-transport-server';
import { createWebSocketTransportServer } from '../../websocket/websocket-transport-server';
import { createClient } from '../../client';
import { createMemoryTransportClient } from '../../memory/memory-transport-client';
import { createMemoryTransportServer } from '../../memory/memory-transport-server';
import { createRouterServer } from '../../router/router-server';
import { createServiceManager } from '../../service/service-manager';
import type { ClientAddress } from '../../transport/types';
import { expectAtRest } from '../../__tests__/fixtures';

// helpers

const host = '127.0.0.1';

test('refuses an HTTP transport with a router envelope limit of 2^30 by its range', () => {
  // before its chunk and window are set from it (spec 15.11)
  expect(() => {
    return createHTTPServer({
      limits: { maximumEnvelopeBytes: 2 ** 30 },
      transport: { createServer },
    });
  }).toThrow('maximumEnvelopeBytes is a whole number from 64 to 1073741823, not 1073741824');
});

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const text = {
  decode: (bytes: Uint8Array) => {
    return decoder.decode(bytes);
  },
  encode: (value: string) => {
    return encoder.encode(value);
  },
};
const bytes = {
  decode: (payload: Uint8Array) => {
    return payload;
  },
  encode: (payload: Uint8Array) => {
    return payload;
  },
};

const procedureOf = (procedureId: number, procedureName: string): IProcedure => {
  return { procedureId, procedureName, serviceId: 1, serviceRevision: 1 };
};

const openSession = procedureOf(1, 'openSession');
const read = procedureOf(2, 'read');
const upload = procedureOf(3, 'upload');
const slow = procedureOf(4, 'slow');
const news = procedureOf(5, 'news');
const ping = procedureOf(6, 'ping');
const echo = procedureOf(7, 'echo');

const digestOf = (payload: Uint8Array) => {
  return createHash('sha256').update(payload).digest('hex');
};

/**
 * An HTTP server on a free port — a session opened by `openSession`, of `sessionInactivityTimeout`,
 * `read` behind it, `upload` answering its payload's digest, `slow` waiting on its signal, `news` a
 * subscription, its relay lending leg B's session to a requester in a session, as a hub's — and an
 * HTTP client connected to it. `await using` takes them apart.
 */
const connectHTTP = async ({
  isListening = true,
  server: given,
  sessionInactivityTimeout = Infinity,
}: {
  isListening?: boolean;
  server?: Partial<Parameters<typeof createHTTPServer>[0]>;
  sessionInactivityTimeout?: number;
} = {}) => {
  const server: HTTPServer = createHTTPServer({
    relay: { beforeRoute: shareLegBSession },
    transport: {
      createServer: (listener) => {
        return createServer(listener);
      },
    },
    ...given,
  });
  const { services, sessions } = server;
  const aborted: unknown[] = [];

  services.getRequestResolver(openSession, { serializer: text })((request, response) => {
    sessions.set({ ...sessions.create(request.connectionHandle), sessionInactivityTimeout });

    return response('opened');
  });
  services.getRequestResolver(read, { beforeRequest: server.requireSession, serializer: text })(
    async (request, response) => {
      // the later a call comes, the sooner it answers: the answers come out of order
      await sleep(Number(request.payload));

      return response(request.payload);
    }
  );
  services.getRequestResolver(upload, { beforeRequest: server.requireSession, serializer: bytes })(
    (request, response) => {
      return response(encoder.encode(digestOf(request.payload)));
    }
  );
  services.getRequestResolver(slow, { serializer: text })((request) => {
    return new Promise((resolve) => {
      request.signal.addEventListener(
        'abort',
        () => {
          aborted.push(request.signal.reason);
          resolve(undefined);
        },
        { once: true }
      );
    });
  });
  const newsChanges = services.getNotificationResolver(news, {
    serializer: { ...text, encodeNotification: text.encode },
  })((_request, response) => {
    response.registerNotification();

    return response('subscribed');
  });

  const { port } = await server.transport.start({ address: host, findOpenPort: true });
  const client: HTTPClient = createHTTPClient({ transport: { isListening } });

  await client.connect({ host, port });

  return {
    aborted,
    client,
    notify: (value: string) => {
      return newsChanges.notify(value);
    },
    port,
    server,
    // taken apart once each layer keeps nothing of the client gone
    [Symbol.asyncDispose]: async () => {
      await client[Symbol.asyncDispose]();
      await expectAtRest(server);
      await server[Symbol.asyncDispose]();
    },
  };
};

// definition

test.describe('an HTTP server and client', () => {
  test.afterAll(async () => {
    await tcpSocketsClosed();
  });

  test('an HTTP server given no option listens and answers', async () => {
    await using server = createHTTPServer();
    await using client = createHTTPClient();

    server.services.getRequestResolver(read, { serializer: text })((request, response) => {
      return response(`${request.payload} read`);
    });

    const { port } = await server.transport.start({ address: host, findOpenPort: true });

    await client.connect({ host, port });
    await expect(client.services.getRequest(read, { serializer: text })('0')).resolves.toBe(
      '0 read'
    );
  });

  test('open a session by a request, and answer within it, refusing before it', async () => {
    await using connected = await connectHTTP();
    const { client } = connected;
    const reading = client.services.getRequest(read, { serializer: text });

    await expect(reading('0')).rejects.toMatchObject({ code: ProtocolCode.SESSION_REQUIRED });
    await expect(client.services.getRequest(openSession, { serializer: text })('me')).resolves.toBe(
      'opened'
    );
    // the session announced on that answer, and kept by the connection drawn
    expect(client.router.sessionToken).toBeDefined();
    await expect(reading('0')).resolves.toBe('0');

    // each layer counts the one connection, the transport's own counts among them, and holds up
    const gauges = connected.server.gauges();

    expect([
      gauges.transport.counts['connections'],
      gauges.server.counts['connections'],
      gauges.sessions.counts['sessions'],
      connected.server.health().status,
    ]).toEqual([1, 1, 1, 'pass']);
  });

  test('answer calls in flight together, each by its own call id, whatever the order they end in', async () => {
    await using connected = await connectHTTP();
    const { client } = connected;

    await client.services.getRequest(openSession, { serializer: text })('me');

    const reading = client.services.getRequest(read, { serializer: text });

    const answered = await Promise.all(
      ['60', '30', '0'].map((wait) => {
        return reading(wait);
      })
    );

    expect(answered).toEqual(['60', '30', '0']);
  });

  test('upload 8 MiB in one exchange, and refuse on the client what one envelope cannot hold', async () => {
    await using connected = await connectHTTP();
    const { client } = connected;
    const payload = new Uint8Array(8 * 1_048_576).map((_, index) => {
      return index % 251;
    });
    const uploading = client.services.getRequest(upload, { serializer: bytes });

    await client.services.getRequest(openSession, { serializer: text })('me');

    expect(decoder.decode(await uploading(payload, { timeout: 30_000 }))).toBe(digestOf(payload));
    expect([
      client.router.limits.maximumTransfers,
      connected.server.router.limits.maximumTransfers,
    ]).toEqual([0, 0]);

    // no transfer over HTTP: past what one envelope holds, refused before anything goes
    const small = createHTTPClient({ limits: { maximumEnvelopeBytes: 1_024 } });

    try {
      await small.connect({ host, port: connected.port });
      await small.services.getRequest(openSession, { serializer: text })('me');
      await expect(
        small.services.getRequest(upload, { serializer: bytes })(new Uint8Array(2_000))
      ).rejects.toMatchObject({
        code: ProtocolCode.PAYLOAD_TOO_LARGE,
        detail: 'a payload of 2000 bytes goes as a transfer, which this side sends none of',
        origin: 'local',
      });
    } finally {
      await small[Symbol.asyncDispose]();
    }
  });

  test('cancel a call on its server when it times out on the client', async () => {
    await using connected = await connectHTTP();
    const { aborted, client } = connected;

    await expect(
      // long enough for the call to reach the server before its cancel, which goes on a request
      // of its own
      client.services.getRequest(slow, { serializer: text })('wait', { timeout: 500 })
    ).rejects.toMatchObject({ name: 'TimeoutError' });
    await expect
      .poll(() => {
        return aborted;
      })
      .toEqual([expect.any(CancelError)]);
  });

  test('refuse a subscription to a client that does not listen, which nothing brings back, and a command, which nothing carries', async () => {
    await using connected = await connectHTTP({ isListening: false });
    const { client, server } = connected;
    const refused = await client.services
      .getNotification(news, { serializer: { ...text, decodeNotification: text.decode } })(
        'subscribe',
        () => {}
      )
      .catch((reason: unknown) => {
        return reason;
      });

    expect(refused).toBeInstanceOf(FailureError);
    expect(refused).toMatchObject({ code: ProtocolCode.SUBSCRIPTION_UNSUPPORTED, side: 'server' });

    const connectionHandle = server.transport.clients[0]?.connectionHandle;

    await expect(
      server.services
        .getCommand(ping, { serializer: text })
        .to(connectionHandle ?? 'type=HTTP;ip=127.0.0.1;ordinal=1')('ping', { timeout: 1_000 })
    ).rejects.toThrow('this connection does not listen');
  });

  test('close a connection that opened no session within its timeout, 30 s by default', async () => {
    // a client that does not listen: one that does holds a listen, which is no silence
    await using connected = await connectHTTP({
      isListening: false,
      server: { connectionInactivityTimeout: 50 },
    });
    const { client } = connected;
    const closed = new Promise((resolve) => {
      client.transport.once('close', (...params) => {
        resolve(params);
      });
    });

    // the connection is gone: the next exchange learns it, and the client closes
    await expect
      .poll(() => {
        return connected.server.transport.clients;
      })
      .toEqual([]);
    await client.services
      .getRequest(read, { serializer: text })('0')
      .catch(() => {});

    expect(await closed).toEqual([false, false]);

    // by default, the timer a connection arms on a server built with no timeout, on the clock its
    // transport is given; nothing listens
    const clock = createTestClock();
    await using server = createHTTPServer({
      transport: {
        clock,
        createServer: (listener) => {
          return createServer(listener);
        },
      },
    });
    const { armed } = timersBy(clock, () => {
      (server.transport as HTTPTransportServer & ITransportServerInternal).emit(
        'connection',
        {
          request: { method: 'POST', remoteAddress: host, remotePort: 40_000, url: '/bead' },
          socket: { ordinal: 1 },
        },
        'type=HTTP;ip=127.0.0.1;ordinal=1'
      );
    });

    expect(
      armed.map(({ delay }) => {
        return delay;
      })
    ).toEqual([CONNECTION_INACTIVITY_TIMEOUT]);
    expect(CONNECTION_INACTIVITY_TIMEOUT).toBe(30_000);
  });

  test('end a session past its session timeout while its client holds a listen, which brings back the failure of its subscription, the connection staying', async () => {
    const clock = createTestClock();

    await using connected = await connectHTTP({
      server: {
        transport: {
          clock,
          createServer: (listener) => {
            return createServer(listener);
          },
        },
      },
      sessionInactivityTimeout: 1_000,
    });
    const { client, server } = connected;
    const dropped = Promise.withResolvers<unknown>();

    client.services.on('dropped', (procedure, failure) => {
      dropped.resolve([procedure.procedureName, failure?.code]);
    });
    await client.services.getRequest(openSession, { serializer: text })('me');
    await client.services.getNotification(news, {
      serializer: { ...text, decodeNotification: text.decode },
    })('subscribe', () => {});

    // the client holds a listen, which the server's clock, the test's, never ends by itself
    await expect
      .poll(() => {
        return server.transport.gauges().counts['listens'];
      })
      .toBe(1);
    clock.tick(1_000);

    await expect(dropped.promise).resolves.toEqual(['news', ProtocolCode.SESSION_REQUIRED]);
    expect([server.sessions.getAll(), server.transport.clients]).toEqual([[], [expect.anything()]]);
  });

  test("bring a client that listens what the server sends of its own: a subscription's notifications, a command, a call relayed to it", async () => {
    await using connected = await connectHTTP();
    const { client, server } = connected;
    const heard: string[] = [];
    const connectionHandle = server.transport.clients[0]
      ?.connectionHandle as TransportServerConnectionHandle;

    await using subscribed = await client.services.getNotification(news, {
      serializer: { ...text, decodeNotification: text.decode },
    })('subscribe', (notification) => {
      heard.push(notification);
    });

    expect(subscribed.unregister).toBeInstanceOf(Function);
    await connected.notify('first');
    await connected.notify('second');
    await expect
      .poll(() => {
        return heard;
      })
      .toEqual(['first', 'second']);

    // the server asks, and the client answers
    client.services.getCommandResolver(ping, { serializer: text })((request, response) => {
      return response(`${request.payload} pong`);
    });

    await expect(
      server.services.getCommand(ping, { serializer: text }).to(connectionHandle)('ping', {
        timeout: 5_000,
      })
    ).resolves.toBe('ping pong');

    // a call another client makes, relayed to this one
    const requester = createHTTPClient();

    client.services.getCommandResolver(echo, { serializer: text })((request, response) => {
      return response(request.payload.toUpperCase());
    });
    server.router.registerDestination({ connectionHandle }, { destinationId: 5 });

    try {
      await requester.connect({ host, port: connected.port });
      await requester.services.getRequest(openSession, { serializer: text })('me');
      await expect(
        requester.services.getRequest(echo, { serializer: text })('hi', { destinationId: 5 })
      ).resolves.toBe('HI');
    } finally {
      await requester[Symbol.asyncDispose]();
    }
  });

  test('relay a call from an HTTP requester to a target behind a WebSocket, once a session admits it', async () => {
    const target = createWebSocketServer({ transport: { WebSocketServer } });
    const { port: targetPort } = await target.transport.start({
      address: host,
      findOpenPort: true,
    });
    const [, TrackedWebSocket] = IMPLEMENTATIONS[1];
    const toTarget = createWebSocketClient({ transport: { WebSocket: TrackedWebSocket } });

    target.services.getRequestResolver(echo, { serializer: text })((request, response) => {
      return response(request.payload.toUpperCase());
    });
    await toTarget.connect({ host, port: targetPort });

    try {
      await using connected = await connectHTTP();
      const { client, server } = connected;
      const echoing = client.services.getRequest(echo, { serializer: text });

      server.router.registerDestination(toTarget.router, { destinationId: 7 });

      await expect(echoing('hi', { destinationId: 7 })).rejects.toMatchObject({
        code: ProtocolCode.SESSION_REQUIRED,
      });
      await client.services.getRequest(openSession, { serializer: text })('me');
      await expect(echoing('hi', { destinationId: 7 })).resolves.toBe('HI');
    } finally {
      await toTarget[Symbol.asyncDispose]();
      await target[Symbol.asyncDispose]();
      await allClosed();
    }
  });

  test("pass nothing on to a connection drawn over HTTP whose client does not listen, which takes no request of the server's", async () => {
    await using connected = await connectHTTP({ isListening: false });
    const { client, server } = connected;
    const connectionHandle = server.transport.clients[0]?.connectionHandle;

    if (connectionHandle !== undefined) {
      server.router.registerDestination({ connectionHandle }, { destinationId: 9 });
    }

    await client.services.getRequest(openSession, { serializer: text })('me');

    await expect(
      client.services.getRequest(echo, { serializer: text })('hi', { destinationId: 9 })
    ).rejects.toMatchObject({
      code: ProtocolCode.DESTINATION_UNREACHABLE,
      detail: 'destination 9 is unreachable: its connection carries no request',
    });
  });

  test('relay a call whose leg B goes over HTTP: refused there, nothing tried; lost there, it may have run', async () => {
    await using connected = await connectHTTP();
    const { client, server } = connected;
    const fake = createFakeFetch();
    const legB = createHTTPClient({ transport: { fetch: fake.fetch, isListening: false } });
    const connecting = legB.connect({ host, port: 1 });

    fake.calls[0]?.answer({ headers: { [CONNECTION_TOKEN_HEADER]: 'T'.repeat(22) }, status: 201 });
    await connecting;
    server.router.registerDestination(legB.router, { destinationId: 7 });
    await client.services.getRequest(openSession, { serializer: text })('me');

    const echoing = client.services.getRequest(echo, { serializer: text });
    const nextCall = async (count: number) => {
      await expect
        .poll(() => {
          return fake.calls.length;
        })
        .toBe(count);

      return fake.calls[count - 1];
    };

    const refused = echoing('hi', { destinationId: 7 });

    (await nextCall(2))?.answer({ headers: { [REFUSAL_HEADER]: 'busy' }, status: 429 });

    await expect(refused).rejects.toMatchObject({
      code: ProtocolCode.DESTINATION_UNREACHABLE,
      relays: 0,
    });

    const lost = echoing('hi', { destinationId: 7 });

    (await nextCall(3))?.fail();

    await expect(lost).rejects.toMatchObject({ code: ProtocolCode.DESTINATION_LOST, relays: 0 });
    (legB.transport as ITransportClientInternal<object, never>).removeAllListeners();
  });

  test('refuse a body past the envelope its router takes, 413, before the router reads any of it', async () => {
    await using connected = await connectHTTP({
      server: { limits: { maximumEnvelopeBytes: 1_024 } },
    });
    const url = `http://${host}:${String(connected.port)}/bead`;
    const drawn = await fetch(url, {
      headers: { 'content-type': BEAD_MEDIA_TYPE },
      method: 'POST',
    });
    const outcome = await fetch(url, {
      body: new Uint8Array(1_025),
      headers: {
        'content-type': BEAD_MEDIA_TYPE,
        [CONNECTION_TOKEN_HEADER]: drawn.headers.get(CONNECTION_TOKEN_HEADER) ?? '',
      },
      method: 'POST',
    }).then(
      (refused) => {
        return `${String(refused.status)} ${String(refused.headers.get(REFUSAL_HEADER))}`;
      },
      () => {
        return 'reset';
      }
    );

    // the socket closes behind a 413 on HTTP/1.1: its client may see it, or the reset
    expect(outcome).toMatch(/^(?:413 too-large|reset)$/u);

    // the connection drawn by hand, ended by hand
    await fetch(url, {
      headers: { [CONNECTION_TOKEN_HEADER]: drawn.headers.get(CONNECTION_TOKEN_HEADER) ?? '' },
      method: 'DELETE',
    });
  });

  test("give its transport maximumWaitingExchanges from its router's maximumAnsweringCalls, unless given", async () => {
    // its transport's default, given, is given
    for (const [transport, taken] of [
      [{}, 1],
      [{ maximumWaitingExchanges: 2 }, 2],
      [{ maximumWaitingExchanges: 64 }, 64],
    ] as const) {
      await using connected = await connectHTTP({
        server: {
          limits: { maximumAnsweringCalls: 1 },
          transport: {
            ...transport,
            createServer: (listener) => {
              return createServer(listener);
            },
          },
        },
      });
      const url = `http://${host}:${String(connected.port)}/bead`;
      const drawn = await fetch(url, {
        headers: { 'content-type': BEAD_MEDIA_TYPE },
        method: 'POST',
      });
      const token = drawn.headers.get(CONNECTION_TOKEN_HEADER) ?? '';
      const statuses: string[] = [];

      for (const callId of [1, 3]) {
        const answered = await fetch(url, {
          body: Buffer.from(
            envelopeOf({
              header: {
                callId,
                kind: EnvelopeKind.REQUEST,
                procedureId: slow.procedureId,
                serviceId: slow.serviceId,
              },
              kind: EnvelopeKind.REQUEST,
              payload: new Uint8Array(0),
            })
          ),
          headers: { 'content-type': BEAD_MEDIA_TYPE, [CONNECTION_TOKEN_HEADER]: token },
          method: 'POST',
        });

        statuses.push(`${String(answered.status)} ${String(answered.headers.get(REFUSAL_HEADER))}`);
      }

      // past the calls its router answers at once, its transport refuses 429 first
      expect(statuses, JSON.stringify(transport)).toEqual(
        taken === 1 ? ['200 null', '429 busy'] : ['200 null', '200 null']
      );

      // the connection drawn by hand, ended by hand, which ends its calls
      await fetch(url, { headers: { [CONNECTION_TOKEN_HEADER]: token }, method: 'DELETE' });
    }
  });

  // spec 15.12
  test('answers an exchange when twice its waiting exchanges pass 2³¹ − 1', async () => {
    // its transport takes maximumWaitingExchanges from its router's maximumAnsweringCalls
    await using connected = await connectHTTP({
      server: { limits: { maximumAnsweringCalls: 1_073_741_824 } },
    });

    await expect(
      connected.client.services.getRequest(openSession, { serializer: text })('me')
    ).resolves.toBe('opened');
  });

  test('build its router with the pacing its options give', async () => {
    await using server = createHTTPServer({
      pacing: { maximumQueuedNotifications: 3 },
      transport: {
        createServer: (listener) => {
          return createServer(listener);
        },
      },
    });

    expect(server.gauges().router.ceilings).toMatchObject({ largestQueuedNotifications: 3 });
  });

  test('refuse limits that ask for a transfer', () => {
    expect(() => {
      return createHTTPServer({
        limits: { maximumTransfers: 2 },
        transport: {
          createServer: (listener) => {
            return createServer(listener);
          },
        },
      });
    }).toThrow(ProgrammerError);
    expect(() => {
      return createHTTPClient({ limits: { maximumTransfers: 2 } });
    }).toThrow(ProgrammerError);
  });

  test('refuse an inactivity timeout of 0, which its default does not stand in for', () => {
    expect(() => {
      return createHTTPServer({
        connectionInactivityTimeout: 0,
        transport: {
          createServer: (listener) => {
            return createServer(listener);
          },
        },
      });
    }).toThrow(
      "a connection's inactivity timeout is a number of milliseconds from 1 to 2147483647, or Infinity for never, not 0"
    );
  });
});

test("tells over HTTP the address and port of the exchange refused, not its connect's", async () => {
  const server = createHTTPServer({
    transport: {
      createServer: (listener) => {
        return createServer(listener);
      },
      trustedProxies: [host],
    },
  });
  const told: IAccessRefusal[] = [];

  server.services.getRequestResolver(read, {
    beforeRequest: server.requireSession,
    serializer: text,
  })((request, response) => {
    return response(request.payload);
  });
  server.router.on('accessRefused', (refusal) => {
    told.push(refusal);
  });

  const { port } = await server.transport.start({ address: host, findOpenPort: true });
  // a request written raw on a socket of its own, from behind a proxy that names `forwarded`: its
  // answer's head, and the port it was sent from
  const exchange = async (head: string, body: Uint8Array) => {
    const socket = createConnection(port, host);
    let answer = '';

    socket.on('data', (chunk: Buffer) => {
      answer += chunk.toString('latin1');
    });
    await once(socket, 'connect');
    socket.write(head);
    socket.write(body);
    await expect
      .poll(() => {
        return answer.includes('\r\n\r\n');
      })
      .toBe(true);

    const { localPort } = socket;

    return { answer, localPort, socket };
  };
  const headOf = (forwarded: string, { fields, length }: { fields: string; length: number }) => {
    return (
      `POST /bead HTTP/1.1\r\nHost: ${host}\r\nContent-Type: ${BEAD_MEDIA_TYPE}\r\n` +
      `X-Forwarded-For: ${forwarded}\r\n${fields}Content-Length: ${String(length)}\r\n\r\n`
    );
  };

  try {
    const drawn = await exchange(headOf('192.0.2.1', { fields: '', length: 0 }), new Uint8Array(0));
    const token = new RegExp(`${CONNECTION_TOKEN_HEADER}: (.*)\r\n`, 'iu').exec(drawn.answer)?.[1];
    const request = Buffer.from(
      envelopeOf({
        header: {
          callId: 1,
          kind: EnvelopeKind.REQUEST,
          procedureId: read.procedureId,
          serviceId: read.serviceId,
        },
        kind: EnvelopeKind.REQUEST,
        payload: new Uint8Array(0),
      })
    );
    const refused = await exchange(
      headOf('198.51.100.7', {
        fields: `${CONNECTION_TOKEN_HEADER}: ${String(token)}\r\n`,
        length: request.length,
      }),
      request
    );

    await expect
      .poll(() => {
        return told.length;
      })
      .toBe(1);
    expect(told[0]).toMatchObject({
      address: '198.51.100.7',
      code: ProtocolCode.SESSION_REQUIRED,
      port: refused.localPort,
      reason: 'requireSession',
      stage: 'admission',
    });
    expect(told[0]?.port).not.toBe(drawn.localPort);

    for (const { socket } of [drawn, refused]) {
      socket.destroy();
    }
  } finally {
    await server[Symbol.asyncDispose]();
    await tcpSocketsClosed();
  }
});

test('gives the HTTP client address to its admission and resolver', async () => {
  await using connected = await connectHTTP();
  const { client, server } = connected;
  const address = { kind: 'ip', address: '127.0.0.1' };
  server.services.getRequestResolver(echo, {
    beforeRequest: (request) => {
      return (
        request.clientAddress?.kind === 'ip' && request.clientAddress.address === address.address
      );
    },
    serializer: text,
  })((request, response) => {
    return response(JSON.stringify(request.clientAddress));
  });

  const actual = await client.services.getRequest(echo, { serializer: text })('');

  expect(JSON.parse(actual)).toEqual(address);
});

const checkCredentialAddress = async (
  hook: 'session' | 'elsewhere' | 'bearer' | 'authenticate'
) => {
  const carried = hook === 'bearer' ? 'Bearer outside' : 'Interop outside';
  const forwarded = '203.0.113.9';
  await using http = createHTTPTransportServer({ trustedProxies: [host] });
  await using websocket = createWebSocketTransportServer({ WebSocketServer });
  await using memory = createMemoryTransportServer();
  await using httpClient = createHTTPClient({
    transport: {
      fetch: (url, init) => {
        return fetch(url, {
          body: init.body ?? null,
          headers: {
            ...init.headers,
            ...(init.body?.byteLength ? { 'x-forwarded-for': forwarded } : {}),
          },
          keepalive: init.keepalive ?? false,
          method: init.method,
          redirect: init.redirect,
          signal: init.signal ?? null,
        });
      },
    },
  });
  await using websocketClient = createWebSocketClient({ transport: { WebSocket } });
  await using memoryClient = createClient({ transport: createMemoryTransportClient() });
  const httpPort = (await http.start({ address: host, findOpenPort: true })).port;
  const webSocketPort = (await websocket.start({ address: host, findOpenPort: true })).port;

  await memory.start();

  for (const { address, client, connect, transport } of [
    {
      address: { address: forwarded, kind: 'ip' },
      client: httpClient,
      connect: () => {
        return httpClient.connect({ host, port: httpPort });
      },
      transport: http,
    },
    {
      address: { address: host, kind: 'ip' },
      client: websocketClient,
      connect: () => {
        return websocketClient.connect({
          host,
          port: webSocketPort,
          ...(hook === 'elsewhere' || hook === 'bearer' ? { credential: carried } : {}),
        });
      },
      transport: websocket,
    },
    {
      address: undefined,
      client: memoryClient,
      connect: () => {
        return memoryClient.connect({ server: memory });
      },
      transport: memory,
    },
  ]) {
    const seen: (ClientAddress | undefined)[] = [];
    using router = createRouterServer(transport, {
      credentials: {
        verify: (request) => {
          expect(request.carried).toBe(carried);
          seen.push(request.clientAddress);

          return undefined;
        },
        verifyAccessToken: (request) => {
          expect(request.token).toBe('outside');
          seen.push(request.clientAddress);

          return undefined;
        },
      },
      sessionOf: (request) => {
        seen.push(request.clientAddress);

        return undefined;
      },
    });
    createServiceManager(router).getRequestResolver(echo, { serializer: text })(
      (request, response) => {
        return response(request.payload);
      }
    );

    await connect();
    const request = client.services.getRequest(echo, { serializer: text });

    if (hook === 'session') {
      expect(await request('echo')).toBe('echo');
    } else if (hook === 'authenticate') {
      await expect(
        client.router.request(encoder.encode('Bearer outside'), {
          options: { timeout: 5_000 },
          procedure: AUTHENTICATE,
        })
      ).rejects.toMatchObject({ code: ProtocolCode.SESSION_REQUIRED });
    } else {
      await expect(
        request('echo', { credential: { carried, scheme: CredentialScheme.ELSEWHERE } })
      ).rejects.toMatchObject({ code: ProtocolCode.SESSION_REQUIRED });
    }

    expect(seen).toEqual([address]);
  }
};

test('gives the session provider the client address read for the call', async () => {
  await checkCredentialAddress('session');
});

test('gives the elsewhere verifier the client address read for the call', async () => {
  await checkCredentialAddress('elsewhere');
});

test('gives the access token verifier the client address read for the call', async () => {
  await checkCredentialAddress('bearer');
});

test('gives the authentication verifier the client address read for the call', async () => {
  await checkCredentialAddress('authenticate');
});
