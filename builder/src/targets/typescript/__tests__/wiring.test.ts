// ── Wiring ────────────────────────────────────────────────────────────────────

// The goldens' wired output, as the TypeScript target writes it, run over stand-ins: one module a
// subpath it imports, under test/runtime/wiring-stub/, which package.json's `#wiring-stub/*`
// reaches, so the wiring imports them as it imports the runtime's package. Each stand-in records its
// dispose; a listener holds a real port of the loopback while it listens; a broker kind's
// transport refuses its start, as a broker that is not there makes it; a client refuses its
// connect, and its disconnect unless it is open, as the runtime's. The twins of the C# side's
// `WiringTests` and of `bead-goldens`' `wiring.rs`.

// dependencies

import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { expect, test } from '@playwright/test';

import {
  disposed,
  type IListener,
  listeners,
  refusing,
  reset,
  serverOptions,
} from '../../../../test/runtime/wiring-stub/record.ts';
import { wiredOf } from '../../__tests__/wired.ts';
import { Messages } from '../../target.ts';
import { DEFAULT_PROTO_RUNTIME } from '../options.ts';
import { typescriptTarget } from '../typescript.ts';

// types

// the wiring, as a test calls it: its start, its stop
interface IRunning {
  readonly server: object;
  readonly services: { readonly station: object };
  readonly start: () => Promise<unknown>;
  readonly stop: () => Promise<void>;
}

// what a wiring asked its service, in order: its function given the server, then its resolvers' given
// what it sends
interface IAsked {
  readonly by: 'resolvers' | 'server';
  readonly given: unknown;
}

// the ports a run draws: each listener's, and one nothing listens on
interface IPorts {
  readonly webSocket: number;
  readonly http: number;
  readonly gateway: number;
  readonly nothing: number;
}

// constants

const LOOPBACK = '127.0.0.1';

// helpers

// a port nothing listens on once it settles: drawn by binding port 0, then let go
const portOf = async (): Promise<number> => {
  const server = createServer();

  await new Promise<void>((resolve) => {
    server.listen(0, LOOPBACK, () => {
      resolve();
    });
  });

  const address = server.address();

  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });

  return typeof address === 'object' && address !== null ? address.port : 0;
};

// whether `port` binds on the loopback now
const binds = async (port: number): Promise<boolean> => {
  const server = createServer();

  return new Promise<boolean>((resolve) => {
    server.once('error', () => {
      resolve(false);
    });
    server.listen(port, LOOPBACK, () => {
      server.close(() => {
        resolve(true);
      });
    });
  });
};

// a listener of the loopback, which holds its port from its start to its stop
const listenerOf = (): IListener => {
  let held: Server | undefined;

  return {
    start: async (options) => {
      const server = createServer();

      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(options.port, options.address, () => {
          resolve();
        });
      });
      held = server;

      return { address: options.address, port: options.port };
    },
    stop: async () => {
      const server = held;

      held = undefined;

      if (server !== undefined) {
        await new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        });
      }
    },
  };
};

