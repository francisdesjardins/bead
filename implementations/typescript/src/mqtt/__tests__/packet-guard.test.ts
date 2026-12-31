// ── MQTT packet guard ─────────────────────────────────────────────────────────

// The guard over a stream's `push`, played on a stub that records what it is handed and on a
// `net.Socket` of the loopback. The C# side's guard and the Rust side's reader, `mqtt::packets`,
// play the same sentences.

// dependencies

import { once } from 'node:events';
import { type AddressInfo, connect, createServer, type Socket } from 'node:net';
import { expect, test } from '@playwright/test';
import { VECTORS } from '../../envelope/__tests__/vectors';
import {
  guardPackets,
  type IAcknowledgement,
  type IGuardedStream,
  type IPacketGuard,
  type IPacketEnd,
} from '../packet-guard';

// constants

// a CONNACK of 0x00, Session Present 0 and no property
const CONNACK = Object.freeze([0x20, 0x03, 0x00, 0x00, 0x00]);
const PINGRESP = Object.freeze([0xd0, 0x00]);
// a PUBLISH's fixed header announcing 997 bytes: 1,000 in all
const ANNOUNCING_1000 = Object.freeze([0x32, 0xe5, 0x07]);

// helpers

/** What its guard tells of a packet of `size` bytes past a bound of `bound`. */
const pastOf = (size: number, bound: number): string => {
  return `a packet of ${String(size)} bytes, past its Maximum Packet Size, ${String(bound)} bytes`;
};

/**
 * A stream whose `push` records each chunk as it is handed, its CONNACK read already unless told, and
 * what its guard told: why it tripped, each refusal, and the packet that ended it.
 */
const guardedOf = (
  maximumPacketSize: number,
  options?: { isDropping?: (() => boolean) | undefined; isOpened?: boolean | undefined }
): IGuardedStream & {
  acknowledgements: IAcknowledgement[];
  ended: IPacketEnd[];
  guard: IPacketGuard;
  pushed: (Uint8Array | null)[];
  refusals: IAcknowledgement[];
  tripped: string[];
} => {
  const acknowledgements: IAcknowledgement[] = [];
  const ended: IPacketEnd[] = [];
  const pushed: (Uint8Array | null)[] = [];
  const refusals: IAcknowledgement[] = [];
  const tripped: string[] = [];
  const stream: IGuardedStream = {
    push: (chunk) => {
      pushed.push(chunk);

      return true;
    },
  };
  const guard = guardPackets(stream, {
    isDropping: options?.isDropping,
    maximumPacketSize,
    onAcknowledged: (acknowledgement) => {
      acknowledgements.push(acknowledgement);
    },
    onEnded: (end) => {
      ended.push(end);
    },
    onRefusal: (refusal) => {
      refusals.push(refusal);
    },
    onTripped: (reason) => {
      tripped.push(reason);
    },
  });

  if (options?.isOpened !== false) {
    stream.push(Uint8Array.from(CONNACK));
    pushed.length = 0;
  }

  return Object.assign(stream, { acknowledgements, ended, guard, pushed, refusals, tripped });
};

const isDropping = (): boolean => {
  return true;
};

const joinedOf = (chunks: (Uint8Array | null)[]): number[] => {
  return chunks.flatMap((chunk) => {
    return chunk === null ? [] : [...chunk];
  });
};

/** A Reason Code as the guard names it. */
const hexOf = (code: number): string => {
  return `0x${code.toString(16).padStart(2, '0').toUpperCase()}`;
};

/** A packet of `first` as its first byte and a body of `remaining` bytes, its length encoded. */
const packetOf = (first: number, remaining: number): Uint8Array => {
  const header = [first];
  let left = remaining;

  do {
    const digit = left % 128;

    left = Math.floor(left / 128);
    header.push(left > 0 ? digit | 0x80 : digit);
  } while (left > 0);

  const packet = new Uint8Array(header.length + remaining);

  packet.set(header);

  return packet;
};

const bytesOf = (chunks: (Uint8Array | null)[]): (number[] | null)[] => {
  return chunks.map((chunk) => {
    return chunk === null ? null : [...chunk];
  });
};

