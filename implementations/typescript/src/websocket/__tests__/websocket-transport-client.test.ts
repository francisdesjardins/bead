import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer as createNodeServer, type Server } from 'node:http';
import { createSecureServer } from 'node:http2';
import { createServer as createTlsServer } from 'node:https';
import { createServer as createTcpServer, type AddressInfo, type Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { mock } from 'node:test';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { expect, test } from '@playwright/test';
import { WebSocket as WsClient, type WebSocket as WsWebSocket, WebSocketServer } from 'ws';
import { createRouterClient } from '../../router/router-client';
import { bytesOf } from '../../envelope/envelope';
import { type IClock, PLATFORM } from '../../runtime/clock';
import {
  CancelError,
  ConnectError,
  type Data,
  DisconnectError,
  type ITransportClient,
  PLATFORM_CLOCK,
  ProgrammerError,
  ReadyState,
  ReadyStateError,
  ReconnectError,
  TimeoutError,
  type TRANSPORT_CLIENT_EVENTS,
  type TransportClientEventMap,
} from '../../transport/transport-client';
import { dispose } from '../../transport/client-symbols';
import type { ITransportClientInternal } from '../../transport/client-types';
import * as constants from '../../transport/constants';
import { SOCKET_MARK } from '../send-queue';
import {
  DURATIONS,
  givenOf,
  isExcused,
  outcomeOf,
  refusalOf,
} from '../../runtime/__tests__/durations';
import {
  nodeBufferOf,
  allClosed,
  createTestClock,
  delaysOn,
  host,
  IMPLEMENTATIONS,
  portOf,
  reachedByLocalhost,
  sendRefusalOf,
  sockets,
  startServer,
  stopServer,
  trapUncaught,
} from '../../transport/__tests__/fixtures';
import {
  CLOSE_TIMEOUT,
  CONNECT_DEFAULTS,
  createWebSocketTransportClient,
  HEARTBEAT,
  MAXIMUM_MESSAGE_BYTES,
  MAXIMUM_MESSAGE_FRAMES,
  TRANSPORT_WEBSOCKET_BINARYTYPE,
  type IWebSocketConstructor,
  type IWebSocketTransportClientConnectOptions,
  type IWebSocketTransportClientOptions,
  type WebSocketTransportClient,
} from '../websocket-transport-client';
import type { TransportServerConnectionHandle } from '../../transport/server-types';
import { createWebSocketTransportServer } from '../websocket-transport-server';
import { hasIPv6Loopback } from '../../net/__tests__/addresses';
import { TLS_FIXTURE } from '../../net/__tests__/tls-fixture';
import {
  countsOf,
  type IPlayed,
  playCancelledAsItOpens,
  twoTurns,
  playCrossing,
  playFirstEnd,
  playReconnectDisposed,
  playReconnectionEnded,
  playReconnectTold,
  playUnarmedConnect,
  type StartPlayed,
  toldOf,
  twoSeconds,
} from '../../transport/__tests__/client-plays';
import { createFakeWebSocket } from './fake-websocket';
import { codesOf, createTlsFront, PKI, TLS_VERSIONS } from '../../net/__tests__/tls-front';
import type { HTTP2TestServer } from '../../http/__tests__/http-transport-server-fixtures';
import { VECTORS } from '../../envelope/__tests__/vectors';
import {
  type TestTcpSocket,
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

// spec 15.40
test('sends the path its pathname writes, octet for octet, in its upgrade', async () => {
  for (const [named, WebSocket] of IMPLEMENTATIONS) {
    const server = new WebSocketServer({ host, port: 0 });

    await once(server, 'listening');
    try {
      for (const [pathname, path] of [
        ['bead path ', '/bead%20path%20'],
        ['bead%41path', '/bead%41path'],
        ['bead|path', '/bead%7Cpath'],
        ['bead%zzpath', '/bead%25zzpath'],
        ['bead[path]%', '/bead%5Bpath%5D%25'],
        ['//bead', '//bead'],
        ['beadé"path', '/bead%C3%A9%22path'],
        ['a/../bead\\x', '/bead/x'],
        ['bead?x#y', '/bead%3Fx%23y'],
      ] as const) {
        await using client = createWebSocketTransportClient({ WebSocket });
        const connected = nextConnection(server);

        await client.connect({ host, pathname, port: (server.address() as AddressInfo).port });
        expect((await connected).url, `${named}, ${JSON.stringify(pathname)}`).toBe(path);
      }
    } finally {
      for (const socket of server.clients) {
        socket.terminate();
      }

      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
      await allClosed();
    }
  }
});

test('reads a message of frames past 64 KiB whose first came with its 101', async () => {
  for (const [, WebSocket] of IMPLEMENTATIONS) {
    const http = createNodeServer();
    const upgraded = Promise.withResolvers<Socket>();
    const payload = Buffer.alloc(200_000, 0x2a);
    const frame = Buffer.alloc(10);

    frame[0] = 0x82;
    frame[1] = 127;
    frame.writeBigUInt64BE(BigInt(payload.length), 2);
    http.on('upgrade', (request, socket) => {
      const accept = createHash('sha1')
        .update(`${request.headers['sec-websocket-key'] ?? ''}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      socket.write(
        Buffer.concat([
          Buffer.from(
            `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
          ),
          frame,
          payload.subarray(0, 1_000),
        ])
      );
      upgraded.resolve(socket as Socket);
    });
    http.listen(0, host);
    await once(http, 'listening');
    await using client = createWebSocketTransportClient({ WebSocket });
    const messages = Promise.withResolvers<Data>();
    const errors: Error[] = [];

    client.once('message', ({ data }) => {
      messages.resolve(data);
    });
    client.on('error', (error) => {
      errors.push(error);
    });
    let socket: Socket | undefined;

    try {
      await client.connect({ host, port: (http.address() as AddressInfo).port });
      socket = await upgraded.promise;
      socket.write(payload.subarray(1_000));
      expect(new Uint8Array((await messages.promise) as ArrayBuffer)).toEqual(
        new Uint8Array(payload)
      );
      expect(errors).toEqual([]);
    } finally {
      socket?.destroy();
      await new Promise<void>((resolve, reject) => {
        http.close((error) => {
          if (error === undefined) {
            resolve();
          } else {
            reject(error);
          }
        });
      });
    }
  }
});

test('a connect cancelled before its handshake changes nothing, and one cancelled during it ends closed', async () => {
  const fake = createFakeWebSocket();
  await using client = createWebSocketTransportClient({ WebSocket: fake.FakeWebSocket });

  await expect(
    client.connect({ host: '127.0.0.1', port: 8_080, signal: AbortSignal.abort() })
  ).rejects.toBeInstanceOf(CancelError);
  expect(client.isUninitialized()).toBe(true);
  expect(fake.sockets).toEqual([]);
  const cancelling = new AbortController();
  const connecting = client.connect({ host: '127.0.0.1', port: 8_080, signal: cancelling.signal });

  expect(fake.sockets).toHaveLength(1);
  cancelling.abort();
  await expect(connecting).rejects.toBeInstanceOf(CancelError);
  expect(client.isClosed()).toBe(true);
  expect(fake.sockets[0]?.readyState).toBe(3);
});

// docs/support.md
test('dials a port that Fetch blocks as its platform does', async () => {
  await using listener = await startCounting(true);
  const target = { host, port: listener.port };

  // * the platform's own WebSocket, the default, opens no socket; `ws` dials
  await using own = createWebSocketTransportClient();

  await expect(own.connect(target)).rejects.toThrow('1006');
  expect(listener.counted.sockets).toBe(0);

  await using given = createWebSocketTransportClient({ WebSocket: WsClient });

  await expect(given.connect(target)).rejects.toBeInstanceOf(ConnectError);
  expect(listener.counted.sockets).toBe(1);
});

test('its own close or dispose raises a clean close, not quick, on both ends', async () => {
  const server = await startServer();

  try {
    for (const ending of ['close', 'dispose']) {
      await using client = createWebSocketTransportClient({ WebSocket: WsClient });
      const connection = once(server, 'connection');
      const closed = nextEvent(client, 'close');

      await client.connect({ host, port: portOf(server) });
      const [socket] = (await connection) as [WsWebSocket];
      const peerClosed = once(socket, 'close');

      if (ending === 'close') {
        await client.disconnect();
      } else {
        await client[Symbol.asyncDispose]();
      }
      expect(await closed).toEqual([true, false]);
      expect((await peerClosed)[0]).toBe(1000);
      expect(client.isClosed()).toBe(true);
    }
  } finally {
    await stopServer(server);
  }
});

/** The drop only an implementation reaches, as the base and the transport use it. */
const drop = (client: ITransportClient<object, never>): void => {
  (client as ITransportClientInternal<object, never>)[dispose]();
};

/**
 * Whether a client carries a credential, and is secure, once a connect to `target` was tried — the
 * judgement made from the URL it was given, its socket refused.
 */
const judgedOf = async (target: { host: string; secured?: boolean; port?: number }) => {
  const client = createWebSocketTransportClient({
    // no constructor at all: the socket it would open is refused as it is made
    WebSocket: (() => {
      return undefined;
    }) as unknown as IWebSocketConstructor,
  });

  await client.connect({ port: 8_080, ...target }).catch(() => {});

  return [client.carries(BEARER), client.isSecure];
};

/**
 * `play` over the client of each implementation, a server and a client of it on the clock it gives,
 * for what every transport's client does; both at once, for their waits to run together.
 */
const playEach = async (play: (start: StartPlayed) => Promise<void>): Promise<void> => {
  await Promise.all(
    IMPLEMENTATIONS.map(([, WebSocket]) => {
      return play(async (clock?: IClock): Promise<IPlayed> => {
        const server = createWebSocketTransportServer({ WebSocketServer });
        const { port } = await server.start({ address: host, findOpenPort: true });
        const client = createWebSocketTransportClient({ clock, WebSocket });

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
      });
    })
  );
};

/** What a reconnection its signal ended rejects with, as both sides word it. */
const RECONNECTION_CANCELLED = Object.freeze({
  message: 'the reconnection was cancelled',
  name: 'CancelError',
});

// a bearer credential, as RFC 6750 §2.1 writes one
const BEARER = 'Bearer mF_9.B5f-4.1JqM';

// the words of a host's refusal, which name nothing of it (spec 13.4)
const NO_HOST = 'the host given is no host name a client dials';

const SUBPROTOCOL_REFUSAL = "a connect's subprotocols are tokens, no two alike in any ASCII case";

// the connect target refusals of the vectors this side plays: those no row excuses it from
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

/** `WebSocket`, its every construction noted by the URL it is given and the options beside it. */
const constructionsOf = (WebSocket: IWebSocketConstructor) => {
  const handed: { options: Record<string, unknown> | undefined; url: string }[] = [];
  const Spied = new Proxy(WebSocket, {
    construct: (target, given: unknown[]) => {
      handed.push({
        options: given[2] as Record<string, unknown> | undefined,
        url: String(given[0]),
      });

      return Reflect.construct(target, given) as object;
    },
  });

  return { handed, Spied };
};

const nextEvent = <K extends TRANSPORT_CLIENT_EVENTS>(
  client: WebSocketTransportClient,
  event: K
) => {
  return new Promise<TransportClientEventMap[K]>((resolve) => {
    client.once(event, (...params) => {
      resolve(params);
    });
  });
};

const nextConnection = (server: WebSocketServer) => {
  return new Promise<{ socket: WsWebSocket; url: string | undefined }>((resolve) => {
    server.once('connection', (socket, request) => {
      resolve({ socket, url: request.url });
    });
  });
};

const nextMessage = (server: WebSocketServer) => {
  return new Promise<{ data: Buffer; isBinary: boolean }>((resolve) => {
    server.once('connection', (socket) => {
      socket.once('message', (data, isBinary) => {
        resolve({ data: nodeBufferOf(data), isBinary });
      });
    });
  });
};

test('@francisdesjardins/bead/websocket-transport-client re-exports the WebSocket binary type', () => {
  expect(TRANSPORT_WEBSOCKET_BINARYTYPE).toBe(constants.TRANSPORT_WEBSOCKET_BINARYTYPE);
});

