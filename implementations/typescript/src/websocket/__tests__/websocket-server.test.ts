import { expect, test } from '@playwright/test';
import { once } from 'node:events';
import { connect as createNetConnection } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import { createWebSocketClient } from '../websocket-client';
import { createRouterServer } from '../../router/router-server';
import { createSessionManager } from '../../credentials/session-manager';
import { notificationsOf } from '../../router/__tests__/server-fixtures';
import { createServiceManager } from '../../service/service-manager';
import { EnvelopeKind, LIMIT_DEFAULTS } from '../../envelope/constants';
import { bytesOf } from '../../envelope/envelope';
import { createPipedTransports, digestOf, patternOf } from '../../router/__tests__/fixtures';
import { createRouterClient } from '../../router/router-client';
import { ProgrammerError } from '../../transport/errors';
import type {
  IAdmissionRequest,
  ICallSession,
  IProcedure,
  RouterLimitsOptions,
} from '../../router/types';
import { createFakeWebSocketServer } from './fake-websocket-server';
import type { TransportServerConnectionHandle } from '../../transport/server-types';
import {
  allClosed,
  createTestClock,
  host,
  IMPLEMENTATIONS,
} from '../../transport/__tests__/fixtures';
import {
  CancelError,
  createWebSocketServer,
  FailureError,
  type IRelayOptions,
  ProtocolCode,
  requireCredential,
  shareLegBSession,
  TimeoutError,
} from '../websocket-server';
import { expectAtRest } from '../../__tests__/fixtures';

// helpers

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

const openSession: IProcedure = {
  procedureId: 1,
  procedureName: 'openSession',
  serviceId: 1,
  serviceRevision: 1,
};
const echo: IProcedure = {
  procedureId: 2,
  procedureName: 'echo',
  serviceId: 1,
  serviceRevision: 1,
};
const ping: IProcedure = {
  procedureId: 3,
  procedureName: 'ping',
  serviceId: 1,
  serviceRevision: 1,
};
const news: IProcedure = {
  procedureId: 4,
  procedureName: 'news',
  serviceId: 1,
  serviceRevision: 1,
};
const whoami: IProcedure = {
  procedureId: 6,
  procedureName: 'whoami',
  serviceId: 1,
  serviceRevision: 1,
};
const unsubscribe: IProcedure = {
  procedureId: 5,
  procedureName: 'unsubscribe',
  serviceId: 1,
  serviceRevision: 1,
};

// definition

test("WebSocketServer runs every layer on its transport's clock and refuses another", async () => {
  const clock = createTestClock();
  await using server = createWebSocketServer({ transport: { clock, WebSocketServer } });

  expect(server.router.clock).toBe(clock);
  expect(server.sessions.clock).toBe(clock);
  expect(() => {
    return createWebSocketServer({
      sessions: () => {
        return createSessionManager({ clock: createTestClock() });
      },
      transport: { clock, WebSocketServer },
    });
  }).toThrow(ProgrammerError);
});

test('WebSocket server builds on a WebSocket transport server, not yet started, with its layers and the limits given', async () => {
  const sessions = createSessionManager();
  const built: string[] = [];

  await using server = createWebSocketServer({
    limits: { maximumPayloadBytes: 8 },
    sessions: () => {
      built.push('sessions');

      return sessions;
    },
    transport: { WebSocketServer },
  });

  expect(server.transport.isUninitialized()).toBe(true);
  expect(server.router.transport).toBe(server.transport);
  expect(server.sessions).toBe(sessions);
  expect(built).toEqual(['sessions']);
  expect(server.router.limits).toEqual({ ...LIMIT_DEFAULTS, maximumPayloadBytes: 8 });
});

test('takes a message of an envelope at most, more when the transport says so, and never less', async () => {
  const small = { chunkBytes: 128, maximumEnvelopeBytes: 256, windowBytes: 256 };

  for (const [limits, maximumMessageBytes, expected] of [
    [undefined, undefined, 16_778_240],
    [small, undefined, 256],
    [small, 1_024, 1_024],
  ] as const) {
    const fake = createFakeWebSocketServer();
    const server = createWebSocketServer({
      limits,
      transport: { maximumMessageBytes, WebSocketServer: fake.FakeWebSocketServer },
    });
    const starting = server.transport.start({ address: '127.0.0.1', port: 4_321 });

    fake.instances[0]?.emit('listening');
    await starting;

    expect(fake.instances[0]?.options).toMatchObject({ maxPayload: expected });
    await server[Symbol.asyncDispose]();
  }

  // a socket that cuts off what the router would take
  for (const [limits, maximumMessageBytes, minimum] of [
    [undefined, 256, 16_778_240],
    [small, 255, 256],
  ] as const) {
    expect(() => {
      return createWebSocketServer({ limits, transport: { maximumMessageBytes, WebSocketServer } });
    }).toThrow(
      new ProgrammerError(
        `maximumMessageBytes is a whole number from ${String(minimum)} to 1073741823, not ${String(maximumMessageBytes)}`
      )
    );
  }
});

test('WebSocket server builds its router with the pacing its options give', async () => {
  await using server = createWebSocketServer({
    pacing: { maximumQueuedNotificationBytes: 2_048, maximumQueuedNotifications: 3 },
    transport: { WebSocketServer },
  });

  expect(server.gauges().router.ceilings).toMatchObject({
    largestQueuedNotificationBytes: 2_048,
    largestQueuedNotifications: 3,
  });
});

