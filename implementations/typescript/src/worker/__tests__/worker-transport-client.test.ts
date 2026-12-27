import { expect, test } from '@playwright/test';
import { createWorkerTransportServer } from '../worker-transport-server';
import { createTestClock, delaysOn, sendRefusalOf } from '../../transport/__tests__/fixtures';
import {
  CancelError,
  ConnectError,
  GenericError,
  ProgrammerError,
  ReadyStateError,
  TimeoutError,
} from '../../transport/errors';
import type { IClock } from '../../runtime/clock';
import { noop } from '../../runtime/noop';
import { ReadyState } from '../../transport/ready-state';
import type { ITransportMessage } from '../../transport/types';
import { dispose } from '../../transport/client-symbols';
import type { ITransportClientInternal } from '../../transport/client-types';
import {
  CONNECT_DEFAULTS,
  createWorkerTransportClient,
  type IWorkerChannelLike,
  type IWorkerErrorEventLike,
  type IWorkerLike,
  type IWorkerMessageEventLike,
  type IWorkerPortLike,
  WORKER_MESSAGES,
  type WorkerTransportClient,
} from '../worker-transport-client';
import {
  countsOf,
  type IPlayed,
  playCancelledAsItOpens,
  playCrossing,
  playFirstEnd,
  playReconnectDisposed,
  playReconnectionEnded,
  playReconnectTold,
  playUnarmedConnect,
  twoTurns,
} from '../../transport/__tests__/client-plays';

// helpers

/**
 * A server in a worker's scope — a port of a `MessageChannel` — and the worker as a page holds it,
 * whose `error` listeners the test fires by hand.
 */
const startWorker = async () => {
  const scope = new MessageChannel();
  const server = createWorkerTransportServer({ scope: scope.port1 });
  const errorListeners = new Set<(event: IWorkerErrorEventLike) => void>();
  const serverEvents: unknown[][] = [];
  const worker: IWorkerLike = {
    addEventListener: (_, listener) => {
      errorListeners.add(listener);
    },
    postMessage: (message, transfer) => {
      scope.port2.postMessage(message, transfer as Transferable[]);
    },
    removeEventListener: (_, listener) => {
      errorListeners.delete(listener);
    },
  };

  scope.port1.start();
  server.on('message', ({ credential, data }, connectionHandle) => {
    serverEvents.push([
      'message',
      [...new Uint8Array(data as ArrayBuffer)],
      credential,
      connectionHandle,
    ]);
  });
  server.on('close', (...params) => {
    serverEvents.push(['close', ...params]);
  });
  await server.start();

  return {
    errorListeners,
    server,
    serverEvents,
    worker,
    [Symbol.asyncDispose]: async () => {
      await server.stop();
      scope.port1.close();
      scope.port2.close();
    },
  };
};

/** A server in a worker and a client of it, on `clock`, for what every transport's client does. */
const startPlayed = async (clock?: IClock): Promise<IPlayed> => {
  const started = await startWorker();
  const client = createWorkerTransportClient({ clock, worker: started.worker });

  return {
    client,
    connect: (options) => {
      return client.connect(options);
    },
    counts: countsOf(started.server),
    pass: twoTurns,
    [Symbol.asyncDispose]: async () => {
      await client[Symbol.asyncDispose]();
      await started[Symbol.asyncDispose]();
    },
  };
};

/** Channels of the test's own, whose kept port fires what the test says at once. */
const createScriptedChannel = () => {
  const ports: (IWorkerPortLike & { closed: boolean; fire: (data: unknown) => void })[] = [];
  const posted: unknown[] = [];

  class ScriptedChannel implements IWorkerChannelLike {
    public readonly port1: IWorkerPortLike;
    public readonly port2: unknown = {};

    public constructor() {
      const listeners: ((event: IWorkerMessageEventLike) => void)[] = [];
      const port = {
        addEventListener: (_: 'message', listener: (event: IWorkerMessageEventLike) => void) => {
          listeners.push(listener);
        },
        close: () => {
          port.closed = true;
        },
        closed: false,
        fire: (data: unknown) => {
          for (const listener of listeners) {
            listener({ data, ports: [] });
          }
        },
        postMessage: (message: unknown) => {
          posted.push(message);
        },
        start: noop,
      };

      ports.push(port);
      this.port1 = port;
    }
  }

  return { ports, posted, ScriptedChannel };
};

