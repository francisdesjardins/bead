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
  PUBLISH,
  PUBREL,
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
   * CONNACK's reserved flags set`, `a malformed packet: a Packet Identifier of 0`, `a malformed
   * packet: a PUBACK too short for its Packet Identifier`, `a PUBACK of 0x01, a Reason Code its table does not name`, `a
   * SUBACK of 2 Reason Codes for one filter`, `an UNSUBACK of no Reason Code`, or
   * `a malformed packet: a SUBACK's properties`.
   */
  onTripped: (reason: string) => void;
}

export interface IPacketGuard {
  /** The packets it handed on whole. */
  readonly handed: number;
  /** The PUBLISHes among them. */
  readonly messages: number;
}

interface ISubscriptionProperties {
  seenReasonString: boolean;
  stringsLeft: number;
  lengthHigh: number | undefined;
  text: Uint8Array | undefined;
  textOffset: number;
}

// the body of a packet of a Packet Identifier, judged byte by byte but for a PUBLISH's topic
interface IJudgedBody {
  readonly type: number;
  /** Its Remaining Length. */
  readonly length: number;
  /** The bytes of its body read so far. */
  offset: number;
  identifier: number;
  /** How many bytes of its identifier came. */
  identifierBytes: number;
  /** What its next byte is. */
  phase: 'code' | 'identifier' | 'properties' | 'topic-length';
  /** A PUBLISH's Topic Length as read so far. */
  topicLength: number;
  /** Its Property Length as read so far, and how many of its digits came. */
  propertyLength: number;
  propertyDigits: number;
  /** The bytes still to pass before a PUBLISH's Packet Identifier. */
  skip: number;
  /** The properties of a SUBACK or UNSUBACK, once its nonzero Property Length ends. */
  properties?: ISubscriptionProperties;
}

interface IAcknowledgementBody extends IJudgedBody {
  readonly type: AcknowledgementType;
}

// what a byte of such a body says: nothing yet, its judgment done, or why it trips
type Said =
  | { readonly kind: 'judged' | 'more' }
  | { readonly kind: 'tripped'; readonly reason: string };

// constants

// a Packet Identifier and a Topic Length, each a Two Byte Integer
const IDENTIFIER_BYTES = 2;
const TOPIC_LENGTH_BYTES = 2;
// a PUBLISH's QoS, 1 and 2 alone giving it a Packet Identifier (MQTT 5.0 §2.2.1)
const QOS_MASK = 0x06;
const BYTE = 256;
// MQTT 5.0 §2.2.2.2, Table 2-4
const REASON_STRING = 0x1f;
const USER_PROPERTY = 0x26;
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const MORE: Said = Object.freeze({ kind: 'more' });
const JUDGED: Said = Object.freeze({ kind: 'judged' });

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

// whether a packet of that first byte holds a Packet Identifier
const isIdentified = (first: number): boolean => {
  const type = first >> PACKET_TYPE_SHIFT;

  return (
    isAcknowledgement(type) || type === PUBREL || (type === PUBLISH && (first & QOS_MASK) !== 0)
  );
};

const isAcknowledgementBody = (judged: IJudgedBody): judged is IAcknowledgementBody => {
  return isAcknowledgement(judged.type);
};

const tooShortOf = (type: number): string => {
  const name =
    type === PUBLISH
      ? 'a PUBLISH'
      : type === PUBREL
        ? 'a PUBREL'
        : NAMES[ACKNOWLEDGEMENT_TYPES.PUBACK];

  return `a malformed packet: ${name} too short for its Packet Identifier`;
};

const bodyOf = (type: number, length: number): IJudgedBody => {
  return {
    identifier: 0,
    identifierBytes: 0,
    length,
    offset: 0,
    phase: type === PUBLISH ? 'topic-length' : 'identifier',
    propertyDigits: 0,
    propertyLength: 0,
    skip: 0,
    topicLength: 0,
    type,
  };
};

const malformedPropertiesOf = (type: AcknowledgementType): Said => {
  return trippedBy(`a malformed packet: ${NAMES[type]}'s properties`);
};