test('WebSocket server closes with 1009 a connection that sends more than maximum message bytes', async () => {
  const server = createWebSocketServer({
    limits: { chunkBytes: 128, maximumEnvelopeBytes: 256, windowBytes: 256 },
    transport: { maximumMessageBytes: 256, WebSocketServer },
  });
  const { port } = await server.transport.start({ address: host, findOpenPort: true });
  const socket = new WebSocket(`ws://${host}:${String(port)}`);

  try {
    await once(socket, 'open');

    const closing = once(socket, 'close');

    socket.send(new Uint8Array(257));

    const [code] = (await closing) as [number];

    expect(code).toBe(1009);
  } finally {
    socket.terminate();
    await server[Symbol.asyncDispose]();
  }
});

test('WebSocket server closes a client that lets a command go unanswered when told to', async () => {
  const server = createWebSocketServer({
    closeOnCommandTimeout: true,
    transport: { WebSocketServer },
  });
  const { port } = await server.transport.start({ address: host, findOpenPort: true });
  const [, TrackedWebSocket] = IMPLEMENTATIONS[1];
  const client = createWebSocketClient({ transport: { WebSocket: TrackedWebSocket } });
  const opened = Promise.withResolvers<TransportServerConnectionHandle>();

  try {
    server.services.getRequestResolver(openSession, { serializer: text })((request, response) => {
      opened.resolve(request.connectionHandle);

      return response('');
    });
    // a client that takes the command and never answers it
    client.services.getCommandResolver(ping, { serializer: text })(() => {
      return new Promise(() => {
        return undefined;
      });
    });

    await client.connect({ host, port });
    await client.services.getRequest(openSession, { serializer: text })('me');

    await expect(
      server.services.getCommand(ping, { serializer: text }).to(await opened.promise)('ping', {
        timeout: 50,
      })
    ).rejects.toBeInstanceOf(TimeoutError);
    await expect
      .poll(() => {
        return client.transport.isClosed();
      })
      .toBe(true);
  } finally {
    await client[Symbol.asyncDispose]();
    await expectAtRest(server);
    await server[Symbol.asyncDispose]();
    await allClosed();
  }
});

test('a WebSocket server given no option listens and answers', async () => {
  await using server = createWebSocketServer();
  await using client = createWebSocketClient({ transport: { WebSocket } });

  server.services.getRequestResolver(echo, { serializer: text })((request, response) => {
    return response(request.payload);
  });

  const { port } = await server.transport.start({ address: host, findOpenPort: true });

  await client.connect({ host, port });
  await expect(client.services.getRequest(echo, { serializer: text })('hello')).resolves.toBe(
    'hello'
  );
});

