import { expect, test } from '@playwright/test';
import { noop } from '../../runtime/noop';
import { createEmitter } from '../../runtime/emitter';
import type { ITransportMessage } from '../../transport/types';
import type { IRouterDebugInfo } from '../../router/client-types';
import { EnvelopeKind } from '../../envelope/constants';
import { bytesOf, readEnvelope, writeEnvelope } from '../../envelope/envelope';
import { createMetricsRegistry } from '../metrics-registry';
import type { IDebugEvent } from '../../router/types';
import {
  createClient,
  PLATFORM_CLOCK,
  SERVER_FAILURES,
  type IClientTransportLike,
  type IClock,
} from '../../client';
import {
  announceToDevtools,
  DEVTOOLS_HOOK_KEY,
  type IDevtoolsHook,
  type IDevtoolsSource,
  registerToDevtools,
} from '../devtools-hook';
import { createHTTPClient } from '../../http/http-client';
import { createWorkerClient } from '../../worker/worker-client';
import { createWebSocketClient } from '../../websocket/websocket-client';

// helpers

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const ECHO = Object.freeze({
  procedureId: 1,
  procedureName: 'echo',
  serviceId: 2,
  serviceRevision: 3,
});

const serializer = {
  decode: (bytes: Uint8Array) => {
    return decoder.decode(bytes);
  },
  encode: (text: string) => {
    return encoder.encode(text);
  },
};

/**
 * A transport that answers each request with its own payload, on the clock it is given: the
 * platform's by default.
 */
const createEchoTransport = ({
  clock = PLATFORM_CLOCK,
}: { clock?: IClock | undefined } = {}): IClientTransportLike => {
  const emitter = createEmitter<{
    close: [wasClean: boolean, wasQuick: boolean];
    message: [message: ITransportMessage];
  }>();

  return {
    clock,
    isClosing: () => {
      return false;
    },
    isOpen: () => {
      return true;
    },
    off: emitter.off,
    on: emitter.on,
    connect: () => {
      return Promise.resolve();
    },
    disconnect: () => {
      return Promise.resolve();
    },
    reconnect: () => {
      return Promise.resolve();
    },
    pause: noop,
    resume: noop,
    send: ({ data }) => {
      const request = readEnvelope(bytesOf(data), {
        failures: SERVER_FAILURES,
        maximumEnvelopeBytes: Number.MAX_SAFE_INTEGER,
      });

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
      return Promise.resolve();
    },
  };
};

/** A hook on the page, which keeps what it is handed and counts what withdraws it. */
const defineHook = () => {
  const sources: IDevtoolsSource[] = [];
  const withdrawn: IDevtoolsSource[] = [];
  const hook: IDevtoolsHook = {
    register: (source) => {
      sources.push(source);

      return () => {
        withdrawn.push(source);
      };
    },
  };

  (globalThis as Record<symbol, unknown>)[DEVTOOLS_HOOK_KEY] = hook;

  return { sources, withdrawn };
};

/** What one watch heard: the calls' steps and the envelopes. */
const watchOf = (source: IDevtoolsSource | undefined) => {
  const calls: [error: unknown, event: IDebugEvent][] = [];
  const envelopes: IRouterDebugInfo[] = [];
  const stop = source?.watch({
    call: (error, event) => {
      calls.push([error, event]);
    },
    envelope: (info) => {
      envelopes.push(info);
    },
  });

  return { calls, envelopes, stop };
};

test.afterEach(() => {
  Reflect.deleteProperty(globalThis, DEVTOOLS_HOOK_KEY);
});

// definition

