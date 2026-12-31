// ── MQTT broker adapter ───────────────────────────────────────────────────────

// dependencies

// ! its default export alone: MQTT.js's browser build names no other, and Node's CJS one has it
import mqtt, {
  type IClientOptions,
  type IPublishPacket,
  type IStream,
  type KeepaliveManager,
  type MqttClient,
  type Packet,
} from 'mqtt';
import {
  assertHeldFinite,
  assertHeldWithin,
  type IClock,
  LONGEST_TIMER,
  PLATFORM,
  PLATFORM_CLOCK,
  type TimeoutId,
} from '../runtime/clock';
import { isOfTokens, isToken } from '../broker/parcel';
import { BROKER_DELIVERIES, BROKER_PUBLISHED, TRANSPORT_MQTT } from '../transport/constants';
import {
  askPassword,
  assertAuthentication,
  awaitedAmong,
  createLinkStarts,
  type IAwaitedOptions,
  USER_INFORMATION,
} from '../broker/link';
import { createEmitter } from '../runtime/emitter';
import {
  byteCountOf,
  GenericError,
  ProgrammerError,
  toCancelError,
  toError,
} from '../transport/errors';
import {
  ACKNOWLEDGEMENT_TYPES,
  type AcknowledgementType,
  FIRST_FAILURE,
  groupFilterOf,
  LARGEST_PACKET_SIZE,
  largestPayload,
  MAXIMUM_PACKET_SIZE,
  publishBytes,
  REASON,
  topicOf,
  UNSPECIFIED_ERROR,
} from './packets';
import { guardPackets, type IPacketGuard } from './packet-guard';
import {
  type IPacketWrites,
  type IWatchedStream,
  watchThrough,
  watchWrites,
} from './packet-writes';
import {
  isConnectFailure,
  isLocalhostName,
  loopbackCreateConnection,
  loopbackSentenceOf,
  raceLoopback,
} from '../net/loopbacks';
import type { Listened } from '../runtime/listened';
import { noop } from '../runtime/noop';
import {
  holdsUserInformation,
  isHostName,
  isBrokerUrlWellFormed,
  isLoopbackUrl,
  isSecureUrl,
  tlsServerNameOf,
  urlHostOf,
} from '../net/security';
import { withSlicedSends } from './sliced-sends';
import { BrokerDeniedError } from '../broker/broker-denied-error';
import { assertTls, builtinOf, isNode, nodeTlsOf, tlsOf } from '../net/tls';
import { brokerTargetOf } from '../net/url-path';
import type {
  BrokerDelivery,
  BrokerPublished,
  IBrokerAdapter,
  IBrokerDown,
  IBrokerMessage,
  IBrokerPublication,
  IBrokerStart,
  IBrokerSubscription,
  ITlsOptions,
} from '../transport/types';
import { writtenOf } from '../runtime/written-of';
import { closingPongOf, type IClosingPongSocket } from '../websocket/closing-pong';

export { BROKER_DELIVERIES, BROKER_PUBLISHED, TRANSPORT_MQTT } from '../transport/constants';
export { MAXIMUM_PACKET_SIZE } from './packets';
export type {
  BrokerDelivery,
  BrokerPublished,
  BrokerTopic,
  IBrokerAdapter,
  ITlsOptions,
} from '../transport/types';

// interfaces

export interface IMqttBrokerAdapterOptions {
  /**
   * The clock its own bounds of its platform run on, its waits and a localhost name's race: the
   * platform's, which only a test replaces.
   *
   * @internal
   */
  readonly [PLATFORM]?: IClock | undefined;
  /**
   * How long it waits, in milliseconds: its start, for its password, where it asks its provider,
   * and its CONNACK; a subscription, for its SUBACK; a subscription let go, for its UNSUBACK; and
   * its stop, for what it was handed, its UNSUBACKs and the settle of what it handed on, then for
   * its DISCONNECT and its close: its closing handshake over a WebSocket, its broker's end over TCP
   * (spec 15.26, 15.27, 15.30). Its stop settles within two of them of its call. Defaults to
   * {@link CONNECT_TIMEOUT}.
   */
  connectTimeout?: number | undefined;
  /** At least once by default, each publication of QoS 1; at most once, of QoS 0 (spec 15.28). */
  delivery?: BrokerDelivery | undefined;
  /** `false` where its broker is known to offer no shared subscription (spec 15.25). */
  groups?: boolean | undefined;
  /** Its participant's id: its Client Identifier, and the User Name it authenticates by. */
  id: string;
  /**
   * Its CONNECT's Keep Alive, in milliseconds, sent in whole seconds rounded up: from 1 to 65,535
   * seconds (spec 15.30). Defaults to {@link KEEP_ALIVE}. The Keep Alive its link runs unless its
   * CONNACK names a shorter Server Keep Alive; a PINGREQ unanswered for half of it loses its link
   * (spec 15.26).
   */
  keepAlive?: number | undefined;
  /**
   * Its CONNECT's Maximum Packet Size, the largest packet its broker sends it, a whole number up to
   * 268,435,460 (spec 15.30). Defaults to {@link MAXIMUM_PACKET_SIZE}.
   */
  maximumPacketSize?: number | undefined;
  /**
   * Its Password, under its id as User Name, as given: UTF-8 text, never empty and holding no NUL
   * (spec 15.26). Refused with a {@link ProgrammerError} as it is built when it is not, beside a
   * `passwordProvider`, and beside a `tls` that names a `certificate`; taken beside one that names
   * `authorities` alone. Refused too over `mqtt` or `ws` to a host off the loopback, unless
   * `securedElsewhere` says its leg is secured elsewhere. With neither, its CONNECT carries its
   * User Name alone.
   */
  password?: string | undefined;
  /**
   * What hands its Password at each link's start, before its network connection opens, with a signal
   * aborted as its start's own signal aborts, as its link is stopped, as its `connectTimeout` passes,
   * and once its start ends, linked or not: so that one that expires renews with each incarnation.
   * Refused as `password` is, and beside it. Its start fails as it outlives that `connectTimeout`,
   * or as a stop meets it, whether or not it hears its signal, a later answer serving nothing; what it
   * throws fails its start, its cause; an answer that is no password fails it with a
   * {@link ProgrammerError} (spec 15.26).
   */
  passwordProvider?: ((options: { signal: AbortSignal }) => string | Promise<string>) | undefined;
  /**
   * Adds no TLS. Says that something the adapter cannot see secures its leg: TLS terminated before
   * its broker, or a tunnel or a network that keeps what crosses it confidential (MQTT 5.0
   * §5.4.12.2). Its password is then taken over a URL in the clear off the machine (spec 15.26). Its
   * leg's security, `isSecure`, stays as its URL says, so a bearer credential still crosses it only
   * where a server's application says so with its transport's `secure`. A broker reached by a
   * container's or a service's name is off the loopback (spec 13.4): its application says its leg
   * is secured elsewhere only where it knows that the network between them keeps what crosses it
   * confidential.
   */
  securedElsewhere?: boolean | undefined;
  /**
   * Its TLS, over `mqtts` or `wss` in Node, never in a page (spec 15.39): its client certificate
   * and key, which its broker ties to its id, its CONNECT then carrying no User Name; and the
   * authorities its broker's own certificate is judged by, in place of the platform's roots. Refused
   * with a {@link ProgrammerError} as it is built over any other URL, and as {@link ITlsOptions}
   * says.
   */
  tls?: ITlsOptions | undefined;
  /**
   * Its broker: `mqtt://`, `mqtts://`, or a WebSocket, `ws://` or `wss://`, of subprotocol `mqtt`,
   * its path and its query sent as spec 15.26 writes them, an escape as given.
   */
  url: string;
}

/** An adapter over MQTT 5 (spec 15.25 to 15.31): an adapter as any, its acknowledgements counted. */
export interface IMqttBrokerAdapter extends IBrokerAdapter {
  /** Whether its link is up: its CONNACK read, and neither stopped nor lost since. */
  readonly isLinked: boolean;
  /**
   * The messages it handed its participant at least once that are not acknowledged yet. It falls
   * as its acknowledgement goes: at the settle, which writes its PUBACK at once. A message settled
   * once its stop asked its DISCONNECT is never acknowledged, and counts until its link ends.
   */
  readonly unsettled: number;
}

/** MQTT.js's provider of Packet Identifiers, which tells whether one is free. */
interface IPacketIdentifiers extends NonNullable<IClientOptions['messageIdProvider']> {
  /** Every Packet Identifier taken, each by a request whose answer has not come. */
  readonly isFull: boolean;
}

// what judges a SUBSCRIBE by its broker's Reason Code: its SUBACK's, or that of the DISCONNECT that
// ended its link, that end and how many subscriptions it left unanswered
type Judge = (answer: {
  code: number;
  end?: { error: Error; unanswered: number } | undefined;
}) => void;

// one network connection, from its CONNECT to its end: every callback of a former one does nothing
interface IIncarnation {
  readonly client: MqttClient;
  /** Ends its stop at once, its network connection with it, from its DISCONNECT's ask to its settle. */
  cut: (() => void) | undefined;
  /** Told, while its stop drains it, each time a publication settles or it ends. */
  drained: (() => void) | undefined;
  /** Its stop under way, which a later stop shares. */
  ending: Promise<void> | undefined;
  /** What its awaited operations are failed with as it ends. */
  readonly failures: Set<(error: Error) => void>;
  readonly subscriptions: Set<(error: Error) => void>;
  /** What each unsubscription without its UNSUBACK is failed with as its link ends, never before. */
  readonly unsubscriptions: Set<(error: Error) => void>;
  /**
   * The filter each topic's SUBSCRIBE named, by its topic, from its SUBSCRIBE until its UNSUBACK:
   * what its UNSUBSCRIBE names, and what its stop lets go. Each SUBSCRIBE's its own record, so that
   * the UNSUBACK of a former one never forgets a later one.
   */
  readonly filters: Map<string, { readonly filter: string }>;
  // ! MQTT.js reads nothing past a PUBLISH of QoS 1 whose callback is held
  /** The hook's callback of each message handed on and not settled, given an error to drop it. */
  readonly held: Set<(error: Error) => void>;
  /** Its client's Packet Identifiers, each taken until its answer comes or its link ends. */
  readonly identifiers: IPacketIdentifiers;
  /** Its QoS 1 publications sent and not acknowledged. */
  inFlight: number;
  /** Its WebSocket's close held, where it links over `ws` or `wss`. */
  hold: IClosingHold | undefined;
  /** Its start failed on a Protocol Error its DISCONNECT of 0x82 tells: its client ends by that. */
  isDisconnecting: boolean;
  /** Up, its CONNACK read, and not ended. */
  isLinked: boolean;
  /**
   * The place of its first publication of QoS 0 among its requests, which nothing answers and its
   * broker may refuse at any time: a DISCONNECT of 0x87 is no word on a subscription asked behind it.
   */
  firstUnanswerable: number;
  /**
   * The last acknowledgement read was of 0x87, so a DISCONNECT of 0x87 behind it says again what that
   * one refused.
   */
  isRefusalTold: boolean;
  /** Nothing it reads from then on is handed on, its connection read to its end. */
  isRefused: boolean;
  isRetired: boolean;
  /**
   * Its stop asked for its DISCONNECT: nothing read is handed on or acknowledged from then on, and
   * every close its WebSocket sends is 1000.
   */
  isStopping: boolean;
  /** Its broker said no shared subscription, by its CONNACK or a SUBACK of 0x9E. */
  isSharedRefused: boolean;
  /** Ended by its broker for another link of its id, DISCONNECT 0x8E. */
  isTakenOver: boolean;
  /** Its CONNACK's Maximum Packet Size, the bound of what it publishes. */
  maximumPacketSize: number;
  /** The place of each publication sent whose PUBACK was not read, by its Packet Identifier. */
  readonly publishing: Map<number, number>;
  /** Each PUBACK's Reason Code, by its packet identifier, until its publication settles. */
  readonly reasons: Map<number, number>;
  /**
   * The broker's own code of each acknowledgement its guard handed on as 0x80, by its type and its
   * Packet Identifier, until that packet passes.
   */
  readonly refusals: Map<string, number[]>;
  /** Its CONNACK's Receive Maximum, its send quota. */
  receiveMaximum: number;
  /** What judges what its stream receives, once that stream is made. */
  guard: IPacketGuard | undefined;
  /**
   * Its end by a packet it read, not yet made: once MQTT.js handled every packet that came before
   * it, each message it holds let go meanwhile.
   */
  over: (() => void) | undefined;
  /** The packets MQTT.js began to handle. */
  received: number;
  /** The PUBLISHes among them. */
  heard: number;
  /** Its end on a message or an answer its client refuses, by what is told of it. */
  refuse: { failed: (what: string) => void; lost: (what: string) => void } | undefined;
  /** Told, while its stop awaits the settles of what it handed on, each time one comes or it ends. */
  settled: (() => void) | undefined;
  /** Its start under way, failed as its WebSocket's close goes before its CONNACK. */
  unlinked: (() => void) | undefined;
  /** The SUBSCRIBE and PUBLISH packets it sent, whose count places each in their order. */
  requests: number;
  /** What judges each SUBSCRIBE's answer as it is read, and its place, by its Packet Identifier. */
  readonly subscribing: Map<number, { judge: Judge; place: number }>;
  /** What judges each unsubscription by its UNSUBACK's code, by its Packet Identifier. */
  readonly unsubscribing: Map<number, (code: number) => void>;
  /** Its messages handed on at least once and not settled. */
  unsettled: number;
  /** What each publication at most once not yet written is failed with as its link ends. */
  readonly unwritten: Set<(error: Error) => void>;
  /** What its stream wrote, once it is made. */
  writes: IPacketWrites | undefined;
  /** Its publications waiting on the quota, in their order. */
  readonly waiting: { readonly fail: (error: Error) => void; readonly send: () => void }[];
}

