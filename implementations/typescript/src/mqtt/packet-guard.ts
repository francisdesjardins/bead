// ── MQTT packet guard ─────────────────────────────────────────────────────────

// dependencies

import { byteCountOf } from '../transport/errors';
import {
  ACKNOWLEDGEMENT_TYPES,
  ACKNOWLEDGEMENT_VERDICTS,
  type AcknowledgementType,
  acknowledgementVerdictOf,
  CONNACK_RESERVED_MASK,
  CONNACK,
  CONTINUATION_BIT,
  DIGIT_MASK,
  DIGIT_RADIX,
  DISCONNECT,
  firstByteRefusalOf,
  LONGEST_VARIABLE_BYTE_INTEGER,
  PACKET_TYPE_SHIFT,
  UNSPECIFIED_ERROR,
} from './packets';

// interfaces

/** A stream whose received bytes come through its own `push`, as a Node `Readable`'s do. */
export interface IGuardedStream {
  push(chunk: Uint8Array | null, encoding?: string): boolean;
}

/** An acknowledgement as it is read, its Reason Code its broker's own. */
export interface IAcknowledgement {
  code: number;
  /** Its Packet Identifier. */
  identifier: number;
  /** Its packet type: 4, a PUBACK; 9, a SUBACK; 11, an UNSUBACK. */
  type: AcknowledgementType;
}

/** A packet that ends its link by what it is, once it came whole. */
export interface IPacketEnd {
  /** A DISCONNECT's Reason Code, 0x00 where it holds none; none for any other packet. */
  code: number | undefined;
  /** Whether it is its stream's first packet, where a CONNACK comes. */
  isFirst: boolean;
}

export interface IPacketGuardOptions {
  /**
   * Whether each byte is dropped as it comes, nothing of it judged or handed on, its stream read on
   * to its end: `false` unless told. Once `true`, it stays so.
   */
  isDropping?: (() => boolean) | undefined;
  /** The largest packet it lets through, in bytes: its participant's own Maximum Packet Size. */
  maximumPacketSize: number;
  /**
   * Told once, a DISCONNECT, or a first packet that is no CONNACK, whatever its body holds past its
   * Reason Code: what came before it handed on already, nothing after it ever.
   */
  onEnded: (end: IPacketEnd) => void;
  /** Told each refusal its table does not name, before its packet is handed on. */
  onRefusal?: ((refusal: IAcknowledgement) => void) | undefined;
  /**
   * Told each acknowledgement's Reason Code as it is read, ahead of a message its library still
   * holds before it.
   */
  onAcknowledged?: ((acknowledgement: IAcknowledgement) => void) | undefined;
  /**
   * Told once, with what its broker sent: `a packet of N bytes, past its Maximum Packet Size, M
   * bytes`, `an AUTH (first byte 0xF0), which its client does not read`, `a malformed packet: a
   * CONNACK's reserved flags set`, `a PUBACK of 0x01, a Reason Code its table does not name`, `a
   * SUBACK of 2 Reason Codes for one filter`, `an UNSUBACK of no Reason Code`.
   */
  onTripped: (reason: string) => void;
}

export interface IPacketGuard {
  /** The packets it handed on whole. */
  readonly handed: number;
}

// an acknowledgement's body, followed byte by byte but for its properties
interface IAcknowledgementBody {
  readonly type: AcknowledgementType;
  /** Its Remaining Length. */
  readonly length: number;
  /** The bytes of its body read so far. */
  offset: number;
  identifier: number;
  /** What its next byte is. */
  phase: 'code' | 'identifier' | 'property-length';
  /** Its Property Length as read so far, and how many of its digits came. */
  propertyLength: number;
  propertyDigits: number;
  /** Its properties' bytes still to pass before its Reason Code. */
  skip: number;
}

// what a byte of an acknowledgement says: nothing yet, its judgment done, a length it cannot
// follow, or why it trips
type Said =
  | { readonly kind: 'judged' | 'more' | 'unjudged' }
  | { readonly kind: 'tripped'; readonly reason: string };

// constants

// a Packet Identifier, a Two Byte Integer
const IDENTIFIER_BYTES = 2;
const BYTE = 256;

const MORE: Said = Object.freeze({ kind: 'more' });
const JUDGED: Said = Object.freeze({ kind: 'judged' });
const UNJUDGED: Said = Object.freeze({ kind: 'unjudged' });

