import { expect } from '@playwright/test';
import { createTestClock } from './fixtures';
import { type IClock, PLATFORM_CLOCK } from '../../runtime/clock';
import { getReadyStateName } from '../ready-state';
import type { ITransportClient, ITransportClientConnectOptions } from '../client-types';

/**
 * What every transport's client does alike (decision 0063), played over each from its own test
 * file: a play takes what starts a server and a client of that transport.
 */

// interfaces

/** A client whose every connect goes to one server, and what that server saw. */
export interface IPlayed extends AsyncDisposable {
  readonly client: PlayedClient;
  /** The connections its server drew, or the sockets it took, and those it heard end. */
  readonly counts: { drawn: number; ended: number };
  connect(options?: ITransportClientConnectOptions): Promise<void>;
  /** Waits past what could still tell a close, or reach its server, once every connection ended. */
  pass(): Promise<void>;
}

/** A connect whose server answers as the test says, and what that server heard of its end. */
export interface ICrossed {
  readonly client: PlayedClient;
  /** What its server hears of a connection closed cleanly. */
  readonly clean: unknown;
  readonly cancelled?: unknown;
  readonly isDrawn?: () => boolean;
  /** Has its server answer the connect under way. */
  readonly answer: () => void;
  readonly connect: (signal?: AbortSignal) => Promise<void>;
  readonly heard: () => unknown;
}

// types

export type PlayedClient = ITransportClient<object, ITransportClientConnectOptions>;
export type StartPlayed = (clock?: IClock) => Promise<IPlayed>;

// constants

const DISPOSED = Object.freeze([
  'ConnectError',
  'the transport client was disposed as it connected',
]);
const CANCELLED = Object.freeze(['CancelError', 'the connect was cancelled']);
const RECONNECTION_CANCELLED = Object.freeze(['CancelError', 'the reconnection was cancelled']);

// helpers

/** Two turns of the event loop: past what an end of this process hands on in a later one. */
export const twoTurns = async (): Promise<void> => {
  await new Promise(setImmediate);
  await new Promise(setImmediate);
};

/** Two seconds of the platform's clock: past Node's one-second check. */
export const twoSeconds = async (): Promise<void> => {
  await new Promise((resolve) => {
    setTimeout(resolve, 2_000);
  });
};

/** What `promise` came to: `done`, or the name and the words of what it rejected with. */
export const toldOf = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise;

    return 'done';
  } catch (reason) {
    const { message, name } = reason as Error;

    return [name, message];
  }
};

/** The closes `client` tells from here on. */
export const closesOf = (client: PlayedClient): [boolean, boolean][] => {
  const closes: [boolean, boolean][] = [];

  client.on('close', (wasClean, wasQuick) => {
    closes.push([wasClean, wasQuick]);
  });

  return closes;
};

/** The connections `server` draws and hears end from here on. */
export const countsOf = (server: {
  on(event: 'close' | 'connection', listener: () => void): unknown;
}): { drawn: number; ended: number } => {
  const counts = { drawn: 0, ended: 0 };

  server.on('connection', () => {
    counts.drawn += 1;
  });
  server.on('close', () => {
    counts.ended += 1;
  });

  return counts;
};

/** The platform's clock, which refuses `reason` for each timer asked of it while it `isRefusing`. */
export const createRefusingClock = () => {
  const reason = new Error('the clock arms no timer');
  const refusing = { asked: 0, isRefusing: true };
  const clock: IClock = {
    clearInterval: (timer) => {
      PLATFORM_CLOCK.clearInterval(timer);
    },
    clearTimeout: (timer) => {
      PLATFORM_CLOCK.clearTimeout(timer);
    },
    Date: PLATFORM_CLOCK.Date,
    performance: PLATFORM_CLOCK.performance,
    setInterval: (callback, delay) => {
      return PLATFORM_CLOCK.setInterval(callback, delay);
    },
    setTimeout: (callback, delay) => {
      if (refusing.isRefusing) {
        refusing.asked += 1;

        throw reason;
      }

      return PLATFORM_CLOCK.setTimeout(callback, delay);
    },
  };

  return { clock, reason, refusing };
};

const endedAll = async ({ counts }: IPlayed, expected: number): Promise<void> => {
  await expect
    .poll(() => {
      return counts.ended;
    })
    .toBe(expected);
};

// definition

/** What a listener of `reconnect` reads and asks, from an open client and from a closed one. */
export const playReconnectTold = async (start: StartPlayed): Promise<void> => {
  await Promise.all(
    [true, false].map(async (wasOpen) => {
      await using played = await start();
      const { client, counts } = played;

      await played.connect();

      if (!wasOpen) {
        await client.disconnect();
      }

      const closes = closesOf(client);
      const states: string[] = [];
      const asked: Promise<unknown>[] = [];

      client.on('reconnect', () => {
        states.push(getReadyStateName(client));
        asked.push(
          toldOf(client.send({ data: Uint8Array.of(1) })),
          toldOf(client.disconnect()),
          toldOf(played.connect()),
          toldOf(client.reconnect())
        );
      });
      await client.reconnect();

      expect(states).toEqual(['reconnecting']);
      expect(await Promise.all(asked)).toEqual([
        ['DisconnectError', 'the transport client is reconnecting, not open'],
        ['ReadyStateError', 'the transport client is reconnecting, not open'],
        ['ProgrammerError', 'the transport client is already reconnecting'],
        ['ProgrammerError', 'the transport client is already reconnecting'],
      ]);
      await endedAll(played, 1);
      await played.pass();
      expect([wasOpen, client.isOpen(), closes, counts]).toEqual([
        wasOpen,
        true,
        [],
        { drawn: 2, ended: 1 },
      ]);
    })
  );
};