test.describe('a WebSocket server and client, carrying transfers', () => {
  const MIB = 1_048_576;
  const small = { chunkBytes: 1_024, maximumEnvelopeBytes: 1_024, windowBytes: 8_192 };
  const bytes = {
    decode: (payload: Uint8Array) => {
      return payload;
    },
    encode: (payload: Uint8Array) => {
      return payload;
    },
  };

  /**
   * A server and a client on `ws`, each with its limits, connected, which record the bytes of every
   * message they take, and each credit they send; `await using` takes them apart.
   */
  const connectWith = async ({
    client: clientLimits,
    server: serverLimits,
  }: { client?: RouterLimitsOptions; server?: RouterLimitsOptions } = {}) => {
    const server = createWebSocketServer({ limits: serverLimits, transport: { WebSocketServer } });
    const { port } = await server.transport.start({ address: host, findOpenPort: true });
    const [, TrackedWebSocket] = IMPLEMENTATIONS[1];
    const client = createWebSocketClient({
      limits: clientLimits,
      transport: { WebSocket: TrackedWebSocket },
    });
    const taken = { client: [] as number[], server: [] as number[] };
    const credits = { client: 0, server: 0 };

    server.transport.on('message', ({ data }) => {
      taken.server.push(bytesOf(data).length);
    });
    client.transport.on('message', ({ data }) => {
      taken.client.push(bytesOf(data).length);
    });
    server.router.on('debug', ({ direction, header }) => {
      credits.server += direction === 'tx' && header.kind === EnvelopeKind.CREDIT ? 1 : 0;
    });
    client.router.on('debug', ({ direction, header }) => {
      credits.client += direction === 'tx' && header.kind === EnvelopeKind.CREDIT ? 1 : 0;
    });
    await client.connect({ host, port });

    return {
      client,
      credits,
      server,
      taken,
      [Symbol.asyncDispose]: async () => {
        await client[Symbol.asyncDispose]();
        await expectAtRest(server);
        await server[Symbol.asyncDispose]();
        await allClosed();
      },
    };
  };

  test('carry 20 MiB both ways — a request, its result, a command and its answer — in messages of a chunk at most', async () => {
    // bytes by the tens of megabytes, on a machine that may be slow: the clock is the runner's alone
    test.slow();

    const limits = { maximumPayloadBytes: 32 * MIB };
    await using ends = await connectWith({ client: limits, server: limits });
    const { client, server, taken } = ends;
    const [request, result, command, answer] = [1, 2, 3, 4].map((index) => {
      return patternOf(20 * MIB + index);
    }) as [Uint8Array, Uint8Array, Uint8Array, Uint8Array];
    const heard: string[] = [];
    const opened = Promise.withResolvers<TransportServerConnectionHandle>();

    server.services.getRequestResolver(echo, { serializer: bytes })((asked, response) => {
      opened.resolve(asked.connectionHandle);
      heard.push(digestOf(asked.payload));

      return response(result);
    });
    client.services.getCommandResolver(ping, { serializer: bytes })((asked, response) => {
      heard.push(digestOf(asked.payload));

      return response(answer);
    });

    // the clock is no part of it: a generous timeout
    const resulted = await client.services.getRequest(echo, { serializer: bytes })(request, {
      timeout: 30_000,
    });
    const answered = await server.services
      .getCommand(ping, { serializer: bytes })
      .to(await opened.promise)(command, { timeout: 30_000 });

    expect([digestOf(resulted), digestOf(answered)]).toEqual([digestOf(result), digestOf(answer)]);
    expect(heard).toEqual([digestOf(request), digestOf(command)]);
    expect(Math.max(...taken.server, ...taken.client)).toBeLessThanOrEqual(MIB);
  });

  test('refuse 20 MiB with the limits by default, here, sending nothing', async () => {
    await using ends = await connectWith();

    await expect(
      ends.client.services.getRequest(echo, { serializer: bytes })(patternOf(20 * MIB))
    ).rejects.toMatchObject({
      code: ProtocolCode.PAYLOAD_TOO_LARGE,
      detail: 'a payload is 16777216 bytes at most, not 20971520',
    });
    expect(ends.taken.server).toEqual([]);
  });

  test('carry 100 KiB over envelopes of 1 024 bytes, both ways, credited many times', async () => {
    await using ends = await connectWith({ client: small, server: small });
    const { client, credits, server, taken } = ends;
    const [request, result] = [patternOf(102_400), patternOf(102_401)];

    server.services.getRequestResolver(echo, { serializer: bytes })((_asked, response) => {
      return response(result);
    });

    const resulted = await client.services.getRequest(echo, { serializer: bytes })(request);

    expect(digestOf(resulted)).toBe(digestOf(result));
    expect(Math.max(...taken.server, ...taken.client)).toBeLessThanOrEqual(1_024);
    expect(credits.server).toBeGreaterThan(1);
    expect(credits.client).toBeGreaterThan(1);
  });

  test("refuse a transfer at its opening — its route, its admission, its size, its connection's capacity — before any credit", async () => {
    await using ends = await connectWith({
      client: small,
      server: { ...small, maximumTransfers: 1 },
    });
    const { client, server } = ends;
    const held: IProcedure = { ...echo, procedureId: 10, procedureName: 'held' };
    const refusing: IProcedure = { ...echo, procedureId: 11, procedureName: 'refusing' };
    const limited: IProcedure = { ...echo, procedureId: 12, procedureName: 'limited' };
    const unknown: IProcedure = { ...echo, procedureId: 13, procedureName: 'unknown' };
    const holding = Promise.withResolvers<undefined>();
    const taken = new Map<number, number[]>();
    const credited = new Set<number>();

    server.router.on('debug', ({ direction, header }) => {
      if (direction === 'rx') {
        taken.set(header.callId, [...(taken.get(header.callId) ?? []), header.kind]);
      } else if (header.kind === EnvelopeKind.CREDIT) {
        credited.add(header.callId);
      }
    });
    // taken whole, then held: its place on the connection stays until its call ends, with its
    // connection, which its resolver hears and settles at, so nothing outlives the test
    server.services.getRequestResolver(held, { serializer: bytes })(({ signal }) => {
      holding.resolve(undefined);

      return new Promise((resolve) => {
        signal.addEventListener(
          'abort',
          () => {
            resolve(undefined);
          },
          { once: true }
        );
      });
    });
    server.services.getRequestResolver(refusing, {
      beforeRequest: () => {
        return false;
      },
      serializer: bytes,
    })(() => {
      return Promise.resolve();
    });
    // the server's own limit: the client's copy of the procedure has none
    server.services.getRequestResolver(
      { ...limited, maximumPayloadBytes: 1_024 },
      { serializer: bytes }
    )(() => {
      return Promise.resolve();
    });
    server.services.getRequestResolver(echo, { serializer: bytes })(() => {
      return Promise.resolve();
    });

    const ask = (procedure: IProcedure) => {
      return client.services
        .getRequest(procedure, { serializer: bytes })(patternOf(102_400))
        .catch((reason: unknown) => {
          return reason;
        });
    };

    void ask(held);
    await holding.promise;

    const refused = await Promise.all([unknown, refusing, limited, echo].map(ask));

    expect(
      refused.map((reason) => {
        return (reason as { code?: number }).code;
      })
    ).toEqual([
      ProtocolCode.PROCEDURE_UNKNOWN,
      ProtocolCode.ACCESS_DENIED,
      ProtocolCode.PAYLOAD_TOO_LARGE,
      ProtocolCode.CAPACITY_EXCEEDED,
    ]);

    // the server took each opening alone, and credited none
    for (const callId of [3, 5, 7, 9]) {
      expect(taken.get(callId), String(callId)).toEqual([EnvelopeKind.REQUEST]);
      expect(credited.has(callId), String(callId)).toBe(false);
    }
  });
});