for (const [label, TrackedWebSocket] of IMPLEMENTATIONS satisfies readonly (readonly [
  string,
  IWebSocketConstructor,
])[]) {
  test.describe(`on ${label}`, () => {
    let server: WebSocketServer;
    let port: number;
    let client: WebSocketTransportClient;

    test.beforeEach(async () => {
      server = await startServer();
      port = portOf(server);
      client = createWebSocketTransportClient({ WebSocket: TrackedWebSocket });
    });

    test.afterEach(async () => {
      if (client.isOpen()) {
        await client.disconnect();
      }
      await stopServer(server);
      await allClosed();
    });

    test('refuses a replacement its close listener asks for before dispose completes', async () => {
      const closes: boolean[][] = [];
      const errors: Error[] = [];
      let replacement: Promise<unknown> | undefined;

      client.on('close', (...flags) => {
        closes.push(flags);
        replacement = client.connect({ host, port }).catch((reason: unknown) => {
          return reason;
        });
      });
      client.on('error', (error) => {
        errors.push(error);
      });
      await client.connect({ host, port });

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
        await expect
          .poll(() => {
            return server.clients.size;
          })
          .toBe(0);
      } finally {
        drop(client);
      }
    });

    test('cancels a reconnection whose last attempt closes before cancellation is checked', async () => {
      const cancelling = new AbortController();
      const reason = new Error('the attempt closes before the cancellation check');
      const closes: boolean[][] = [];
      const errors: Error[] = [];
      const closedAtServer: Promise<unknown>[] = [];

      server.on('connection', (socket) => {
        closedAtServer.push(once(socket, 'close'));
      });
      client.on('close', (...flags) => {
        closes.push(flags);
      });
      client.on('error', (error) => {
        errors.push(error);
      });
      await client.connect({ host, port });

      const connect = client.connect;
      let attempts = 0;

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

      await Promise.all(closedAtServer);
      expect(cancelled).toBeInstanceOf(CancelError);
      expect(cancelled).toMatchObject({ cause: reason, message: 'the reconnection was cancelled' });
      expect([attempts, client.isClosed(), closes, errors, server.clients.size]).toEqual([
        1,
        true,
        [[true, true]],
        [],
        0,
      ]);
      expect(closedAtServer).toHaveLength(2);
    });

    test.describe('WebSocketTransportClient #connect', () => {
      // spec 15.15
      test('resolves when connecting to a valid endpoint', async () => {
        await client.connect({ host, port });
        expect(client.isOpen()).toBe(true);
      });

      // spec 15.2
      test('writes no Origin on its upgrade', async () => {
        const upgraded = new Promise<string | undefined>((resolve) => {
          server.once('connection', (_socket, request) => {
            resolve(request.headers.origin);
          });
        });

        await client.connect({ host, port });

        // a page's browser writes its own, which the server judges; the client, none
        expect(await upgraded).toBeUndefined();
      });

      if (label === 'ws') {
        test('fails a 101 that names an extension it never offered', async () => {
          const http = createNodeServer();
          const upgraded = Promise.withResolvers<Socket>();

          // oxlint-disable-next-line bead/options-last -- Node's own, an `upgrade` listener's
          http.on('upgrade', (request, socket) => {
            const accept = createHash('sha1')
              .update(
                `${String(request.headers['sec-websocket-key'])}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`
              )
              .digest('base64');

            socket.on('error', () => {});
            // read on, so its end is heard
            socket.resume();
            socket.write(
              `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Extensions: permessage-deflate\r\n\r\n`
            );
            upgraded.resolve(socket as Socket);
          });
          http.listen(0, host);
          await once(http, 'listening');

          try {
            await expect(
              client.connect({ host, port: (http.address() as AddressInfo).port })
            ).rejects.toBeInstanceOf(ConnectError);
            expect(client.isClosed()).toBe(true);

            // its socket let go: Node's server keeps its own half open
            const socket = await upgraded.promise;

            if (!socket.readableEnded) {
              await once(socket, 'end');
            }
          } finally {
            (await upgraded.promise).destroy();
            await new Promise((resolve) => {
              http.close(resolve);
            });
          }
        });
      }

      // spec 15.2; WHATWG WebSockets §2.2
      test('fails its connect on a 101 that names none of the subprotocols it offered', async () => {
        const http = createNodeServer();
        const upgraded = Promise.withResolvers<Socket>();
        const offered = Promise.withResolvers<string | undefined>();

        // oxlint-disable-next-line bead/options-last -- Node's own, an `upgrade` listener's
        http.on('upgrade', (request, socket) => {
          const accept = createHash('sha1')
            .update(
              `${String(request.headers['sec-websocket-key'])}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`
            )
            .digest('base64');

          offered.resolve(request.headers['sec-websocket-protocol']);
          socket.on('error', () => {});
          socket.resume();
          socket.write(
            `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
          );
          upgraded.resolve(socket as Socket);
        });
        http.listen(0, host);
        await once(http, 'listening');

        try {
          await expect(
            client.connect({
              host,
              port: (http.address() as AddressInfo).port,
              protocols: ['chat', 'bead'],
            })
          ).rejects.toBeInstanceOf(ConnectError);
          expect([(await offered.promise)?.split(/ *, */), client.isClosed()]).toEqual([
            ['chat', 'bead'],
            true,
          ]);
        } finally {
          (await upgraded.promise).destroy();
          await new Promise((resolve) => {
            http.close(resolve);
          });
        }
      });

      // a 101 of the fields given, beside its Upgrade and its Sec-WebSocket-Accept
      const answeringUpgrade = async (fields: string) => {
        const http = createNodeServer();
        const upgraded = Promise.withResolvers<Socket>();

        // oxlint-disable-next-line bead/options-last -- Node's own, an `upgrade` listener's
        http.on('upgrade', (request, socket) => {
          const accept = createHash('sha1')
            .update(
              `${String(request.headers['sec-websocket-key'])}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`
            )
            .digest('base64');

          socket.on('error', () => {});
          socket.resume();
          socket.write(
            `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n${fields}\r\n`
          );
          upgraded.resolve(socket as Socket);
        });
        http.listen(0, host);
        await once(http, 'listening');

        return {
          [Symbol.asyncDispose]: async () => {
            (await upgraded.promise).destroy();
            await new Promise((resolve) => {
              http.close(resolve);
            });
          },
          port: (http.address() as AddressInfo).port,
          upgraded: upgraded.promise,
        };
      };

      // spec 15.2; RFC 6455 §4.1, §4.3, §11.3.4: one field line, equal to an offer byte for byte
      test('fails its connect on a 101 whose subprotocol is not one line equal to an offer, BEAD, bead twice or bead then chat', async () => {
        for (const lines of [
          'Sec-WebSocket-Protocol: BEAD\r\n',
          'Sec-WebSocket-Protocol: bead\r\nSec-WebSocket-Protocol: bead\r\n',
          'Sec-WebSocket-Protocol: bead\r\nSec-WebSocket-Protocol: chat\r\n',
        ]) {
          await using answering = await answeringUpgrade(`Connection: Upgrade\r\n${lines}`);

          await expect(
            client.connect({ host, port: answering.port, protocols: ['bead'] })
          ).rejects.toBeInstanceOf(ConnectError);
          expect(client.isClosed()).toBe(true);
        }
      });

      // spec 15.2: a client that offered none takes no field, an empty one included
      test('fails its connect on a 101 that carries a subprotocol field, an empty one, when it offered none', async () => {
        // ! Node 24's global WebSocket throws inside its own handshake on this 101, reading the
        // offers it did not send, and leaves the connect waiting; Node 26's fails it: a row of
        // docs/support.md
        test.skip(
          label !== 'ws' && Number(process.versions.node.split('.')[0]) < 26,
          "Node 24's global WebSocket throws inside its handshake"
        );
        await using answering = await answeringUpgrade(
          'Connection: Upgrade\r\nSec-WebSocket-Protocol: \r\n'
        );

        await expect(client.connect({ host, port: answering.port })).rejects.toBeInstanceOf(
          ConnectError
        );
        expect(client.isClosed()).toBe(true);
      });

      // RFC 6455 §4.1 and RFC 9110 §7.6.1 read `Connection` as a list of tokens: `ws` opens on one
      // that lists another beside upgrade, where the global WebSocket, .NET's client and tungstenite
      // refuse it; a row of docs/support.md
      const listingUpgrade = 'Connection: keep-alive, Upgrade\r\n';

      if (label === 'ws') {
        test('opens on a 101 whose Connection lists upgrade among other tokens', async () => {
          await using answering = await answeringUpgrade(listingUpgrade);

          await client.connect({ host, port: answering.port });
          expect(client.isOpen()).toBe(true);
          await client.disconnect({ isQuick: true });
        });
      } else {
        test('fails a 101 whose Connection lists upgrade among other tokens', async () => {
          await using answering = await answeringUpgrade(listingUpgrade);

          await expect(client.connect({ host, port: answering.port })).rejects.toBeInstanceOf(
            ConnectError
          );
          expect(client.isClosed()).toBe(true);
        });
      }

      if (label === 'ws') {
        test('offers no extension in its upgrade, permessage-deflate among them', async () => {
          const offer = Promise.withResolvers<string | string[] | undefined>();
          const refusing = await startServer({
            perMessageDeflate: true,
            verifyClient: (info, done) => {
              offer.resolve(info.req.headers['sec-websocket-extensions']);
              done(false, 503);
            },
          });

          try {
            await expect(client.connect({ host, port: portOf(refusing) })).rejects.toBeInstanceOf(
              ConnectError
            );
            expect(await offer.promise).toBeUndefined();
            expect(client.isClosed()).toBe(true);
          } finally {
            await stopServer(refusing);
          }
        });
      } else {
        test("leaves the global WebSocket's extension offer to its platform", async () => {
          const offers: (string | string[] | undefined)[] = [];
          const extensions: string[] = [];

          server.on('connection', (socket, request) => {
            offers.push(request.headers['sec-websocket-extensions']);
            extensions.push(socket.extensions);
          });

          const direct = new WebSocket(`ws://${host}:${String(port)}/`);

          try {
            await once(direct, 'open');
            await client.connect({ host, port });
            expect(offers).toHaveLength(2);
            expect(offers[1]).toEqual(offers[0]);
            expect(extensions).toEqual(['', '']);
            expect(direct.extensions).toBe('');
            expect(client.socket).toHaveProperty('extensions', '');
            expect(client.isOpen()).toBe(true);
          } finally {
            if (direct.readyState === WebSocket.OPEN) {
              const closed = once(direct, 'close');

              direct.close();
              await closed;
            } else {
              direct.close();
            }
          }
        });
      }

      test('throws what its socket threw when nothing listens, ending closed, and can connect again', async () => {
        await using closed = await closedPort();

        await expect(client.connect({ host, port: closed.port })).rejects.toBeInstanceOf(
          ConnectError
        );
        expect(client.isClosed()).toBe(true);
        await client.connect({ host, port });
        expect(client.isOpen()).toBe(true);
      });

      test('keeps the error the implementation reported as the ConnectError cause', async () => {
        await using closed = await closedPort();
        const connecting = client.connect({ host, port: closed.port });

        await expect(connecting).rejects.toBeInstanceOf(ConnectError);
        // ws reports the system's error; the global WebSocket a TypeError that says nothing more
        await expect(connecting).rejects.toHaveProperty(
          'cause',
          label === 'ws'
            ? expect.objectContaining({ code: 'ECONNREFUSED' })
            : expect.objectContaining({ message: '', name: 'TypeError' })
        );
        // * and says it, where the implementation told why no socket opened
        await expect(connecting).rejects.toThrow(
          label === 'ws' ? /^1006: connect ECONNREFUSED / : /^1006$/
        );
      });

      test('rejects with a ProgrammerError when connecting twice', async () => {
        // no host or no port, which its type requires and a caller in JavaScript may still leave
        // out: refused before anything moves
        for (const given of [{ port }, { host }, {}]) {
          await expect(
            client.connect(given as unknown as IWebSocketTransportClientConnectOptions)
          ).rejects.toThrow(
            new ProgrammerError('a connect names the host and the port it reaches')
          );
        }
        expect(client.isUninitialized()).toBe(true);
        await client.connect({ host, port });
        await expect(client.connect({ host, port })).rejects.toBeInstanceOf(ProgrammerError);
        expect(client.isOpen()).toBe(true);
      });

      test('rejects a second connect while the first is connecting, opening one socket only', async () => {
        const before = sockets.size;
        const first = client.connect({ host, port });

        await expect(client.connect({ host, port })).rejects.toBeInstanceOf(ProgrammerError);
        await first;

        expect(client.isOpen()).toBe(true);
        expect(sockets.size - before).toBe(1);
      });

      test('rejects a connect while reconnecting', async () => {
        const controller = new AbortController();

        await client.connect({ host, port });
        await client.disconnect();
        const reconnecting = client.reconnect({ delay: 60_000, signal: controller.signal });

        await expect(client.connect({ host, port })).rejects.toBeInstanceOf(ProgrammerError);

        controller.abort();
        await expect(reconnecting).rejects.toMatchObject(RECONNECTION_CANCELLED);
      });

      test('rejects a connect while a disconnect is pending', async () => {
        await client.connect({ host, port });
        const disconnecting = client.disconnect();

        await expect(client.connect({ host, port })).rejects.toBeInstanceOf(ProgrammerError);
        await disconnecting;
      });

      // spec 15.15
      test('throws a TimeoutException past its timeout, ending closed, and drops the socket that never finished its handshake', async () => {
        const pendingHandshakes: ((result: boolean) => void)[] = [];
        const gatedServer = await startServer({
          verifyClient: (_info, done) => {
            pendingHandshakes.push(done);
          },
        });
        // its timeout on the test clock, which alone moves it
        const clock = createTestClock();
        const timed = createWebSocketTransportClient({ clock, WebSocket: TrackedWebSocket });

        try {
          const connecting = timed.connect({ host, port: portOf(gatedServer), timeout: 100 });
          const refused = expect(connecting).rejects.toThrow(new TimeoutError(100));

          // its handshake held at the server
          await expect
            .poll(() => {
              return pendingHandshakes.length;
            })
            .toBe(1);
          await clock.tickAsync(100);
          await refused;

          expect(timed.isClosed()).toBe(true);
          expect(timed.socket).toBeNull();

          // the socket closes on its own, with the server still holding its handshake
          await allClosed();
        } finally {
          for (const done of pendingHandshakes) {
            done(false);
          }
          await stopServer(gatedServer);
        }
      });

      test('waits on its handshake without end with an infinite timeout until its token is cancelled', async () => {
        const pendingHandshakes: ((result: boolean) => void)[] = [];
        const gatedServer = await startServer({
          verifyClient: (_info, done) => {
            pendingHandshakes.push(done);
          },
        });
        const clock = createTestClock();
        const waiting = createWebSocketTransportClient({ clock, WebSocket: TrackedWebSocket });

        try {
          const controller = new AbortController();
          const connecting = waiting.connect({
            host,
            port: portOf(gatedServer),
            signal: controller.signal,
            timeout: Infinity,
          });
          const cancelled = expect(connecting).rejects.toBeInstanceOf(CancelError);

          await expect
            .poll(() => {
              return pendingHandshakes.length;
            })
            .toBe(1);

          // a day, where the 30 seconds a timeout left at its default would have passed: no timer
          // armed, and still connecting
          await clock.tickAsync(86_400_000);

          expect([waiting.isConnecting(), delaysOn(clock)]).toEqual([true, []]);

          controller.abort('why');
          await cancelled;

          expect(waiting.isClosed()).toBe(true);
        } finally {
          for (const done of pendingHandshakes) {
            done(false);
          }
          await stopServer(gatedServer);
        }
      });

      // spec 15.15
      test('rejects with a CancelError, CLOSED, when its signal aborts during the handshake', async () => {
        const pendingHandshakes: ((result: boolean) => void)[] = [];
        const gatedServer = await startServer({
          verifyClient: (_info, done) => {
            pendingHandshakes.push(done);
          },
        });

        try {
          const controller = new AbortController();
          const connecting = client.connect({
            host,
            port: portOf(gatedServer),
            signal: controller.signal,
            timeout: Infinity,
          });
          controller.abort('why');

          await expect(connecting).rejects.toBeInstanceOf(CancelError);
          await expect(connecting).rejects.toHaveProperty('cause', 'why');
          expect(client.isClosed()).toBe(true);
          expect(client.socket).toBeNull();
          await allClosed();

          // * and by a localhost name, its handshake reached over the loopback's race (spec 13.4)
          const named = new AbortController();
          const held = pendingHandshakes.length;
          const connectingByName = client.connect({
            host: 'localhost',
            port: portOf(gatedServer),
            signal: named.signal,
            timeout: Infinity,
          });

          await expect
            .poll(() => {
              return pendingHandshakes.length;
            })
            .toBe(held + 1);
          named.abort('why');

          await expect(connectingByName).rejects.toBeInstanceOf(CancelError);
          expect(client.isClosed()).toBe(true);
          await allClosed();
        } finally {
          for (const done of pendingHandshakes) {
            done(false);
          }
          await stopServer(gatedServer);
        }
      });

      // spec 15.15
      test('dispose async while connecting fails the connect, ending closed, and closes its socket', async () => {
        const pendingHandshakes: ((result: boolean) => void)[] = [];
        const gatedServer = await startServer({
          verifyClient: (_info, done) => {
            pendingHandshakes.push(done);
          },
        });

        try {
          const connecting = client.connect({ host, port: portOf(gatedServer), timeout: Infinity });
          drop(client);

          await expect(connecting).rejects.toBeInstanceOf(ConnectError);
          expect(client.isClosed()).toBe(true);
          await allClosed();
        } finally {
          for (const done of pendingHandshakes) {
            done(false);
          }
          await stopServer(gatedServer);
        }
      });

      test('passes the protocols to the handshake', async () => {
        const connection = nextConnection(server);
        await client.connect({ host, port, protocols: ['echo'] });
        expect((await connection).socket.protocol).toBe('echo');
      });

      test('offers its protocols in the handshake', async () => {
        const offered = Promise.withResolvers<string[]>();
        const name = 'sec-websocket-protocol';
        let answer: ((taken: boolean) => void) | undefined;
        const held = await startServer({
          verifyClient: (info, done) => {
            answer = done;
            const fields = info.req.rawHeaders;
            offered.resolve(
              fields.flatMap((field, index) => {
                const value = fields[index + 1];
                return index % 2 === 0 && field.toLowerCase() === name && value !== undefined
                  ? [value]
                  : [];
              })
            );
          },
        });
        const controller = new AbortController();
        try {
          const connecting = client.connect({
            host,
            port: portOf(held),
            protocols: ['v2.echo', 'echo'],
            signal: controller.signal,
          });
          const cancelled = expect(connecting).rejects.toBeInstanceOf(CancelError);

          const lines = await offered.promise;
          expect(lines).toHaveLength(1);
          expect(
            lines[0]?.split(',').map((token) => {
              return token.trim();
            })
          ).toEqual(['v2.echo', 'echo']);
          controller.abort();
          await cancelled;
          expect(client.isClosed()).toBe(true);
        } finally {
          answer?.(false);
          await stopServer(held);
        }
      });

      for (const [pathname, expected] of [
        ['rpc', '/rpc'],
        ['/rpc', '/rpc'],
        [undefined, '/'],
      ] as const) {
        test.describe(`with pathname ${pathname === undefined ? 'undefined' : `"${pathname}"`}`, () => {
          test('requests the path its pathname names', async () => {
            const connection = nextConnection(server);
            await client.connect({ host, port, pathname });
            expect((await connection).url).toBe(expected);
          });
        });
      }

      test('asks for wss when secured', async () => {
        await using closed = await closedPort();

        await expect(
          client.connect({ host, port: closed.port, secured: true })
        ).rejects.toBeInstanceOf(ConnectError);

        expect([...sockets.keys()].at(-1)?.url).toMatch(/^wss:\/\/127\.0\.0\.1:\d+\/$/);

        const hello = Promise.withResolvers<number>();
        let peer: Socket | undefined;
        const listener = createTcpServer((socket) => {
          peer = socket;
          socket.once('data', (bytes: Buffer) => {
            hello.resolve(bytes[0] ?? -1);
          });
          socket.on('error', () => {});
        });

        listener.listen(0, host);
        await once(listener, 'listening');

        const controller = new AbortController();
        const connecting = client
          .connect({
            host,
            port: (listener.address() as AddressInfo).port,
            secured: true,
            signal: controller.signal,
          })
          .catch((reason: unknown) => {
            return reason;
          });

        try {
          expect(await hello.promise).toBe(0x16);
          controller.abort();
          expect(await connecting).toBeInstanceOf(CancelError);
        } finally {
          peer?.destroy();
          await new Promise<void>((resolve) => {
            listener.close(() => {
              resolve();
            });
          });
        }

        // a real upgrade and binary messages in both directions, under the fixture's certificate
        const roots = getCACertificates('default');
        const secured = createTlsServer({ ...TLS_FIXTURE, ALPNProtocols: ['http/1.1'] });
        const websocket = new WebSocketServer({ server: secured });

        setDefaultCACertificates([...roots, TLS_FIXTURE.cert]);
        secured.listen(0, host);
        await once(secured, 'listening');

        try {
          const connection = nextConnection(websocket);
          const message = nextMessage(websocket);

          await client.connect({
            host,
            port: (secured.address() as AddressInfo).port,
            secured: true,
          });
          await client.send({ data: Buffer.from('hello') });
          expect(await message).toEqual({ data: Buffer.from('hello'), isBinary: true });

          const heard = nextEvent(client, 'message');

          (await connection).socket.send(Buffer.from('again'));
          expect(new Uint8Array((await heard)[0].data as ArrayBuffer)).toEqual(
            new Uint8Array(Buffer.from('again'))
          );
          expect(client.isSecure).toBe(true);
          await client.disconnect();
        } finally {
          await stopServer(websocket);
          await new Promise<void>((resolve) => {
            secured.close(() => {
              resolve();
            });
          });
          setDefaultCACertificates(roots);
        }
      });
    });

    test.describe('WebSocketTransportClient #send', () => {
      const payloads: [string, () => Data][] = [
        [
          'ArrayBuffer',
          () => {
            return new TextEncoder().encode('hello').buffer;
          },
        ],
        [
          'Uint8Array',
          () => {
            return new TextEncoder().encode('hello');
          },
        ],
        [
          'Blob',
          () => {
            return new Blob(['hello']);
          },
        ],
      ];

      for (const [kind, payload] of payloads) {
        test(`delivers a ${kind}`, async () => {
          const received = nextMessage(server);

          await client.connect({ host, port });
          await client.send({ data: payload() });

          const { data, isBinary } = await received;
          expect(data.toString()).toBe('hello');
          expect(isBinary).toBe(true);
        });
      }

      test('carries no credential: the envelope alone goes', async () => {
        const received = nextMessage(server);

        await client.connect({ host, port });
        await client.send({
          credential: 'Bearer mF_9.B5f-4.1JqM',
          data: new TextEncoder().encode('hello'),
        });

        const { data, isBinary } = await received;
        expect([isBinary, data.toString()]).toEqual([true, 'hello']);
      });

      // debugging 9.7
      test('rejects with a DisconnectError after disconnecting', async () => {
        await client.connect({ host, port });
        await client.disconnect();
        await expect(client.send({ data: Uint8Array.of(1) })).rejects.toBeInstanceOf(
          DisconnectError
        );
      });

      test('delivers a fragmented message whole then the next message separately', async () => {
        server.once('connection', (socket) => {
          socket.send(Uint8Array.of(1, 2), { fin: false });
          socket.send(Uint8Array.of(3), { fin: true });
          socket.send(Uint8Array.of(4));
        });
        const messages: number[][] = [];
        const both = new Promise<void>((resolve) => {
          client.on('message', ({ data }) => {
            expect(data).toBeInstanceOf(ArrayBuffer);
            messages.push([...new Uint8Array(data as ArrayBuffer)]);
            if (messages.length === 2) {
              resolve();
            }
          });
        });

        await client.connect({ host, port });
        await both;

        expect(messages).toEqual([[1, 2, 3], [4]]);
      });
    });

    test.describe('WebSocketTransportClient "message" event', () => {
      test('emits what the server sends, text as text, binary as bytes', async () => {
        server.once('connection', (socket) => {
          socket.send('text');
          socket.send(Buffer.from('binary'));
        });

        const messages: unknown[] = [];
        const both = new Promise<void>((resolve) => {
          client.on('message', ({ data }) => {
            messages.push(data);
            if (messages.length === 2) {
              resolve();
            }
          });
        });

        await client.connect({ host, port });
        await both;

        expect(messages[0]).toBe('text');
        expect(messages[1]).toBeInstanceOf(ArrayBuffer);
        expect(new TextDecoder().decode(messages[1] as ArrayBuffer)).toBe('binary');
      });

      test('an undefined binaryType still delivers an ArrayBuffer', async () => {
        client = createWebSocketTransportClient({
          WebSocket: TrackedWebSocket,
          binaryType: undefined,
        });
        server.once('connection', (socket) => {
          socket.send(Buffer.from('binary'));
        });

        const message = nextEvent(client, 'message');
        await client.connect({ host, port });
        const [{ data }] = await message;

        expect(data).toBeInstanceOf(ArrayBuffer);
      });

      test('delivers binary as a Blob with binaryType "blob"', async () => {
        client = createWebSocketTransportClient({
          WebSocket: TrackedWebSocket,
          binaryType: 'blob',
        });
        server.once('connection', (socket) => {
          socket.send(Buffer.from('binary'));
        });

        const message = nextEvent(client, 'message');
        await client.connect({ host, port });
        const [{ data }] = await message;

        expect(data).toBeInstanceOf(Blob);
        expect(await (data as Blob).text()).toBe('binary');
      });

      test('echoes a round trip', async () => {
        server.on('connection', (socket) => {
          socket.on('message', (data, isBinary) => {
            socket.send(data, { binary: isBinary });
          });
        });

        await client.connect({ host, port });
        const echoed = nextEvent(client, 'message');
        await client.send({ data: Uint8Array.of(1, 2) });

        const [{ data }] = await echoed;

        expect([...new Uint8Array(data as ArrayBuffer)]).toEqual([1, 2]);
      });

      test('hears the next message after a message listener throws, the throw reported', async () => {
        const thrown = new Error('a message listener that throws');
        const reported: Error[] = [];
        const messages: unknown[] = [];

        server.once('connection', (socket) => {
          socket.send('first');
          socket.send(Uint8Array.of(1));
          socket.send('second');
          socket.send(Uint8Array.of(2));
        });
        client.once('message', () => {
          throw thrown;
        });
        client.on('error', (error) => {
          reported.push(error);
        });

        const both = new Promise<void>((resolve) => {
          client.on('message', ({ data }) => {
            messages.push(data);
            if (messages.length === 4) {
              resolve();
            }
          });
        });

        await client.connect({ host, port });
        await both;

        expect(messages).toEqual([
          'first',
          expect.any(ArrayBuffer),
          'second',
          expect.any(ArrayBuffer),
        ]);
        expect([...new Uint8Array(messages[1] as ArrayBuffer)]).toEqual([1]);
        expect([...new Uint8Array(messages[3] as ArrayBuffer)]).toEqual([2]);
        expect(reported).toHaveLength(1);
        expect(reported[0]).toBe(thrown);
        expect(client.isOpen()).toBe(true);
      });

      test('emits no message once a disconnect has begun', async () => {
        const messages: unknown[] = [];
        client.on('message', ({ data }) => {
          messages.push(data);
        });

        await client.connect({ host, port });
        client.socket!.onmessage!({ data: 'early' });

        const disconnecting = client.disconnect();
        client.socket!.onmessage!({ data: 'late' });
        await disconnecting;

        expect(messages).toEqual(['early']);
      });
    });

    test.describe('WebSocketTransportClient #disconnect', () => {
      test('resolves when disconnecting', async () => {
        await client.connect({ host, port });
        await client.disconnect();
        expect(client.isClosed()).toBe(true);
      });

      // debugging 9.7
      test('refuses a close before it connects and once closed', async () => {
        // a lifecycle operation, refused by its ready state in every state but open
        for (const disconnectOptions of [undefined, { isQuick: true }]) {
          await expect(client.disconnect(disconnectOptions)).rejects.toMatchObject({
            got: ReadyState.UNINITIALIZED,
            message: 'the transport client is uninitialized, not open',
            name: 'ReadyStateError',
          });
        }

        await client.connect({ host, port });
        await client.disconnect();

        for (const disconnectOptions of [undefined, { isQuick: true }]) {
          await expect(client.disconnect(disconnectOptions)).rejects.toMatchObject({
            got: ReadyState.CLOSED,
            message: 'the transport client is closed, not open',
            name: 'ReadyStateError',
          });
        }
      });

      test('emits "close" with wasClean=true and wasQuick=false when the client disconnects', async () => {
        const closed = nextEvent(client, 'close');
        const connection = nextConnection(server);

        await client.connect({ host, port });

        const { socket } = await connection;
        const serverClosed = once(socket, 'close');

        await client.disconnect();

        expect(await closed).toEqual([true, false]);
        expect(client.isClosed()).toBe(true);
        // its 1000, at the server's end too
        expect((await serverClosed)[0]).toBe(1000);
      });

      test('says a quick close was quick and settles it without waiting on the server', async () => {
        const closed = nextEvent(client, 'close');

        let connections = 0;

        server.on('connection', () => {
          connections += 1;
        });
        await client.connect({ host, port });

        // * it ends at its tell: a listener of `close` that connects again keeps its connect
        let connecting: Promise<void> | undefined;

        client.once('close', () => {
          connecting = client.connect({ host, port });
        });
        await client.disconnect({ isClean: true, isQuick: true });
        expect(client.isConnecting()).toBe(true);
        await expect(client.connect({ host, port })).rejects.toThrow(
          new ProgrammerError('the transport client is already connecting')
        );
        expect(await closed).toEqual([true, true]);
        expect(connecting).toBeDefined();
        await connecting;
        expect(client.isOpen()).toBe(true);
        expect(connections).toBe(2);
      });

      test('says a close the server made was neither clean nor quick and refuses a send after it', async () => {
        const closed = nextEvent(client, 'close');

        await client.connect({ host, port });
        for (const socket of server.clients) {
          socket.close();
        }

        expect(await closed).toEqual([false, false]);
        expect(client.isClosed()).toBe(true);
        await expect(client.send({ data: Uint8Array.of(1) })).rejects.toBeInstanceOf(
          DisconnectError
        );
      });

      test('a drop during a close settles it without a close, a second close refused meanwhile, and it can connect again', async () => {
        const closes: unknown[] = [];

        client.on('close', (...params) => {
          closes.push(params);
        });

        await client.connect({ host, port });
        const disconnecting = client.disconnect();
        await expect(client.disconnect()).rejects.toMatchObject({
          name: 'ReadyStateError',
          got: ReadyState.CLOSING,
        });
        drop(client);

        await disconnecting;
        // * past Node's one-second check of its connections, so a close told late is seen
        await sleep(1_100);
        // dropped, not closed by a handshake
        expect(closes).toEqual([]);
        expect(client.isClosed()).toBe(true);

        await client.connect({ host, port });
        expect(client.isOpen()).toBe(true);
      });

      test('an explicit undefined disconnect option falls back to its default', async () => {
        const closed = nextEvent(client, 'close');

        await client.connect({ host, port });
        await client.disconnect({ isClean: undefined, isQuick: undefined });

        expect(await closed).toEqual([true, false]);
      });

      test('a drop on a client never connected does nothing', () => {
        expect(() => {
          drop(client);
        }).not.toThrow();
        expect(client.isUninitialized()).toBe(true);
      });

      test('a dispose on a client never connected leaves it closed, refusing a send and a connect', async () => {
        await client[Symbol.asyncDispose]();

        expect(client.isClosed()).toBe(true);
        await expect(client.send({ data: Uint8Array.of(1) })).rejects.toThrow(
          new DisconnectError('the transport client is closed, not open')
        );
        await expect(client.connect({ host, port })).rejects.toThrow(
          new ProgrammerError('the transport client is disposed')
        );
      });

      test('a drop on an open client leaves it closed, refusing a send, and ready to connect again', async () => {
        await client.connect({ host, port });
        drop(client);

        expect(client.isClosed()).toBe(true);
        await expect(client.send({ data: Uint8Array.of(1) })).rejects.toBeInstanceOf(
          DisconnectError
        );

        await client.connect({ host, port });
        expect(client.isOpen()).toBe(true);
      });

      // spec 15.15
      test('a dispose on an open client leaves it closed, refusing a send and a connect', async () => {
        await client.connect({ host, port });
        await client[Symbol.asyncDispose]();

        expect(client.isClosed()).toBe(true);
        await expect(client.send({ data: Uint8Array.of(1) })).rejects.toBeInstanceOf(
          DisconnectError
        );
        await expect(client.connect({ host, port })).rejects.toThrow(
          new ProgrammerError('the transport client is disposed')
        );
        expect(client.isClosed()).toBe(true);
      });

      // spec 15.15
      test('a dispose during a close settles it, its close told once, a second close refused meanwhile, and a connect after it refused', async () => {
        const closes: unknown[] = [];

        client.on('close', (...params) => {
          closes.push(params);
        });

        await client.connect({ host, port });
        const disconnecting = client.disconnect();
        await expect(client.disconnect()).rejects.toMatchObject({
          name: 'ReadyStateError',
          got: ReadyState.CLOSING,
        });
        const disposing = client[Symbol.asyncDispose]();

        await disconnecting;
        await disposing;
        // * past Node's one-second check of its connections, so a close told late is seen
        await sleep(1_100);
        // cut short by the dispose, which tells its close once
        expect(closes).toEqual([[true, false]]);
        expect(client.isClosed()).toBe(true);

        await expect(client.connect({ host, port })).rejects.toThrow(
          new ProgrammerError('the transport client is disposed')
        );
        expect(client.isClosed()).toBe(true);
      });
    });

    test.describe('WebSocketTransportClient #reconnect', () => {
      test('says whether it is open, through its connect, its reconnection and its close', async () => {
        const reconnecting: boolean[] = [];
        client.on('reconnect', () => {
          reconnecting.push(client.isOpen());
        });

        expect(client.isOpen()).toBe(false);
        await client.connect({ host, port });
        expect(client.isOpen()).toBe(true);
        await client.reconnect();
        expect(client.isOpen()).toBe(true);
        expect(reconnecting).toEqual([false]);
        await client.disconnect();
        expect(client.isOpen()).toBe(false);
      });

      test('reconnects after a disconnect', async () => {
        await client.connect({ host, port });
        await client.disconnect();
        await client.reconnect({ delay: 10, maximumAttempts: 1 });
        expect(client.isOpen()).toBe(true);
      });

      test('reconnects though a reconnect listener throws, the throw reported, the next listener told', async () => {
        const reported: Error[] = [];
        let told = 0;

        client.on('reconnect', () => {
          throw new Error('a reconnect listener that throws');
        });
        client.on('reconnect', () => {
          told += 1;
        });
        client.on('error', (error) => {
          reported.push(error);
        });

        await client.connect({ host, port });
        await client.disconnect();
        await client.reconnect({ delay: 10, maximumAttempts: 1 });

        expect(client.isOpen()).toBe(true);
        expect(told).toBe(1);
        expect(
          reported.map((error) => {
            return error.message;
          })
        ).toEqual(['a reconnect listener that throws']);
      });

      test('reconnects an open client without raising a close, its replaced connection closed at the server', async () => {
        let closeCount = 0;
        client.on('close', () => {
          closeCount += 1;
        });

        await client.connect({ host, port });
        const previous = [...server.clients][0];
        expect(previous).toBeDefined();
        const previousClosed = previous === undefined ? Promise.resolve() : once(previous, 'close');
        await client.reconnect({ delay: 10 });
        await previousClosed;

        expect(client.isOpen()).toBe(true);
        expect(closeCount).toBe(0);
        expect(previous?.readyState).toBe(WsClient.CLOSED);
      });

      test('reconnects to the target of the last accepted connect', async () => {
        let connectionCount = 0;
        server.on('connection', () => {
          connectionCount += 1;
        });

        await client.connect({ host, port });
        await expect(client.connect({ host, port: port + 1 })).rejects.toBeInstanceOf(
          ProgrammerError
        );
        await client.reconnect({ delay: 0 });

        expect(client.isOpen()).toBe(true);
        expect(connectionCount).toBe(2);
      });

      test('rejects while a disconnect is pending', async () => {
        await client.connect({ host, port });
        const disconnecting = client.disconnect();

        await expect(client.reconnect()).rejects.toThrow(
          'the transport client cannot reconnect while closing'
        );
        await disconnecting;
      });

      test('rejects while a connect is pending, and that connect still opens', async () => {
        await client.connect({ host, port });
        await client.disconnect();

        const connecting = client.connect({ host, port });

        await expect(client.reconnect()).rejects.toBeInstanceOf(ProgrammerError);
        await connecting;
        expect(client.isOpen()).toBe(true);
      });

      // spec 1.4
      test('refuses a fixed delay out of bounds as reconnect is called, nothing changed', async () => {
        const aborted = AbortSignal.abort();
        const told: string[] = [];
        let connectionCount = 0;

        server.on('connection', () => {
          connectionCount += 1;
        });
        await client.connect({ host, port });
        client.on('reconnect', () => {
          told.push('reconnect');
        });
        client.on('close', () => {
          told.push('close');
        });

        // * refused as it is called: after its state's guards, before its signal
        for (const [delay, written] of [
          [0.4, '0.4'],
          [2 ** 31, '2147483648'],
          [Infinity, 'Infinity'],
        ] as const) {
          await expect(client.reconnect({ delay, signal: aborted }), written).rejects.toThrow(
            new ProgrammerError(
              `a delay is 0 for at once, or a number of milliseconds from 1 to 2147483647, not ${written}`
            )
          );
        }

        // nothing changed: open, no connection drawn, no reconnect told and no close
        expect([client.isOpen(), connectionCount, told]).toEqual([true, 1, []]);

        // its state's guards first: a client never connected says so
        await using never = createWebSocketTransportClient({ WebSocket: TrackedWebSocket });

        await expect(never.reconnect({ delay: Infinity })).rejects.toThrow(
          new ProgrammerError('the transport client was never connected')
        );
      });

      test('cancels a reconnection before its first attempt when its start listener cancels', async () => {
        const cancelling = new AbortController();
        const told: string[] = [];
        let connectionCount = 0;

        server.on('connection', () => {
          connectionCount += 1;
        });
        client.on('close', () => {
          told.push('close');
        });
        client.on('reconnect', () => {
          told.push('reconnect');
          cancelling.abort();
        });
        await client.connect({ host, port });
        await expect(
          client.reconnect({ delay: 0, maximumAttempts: 1, signal: cancelling.signal })
        ).rejects.toMatchObject(RECONNECTION_CANCELLED);
        // the connection it replaced let go of, which its server hears
        await expect
          .poll(() => {
            return server.clients.size;
          })
          .toBe(0);

        // its start told and no close, no attempt made
        expect([client.isClosed(), told, connectionCount]).toEqual([true, ['reconnect'], 1]);
      });

      test('throws a ReconnectException from what its socket threw when the server is gone', async () => {
        const failed = new Promise<unknown>((resolve) => {
          client.once('close', () => {
            client.reconnect({ maximumAttempts: 1 }).then(resolve, resolve);
          });
        });
        await client.connect({ host, port });
        // * stop listening before its close reaches the client, as a transport stop does
        const stopping = new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        });
        for (const socket of server.clients) {
          socket.close(1000);
        }
        await stopping;
        const failure = await failed;

        expect(failure).toBeInstanceOf(ReconnectError);
        expect((failure as ReconnectError).cause).toBeInstanceOf(ConnectError);
        expect(client.isClosed()).toBe(true);
      });

      test('rejects with a ReconnectError caused by a ConnectError when the server is gone', async () => {
        await using refused = await closedPort();
        const closed = new Promise<void>((resolve) => {
          client.once('close', () => {
            resolve();
          });
        });

        await client.connect({ host, port });
        await stopServer(server);
        await closed;
        await expect(client.connect({ host, port: refused.port })).rejects.toBeInstanceOf(
          ConnectError
        );

        const reason = await client
          .reconnect({ delay: 10, maximumAttempts: 2 })
          .catch((error: unknown) => {
            return error;
          });

        expect(reason).toBeInstanceOf(ReconnectError);
        expect((reason as ReconnectError).cause).toBeInstanceOf(ConnectError);
        expect(client.isClosed()).toBe(true);
      });
    });

    test.describe('WebSocketTransportClient ReadyState', () => {
      test('holds one ready state at a time from uninitialized to closed', async () => {
        const states = () => {
          return {
            closed: client.isClosed(),
            closing: client.isClosing(),
            connecting: client.isConnecting(),
            open: client.isOpen(),
            reconnecting: client.isReconnecting(),
            uninitialized: client.isUninitialized(),
          };
        };
        const only = (key: keyof ReturnType<typeof states>) => {
          return {
            ...Object.fromEntries(
              Object.keys(states()).map((k) => {
                return [k, false];
              })
            ),
            [key]: true,
          };
        };

        expect(states()).toEqual(only('uninitialized'));

        const connecting = client.connect({ host, port });
        expect(states()).toEqual(only('connecting'));

        await connecting;
        expect(states()).toEqual(only('open'));

        const disconnecting = client.disconnect();
        expect(states()).toEqual(only('closing'));

        await disconnecting;
        expect(states()).toEqual(only('closed'));
      });
    });
  });
}