const NAMES: Readonly<Record<AcknowledgementType, string>> = Object.freeze({
  [ACKNOWLEDGEMENT_TYPES.PUBACK]: 'a PUBACK',
  [ACKNOWLEDGEMENT_TYPES.SUBACK]: 'a SUBACK',
  [ACKNOWLEDGEMENT_TYPES.UNSUBACK]: 'an UNSUBACK',
});

// helpers

const isAcknowledgement = (type: number): type is AcknowledgementType => {
  return (
    type === ACKNOWLEDGEMENT_TYPES.PUBACK ||
    type === ACKNOWLEDGEMENT_TYPES.SUBACK ||
    type === ACKNOWLEDGEMENT_TYPES.UNSUBACK
  );
};

const trippedBy = (reason: string): Said => {
  return { kind: 'tripped', reason };
};

const countOf = (type: AcknowledgementType, count: number): string => {
  return `${NAMES[type]} of ${count === 0 ? 'no Reason Code' : `${String(count)} Reason Codes for one filter`}`;
};

const bodyOf = (type: AcknowledgementType, length: number): IAcknowledgementBody => {
  return {
    identifier: 0,
    length,
    offset: 0,
    phase: 'identifier',
    propertyDigits: 0,
    propertyLength: 0,
    skip: 0,
    type,
  };
};

// a SUBACK's or an UNSUBACK's Property Length, digit by digit: its count of codes judged as it ends
const propertyDigitOf = (judged: IAcknowledgementBody, digit: number): Said => {
  judged.propertyLength += (digit & DIGIT_MASK) * DIGIT_RADIX ** judged.propertyDigits;
  judged.propertyDigits += 1;

  if ((digit & CONTINUATION_BIT) !== 0) {
    // ! one still continuing at its body's last byte leaves no room for a code, and mqtt-packet,
    // given no byte after it, reads it as granting nothing; a fifth digit is the library's to refuse
    if (judged.offset === judged.length) {
      return trippedBy(countOf(judged.type, 0));
    }

    return judged.propertyDigits === LONGEST_VARIABLE_BYTE_INTEGER ? UNJUDGED : MORE;
  }

  const count = judged.length - judged.offset - judged.propertyLength;

  if (count < 0) {
    return UNJUDGED;
  }

  if (count !== 1) {
    return trippedBy(countOf(judged.type, count));
  }

  judged.phase = 'code';
  judged.skip = judged.propertyLength;

  return MORE;
};

// * an acknowledgement's Reason Code, judged by its table: a refusal its table does not name
// written over in place, and told
const codeOf = (
  judged: IAcknowledgementBody,
  {
    at,
    chunk,
    onRefusal,
    onAcknowledged,
  }: { at: number; chunk: Uint8Array } & Pick<IPacketGuardOptions, 'onRefusal' | 'onAcknowledged'>
): Said => {
  const code = chunk[at] ?? 0;
  const verdict = acknowledgementVerdictOf(judged.type, code);

  if (verdict === ACKNOWLEDGEMENT_VERDICTS.UNREADABLE) {
    return trippedBy(
      `${NAMES[judged.type]} of 0x${code.toString(16).padStart(2, '0').toUpperCase()}, a Reason Code its table does not name`
    );
  }

  onAcknowledged?.({ code, identifier: judged.identifier, type: judged.type });

  if (verdict === ACKNOWLEDGEMENT_VERDICTS.REFUSAL) {
    // ! mqtt-packet refuses a code outside its tables, and the link with it: the library reads
    // 0x80, which every table names, and `onRefusal` hears the broker's own
    chunk[at] = UNSPECIFIED_ERROR;
    onRefusal?.({ code, identifier: judged.identifier, type: judged.type });
  }

  return JUDGED;
};