test.describe('a WebSocket relay, its leg B on a pipe to a device', () => {
  const device: TransportServerConnectionHandle = 'type=WS;ip=127.0.0.1;port=50100;ordinal=1';
  const held: IProcedure = { ...echo, procedureId: 12, procedureName: 'held' };
  const unknown: IProcedure = { ...echo, procedureId: 99, procedureName: 'unknown' };
  const small = { chunkBytes: 1_024, maximumEnvelopeBytes: 1_024, windowBytes: 8_192 };
  const bytes = {
    decode: (payload: Uint8Array) => {
      return payload;
    },
    encode: (payload: Uint8Array) => {
      return payload;
    },
  };

  /**
   * A relay's WebSocket server — relaying as `relay` says, leg B's session lent to a requester in
   * a session by default, as a hub's — with a
   * device's router behind it at destination 7, on a pipe, and a WebSocket client connected to it;
   * every router under `limits`. `await using` takes them apart.
   */
  const connectRelayed = async ({
    limits,
    relay,
  }: { limits?: RouterLimitsOptions; relay?: IRelayOptions } = {}) => {
    const server = createWebSocketServer({
      limits,
      relay: relay ?? { beforeRoute: shareLegBSession },
      transport: { WebSocketServer },
    });
    const { port } = await server.transport.start({ address: host, findOpenPort: true });
    const pipe = createPipedTransports({ connectionHandle: device });
    const toDevice = createRouterClient(pipe.client, { limits });
    const deviceRouter = createRouterServer(pipe.server, { limits });
    const [, TrackedWebSocket] = IMPLEMENTATIONS[1];
    const client = createWebSocketClient({ limits, transport: { WebSocket: TrackedWebSocket } });

    pipe.open();
    server.router.registerDestination(toDevice, { destinationId: 7, label: 'the device' });
    server.services.getRequestResolver(openSession, { serializer: text })((request, response) => {
      server.sessions.set({
        ...server.sessions.create(request.connectionHandle),
        connectionInactivityTimeout: Infinity,
        sessionInactivityTimeout: Infinity,
      });

      return response('');
    });
    await client.connect({ host, port });

    return {
      client,
      deviceRouter,
      deviceServices: createServiceManager(deviceRouter),
      server,
      toDevice,
      [Symbol.asyncDispose]: async () => {
        await client[Symbol.asyncDispose]();
        await expectAtRest(server);
        await server[Symbol.asyncDispose]();
        toDevice[Symbol.dispose]();
        deviceRouter[Symbol.dispose]();
        await allClosed();
      },
    };
  };

  test("relay a call to the device once a session admits it, and bring back the device's own failure, one relay more", async () => {
    await using relayed = await connectRelayed();
    const { client, deviceRouter, deviceServices } = relayed;
    // the credential scheme each envelope the device took presented, none for none
    const presented: (number | undefined)[] = [];

    deviceRouter.on('debug', ({ direction, header }) => {
      if (direction === 'rx') {
        presented.push(header.credentialScheme);
      }
    });
    deviceServices.getRequestResolver(echo, { serializer: text })((request, response) => {
      return response(request.payload.toUpperCase());
    });

    const echoing = client.services.getRequest(echo, { serializer: text });

    // a relay is a door: without a session, nothing goes through it, and the device sees nothing
    await expect(echoing('hi', { destinationId: 7 })).rejects.toMatchObject({
      code: ProtocolCode.SESSION_REQUIRED,
      origin: 'peer',
      relays: 0,
    });
    expect(presented).toEqual([]);
    await client.services.getRequest(openSession, { serializer: text })('me');
    await expect(echoing('hi', { destinationId: 7 })).resolves.toBe('HI');

    const refused = await client.services
      .getRequest(unknown, { serializer: text })('hi', { destinationId: 7 })
      .catch((reason: unknown) => {
        return reason;
      });

    expect(refused).toMatchObject({
      code: ProtocolCode.PROCEDURE_UNKNOWN,
      destinationId: 7,
      origin: 'relayed',
      relays: 1,
      side: undefined,
    });
    // the protocol's code, from behind the relay, whose side no one knows
    expect((refused as FailureError).isProtocol(ProtocolCode.PROCEDURE_UNKNOWN)).toBe(true);
    expect((refused as FailureError).isProtocol(ProtocolCode.PROCEDURE_UNKNOWN, 'server')).toBe(
      false
    );
    // the client's session stays on leg A: none crosses to the device
    expect(presented).toEqual([undefined, undefined]);
  });

  test("relay as the server's options say: an admission of the application's own, no session asked", async () => {
    await using relayed = await connectRelayed({
      relay: {
        beforeRoute: ({ header }) => {
          return header.destinationId === 7;
        },
      },
    });
    const { client, deviceServices } = relayed;

    deviceServices.getRequestResolver(echo, { serializer: text })((request, response) => {
      return response(request.payload.toUpperCase());
    });

    const echoing = client.services.getRequest(echo, { serializer: text });

    await expect(echoing('hi', { destinationId: 7 })).resolves.toBe('HI');
    await expect(echoing('hi', { destinationId: 8 })).rejects.toMatchObject({
      code: ProtocolCode.ACCESS_DENIED,
    });
  });

  // spec 14.7
  test('a beforeRoute that reads the destination admits a requester in a session only to the destinations its session names', async () => {
    const signIn: IProcedure = { ...openSession, procedureId: 20, procedureName: 'signIn' };
    // the destinations a requester's session names, as its application stored them at its sign-in
    const devicesOf = (session: ICallSession): readonly number[] => {
      return Array.isArray(session.data) ? (session.data as number[]) : [];
    };
    // a requester reaches a destination its session names, or forwards a credential its
    // destination verifies
    const isAdmitted = (request: IAdmissionRequest<TransportServerConnectionHandle>): boolean => {
      const { header, session } = request;

      return (
        requireCredential(request) ||
        (session !== undefined &&
          header.destinationId !== undefined &&
          devicesOf(session).includes(header.destinationId))
      );
    };

    await using relayed = await connectRelayed({ relay: { beforeRoute: isAdmitted } });
    const { client, deviceServices, server } = relayed;
    const heard: string[] = [];

    server.services.getRequestResolver(signIn, { serializer: text })((request, response) => {
      server.sessions.set({
        ...server.sessions.create(request.connectionHandle),
        connectionInactivityTimeout: Infinity,
        data: [7],
        sessionInactivityTimeout: Infinity,
      });

      return response('');
    });
    deviceServices.getRequestResolver(echo, { serializer: text })((request, response) => {
      heard.push(request.payload);

      return response(request.payload.toUpperCase());
    });

    const echoing = client.services.getRequest(echo, { serializer: text });
    // a composition by || answers ACCESS_DENIED without the default's detail
    const denied = { code: ProtocolCode.ACCESS_DENIED, detail: '', relays: 0 };

    // in no session, nothing goes through
    await expect(echoing('before', { destinationId: 7 })).rejects.toMatchObject(denied);
    await client.services.getRequest(signIn, { serializer: text })('ada');
    // the destination its session names, and no other, registered or not
    await expect(echoing('named', { destinationId: 7 })).resolves.toBe('NAMED');
    await expect(echoing('other', { destinationId: 8 })).rejects.toMatchObject(denied);
    expect(heard).toEqual(['named']);
  });

  test('relay 100 KiB each way as transfers on each leg, put together at the relay', async () => {
    await using relayed = await connectRelayed({ limits: small });
    const { client, deviceServices, server, toDevice } = relayed;
    const [request, result] = [patternOf(102_400), patternOf(102_401)];
    const heard: string[] = [];
    const credits = { legA: 0, legB: 0 };

    server.router.on('debug', ({ direction, header }) => {
      credits.legA += direction === 'tx' && header.kind === EnvelopeKind.CREDIT ? 1 : 0;
    });
    toDevice.on('debug', ({ direction, header }) => {
      credits.legB += direction === 'tx' && header.kind === EnvelopeKind.CREDIT ? 1 : 0;
    });
    deviceServices.getRequestResolver(echo, { serializer: bytes })((asked, response) => {
      heard.push(digestOf(asked.payload));

      return response(result);
    });
    await client.services.getRequest(openSession, { serializer: text })('me');

    const resulted = await client.services.getRequest(echo, { serializer: bytes })(request, {
      destinationId: 7,
      timeout: 30_000,
    });

    expect(digestOf(resulted)).toBe(digestOf(result));
    expect(heard).toEqual([digestOf(request)]);
    // the relay credited the client's request on leg A, and the device's result on leg B
    expect(credits.legA).toBeGreaterThan(1);
    expect(credits.legB).toBeGreaterThan(1);
  });

  test("cancel the device's call when the client cancels its own", async () => {
    await using relayed = await connectRelayed();
    const { client, deviceServices } = relayed;
    const started: string[] = [];
    const reasons: unknown[] = [];

    deviceServices.getRequestResolver(held, { serializer: text })((request) => {
      started.push(request.payload);

      return new Promise((resolve) => {
        request.signal.addEventListener(
          'abort',
          () => {
            reasons.push(request.signal.reason);
            resolve(undefined);
          },
          { once: true }
        );
      });
    });
    await client.services.getRequest(openSession, { serializer: text })('me');

    const controller = new AbortController();
    const asking = client.services
      .getRequest(held, { serializer: text })('wait', {
        destinationId: 7,
        signal: controller.signal,
      })
      .catch((reason: unknown) => {
        return reason;
      });

    await expect
      .poll(() => {
        return started;
      })
      .toEqual(['wait']);
    controller.abort();

    expect(await asking).toBeInstanceOf(CancelError);
    await expect
      .poll(() => {
        return reasons;
      })
      .toEqual([expect.any(CancelError)]);
  });
});