test.describe('announceToDevtools', () => {
  test('keeps a client usable when its hook returns no withdrawal function', async () => {
    for (const returned of [undefined, null, 7, 'no', {}]) {
      const sources: IDevtoolsSource[] = [];

      (globalThis as Record<symbol, unknown>)[DEVTOOLS_HOOK_KEY] = {
        register: (source: IDevtoolsSource) => {
          sources.push(source);

          return returned;
        },
      };

      const client = createClient({ transport: createEchoTransport() });

      try {
        expect(sources).toHaveLength(1);
        expect(client.services.isDebugging).toBe(false);
        await expect(client.services.getRequest(ECHO, { serializer })('hello')).resolves.toBe(
          'hello'
        );
      } finally {
        await client[Symbol.asyncDispose]();
        await client[Symbol.asyncDispose]();
      }
    }
  });

  test('keys the hook by the package that owns it, in the global symbol registry', () => {
    expect(DEVTOOLS_HOOK_KEY).toBe(Symbol.for('@francisdesjardins/bead/devtools-hook'));
  });

  test("announces a client to the page's hook, a frozen source of protocol 1 that holds no part of the client", async () => {
    const { sources } = defineHook();
    const client = createClient({ transport: createEchoTransport() });
    const [source] = sources;

    expect(sources).toHaveLength(1);
    expect(source).toMatchObject({ protocol: 1, side: 'client' });
    expect(Object.keys(source ?? {}).toSorted()).toEqual([
      'exposition',
      'protocol',
      'side',
      'watch',
    ]);
    expect(Object.isFrozen(source)).toBe(true);
    expect(Object.values(source ?? {})).not.toContain(client.router);
    await client[Symbol.asyncDispose]();
  });

  test("attaches nothing until it is watched, and a watch's stop takes its listeners away", async () => {
    const { sources } = defineHook();
    const client = createClient({ transport: createEchoTransport() });
    const echo = client.services.getRequest(ECHO, { serializer });

    expect(client.services.isDebugging).toBe(false);

    const heard = watchOf(sources[0]);

    expect(client.services.isDebugging).toBe(true);
    await expect(echo('hello')).resolves.toBe('hello');
    expect(
      heard.calls.map(([error, { direction, procedureName }]) => {
        return [error, direction, procedureName];
      })
    ).toEqual([
      [null, 'tx', 'echo'],
      [null, 'rx', 'echo'],
    ]);
    expect(
      heard.envelopes.map(({ direction, header }) => {
        return [direction, header.kind];
      })
    ).toEqual([
      ['tx', EnvelopeKind.REQUEST],
      ['rx', EnvelopeKind.RESULT],
    ]);

    heard.stop?.();

    expect(client.services.isDebugging).toBe(false);
    await expect(echo('again')).resolves.toBe('again');
    expect([heard.calls.length, heard.envelopes.length]).toEqual([2, 2]);
    await client[Symbol.asyncDispose]();
  });

  test("hears alike in two watches, and one's stop leaves the other listening", async () => {
    const { sources } = defineHook();
    const client = createClient({ transport: createEchoTransport() });
    const echo = client.services.getRequest(ECHO, { serializer });
    const first = watchOf(sources[0]);
    const second = watchOf(sources[0]);

    await echo('one');
    first.stop?.();
    await echo('two');

    expect([first.calls.length, first.envelopes.length]).toEqual([2, 2]);
    expect([second.calls.length, second.envelopes.length]).toEqual([4, 4]);
    expect(client.services.isDebugging).toBe(true);
    second.stop?.();
    expect(client.services.isDebugging).toBe(false);
    await client[Symbol.asyncDispose]();
  });

  test("tells a watch that asks for it the connection's end, by its close or a reconnection, and one that does not nothing", async () => {
    const { sources } = defineHook();
    const events = createEmitter<{ close: [boolean, boolean]; reconnect: [] }>();
    const transport = createEchoTransport();
    const client = createClient({
      transport: { ...transport, off: events.off, on: events.on },
    });
    // the client's own layers listen too: a watch adds to what they do
    const listening = (): number => {
      return events.listenerCount('close') + events.listenerCount('reconnect');
    };
    const unwatched = listening();
    let ends = 0;
    const silent = watchOf(sources[0]);

    expect(listening()).toBe(unwatched);
    silent.stop?.();

    const stop = sources[0]?.watch({
      call: () => {},
      disconnected: () => {
        ends += 1;
      },
      envelope: () => {},
    });

    events.emit('reconnect');
    events.emit('close', true, false);
    expect(ends).toBe(2);
    stop?.();
    expect(listening()).toBe(unwatched);
    events.emit('close', true, false);
    expect(ends).toBe(2);
    await client[Symbol.asyncDispose]();
  });

  test("gives its registry's exposition, and undefined when the client was given none", async () => {
    const { sources } = defineHook();
    const metricsRegistry = createMetricsRegistry();
    const counted = createClient({ transport: createEchoTransport() }, { metricsRegistry });
    const uncounted = createClient({ transport: createEchoTransport() });

    await counted.services.getRequest(ECHO, { serializer })('hello');

    expect(sources[0]?.exposition()?.text).toContain(
      'bead_client_call_started_total{rpc_method="2/echo"} 1'
    );
    expect(sources[1]?.exposition()).toBeUndefined();
    await counted[Symbol.asyncDispose]();
    await uncounted[Symbol.asyncDispose]();
  });

  test('withdraws its source as the client is disposed, once', async () => {
    const { sources, withdrawn } = defineHook();
    const client = createClient({ transport: createEchoTransport() });

    expect(withdrawn).toEqual([]);
    await client[Symbol.asyncDispose]();
    await client[Symbol.asyncDispose]();
    expect(withdrawn).toEqual(sources);

    // * the withdrawal a registration gives is itself once, however often it is called
    const [source] = sources as [IDevtoolsSource];
    const withdraw = registerToDevtools(source);

    withdraw();
    withdraw();
    expect(withdrawn).toEqual([source, source]);
  });

  test('announces nothing with devtools false, through createClient and each client of a transport', async () => {
    const { sources } = defineHook();
    const worker = { postMessage: () => {} };

    for (const client of [
      createClient({ transport: createEchoTransport() }, { devtools: false }),
      createWebSocketClient({ devtools: false }),
      createHTTPClient({ devtools: false }),
      createWorkerClient({ devtools: false, transport: { worker } }),
    ]) {
      await client[Symbol.asyncDispose]();
    }

    expect(sources).toEqual([]);

    for (const client of [
      createWebSocketClient(),
      createHTTPClient(),
      createWorkerClient({ transport: { worker } }),
    ]) {
      await client[Symbol.asyncDispose]();
    }

    expect(sources).toHaveLength(3);
  });

  test('ignores a hook that is none, one whose read throws, one whose register throws, and one whose withdraw throws, the client built all the same', async () => {
    const layers = () => {
      const client = createClient({ transport: createEchoTransport() }, { devtools: false });

      return {
        metricsRegistry: undefined,
        router: client.router,
        services: client.services,
        transport: client.transport,
      };
    };

    for (const hook of [undefined, null, 42, {}, { register: 'no' }]) {
      (globalThis as Record<symbol, unknown>)[DEVTOOLS_HOOK_KEY] = hook;
      expect(() => {
        announceToDevtools(layers())();
      }).not.toThrow();
    }

    (globalThis as Record<symbol, unknown>)[DEVTOOLS_HOOK_KEY] = {
      register: () => {
        throw new Error('a hook that fails');
      },
    };

    const refused = createClient({ transport: createEchoTransport() });

    await expect(refused.services.getRequest(ECHO, { serializer })('still here')).resolves.toBe(
      'still here'
    );
    await refused[Symbol.asyncDispose]();

    (globalThis as Record<symbol, unknown>)[DEVTOOLS_HOOK_KEY] = {
      register: () => {
        return () => {
          throw new Error('a withdraw that fails');
        };
      },
    };

    const kept = createClient({ transport: createEchoTransport() });

    await expect(kept[Symbol.asyncDispose]()).resolves.toBeUndefined();

    // a hook whose register is a getter that throws, then a global that is one
    Object.defineProperty(globalThis, DEVTOOLS_HOOK_KEY, {
      configurable: true,
      value: Object.defineProperty({}, 'register', {
        get: () => {
          throw new Error('a register that fails as it is read');
        },
      }),
    });

    const unread = createClient({ transport: createEchoTransport() });

    await expect(unread.services.getRequest(ECHO, { serializer })('still here')).resolves.toBe(
      'still here'
    );
    await expect(unread[Symbol.asyncDispose]()).resolves.toBeUndefined();

    Object.defineProperty(globalThis, DEVTOOLS_HOOK_KEY, {
      configurable: true,
      get: () => {
        throw new Error('a hook that fails as it is read');
      },
    });

    const unreadable = createClient({ transport: createEchoTransport() });

    await expect(unreadable.services.getRequest(ECHO, { serializer })('still here')).resolves.toBe(
      'still here'
    );
    await expect(unreadable[Symbol.asyncDispose]()).resolves.toBeUndefined();
  });
});