// definition

test.describe('guardPackets', () => {
  test('refuses a packet past its bound as its Remaining Length is read', async () => {
    // past 999, refused at its length; nothing of it handed on
    const past = guardedOf(999);

    expect(past.push(Uint8Array.from(ANNOUNCING_1000))).toBe(false);
    expect(past.pushed).toEqual([]);
    expect(past.tripped).toEqual([pastOf(1_000, 999)]);

    // its stop's DISCONNECT written: read on, every byte dropped and none judged
    const stopping = guardedOf(999, { isDropping });

    expect(stopping.push(Uint8Array.from(ANNOUNCING_1000))).toBe(true);
    expect(stopping.push(Uint8Array.from([...PINGRESP, ...ANNOUNCING_1000]))).toBe(true);
    expect(stopping.pushed).toEqual([]);
    expect(stopping.tripped).toEqual([]);

    // within 1,000, its body awaited, then the next packet judged
    const within = guardedOf(1_000);
    const header = Uint8Array.from(ANNOUNCING_1000);
    // its topic and its Packet Identifier no zero
    const body = new Uint8Array(997).fill(1);
    const next = Uint8Array.from(PINGRESP);

    within.push(header);
    within.push(body);
    within.push(next);
    expect(within.pushed).toEqual([header, body, next]);
    expect(within.pushed[1]).toBe(body);
    expect(within.tripped).toEqual([]);

    // * one byte a read: what came before its length is whole handed on as it came, its last
    // byte and every one after it withheld
    const split = guardedOf(999);

    for (const byte of [...ANNOUNCING_1000, 0x00, 0x00]) {
      split.push(Uint8Array.of(byte));
    }

    split.push(null);
    expect(bytesOf(split.pushed)).toEqual([[0x32], [0xe5], null]);
    expect(split.tripped).toEqual([pastOf(1_000, 999)]);

    // a packet within its bound then that header, in one read: the first handed on whole
    const joined = guardedOf(999);

    joined.push(Uint8Array.from([...PINGRESP, ...ANNOUNCING_1000, 0x00]));
    expect(bytesOf(joined.pushed)).toEqual([[...PINGRESP]]);
    expect(joined.tripped).toEqual([pastOf(1_000, 999)]);

    // over a socket of the loopback, the stream MQTT.js reads over TCP
    const server = createServer();

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');

    try {
      const accepted = once(server, 'connection') as Promise<[Socket]>;
      const socket = connect((server.address() as AddressInfo).port, '127.0.0.1');
      const received: number[] = [];
      const sizes: string[] = [];

      guardPackets(socket, {
        maximumPacketSize: 999,
        onEnded: () => {
          // no packet of this read ends its link
        },
        onTripped: (reason) => {
          sizes.push(reason);
          socket.destroy();
        },
      });
      socket.on('data', (chunk: Uint8Array) => {
        received.push(...chunk);
      });

      const [peer] = await accepted;

      peer.on('error', () => {
        // the guarded end destroyed it
      });
      peer.write(Uint8Array.from([...CONNACK, ...PINGRESP, ...ANNOUNCING_1000]));
      peer.write(new Uint8Array(997));
      await once(socket, 'close');
      expect(received).toEqual([...CONNACK, ...PINGRESP]);
      expect(sizes).toEqual([pastOf(1_000, 999)]);
      peer.destroy();
    } finally {
      server.close();
    }
  });

  test('refuses a packet past its bound whatever its kind', () => {
    // a CONNACK, a PUBLISH, a PINGRESP or a DISCONNECT, the length alone judged
    for (const first of [0x20, 0x34, 0xd0, 0xe0]) {
      const guarded = guardedOf(1_100);

      guarded.push(packetOf(first, 1_098));
      expect(guarded.pushed).toEqual([]);
      expect(guarded.tripped).toEqual([pastOf(1_101, 1_100)]);
      expect(guarded.ended).toEqual([]);
    }
  });

  test("plays mqttFirstBytes: each first byte a client reads or refuses, by its packet's type and flags", () => {
    expect(VECTORS.mqttFirstBytes).toHaveLength(16);

    for (const { flags, packet, type } of VECTORS.mqttFirstBytes) {
      for (let flag = 0; flag < 16; flag += 1) {
        const first = (type << 4) | flag;
        const guarded = guardedOf(1_100);

        guarded.push(Uint8Array.of(...PINGRESP, first));

        if (flags.includes(flag)) {
          // * a DISCONNECT's bytes are withheld, its end told once it came whole
          expect(joinedOf(guarded.pushed), hexOf(first)).toEqual(
            type === 14 ? [...PINGRESP] : [...PINGRESP, first]
          );
          expect(guarded.tripped, hexOf(first)).toEqual([]);
        } else {
          // * at that byte, its Remaining Length unread, what came before it handed on
          expect(joinedOf(guarded.pushed), hexOf(first)).toEqual([...PINGRESP]);
          expect(guarded.tripped).toEqual([
            `${packet} (first byte ${hexOf(first)}), which its client does not read`,
          ]);
          expect(guarded.push(Uint8Array.from(PINGRESP))).toBe(false);
          expect(guarded.pushed).toHaveLength(1);
        }
      }
    }
  });

  test('refuses a CONNACK of a reserved flag set, whatever its Session Present and its code, at its flags', () => {
    for (const bytes of [
      [0x20, 0x03, 0x02, 0x00, 0x00],
      [0x20, 0x03, 0x81, 0x00, 0x00],
      [0x20, 0x03, 0x02, 0x87, 0x00],
    ]) {
      const guarded = guardedOf(1_100, { isOpened: false });

      for (const byte of bytes) {
        guarded.push(Uint8Array.of(byte));
      }

      expect(joinedOf(guarded.pushed)).toEqual([0x20, 0x03]);
      expect(guarded.tripped).toEqual(["a malformed packet: a CONNACK's reserved flags set"]);
    }
  });

  test('tells a DISCONNECT, or a first packet that is no CONNACK, once whole, by its Reason Code alone, handing on what came before it and nothing after', () => {
    const cases = [
      { bytes: [0xe0, 0x00], code: 0x00 },
      { bytes: [0xe0, 0x01, 0x8e], code: 0x8e },
      { bytes: [0xe0, 0x02, 0x8b, 0x00], code: 0x8b },
      // * its body past its code, whatever it holds: a Property Length past it, a property no
      // DISCONNECT has, one twice, a Reason String of no UTF-8
      { bytes: [0xe0, 0x02, 0x8e, 0x05], code: 0x8e },
      { bytes: [0xe0, 0x05, 0x8e, 0x03, 0x24, 0x01, 0x00], code: 0x8e },
      { bytes: [0xe0, 0x0c, 0x8e, 0x0a, 0x11, 0, 0, 0, 0, 0x11, 0, 0, 0, 0], code: 0x8e },
      { bytes: [0xe0, 0x07, 0x8e, 0x05, 0x1f, 0x00, 0x02, 0xc3, 0x28], code: 0x8e },
      // its Remaining Length over two bytes
      { bytes: [...packetOf(0xe0, 200)], code: 0x00 },
    ];

    for (const { bytes, code } of cases) {
      const whole = guardedOf(1_100);

      expect(whole.push(Uint8Array.from([...PINGRESP, ...bytes, ...PINGRESP]))).toBe(true);
      expect(whole.ended).toEqual([{ code, isFirst: false }]);
      expect(joinedOf(whole.pushed)).toEqual([...PINGRESP]);
      expect(whole.guard.handed).toBe(2);
      expect(whole.push(Uint8Array.from([0x36, 0x00]))).toBe(true);
      expect(whole.tripped).toEqual([]);
      expect(joinedOf(whole.pushed)).toEqual([...PINGRESP]);

      // a byte a read, nothing of it handed on, and as its stream's first packet
      for (const isOpened of [true, false]) {
        const split = guardedOf(1_100, { isOpened });

        for (const [index, byte] of bytes.entries()) {
          expect(split.ended, String(index)).toEqual([]);
          split.push(Uint8Array.of(byte));
        }

        expect(split.ended).toEqual([{ code, isFirst: !isOpened }]);
        expect(split.pushed).toEqual([]);
        expect(split.guard.handed).toBe(isOpened ? 1 : 0);
      }
    }

    // another packet than a CONNACK, first: whatever it is, once whole
    for (const bytes of [
      [...PINGRESP],
      [0x40, 0x03, 0x00, 0x01, 0x95],
      // * its code one its table does not name, unread
      [0x40, 0x03, 0x00, 0x01, 0x01],
      [0x90, 0x04, 0x00, 0x01, 0x00, 0x01],
      [...packetOf(0x30, 9)],
    ]) {
      const first = guardedOf(1_100, { isOpened: false });

      first.push(Uint8Array.from([...bytes, ...CONNACK]));
      expect(first.ended).toEqual([{ code: undefined, isFirst: true }]);
      expect(first.pushed).toEqual([]);
      expect(first.tripped).toEqual([]);
    }
  });

  test('reads a packet at its bound, and the next in the same read, as they came', () => {
    // 1,100 bytes in all, then a PINGRESP, in one read
    const guarded = guardedOf(1_100);
    const atBound = packetOf(0x30, 1_097);
    const read = new Uint8Array(atBound.length + PINGRESP.length);

    read.set(atBound);
    read.set(PINGRESP, atBound.length);
    expect(atBound.length).toBe(1_100);
    guarded.push(read);
    guarded.push(null);
    expect(guarded.pushed).toEqual([atBound, Uint8Array.from(PINGRESP), null]);
    expect(guarded.guard.handed).toBe(3);
    expect(guarded.guard.messages).toBe(1);
    expect(guarded.tripped).toEqual([]);

    // * a Remaining Length still continuing at its fourth byte, malformed: handed on, and nothing
    // more judged, left to its library
    const malformed = guardedOf(1_100);
    const five = Uint8Array.of(0x30, 0x80, 0x80, 0x80, 0x80, 0x01);
    const after = Uint8Array.from(ANNOUNCING_1000);

    malformed.push(five);
    malformed.push(after);
    expect(malformed.pushed).toEqual([five, after]);
    expect(malformed.tripped).toEqual([]);
  });

  test('hands on a code of 0x80 or more its table does not name as 0x80, telling its own, whole or a byte a read', () => {
    // * a PUBACK of 0x95, as Mosquitto 2.1.4 sends one past its message_size_limit; a SUBACK of
    // 0x95 with a Reason String; an UNSUBACK of 0xFF
    const cases = [
      { bytes: [0x40, 0x03, 0x00, 0x07, 0x95], code: 0x95, identifier: 7, type: 4 },
      {
        bytes: [0x90, 0x09, 0x01, 0x02, 0x05, 0x1f, 0x00, 0x02, 0x6e, 0x6f, 0x95],
        code: 0x95,
        identifier: 258,
        type: 9,
      },
      { bytes: [0xb0, 0x04, 0x00, 0x03, 0x00, 0xff], code: 0xff, identifier: 3, type: 11 },
    ] as const;

    for (const { bytes, code, identifier, type } of cases) {
      const expected = [...bytes.slice(0, -1), 0x80];
      // whole, in one read, the next packet judged after it
      const whole = guardedOf(1_100);
      const read = Uint8Array.from([...bytes, ...PINGRESP]);

      whole.push(read);
      expect(whole.pushed).toHaveLength(2);
      expect(joinedOf(whole.pushed)).toEqual([...expected, ...PINGRESP]);
      expect(whole.refusals).toEqual([{ code, identifier, type }]);
      expect(whole.tripped).toEqual([]);

      // a byte a read: told as its code comes, that byte handed on as 0x80
      const split = guardedOf(1_100);

      for (const byte of bytes) {
        split.push(Uint8Array.of(byte));
      }

      expect(joinedOf(split.pushed)).toEqual(expected);
      expect(split.refusals).toEqual([{ code, identifier, type }]);
      expect(split.tripped).toEqual([]);
    }

    // a code its table names passes untouched, 0x80 or more among it, and nothing is told
    const named = guardedOf(1_100);
    const read = Uint8Array.of(0x40, 0x03, 0x00, 0x01, 0x87, 0x90, 0x04, 0x00, 0x02, 0x00, 0x01);

    named.push(read);
    expect(named.pushed).toHaveLength(2);
    expect(joinedOf(named.pushed)).toEqual([
      0x40, 0x03, 0x00, 0x01, 0x87, 0x90, 0x04, 0x00, 0x02, 0x00, 0x01,
    ]);
    expect(named.refusals).toEqual([]);
    expect(named.tripped).toEqual([]);
  });

  test('trips on an acknowledgement of a code under 0x80 its table does not name, or of a count of codes other than one, handing on what came before it', () => {
    const unnamed = 'a Reason Code its table does not name';
    const cases = [
      { bytes: [0x40, 0x03, 0x00, 0x01, 0x01], reason: `a PUBACK of 0x01, ${unnamed}` },
      { bytes: [0x90, 0x04, 0x00, 0x01, 0x00, 0x03], reason: `a SUBACK of 0x03, ${unnamed}` },

      { bytes: [0xb0, 0x04, 0x00, 0x01, 0x00, 0x01], reason: `an UNSUBACK of 0x01, ${unnamed}` },
      // * a count other than one, whatever its codes
      {
        bytes: [0x90, 0x05, 0x00, 0x01, 0x00, 0x01, 0x01],
        reason: 'a SUBACK of 2 Reason Codes for one filter',
      },
      {
        bytes: [0x90, 0x05, 0x00, 0x01, 0x00, 0x01, 0x87],
        reason: 'a SUBACK of 2 Reason Codes for one filter',
      },
      {
        bytes: [0xb0, 0x05, 0x00, 0x01, 0x00, 0x00, 0x11],
        reason: 'an UNSUBACK of 2 Reason Codes for one filter',
      },
      { bytes: [0x90, 0x03, 0x00, 0x01, 0x00], reason: 'a SUBACK of no Reason Code' },
      { bytes: [0xb0, 0x03, 0x00, 0x01, 0x00], reason: 'an UNSUBACK of no Reason Code' },
      // ! no Property Length at all, which mqtt-packet reads as granting nothing
      { bytes: [0xb0, 0x02, 0x00, 0x01], reason: 'an UNSUBACK of no Reason Code' },
      // ! a Property Length still continuing at its body's last byte, which mqtt-packet, given no
      // byte after it, reads as granting nothing
      { bytes: [0x90, 0x03, 0x00, 0x01, 0x80], reason: 'a SUBACK of no Reason Code' },
      { bytes: [0xb0, 0x03, 0x00, 0x01, 0x80], reason: 'an UNSUBACK of no Reason Code' },
    ];

    for (const { bytes, reason } of cases) {
      // behind a PINGRESP and ahead of a PUBLISH in one read: the PINGRESP alone handed on, and
      // nothing after
      const whole = guardedOf(1_100);

      expect(whole.push(Uint8Array.from([...PINGRESP, ...bytes, 0x30, 0x00]))).toBe(false);
      expect(bytesOf(whole.pushed), reason).toEqual([[...PINGRESP]]);
      expect(whole.tripped).toEqual([reason]);
      whole.push(Uint8Array.from(PINGRESP));
      expect(whole.pushed).toHaveLength(1);
      expect(whole.refusals).toEqual([]);

      // the same, its stop's DISCONNECT written: read on, every byte dropped and none judged
      const stopping = guardedOf(1_100, { isDropping });

      expect(stopping.push(Uint8Array.from([...PINGRESP, ...bytes, 0x30, 0x00]))).toBe(true);
      expect(stopping.push(Uint8Array.from([...PINGRESP, ...bytes]))).toBe(true);
      expect(stopping.pushed, reason).toEqual([]);
      expect(stopping.tripped, reason).toEqual([]);

      // a byte a read: the bytes before the one that trips handed on, none from it
      const split = guardedOf(1_100);

      for (const byte of bytes) {
        split.push(Uint8Array.of(byte));
      }

      const handed = joinedOf(split.pushed);

      expect(split.tripped, reason).toEqual([reason]);
      expect(handed.length, reason).toBeLessThan(bytes.length);
      expect(handed).toEqual(bytes.slice(0, handed.length));
    }
  });

  test('trips on malformed SUBACK and UNSUBACK properties before telling their Reason Codes', () => {
    const malformed = [
      [0x05, 0x01], // Property Length past the packet
      [0x80, 0x80, 0x80, 0x80, 0x01], // fifth Property Length digit
      [0x80, 0x00, 0x01], // non-minimal Property Length
      [0x02, 0x7f, 0x00, 0x01], // undefined property
      [0x06, 0x1f, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x01], // repeated Reason String
      [0x04, 0x1f, 0x00, 0x05, 0x61, 0x01], // string length past the packet
      [0x05, 0x1f, 0x00, 0x02, 0xc3, 0x28, 0x01], // ill-formed UTF-8
      [0x04, 0x1f, 0x00, 0x01, 0x00, 0x01], // U+0000
      [0x04, 0x26, 0x00, 0x01, 0x61, 0x01], // User Property with no value
      [0x06, 0x26, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01], // U+0000 in a User Property value
    ];

    for (const [first, name] of [
      [0x90, 'a SUBACK'],
      [0xb0, 'an UNSUBACK'],
    ] as const) {
      for (const tail of malformed) {
        const read = [first, 2 + tail.length, 0x00, 0x01, ...tail];

        for (const chunks of [
          [read],
          Array.from(read, (byte) => {
            return [byte];
          }),
        ]) {
          const guarded = guardedOf(1_100);

          for (const chunk of chunks) {
            guarded.push(Uint8Array.from(chunk));
          }

          guarded.push(Uint8Array.from(PINGRESP));
          expect(guarded.tripped).toEqual([`a malformed packet: ${name}'s properties`]);
          expect(guarded.guard.handed).toBe(1);
          expect(guarded.acknowledgements).toEqual([]);
        }
      }
    }
  });

  test('hands on one Reason String and repeated User Properties in a split SUBACK or UNSUBACK', () => {
    const properties = [
      0x26, 0x00, 0x01, 0x61, 0x00, 0x00, 0x1f, 0x00, 0x03, 0xef, 0xbb, 0xbf, 0x26, 0x00, 0x01,
      0x61, 0x00, 0x02, 0xc3, 0xa9,
    ];

    for (const [type, code] of [
      [9, 0x01],
      [11, 0x00],
    ] as const) {
      const bytes = [
        type << 4,
        4 + properties.length,
        0x00,
        0x01,
        properties.length,
        ...properties,
        code,
      ];
      const guarded = guardedOf(1_100);

      for (const byte of bytes) {
        guarded.push(Uint8Array.of(byte));
      }

      expect(joinedOf(guarded.pushed)).toEqual(bytes);
      expect(guarded.tripped).toEqual([]);
      expect(guarded.acknowledgements).toEqual([{ type, code, identifier: 1 }]);
    }

    // Two digits of Property Length, with a User Property whose value is 128 bytes.
    const long = [
      0x90,
      0x8a,
      0x01,
      0x00,
      0x01,
      0x85,
      0x01,
      0x26,
      0x00,
      0x00,
      0x00,
      0x80,
      ...Array<number>(128).fill(0x61),
      0x01,
    ];
    const guarded = guardedOf(1_100);

    for (const byte of long) {
      guarded.push(Uint8Array.of(byte));
    }

    expect(joinedOf(guarded.pushed)).toEqual(long);
    expect(guarded.tripped).toEqual([]);
    expect(guarded.acknowledgements).toEqual([{ type: 9, code: 1, identifier: 1 }]);
  });

  test('trips on a packet too short for its Packet Identifier, and on a Packet Identifier of 0', () => {
    const short = (name: string): string => {
      return `a malformed packet: ${name} too short for its Packet Identifier`;
    };
    const zero = 'a malformed packet: a Packet Identifier of 0';
    const cases = [
      { bytes: [0x40, 0x00], reason: short('a PUBACK') },
      { bytes: [0x40, 0x01, 0x00], reason: short('a PUBACK') },
      { bytes: [0x62, 0x00], reason: short('a PUBREL') },
      { bytes: [0x62, 0x01, 0x00], reason: short('a PUBREL') },
      // a PUBLISH of QoS 1 of a Topic Length cut, then on the topic x of no identifier, and of one byte
      { bytes: [0x32, 0x01, 0x00], reason: short('a PUBLISH') },
      { bytes: [0x32, 0x03, 0x00, 0x01, 0x78], reason: short('a PUBLISH') },
      { bytes: [0x32, 0x04, 0x00, 0x01, 0x78, 0x00], reason: short('a PUBLISH') },
      { bytes: [0x40, 0x02, 0x00, 0x00], reason: zero },
      { bytes: [0x62, 0x02, 0x00, 0x00], reason: zero },
      { bytes: [0x90, 0x04, 0x00, 0x00, 0x00, 0x01], reason: zero },
      { bytes: [0xb0, 0x04, 0x00, 0x00, 0x00, 0x00], reason: zero },
      // a PUBLISH of QoS 1 and one of QoS 2, on the topic x
      { bytes: [0x32, 0x06, 0x00, 0x01, 0x78, 0x00, 0x00, 0x00], reason: zero },
      { bytes: [0x34, 0x06, 0x00, 0x01, 0x78, 0x00, 0x00, 0x00], reason: zero },
    ];

    for (const { bytes, reason } of cases) {
      // whole, then a byte at a time
      for (const reads of [
        [bytes],
        bytes.map((byte) => {
          return [byte];
        }),
      ]) {
        const guarded = guardedOf(1_100);

        for (const read of reads) {
          guarded.push(Uint8Array.from(read));
        }

        expect(guarded.tripped, hexOf(bytes[0] ?? 0)).toEqual([reason]);
        // its CONNACK alone
        expect(guarded.guard.handed).toBe(1);
      }
    }

    // and nothing on a PUBLISH of QoS 1 of an identifier, nor on one of QoS 0, which holds none
    for (const bytes of [
      [0x32, 0x06, 0x00, 0x01, 0x78, 0x00, 0x01, 0x00],
      [0x30, 0x06, 0x00, 0x01, 0x78, 0x00, 0x00, 0x00],
    ]) {
      const guarded = guardedOf(1_100);

      guarded.push(Uint8Array.from(bytes));
      expect(joinedOf(guarded.pushed)).toEqual(bytes);
      expect(guarded.tripped).toEqual([]);
    }
  });

  test("plays mqttAcknowledgementCodes: each code of a PUBACK, a SUBACK and an UNSUBACK named, refused or unreadable, as its packet's table says", () => {
    expect(VECTORS.mqttAcknowledgementCodes).toHaveLength(3);

    for (const { name, named, packet, type } of VECTORS.mqttAcknowledgementCodes) {
      for (let code = 0x00; code <= 0xff; code += 1) {
        const guarded = guardedOf(1_100);
        // its identifier 0x0102, and a Property Length of 0 before a SUBACK's or an UNSUBACK's code
        const bytes =
          type === 4
            ? [type << 4, 0x03, 0x01, 0x02, code]
            : [type << 4, 0x04, 0x01, 0x02, 0x00, code];
        const label = `${name}: ${hexOf(code)}`;

        guarded.push(Uint8Array.from(bytes));

        if (named.includes(code)) {
          expect(joinedOf(guarded.pushed), label).toEqual(bytes);
          expect(guarded.refusals, label).toEqual([]);
          expect(guarded.tripped, label).toEqual([]);
        } else if (code >= 0x80) {
          expect(joinedOf(guarded.pushed), label).toEqual([...bytes.slice(0, -1), 0x80]);
          expect(guarded.refusals, label).toEqual([{ code, identifier: 0x0102, type }]);
          expect(guarded.tripped, label).toEqual([]);
        } else {
          expect(guarded.pushed, label).toEqual([]);
          expect(guarded.tripped, label).toEqual([
            `${packet === 'UNSUBACK' ? 'an' : 'a'} ${packet} of ${hexOf(code)}, a Reason Code its table does not name`,
          ]);
        }
      }
    }
  });
});
