// ── The builder's wiring golden, run over the runtime ────────────────────────
//
// The keyword-wiring golden that beadc writes (decision 0058), started by its own `start` over this
// side's runtime: its `@francisdesjardins/bead/*` imports resolve by the golden's own tsconfig's
// paths. The C# side runs its twins in `Bead.Goldens.Tests`, the Rust side in `bead-goldens`.

// dependencies

import { createServer as createNetServer } from 'node:net';
import { expect, test } from '@playwright/test';
import { WebSocket, WebSocketServer } from 'ws';
import {
  type AsyncResolvers,
  asyncDefiners,
} from '../../../builder/test/golden/typescript/keyword-wiring/async_bead.ts';
import {
  createWiring,
  type IWiringOptions,
} from '../../../builder/test/golden/typescript/keyword-wiring/bead_wiring.ts';
import { CredentialScheme } from '../src/envelope/constants';
import { createMetricsRegistry } from '../src/debug/metrics-registry';
import type { RouterLimitsOptions } from '../src/router/types';
import type { IServer, IServerTransportLike } from '../src/server-types';
import type { IPartReport } from '../src/service/service';

// types

/** The commands of the service `to` in the wiring's options. */
type ToCommands = IWiringOptions<string>['services']['to']['commands'];

/** The service `Async` in the wiring's options, its server's sessions holding a name. */
type AsyncService = IWiringOptions<string>['services']['async_'];

/** What a wiring of the test is made with, beside its port. */
interface IWired {
  /** What the service `Async` offers, one that answers `report` with a length by default. */
  readonly async?: AsyncService;
  /** The commands' resolvers of the client's `to`, which no test calls by default. */
  readonly toCommands?: ToCommands;
  /** The server's options, none by default. */
  readonly server?: IWiringOptions['server'];
  /** The limits of the client and its server, the defaults by default. */
  readonly limits?: RouterLimitsOptions;
  /** The server's WebSocket transport's largest message, its default by default. */
  readonly maximumMessageBytes?: number;
  /** What the client's upgrade carries, nothing by default. */
  readonly credential?: string;
}

// constants

const HOST = '127.0.0.1';
const CARRIED = 'Probe sub=ada';
const MIB = 1_048_576;

// helpers

// a port free now, drawn from the system and let go
const portOf = async (): Promise<number> => {
  const listener = createNetServer();

  await new Promise<void>((resolve) => {
    listener.listen(0, HOST, resolve);
  });

  const { port } = listener.address() as { port: number };

  await new Promise((resolve) => {
    listener.close(resolve);
  });

  return port;
};

// every service answering `report` with the length of its request's JSON
const report: AsyncResolvers['report'] = async (request, response) => {
  await response({ length: JSON.stringify(request.payload).length });
};
const service = {
  server: () => {
    return {
      options: {},
      resolvers: () => {
        return { report };
      },
    };
  },
};
// what no test calls: the services whose procedures bear the names of the runtime's members
const uncalled = async (_request: unknown, response: (value: string) => Promise<void>) => {
  await response('');
};

// the golden's options: a WebSocket server and its client, on one port
const optionsOf = async (wired: IWired): Promise<IWiringOptions<string>> => {
  const port = await portOf();

  return {
    ...(wired.server === undefined ? {} : { server: wired.server }),
    services: {
      class_: service,
      client_: service,
      options: service,
      async_: wired.async ?? service,
      object_: service,
      server: service,
      to: {
        server: () => {
          return {
            options: {},
            resolvers: () => {
              return { to: uncalled };
            },
          };
        },
        commands:
          wired.toCommands ??
          (() => {
            return { notify: uncalled };
          }),
      },
      mqtt: {
        server: () => {
          return {
            options: {},
            resolvers: () => {
              return { command: uncalled, notify: uncalled, offer: uncalled, to: uncalled };
            },
          };
        },
        commands: () => {
          return { outbound: uncalled, toEach: uncalled, toOthers: uncalled };
        },
      },
    },
    transports: {
      server: {
        webSocket: {
          transport: {
            WebSocketServer,
            ...(wired.maximumMessageBytes === undefined
              ? {}
              : { maximumMessageBytes: wired.maximumMessageBytes }),
          },
          start: { address: HOST, port },
        },
      },
      client: {
        webSocket: {
          client: {
            transport: { WebSocket },
            ...(wired.limits === undefined ? {} : { limits: wired.limits }),
          },
          connect: {
            host: HOST,
            port,
            ...(wired.credential === undefined ? {} : { credential: wired.credential }),
          },
        },
      },
    },
  };
};

