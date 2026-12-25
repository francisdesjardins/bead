import { expect, test } from '@playwright/test';
import { outcomeOf } from '../../../router/shared/__tests__/acting';
import { createRouterClient } from '../../../router/client/router-client';
import { PAYLOAD_CODECS } from '../../../router/shared/payloads';
import { createServiceManager } from '../../../router/shared/service-manager';
import type { IProcedure, IProcedureAddress } from '../../../router/shared/types';
import { createServer } from '../../../server/server';
import { createMemoryTransportClient } from '../../client/memory-transport-client';
import { createWorkerTransportClient } from '../../client/worker-transport-client';
import { type IClock, PLATFORM_CLOCK } from '../../shared/clock';
import { createEmitter } from '../../shared/emitter';
import { ProgrammerError } from '../../shared/errors';
import { gaugesOf } from '../../shared/gauges';
import { createTestClock } from '../../shared/__tests__/fixtures';
import type { ITransportMessage } from '../../shared/types';
import { joinTransports } from '../joined-transport-server';
import { createMemoryTransportServer } from '../memory-transport-server';
import type {
  IJoinableTransportServer,
  TransportServerConnectionHandle,
  TransportServerEventMap,
} from '../types';
import { createWorkerTransportServer } from '../worker-transport-server';

// constants

const echo: IProcedure = {
  procedureId: 1,
  procedureName: 'echo',
  serviceId: 2,
  serviceRevision: 1,
};

// helpers

/** A turn of the event loop, past what each end handed on in a later one. */
const turn = (): Promise<void> => {
  return new Promise(setImmediate);
};

/**
 * A transport server of `type` the test drives: it tells what the test emits, says of each
 * connection what `flags` say, takes the procedures `takes` says when given, and records what it was
 * asked to send, close and stop. It runs on the clock it is given, the platform's by default.
 */
const createFake = (
  type: string,
  {
    anomalies = [],
    clock = PLATFORM_CLOCK,
    counts = {},
    ceilings = {},
    flags,
    stopping = Promise.resolve(),
    takes,
  }: {
    anomalies?: string[];
    ceilings?: Record<string, number>;
    clock?: IClock | undefined;
    counts?: Record<string, number>;
    flags: { carriesCredential?: boolean; isSecure?: boolean; isTwoWay?: boolean };
    stopping?: Promise<void>;
    takes?: (address: IProcedureAddress) => boolean;
  }
) => {
  const emitter = createEmitter<TransportServerEventMap>();
  const asked: unknown[][] = [];
  const handles = new Set<TransportServerConnectionHandle>();
  const transport: IJoinableTransportServer = {
    clock,
    type,

    ...(flags.carriesCredential === undefined
      ? {}
      : {
          carriesCredential: (connectionHandle: TransportServerConnectionHandle) => {
            asked.push(['carriesCredential', connectionHandle]);

            return flags.carriesCredential === true;
          },
        }),
    ...(flags.isSecure === undefined
      ? {}
      : {
          isSecure: (connectionHandle: TransportServerConnectionHandle) => {
            asked.push(['isSecure', connectionHandle]);

            return flags.isSecure === true;
          },
        }),
    ...(flags.isTwoWay === undefined
      ? {}
      : {
          isTwoWay: (connectionHandle: TransportServerConnectionHandle) => {
            asked.push(['isTwoWay', connectionHandle]);

            return flags.isTwoWay === true;
          },
        }),
    ...(takes === undefined
      ? {}
      : {
          takesProcedure: (
            connectionHandle: TransportServerConnectionHandle,
            address: IProcedureAddress
          ) => {
            asked.push(['takesProcedure', connectionHandle]);

            return takes(address);
          },
        }),
    close: (connectionHandle) => {
      asked.push(['close', connectionHandle]);

      return Promise.resolve(true);
    },
    gauges: () => {
      return gaugesOf({ anomalies, ceilings, connectionHandles: handles, counts });
    },
    // oxlint-disable-next-line typescript/unbound-method -- `createEmitter` returns arrow functions, which have no `this` to lose
    off: emitter.off,
    // oxlint-disable-next-line typescript/unbound-method -- as above
    on: emitter.on,
    pause: (connectionHandle) => {
      asked.push(['pause', connectionHandle]);
    },
    resume: (connectionHandle) => {
      asked.push(['resume', connectionHandle]);
    },
    send: (message: ITransportMessage, connectionHandle) => {
      asked.push(['send', [...new Uint8Array(message.data as ArrayBuffer)], connectionHandle]);

      return Promise.resolve();
    },
    stop: () => {
      asked.push(['stop']);

      return stopping;
    },
  };

  return { asked, emitter, handles, transport };
};

