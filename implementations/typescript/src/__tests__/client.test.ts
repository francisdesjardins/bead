import { expect, test } from '@playwright/test';
import { noop } from '../runtime/noop';
import { createTestClock } from '../transport/__tests__/fixtures';
import { createEmitter } from '../runtime/emitter';
import type { ITransportMessage } from '../transport/types';
import { createRouterClient } from '../router/router-client';
import { EnvelopeKind } from '../envelope/constants';
import { bytesOf, readEnvelope, writeEnvelope } from '../envelope/envelope';
import { createServiceManager } from '../service/service-manager';
import {
  callOf,
  createActingClient,
  ITS_OWN,
  outcomeOf as wordsOf,
  UNANSWERED,
} from '../router/__tests__/acting';
import { createMemoryTransportClient } from '../memory/memory-transport-client';
import { createMemoryTransportServer } from '../memory/memory-transport-server';
import {
  createClient,
  DisconnectError,
  PLATFORM_CLOCK,
  ProgrammerError,
  SERVER_FAILURES,
  type IClient,
  type IClientTransportLike,
  type IClock,
} from '../client';
import type { IClientLayers } from '../client-types';
import { createHTTPClient } from '../http/http-client';
import { createWorkerClient } from '../worker/worker-client';
import { createWebSocketClient } from '../websocket/websocket-client';

// helpers