test.describe('WebSocketTransportClient, with a scripted WebSocket', () => {
  // ! spec 15.2: a page's WebSocket in Firefox goes on over a 101 that names none of the
  // subprotocols it offered, its `protocol` empty, and reads a case apart; a socket's protocol
  // that is none it offered fails the connect
  test('fails its connect on a socket whose protocol is none it offered, empty or BEAD, and opens on one it offered', async () => {
    const { FakeWebSocket, sockets } = createFakeWebSocket();
    const client = createWebSocketTransportClient({ WebSocket: FakeWebSocket });

    for (const protocol of ['', 'BEAD']) {
      const connecting = client.connect({ host: 'h', port: 1, protocols: ['chat', 'bead'] });
      const socket = sockets.at(-1);

      if (socket !== undefined) {
        socket.protocol = protocol;
      }
      socket?.fireOpen();

      await expect(connecting).rejects.toThrow(ConnectError);
      await expect(connecting).rejects.toThrow('names none of the subprotocols offered');
      expect([client.isClosed(), socket?.closeCodes]).toEqual([true, [undefined]]);
    }

    const opening = client.connect({ host: 'h', port: 1, protocols: ['chat', 'bead'] });
    const socket = sockets.at(-1);

    if (socket !== undefined) {
      socket.protocol = 'bead';
    }
    socket?.fireOpen();
    await opening;

    expect(client.isOpen()).toBe(true);
  });

  test('keeps the cause an error event carries, and names the close by its reason', async () => {
    const { FakeWebSocket, sockets } = createFakeWebSocket();
    const client = createWebSocketTransportClient({ WebSocket: FakeWebSocket });
    const cause = new Error('ECONNREFUSED');

    const connecting = client.connect({ host: 'h', port: 1 });

    sockets[0]?.fireError({ error: cause });
    sockets[0]?.fireClose({ code: 1006, reason: 'refused' });

    await expect(connecting).rejects.toThrow(ConnectError);
    await expect(connecting).rejects.toThrow('refused (1006)');
    await expect(connecting).rejects.toHaveProperty('cause', cause);
    expect(client.isClosed()).toBe(true);
  });

  test('an error event that carries nothing leaves the ConnectError without a cause', async () => {
    const { FakeWebSocket, sockets } = createFakeWebSocket();
    const client = createWebSocketTransportClient({ WebSocket: FakeWebSocket });

    for (const event of [undefined, 'error', {}]) {
      const connecting = client.connect({ host: 'h', port: 1 });
      const socket = sockets.at(-1);

      socket?.fireError(event);
      socket?.fireClose({ code: 1006, reason: '' });

      const error = await connecting.then(
        () => {
          return undefined;
        },
        (reason: unknown) => {
          return reason;
        }
      );

      expect(error).toBeInstanceOf(ConnectError);
      expect((error as ConnectError).message).toBe('1006');
      expect((error as ConnectError).cause).toBeUndefined();
    }
  });

  test('a close that throws on disconnect drops the socket, ends CLOSED, and tells what it threw, then its close unclean', async () => {
    for (const isQuick of [false, true]) {
      const { FakeWebSocket, sockets } = createFakeWebSocket();
      const client = createWebSocketTransportClient({ WebSocket: FakeWebSocket });
      const told: unknown[][] = [];
      let again: Promise<void> | undefined;

      client.on('error', (error) => {
        told.push(['error', error.message, client.isClosed()]);
      });
      // it can connect again, from its close even
      client.once('close', (...params) => {
        told.push(['close', ...params, client.socket]);
        again = client.connect({ host: 'h', port: 1 });
      });

      const connecting = client.connect({ host: 'h', port: 1 });

      sockets[0]?.fireOpen();
      await connecting;

      if (sockets[0] !== undefined) {
        sockets[0].closeBehaviour = 'throw';
      }

      await expect(client.disconnect({ isQuick })).resolves.toBeUndefined();
      expect(told).toEqual([
        ['error', 'close refused', true],
        ['close', false, isQuick, null],
      ]);
      expect(client.isConnecting()).toBe(true);

      sockets[1]?.fireOpen();
      await again;

      expect(client.isOpen()).toBe(true);
    }
  });

  test('a send that throws as a disconnect or a dispose empties its queue leaves no socket open', async () => {
    for (const end of ['disconnect', 'quick disconnect', 'dispose']) {
      const { FakeWebSocket, sockets } = createFakeWebSocket({ canPing: true });
      const client = createWebSocketTransportClient({ WebSocket: FakeWebSocket });
      const connecting = client.connect({ host: 'h', port: 1 });
      const [socket] = sockets;

      socket?.fireOpen();
      await connecting;

      if (socket === undefined) {
        throw new Error('no socket was made');
      }

      // full, so every send but the first waits in the queue
      Object.assign(socket, { bufferedAmount: SOCKET_MARK });

      for (let sent = 0; sent < 4; sent += 1) {
        await client.send({ data: new Uint8Array(8).buffer });
      }

      socket.send = () => {
        throw new Error('send refused');
      };

      if (end === 'dispose') {
        await client[Symbol.asyncDispose]();
      } else {
        await client.disconnect({ isQuick: end === 'quick disconnect' });
      }

      expect(client.isClosed()).toBe(true);
      expect(socket.closeCodes).toHaveLength(1);
      expect(socket.readyState).toBe(3);
    }
  });

  test('a second disconnect, rejected, leaves the first for a drop to settle, with no close', async () => {
    const { FakeWebSocket, sockets } = createFakeWebSocket();
    const client = createWebSocketTransportClient({ WebSocket: FakeWebSocket });
    const closes: unknown[] = [];

    client.on('close', (...params) => {
      closes.push(params);
    });

    const connecting = client.connect({ host: 'h', port: 1 });

    sockets[0]?.fireOpen();
    await connecting;

    if (sockets[0] !== undefined) {
      sockets[0].closeBehaviour = 'ignore';
    }

    // the peer never answers the first close
    const first = client.disconnect();

    await expect(client.disconnect()).rejects.toBeInstanceOf(ReadyStateError);

    drop(client);

    await expect(first).resolves.toBeUndefined();
    expect(client.isClosed()).toBe(true);
    // dropped without a handshake: a drop tells no close, and a dispose tells it
    expect(closes).toEqual([]);

    const again = client.connect({ host: 'h', port: 1 });

    sockets[1]?.fireOpen();
    await again;

    expect(client.isOpen()).toBe(true);
  });

  // debugging 9.7
  test('refuses a send by its ready state before the open and as a disconnection after it, in each state it holds', async () => {
    const { FakeWebSocket, sockets: scripted } = createFakeWebSocket();
    await using client = createWebSocketTransportClient({ WebSocket: FakeWebSocket });
    const refusals: Awaited<ReturnType<typeof sendRefusalOf>>[] = [];

    // never connected
    refusals.push(await sendRefusalOf(client));

    // connecting, its handshake unanswered
    const connecting = client.connect({ host: 'h', port: 1 });

    refusals.push(await sendRefusalOf(client));
    scripted[0]?.fireOpen();
    await connecting;

    // open, the send going
    refusals.push(await sendRefusalOf(client));

    // closing, its close unanswered
    const socket = scripted[0];

    if (socket !== undefined) {
      socket.closeBehaviour = 'ignore';
    }

    const disconnecting = client.disconnect();

    refusals.push(await sendRefusalOf(client));
    socket?.fireClose({ code: 1000, reason: '' });
    await disconnecting;

    // closed by its own disconnect
    refusals.push(await sendRefusalOf(client));

    // reconnecting, its handshake unanswered, then ended by its signal
    const ending = new AbortController();
    const reconnecting = client.reconnect({ signal: ending.signal });

    refusals.push(await sendRefusalOf(client));
    ending.abort();
    await expect(reconnecting).rejects.toBeInstanceOf(CancelError);

    // closed by a connect that started and failed: its server refusing it
    const failing = client.connect({ host: 'h', port: 1 });

    scripted.at(-1)?.fireClose({ code: 1006, reason: 'refused' });
    await expect(failing).rejects.toBeInstanceOf(ConnectError);
    refusals.push(await sendRefusalOf(client));

    // closed by a dispose: before any connect, as a connect is under way, during a reconnection,
    // each read as the dispose settles, then once what it interrupted ended, with no close told
    for (const phase of ['never connected', 'connecting', 'reconnecting'] as const) {
      const scripted = createFakeWebSocket();
      const disposed = createWebSocketTransportClient({ WebSocket: scripted.FakeWebSocket });
      let interrupted: Promise<unknown> | undefined;

      if (phase === 'reconnecting') {
        const opened = disposed.connect({ host: 'h', port: 1 });

        scripted.sockets[0]?.fireOpen();
        await opened;
        interrupted = disposed.reconnect().catch((reason: unknown) => {
          return reason;
        });
      } else if (phase === 'connecting') {
        interrupted = disposed.connect({ host: 'h', port: 1 }).catch((reason: unknown) => {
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

    // * closed by a dispose during a disconnect: one waiting on its peer's Close is dropped, its
    // close told once before the dispose settles, and nothing told of the peer's late Close; a
    // quick one has told its own close already
    for (const isQuick of [false, true]) {
      const scripted = createFakeWebSocket();
      const disposed = createWebSocketTransportClient({ WebSocket: scripted.FakeWebSocket });
      const opened = disposed.connect({ host: 'h', port: 1 });
      const peer = scripted.sockets[0];

      peer?.fireOpen();
      await opened;

      if (peer !== undefined) {
        peer.closeBehaviour = 'ignore';
      }

      const closes: unknown[] = [];
      const errors: unknown[] = [];
      const label = isQuick ? 'quick' : 'waiting on its peer';

      disposed.on('close', (...given) => {
        closes.push(given);
      });
      disposed.on('error', (reason) => {
        errors.push(reason);
      });

      const disconnecting = disposed.disconnect({ isQuick });

      await disposed[Symbol.asyncDispose]();
      expect
        .soft([disposed.isClosed(), closes, errors], label)
        .toEqual([true, [[true, isQuick]], []]);
      await disconnecting;
      refusals.push(await sendRefusalOf(disposed));
      // the fake socket holds no timer: its late close is the only source left
      peer?.fireClose({ code: 1000, reason: '' });
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
      expect
        .soft([disposed.isClosed(), closes, errors], `${label}, at its late Close`)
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
    ]);
  });

  test('a dispose between the open and the end of connect is not undone', async () => {
    const { FakeWebSocket, sockets } = createFakeWebSocket();
    const client = createWebSocketTransportClient({ WebSocket: FakeWebSocket });
    const closes: unknown[] = [];

    client.on('close', (...params) => {
      closes.push(params);
    });

    const disposed = client.connect({ host: 'h', port: 1 });

    sockets[0]?.fireOpen();
    drop(client);

    // * told by the dispose's own words (spec 15.15)
    await expect(disposed).rejects.toThrow('the transport client was disposed as it connected');
    expect(client.isClosed()).toBe(true);
    expect(client.socket).toBeNull();

    const closed = client.connect({ host: 'h', port: 1 });

    sockets[1]?.fireOpen();
    sockets[1]?.fireClose({ code: 1006, reason: '' });

    // * it opened all the same (RFC 6455 §4.1): its connect resolves, its client closed
    await closed;
    expect(client.isClosed()).toBe(true);
    // the close of a connection that did open, once
    expect(closes).toEqual([[false, false]]);
  });

  // * the connect that ends after the close leaves alone what its listener began
  test('a reconnection a close listener begins as the socket closes before its connect ends keeps its own socket', async () => {
    const { FakeWebSocket, sockets } = createFakeWebSocket();
    const client = createWebSocketTransportClient({ WebSocket: FakeWebSocket });
    const told: unknown[] = [];
    let reconnecting: Promise<void> | undefined;

    client.on('reconnect', () => {
      told.push('reconnect');
    });
    client.once('close', (...params) => {
      told.push(['close', ...params]);
      reconnecting = client.reconnect({ delay: 10_000, maximumAttempts: 2 });
    });

    const connecting = client.connect({ host: 'h', port: 1 });

    sockets[0]?.fireOpen();
    sockets[0]?.fireClose({ code: 1006, reason: '' });
    await connecting;

    expect(told).toEqual([['close', false, false], 'reconnect']);
    expect(client.isReconnecting()).toBe(true);
    expect(client.socket).toBe(sockets[1]);
    expect(sockets[1]?.closeCodes).toEqual([]);

    sockets[1]?.fireOpen();
    await reconnecting;

    expect(client.isOpen()).toBe(true);
    await client.disconnect();

    // a connect a close listener begins instead: a dispose still fails it, in its own words
    let following: Promise<void> | undefined;

    client.once('close', () => {
      following = client.connect({ host: 'h', port: 1, timeout: 1_000 });
    });

    const again = client.connect({ host: 'h', port: 1 });

    sockets[2]?.fireOpen();
    sockets[2]?.fireClose({ code: 1006, reason: '' });
    await again;
    drop(client);

    await expect(following).rejects.toThrow('the transport client was disposed as it connected');
  });

  // a reconnection's attempt that opened is its success, whatever closed it before it ended
  test("a reconnection whose socket closes before its attempt's connect ends resolves, its client closed, its close told once", async () => {
    const { FakeWebSocket, sockets } = createFakeWebSocket();
    const client = createWebSocketTransportClient({ WebSocket: FakeWebSocket });
    const closes: unknown[] = [];

    const connecting = client.connect({ host: 'h', port: 1 });

    sockets[0]?.fireOpen();
    await connecting;
    client.on('close', (...params) => {
      closes.push(params);
    });

    const reconnecting = client.reconnect({ delay: 10_000, maximumAttempts: 1 });

    sockets[1]?.fireOpen();
    sockets[1]?.fireClose({ code: 1006, reason: '' });
    await reconnecting;

    expect(client.isClosed()).toBe(true);
    expect(closes).toEqual([[false, false]]);
  });

  test('brackets an IPv6 literal host', async () => {
    const urls: string[] = [];
    const { FakeWebSocket, sockets } = createFakeWebSocket();
    const Recording = Object.assign(
      // oxlint-disable-next-line prefer-arrow-callback -- the transport calls it with `new`, which an arrow refuses
      function (url: string) {
        urls.push(url);

        return new (FakeWebSocket as unknown as new () => object)();
      },
      { CONNECTING: 0, OPEN: 1 }
    ) as unknown as typeof FakeWebSocket;
    const client = createWebSocketTransportClient({ WebSocket: Recording });

    for (const host of ['::1', '[::1]', '127.0.0.1', 'example.test']) {
      const connecting = client.connect({ host, port: 8080 });

      sockets.at(-1)?.fireOpen();
      await connecting;
      await client.disconnect();
    }

    expect(urls).toEqual([
      'ws://[::1]:8080/',
      'ws://[::1]:8080/',
      'ws://127.0.0.1:8080/',
      'ws://example.test:8080/',
    ]);

    for (const address of ['127.0.0.1', '::1']) {
      if (address === '::1' && !(await hasIPv6Loopback())) {
        continue;
      }

      const server = await startServer({ host: address });
      const real = createWebSocketTransportClient({ WebSocket: IMPLEMENTATIONS[1][1] });

      try {
        for (const host of address === '::1' ? ['::1', '[::1]'] : ['127.0.0.1', 'localhost']) {
          await real.connect({ host, port: portOf(server) });
          expect(real.isOpen()).toBe(true);
          await real.disconnect();
        }
      } finally {
        await stopServer(server);
        await allClosed();
      }
    }
  });

  test('dispose drops a connecting socket even when its close throws', async () => {
    const { FakeWebSocket, sockets } = createFakeWebSocket();
    const client = createWebSocketTransportClient({ WebSocket: FakeWebSocket });

    const connecting = client.connect({ host: 'h', port: 1 });

    if (sockets[0] !== undefined) {
      sockets[0].closeBehaviour = 'throw';
    }

    expect(() => {
      drop(client);
    }).not.toThrow();
    await expect(connecting).rejects.toThrow('the transport client was disposed as it connected');
    expect(sockets[0]?.closeCodes).toEqual([undefined]);
    expect(client.socket).toBeNull();
  });
});

test.describe('WebSocketTransportClient, what it carries', () => {
  const [[, TrackedGlobal], [, TrackedWs]] = IMPLEMENTATIONS;
  const Ws = TrackedWs as unknown as IWebSocketConstructor;

  // the Authorization lines of each upgrade `hearing` took, as they came
  const upgradesOf = (hearing: Awaited<ReturnType<typeof startRefusing>>) => {
    const heard: string[][] = [];
    hearing.upgrading.on('connection', (_socket, request) => {
      const { rawHeaders } = request;
      heard.push(
        rawHeaders.filter((_value, index) => {
          return index % 2 === 1 && rawHeaders[index - 1]?.toLowerCase() === 'authorization';
        })
      );
    });
    return heard;
  };

  // spec 15.15
  test('bounds an unresponsive WebSocket handshake by cancellation timeout and disposal', async () => {
    for (const ending of ['cancel', 'timeout', 'dispose']) {
      const clock = createTestClock();
      const listener = createTcpServer();
      listener.listen(0, host);
      await once(listener, 'listening');
      const accepted = once(listener, 'connection');
      const cancelling = new AbortController();
      await using client = createWebSocketTransportClient({ clock, WebSocket: Ws });
      const outcome = client
        .connect({
          host,
          port: (listener.address() as AddressInfo).port,
          timeout: 100,
          signal: cancelling.signal,
        })
        .catch((reason: unknown) => {
          return reason;
        });
      const [peer] = (await accepted) as [Socket];
      peer.on('error', () => {});
      try {
        if (ending === 'cancel') {
          cancelling.abort();
        } else if (ending === 'timeout') {
          await clock.tickAsync(100);
        } else {
          drop(client);
        }
        expect(await outcome).toBeInstanceOf(
          ending === 'cancel' ? CancelError : ending === 'timeout' ? TimeoutError : ConnectError
        );
        expect(client.isClosed()).toBe(true);
      } finally {
        peer.destroy();
        drop(client);
        await new Promise<void>((resolve) => {
          listener.close(() => {
            resolve();
          });
        });
      }
    }
  });

  // spec 15.15
  test('finishes a connect whose provider completion callback throws', async () => {
    using trapped = trapUncaught();
    const server = await startServer();
    await using client = createWebSocketTransportClient({ WebSocket: Ws });
    const callback = Promise.withResolvers<void>();
    const reason = new Error('provider callback failed');
    let connected = false;
    try {
      await client.connect({
        host,
        port: portOf(server),
        credential: ({ signal }) => {
          signal.addEventListener(
            'abort',
            () => {
              expect(connected).toBe(true);
              callback.resolve();
              throw reason;
            },
            { once: true }
          );
          return BEARER;
        },
      });
      connected = true;
      await callback.promise;
      await new Promise(setImmediate);
      expect(client.isOpen()).toBe(true);
      expect(trapped.thrown).toEqual([reason]);
      await client.disconnect({ isQuick: true });
    } finally {
      drop(client);
      await allClosed();
      await stopServer(server);
    }
  });

  // spec 15.2
  test('asks its credential provider outside the call to connect, before the connect settles', async () => {
    const server = await startServer();
    await using client = createWebSocketTransportClient({ WebSocket: Ws });
    // whether the application's call to connect runs, as each ask of its provider saw it
    let isCalling = false;
    const asked: boolean[] = [];
    try {
      isCalling = true;
      const connecting = client.connect({
        host,
        port: portOf(server),
        credential: () => {
          asked.push(isCalling);
          return BEARER;
        },
      });
      isCalling = false;
      await connecting;
      // read once the connect settled: a provider not asked yet would pass a read before it
      expect(asked).toEqual([false]);
      expect(client.isOpen()).toBe(true);
      await client.disconnect({ isQuick: true });
    } finally {
      drop(client);
      await allClosed();
      await stopServer(server);
    }
  });

  // spec 15.15
  test('writes no credential that settles in the turn its client is disposed', async () => {
    const server = await startServer();
    await using client = createWebSocketTransportClient({ WebSocket: Ws });
    let upgrades = 0;
    const messages: unknown[] = [];
    server.on('connection', () => {
      upgrades += 1;
    });
    client.on('message', (message) => {
      messages.push(message);
    });
    try {
      await expect(
        client.connect({
          host,
          port: portOf(server),
          credential: () => {
            drop(client);
            return BEARER;
          },
        })
      ).rejects.toMatchObject({
        name: 'ConnectError',
        message: 'the transport client was disposed as it connected',
      });
      expect(client.socket).toBeNull();
      // a round trip lets an upgrade built in the ending turn reach the server
      await using probe = createWebSocketTransportClient({ WebSocket: Ws });
      await probe.connect({ host, port: portOf(server) });
      await probe.disconnect({ isQuick: true });
      await allClosed();
      expect(upgrades).toBe(1);
      expect(client.isClosed()).toBe(true);
      expect(client.socket).toBeNull();
      expect(client.carries(BEARER)).toBe(false);
      expect(messages).toEqual([]);
    } finally {
      drop(client);
      await allClosed();
      await stopServer(server);
    }
  });

  // spec 15.15
  test('writes no credential that settles in the turn its attempt ends', async () => {
    for (const ending of ['cancel', 'timeout', 'dispose']) {
      const clock = createTestClock();
      const answer = Promise.withResolvers<string>();
      const entered = Promise.withResolvers<void>();
      const cancelling = new AbortController();
      let constructed = 0;
      type SocketOptions = ConstructorParameters<IWebSocketConstructor>[2];
      class Counting extends Ws {
        constructor(url: string, protocols?: string | string[], options?: SocketOptions) {
          super(url, protocols, options);
          constructed += 1;
        }
      }
      await using client = createWebSocketTransportClient({ clock, WebSocket: Counting });
      const before = sockets.size;
      const outcome = client
        .connect({
          host,
          port: 8080,
          timeout: 100,
          signal: cancelling.signal,
          credential: () => {
            entered.resolve();
            return answer.promise;
          },
        })
        .catch((reason: unknown) => {
          return reason;
        });
      await entered.promise;
      if (ending === 'cancel') {
        cancelling.abort();
      } else if (ending === 'timeout') {
        clock.tick(100);
      } else {
        drop(client);
      }
      answer.resolve(BEARER);
      expect(await outcome).toBeInstanceOf(
        ending === 'cancel' ? CancelError : ending === 'timeout' ? TimeoutError : ConnectError
      );
      await new Promise(setImmediate);
      expect(constructed).toBe(0);
      expect(sockets.size).toBe(before);
      expect(client.socket).toBeNull();
      expect(client.isClosed()).toBe(true);
      expect(client.carries(BEARER)).toBe(false);
    }
  });

  // spec 15.15
  test('bounds a pending credential provider by cancellation timeout and disposal', async () => {
    for (const ending of ['cancel', 'timeout', 'dispose']) {
      for (const late of ['value', 'failure']) {
        const clock = createTestClock();
        const entered = Promise.withResolvers<AbortSignal>();
        const answer = Promise.withResolvers<string>();
        const cancelling = new AbortController();
        await using client = createWebSocketTransportClient({ clock, WebSocket: Ws });
        const before = sockets.size;
        const outcome = client
          .connect({
            host,
            port: 8080,
            timeout: 100,
            signal: cancelling.signal,
            credential: ({ signal }) => {
              entered.resolve(signal);
              return answer.promise;
            },
          })
          .catch((reason: unknown) => {
            return reason;
          });
        const signal = await entered.promise;
        if (ending === 'cancel') {
          cancelling.abort();
        } else if (ending === 'timeout') {
          await clock.tickAsync(100);
        } else {
          drop(client);
        }
        const reason = await outcome;
        expect(reason).toBeInstanceOf(
          ending === 'cancel' ? CancelError : ending === 'timeout' ? TimeoutError : ConnectError
        );
        expect(client.isClosed()).toBe(true);
        expect(client.carries(BEARER)).toBe(false);
        if (late === 'value') {
          answer.resolve(BEARER);
        } else {
          answer.reject(new Error('late provider failure'));
        }
        if (!signal.aborted) {
          await new Promise<void>((resolve) => {
            signal.addEventListener(
              'abort',
              () => {
                resolve();
              },
              { once: true }
            );
          });
        }
        await new Promise(setImmediate);
        expect(sockets.size).toBe(before);
      }
    }
  });

  // spec 15.2, spec 15.15
  test('asks another provider while an earlier source stays pending and holds only its own later attempts', async () => {
    for (const late of ['value', 'failure']) {
      const server = await startServer();
      const clock = createTestClock();
      await using client = createWebSocketTransportClient({ clock, WebSocket: Ws });
      const entered = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<string>();
      const cancelling = new AbortController();
      let calls = 0;
      let otherCalls = 0;
      const provider = () => {
        calls += 1;
        entered.resolve();
        return calls === 1 ? answer.promise : 'Bearer renewed';
      };
      const target = { host, port: portOf(server) };
      try {
        const first = client.connect({
          ...target,
          credential: provider,
          signal: cancelling.signal,
        });
        const failed = first.catch((reason: unknown) => {
          return reason;
        });
        await entered.promise;
        cancelling.abort();
        expect(await failed).toBeInstanceOf(CancelError);
        await client.connect({
          ...target,
          credential: () => {
            otherCalls += 1;
            return BEARER;
          },
        });
        expect(otherCalls).toBe(1);
        expect(calls).toBe(1);
        expect(client.isOpen()).toBe(true);
        expect(client.carries(BEARER)).toBe(true);
        await client.disconnect({ isQuick: true });
        const held = client.connect({ ...target, credential: provider, timeout: 100 });
        const refused = held.catch((reason: unknown) => {
          return reason;
        });
        await clock.tickAsync(100);
        expect(await refused).toBeInstanceOf(TimeoutError);
        expect(client.isClosed()).toBe(true);
        expect(calls).toBe(1);
        if (late === 'failure') {
          answer.reject(new Error('abandoned provider failure'));
        } else {
          answer.resolve('Bearer abandoned');
        }
        await client.connect({ ...target, credential: provider });
        expect(calls).toBe(2);
        expect(otherCalls).toBe(1);
        expect(client.isOpen()).toBe(true);
        expect(client.carries('Bearer renewed')).toBe(true);
        expect(client.carries('Bearer abandoned')).toBe(false);
        expect(client.carries(BEARER)).toBe(false);
        await client.disconnect({ isQuick: true });
      } finally {
        answer.resolve('');
        drop(client);
        await allClosed();
        await stopServer(server);
      }
    }
  });

  // spec 15.2
  test('waits for an abandoned provider call to settle before invoking the provider anew', async () => {
    for (const late of ['value', 'failure']) {
      for (const next of ['value', 'failure']) {
        const server = await startServer();
        await using client = createWebSocketTransportClient({ WebSocket: Ws });
        const answer = Promise.withResolvers<string>();
        const renewed = Promise.withResolvers<string>();
        const entered = Promise.withResolvers<AbortSignal>();
        const enteredAgain = Promise.withResolvers<AbortSignal>();
        const aborted = Promise.withResolvers<void>();
        const cancelling = new AbortController();
        let calls = 0;
        let settled = false;
        const provider = async ({ signal }: { signal: AbortSignal }) => {
          calls += 1;
          if (calls === 1) {
            signal.addEventListener(
              'abort',
              () => {
                aborted.resolve();
              },
              { once: true }
            );
            entered.resolve(signal);
            try {
              const value = await answer.promise;
              signal.throwIfAborted();
              return value;
            } finally {
              settled = true;
            }
          }
          expect(settled).toBe(true);
          expect(signal.aborted).toBe(false);
          enteredAgain.resolve(signal);
          const value = await renewed.promise;
          signal.throwIfAborted();
          return value;
        };
        try {
          const first = client
            .connect({
              host,
              port: portOf(server),
              credential: provider,
              signal: cancelling.signal,
            })
            .catch((reason: unknown) => {
              return reason;
            });
          const firstSignal = await entered.promise;
          cancelling.abort();
          expect(await first).toBeInstanceOf(CancelError);
          const second = client.connect({
            host,
            port: portOf(server),
            credential: provider,
          });
          const outcome = second.catch((reason: unknown) => {
            return reason;
          });
          expect(calls).toBe(1);
          expect(settled).toBe(false);
          expect(client.isConnecting()).toBe(true);
          await aborted.promise;
          expect(firstSignal.aborted).toBe(true);
          if (late === 'failure') {
            answer.reject(new Error('abandoned provider failure'));
          } else {
            answer.resolve('Bearer abandoned');
          }
          const secondSignal = await enteredAgain.promise;
          expect(calls).toBe(2);
          expect(secondSignal).not.toBe(firstSignal);
          expect(client.isConnecting()).toBe(true);
          if (next === 'failure') {
            const failure = new Error('renewed provider failure');
            renewed.reject(failure);
            expect(await outcome).toMatchObject({
              message: 'the credential provider failed',
              cause: failure,
            });
            expect(client.isClosed()).toBe(true);
          } else {
            renewed.resolve(BEARER);
            await second;
            expect(client.isOpen()).toBe(true);
            expect(client.carries(BEARER)).toBe(true);
            expect(client.carries('Bearer abandoned')).toBe(false);
            await client.disconnect({ isQuick: true });
          }
          expect(calls).toBe(2);
        } finally {
          answer.resolve('');
          renewed.resolve('');
          drop(client);
          await allClosed();
          await stopServer(server);
        }
      }
    }
  });

  // spec 15.2, 15.15
  test('bounds the wait for an abandoned provider call by cancellation, timeout and disposal', async () => {
    for (const ending of ['cancel', 'timeout', 'dispose']) {
      for (const late of ['value', 'failure']) {
        const server = await startServer();
        const clock = createTestClock();
        await using client = createWebSocketTransportClient({ clock, WebSocket: Ws });
        const answer = Promise.withResolvers<string>();
        const entered = Promise.withResolvers<void>();
        const aborted = Promise.withResolvers<void>();
        const cancelling = new AbortController();
        const waiting = new AbortController();
        let calls = 0;
        const provider = async ({ signal }: { signal: AbortSignal }) => {
          calls += 1;
          signal.addEventListener(
            'abort',
            () => {
              aborted.resolve();
            },
            { once: true }
          );
          entered.resolve();
          const value = await answer.promise;
          signal.throwIfAborted();
          return value;
        };
        try {
          const first = client
            .connect({
              host,
              port: portOf(server),
              credential: provider,
              signal: cancelling.signal,
            })
            .catch((reason: unknown) => {
              return reason;
            });
          await entered.promise;
          cancelling.abort();
          expect(await first).toBeInstanceOf(CancelError);
          await aborted.promise;
          const second = client
            .connect({
              host,
              port: portOf(server),
              credential: provider,
              signal: waiting.signal,
              timeout: 100,
            })
            .catch((reason: unknown) => {
              return reason;
            });
          expect(client.isConnecting()).toBe(true);
          expect(calls).toBe(1);
          if (ending === 'cancel') {
            waiting.abort();
          } else if (ending === 'timeout') {
            await clock.tickAsync(100);
          } else {
            drop(client);
          }
          const failure: unknown = await second;
          if (ending === 'cancel') {
            expect(failure).toBeInstanceOf(CancelError);
          } else if (ending === 'timeout') {
            expect(failure).toMatchObject({
              name: 'TimeoutError',
              message: 'timed out after 100ms',
            });
          } else {
            expect(failure).toMatchObject({
              name: 'ConnectError',
              message: 'the transport client was disposed as it connected',
            });
          }
          expect(client.isClosed()).toBe(true);
          if (late === 'failure') {
            answer.reject(new Error('abandoned provider failure'));
          } else {
            answer.resolve(BEARER);
          }
          await client.connect({ host, port: portOf(server) });
          expect(client.isOpen()).toBe(true);
          expect(client.carries(BEARER)).toBe(false);
          expect(calls).toBe(1);
          await client.disconnect({ isQuick: true });
        } finally {
          answer.resolve('');
          drop(client);
          await allClosed();
          await stopServer(server);
        }
      }
    }
  });

  test('keeps its timeout when the provider completion callback throws', async () => {
    using trapped = trapUncaught();
    const clock = createTestClock();
    const entered = Promise.withResolvers<void>();
    const callback = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<string>();
    const reason = new Error('provider callback failed');
    await using client = createWebSocketTransportClient({ clock, WebSocket: Ws });
    const outcome = client
      .connect({
        host,
        port: 8080,
        timeout: 100,
        credential: ({ signal }) => {
          signal.addEventListener(
            'abort',
            () => {
              callback.resolve();
              throw reason;
            },
            { once: true }
          );
          entered.resolve();
          return answer.promise;
        },
      })
      .catch((failure: unknown) => {
        return failure;
      });
    await entered.promise;
    await clock.tickAsync(100);
    expect(await outcome).toMatchObject({ name: 'TimeoutError', message: 'timed out after 100ms' });
    await callback.promise;
    await new Promise(setImmediate);
    expect(client.isClosed()).toBe(true);
    expect(trapped.thrown).toEqual([reason]);
    answer.reject(new Error('late provider failure'));
  });

  test('treats a provider own cancellation as its failure while the attempt stays live', async () => {
    const reason = new DOMException('provider cancelled', 'AbortError');
    await using client = createWebSocketTransportClient({ WebSocket: Ws });
    await expect(
      client.connect({
        host,
        port: 8080,
        credential: () => {
          throw reason;
        },
      })
    ).rejects.toMatchObject({ message: 'the credential provider failed', cause: reason });
    expect(client.isClosed()).toBe(true);
  });

  test('carries no credential its upgrade did not carry, and is secure under wss or to a loopback host, judged by the URL it was given', async () => {
    const unstarted = createWebSocketTransportClient();

    expect([unstarted.carries(BEARER), unstarted.isSecure]).toEqual([false, false]);
    expect(
      await Promise.all([
        judgedOf({ host: 'bead.example', secured: true }),
        judgedOf({ host: 'localhost' }),
        judgedOf({ host: '127.0.0.1' }),
        judgedOf({ host: '::1' }),
        judgedOf({ host: 'bead.example' }),
        judgedOf({ host: '192.0.2.1' }),
        judgedOf({ host: '192.0.2.1', secured: true }),
        judgedOf({ host: '192.0.2.1', port: 80 }),
        judgedOf({ host: '192.0.2.1', port: 443, secured: true }),
      ])
    ).toEqual([
      [false, true],
      [false, true],
      [false, true],
      [false, true],
      [false, false],
      [false, false],
      [false, true],
      [false, false],
      [false, true],
    ]);

    const server = await startServer();
    const connected = createWebSocketTransportClient({ WebSocket: IMPLEMENTATIONS[1][1] });

    try {
      await connected.connect({ host, port: portOf(server) });
      expect([connected.carries(BEARER), connected.isSecure]).toEqual([false, true]);
      await connected.disconnect();
    } finally {
      await stopServer(server);
      await allClosed();
    }
  });

  // spec 15.1 and 15.2
  test('writes the credential it is given on its upgrade, and carries those bytes alone', async () => {
    await using hearing = await startRefusing();
    const heard = upgradesOf(hearing);
    const client = createWebSocketTransportClient({ WebSocket: Ws });

    // none before its first connect
    expect(client.carries(BEARER)).toBe(false);

    await client.connect({ credential: BEARER, host, port: hearing.port });

    // its Authorization, one line, as given
    expect(heard).toEqual([[BEARER]]);
    const received = once([...hearing.upgrading.clients][0]!, 'message') as Promise<
      [Buffer, boolean]
    >;
    await client.send({ credential: BEARER, data: new TextEncoder().encode('hello') });
    const [data, isBinary] = await received;
    expect([data.toString(), isBinary]).toEqual(['hello', true]);
    // those bytes alone, none a byte off, longer or shorter, nor trimmed of what a field cannot hold
    expect(client.carries(BEARER)).toBe(true);
    expect(
      [
        'Bearer mF_9.B5f-4.1JqN',
        `${BEARER}x`,
        BEARER.slice(0, -1),
        ` ${BEARER}`,
        '',
        'Bearer mF_9.B5f-4.1Jq?',
      ].map((other) => {
        return client.carries(other);
      })
    ).toEqual([false, false, false, false, false, false]);

    await client.disconnect();

    // none once its connection is gone
    expect(client.carries(BEARER)).toBe(false);

    // none on an upgrade given none, an empty one among them
    await client.connect({ host, port: hearing.port });
    expect([client.carries(''), client.carries(BEARER)]).toEqual([false, false]);
    await client.disconnect();
    for (const given of [undefined, '']) {
      const bare = createWebSocketTransportClient({ WebSocket: Ws });

      await bare.connect({ credential: given, host, port: hearing.port });
      expect([bare.carries(''), bare.carries(BEARER)]).toEqual([false, false]);
      await bare.disconnect();
    }

    expect(heard).toEqual([[BEARER], [], [], []]);
  });

  // spec 15.2
  // spec 15.2, 15.15
  test("calls its credential provider at each attempt, a reconnection's included, and carries the bytes it handed", async () => {
    await using hearing = await startRefusing();
    const heard = upgradesOf(hearing);
    const signals: AbortSignal[] = [];
    const away = new Error('the token store is away');
    let handed = 0;
    const client = createWebSocketTransportClient({ WebSocket: Ws });

    await client.connect({
      credential: ({ signal }) => {
        signals.push(signal);
        handed += 1;

        // * its second call throws: that attempt fails, its throw the cause, and the next calls it
        // again
        if (handed === 2) {
          throw away;
        }

        return Promise.resolve(`Bearer token-${String(handed)}`);
      },
      host,
      port: hearing.port,
    });

    expect([heard, client.carries('Bearer token-1'), handed]).toEqual([
      [['Bearer token-1']],
      true,
      1,
    ]);

    await client.reconnect({ delay: 0, maximumAttempts: 2 });

    // the failed attempt went nowhere: the next one carries what the provider handed it
    expect([
      heard,
      client.carries('Bearer token-1'),
      client.carries('Bearer token-3'),
      handed,
    ]).toEqual([[['Bearer token-1'], ['Bearer token-3']], false, true, 3]);
    // each told when its attempt is over
    await Promise.all(
      signals.map((signal) => {
        return signal.aborted
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              signal.addEventListener(
                'abort',
                () => {
                  resolve();
                },
                { once: true }
              );
            });
      })
    );
    expect(
      signals.map(({ aborted }) => {
        return aborted;
      })
    ).toEqual([true, true, true]);
    await client.disconnect();

    // a provider's throw fails the connect, its cause
    const failing = createWebSocketTransportClient({ WebSocket: Ws });
    const reason: unknown = await failing
      .connect({
        credential: () => {
          throw away;
        },
        host,
        port: hearing.port,
      })
      .catch((error: unknown) => {
        return error;
      });

    expect([reason instanceof ConnectError, (reason as ConnectError).cause]).toEqual([true, away]);
    expect([failing.isClosed(), heard.length]).toEqual([true, 2]);
  });

  // spec 13.4, 15.2 and 15.5
  test('refuses a credential that is no field value, a space or a tab first or last among them, or over a URL in the clear off the loopback, before its upgrade goes', async () => {
    await using hearing = await startRefusing();
    const heard = upgradesOf(hearing);
    const client = createWebSocketTransportClient({ WebSocket: Ws });
    const target = { host, port: hearing.port };

    for (const credential of [
      ` ${BEARER}`,
      `${BEARER} `,
      `\t${BEARER}`,
      `${BEARER}\t`,
      'Bearer a\r\nb',
      'Bearer é',
      'Bearer \u0000',
    ]) {
      await expect(
        client.connect({ ...target, credential }),
        JSON.stringify(credential)
      ).rejects.toThrow(
        new ProgrammerError(
          'a credential holds visible ASCII, spaces and tabs alone, none first or last'
        )
      );
    }

    // the upgrade itself would carry it in the clear, a provider's alike, which is never called
    let called = 0;
    const credential = () => {
      called += 1;

      return BEARER;
    };

    for (const faraway of [
      { ...target, credential: BEARER, host: '192.0.2.1' },
      { ...target, credential, host: 'example.com' },
    ]) {
      await expect(client.connect(faraway)).rejects.toThrow(
        new ProgrammerError(
          'a credential never crosses off the machine in the clear: connect over wss, or to a host on the loopback'
        )
      );
    }

    // nothing moved: no state, no target a reconnection replays, no upgrade sent
    expect([called, client.isUninitialized(), heard]).toEqual([0, true, []]);
    await expect(client.reconnect()).rejects.toThrow('the transport client was never connected');

    // a provider that gives none against its type, refused too: it never connects as nobody
    for (const none of [null, undefined]) {
      await expect(
        createWebSocketTransportClient({ WebSocket: Ws }).connect({
          ...target,
          credential: () => {
            return none as unknown as string;
          },
        })
      ).rejects.toThrow(
        new ProgrammerError(
          'a credential holds visible ASCII, spaces and tabs alone, none first or last'
        )
      );
    }

    expect(heard).toEqual([]);

    // a provider's value, held alike once handed: the connect fails, and a reconnection does not
    // try again what no attempt would mend
    let handed = BEARER;
    const provided = createWebSocketTransportClient({ WebSocket: Ws });

    await provided.connect({
      ...target,
      credential: () => {
        called += 1;

        return handed;
      },
    });
    handed = `${BEARER} `;

    await expect(provided.reconnect({ delay: 0, maximumAttempts: 3 })).rejects.toThrow(
      new ProgrammerError(
        'a credential holds visible ASCII, spaces and tabs alone, none first or last'
      )
    );
    expect([called, provided.isClosed(), heard]).toEqual([2, true, [[BEARER]]]);
  });

  // spec 15.15
  test('opens no connection when its credential provider settles after cancellation', async () => {
    await using hearing = await startRefusing();
    const heard = upgradesOf(hearing);
    const entered = Promise.withResolvers<AbortSignal>();
    const answer = Promise.withResolvers<string>();
    const cancelling = new AbortController();
    const errors: Error[] = [];
    const closes: boolean[][] = [];
    const before = sockets.size;
    await using client = createWebSocketTransportClient({ WebSocket: Ws });

    client.on('error', (error) => {
      errors.push(error);
    });
    client.on('close', (...flags) => {
      closes.push(flags);
    });

    const connecting = client.connect({
      credential: ({ signal }) => {
        entered.resolve(signal);

        return answer.promise;
      },
      host,
      port: hearing.port,
      signal: cancelling.signal,
    });
    const cancelled = expect(connecting).rejects.toBeInstanceOf(CancelError);
    const providerSignal = await entered.promise;

    try {
      cancelling.abort();
      await cancelled;
      if (!providerSignal.aborted) {
        await new Promise<void>((resolve) => {
          providerSignal.addEventListener(
            'abort',
            () => {
              resolve();
            },
            { once: true }
          );
        });
      }
      expect(providerSignal.aborted).toBe(true);
    } finally {
      answer.resolve(BEARER);
    }

    // * past the provider's continuation: a cancelled attempt never constructs its socket.
    await new Promise(setImmediate);

    expect([client.isClosed(), client.carries(BEARER), heard, errors, closes]).toEqual([
      true,
      false,
      [],
      [],
      [],
    ]);
    expect(sockets.size).toBe(before);
  });

  test('refuses a credential that is neither a string nor a function', async () => {
    const client = createWebSocketTransportClient({ WebSocket: Ws });

    for (const credential of [12, null, true, {}, Promise.resolve(BEARER)]) {
      await expect(
        client.connect({ credential: credential as unknown as string, host, port: 8_080 })
      ).rejects.toThrow(
        new ProgrammerError(
          'a credential holds visible ASCII, spaces and tabs alone, none first or last'
        )
      );
    }

    expect(client.isUninitialized()).toBe(true);
  });

  test('types its credential as a string or a function that gives one', () => {
    const renew = (): Promise<string> => {
      return Promise.resolve(BEARER);
    };
    const given: (string | undefined)[] = [undefined];
    const taken: IWebSocketTransportClientConnectOptions[] = [
      { credential: BEARER, host, port: 8_080 },
      { credential: renew, host, port: 8_080 },
      {
        credential: ({ signal }) => {
          return signal.aborted ? '' : BEARER;
        },
        host,
        port: 8_080,
      },
      { credential: given[0] ?? renew, host, port: 8_080 },
      { credential: given[0], host, port: 8_080 },
      // @ts-expect-error -- a credential is no number
      { credential: 12, host, port: 8_080 },
      {
        // @ts-expect-error -- what a function gives is a string
        credential: () => {
          return 12;
        },
        host,
        port: 8_080,
      },
      // @ts-expect-error -- the function is given, not the promise it makes
      { credential: renew(), host, port: 8_080 },
      // @ts-expect-error -- one option takes both
      { credentialProvider: renew, host, port: 8_080 },
    ];

    expect(taken).toHaveLength(9);
  });

  // a platform's: a page's script writes no field of its own choosing on an upgrade (WHATWG
  // WebSockets Standard), nor does Node's global but in a call shape of undici's own
  test("refuses a credential over a WebSocket constructor without ws's shape, a page's and Node's global among them", async () => {
    await using hearing = await startRefusing();
    const heard = upgradesOf(hearing);
    let called = 0;
    // a subclass of the global, and a wrapper of it, as a page's script would build one
    const Subclass = class extends WebSocket {};
    const Wrapper = function (url: string, protocols?: string | string[]) {
      return new WebSocket(url, protocols);
    } as unknown as IWebSocketConstructor;

    for (const Constructor of [
      TrackedGlobal,
      Subclass as unknown as IWebSocketConstructor,
      Object.assign(Wrapper, { CONNECTING: 0, OPEN: 1 }),
    ]) {
      const client = createWebSocketTransportClient({ WebSocket: Constructor });

      for (const given of [
        { credential: BEARER },
        {
          credential: () => {
            called += 1;

            return BEARER;
          },
        },
      ]) {
        await expect(client.connect({ ...given, host, port: hearing.port })).rejects.toThrow(
          "a credential is written on its upgrade by ws's WebSocket alone"
        );
      }

      expect(client.isUninitialized()).toBe(true);
    }

    // given none, the global connects as ever
    const plain = createWebSocketTransportClient({ WebSocket: TrackedGlobal });

    await plain.connect({ host, port: hearing.port });
    await plain.disconnect();
    expect([called, heard]).toEqual([0, [[]]]);
  });

  // spec 15.6
  test('fails its connect on a redirect answered to its upgrade, naming its status', async () => {
    // to a server that would take the upgrade: followed, the connect would open there
    await using taking = await startRefusing();
    const heard = upgradesOf(taking);
    await using redirecting = await startRefusing(
      `HTTP/1.1 302 Found\r\nLocation: ws://${host}:${String(taking.port)}/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`
    );

    for (const [Constructor, message] of [
      [Ws, 'the server refused the upgrade: 302'],
      [TrackedGlobal, '1006'],
    ] as const) {
      const client = createWebSocketTransportClient({ WebSocket: Constructor });
      const reason: unknown = await client
        .connect({
          credential: Constructor === Ws ? BEARER : undefined,
          host,
          port: redirecting.port,
        })
        .catch((error: unknown) => {
          return error;
        });

      expect([reason instanceof ConnectError, (reason as ConnectError).message]).toEqual([
        true,
        message,
      ]);
      expect([client.isClosed(), client.carries(BEARER)]).toEqual([true, false]);
    }

    expect(heard).toEqual([]);
  });
});

test.describe('WebSocketTransportClient, its message limit', () => {
  test("closes with 1009 a message past an envelope's limit, 16778240 bytes, when told no bound", async () => {
    const server = await startServer();
    const [, TrackedWsWebSocket] = IMPLEMENTATIONS[1];
    const client = createWebSocketTransportClient({ WebSocket: TrackedWsWebSocket });
    const connection = nextConnection(server);
    const delivered: number[] = [];

    client.on('message', ({ data }) => {
      delivered.push((data as ArrayBuffer).byteLength);
    });

    try {
      await client.connect({ host, port: portOf(server) });

      const { socket } = await connection;
      const whole = nextEvent(client, 'message');

      socket.send(new Uint8Array(MAXIMUM_MESSAGE_BYTES));

      const [{ data }] = await whole;

      expect((data as ArrayBuffer).byteLength).toBe(16_778_240);

      const closed = new Promise<number>((resolve) => {
        socket.once('close', (code: number) => {
          resolve(code);
        });
      });

      const clientClosed = nextEvent(client, 'close');

      socket.send(new Uint8Array(MAXIMUM_MESSAGE_BYTES + 1));

      expect(await closed).toBe(1009);
      await clientClosed;
      expect(delivered).toEqual([16_778_240]);
      expect(client.isClosed()).toBe(true);
    } finally {
      await stopServer(server);
      await allClosed();
    }
  });

  // spec 15.3
  test('refuses a message bound outside 64 to 1073741823 as its transport is built', () => {
    for (const [maximumMessageBytes, written] of [
      [63, '63'],
      [0, '0'],
      [-1, '-1'],
      [1_073_741_824, '1073741824'],
      ['abc', '"abc"'],
    ] as const) {
      expect(() => {
        return createWebSocketTransportClient({
          maximumMessageBytes: maximumMessageBytes as number,
        });
      }, written).toThrow(
        new ProgrammerError(
          `maximumMessageBytes is a whole number from 64 to 1073741823, not ${written}`
        )
      );
    }

    // its edges held
    expect(() => {
      createWebSocketTransportClient({ maximumMessageBytes: 64 });
      createWebSocketTransportClient({ maximumMessageBytes: 1_073_741_823 });
    }).not.toThrow();
  });
});

// a frame as a server writes it, unmasked, whole: its opcode, then its payload, up to 64 KiB
const frameOf = (opcode: number, payload: Uint8Array): Buffer => {
  const head =
    payload.length < 126
      ? [0x80 | opcode, payload.length]
      : [0x80 | opcode, 126, payload.length >> 8, payload.length & 0xff];

  return Buffer.concat([Buffer.from(head), payload]);
};

// a frame of an opcode RFC 6455 reserves, which fails the connection that reads it (§5.2)
const RESERVED_FRAME = frameOf(0x3, Uint8Array.of(0x78));

// a close with 1009, as a server answers one
const CLOSE_1009 = frameOf(0x8, Uint8Array.of(0x03, 0xf1));

// the code of a close a client sent, its payload masked, once it came; none for any other frame
const closeCodeOfMasked = (frame: Buffer): number | undefined => {
  if (((frame[0] ?? 0) & 0x0f) !== 0x8 || frame.length < 8) {
    return undefined;
  }

  return (((frame[6] ?? 0) ^ (frame[2] ?? 0)) << 8) | ((frame[7] ?? 0) ^ (frame[3] ?? 0));
};

// a server that ends its socket, a FIN, once the client's close came, answering no close of its own
const endOnClose = (socket: Socket): void => {
  socket.on('data', (frame: Buffer) => {
    if (closeCodeOfMasked(frame) !== undefined) {
      socket.end();
    }
  });
};

/**
 * An HTTP server that completes each upgrade by hand and hands the test its socket, raw: what goes
 * after its 101 is the test's to write, and so is its end, its socket left half open once the client
 * ended its own, as Node's HTTP server leaves it.
 */
const startRaw = async () => {
  const http = createNodeServer();
  const upgraded = new Set<Socket>();

  // oxlint-disable-next-line bead/options-last -- Node's own, an `upgrade` listener's
  http.on('upgrade', (request, socket) => {
    const accept = createHash('sha1')
      .update(`${String(request.headers['sec-websocket-key'])}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');

    upgraded.add(socket as Socket);
    socket.on('error', () => {});
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
  });
  http.listen(0, host);
  await once(http, 'listening');

  return {
    // the next socket it upgrades, its 101 written
    next: () => {
      return new Promise<Socket>((resolve) => {
        // oxlint-disable-next-line bead/options-last -- Node's own, an `upgrade` listener's
        http.once('upgrade', (_request, socket) => {
          resolve(socket as Socket);
        });
      });
    },
    port: (http.address() as AddressInfo).port,
    [Symbol.asyncDispose]: async () => {
      for (const socket of upgraded) {
        socket.destroy();
      }

      await new Promise((resolve) => {
        http.close(resolve);
      });
      await allClosed();
    },
  };
};

test("answers once a ping it reads between its close and its peer's", async () => {
  await using raw = await startRaw();
  await using client = createWebSocketTransportClient({ heartbeat: Infinity, WebSocket: WsClient });
  const upgraded = raw.next();
  await client.connect({ host, port: raw.port });
  const socket = await upgraded;
  const closed = Promise.withResolvers<number>();
  const chunks: Buffer[] = [];
  let closeRead = false;
  socket.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
    if (!closeRead) {
      const code = closeCodeOfMasked(Buffer.concat(chunks));
      if (code !== undefined) {
        closeRead = true;
        closed.resolve(code);
      }
    }
  });
  const ended = once(socket, 'end');
  const closing = client.disconnect();

  expect(await closed.promise).toBe(1000);
  const payload = Uint8Array.of(0x62, 0x65, 0x61, 0x74);
  socket.end(Buffer.concat([frameOf(0x9, payload), frameOf(0x8, Uint8Array.of(3, 232))]));
  await ended;
  await closing;

  const pong = Buffer.concat(chunks).subarray(8);
  expect([...pong.subarray(0, 2)]).toEqual([0x8a, 0x80 | payload.length]);
  expect(pong).toHaveLength(6 + payload.length);
  const decoded = pong.subarray(6).map((byte, index) => {
    return byte ^ (pong[2 + index] ?? 0);
  });
  expect(decoded).toEqual(Buffer.from(payload));
});

// what a client tells once open, in order: each error's message, then its close
const toldBy = (client: WebSocketTransportClient): unknown[][] => {
  const told: unknown[][] = [];

  client.on('error', (error) => {
    told.push(['error', error.message]);
  });
  client.on('close', (wasClean, wasQuick) => {
    told.push(['close', wasClean, wasQuick]);
  });

  return told;
};

for (const [label, WebSocket] of IMPLEMENTATIONS) {
  test.describe(`WebSocketTransportClient, close ordering on ${label}`, () => {
    test('raises no message for what comes after it sent its close', async () => {
      await using raw = await startRaw();
      await using client = createWebSocketTransportClient({ WebSocket });
      const upgraded = raw.next();
      const messages: number[][] = [];
      const early = Promise.withResolvers<void>();
      client.on('message', ({ data }) => {
        messages.push([...new Uint8Array(bytesOf(data))]);
        early.resolve();
      });
      await client.connect({ host, port: raw.port });
      const socket = await upgraded;
      socket.write(frameOf(0x2, Uint8Array.of(1)));
      await early.promise;
      const sent = once(socket, 'data');
      const closing = client.disconnect();

      expect(closeCodeOfMasked((await sent)[0] as Buffer)).toBe(1000);
      socket.end(
        Buffer.concat([frameOf(0x2, Uint8Array.of(2)), frameOf(0x8, Uint8Array.of(0x03, 0xe8))])
      );
      await closing;
      expect(messages).toEqual([[1]]);
    });
  });
}

test('counts the messages and pongs of a socket that shows none of its reads', async () => {
  const platform = createTestClock();
  const { FakeWebSocket, sockets: made } = createFakeWebSocket({ canPing: true });
  await using client = createWebSocketTransportClient({
    [PLATFORM]: platform,
    heartbeat: 20,
    WebSocket: FakeWebSocket,
  });
  const connecting = client.connect({ host, port: 80 });
  const socket = made[0];
  socket?.fireOpen();
  await connecting;

  await platform.tickAsync(10);
  socket?.onmessage?.({ data: Uint8Array.of(1).buffer });
  await platform.tickAsync(15);
  expect(socket?.pings).toBe(0);

  socket?.firePong(Uint8Array.of(2));
  await platform.tickAsync(19);
  expect(socket?.pings).toBe(0);
  await platform.tickAsync(1);
  expect(socket?.pings).toBe(1);

  await platform.tickAsync(10);
  socket?.onmessage?.({ data: Uint8Array.of(3).buffer });
  await platform.tickAsync(10);
  expect(socket?.wasTerminated).toBe(false);

  socket?.firePong(Uint8Array.of(4));
  const closed = nextEvent(client, 'close');
  await platform.tickAsync(10);
  expect(await closed).toEqual([false, false]);
  expect(socket?.wasTerminated).toBe(true);
});

test('pings once silent for 30 seconds, waits 30 seconds and asks for the root over ws when told nothing', async () => {
  const platform = createTestClock();
  const { FakeWebSocket, sockets: made } = createFakeWebSocket({ canPing: true });
  await using client = createWebSocketTransportClient({
    [PLATFORM]: platform,
    WebSocket: FakeWebSocket,
  });
  const connecting = client.connect({ host, port: 80 });
  const before = platform.armed.length;
  made[0]?.fireOpen();
  await connecting;

  expect(
    platform.armed.slice(before).map(({ delay }) => {
      return delay;
    })
  ).toEqual([30_000]);
  expect(CONNECT_DEFAULTS).toEqual({ pathname: '/', secured: false, timeout: 30_000 });
  expect(CLOSE_TIMEOUT).toBe(5_000);
  expect(MAXIMUM_MESSAGE_BYTES).toBe(16_778_240);
  await client.disconnect();
});

// spec 15.1
test.describe('WebSocketTransportClient, what its error tells', () => {
  const [[, TrackedGlobal], [, TrackedWs]] = IMPLEMENTATIONS;

  test('tells a server that drops without its closing handshake, by a FIN or a reset, by its unclean close alone, no error', async () => {
    await using raw = await startRaw();
    const drops = [
      (socket: Socket) => {
        socket.end();
      },
      // a linger of 0: its close an abort, a reset sent rather than a FIN (RFC 9293 §3.10.5)
      (socket: Socket) => {
        socket.resetAndDestroy();
      },
    ];

    for (const drop of drops) {
      const client = createWebSocketTransportClient({ WebSocket: TrackedWs });
      const told = toldBy(client);
      const upgraded = raw.next();

      await client.connect({ host, port: raw.port });

      const closed = nextEvent(client, 'close');

      drop(await upgraded);
      await closed;

      expect(told).toEqual([['close', false, false]]);
    }
  });

  // spec 15.3 and 15.12: a paused connection reads nothing of its socket, whose end it meets at
  // once all the same
  test('tells its close at once when its server ends the connection while it is paused, by a FIN or a reset', async () => {
    await using raw = await startRaw();
    const drops = [
      (socket: Socket) => {
        socket.end();
      },
      // a linger of 0: its close an abort, a reset sent rather than a FIN (RFC 9293 §3.10.5)
      (socket: Socket) => {
        socket.resetAndDestroy();
      },
    ];

    for (const drop of drops) {
      // * no heartbeat, never resumed: its socket's end alone tells its close
      const client = createWebSocketTransportClient({ heartbeat: Infinity, WebSocket: TrackedWs });
      const told = toldBy(client);
      const upgraded = raw.next();

      await client.connect({ host, port: raw.port });

      const socket = await upgraded;
      const closed = nextEvent(client, 'close');

      client.pause();
      await new Promise((resolve) => {
        setTimeout(resolve, 50);
      });
      drop(socket);
      await closed;

      expect(told).toEqual([['close', false, false]]);
      expect(client.isClosed()).toBe(true);
    }
  });

  test('tells a protocol error on its connection once, then its unclean close', async () => {
    await using raw = await startRaw();
    const client = createWebSocketTransportClient({ WebSocket: TrackedWs });
    const told: unknown[][] = [];
    const upgraded = raw.next();

    client.on('error', (error) => {
      told.push(['error', (error as Error & { code?: string }).code]);
    });
    client.on('close', (wasClean, wasQuick) => {
      told.push(['close', wasClean, wasQuick]);
    });
    await client.connect({ host, port: raw.port });

    const socket = await upgraded;
    const closed = nextEvent(client, 'close');

    // it ends its socket once the client's close came
    endOnClose(socket);
    socket.write(RESERVED_FRAME);
    socket.write(RESERVED_FRAME);
    await closed;

    expect(told).toEqual([
      ['error', 'WS_ERR_INVALID_OPCODE'],
      ['close', false, false],
    ]);
    expect(client.isClosed()).toBe(true);
  });

  // RFC 6455 §8.1 and §7.4.1, spec 15.3: in Node, `ws` and the global WebSocket alike close both
  // with 1007, .NET the reason with 1002; a page's as its browser does; rows of docs/support.md
  test('closes with 1007 a text message from its server that is no UTF-8, and with 1007 a close whose reason is no UTF-8', async () => {
    await using raw = await startRaw();
    const heard: Record<string, unknown[]> = {};

    for (const [label, Tracked] of [
      ['the global WebSocket', TrackedGlobal],
      ['ws', TrackedWs],
    ] as const) {
      const told: unknown[][] = [];
      const sent: (number | undefined)[] = [];

      for (const frame of [
        frameOf(0x1, Uint8Array.of(0xff, 0xfe)),
        frameOf(0x8, Uint8Array.of(0x03, 0xe8, 0xff, 0xfe)),
      ]) {
        const client = createWebSocketTransportClient({ WebSocket: Tracked });
        const upgraded = raw.next();

        client.on('error', (error) => {
          told.push(['error', (error as Error & { code?: string }).code]);
        });
        client.on('close', (wasClean, wasQuick) => {
          told.push(['close', wasClean, wasQuick]);
        });
        await client.connect({ host, port: raw.port });

        const socket = await upgraded;
        const closed = nextEvent(client, 'close');

        // it ends its socket once the client's close came, answering none
        socket.on('data', (chunk: Buffer) => {
          const code = closeCodeOfMasked(chunk);

          if (code !== undefined) {
            sent.push(code);
            socket.end();
          }
        });
        socket.write(frame);
        await closed;

        expect(client.isClosed()).toBe(true);
      }

      heard[label] = [told, sent];
    }

    // * one error then the close over `ws`, its close alone over the global WebSocket (spec 15.1)
    expect(heard).toEqual({
      'the global WebSocket': [
        [
          ['close', false, false],
          ['close', false, false],
        ],
        [1007, 1007],
      ],
      ws: [
        [
          ['error', 'WS_ERR_INVALID_UTF8'],
          ['close', false, false],
          ['error', 'WS_ERR_INVALID_UTF8'],
          ['close', false, false],
        ],
        [1007, 1007],
      ],
    });
  });

  test('fails with 1009 a message past its bound, telling one error that names maximumMessageBytes, then an unclean close, even when its server answers its close', async () => {
    await using raw = await startRaw();
    const client = createWebSocketTransportClient({
      maximumMessageBytes: 1_024,
      WebSocket: TrackedWs,
    });
    const told = toldBy(client);
    const causes: unknown[] = [];
    const sent: (number | undefined)[] = [];
    const upgraded = raw.next();

    client.on('error', (error) => {
      causes.push((error.cause as { code?: string } | undefined)?.code);
    });
    await client.connect({ host, port: raw.port });

    const socket = await upgraded;
    const closed = nextEvent(client, 'close');

    // its close answered with a 1009 of its own, then its end
    socket.on('data', (frame: Buffer) => {
      const code = closeCodeOfMasked(frame);

      if (code !== undefined) {
        sent.push(code);
        socket.end(CLOSE_1009);
      }
    });
    socket.write(frameOf(0x2, new Uint8Array(4_096)));
    await closed;

    expect(told).toEqual([
      [
        'error',
        'the connection is closed with 1009: a message past its maximumMessageBytes, 1024 bytes',
      ],
      ['close', false, false],
    ]);
    expect([causes, sent]).toEqual([['WS_ERR_UNSUPPORTED_MESSAGE_LENGTH'], [1009]]);
  });

  test('fails with 1009 a message past its bound for a server that never answers, telling one error, then an unclean close once its close timeout passed', async () => {
    await using raw = await startRaw();
    const client = createWebSocketTransportClient({
      closeTimeout: 200,
      maximumMessageBytes: 1_024,
      WebSocket: TrackedWs,
    });
    const told = toldBy(client);
    const upgraded = raw.next();

    await client.connect({ host, port: raw.port });

    const socket = await upgraded;
    const closed = nextEvent(client, 'close');
    const began = performance.now();

    // it reads its close and answers nothing, its socket held open
    socket.write(frameOf(0x2, new Uint8Array(4_096)));
    await closed;

    expect(performance.now() - began).toBeGreaterThanOrEqual(150);
    expect(told).toEqual([
      [
        'error',
        'the connection is closed with 1009: a message past its maximumMessageBytes, 1024 bytes',
      ],
      ['close', false, false],
    ]);
  });

  test('fails its connection on a protocol error whose error listener throws, telling its close all the same and dropping what it threw', async () => {
    using uncaught = trapUncaught();
    await using raw = await startRaw();
    const client = createWebSocketTransportClient({ WebSocket: TrackedWs });
    const closes: unknown[][] = [];
    const heard: (string | undefined)[] = [];
    const upgraded = raw.next();

    client.on('error', () => {
      throw new Error('an error listener that throws');
    });
    client.on('error', (error) => {
      heard.push((error as Error & { code?: string }).code);
    });
    client.on('close', (wasClean, wasQuick) => {
      closes.push([wasClean, wasQuick]);
    });
    await client.connect({ host, port: raw.port });

    const socket = await upgraded;

    endOnClose(socket);
    socket.write(RESERVED_FRAME);

    await expect
      .poll(() => {
        return closes;
      })
      .toEqual([[false, false]]);
    // * what the listener threw is dropped: the listener after it told the failure, and nothing else
    expect([heard, uncaught.thrown]).toEqual([['WS_ERR_INVALID_OPCODE'], []]);
    expect(client.isClosed()).toBe(true);
  });

  test('tells no error once open over the global WebSocket, its close alone, for a FIN, a reset or a protocol error', async () => {
    await using raw = await startRaw();
    const drops = [
      (socket: Socket) => {
        socket.end();
      },
      (socket: Socket) => {
        socket.resetAndDestroy();
      },
      (socket: Socket) => {
        endOnClose(socket);
        socket.write(RESERVED_FRAME);
      },
    ];

    for (const drop of drops) {
      const client = createWebSocketTransportClient({ WebSocket: TrackedGlobal });
      const told = toldBy(client);
      const upgraded = raw.next();

      await client.connect({ host, port: raw.port });

      const closed = nextEvent(client, 'close');

      drop(await upgraded);
      await closed;

      expect(told).toEqual([['close', false, false]]);
    }
  });
});

/**
 * A listener that answers each upgrade with its 101 and `frames` in one write, which its client reads
 * in one read, then ends its socket once the client's close came.
 */
const answeringWith = async (frames: Buffer) => {
  const peers = new Set<Socket>();
  const listener = createTcpServer((socket: TestTcpSocket) => {
    let head = '';

    peers.add(socket);
    socket.on('error', () => {});

    const onHead = (chunk: Buffer): void => {
      head += chunk.toString('latin1');

      const key = /^sec-websocket-key:[ \t]*(\S+)/imu.exec(head)?.[1];

      if (!head.includes('\r\n\r\n') || key === undefined) {
        return;
      }

      socket.off('data', onHead);
      endOnClose(socket);

      const accept = createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');

      socket.write(
        Buffer.concat([
          Buffer.from(
            `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
            'latin1'
          ),
          frames,
        ])
      );
    };

    socket.on('data', onHead);
  });

  listener.listen(0, host);
  await once(listener, 'listening');

  return {
    port: (listener.address() as AddressInfo).port,
    [Symbol.asyncDispose]: async () => {
      for (const peer of peers) {
        peer.destroy();
      }

      await new Promise((resolve) => {
        listener.close(resolve);
      });
      await allClosed();
    },
  };
};