// the wiring started by its own start, one report made over its client, then stopped; the call
// presents ELSEWHERE where the client's upgrade carries a credential
const reportOf = async (payload: unknown, options: IWiringOptions<string>): Promise<unknown> => {
  const wiring = createWiring(options);
  const { credential } = options.transports.client.webSocket.connect;
  const carried = typeof credential === 'string' ? credential : undefined;

  try {
    await wiring.start();

    return await wiring.clients.webSocket.async_.report(
      payload,
      carried === undefined
        ? undefined
        : { credential: { carried, scheme: CredentialScheme.ELSEWHERE } }
    );
  } finally {
    await wiring.stop();
  }
};

// what a side's resolver throws, over two lines
const throwing = async (): Promise<void> => {
  await Promise.reject(new Error('one line\nand another'));
};

const throwingService: AsyncService = {
  server: () => {
    return {
      options: {},
      resolvers: () => {
        return { report: throwing };
      },
    };
  },
};

// the status an upgrade is refused with: a page's, whose origin the server does not list
const refusalOf = (options: IWiringOptions<string>): Promise<number | undefined> => {
  const { port } = options.transports.server.webSocket.start;
  const page = new WebSocket(`ws://${HOST}:${String(port)}`, { origin: 'https://page.example' });

  return new Promise((resolve, reject) => {
    page.once('unexpected-response', (_request, response) => {
      response.destroy();
      resolve(response.statusCode);
    });
    page.once('error', reject);
  });
};

// definition

test('a wired server given a verifier answers an ELSEWHERE call and counts it in its registry', async () => {
  // * without the server's options, no verifier: CREDENTIAL_UNSUPPORTED
  await expect(reportOf({ at: 1 }, await optionsOf({ credential: CARRIED }))).rejects.toMatchObject(
    { code: 36 }
  );

  const registry = createMetricsRegistry();
  const server = {
    credentials: {
      verify: ({ carried }: { carried: string }) => {
        return carried === CARRIED ? { id: 'ada' } : undefined;
      },
    },
    metricsRegistry: registry,
  };

  // * with them, its verifier accepts what the upgrade carried, and its registry counts the call
  await expect(
    reportOf({ at: 1 }, await optionsOf({ server, credential: CARRIED }))
  ).resolves.toEqual({ length: 8 });
  expect(registry.exposition().text).toContain(
    'bead_server_call_started_total{rpc_method="4/report"} 1'
  );
});

test('a wired server and its WebSocket transport both raised carry an envelope past the default bound', async () => {
  const limits = {
    maximumEnvelopeBytes: 32 * MIB,
    chunkBytes: 32 * MIB,
    windowBytes: 64 * MIB,
    maximumPayloadBytes: 24 * MIB,
  };

  // * a request of 20,000,000 bytes, its JSON string's quotes among them
  await expect(
    reportOf(
      'x'.repeat(19_999_998),
      await optionsOf({ server: { limits }, limits, maximumMessageBytes: 32 * MIB })
    )
  ).resolves.toEqual({ length: 20_000_000 });
});

