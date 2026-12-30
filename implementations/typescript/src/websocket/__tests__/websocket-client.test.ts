import { expect, test } from '@playwright/test';
import type { IClient } from '../../client-types';
import { closedPort } from '../../net/__tests__/loopbacks-fixtures';
import type { WebSocket as WsWebSocket, WebSocketServer } from 'ws';
import { WebSocketServer as WsServer } from 'ws';
import { createWebSocketServer } from '../websocket-server';
import {
  nodeBufferOf,
  allClosed,
  createTestClock,
  host,
  IMPLEMENTATIONS,
  portOf,
  startServer,
  stopServer,
} from '../../transport/__tests__/fixtures';
import { createFakeWebSocket } from './fake-websocket';
import { CLOSE_TIMEOUT } from '../websocket-transport-client';
import { bytesOf, readEnvelope, writeEnvelope } from '../../envelope/envelope';
import { CredentialScheme } from '../../envelope/constants';
import { toSessionToken } from '../../envelope/identifiers';
import { ReadyState } from '../../transport/ready-state';
import { CancelError, ConnectError, ProgrammerError } from '../../transport/errors';
import type { Announcement, Envelope, IFailure, OutgoingEnvelope } from '../../router/types';
import {
  createWebSocketClient,
  DisconnectError,
  FailureError,
  FailureScope,
  ReadyStateError,
  SERVER_FAILURES,
  TimeoutError,
  type WebSocketClient,
} from '../websocket-client';

// helpers

interface IReceivedEnvelope {
  envelope: Envelope;
  socket: WsWebSocket;
}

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

const serializer = { ...text, decodeNotification: text.decode };
const serverSerializer = text;

const echo = { procedureId: 1, procedureName: 'echo', serviceId: 2, serviceRevision: 3 };

const TOKEN = toSessionToken(new Uint8Array(16).fill(9));

/** A `ws` server that reads envelopes as a server does: each one it receives waits for a test. */
const startEnvelopeServer = async () => {
  const server = await startServer();
  const received: IReceivedEnvelope[] = [];
  const readers: ((received: IReceivedEnvelope) => void)[] = [];

  server.on('connection', (socket) => {
    socket.on('message', (data) => {
      const envelope = readEnvelope(bytesOf(nodeBufferOf(data)), {
        failures: SERVER_FAILURES,
        maximumEnvelopeBytes: Number.MAX_SAFE_INTEGER,
      });

      if (envelope === undefined) {
        return;
      }

      const reader = readers.shift();

      if (reader === undefined) {
        received.push({ envelope, socket });
      } else {
        reader({ envelope, socket });
      }
    });
  });

  const nextEnvelope = (): Promise<IReceivedEnvelope> => {
    const next = received.shift();

    return next === undefined
      ? new Promise((resolve) => {
          readers.push(resolve);
        })
      : Promise.resolve(next);
  };

  const send = (socket: WsWebSocket, envelope: OutgoingEnvelope) => {
    socket.send(writeEnvelope(envelope));
  };

  return { nextEnvelope, received, send, server };
};

/** The answer to `request`, on its call id: a result, or a failure, announcing a session or not. */
const answerTo = (
  { envelope }: IReceivedEnvelope,
  {
    credential,
    failure,
    payload = new Uint8Array(0),
  }: { credential?: Announcement; failure?: IFailure; payload?: Uint8Array }
): OutgoingEnvelope => {
  const { callId } = envelope.header;
  const session = credential === undefined ? {} : { credential };

  return failure === undefined
    ? { header: { callId, kind: 0x11, ...session }, kind: 0x11, payload }
    : { failure, header: { callId, kind: 0x12, ...session }, kind: 0x12 };
};

// definition

test('each client is an IClient', () => {
  const facade = createWebSocketClient();
  const client: IClient = facade;

  expect(client.router).toBe(facade.router);
  expect(client.services).toBe(facade.services);
});

test('createWebSocketClient runs on the global WebSocket by default, not yet connected', () => {
  const client = createWebSocketClient();

  expect(client.transport.isUninitialized()).toBe(true);
  expect(client.router.transport).toBe(client.transport);
});

test('builds its router with the limits given', async () => {
  const client = createWebSocketClient({ limits: { maximumPayloadBytes: 8 } });

  await expect(
    client.services.getRequest(echo, { serializer })('much too long')
  ).rejects.toMatchObject({ detail: 'a payload is 8 bytes at most, not 13' });
});

