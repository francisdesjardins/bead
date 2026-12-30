import { expect, test } from '@playwright/test';
import { createTestClock } from '../../transport/__tests__/fixtures';
import type { DebugTold } from '../debug-records';
import {
  createDebugSources,
  type IDebugSourceInternal,
  type IDebugSourcesInternal,
} from '../debug-sources';
import { createDebugWatches } from '../debug-watches';

// helpers

/** A source a test tells by hand, and how many listen to it. */
const createSource = () => {
  const listeners = new Set<(told: DebugTold) => void>();
  const source = {
    exposition: () => {
      return undefined;
    },
    name: 'told by hand',
    side: 'server',
    watch: (listener: (told: DebugTold) => void) => {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
  } as unknown as IDebugSourceInternal;

  return {
    listeners,
    source,
    tell: (count: number, from = 0) => {
      for (let at = from; at < from + count; at += 1) {
        listeners.forEach((listener) => {
          listener({ at, connectionHandle: 'c', isOpen: true, kind: 'connection' });
        });
      }
    },
  };
};

const createWatched = () => {
  const clock = createTestClock();
  const sources = createDebugSources() as IDebugSourcesInternal;
  const told = createSource();
  const withdraw = sources.register(told.source);

  return { ...told, clock, sources, watches: createDebugWatches(sources, clock), withdraw };
};

// tests

// debugging 14.9
test('a watch starts at its first pull, and gives what it held in order, a thousand records a pull', () => {
  const { listeners, tell, watches } = createWatched();

  tell(1);
  expect(listeners.size).toBe(0);
  expect(watches.pull('a')).toEqual({ dropped: 0, records: [], watch: 1 });
  expect(listeners.size).toBe(1);

  tell(1_500);

  const first = watches.pull('a')?.records ?? [];
  const second = watches.pull('a')?.records ?? [];

  expect([first.length, second.length]).toEqual([1_000, 500]);
  expect([first[0]?.['at'], first[999]?.['at'], second[0]?.['at'], second[499]?.['at']]).toEqual([
    0, 999, 1_000, 1_499,
  ]);
  expect(watches.pull('a')).toEqual({ dropped: 0, records: [], watch: 1 });
});

// debugging 14.9
test('a watch holds 5,000 records, and counts once those it let go past them', () => {
  const { tell, watches } = createWatched();

  watches.pull('a');
  tell(5_010);

  expect(watches.pull('a')).toMatchObject({ dropped: 10 });
  expect(watches.pull('a')).toMatchObject({ dropped: 0 });
});

// debugging 14.9
test('a record that cannot be made is counted, and throws nothing into the call it tells', () => {
  const { listeners, watches } = createWatched();
  const error = new Error('told');

  Object.defineProperty(error, 'message', {
    get: () => {
      throw new Error('unreadable');
    },
  });
  watches.pull('a');
  listeners.forEach((listener) => {
    listener({ error, event: {} as never, kind: 'call' });
  });

  expect(watches.pull('a')).toEqual({ dropped: 1, records: [], watch: 1 });
});

// debugging 14.10
test('a watch no pull reads for 10 seconds ends, and the next pull starts another', async () => {
  const { clock, listeners, tell, watches } = createWatched();

  watches.pull('a');
  await clock.tickAsync(9_999);
  watches.pull('a');
  tell(1);
  await clock.tickAsync(9_999);
  expect(listeners.size).toBe(1);

  await clock.tickAsync(1);
  expect(listeners.size).toBe(0);
  tell(1);
  expect(watches.pull('a')).toEqual({ dropped: 0, records: [], watch: 2 });
});

// debugging 14.10
test('a watch goes on in a process held past its lapse, which reads its pull after its timer', () => {
  const { clock, listeners, tell, watches } = createWatched();

  watches.pull('a');
  tell(1);
  // held an hour: its timers due fire once, before anything else is read
  clock.jump(3_600_000);
  expect(listeners.size).toBe(1);
  expect(watches.pull('a')).toMatchObject({ records: [{ at: 0 }], watch: 1 });
});

// debugging 14.10
test('a point holds 4 watches, refuses a fifth, and takes it once one ends', () => {
  const { listeners, watches } = createWatched();

  for (const connection of ['a', 'b', 'c', 'd']) {
    expect(watches.pull(connection)).toBeDefined();
  }

  expect(watches.pull('e')).toBeUndefined();
  expect(watches.pull('a')).toMatchObject({ watch: 1 });
  expect(listeners.size).toBe(4);
  watches.end('b');
  watches.end('b');
  expect(watches.pull('e')).toMatchObject({ watch: 5 });
});

// debugging 14.2 and 14.9
test('a watch hears a source registered later, by its number, and one withdrawn no more', () => {
  const { sources, tell, watches, withdraw } = createWatched();
  const later = createSource();

  watches.pull('a');
  sources.register(later.source);
  later.tell(1);
  withdraw();
  tell(1);

  expect(watches.pull('a')?.records).toEqual([
    { at: 0, connectionHandle: 'c', isOpen: true, kind: 'connection', source: 2 },
  ]);
});
