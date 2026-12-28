// ── MQTT page ─────────────────────────────────────────────────────────────────

// A broker's client transport in Chromium, over MQTT.js's browser build, its link a WebSocket of
// subprotocol `mqtt` to the Mosquitto `BEAD_MQTT_WS_URL` names, calling each side's interop server
// through its name (spec 15.25 to 15.31); where none is given, skipped, saying so, or failed where
// `BEAD_MQTT_REQUIRED=1`. The C# server is built and started by .NET: where .NET is not installed,
// its half is skipped, saying so, or fails where `BEAD_INTEROP_REQUIRED=1`. Its adapter alone,
// through a relay that records its frames, sending each message as one. And what no page does: a TLS
// client certificate, which its browser chooses, refused as the adapter is built, and as the
// WebSocket and HTTP clients are.

// dependencies

import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, type Page, test } from '@playwright/test';
import { build } from 'esbuild';
import { type Packet, parser } from 'mqtt-packet';
import { WebSocketServer } from 'ws';
import { nodeBufferOf } from '../../src/transport/__tests__/fixtures';
import { createFrameRelay, unwholeOf } from '../../src/mqtt/__tests__/frame-relay';
import type { IMqttPageReport, IMqttPageTarget } from '../mqtt-page';
import { createNamedFront, PAGE_SERVER_NAMES } from './named-front';

// constants

const HOST = '127.0.0.1';

/** The package, where the TypeScript interop server runs from. */
const PACKAGE = fileURLToPath(new URL('../../', import.meta.url));

/** The C# side, beside the package, where its interop server runs from. */
const DOTNET = fileURLToPath(new URL('../../../dotnet/', import.meta.url));

/** Whether .NET answers, to build and start the C# server. */
const HAS_DOTNET = spawnSync('dotnet', ['--version'], { stdio: 'ignore' }).status === 0;

/** Whether the C# half must run: a path to the other side gone wrong then fails, not skips. */
const REQUIRED = process.env['BEAD_INTEROP_REQUIRED'] === '1';

// the broker's WebSocket the page links over, where one is given, and the run's password
const MQTT_WS_URL = process.env['BEAD_MQTT_WS_URL'];
const MQTT_PASSWORD = process.env['BEAD_MQTT_PASSWORD'] ?? '';
const IS_MQTT_REQUIRED = process.env['BEAD_MQTT_REQUIRED'] === '1';
const NO_BROKER = 'no broker: BEAD_MQTT_URL is not set (node tools/mqtt-broker.mjs start)';

/** Each side's interop server: how it starts, the name it serves alone, and whether it can here. */
const SERVERS = [
  {
    args: ['interop/serve.ts'],
    command: process.execPath,
    cwd: PACKAGE,
    isRunnable: true,
    label: 'TypeScript',
    name: 'interop-ts',
  },
  {
    args: ['run', '--project', 'interop/Bead.Interop.Server'],
    command: 'dotnet',
    cwd: DOTNET,
    isRunnable: HAS_DOTNET,
    label: 'C#',
    name: 'interop-cs',
  },
] as const;

// helpers

/** The page, its script bundled for the browser, MQTT.js's browser build among it; what closes it. */
const servePage = async () => {
  const { outputFiles } = await build({
    bundle: true,
    entryPoints: [fileURLToPath(new URL('../mqtt-page.ts', import.meta.url))],
    format: 'esm',
    logLevel: 'silent',
    platform: 'browser',
    write: false,
  });
  const script = outputFiles[0]?.contents ?? new Uint8Array();
  const server = createServer((request, reply) => {
    if (request.url === '/mqtt-page.js') {
      reply.writeHead(200, { 'content-type': 'text/javascript' });
      reply.end(script);

      return;
    }

    reply.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    reply.end('<!doctype html><script type="module" src="/mqtt-page.js"></script>');
  });

  server.listen(0, HOST);
  await once(server, 'listening');

  return {
    close: () => {
      server.close();
      server.closeAllConnections();
    },
    port: (server.address() as AddressInfo).port,
  };
};