for (const [label, TrackedWebSocket] of IMPLEMENTATIONS) {
  test.describe(`a WebSocket server and client, the client on ${label}`, () => {
    test('open a session by a request, answer within it, command the client, and close a silent connection', async () => {
      const server = createWebSocketServer({ transport: { WebSocketServer } });
      const { port } = await server.transport.start({ address: host, findOpenPort: true });
      const client = createWebSocketClient({ transport: { WebSocket: TrackedWebSocket } });
      const opened = Promise.withResolvers<TransportServerConnectionHandle>();

      try {
        server.services.getRequestResolver(openSession, { serializer: text })(
          (request, response) => {
            const session = server.sessions.set({
              ...server.sessions.create(request.connectionHandle),
              connectionInactivityTimeout: 300,
              sessionInactivityTimeout: Infinity,
            });

            opened.resolve(request.connectionHandle);

            return response(session.sessionToken ?? '');
          }
        );
        server.services.getRequestResolver(echo, {
          beforeRequest: server.requireSession,
          serializer: text,
        })((request, response) => {
          return response(request.payload.toUpperCase());
        });
        client.services.getCommandResolver(ping, { serializer: text })((_request, response) => {
          return response('pong');
        });

        await client.connect({ host, port });

        const echoing = client.services.getRequest(echo, { serializer: text });

        // nothing but the procedure that opens a session answers without one: the server refuses
        await expect(echoing('hi')).rejects.toBeInstanceOf(FailureError);
        await expect(echoing('hi')).rejects.toMatchObject({
          code: ProtocolCode.SESSION_REQUIRED,
          origin: 'peer',
          side: 'server',
        });

        const sessionToken = await client.services.getRequest(openSession, { serializer: text })(
          'me'
        );

        expect(sessionToken).toBe(server.sessions.sessionTokenOf(await opened.promise));
        expect(client.router.sessionToken).toBe(sessionToken);
        await expect(echoing('hi')).resolves.toBe('HI');

        // the server commands the client it names
        await expect(
          server.services.getCommand(ping, { serializer: text }).to(await opened.promise)('ping')
        ).resolves.toBe('pong');

        // silent past its connection timeout, the client is closed, and its session goes with it
        await expect
          .poll(() => {
            return client.transport.isClosed();
          })
          .toBe(true);
        await expect
          .poll(() => {
            return server.sessions.getAll();
          })
          .toEqual([]);
        expect(client.router.sessionToken).toBeUndefined();
      } finally {
        await client[Symbol.asyncDispose]();
        await expectAtRest(server);
        await server[Symbol.asyncDispose]();
        await allClosed();
      }
    });

    test('subscribe, get the notification that doubles its result, and unsubscribe by call id', async () => {
      const server = createWebSocketServer({ transport: { WebSocketServer } });
      const { port } = await server.transport.start({ address: host, findOpenPort: true });
      const client = createWebSocketClient({ transport: { WebSocket: TrackedWebSocket } });

      try {
        const newsResolver = server.services.getNotificationResolver(news, {
          serializer: { ...text, encodeNotification: text.encode },
        })(async (_request, response) => {
          const callId = response.registerNotification();

          // sent before the answer, under the call id the answer is for
          await newsResolver.notify('ahead');
          await response(String(callId));
        });

        server.services.getRequestResolver(unsubscribe, { serializer: text })(
          (request, response) => {
            return response(
              String(
                server.router.unsubscribe({
                  callId: Number(request.payload),
                  connectionHandle: request.connectionHandle,
                })
              )
            );
          }
        );

        await client.connect({ host, port });

        const heard: string[] = [];
        const unsubscribing = client.services.getRequest(unsubscribe, { serializer: text });
        const registration = await client.services.getNotification(news, {
          serializer: { ...text, decodeNotification: text.decode },
          unsubscribe: (callId) => {
            return unsubscribing(String(callId));
          },
        })('subscribe', (payload) => {
          heard.push(payload);
        });

        await expect
          .poll(() => {
            return heard;
          })
          .toEqual(['ahead']);
        expect(notificationsOf(server.router).subscriptions()).toMatchObject([{ callId: 1 }]);

        await registration.unregister();

        expect(notificationsOf(server.router).subscriptions()).toEqual([]);
      } finally {
        await client[Symbol.asyncDispose]();
        await expectAtRest(server);
        await server[Symbol.asyncDispose]();
        await allClosed();
      }
    });

    test('a subscription let go of without an unsubscribe is cancelled, so subscribing again is heard', async () => {
      const server = createWebSocketServer({ transport: { WebSocketServer } });
      const { port } = await server.transport.start({ address: host, findOpenPort: true });
      const client = createWebSocketClient({ transport: { WebSocket: TrackedWebSocket } });

      try {
        const newsResolver = server.services.getNotificationResolver(news, {
          serializer: { ...text, encodeNotification: text.encode },
        })((_request, response) => {
          return response('ok');
        });

        await client.connect({ host, port });

        const heard: string[] = [];
        const subscribe = client.services.getNotification(news, {
          serializer: { ...text, decodeNotification: text.decode },
        });
        const first = await subscribe('subscribe', (payload) => {
          heard.push(`first ${payload}`);
        });

        await first.unregister();
        await expect
          .poll(() => {
            return notificationsOf(server.router).subscriptions();
          })
          .toEqual([]);

        await subscribe('subscribe', (payload) => {
          heard.push(`again ${payload}`);
        });
        await newsResolver.notify('flash');

        await expect
          .poll(() => {
            return heard;
          })
          .toEqual(['again flash']);
      } finally {
        await client[Symbol.asyncDispose]();
        await expectAtRest(server);
        await server[Symbol.asyncDispose]();
        await allClosed();
      }
    });

    test("a command whose timeout passes is cancelled, and the client's resolver hears it", async () => {
      const server = createWebSocketServer({ transport: { WebSocketServer } });
      const { port } = await server.transport.start({ address: host, findOpenPort: true });
      const client = createWebSocketClient({ transport: { WebSocket: TrackedWebSocket } });
      const opened = Promise.withResolvers<TransportServerConnectionHandle>();
      const reasons: unknown[] = [];

      try {
        server.services.getRequestResolver(openSession, { serializer: text })(
          (request, response) => {
            opened.resolve(request.connectionHandle);

            return response('');
          }
        );
        client.services.getCommandResolver(ping, { serializer: text })((request) => {
          return new Promise((_resolve, reject) => {
            request.signal.addEventListener('abort', () => {
              reasons.push(request.signal.reason);
              reject(new Error('stopped'));
            });
          });
        });

        await client.connect({ host, port });
        await client.services.getRequest(openSession, { serializer: text })('me');

        await expect(
          server.services.getCommand(ping, { serializer: text }).to(await opened.promise)('ping', {
            timeout: 50,
          })
        ).rejects.toBeInstanceOf(TimeoutError);
        await expect
          .poll(() => {
            return reasons;
          })
          .toEqual([expect.any(CancelError)]);
        // cancelled, not closed: closeOnCommandTimeout is not set
        expect(client.transport.isOpen()).toBe(true);
      } finally {
        await client[Symbol.asyncDispose]();
        await expectAtRest(server);
        await server[Symbol.asyncDispose]();
        await allClosed();
      }
    });

    test("a request whose timeout passes is cancelled, and the server's resolver hears it", async () => {
      const server = createWebSocketServer({ transport: { WebSocketServer } });
      const { port } = await server.transport.start({ address: host, findOpenPort: true });
      const client = createWebSocketClient({ transport: { WebSocket: TrackedWebSocket } });
      const reasons: unknown[] = [];
      const errors: Error[] = [];

      try {
        server.router.on('error', (error) => {
          errors.push(error);
        });
        server.services.getRequestResolver(echo, { serializer: text })((request) => {
          return new Promise((_resolve, reject) => {
            request.signal.addEventListener('abort', () => {
              reasons.push(request.signal.reason);
              reject(new Error('stopped'));
            });
          });
        });

        await client.connect({ host, port });

        await expect(
          client.services.getRequest(echo, { serializer: text })('hi', { timeout: 50 })
        ).rejects.toBeInstanceOf(TimeoutError);
        await expect
          .poll(() => {
            return reasons;
          })
          .toEqual([expect.any(CancelError)]);
        // what stopped because its call was cancelled is no one's to hear of
        expect(errors).toEqual([]);
      } finally {
        await client[Symbol.asyncDispose]();
        await expectAtRest(server);
        await server[Symbol.asyncDispose]();
        await allClosed();
      }
    });

    test('a session that ends ends the subscriptions it let the client have: the client drops them, and asks anew', async () => {
      const server = createWebSocketServer({ transport: { WebSocketServer } });
      const { port } = await server.transport.start({ address: host, findOpenPort: true });
      const client = createWebSocketClient({ transport: { WebSocket: TrackedWebSocket } });

      try {
        server.services.getRequestResolver(openSession, { serializer: text })(
          (request, response) => {
            server.sessions.set({
              ...server.sessions.create(request.connectionHandle),
              connectionInactivityTimeout: Infinity,
              // wide enough that the subscription below comes inside it on a loaded machine
              sessionInactivityTimeout: 400,
            });

            return response('');
          }
        );
        server.services.getNotificationResolver(news, {
          beforeRequest: server.requireSession,
          serializer: { ...text, encodeNotification: text.encode },
        })((_request, response) => {
          return response('ok');
        });

        await client.connect({ host, port });
        await client.services.getRequest(openSession, { serializer: text })('me');

        const dropped = Promise.withResolvers<unknown>();

        client.services.on('dropped', (procedure) => {
          dropped.resolve(procedure);
        });

        const notification = client.services.getNotification(news, {
          serializer: { ...text, decodeNotification: text.decode },
        });

        await notification('subscribe', () => {
          return undefined;
        });

        expect(client.router.sessionToken).toBeDefined();
        await expect(dropped.promise).resolves.toEqual(news);
        expect(client.router.sessionToken).toBeUndefined();
        expect(notificationsOf(server.router).subscriptions()).toEqual([]);

        // without a session, the next registration asks anew, and is refused
        await expect(
          notification('subscribe', () => {
            return undefined;
          })
        ).rejects.toMatchObject({ code: ProtocolCode.SESSION_REQUIRED });
      } finally {
        await client[Symbol.asyncDispose]();
        await expectAtRest(server);
        await server[Symbol.asyncDispose]();
        await allClosed();
      }
    });

    test('an ordinary request to the procedure of a subscription held moves nothing: notify still reaches it', async () => {
      const server = createWebSocketServer({ transport: { WebSocketServer } });
      const { port } = await server.transport.start({ address: host, findOpenPort: true });
      const client = createWebSocketClient({ transport: { WebSocket: TrackedWebSocket } });

      try {
        const newsResolver = server.services.getNotificationResolver(news, {
          serializer: { ...text, encodeNotification: text.encode },
        })((request, response) => {
          // an ordinary request subscribes nothing: its callback cannot, and fails if it tries
          if (request.payload === 'fail') {
            response.registerNotification();
          }

          return response('ok');
        });

        await client.connect({ host, port });

        const heard: string[] = [];
        const notification = client.services.getNotification(news, {
          serializer: { ...text, decodeNotification: text.decode },
        });

        await notification('subscribe', (payload) => {
          heard.push(payload);
        });

        const plain = client.services.getRequest(news, { serializer: text });

        await expect(plain('again')).resolves.toBe('ok');
        await expect(plain('fail')).rejects.toMatchObject({
          code: ProtocolCode.PROCEDURE_FAILED,
        });
        await newsResolver.notify('still');

        await expect
          .poll(() => {
            return heard;
          })
          .toEqual(['still']);
        expect(notificationsOf(server.router).subscriptions()).toMatchObject([{ callId: 1 }]);
      } finally {
        await client[Symbol.asyncDispose]();
        await expectAtRest(server);
        await server[Symbol.asyncDispose]();
        await allClosed();
      }
    });
  });
}

