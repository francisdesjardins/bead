import { expect, test } from '@playwright/test';
import { createClient } from '../../client';
import { createMemoryTransportClient } from '../../memory/memory-transport-client';
import { createMemoryTransportServer } from '../../memory/memory-transport-server';
import { createServer } from '../../server';
import { createServiceClient } from '../../service/client';
import {
  createDebugSources,
  type IDebugSourceInternal,
  type IDebugSourcesInternal,
} from '../debug-sources';
import { createDebuggingService } from '../debugging-service';
import { DebuggingFailures, DebuggingProcedures } from '../debugging-procedures';

// constants

const TOKEN = 'a-token-of-the-test';

// helpers

const createSource = (exposition: () => string | undefined): IDebugSourceInternal => {
  return {
    exposition,
    name: 'a source',
    side: 'server',
    watch: () => {
      return () => {};
    },
  } as unknown as IDebugSourceInternal;
};

/** The service on a server in memory, which any transport of Bead's would be. */
const startService = async () => {
  const transport = createMemoryTransportServer();
  const server = createServer(
    { transport },
    {
      credentials: {
        audiences: ['test'],
        verifyAccessToken: () => {
          return { aud: 'test', exp: Date.now() / 1_000 + 60, iss: 'test', sub: 'test' };
        },
      },
    }
  );
  const sources = createDebugSources() as IDebugSourcesInternal;
  const service = createDebuggingService(sources, transport.clock);

  service.server.offer(server);
  await transport.start();

  const connect = async (accessToken?: string) => {
    const client = createClient(
      { transport: createMemoryTransportClient() },
      accessToken === undefined
        ? {}
        : {
            accessToken: () => {
              return accessToken;
            },
          }
    );

    await client.connect({ server: transport });

    return { client, service: createServiceClient(DebuggingProcedures, client) };
  };

  return { connect, server, sources };
};

// tests

// debugging 14.7 and 14.7.1
test('the service answers a session alone, with the sources of its point', async () => {
  const { connect, server, sources } = await startService();
  const tool = await connect(TOKEN);
  const stranger = await connect();

  sources.register(
    createSource(() => {
      return undefined;
    })
  );

  await expect(stranger.service.request.pull({})).rejects.toThrow('SESSION_REQUIRED');
  await expect(stranger.service.request.exposition({ source: 1 })).rejects.toThrow(
    'SESSION_REQUIRED'
  );
  await expect(tool.service.request.pull({})).resolves.toEqual({
    dropped: 0,
    protocol: 1,
    records: [],
    sources: [{ id: 1, name: 'a source', side: 'server' }],
    watch: 1,
  });
  await tool.client[Symbol.asyncDispose]();
  await stranger.client[Symbol.asyncDispose]();
  await server[Symbol.asyncDispose]();
});

// debugging 14.8 and 14.7.2
test("an exposition is the source's text, and null for one that has none, that throws or that is not there", async () => {
  const { connect, server, sources } = await startService();
  const { client, service } = await connect(TOKEN);

  sources.register(
    createSource(() => {
      return 'its families';
    })
  );
  sources.register(
    createSource(() => {
      return undefined;
    })
  );
  sources.register(
    createSource(() => {
      throw new Error('unreadable');
    })
  );

  const texts = [];

  for (const source of [1, 2, 3, 4]) {
    texts.push(await service.request.exposition({ source }));
  }

  texts.push(await service.request.exposition(null));

  expect(texts).toEqual([
    { text: 'its families' },
    { text: null },
    { text: null },
    { text: null },
    { text: null },
  ]);
  await client[Symbol.asyncDispose]();
  await server[Symbol.asyncDispose]();
});

// debugging 14.10
test('a fifth watch is answered TOO_MANY_WATCHES, its failure 1', async () => {
  const { connect, server } = await startService();
  const tools = [];

  for (let index = 0; index < 5; index += 1) {
    tools.push(await connect(TOKEN));
  }

  const answers = await Promise.all(
    tools.map(({ service }) => {
      return service.request.pull({}).then(
        () => {
          return 'taken';
        },
        (error: unknown) => {
          return DebuggingFailures.is(error, 'TOO_MANY_WATCHES') ? 'TOO_MANY_WATCHES' : error;
        }
      );
    })
  );

  expect(answers).toEqual(['taken', 'taken', 'taken', 'taken', 'TOO_MANY_WATCHES']);
  expect(DebuggingFailures.codes.TOO_MANY_WATCHES).toBe(1);

  for (const { client } of tools) {
    await client[Symbol.asyncDispose]();
  }

  await server[Symbol.asyncDispose]();
});
