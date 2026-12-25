// dependencies

import { expect, test } from '@playwright/test';
import { CloseCode } from '../parcel';
import {
  createBrokerParts,
  createBrokerSequence,
  createHeldBytes,
  gapOf,
  type IBrokerLoss,
  partsOf,
  SEQUENCE_VERDICTS,
} from '../sequence';
import { GenericError } from '../../transport/errors';
import { createTestClock, duesOn } from '../../transport/__tests__/fixtures';

// helpers

const bytesOf = (length: number, byte = 0x78): Uint8Array => {
  return new Uint8Array(length).fill(byte);
};

// definition

test.describe('broker sequence', () => {
  test("keeps no room for an envelope's parts once its envelope is whole or its parts let go", () => {
    const held = createHeldBytes(100);
    const parts = createBrokerParts(
      { held, slow: () => {} },
      {
        bodyGracePeriod: 5_000,
        clock: createTestClock(),
        maximumEnvelopePartsBytes: 100,
        minimumBodyBytesPerSecond: 240,
      }
    );

    expect(parts.add(bytesOf(40, 1), { isLast: false })).toEqual({ held: true });
    expect(parts.bytes).toBe(40);
    expect(held.held).toBe(40);
    expect(parts.add(bytesOf(20, 2), { isLast: true })).toEqual({
      credential: undefined,
      envelope: Uint8Array.from([...bytesOf(40, 1), ...bytesOf(20, 2)]),
    });
    expect({ bytes: parts.bytes, held: held.held }).toEqual({ bytes: 0, held: 0 });

    expect(parts.add(bytesOf(30, 3), { isLast: false })).toEqual({ held: true });
    parts.stop();
    expect({ bytes: parts.bytes, held: held.held }).toEqual({ bytes: 0, held: 0 });
  });

  test('hands parcels on in their order once each, drops a copy, and loses the connection at a gap', () => {
    const sequence = createBrokerSequence(2);

    expect(
      [2, 3, 3, 2, 4].map((each) => {
        return sequence.take(each);
      })
    ).toEqual([
      SEQUENCE_VERDICTS.NEXT,
      SEQUENCE_VERDICTS.NEXT,
      SEQUENCE_VERDICTS.COPY,
      SEQUENCE_VERDICTS.COPY,
      SEQUENCE_VERDICTS.NEXT,
    ]);
    expect(sequence.awaited).toBe(5);

    // * past the next one awaited is a loss, and nothing is held for it: the gap never fills
    expect(sequence.take(7)).toBe(SEQUENCE_VERDICTS.LOSS);
    expect(sequence.awaited).toBe(5);
    expect(gapOf({ awaited: 5, came: 7 })).toEqual({
      code: CloseCode.LOST,
      reason: 'a parcel lost: 5 was awaited, and 7 came',
    });

    // from 1 by default
    expect(createBrokerSequence().take(1)).toBe(SEQUENCE_VERDICTS.NEXT);
  });

  test('reassembles an envelope from its parts, and loses the connection past its bound, its budget or its rate', async () => {
    const clock = createTestClock();
    const held = createHeldBytes(100);
    const slowed: IBrokerLoss[] = [];
    const bounds = {
      bodyGracePeriod: 5_000,
      clock,
      maximumEnvelopePartsBytes: 64,
      minimumBodyBytesPerSecond: 240,
    };
    const slow = (loss: IBrokerLoss): void => {
      slowed.push(loss);
    };
    const parts = createBrokerParts({ held, slow }, bounds);

    // a DATA that is no part is handed on as it came, held nowhere
    expect(parts.add(bytesOf(3), { credential: 'Bearer x', isLast: true })).toEqual({
      credential: 'Bearer x',
      envelope: bytesOf(3),
    });
    expect(held.held).toBe(0);

    // * the credential of its first part, the envelope once its last came, its budget given back
    expect(parts.add(bytesOf(10, 1), { credential: 'Bearer y', isLast: false })).toEqual({
      held: true,
    });
    expect(held.held).toBe(10);
    expect(duesOn(clock)).toEqual([5_000]);
    expect(parts.add(bytesOf(5, 2), { isLast: false })).toEqual({ held: true });
    expect(parts.add(bytesOf(1, 3), { isLast: true })).toEqual({
      credential: 'Bearer y',
      envelope: Uint8Array.from([...bytesOf(10, 1), ...bytesOf(5, 2), 3]),
    });
    expect({ bytes: parts.bytes, held: held.held }).toEqual({ bytes: 0, held: 0 });
    expect(duesOn(clock)).toEqual([]);

    // a credential on a part past the first does not read: 1002, naming it
    parts.add(bytesOf(1), { isLast: false });
    expect(parts.add(bytesOf(1), { credential: 'Bearer z', isLast: true })).toEqual({
      lost: {
        code: CloseCode.PROTOCOL_ERROR,
        reason: 'a part past the first of an envelope carries a credential',
      },
    });
    expect(held.held).toBe(0);

    // past its bound: 1009, naming it
    parts.add(bytesOf(60), { isLast: false });
    expect(parts.add(bytesOf(5), { isLast: false })).toEqual({
      lost: {
        code: CloseCode.MESSAGE_TOO_BIG,
        reason: "an envelope's parts would pass maximumEnvelopePartsBytes, 64 bytes",
      },
    });
    expect(held.held).toBe(0);

    // past its participant's budget, which another connection's parts share: 4000, naming it
    const other = createBrokerParts({ held, slow }, bounds);

    other.add(bytesOf(60), { isLast: false });
    parts.add(bytesOf(10), { isLast: false });

    // * its last part charged as each before it
    expect(parts.add(bytesOf(35), { isLast: true })).toEqual({
      lost: {
        code: CloseCode.LOST,
        reason: "a part would pass its participant's heldBytesBudget, 100 bytes",
      },
    });
    expect(held.held).toBe(60);
    other.stop();
    expect(held.held).toBe(0);

    // slower than its rate once its grace passed, on the clock given: 4000, naming it
    parts.add(bytesOf(10), { isLast: false });
    await clock.tickAsync(4_999);
    expect(slowed).toEqual([]);
    await clock.tickAsync(1);
    expect(slowed).toEqual([
      {
        code: CloseCode.LOST,
        reason:
          "an envelope's parts came slower than minimumBodyBytesPerSecond, 240 bytes a second, past bodyGracePeriod, 5000 ms",
      },
    ]);
    expect(held.held).toBe(0);
  });

  test('writes 1 byte for a bound, a budget and a rate of 1', async () => {
    const clock = createTestClock();
    const held = createHeldBytes(1);
    const slowed: IBrokerLoss[] = [];
    const bounds = {
      bodyGracePeriod: 5_000,
      clock,
      maximumEnvelopePartsBytes: 1,
      minimumBodyBytesPerSecond: 1,
    };
    const slow = (loss: IBrokerLoss): void => {
      slowed.push(loss);
    };

    // past its participant's budget, which another connection's part holds whole
    const other = createBrokerParts({ held, slow }, bounds);

    other.add(bytesOf(1), { isLast: false });
    expect(createBrokerParts({ held, slow }, bounds).add(bytesOf(1), { isLast: false })).toEqual({
      lost: {
        code: CloseCode.LOST,
        reason: "a part would pass its participant's heldBytesBudget, 1 byte",
      },
    });
    other.stop();

    // past its bound
    const bounded = createBrokerParts({ held, slow }, bounds);

    bounded.add(bytesOf(1), { isLast: false });
    expect(bounded.add(bytesOf(1), { isLast: false })).toEqual({
      lost: {
        code: CloseCode.MESSAGE_TOO_BIG,
        reason: "an envelope's parts would pass maximumEnvelopePartsBytes, 1 byte",
      },
    });

    // slower than its rate once its grace passed
    createBrokerParts({ held, slow }, bounds).add(bytesOf(1), { isLast: false });
    await clock.tickAsync(5_000);
    expect(slowed).toEqual([
      {
        code: CloseCode.LOST,
        reason:
          "an envelope's parts came slower than minimumBodyBytesPerSecond, 1 byte a second, past bodyGracePeriod, 5000 ms",
      },
    ]);
  });

  test("cuts an envelope in parts each as large as the peer's bound lets it, the credential on the first alone", () => {
    const envelope = bytesOf(1_510);

    expect(
      partsOf(envelope, { credentialBytes: 0, room: 1_024 }).map(({ length }) => {
        return length;
      })
    ).toEqual([996, 514]);
    expect(
      partsOf(envelope, { credentialBytes: 15, room: 1_024 }).map(({ length }) => {
        return length;
      })
    ).toEqual([979, 531]);
    expect(partsOf(envelope, { credentialBytes: 0, room: 4_096 })).toEqual([envelope]);
    expect(() => {
      return partsOf(envelope, { credentialBytes: 1_000, room: 1_024 });
    }).toThrow(GenericError);
  });
});
