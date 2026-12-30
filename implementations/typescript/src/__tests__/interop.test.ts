import type { AccessTokenProvider } from '../credentials/authenticating';
// ── Interop ───────────────────────────────────────────────────────────────────

// Bead's TypeScript client against the C# and Rust servers of the interop service, over WebSocket,
// HTTP and MQTT 5, AMQP 1.0 the C# one's alone, and its HTTP caller against their gateways: the
// same procedures, failures and cancel; skipped, saying so, without .NET, a broker or
// `BEAD_INTEROP_RUST_SERVER`.

// dependencies

import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { WebSocket as WsWebSocket } from 'ws';
import type { BackgroundMessage, ICallRecord } from '../../devtools/messages';
import { createServerPort } from '../../devtools/server-port';
import { INTEROP_SERVICE } from '../../interop/credentials';
import { InteropClient, InteropProcedures } from '../../interop/generated/interop_bead';
import { offerInteropClient } from '../../interop/handlers';
import { PAYLOAD_CODECS } from '../envelope/payloads';
import type { BrokerTransportClient, FetchLike } from '../transport/client-types';
import { createLinkRelay, type ILinkRelay } from '../net/__tests__/link-relay';
import { ParcelKind, readParcel } from '../broker/parcel';
import { createBrokerParticipant, type IBrokerParticipant } from '../broker/broker-participant';
import { createAmqpBrokerAdapter } from '../amqp/amqp-broker-adapter';
import { createMqttBrokerAdapter } from '../mqtt/mqtt-broker-adapter';
import { noop } from '../runtime/noop';
import type { IBrokerAdapter } from '../transport/types';
import { createClient } from '../client';
import type { IClient } from '../client-types';
import { TranscodingHttpClient } from '../transcoding/__tests__/generated/bead_http';
import { startTranscoding } from '../transcoding/__tests__/transcoding-service';
import { createHTTPClient, type HTTPClient } from '../http/http-client';
import {
  CancelError,
  createWebSocketClient,
  CredentialScheme,
  FailureScope,
  ProtocolCode,
  TimeoutError,
  type WebSocketClient,
} from '../websocket/websocket-client';

// interfaces

/** Where an interop server listens: over WebSocket, HTTP and its HTTP/JSON gateway. */
interface IPorts {
  debuggingPort?: number;
  gatewayPort?: number;
  httpPort: number;
  port: number;
}

/** An interop server the cases call: the name it serves alone over a broker, and its ports. */
interface IInteropServer {
  readonly name: string;
  readonly portsOf: () => IPorts;
}

/**
 * The participant the TypeScript client links over a broker by, through a relay of the test's own
 * that a cut ends, its adapter wrapped so that a test has it publish each parcel twice, and the
 * ACCEPTs it read for an opener's half it had read one for already.
 */
interface IBrokerLink {
  acceptedTwice: number;
  isCopying: boolean;
  readonly participant: IBrokerParticipant;
  readonly relay: ILinkRelay;
}

// types

/** A client the interop's cases call through, whichever its transport. */
type InteropTransportClient = HTTPClient | IClient<BrokerTransportClient> | WebSocketClient;

// constants

// the C# side, found from the repository's root, the directory up from this test that holds
// spec/spec.md, as the C# side finds this one
const DOTNET = ((): string => {
  for (let directory = new URL('./', import.meta.url); ; directory = new URL('../', directory)) {
    if (existsSync(new URL('spec/spec.md', directory))) {
      return fileURLToPath(new URL('implementations/dotnet/', directory));
    }

    if (new URL('../', directory).href === directory.href) {
      throw new Error('no spec/spec.md above this test');
    }
  }
})();

const HOST = '127.0.0.1';
const DEBUGGING_TOKEN = randomBytes(32).toString('hex');
const DEBUG_RECORDS = new URL('../../../../spec/debug-records.json', import.meta.url);

/** Whether .NET answers, to build and start the C# server. */
const HAS_DOTNET = spawnSync('dotnet', ['--version'], { stdio: 'ignore' }).status === 0;

/**
 * An access token of the interop service's HS256 issuer for `sub`, holding an hour on the platform's
 * clock, signed with its published test key: the server verifies it with the same.
 */
const interopTokenOf = (sub: string): string => {
  const key = INTEROP_SERVICE.credentials.jwt.keys.find(({ algorithm }) => {
    return algorithm === 'HS256';
  });
  const part = (value: object): string => {
    return Buffer.from(JSON.stringify(value)).toString('base64url');
  };
  const now = Math.floor(Date.now() / 1_000);
  const signingInput = `${part({ alg: 'HS256', typ: 'at+jwt' })}.${part({
    aud: INTEROP_SERVICE.credentials.jwt.audience,
    client_id: 'bead-interop-client',
    exp: now + 3_600,
    iat: now,
    iss: key?.issuer,
    jti: 'at-interop-0001',
    sub,
  })}`;
  const signature = createHmac('sha256', Buffer.from(key?.jwk.k ?? '', 'base64url'))
    .update(signingInput)
    .digest('base64url');

  return `${signingInput}.${signature}`;
};

/** How long a stream waits for its place, in milliseconds: the gateway keeps one stream an address. */
const PATIENCE = 10_000;

// the server's pathname, and the client's, which writes the same path,
// `/bead%20path/%C3%A9%7C%5Bx%5D%25` (spec 15.40)
const SERVED_PATHNAME = '/bead path/é|[x]%';
const CONNECTED_PATHNAME = 'bead path/é|[x]%';

/** Whether the interop must run: a path to the other side gone wrong then fails, not skips. */
const REQUIRED = process.env['BEAD_INTEROP_REQUIRED'] === '1';

// the Rust interop server, built (`cargo build -p francisdesjardins-bead-interop-server`), where
// one is named: never built here, which `cargo` would do on every run
const RUST_SERVER = process.env['BEAD_INTEROP_RUST_SERVER'];
const NO_RUST_SERVER =
  'no Rust server: BEAD_INTEROP_RUST_SERVER names no bead-interop-server built';

// the broker the MQTT 5 cases call through, where one is given, and the run's password
const MQTT_URL = process.env['BEAD_MQTT_URL'];
const MQTT_PASSWORD = process.env['BEAD_MQTT_PASSWORD'] ?? '';
const IS_MQTT_REQUIRED = process.env['BEAD_MQTT_REQUIRED'] === '1';
const NO_BROKER = 'no broker: BEAD_MQTT_URL is not set (node tools/mqtt-broker.mjs start)';