/** An interop server, started over MQTT 5 with the run's broker, once it said its ports. */
const startServer = async ({
  args,
  command,
  cwd,
}: (typeof SERVERS)[number]): Promise<ChildProcessWithoutNullStreams> => {
  const server = spawn(command, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });

  server.stderr.pipe(process.stderr);

  for await (const line of createInterface({ input: server.stdout })) {
    try {
      const { httpPort } = JSON.parse(line) as { httpPort?: unknown };

      if (typeof httpPort === 'number') {
        return server;
      }
    } catch {
      // a line of the build's, before the server's
    }
  }

  throw new Error(`the ${command} interop server ended before it said its port`);
};

/** The page loaded, its script's functions on it. */
const loaded = async (browserPage: Page, port: number): Promise<void> => {
  await browserPage.goto(`http://${HOST}:${String(port)}/`);
  await browserPage.waitForFunction(() => {
    return 'callOverMqtt' in globalThis;
  });
};

// definition

for (const each of SERVERS) {
  test.describe(`a page over MQTT 5, against the ${each.label} server`, () => {
    test.skip(MQTT_WS_URL === undefined && !IS_MQTT_REQUIRED, NO_BROKER);
    test.skip(
      !each.isRunnable && !REQUIRED,
      'it builds and starts a .NET program, and .NET is not installed'
    );
    test.describe.configure({ mode: 'serial' });

    let served: Awaited<ReturnType<typeof servePage>> | undefined;
    let server: ChildProcessWithoutNullStreams | undefined;

    test.beforeAll(async () => {
      // the first run builds the C# server
      test.setTimeout(180_000);
      expect(MQTT_WS_URL, NO_BROKER).toBeDefined();

      if (!each.isRunnable) {
        throw new Error(
          'BEAD_INTEROP_REQUIRED=1 asks for the C# server, and .NET is not installed'
        );
      }

      served = await servePage();
      server = await startServer(each);
    });

    test.afterAll(async () => {
      served?.close();

      if (server !== undefined) {
        const exited = once(server, 'exit');

        server.stdin.end();
        await exited;
      }
    });

    test("a page links over a WebSocket of subprotocol mqtt, connects through the server's name and calls it, its credential in its DATA", async ({
      page,
    }) => {
      await loaded(page, served?.port ?? 0);

      const target: IMqttPageTarget = {
        id: 'ts-client',
        password: MQTT_PASSWORD,
        server: each.name,
        url: MQTT_WS_URL ?? '',
      };
      const report = await page.evaluate((given) => {
        const { callOverMqtt } = globalThis as unknown as {
          callOverMqtt: (on: IMqttPageTarget) => Promise<IMqttPageReport>;
        };

        return callOverMqtt(given);
      }, target);

      expect(report).toEqual({ echoed: { over: 'MQTT 5' }, isSecure: true, whoami: 'ada' });
    });
  });
}

