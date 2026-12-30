import { expect, test } from '@playwright/test';
import { WebSocket } from 'ws';
import { createMetricsRegistry } from '../metrics-registry';
import { host } from '../../transport/__tests__/fixtures';
import { createServiceClient } from '../../service/client';
import { createServiceServer } from '../../service/server';
import { requestOf } from '../../service/descriptors';
import { PAYLOAD_CODECS } from '../../envelope/payloads';
import { createWebSocketClient } from '../../websocket/websocket-client';
import { createWebSocketServer, ProgrammerError } from '../../websocket/websocket-server';
import {
  createDebuggingPoint,
  createDebugSources,
  DEVTOOLS_EXTENSION_ORIGIN,
  serverDebugSourceOf,
} from '../debugging-point';
import { DebuggingProcedures } from '../debugging-procedures';

// constants

const TOKEN = 'a-token-that-only-this-test-knows';

const Greeter = Object.freeze({
  greet: requestOf({
    admission: 'none',
    failures: {},
    procedure: { procedureId: 1, procedureName: 'greet', serviceId: 7, serviceRevision: 2 },
    request: PAYLOAD_CODECS.text,
    result: PAYLOAD_CODECS.text,
  }),
});

// helpers

/** The port a server took of its system. */
const startOn = async (server: ReturnType<typeof createWebSocketServer>): Promise<number> => {
  await server.transport.start({ address: host, port: 0 });

  return server.transport.port;
};

/** An application with one service, and its debugging point. */
const startPoint = async () => {
  const metricsRegistry = createMetricsRegistry();
  const application = createWebSocketServer({ metricsRegistry });
  const greeter = createServiceServer(Greeter);

  greeter.on('greet', ({ payload }, response) => {
    return response(`hello, ${payload}`);
  });
  greeter.offer(application);

  const sources = createDebugSources();

  sources.register(
    serverDebugSourceOf(application, {
      exposition: () => {
        return metricsRegistry.exposition().text;
      },
      name: 'greeter',
    })
  );

  const point = createDebuggingPoint(sources, { origins: ['http://tool.test'], token: TOKEN });
  const applicationPort = await startOn(application);

  return { application, applicationPort, point, port: await startOn(point) };
};

const connectTool = async (port: number, token = TOKEN) => {
  const client = createWebSocketClient({
    accessToken: () => {
      return token;
    },
  });

  await client.connect({ host, port });

  return { client, service: createServiceClient(DebuggingProcedures, client) };
};

/** What an upgrade that names `origin` comes to. */
const upgradeOf = (port: number, origin: string): Promise<string> => {
  return new Promise((resolve) => {
    const socket = new WebSocket(`ws://${host}:${String(port)}/`, { origin });

    socket.on('open', () => {
      socket.close();
      resolve('open');
    });
    socket.on('unexpected-response', (_, { statusCode }) => {
      resolve(String(statusCode));
      socket.terminate();
    });
    socket.on('error', () => {});
  });
};

// tests

// debugging 14.11
test('a point is refused without a token of 32 characters, or with one off its grammar, whatever its address', () => {
  const pointOf = (token: string) => {
    return () => {
      return createDebuggingPoint(createDebugSources(), { token });
    };
  };

  for (const token of ['', 'x'.repeat(31), `${'x'.repeat(32)} `, `${'x'.repeat(32)}é`]) {
    expect(pointOf(token)).toThrow(ProgrammerError);
  }

  expect(() => {
    pointOf('short')();
  }).not.toThrow(/: short/);
  expect(pointOf('x'.repeat(32))).not.toThrow();
});

// debugging 14.1, 14.7, 14.9, 14.11 and 14.12
test('a tool that holds the token reads the calls of a server, and nothing listens before it does nor after it goes', async () => {
  const { application, applicationPort, point, port } = await startPoint();
  const caller = createWebSocketClient();

  await caller.connect({ host, port: applicationPort });

  const { request } = createServiceClient(Greeter, caller);

  await request.greet('unseen');
  expect(application.services.isDebugging).toBe(false);

  const stranger = await connectTool(port, 'a-token-that-was-guessed-by-a-tool');

  await expect(stranger.service.request.pull({})).rejects.toThrow('SESSION_REQUIRED');
  expect(application.services.isDebugging).toBe(false);

  const tool = await connectTool(port);

  await tool.service.request.pull({});
  expect(application.services.isDebugging).toBe(true);
  await request.greet('a secret');

  const { records } = (await tool.service.request.pull({})) as {
    records: { direction: string; kind: string }[];
  };

  expect(
    records.map(({ direction, kind }) => {
      return `${kind} ${direction}`;
    })
  ).toEqual(['envelope rx', 'call rx', 'envelope tx', 'call tx']);
  expect(JSON.stringify(records)).not.toContain('a secret');
  await expect(tool.service.request.exposition({ source: 1 })).resolves.toEqual({
    text: expect.stringContaining('# TYPE bead_server_call_started_total counter') as unknown,
  });

  const closed = new Promise<void>((resolve) => {
    point.transport.on('close', () => {
      if (!application.services.isDebugging) {
        resolve();
      }
    });
  });

  await tool.client[Symbol.asyncDispose]();
  await closed;
  await stranger.client[Symbol.asyncDispose]();
  await caller[Symbol.asyncDispose]();
  await point[Symbol.asyncDispose]();
  await application[Symbol.asyncDispose]();
});

// debugging 14.11
test("a point takes the extension's origin and those it is given, and refuses a page of any other", async () => {
  const point = createDebuggingPoint(createDebugSources(), {
    origins: ['http://tool.test'],
    token: TOKEN,
  });
  const port = await startOn(point);

  expect([
    await upgradeOf(port, DEVTOOLS_EXTENSION_ORIGIN),
    await upgradeOf(port, 'http://tool.test'),
    await upgradeOf(port, 'http://any.test'),
  ]).toEqual(['open', 'open', '403']);
  await point[Symbol.asyncDispose]();
});