// the broker the AMQP 1.0 cases call through, where one is given, and the run's password
const AMQP_URL = process.env['BEAD_AMQP_URL'];
const AMQP_PASSWORD = process.env['BEAD_AMQP_PASSWORD'] ?? '';
const IS_AMQP_REQUIRED = process.env['BEAD_AMQP_REQUIRED'] === '1';
const NO_AMQP_BROKER = 'no broker: BEAD_AMQP_URL is not set (node tools/amqp-broker.mjs start)';

const SLOW = { milliseconds: 3_600_000 };

// the link of the TypeScript client over each broker, by its label, while its cases run
const brokerLinks = new Map<string, IBrokerLink>();

/** The link of the TypeScript client over the broker `label` names, while its cases run. */
const brokerLinkOf = (label: string): IBrokerLink => {
  const link = brokerLinks.get(label);

  if (link === undefined) {
    throw new Error(`no link over ${label}`);
  }

  return link;
};

/**
 * Each transport an interop server is called over: its client, how it connects to that server,
 * whether it carries transfers, and whether it plays here.
 */
const TRANSPORTS = [
  {
    carriesTransfers: true,
    connect: (client: InteropTransportClient, server: IInteropServer): Promise<void> => {
      return (client as WebSocketClient).connect({ host: HOST, port: server.portsOf().port });
    },
    create: (accessToken?: AccessTokenProvider): InteropTransportClient => {
      return createWebSocketClient({ accessToken });
    },
    label: 'WebSocket',
    skipped: undefined,
  },
  {
    carriesTransfers: false,
    connect: (client: InteropTransportClient, server: IInteropServer): Promise<void> => {
      return (client as HTTPClient).connect({ host: HOST, port: server.portsOf().httpPort });
    },
    create: (accessToken?: AccessTokenProvider): InteropTransportClient => {
      return createHTTPClient({ accessToken, transport: { fetch: fetchInOrder() } });
    },
    label: 'HTTP',
    skipped: undefined,
  },
  {
    carriesTransfers: true,
    connect: (client: InteropTransportClient, server: IInteropServer): Promise<void> => {
      return (client as IClient<BrokerTransportClient>).connect({ server: server.name });
    },
    create: (accessToken?: AccessTokenProvider): InteropTransportClient => {
      return createClient(
        { transport: brokerLinkOf('MQTT 5').participant.client() },
        { accessToken }
      );
    },
    label: 'MQTT 5',
    skipped: MQTT_URL === undefined && !IS_MQTT_REQUIRED ? NO_BROKER : undefined,
  },
  {
    carriesTransfers: true,
    connect: (client: InteropTransportClient, server: IInteropServer): Promise<void> => {
      return (client as IClient<BrokerTransportClient>).connect({ server: server.name });
    },
    create: (accessToken?: AccessTokenProvider): InteropTransportClient => {
      return createClient(
        { transport: brokerLinkOf('AMQP 1.0').participant.client() },
        { accessToken }
      );
    },
    label: 'AMQP 1.0',
    skipped: AMQP_URL === undefined && !IS_AMQP_REQUIRED ? NO_AMQP_BROKER : undefined,
  },
] as const;

// the brokers the interop runs over, each the URL of its fixture and its adapter through a relay
const BROKERS: Readonly<
  Record<
    string,
    {
      adapterOf: (url: string) => IBrokerAdapter;
      required: string;
      url: string | undefined;
      variable: string;
    }
  >
> = Object.freeze({
  'AMQP 1.0': {
    adapterOf: (url: string) => {
      return createAmqpBrokerAdapter({ id: 'ts-client', password: AMQP_PASSWORD, url });
    },
    required: NO_AMQP_BROKER,
    url: AMQP_URL,
    variable: 'BEAD_AMQP_URL',
  },
  'MQTT 5': {
    adapterOf: (url: string) => {
      return createMqttBrokerAdapter({ id: 'ts-client', password: MQTT_PASSWORD, url });
    },
    required: NO_BROKER,
    url: MQTT_URL,
    variable: 'BEAD_MQTT_URL',
  },
});

// helpers

/**
 * A fetch that sends an envelope only once the server said it had the one before — its head came
 * back (section 15.7) — as a socket keeps them in order: a cancel never overtakes its request, which
 * the server would bury unseen.
 */
const fetchInOrder = (): FetchLike => {
  let before: Promise<unknown> = Promise.resolve();

  return (url, init) => {
    if (init.body === undefined) {
      return (globalThis.fetch as FetchLike)(url, init);
    }

    const sent = before.then(() => {
      return (globalThis.fetch as FetchLike)(url, init);
    });

    before = sent.catch(noop);

    return sent;
  };
};

/**
 * The ports a line of the server says it listens on: `{"port":n,"httpPort":m}`, and
 * `"gatewayPort"` where it serves the gateway; none for any other line.
 */
const portsOfLine = (line: string): IPorts | undefined => {
  try {
    const { debuggingPort, gatewayPort, httpPort, port } = JSON.parse(line) as {
      debuggingPort?: unknown;
      gatewayPort?: unknown;
      httpPort?: unknown;
      port?: unknown;
    };

    if (typeof port !== 'number' || typeof httpPort !== 'number') {
      return undefined;
    }

    return {
      httpPort,
      port,
      ...(typeof debuggingPort === 'number' ? { debuggingPort } : {}),
      ...(typeof gatewayPort === 'number' ? { gatewayPort } : {}),
    };
  } catch {
    return undefined;
  }
};

/** The HTTP/JSON gateway of the `side` server, at the port its line said. */
const gatewayOf = (side: string, { gatewayPort }: IPorts): string => {
  if (gatewayPort === undefined) {
    throw new Error(`the ${side} interop server said no gatewayPort`);
  }

  return `http://${HOST}:${String(gatewayPort)}`;
};

/**
 * An interop server, started, and the ports it says it listens on: what `dotnet run` writes first,
 * as it builds, comes before.
 */
const startServer = async (
  server: ChildProcessWithoutNullStreams
): Promise<{ ports: IPorts; server: ChildProcessWithoutNullStreams }> => {
  server.stderr.pipe(process.stderr);

  for await (const line of createInterface({ input: server.stdout })) {
    const ports = portsOfLine(line);

    if (ports !== undefined) {
      return { ports, server };
    }
  }

  throw new Error(`the interop server ${server.spawnfile} ended before it said its port`);
};