// one byte of an acknowledgement's body, its identifier, Property Length or Reason Code
const stepOf = (
  judged: IAcknowledgementBody,
  context: { at: number; chunk: Uint8Array } & Pick<
    IPacketGuardOptions,
    'onRefusal' | 'onAcknowledged'
  >
): Said => {
  const byte = context.chunk[context.at] ?? 0;

  judged.offset += 1;

  switch (judged.phase) {
    case 'identifier':
      judged.identifier = judged.identifier * BYTE + byte;

      // * a PUBACK's code follows its identifier; a SUBACK's and an UNSUBACK's, their properties
      if (judged.offset === IDENTIFIER_BYTES) {
        // * a PUBACK of no Reason Code is one of 0x00 (MQTT 5.0 §3.4.2.1)
        if (judged.length === IDENTIFIER_BYTES) {
          context.onAcknowledged?.({ code: 0, identifier: judged.identifier, type: judged.type });

          return JUDGED;
        }

        judged.phase = judged.type === ACKNOWLEDGEMENT_TYPES.PUBACK ? 'code' : 'property-length';
      }

      return MORE;
    case 'property-length':
      return propertyDigitOf(judged, byte);
    case 'code':
      return codeOf(judged, context);
  }
};

// definition

/**
 * `stream`, each packet it receives judged as it comes (spec 15.29) and handed on apart, holding no
 * byte, so that its library handles a packet before it parses the next (spec 15.26):
 *
 * - at its first byte, by its type and its flags (`mqttFirstBytes`): one its client does not read
 *   trips;
 * - at its fixed header's Remaining Length, before any byte of its body, its size counted
 *   `1 + v(R) + R` as spec 15.30 counts one: one past `maximumPacketSize`, of whatever kind, trips;
 * - a PUBACK, a SUBACK or an UNSUBACK at its Reason Code, by its packet's table
 *   (`mqttAcknowledgementCodes`): a code of 0x80 or more its table does not name is handed on as
 *   0x80 and told to `onRefusal`; one under 0x80 its table does not name trips, and so does a
 *   SUBACK or an UNSUBACK whose count of codes is not one, as its Property Length ends;
 * - a CONNACK at its acknowledge flags: one of a reserved bit set trips;
 * - a DISCONNECT, or a first packet that is no CONNACK, once whole: told to `onEnded` by its Reason
 *   Code alone, whatever follows that code.
 *
 * A packet that trips tells `onTripped` why, and every later chunk is dropped, so that nothing of it
 * reaches the library; one told to `onEnded` does too, its stream read on to its end. Its library may
 * not have handled yet what came before either: `handed` says how many packets it was given whole. A
 * length it cannot follow — a Remaining Length or a Property Length still continuing at its fourth
 * byte, or a Property Length past its body — is left to the library, which refuses it, its link then
 * lost: nothing more is judged on that stream. It arms no timer and writes nothing; its end,
 * `push(null)`, always passes.
 */