// * a frame judged at its head over `ws`, which reads heads itself: a client takes no budget and
// no rate (spec 15.3, decision 0056)
test.describe('WebSocketTransportClient, the frames it reads at their heads', () => {
  const [, [, TrackedWs]] = IMPLEMENTATIONS;

  // a client over `ws` connected to a raw server, the close it sends and what it tells, in order
  const connectRaw = async (
    raw: Awaited<ReturnType<typeof startRaw>>,
    options: { maximumMessageBytes?: number; maximumMessageFrames?: number } = {}
  ) => {
    const client = createWebSocketTransportClient({ ...options, WebSocket: TrackedWs });
    const told = toldBy(client);
    const sent: number[] = [];
    const upgraded = raw.next();

    await client.connect({ host, port: raw.port });

    const socket = await upgraded;

    endOnClose(socket);
    socket.on('data', (frame: Buffer) => {
      const code = closeCodeOfMasked(frame);

      if (code !== undefined) {
        sent.push(code);
      }
    });

    return { client, sent, socket, told };
  };

  // spec 15.3
  test('fails with 1009 at its head, without waiting for its payload, a frame that would take its message past maximumMessageBytes, a continuation among them', async () => {
    await using raw = await startRaw();
    const whole = await connectRaw(raw, { maximumMessageBytes: 1_024 });
    const continued = await connectRaw(raw, { maximumMessageBytes: 1_024 });

    // a head that announces 4,096 bytes, none of them sent
    whole.socket.write(Uint8Array.of(0x82, 126, 0x10, 0x00));
    // 1,000 bytes, then a continuation's head that announces 100: 1,100 past 1,024
    continued.socket.write(
      Buffer.concat([
        Buffer.from([0x02, 126, 0x03, 0xe8]),
        new Uint8Array(1_000),
        Buffer.from([0x80, 100]),
      ])
    );

    for (const { sent, told } of [whole, continued]) {
      await expect
        .poll(() => {
          return [sent, told];
        })
        .toEqual([
          [1009],
          [
            [
              'error',
              'the connection is closed with 1009: a message past its maximumMessageBytes, 1024 bytes',
            ],
            ['close', false, false],
          ],
        ]);
    }
  });

  // spec 15.3; docs/support.md
  test('fails with 1008 the frame past maximumMessageFrames at its head, an empty frame counting', async () => {
    await using raw = await startRaw();
    const whole = await connectRaw(raw, { maximumMessageFrames: 4 });
    const past = await connectRaw(raw, { maximumMessageFrames: 4 });
    const withheld = await connectRaw(raw, { maximumMessageFrames: 4 });
    const heard: unknown[] = [];
    // three frames of a message, two of them empty
    const three = Buffer.from([0x02, 1, 0x78, 0x00, 0, 0x00, 0]);

    whole.client.on('message', ({ data }) => {
      heard.push([...new Uint8Array(data as ArrayBuffer)]);
    });

    // four frames are one message
    whole.socket.write(Buffer.concat([three, Buffer.from([0x80, 1, 0x79])]));
    await expect
      .poll(() => {
        return heard;
      })
      .toEqual([[0x78, 0x79]]);

    // an empty fifth fails it, its head whole
    past.socket.write(Buffer.concat([three, Buffer.from([0x00, 0, 0x00, 0])]));
    await expect
      .poll(() => {
        return [past.sent, past.told];
      })
      .toEqual([
        [1008],
        [
          [
            'error',
            'the connection is closed with 1008: a message past its maximumMessageFrames, 4 frames',
          ],
          ['close', false, false],
        ],
      ]);

    // ! `ws` counts a frame past its `maxFragments` once its payload came, not at its head: a fifth
    // that announces 10 bytes fails it with its tenth
    withheld.socket.write(Buffer.concat([three, Buffer.from([0x00, 0, 0x00, 10])]));
    await sleep(200);
    expect(withheld.sent).toEqual([]);
    withheld.socket.write(new Uint8Array(10));
    await expect
      .poll(() => {
        return withheld.sent;
      })
      .toEqual([1008]);
  });

  // RFC 6455 §5.1, §5.2, §5.4, §5.5; spec 15.3; docs/support.md
  test('fails with 1002 a frame head RFC 6455 forbids before its platform reads it', async () => {
    await using raw = await startRaw();
    const forbidden: [string, Uint8Array, number][] = [
      ['a reserved bit set', Uint8Array.of(0xc2, 0), 1002],
      ['a reserved opcode', Uint8Array.of(0x83, 0), 1002],
      ['a control frame not final', Uint8Array.of(0x09, 0), 1002],
      ['a continuation with no message under way', Uint8Array.of(0x80, 0), 1002],
      [
        'a data frame that is not a continuation while a message is under way',
        Uint8Array.of(0x02, 1, 0x78, 0x82, 1, 0x79),
        1002,
      ],
      ['a masked frame', Uint8Array.of(0x82, 0x80, 0, 0, 0, 0), 1002],
      ['a control frame longer than 125 bytes', Uint8Array.of(0x89, 126, 0, 126), 1002],
      // ! `ws` reads a 64-bit length past 2⁵³ − 1 as too long, 1009, its top bit among it
      [
        'a 64-bit length with its top bit set',
        Uint8Array.of(0x82, 127, 0x80, 0, 0, 0, 0, 0, 0, 0),
        1009,
      ],
    ];
    const sent: unknown[] = [];

    for (const [reason, bytes] of forbidden) {
      const connected = await connectRaw(raw);

      connected.socket.write(bytes);
      await expect
        .poll(() => {
          return connected.told.at(-1);
        })
        .toEqual(['close', false, false]);
      sent.push([reason, connected.sent]);
    }

    expect(sent).toEqual(
      forbidden.map(([reason, , code]) => {
        return [reason, [code]];
      })
    );
  });

  // spec 15.3, 15.12; RFC 6455 §7.1.7
  test('closes at once a connection whose verdict falls behind a message its router paused on, dropping what the pause holds', async () => {
    await using raw = await startRaw();

    // * the head right behind the paused message, then a second message past 125 bytes between
    for (const between of [[], [frameOf(0x2, new Uint8Array(200))]]) {
      const connected = await connectRaw(raw);
      const heard: unknown[] = [];

      connected.client.on('message', ({ data }) => {
        heard.push(typeof data === 'string' ? data : 'binary');
        connected.client.pause();
      });
      connected.socket.write(
        Buffer.concat([frameOf(0x1, Buffer.from('paused')), ...between, RESERVED_FRAME])
      );

      // never resumed: its verdict closes it all the same
      await expect
        .poll(() => {
          return [connected.sent, connected.told.at(-1)];
        })
        .toEqual([[1002], ['close', false, false]]);
      await new Promise((resolve) => {
        setTimeout(resolve, 100);
      });
      expect(heard).toEqual(['paused']);
      expect(connected.told.length).toBe(2);
    }
  });
});