/**
 * The TypeScript client's link over a broker: its participant `ts-client`, started through a relay
 * of the test's own, its adapter, `adapterOf` the relay's URL, wrapped to publish each parcel twice
 * while `isCopying`, and every ACCEPT it reads for a half it read one for already counted.
 */
const startBrokerLink = async (
  url: string,
  adapterOf: (relayed: string) => IBrokerAdapter
): Promise<IBrokerLink> => {
  const broker = new URL(url);
  const relay = await createLinkRelay({ host: broker.hostname, port: Number(broker.port) });
  const adapter = adapterOf(`${broker.protocol}//${HOST}:${String(relay.port)}`);
  const answered = new Set<string>();
  const copying = Object.assign(Object.create(adapter) as IBrokerAdapter, {
    publish: (publication: Parameters<IBrokerAdapter['publish']>[0]) => {
      if (link.isCopying) {
        void adapter.publish(publication).catch(noop);
      }

      return adapter.publish(publication);
    },
  });
  const participant = createBrokerParticipant({ adapter: copying, reconnect: { delay: 100 } });
  const link: IBrokerLink = { acceptedTwice: 0, isCopying: false, participant, relay };

  // * an ACCEPT for an opener's half it read one for already: a second member of a group, or a
  // second group, handed the OPEN
  adapter.on('message', ({ payload, topic }) => {
    const read = readParcel(payload);

    if (topic[1] !== 'i' || !('parcel' in read) || read.parcel.kind !== ParcelKind.ACCEPT) {
      return;
    }

    const half = Buffer.from(read.parcel.opener).toString('hex');

    link.acceptedTwice += answered.has(half) ? 1 : 0;
    answered.add(half);
  });
  await participant.start();

  return link;
};

/**
 * The TypeScript interop server, started over the broker `variable` names beside the other side's,
 * its first line read: the other brokers' variables left out, so that each broker's run starts a
 * participant of its own.
 */
const startTypeScriptServer = async (variable: string): Promise<ChildProcessWithoutNullStreams> => {
  const env = { ...process.env };

  for (const { variable: other } of Object.values(BROKERS)) {
    if (other !== variable) {
      // oxlint-disable-next-line typescript/no-dynamic-delete -- an environment, by its names
      delete env[other];
    }
  }

  return (await startServer(spawnTypeScriptServer(env))).server;
};