export const guardPackets = (
  stream: IGuardedStream,
  options: IPacketGuardOptions
): IPacketGuard => {
  const { isDropping, maximumPacketSize, onEnded, onRefusal, onAcknowledged, onTripped } = options;
  const push = stream.push.bind(stream);
  // * MQTT 5.0 §2.1.4: a first byte, then a Remaining Length of one to four bytes (§1.5.5), then
  // that many bytes
  let header = 0;
  let first = 0;
  let length = 0;
  // the bytes of a body still to pass, and the acknowledgement it is, while one is judged
  let body = 0;
  let judged: IAcknowledgementBody | undefined;
  // whether the body still to pass is a CONNACK's
  let isConnack = false;
  // whether its first CONNACK came, and whether the packet read is one that ends its link, with the
  // first byte of its body
  let isOpened = false;
  let isEnding = false;
  let opening: number | undefined;
  let isEnded = false;
  let isTripped = false;
  let isJudging = true;
  let handed = 0;

  // ! every stream MQTT.js builds feeds what it receives through its own `push` (`net.Socket`,
  // `TLSSocket`, `ws`'s duplex, the browser's `BufferedDuplex` or its proxy): a bump of MQTT.js
  // re-reads its stream builders
  stream.push = (chunk, encoding) => {
    if (chunk === null) {
      return push(null);
    }

    // ! `false` would stop the socket's reads, and a link that is stopping reads its broker's end
    if (isEnded || isDropping?.() === true) {
      return true;
    }

    if (isTripped) {
      return false;
    }

    if (!isJudging) {
      return push(chunk, encoding);
    }

    // where, in this chunk, what is not yet handed on begins, and whether its library asks for more
    let from = 0;
    let isAsked = true;
    let at = 0;
    const handOn = (to: number): void => {
      isAsked = push(
        from === 0 && to === chunk.length ? chunk : chunk.subarray(from, to),
        encoding
      );
      from = to;
    };
    const trip = (reason: string): boolean => {
      isTripped = true;
      onTripped(reason);

      return false;
    };
    // * a packet that ends its link, come whole
    const end = (): boolean => {
      isEnded = true;
      onEnded({
        code: first >> PACKET_TYPE_SHIFT === DISCONNECT ? (opening ?? 0) : undefined,
        isFirst: !isOpened,
      });

      return true;
    };
    const rest = (): boolean => {
      // * nothing of a packet that ends its link is handed on, its first bytes neither
      if (!isEnding && from < chunk.length) {
        handOn(chunk.length);
      }

      return isAsked;
    };

    while (at < chunk.length) {
      if (body > 0) {
        if (body === length) {
          opening = chunk[at];

          if (isConnack && ((opening ?? 0) & CONNACK_RESERVED_MASK) !== 0) {
            return trip("a malformed packet: a CONNACK's reserved flags set");
          }
        }

        if (judged === undefined || judged.skip > 0) {
          // a body no judgment needs, or an acknowledgement's properties, passed whole
          const passed = Math.min(body, chunk.length - at, judged?.skip ?? body);

          at += passed;
          body -= passed;

          if (judged !== undefined) {
            judged.skip -= passed;
            judged.offset += passed;
          }
        } else {
          const said = stepOf(judged, { at, chunk, onRefusal, onAcknowledged });

          at += 1;
          body -= 1;

          if (said.kind === 'tripped') {
            return trip(said.reason);
          }

          if (said.kind === 'unjudged') {
            isJudging = false;

            return rest();
          }

          if (said.kind === 'judged') {
            judged = undefined;
          }
        }

        if (body === 0) {
          judged = undefined;
        }
      } else if (header === 0) {
        first = chunk[at] ?? 0;

        const refusal = firstByteRefusalOf(first);

        if (refusal !== undefined) {
          return trip(refusal);
        }

        isConnack = first >> PACKET_TYPE_SHIFT === CONNACK;
        isEnding = first >> PACKET_TYPE_SHIFT === DISCONNECT || (!isOpened && !isConnack);
        header = 1;
        length = 0;
        at += 1;
      } else {
        const digit = chunk[at] ?? 0;

        at += 1;
        length += (digit & DIGIT_MASK) * DIGIT_RADIX ** (header - 1);
        header += 1;

        if ((digit & CONTINUATION_BIT) !== 0) {
          // its first byte, then its digits
          if (header - 1 === LONGEST_VARIABLE_BYTE_INTEGER) {
            if (isEnding) {
              return trip('a malformed packet: a Remaining Length past four bytes');
            }

            isJudging = false;

            return rest();
          }
        } else {
          const size = header + length;
          const type = first >> PACKET_TYPE_SHIFT;

          header = 0;

          if (size > maximumPacketSize) {
            return trip(
              `a packet of ${byteCountOf(size)}, past its Maximum Packet Size, ${byteCountOf(maximumPacketSize)}`
            );
          }

          body = length;
          judged = undefined;
          opening = undefined;

          // * a first packet that is no CONNACK is told by what it is, its body never judged
          if (isAcknowledgement(type) && !isEnding) {
            if (type === ACKNOWLEDGEMENT_TYPES.PUBACK) {
              // * one too short for its identifier is the library's, which reads it as answering nothing
              if (length >= IDENTIFIER_BYTES) {
                judged = bodyOf(type, length);
              }
            } else if (length <= IDENTIFIER_BYTES) {
              // * no Property Length, so no code: mqtt-packet reads it as granting nothing
              return trip(countOf(type, 0));
            } else {
              judged = bodyOf(type, length);
            }
          }
        }
      }

      if (isEnding && header === 0 && body === 0) {
        return end();
      }

      // ! MQTT.js drops every packet it parsed in a read once its parser refuses one behind them:
      // handed on alone, each is handled before the next is parsed (spec 15.29)
      if (header === 0 && body === 0) {
        isOpened = true;
        handed += 1;
        handOn(at);

        // * a packet whose judgment has what follows it dropped
        if (at < chunk.length && isDropping?.() === true) {
          return true;
        }
      }
    }

    return rest();
  };

  return {
    get handed() {
      return handed;
    },
  };
};