// spec 15.15; RFC 6455 §4.1: a WebSocket opens with its 101, whatever its server wrote after it
test.describe('WebSocketTransportClient, a close its server wrote with its 101', () => {
  test('opens on a 101 written together with a close, hears what came before it once open, and tells one close', async () => {
    const message = frameOf(0x2, Uint8Array.of(0x2a));
    const close = frameOf(0x8, Uint8Array.of(0x03, 0xe8));
    const heard: Record<string, unknown[]> = {};

    for (const [label, Tracked] of IMPLEMENTATIONS) {
      for (const frames of [[close], [message, close]]) {
        await using server = await answeringWith(Buffer.concat(frames));
        const client = createWebSocketTransportClient({ WebSocket: Tracked });
        const told: unknown[] = [];
        const closed = nextEvent(client, 'close');

        client.on('message', ({ data }) => {
          told.push(['message', [...new Uint8Array(data as ArrayBuffer)], client.isOpen()]);
        });
        client.on('close', (wasClean, wasQuick) => {
          told.push(['close', wasClean, wasQuick]);
        });

        await client.connect({ host, port: server.port });
        told.push('connected');
        await closed;

        (heard[label] ??= []).push([told, client.isClosed()]);
      }
    }

    // * the connect first, then what came before the close, heard open, then one unclean close
    const expected = [
      [['connected', ['close', false, false]], true],
      [['connected', ['message', [0x2a], true], ['close', false, false]], true],
    ];

    expect(heard).toEqual({ 'the global WebSocket': expected, ws: expected });
  });
});