test.describe('a page over MQTT 5, its own', () => {
  test('sends each WebSocket message to its broker as one binary frame, a burst past 64 KiB among them (spec 15.25)', async ({
    page,
  }) => {
    test.skip(MQTT_WS_URL === undefined && !IS_MQTT_REQUIRED, NO_BROKER);
    expect(MQTT_WS_URL, NO_BROKER).toBeDefined();

    await using relay = await createFrameRelay(MQTT_WS_URL ?? '');
    const served = await servePage();

    try {
      await loaded(page, served.port);

      const target = { id: 'fixture', password: MQTT_PASSWORD, url: relay.url };
      const report = await page.evaluate((given) => {
        const { burstOverMqtt } = globalThis as unknown as {
          burstOverMqtt: (on: typeof given) => Promise<Record<string, unknown>>;
        };

        return burstOverMqtt(given);
      }, target);
      const count = (report['heard'] as unknown[] | undefined)?.length ?? 0;

      // * what the page sent, each message one frame: none ends no message, none continues one
      expect(unwholeOf(relay.frames)).toEqual([]);
      expect(relay.frames.length).toBeGreaterThan(count);
      expect(report).toEqual({
        heard: Array.from({ length: count }, (_, index) => {
          return index;
        }),
        isLinked: true,
        taken: count,
      });
      expect(count).toBeGreaterThan(1);
    } finally {
      served.close();
    }
  });

  // docs/support.md, "An MQTT 5 burst of publications at most once asked in one turn"
  test("takes a page's burst of publications at most once though its broker reads nothing", async ({
    page,
  }) => {
    const served = await servePage();
    const broker = new WebSocketServer({ host: HOST, port: 0 });

    await once(broker, 'listening');
    broker.on('connection', (socket) => {
      socket.once('message', () => {
        socket.send(Uint8Array.of(0x20, 0x03, 0x00, 0x00, 0x00));
        socket.pause();
      });
    });

    try {
      await loaded(page, served.port);

      const taken = await page.evaluate(
        (given) => {
          const { holdOverMqtt } = globalThis as unknown as {
            holdOverMqtt: (on: typeof given) => Promise<number>;
          };

          return holdOverMqtt(given);
        },
        {
          id: 'page',
          password: 'secret',
          url: `ws://${HOST}:${String((broker.address() as AddressInfo).port)}/mqtt`,
        }
      );

      expect(taken).toBe(64);
    } finally {
      for (const socket of broker.clients) {
        socket.terminate();
      }

      broker.close();
      served.close();
    }
  });

  // spec 15.28
  test("takes no page's publication at most once its WebSocket was not given", async ({ page }) => {
    const served = await servePage();
    const broker = new WebSocketServer({ host: HOST, port: 0 });

    await once(broker, 'listening');
    broker.on('connection', (socket) => {
      socket.once('message', () => {
        socket.send(Uint8Array.of(0x20, 0x03, 0x00, 0x00, 0x00));
        socket.pause();
      });
    });

    try {
      await loaded(page, served.port);

      const told = await page.evaluate(
        (given) => {
          const { holdSmallOverMqtt } = globalThis as unknown as {
            holdSmallOverMqtt: (on: typeof given) => Promise<{ given: number; taken: number }>;
          };

          return holdSmallOverMqtt(given);
        },
        {
          id: 'page',
          password: 'secret',
          url: `ws://${HOST}:${String((broker.address() as AddressInfo).port)}/mqtt`,
        }
      );

      expect(told).toEqual({ given: 0, taken: 0 });
    } finally {
      for (const socket of broker.clients) {
        socket.terminate();
      }

      broker.close();
      served.close();
    }
  });

  // spec 15.26, 15.28
  test("hands on in a page each message its broker's close comes behind, none of them settled, and takes no publication at most once asked behind that close", async ({
    page,
  }) => {
    const served = await servePage();
    const read: number[] = [];
    // * a broker by hand: its messages and its close at once, its end of the connection only later, as
    // over a network
    const broker = createServer().on('upgrade', ({ headers }, connection) => {
      const key = String(headers['sec-websocket-key']);
      const accept = createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      const messages = [1, 2, 3].flatMap((messageId) => {
        const topic = Buffer.from('bead/i/ada');

        return [0x82, 0x12, 0x32, 0x10, 0x00, 0x0a, ...topic, 0x00, messageId, 0x00, 0x07];
      });

      connection.write(
        [
          'HTTP/1.1 101 Switching Protocols',
          'upgrade: websocket',
          'connection: upgrade',
          'sec-websocket-protocol: mqtt',
          `sec-websocket-accept: ${accept}\r\n\r\n`,
        ].join('\r\n')
      );
      connection.once('data', () => {
        connection.on('data', (bytes: Buffer) => {
          read.push(...bytes);
        });
        connection.write(
          Uint8Array.from([0x82, 5, 0x20, 0x03, 0, 0, 0, ...messages, 0x88, 0x02, 0x03, 0xe8])
        );
        setTimeout(() => {
          connection.end();
        }, 500);
      });
    });

    broker.listen(0, HOST);
    await once(broker, 'listening');

    try {
      await loaded(page, served.port);

      const report = await page.evaluate(
        (given) => {
          const { closeOverMqtt } = globalThis as unknown as {
            closeOverMqtt: (
              on: typeof given
            ) => Promise<{ asked: number; failed: number; heard: number; taken: number }>;
          };

          return closeOverMqtt(given);
        },
        {
          id: 'page',
          password: 'secret',
          url: `ws://${HOST}:${String((broker.address() as AddressInfo).port)}/mqtt`,
        }
      );

      expect(report.asked).toBeGreaterThan(0);
      expect
        .soft(report)
        .toEqual({ asked: report.asked, failed: report.asked, heard: 3, taken: 0 });
      // * its close alone, masked: no data frame behind its broker's
      expect([read[0], read.length]).toEqual([0x88, 8]);
    } finally {
      broker.close();
      broker.closeAllConnections();
      served.close();
    }
  });

  // spec 15.24, 15.26
  test("takes a page's burst of publications at most once before its stop, each read ahead of its DISCONNECT, though its browser slows its timers", async ({
    page,
  }) => {
    const served = await servePage();
    const broker = new WebSocketServer({ host: HOST, port: 0 });
    const read: Packet['cmd'][] = [];

    await once(broker, 'listening');
    broker.on('connection', (socket) => {
      const packets = parser({ protocolVersion: 5 });

      packets.on('packet', ({ cmd }: Packet) => {
        read.push(cmd);

        if (cmd === 'connect') {
          socket.send(Uint8Array.of(0x20, 0x03, 0x00, 0x00, 0x00));
        } else if (cmd === 'disconnect') {
          socket.close(1000);
        }
      });
      socket.on('message', (message) => {
        packets.parse(message as Buffer);
      });
    });

    try {
      await loaded(page, served.port);

      const report = await page.evaluate(
        (given) => {
          const { stopOverMqtt } = globalThis as unknown as {
            stopOverMqtt: (on: typeof given) => Promise<{ taken: number; took: number }>;
          };

          return stopOverMqtt(given);
        },
        {
          id: 'page',
          password: 'secret',
          url: `ws://${HOST}:${String((broker.address() as AddressInfo).port)}/mqtt`,
        }
      );

      expect(report.taken).toBe(256);
      expect(report.took).toBeLessThan(15_000);
      expect(read).toEqual([
        'connect',
        ...Array.from({ length: 256 }, () => {
          return 'publish';
        }),
        'disconnect',
      ]);
    } finally {
      for (const socket of broker.clients) {
        socket.terminate();
      }

      broker.close();
      served.close();
    }
  });

  // spec 15.25, 15.26
  test("ends a page's MQTT link on a text message, on its broker's DISCONNECT and on no subprotocol, its connection kept open", async ({
    page,
  }) => {
    const CONNACK = Uint8Array.of(0x20, 0x03, 0x00, 0x00, 0x00);
    const cases = [
      {
        downs: [false],
        failure:
          'the link of page went down: its broker sent a text WebSocket message, which MQTT never sends',
        isBinary: false,
        sent: Buffer.from('beat'),
      },
      {
        downs: [true],
        failure: 'the link of page was taken over',
        isBinary: true,
        sent: Uint8Array.of(0xe0, 0x01, 0x8e),
      },
      {
        downs: [],
        failure:
          "the link of page ended before its CONNACK: its broker's upgrade answered no subprotocol mqtt",
        isUnnamed: true,
        isBinary: true,
        sent: undefined,
      },
    ];
    const served = await servePage();

    try {
      await loaded(page, served.port);

      for (const { downs, failure, isBinary, isUnnamed = false, sent } of cases) {
        const packets: number[] = [];
        const closed: number[] = [];
        const broker = new WebSocketServer({ host: HOST, port: 0 });

        await once(broker, 'listening');
        broker.on('connection', (socket) => {
          socket.on('message', (data) => {
            const type = (nodeBufferOf(data)[0] ?? 0) >> 4;

            packets.push(type);

            if (type === 1) {
              socket.send(CONNACK);
            } else if (sent !== undefined) {
              socket.send(sent, { binary: isBinary });
            }
          });
          socket.on('close', (code) => {
            closed.push(code);
          });
        });

        try {
          const report = await page.evaluate(
            (given) => {
              const { endOverMqtt } = globalThis as unknown as {
                endOverMqtt: (on: typeof given) => Promise<{ downs: boolean[]; failure: string }>;
              };

              return endOverMqtt(given);
            },
            {
              id: 'page',
              isUnnamed,
              password: 'secret',
              url: `ws://${HOST}:${String((broker.address() as AddressInfo).port)}/mqtt`,
            }
          );

          expect(report).toEqual({ downs, failure: expect.stringContaining(failure) });
          // * no CONNECT where it chose no subprotocol, nor a DISCONNECT in any
          expect(packets).toEqual(isUnnamed ? [] : [1, 3]);
          await expect
            .poll(() => {
              return closed;
            })
            .toEqual([1000]);
        } finally {
          for (const socket of broker.clients) {
            socket.terminate();
          }

          broker.close();
        }
      }
    } finally {
      served.close();
    }
  });

  test('refuses a client certificate in a page, naming why', async ({ page }) => {
    const served = await servePage();

    try {
      await loaded(page, served.port);

      const refusal = await page.evaluate(() => {
        const { refuseCertificate } = globalThis as unknown as { refuseCertificate: () => string };

        return refuseCertificate();
      });

      expect(refusal).toBe(
        'a page chooses no TLS client certificate, its browser does: authenticate it by a password'
      );
    } finally {
      served.close();
    }
  });
  // spec 15.39
  test('refuses tls in a page, naming why', async ({ page }) => {
    const served = await servePage();

    try {
      await loaded(page, served.port);

      const refusals = await page.evaluate(() => {
        const { refuseTls } = globalThis as unknown as { refuseTls: () => string[] };

        return refuseTls();
      });

      expect(refusals).toEqual([
        'a page chooses no TLS client certificate, its browser does',
        'a page chooses no TLS client certificate, its browser does',
      ]);
    } finally {
      served.close();
    }
  });
  test('refuses mqtt and mqtts in a page, naming why', async ({ page }) => {
    const served = await servePage();

    try {
      await loaded(page, served.port);
      const refusals = await page.evaluate(() => {
        return (globalThis as unknown as { refuseTcp: () => string[] }).refuseTcp();
      });

      expect(refusals).toEqual([
        'a page opens no TCP connection: its MQTT 5 broker is reached over ws or wss',
        'a page opens no TCP connection: its MQTT 5 broker is reached over ws or wss',
      ]);
    } finally {
      served.close();
    }
  });

  // spec 13.4; docs/support.md, Differences
  test('a page leaves the TLS server name to its browser', async ({ browser, browserName }) => {
    const served = await servePage();
    const front = await createNamedFront();
    // * the leaf is under no root the browser trusts, and its check is not what this test reads
    const context = await browser.newContext({ ignoreHTTPSErrors: true });

    try {
      const page = await context.newPage();
      const urls: string[] = [];

      page.on('websocket', (socket) => {
        urls.push(socket.url());
      });
      await loaded(page, served.port);

      const authority = `localhost.:${String(front.port)}`;
      const report = await page.evaluate(
        (given) => {
          const { linkOverMqtt } = globalThis as unknown as {
            linkOverMqtt: (target: Omit<IMqttPageTarget, 'server'>) => Promise<IMqttPageReport>;
          };

          return linkOverMqtt(given);
        },
        { id: 'page', password: 'secret', url: `wss://${authority}/mqtt` }
      );

      expect([report, [...new Set(front.serverNames)], front.hosts, urls]).toEqual([
        { isSecure: true },
        [PAGE_SERVER_NAMES[browserName]],
        [authority],
        [`wss://${authority}/mqtt`],
      ]);
    } finally {
      await context.close();
      front.close();
      served.close();
    }
  });
});
