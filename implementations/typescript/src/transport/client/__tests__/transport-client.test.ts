import { expect, test } from '@playwright/test';
import * as entry from '../transport-client';
import {
  CancelError,
  ConnectError,
  createTransportClient,
  dispose,
  type ITransportClient,
  type ITransportClientAddressOptions,
  type ITransportClientInternal,
  type ITransportClientDefineOptions,
  ProgrammerError,
  ReconnectError,
  setReadyStateClosed,
  setReadyStateClosing,
  setReadyStateConnecting,
  setReadyStateOpen,
  setReadyStateReconnecting,
} from '../transport-client';
import * as clocks from '../../shared/clock';
import * as constants from '../../shared/constants';
import { createPromise } from '../../shared/create-promise';
import { createTestClock, delaysOn, type TestClock } from '../../shared/__tests__/fixtures';
import { noop } from '../../shared/noop';
import * as errors from '../../shared/errors';
import * as readyState from '../../shared/ready-state';

/** What a reconnection its signal ended rejects with, as both sides word it. */
const RECONNECTION_CANCELLED = Object.freeze({
  message: 'the reconnection was cancelled',
  name: 'CancelError',
});

/** The drop only an implementation reaches, as the base and the transport use it. */
const drop = (client: ITransportClient<object, never>): void => {
  (client as ITransportClientInternal<object, never>)[dispose]();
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

/**
 * A transport with no socket: it records its calls, fails `failures` times, and opens otherwise;
 * `assertConnect` and `lifetime`, when given, are its own. With `holdsClose`, its disconnect is a
 * clean close that waits on its server until `releaseClose`, then tells its `close`.
 */
const createStubClient = (options?: {
  assertConnect?: (options: ITransportClientAddressOptions) => void;
  clock?: TestClock;
  failures?: number;
  hang?: boolean;
  holdsClose?: boolean;
  lifetime?: AbortSignal;
}) => {
  const calls: string[] = [];
  const releases: (() => void)[] = [];
  let failuresLeft = options?.failures ?? 0;
  let failureCount = 0;
  let defineOptions: ITransportClientDefineOptions | undefined;

  const client = createTransportClient<object, ITransportClientAddressOptions>((client, given) => {
    defineOptions = given;
    return {
      clock: options?.clock,
      ...(options?.assertConnect === undefined ? {} : { assertConnect: options.assertConnect }),
      ...(options?.lifetime === undefined ? {} : { lifetime: options.lifetime }),

      connect: (connectOptions) => {
        calls.push(`connect:${String(connectOptions.port)}`);

        // a connect that only its signal ends, like one stuck in a handshake
        if (options?.hang === true) {
          return createPromise(
            () => {
              /* never opens */
            },
            { signal: connectOptions.signal }
          );
        }

        if (failuresLeft > 0) {
          failuresLeft -= 1;
          failureCount += 1;
          return Promise.reject(new ConnectError(`refused ${String(failureCount)}`));
        }

        setReadyStateOpen(client);
        return Promise.resolve();
      },
      disconnect: () => {
        calls.push('disconnect');

        if (options?.holdsClose === true) {
          return new Promise<void>((resolve) => {
            releases.push(() => {
              setReadyStateClosed(client);
              given.tell('close', [true, false]);
              resolve();
            });
          });
        }

        setReadyStateClosed(client);
        return Promise.resolve();
      },
      pause: noop,
      resume: noop,
      send: () => {
        calls.push('send');
        return Promise.resolve();
      },
      [dispose]: () => {
        calls.push('dispose');
      },
    };
  });

  return {
    calls,
    client,
    defineOptions: defineOptions as ITransportClientDefineOptions,
    releaseClose: () => {
      for (const release of releases.splice(0)) {
        release();
      }
    },
  };
};

const target = { host: 'h', port: 1 };

test("calls each listener though one throws, reporting a client's throw with no connection", async () => {
  const { client, defineOptions } = createStubClient();
  const thrown = new Error('a listener that throws');
  const told: unknown[][] = [];
  const reported: unknown[][] = [];

  await client.connect(target);
  client.on('close', () => {
    throw thrown;
  });
  client.on('close', (clean, quick) => {
    told.push(['closed', clean, quick]);
  });
  client.on('reconnect', () => {
    throw thrown;
  });
  client.on('reconnect', () => {
    told.push(['reconnect']);
  });
  client.on('error', (...args) => {
    reported.push(args);
  });

  expect(defineOptions.tell('close', [true, false])).toBe(true);
  await client.reconnect();
  expect(told).toEqual([['closed', true, false], ['reconnect']]);
  expect(reported).toEqual([[thrown], [thrown]]);
  expect(reported[0]?.[0]).toBe(thrown);
  expect(reported[1]?.[0]).toBe(thrown);
  await client.disconnect();
});

test.describe('@francisdesjardins/bead/transport-client', () => {
  test('re-exports the internals as the same bindings', () => {
    for (const name of ['CLOSE_EVENT', 'ERROR_EVENT', 'MESSAGE_EVENT'] as const) {
      expect(entry[name]).toBe(constants[name]);
    }

    for (const name of [
      'CancelError',
      'ConnectError',
      'GenericError',
      'ProgrammerError',
      'ReadyStateError',
      'ReconnectError',
      'TimeoutError',
    ] as const) {
      expect(entry[name]).toBe(errors[name]);
    }

    for (const name of [
      'getReadyState',
      'isReadyStateClosed',
      'isReadyStateClosing',
      'isReadyStateConnecting',
      'isReadyStateOpen',
      'isReadyStateReconnecting',
      'isReadyStateUninitialized',
      'READY_STATE_NAMES',
      'ReadyState',
      'setReadyStateClosed',
      'setReadyStateClosing',
      'setReadyStateConnecting',
      'setReadyStateOpen',
      'setReadyStateReconnecting',
      'setReadyStateUninitialized',
    ] as const) {
      expect(entry[name]).toBe(readyState[name]);
    }

    expect([entry.LONGEST_TIMER, entry.PLATFORM_CLOCK]).toEqual([
      clocks.LONGEST_TIMER,
      clocks.PLATFORM_CLOCK,
    ]);
  });
});

test.describe('createTransportClient', () => {
  test("takes a field's value as a credential: visible ASCII, spaces and tabs alone, none first or last", () => {
    for (const value of ['', 'Interop sub=ada', 'Bearer mF_9.B5f-4.1JqM', 'a\tb', '~!']) {
      expect(entry.isFieldValue(value), value).toBe(true);
    }

    for (const value of [' Bearer x', 'x ', '\tx', 'Interop\nsub=ada', 'café', 'a\x7fb']) {
      expect(entry.isFieldValue(value), value).toBe(false);
    }
  });

  test('reconnects five times a second apart by default', () => {
    expect(entry.RECONNECT_DEFAULTS).toEqual({ maximumAttempts: 5, delay: 1_000 });
  });

  test('starts uninitialized with no protocol', () => {
    const { client } = createStubClient();
    expect(client.isUninitialized()).toBe(true);
    expect(client.socket).toBeNull();
  });

  test('routes the protocol methods to what the definition returned', async () => {
    const { calls, client } = createStubClient();

    await client.connect(target);
    await client.send({ data: 'x' });
    await client.disconnect();
    drop(client);

    expect(calls).toEqual(['connect:1', 'send', 'disconnect', 'dispose']);
  });

  test('"on", "off", "once" and "removeAllListeners" chain on the client', () => {
    const { client } = createStubClient();

    expect(client.on('close', noop)).toBe(client);
    expect(client.off('close', noop)).toBe(client);
    expect(client.once('close', noop)).toBe(client);
    expect(client.removeAllListeners()).toBe(client);
  });

  test('"connect" with a signal already aborted rejects with a CancelError, never reaching the transport', async () => {
    const { calls, client } = createStubClient();
    const reason = new Error('given up');

    const connecting = client.connect({ ...target, signal: AbortSignal.abort(reason) });

    await expect(connecting).rejects.toBeInstanceOf(CancelError);
    await expect(connecting).rejects.toHaveProperty('cause', reason);
    expect(calls).toEqual([]);
    expect(client.isUninitialized()).toBe(true);
  });

  test('"connect" on an open client rejects without reaching the transport', async () => {
    const { calls, client } = createStubClient();

    await client.connect(target);
    await expect(client.connect({ host: 'h', port: 2 })).rejects.toThrow(
      'the transport client is already open'
    );

    expect(calls).toEqual(['connect:1']);
  });

  test('"connect" while closing rejects without reaching the transport', async () => {
    const { calls, client } = createStubClient();

    await client.connect(target);
    setReadyStateClosing(client);

    await expect(client.connect(target)).rejects.toThrow('the transport client is already closing');
    expect(calls).toEqual(['connect:1']);
  });

  test('a dispose disconnects an open client, and leaves one never opened closed', async () => {
    const opened = createStubClient();
    {
      await using client = opened.client;
      await client.connect(target);
    }
    expect(opened.calls).toEqual(['connect:1', 'disconnect', 'dispose']);
    expect(opened.client.isClosed()).toBe(true);

    const fresh = createStubClient();
    await fresh.client[Symbol.asyncDispose]();
    expect(fresh.calls).toEqual(['dispose']);
    expect(fresh.client.isClosed()).toBe(true);
  });

  test('a connect refused after a close keeps the target before it, which a reconnection replays', async () => {
    const { calls, client } = createStubClient();

    await client.connect({ host: 'h', port: 7 });
    await client.disconnect();
    await expect(client.connect({ host: 'h', port: 8, timeout: 0.5 })).rejects.toThrow(
      new ProgrammerError(
        "a connect's timeout is a number of milliseconds from 1 to 2147483647, or Infinity for never, not 0.5"
      )
    );

    expect(client.isClosed()).toBe(true);

    await client.reconnect({ delay: 0 });

    expect([calls, client.isOpen()]).toEqual([['connect:7', 'disconnect', 'connect:7'], true]);
  });

  test('the drop leaves an open client CLOSED', async () => {
    const { calls, client } = createStubClient();

    await client.connect(target);
    drop(client);

    expect(client.isClosed()).toBe(true);
    expect(calls).toEqual(['connect:1', 'dispose']);
  });

  // spec 15.15
  test('refuses a connect or a reconnect once disposed, its state kept, no reconnect told', async () => {
    const clock = createTestClock();
    const refusal = new ProgrammerError('the transport client is disposed');
    const timed = { ...target, timeout: 100 };
    let reconnects = 0;

    {
      const { calls, client } = createStubClient({ clock });

      client.on('reconnect', () => {
        reconnects += 1;
      });
      await client.connect(timed);
      await client[Symbol.asyncDispose]();

      // * refused ahead of what else it would refuse: a timeout out of bounds, a client closed
      await expect(client.connect({ ...timed, timeout: 0.5 })).rejects.toThrow(refusal);
      await expect(client.connect(timed)).rejects.toThrow(refusal);
      await expect(client.reconnect({ delay: 0, tap: noop })).rejects.toThrow(refusal);

      // past a reconnection's first attempt, made at once, its connect's timeout, and 1 s
      await clock.tickAsync(100 + 1_000 + 1);

      expect([calls, reconnects, client.isClosed()]).toEqual([
        ['connect:1', 'disconnect', 'dispose'],
        0,
        true,
      ]);
    }

    // never connected: refused as disposed, not as never connected, closed still
    {
      const { calls, client } = createStubClient({ clock });

      await client[Symbol.asyncDispose]();

      await expect(client.reconnect({ delay: 0 })).rejects.toThrow(refusal);
      await expect(client.connect(timed)).rejects.toThrow(refusal);
      expect([calls, client.isClosed()]).toEqual([['dispose'], true]);
    }
  });

  // spec 15.15
  test('a dispose cancels a reconnection under way, which reopens no connection', async () => {
    const clock = createTestClock();
    // its first attempt refused; the server takes connections again after it
    const { calls, client } = createStubClient({ clock, failures: 2 });
    const disposals: Promise<unknown>[] = [];

    await expect(client.connect({ ...target, timeout: 100 })).rejects.toBeInstanceOf(ConnectError);

    // * the dispose between two attempts, once the wait has begun
    const reconnecting = outcomeOf(
      client.reconnect({
        delay: 50,
        maximumAttempts: 3,
        tap: () => {
          queueMicrotask(() => {
            disposals.push(outcomeOf(client[Symbol.asyncDispose]()));
          });
        },
      })
    );

    // past the attempts left, each its delay and its connect's timeout, and 1 s
    await clock.tickAsync(1_500);

    const outcome = await reconnecting;

    expect(outcome).toMatchObject(RECONNECTION_CANCELLED);
    expect((outcome as Error).cause).toEqual(
      new errors.DisconnectError('the transport client was disposed')
    );
    expect(await Promise.all(disposals)).toEqual(['resolved']);
    expect([calls, client.isClosed()]).toEqual([['connect:1', 'connect:1', 'dispose'], true]);
  });

  // spec 15.15
  test('a later dispose settles with the first, telling no second close', async () => {
    const clock = createTestClock();
    const { calls, client, releaseClose } = createStubClient({ clock, holdsClose: true });
    const closes: unknown[][] = [];

    client.on('close', (...params) => {
      closes.push(params);
    });
    await client.connect(target);

    // * the second made while the first's clean close waits on its server
    const first = outcomeOf(client[Symbol.asyncDispose]());

    await Promise.resolve();

    const second = outcomeOf(client[Symbol.asyncDispose]());

    expect(calls).toEqual(['connect:1', 'disconnect']);
    releaseClose();
    expect(await Promise.all([first, second])).toEqual(['resolved', 'resolved']);

    // past 1 s on the test's clock
    await clock.tickAsync(1_001);

    expect(closes).toEqual([[true, false]]);

    // a third, after both, settles with them
    expect(await outcomeOf(client[Symbol.asyncDispose]())).toBe('resolved');
    expect([calls, closes, client.isClosed()]).toEqual([
      ['connect:1', 'disconnect', 'dispose'],
      [[true, false]],
      true,
    ]);
  });
});

test.describe('createTransportClient #reconnect', () => {
  test('reuses the options of the last accepted connect, disposing an open protocol first', async () => {
    const { calls, client } = createStubClient();

    await client.connect({ host: 'h', port: 7 });
    await expect(client.connect({ host: 'h', port: 8 })).rejects.toBeInstanceOf(ProgrammerError);
    await client.reconnect({ delay: 0 });

    expect(calls).toEqual(['connect:7', 'dispose', 'connect:7']);
    expect(client.isOpen()).toBe(true);
  });

  test('reaches a replaced "connect", as an override would', async () => {
    const { client } = createStubClient();
    const originalConnect = client.connect;
    let replacementCalls = 0;

    await client.connect(target);
    client.connect = (options) => {
      replacementCalls += 1;
      return originalConnect(options);
    };
    await client.reconnect({ delay: 0 });

    expect(replacementCalls).toBe(1);
  });

  test('refuses to reconnect a client never connected, leaving it uninitialized', async () => {
    const { client } = createStubClient();
    await expect(client.reconnect()).rejects.toBeInstanceOf(ProgrammerError);
    expect(client.isUninitialized()).toBe(true);
  });

  test('rejects with a ProgrammerError while connecting', async () => {
    const { client } = createStubClient();

    await client.connect(target);
    setReadyStateConnecting(client);

    await expect(client.reconnect()).rejects.toThrow(
      'the transport client cannot reconnect while connecting'
    );
  });

  test('refuses to reconnect while a close is under way', async () => {
    const { client } = createStubClient();

    await client.connect(target);
    setReadyStateClosing(client);

    await expect(client.reconnect()).rejects.toThrow(
      'the transport client cannot reconnect while closing'
    );
  });

  test('refuses a second reconnection, leaving the first alone', async () => {
    const { client } = createStubClient({ failures: 2 });

    await expect(client.connect(target)).rejects.toBeInstanceOf(ConnectError);
    const first = client.reconnect({ delay: 20 });

    await expect(client.reconnect()).rejects.toThrow(
      'the transport client is already reconnecting'
    );
    expect(client.isReconnecting()).toBe(true);

    await first;
    expect(client.isOpen()).toBe(true);
  });

  test('refuses a reconnect once disposed, then under way, then never connected, then while it connects or closes', async () => {
    const never = createStubClient();
    const connected = createStubClient();

    await connected.client.connect(target);

    for (const [{ client }, setReadyState, words] of [
      [never, setReadyStateReconnecting, 'the transport client is already reconnecting'],
      [never, setReadyStateConnecting, 'the transport client was never connected'],
      [
        connected,
        setReadyStateConnecting,
        'the transport client cannot reconnect while connecting',
      ],
      [connected, setReadyStateClosing, 'the transport client cannot reconnect while closing'],
    ] as const) {
      setReadyState(client);
      await expect(client.reconnect(), words).rejects.toThrow(new ProgrammerError(words));
    }

    // open or closed, let through to its target
    for (const setReadyState of [setReadyStateOpen, setReadyStateClosed]) {
      setReadyState(connected.client);
      await connected.client.reconnect({ delay: 0 });
    }

    expect(connected.calls).toEqual(['connect:1', 'dispose', 'connect:1', 'connect:1']);

    // * its dispose first
    await never.client[Symbol.asyncDispose]();
    setReadyStateReconnecting(never.client);
    await expect(never.client.reconnect()).rejects.toThrow(
      new ProgrammerError('the transport client is disposed')
    );
    expect(never.calls).toEqual(['dispose']);
  });

  test('refuses a connect while it waits to attempt again', async () => {
    const { client } = createStubClient({ failures: 2 });
    const controller = new AbortController();
    const waiting = Promise.withResolvers<void>();

    await expect(client.connect(target)).rejects.toBeInstanceOf(ConnectError);
    const reconnecting = client.reconnect({
      delay: 60_000,
      signal: controller.signal,
      tap: () => {
        waiting.resolve();
      },
    });
    await waiting.promise;

    await expect(client.connect(target)).rejects.toThrow(
      'the transport client is already reconnecting'
    );

    controller.abort();
    await expect(reconnecting).rejects.toMatchObject(RECONNECTION_CANCELLED);
  });

  test('passes on what its tap throws, ending closed, with no attempt after it and no wait left armed', async () => {
    const clock = createTestClock();
    const { calls, client } = createStubClient({ clock, failures: 2 });
    const failure = new Error('tap_error');

    await expect(client.connect(target)).rejects.toBeInstanceOf(ConnectError);
    await expect(
      client.reconnect({
        delay: 10,
        tap: () => {
          throw failure;
        },
      })
    ).rejects.toBe(failure);
    expect(client.isClosed()).toBe(true);
    expect([calls, delaysOn(clock)]).toEqual([['connect:1', 'connect:1'], []]);
  });

  test('throws an InvalidOperationException, ending closed, when its delay throws', async () => {
    const { client } = createStubClient({ failures: 2 });

    await expect(client.connect(target)).rejects.toBeInstanceOf(ConnectError);

    const reconnecting = client.reconnect({
      delay: () => {
        throw new Error('decay_error');
      },
    });

    await expect(reconnecting).rejects.toBeInstanceOf(ProgrammerError);
    await expect(reconnecting).rejects.toHaveProperty('message', 'decay_error');
    expect(client.isClosed()).toBe(true);
  });

  test('raises reconnect once as it starts, open or closed, and not on a misuse', async () => {
    const { client } = createStubClient();
    let reconnects = 0;

    client.on('reconnect', () => {
      reconnects += 1;
    });

    await expect(client.reconnect()).rejects.toBeInstanceOf(ProgrammerError);
    expect(reconnects).toBe(0);

    await client.connect(target);
    await client.reconnect();
    await client.disconnect();
    await client.reconnect();

    expect(reconnects).toBe(2);
  });

  test('makes its first attempt at once', async () => {
    const { calls, client } = createStubClient();

    await client.connect(target);
    await client.reconnect({ delay: 60_000 });

    expect(calls).toEqual(['connect:1', 'dispose', 'connect:1']);
    expect(client.isOpen()).toBe(true);
  });

  test('waits its delay after each failed attempt, connecting once per attempt', async () => {
    const clock = createTestClock();
    const { calls, client } = createStubClient({ clock, failures: 2 });

    await expect(client.connect(target)).rejects.toBeInstanceOf(ConnectError);

    const reconnecting = client.reconnect({ delay: 60 });

    await expect
      .poll(() => {
        return delaysOn(clock);
      })
      .toEqual([60]);
    await clock.tickAsync(59);

    expect(calls).toEqual(['connect:1', 'connect:1']);

    await clock.tickAsync(1);
    await reconnecting;

    expect(calls).toEqual(['connect:1', 'connect:1', 'connect:1']);
    expect(client.clock).toBe(clock);
    expect(createStubClient().client.clock).toBe(clocks.PLATFORM_CLOCK);
  });

  test('arms its wait before its tap hears it, so a tap that moves the clock by the wait lets the next attempt follow with no other move', async () => {
    const clock = createTestClock();
    const { calls, client } = createStubClient({ clock, failures: 2 });

    await expect(client.connect(target)).rejects.toBeInstanceOf(ConnectError);
    await client.reconnect({
      delay: 60,
      tap: (nextDelay) => {
        clock.tick(nextDelay);
      },
    });

    expect([calls, client.isOpen()]).toEqual([['connect:1', 'connect:1', 'connect:1'], true]);
  });

  test('tells its tap the wait and the attempt that failed, and nothing when the first succeeds', async () => {
    const taps: [number, number][] = [];
    const tap = (nextDelay: number, attempt: number) => {
      taps.push([nextDelay, attempt]);
    };

    const succeeding = createStubClient();
    await succeeding.client.connect(target);
    await succeeding.client.reconnect({ delay: 10, tap });
    expect(taps).toEqual([]);

    const failingOnce = createStubClient({ failures: 2 });
    await expect(failingOnce.client.connect(target)).rejects.toBeInstanceOf(ConnectError);
    await failingOnce.client.reconnect({ delay: 10, tap });
    expect(taps).toEqual([[10, 1]]);
  });

  test('hands its "delay" function the wait before and the attempt that failed', async () => {
    const { client } = createStubClient({ failures: 5 });
    const seen: [number | undefined, number][] = [];

    await expect(client.connect(target)).rejects.toBeInstanceOf(ConnectError);
    await expect(
      client.reconnect({
        delay: (previousDelay, attempt) => {
          seen.push([previousDelay, attempt]);
          return (previousDelay ?? 5) * 2;
        },
        maximumAttempts: 4,
      })
    ).rejects.toBeInstanceOf(ReconnectError);

    expect(seen).toEqual([
      [undefined, 1],
      [10, 2],
      [20, 3],
    ]);
  });

  test('throws a ReconnectException carrying the last failure, ending closed', async () => {
    const { calls, client } = createStubClient({ failures: 3 });

    await expect(client.connect(target)).rejects.toBeInstanceOf(ConnectError);

    const reconnecting = client.reconnect({ delay: 0, maximumAttempts: 2 });

    await expect(reconnecting).rejects.toBeInstanceOf(ReconnectError);
    await expect(reconnecting).rejects.toHaveProperty('cause', expect.any(ConnectError));
    await expect(reconnecting).rejects.toHaveProperty('cause.message', 'refused 3');
    expect(calls).toEqual(['connect:1', 'connect:1', 'connect:1']);
    expect(client.isClosed()).toBe(true);
  });

  test('always makes one attempt, even with a maximum of zero', async () => {
    const { calls, client } = createStubClient({ failures: 5 });

    await expect(client.connect(target)).rejects.toBeInstanceOf(ConnectError);
    await expect(client.reconnect({ delay: 0, maximumAttempts: 0 })).rejects.toBeInstanceOf(
      ReconnectError
    );

    expect(calls).toEqual(['connect:1', 'connect:1']);
  });

  test('makes five attempts a second apart when told nothing', async () => {
    const clock = createTestClock();
    const { calls, client } = createStubClient({ clock, failures: 10 });
    const taps: [number, number][] = [];

    await expect(client.connect(target)).rejects.toBeInstanceOf(ConnectError);

    const reconnecting = client.reconnect({
      // each wait moved by as it is armed, so the next attempt follows
      tap: (nextDelay, attempt) => {
        taps.push([nextDelay, attempt]);
        clock.tick(nextDelay);
      },
    });

    await expect(reconnecting).rejects.toBeInstanceOf(ReconnectError);
    await expect(reconnecting).rejects.toHaveProperty('message', 'attempt 5 reached');
    expect(taps).toEqual([
      [1_000, 1],
      [1_000, 2],
      [1_000, 3],
      [1_000, 4],
    ]);
    expect(calls).toHaveLength(1 + 5);
    expect(delaysOn(clock)).toEqual([]);
  });

  test('rejects a maximumAttempts that is not a number, leaving the state as it was', async () => {
    const { calls, client } = createStubClient();

    await client.connect(target);
    await expect(client.reconnect({ maximumAttempts: Number.NaN })).rejects.toBeInstanceOf(
      ProgrammerError
    );

    expect(calls).toEqual(['connect:1']);
    expect(client.isOpen()).toBe(true);
  });

  test('an explicit undefined option falls back to its default', async () => {
    const { calls, client } = createStubClient({ failures: 10 });

    await expect(client.connect(target)).rejects.toBeInstanceOf(ConnectError);
    await expect(
      client.reconnect({ delay: 0, maximumAttempts: undefined, tap: undefined, signal: undefined })
    ).rejects.toBeInstanceOf(ReconnectError);

    expect(calls).toHaveLength(1 + entry.RECONNECT_DEFAULTS.maximumAttempts);
  });

  test('throws an OperationCanceledException without waiting out its delay when cancelled mid-wait', async () => {
    const { calls, client } = createStubClient({ failures: 2 });
    const controller = new AbortController();

    await expect(client.connect(target)).rejects.toBeInstanceOf(ConnectError);

    const started = Date.now();
    const reconnecting = client.reconnect({
      delay: 60_000,
      signal: controller.signal,
      tap: () => {
        // after `tap`, once the wait has begun
        queueMicrotask(() => {
          controller.abort('why');
        });
      },
    });

    // * worded as the C# side words it, its signal's reason kept as its cause
    await expect(reconnecting).rejects.toMatchObject(RECONNECTION_CANCELLED);
    await expect(reconnecting).rejects.toHaveProperty('cause', 'why');
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(calls).toEqual(['connect:1', 'connect:1']);
    expect(client.isClosed()).toBe(true);
  });

  test('never attempts with a token cancelled already, and stops at the wait when its tap cancels', async () => {
    const opened = createStubClient();
    await opened.client.connect(target);
    await expect(
      opened.client.reconnect({ delay: 0, signal: AbortSignal.abort() })
    ).rejects.toMatchObject(RECONNECTION_CANCELLED);
    expect(opened.client.isOpen()).toBe(true);
    expect(opened.calls).toEqual(['connect:1']);

    const failing = createStubClient({ failures: 2 });
    const controller = new AbortController();
    await expect(failing.client.connect(target)).rejects.toBeInstanceOf(ConnectError);
    await expect(
      failing.client.reconnect({
        delay: 60_000,
        signal: controller.signal,
        tap: () => {
          controller.abort();
        },
      })
    ).rejects.toMatchObject(RECONNECTION_CANCELLED);
    expect(failing.calls).toEqual(['connect:1', 'connect:1']);
  });
  test('cancels the attempt in flight when its token is cancelled', async () => {
    const { calls, client } = createStubClient({ hang: true });
    const controller = new AbortController();

    await expect(
      client.connect({ ...target, signal: AbortSignal.timeout(10) })
    ).rejects.toBeInstanceOf(CancelError);

    const reconnecting = client.reconnect({ delay: 0, signal: controller.signal });
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    controller.abort('why');

    await expect(reconnecting).rejects.toMatchObject(RECONNECTION_CANCELLED);
    await expect(reconnecting).rejects.toHaveProperty('cause', 'why');
    expect(calls).toEqual(['connect:1', 'connect:1']);
    expect(client.isClosed()).toBe(true);
  });

  test('keeps no token of a connect for its reconnections', async () => {
    const { client } = createStubClient();
    const controller = new AbortController();

    await client.connect({ ...target, signal: controller.signal });
    controller.abort();

    await client.reconnect({ delay: 0 });
    expect(client.isOpen()).toBe(true);
  });

  test('disconnects and rejects with a CancelError when the signal aborts after the connect resolved', async () => {
    const { calls, client } = createStubClient();
    const controller = new AbortController();
    const originalConnect = client.connect;

    await client.connect(target);
    client.connect = async (options) => {
      await originalConnect(options);
      controller.abort();
    };

    await expect(client.reconnect({ delay: 0, signal: controller.signal })).rejects.toMatchObject(
      RECONNECTION_CANCELLED
    );

    expect(calls).toEqual(['connect:1', 'dispose', 'connect:1', 'disconnect']);
    expect(client.isClosed()).toBe(true);
  });

  test("ends a reconnection as its implementation's lifetime is aborted, and holds its target by assertConnect as reconnect is called", async () => {
    const lifetime = new AbortController();
    const asserted: number[] = [];
    let isRefusing = false;
    let reconnects = 0;
    const { calls, client } = createStubClient({
      assertConnect: ({ port }) => {
        asserted.push(port);

        if (isRefusing) {
          throw new ProgrammerError('its owner forbids it');
        }
      },
      failures: 2,
      lifetime: lifetime.signal,
    });

    await expect(client.connect(target)).rejects.toBeInstanceOf(ConnectError);

    // * its lifetime aborted mid-wait: ended at once, cancelled, its reason the cause
    const reconnecting = client.reconnect({
      delay: 60_000,
      tap: () => {
        queueMicrotask(() => {
          lifetime.abort('ended');
        });
      },
    });

    await expect(reconnecting).rejects.toMatchObject(RECONNECTION_CANCELLED);
    await expect(reconnecting).rejects.toHaveProperty('cause', 'ended');
    expect([calls, client.isClosed()]).toEqual([['connect:1', 'connect:1'], true]);

    // * its target held again as it is called, before its lifetime: a misuse, nothing moved
    client.on('reconnect', () => {
      reconnects += 1;
    });
    isRefusing = true;
    await expect(client.reconnect({ delay: 0 })).rejects.toThrow(
      new ProgrammerError('its owner forbids it')
    );

    // its lifetime over, its target taken: told, then cancelled before any attempt, its reason the
    // cause, closed still
    isRefusing = false;

    const ended = client.reconnect({ delay: 0 });

    await expect(ended).rejects.toMatchObject(RECONNECTION_CANCELLED);
    await expect(ended).rejects.toHaveProperty('cause', 'ended');
    expect([calls, reconnects, client.isClosed()]).toEqual([['connect:1', 'connect:1'], 1, true]);
    expect(asserted, 'its connect, then each reconnect and its attempt').toEqual([1, 1, 1, 1, 1]);
  });
});

// spec 15.15
test('a dispose that fails rejects, its client closed all the same', async () => {
  const reason = new Error('drop refused');
  const client = createTransportClient<object, ITransportClientAddressOptions>(() => {
    return {
      connect: async () => {},
      disconnect: async () => {},
      pause: noop,
      resume: noop,
      send: async () => {},
      [dispose]: () => {
        throw reason;
      },
    };
  });
  await expect(client[Symbol.asyncDispose]()).rejects.toBe(reason);
  expect(client.isClosed()).toBe(true);
  await expect(client[Symbol.asyncDispose]()).rejects.toBe(reason);
});

// spec 15.15
test('a dispose tells the close its drop hands back, and a drop by itself tells none', async () => {
  for (const isFinal of [false, true]) {
    const client = createTransportClient<object, ITransportClientAddressOptions>(
      (_, { dropped }) => {
        return {
          connect: async () => {},
          disconnect: async () => {},
          pause: noop,
          resume: noop,
          send: async () => {},
          [dispose]: () => {
            dropped(true, false);
          },
        };
      }
    );
    let isSettled = false;
    const closes: unknown[] = [];

    client.on('close', (...given) => {
      closes.push([...given, isSettled ? 'after its settle' : 'before its settle']);
    });

    if (isFinal) {
      await client[Symbol.asyncDispose]().then(() => {
        isSettled = true;
      });
    } else {
      drop(client);
    }

    // past every continuation the drop could leave behind
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(closes).toEqual(isFinal ? [[true, false, 'before its settle']] : []);
  }
});