test('keeps two sockets from one address and port, to two of its addresses, as two connections, each in its own session, and closes both going away as it stops', async () => {
  test.skip(
    process.platform !== 'linux',
    'Node binds two client sockets to one address and port on Linux alone: elsewhere the second fails EADDRINUSE, or 127.0.0.2 answers nothing'
  );

  // a server on every address, each socket bound to one address and port of the loopback
  const server = createWebSocketServer({ transport: { WebSocketServer } });
  const { port } = await server.transport.start({ address: '0.0.0.0', findOpenPort: true });
  // * the first connection draws its local port and holds it across the second connect
  let localPort: number | undefined;
  const closes: number[] = [];
  // ws's socket, its connection opened from that address and port, its close's code kept
  const BoundWebSocket = new Proxy(WebSocket, {
    construct: (target, [address, protocols, options]: unknown[]) => {
      const socket = Reflect.construct(target, [
        address,
        protocols,
        { ...(options as object), localAddress: '127.0.0.1', localPort },
      ]) as WebSocket;

      socket.on('close', (code: number) => {
        closes.push(code);
      });

      return socket;
    },
  });
  const alice = createWebSocketClient({ transport: { WebSocket: BoundWebSocket } });
  const other = createWebSocketClient({ transport: { WebSocket: BoundWebSocket } });

  // who opened a session on each connection, as its handle names it
  const names = new Map<TransportServerConnectionHandle, string>();

  try {
    server.services.getRequestResolver(openSession, { serializer: text })((request, response) => {
      const session = server.sessions.set(server.sessions.create(request.connectionHandle));

      names.set(request.connectionHandle, request.payload);

      return response(session.sessionToken ?? '');
    });
    server.services.getRequestResolver(whoami, {
      beforeRequest: server.requireSession,
      serializer: text,
    })((request, response) => {
      return response(names.get(request.connectionHandle) ?? 'nobody');
    });
    server.services.getRequestResolver(echo, {
      beforeRequest: server.requireSession,
      serializer: text,
    })((request, response) => {
      return response(request.payload.toUpperCase());
    });

    await alice.connect({ host: '127.0.0.1', port });
    localPort = server.transport.clients[0]?.port;
    expect(localPort).toBeGreaterThan(0);
    await alice.services.getRequest(openSession, { serializer: text })('alice');
    await other.connect({ host: '127.0.0.2', port });

    // one address and one port, two connections: the second is in no session of the first's
    const [first, second] = server.transport.clients;

    expect([first?.port, second?.port]).toEqual([localPort, localPort]);
    expect(first?.connectionHandle).not.toBe(second?.connectionHandle);
    await expect(other.services.getRequest(whoami, { serializer: text })('')).rejects.toMatchObject(
      { code: ProtocolCode.SESSION_REQUIRED }
    );
    await expect(alice.services.getRequest(whoami, { serializer: text })('')).resolves.toBe(
      'alice'
    );
    await expect(alice.services.getRequest(echo, { serializer: text })('hi')).resolves.toBe('HI');

    // the stop reaches each, going away, and resolves
    await server[Symbol.asyncDispose]();

    await expect
      .poll(() => {
        return closes;
      })
      .toEqual([1001, 1001]);
  } finally {
    await alice[Symbol.asyncDispose]();
    await other[Symbol.asyncDispose]();
    await server[Symbol.asyncDispose]();
    await allClosed();
  }
});