/** The part of Node's `ws` and a page's `WebSocket` an MQTT link closes by. */
interface IClosingSocket {
  readonly readyState: number;
  addEventListener(
    type: 'close',
    listener: (event: object) => void,
    options: { once: boolean }
  ): void;
  close(code?: number, reason?: string | Uint8Array): void;
  /** Node's `ws` alone: its upgrade's answer, by the socket its link runs on. */
  on?(
    type: 'upgrade',
    listener: (response: {
      readonly headers: Readonly<Record<string, string | string[] | undefined>>;
      readonly socket: IEndingSocket;
    }) => void
  ): void;
  /** Node's `ws` alone: each message, whole, and whether it is binary. */
  on?(type: 'message', listener: (...message: [data: unknown, isBinary: boolean]) => void): void;
  /** Node's `ws` alone: a ping read, and the data it carries. */
  on?(type: 'ping', listener: (data: Uint8Array) => void): void;
  /** Node's `ws` alone: its reads stopped, which its stream does on each message it refuses. */
  pause?: (() => void) | undefined;
  /** A message sent, and, by Node's `ws` alone, what is told once it is written. */
  send?(data: unknown, written: unknown): void;
  /** Node's `ws` alone: its reads taken up again. */
  resume?: (() => void) | undefined;
  /** Node's `ws` alone: its connection ended at once, no close sent. */
  terminate?: (() => void) | undefined;
}

/** The socket a WebSocket's upgrade came by, whose `end` is its broker's end of the connection. */
interface IEndingSocket extends IClosingPongSocket {
  once(type: 'end' | 'drain', listener: () => void): void;
}

/** A WebSocket's close held to RFC 6455's closing handshake, which its stop's timer ends. */
interface IClosingHold {
  /** Ends its connection at once, without a reset: `ws`'s own in Node, its stream's in a page. */
  readonly end: () => void;
  /** Whether a page's WebSocket was given a message once it was closing, which its browser drops. */
  readonly isShut: boolean;
}

// constants

/** How long a start waits for its password, where it asks its provider, and its CONNACK, a subscription for its SUBACK, a subscription let go for its UNSUBACK, and a stop for what it was handed, its UNSUBACKs and the settle of what it handed on, then for its DISCONNECT and its close, by default: 30 seconds (spec 15.30). */
export const CONNECT_TIMEOUT = 30_000;

/** Its Keep Alive, by default: 30 seconds, its will inside two heartbeats where its CONNACK names no Server Keep Alive (spec 15.26, 15.30). */
export const KEEP_ALIVE = 30_000;

// how long it awaits its broker's end at most, which no option changes: from its DISCONNECT's write
// at its stop, over TCP and over a WebSocket, and from its close or the broker's it answered at a
// WebSocket's other ends; past it, its connection ends (spec 15.26, RFC 6455 §7.1.1)
const MQTT_CLOSE_TIMEOUT = 5_000;

// RFC 6455's status code of a close that ends its purpose (§7.4.1)
const NORMAL_CLOSURE = 1000;

// a WebSocket's readyState, as the WHATWG's API and `ws` both number it
const WEBSOCKET_OPEN = 1;
const WEBSOCKET_CLOSING = 2;

// the longest Keep Alive a CONNECT carries, a Two Byte Integer of seconds (MQTT 5.0 §3.1.2.10)
const LONGEST_KEEP_ALIVE = 65_535_000;

// its inbound quota, the most a broker may hold unacknowledged toward it (MQTT 5.0 §3.1.2.11.3)
const RECEIVE_MAXIMUM = 65_535;

// the Packet Identifiers of a link, 1 to 65,535 (MQTT 5.0 §2.2.1)
const PACKET_IDENTIFIERS = 65_535;

// the subprotocol of MQTT over a WebSocket ([MQTT-6.0.0-3])
const SUBPROTOCOL = 'mqtt';

// what a link's start or its loss says of its WebSocket (spec 15.25)
const NO_SUBPROTOCOL = `its broker's upgrade answered no subprotocol ${SUBPROTOCOL}`;
const TEXT_MESSAGE = 'a text WebSocket message, which MQTT never sends';

const NO_IDENTIFIER_FREE = 'every Packet Identifier of its link awaits an answer';

// the longest life a Message Expiry Interval holds, a Four Byte Integer of seconds
const LONGEST_LIFE_SECONDS = 4_294_967_295;

// `ws`'s own `maxPayload`, 100 MiB: what a message read whole holds at most, unless a packet within
// its Maximum Packet Size is larger (RFC 6455 §10.4)
const WS_MESSAGE_BYTES = 104_857_600;

// each acknowledgement MQTT.js names, by its packet type
const ACKNOWLEDGED = Object.freeze({
  puback: ACKNOWLEDGEMENT_TYPES.PUBACK,
  suback: ACKNOWLEDGEMENT_TYPES.SUBACK,
  unsuback: ACKNOWLEDGEMENT_TYPES.UNSUBACK,
});

const ALL_CAPABILITIES = Object.freeze({ expiry: true, will: true });

// what fails the callback of a message dropped once its stop asked its DISCONNECT, which MQTT.js
// tells back as its client's `error` (`failCustomAck`, handlers/publish.js): no loss of its link
const DROPPED = new Error('dropped once its DISCONNECT is asked');

const encoder = new TextEncoder();

// helpers

// MQTT.js names each interval by a number; the platform keeps its own opaque handle.
const timerVariantOf = (platform: IClock) => {
  let next = 0;
  const timers = new Map<number, TimeoutId>();

  return {
    clear: (id: number) => {
      platform.clearInterval(timers.get(id));
      timers.delete(id);
    },
    set: (callback: () => void, delay: number) => {
      const id = ++next;

      timers.set(id, platform.setInterval(callback, delay));

      return id;
    },
  };
};

/**
 * A client's Packet Identifiers, MQTT.js's own, each taken from its request until its answer comes
 * or its link ends, never given to another request meanwhile ([MQTT-2.2.1-3]).
 */
const packetIdentifiersOf = (): IPacketIdentifiers => {
  // ! its allocator gives null once every identifier is taken, as the interface says and the class
  // does not
  const provider: NonNullable<IClientOptions['messageIdProvider']> =
    new mqtt.UniqueMessageIdProvider();
  const taken = new Set<number>();

  return {
    allocate: () => {
      const identifier = provider.allocate();

      if (identifier !== null) {
        taken.add(identifier);
      }

      return identifier;
    },
    clear: () => {
      provider.clear();
      taken.clear();
    },
    deallocate: (identifier) => {
      provider.deallocate(identifier);
      taken.delete(identifier);
    },
    getLastAllocated: () => {
      return provider.getLastAllocated();
    },
    get isFull() {
      return taken.size >= PACKET_IDENTIFIERS;
    },
    register: (identifier) => {
      const isFree = provider.register(identifier);

      if (isFree) {
        taken.add(identifier);
      }

      return isFree;
    },
  };
};

// whether a library's callback came with a failure: MQTT.js gives `null`, or nothing, for none
const isFailure = (error: unknown): error is Error => {
  return error instanceof Error;
};

// ! whether its DISCONNECT is written: MQTT.js ends its stream as soon as its write is accepted, so
// `writableEnded` alone is true with that DISCONNECT still behind what its broker does not read
const isWritten = ({ stream }: MqttClient): boolean => {
  return stream.writableEnded && stream.writableLength === 0;
};

// ! a new object for each link, never frozen, which MQTT.js writes a `wss` link's TLS options into:
// what `ws` takes in Node, a message bound no packet within its Maximum Packet Size passes and no
// permessage-deflate offered (spec 15.25)
const mqttWebSocketOptions = (
  maximumPacketSize: number
): NonNullable<IClientOptions['wsOptions']> => {
  return { maxPayload: Math.max(WS_MESSAGE_BYTES, maximumPacketSize), perMessageDeflate: false };
};

/**
 * `socket`'s close held to RFC 6455's closing handshake (spec 15.26): every close it sends is 1000
 * once `isStopping` holds or where no code is given, and an echo of its broker's code and reason
 * otherwise (§5.5.1); in Node, `terminate()` while it is open sends a close of 1000 and lets `ws`
 * run the handshake, and does nothing while it closes. Its first close calls `closing` with its
 * cause and arms {@link MQTT_CLOSE_TIMEOUT} on `platform`, past which its connection ends. In a page,
 * `closed` alone hears its connection end, and ends its stream in place of MQTT.js.
 */