test('takes a message of an envelope at most, more when the transport says so, and never less', async () => {
  const small = { chunkBytes: 128, maximumEnvelopeBytes: 256, windowBytes: 256 };

  for (const [limits, maximumMessageBytes, expected] of [
    [undefined, undefined, 16_778_240],
    [small, undefined, 256],
    [small, 1_024, 1_024],
  ] as const) {
    const given: unknown[] = [];
    const { FakeWebSocket, sockets } = createFakeWebSocket();
    const Recording = Object.assign(
      // oxlint-disable-next-line prefer-arrow-callback -- the transport calls it with `new`, which an arrow refuses
      function (
        _url: string,
        _protocols: unknown,
        options?: {
          closeTimeout?: number;
          maxFragments?: number;
          maxPayload?: number;
          perMessageDeflate?: false;
        }
      ) {
        given.push(options);

        return new (FakeWebSocket as unknown as new () => object)();
      },
      { CONNECTING: 0, OPEN: 1 }
    ) as unknown as typeof FakeWebSocket;
    const client = createWebSocketClient({
      limits,
      transport: { maximumMessageBytes, WebSocket: Recording },
    });
    const connecting = client.connect({ host, port: 8_080 });

    sockets.at(-1)?.fireOpen();
    await connecting;

    expect(given).toEqual([
      {
        closeTimeout: CLOSE_TIMEOUT,
        maxFragments: 16_384,
        maxPayload: expected,
        perMessageDeflate: false,
      },
    ]);
    await client[Symbol.asyncDispose]();
  }

  // a socket that cuts off what the router would take
  for (const [limits, maximumMessageBytes, minimum] of [
    [undefined, 256, 16_778_240],
    [small, 255, 256],
  ] as const) {
    expect(() => {
      return createWebSocketClient({ limits, transport: { maximumMessageBytes } });
    }).toThrow(
      new ProgrammerError(
        `maximumMessageBytes is a whole number from ${String(minimum)} to 1073741823, not ${String(maximumMessageBytes)}`
      )
    );
  }
});