test('answers leg A DESTINATION_LOST when its leg B over WebSocket is dropped behind its socket', async () => {
  // a relay that admits every call, whose sockets hold 64 KiB at most for a peer
  const server = createWebSocketServer({
    relay: {
      beforeRoute: () => {
        return true;
      },
    },
    transport: {
      heartbeat: Infinity,
      maximumUnsentBytes: 65_536,
      minimumSendBytesPerSecond: 0,
      WebSocketServer,
    },
  });
  const { port } = await server.transport.start({ address: host, findOpenPort: true });
  const drops: string[] = [];

  server.transport.on('error', (error) => {
    drops.push(error.message);
  });

  // a device behind its own socket, its leg B, which reads nothing once upgraded
  const connected = new Promise<TransportServerConnectionHandle>((resolve) => {
    server.transport.once('connection', (...[, connectionHandle]) => {
      resolve(connectionHandle);
    });
  });
  const device = createNetConnection(port, host);
  let upgraded = false;

  device.on('error', () => {});
  device.on('data', () => {
    if (!upgraded) {
      upgraded = true;
      device.pause();
    }
  });
  await once(device, 'connect');
  device.write(
    `GET / HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
      `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`
  );
  const legB = await connected;

  server.router.registerDestination({ connectionHandle: legB }, { destinationId: 7 });

  const client = createWebSocketClient({ transport: { WebSocket } });

  await client.connect({ host, port });

  try {
    const calling = client.services.getRequest(echo, {
      serializer: {
        decode: (payload: Uint8Array) => {
          return payload;
        },
        encode: (payload: Uint8Array) => {
          return payload;
        },
      },
    });
    // the calls leg A may have answered at once, each whole, which leg B carries to a socket that
    // takes them no more once the platform's buffers are full
    const outcomes = await Promise.all(
      Array.from({ length: 64 }, () => {
        return calling(new Uint8Array(1_000_000), { destinationId: 7, timeout: 30_000 }).catch(
          (reason: unknown) => {
            return reason;
          }
        );
      })
    );

    const codes = outcomes.map((outcome) => {
      return outcome instanceof FailureError ? outcome.code : String(outcome);
    });

    // the calls under way on leg B as it was dropped are lost; those that came after find no
    // destination there
    expect(codes[0]).toBe(ProtocolCode.DESTINATION_LOST);
    expect(
      codes.filter((code) => {
        return (
          code !== ProtocolCode.DESTINATION_LOST && code !== ProtocolCode.DESTINATION_UNREACHABLE
        );
      })
    ).toEqual([]);
    expect(drops).toEqual([
      `${legB} is dropped: what waits for its socket would pass maximumUnsentBytes, 65536 bytes`,
    ]);
  } finally {
    device.destroy();
    await client[Symbol.asyncDispose]();
    await server[Symbol.asyncDispose]();
    await allClosed();
  }
});

// spec 15.12
test("builds a WebSocket server whose limits' sum passes 2⁵³ − 1", async () => {
  await using server = createWebSocketServer({
    limits: {
      maximumAnsweringCalls: 2 ** 23,
      chunkBytes: 1_073_741_823,
      maximumEnvelopeBytes: 1_073_741_823,
      windowBytes: 2_147_483_646,
    },
    transport: { WebSocketServer },
  });
  expect(server).toBeDefined();
});

test('gives the WebSocket client address to its admission and resolver, its request whole or split', async () => {
  await using server = createWebSocketServer();
  await using client = createWebSocketClient();
  const procedure: IProcedure = { ...openSession, procedureName: 'whoAmI' };
  const expected = { address: host, kind: 'ip' };
  const admitted: unknown[] = [];

  server.services.getRequestResolver(procedure, {
    beforeRequest: ({ clientAddress }) => {
      admitted.push(clientAddress);

      return true;
    },
    serializer: text,
  })((request, response) => {
    return response(JSON.stringify([request.clientAddress, request.payload.length]));
  });

  const { port } = await server.transport.start({ address: host, findOpenPort: true });
  await client.connect({ host, port });

  const request = client.services.getRequest(procedure, { serializer: text });

  for (const length of [1, 300_000]) {
    expect(JSON.parse(await request('x'.repeat(length)))).toEqual([expected, length]);
  }

  expect(admitted).toEqual([expected, expected]);
});