/** `layers` as `createClient` takes them, with the builders its public type leaves out. */
const layersOf = <Transport extends IClientTransportLike>(
  layers: IClientLayers<Transport>
): { transport: Transport } => {
  return layers;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const serializer = {
  decode: (bytes: Uint8Array) => {
    return decoder.decode(bytes);
  },
  encode: (text: string) => {
    return encoder.encode(text);
  },
};

/** The echo transport's own options, which the client reads back from it. */
interface IEchoTransport extends IClientTransportLike {
  connect(options: { host: string }): Promise<void>;
  reconnect(options?: {
    maximumAttempts?: number;
    signal?: AbortSignal | undefined;
  }): Promise<void>;
}

/**
 * A transport that records its calls, and answers each request with its own payload, on the clock
 * it is given: the platform's by default.
 */
const createEchoTransport = ({ clock = PLATFORM_CLOCK }: { clock?: IClock | undefined } = {}) => {
  const emitter = createEmitter<{
    close: [wasClean: boolean, wasQuick: boolean];
    message: [message: ITransportMessage];
  }>();
  const calls: unknown[][] = [];

  const transport: IEchoTransport = {
    clock,
    isClosing: () => {
      return false;
    },
    isOpen: () => {
      return true;
    },
    off: emitter.off,
    on: emitter.on,
    connect: (options) => {
      calls.push(['connect', options]);

      return Promise.resolve();
    },
    disconnect: (options) => {
      calls.push(['disconnect', options]);

      return Promise.resolve();
    },
    reconnect: (options) => {
      calls.push(['reconnect', options]);

      // a reconnection that only its signal ends, as one still attempting
      return new Promise((_, reject) => {
        options?.signal?.addEventListener('abort', () => {
          const reason: unknown = options.signal?.reason;

          reject(reason instanceof Error ? reason : new Error('aborted'));
        });
        queueMicrotask(() => {
          if (options?.maximumAttempts !== undefined) {
            reject(new Error('given up'));
          }
        });
      });
    },
    pause: noop,
    resume: noop,
    send: ({ data }) => {
      const request = readEnvelope(bytesOf(data), {
        failures: SERVER_FAILURES,
        maximumEnvelopeBytes: Number.MAX_SAFE_INTEGER,
      });

      // a result on the request's own call id, with its own payload
      if (request?.kind === EnvelopeKind.REQUEST) {
        queueMicrotask(() => {
          emitter.emit('message', {
            data: writeEnvelope({
              header: { callId: request.header.callId, kind: EnvelopeKind.RESULT },
              kind: EnvelopeKind.RESULT,
              payload: request.payload,
            }),
          });
        });
      }

      return Promise.resolve();
    },
    [Symbol.asyncDispose]: () => {
      calls.push(['asyncDispose']);
      emitter.emit('message', { data: new Uint8Array(0) });

      return Promise.resolve();
    },
  };

  return { calls, transport };
};

/** A turn of the event loop, past what each memory end handed on in a later one. */
const turn = (): Promise<void> => {
  return new Promise(setImmediate);
};

/** How `settling` settled: `'resolved'`, or what it rejected with. */
const outcomeOf = (settling: Promise<unknown>): Promise<unknown> => {
  return settling.then(
    () => {
      return 'resolved';
    },
    (reason: unknown) => {
      return reason;
    }
  );
};

/** A client's call of the echo procedure, which nothing on a memory server answers. */
const echoOf = (client: IClient) => {
  return client.services.getRequest(
    { procedureId: 1, procedureName: 'echo', serviceId: 2, serviceRevision: 3 },
    { serializer }
  );
};

/**
 * A memory server, and a client connected to it over a memory transport on `clock`: what the
 * server heard of it, in order, each envelope's kind, then its close.
 */
const createServed = async ({ clock }: { clock?: IClock | undefined } = {}) => {
  const server = createMemoryTransportServer();
  const heard: string[] = [];

  server.on('message', ({ data }) => {
    const envelope = readEnvelope(bytesOf(data), {
      failures: SERVER_FAILURES,
      maximumEnvelopeBytes: Number.MAX_SAFE_INTEGER,
    });

    heard.push(
      envelope?.kind === EnvelopeKind.REQUEST ? 'request' : `kind ${String(envelope?.kind)}`
    );
  });
  server.on('close', () => {
    heard.push('close');
  });
  await server.start();

  const client = createClient({ transport: createMemoryTransportClient({ clock }) });

  await client.connect({ server });

  const [{ connectionHandle } = { connectionHandle: undefined }] = server.clients;

  if (connectionHandle === undefined) {
    throw new Error('the server holds no connection');
  }

  return {
    client,
    connectionHandle,
    heard,
    server,
    [Symbol.asyncDispose]: async () => {
      await client[Symbol.asyncDispose]();
      await server.stop();
    },
  };
};

// definition

test.describe('createClient', () => {
  test('connects, disconnects and reconnects through its transport, with the options given', async () => {
    const { calls, transport } = createEchoTransport();
    const client = createClient({ transport });

    await client.connect({ host: 'h' });
    await client.disconnect({ isClean: false });
    await expect(client.reconnect({ maximumAttempts: 2 })).rejects.toThrow('given up');

    expect(calls).toEqual([
      ['connect', { host: 'h' }],
      ['disconnect', { isClean: false }],
      ['reconnect', { maximumAttempts: 2, signal: expect.any(AbortSignal) }],
    ]);
    expect(client.transport).toBe(transport);
    expect(client.router.transport).toBe(transport);
  });

  test('refuses a connect or a reconnect made once its dispose was called, its transport never asked', async () => {
    for (const isOpen of [false, true]) {
      const { calls, transport } = createEchoTransport();
      transport.isOpen = () => {
        return isOpen;
      };
      const client = createClient({ transport });
      const disposing = client[Symbol.asyncDispose]();
      const refused = async () => {
        await expect(client.connect({ host: 'h' })).rejects.toThrow(
          new ProgrammerError('the client is disposed')
        );
        const signal = AbortSignal.abort();
        await expect(client.reconnect({ signal })).rejects.toThrow(
          new ProgrammerError('the client is disposed')
        );
      };

      await refused();
      await disposing;
      await refused();
      expect(calls).toEqual([['asyncDispose']]);
    }
  });

  test('a dispose ends a transport that holds no connection within its call, a connect under way with it', async () => {
    for (const state of ['uninitialized', 'connecting', 'reconnecting', 'closed'] as const) {
      const { calls, transport } = createEchoTransport();
      const scripted = {
        ...transport,
        isOpen: () => {
          return false;
        },
        isUninitialized: () => {
          return state === 'uninitialized';
        },
        isConnecting: () => {
          return state === 'connecting';
        },
        isReconnecting: () => {
          return state === 'reconnecting';
        },
        isClosed: () => {
          return state === 'closed';
        },
      };
      const client = createClient({ transport: scripted });
      const disposing = client[Symbol.asyncDispose]();

      expect(calls).toEqual([['asyncDispose']]);
      await disposing;
      expect(calls).toEqual([['asyncDispose']]);
    }

    const server = createMemoryTransportServer();

    await server.start();

    const client = createClient({ transport: createMemoryTransportClient() });
    let closes = 0;

    client.transport.on('close', () => {
      closes += 1;
    });

    const connecting = outcomeOf(client.connect({ server }));

    expect(client.transport.isConnecting()).toBe(true);

    const disposing = client[Symbol.asyncDispose]();

    expect(client.transport.isConnecting()).toBe(false);
    expect(await connecting).toMatchObject({
      message: 'the transport client was disposed as it connected',
    });
    await disposing;
    expect(client.transport.isClosed()).toBe(true);
    expect(closes).toBe(0);
    expect(server.clients).toEqual([]);

    await server.stop();
  });

  test('a connect dropped as it is made goes on, over a transport its application writes', async () => {
    const { transport } = createEchoTransport();
    const connect = transport.connect;
    const { promise, resolve } = Promise.withResolvers<{ host: string }>();
    transport.connect = async (options) => {
      await connect(options);
      resolve(options);
    };
    const client = createClient({ transport });

    void client.connect({ host: 'h' });
    await expect(promise).resolves.toEqual({ host: 'h' });
    await client[Symbol.asyncDispose]();
  });

  test("takes its own transport's connect options alone", async () => {
    const { calls, transport } = createEchoTransport();
    const client = createClient({ transport });

    await client.connect({ host: 'h' });
    expect(calls).toEqual([['connect', { host: 'h' }]]);

    const types = (anyClient: IClient) => {
      // @ts-expect-error a client with no named transport cannot connect
      void anyClient.connect({ host: 'h' });
      // @ts-expect-error the echo transport requires its own options
      void client.connect({ server: 'echo' });
    };
    expect(types).toBeDefined();
    await client[Symbol.asyncDispose]();
  });

  test('builds its router on its transport and its services on its router', async () => {
    const { transport } = createEchoTransport();
    const client = createClient({ transport });
    const echo = client.services.getRequest(
      { procedureId: 1, procedureName: 'echo', serviceId: 2, serviceRevision: 3 },
      { serializer }
    );

    await expect(echo('hello')).resolves.toBe('hello');
  });

  test("runs its router on its transport's clock, which a façade is given through its transport's options, and refuses a router on another", async () => {
    const clock = createTestClock();
    const worker = { postMessage: () => {} };

    for (const client of [
      createWebSocketClient({ transport: { clock } }),
      createHTTPClient({ transport: { clock } }),
      createWorkerClient({ transport: { clock, worker } }),
      createClient({ transport: createEchoTransport({ clock }).transport }),
    ]) {
      expect([client.transport.clock, client.router.clock]).toEqual([clock, clock]);
      await client[Symbol.asyncDispose]();
    }

    // a router a builder made on another clock is refused
    const clocked = createEchoTransport({ clock }).transport;

    expect(() => {
      return createClient(
        layersOf({
          router: () => {
            return createRouterClient({ ...clocked, clock: PLATFORM_CLOCK });
          },
          transport: clocked,
        })
      );
    }).toThrow(
      new ProgrammerError(
        "a client's router runs on the clock of its transport, one of its own, and was given another, the platform's"
      )
    );
  });

  test('a dispose takes the layers apart in reverse: the router lets go, then the transport closes', async () => {
    const { calls, transport } = createEchoTransport();
    const errors: Error[] = [];

    {
      await using client = createClient({ transport });

      client.router.on('error', (error) => {
        errors.push(error);
      });
    }

    // the transport's dispose sends a message nobody may hear any more
    expect(calls).toEqual([['asyncDispose']]);
    expect(errors).toEqual([]);
  });

  // spec 9.1
  test("a call made just before a client's dispose goes, then its transport closes", async () => {
    await using served = await createServed();
    const { client, heard } = served;
    const calling = outcomeOf(echoOf(client)('made'));

    await client[Symbol.asyncDispose]();
    await turn();

    expect(heard).toEqual(['request', 'close']);
    expect(await calling).toEqual(new DisconnectError('the router was disposed before the answer'));
  });

  // spec 9.0, 9.1: what its router's error listener makes is taken in a later turn, the call
  // before the dispose, whose transport closes once the call went
  test("a call made just before a client's dispose within a telling goes, then its transport closes", async () => {
    await using served = await createServed();
    const { client, connectionHandle, heard, server } = served;
    const made: { calling: Promise<unknown>; disposing: Promise<void> }[] = [];

    client.router.on('error', () => {
      if (made.length === 0) {
        made.push({
          calling: outcomeOf(echoOf(client)('made')),
          disposing: client[Symbol.asyncDispose](),
        });
      }
    });

    // * bytes that are no envelope, which its router reports within a telling
    await server.send({ data: new Uint8Array([0xff, 0xff, 0xff]) }, connectionHandle);
    await turn();

    const [{ calling, disposing } = { calling: undefined, disposing: undefined }] = made;

    await disposing;
    await turn();

    expect(made).toHaveLength(1);
    expect(heard).toEqual(['request', 'close']);
    expect(await calling).toEqual(new DisconnectError('the router was disposed before the answer'));
  });

  // spec 15.15: the second in the turn of the first, before any await, its memory transport's
  // close waiting on nothing
  test("a client's second dispose settles with the first, its transport closing once", async () => {
    const clock = createTestClock();
    await using served = await createServed({ clock });
    const { client, heard } = served;
    const closes: unknown[][] = [];

    client.transport.on('close', (...params) => {
      closes.push(params);
    });

    const first = outcomeOf(client[Symbol.asyncDispose]());
    const second = outcomeOf(client[Symbol.asyncDispose]());

    expect(await Promise.all([first, second])).toEqual(['resolved', 'resolved']);

    // past 1 s on the test's clock, then a turn for what the server is handed
    await clock.tickAsync(1_001);
    await turn();

    expect([heard, closes]).toEqual([['close'], [[true, false]]]);
  });

  test("a client's dispose gives what its transport's dispose failed with, its router disposed all the same", async () => {
    const { transport } = createEchoTransport();
    const failed = new Error('its transport failed to close');
    const client = createClient({ transport });
    const echo = echoOf(client);
    let disposals = 0;

    transport[Symbol.asyncDispose] = () => {
      disposals += 1;

      return Promise.reject(failed);
    };

    expect(await outcomeOf(client[Symbol.asyncDispose]())).toBe(failed);
    // * a later dispose settles with the first, its transport's not called again
    expect(await outcomeOf(client[Symbol.asyncDispose]())).toBe(failed);
    expect(disposals).toBe(1);
    expect(await outcomeOf(echo('after'))).toEqual(new DisconnectError('the router was disposed'));
  });

  test('a client disposes of all it holds though its transport throws as it is let go of, and fails with it', async () => {
    // its transport failing its own dispose too, the first failure is the one given
    for (const closing of ['closes', 'fails to close']) {
      const { control, refuse, transport } = createActingClient();
      const client = createClient({ transport }, { devtools: false });
      const waiting = callOf(client.router);

      if (closing === 'fails to close') {
        control.ending = () => {
          return Promise.reject(new Error('the close'));
        };
      }

      await turn();
      refuse();

      expect(await wordsOf(client[Symbol.asyncDispose]()), closing).toBe(ITS_OWN);
      expect(await wordsOf(client[Symbol.asyncDispose]()), closing).toBe(ITS_OWN);
      expect(await waiting, closing).toBe(UNANSWERED);
      expect(control.asked, closing).toBe(1);
    }

    // * one removal that throws: that listener alone is left on the transport
    const { listeners, refuse, transport } = createActingClient();
    const client = createClient({ transport }, { devtools: false });

    refuse(1);
    expect(await wordsOf(client[Symbol.asyncDispose]())).toBe(ITS_OWN);
    expect(
      listeners().map(([, count]) => {
        return count;
      })
    ).toEqual([1]);
  });

  test('builds each layer with the factory given for it', async () => {
    const { transport } = createEchoTransport();
    const built: string[] = [];

    const given: unknown[] = [];
    const client = createClient(
      layersOf({
        router: (below) => {
          built.push('router');
          given.push(below);

          return createRouterClient(below);
        },
        services: (below) => {
          built.push('services');
          given.push(below);

          return createServiceManager(below);
        },
        transport,
      })
    );

    expect(built).toEqual(['router', 'services']);
    // each built on the very layer the client exposes under it
    expect(given[0]).toBe(transport);
    expect(given[1]).toBe(client.router);

    const echo = client.services.getRequest(
      { procedureId: 1, procedureName: 'echo', serviceId: 2, serviceRevision: 3 },
      { serializer }
    );

    await expect(echo('layered')).resolves.toBe('layered');
  });

  test('builds its router with the limits given, its own or the factory given for it', async () => {
    const { transport } = createEchoTransport();
    const limits = { maximumPayloadBytes: 8 };
    const given: unknown[] = [];
    const limited = createClient({ transport }, { limits });
    const layered = createClient(
      layersOf({
        router: (below, options) => {
          given.push(options);

          return createRouterClient(below, options);
        },
        transport,
      }),
      { limits }
    );
    const echoOf = (client: typeof limited) => {
      return client.services.getRequest(
        { procedureId: 1, procedureName: 'echo', serviceId: 2, serviceRevision: 3 },
        { serializer }
      );
    };

    expect(given).toEqual([{ clock: PLATFORM_CLOCK, limits }]);
    await expect(echoOf(limited)('much too long')).rejects.toMatchObject({
      detail: 'a payload is 8 bytes at most, not 13',
    });
    await expect(echoOf(layered)('much too long')).rejects.toMatchObject({
      detail: 'a payload is 8 bytes at most, not 13',
    });
  });

  test('a dispose aborts a reconnection under way, and a signal given still aborts it too', async () => {
    const { transport } = createEchoTransport();
    const client = createClient({ transport });
    const controller = new AbortController();

    const byDispose = client.reconnect();
    const bySignal = createClient({ transport }).reconnect({ signal: controller.signal });

    await client[Symbol.asyncDispose]();
    controller.abort(new Error('given signal'));

    await expect(byDispose).rejects.toBeInstanceOf(DisconnectError);
    await expect(bySignal).rejects.toThrow('given signal');
  });

  // spec 15.15, decision 0059
  test('a dispose ends a reconnection under way as it is made', async () => {
    const { calls, transport } = createEchoTransport();
    const client = createClient({ transport });
    const reconnecting = client.reconnect();
    const [[, options]] = calls as [[string, { signal: AbortSignal }]];

    const disposing = client[Symbol.asyncDispose]();

    // * its signal aborted before the dispose settles, so its transport starts no attempt after it
    expect(options.signal.aborted).toBe(true);
    await disposing;
    await expect(reconnecting).rejects.toBeInstanceOf(DisconnectError);
  });
});

test('each client built with its transport gives its router the intake its options give', () => {
  const intake = { maximumUntakenEnvelopes: 0 };

  for (const build of [
    () => {
      return createWebSocketClient({ intake });
    },
    () => {
      return createHTTPClient({ intake });
    },
    () => {
      return createWorkerClient({ intake, transport: { worker: { postMessage: noop } } });
    },
  ]) {
    expect(build).toThrow(ProgrammerError);
  }
});