// spec 15.3
test.describe('WebSocketTransportClient, its close timeout', () => {
  const [, [, TrackedWs]] = IMPLEMENTATIONS;

  test("hands `maxPayload` and its close timeout to ws, an envelope's limit and CLOSE_TIMEOUT when not given", async () => {
    const given: unknown[] = [];
    const client = createWebSocketTransportClient({
      // no socket at all, refused as it is made: what the constructor is handed is all it reads
      WebSocket: function (_url: string, _protocols: unknown, options: { closeTimeout?: number }) {
        given.push(options);

        throw new Error('no socket');
      } as unknown as IWebSocketConstructor,
    });

    await client.connect({ host, port: 8_080 }).catch(() => {});

    expect(CLOSE_TIMEOUT).toBe(5_000);
    expect(given).toEqual([
      {
        closeTimeout: CLOSE_TIMEOUT,
        maxFragments: MAXIMUM_MESSAGE_FRAMES,
        maxPayload: MAXIMUM_MESSAGE_BYTES,
        perMessageDeflate: false,
      },
    ]);
  });

  test('holds its close timeout to a whole number of milliseconds, rounded, refusing zero, and runs on the clock it is given', async () => {
    const clock = createTestClock();

    expect(createWebSocketTransportClient({ clock }).clock).toBe(clock);
    expect(createWebSocketTransportClient().clock).toBe(PLATFORM_CLOCK);

    // a WebSocket's close timeout, its client's way, which the durations' harness plays by its
    // refusal; this loop holds, besides, what `ws` is handed
    const place = DURATIONS.places.find(({ id }) => {
      return id === 'webSocketTransport.closeTimeout';
    });
    const way = place?.ways.find(({ id }) => {
      return id === 'client';
    });

    expect(way).toBeDefined();

    for (const input of DURATIONS.inputs) {
      if (place === undefined || way === undefined || isExcused(place, { input, way })) {
        continue;
      }

      const duration = givenOf(input);
      const given: unknown[] = [];
      const building = (): WebSocketTransportClient => {
        return createWebSocketTransportClient({
          closeTimeout: duration,
          WebSocket: function (
            _url: string,
            _protocols: unknown,
            { closeTimeout }: { closeTimeout?: number }
          ) {
            given.push(closeTimeout);

            throw new Error('no socket');
          } as unknown as IWebSocketConstructor,
        });
      };

      if (outcomeOf(place, input).outcome === 'refused') {
        expect(building, input.name).toThrow(
          new ProgrammerError(refusalOf(place, { given: duration, phrase: 'a close timeout' }))
        );

        continue;
      }

      await building()
        .connect({ host, port: 8_080 })
        .catch(() => {});

      // `ws`'s timer holds what the transport holds, and never as the longest a timer holds
      expect(given, input.name).toEqual([
        duration === Infinity ? 2 ** 31 - 1 : Math.round(duration),
      ]);
    }
  });

  test('drops a server that never answers its disconnect once its close timeout passed, telling no error, its close as the disconnect said', async () => {
    await using raw = await startRaw();
    const client = createWebSocketTransportClient({ closeTimeout: 200, WebSocket: TrackedWs });
    const told = toldBy(client);
    const sent: number[] = [];
    const upgraded = raw.next();

    await client.connect({ host, port: raw.port });

    const socket = await upgraded;

    // it reads its close and answers nothing, its socket held open
    socket.on('data', (frame: Buffer) => {
      const code = closeCodeOfMasked(frame);

      if (code !== undefined) {
        sent.push(code);
      }
    });

    const began = performance.now();

    await client.disconnect();

    expect(performance.now() - began).toBeGreaterThanOrEqual(150);
    expect([told, sent]).toEqual([[['close', true, false]], [1000]]);
    expect(client.isClosed()).toBe(true);
  });

  test('waits for its server to end TCP once both closes went, to its close timeout, or for a second on .NET', async () => {
    for (const byServer of [false, true]) {
      await using raw = await startRaw();
      await using client = createWebSocketTransportClient({
        closeTimeout: 3_000,
        WebSocket: TrackedWs,
      });
      const upgraded = raw.next();
      await client.connect({ host, port: raw.port });
      const socket = await upgraded;
      const close = Promise.withResolvers<number>();
      const framer: Buffer[] = [];
      socket.on('data', (frame: Buffer) => {
        framer.push(frame);
        const code = closeCodeOfMasked(Buffer.concat(framer));
        if (code !== undefined) {
          close.resolve(code);
        }
      });
      const closed = nextEvent(client, 'close');
      const peerClose = frameOf(0x8, Uint8Array.of(3, 232));
      const began = performance.now();

      if (byServer) {
        socket.write(peerClose);
        expect(await close.promise).toBe(1000);
        await closed;
      } else {
        const closing = client.disconnect();
        expect(await close.promise).toBe(1000);
        socket.write(peerClose);
        await closing;
      }

      const elapsed = performance.now() - began;
      expect(elapsed).toBeGreaterThanOrEqual(2_900);
      expect(elapsed).toBeLessThan(8_000);
      expect(client.isClosed()).toBe(true);
    }
  });

  test('drops a peer that does not answer its close at its close timeout, not at its heartbeat', async () => {
    for (const sendsPong of [false, true]) {
      await using raw = await startRaw();
      await using client = createWebSocketTransportClient({
        heartbeat: 300,
        closeTimeout: 3_000,
        WebSocket: TrackedWs,
      });
      const upgraded = raw.next();
      await client.connect({ host, port: raw.port });
      const socket = await upgraded;
      const ping = Promise.withResolvers<void>();
      const close = Promise.withResolvers<void>();
      const chunks: Buffer[] = [];
      socket.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
        const bytes = Buffer.concat(chunks);
        if (bytes.length >= 14) {
          ping.resolve();
        }
        if (bytes.length >= 22) {
          close.resolve();
        }
      });

      await ping.promise;
      expect([...Buffer.concat(chunks).subarray(0, 2)]).toEqual([0x89, 0x88]);
      const closed = nextEvent(client, 'close');
      const began = performance.now();
      const closing = client.disconnect();
      await close.promise;
      const send = sendsPong
        ? setInterval(() => {
            socket.write(frameOf(0xa, Uint8Array.of(1)));
          }, 450)
        : undefined;
      try {
        expect(await closed).toEqual([true, false]);
        const elapsed = performance.now() - began;
        expect(elapsed).toBeGreaterThanOrEqual(2_900);
        expect(elapsed).toBeLessThan(8_000);
        const bytes = Buffer.concat(chunks);
        expect(bytes).toHaveLength(22);
        expect(closeCodeOfMasked(bytes.subarray(14))).toBe(1000);
        await closing;
      } finally {
        clearInterval(send);
      }
    }
  });

  test('waits on its server without end for a close timeout of Infinity, closing once it answers', async () => {
    await using raw = await startRaw();
    // ! `ws` is handed the longest a timer holds, 2³¹ − 1 ms, which it arms on every close
    const client = createWebSocketTransportClient({ closeTimeout: Infinity, WebSocket: TrackedWs });
    const told = toldBy(client);
    const sent: number[] = [];
    const upgraded = raw.next();

    await client.connect({ host, port: raw.port });

    const socket = await upgraded;

    // it reads its close and answers nothing, for longer than any close timeout of these tests
    socket.on('data', (frame: Buffer) => {
      const code = closeCodeOfMasked(frame);

      if (code !== undefined) {
        sent.push(code);
      }
    });

    let isSettled = false;
    const closing = client.disconnect().then(() => {
      isSettled = true;
    });

    await new Promise((resolve) => {
      setTimeout(resolve, 300);
    });

    expect([sent, isSettled]).toEqual([[1000], false]);

    // its answer, then its end, as a server ends the closing handshake
    socket.end(frameOf(0x8, Uint8Array.of(0x03, 0xe8)));
    await closing;

    expect(told).toEqual([['close', true, false]]);
    expect(client.isClosed()).toBe(true);
  });
});

test.describe('WebSocketTransportClient, heartbeat', () => {
  test("pings its server once silent for its heartbeat over a socket that can, and closes once its ping's echo has not come within its heartbeat", async () => {
    // * its heartbeat runs on its platform's clock, here a test's, stepped a heartbeat at a time
    const platform = createTestClock();
    const { FakeWebSocket, sockets: made } = createFakeWebSocket({ canPing: true });
    const client = createWebSocketTransportClient({
      [PLATFORM]: platform,
      heartbeat: 20,
      WebSocket: FakeWebSocket,
    });
    const connecting = client.connect({ host, port: 80 });
    const socket = made[0];
    const closed = nextEvent(client, 'close');

    // three answered, the fourth not
    if (socket !== undefined) {
      socket.answeredPings = 3;
    }

    socket?.fireOpen();
    await connecting;

    // four pings, a heartbeat apart, the fourth unanswered by the next
    await platform.tickAsync(80);

    expect([socket?.pings, socket?.wasTerminated]).toEqual([4, false]);

    await platform.tickAsync(20);

    // dropped a heartbeat past the ping it left unanswered, as a network drops it
    expect(await closed).toEqual([false, false]);
    expect([socket?.pings, socket?.wasTerminated]).toEqual([4, true]);
    expect([client.isClosed(), platform.countTimers()]).toEqual([true, 0]);
  });

  test("ends a connection whose heartbeat's drop throws, telling what it threw once and its close", async () => {
    const platform = createTestClock();
    const { FakeWebSocket, sockets: made } = createFakeWebSocket({ canPing: true });
    const client = createWebSocketTransportClient({
      [PLATFORM]: platform,
      heartbeat: 20,
      WebSocket: FakeWebSocket,
    });
    const connecting = client.connect({ host, port: 80 });
    const socket = made[0];
    const told: unknown[] = [];

    client.on('error', (error) => {
      told.push(['error', error.message]);
    });
    client.on('close', (...args) => {
      told.push(['close', ...args]);
    });

    // no ping answered, and a socket that never closes as it is terminated
    if (socket !== undefined) {
      socket.terminateBehaviour = 'throw';
    }

    socket?.fireOpen();
    await connecting;

    const closed = nextEvent(client, 'close');

    // its ping a heartbeat in, unanswered, its drop a heartbeat after
    await platform.tickAsync(40);
    await closed;

    expect(socket?.wasTerminated).toBe(true);
    expect(told).toEqual([
      ['error', 'terminate refused'],
      ['close', false, false],
    ]);
    expect(client.isClosed()).toBe(true);

    // a socket that closes after its connection ended tells nothing more
    socket?.fireClose({ code: 1006, reason: '' });
    expect(told).toHaveLength(2);
  });

  test('pings once silent for HEARTBEAT when told nothing', async () => {
    const platform = createTestClock();
    const { FakeWebSocket, sockets: made } = createFakeWebSocket({ canPing: true });
    const client = createWebSocketTransportClient({
      [PLATFORM]: platform,
      WebSocket: FakeWebSocket,
    });
    const connecting = client.connect({ host, port: 80 });
    // what is armed once open, its connect's own timeout armed before
    const before = platform.armed.length;

    made[0]?.fireOpen();
    await connecting;

    expect(
      platform.armed.slice(before).map(({ delay }) => {
        return delay;
      })
    ).toEqual([HEARTBEAT]);
    // asks for the root over ws within 30 seconds, and names no host nor port of its own
    expect(CONNECT_DEFAULTS).toEqual({ pathname: '/', secured: false, timeout: 30_000 });

    await client.disconnect();
  });

  test("beats nothing over a socket that cannot ping, a browser's, nor with a heartbeat of Infinity", async () => {
    const browser = createFakeWebSocket();
    const pinging = createFakeWebSocket({ canPing: true });
    const clients = [
      createWebSocketTransportClient({ heartbeat: 20, WebSocket: browser.FakeWebSocket }),
      createWebSocketTransportClient({ heartbeat: Infinity, WebSocket: pinging.FakeWebSocket }),
    ];

    for (const [index, client] of clients.entries()) {
      const connecting = client.connect({ host, port: 80 });

      [browser, pinging][index]?.sockets[0]?.fireOpen();
      await connecting;
    }

    await new Promise((resolve) => {
      setTimeout(resolve, 80);
    });

    expect(
      clients.map((client) => {
        return client.isOpen();
      })
    ).toEqual([true, true]);
    expect(pinging.sockets[0]?.pings).toBe(0);
  });

  test('stops beating once disconnected, dropped or closed by its server, and pings no socket that is closing', async () => {
    // * the heartbeat runs on its stack's platform clock (decision 0011), here a test's, which
    // moves as the test steps it, and no beat comes due as it sets up
    const platform = createTestClock();
    const { FakeWebSocket, sockets: made } = createFakeWebSocket({ canPing: true });
    const optionsOf = (): IWebSocketTransportClientOptions => {
      return { [PLATFORM]: platform, heartbeat: 20, WebSocket: FakeWebSocket };
    };
    const disconnected = createWebSocketTransportClient(optionsOf());
    const dropped = createWebSocketTransportClient(optionsOf());
    const closing = createWebSocketTransportClient(optionsOf());
    const closed = createWebSocketTransportClient(optionsOf());

    for (const [index, client] of [disconnected, dropped, closing, closed].entries()) {
      const connecting = client.connect({ host, port: 80 });

      made[index]?.fireOpen();
      await connecting;
    }

    // each beating, on its own timer
    expect(platform.countTimers()).toBe(4);

    await disconnected.disconnect();
    drop(dropped);
    made[3]?.fireClose({ code: 1001, reason: '' });

    // The server's close ends the heartbeat.
    (made[2] as { readyState: number }).readyState = 2;

    // those that closed beat no more, their timers gone
    expect(platform.countTimers()).toBe(1);

    await platform.tickAsync(20);
    await platform.tickAsync(20);

    // those that closed are never dropped, as a heartbeat still going would drop them
    expect(
      made.map((socket) => {
        return [socket.pings, socket.wasTerminated];
      })
    ).toEqual([
      [0, false],
      [0, false],
      [0, false],
      [0, false],
    ]);
    expect(platform.countTimers()).toBe(0);
    made[2]?.fireClose({ code: 1000, reason: '' });
  });

  test("runs on its platform's clock when given none, and on a test's once one replaces it", () => {
    const platform = createTestClock();
    const onItsPlatform = createWebSocketTransportClient();
    const onATest = createWebSocketTransportClient({ [PLATFORM]: platform });

    expect([onItsPlatform.clock === PLATFORM_CLOCK, onATest.clock === platform]).toEqual([
      true,
      true,
    ]);
    // * a replaced platform clock is one of its own, as any clock that is not the platform's
    expect(() => {
      createRouterClient(onATest, { clock: PLATFORM_CLOCK });
    }).toThrow(
      new ProgrammerError(
        "a client's router runs on the clock of its transport, one of its own, and was given another, the platform's"
      )
    );
  });

  test('closes when its server leaves its pings unanswered, telling no error', async () => {
    const server = await startServer({ autoPong: false });
    const [, TrackedWsWebSocket] = IMPLEMENTATIONS[1];
    const client = createWebSocketTransportClient({
      heartbeat: 40,
      WebSocket: TrackedWsWebSocket as unknown as IWebSocketConstructor,
    });
    const errors: Error[] = [];

    client.on('error', (error) => {
      errors.push(error);
    });

    try {
      await client.connect({ host, port: portOf(server) });

      expect(await nextEvent(client, 'close')).toEqual([false, false]);
      expect(errors).toEqual([]);
    } finally {
      await stopServer(server);
      await allClosed();
    }
  });
});

