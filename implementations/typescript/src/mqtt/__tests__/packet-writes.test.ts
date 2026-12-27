// ── MQTT packet writes ────────────────────────────────────────────────────────

// The writes of a link's stream, played on a Node `Writable` that holds each write until it is let
// go. The Rust side's writer and MQTTnet's channel write one packet at a time.

// dependencies

import { Writable } from 'node:stream';
import { expect, test } from '@playwright/test';
import { watchThrough, watchWrites } from '../packet-writes';

// helpers

/** A stream that keeps what each of its writes was handed, its pieces apart, and lets go of one. */
const heldOf = ({ isJoining, isTold }: { isJoining: boolean; isTold: boolean }) => {
  const written: number[][] = [];
  const waiting: ((error?: Error) => void)[] = [];
  const told: number[] = [];
  const stream = new Writable({
    // oxlint-disable-next-line max-params, bead/options-last -- Node's own method, whatever it takes
    write: (chunk: Uint8Array, _encoding, callback) => {
      written.push([chunk.length]);
      waiting.push(callback);
    },
    ...(isJoining
      ? {
          writev: (chunks: { chunk: Uint8Array }[], callback: (error?: Error) => void) => {
            written.push(
              chunks.map(({ chunk }) => {
                return chunk.length;
              })
            );
            waiting.push(callback);
          },
        }
      : {}),
  });
  const writes = watchWrites(stream);

  return {
    /** Writes each packet of `packets`, given by its pieces' lengths, all in one turn. */
    ask: (packets: readonly (readonly number[])[]): void => {
      stream.cork();

      for (const [index, pieces] of packets.entries()) {
        if (isTold) {
          writes.begin();
        }

        for (const length of pieces) {
          stream.write(new Uint8Array(length));
        }

        writes.onceWritten(() => {
          told.push(index);
        });
      }

      stream.uncork();
    },
    letGo: (error?: Error): void => {
      waiting.shift()?.(error);
    },
    stream,
    told,
    written,
  };
};

// definition

test('writes each packet it is told of in a write of its own, begun once the one before is written', () => {
  const { ask, letGo, told, written } = heldOf({ isJoining: true, isTold: true });

  ask([[2, 3, 10], [2, 40], [2]]);
  expect(written).toEqual([[2, 3, 10]]);
  expect(told).toEqual([]);

  letGo();
  expect(written).toEqual([
    [2, 3, 10],
    [2, 40],
  ]);
  expect(told).toEqual([0]);

  // * one asked while another is written goes behind those already asked
  ask([[7]]);
  letGo();
  letGo();
  expect(written.slice(2)).toEqual([[2], [7]]);
  letGo();
  expect(told).toEqual([0, 1, 2, 0]);
});

test("leaves a stream's writes as they are where no packet is told, and tells each as its last byte is written", () => {
  // * a page's stream joins what waits
  const joined = heldOf({ isJoining: true, isTold: false });

  joined.ask([[2, 3], [2, 40], [2]]);
  expect(joined.written).toEqual([[2, 3, 2, 40, 2]]);
  expect(joined.told).toEqual([]);
  joined.letGo();
  expect(joined.told).toEqual([0, 1, 2]);

  // * the one of `ws` writes a chunk at a time
  const apart = heldOf({ isJoining: false, isTold: false });

  apart.ask([[2, 3], [4]]);
  apart.letGo();
  expect(apart.told).toEqual([]);
  apart.letGo();
  expect(apart.told).toEqual([0]);
  apart.letGo();
  expect(apart.told).toEqual([0, 1]);
  expect(apart.written).toEqual([[2], [3], [4]]);
});

test('tells no packet written once a write failed, and begins no other', () => {
  const { ask, letGo, stream, told, written } = heldOf({ isJoining: true, isTold: true });
  const failures: unknown[] = [];

  stream.on('error', (error) => {
    failures.push(error);
  });
  ask([
    [2, 3],
    [2, 4],
    [2, 5],
  ]);
  letGo();
  letGo(new Error('reset'));

  expect(told).toEqual([0]);
  expect(written).toEqual([
    [2, 3],
    [2, 4],
  ]);
  expect(stream.destroyed).toBe(true);
});

test('tells a packet written once the stream its own hands it to wrote it, whatever waits behind it', () => {
  const written: number[] = [];
  const waiting: (() => void)[] = [];
  const told: string[] = [];
  // * as MQTT.js's two in a page, the inner one waiting for its browser
  const inner = new Writable({
    highWaterMark: 16,
    // oxlint-disable-next-line max-params, bead/options-last -- Node's own method, whatever it takes
    write: (chunk: Uint8Array, _encoding, callback) => {
      written.push(chunk.length);
      waiting.push(callback);
    },
  });
  const stream = new Writable({
    objectMode: true,
    // oxlint-disable-next-line max-params, bead/options-last -- Node's own method, whatever it takes
    write: (chunk: Uint8Array, _encoding, callback) => {
      if (inner.write(chunk)) {
        callback();
      } else {
        inner.once('drain', callback);
      }
    },
  });
  const writes = watchThrough(stream, inner);
  const ask = (name: string, length: number): void => {
    stream.write(new Uint8Array(length));
    writes.onceWritten(() => {
      told.push(name);
    });
  };

  // * one its inner stream takes at once, and one past what it takes, corked as MQTT.js corks them
  stream.cork();
  ask('small', 4);
  ask('large', 32);
  ask('last', 4);
  stream.uncork();
  expect(told).toEqual([]);

  waiting.shift()?.();
  expect(told).toEqual(['small']);
  expect(written).toEqual([4, 32]);

  // * the next one is begun as this one is told, and is not waited for
  waiting.shift()?.();
  expect(told).toEqual(['small', 'large']);
  expect(written).toEqual([4, 32, 4]);

  waiting.shift()?.();
  expect(told).toEqual(['small', 'large', 'last']);
});