/** A dispose made by a listener of `reconnect`, from an open client and from a closed one. */
export const playReconnectDisposed = async (start: StartPlayed): Promise<void> => {
  await Promise.all(
    [true, false].map(async (wasOpen) => {
      await using played = await start();
      const { client, counts } = played;

      await played.connect();

      if (!wasOpen) {
        await client.disconnect();
      }

      const closes = closesOf(client);
      let disposing: Promise<void> | undefined;

      client.once('reconnect', () => {
        disposing = client[Symbol.asyncDispose]();
      });

      const reconnecting = toldOf(client.reconnect());

      expect(disposing).toBeDefined();
      await disposing;
      expect(client.isClosed()).toBe(true);
      expect(await reconnecting).toEqual(RECONNECTION_CANCELLED);
      await endedAll(played, 1);
      await played.pass();
      expect([wasOpen, client.isClosed(), closes, counts]).toEqual([
        wasOpen,
        true,
        [],
        { drawn: 1, ended: 1 },
      ]);
    })
  );
};

/**
 * A reconnection ended in the turn its attempt opens: by its signal, a dispose or a disconnect, or
 * by a disconnect its client connected again after, before the reconnection read its end.
 */
export const playReconnectionEnded = async (start: StartPlayed): Promise<void> => {
  await Promise.all(
    (['signal', 'dispose', 'disconnect', 'reopened'] as const).map(async (how) => {
      await using played = await start();
      const { client, counts } = played;

      await played.connect();

      const closes = closesOf(client);
      const controller = new AbortController();
      const connect = client.connect.bind(client);
      let ending: Promise<void> | undefined;

      client.connect = async (...given) => {
        await connect(...given);

        if (how === 'dispose') {
          ending = client[Symbol.asyncDispose]();
        } else if (how === 'reopened') {
          await client.disconnect();
          controller.abort();
          client.connect = connect;
          await played.connect();
        } else {
          ending = how === 'disconnect' ? client.disconnect() : undefined;
          controller.abort();
        }
      };

      const told = await toldOf(client.reconnect({ signal: controller.signal }));
      const closesOnceSettled = [...closes];

      client.connect = connect;
      expect([how, told]).toEqual([how, RECONNECTION_CANCELLED]);

      if (how === 'signal') {
        expect(closesOnceSettled).toEqual([[true, false]]);
      }

      await ending;
      expect([how, client.isClosed()]).toEqual([how, how !== 'reopened']);

      const isDisposed = how === 'dispose';

      if (how === 'signal' || how === 'disconnect') {
        await played.connect();
      }

      await endedAll(played, 2);
      await played.pass();
      expect([how, client.isOpen(), closes, counts]).toEqual([
        how,
        !isDisposed,
        [[true, false]],
        { drawn: isDisposed ? 2 : 3, ended: 2 },
      ]);
    })
  );
};

/** A connect whose clock refuses its timeout: `start` gives a server nothing may reach. */
export const playUnarmedConnect = async (start: StartPlayed): Promise<void> => {
  const { clock, reason, refusing } = createRefusingClock();

  // over a broker, its participant's link comes up on a clock that still arms
  refusing.isRefusing = false;
  await using played = await start(clock);
  refusing.isRefusing = true;

  const { client, counts } = played;
  const closes = closesOf(client);

  await expect(played.connect({ timeout: 5_000 })).rejects.toMatchObject({
    cause: reason,
    message: reason.message,
    name: 'ProgrammerError',
  });
  expect(client.isClosed()).toBe(true);
  await played.pass();
  refusing.isRefusing = false;
  expect([refusing.asked, client.isClosed(), closes, counts.drawn]).toEqual([1, true, [], 0]);
};

