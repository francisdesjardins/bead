import { setTimeout } from 'node:timers/promises';
import { expect, test } from '@playwright/test';
import type { DebugTold } from '../../src/debug/debug-records';
import type { IDebugSourceInternal } from '../../src/debug/debug-sources';
import { createDebuggingPoint, createDebugSources } from '../../src/debug/debugging-point';
import { DebuggingProcedures } from '../../src/debug/debugging-procedures';
import { debuggingCredentialsOf } from '../../src/debug/debugging-token';
import { PLATFORM_CLOCK } from '../../src/runtime/clock';
import { createServiceServer } from '../../src/service/server';
import { TimeoutError } from '../../src/transport/errors';
import { createWebSocketServer } from '../../src/websocket/websocket-server';
import type { IHostPort } from '../host';
import type { BackgroundMessage, IPanelGreeting } from '../messages';
import { createServerPort } from '../server-port';

// constants

const TOKEN = 'a-token-that-only-this-test-knows';
const GREETING: IPanelGreeting = { tabId: 1, type: 'panel' };

// helpers

/** A debugging point over one source, which the test tells by hand. */
const startPoint = async (port = 0) => {
  const listeners = new Set<(told: DebugTold) => void>();
  const source = {
    exposition: () => {
      return 'its families';
    },
    name: 'greeter',
    side: 'server',
    watch: (listener: (told: DebugTold) => void) => {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
  } as unknown as IDebugSourceInternal;
  const sources = createDebugSources();

  sources.register(source);

  const point = createDebuggingPoint(sources, { token: TOKEN });

  await point.transport.start({ port });

  return {
    listeners,
    point,
    port: point.transport.port,
    tell: (told: DebugTold) => {
      listeners.forEach((listener) => {
        listener(told);
      });
    },
  };
};

/** What a port says, and how many times it says it closed. */
const listenTo = (port: IHostPort) => {
  const messages: BackgroundMessage[] = [];
  const told = { closes: 0, messages };

  port.onMessage((message) => {
    messages.push(message as BackgroundMessage);
  });
  port.onDisconnect(() => {
    told.closes += 1;
  });

  return told;
};

// tests

test("a panel's port says a server's sources, its records and its expositions in a page's words", async () => {
  const { listeners, point, port, tell } = await startPoint();
  const failures: string[] = [];
  const opened = createServerPort(
    { port, token: TOKEN },
    {
      onFailure: (reason) => {
        failures.push(reason);
      },
    }
  );
  const { messages } = listenTo(opened);

  opened.postMessage(GREETING);
  await expect
    .poll(() => {
      return listeners.size;
    })
    .toBe(1);
  await expect
    .poll(() => {
      return messages.length;
    })
    .toBe(2);
  expect(messages).toEqual([
    { type: 'page-connected' },
    { sources: [{ id: 1, name: 'greeter', protocol: 1, side: 'server' }], type: 'sources' },
  ]);

  const event = {
    callId: 1,
    connectionHandle: 'c',
    direction: 'tx',
    procedureId: 1,
    procedureName: 'greet',
    serviceId: 7,
    serviceRevision: 1,
    startedAt: 5,
    type: 'request',
  } as Extract<DebugTold, { kind: 'call' }>['event'];

  tell({ error: new Error('no such name'), event, kind: 'call' });
  await expect
    .poll(() => {
      return messages.length;
    })
    .toBe(3);
  expect(messages[2]).toEqual({
    dropped: 0,
    records: [
      { ...event, error: { message: 'no such name', name: 'Error' }, kind: 'call', source: 1 },
    ],
    type: 'records',
  });

  // a call that got no answer, by the name a page's error has
  const late = { ...event, direction: 'rx' as const };

  tell({ error: new TimeoutError(100), event: late, kind: 'call' });
  await expect
    .poll(() => {
      return messages.length;
    })
    .toBe(4);
  expect(messages[3]).toMatchObject({ records: [{ error: { name: 'TimeoutError' } }] });

  opened.postMessage({ type: 'read-expositions' });
  opened.postMessage({ type: 'read-participants' });
  await expect
    .poll(() => {
      return messages.length;
    })
    .toBe(6);
  expect(messages.slice(4)).toEqual([
    { inspections: [], type: 'participants' },
    { expositions: [{ source: 1, text: 'its families' }], type: 'expositions' },
  ]);

  opened.disconnect();
  await expect
    .poll(() => {
      return listeners.size;
    })
    .toBe(0);
  expect(failures).toEqual([]);
  await point[Symbol.asyncDispose]();
});

test("a panel's port waits past a request's own timeout for a server held in a debugger", async () => {
  const server = createWebSocketServer({
    credentials: debuggingCredentialsOf(TOKEN, PLATFORM_CLOCK),
  });
  const service = createServiceServer(DebuggingProcedures);
  const failures: string[] = [];

  service.on('exposition', (_, response) => {
    return response({ text: null });
  });
  // held for a second past the five a request waits by default
  service.on('pull', async (_, response) => {
    await setTimeout(6_000);

    return response({ dropped: 0, protocol: 1, records: [], sources: [], watch: 1 });
  });
  service.offer(server);
  await server.transport.start({ port: 0 });

  const opened = createServerPort(
    { port: server.transport.port, token: TOKEN },
    {
      onFailure: (reason) => {
        failures.push(reason);
      },
    }
  );
  const { messages } = listenTo(opened);

  opened.postMessage(GREETING);
  await expect
    .poll(
      () => {
        return messages.some(({ type }) => {
          return type === 'sources';
        });
      },
      { timeout: 12_000 }
    )
    .toBe(true);
  expect(failures).toEqual([]);
  opened.disconnect();
  await server[Symbol.asyncDispose]();
});

test("a panel's port asks a server held in a debugger for its metrics once, however often the panel does", async () => {
  const server = createWebSocketServer({
    credentials: debuggingCredentialsOf(TOKEN, PLATFORM_CLOCK),
  });
  const service = createServiceServer(DebuggingProcedures);
  const failures: string[] = [];
  const sources = [1, 2].map((id) => {
    return { id, name: 'greeter', side: 'server' };
  });
  let asked = 0;
  let goOn = (): void => {};
  const held = new Promise<void>((resolve) => {
    goOn = resolve;
  });

  service.on('exposition', async (_, response) => {
    asked += 1;
    await held;

    return response({ text: null });
  });
  service.on('pull', (_, response) => {
    return response({ dropped: 0, protocol: 1, records: [], sources, watch: 1 });
  });
  service.offer(server);
  await server.transport.start({ port: 0 });

  const opened = createServerPort(
    { port: server.transport.port, token: TOKEN },
    {
      onFailure: (reason) => {
        failures.push(reason);
      },
    }
  );
  const { messages } = listenTo(opened);
  const heard = (type: BackgroundMessage['type']): number => {
    return messages.filter((message) => {
      return message.type === type;
    }).length;
  };

  opened.postMessage(GREETING);
  await expect
    .poll(() => {
      return heard('sources');
    })
    .toBe(1);

  // a minute and more of the Metrics view, which asks each second
  for (let second = 0; second < 70; second += 1) {
    opened.postMessage({ type: 'read-expositions' });
  }

  await expect
    .poll(() => {
      return asked;
    })
    .toBe(1);
  goOn();
  await expect
    .poll(() => {
      return heard('expositions');
    })
    .toBe(1);
  expect(asked).toBe(2);
  expect(failures).toEqual([]);

  // and again, once it answered
  opened.postMessage({ type: 'read-expositions' });
  await expect
    .poll(() => {
      return heard('expositions');
    })
    .toBe(2);
  opened.disconnect();
  await server[Symbol.asyncDispose]();
});

test("a panel's port says why a server refused it, then that it closed, once", async () => {
  const { listeners, point, port } = await startPoint();
  const failures: string[] = [];
  const opened = createServerPort(
    { port, token: 'a-token-that-was-guessed-by-a-tool' },
    {
      onFailure: (reason) => {
        failures.push(reason);
      },
    }
  );
  const told = listenTo(opened);

  opened.postMessage(GREETING);
  await expect
    .poll(() => {
      return told.closes;
    })
    .toBe(1);
  expect(failures).toHaveLength(1);
  expect(failures[0]).not.toContain('a-token-that-was-guessed');
  expect(told.messages).toEqual([]);
  expect(listeners.size).toBe(0);
  await point[Symbol.asyncDispose]();
});

test("a panel's port says a server gone, and one that is not there", async () => {
  const { point, port } = await startPoint();
  const failures: string[] = [];
  const openTo = () => {
    const opened = createServerPort(
      { port, token: TOKEN },
      {
        onFailure: (reason) => {
          failures.push(reason);
        },
      }
    );
    const told = listenTo(opened);

    opened.postMessage(GREETING);

    return told;
  };
  const first = openTo();

  await expect
    .poll(() => {
      return first.messages.length;
    })
    .toBe(2);
  await point[Symbol.asyncDispose]();
  await expect
    .poll(() => {
      return first.closes;
    })
    .toBe(1);

  const second = openTo();

  await expect
    .poll(() => {
      return second.closes;
    })
    .toBe(1);
  expect(failures).toHaveLength(2);
});