const spawnTypeScriptServer = (env: NodeJS.ProcessEnv): ChildProcessWithoutNullStreams => {
  return spawn(process.execPath, ['interop/serve.ts'], {
    cwd: fileURLToPath(new URL('../../', import.meta.url)),
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
};

const isCapacityExceeded = (reason: unknown): boolean => {
  return (reason as { code?: unknown } | undefined)?.code === ProtocolCode.CAPACITY_EXCEEDED;
};

const pause = (milliseconds: number): Promise<void> => {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
};

// * a stream's end, once the gateway frees the place the test before held: busy before any entry, it goes again
const failureOnceAdmitted = async (stream: () => Promise<void>): Promise<unknown> => {
  const since = performance.now();

  for (;;) {
    const failure = await stream().then(
      () => {
        return new Error('the stream ended with no failure');
      },
      (reason: unknown) => {
        return reason;
      }
    );

    if (!isCapacityExceeded(failure) || performance.now() - since > PATIENCE) {
      return failure;
    }

    await pause(50);
  }
};

// a stream's first entry, once the gateway has its place, as failureOnceAdmitted waits for it
const openedOnceAdmitted = async <T>(
  open: () => AsyncIterator<T>
): Promise<{ first: IteratorResult<T>; iterator: AsyncIterator<T> }> => {
  const since = performance.now();

  for (;;) {
    const iterator = open();

    try {
      return { first: await iterator.next(), iterator };
    } catch (reason) {
      if (!isCapacityExceeded(reason) || performance.now() - since > PATIENCE) {
        throw reason;
      }

      await iterator.return?.();
      await pause(50);
    }
  }
};

// definition

/**
 * The interop's cases over one transport, against `server`, its ports given once its describe has
 * started it; over a broker, beside the TypeScript server of the name both serve.
 */
const describeOver = (
  { carriesTransfers, connect, create, label, skipped }: (typeof TRANSPORTS)[number],
  server: IInteropServer
): void => {
  test.describe(`over ${label}`, () => {
    // the TypeScript server, beside the other side's, of the name both serve in a group
    let typeScriptServer: ChildProcessWithoutNullStreams | undefined;

    test.skip(skipped !== undefined, skipped);

    const brokered = BROKERS[label];

    if (brokered !== undefined) {
      test.beforeAll(async () => {
        test.setTimeout(60_000);
        expect(brokered.url, brokered.required).toBeDefined();
        brokerLinks.set(label, await startBrokerLink(brokered.url ?? '', brokered.adapterOf));
        typeScriptServer = await startTypeScriptServer(brokered.variable);
      });

      test.afterAll(async () => {
        const link = brokerLinks.get(label);

        await link?.participant.stop();
        await link?.relay[Symbol.asyncDispose]();
        brokerLinks.delete(label);

        if (typeScriptServer !== undefined) {
          const exited = once(typeScriptServer, 'exit');

          typeScriptServer.stdin.end();
          await exited;
        }
      });
    }

    let client: InteropTransportClient;
    // the interop service's client side, made once a test, unpaced unless the test made it first
    let made: InteropClient | undefined;

    /** The interop service's client side over the client's connection. */
    const interop = (): InteropClient => {
      made ??= new InteropClient(client);

      return made;
    };

    /** The calls to slow the connection cancelled, once the server counted `count` of them. */
    const cancellationsReaching = async (count: number): Promise<unknown> => {
      for (let tries = 0; tries < 40; tries += 1) {
        const counted = await interop().cancellations(null);

        if (counted === count) {
          return counted;
        }

        await sleep(50);
      }

      return interop().cancellations(null);
    };

    test.beforeEach(async () => {
      client = create();
      made = undefined;
      await connect(client, server);
    });

    test.afterEach(async () => {
      await client[Symbol.asyncDispose]();
    });

    test("echo answers with its request's payload", async () => {
      await expect(interop().echo({ a: [1, 'two', null] })).resolves.toEqual({
        a: [1, 'two', null],
      });

      // and its bytes as the other side wrote them, its canonical form
      const echoed = await client.services.getRequest(InteropProcedures.echo.procedure, {
        serializer: PAYLOAD_CODECS.raw,
      })(new TextEncoder().encode('{"a":[1,"two",null]}'));

      expect(new TextDecoder().decode(echoed)).toBe('{"a":[1,"two",null]}');
    });

    // the two codecs read each other's bytes: each side writes its members sorted, in UTF-8
    test('a value outside ASCII, its members in another order, echoed equal', async () => {
      const value = { z: `José ${String.fromCodePoint(0x1f600)}`, a: [1e21, 0.000001] };

      await expect(interop().echo(value)).resolves.toStrictEqual(value);
    });

    test('bytes answers a string of the length asked', async () => {
      await expect(interop().bytes({ length: 1_000 })).resolves.toBe('x'.repeat(1_000));
    });

    test('fail answers with its own failure, raised by the server', async () => {
      await expect(interop().fail(null)).rejects.toMatchObject({
        code: 7,
        detail: 'this procedure fails, on purpose',
        origin: 'peer',
        scope: FailureScope.APPLICATION,
        side: 'server',
      });
    });

    test('a procedure unknown, and a service unknown, are refused as the protocol says', async () => {
      const unknown = { ...InteropProcedures.echo.procedure, procedureId: 99 };
      const elsewhere = { ...InteropProcedures.echo.procedure, serviceId: 9 };

      await expect(
        client.services.getRequest(unknown, { serializer: PAYLOAD_CODECS.json })(null)
      ).rejects.toMatchObject({
        code: ProtocolCode.PROCEDURE_UNKNOWN,
        scope: FailureScope.PROTOCOL,
      });
      await expect(
        client.services.getRequest(elsewhere, { serializer: PAYLOAD_CODECS.json })(null)
      ).rejects.toMatchObject({
        code: ProtocolCode.SERVICE_UNKNOWN,
        scope: FailureScope.PROTOCOL,
      });
    });

    test('an admission that refuses, a resolver that throws, and a payload that is not JSON', async () => {
      const notJson = {
        ...PAYLOAD_CODECS.json,
        encode: () => {
          return new Uint8Array([0xff]);
        },
      };

      await expect(interop().denied(null)).rejects.toMatchObject({
        code: ProtocolCode.ACCESS_DENIED,
        detail: 'this procedure admits nobody',
      });
      await expect(interop().broken(null)).rejects.toMatchObject({
        code: ProtocolCode.PROCEDURE_FAILED,
      });
      await expect(
        client.services.getRequest(InteropProcedures.echo.procedure, { serializer: notJson })(null)
      ).rejects.toMatchObject({ code: ProtocolCode.PAYLOAD_UNDECODABLE });
    });

    test('a request its rules refuse is answered PAYLOAD_INVALID, its violations in its detail', async () => {
      // * the detail as the server writes it, lines of canonical JSON, byte for byte
      await expect(interop().checked({ names: ['ab', '', 'abcd'] })).rejects.toMatchObject({
        code: ProtocolCode.PAYLOAD_INVALID,
        detail: [
          '{"bounds":{"min_len":"1"},"fieldPath":"names[1]","message":"must be at least 1 characters","ruleId":"string.min_len"}',
          '{"bounds":{"max_len":"3"},"fieldPath":"names[2]","message":"must be at most 3 characters","ruleId":"string.max_len"}',
          '{"more":0}',
        ].join('\n'),
        scope: FailureScope.PROTOCOL,
      });
    });

    test('checked answers the count of the names its rules take', async () => {
      await expect(interop().checked({ names: ['a', 'bc'] })).resolves.toBe(2);
    });

    test('a call cancelled by its signal is cancelled at the server too', async () => {
      const controller = new AbortController();
      const slow = interop().slow(SLOW, { signal: controller.signal });

      // a call after it answered: the server has it, where its cancel must find it — by the
      // socket's order, or by the fetch's
      await interop().echo(null);
      controller.abort();
      await expect(slow).rejects.toBeInstanceOf(CancelError);
      await expect(cancellationsReaching(1)).resolves.toBe(1);
    });

    test('a call past its timeout is cancelled at the server too', async () => {
      await expect(interop().slow(SLOW, { timeout: 200 })).rejects.toBeInstanceOf(TimeoutError);
      await expect(cancellationsReaching(1)).resolves.toBe(1);
    });

    test('answers the command the server asks', async () => {
      offerInteropClient(interop());

      await expect(interop().ask(null)).resolves.toBe('noon');
    });

    test('an unpaced subscription hears each tick', async () => {
      const heard: unknown[] = [];
      const ticks = interop().notifications.ticks;
      const registration = await ticks(null, (value) => {
        heard.push(value);
      });

      await interop().tick({ value: 1 });
      await interop().tick({ value: 2 });
      await expect
        .poll(() => {
          return heard;
        })
        .toEqual([1, 2]);
      await registration.unregister();
    });

    test('a paced subscription waits for its callback to settle before the next comes', async () => {
      const heard: unknown[] = [];
      const holding = Promise.withResolvers<void>();

      made = new InteropClient(client, { windows: { ticks: 1 } });

      const ticks = interop().notifications.ticks;
      const registration = await ticks(null, (value) => {
        heard.push(value);

        return heard.length === 1 ? holding.promise : undefined;
      });

      await interop().tick({ value: 1 });
      await interop().tick({ value: 2 });
      await expect
        .poll(() => {
          return heard;
        })
        .toEqual([1]);
      await sleep(100);
      expect(heard).toEqual([1]);
      holding.resolve();
      await expect
        .poll(() => {
          return heard;
        })
        .toEqual([1, 2]);
      await registration.unregister();
    });

    test('authenticates by an access token, renews it before its end with its subscription kept, and authenticates again on a reconnection', async () => {
      test.setTimeout(35_000);
      const person = `typescript${server.name}${label}`.toLowerCase().replaceAll(/[^a-z]/gu, '');
      const heard: unknown[] = [];
      const lost = Promise.withResolvers<number | undefined>();
      const asked: boolean[] = [];
      await using authenticated = create(({ refresh }) => {
        const expiration = Math.floor(Date.now() / 1_000) + 6;
        const sid = String.fromCharCode(97 + (asked.length % 26));

        asked.push(refresh);

        return `${person}.exp-${String(expiration)}.sid-${sid}`;
      });
      await connect(authenticated, server);
      const api = new InteropClient(authenticated);
      authenticated.services.on('dropped', (_procedure, failure) => {
        lost.resolve(failure?.code);
      });

      await expect(api.whoami(null)).resolves.toBe(person);
      const subscription = await api.notifications.ticks(null, (value) => {
        heard.push(value);
      });
      await api.tick({ value: 1 });
      await expect
        .poll(() => {
          return heard;
        })
        .toEqual([1]);

      await sleep(10_500);
      expect(asked).toContain(true);
      await api.tick({ value: 2 });
      await expect
        .poll(() => {
          return heard;
        })
        .toEqual([1, 2]);
      await api.endSession({ issuer: 'https://access.interop.bead.example', sub: person });
      await expect(lost.promise).resolves.toBe(ProtocolCode.SESSION_REQUIRED);
      await subscription.unregister();

      const calls = asked.length;
      await authenticated.reconnect();
      await expect(api.whoami(null)).resolves.toBe(person);
      expect(asked.length).toBeGreaterThan(calls);
    });

    test('learns a session opened from its answer, and its end too', async () => {
      await expect(interop().whoami(null)).rejects.toMatchObject({
        code: ProtocolCode.SESSION_REQUIRED,
      });
      await expect(interop().login({ name: 'ada' })).resolves.toBe('ada');
      expect(client.router.sessionToken).toMatch(/^[\w-]{22}$/);
      await expect(interop().whoami(null)).resolves.toBe('ada');
      await expect(interop().logout(null)).resolves.toBeNull();
      expect(client.router.sessionToken).toBeUndefined();
    });

    test('a call presenting the session it learned runs in it, the session opened anew presented anew, and none presented once it ended', async () => {
      const presenting = { credential: { scheme: CredentialScheme.OPAQUE } } as const;

      await expect(interop().login({ name: 'ada' }, presenting)).rejects.toMatchObject({
        code: ProtocolCode.SESSION_REQUIRED,
        origin: 'local',
      });
      await expect(interop().login({ name: 'ada' })).resolves.toBe('ada');
      await expect(interop().whoami(null, presenting)).resolves.toBe('ada');
      await expect(interop().login({ name: 'bob' }, presenting)).resolves.toBe('bob');
      await expect(interop().whoami(null, presenting)).resolves.toBe('bob');
      await expect(interop().logout(null, presenting)).resolves.toBeNull();
      await expect(interop().whoami(null, presenting)).rejects.toMatchObject({
        code: ProtocolCode.SESSION_REQUIRED,
        origin: 'local',
      });
    });

    test("a JWT presented by default runs in its credential's session: whoami answers its sub, and logout is refused ACCESS_DENIED", async () => {
      const credential = { scheme: CredentialScheme.JWT, token: interopTokenOf('grace') };

      client.router.credential = credential;

      // a login opens the connection's session, whatever the call presents
      await expect(interop().login({ name: 'ada' })).resolves.toBe('ada');
      await expect(interop().whoami(null)).resolves.toBe('grace');
      await expect(interop().logout(null)).rejects.toMatchObject({
        code: ProtocolCode.ACCESS_DENIED,
        detail: "a call in a credential's session ends no connection's session",
        origin: 'peer',
      });
      expect(client.router.credential).toEqual(credential);
      // the connection's session stays, a call presenting none running in it
      await expect(
        interop().whoami(null, { credential: { scheme: CredentialScheme.NONE } })
      ).resolves.toBe('ada');
    });

    test("an ELSEWHERE goes in each POST's Authorization over HTTP and in its upgrade's over a WebSocket: whoami answers the sub it names", async () => {
      const elsewhere = { carried: 'Interop sub=ada', scheme: CredentialScheme.ELSEWHERE };

      if (label === 'WebSocket') {
        // its upgrade carries none yet: a call presenting one fails before it goes
        await expect(interop().whoami(null, { credential: elsewhere })).rejects.toMatchObject({
          code: ProtocolCode.DESTINATION_UNREACHABLE,
          origin: 'local',
        });

        // given the credential at its connect, over ws, which writes it on the upgrade
        await client[Symbol.asyncDispose]();
        const webSocketClient = createWebSocketClient({ transport: { WebSocket: WsWebSocket } });

        client = webSocketClient;
        made = undefined;
        await webSocketClient.connect({
          credential: elsewhere.carried,
          host: HOST,
          port: server.portsOf().port,
        });
      }

      await expect(interop().whoami(null, { credential: elsewhere })).resolves.toBe('ada');

      if (label === 'WebSocket') {
        // over a WebSocket, those bytes alone: another credential fails before it goes
        await expect(
          interop().whoami(null, {
            credential: { carried: 'Interop sub=bob', scheme: CredentialScheme.ELSEWHERE },
          })
        ).rejects.toMatchObject({ code: ProtocolCode.DESTINATION_UNREACHABLE, origin: 'local' });
      }
    });

    test('login and register hold a duration as section 1.4 does: a fraction rounded, one under a millisecond or past 2³¹ − 1 refused with PROCEDURE_FAILED, nothing opened or registered', async () => {
      const failed = { code: ProtocolCode.PROCEDURE_FAILED };

      for (const refused of [
        { name: 'ada', sessionTimeout: 0.4 },
        { connectionTimeout: 2 ** 31, name: 'ada' },
        { name: 'ada', sessionTimeout: -1 },
      ]) {
        await expect(interop().login(refused)).rejects.toMatchObject(failed);
      }

      await expect(interop().whoami(null)).rejects.toMatchObject({
        code: ProtocolCode.SESSION_REQUIRED,
      });
      await expect(interop().register({ destination: 41, timeout: 0 })).rejects.toMatchObject(
        failed
      );
      await expect(interop().register({ destination: 41, timeout: 1.5 })).resolves.toBe(41);
      await expect(interop().unregister(null)).resolves.toBe(true);

      // a session timeout given ends its session once past, rounded; silence counts it alone
      await expect(
        interop().login({
          connectionTimeout: 2 ** 31 - 1,
          name: 'ada',
          sessionTimeout: 99.6,
        })
      ).resolves.toBe('ada');

      // ! the other side's timer may not have fired on a loaded runner, and an ask that finds the
      // session still there counts afresh: ask again after each silence, until one ends it
      let code: unknown;

      for (let tries = 0; tries < 10 && code !== ProtocolCode.SESSION_REQUIRED; tries += 1) {
        await sleep(400);
        code = await interop()
          .whoami(null)
          .then(
            () => {
              return undefined;
            },
            (reason: unknown) => {
              return (reason as { code?: unknown }).code;
            }
          );
      }

      expect(code).toBe(ProtocolCode.SESSION_REQUIRED);
    });

    test('slow holds a duration as login does and bytes a whole length up to 16,777,214, any other refused with PROCEDURE_FAILED', async () => {
      const failed = { code: ProtocolCode.PROCEDURE_FAILED };

      // rounded once, a half up, and answered as held
      await expect(interop().slow({ milliseconds: 1.4999999 })).resolves.toBe(1);
      await expect(interop().slow({ milliseconds: 1.5 })).resolves.toBe(2);

      // refused before it answers or arms a timer: 0 and 0.4 would answer at once otherwise
      for (const refused of [
        { milliseconds: 0 },
        { milliseconds: 0.4 },
        { milliseconds: 2_147_483_647.4 },
        { milliseconds: -1 },
        { milliseconds: '1000' },
        {},
        { answersFirst: true, heeds: false, milliseconds: 0.4 },
      ]) {
        await expect(interop().slow(refused)).rejects.toMatchObject(failed);
      }

      await expect(interop().bytes({ length: 0 })).resolves.toBe('');
      await expect(interop().bytes({ length: 3 })).resolves.toBe('xxx');

      for (const refused of [
        { length: -1 },
        { length: 0.5 },
        { length: 16_777_215 },
        { length: '3' },
      ]) {
        await expect(interop().bytes(refused)).rejects.toMatchObject(failed);
      }
    });

    // HTTP carries no transfer: a payload is what one envelope holds
    if (carriesTransfers) {
      test('a payload that goes as a transfer comes back as one, and so does a result too large for one envelope', async () => {
        const long = 'x'.repeat(3 * 1_048_576);
        const echoed = await interop().echo(long);
        const sent = await interop().bytes({ length: 3 * 1_048_576 });

        // compared, not diffed: three mebibytes would bury a failure
        expect(echoed === long).toBe(true);
        expect(sent === long).toBe(true);
      });
    }

    // * what a broker alone has (spec 15.18 to 15.21, 15.25 to 15.38)
    if (brokered !== undefined) {
      test('a name served by two in one group answers each of sixteen connections, and no OPEN reaches both', async () => {
        const link = brokerLinkOf(label);
        const before = link.acceptedTwice;

        for (let index = 0; index < 16; index += 1) {
          const each = createClient({ transport: link.participant.client() });

          try {
            await each.connect({ server: 'interop-both' });
            await expect(new InteropClient(each).echo({ index })).resolves.toEqual({ index });
          } finally {
            await each[Symbol.asyncDispose]();
          }
        }

        // ! the count proves one group of a member of each side: two would hand each OPEN to both
        expect(link.acceptedTwice - before).toBe(0);
      });

      test('a parcel its broker delivers twice is answered once', async () => {
        const link = brokerLinkOf(label);

        link.isCopying = true;

        try {
          await expect(interop().echo({ copied: true })).resolves.toEqual({ copied: true });
          await expect(interop().bytes({ length: 10 })).resolves.toBe('x'.repeat(10));
        } finally {
          link.isCopying = false;
        }
      });

      // * over MQTT 5 alone, as the C# side plays it: over AMQP 1.0 a case of the transports holds
      // a result's parts to its broker's max-message-size
      if (label === 'MQTT 5') {
        test("a string of 100,000 characters goes in parts both ways, under its broker's Maximum Packet Size", async () => {
          const long = 'y'.repeat(100_000);

          expect((await interop().echo(long)) === long).toBe(true);
        });
      }

      test('a link cut at its relay closes its connection unclean, as a dropped socket does', async () => {
        const link = brokerLinkOf(label);
        const closes: boolean[] = [];

        (client as IClient<BrokerTransportClient>).router.transport.on('close', (wasClean) => {
          closes.push(wasClean);
        });
        await expect(interop().echo('before')).resolves.toBe('before');
        link.relay.cut();
        await expect
          .poll(() => {
            return closes;
          })
          .toEqual([false]);
        await expect
          .poll(() => {
            return link.participant.isLinked;
          })
          .toBe(true);
      });

      test('a link lost connects anew, and the next connection through the name is answered', async () => {
        const link = brokerLinkOf(label);
        const former = link.participant.incarnation;

        link.relay.cut();
        await expect
          .poll(() => {
            return link.participant.isLinked && link.participant.incarnation !== former;
          })
          .toBe(true);

        const next = createClient({ transport: link.participant.client() });

        try {
          await next.connect({ server: server.name });
          await expect(new InteropClient(next).echo('after')).resolves.toBe('after');
        } finally {
          await next[Symbol.asyncDispose]();
        }
      });
    }
  });
};

/** The trials of the other server's HTTP/JSON gateway, at the URL `gateway` gives, in its describe. */
const gatewayTrials = (gateway: () => string): void => {
  test('calls the other gateway with protobuf JSON and every native encoding', async () => {
    const client = new TranscodingHttpClient(gateway());

    expect(await client.getBook({ name: 'shelves/a/books/b', revision: 7n })).toMatchObject({
      name: 'shelves/a/books/b',
      pages: 7n,
      title: 'A tale',
    });
    expect(await client.text('Ada\r\nJosé')).toBe('Ada\r\nJosé');
    expect(await client.raw(Uint8Array.of(0, 127, 255))).toEqual(Uint8Array.of(0, 127, 255));
    expect(await client.json({ z: [true, null], a: 'José' })).toEqual({
      a: 'José',
      z: [true, null],
    });
  });

  test('reads the other gateway problems and presents its authorization', async () => {
    const client = new TranscodingHttpClient(gateway());

    await expect(client.fail({ detail: 'by choice' })).rejects.toMatchObject({
      code: 1,
      scope: FailureScope.APPLICATION,
      detail: 'by choice',
    });
    await expect(client.whoAmI({})).rejects.toMatchObject({
      code: ProtocolCode.SESSION_REQUIRED,
      scope: FailureScope.PROTOCOL,
    });
    expect(await client.whoAmI({}, { authorization: 'Bearer good' })).toMatchObject({
      session: 'ada',
    });
  });

  test('reads the other gateway result notifications and ending failure', async () => {
    const client = new TranscodingHttpClient(gateway());
    const received: { kind: string; value: number }[] = [];

    const failure = await failureOnceAdmitted(async () => {
      received.length = 0;

      for await (const entry of client.subscribeTicks({ from: 2 })) {
        received.push({
          kind: entry.kind,
          value: entry.kind === 'result' ? entry.value.ticks : entry.value.remaining,
        });
      }
    });

    expect(failure).toMatchObject({ code: 2, scope: FailureScope.APPLICATION });
    expect(received).toEqual([
      { kind: 'result', value: 2 },
      { kind: 'notification', value: 1 },
      { kind: 'notification', value: 0 },
    ]);
  });

  test('reads the other gateway own route size and busy refusals', async () => {
    const url = gateway();
    const missing = new TranscodingHttpClient(`${url}/missing`);
    await expect(missing.json(null)).rejects.toMatchObject({
      code: ProtocolCode.DESTINATION_UNREACHABLE,
      origin: 'peer',
      detail: 'the HTTP call answers 404; a path no route matches',
    });
    const client = new TranscodingHttpClient(url);
    await expect(client.text('x'.repeat(1025))).rejects.toMatchObject({
      code: ProtocolCode.PAYLOAD_TOO_LARGE,
      origin: 'peer',
    });
    const { first, iterator } = await openedOnceAdmitted(() => {
      return client.subscribeWatch({})[Symbol.asyncIterator]();
    });
    try {
      expect(first).toMatchObject({ done: false, value: { kind: 'result' } });
      await expect(async () => {
        for await (const _event of client.subscribeWatch({})) {
          // * consume the stream until it rejects
        }
      }).rejects.toMatchObject({
        code: ProtocolCode.CAPACITY_EXCEEDED,
        origin: 'peer',
        detail: expect.stringContaining('the HTTP call answers 503; Retry-After: 1;'),
      });
    } finally {
      await iterator.return?.();
    }
  });

  test('compares the gateways OpenAPI documents byte for byte', async () => {
    await using local = await startTranscoding();
    const remote = await fetch(`${gateway()}/openapi.json`);
    const own = await fetch(`http://${HOST}:${String(local.port)}/openapi.json`);

    expect(remote.status).toBe(200);
    expect(own.status).toBe(200);
    expect(Buffer.from(await remote.arrayBuffer())).toEqual(Buffer.from(await own.arrayBuffer()));
  });
};

/**
 * The TypeScript HTTP client against the other side's HTTP server, started anew by `spawned` at
 * `SERVED_PATHNAME`, last in its describe.
 */
const pathnameTrial = (
  spawned: (env: NodeJS.ProcessEnv) => ChildProcessWithoutNullStreams
): void => {
  test('connects at a pathname that needs encoding', async () => {
    test.setTimeout(60_000);

    // ! given no broker: a second link of its participant's id would take its side's server over
    const { ports, server } = await startServer(
      spawned({
        ...process.env,
        BEAD_AMQP_URL: undefined,
        BEAD_INTEROP_PATHNAME: SERVED_PATHNAME,
        BEAD_MQTT_URL: undefined,
      })
    );
    const exited = once(server, 'exit');
    const client = createHTTPClient();

    try {
      await client.connect({ host: HOST, pathname: CONNECTED_PATHNAME, port: ports.httpPort });
      await expect(new InteropClient(client).echo({ at: CONNECTED_PATHNAME })).resolves.toEqual({
        at: CONNECTED_PATHNAME,
      });
    } finally {
      await client[Symbol.asyncDispose]();
      server.stdin.end();
      await exited;
    }
  });
};

// ! one worker plays the file in order: each server's describe over MQTT 5 links the broker's
// `ts-client` and `ts-server`, which a second link of the same id at once takes over (MQTT 5.0
// §3.1.4, 0x8E)
// decision 0065 and debugging 14.4, 14.7 and 14.11
const debuggingTrial = (portsOf: () => IPorts): void => {
  test("the panel reads a debugging point's answered and refused calls", async () => {
    const { debuggingPort, port } = portsOf();

    if (debuggingPort === undefined) {
      throw new Error('the interop server said no debuggingPort');
    }

    const panel = (token: string) => {
      const failures: string[] = [];
      const messages: BackgroundMessage[] = [];
      const reader = createServerPort(
        { port: debuggingPort, token },
        {
          onFailure: (reason) => {
            failures.push(reason);
          },
        }
      );

      reader.onMessage((message) => {
        messages.push(message as BackgroundMessage);
      });
      return { failures, messages, reader };
    };
    const stranger = panel('');
    const tool = panel(DEBUGGING_TOKEN);
    const caller = createWebSocketClient();

    try {
      stranger.reader.postMessage({ tabId: 1, type: 'panel' });
      await expect
        .poll(() => {
          return stranger.failures;
        })
        .toEqual([expect.stringContaining('SESSION_REQUIRED')]);
      expect(stranger.messages).toEqual([]);

      tool.reader.postMessage({ tabId: 1, type: 'panel' });
      await expect
        .poll(() => {
          return tool.messages;
        })
        .toEqual([
          { type: 'page-connected' },
          { sources: [{ id: 1, name: 'interop', protocol: 1, side: 'server' }], type: 'sources' },
        ]);

      const started = Date.now();
      const interop = new InteropClient(caller);

      await caller.connect({ host: HOST, port });
      await expect(interop.echo('its payload')).resolves.toBe('its payload');
      await expect(interop.broken(null)).rejects.toMatchObject({
        code: ProtocolCode.PROCEDURE_FAILED,
        scope: FailureScope.PROTOCOL,
      });

      const ended = Date.now();
      const calls = (): ICallRecord[] => {
        return tool.messages.flatMap((message) => {
          if (message.type !== 'records') {
            return [];
          }

          expect(message.dropped).toBe(0);

          return message.records.filter((record) => {
            return record.kind === 'call';
          });
        });
      };

      await expect
        .poll(() => {
          return calls().length;
        })
        .toBe(4);
      expect(tool.failures).toEqual([]);

      const { records } = JSON.parse(readFileSync(DEBUG_RECORDS, 'utf8')) as {
        records: { name: string; record: string }[];
      };
      const vector = (name: string): ICallRecord => {
        const row = records.find((entry) => {
          return entry.name === name;
        });

        if (row === undefined) {
          throw new Error('the debug records lack ' + name);
        }

        return JSON.parse(row.record) as ICallRecord;
      };
      const received = vector(
        'a request received: its call, its connection and its procedure, and no payload'
      );
      const answered = vector('the answer it sent, with how long it took');
      const refused = vector('what a resolver threw, by its message alone');
      const observed = calls();
      const connectionHandle = observed[0]?.connectionHandle;

      expect(connectionHandle).toMatch(/^type=WS;ip=127\.0\.0\.1;port=\d+;ordinal=\d+$/u);

      for (const [index, procedure] of [
        InteropProcedures.echo.procedure,
        InteropProcedures.broken.procedure,
      ].entries()) {
        const [rx, tx] = observed.filter((record) => {
          return record.procedureId === procedure.procedureId;
        });

        if (rx === undefined || tx === undefined) {
          throw new Error('the point did not tell both sides of the call');
        }

        const { callId, startedAt } = rx;
        const endOf = index === 0 ? answered : refused;
        const { procedureId, procedureName, serviceId, serviceRevision } = procedure;
        const expected = {
          callId,
          connectionHandle,
          procedureId,
          procedureName,
          serviceId,
          serviceRevision,
          startedAt,
        };

        expect(callId).toEqual(expect.any(Number));
        expect(startedAt).toBeGreaterThanOrEqual(started);
        expect(startedAt).toBeLessThanOrEqual(ended);
        expect(tx.duration, JSON.stringify(tx)).toBeGreaterThanOrEqual(0);
        expect(rx).toStrictEqual({ ...received, ...expected });
        expect(tx).toStrictEqual({
          ...endOf,
          ...expected,
          duration: tx.duration,
          ...(endOf.error === undefined
            ? {}
            : {
                error: {
                  ...endOf.error,
                  message: 'this procedure breaks, on purpose',
                  name: 'Error',
                },
              }),
        });
      }

      expect(
        new Set(
          observed.map(({ callId }) => {
            return callId;
          })
        ).size
      ).toBe(2);
    } finally {
      stranger.reader.disconnect();
      tool.reader.disconnect();
      await caller[Symbol.asyncDispose]();
    }
  });
};

test.describe.configure({ mode: 'default' });

test.describe('the TypeScript server of the interop service', () => {
  let ports: IPorts;
  let server: ChildProcessWithoutNullStreams | undefined;

  test.beforeAll(async () => {
    const env = { ...process.env, BEAD_INTEROP_DEBUGGING_TOKEN: DEBUGGING_TOKEN };

    // ! the broker's other server uses the same participant id
    const { BEAD_AMQP_URL: _amqp, BEAD_MQTT_URL: _mqtt, ...local } = env as NodeJS.ProcessEnv;

    ({ ports, server } = await startServer(spawnTypeScriptServer(local)));
  });

  test.afterAll(async () => {
    if (server !== undefined) {
      const exited = once(server, 'exit');

      server.stdin.end();
      await exited;
    }
  });

  debuggingTrial(() => {
    return ports;
  });
});

test.describe('the C# server of the interop service', () => {
  test.skip(
    !HAS_DOTNET && !REQUIRED,
    'it builds and starts a .NET program, and .NET is not installed'
  );
  test.describe.configure({ mode: 'serial' });

  let ports: IPorts;
  let server: ChildProcessWithoutNullStreams | undefined;

  test.beforeAll(async () => {
    // the first run builds the server
    test.setTimeout(180_000);

    if (!HAS_DOTNET) {
      throw new Error('BEAD_INTEROP_REQUIRED=1 asks for the interop, and .NET is not installed');
    }

    ({ ports, server } = await startServer(
      spawn('dotnet', ['run', '--project', 'interop/Bead.Interop.Server'], {
        cwd: DOTNET,
        env: { ...process.env, BEAD_INTEROP_DEBUGGING_TOKEN: DEBUGGING_TOKEN },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    ));
  });

  test.afterAll(async () => {
    // a server that never started has nothing to stop
    if (server === undefined) {
      return;
    }

    const exited = once(server, 'exit');

    server.stdin.end();
    await exited;
  });

  debuggingTrial(() => {
    return ports;
  });

  gatewayTrials(() => {
    return gatewayOf('C#', ports);
  });

  for (const transport of TRANSPORTS) {
    describeOver(transport, {
      name: 'interop-cs',
      portsOf: () => {
        return ports;
      },
    });
  }

  // the describe's server built it
  pathnameTrial((env) => {
    return spawn('dotnet', ['run', '--no-build', '--project', 'interop/Bead.Interop.Server'], {
      cwd: DOTNET,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  });
});

test.describe('the Rust server of the interop service', () => {
  test.skip(RUST_SERVER === undefined && !REQUIRED, NO_RUST_SERVER);
  test.describe.configure({ mode: 'serial' });

  let ports: IPorts;
  let server: ChildProcessWithoutNullStreams | undefined;

  test.beforeAll(async () => {
    if (RUST_SERVER === undefined) {
      throw new Error(`BEAD_INTEROP_REQUIRED=1 asks for the interop, and ${NO_RUST_SERVER}`);
    }

    ({ ports, server } = await startServer(
      spawn(RUST_SERVER, [], {
        env: { ...process.env, BEAD_INTEROP_DEBUGGING_TOKEN: DEBUGGING_TOKEN },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    ));
  });

  test.afterAll(async () => {
    if (server === undefined) {
      return;
    }

    const exited = once(server, 'exit');

    server.stdin.end();
    await exited;
  });

  debuggingTrial(() => {
    return ports;
  });

  gatewayTrials(() => {
    return gatewayOf('Rust', ports);
  });

  // * no AMQP 1.0: what it serves beside is ahead on the Rust side
  for (const transport of TRANSPORTS) {
    if (transport.label !== 'AMQP 1.0') {
      describeOver(transport, {
        name: 'interop-rs',
        portsOf: () => {
          return ports;
        },
      });
    }
  }

  pathnameTrial((env) => {
    return spawn(RUST_SERVER ?? '', [], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  });
});