// a SUBACK's or an UNSUBACK's Property Length, digit by digit: its count of codes judged as it ends
const propertyDigitOf = (judged: IAcknowledgementBody, digit: number): Said => {
  judged.propertyLength += (digit & DIGIT_MASK) * DIGIT_RADIX ** judged.propertyDigits;
  judged.propertyDigits += 1;

  if ((digit & CONTINUATION_BIT) !== 0) {
    // ! mqtt-packet reads a Property Length still continuing at the body's last byte as no code
    if (judged.offset === judged.length) {
      return trippedBy(countOf(judged.type, 0));
    }

    return judged.propertyDigits === LONGEST_VARIABLE_BYTE_INTEGER
      ? malformedPropertiesOf(judged.type)
      : MORE;
  }

  const count = judged.length - judged.offset - judged.propertyLength;

  if (count < 0 || (judged.propertyDigits > 1 && digit === 0)) {
    return malformedPropertiesOf(judged.type);
  }

  if (count !== 1) {
    return trippedBy(countOf(judged.type, count));
  }

  if (judged.propertyLength === 0) {
    judged.phase = 'code';
  } else {
    judged.properties = {
      lengthHigh: undefined,
      seenReasonString: false,
      stringsLeft: 0,
      text: undefined,
      textOffset: 0,
    };
  }

  return MORE;
};

// MQTT 5.0 §1.5.4: well-formed UTF-8 without U+0000
const isMqttString = (text: Uint8Array): boolean => {
  try {
    return !UTF8.decode(text).includes('\0');
  } catch {
    return false;
  }
};