// an upgrade refused by the server's transport, marked, and one by a gateway, unmarked
const FORBIDDEN =
  'HTTP/1.1 403 Forbidden\r\nbead-refusal: host-refused\r\ncontent-length: 0\r\nconnection: close\r\n\r\n';
const BAD_GATEWAY = 'HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\nconnection: close\r\n\r\n';

/**
 * An HTTP server that upgrades as `ws` does until `refusal` is set, then answers each upgrade with
 * it, raw.
 */
const startRefusing = async (refusal?: string) => {
  const http = createNodeServer();
  const upgrading = new WebSocketServer({ noServer: true });
  const state = { refusal };

  // oxlint-disable-next-line bead/options-last -- Node's own, an `upgrade` listener's
  http.on('upgrade', (request, socket, head) => {
    if (state.refusal !== undefined) {
      return (socket.end(state.refusal), undefined);
    }

    return (
      upgrading.handleUpgrade(request, socket, head, (upgraded) => {
        upgrading.emit('connection', upgraded, request);
      }),
      undefined
    );
  });
  http.listen(0, host);
  await once(http, 'listening');

  return {
    port: (http.address() as AddressInfo).port,
    state,
    upgrading,
    [Symbol.asyncDispose]: async () => {
      for (const socket of upgrading.clients) {
        socket.terminate();
      }

      http.closeAllConnections();
      await new Promise((resolve) => {
        http.close(resolve);
      });
      await allClosed();
    },
  };
};

test.describe('WebSocketTransportClient, an upgrade refused', () => {
  const [[, TrackedGlobal], [, TrackedWs]] = IMPLEMENTATIONS;

  test('names the status and the reason of an upgrade refused', async () => {
    for (const [refusal, message] of [
      [FORBIDDEN, 'the server refused the upgrade: 403 host-refused'],
      [BAD_GATEWAY, 'the server refused the upgrade: 502'],
    ] as const) {
      await using refusing = await startRefusing(refusal);
      const client = createWebSocketTransportClient({
        WebSocket: TrackedWs as unknown as IWebSocketConstructor,
      });
      const reason: unknown = await client
        .connect({ host, port: refusing.port })
        .catch((error: unknown) => {
          return error;
        });

      expect(reason).toBeInstanceOf(ConnectError);
      expect((reason as ConnectError).message).toBe(message);
      // `ws`'s own, which ended the socket
      expect((reason as ConnectError).cause).toBeInstanceOf(Error);
      expect(client.isClosed()).toBe(true);
    }
  });

  test("fails its connect on an upgrade refused whose socket's terminate throws, what it threw the cause", async () => {
    await using refusing = await startRefusing(FORBIDDEN);
    const stubborn: WsWebSocket[] = [];
    // `ws`'s own socket, which throws as it is terminated, ending nothing
    const StubbornWs = class extends WsClient {
      override terminate(): void {
        stubborn.push(this);

        throw new Error('terminate refused');
      }
    };
    const client = createWebSocketTransportClient({
      WebSocket: StubbornWs as unknown as IWebSocketConstructor,
    });

    try {
      const reason: unknown = await client
        .connect({ host, port: refusing.port })
        .catch((error: unknown) => {
          return error;
        });

      expect(reason).toBeInstanceOf(ConnectError);
      expect((reason as ConnectError).message).toBe(
        'the server refused the upgrade: 403 host-refused'
      );
      expect((reason as ConnectError).cause).toEqual(new Error('terminate refused'));
      expect(stubborn).toHaveLength(1);
      expect(client.isClosed()).toBe(true);
    } finally {
      for (const socket of stubborn) {
        WsClient.prototype.terminate.call(socket);
      }
    }
  });

  test('names nothing of an upgrade refused but its close, over the global WebSocket', async () => {
    await using refusing = await startRefusing(FORBIDDEN);
    const client = createWebSocketTransportClient({ WebSocket: TrackedGlobal });

    const reason: unknown = await client
      .connect({ host, port: refusing.port })
      .catch((error: unknown) => {
        return error;
      });

    // its close's code alone, its error's message empty, as the WHATWG WebSockets Standard has it
    expect([reason instanceof ConnectError, (reason as ConnectError).message]).toEqual([
      true,
      '1006',
    ]);
    expect(client.isClosed()).toBe(true);
  });

  test('carries the last failure of a reconnect, an upgrade refused unmarked named by its status, over ws', async () => {
    await using refusing = await startRefusing();
    const client = createWebSocketTransportClient({
      WebSocket: TrackedWs as unknown as IWebSocketConstructor,
    });
    const reconnectOutcome = new Promise<unknown>((resolve) => {
      client.once('close', () => {
        client.reconnect({ delay: 10, maximumAttempts: 2 }).then(resolve, resolve);
      });
    });

    await client.connect({ host, port: refusing.port });
    refusing.state.refusal = BAD_GATEWAY;

    for (const socket of refusing.upgrading.clients) {
      socket.terminate();
    }

    const reason = await reconnectOutcome;

    expect(reason).toBeInstanceOf(ReconnectError);
    expect((reason as ReconnectError).cause).toEqual(
      new ConnectError('the server refused the upgrade: 502')
    );
    expect(client.isClosed()).toBe(true);
  });
});

test.describe('WebSocketTransportClient, by a name', () => {
  test('connects by a name to a server that listens on one loopback family alone, whichever it is', async () => {
    for (const address of await reachedByLocalhost()) {
      const server = createWebSocketTransportServer({ WebSocketServer });
      await using held = await startedAloneOn(server, address);
      const { port } = held;

      try {
        for (const [label, Tracked] of IMPLEMENTATIONS) {
          const client = createWebSocketTransportClient({
            WebSocket: Tracked as unknown as IWebSocketConstructor,
          });
          const began = performance.now();

          await client.connect({ host: 'localhost', port });

          // the families raced, as RFC 8305 asks: no wait on the one that is refused
          expect([address, label, client.isOpen(), performance.now() - began < 1_500]).toEqual([
            address,
            label,
            true,
            true,
          ]);
          await client.disconnect();
        }
      } finally {
        await server.stop();
        await allClosed();
      }
    }
  });
});

test.describe('WebSocketTransportClient, paused by its router', () => {
  const [, [, TrackedWs]] = IMPLEMENTATIONS;

  // spec 15.12.17; RFC 6455 §7.1.1
  test('a paused connection closes cleanly', async () => {
    const server = await startServer();
    const client = createWebSocketTransportClient({ closeTimeout: 2_000, WebSocket: TrackedWs });
    const connection = nextConnection(server);
    const heard: unknown[] = [];

    client.on('message', ({ data }) => {
      heard.push(data);
    });

    try {
      await client.connect({ host, port: portOf(server) });

      const { socket } = await connection;
      const own = client.socket as unknown as WsWebSocket;
      const codes = new Promise<number>((resolve) => {
        own.once('close', (code: number) => {
          resolve(code);
        });
      });

      client.pause();
      socket.send(new Uint8Array(4));
      await new Promise((resolve) => {
        setTimeout(resolve, 50);
      });

      // * paused, its socket reads no more, what it brought held
      expect([heard, own.isPaused]).toEqual([[], true]);

      const closed = nextEvent(client, 'close');
      const startedAt = performance.now();

      await client.disconnect();

      // it read its server's Close, its own pause opened: clean, long before its close timeout
      expect(await codes).toBe(1000);
      expect(await closed).toEqual([true, false]);
      expect(performance.now() - startedAt).toBeLessThan(1_500);
      expect(heard).toEqual([]);

      // * its pause outlasts the connection: one connected after holds until resumed
      const next = nextConnection(server);

      await client.connect({ host, port: portOf(server) });

      const { socket: again } = await next;

      again.send(Uint8Array.of(7));
      await new Promise((resolve) => {
        setTimeout(resolve, 50);
      });

      expect(heard).toEqual([]);

      client.resume();

      await expect
        .poll(() => {
          return heard.map((data) => {
            return [...new Uint8Array(data as ArrayBuffer)];
          });
        })
        .toEqual([[7]]);
      await client.disconnect();
    } finally {
      await stopServer(server);
      await allClosed();
    }
  });

  // spec 15.3 and 15.12
  test('drops a connection paused past twice its heartbeat by its own heartbeat, its server answering every ping', async () => {
    const server = await startServer();
    const client = createWebSocketTransportClient({ heartbeat: 200, WebSocket: TrackedWs });
    const connection = nextConnection(server);
    const told = toldBy(client);

    // * paused within the hand of a message, as a router at its intake's bound pauses: it reads
    // nothing more of its server, the echo of its ping among it
    client.on('message', () => {
      client.pause();
    });

    try {
      await client.connect({ host, port: portOf(server) });

      const { socket } = await connection;
      const closed = nextEvent(client, 'close');

      // its server's end answers every ping it reads
      socket.send(Uint8Array.of(1));
      await closed;

      // told closed, unclean, while still paused, and nothing else
      expect(told).toEqual([['close', false, false]]);
      expect(client.isClosed()).toBe(true);
    } finally {
      await stopServer(server);
      await allClosed();
    }
  });

  // spec 15.3 and 15.12
  test('drops a connection paused between messages past twice its heartbeat by its own heartbeat, its server answering every ping', async () => {
    const server = await startServer();
    const client = createWebSocketTransportClient({ heartbeat: 200, WebSocket: TrackedWs });
    const connection = nextConnection(server);
    const told = toldBy(client);

    try {
      await client.connect({ host, port: portOf(server) });

      const { socket } = await connection;
      const closed = nextEvent(client, 'close');

      // its server's end answers every ping it reads
      await once(socket, 'ping');

      // * paused once it pinged, outside the hand of a message, as a router pauses on its intake's
      // bound: its socket reads nothing more of its server
      client.pause();
      await closed;

      // told closed, unclean, while still paused, and nothing else
      expect(told).toEqual([['close', false, false]]);
      expect(client.isClosed()).toBe(true);
    } finally {
      await stopServer(server);
      await allClosed();
    }
  });

  // spec 15.1 and 15.12: its socket's end, which ends a paused connection, drops nothing of one not
  // paused; a close its server made is told unclean (spec 15.3)
  test('delivers each of 300 messages its server sends in one write with its close and its end, then tells its close', async () => {
    await using raw = await startRaw();
    const client = createWebSocketTransportClient({ WebSocket: TrackedWs });
    const told = toldBy(client);
    const delivered: number[][] = [];
    const upgraded = raw.next();
    const payloads = Array.from({ length: 300 }, (_, index) => {
      return [index >> 8, index & 0xff];
    });

    client.on('message', ({ data }) => {
      delivered.push([...new Uint8Array(data as ArrayBuffer)]);
    });
    await client.connect({ host, port: raw.port });

    const closed = nextEvent(client, 'close');

    (await upgraded).end(
      Buffer.concat([
        ...payloads.map((payload) => {
          return frameOf(0x2, Uint8Array.from(payload));
        }),
        frameOf(0x8, Uint8Array.of(0x03, 0xe8)),
      ])
    );
    await closed;

    expect(delivered).toEqual(payloads);
    expect(told).toEqual([['close', false, false]]);
  });
});

test('writes each automatic WebSocket pong to a socket that reports backpressure', async () => {
  const server = await startServer();
  await using client = createWebSocketTransportClient({ WebSocket: WsClient });
  let restore: (() => void) | undefined;

  try {
    const connected = nextConnection(server);
    await client.connect({ host, port: portOf(server) });
    const { socket: peer } = await connected;
    const native = client.socket as unknown as WsWebSocket & { _socket: Socket };
    const writes: Buffer[] = [];
    const held = mock.method(native._socket, 'write', (chunk: unknown) => {
      writes.push(
        typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk as Uint8Array)
      );
      return false;
    });
    restore = () => {
      held.mock.restore();
    };

    for (let index = 0; index < 4; index += 1) {
      writes.length = 0;
      const ping = once(native, 'ping');
      peer.ping(Uint8Array.of(index));
      await ping;
      expect(writes.length).toBeGreaterThan(0);
      expect(writes[0]![0]! & 0x0f).toBe(0x0a);
      expect(writes[0]![1]! & 0x80).toBe(0x80);
      expect(native.readyState).toBe(WsClient.OPEN);
    }
  } finally {
    restore?.();
    await client.disconnect({ isQuick: true });
    await stopServer(server);
    await allClosed();
  }
});

test('delivers binary as bytes', async () => {
  const server = await startServer();
  await using client = createWebSocketTransportClient({ WebSocket: IMPLEMENTATIONS[1][1] });

  try {
    const connected = nextConnection(server);
    await client.connect({ host, port: portOf(server) });
    const { socket } = await connected;
    const heard = once(socket, 'message');

    await client.send({ data: new TextEncoder().encode('hello') });

    const [data, isBinary] = (await heard) as [Buffer, boolean];
    expect([Array.from(data), isBinary]).toEqual([[104, 101, 108, 108, 111], true]);
  } finally {
    await client.disconnect({ isQuick: true });
    await stopServer(server);
    await allClosed();
  }
});

test('rejects with a ready state error before connecting', async () => {
  await using client = createWebSocketTransportClient();

  await expect(client.disconnect()).rejects.toMatchObject({
    got: ReadyState.UNINITIALIZED,
    name: 'ReadyStateError',
  });
});

test('rejects with a ready state error on a closed connection', async () => {
  const server = await startServer();
  await using client = createWebSocketTransportClient({ WebSocket: IMPLEMENTATIONS[1][1] });

  try {
    await client.connect({ host, port: portOf(server) });
    await client.disconnect();

    await expect(client.disconnect()).rejects.toMatchObject({
      got: ReadyState.CLOSED,
      name: 'ReadyStateError',
    });
  } finally {
    await stopServer(server);
    await allClosed();
  }
});