// ! rests on how `ws` 8.23.1 calls them: `close()` for a close of no body and `close(code, reason)`
// for another, its broker's (websocket.js receiverOnConclude), `close(code)` for its own failure
// (receiverOnError), and `terminate()` from its stream's destroy (stream.js); a bump re-reads them
const holdClose = (
  socket: IClosingSocket,
  {
    closed,
    closing,
    destroy,
    isStopping,
    platform,
  }: {
    closed: (cause: string) => void;
    closing: (cause: string) => void;
    destroy: () => void;
    isStopping: () => boolean;
    platform: IClock;
  }
): IClosingHold => {
  const close = socket.close.bind(socket);
  const terminate = socket.terminate?.bind(socket);
  // * a page's browser alone ends its connection: its stream ends, which settles its client
  const end = terminate ?? destroy;
  let timer: TimeoutId | undefined;
  let isClosing = false;
  let isShut = false;
  const send = socket.send?.bind(socket);

  const first = (cause: string): void => {
    if (isClosing) {
      return;
    }

    isClosing = true;
    timer = platform.setTimeout(end, MQTT_CLOSE_TIMEOUT);
    closing(cause);
  };

  socket.addEventListener(
    'close',
    (event) => {
      platform.clearTimeout(timer);

      // ! before MQTT.js's own listener, which would destroy its stream and drop what it read; a bump
      // of MQTT.js re-reads connect/ws.js, its onClose
      if (terminate === undefined) {
        (event as Event).stopImmediatePropagation();
        closed('its broker closed its WebSocket');
      }
    },
    { once: true }
  );
  socket.close = (...args: [code?: number, reason?: string | Uint8Array]): void => {
    const wasOpen = socket.readyState === WEBSOCKET_OPEN;
    const isOwn = isStopping() || args[0] === undefined;

    // ! passed on while closing too: `ws` ends its writing once its broker's close follows its own
    if (isOwn) {
      close(NORMAL_CLOSURE);
    } else {
      close(...args);
    }

    if (!wasOpen) {
      return;
    }

    if (terminate === undefined) {
      first('its client ended its connection');
    } else if (args.length === 1) {
      first(`its WebSocket failed with ${String(args[0])}`);
    } else {
      first('its broker closed its WebSocket');
    }
  };

  // ! `ws` tells its broker's end with no close once its own writes went, which that broker may
  // never read
  socket.on?.('upgrade', ({ socket: connection }) => {
    socket.on?.('ping', closingPongOf(socket, { raw: connection, masks: true }));
    connection.once('end', () => {
      first('its broker ended its connection');
    });
  });

  if (terminate === undefined) {
    // ! a browser drops in silence what its WebSocket is given once its broker's close came, and tells
    // that close only as its connection ends (WHATWG WebSockets, `send()`)
    socket.send = (data, written): void => {
      isShut ||= socket.readyState !== WEBSOCKET_OPEN;
      send?.(data, written);
    };
  } else {
    // ! `ws` fails a write once its close went, which would destroy its stream, and drop what it read:
    // never told written instead, its link's end failing what waits on it
    socket.send = (data, written): void => {
      if (!isClosing) {
        send?.(data, written);
      }
    };
    socket.terminate = (): void => {
      // ! `ws` pauses its socket on each message its stream refuses, and a destroyed one refuses all:
      // read on, or its broker's close is never read
      socket.pause = noop;
      socket.resume?.();

      if (socket.readyState === WEBSOCKET_OPEN) {
        close(NORMAL_CLOSURE);
        first('its client ended its connection');
      } else if (socket.readyState !== WEBSOCKET_CLOSING) {
        terminate();
      }
    };
  }

  return {
    end,
    get isShut() {
      return isShut;
    },
  };
};

// the part of `node:net` and `node:tls` a link on the loopback connects by
interface INetLike {
  connect(options: object): IStream;
  isIP(host: string): number;
}

/** What a stream of MQTT.js's tells that the adapter hears: its types take any event name. */
interface IStreamEvents {
  end: [];
  error: [error: Error];
}

interface ITlsConnectLike {
  connect(
    options: object
  ): Listened<IStream & { readonly authorized: boolean }, IStreamEvents & { secureConnect: [] }>;
}

/** The URL's destination and WebSocket target, read before MQTT.js builds its link. */
interface IBrokerUrlReading {
  protocol: NonNullable<IClientOptions['protocol']>;
  host: string;
  hostname: string;
  port: number;
  path?: string;
}

// * Nagle's algorithm off on a link's own socket, so that a small packet waits on no acknowledgement
// of the one before; MQTT.js's SOCKS stream is no socket, and is left as it is
const withoutNagle = (stream: IStream): void => {
  const { Socket } = builtinOf('node:net') as {
    Socket: new () => { setNoDelay(isOn: boolean): void };
  };

  if (stream instanceof Socket) {
    stream.setNoDelay(true);
  }
};

/** The port an `mqtt` or `mqtts` URL names, or its scheme's own. */
const mqttPortOf = (parsed: URL): number => {
  return parsed.port === '' ? (parsed.protocol === 'mqtts:' ? 8883 : 1883) : Number(parsed.port);
};

/** A host read by {@link urlHostOf} as a socket dials it: an IPv6 address out of its brackets. */
const bareOf = (host: string): string => {
  return host.replace(/^\[(.*)\]$/u, '$1');
};

// * the messages of QoS 2 MQTT.js answered, each dropped, so that none is kept; each PUBREL then
// meets its `handleMessage`, one of no message among them; a bump of MQTT.js re-reads its
// handlers/pubrel.js
const droppingStoreOf = (): InstanceType<typeof mqtt.Store> => {
  const store = new mqtt.Store();

  store.put = (_packet, callback) => {
    callback();

    return store;
  };
  store.get = (_packet, callback) => {
    callback(undefined, {
      cmd: 'publish',
      dup: false,
      payload: '',
      qos: 2,
      retain: false,
      topic: '',
    });

    return store;
  };

  return store;
};

/**
 * A client of MQTT.js over `mqtt` or `mqtts` whose stream Bead connects, for a host on the loopback:
 * a localhost name over `raced`, the socket its race of the loopback won, asking no resolver, and
 * no host through a proxy (spec 13.4). MQTT.js's own streams go through the SOCKS proxy
 * `MQTTJS_SOCKS_PROXY` names.
 */
// ! what `mqtt.connect` derives from the URL, and its TCP and TLS streams, mirrored: a bump of
// MQTT.js re-reads its lib/connect/index.js, tcp.js and tls.js
const loopbackLinkOf = (
  reading: IBrokerUrlReading,
  { clientOptions, raced }: { clientOptions: IClientOptions; raced: IStream | undefined }
): MqttClient => {
  const isTls = reading.protocol === 'mqtts';
  const protocol = isTls ? 'mqtts' : 'mqtt';
  const host = reading.hostname;
  const port = reading.port;
  const options: IClientOptions = {
    ...clientOptions,
    defaultProtocol: protocol,
    host,
    hostname: host,
    port,
    protocol,
  };
  const net = builtinOf('node:net') as INetLike;
  // * its stream built once, `reconnectPeriod` 0: over the raced socket, or one of its own
  const connect = raced === undefined ? { host, port } : { host, port, socket: raced };
  const client = new mqtt.MqttClient((built) => {
    if (!isTls) {
      return raced ?? net.connect(connect);
    }

    const rejectUnauthorized = built.options.rejectUnauthorized !== false;
    const servername = tlsServerNameOf(host);
    const { path: _path, ...rest } = built.options as IClientOptions & { path?: unknown };
    const connection = (builtinOf('node:tls') as ITlsConnectLike).connect({
      ...rest,
      ...connect,
      rejectUnauthorized,
      ...(servername !== undefined && built.options.servername === undefined ? { servername } : {}),
    });
    const onError = (error: Error): void => {
      if (rejectUnauthorized) {
        built.emit('error', error);
      }

      connection.end();
    };

    connection.on('secureConnect', () => {
      if (rejectUnauthorized && !connection.authorized) {
        connection.emit('error', new Error('TLS not authorized'));
      } else {
        connection.removeListener('error', onError);
      }
    });
    connection.on('error', onError);

    return connection;
  }, options);

  // as `mqtt.connect` does, so that an error nobody else listens to never throws
  client.on('error', noop);

  return client;
};

// a Reason Code as a refusal names it
const reasonOf = (code: number): string => {
  return `0x${code.toString(16).padStart(2, '0').toUpperCase()}`;
};

// a DISCONNECT's Reason Code as its link's end names it (MQTT 5.0 §2.4, §3.14.2.1); one MQTT 5 does
// not name, by its code alone
const disconnectOf = (code: number): string => {
  const name =
    code === REASON.SUCCESS
      ? 'Normal disconnection'
      : code >= FIRST_FAILURE
        ? (mqtt.ReasonCodes as Readonly<Record<number, string | undefined>>)[code]
        : undefined;

  return `DISCONNECT ${reasonOf(code)}${name === undefined ? '' : `, ${name}`}`;
};

// an acknowledgement's refusal, noted by its guard, as its packet passes it
const refusalKeyOf = (type: AcknowledgementType, identifier: number): string => {
  return `${String(type)}/${String(identifier)}`;
};

// a life in whole seconds, rounded up, 1 at least (spec 15.28)
const secondsOf = (milliseconds: number): number => {
  return Math.min(LONGEST_LIFE_SECONDS, Math.max(1, Math.ceil(milliseconds / 1_000)));
};

const NOT_A_BROKER_URL =
  'an MQTT 5 broker is reached by a URL of mqtt, mqtts, ws or wss naming its host';
const IN_THE_CLEAR =
  'a password crosses off the machine under TLS or over a leg secured elsewhere: link over mqtts or wss, or to a host on the loopback, or say its leg is secured elsewhere';

// definition

/**
 * An adapter of a broker of MQTT 5.0 over MQTT.js (spec 15.25 to 15.31; decision 0041): each start a
 * new client, one network connection that keeps no session — Clean Start 1, a Session Expiry
 * Interval of 0 — its Client Identifier its id, authenticated by its Password under its id or by its
 * TLS client certificate, a Receive Maximum of 65,535, a Topic Alias Maximum of 0, its Maximum
 * Packet Size and its Keep Alive; its will the participant's GONE, QoS 1, RETAIN 0, a Will Delay
 * Interval of 0. Its library reconnects nothing, subscribes nothing again and holds nothing while
 * down. Each subscription is of QoS 1, No Local 0, Retain As Published 0 and Retain Handling 2, a
 * group's its shared subscription, held once its SUBACK grants QoS 1, and let go once its UNSUBACK
 * came of 0x00 or 0x11, a code of 0x80 or more refusing it, none within connectTimeout failing it,
 * its link and its filter kept. Each publication is of QoS 1,
 * or 0 at most once, RETAIN 0, a life in whole seconds where asked and no other property, counted
 * to its byte and refused past its CONNACK's Maximum Packet Size, held to its CONNACK's Receive
 * Maximum, later ones waiting in their order; its PUBACK of 0x10 says no subscriber, of 0x80 or
 * more refuses it. Each message is handed on before its PUBACK, which goes once it is settled. A
 * DISCONNECT of 0x8E tells its link taken over; any other end, lost; its stop takes no publication,
 * sends what waits on the quota and awaits each PUBACK, fails what has not gone by then, sends an
 * UNSUBSCRIBE for each filter its link asked or holds, one filter a packet, all at once, awaits
 * their UNSUBACKs, then the settle of each message it handed on, all within one connectTimeout of
 * its call, then sends a DISCONNECT of 0x00 and awaits its broker's end within a connectTimeout of
 * its own, so that no will goes: once it settled, its broker hands it nothing. Its stop settles
 * within two connectTimeouts of its call; a message read or settled once its DISCONNECT is asked is
 * never acknowledged. A stop asked again settles with the one under way, and a start is refused
 * until then. A packet past its own Maximum Packet Size, read at its Remaining Length, or one its
 * client cannot read, closes its network connection, no DISCONNECT, its link lost, and at its stop
 * alike, its stop ended, no DISCONNECT, while its DISCONNECT is unwritten; read once that is
 * written, the packet is dropped and ends nothing; a PUBACK, a SUBACK or an UNSUBACK of a Reason
 * Code under 0x80 its table does not name, or a SUBACK or an UNSUBACK of a count of codes other than
 * one, is one, awaited or not, and so is a packet of a type or of flags no broker sends, an AUTH among
 * them, and a WebSocket message of text. Its link is up
 * as MQTT.js reads a CONNACK of 0x00 whose Session Present is 0 and Maximum QoS is not 0,
 * whatever comes after it; any other CONNACK fails its start, naming its code or the property that
 * fails it, hands on nothing past it, and sends a DISCONNECT of 0x82 on a Session Present of 1 alone;
 * so does another packet before it, a DISCONNECT among them, named, with none. Its broker's
 * DISCONNECT ends its link as it is read, whether or not its broker closes behind it. A message of
 * QoS 2, which it subscribes to none of, is acknowledged and handed on to nobody, its
 * link kept. Its leg is secure under TLS or to the
 * loopback. It is refused as it is built given a URL that holds user information, before its scheme
 * is judged and naming nothing of it; and given a password or its provider over `mqtt` or `ws` to a
 * host off the loopback, unless `securedElsewhere` says its leg is secured elsewhere (spec 15.26).
 * Over a WebSocket, whose upgrade names its subprotocol or fails its start, it sends one close once its 101 was read: its broker's own code and reason
 * where its broker closed first, 1000 otherwise. Its link is lost as its broker's close is read,
 * and its stop waits for its broker's close and its end of the connection, at most 5 seconds from
 * its DISCONNECT's write and within its connectTimeout (RFC 6455 §7.1.1, spec 15.26). Over TCP, its
 * stop ends its writing once its DISCONNECT is written, its `close_notify` first under TLS, and
 * waits for its broker's end within the same bounds.
 * In a page, its WebSocket sends no message past 16 KiB, which Chromium sends as one frame. In Node,
 * it connects a host on the loopback to the loopback itself, a localhost name asking no resolver,
 * and through no proxy (spec 13.4); a page's WebSocket connects as its browser does.
 *
 * @example
 * const adapter = createMqttBrokerAdapter({ id: 'server', password, url: 'mqtts://broker:8883' });
 * const participant = createBrokerParticipant({ adapter });
 */