/** What the client tells of its end, in order: each error by its class and words, each close. */
const recordEnds = (client: WorkerTransportClient) => {
  const told: unknown[][] = [];

  client.on('error', (error) => {
    told.push(['error', error instanceof GenericError, error.message]);
  });
  client.on('close', (...params) => {
    told.push(['close', ...params]);
  });

  return told;
};

/** The worker's `error`, as HTML fires it on a `Worker`, heard by each listener the client keeps. */
const fireError = (
  errorListeners: ReadonlySet<(event: IWorkerErrorEventLike) => void>,
  event: IWorkerErrorEventLike
) => {
  for (const listener of errorListeners) {
    listener(event);
  }
};

const nextEvent = (client: WorkerTransportClient, event: 'close' | 'message') => {
  return new Promise<unknown[]>((resolve) => {
    client.once(event, (...params) => {
      resolve(params);
    });
  });
};

// definition

test.describe('createWorkerTransportClient', () => {
  // spec 15.15
  test('connects through a channel of its own, carries bytes both ways, and disconnects, the server told', async () => {
    await using started = await startWorker();
    const { server, serverEvents, worker } = started;
    const client = createWorkerTransportClient({ worker });

    await client.connect({});

    const connectionHandle = 'type=WORKER;ip=local;ordinal=1';
    const hearing = nextEvent(client, 'message');

    // a worker carries no credential, either way
    await client.send({ credential: 'Bearer mF_9.B5f-4.1JqM', data: Uint8Array.of(1, 2) });
    await server.send(
      { credential: 'Bearer mF_9.B5f-4.1JqM', data: Uint8Array.of(3, 4) },
      connectionHandle
    );

    const [{ credential, data }] = (await hearing) as [ITransportMessage];

    expect([...new Uint8Array(data as ArrayBuffer), credential]).toEqual([3, 4, undefined]);
    expect(client.socket).not.toBeNull();

    const closed = nextEvent(client, 'close');

    await client.disconnect({ isClean: true });

    expect(await closed).toEqual([true, false]);
    expect(started.errorListeners.size).toBe(0);
    await expect
      .poll(() => {
        return serverEvents;
      })
      .toEqual([
        ['message', [1, 2], undefined, connectionHandle],
        ['close', true, connectionHandle],
      ]);
    expect([client.isClosed(), client.socket]).toEqual([true, null]);
    expect(CONNECT_DEFAULTS.timeout).toBe(10_000);
  });

  // spec 15.12.17
  test('a Web Worker transport paused directly holds what its port brings, and hands it in order once resumed', async () => {
    await using started = await startWorker();
    const { server, serverEvents, worker } = started;
    await using client = createWorkerTransportClient({ worker });
    const heard: number[] = [];
    const connectionHandle = 'type=WORKER;ip=local;ordinal=1';

    client.on('message', ({ data }) => {
      heard.push(...new Uint8Array(data as ArrayBuffer));
    });
    await client.connect({});

    // * a port hands each message as its own task, so no count pauses it: paused directly, each end
    client.pause();
    server.pause(connectionHandle);

    for (const byte of [1, 2, 3]) {
      await server.send({ data: Uint8Array.of(byte) }, connectionHandle);
      await client.send({ data: Uint8Array.of(10 + byte) });
    }

    await expect
      .poll(() => {
        return [client.socket !== null, heard.length, serverEvents.length];
      })
      .toEqual([true, 0, 0]);
    // what its ports brought had time to come, and was held
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });

    expect([heard, serverEvents]).toEqual([[], []]);

    client.resume();
    server.resume(connectionHandle);

    await expect
      .poll(() => {
        return [heard, serverEvents];
      })
      .toEqual([
        [1, 2, 3],
        [
          ['message', [11], undefined, connectionHandle],
          ['message', [12], undefined, connectionHandle],
          ['message', [13], undefined, connectionHandle],
        ],
      ]);
  });

  // decision 0047: options of which every member is optional are optional
  test('connects with no options', async () => {
    await using started = await startWorker();
    const client = createWorkerTransportClient({ worker: started.worker });

    await client.connect();

    expect([client.isOpen(), started.server.clients.length]).toEqual([true, 1]);

    await client.disconnect();
  });

  // spec 15.15
  test("refuses what a connect is given in 15.15's order, the first that fails", async () => {
    await using started = await startWorker();
    const signal = AbortSignal.abort();

    for (const [given, refusal] of [
      // its dispose before its timeout
      [{ signal, timeout: 0 }, 'the transport client is disposed'],
      // its timeout before its state: a worker's connect is given nothing to reach its server
      [
        { signal, timeout: 0 },
        "a connect's timeout is a number of milliseconds from 1 to 2147483647, or Infinity for never, not 0",
      ],
      // its state before its signal
      [{ signal }, 'the transport client is already open'],
    ] as const) {
      const client = createWorkerTransportClient({ worker: started.worker });

      await client.connect();

      if (refusal === 'the transport client is disposed') {
        await client[Symbol.asyncDispose]();
      }

      await expect(client.connect(given), refusal).rejects.toThrow(new ProgrammerError(refusal));
      await client[Symbol.asyncDispose]();
    }

    // * its signal, on a client that connected before: its state and its kept target as they were
    await using client = createWorkerTransportClient({ worker: started.worker });

    await client.connect();
    await client.disconnect();
    await expect(client.connect({ signal })).rejects.toBeInstanceOf(CancelError);
    expect(client.isClosed()).toBe(true);
    await client.reconnect({ delay: 1 });
    expect(client.isOpen()).toBe(true);
  });

  test('says it carries no credential beside an envelope, and is secure, never leaving the machine, before any connect', async () => {
    await using started = await startWorker();
    const client = createWorkerTransportClient({ worker: started.worker });

    expect([client.carries('Bearer mF_9.B5f-4.1JqM'), client.isSecure]).toEqual([false, true]);
  });

  test('closes as its server closes it, or as its worker errs, and connects again', async () => {
    await using started = await startWorker();
    const { errorListeners, server, worker } = started;
    const client = createWorkerTransportClient({ worker });

    await client.connect({});

    const closedByServer = nextEvent(client, 'close');

    await server.close('type=WORKER;ip=local;ordinal=1');

    expect(await closedByServer).toEqual([false, false]);
    expect(errorListeners.size).toBe(0);

    // again, then lost with its worker
    await client.reconnect();

    const told = recordEnds(client);

    fireError(errorListeners, {
      colno: 7,
      filename: 'worker.js',
      lineno: 3,
      message: 'Uncaught TypeError: answer is not a function',
    });

    expect(told).toEqual([
      [
        'error',
        true,
        'its worker erred: Uncaught TypeError: answer is not a function (at worker.js:3:7)',
      ],
      ['close', false, false],
    ]);
    expect([client.isClosed(), errorListeners.size]).toEqual([true, 0]);
    await expect
      .poll(() => {
        return [server.clients, started.serverEvents];
      })
      .toEqual([
        [],
        [
          ['close', true, 'type=WORKER;ip=local;ordinal=1'],
          ['close', false, 'type=WORKER;ip=local;ordinal=2'],
        ],
      ]);
  });

  test("tells its worker's error once, as the connection ends and before its close, in the words the error gives, or saying it gives none", async () => {
    await using started = await startWorker();
    const { errorListeners, worker } = started;
    const client = createWorkerTransportClient({ worker });
    const told = recordEnds(client);
    const events: IWorkerErrorEventLike[] = [
      { filename: 'worker.js', message: 'Uncaught RangeError: too deep' },
      { colno: 0, filename: 'worker.js', lineno: 12, message: 'Uncaught RangeError: too deep' },
      { colno: 5, lineno: 12, message: 'Uncaught RangeError: too deep' },
      { colno: 2, filename: 'worker.js', lineno: 1 },
      { colno: 0, filename: '', lineno: 0, message: '' },
      {},
    ];

    for (const event of events) {
      await client.connect({});

      // heard twice, told once: the first ends the connection
      fireError(errorListeners, event);
      fireError(errorListeners, event);
    }

    const erred = 'its worker erred';

    expect(told).toEqual([
      ['error', true, `${erred}: Uncaught RangeError: too deep (at worker.js)`],
      ['close', false, false],
      ['error', true, `${erred}: Uncaught RangeError: too deep (at worker.js:12)`],
      ['close', false, false],
      ['error', true, `${erred}: Uncaught RangeError: too deep`],
      ['close', false, false],
      ['error', true, `${erred}, saying nothing (at worker.js:1:2)`],
      ['close', false, false],
      ['error', true, `${erred}, saying nothing`],
      ['close', false, false],
      ['error', true, `${erred}, saying nothing`],
      ['close', false, false],
    ]);
  });

  test('tells its server its close as clean as its disconnect says', async () => {
    await using started = await startWorker();
    const { serverEvents, worker } = started;
    const client = createWorkerTransportClient({ worker });
    const told = recordEnds(client);

    await client.connect({});
    await client.disconnect();
    await client.connect({});
    await client.disconnect({ isClean: false });

    expect(told).toEqual([
      ['close', true, false],
      ['close', false, false],
    ]);
    await expect
      .poll(() => {
        return serverEvents;
      })
      .toEqual([
        ['close', true, 'type=WORKER;ip=local;ordinal=1'],
        ['close', false, 'type=WORKER;ip=local;ordinal=2'],
      ]);
  });

  // spec 15.15
  test('fails its connect at once as its worker errs before the connection opens, telling a server that takes the port later', async () => {
    // a clock that never moves: no timeout fails the connect
    const clock = createTestClock(Date.UTC(2026, 0, 1));
    const held: MessagePort[] = [];
    const errorListeners = new Set<(event: IWorkerErrorEventLike) => void>();
    const failing: IWorkerLike = {
      addEventListener: (_, listener) => {
        errorListeners.add(listener);
      },
      postMessage: (_, transfer) => {
        held.push(transfer[0] as MessagePort);
      },
      removeEventListener: (_, listener) => {
        errorListeners.delete(listener);
      },
    };
    const client = createWorkerTransportClient({ clock, worker: failing });
    const told = recordEnds(client);
    const connecting = client.connect({});

    // a script that failed to load: a bare `Event`, which says nothing
    fireError(errorListeners, {});

    await expect(connecting).rejects.toThrow(
      new ConnectError('its worker erred before the connection opened, saying nothing')
    );

    const loading = client.connect({});

    fireError(errorListeners, {
      colno: 1,
      filename: 'worker.js',
      lineno: 1,
      message: 'Uncaught SyntaxError: Unexpected token',
    });

    await expect(loading).rejects.toThrow(
      new ConnectError(
        'its worker erred before the connection opened: Uncaught SyntaxError: Unexpected token (at worker.js:1:1)'
      )
    );
    // no timer left, and nothing told but the rejections
    expect([client.isClosed(), errorListeners.size, delaysOn(clock), told]).toEqual([
      true,
      0,
      [],
      [],
    ]);

    const heard: unknown[] = [];
    const [late] = held;

    late?.addEventListener('message', ({ data }) => {
      heard.push(data);
    });
    late?.start();
    await expect
      .poll(() => {
        return heard;
      })
      .toEqual([WORKER_MESSAGES.CLOSE]);

    for (const port of held) {
      port.close();
    }
  });

  // spec 15.15
  test('gives up on a worker that never answers, telling a server that takes the port later', async () => {
    for (const ending of ['cancel', 'timeout', 'dispose']) {
      const held: MessagePort[] = [];
      const clock = createTestClock();
      const cancelling = new AbortController();
      const silent: IWorkerLike = {
        postMessage: (_, transfer) => {
          held.push(transfer[0] as MessagePort);
        },
      };
      await using client = createWorkerTransportClient({ clock, worker: silent });
      const told = recordEnds(client);
      const connecting = client.connect({ timeout: 100, signal: cancelling.signal });
      const outcome = connecting.catch((reason: unknown) => {
        return reason;
      });
      try {
        if (ending === 'cancel') {
          cancelling.abort();
        } else if (ending === 'timeout') {
          await clock.tickAsync(100);
        } else {
          (client as ITransportClientInternal<object, never>)[dispose]();
        }
        const failure = await outcome;
        expect(failure).toBeInstanceOf(
          ending === 'cancel' ? CancelError : ending === 'timeout' ? TimeoutError : ConnectError
        );
        if (ending === 'dispose') {
          expect(failure).toMatchObject({
            message: 'the transport client was disposed as it connected',
          });
        }
        expect(client.isClosed()).toBe(true);
        expect(delaysOn(clock)).toEqual([]);
        const heard: unknown[] = [];
        const [late] = held;
        late?.addEventListener('message', ({ data }) => {
          heard.push(data);
        });
        late?.start();
        await expect
          .poll(() => {
            return heard;
          })
          .toEqual([WORKER_MESSAGES.CLOSE]);
        // a server that takes the port after the attempt ended cannot reopen it
        late?.postMessage(WORKER_MESSAGES.OPEN);
        late?.postMessage(Uint8Array.of(1).buffer);
        await new Promise(setImmediate);
        expect(client.isClosed()).toBe(true);
        expect(told).toEqual([]);
      } finally {
        for (const port of held) {
          port.close();
        }
      }
    }
  });

  // spec 15.15
  test('a dispose between the open and the end of connect is not undone', async () => {
    for (const how of ['dispose', 'drop'] as const) {
      const { ports, posted, ScriptedChannel } = createScriptedChannel();
      const worker: IWorkerLike = { postMessage: noop };
      const client = createWorkerTransportClient({ MessageChannel: ScriptedChannel, worker });
      const told = recordEnds(client);
      const connecting = client.connect().catch((reason: unknown) => {
        return reason;
      });

      // its server's bead-open, then the dispose, in one task
      ports[0]?.fire(WORKER_MESSAGES.OPEN);

      if (how === 'dispose') {
        await client[Symbol.asyncDispose]();
      } else {
        (client as ITransportClientInternal<object, never>)[dispose]();
      }

      // * failed by the dispose's own words, its port let go, its server told bead-close
      expect(await connecting).toMatchObject({
        message: 'the transport client was disposed as it connected',
        name: 'ConnectError',
      });
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
      expect([how, client.isClosed(), client.socket]).toEqual([how, true, null]);
      expect([posted, ports[0]?.closed]).toEqual([[WORKER_MESSAGES.CLOSE], true]);
      expect(await sendRefusalOf(client)).toEqual([
        'DisconnectError',
        undefined,
        'the transport client is closed, not open',
      ]);
      expect(told).toEqual([]);
    }
  });

  test('hears nothing before its connection opens — no envelope, no close — over a worker with no error to hear', async () => {
    const scope = new MessageChannel();
    const worker: IWorkerLike = {
      postMessage: (message, transfer) => {
        scope.port2.postMessage(message, transfer as Transferable[]);
      },
    };
    const heard: unknown[] = [];

    // a scope that sends bytes, and a close, before it opens the connection: neither names it yet
    scope.port1.addEventListener('message', ({ ports: [port] }) => {
      port?.postMessage(Uint8Array.of(1).buffer);
      port?.postMessage(WORKER_MESSAGES.CLOSE);
      port?.postMessage(WORKER_MESSAGES.OPEN);
      port?.postMessage(Uint8Array.of(2).buffer);
    });
    scope.port1.start();

    const client = createWorkerTransportClient({ worker });

    client.on('message', ({ data }) => {
      heard.push([...new Uint8Array(data as ArrayBuffer)]);
    });
    client.on('close', () => {
      heard.push('close');
    });
    await client.connect({});

    // the port keeps its order: once the last bytes are heard, all before them were judged
    await expect
      .poll(() => {
        return [heard, client.isOpen()];
      })
      .toEqual([[[2]], true]);

    // dropped: its server is told, as a port does not tell its close
    (client as ITransportClientInternal<object, never>)[dispose]();
    scope.port1.close();
    scope.port2.close();
  });

  // debugging 9.7
  test('refuses a send by its ready state before the open and as a disconnection after it, in each state it holds', async () => {
    await using started = await startWorker();
    // * its worker as the page holds it, which holds what it is posted while the test says so
    const posts: (() => void)[] = [];
    const holding = { isHolding: false };
    const worker: IWorkerLike = {
      ...started.worker,
      postMessage: (message, transfer) => {
        if (holding.isHolding) {
          posts.push(() => {
            started.worker.postMessage(message, transfer);
          });
        } else {
          started.worker.postMessage(message, transfer);
        }
      },
    };
    await using client = createWorkerTransportClient({ worker });
    const refusals: Awaited<ReturnType<typeof sendRefusalOf>>[] = [];

    // never connected
    refusals.push(await sendRefusalOf(client));

    // connecting, its port held by its worker
    holding.isHolding = true;

    const connecting = client.connect();

    refusals.push(await sendRefusalOf(client));
    holding.isHolding = false;
    posts.shift()?.();
    await connecting;

    // open, the send going
    refusals.push(await sendRefusalOf(client));

    // closing left out: its disconnect is closing and closed within one turn; closed, a disconnect
    // refused by its state too
    await client.disconnect();
    refusals.push(await sendRefusalOf(client));
    await expect(client.disconnect()).rejects.toMatchObject({
      got: ReadyState.CLOSED,
      name: 'ReadyStateError',
    });

    // reconnecting, its port held by its worker, then ended by its signal
    const ending = new AbortController();

    holding.isHolding = true;

    const reconnecting = client.reconnect({ signal: ending.signal });

    refusals.push(await sendRefusalOf(client));
    ending.abort();
    await expect(reconnecting).rejects.toBeInstanceOf(CancelError);

    // closed by a connect that started and failed: cancelled, its port held
    const cancelling = new AbortController();
    const cancelled = client.connect({ signal: cancelling.signal });

    cancelling.abort();
    await expect(cancelled).rejects.toBeInstanceOf(CancelError);
    refusals.push(await sendRefusalOf(client));

    // closed by a dispose: before any connect, as a connect is under way, during a reconnection,
    // each read as the dispose settles, then once what it interrupted ended, with no close told
    for (const phase of ['never connected', 'connecting', 'reconnecting'] as const) {
      let isHolding = false;
      const disposed = createWorkerTransportClient({
        worker: {
          ...started.worker,
          postMessage: (message, transfer) => {
            if (!isHolding) {
              started.worker.postMessage(message, transfer);
            }
          },
        },
      });
      let interrupted: Promise<unknown> | undefined;

      if (phase === 'reconnecting') {
        await disposed.connect();
        isHolding = true;
        interrupted = disposed.reconnect().catch((reason: unknown) => {
          return reason;
        });
      } else if (phase === 'connecting') {
        isHolding = true;
        interrupted = disposed.connect().catch((reason: unknown) => {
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

    expect(refusals).toEqual([
      [
        'ReadyStateError',
        ReadyState.UNINITIALIZED,
        'the transport client is uninitialized, not open',
      ],
      ['ReadyStateError', ReadyState.CONNECTING, 'the transport client is connecting, not open'],
      'sent',
      ['DisconnectError', undefined, 'the transport client is closed, not open'],
      ['DisconnectError', undefined, 'the transport client is reconnecting, not open'],
      ['DisconnectError', undefined, 'the transport client is closed, not open'],
      ['DisconnectError', undefined, 'the transport client is closed, not open'],
      ['DisconnectError', undefined, 'the transport client is closed, not open'],
      ['DisconnectError', undefined, 'the transport client is closed, not open'],
    ]);
  });

  test('refuses to send or disconnect before it opens, and to send what is no bytes', async () => {
    await using started = await startWorker();
    const client = createWorkerTransportClient({ worker: started.worker });

    await expect(client.send({ data: Uint8Array.of(1) })).rejects.toBeInstanceOf(ReadyStateError);
    await expect(client.disconnect()).rejects.toBeInstanceOf(ReadyStateError);

    await client.connect({});

    await expect(client.send({ data: 'text' })).rejects.toThrow(
      new ProgrammerError('a worker connection carries envelopes, as bytes')
    );

    // dropped while open: the server hears its close all the same
    (client as ITransportClientInternal<object, never>)[dispose]();

    await expect
      .poll(() => {
        return started.serverEvents;
      })
      .toEqual([['close', true, 'type=WORKER;ip=local;ordinal=1']]);
  });
});

test('says whether it is open, through its connect, its reconnection and its close', async () => {
  await using started = await startWorker();
  await using client = createWorkerTransportClient({ worker: started.worker });
  const reconnecting: boolean[] = [];
  client.on('reconnect', () => {
    reconnecting.push(client.isOpen());
  });

  expect(client.isOpen()).toBe(false);
  await client.connect({});
  expect(client.isOpen()).toBe(true);
  await client.reconnect();
  expect(client.isOpen()).toBe(true);
  expect(reconnecting).toEqual([false]);
  await client.disconnect();
  expect(client.isOpen()).toBe(false);
});

// spec 15.15
test('tells reconnect once its client is reconnecting: a send, a disconnect, a connect and a second reconnect its listener asks are refused, and no close is told', async () => {
  await playReconnectTold(startPlayed);
});

test('a dispose made by a listener of reconnect leaves its client closed, the reconnection cancelled', async () => {
  await playReconnectDisposed(startPlayed);
});

test('closes what the last attempt of a reconnection opened as it was ended, and nothing its client opened since', async () => {
  await playReconnectionEnded(startPlayed);
});

test('fails a connect whose timeout its clock cannot arm, its client closed, its server never reached', async () => {
  await playUnarmedConnect((clock) => {
    const counts = { drawn: 0, ended: 0 };
    const client = createWorkerTransportClient({
      clock,
      worker: {
        postMessage: () => {
          counts.drawn += 1;
        },
      },
    });

    return Promise.resolve({
      client,
      connect: (options) => {
        return client.connect(options);
      },
      counts,
      pass: twoTurns,
      [Symbol.asyncDispose]: () => {
        return client[Symbol.asyncDispose]();
      },
    });
  });
});

test('fails a connect by the first of its ends to come, cancelled, disposed or timed out', async () => {
  await playFirstEnd(startPlayed);
});

const crossing = () => {
  const { ports, posted, ScriptedChannel } = createScriptedChannel();
  const client = createWorkerTransportClient({
    MessageChannel: ScriptedChannel,
    worker: { postMessage: noop },
  });

  return Promise.resolve({
    answer: () => {
      ports[0]?.fire(WORKER_MESSAGES.OPEN);
    },
    clean: [WORKER_MESSAGES.CLOSE],
    client,
    connect: (signal?: AbortSignal) => {
      return client.connect({ signal });
    },
    heard: () => {
      return posted;
    },
  });
};

test('a dispose as its connect opens leaves no connection open behind it', async () => {
  await playCrossing(crossing);
});

test('fails a connect cancelled as it opens, its client closed, and never opens past its cancel', async () => {
  await playCancelledAsItOpens(crossing);
});