for (const [label, TrackedWebSocket] of IMPLEMENTATIONS) {
  test.describe(`createWebSocketClient, on ${label}`, () => {
    let envelopes: Awaited<ReturnType<typeof startEnvelopeServer>>;
    let server: WebSocketServer;
    let client: WebSocketClient;

    test.beforeEach(async () => {
      envelopes = await startEnvelopeServer();
      server = envelopes.server;
      client = createWebSocketClient({ transport: { WebSocket: TrackedWebSocket } });
      await client.connect({ host, port: portOf(server) });
    });

    test.afterEach(async () => {
      await client[Symbol.asyncDispose]();
      await stopServer(server);
      await allClosed();
    });

    test("calls the server and reads its failures as the peer's", async () => {
      await using serving = createWebSocketServer({ transport: { WebSocketServer: WsServer } });
      const json = {
        encode: (value: unknown) => {
          return encoder.encode(JSON.stringify(value));
        },
        decode: (bytes: Uint8Array): unknown => {
          return JSON.parse(decoder.decode(bytes));
        },
      };
      const echoing = { serviceId: 1, procedureId: 2, procedureName: 'echo', serviceRevision: 1 };
      const failing = { ...echoing, procedureId: 8, procedureName: 'fail' };
      serving.services.getRequestResolver(echoing, { serializer: json })((request, response) => {
        return response(request.payload);
      });
      serving.services.getRequestResolver(failing, { serializer: json })((request, response) => {
        expect(request.payload).toBe(null);
        return response(null, {
          code: 7,
          detail: 'this procedure fails, on purpose',
        });
      });
      const { port } = await serving.transport.start({ address: host, findOpenPort: true });
      await using calling = createWebSocketClient({ transport: { WebSocket: TrackedWebSocket } });
      await calling.connect({ host, port });

      expect(await calling.services.getRequest(echoing, { serializer: json })({ a: 1 })).toEqual({
        a: 1,
      });
      const refused = calling.services.getRequest(failing, { serializer: json })(null);
      await expect(refused).rejects.toMatchObject({
        code: 7,
        detail: 'this procedure fails, on purpose',
        origin: 'peer',
        side: 'server',
        scope: FailureScope.APPLICATION,
        procedureAddress: { serviceId: 1, procedureId: 8 },
      });
    });

    test("answers the server's command over the socket", async () => {
      await using serving = createWebSocketServer({ transport: { WebSocketServer: WsServer } });
      const json = {
        encode: (value: unknown) => {
          return encoder.encode(JSON.stringify(value));
        },
        decode: (bytes: Uint8Array): unknown => {
          return JSON.parse(decoder.decode(bytes));
        },
      };
      const asking = { serviceId: 1, procedureId: 9, procedureName: 'ask', serviceRevision: 1 };
      const clock = { ...asking, procedureId: 10, procedureName: 'clock' };
      const command = serving.services.getCommand(clock, { serializer: json });
      serving.services.getRequestResolver(asking, { serializer: json })(
        async (request, response) => {
          expect(request.payload).toBe(null);
          const answer = await command.to(request.connectionHandle)(
            'What time is it where you are?',
            { timeout: 10_000 }
          );
          return response(answer);
        }
      );
      const { port } = await serving.transport.start({ address: host, findOpenPort: true });
      await using calling = createWebSocketClient({ transport: { WebSocket: TrackedWebSocket } });
      calling.services.getCommandResolver(clock, { serializer: json })((request, response) => {
        expect(request.payload).toBe('What time is it where you are?');
        return response('noon');
      });
      await calling.connect({ host, port });

      expect(await calling.services.getRequest(asking, { serializer: json })(null)).toBe('noon');
    });

    test("runs its router on its transport's clock, which times a request out", async () => {
      const clock = createTestClock();
      await using timed = createWebSocketClient({
        transport: { clock, WebSocket: TrackedWebSocket },
      });

      expect([timed.transport.clock, timed.router.clock]).toEqual([clock, clock]);
      await timed.connect({ host, port: portOf(server) });

      const calling = timed.services.getRequest(echo, { serializer })('wait', { timeout: 1_000 });
      const refused = expect(calling).rejects.toBeInstanceOf(TimeoutError);

      await envelopes.nextEnvelope();
      clock.tick(1_000);
      await refused;
    });

    test('cancels a call at the server when its token is cancelled', async () => {
      await using serving = createWebSocketServer({ transport: { WebSocketServer: WsServer } });
      const entered = Promise.withResolvers<void>();
      let cancelled = 0;

      serving.services.getRequestResolver(echo, { serializer: text })((request) => {
        entered.resolve();

        return new Promise((resolve) => {
          request.signal.addEventListener(
            'abort',
            () => {
              cancelled += 1;
              resolve(undefined);
            },
            { once: true }
          );
        });
      });
      const { port } = await serving.transport.start({ address: host, findOpenPort: true });
      await using callingClient = createWebSocketClient({
        transport: { WebSocket: TrackedWebSocket },
      });

      await callingClient.connect({ host, port });
      const controller = new AbortController();
      const calling = callingClient.services.getRequest(echo, { serializer })('wait', {
        signal: controller.signal,
      });
      const refused = expect(calling).rejects.toBeInstanceOf(CancelError);

      await entered.promise;
      controller.abort();
      await refused;
      await expect
        .poll(() => {
          return cancelled;
        })
        .toBe(1);
    });

    test('takes its layers apart in reverse, rejecting what waits as disposed, then closing', async () => {
      const errors: Error[] = [];
      const closes: boolean[][] = [];
      const calling = client.services.getRequest(echo, { serializer })('wait');
      const refused = expect(calling).rejects.toThrow('the router was disposed before the answer');

      client.router.on('error', (error) => {
        errors.push(error);
      });
      client.transport.on('close', (...flags) => {
        closes.push(flags);
      });
      await envelopes.nextEnvelope();
      await client[Symbol.asyncDispose]();
      await refused;
      expect(closes).toEqual([[true, false]]);
      expect(errors).toEqual([]);
    });

    test('rejects what waits once the server stops', async () => {
      const closes: boolean[][] = [];
      const calling = client.services.getRequest(echo, { serializer })('wait');
      const refused = expect(calling).rejects.toBeInstanceOf(DisconnectError);

      client.transport.on('close', (...flags) => {
        closes.push(flags);
      });
      await envelopes.nextEnvelope();
      for (const socket of server.clients) {
        socket.close(1001);
      }
      await stopServer(server);
      await refused;
      expect(closes).toEqual([[false, false]]);
    });

    test("refuses a connect while open and a message limit below its envelope's", async () => {
      await expect(client.connect({ host, port: portOf(server) })).rejects.toBeInstanceOf(
        ProgrammerError
      );
      expect(() => {
        return createWebSocketClient({ transport: { maximumMessageBytes: 64 } });
      }).toThrow(ProgrammerError);
    });

    test('connects, disconnects and reconnects through its transport, with the options given', async () => {
      const closes: boolean[][] = [];

      client.transport.on('close', (...flags) => {
        closes.push(flags);
      });
      await client.disconnect({ isClean: false });
      expect(closes).toEqual([[false, false]]);
      expect(client.transport.isClosed()).toBe(true);

      const controller = new AbortController();

      controller.abort();
      await expect(client.reconnect({ signal: controller.signal })).rejects.toBeInstanceOf(
        CancelError
      );
      expect(client.transport.isClosed()).toBe(true);
      await client.reconnect({ maximumAttempts: 1 });
      expect(client.transport.isOpen()).toBe(true);
      expect(client.router.transport).toBe(client.transport);

      const calling = client.services.getRequest(echo, { serializer })('a');
      const request = await envelopes.nextEnvelope();

      envelopes.send(request.socket, answerTo(request, { payload: text.encode('a') }));
      await expect(calling).resolves.toBe('a');
    });

    test('a dispose cancels a reconnection under way, and a token given still cancels it too', async () => {
      await using other = createWebSocketClient({ transport: { WebSocket: TrackedWebSocket } });

      await other.connect({ host, port: portOf(server) });
      await stopServer(server);

      await using refused = await closedPort();

      for (const subject of [client, other]) {
        await expect(
          subject.connect({ host: '127.0.0.1', port: refused.port })
        ).rejects.toBeInstanceOf(ConnectError);
      }

      const attempts: [number, number][] = [];
      const waiting = Promise.withResolvers<void>();
      const tap = (delay: number, attempt: number) => {
        attempts.push([delay, attempt]);
        if (attempts.length === 2) {
          waiting.resolve();
        }
      };

      const controller = new AbortController();
      const byDispose = expect(client.reconnect({ delay: 60_000, tap })).rejects.toBeInstanceOf(
        CancelError
      );
      const bySignal = expect(
        other.reconnect({ delay: 60_000, signal: controller.signal, tap })
      ).rejects.toBeInstanceOf(CancelError);

      await waiting.promise;
      expect(attempts).toEqual([
        [60_000, 1],
        [60_000, 1],
      ]);
      await client[Symbol.asyncDispose]();
      controller.abort();
      await byDispose;
      await bySignal;
      expect([client.transport.isClosed(), other.transport.isClosed()]).toEqual([true, true]);
    });

    test('rejects what waits as replaced once its transport reconnects', async () => {
      const calling = client.services.getRequest(echo, { serializer })('wait');
      const refused = expect(calling).rejects.toThrow(
        'the connection was replaced before the answer'
      );

      await envelopes.nextEnvelope();
      await client.reconnect();
      await refused;
      expect(client.transport.isOpen()).toBe(true);

      const following = client.services.getRequest(echo, { serializer })('a');
      const request = await envelopes.nextEnvelope();

      envelopes.send(request.socket, answerTo(request, { payload: text.encode('a') }));
      await expect(following).resolves.toBe('a');
    });

    test('sends a request as an envelope, resolves with its result, and learns the session', async () => {
      const answering = client.services.getRequest(echo, { serializer })('hello');
      const request = await envelopes.nextEnvelope();

      expect(request.envelope).toEqual({
        header: { callId: 1, kind: 0x10, procedureId: 1, serviceId: 2 },
        kind: 0x10,
        payload: text.encode('hello'),
      });

      envelopes.send(
        request.socket,
        answerTo(request, {
          credential: { scheme: CredentialScheme.OPAQUE, token: TOKEN },
          payload: text.encode('HELLO'),
        })
      );

      await expect(answering).resolves.toBe('HELLO');
      expect(client.router.sessionToken).toBe(TOKEN);
    });

    test("rejects with the failure the server answers, its procedure's own included", async () => {
      const answering = client.services.getRequest(echo, { serializer })('hello');
      const request = await envelopes.nextEnvelope();

      envelopes.send(
        request.socket,
        answerTo(request, {
          failure: { code: 21, detail: 'not ready', scope: FailureScope.APPLICATION },
        })
      );

      await expect(answering).rejects.toBeInstanceOf(FailureError);
      await expect(answering).rejects.toMatchObject({
        code: 21,
        detail: 'not ready',
        origin: 'peer',
        procedureAddress: { procedureId: 1, serviceId: 2 },
        side: 'server',
      });
      await expect(
        answering.catch((reason: unknown) => {
          return (reason as FailureError).isApplication(21);
        })
      ).resolves.toBe(true);
    });

    test('hears the notifications of its subscription, under the call id that opened it, one ahead of its result included', async () => {
      const heard: string[] = [];
      const notification = client.services.getNotification(echo, { serializer });
      const subscribing = notification('subscribe', (payload) => {
        heard.push(payload);
      });
      const request = await envelopes.nextEnvelope();
      const { callId } = request.envelope.header;

      // sent right before the result: the subscription is bound before the request went out
      envelopes.send(request.socket, {
        header: { callId, kind: 0x13 },
        kind: 0x13,
        payload: text.encode('first'),
      });
      envelopes.send(request.socket, answerTo(request, {}));
      await subscribing;
      envelopes.send(request.socket, {
        header: { callId, kind: 0x13 },
        kind: 0x13,
        payload: text.encode('news'),
      });

      await expect
        .poll(() => {
          return heard;
        })
        .toEqual(['first', 'news']);
    });

    test("answers the server's commands, on even call ids, with the resolver registered", async () => {
      client.services.getCommandResolver(echo, { serializer: serverSerializer })(
        (request, response) => {
          return response(request.payload.toUpperCase());
        }
      );

      const [socket] = server.clients;

      socket?.send(
        writeEnvelope({
          header: { callId: 78, kind: 0x10, procedureId: 1, serviceId: 2 },
          kind: 0x10,
          payload: text.encode('quiet'),
        })
      );

      const response = await envelopes.nextEnvelope();

      expect(response.envelope).toEqual({
        header: { callId: 78, kind: 0x11 },
        kind: 0x11,
        payload: text.encode('QUIET'),
      });
    });

    test('cancels a request whose timeout passes, and hears nothing of an answer too late', async () => {
      const errors: Error[] = [];

      client.router.on('error', (error) => {
        errors.push(error);
      });

      // a call id stays reserved as long as its call's timeout: long enough here for the late
      // answer to come back within it, and be known for late
      const answering = client.services.getRequest(echo, { serializer })('hello', {
        timeout: 500,
      });
      // its rejection awaited from the start: on a loaded machine the timeout can pass before the
      // request is seen to arrive, and a rejection nothing awaits yet fails the run
      const rejected = expect(answering).rejects.toBeInstanceOf(TimeoutError);
      const request = await envelopes.nextEnvelope();

      await rejected;
      expect((await envelopes.nextEnvelope()).envelope).toEqual({
        header: { callId: 1, kind: 0x16 },
        kind: 0x16,
      });

      envelopes.send(request.socket, answerTo(request, { payload: text.encode('late') }));

      // a call after it, answered on the same socket: its result read, the late answer was too
      const following = client.services.getRequest(echo, { serializer })('after');
      const next = await envelopes.nextEnvelope();

      envelopes.send(next.socket, answerTo(next, { payload: text.encode('AFTER') }));
      await expect(following).resolves.toBe('AFTER');
      expect(errors).toEqual([]);
    });

    test('rejects a request still waiting when the server closes the connection', async () => {
      const answering = client.services.getRequest(echo, { serializer })('hello');
      const request = await envelopes.nextEnvelope();

      request.socket.close(1001);

      await expect(answering).rejects.toBeInstanceOf(DisconnectError);
    });

    // debugging 9.7
    test('fails a call before it connects by its ready state, sending nothing', async () => {
      await using unconnected = createWebSocketClient({
        transport: { WebSocket: TrackedWebSocket },
      });
      const failing = unconnected.services.getRequest(echo, { serializer })('hello');

      await expect(failing).rejects.toBeInstanceOf(ReadyStateError);
      await expect(failing).rejects.toMatchObject({
        expected: ReadyState.OPEN,
        got: ReadyState.UNINITIALIZED,
      });
      expect(envelopes.received).toEqual([]);
    });

    // debugging 9.7
    test('fails a call once disconnected as a disconnection, sending nothing', async () => {
      await client.disconnect();

      const failing = client.services.getRequest(echo, { serializer })('hello');

      await expect(failing).rejects.toBeInstanceOf(DisconnectError);
      await expect(failing).rejects.toThrow('the transport client is closed, not open');
      expect(envelopes.received).toEqual([]);
    });
  });
}

test("authenticates the first call with the facade's access token", async () => {
  await using server = createWebSocketServer({
    transport: { WebSocketServer: WsServer },
    credentials: {
      audiences: ['api'],
      verifyAccessToken: (token) => {
        return {
          aud: 'api',
          exp: Math.floor(Date.now() / 1000) + 600,
          iss: 'https://issuer.example',
          sub: token,
        };
      },
    },
  });
  server.services.getRequestResolver(echo, { serializer: serializer })((request, response) => {
    const claims = request.session?.data as { sub?: string } | undefined;

    return response(claims?.sub ?? 'anonymous');
  });
  const { port } = await server.transport.start({ address: '127.0.0.1', findOpenPort: true });
  await using client = createWebSocketClient({
    accessToken: () => {
      return 'ada';
    },
  });

  await client.connect({ host: '127.0.0.1', port });

  await expect(client.services.getRequest(echo, { serializer: serializer })('')).resolves.toBe(
    'ada'
  );
});