/**
 * A worker transport server on a scope of its own — a port of a `MessageChannel` — and the worker a
 * page would post its connects to.
 */
const createWorker = (clock?: ReturnType<typeof createTestClock>) => {
  const scope = new MessageChannel();
  const server = createWorkerTransportServer({ clock, scope: scope.port1 });

  scope.port1.start();

  return {
    server,
    worker: {
      postMessage: (message: unknown, transfer: readonly unknown[]) => {
        scope.port2.postMessage(message, transfer as Transferable[]);
      },
    },
    [Symbol.dispose]: () => {
      scope.port1.close();
      scope.port2.close();
    },
  };
};

// definition

test('reads each type once in order then each clock once and lets a read throw', () => {
  for (const failure of [undefined, 'type', 'clock']) {
    const reads: string[] = [];
    const reason = new Error(`${failure ?? 'no'} read`);
    const transports = ['first', 'second'].map((name) => {
      const { transport } = createFake(name, { flags: {} });

      Object.defineProperties(transport, {
        type: {
          get: () => {
            reads.push(`${name} type`);
            if (name === 'second' && failure === 'type') {
              throw reason;
            }

            return name;
          },
        },
        clock: {
          get: () => {
            reads.push(`${name} clock`);
            if (name === 'second' && failure === 'clock') {
              throw reason;
            }

            return PLATFORM_CLOCK;
          },
        },
      });

      return transport;
    });
    let thrown: unknown;

    try {
      joinTransports(transports);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBe(failure === undefined ? undefined : reason);
    expect(reads).toEqual([
      'first type',
      'second type',
      ...(failure === 'type' ? [] : ['first clock', 'second clock']),
    ]);
  }
});

test.describe('joinTransports', () => {
  // spec 9.11, 15.14
  test('a joined transport answers whether a connection takes a procedure by the transport that drew its handle', () => {
    const webSocket = createFake('WS', {
      flags: {},
      takes: ({ procedureId }) => {
        return procedureId === 1;
      },
    });
    const http = createFake('HTTP', { flags: {} });
    const joined = joinTransports([webSocket.transport, http.transport]);
    const byWebSocket = 'type=WS;ip=127.0.0.1;port=50001;ordinal=1';
    const byHTTP = 'type=HTTP;ip=127.0.0.1;ordinal=1';

    expect([
      joined.takesProcedure?.(byWebSocket, { procedureId: 1, serviceId: 2 }),
      joined.takesProcedure?.(byWebSocket, { procedureId: 2, serviceId: 2 }),
      // * a transport that names none takes every procedure; a handle none drew, none
      joined.takesProcedure?.(byHTTP, { procedureId: 2, serviceId: 2 }),
      joined.takesProcedure?.('type=BROKER;participant=peer;ordinal=1', {
        procedureId: 1,
        serviceId: 2,
      }),
    ]).toEqual([true, false, true, false]);
    expect(webSocket.asked).toEqual([
      ['takesProcedure', byWebSocket],
      ['takesProcedure', byWebSocket],
    ]);
    expect(http.asked).toEqual([]);
  });

  test('a joined transport asks of procedures only when one of its transports names them', () => {
    const naming = createMemoryTransportServer({ procedures: [] });
    const none = joinTransports([
      createMemoryTransportServer(),
      createFake('HTTP', { flags: {} }).transport,
    ]);
    const some = joinTransports([naming, createFake('HTTP', { flags: {} }).transport]);

    expect(none.takesProcedure).toBeUndefined();
    expect(
      some.takesProcedure?.('type=MEMORY;ip=127.0.0.1;port=1;ordinal=1', {
        procedureId: 1,
        serviceId: 2,
      })
    ).toBe(false);
  });

  // spec 15.14
  test("hands on each transport's events with the handle it drew", async () => {
    using worker = createWorker();
    const memory = createMemoryTransportServer();
    const http = createFake('HTTP', { flags: {} });
    const joined = joinTransports([memory, worker.server, http.transport]);
    await using byMemory = createMemoryTransportClient();
    await using byWorker = createWorkerTransportClient({ worker: worker.worker });
    const heard: unknown[][] = [];
    const thrown = new Error('a listener that throws');

    for (const event of ['close', 'connection', 'listen', 'message', 'refusal'] as const) {
      joined.on(event, (...params: TransportServerEventMap[typeof event]) => {
        heard.push([
          event,
          ...params.map((param) => {
            if (param instanceof ArrayBuffer) {
              return [...new Uint8Array(param)];
            }

            return typeof param === 'object' && 'data' in param
              ? [...new Uint8Array(param.data as ArrayBuffer)]
              : param;
          }),
        ]);
      });
    }

    // * what a listener throws is reported with its connection, and the next is told all the same
    joined.on('connection', (...[, connectionHandle]) => {
      throw new Error(`a listener of ${connectionHandle} throws`);
    });
    joined.on('connection', (...[, connectionHandle]) => {
      heard.push(['after', connectionHandle]);
    });
    joined.once('message', () => {
      throw thrown;
    });
    joined.on('error', (error, connectionHandle) => {
      heard.push(['error', error.message, connectionHandle]);
    });

    await memory.start();
    await worker.server.start();
    await byMemory.connect({ server: memory });
    await byWorker.connect({});
    await byMemory.send({ data: new Uint8Array([1]) });
    await byWorker.send({ data: new Uint8Array([2]) });
    // a port delivers in a task of its own
    await expect
      .poll(() => {
        return heard.length;
      })
      .toBe(9);
    http.emitter.emit('listen', true, 'type=HTTP;ip=127.0.0.1;ordinal=1');
    http.emitter.emit('refusal', {
      address: '127.0.0.1',
      authority: undefined,
      origin: undefined,
      port: 50_000,
      reason: 'busy',
      status: 503,
    });
    // and what a transport reports of its own
    http.emitter.emit('error', new Error('a socket broke'), 'type=HTTP;ip=127.0.0.1;ordinal=1');
    await byMemory.disconnect();
    await byWorker.disconnect();
    await expect
      .poll(() => {
        return heard.length;
      })
      .toBe(14);

    const memoryHandle = 'type=MEMORY;ip=local;ordinal=1';
    const workerHandle = 'type=WORKER;ip=local;ordinal=1';

    expect(
      heard.map((entry) => {
        // a connection's socket and request, one record, are its transport's own
        return entry[0] === 'connection' ? [entry[0], entry[2]] : entry;
      })
    ).toEqual([
      ['connection', memoryHandle],
      ['error', `a listener of ${memoryHandle} throws`, memoryHandle],
      ['after', memoryHandle],
      ['connection', workerHandle],
      ['error', `a listener of ${workerHandle} throws`, workerHandle],
      ['after', workerHandle],
      ['message', [1], memoryHandle],
      ['error', 'a listener that throws', memoryHandle],
      ['message', [2], workerHandle],
      ['listen', true, 'type=HTTP;ip=127.0.0.1;ordinal=1'],
      [
        'refusal',
        {
          address: '127.0.0.1',
          authority: undefined,
          origin: undefined,
          port: 50_000,
          reason: 'busy',
          status: 503,
        },
      ],
      ['error', 'a socket broke', 'type=HTTP;ip=127.0.0.1;ordinal=1'],
      ['close', true, memoryHandle],
      ['close', true, workerHandle],
    ]);

    await joined.stop();
  });

  // spec 15.14
  test("asks each connection's flags of the transport that drew it, and sends and closes through it", async () => {
    const webSocket = createFake('WS', {
      flags: { carriesCredential: true, isSecure: false, isTwoWay: true },
    });
    const http = createFake('HTTP', {
      flags: { carriesCredential: false, isSecure: true, isTwoWay: false },
    });
    // a transport that says nothing of a flag: none carried, none secure, two-way
    const silent = createFake('WORKER', { flags: {} });
    const memory = createMemoryTransportServer();
    const joined = joinTransports([webSocket.transport, http.transport, silent.transport, memory]);
    await using client = createMemoryTransportClient();
    const heard: unknown[] = [];
    const toWebSocket = 'type=WS;ip=127.0.0.1;port=50000;ordinal=1';
    const toHTTP = 'type=HTTP;ip=127.0.0.1;ordinal=1';
    const toWorker = 'type=WORKER;ip=local;ordinal=1';
    const toMemory = 'type=MEMORY;ip=local;ordinal=1';
    // a handle no transport joined draws, and one no handle's form holds
    const unknown = 'type=OTHER;ip=local;ordinal=1' as TransportServerConnectionHandle;
    const formless = 'nothing' as TransportServerConnectionHandle;

    client.on('message', ({ data }) => {
      heard.push([...new Uint8Array(data as ArrayBuffer)]);
    });
    await memory.start();
    await client.connect({ server: memory });

    const flagsOf = (connectionHandle: TransportServerConnectionHandle) => {
      return [
        joined.carriesCredential(connectionHandle),
        joined.isSecure(connectionHandle),
        joined.isTwoWay(connectionHandle),
      ];
    };

    expect(
      [toWebSocket, toHTTP, toWorker, toMemory, unknown, formless].map((connectionHandle) => {
        return flagsOf(connectionHandle as TransportServerConnectionHandle);
      })
    ).toEqual([
      [true, false, true],
      [false, true, false],
      [false, false, true],
      [false, true, true],
      [false, false, false],
      [false, false, false],
    ]);

    await joined.send({ data: new Uint8Array([1]) }, toWebSocket);
    await joined.send({ data: new Uint8Array([2]) }, toHTTP);
    await joined.send({ data: new Uint8Array([3]) }, toMemory);
    await joined.send({ data: new Uint8Array([4]) }, unknown);
    await turn();

    expect([
      await joined.close(toHTTP),
      await joined.close(unknown),
      await joined.close(toMemory),
    ]).toEqual([true, false, true]);
    await turn();

    expect(webSocket.asked).toEqual([
      ['carriesCredential', toWebSocket],
      ['isSecure', toWebSocket],
      ['isTwoWay', toWebSocket],
      ['send', [1], toWebSocket],
    ]);
    expect(http.asked).toEqual([
      ['carriesCredential', toHTTP],
      ['isSecure', toHTTP],
      ['isTwoWay', toHTTP],
      ['send', [2], toHTTP],
      ['close', toHTTP],
    ]);
    expect(silent.asked).toEqual([]);
    expect([heard, memory.clients, client.isClosed()]).toEqual([[[3]], [], true]);
  });

  // spec 15.14
  test('refuses to join two transports of one type', () => {
    const clock = createTestClock();

    expect(() => {
      return joinTransports([createMemoryTransportServer(), createMemoryTransportServer()]);
    }).toThrow(
      new ProgrammerError(
        'a join takes one transport of each type: two are MEMORY, whose handles might be one'
      )
    );
    expect(() => {
      return joinTransports([]);
    }).toThrow(new ProgrammerError('a join takes one transport at least'));
    expect(() => {
      return joinTransports([
        createMemoryTransportServer({ clock }),
        createWorkerTransportServer({
          clock: createTestClock(),
          scope: new MessageChannel().port1,
        }),
      ]);
    }).toThrow(new ProgrammerError("a join's transports run on one clock"));

    // one clock is the join's
    const joined = joinTransports([
      createMemoryTransportServer({ clock }),
      createFake('WS', { clock, flags: {} }).transport,
    ]);

    expect(joined.clock).toBe(clock);

    // * a join names no type of its own, so no join takes it, past the types
    expect('type' in joined).toBe(false);
    expect(() => {
      return joinTransports([joined as never, createFake('HTTP', { flags: {} }).transport]);
    }).toThrow(
      new ProgrammerError(
        'a join takes transports that name the type of their handles, never a join'
      )
    );
  });

  // spec 15.14
  test('refuses a join for the first of its rules any transport breaks, in the order the rules are stated', () => {
    const first = createTestClock();
    const second = createTestClock();
    const a = createFake('A', { clock: first, flags: {} }).transport;
    const b = createFake('B', { clock: second, flags: {} }).transport;
    const join = joinTransports([createFake('C', { clock: first, flags: {} }).transport]);
    const refusalOf = (transports: readonly IJoinableTransportServer[]): string => {
      try {
        joinTransports(transports);
      } catch (error) {
        expect(error).toBeInstanceOf(ProgrammerError);

        return (error as Error).message;
      }

      throw new Error('the join was not refused');
    };

    // * each rule is judged over every transport before the next: a later rule's refusal means
    // every earlier one holds
    expect([
      refusalOf([a, b, a]),
      refusalOf([a, a, join as never]),
      refusalOf([a, b, join as never]),
      refusalOf([a, createFake('A', { clock: second, flags: {} }).transport]),
      refusalOf([a, b, b, a]),
      refusalOf([]),
    ]).toEqual([
      'a join takes one transport of each type: two are A, whose handles might be one',
      'a join takes transports that name the type of their handles, never a join',
      'a join takes transports that name the type of their handles, never a join',
      'a join takes one transport of each type: two are A, whose handles might be one',
      'a join takes one transport of each type: two are B, whose handles might be one',
      'a join takes one transport at least',
    ]);
  });

  // spec 15.14
  test('refuses a join of what is no transport, in its own words, as only a caller past the types gives it', () => {
    const memory = createMemoryTransportServer();
    const join = joinTransports([createFake('C', { flags: {} }).transport]);
    const given = (elements: readonly unknown[]): IJoinableTransportServer[] => {
      return elements as IJoinableTransportServer[];
    };

    // ! a hole is the `undefined` it reads as, never a join of none
    // oxlint-disable-next-line no-sparse-arrays -- the hole is what this case gives
    const holed = given([, memory]);

    expect(() => {
      return joinTransports(holed);
    }).toThrow(new ProgrammerError('a join takes transports, not undefined'));
    expect(() => {
      return joinTransports(given([undefined, memory]));
    }).toThrow(new ProgrammerError('a join takes transports, not undefined'));
    expect(() => {
      return joinTransports(given([memory, null]));
    }).toThrow(new ProgrammerError('a join takes transports, not null'));
    expect(() => {
      return joinTransports(given([memory, 'MEMORY']));
    }).toThrow(new ProgrammerError('a join takes transports, not MEMORY'));

    // before a join among them, and before two of one type
    expect(() => {
      return joinTransports(given([join, memory, memory, 5]));
    }).toThrow(new ProgrammerError('a join takes transports, not 5'));

    // a list that is no array is none given
    expect(() => {
      return joinTransports(undefined as never);
    }).toThrow(new ProgrammerError('a join takes one transport at least'));
  });

  // spec 15.14
  test('refuses a join of a transport that names no clock, as only a caller past the types gives it', () => {
    const clock = createTestClock();
    const unclocked = (type: string): IJoinableTransportServer => {
      return { ...createFake(type, { flags: {} }).transport, clock: undefined as never };
    };

    // * none is no clock, so two that name none are not one clock
    expect(() => {
      return joinTransports([unclocked('A'), unclocked('B')]);
    }).toThrow(
      new ProgrammerError('a join runs on the clock of its transport A, which names none')
    );
    expect(() => {
      return joinTransports([createFake('A', { clock, flags: {} }).transport, unclocked('B')]);
    }).toThrow(
      new ProgrammerError('a join runs on the clock of its transport B, which names none')
    );

    // the first transport that breaks the rule is named: another clock before none
    expect(() => {
      return joinTransports([
        createFake('A', { clock, flags: {} }).transport,
        createFake('B', { clock: createTestClock(), flags: {} }).transport,
        unclocked('C'),
      ]);
    }).toThrow(new ProgrammerError("a join's transports run on one clock"));

    // two of one type before a clock of none
    expect(() => {
      return joinTransports([unclocked('A'), unclocked('A')]);
    }).toThrow(
      new ProgrammerError(
        'a join takes one transport of each type: two are A, whose handles might be one'
      )
    );
  });

  test('keeps the clock its first transport named as it was joined', async () => {
    const clock = createTestClock();
    const other = createTestClock();
    let reads = 0;
    const first: IJoinableTransportServer = {
      ...createFake('WS', { flags: {} }).transport,
      get clock() {
        reads++;

        return reads === 1 ? clock : other;
      },
    };
    const second = createFake('HTTP', { clock, flags: {} }).transport;
    await using joined = joinTransports([first, second]);

    expect(reads).toBe(1);
    expect(joined.clock).toBe(clock);
    expect(joined.clock).toBe(clock);
    expect(reads).toBe(1);
    expect(first.clock).toBe(other);
    expect(reads).toBe(2);
  });

  // spec 15.14
  test("joins two transports given no clock, on the platform's", async () => {
    using worker = createWorker();
    await using joined = joinTransports([createMemoryTransportServer(), worker.server]);

    expect(joined.clock).toBe(PLATFORM_CLOCK);

    // * a server built over the join runs on it, refusing nothing
    await using server = createServer({ transport: joined });

    expect(server.router.clock).toBe(PLATFORM_CLOCK);
  });

  // spec 15.14
  test('stops every transport it joined, and sums their gauges', async () => {
    using worker = createWorker();
    const memory = createMemoryTransportServer();
    const http = createFake('HTTP', {
      anomalies: ['a socket held twice'],
      ceilings: { connections: 64, exchanges: 128 },
      counts: { connections: 0, exchanges: 2 },
      flags: {},
    });
    // what counts nothing: its connections as its events told them
    const { gauges: _, ...uncounted } = createFake('WS', { flags: {} }).transport;
    const uncountedEmitter = createEmitter<TransportServerEventMap>();
    const counting = {
      ...uncounted,
      // oxlint-disable-next-line typescript/unbound-method -- `createEmitter` returns arrow functions, which have no `this` to lose
      off: uncountedEmitter.off,
      // oxlint-disable-next-line typescript/unbound-method -- as above
      on: uncountedEmitter.on,
    };
    const joined = joinTransports([memory, worker.server, http.transport, counting]);
    await using first = createMemoryTransportClient();
    await using second = createMemoryTransportClient();
    await using third = createWorkerTransportClient({ worker: worker.worker });
    const webSocketHandle = 'type=WS;ip=127.0.0.1;port=50000;ordinal=1';

    await memory.start();
    await worker.server.start();
    await first.connect({ server: memory });
    await second.connect({ server: memory });
    await third.connect({});
    uncountedEmitter.emit('connection', { request: {}, socket: {} }, webSocketHandle);

    const gauges = joined.gauges();

    expect([
      gauges.counts,
      gauges.ceilings,
      [...gauges.connectionHandles].toSorted(),
      gauges.anomalies,
    ]).toEqual([
      { connections: 4, exchanges: 2 },
      { connections: 64, exchanges: 128 },
      [
        'type=MEMORY;ip=local;ordinal=1',
        'type=MEMORY;ip=local;ordinal=2',
        'type=WORKER;ip=local;ordinal=1',
        webSocketHandle,
      ],
      ['a socket held twice'],
    ]);

    uncountedEmitter.emit('close', false, webSocketHandle);

    expect(joined.gauges().counts).toEqual({ connections: 3, exchanges: 2 });

    await joined.stop();
    await turn();

    expect([memory.isClosed(), worker.server.isClosed(), http.asked]).toEqual([
      true,
      true,
      [['stop']],
    ]);
    expect([first.isClosed(), second.isClosed(), third.isClosed()]).toEqual([true, true, true]);
    expect(joined.gauges().counts).toEqual({ connections: 0, exchanges: 2 });

    // one that fails to stop fails the join's, once every other settled
    const failing = Promise.withResolvers<void>();
    const late = Promise.withResolvers<void>();
    const failingFake = createFake('HTTP', { flags: {}, stopping: failing.promise });
    const lateFake = createFake('WS', { flags: {}, stopping: late.promise });
    let settled: unknown = 'pending';

    joinTransports([failingFake.transport, lateFake.transport])
      .stop()
      .then(
        () => {
          settled = 'stopped';
        },
        (reason: unknown) => {
          settled = reason;
        }
      );
    failing.reject(new Error('a stop that fails'));
    await turn();

    expect([settled, failingFake.asked, lateFake.asked]).toEqual([
      'pending',
      [['stop']],
      [['stop']],
    ]);

    late.resolve();
    await turn();

    expect(settled).toEqual(new Error('a stop that fails'));
  });

  test('asks every transport it joined though one throws as it is asked, its stop and its dispose failing with it', async () => {
    for (const how of ['stop', 'dispose'] as const) {
      const memory = createMemoryTransportServer();
      const asking = (): never => {
        throw new Error('asked');
      };
      const joined = joinTransports([
        {
          ...createFake('HTTP', { flags: {} }).transport,
          stop: asking,
          ...(how === 'dispose' ? { [Symbol.asyncDispose]: asking } : {}),
        },
        memory,
      ]);

      await memory.start();
      await expect(
        how === 'stop' ? joined.stop() : joined[Symbol.asyncDispose](),
        how
      ).rejects.toThrow('asked');
      expect(memory.isClosed(), how).toBe(true);
    }
  });

  // decision 0003
  test('refuses a start once disposed, its state kept, and disposes once, stopping it first', async () => {
    const memory = createMemoryTransportServer();
    // what cannot be disposed: stopped alone
    const http = createFake('HTTP', { flags: {} });
    const joined = joinTransports([memory, http.transport]);
    await using client = createMemoryTransportClient();

    await memory.start();
    await client.connect({ server: memory });

    // * two disposes: each transport it joined disposed once, stopped first, which both settle with
    await Promise.all([joined[Symbol.asyncDispose](), joined[Symbol.asyncDispose]()]);
    await turn();
    expect([memory.isClosed(), client.isClosed(), http.asked], 'each stopped, once').toEqual([
      true,
      true,
      [['stop']],
    ]);

    // * a start of a transport it joined, once disposed: its application's misuse, refused, its
    // state kept
    const refused = memory.start();

    await expect(refused, 'a misuse').rejects.toBeInstanceOf(ProgrammerError);
    await expect(refused, 'its words').rejects.toThrow('the transport server is disposed');
    expect(memory.isClosed(), 'its state kept').toBe(true);

    // * a later dispose settles with the first, nothing asked again
    await joined[Symbol.asyncDispose]();
    expect(http.asked, 'nothing asked again').toEqual([['stop']]);
  });

  // decision 0003
  test('asks once a transport that disposes of its join within its own dispose, every dispose settling', async () => {
    const http = createFake('HTTP', { flags: {} });
    let asked = 0;
    let within: Promise<void> | undefined;
    const joined = joinTransports([
      {
        ...createFake('WS', { flags: {} }).transport,
        [Symbol.asyncDispose]: () => {
          asked += 1;
          // ! once alone: with nothing kept, each dispose would make another until the stack ends
          within ??= asked === 1 ? joined[Symbol.asyncDispose]() : undefined;

          return Promise.resolve();
        },
      },
      http.transport,
    ]);
    const first = joined[Symbol.asyncDispose]();

    expect(await outcomeOf(first)).toBe('settled');
    expect(await outcomeOf(within)).toBe('settled');
    expect(within, 'the one promise').toBe(first);
    expect([asked, http.asked]).toEqual([1, [['stop']]]);
  });

  // decision 0003
  test('fails its dispose with what a transport it joined failed to stop with, once every other settled', async () => {
    const failingFake = createFake('HTTP', {
      flags: {},
      stopping: Promise.reject(new Error('a stop that fails')),
    });
    const otherFake = createFake('WS', { flags: {} });
    const joined = joinTransports([failingFake.transport, otherFake.transport]);

    await expect(joined[Symbol.asyncDispose]()).rejects.toThrow('a stop that fails');
    expect([failingFake.asked, otherFake.asked]).toEqual([[['stop']], [['stop']]]);
  });

  // spec 15.12.17, 15.14
  test('a joined transport pauses the connection on the transport that drew it', async () => {
    const webSocket = createFake('WS', { flags: {} });
    const http = createFake('HTTP', { flags: {} });
    const memory = createMemoryTransportServer();
    const joined = joinTransports([webSocket.transport, http.transport, memory]);
    await using client = createMemoryTransportClient();
    const heard: number[] = [];
    const toWebSocket = 'type=WS;ip=127.0.0.1;port=50000;ordinal=1';
    const toHTTP = 'type=HTTP;ip=127.0.0.1;ordinal=1';
    const toMemory = 'type=MEMORY;ip=local;ordinal=1';
    // a handle no transport joined draws
    const unknown = 'type=OTHER;ip=local;ordinal=1' as TransportServerConnectionHandle;

    joined.on('message', ({ data }) => {
      heard.push(...new Uint8Array(data as ArrayBuffer));
    });
    await memory.start();
    await client.connect({ server: memory });

    joined.pause(toWebSocket);
    joined.pause(toHTTP);
    joined.pause(toMemory);
    joined.pause(unknown);
    await client.send({ data: new Uint8Array([1]) });
    await client.send({ data: new Uint8Array([2]) });
    await turn();

    // * the memory transport holds what its client sent, paused through the join
    expect(heard).toEqual([]);

    joined.resume(toHTTP);
    joined.resume(toMemory);
    joined.resume(unknown);
    await turn();

    expect(heard).toEqual([1, 2]);
    expect(webSocket.asked).toEqual([['pause', toWebSocket]]);
    expect(http.asked).toEqual([
      ['pause', toHTTP],
      ['resume', toHTTP],
    ]);
  });

  // spec 15.14
  test('serves one service offered once to a client of each transport', async () => {
    const clock = createTestClock();
    using worker = createWorker(clock);
    const memory = createMemoryTransportServer({ clock });
    const joined = joinTransports([memory, worker.server]);
    await using server = createServer({ transport: joined });
    await using byMemory = createMemoryTransportClient({ clock });
    await using byWorker = createWorkerTransportClient({ clock, worker: worker.worker });
    using memoryRouter = createRouterClient(byMemory);
    using workerRouter = createRouterClient(byWorker);
    const callers: string[] = [];

    server.services.getRequestResolver(echo, { serializer: PAYLOAD_CODECS.text })(
      (request, response) => {
        callers.push(request.connectionHandle);

        return response(`${request.payload}, through ${request.connectionHandle.split(';')[0]}`);
      }
    );
    await memory.start();
    await worker.server.start();
    await byMemory.connect({ server: memory });
    await byWorker.connect({});

    const call = (router: typeof memoryRouter | typeof workerRouter, payload: string) => {
      return createServiceManager(router).getRequest(echo, { serializer: PAYLOAD_CODECS.text })(
        payload
      )();
    };

    expect(await Promise.all([call(memoryRouter, 'one'), call(workerRouter, 'two')])).toEqual([
      'one, through type=MEMORY',
      'two, through type=WORKER',
    ]);
    expect(callers.toSorted()).toEqual([
      'type=MEMORY;ip=local;ordinal=1',
      'type=WORKER;ip=local;ordinal=1',
    ]);
    expect([server.router.clock, server.health().status]).toEqual([clock, 'pass']);
    expect(server.transport).toBe(joined);

    // both transports' connections counted as one transport's, and none of the router's left out
    const { router, transport } = server.gauges();

    expect([transport.counts['connections'], router.orphans]).toEqual([2, 0]);
  });
});