export const createMqttBrokerAdapter = (options: IMqttBrokerAdapterOptions): IMqttBrokerAdapter => {
  const {
    delivery = BROKER_DELIVERIES.AT_LEAST_ONCE,
    groups = true,
    id,
    maximumPacketSize = MAXIMUM_PACKET_SIZE,
    password,
    passwordProvider,
    url,
  } = options;
  // * its own bounds of its platform run on its platform's clock
  const platform = options[PLATFORM] ?? PLATFORM_CLOCK;
  // * a tls of no member is none
  const tls = tlsOf(options.tls);
  const keepAlive = assertHeldWithin('keepAlive', options.keepAlive ?? KEEP_ALIVE, {
    ceiling: LONGEST_KEEP_ALIVE,
  });
  const connectTimeout = assertHeldFinite(
    'connectTimeout',
    options.connectTimeout ?? CONNECT_TIMEOUT
  );

  if (typeof id !== 'string' || !isToken(id)) {
    throw new ProgrammerError(
      "an MQTT 5 adapter's id is its Client Identifier, a token of base64url's alphabet, 1 to 64 characters"
    );
  }

  if (
    !Number.isSafeInteger(maximumPacketSize) ||
    maximumPacketSize < 1 ||
    maximumPacketSize > LARGEST_PACKET_SIZE
  ) {
    throw new ProgrammerError(
      `maximumPacketSize is a whole number from 1 to ${String(LARGEST_PACKET_SIZE)}, not ${writtenOf(maximumPacketSize)}`
    );
  }

  // * the URL's text, scheme and host are judged before TLS and authentication
  if (holdsUserInformation(url)) {
    throw new ProgrammerError(USER_INFORMATION);
  }

  if (!isBrokerUrlWellFormed(url)) {
    throw new ProgrammerError(NOT_A_BROKER_URL);
  }

  let parsed: URL;

  try {
    parsed = new URL(url);
  } catch {
    throw new ProgrammerError(NOT_A_BROKER_URL);
  }

  const protocol = parsed.protocol;
  const target = brokerTargetOf(url);
  const read = urlHostOf(url);

  if (
    !['mqtt:', 'mqtts:', 'ws:', 'wss:'].includes(protocol) ||
    read === undefined ||
    !isHostName(read)
  ) {
    throw new ProgrammerError(NOT_A_BROKER_URL);
  }

  if (!isNode() && (protocol === 'mqtt:' || protocol === 'mqtts:')) {
    throw new ProgrammerError(
      'a page opens no TCP connection: its MQTT 5 broker is reached over ws or wss'
    );
  }

  if (tls !== undefined && !isNode()) {
    throw new ProgrammerError(
      'a page chooses no TLS client certificate, its browser does: authenticate it by a password'
    );
  }

  if (tls !== undefined && protocol !== 'mqtts:' && protocol !== 'wss:') {
    throw new ProgrammerError("an adapter's tls is carried over mqtts or wss");
  }

  if (tls !== undefined) {
    assertTls(tls);
  }

  assertAuthentication({ password, passwordProvider, tls });

  // * a password crosses off the machine under TLS, or over a leg its application says is secured
  // elsewhere (RFC 4616 §5); its leg's security stays as its URL says
  if (
    (password !== undefined || passwordProvider !== undefined) &&
    !(protocol === 'mqtts:' || isSecureUrl(url)) &&
    options.securedElsewhere !== true
  ) {
    throw new ProgrammerError(IN_THE_CLEAR);
  }

  const hostname = read;
  // * in Node, a host on the loopback is connected by Bead, a localhost name to the loopback itself
  // asking no resolver, and no host through a proxy (spec 13.4); a page's WebSocket connects as its
  // browser does
  const isOnTheLoopback = isNode() && isLoopbackUrl(url);
  const isStreamOwned = isOnTheLoopback && (protocol === 'mqtt:' || protocol === 'mqtts:');

  const isAtMostOnce = delivery === BROKER_DELIVERIES.AT_MOST_ONCE;
  const emitter = createEmitter<{ down: [IBrokerDown]; message: [IBrokerMessage] }>();
  const capabilities = Object.freeze({
    ...ALL_CAPABILITIES,
    groups,
    // * QoS 0 has no PUBACK, so no word of a subscriber
    noSubscriber: !isAtMostOnce,
  });
  let current: IIncarnation | undefined;
  const starts = createLinkStarts(id, { asksPassword: passwordProvider !== undefined });
  // what its last link's CONNACK said, read while it is down
  let lastMaximumPacketSize = LARGEST_PACKET_SIZE;
  let unsettled = 0;

  const notUp = (): GenericError => {
    return new GenericError(`the link of ${id} is not up`);
  };

  const afterConnectTimeout = (callback: () => void): TimeoutId => {
    return platform.setTimeout(callback, Math.min(connectTimeout, LONGEST_TIMER));
  };

  const live = (): IIncarnation | undefined => {
    return current?.isLinked === true && current.ending === undefined && current.client.connected
      ? current
      : undefined;
  };

  // what an incarnation that ends leaves of the gauge
  const forget = (incarnation: IIncarnation): void => {
    unsettled -= incarnation.unsettled;
    incarnation.unsettled = 0;
  };

  // * an incarnation ended: `down` told once, then the pending operations failed and its client
  // discarded with no packet of its own
  const retire = (
    incarnation: IIncarnation,
    error: Error,
    retireOptions?: { isInCallback?: boolean | undefined }
  ): void => {
    if (incarnation.isRetired) {
      return;
    }

    const tellLoss =
      incarnation.isLinked &&
      (incarnation.ending === undefined ||
        incarnation.inFlight > 0 ||
        incarnation.subscriptions.size > 0);

    incarnation.isRetired = true;
    incarnation.isLinked = false;
    forget(incarnation);

    if (current === incarnation && incarnation.ending === undefined) {
      current = undefined;
    }

    if (tellLoss) {
      // ! each within a guard: its participant hears its loss though a listener ahead of it throws
      emitter.emitEach('down', {
        onError: noop,
        params: [{ isTakenOver: incarnation.isTakenOver }],
      });
    }

    // * a loss its stop does not tell fails nothing in its own words: what is left fails as that stop
    // does (spec 15.24)
    const reason =
      incarnation.ending !== undefined && !tellLoss
        ? new GenericError(`the link of ${id} stopped`)
        : error;

    for (const fail of [
      ...incarnation.failures,
      ...incarnation.subscriptions,
      ...incarnation.unsubscriptions,
      ...incarnation.unwritten,
    ]) {
      fail(reason);
    }

    for (const { fail } of incarnation.waiting.splice(0)) {
      fail(reason);
    }

    incarnation.failures.clear();
    incarnation.subscriptions.clear();
    incarnation.unsubscriptions.clear();
    incarnation.reasons.clear();
    incarnation.refusals.clear();
    incarnation.filters.clear();
    incarnation.subscribing.clear();
    incarnation.unsubscribing.clear();
    incarnation.publishing.clear();
    incarnation.drained?.();
    incarnation.settled?.();
    incarnation.over?.();

    // ! a client whose network connection never opened has no stream to end
    const end = (): void => {
      if (incarnation.isDisconnecting) {
        return;
      }

      try {
        incarnation.client.end(true);
      } catch {
        // nothing to end
      }
    };

    // ! inside one of MQTT.js's callbacks, its client ended on a later microtask: its own flush
    // walks the requests it holds, and a nested one would delete what the outer reads next
    if (retireOptions?.isInCallback === true) {
      queueMicrotask(end);
    } else {
      end();
    }
  };

  // its connection ended at once, no reset asked, whatever it had yet to write
  const endConnection = (incarnation: IIncarnation): void => {
    try {
      if (incarnation.hold === undefined) {
        incarnation.client.stream.destroy();
      } else {
        incarnation.hold.end();
      }
    } catch {
      // its stream ended
    }
  };

  // * a start failed on a Protocol Error of its broker's CONNACK of 0x00: its DISCONNECT of 0x82,
  // then its connection closed in stages, as a stop's is, within the same bound (spec 15.26)
  const disconnectAfter = (incarnation: IIncarnation): void => {
    const { client } = incarnation;
    const bound = platform.setTimeout(() => {
      endConnection(incarnation);
    }, MQTT_CLOSE_TIMEOUT);

    client.stream.once('close', () => {
      platform.clearTimeout(bound);
    });
    client.end(false, { reasonCode: REASON.PROTOCOL_ERROR });
  };

  // * a call MQTT.js failed with an error and no acknowledgement, its incarnation not retired: its
  // network connection ended or ending, so its link is lost first, `down` told, then every call it
  // awaited failed in the loss's words (spec 15.24)
  const isLostBy = (
    incarnation: IIncarnation,
    { answer, error }: { answer: unknown; error: unknown }
  ): boolean => {
    if (!isFailure(error) || answer !== undefined || incarnation.isRetired) {
      return false;
    }

    retire(incarnation, new GenericError(`the link of ${id} went down`, { cause: error }), {
      isInCallback: true,
    });

    return true;
  };

  // * a stop whose link is lost before its DISCONNECT is written ends there, where MQTT.js would wait
  // for that write its whole bound (spec 15.26)
  const cutShort = (incarnation: IIncarnation): void => {
    if (!isWritten(incarnation.client)) {
      incarnation.cut?.();
    }
  };

  // * its WebSocket's first close: a start under way failed at once, and a link neither stopped nor
  // ended lost as it goes, `down` told then, a takeover where a DISCONNECT of 0x8E came first (spec
  // 15.26)
  const closing = (incarnation: IIncarnation, cause: string): void => {
    incarnation.unlinked?.();

    if (incarnation.isRetired) {
      cutShort(incarnation);

      return;
    }

    retire(
      incarnation,
      new GenericError(`the link of ${id} went down`, { cause: new GenericError(cause) }),
      { isInCallback: true }
    );
  };

  // an operation of `incarnation`, failed as it ends, given up as `signal` aborts, its link then
  // retired: what it asked may have gone, and nothing of it enters another incarnation
  const awaited = <T>(
    incarnation: IIncarnation,
    {
      among = incarnation.failures,
      ...given
    }: Omit<IAwaitedOptions<T>, 'onAbort'> & { among?: Set<(error: Error) => void> | undefined }
  ): Promise<T> => {
    return awaitedAmong(among, {
      ...given,
      onAbort: () => {
        retire(
          incarnation,
          new GenericError(
            `the link of ${id} was retired: what it was asked was given up once it may have gone`
          )
        );
      },
    });
  };

  // * the next publications the quota frees, in their order
  const release = (incarnation: IIncarnation): void => {
    while (
      !incarnation.isRetired &&
      incarnation.inFlight < incarnation.receiveMaximum &&
      incarnation.waiting.length > 0
    ) {
      incarnation.waiting.shift()?.send();
    }

    incarnation.drained?.();
  };

  // * what it was handed to publish before its stop, sent and answered first: settles once nothing
  // waits on the quota and every PUBACK came, its link ended, or its connectTimeout passed
  // (spec 15.24)
  const drain = (incarnation: IIncarnation): Promise<void> => {
    return new Promise<void>((resolve) => {
      const done = (): void => {
        platform.clearTimeout(timer);
        incarnation.drained = undefined;
        resolve();
      };
      const timer = afterConnectTimeout(done);

      incarnation.drained = () => {
        if (incarnation.waiting.length === 0 && incarnation.inFlight === 0) {
          done();
        }
      };
      incarnation.drained();
    });
  };

  // * each filter its link asked or holds let go, one UNSUBSCRIBE each, all sent at once: settles
  // once every UNSUBACK came, 0x00 or 0x11 letting it go and 0x80 or more too, its link ended, or
  // `within` passed (spec 15.26, 15.27)
  const letGo = (incarnation: IIncarnation, within: number): Promise<void> => {
    // ! one filter a packet: one UNSUBSCRIBE of them all may pass its CONNACK's Maximum Packet Size,
    // which its broker ends the link for, its will published
    const asked = [...incarnation.filters.values()].map(({ filter }) => {
      return filter;
    });
    const answered = [...new Set(asked)].map((filter) => {
      return new Promise<void>((resolve) => {
        const done = (): void => {
          incarnation.failures.delete(done);
          resolve();
        };

        incarnation.failures.add(done);
        // ! a callback after its bound, the purge's 'Message removed' among them, serves nothing
        incarnation.client.unsubscribe(filter, done);
      });
    });

    return new Promise<void>((resolve) => {
      const timer = platform.setTimeout(resolve, Math.min(within, LONGEST_TIMER));

      void Promise.all(answered).then(() => {
        platform.clearTimeout(timer);
        resolve();
      });
    });
  };

  // settles once every message it handed on is settled, its link ended, or `within` passed
  const settledOf = (incarnation: IIncarnation, within: number): Promise<void> => {
    return new Promise<void>((resolve) => {
      const done = (): void => {
        platform.clearTimeout(timer);
        incarnation.settled = undefined;
        resolve();
      };
      const timer = platform.setTimeout(done, Math.min(within, LONGEST_TIMER));

      incarnation.settled = () => {
        if (incarnation.isRetired || incarnation.unsettled === 0) {
          done();
        }
      };
    });
  };

  // * its stop, once: what it was handed sent, what is left failed, each filter let go,
  // each message it handed on settled, then its DISCONNECT of 0x00 sent
  const endOf = async (incarnation: IIncarnation): Promise<void> => {
    // * one connectTimeout from its stop's call: what it was handed, then its UNSUBACKs, then the
    // settles
    const deadline = platform.performance.now() + connectTimeout;

    // ! before any packet awaiting its answer is let go below, whose PUBACK it waits on: what it
    // was handed goes first, so that its broker reads it before the DISCONNECT
    await drain(incarnation);

    const stopped = new GenericError(`the link of ${id} stopped`);

    for (const fail of incarnation.failures) {
      fail(stopped);
    }

    for (const { fail } of incarnation.waiting.splice(0)) {
      fail(stopped);
    }

    // ! after the drain, so that no UNSUBSCRIBE overtakes a publication waiting on its broker's
    // Receive Maximum; and before it retires, so that a message that comes meanwhile is still handed
    // on and settled: MQTT.js reads no UNSUBACK behind a PUBLISH it holds unacknowledged
    if (!incarnation.isRetired && incarnation.client.connected) {
      await letGo(incarnation, Math.max(1, deadline - platform.performance.now()));
    }

    // ! read again after each wait, in the turn that asks its DISCONNECT: a message handed on between
    // a settle and this turn would end unacknowledged
    while (!incarnation.isRetired && incarnation.unsettled > 0) {
      const left = deadline - platform.performance.now();

      if (left <= 0) {
        break;
      }

      await settledOf(incarnation, left);
    }

    // ! its link lost meanwhile, a packet its client cannot read among it: its stop ends where it
    // stopped, no DISCONNECT, its will going (spec 15.29); MQTT.js's `connected` outlives that loss
    if (incarnation.isRetired) {
      return;
    }

    incarnation.isRetired = true;
    incarnation.isLinked = false;
    incarnation.isStopping = true;
    incarnation.filters.clear();

    for (const fail of incarnation.subscriptions) {
      fail(stopped);
    }

    // * MQTT.js reads on past each message it holds, to its broker's end, and writes no PUBACK of it
    for (const drop of incarnation.held) {
      drop(DROPPED);
    }

    incarnation.held.clear();

    if (incarnation.client.connected) {
      // ! MQTT.js's clean end waits for every packet it awaits an answer to, a SUBACK or an UNSUBACK
      // that never comes among them: its DISCONNECT goes now, behind what was written
      for (const messageId of Object.keys(incarnation.client.outgoing)) {
        incarnation.client.removeOutgoingMessage(Number(messageId));
      }

      // * its DISCONNECT within a connectTimeout of its own, though the drain spent the first, and
      // its close within what is left of it: then its network connection ended at once, its broker
      // never answering
      await new Promise<void>((resolve) => {
        let bound: TimeoutId | undefined;
        const settle = (): void => {
          platform.clearTimeout(timer);
          platform.clearTimeout(bound);
          incarnation.cut = undefined;
          resolve();
        };
        const end = (): void => {
          endConnection(incarnation);
          settle();
        };
        const timer = afterConnectTimeout(end);

        // * over TCP it closes in stages: its writing ended, its broker's end awaited 5 seconds from
        // its DISCONNECT and within its connectTimeout, nothing it reads handed on (spec 15.26); over
        // a WebSocket, its hold does
        if (incarnation.hold === undefined) {
          incarnation.client.stream.once('finish', () => {
            bound = platform.setTimeout(end, MQTT_CLOSE_TIMEOUT);
          });
        }

        incarnation.cut = () => {
          settle();
          incarnation.client.stream.destroy();
        };
        incarnation.client.end(false, { reasonCode: 0 }, settle);
      });
    } else {
      incarnation.client.end(true);
    }

    for (const fail of [...incarnation.unwritten, ...incarnation.unsubscriptions]) {
      fail(stopped);
    }

    forget(incarnation);
  };

  // * MQTT.js reads on past each message it holds, and writes no PUBACK of it
  const letHeldGo = (incarnation: IIncarnation): void => {
    for (const drop of incarnation.held) {
      incarnation.held.delete(drop);
      drop(DROPPED);
    }
  };

  // ! MQTT.js holds what it writes to its next tick: the PUBACK of a message settled as it was handed
  // on goes before its connection's end, which would drop it. Nothing of a stop's goes so
  const releaseWrites = ({ client, isStopping }: IIncarnation): void => {
    // ! nor over a WebSocket in Node, which writes a chunk a frame: its end would follow the first
    if (isStopping || typeof client.stream._writev !== 'function') {
      return;
    }

    while (client.stream.writableCorked > 0) {
      client.stream.uncork();
    }
  };

  // * its end by what it read, its connection's end or its close among it, once each packet before is
  // handled, each message held let go: MQTT.js handles them a tick or a pause of its pipe later,
  // whatever its broker reads
  const endAfterRead = (incarnation: IIncarnation, end: () => void): void => {
    if (incarnation.over !== undefined) {
      return;
    }

    const over = (): void => {
      incarnation.over = undefined;
      releaseWrites(incarnation);
      end();
    };

    // ! nothing read is handed on once it is retired, nor handled once MQTT.js destroyed its stream,
    // on a PINGREQ left unanswered say: neither is waited for
    if (incarnation.isRetired || incarnation.client.stream.destroyed) {
      over();

      return;
    }

    incarnation.over = over;
    letHeldGo(incarnation);

    if (incarnation.received >= (incarnation.guard?.handed ?? 0)) {
      over();
    }
  };

  // ! handed on inside MQTT.js's hook, which holds its packet pump: its PUBACK goes once settled,
  // and its later `message` event is ignored, else each message would be handed on twice
  const handOn = (
    incarnation: IIncarnation,
    { done, packet }: { done: ((code: number) => void) | undefined; packet: IPublishPacket }
  ): void => {
    let isSettled = done === undefined;

    if (!isSettled) {
      unsettled += 1;
      incarnation.unsettled += 1;
    }

    emitter.emit('message', {
      isRetained: packet.retain,
      payload: new Uint8Array(packet.payload as Uint8Array),
      settle: () => {
        if (isSettled) {
          return;
        }

        isSettled = true;

        // * a message of a lost link is never acknowledged on the next one, nor one settled once its
        // stop asked its DISCONNECT
        if (current === incarnation && !incarnation.isRetired) {
          unsettled -= 1;
          incarnation.unsettled -= 1;
          done?.(0);
          incarnation.settled?.();
        }
      },
      topic: Object.freeze(packet.topic.split('/')),
    });

    // * a packet that ends its link read behind it
    if (incarnation.over !== undefined) {
      letHeldGo(incarnation);
    }
  };

  const linkWith = async (
    will: IBrokerStart['will'],
    { ask, signal }: { ask: AbortController; signal: AbortSignal | undefined }
  ): Promise<void> => {
    const asked = starts.count;
    // * one connectTimeout from its start's call: its password's ask, then its CONNACK
    const deadline = platform.performance.now() + connectTimeout;
    const secret =
      passwordProvider === undefined
        ? password
        : await askPassword(passwordProvider, { ask, clock: platform, connectTimeout, id, signal });

    if (asked !== starts.count) {
      throw new GenericError(`the link of ${id} stopped as it started`);
    }

    const leftOf = (): number => {
      return Math.max(0, Math.min(deadline - platform.performance.now(), LONGEST_TIMER));
    };
    // * what gives a localhost name's race up: its start's signal, and its stop
    const giveUp = signal === undefined ? ask.signal : AbortSignal.any([ask.signal, signal]);
    // * a localhost name over `mqtt` or `mqtts` raced on the loopback before its client is built,
    // within its start's connectTimeout
    let raced: IStream | undefined;

    if (isStreamOwned && isLocalhostName(hostname)) {
      try {
        raced = await raceLoopback(mqttPortOf(parsed), {
          clock: platform,
          signal: giveUp,
          timeout: leftOf(),
        });
      } catch (reason) {
        if (signal?.aborted === true) {
          throw toCancelError(signal);
        }

        if (ask.signal.aborted) {
          throw toError(ask.signal.reason);
        }

        // * no socket opened: its every attempt failed, or its connectTimeout passed
        const said = isConnectFailure(reason) ? `; ${loopbackSentenceOf(hostname) ?? ''}` : '';

        throw new GenericError(
          `the link of ${id} ended before its CONNACK: ${toError(reason).message}${said}`,
          { cause: reason }
        );
      }

      if (asked !== starts.count) {
        raced.destroy();

        throw new GenericError(`the link of ${id} stopped as it started`);
      }
    }

    const left = leftOf();
    // * the server name its TLS sends and checks, a final dot dropped (spec 13.4): MQTT.js and `ws`
    // keep one given, and name the host as read otherwise
    const servername = tlsServerNameOf(hostname);
    const named = servername === undefined ? {} : { servername };

    // the incarnation its hook hands messages on in, once its client is built
    const hooked: { incarnation?: IIncarnation | undefined } = {};
    // * its WebSocket's close held, built as its client connects, its incarnation known by then
    const heldClose = <Socket extends IClosingSocket>(socket: Socket): Socket => {
      // ! both before `ws`'s own check of its answer and MQTT.js's stream listen: `ws` joins two field
      // lines by a comma, which is no `mqtt`; a bump of `ws` re-reads its req.on('upgrade')
      socket.on?.('upgrade', ({ headers }) => {
        if (headers['sec-websocket-protocol'] !== SUBPROTOCOL) {
          hooked.incarnation?.refuse?.failed(NO_SUBPROTOCOL);
        }
      });
      socket.on?.('message', (_data, isBinary) => {
        if (!isBinary) {
          hooked.incarnation?.refuse?.lost(TEXT_MESSAGE);
        }
      });

      const hold = holdClose(socket, {
        closed: (cause) => {
          const { incarnation } = hooked;

          if (incarnation !== undefined) {
            endAfterRead(incarnation, () => {
              closing(incarnation, cause);
              incarnation.client.stream.destroy();
            });
          }
        },
        closing: (cause) => {
          const { incarnation } = hooked;

          // * what it read before that close is handled first
          if (incarnation !== undefined) {
            endAfterRead(incarnation, () => {
              closing(incarnation, cause);
            });
          }
        },
        destroy: () => {
          hooked.incarnation?.client.stream.destroy();
        },
        isStopping: () => {
          return hooked.incarnation?.isStopping === true;
        },
        platform,
      });

      if (hooked.incarnation !== undefined) {
        hooked.incarnation.hold = hold;
      }

      return socket;
    };
    // * one provider for each client built, which its link's requests take their identifiers from
    const identifiers = packetIdentifiersOf();
    const clientOptions: IClientOptions = {
      autoAssignTopicAlias: false,
      autoUseTopicAlias: false,
      clean: true,
      clientId: id,
      connectTimeout: Math.max(1, Math.ceil(left)),
      // ! in a page alone, each message one frame (spec 15.25): in Node, `ws` fragments none, and
      // its stream sends with a callback, which the sliced send would drop; there `ws` reassembles a
      // message whole, bounded by its Maximum Packet Size at least, no permessage-deflate offered
      ...(isNode()
        ? {
            wsOptions: {
              ...mqttWebSocketOptions(maximumPacketSize),
              // ! its close held on the socket MQTT.js builds of its own `ws`, handed over before a
              // stream wraps it: a one-file bundle holds no `ws` to look for on disk; a bump of
              // `ws` re-reads its initAsClient
              finishRequest: (
                request: { end(): unknown; path: string },
                socket: IClosingSocket
              ) => {
                heldClose(socket);
                // ! `ws` writes a URL's path and search, which leaves out a `?` with nothing after it
                request.path = target;
                request.end();
              },
              ...(protocol === 'wss:' ? named : {}),
              ...(isLocalhostName(hostname)
                ? {
                    // ! `http`'s callback form, which `ws` hands its request, and its types leave out
                    createConnection: loopbackCreateConnection(hostname, {
                      clock: platform,
                      signal: giveUp,
                      timeout: Math.max(1, left),
                    }) as never,
                  }
                : {}),
            },
          }
        : {
            createWebsocket: (webSocketUrl: string, protocols: string[]) => {
              const socket = new WebSocket(webSocketUrl, protocols);

              // ! before MQTT.js's own listeners: WebKit opens one whose answer names no
              // subprotocol, where the WHATWG's standard fails it, and MQTT.js's CONNECT would go
              socket.addEventListener('open', (event) => {
                if (socket.protocol !== SUBPROTOCOL) {
                  event.stopImmediatePropagation();
                  hooked.incarnation?.refuse?.failed(NO_SUBPROTOCOL);
                }
              });
              socket.addEventListener('message', (event) => {
                if (typeof event.data === 'string') {
                  event.stopImmediatePropagation();
                  hooked.incarnation?.refuse?.lost(TEXT_MESSAGE);
                }
              });

              return heldClose(withSlicedSends(socket));
            },
          }),
      // * handed on before its PUBACK, each QoS 1 message
      // oxlint-disable-next-line max-params, bead/options-last -- MQTT.js's own hook, whatever it takes
      customHandleAcks: (_topic, _message, packet: IPublishPacket, done) => {
        const { incarnation } = hooked;
        // ! it takes an error too, which its type leaves out (handlers/publish.js)
        const drop = done as unknown as (error: Error) => void;

        // ! failed, never left unanswered: MQTT.js would read nothing past it, its broker's end neither
        if (incarnation === undefined || incarnation.isRetired) {
          drop(DROPPED);

          return;
        }

        // ! one of QoS 2, which none of its subscriptions asks: dropped, its exchange completed, since
        // a broker may send its PUBREL behind a PUBREC that refuses, or keep that one counted
        // against its send quota (spec 15.29)
        if (packet.qos === 2) {
          done(REASON.SUCCESS);

          return;
        }

        incarnation.held.add(drop);
        handOn(incarnation, {
          done: (code) => {
            // * one let go already is answered no more
            if (incarnation.held.delete(drop)) {
              done(code);
            }
          },
          packet,
        });
      },
      incomingStore: droppingStoreOf(),
      keepalive: Math.ceil(keepAlive / 1_000),
      ...(platform === PLATFORM_CLOCK ? {} : { timerVariant: timerVariantOf(platform) }),
      manualConnect: true,
      messageIdProvider: identifiers,
      properties: {
        maximumPacketSize,
        receiveMaximum: RECEIVE_MAXIMUM,
      },
      protocolVersion: 5,
      queueQoSZero: false,
      reconnectOnConnackError: false,
      reconnectPeriod: 0,
      resubscribe: false,
      // * its User Name its id, unless its client certificate authenticates it (spec 15.26)
      ...(tls?.certificate === undefined ? { username: id } : {}),
      ...nodeTlsOf(tls),
      ...(protocol === 'mqtts:' ? named : {}),
      ...(secret === undefined ? {} : { password: secret }),
      ...(will === undefined
        ? {}
        : {
            will: {
              payload: will.payload as never,
              qos: 1,
              retain: false,
              topic: topicOf(will.topic),
            },
          }),
    };
    // ! MQTT.js takes a clientId from a URL's query and drops an IPv6 host's brackets:
    // hand it the URL's reading, never its text
    const isTcp = protocol === 'mqtt:' || protocol === 'mqtts:';
    const host = isTcp ? bareOf(hostname) : hostname;
    const reading: IBrokerUrlReading = {
      protocol: protocol.slice(0, -1) as NonNullable<IClientOptions['protocol']>,
      host,
      hostname: host,
      port:
        parsed.port === ''
          ? protocol === 'mqtt:'
            ? 1883
            : protocol === 'mqtts:'
              ? 8883
              : protocol === 'ws:'
                ? 80
                : 443
          : Number(parsed.port),
      ...(isTcp
        ? {}
        : {
            path: target,
          }),
    };
    const client = isStreamOwned
      ? loopbackLinkOf(reading, { clientOptions, raced })
      : mqtt.connect({ ...clientOptions, ...reading });
    const held: IIncarnation = {
      client,
      cut: undefined,
      drained: undefined,
      ending: undefined,
      failures: new Set(),
      subscriptions: new Set(),
      unsubscriptions: new Set(),
      filters: new Map(),
      held: new Set(),
      guard: undefined,
      hold: undefined,
      firstUnanswerable: Infinity,
      identifiers,
      inFlight: 0,
      isDisconnecting: false,
      isLinked: false,
      isRefusalTold: false,
      isRefused: false,
      isRetired: false,
      isSharedRefused: false,
      isStopping: false,
      isTakenOver: false,
      maximumPacketSize: LARGEST_PACKET_SIZE,
      over: undefined,
      publishing: new Map(),
      reasons: new Map(),
      received: 0,
      heard: 0,
      refusals: new Map(),
      refuse: undefined,
      receiveMaximum: RECEIVE_MAXIMUM,
      requests: 0,
      settled: undefined,
      subscribing: new Map(),
      unsubscribing: new Map(),
      unlinked: undefined,
      unsettled: 0,
      unwritten: new Set(),
      waiting: [],
      writes: undefined,
    };

    hooked.incarnation = held;
    current = held;

    // * an acknowledgement its guard handed on as 0x80 given back its broker's own code, awaited or
    // not, before MQTT.js handles it, so that its refusal names that code; and a PUBACK's Reason
    // Code, which MQTT.js keeps from its publication's callback
    client.on('packetreceive', (packet: Packet) => {
      if (
        held.isRetired ||
        (packet.cmd !== 'puback' && packet.cmd !== 'suback' && packet.cmd !== 'unsuback') ||
        packet.messageId === undefined
      ) {
        return;
      }

      const key = refusalKeyOf(ACKNOWLEDGED[packet.cmd], packet.messageId);
      const noted = held.refusals.get(key);
      const code = noted?.shift();

      if (noted?.length === 0) {
        held.refusals.delete(key);
      }

      if (packet.cmd === 'puback') {
        held.reasons.set(packet.messageId, code ?? packet.reasonCode ?? 0);
      }

      if (code === undefined) {
        return;
      }

      // ! MQTT.js builds its refusal from this very packet, after this listener
      if (packet.cmd === 'puback') {
        packet.reasonCode = code;
      } else {
        packet.granted = [code];
      }
    });
    // a QoS 0 message, which no hook sees and no PUBACK answers
    // oxlint-disable-next-line bead/options-last -- MQTT.js's own event, whatever it takes
    client.on('message', (_topic, _payload, packet) => {
      if (packet.qos === 0 && !held.isRetired) {
        handOn(held, { done: undefined, packet });
      }
    });
    // ! MQTT.js answers a PUBREL behind this hook, its own to override: none once its link ended or
    // its stop asked its DISCONNECT, or that PUBCOMP, written past the end of its writing, would end
    // it before its DISCONNECT goes (spec 15.26)
    client.handleMessage = (packet, callback) => {
      callback(packet.qos === 2 && held.isRetired ? DROPPED : undefined);
    };
    // ! told as MQTT.js begins to handle a packet, which it does within that turn: once the last one
    // before its end is handled
    client.on('packetreceive', (packet: Packet) => {
      held.received += 1;

      if (packet.cmd === 'publish') {
        held.heard += 1;
      }

      if (held.over !== undefined && held.received === held.guard?.handed) {
        queueMicrotask(() => {
          held.over?.();
        });
      }
    });

    // * over TCP each packet goes in a write of its own, as on the other sides: a WebSocket's writes
    // are MQTT.js's, joined in a page and a message a piece in Node
    if (isTcp) {
      client.on('packetsend', () => {
        held.writes?.begin();
      });
    }

    // * a packet its client cannot read ends its link, no DISCONNECT, its start failed before its
    // CONNACK, and its stop ended at its stop (spec 15.26, 15.29): retired as MQTT.js asks for its
    // DISCONNECT of 0x81, before a byte of it goes and before MQTT.js fails what that link awaits
    client.on('packetsend', (packet: Packet) => {
      if (packet.cmd === 'publish') {
        held.requests += 1;

        // * one of QoS 0 is never answered: its refusal may come at any time after it
        if (packet.qos === 0 || packet.messageId === undefined) {
          held.firstUnanswerable = Math.min(held.firstUnanswerable, held.requests);
        } else {
          held.publishing.set(packet.messageId, held.requests);
        }
      }

      if (packet.cmd !== 'disconnect' || packet.reasonCode !== REASON.MALFORMED_PACKET) {
        return;
      }

      // * one its stop released, behind a message it held, before it asked its own DISCONNECT
      if (held.isRetired) {
        client.stream.destroy();

        return;
      }

      releaseWrites(held);
      // ! its will goes (docs/support.md, "Leveled down"); a bump of MQTT.js re-reads
      // _onParserError, and _writePacket, which tells packetsend before it writes
      retire(
        held,
        new GenericError(
          `the link of ${id} went down: its broker sent a packet its client cannot read`
        )
      );
    });

    // * one it cannot read once its stop asked its DISCONNECT ends that stop while its DISCONNECT is
    // unwritten (spec 15.29)
    client.on('error', (error) => {
      if (held.isRetired && 'code' in error && error.code === REASON.MALFORMED_PACKET) {
        cutShort(held);
      }
    });

    try {
      await new Promise<void>((resolve, reject) => {
        let lastError: Error | undefined;
        // whether its first CONNACK was read, and whether its start settled
        let isJudged = false;
        let isSettled = false;
        const timer = platform.setTimeout(() => {
          fail(
            new GenericError(
              `the link of ${id} had no CONNACK within ${String(connectTimeout)} ms, its connectTimeout`
            )
          );
        }, left);
        const fail = (error: Error): void => {
          isSettled = true;
          platform.clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          reject(error);
        };
        const abort = (): void => {
          fail(toCancelError(signal as AbortSignal));
        };

        if (signal?.aborted === true) {
          abort();

          return;
        }

        signal?.addEventListener('abort', abort, { once: true });
        client.on('error', (error) => {
          lastError = error;
        });
        const ended = (): void => {
          // where its stream took a localhost name to the loopback itself, and its every
          // attempt failed: no socket opened (spec 13.4)
          const said =
            isOnTheLoopback && isConnectFailure(lastError)
              ? loopbackSentenceOf(hostname)
              : undefined;

          fail(
            new GenericError(
              `the link of ${id} ended before its CONNACK${lastError === undefined ? '' : `: ${lastError.message}`}${said === undefined ? '' : `; ${said}`}`,
              { cause: lastError }
            )
          );
        };

        client.once('close', ended);
        // * over a WebSocket, as its close goes: its connection ends later, within its close bound
        held.unlinked = ended;
        // ! MQTT.js parses and handles within one push what its stream pushes, a CONNACK first, so
        // this judgment precedes the guard's for a packet beside it; a bump of MQTT.js re-reads its
        // writable's _write and handlers/index.js, and twin A pins it
        client.on('packetreceive', (packet: Packet) => {
          if (packet.cmd !== 'connack' || isJudged) {
            return;
          }

          isJudged = true;

          // * a start already failed, by its signal or its timer, takes no CONNACK after
          if (isSettled) {
            return;
          }

          if (held.isRetired || held.ending !== undefined) {
            fail(new GenericError(`the link of ${id} stopped as it started`));

            return;
          }

          const { properties = {}, reasonCode: code } = packet;

          // * by its own code, which MQTT.js reads in every MQTT 5 CONNACK, before MQTT.js's error:
          // MQTT 5 names none under 0x80 (§3.2.2.2)
          if (code !== undefined && code !== REASON.SUCCESS) {
            const name =
              code >= FIRST_FAILURE
                ? (mqtt.ReasonCodes as Readonly<Record<number, string | undefined>>)[code]
                : undefined;

            fail(
              new GenericError(
                `its broker refused the link of ${id}: CONNACK ${reasonOf(code)}${name === undefined ? '' : `, ${name}`}`
              )
            );

            return;
          }

          // * Clean Start 1 leaves no session to resume ([MQTT-3.2.2-4])
          if (packet.sessionPresent) {
            // ! MQTT.js writes a DISCONNECT only once it says it connected, in a page a microtask
            // later than this event: marked here, or its start's failure would end its client first
            held.isRefused = true;
            held.isDisconnecting = true;
            client.once('connect', () => {
              disconnectAfter(held);
            });
            fail(
              new GenericError(`the broker of ${id} says Session Present 1 under Clean Start 1`)
            );

            return;
          }

          // * its subscriptions and its will are of QoS 1, which a broker of Maximum QoS 0 refuses
          if (properties.maximumQoS === 0) {
            // ! MQTT.js refuses a CONNACK by its code, after this listener: given one that fails,
            // it reads nothing more of its stream and destroys it, no DISCONNECT, its _onConnect
            // never called; the code goes nowhere else, and a bump of MQTT.js re-reads
            // handlers/connack.js (spec 15.26)
            packet.reasonCode = UNSPECIFIED_ERROR;
            fail(
              new GenericError(`the broker of ${id} says Maximum QoS 0, and its link is of QoS 1`)
            );

            return;
          }

          isSettled = true;
          platform.clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          held.unlinked = undefined;
          held.maximumPacketSize = properties.maximumPacketSize ?? LARGEST_PACKET_SIZE;
          held.receiveMaximum = properties.receiveMaximum ?? RECEIVE_MAXIMUM;
          held.isSharedRefused = properties.sharedSubscriptionAvailable === false;
          lastMaximumPacketSize = held.maximumPacketSize;
          // * up as its CONNACK is read, whatever comes after it (spec 15.26)
          held.isLinked = true;

          // ! MQTT.js takes any Server Keep Alive above 0 (its client's keepalive getter) and arms
          // its manager in _onConnect, after this event, before it emits connect: its own, the
          // shorter, set back once connect comes (spec 15.26); a bump re-reads _onConnect and
          // KeepaliveManager, and a longer one's test pins it
          const ownKeepAlive = Math.ceil(keepAlive / 1_000);

          if ((properties.serverKeepAlive ?? 0) > ownKeepAlive) {
            client.once('connect', () => {
              if (!held.isRetired) {
                (client.keepaliveManager as KeepaliveManager | null)?.setKeepalive(ownKeepAlive);
              }
            });
          }
          // * its link lost: once, as its network connection ends, unless it was stopped
          client.on('close', () => {
            retire(held, new GenericError(`the link of ${id} went down`));
          });

          // * its start is over: its down's listener may start anew
          starts.end(ask);

          resolve();
        });
        client.connect();

        if (isTcp) {
          withoutNagle(client.stream);
        }

        // MQTT.js forwards only selected stream errors to its client.
        const stream: Listened<IStream, IStreamEvents> = client.stream;

        stream.on('error', (error) => {
          lastError = error;
        });
        // ! its broker's end as it is read: MQTT.js tells it by its stream's `close`, which waits for
        // that stream's own writes, and its broker may never read them
        stream.once('end', () => {
          if (held.isRetired) {
            cutShort(held);
          } else if (held.isLinked || held.ending !== undefined) {
            endAfterRead(held, () => {
              retire(held, new GenericError(`the link of ${id} went down`));
              cutShort(held);
            });
          }
        });
        const failWith = (error: Error): void => {
          fail(error);
          retire(held, error);
          cutShort(held);
        };

        held.refuse = {
          failed: (what) => {
            failWith(new GenericError(`the link of ${id} ended before its CONNACK: ${what}`));
          },
          // * in every phase: its start failed where no CONNACK put its link up, its link lost once
          // one did, its stop ended once it began, while its DISCONNECT is unwritten, its down told
          // where it awaits a SUBACK or a PUBACK
          lost: (what) => {
            held.isRefused = true;
            endAfterRead(held, () => {
              failWith(new GenericError(`the link of ${id} went down: its broker sent ${what}`));
            });
          },
        };
        const { proxy } = client.stream as { proxy?: IWatchedStream };

        // ! in a page, MQTT.js's stream takes a chunk as its inner stream holds it, which may wait for
        // its browser before it gives its WebSocket any of it; a bump of MQTT.js re-reads its
        // BufferedDuplex.js and connect/ws.js
        held.writes =
          proxy === undefined ? watchWrites(client.stream) : watchThrough(client.stream, proxy);
        held.guard = guardPackets(client.stream, {
          // ! nothing read once its DISCONNECT is written ends its stop, where MQTT.js would destroy
          // its stream on a packet it refuses (spec 15.29)
          isDropping: () => {
            return held.isRefused || (held.isStopping && isWritten(client));
          },
          maximumPacketSize,
          onEnded: ({ code, isFirst }) => {
            if (isFirst) {
              held.refuse?.failed(
                code === undefined ? 'its broker sent another packet first' : disconnectOf(code)
              );

              return;
            }

            held.isTakenOver = code === REASON.SESSION_TAKEN_OVER;

            const error = new GenericError(
              held.isTakenOver
                ? `the link of ${id} was taken over`
                : `the link of ${id} was lost: ${disconnectOf(code ?? 0)}`
            );

            // * a request not authorized: its broker's answer to each SUBSCRIBE left without a SUBACK, told
            // before its link's loss, unless the last answer, or a publication sent before the first of
            // them, may be what it says again or refuses (MQTT 5.0 §3.14.2.1, spec 15.27)
            const unanswered = [...held.subscribing.values()];
            const first = Math.min(
              ...unanswered.map(({ place }) => {
                return place;
              })
            );

            if (
              code === REASON.NOT_AUTHORIZED &&
              // * at its stop each fails with its link, its down told first (spec 15.27)
              held.ending === undefined &&
              !held.isRefusalTold &&
              [held.firstUnanswerable, ...held.publishing.values()].every((place) => {
                return place > first;
              })
            ) {
              const { size } = held.subscribing;

              for (const { judge } of unanswered) {
                judge({ code, end: { error, unanswered: size } });
              }
            }

            endAfterRead(held, () => {
              retire(held, error);
              cutShort(held);
            });
          },
          // ! judged as its guard reads it: MQTT.js reads it behind each message it still holds, and its
          // link's loss may be told meanwhile, its broker's WebSocket closed behind it say, which would
          // have its refusal lost to that loss (spec 15.27)
          onAcknowledged: ({ code, identifier, type }) => {
            held.isRefusalTold = code === REASON.NOT_AUTHORIZED;

            if (type === ACKNOWLEDGEMENT_TYPES.PUBACK) {
              held.publishing.delete(identifier);
            } else if (type === ACKNOWLEDGEMENT_TYPES.SUBACK) {
              const asked = held.subscribing.get(identifier);

              held.subscribing.delete(identifier);
              asked?.judge({ code });
            } else {
              const judge = held.unsubscribing.get(identifier);

              held.unsubscribing.delete(identifier);

              // ! only while a message holds MQTT.js, which otherwise judges what it can read within
              // this push (spec 15.29), and once each message before it was heard (spec 15.21): messages
              // counted, not packets
              if (
                !held.isRetired &&
                held.held.size > 0 &&
                held.heard >= (held.guard?.messages ?? 0)
              ) {
                judge?.(code);
              }
            }
          },
          onRefusal: ({ code, identifier, type }) => {
            const key = refusalKeyOf(type, identifier);

            held.refusals.set(key, [...(held.refusals.get(key) ?? []), code]);
          },
          onTripped: (reason) => {
            held.refuse?.lost(reason);
          },
        });
      });
    } catch (reason) {
      retire(held, toError(reason));

      throw toError(reason);
    }
  };

  // * a topic's subscription let go, one UNSUBSCRIBE naming the filter `record` holds, or the topic
  // itself where none does
  const letGoOf = (
    incarnation: IIncarnation,
    { key, record }: { key: string; record: { readonly filter: string } | undefined }
  ): Promise<void> => {
    const filter = record?.filter ?? key;
    let timer: TimeoutId | undefined;

    const left = awaited<void>(incarnation, {
      among: incarnation.unsubscriptions,
      begin: ({ reject, resolve }) => {
        // ! one free, or MQTT.js would queue it unsaid: its filter kept for its stop (spec 15.27)
        if (incarnation.identifiers.isFull) {
          reject(new GenericError(NO_IDENTIFIER_FREE));

          return;
        }

        // * its UNSUBACK awaited within connectTimeout, past which it fails, its link kept so that
        // no will goes, and its filter kept, which its stop lets go (spec 15.27)
        timer = afterConnectTimeout(() => {
          reject(
            new GenericError(
              `the subscription of ${id} to ${filter} had no UNSUBACK within ${String(connectTimeout)} ms, its connectTimeout`
            )
          );
        });
        // ! its one code, its broker's own, 0x00 or 0x11 letting it go and 0x80 or more refusing it
        // (spec 15.27): its guard trips on any other, so none reaches here
        const judge = (code: number): void => {
          if (code !== REASON.SUCCESS && code !== REASON.NO_SUBSCRIPTION_EXISTED) {
            reject(
              new GenericError(
                `the broker of ${id} refused to let the subscription to ${filter} go: ${reasonOf(code)}`
              )
            );

            return;
          }

          // ! the record it let go alone: a SUBSCRIBE asked again meanwhile keeps its own
          if (record !== undefined && incarnation.filters.get(key) === record) {
            incarnation.filters.delete(key);
          }

          resolve();
        };
        // ! MQTT.js writes it within this call, or not at all
        const identified = (packet: Packet): void => {
          if (packet.cmd === 'unsubscribe' && packet.messageId !== undefined) {
            incarnation.unsubscribing.set(packet.messageId, judge);
          }
        };

        incarnation.client.on('packetsend', identified);
        // ! its request never given up: MQTT.js reads a late UNSUBACK, which drops its record
        incarnation.client.unsubscribe(filter, (error, unsuback) => {
          // ! once its stop's DISCONNECT is asked, the purge before it gives MQTT.js's own error, no
          // word of its broker's
          if (incarnation.isStopping || isLostBy(incarnation, { answer: unsuback, error })) {
            return;
          }

          // ! read before MQTT.js's own failure, which it gives beside a code of 0x80 or more and
          // names no code
          const code = (unsuback as { granted?: number[] } | undefined)?.granted?.[0];

          if (code === undefined) {
            reject(toError(error));

            return;
          }

          judge(code);
        });
        incarnation.client.off('packetsend', identified);
      },
    });
    const settled = (): void => {
      platform.clearTimeout(timer);
    };

    left.then(settled, settled);

    // ! handed back as it is, never through a `finally`, which would tell its failure behind its stop
    return left;
  };

  const adapter: IMqttBrokerAdapter = {
    capabilities,
    delivery,
    id,
    isSecure: protocol === 'mqtts:' || isSecureUrl(url),
    type: TRANSPORT_MQTT,
    get isLinked() {
      return live() !== undefined;
    },
    get unsettled() {
      return unsettled;
    },

    // * the last link's bound while it is down, a start under way among it
    maximumPayloadBytes: (topic) => {
      return (
        largestPayload(topicOf(topic), live()?.maximumPacketSize ?? lastMaximumPacketSize, {
          qos: isAtMostOnce ? 0 : 1,
        }) ?? 0
      );
    },
    off: emitter.off,
    on: emitter.on,
    publish: (publication: IBrokerPublication) => {
      const { expiresAfter, payload, signal, topic } = publication;

      // * its caller's misuse, refused as it is asked, naming no topic and sending nothing (spec
      // 15.24)
      if (!isOfTokens(topic)) {
        return Promise.reject(new GenericError('a publication to a topic that is not of tokens'));
      }

      const incarnation = live();

      if (incarnation === undefined) {
        return Promise.reject(notUp());
      }

      const name = topicOf(topic);
      const hasLife = expiresAfter !== undefined;
      const qos = isAtMostOnce ? 0 : 1;
      const bytes = publishBytes(encoder.encode(name).length, payload.length, {
        hasLife,
        qos,
      });

      // ! counted before it goes: its broker ends the whole link on one past its bound
      if (bytes > incarnation.maximumPacketSize) {
        return Promise.reject(
          new GenericError(
            `a PUBLISH of ${byteCountOf(bytes)}, past its broker's Maximum Packet Size, ${byteCountOf(incarnation.maximumPacketSize)}`
          )
        );
      }

      const publishOptions = {
        qos,
        retain: false,
        ...(hasLife ? { properties: { messageExpiryInterval: secondsOf(expiresAfter) } } : {}),
      } as const;

      if (qos === 0) {
        return awaited<BrokerPublished>(incarnation, {
          among: incarnation.unwritten,
          begin: ({ reject, resolve }) => {
            incarnation.client.publish(name, payload as never, publishOptions, (error) => {
              if (isFailure(error)) {
                reject(toError(error));
              }
            });
            // ! MQTT.js calls back once its stream takes the packet, written or not
            incarnation.writes?.onceWritten(() => {
              if (incarnation.hold?.isShut !== true) {
                resolve(BROKER_PUBLISHED.TAKEN);
              }
            });
          },
          signal,
        });
      }

      return new Promise<BrokerPublished>((resolve, reject) => {
        let isSent = false;
        const sent = (): void => {
          incarnation.inFlight -= 1;
          release(incarnation);
        };
        const entry = {
          fail: (error: Error) => {
            signal?.removeEventListener('abort', leave);
            reject(error);
          },
          send: () => {
            isSent = true;
            signal?.removeEventListener('abort', leave);
            incarnation.inFlight += 1;
            awaited<BrokerPublished>(incarnation, {
              begin: ({ reject: refuse, resolve: take }) => {
                // ! one free, or MQTT.js would queue it unsaid (spec 15.27)
                if (incarnation.identifiers.isFull) {
                  refuse(new GenericError(NO_IDENTIFIER_FREE));

                  return;
                }

                incarnation.client.publish(
                  name,
                  payload as never,
                  publishOptions,
                  (error, packet) => {
                    if (isLostBy(incarnation, { answer: packet, error })) {
                      return;
                    }

                    // * a code its table names, or one of 0x80 or more its guard handed on as 0x80,
                    // its broker's own given back: any other loses its link first
                    const messageId = (packet as { messageId?: number } | undefined)?.messageId;
                    const code =
                      (messageId === undefined ? undefined : incarnation.reasons.get(messageId)) ??
                      (error as { code?: number } | undefined)?.code ??
                      0;

                    if (messageId !== undefined) {
                      incarnation.reasons.delete(messageId);
                    }

                    if (code >= FIRST_FAILURE) {
                      refuse(
                        new BrokerDeniedError(
                          `the broker of ${id} refused a publication, PUBACK ${reasonOf(code)}`,
                          { cause: error }
                        )
                      );
                    } else if (isFailure(error) && code === REASON.SUCCESS) {
                      refuse(toError(error));
                    } else {
                      take(
                        code === REASON.NO_MATCHING_SUBSCRIBERS
                          ? BROKER_PUBLISHED.NO_SUBSCRIBER
                          : BROKER_PUBLISHED.TAKEN
                      );
                    }
                  }
                );
              },
              signal,
            }).then(
              (published) => {
                resolve(published);
                sent();
              },
              (error: unknown) => {
                reject(toError(error));
                sent();
              }
            );
          },
        };
        // * a publication that waits on the quota leaves it unsent as its signal aborts, its link kept
        const leave = (): void => {
          const index = incarnation.waiting.indexOf(entry);

          if (!isSent && index !== -1 && signal !== undefined) {
            incarnation.waiting.splice(index, 1);
            reject(toCancelError(signal));
            incarnation.drained?.();
          }
        };

        if (signal?.aborted === true) {
          reject(toCancelError(signal));

          return;
        }

        signal?.addEventListener('abort', leave, { once: true });
        incarnation.waiting.push(entry);
        release(incarnation);
      });
    },
    receiveBound: (topic) => {
      return largestPayload(topicOf(topic), maximumPacketSize) ?? 0;
    },
    start: (startOptions) => {
      return starts.run(
        (ask) => {
          return linkWith(startOptions?.will, { ask, signal: startOptions?.signal });
        },
        { isUp: current !== undefined }
      );
    },
    stop: async () => {
      const incarnation = current;

      starts.stop();

      if (incarnation === undefined) {
        return;
      }

      incarnation.ending ??= endOf(incarnation);

      try {
        await incarnation.ending;
      } finally {
        if (current === incarnation) {
          current = undefined;
        }
      }
    },
    subscribe: (topic, subscription?: IBrokerSubscription) => {
      const group = subscription?.group;

      if (!isOfTokens(topic)) {
        return Promise.reject(new GenericError('a subscription to a topic that is not of tokens'));
      }

      const incarnation = live();

      if (group !== undefined && !groups) {
        return Promise.reject(new ProgrammerError(`the adapter of ${id} offers no groups`));
      }

      if (incarnation === undefined) {
        return Promise.reject(notUp());
      }

      if (group !== undefined && incarnation.isSharedRefused) {
        return Promise.reject(
          new GenericError(`the broker of ${id} offers no shared subscription, so no group`)
        );
      }

      const key = topicOf(topic);
      const filter = group === undefined ? key : groupFilterOf(group, topic);
      let timer: TimeoutId | undefined;

      const subscribed = awaited<void>(incarnation, {
        among: incarnation.subscriptions,
        begin: ({ reject, resolve }) => {
          // ! one free, or MQTT.js would queue it unsaid (spec 15.27)
          if (incarnation.identifiers.isFull) {
            reject(new GenericError(NO_IDENTIFIER_FREE));

            return;
          }

          // * recorded as its SUBSCRIBE goes, so that a stop before its SUBACK lets it go: its
          // broker, reading the link's packets in their order, installs it before that UNSUBSCRIBE
          const record = { filter };

          // * the SUBACK's one code, its broker's own, its guard tripping on a count other than one
          const judge: Judge = ({ code, end }) => {
            if (incarnation.ending !== undefined) {
              reject(new GenericError(`the link of ${id} stopped`));

              return;
            }

            if (code === 1) {
              resolve();

              return;
            }

            // ! kept where its broker may hold it, QoS 0 or 2 granted, which its stop lets go; a
            // code of 0x80 or more installed nothing
            if (code >= FIRST_FAILURE && incarnation.filters.get(key) === record) {
              incarnation.filters.delete(key);
            }

            if (code === REASON.SHARED_SUBSCRIPTIONS_NOT_SUPPORTED) {
              incarnation.isSharedRefused = true;
            }

            // * a DISCONNECT names no subscription: of several, any may be the one it refuses
            const refused =
              end === undefined || end.unanswered === 1
                ? `the subscription to ${filter}`
                : `one of the ${String(end.unanswered)} subscriptions it left unanswered, ${filter} among them`;

            reject(
              new BrokerDeniedError(
                `the broker of ${id} refused ${refused}: ${end === undefined ? reasonOf(code) : disconnectOf(code)}`,
                { cause: end?.error }
              )
            );
          };
          // ! MQTT.js writes it within this call, or not at all: its Packet Identifier told as it does
          const identified = (packet: Packet): void => {
            if (packet.cmd === 'subscribe' && packet.messageId !== undefined) {
              incarnation.requests += 1;
              incarnation.subscribing.set(packet.messageId, { judge, place: incarnation.requests });
            }
          };

          incarnation.filters.set(key, record);
          incarnation.client.on('packetsend', identified);
          incarnation.client.subscribe(
            filter,
            { nl: false, qos: 1, rap: false, rh: 2 },
            (...[error, , suback]: [unknown, unknown, { granted?: unknown } | undefined]) => {
              // * a SUBACK was judged as it was read: what is left is a call that failed unanswered
              if (!isLostBy(incarnation, { answer: suback, error }) && isFailure(error)) {
                reject(
                  new GenericError(
                    `the subscription of ${id} to ${filter} failed: ${toError(error).message}`,
                    { cause: error }
                  )
                );
              }
            }
          );
          incarnation.client.off('packetsend', identified);
          // * its SUBACK awaited within connectTimeout, past which it fails, its link kept so that no
          // will goes: its filter let go at once, its request kept, so that a later SUBACK is read and
          // holds nothing (spec 15.27)
          timer = afterConnectTimeout(() => {
            reject(
              new GenericError(
                `the subscription of ${id} to ${filter} had no SUBACK within ${String(connectTimeout)} ms, its connectTimeout`
              )
            );

            // ! its own record alone, on its link up: one asked again meanwhile keeps its own, and
            // a stop under way lets it go itself
            if (
              incarnation.isLinked &&
              incarnation.ending === undefined &&
              incarnation.filters.get(key) === record
            ) {
              letGoOf(incarnation, { key, record }).catch(noop);
            }
          });
        },
        signal: subscription?.signal,
      });
      const settled = (): void => {
        platform.clearTimeout(timer);
      };

      // ! handed back as it is, never through a `finally`, which would tell its refusal some
      // microtasks later than the loss of its link behind it
      subscribed.then(settled, settled);

      return subscribed;
    },
    unsubscribe: (topic) => {
      const incarnation = live();

      if (incarnation === undefined) {
        return Promise.reject(notUp());
      }

      const key = topicOf(topic);

      return letGoOf(incarnation, { key, record: incarnation.filters.get(key) });
    },
  };

  return adapter;
};