// MQTT 5.0 §3.9.2.1, §3.11.2.1: at most one Reason String and any number of User Properties
const propertyByteOf = (
  judged: IAcknowledgementBody,
  { byte, properties }: { byte: number; properties: ISubscriptionProperties }
): Said => {
  const remaining = judged.length - judged.offset - 1;

  if (properties.text !== undefined) {
    properties.text[properties.textOffset] = byte;
    properties.textOffset += 1;

    if (properties.textOffset === properties.text.length) {
      if (!isMqttString(properties.text)) {
        return malformedPropertiesOf(judged.type);
      }

      properties.text = undefined;
      properties.stringsLeft -= 1;
    }
  } else if (properties.stringsLeft === 0) {
    if (byte === REASON_STRING && !properties.seenReasonString) {
      properties.seenReasonString = true;
      properties.stringsLeft = 1;
    } else if (byte === USER_PROPERTY) {
      properties.stringsLeft = 2;
    } else {
      return malformedPropertiesOf(judged.type);
    }
  } else if (properties.lengthHigh === undefined) {
    properties.lengthHigh = byte;
  } else {
    const length = properties.lengthHigh * BYTE + byte;
    const followingLengths = (properties.stringsLeft - 1) * 2;

    if (length + followingLengths > remaining) {
      return malformedPropertiesOf(judged.type);
    }

    properties.lengthHigh = undefined;

    if (length === 0) {
      properties.stringsLeft -= 1;
    } else {
      properties.text = new Uint8Array(length);
      properties.textOffset = 0;
    }
  }

  if (remaining === 0) {
    if (properties.stringsLeft !== 0) {
      return malformedPropertiesOf(judged.type);
    }

    judged.phase = 'code';
  }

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

// a Packet Identifier, byte by byte, judged as it ends
const identifierByteOf = (
  judged: IJudgedBody,
  { byte, onAcknowledged }: { byte: number } & Pick<IPacketGuardOptions, 'onAcknowledged'>
): Said => {
  judged.identifier = judged.identifier * BYTE + byte;
  judged.identifierBytes += 1;

  if (judged.identifierBytes < IDENTIFIER_BYTES) {
    return MORE;
  }

  // ! mqtt-packet reads one of 0 as any other (MQTT 5.0 §2.2.1)
  if (judged.identifier === 0) {
    return trippedBy('a malformed packet: a Packet Identifier of 0');
  }

  if (!isAcknowledgementBody(judged)) {
    return JUDGED;
  }

  // * a PUBACK of no Reason Code is one of 0x00 (MQTT 5.0 §3.4.2.1)
  if (judged.length === IDENTIFIER_BYTES) {
    onAcknowledged?.({ code: 0, identifier: judged.identifier, type: judged.type });

    return JUDGED;
  }

  // * a PUBACK's code follows its identifier; a SUBACK's and an UNSUBACK's, their properties
  judged.phase = judged.type === ACKNOWLEDGEMENT_TYPES.PUBACK ? 'code' : 'properties';

  return MORE;
};

// one byte of a judged body: its Topic Length, identifier, properties or Reason Code
const stepOf = (
  judged: IJudgedBody,
  context: { at: number; chunk: Uint8Array } & Pick<
    IPacketGuardOptions,
    'onRefusal' | 'onAcknowledged'
  >
): Said => {
  const byte = context.chunk[context.at] ?? 0;

  judged.offset += 1;

  if (judged.phase === 'topic-length') {
    judged.topicLength = judged.topicLength * BYTE + byte;

    if (judged.offset === TOPIC_LENGTH_BYTES) {
      if (judged.offset + judged.topicLength + IDENTIFIER_BYTES > judged.length) {
        return trippedBy(tooShortOf(judged.type));
      }

      judged.phase = 'identifier';
      judged.skip = judged.topicLength;
    }

    return MORE;
  }

  if (judged.phase === 'identifier') {
    return identifierByteOf(judged, { byte, onAcknowledged: context.onAcknowledged });
  }

  if (!isAcknowledgementBody(judged)) {
    return JUDGED;
  }

  if (judged.phase === 'code') {
    return codeOf(judged, context);
  }

  return judged.properties === undefined
    ? propertyDigitOf(judged, byte)
    : propertyByteOf(judged, { byte, properties: judged.properties });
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
 * - a PUBLISH of QoS 1 or 2, a PUBREL, a PUBACK, a SUBACK or an UNSUBACK at its Packet Identifier:
 *   one of 0 trips, and so does a packet too short for its own, as its length is read;
 * - a PUBACK, a SUBACK or an UNSUBACK at its Reason Code, by its packet's table
 *   (`mqttAcknowledgementCodes`): a code of 0x80 or more its table does not name is handed on as
 *   0x80 and told to `onRefusal`; one under 0x80 its table does not name trips, and so does a
 *   SUBACK or an UNSUBACK whose count of codes is not one, as its Property Length ends, or whose
 *   properties are malformed, before its code is judged;
 * - a CONNACK at its acknowledge flags: one of a reserved bit set trips;
 * - a DISCONNECT, or a first packet that is no CONNACK, once whole: told to `onEnded` by its Reason
 *   Code alone, whatever follows that code.
 *
 * A packet that trips tells `onTripped` why and drops the rest of the stream. The library may have
 * its prefix from earlier chunks. A packet told to `onEnded` is held back from its first byte, its
 * stream read on to its end. Its library may still be handling what came before: `handed` says how
 * many packets it was given whole. A Remaining Length still continuing at its fourth byte is left
 * to the library, which refuses it, its link then lost. The guard arms no timer and writes nothing.
 * Its end, `push(null)`, always passes.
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
  // the bytes of a body still to pass, and what of it is judged, while it is
  let body = 0;
  let judged: IJudgedBody | undefined;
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
  let messages = 0;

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
          // a body no judgment needs, or a PUBLISH's topic before its identifier, passed whole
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
          if (isIdentified(first) && !isEnding) {
            if (type === ACKNOWLEDGEMENT_TYPES.SUBACK || type === ACKNOWLEDGEMENT_TYPES.UNSUBACK) {
              // * no Property Length, so no code: mqtt-packet reads it as granting nothing
              if (length <= IDENTIFIER_BYTES) {
                return trip(countOf(type, 0));
              }
            } else if (length < IDENTIFIER_BYTES) {
              // ! mqtt-packet reads a PUBACK of a shorter body as answering nothing, its link kept, and
              // MQTT.js throws, past any listener, as it answers a PUBREL of none
              return trip(tooShortOf(type));
            }

            judged = bodyOf(type, length);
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

        if (first >> PACKET_TYPE_SHIFT === PUBLISH) {
          messages += 1;
        }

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
    get messages() {
      return messages;
    },
  };
};