test('a wiring asks each service what it offers once, given its server, then its resolvers, given what it sends', async () => {
  const asked: { by: 'resolvers' | 'server'; given: unknown }[] = [];
  // * its dependencies made of its server's sessions, by which its resolver signs its caller in
  const signIn = asyncDefiners<{
    readonly sessions: IServer<IServerTransportLike, string>['sessions'];
  }>().report(({ sessions }) => {
    return async ({ connectionHandle, payload }, response) => {
      const { data } = sessions.set({
        ...sessions.create(connectionHandle),
        data: JSON.stringify(payload),
      });

      await response({ as: data });
    };
  });
  const wiring = createWiring(
    await optionsOf({
      async: {
        server: (server) => {
          asked.push({ by: 'server', given: server });

          const { sessions } = server;

          return {
            options: {},
            resolvers: (sends) => {
              asked.push({ by: 'resolvers', given: sends });

              return { report: signIn({ sessions }, sends) };
            },
          };
        },
      },
    })
  );

  expect(
    asked.map(({ by }) => {
      return by;
    })
  ).toEqual(['server', 'resolvers']);
  expect(asked[0]?.given).toBe(wiring.server);
  expect(asked[1]?.given).toBe(wiring.services.async_);

  try {
    await wiring.start();
    await expect(wiring.clients.webSocket.async_.report('ada')).resolves.toEqual({ as: '"ada"' });
    expect(
      wiring.server.sessions.getAll().map(({ data }) => {
        return data;
      })
    ).toEqual(['"ada"']);
    // * asked once, whatever ran since
    expect(asked).toHaveLength(2);
  } finally {
    await wiring.stop();
  }
});

test("a wiring's report hears each report once, as one line, beside a listener of the application's own", async () => {
  const told: IPartReport[] = [];
  const own: string[] = [];
  const options = await optionsOf({
    async: throwingService,
    toCommands: () => {
      return { notify: throwing };
    },
  });
  const wiring = createWiring({
    ...options,
    report: (report) => {
      told.push(report);
    },
  });

  wiring.server.router.on('error', (error) => {
    own.push(error.message);
  });

  try {
    await wiring.start();
    // * its server's router, its server's transport, then its client's router
    await expect(wiring.clients.webSocket.async_.report('ada')).rejects.toMatchObject({ code: 64 });

    const connectionHandle = told[0]?.connectionHandle;

    if (connectionHandle === undefined) {
      throw new Error('the first report names its connection');
    }

    await expect(refusalOf(options)).resolves.toBe(403);
    await expect(
      wiring.services.to.to(connectionHandle).command.notify('ada')
    ).rejects.toMatchObject({ code: 64 });
    await expect
      .poll(() => {
        return told.length;
      })
      .toBe(3);
    expect(
      told.map(({ error, refusal, ...rest }) => {
        return { ...rest, error: error?.message, origin: refusal?.origin };
      })
    ).toEqual([
      {
        line: `${connectionHandle}: one line\\nand another`,
        part: 'server',
        connectionHandle,
        error: 'one line\nand another',
        origin: undefined,
      },
      {
        line: 'refused 403 origin-refused',
        part: 'server',
        error: undefined,
        origin: 'https://page.example',
      },
      {
        line: 'webSocket client: one line\\nand another',
        part: 'webSocket client',
        error: 'one line\nand another',
        origin: undefined,
      },
    ]);
  } finally {
    await wiring.stop();
  }

  // * once each: a second would be told by the end of its stop
  expect(told).toHaveLength(3);
  expect(own).toEqual(['one line\nand another']);
});

test("a wiring's report that throws is told no more than a refusal's own throw, and the wiring goes on", async () => {
  const told: string[] = [];
  const options = await optionsOf({ async: throwingService });
  const wiring = createWiring({
    ...options,
    report: ({ line, part, connectionHandle }) => {
      told.push(connectionHandle === undefined ? line : part);

      throw new Error('its own');
    },
  });

  try {
    await wiring.start();
    // * thrown on an error, dropped; on a refusal, told once more as an error of no connection
    await expect(wiring.clients.webSocket.async_.report('ada')).rejects.toMatchObject({ code: 64 });
    await expect(refusalOf(options)).resolves.toBe(403);
    // * the call after them is answered as the first was, and each before it was told by then
    await expect(wiring.clients.webSocket.async_.report('ada')).rejects.toMatchObject({ code: 64 });
    await expect
      .poll(() => {
        return told;
      })
      .toEqual(['server', 'refused 403 origin-refused', 'no connection: its own', 'server']);
  } finally {
    await wiring.stop();
  }

  // * told no more by the end of its stop
  expect(told).toHaveLength(4);
});