/** A connect met by two of its ends in one turn, or by one its own application's code makes. */
export const playFirstEnd = async (start: StartPlayed): Promise<void> => {
  const cause = new Error('its caller gave up');
  // the closes of every round, read once after the last one's wait
  const told: [boolean, boolean][][] = [];
  const connecting = async () => {
    const clock = createTestClock();
    const played = await start(clock);
    const controller = new AbortController();
    const disposing: Promise<void>[] = [];

    told.push(closesOf(played.client));

    return {
      clock,
      controller,
      ends: {
        cancel: () => {
          controller.abort(cause);
        },
        dispose: () => {
          disposing.push(played.client[Symbol.asyncDispose]());
        },
        timeout: () => {
          clock.tick(1_000);
        },
      },
      played,
      [Symbol.asyncDispose]: async () => {
        await Promise.all(disposing);
        await played[Symbol.asyncDispose]();
      },
    };
  };
  const words = {
    cancel: CANCELLED,
    dispose: DISPOSED,
    timeout: ['TimeoutError', 'timed out after 1000ms'],
  };

  for (const [first, second] of [
    ['cancel', 'dispose'],
    ['cancel', 'timeout'],
    ['dispose', 'cancel'],
    ['dispose', 'timeout'],
    ['timeout', 'cancel'],
    ['timeout', 'dispose'],
  ] as const) {
    await using met = await connecting();
    const { controller, ends, played } = met;
    const connected = played.connect({ signal: controller.signal, timeout: 1_000 });

    ends[first]();
    ends[second]();
    expect([first, second, await toldOf(connected)]).toEqual([first, second, words[first]]);

    if (first === 'cancel') {
      await expect(connected).rejects.toHaveProperty('cause', cause);
    }

    expect([first, second, played.client.isClosed()]).toEqual([first, second, true]);
  }

  // its signal aborted, a callback registered before the connect ends it before the connect hears
  for (const second of ['dispose', 'timeout'] as const) {
    await using met = await connecting();
    const { controller, ends, played } = met;

    controller.signal.addEventListener('abort', ends[second]);

    const connected = toldOf(played.connect({ signal: controller.signal, timeout: 1_000 }));

    ends.cancel();
    expect([second, await connected]).toEqual([second, CANCELLED]);
    expect([second, played.client.isClosed()]).toEqual([second, true]);
  }

  // its signal aborted before the connect, which moves nothing
  await using refused = await connecting();

  refused.ends.cancel();

  const early = refused.played.connect({ signal: refused.controller.signal });

  expect(await toldOf(early)).toEqual(CANCELLED);
  await expect(early).rejects.toHaveProperty('cause', cause);
  expect(refused.played.client.isUninitialized()).toBe(true);

  // disposed by its clock, as it is asked for the connect's timer
  await using clocked = await connecting();
  const arm = clocked.clock.setTimeout;

  clocked.clock.setTimeout = (callback, delay) => {
    clocked.ends.dispose();

    return arm(callback, delay);
  };
  expect(await toldOf(clocked.played.connect({ timeout: 1_000 }))).toEqual(DISPOSED);
  clocked.clock.setTimeout = arm;
  expect(clocked.played.client.isClosed()).toBe(true);
  await clocked.played.pass();
  expect([clocked.played.client.isClosed(), told.length, told.flat()]).toEqual([true, 10, []]);
};

/** A dispose made 0 to 16 microtasks after its connect's answer: before it opened, or after. */
export const playCrossing = async (cross: () => Promise<ICrossed>): Promise<void> => {
  const outcomes = new Set<unknown>();

  for (let depth = 0; depth <= 16; depth += 1) {
    const { answer, clean, client, connect, heard } = await cross();
    const closes = closesOf(client);
    const connecting = toldOf(connect());

    answer();

    for (let count = 0; count < depth; count += 1) {
      await Promise.resolve();
    }

    const [told] = await Promise.all([connecting, client[Symbol.asyncDispose]()]);

    await twoTurns();
    expect([depth, client.isClosed(), client.socket]).toEqual([depth, true, null]);

    if (told === 'done') {
      outcomes.add('opened');
      expect([depth, closes, heard()]).toEqual([depth, [[true, false]], clean]);
    } else {
      outcomes.add('disposed');
      expect([depth, told, closes]).toEqual([depth, DISPOSED, []]);
    }
  }

  expect(outcomes).toEqual(new Set(['disposed', 'opened']));
};

/** A cancel made 0 to 16 microtasks after the transport answers, before or after the client opens. */
export const playCancelledAsItOpens = async (cross: () => Promise<ICrossed>): Promise<void> => {
  const outcomes = new Set<boolean>();

  for (let depth = 0; depth <= 16; depth += 1) {
    const { answer, client, cancelled, clean, connect, heard, isDrawn } = await cross();
    const closes = closesOf(client);
    const giving = new AbortController();
    const reason = new Error('let go');
    const connecting = connect(giving.signal).then(
      () => {
        return undefined;
      },
      (failed: unknown) => {
        return failed;
      }
    );

    answer();
    for (let hop = 0; hop < depth; hop += 1) {
      await Promise.resolve();
    }

    const isConnecting = client.isConnecting();

    giving.abort(reason);
    const failed = await connecting;

    outcomes.add(isConnecting);
    await twoTurns();
    expect(closes).toEqual([]);
    if (isConnecting) {
      expect(failed).toMatchObject({
        name: 'CancelError',
        message: 'the connect was cancelled',
        cause: reason,
      });
      expect(client.isClosed()).toBe(true);
      expect(client.socket).toBeNull();
      if (isDrawn?.() !== false) {
        expect(heard()).toEqual(cancelled ?? clean);
      }
    } else {
      expect(failed).toBeUndefined();
      expect(client.isOpen()).toBe(true);
    }

    await client[Symbol.asyncDispose]();
  }

  expect(outcomes).toEqual(new Set([true, false]));
};