// the golden's wiring, written over the stand-ins, and made with every part labelled
const wiringOf = async (
  ports: IPorts,
  given?: object,
  details: { readonly asked?: IAsked[] } = {}
): Promise<IRunning> => {
  const { input, http } = wiredOf(typescriptTarget.wiring);
  const folder = test.info().outputPath('wired');

  for (const file of typescriptTarget.generate(input, {
    importExtension: 'ts',
    runtime: '#wiring-stub/service',
    protoRuntime: DEFAULT_PROTO_RUNTIME,
    messages: Messages.GENERATE,
    http: { ...http, runtime: '#wiring-stub/transcoding' },
  })) {
    mkdirSync(dirname(join(folder, file.name)), { recursive: true });
    writeFileSync(join(folder, file.name), file.content);
  }

  const wired = (await import(pathToFileURL(join(folder, 'bead_wiring.ts')).href)) as {
    readonly createWiring: (options: unknown) => IRunning;
  };
  const start = (port: number): { address: string; port: number } => {
    return { address: LOOPBACK, port };
  };
  const brokerClient = (label: string, server: string): object => {
    return { client: { label }, connect: { server } };
  };

  return wired.createWiring({
    server: given,
    services: {
      station: {
        server: (server: unknown) => {
          details.asked?.push({ by: 'server', given: server });

          return {
            options: {},
            resolvers: (station: unknown) => {
              details.asked?.push({ by: 'resolvers', given: station });

              return {};
            },
          };
        },
        commands: () => {
          return {};
        },
      },
    },
    transports: {
      server: {
        webSocket: { transport: { label: 'webSocket' }, start: start(ports.webSocket) },
        http: { transport: { label: 'http' }, start: start(ports.http) },
        mqtt: { name: 'station' },
        mqttReport: { name: 'station_report' },
        amqp: { name: 'station' },
      },
      client: {
        webSocket: {
          client: { label: 'webSocket client' },
          connect: { host: LOOPBACK, port: ports.nothing },
        },
        http: {
          client: { label: 'http client' },
          connect: { host: LOOPBACK, port: ports.nothing },
        },
        mqtt: brokerClient('mqtt client', 'station'),
        mqttReport: brokerClient('mqttReport client', 'station_report'),
        amqp: brokerClient('amqp client', 'station'),
      },
      brokers: {
        mqtt: {
          server: { adapter: {}, participant: { label: 'mqtt server participant' } },
          client: { adapter: {}, participant: { label: 'mqtt client participant' } },
        },
        amqp: {
          server: { adapter: {}, participant: { label: 'amqp server participant' } },
          client: { adapter: {}, participant: { label: 'amqp client participant' } },
        },
      },
      gateway: { gateway: { label: 'gateway' }, start: start(ports.gateway) },
    },
  });
};

const portsOf = async (): Promise<IPorts> => {
  return {
    webSocket: await portOf(),
    http: await portOf(),
    gateway: await portOf(),
    nothing: await portOf(),
  };
};

// definition

test.beforeEach(() => {
  reset();
  listeners.make = listenerOf;
});

test('a wiring gives its server the supplied options', async () => {
  const given = { limits: { maximumAnsweringCalls: 7 } };
  const wiring = await wiringOf(await portsOf(), given);

  expect(serverOptions.received).toBe(given);
  await wiring.stop();

  const defaults = await wiringOf(await portsOf());

  expect(serverOptions.received).toBeUndefined();
  await defaults.stop();
});

test('a wiring asks each service what it offers once, given its server, then its resolvers, given what it sends', async () => {
  const asked: IAsked[] = [];
  const wiring = await wiringOf(await portsOf(), undefined, { asked });

  expect(asked).toEqual([
    { by: 'server', given: wiring.server },
    { by: 'resolvers', given: wiring.services.station },
  ]);
  expect(asked[0]?.given).toBe(wiring.server);
  expect(asked[1]?.given).toBe(wiring.services.station);
  await wiring.stop();
});

test('a stop after a failed start settles and frees each port the start bound', async () => {
  const ports = await portsOf();
  const wiring = await wiringOf(ports);

  // * its first broker kind's transport refuses its start, after the WebSocket and HTTP
  // transports listen
  await expect(wiring.start()).rejects.toThrow('the link ended before its CONNACK');
  expect(await binds(ports.webSocket)).toBe(false);
  expect(await binds(ports.http)).toBe(false);

  // * the stop asks every part and settles, and each port binds again at once
  await wiring.stop();

  expect(await binds(ports.webSocket)).toBe(true);
  expect(await binds(ports.http)).toBe(true);
  // ! the gateway's port stays unchecked: its start was never reached, so any test may hold it
});

test('a stop asks every part, whatever an earlier one did, and rejects with the first error', async () => {
  const wiring = await wiringOf(await portsOf());

  refusing.add('mqtt client');
  refusing.add('server');

  await expect(wiring.stop()).rejects.toThrow('mqtt client refused its dispose');

  // * each client in reverse key order, each client participant in reverse kind order, the
  // gateway, the server, then each server participant in reverse kind order
  expect(disposed).toEqual([
    'amqp client',
    'mqttReport client',
    'mqtt client',
    'http client',
    'webSocket client',
    'amqp client participant',
    'mqtt client participant',
    'gateway',
    'server',
    'amqp server participant',
    'mqtt server participant',
  ]);
});