// spec 15.39: a client's TLS over ws's WebSocket, against a front over the spec's test PKI that pipes
// to a plain transport server
test.describe('createWebSocketTransportClient, a client certificate', () => {
  const TLS = Object.freeze({
    authorities: PKI.root,
    certificate: PKI.clientChain,
    key: PKI.clientKey,
  });
  // ws's WebSocket, its sockets tracked so that each test ends with them closed
  const [, [, TRACKED_WS]] = IMPLEMENTATIONS;

  /** A plain transport server on the loopback, and what closes it. */
  const startPlain = async () => {
    const server = createWebSocketTransportServer({ WebSocketServer });
    const { port } = await server.start({ address: host, findOpenPort: true });

    return {
      port,
      server,
      [Symbol.asyncDispose]: async () => {
        await server.stop();
        await allClosed();
      },
    };
  };

  /** A client over ws's WebSocket, given `tls`. */
  const clientOf = (tls: IWebSocketTransportClientOptions['tls']) => {
    return createWebSocketTransportClient({
      tls,
      WebSocket: TRACKED_WS as unknown as IWebSocketConstructor,
    });
  };

  /** Connects `client` to `port`, sends a message each way, and disconnects. */
  const exchangeOver = async (
    client: WebSocketTransportClient,
    {
      port,
      secured,
      server,
    }: { port: number; secured: boolean; server: Awaited<ReturnType<typeof startPlain>>['server'] }
  ) => {
    const received = new Promise<Data>((resolve) => {
      server.once('message', ({ data }) => {
        resolve(data);
      });
    });

    await client.connect({ host, port, secured });
    await client.send({ data: Buffer.from('hello') });
    expect(Buffer.from((await received) as Uint8Array)).toEqual(Buffer.from('hello'));

    const heard = nextEvent(client, 'message');
    const handle = server.clients[0]?.connectionHandle as TransportServerConnectionHandle;

    expect(handle).toBeDefined();
    await server.send({ data: Buffer.from('again') }, handle);
    expect(Buffer.from((await heard)[0].data as ArrayBuffer)).toEqual(Buffer.from('again'));
    await client.disconnect();
  };

  /** What a connect through `port` under TLS rejected with. */
  const refusedOf = async (client: WebSocketTransportClient, port: number) => {
    return client.connect({ host, port, secured: true }).then(
      () => {
        return 'connected';
      },
      (reason: unknown) => {
        return reason;
      }
    );
  };

  // spec 15.39
  test('connects presenting a client certificate under an intermediate to a server that requires one, trusting the server by the authorities it is given, over TLS 1.2 and TLS 1.3', async () => {
    await using plain = await startPlain();

    for (const maxVersion of TLS_VERSIONS) {
      await using front = await createTlsFront(plain.port, {
        maxVersion,
        requiresCertificate: true,
      });
      const client = clientOf(TLS);

      await exchangeOver(client, { port: front.port, secured: true, server: plain.server });
      expect(client.isSecure).toBe(true);
    }
  });

  // spec 15.39
  test('fails its connect presenting a client certificate its server does not trust, or none, over TLS 1.2 and TLS 1.3', async () => {
    await using plain = await startPlain();

    for (const maxVersion of TLS_VERSIONS) {
      await using front = await createTlsFront(plain.port, {
        maxVersion,
        requiresCertificate: true,
      });

      for (const tls of [
        { ...TLS, certificate: PKI.strangerClient, key: PKI.strangerClientKey },
        { authorities: PKI.root },
      ]) {
        const client = clientOf(tls);

        expect(await refusedOf(client, front.port)).toBeInstanceOf(ConnectError);
        expect(client.isClosed()).toBe(true);
      }
    }
  });

  // spec 15.39
  test('fails its connect to a server under no authority it trusts, given or of its platform', async () => {
    await using plain = await startPlain();

    for (const [serves, tls] of [
      ['stranger', TLS],
      ['server', { certificate: PKI.clientChain, key: PKI.clientKey }],
    ] as const) {
      await using front = await createTlsFront(plain.port, { serves });

      expect(await refusedOf(clientOf(tls), front.port)).toBeInstanceOf(ConnectError);
    }
  });

  // spec 15.39
  test('connects to a server by a host its certificate names, and fails its connect by one it does not', async () => {
    await using plain = await startPlain();

    for (const maxVersion of TLS_VERSIONS) {
      // * each leaf names one host alone, which takes it, and the other host of the same front
      // refuses it
      for (const [serves, named, other] of [
        ['named', 'localhost', '127.0.0.1'],
        ['addressed', '127.0.0.1', 'localhost'],
      ] as const) {
        await using front = await createTlsFront(plain.port, { maxVersion, serves });
        const taken = clientOf({ authorities: PKI.root });

        await taken.connect({ host: named, port: front.port, secured: true });
        expect(taken.isSecure).toBe(true);
        await taken.disconnect();

        const refused = clientOf({ authorities: PKI.root });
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
    await using plain = await startPlain();

    await exchangeOver(clientOf(TLS), { port: plain.port, secured: false, server: plain.server });
  });

  // spec 15.39
  test('refuses tls beside what it is given that keeps a TLS of its own', () => {
    const refusal = new ProgrammerError(
      "tls is refused beside a WebSocket without ws's shape, which keeps a TLS of its own"
    );

    // Node's global WebSocket, the default, and one shaped as a page's
    expect(() => {
      return createWebSocketTransportClient({ tls: TLS });
    }).toThrow(refusal);
    expect(() => {
      return createWebSocketTransportClient({
        tls: TLS,
        WebSocket: createFakeWebSocket().FakeWebSocket,
      });
    }).toThrow(refusal);

    // a tls of no member is none, and stands beside it
    expect(() => {
      return createWebSocketTransportClient({ tls: {} });
    }).not.toThrow();
  });
});

// spec 13.4.2: a client connects a host it judges on the loopback to the loopback itself
test.describe('WebSocketTransportClient, on the loopback', () => {
  /** A `ws` server on 127.0.0.1 that notes the `Host` of each upgrade it takes. */
  const startNoting = async () => {
    const server = await startServer();
    const hosts: (string | undefined)[] = [];

    server.on('connection', (_socket, request) => {
      hosts.push(request.headers.host);
    });

    return {
      hosts,
      port: portOf(server),
      [Symbol.asyncDispose]: () => {
        return stopServer(server);
      },
    };
  };

  /** Connects `client` to `target`, and disconnects it once open. */
  const openedTo = async (
    client: WebSocketTransportClient,
    target: { host: string; port: number }
  ) => {
    await client.connect(target);
    const isOpen = client.isOpen();
    await client.disconnect();

    return isOpen;
  };

  test("reaches a localhost name on the loopback whatever the platform's resolver answers", async () => {
    await using server = await startNoting();
    using resolver = replaceResolver();

    expect(
      await openedTo(createWebSocketTransportClient(), { host: PROBE, port: server.port })
    ).toBe(true);
    expect([resolver.asked, server.hosts]).toEqual([[], [`${PROBE}:${String(server.port)}`]]);
  });

  // spec 13.4; the WHATWG URL Standard, host parsing
  test('connects a host written 127.0.0.1. or 127.1 to the loopback, asking no resolver, and names it 127.0.0.1', async () => {
    await using server = await startNoting();
    using resolver = watchResolver();

    for (const written of ['127.0.0.1.', '127.1']) {
      for (const client of [
        createWebSocketTransportClient(),
        createWebSocketTransportClient({ WebSocket: WsClient as unknown as IWebSocketConstructor }),
      ]) {
        expect([written, await openedTo(client, { host: written, port: server.port })]).toEqual([
          written,
          true,
        ]);
      }
    }

    expect([resolver.asked, new Set(server.hosts)]).toEqual([
      [],
      new Set([`127.0.0.1:${String(server.port)}`]),
    ]);
  });

  // spec 13.4, 15.15
  test('refuses each connect target refusal of the vectors before anything moves, its state, its security and its target as they were', async () => {
    const { handed, Spied } = constructionsOf(WsClient);

    for (const entry of CONNECT_TARGET_REFUSALS) {
      // * once without a credential, and once with one, which its host or its port refuses first
      for (const credential of [undefined, BEARER]) {
        await using client = createWebSocketTransportClient({ WebSocket: Spied });
        const refused = (await settledOf(() => {
          return client.connect({
            host: entry.host,
            port: entry.port,
            ...(credential === undefined ? {} : { credential }),
          });
        })) as Error;
        const named = `${entry.name}, ${credential === undefined ? 'no credential' : 'a credential'}`;

        // * read once the refusal settled: a connect that moved constructs its socket before it does
        expect(
          [
            refused.constructor,
            refused.message,
            refused.cause,
            client.isUninitialized(),
            client.isSecure,
            handed,
          ],
          named
        ).toEqual([...connectRefusalOf(entry), undefined, true, false, []]);
        await expect(client.reconnect(), named).rejects.toThrow(
          'the transport client was never connected'
        );
      }
    }
  });

  // spec 15.15
  test('refuses a connect whose signal has already ended before anything moves, its state, its security and its target as they were', async () => {
    const { handed, Spied } = constructionsOf(WsClient);
    await using client = createWebSocketTransportClient({ WebSocket: Spied });
    const signal = AbortSignal.abort();

    expect(client.isSecure).toBe(false);
    await expect(client.connect({ host: '127.0.0.1', port: 8_080, signal })).rejects.toBeInstanceOf(
      CancelError
    );
    await expect(client.reconnect({ signal })).rejects.toThrow(
      new ProgrammerError('the transport client was never connected')
    );
    expect([client.isUninitialized(), client.isSecure, handed]).toEqual([true, false, []]);
  });

  // spec 15.2, 15.15
  test('refuses a list of subprotocols that is not tokens, no two alike, at its connect, after its path and before its credential, naming nothing of it and before anything moves', async () => {
    for (const [implementation, WebSocket] of IMPLEMENTATIONS) {
      const { handed, Spied } = constructionsOf(WebSocket);

      for (const { name, protocols, taken } of VECTORS.subprotocolLists) {
        if (!taken) {
          await using client = createWebSocketTransportClient({ WebSocket: Spied });
          const refused = (await settledOf(() => {
            return client.connect({ host, port: 8_080, protocols });
          })) as Error;

          expect(
            [refused.constructor, refused.message, refused.cause, client.isUninitialized(), handed],
            name + ' over ' + implementation
          ).toEqual([ProgrammerError, SUBPROTOCOL_REFUSAL, undefined, true, []]);
        }
      }
    }
  });

  // spec 15.15
  test("refuses what a connect is given in 15.15's order, the first that fails", async () => {
    const ws = constructionsOf(WsClient);
    const platform = constructionsOf(WebSocket);
    const badProtocols = ['a b'];
    const IN_THE_CLEAR =
      'a credential never crosses off the machine in the clear: connect over wss, or to a host on the loopback';

    for (const [given, Constructor, refusal] of [
      // its timeout before its port
      [
        { host: 'localhost', port: 65_536, timeout: 0 },
        ws.Spied,
        "a connect's timeout is a number of milliseconds from 1 to 2147483647, or Infinity for never, not 0",
      ],
      // its port before its host
      [
        { host: 'x y', port: 65_536 },
        ws.Spied,
        "a connect's port is a whole number from 1 to 65535, not 65536",
      ],
      // its host before its path
      [{ host: 'x y', pathname: 'bead%00path', port: 8_080 }, ws.Spied, NO_HOST],
      // its path before its subprotocols
      [
        {
          credential: BEARER,
          host: 'evil.example',
          pathname: 'bead%00path',
          port: 8_080,
          protocols: badProtocols,
        },
        ws.Spied,
        'the pathname "bead%00path" writes a path that holds %00, which no Bead server takes',
      ],
      // its subprotocols before its credential
      [
        { credential: 'a\nb', host: 'evil.example', port: 8_080, protocols: badProtocols },
        ws.Spied,
        SUBPROTOCOL_REFUSAL,
      ],
      // its host before its credential, which a host refused leaves unjudged
      [{ credential: BEARER, host: 'x y', port: 8_080 }, ws.Spied, NO_HOST],
      // a credential in the clear before a constructor without ws's shape
      [{ credential: BEARER, host: 'evil.example', port: 8_080 }, platform.Spied, IN_THE_CLEAR],
    ] as const) {
      await using client = createWebSocketTransportClient({ WebSocket: Constructor });
      const refused = (await settledOf(() => {
        return client.connect(given);
      })) as Error;

      expect([refused.message, client.isUninitialized()]).toEqual([refusal, true]);
    }

    expect([ws.handed, platform.handed]).toEqual([[], []]);
  });

  // spec 13.4, 15.40
  test('refuses a pathname whose path holds %00 at its connect, after its host and before anything moves', async () => {
    await using heard = await startHeard();
    const asked: string[] = [];
    // * a constructor that notes each URL it is given. The default client dials a loopback through
    // undici, which no constructor sees, so for it the state alone shows that nothing moved
    const spiedOf = (WebSocket: IWebSocketConstructor): IWebSocketConstructor => {
      return new Proxy(WebSocket, {
        construct: (target, given: unknown[]) => {
          asked.push(String(given[0]));

          return Reflect.construct(target, given) as object;
        },
      });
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
      for (const client of [
        createWebSocketTransportClient(),
        createWebSocketTransportClient({ WebSocket: spiedOf(WebSocket) }),
        createWebSocketTransportClient({ WebSocket: spiedOf(WsClient) }),
      ]) {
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
        await client[Symbol.asyncDispose]();
      }
    }

    // * before a credential's own checks, and before its provider is asked
    const provided: string[] = [];
    await using credited = createWebSocketTransportClient({ WebSocket: spiedOf(WsClient) });
    const refused = await settledOf(() => {
      return credited.connect({
        credential: () => {
          provided.push('asked');

          return BEARER;
        },
        host,
        pathname: 'bead%00path',
        port: heard.port,
      });
    });

    expect([
      (refused as Error).message,
      credited.isUninitialized(),
      provided,
      asked,
      heard.heard,
    ]).toEqual([
      'the pathname "bead%00path" writes a path that holds %00, which no Bead server takes',
      true,
      [],
      [],
      [],
    ]);
  });

  test("reaches a localhost name on the loopback whatever the platform's resolver answers, over ws", async () => {
    await using server = await startNoting();
    using resolver = replaceResolver();
    const client = createWebSocketTransportClient({
      WebSocket: WsClient as unknown as IWebSocketConstructor,
    });

    expect(await openedTo(client, { host: PROBE, port: server.port })).toBe(true);
    expect([resolver.asked, server.hosts]).toEqual([[], [`${PROBE}:${String(server.port)}`]]);
  });

  test("sends nothing through the platform's proxy to a host on the loopback", async () => {
    await using server = await startNoting();
    await using proxy = await startPlatformProxy();

    for (const named of [PROBE, host]) {
      expect(
        await openedTo(createWebSocketTransportClient(), { host: named, port: server.port })
      ).toBe(true);
    }

    // * the proxy stands for every request of the platform's, one off the machine among them, in the
    // clear so that it reads its line
    // nosemgrep: typescript.react.security.react-insecure-request.react-insecure-request
    expect((await fetch('http://bead.invalid/')).status).toBe(502);
    expect([proxy.received, server.hosts.length]).toEqual([
      ['GET http://bead.invalid/ HTTP/1.1'],
      2,
    ]);
  });

  test('says that a localhost name it could not connect went to the loopback, no resolver asked', async () => {
    await using closed = await closedPort();
    using resolver = replaceResolver();

    for (const client of [
      createWebSocketTransportClient(),
      createWebSocketTransportClient({ WebSocket: WsClient as unknown as IWebSocketConstructor }),
    ]) {
      const refused = await settledOf(() => {
        return client.connect({ host: PROBE, port: closed.port });
      });

      expect(refused).toBeInstanceOf(ConnectError);
      // * its cause, then where it went
      expect((refused as ConnectError).message).toMatch(/^1006: connect ECONNREFUSED /);
      expect((refused as ConnectError).message).toContain(
        `; ${PROBE} names the loopback: connected to 127.0.0.1 and ::1, no resolver asked`
      );
    }

    expect(resolver.asked).toEqual([]);
  });

  // spec 13.4; UTS #46, whose first step maps an ASCII letter to its lower case
  test('judges, dials, names and hands on the host it read: XN--LS8H.LOCALHOST as xn--ls8h.localhost on the loopback', async () => {
    const written = 'XN--LS8H.LOCALHOST';
    const read = 'xn--ls8h.localhost';
    const server = await startServer();
    const upgrades: (string | undefined)[][] = [];
    await using closed = await closedPort();
    using resolver = replaceResolver();
    const { handed, Spied } = constructionsOf(WsClient);

    server.on('connection', (_socket, request) => {
      upgrades.push([request.headers.host, request.headers.authorization]);
    });

    try {
      // * judged on the loopback, so its credential goes, and dialed there by its localhost name,
      // asking no resolver
      const client = createWebSocketTransportClient({ WebSocket: Spied });

      await client.connect({ credential: BEARER, host: written, port: portOf(server) });
      const opened = [client.isSecure, client.carries(BEARER)];
      await client.disconnect();

      // * named as it was read where every attempt failed
      await using failing = createWebSocketTransportClient({ WebSocket: Spied });
      const refused = (await settledOf(() => {
        return failing.connect({ host: written, port: closed.port });
      })) as Error;

      expect([
        opened,
        upgrades,
        resolver.asked,
        handed.map(({ options, url }) => {
          return [url, typeof options?.['createConnection']];
        }),
        refused.message.includes(
          `${read} names the loopback: connected to 127.0.0.1 and ::1, no resolver asked`
        ),
      ]).toEqual([
        [true, true],
        [[`${read}:${String(portOf(server))}`, BEARER]],
        [],
        [
          [`ws://${read}:${String(portOf(server))}/`, 'function'],
          [`ws://${read}:${String(closed.port)}/`, 'function'],
        ],
        true,
      ]);
    } finally {
      await stopServer(server);
    }
  });

  test("says nothing of the loopback once a localhost name's connect opened a socket", async () => {
    // * its upgrade refused, and its socket closed unanswered
    await using refusing = await startHeard();
    await using dropping = await startDropping();
    using resolver = replaceResolver();
    const failures: unknown[] = [];

    for (const port of [refusing.port, dropping.port]) {
      for (const client of [
        createWebSocketTransportClient(),
        createWebSocketTransportClient({ WebSocket: WsClient as unknown as IWebSocketConstructor }),
      ]) {
        failures.push(
          await settledOf(() => {
            return client.connect({ host: PROBE, port });
          })
        );
      }
    }

    expect(
      failures.map((failure) => {
        return failure instanceof ConnectError && !failure.message.includes('no resolver asked');
      })
    ).toEqual([true, true, true, true]);
    expect([resolver.asked, refusing.heard.length]).toEqual([[], 2]);
  });

  test("reaches a host on the loopback through undici's own dialer where undici resolves, and through Node's global one where it does not", async () => {
    await using server = await startNoting();
    // * a resolver that answers the loopback, so that the global WebSocket connects all the same
    using resolver = replaceResolver('127.0.0.1');

    expect(
      await openedTo(createWebSocketTransportClient(), { host: PROBE, port: server.port })
    ).toBe(true);
    expect(resolver.asked).toEqual([]);

    {
      using _absent = withoutUndici();

      expect(
        await openedTo(createWebSocketTransportClient(), { host: PROBE, port: server.port })
      ).toBe(true);
    }

    expect([resolver.asked, server.hosts.length]).toEqual([[PROBE], 2]);
  });

  // spec 13.4, 15.39; RFC 6066 §3
  test('connects over TLS naming its host without its final dot', async () => {
    await using server = await startNoting();
    // * `localhost.` is off the loopback, so a resolver is asked, which answers the loopback
    using resolver = replaceResolver('127.0.0.1');
    const clientOf = () => {
      return createWebSocketTransportClient({
        tls: { authorities: PKI.root },
        WebSocket: WsClient as unknown as IWebSocketConstructor,
      });
    };

    // * the leaf names `localhost` alone, which the handshake checked
    {
      await using front = await createTlsFront(server.port, { serves: 'named' });
      const client = clientOf();

      await client.connect({ host: 'localhost.', port: front.port, secured: true });
      const isOpen = client.isOpen();
      await client.disconnect();

      expect([isOpen, resolver.asked, front.serverNames, server.hosts]).toEqual([
        true,
        ['localhost.'],
        ['localhost'],
        [`localhost.:${String(front.port)}`],
      ]);
    }

    // * a name the leaf does not hold refused on it, the front reading no upgrade
    {
      await using front = await createTlsFront(server.port, { serves: 'named' });
      const client = clientOf();
      const refused = await settledOf(() => {
        return client.connect({ host: 'other.localhost.', port: front.port, secured: true });
      });

      await front.ended(1);
      expect([
        refused instanceof ConnectError,
        codesOf(refused).includes('ERR_TLS_CERT_ALTNAME_INVALID'),
        front.serverNames,
        server.hosts.length,
      ]).toEqual([true, true, ['other.localhost'], 1]);
    }
  });

  // spec 13.4, 15.2
  test('opens over wss on the loopback behind a server that prefers HTTP/2 and upgrades over HTTP/1.1', async () => {
    // * the default client takes no tls: its dialer trusts the process's own authorities
    const roots = getCACertificates('default');
    const negotiated: unknown[] = [];
    const secured = createSecureServer({
      allowHTTP1: true,
      cert: PKI.server,
      key: PKI.serverKey,
    }) as HTTP2TestServer;
    const websocket = new WebSocketServer({ server: secured as unknown as Server });

    secured.on('secureConnection', (socket) => {
      negotiated.push(socket.alpnProtocol);
    });
    setDefaultCACertificates([...roots, PKI.root]);
    secured.listen(0, '127.0.0.1');
    await once(secured, 'listening');

    try {
      for (const named of ['localhost', '127.0.0.1']) {
        const client = createWebSocketTransportClient();
        const connection = nextConnection(websocket);

        await client.connect({
          host: named,
          port: (secured.address() as AddressInfo).port,
          secured: true,
        });
        await connection;
        expect([named, client.isOpen(), client.isSecure]).toEqual([named, true, true]);
        await client.disconnect();
      }

      // * each connect asks HTTP/2 first, then HTTP/1.1 alone once its Extended CONNECT is refused
      expect(negotiated).toEqual(['h2', 'http/1.1', 'h2', 'http/1.1']);
    } finally {
      await stopServer(websocket);
      secured.close();
      setDefaultCACertificates(roots);
    }
  });

  // spec 13.4; RFC 8441 §4
  test('opens over the HTTP/2 stream of a front on the loopback that takes an Extended CONNECT', async () => {
    const roots = getCACertificates('default');
    const negotiated: unknown[] = [];
    const asked: unknown[] = [];
    const secured = createSecureServer({
      allowHTTP1: true,
      cert: PKI.server,
      key: PKI.serverKey,
      settings: { enableConnectProtocol: true },
    }) as HTTP2TestServer;

    secured.on('secureConnection', (socket) => {
      negotiated.push(socket.alpnProtocol);
    });
    secured.on('stream', (stream, headers) => {
      asked.push([headers[':method'], headers[':protocol'], headers[':path']]);
      stream.on('error', () => {});
      stream.respond({ ':status': 200 });
      // its client's close, answered 1000 in a frame of its own (RFC 6455 §5.5.1)
      stream.once('data', () => {
        stream.end(Buffer.from([0x88, 0x02, 0x03, 0xe8]));
      });
    });
    setDefaultCACertificates([...roots, PKI.root]);
    secured.listen(0, '127.0.0.1');
    await once(secured, 'listening');

    try {
      for (const named of ['localhost', '127.0.0.1']) {
        const client = createWebSocketTransportClient();

        await client.connect({
          host: named,
          pathname: 'bead[path]%',
          port: (secured.address() as AddressInfo).port,
          secured: true,
        });
        expect([named, client.isOpen()]).toEqual([named, true]);
        await client.disconnect();
      }

      expect([negotiated, asked]).toEqual([
        ['h2', 'h2'],
        [
          ['CONNECT', 'websocket', '/bead%5Bpath%5D%25'],
          ['CONNECT', 'websocket', '/bead%5Bpath%5D%25'],
        ],
      ]);
    } finally {
      secured.close();
      setDefaultCACertificates(roots);
    }
  });

  // spec 13.4; docs/support.md, Differences
  test("keeps a host's final dot in its TLS server name through Node's global dialer", async () => {
    await using server = await startNoting();
    await using front = await createTlsFront(server.port, { serves: 'named' });
    using resolver = replaceResolver('127.0.0.1');
    // * its default constructor, Node's global WebSocket for a host off the machine, whose roots
    // hold no test root, so its handshake fails after its ClientHello came
    const client = createWebSocketTransportClient();
    const refused = await settledOf(() => {
      return client.connect({ host: 'localhost.', port: front.port, secured: true });
    });

    await front.ended(1);
    expect([
      refused instanceof ConnectError,
      [...new Set(resolver.asked)],
      [...new Set(front.serverNames)],
      front.piped,
      server.hosts,
    ]).toEqual([true, ['localhost.'], ['localhost.'], 0, []]);
  });
});

test('refuses application TLS options in a browser before it constructs a WebSocket', () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'process');
  expect(descriptor).toBeDefined();
  Object.defineProperty(globalThis, 'process', { configurable: true, value: undefined });

  try {
    expect(() => {
      return createWebSocketTransportClient({
        WebSocket: globalThis.WebSocket,
        tls: { authorities: PKI.root },
      });
    }).toThrow(new ProgrammerError('a page chooses no TLS client certificate, its browser does'));
  } finally {
    if (descriptor !== undefined) {
      Object.defineProperty(globalThis, 'process', descriptor);
    }
  }
});

// spec 15.15
test('tells reconnect once its client is reconnecting: a send, a disconnect, a connect and a second reconnect its listener asks are refused, and no close is told', async () => {
  await playEach(playReconnectTold);
});

test('a dispose made by a listener of reconnect leaves its client closed, the reconnection cancelled', async () => {
  await playEach(playReconnectDisposed);
});

test('closes what the last attempt of a reconnection opened as it was ended, and nothing its client opened since', async () => {
  await playEach(playReconnectionEnded);

  // ended by a disconnect then its signal, by a server that withholds its Close until let go
  await Promise.all(
    IMPLEMENTATIONS.map(async ([, WebSocket]) => {
      const server = await startServer();
      const target = { host, port: portOf(server) };
      await using client = createWebSocketTransportClient({ WebSocket });
      const closes: unknown[] = [];
      const cancelling = new AbortController();
      const { connect } = client;
      let disconnecting: Promise<void> | undefined;
      let withholding: WsWebSocket | undefined;

      try {
        await client.connect(target);
        client.on('close', (...flags) => {
          closes.push(flags);
        });
        // it reads nothing of its connection, the client's Close among it
        server.once('connection', (socket) => {
          withholding = socket;
          socket.pause();
        });
        client.connect = async (options) => {
          await connect(options);
          disconnecting = client.disconnect();
          cancelling.abort();
        };

        await expect(client.reconnect({ signal: cancelling.signal })).rejects.toMatchObject(
          RECONNECTION_CANCELLED
        );
        client.connect = connect;
        expect([client.isClosing(), closes]).toEqual([true, []]);
        await expect(client.connect(target)).rejects.toThrow(
          new ProgrammerError('the transport client is already closing')
        );
        withholding?.resume();
        await disconnecting;
        expect(closes).toEqual([[true, false]]);
        await client.connect(target);
        await twoSeconds();
        expect([client.isOpen(), closes]).toEqual([true, [[true, false]]]);
      } finally {
        withholding?.resume();
        await client[Symbol.asyncDispose]();
        await stopServer(server);
      }
    })
  );
});

test('fails a connect whose timeout its clock cannot arm, its client closed, its server never reached', async () => {
  await Promise.all(
    IMPLEMENTATIONS.map(([, WebSocket]) => {
      return playUnarmedConnect(async (clock) => {
        const { counted, port, ...listener } = await startCounting();
        const client = createWebSocketTransportClient({ clock, WebSocket });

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
    })
  );
});

test('fails a connect by the first of its ends to come, cancelled, disposed or timed out', async () => {
  await playEach(playFirstEnd);
});

const crossing = () => {
  const { FakeWebSocket, sockets } = createFakeWebSocket();
  const client = createWebSocketTransportClient({ WebSocket: FakeWebSocket });

  return Promise.resolve({
    answer: () => {
      sockets[0]?.fireOpen();
    },
    clean: [1000],
    cancelled: [undefined],
    client,
    connect: (signal?: AbortSignal) => {
      return client.connect({ host: 'h', port: 1, signal });
    },
    heard: () => {
      return sockets[0]?.closeCodes;
    },
  });
};

test('a dispose as its connect opens leaves no connection open behind it', async () => {
  await playCrossing(crossing);
});

test('fails a connect cancelled as it opens, its client closed, and never opens past its cancel', async () => {
  await playCancelledAsItOpens(crossing);

  const { FakeWebSocket, sockets } = createFakeWebSocket();
  const giving = new AbortController();
  await using client = createWebSocketTransportClient({ WebSocket: FakeWebSocket });
  let closes = 0;

  client.on('close', () => {
    closes += 1;
    giving.abort();
  });

  const connecting = client.connect({ host: 'h', port: 1, signal: giving.signal });

  await twoTurns();
  sockets[0]?.fireOpen();
  sockets[0]?.fireClose({ code: 1001, reason: '' });
  await connecting;
  expect(client.isClosed()).toBe(true);
  expect(closes).toBe(1);
});

test('refuses a text message before it goes, its connection kept (spec 15.2)', async () => {
  for (const [named, WebSocket] of IMPLEMENTATIONS) {
    const server = await startServer();
    await using client = createWebSocketTransportClient({ WebSocket });
    const heard = Promise.withResolvers<[number[], boolean]>();

    try {
      server.on('connection', (socket) => {
        socket.on('message', (data, isBinary) => {
          heard.resolve([[...(data as Buffer)], isBinary]);
        });
      });

      // its state is judged first
      expect(await toldOf(client.send({ data: 'text' }))).toEqual([
        'ReadyStateError',
        'the transport client is uninitialized, not open',
      ]);
      await client.connect({ host, port: portOf(server) });
      expect(await toldOf(client.send({ data: 'text' }))).toEqual([
        'ProgrammerError',
        'a WebSocket connection carries envelopes, as bytes',
      ]);
      await client.send({ data: Uint8Array.of(1, 2) });
      expect([named, await heard.promise, client.isOpen()]).toEqual([named, [[1, 2], true], true]);
    } finally {
      await client[Symbol.asyncDispose]();
      await stopServer(server);
    }
  }
});

// spec 15.1
test('sends what a buffer held as its send was called, refilled while its socket is full', async () => {
  const server = await startServer();
  // over `ws`, whose socket alone tells what it holds, and so has a queue in front of it
  await using client = createWebSocketTransportClient({ WebSocket: WsClient });
  const connected = once(server, 'connection');
  const heard: number[] = [];
  const all = Promise.withResolvers<void>();

  try {
    await client.connect({ host, port: portOf(server) });

    const [socket] = (await connected) as [WsWebSocket];

    socket.pause();
    socket.on('message', (message) => {
      const data = nodeBufferOf(message);
      heard.push(
        data.length === 65_536 &&
          data.every((byte) => {
            return byte === data[0];
          })
          ? (data[0] ?? -1)
          : -1
      );

      if (heard.length === 100) {
        all.resolve();
      }
    });

    // a Node `Buffer`, whose `slice` is a view
    const buffer = Buffer.alloc(65_536);

    for (let count = 0; count < 100; count += 1) {
      buffer.fill(count);
      await client.send({ data: buffer });
    }

    buffer.fill(255);
    socket.resume();
    await all.promise;
    expect(heard).toEqual([...Array(100).keys()]);
  } finally {
    await client[Symbol.asyncDispose]();
    await stopServer(server);
  }
});
