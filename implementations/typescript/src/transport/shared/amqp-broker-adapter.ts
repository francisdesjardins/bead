// ── AMQP broker adapter ───────────────────────────────────────────────────────

// dependencies

import rhea, {
  type Connection,
  type ConnectionOptions,
  type Delivery,
  type EventContext,
  type Receiver,
  type Sender,
  type Session,
} from 'rhea';
import {
  answerDetach,
  bindInbox,
  declareInbox,
  deleteInbox,
  endSession,
  isNone,
  terminusOf,
} from './amqp-management';
import {
  encodeMessage,
  exchangeAddressOf,
  LARGEST_UINT,
  largestPayload,
  MAXIMUM_MESSAGE_SIZE,
  messageBytes,
  queueAddressOf,
  SECTION,
  topicOf,
} from './amqp-messages';
import {
  assertHeldFinite,
  assertHeldWithin,
  type IClock,
  LONGEST_TIMER,
  PLATFORM,
  PLATFORM_CLOCK,
  type TimeoutId,
} from './clock';
import { isOfTokens, isToken } from './broker-parcel';
import { BROKER_DELIVERIES, BROKER_PUBLISHED, TRANSPORT_AMQP } from './constants';
import { createEmitter } from './emitter';
import { byteCountOf, GenericError, ProgrammerError, toCancelError, toError } from './errors';
import { laterTask } from './later-task';
import { isConnectFailure, isLocalhostName, loopbackSentenceOf, raceLoopback } from './loopback';
import { noop } from './noop';
import {
  holdsUserInformation,
  isHostName,
  isBrokerUrlWellFormed,
  isSecureUrl,
  schemeOf,
  tlsServerNameOf,
  urlHostOf,
} from './secure';
import { assertTls, builtinOf, isNode, nodeTlsOf, tlsOf } from './tls';
import type {
  BrokerDelivery,
  BrokerPublished,
  BrokerTopic,
  IBrokerAdapter,
  IBrokerDown,
  IBrokerMessage,
  IBrokerPublication,
  IBrokerSubscription,
  ITlsOptions,
} from './types';
import { writtenOf } from './written-of';

export { MAXIMUM_MESSAGE_SIZE } from './amqp-messages';
export { BROKER_DELIVERIES, BROKER_PUBLISHED, TRANSPORT_AMQP } from './constants';
export type {
  BrokerDelivery,
  BrokerPublished,
  BrokerTopic,
  IBrokerAdapter,
  ITlsOptions,
} from './types';

// interfaces

export interface IAmqpBrokerAdapterOptions {
  /**
   * The clock its own bounds of its platform run on, its waits and a localhost name's race: the
   * platform's, which only a test replaces.
   *
   * @internal
   */
  readonly [PLATFORM]?: IClock | undefined;
  /**
   * How long its start waits for its password, where it asks its provider, its broker's OPEN and its
   * sessions, its inbox's subscription for its declaration, its binding and its receiver, and its
   * inbox's deletion; how long a name's subscription waits for its session and its ATTACH's answer,
   * past which it fails, its link kept; how long a name's let-go waits for what it handed on to be
   * settled and its DETACH answered, past which its link is lost; how long a sending session begun
   * after its start waits for its session and its ATTACH's answer, past which its link is lost; and
   * its stop; in milliseconds (spec 15.34, 15.37). Defaults to {@link CONNECT_TIMEOUT}.
   */
  connectTimeout?: number | undefined;
  /** At least once by default, each transfer unsettled; at most once, each settled (spec 15.35). */
  delivery?: BrokerDelivery | undefined;
  /** Its participant's id: the user its broker authenticates it as, and its OPEN's container-id. */
  id: string;
  /**
   * Its OPEN's idle-time-out, in milliseconds, from 1 to 1,073,741,823: it counts its link lost once
   * nothing came for twice it (spec 15.33). Defaults to {@link IDLE_TIMEOUT}.
   */
  idleTimeout?: number | undefined;
  /**
   * The credit it grants its inbox's receiver as it attaches, a whole number from 1 to
   * 2,147,483,647, a name's being 1; one more on each as each message is settled (spec 15.34,
   * 15.37). Defaults to {@link LINK_CREDIT}.
   */
  linkCredit?: number | undefined;
  /**
   * The largest message, as its publisher writes it, whose payload it takes: its receive bound's, a
   * whole number from 1 to 4,294,967,295 (spec 15.37). Defaults to {@link MAXIMUM_MESSAGE_SIZE}.
   */
  maximumMessageSize?: number | undefined;
  /**
   * Its password, SASL PLAIN's under its id, as given: UTF-8 text, never empty and holding no NUL
   * (spec 15.33, RFC 4616 §2). Refused with a {@link ProgrammerError} as it is built when it is not,
   * beside a `passwordProvider`, and beside a `tls` that names a `certificate`, taken beside one
   * that names `authorities` alone; and so is its adapter given neither it, its provider nor a
   * client certificate, since its link never authenticates as ANONYMOUS. Refused too over `amqp` to
   * a host off the loopback, unless `securedElsewhere` says its leg is secured elsewhere.
   */
  password?: string | undefined;
  /**
   * What hands its password at each link's start, before its connection opens, with a signal
   * aborted as its start's own signal aborts, as its link is stopped, as its `connectTimeout` passes,
   * and once its start ends, linked or not: so that one that expires renews with each incarnation.
   * Refused as `password` is, and beside it. Its start fails as it outlives that `connectTimeout`,
   * or as a stop meets it, whether or not it hears its signal, a later answer serving nothing; what it
   * throws fails its start, its cause; an answer that is no password fails it with a
   * {@link ProgrammerError} (spec 15.33).
   */
  passwordProvider?: ((options: { signal: AbortSignal }) => string | Promise<string>) | undefined;
  /**
   * Adds no TLS. Says that something the adapter cannot see secures its leg: TLS terminated before
   * its broker, or a tunnel or a network that keeps what crosses it confidential (MQTT 5.0
   * §5.4.12.2). Its password is then taken over a URL in the clear off the machine (spec 15.26,
   * 15.33). Its leg's security, `isSecure`, stays as its URL says, so a bearer credential still
   * crosses it only where a server's application says so with its transport's `secure`. A broker
   * reached by a container's or a service's name is off the loopback (spec 13.4): its application
   * says its leg is secured elsewhere only where it knows that the network between them keeps what
   * crosses it confidential.
   */
  securedElsewhere?: boolean | undefined;
  /**
   * Its TLS, over `amqps` (spec 15.39): its client certificate and key, which its broker maps to its
   * id by SASL EXTERNAL; and the authorities its broker's own certificate is judged by, in place of
   * the platform's roots. Refused with a {@link ProgrammerError} as it is built over `amqp`, and as
   * {@link ITlsOptions} says.
   */
  tls?: ITlsOptions | undefined;
  /** Its broker: `amqp://` or `amqps://`. */
  url: string;
  /** The virtual host its OPEN's hostname names, `vhost:` and it; its broker's default where none. */
  virtualHost?: string | undefined;
}

/** An adapter over AMQP 1.0 (spec 15.32 to 15.38): an adapter as any, its settlements counted. */
export interface IAmqpBrokerAdapter extends IBrokerAdapter {
  /** Whether its link is up: its broker's OPEN read and its inbox's receiver attached, and neither stopped nor lost since (spec 15.33). */
  readonly isLinked: boolean;
  /** The messages it handed its participant at least once that are not settled yet. */
  readonly unsettled: number;
}

// a receiver and its session: the inbox's, or a name's, its own
interface IReceiving {
  /** Told once it is let go and every message its receiver handed on was settled. */
  drained: (() => void) | undefined;
  /** The messages its receiver handed on at least once that are not settled yet. */
  handedOn: number;
  /** An inbox's deletion under way, or done: its receiver's DETACH that follows is no loss. */
  isDeleting: boolean;
  /** A name let go as asked: none handed on or credited after, and its loss no loss. */
  isLeaving: boolean;
  /** A name attached again, its ATTACH not answered yet: given no credit, and let go at once (spec 15.33). */
  isReattaching: boolean;
  receiver: Receiver | undefined;
  session: Session | undefined;
  readonly topic: BrokerTopic;
}

// a sender to the anonymous terminus, on its session: the inboxes', or the names'
interface ISending {
  isAttached: boolean;
  isEnded: boolean;
  /** Its ATTACH answered with no target: refused, its DETACH to follow. */
  isRefused: boolean;
  /** Its ATTACH's max-message-size, the bound of what it publishes; none named, the largest uint. */
  maximumMessageSize: number;
  /** Its transfers unsettled, by their delivery, until their outcome comes. */
  readonly pending: Map<
    Delivery,
    (outcome: { error?: Error; published?: BrokerPublished }) => void
  >;
  /** None until its session began. */
  sender: Sender | undefined;
  /** The transfers it asked of rhea, written or not. */
  sent: number;
  /** None while it waits for a channel. */
  session: Session | undefined;
  /** What ends its link once its sender was not attached in time; none on its link's start. */
  timer: TimeoutId | undefined;
  /** Its publications waiting on its session or its credit, in their order. */
  readonly waiting: {
    readonly fail: (error: Error) => void;
    readonly send: (sender: Sender) => void;
  }[];
}

// what waits for a channel of its connection
interface IWaiting {
  /** Whether it still wants one as its turn comes. */
  readonly isWanted: () => boolean;
  /** Takes the session it is given, to begin. */
  readonly use: (session: Session) => void;
}

// one network connection, from its OPEN to its end: every callback of a former one does nothing
interface IIncarnation {
  /** Its broker's OPEN's channel-max: its sessions number one more at most. */
  channelMax: number;
  /**
   * Its sessions but its management's, each from its BEGIN until rhea freed its channel, once its
   * broker's END came: each counts against channel-max until then (AMQP 1.0 §2.7.1).
   */
  readonly channels: Set<Session>;
  readonly connection: Connection;
  /** Told, while its stop drains it, each time a publication settles. */
  drained: (() => void) | undefined;
  /** What its awaited operations are failed with as it ends. */
  readonly failures: Set<(error: Error) => void>;
  inbox: IReceiving | undefined;
  /** The session its inbox's receiver is held on. */
  inboxSession: Session | undefined;
  /** Open, its OPEN read and its sessions begun, and not ended: what is asked of it goes. */
  isLinked: boolean;
  isRetired: boolean;
  /** Up, once its inbox's receiver attached, and not ended: its end then its link lost (spec 15.33). */
  isUp: boolean;
  /** Each name's receiver, by its topic. */
  readonly names: Map<string, IReceiving>;
  /** The names' sessions among `channels`. */
  readonly nameChannels: Set<Session>;
  /** Each name's subscription under way, by its topic, until its ATTACH is answered. */
  readonly pending: Map<
    string,
    {
      readonly attached: Promise<void>;
      isGivenUp: boolean;
      /** Gives up on it before its session began. */
      readonly leave: () => void;
      readonly receiving: IReceiving;
    }
  >;
  /** The names whose receiver its broker ended and it attached again: a second loss is the link's. */
  readonly reattached: Set<string>;
  /** Its two sending sessions: to inboxes, and to names. */
  readonly sending: { inboxes: ISending | undefined; names: ISending | undefined };
  /** Its stop under way, which a later stop shares. */
  stopping: Promise<void> | undefined;
  /** What waits for a channel, first in, first out: a held name attached again, a sending session, a name asked. */
  readonly waiting: Record<'again' | 'asked' | 'sending', IWaiting[]>;
}

type SendingKind = keyof IIncarnation['sending'];

// constants

/** How long a start waits for its password, where it asks its provider, its broker's OPEN and its sessions, and a name's subscription for its session and its ATTACH's answer, by default: 30 seconds (spec 15.37). */
export const CONNECT_TIMEOUT = 30_000;

/** Its idle-time-out, by default: 30 seconds, its link counted lost silent for twice it (spec 15.37). */
export const IDLE_TIMEOUT = 30_000;

/** The credit its inbox's receiver grants, by default: 1,000 messages (spec 15.37). */
export const LINK_CREDIT = 1_000;

// ! AMQP's link-credit is a uint, AMQPNetLite's credit an int: both sides hold it to the int's
// range (docs/support.md, Leveled down)
const LARGEST_CREDIT = 2_147_483_647;

// the longest idle-time-out it announces: twice it still holds in a platform's timer (spec 15.37)
const LONGEST_IDLE_TIMEOUT = 1_073_741_823;

// the sessions beside its names: its inbox's, its two sending ones, and one for its management
const SESSIONS_BESIDE_NAMES = 4;

const ALL_CAPABILITIES = Object.freeze({ expiry: true, groups: true, will: false });

const encoder = new TextEncoder();

// the constructor rhea decodes each body section as, so that a value that merely looks like one is none
const SECTION_PROTOTYPE = Object.getPrototypeOf(
  rhea.message.data_section(Buffer.alloc(0))
) as object;

// helpers

// what a wait past its bound adds to its words where its session never began
const unfreed = (
  { channelMax }: IIncarnation,
  { session }: { readonly session: Session | undefined }
): string => {
  return session === undefined
    ? `, no session of its link freed a channel under its broker's channel-max, ${String(channelMax)}`
    : '';
};

// the condition and description an ended endpoint carries, as a refusal names it
const conditionOf = (error: unknown): string => {
  const { condition, description, message } = (error ?? {}) as {
    condition?: unknown;
    description?: unknown;
    message?: unknown;
  };

  if (typeof condition !== 'string') {
    return typeof message === 'string' ? message : 'no error';
  }

  return typeof description === 'string' && description !== ''
    ? `${condition}, ${description}`
    : condition;
};

// what a subscription fails with once an unsubscription met it as it attached (spec 15.34)
const metOf = (key: string): GenericError => {
  return new GenericError(`the subscription to ${key} was let go as it attached`);
};

// a life in whole milliseconds, rounded up, 1 at least and the largest uint at most (spec 15.35)
const ttlOf = (milliseconds: number): number => {
  return Math.min(LARGEST_UINT, Math.max(1, Math.ceil(milliseconds)));
};

// the payload of a message that is one Data section, or none
const payloadOf = (message: unknown): Uint8Array | undefined => {
  const body = (message as { body?: unknown } | undefined)?.body;

  if (
    body === null ||
    typeof body !== 'object' ||
    Object.getPrototypeOf(body) !== SECTION_PROTOTYPE ||
    // a Data section's described type, the one body a parcel is (AMQP 1.0 Messaging §3.2.6)
    (body as { typecode?: unknown }).typecode !== SECTION.DATA ||
    (body as { multiple?: unknown }).multiple === true
  ) {
    return undefined;
  }

  const { content } = body as { content?: unknown };

  return content instanceof Uint8Array ? content : undefined;
};

// a max-message-size an ATTACH named: none, or 0, is no maximum (AMQP 1.0 §2.7.3)
const boundOf = (named: unknown): number => {
  return typeof named === 'number' && named > 0 ? named : LARGEST_UINT;
};

/** A count held: a whole number from 1 to `largest`. */
const assertCount = (name: string, { largest, value }: { largest: number; value: unknown }) => {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > largest) {
    throw new ProgrammerError(
      `${name} is a whole number from 1 to ${String(largest)}, not ${writtenOf(value)}`
    );
  }

  return value as number;
};

// ! a connection ended at once: its CLOSE written, then its socket aborted, so that a broker that no
// longer answers holds nothing of it, and rhea's timers end with it
const abandon = (connection: Connection): void => {
  try {
    connection.close();
  } catch {
    // its socket never opened
  }

  setImmediate(() => {
    const { abort_socket: abort, socket } = connection as unknown as {
      abort_socket?: (socket: unknown) => void;
      socket?: unknown;
    };

    if (socket !== undefined) {
      abort?.call(connection, socket);
      // ! rhea lets go of its socket's errors as it aborts it: a write still under way fails unheard
      (socket as { on?: (event: string, listener: () => void) => void }).on?.('error', () => {
        // the connection is abandoned
      });
    }
  });
};

// the part of `node:tls` a raced socket is secured by
interface ITlsConnectLike {
  connect(options: object, listener: () => void): unknown;
}

// what rhea hands its `connect`: its connection's options, its transport among them
interface IGiven {
  transport?: string;
}

// rhea's `connect`, whatever it takes: its port, its host, its options and its callback
// oxlint-disable-next-line max-params, bead/options-last -- rhea's own `connect`, whatever it takes
type RheaConnect = (port: number, host: string, given: IGiven, done: () => void) => unknown;

/**
 * rhea's `connect` over `raced`, the socket a localhost name's race of the loopback won, asking no
 * resolver (spec 13.4): rhea's own connects by the platform's resolver. Under TLS, it lays TLS over
 * it with the options rhea hands it; in the clear, it calls rhea back from a microtask, the socket
 * already connected.
 */
const loopbackConnectOf = (raced: unknown): RheaConnect => {
  // oxlint-disable-next-line max-params, bead/options-last -- rhea's own `connect`, whatever it takes
  return (port, host, given, done) => {
    if (given.transport === 'tls' || given.transport === 'ssl') {
      return (builtinOf('node:tls') as ITlsConnectLike).connect(
        { ...given, host, port, socket: raced },
        done
      );
    }

    queueMicrotask(done);

    return raced;
  };
};

// ! no refusal names the password it refuses: a word never carries the secret
const NOT_A_PASSWORD = 'a password is a non-empty string holding no NUL';
// ! nor what its URL holds: its user information may be a secret
const USER_INFORMATION =
  "a broker's URL holds no user information: its id is its user, and its password its own";
const IN_THE_CLEAR =
  'a password crosses off the machine under TLS or over a leg secured elsewhere: link over amqps, or to a host on the loopback, or say its leg is secured elsewhere';

/** Whether `password` is one: UTF-8 text, never empty and holding no NUL (RFC 4616 §2). */
const isPassword = (password: unknown): password is string => {
  return typeof password === 'string' && password.length > 0 && !password.includes('\0');
};

/**
 * What its link authenticates by, held as it is built: a password, its provider, or a client
 * certificate alone, the authorities its broker is judged by beside any of them.
 */
const assertAuthentication = ({
  password,
  passwordProvider,
  tls,
}: Pick<IAmqpBrokerAdapterOptions, 'password' | 'passwordProvider' | 'tls'>): void => {
  const certificate = tls?.certificate;

  if (password !== undefined && passwordProvider !== undefined) {
    throw new ProgrammerError('a link takes a password or a password provider, not both');
  }

  if ((password !== undefined || passwordProvider !== undefined) && certificate !== undefined) {
    throw new ProgrammerError(
      'a link authenticates by its client certificate or by a password, not both'
    );
  }

  // * PLAIN's password is one octet at least, and ANONYMOUS no mechanism of its link (spec 15.33)
  if (password === undefined && passwordProvider === undefined && certificate === undefined) {
    throw new ProgrammerError(
      'an AMQP link authenticates by a password or by its client certificate'
    );
  }

  if (password !== undefined && !isPassword(password)) {
    throw new ProgrammerError(NOT_A_PASSWORD);
  }
};

// definition

/**
 * An adapter of RabbitMQ 4 over AMQP 1.0 and rhea (spec 15.32 to 15.38; decision 0043): each start a
 * new network connection, its container-id its id, authenticated by SASL PLAIN under its id or by
 * SASL EXTERNAL under its TLS client certificate, its idle-time-out its own, which no library
 * reconnects, recovers or holds anything for while down. On it a session for its inbox's receiver,
 * one for each name it serves, one sending to inboxes and one sending to names, each to the
 * anonymous terminus. Its inbox is a queue declared exclusive, classic and not durable through its
 * broker's management on that connection, then bound to its root's topic exchange by its name, so
 * that it ends with it. Each receiver is unsettled, first, of no max-message-size, its credit its
 * own: its inbox's `linkCredit` and a name's 1 as it attaches, and one more as each message is
 * settled `accepted`, never released nor modified; a name is let go within `connectTimeout`, what
 * it handed on settled and its DETACH answered, or its let-go fails, then its link is lost, a
 * microtask behind what its caller made as it awaited it, so that its caller reads that bound
 * passed, never its link lost (spec 15.21). Each publication is one message of the profile, counted
 * to its byte and refused past its sender's max-message-size, held to its sender's credit, later
 * ones waiting in their order; `accepted` is taken, `released` no
 * subscriber, any other outcome refuses it. The end of its connection, of its inbox's session or
 * receiver, is its link lost; a name's receiver its broker ends is attached again once, on a
 * session of its own, within `connectTimeout`, past which its link is lost. While it attaches
 * again, the name is held: subscribed again, held at once; let go, or stopped, let go at once, its
 * session ended and its receiver never given credit (spec 15.33). A name's first receiver an
 * unsubscription met as it attached is given no credit. Its stop, within its connectTimeout, takes
 * no publication, sends what waits on a sender's credit and awaits each outcome, fails what has not
 * gone by then, deletes its inbox through its broker's management, detaches each receiver, ends
 * each session and closes its connection with no error: once it settled, its broker hands it
 * nothing, a name's queue holding what comes to the name. No link of an id takes another over. Its
 * leg is secure under TLS or to the loopback; it runs in Node alone. It is refused as it is built
 * given a URL that holds user information, before its scheme is judged and naming nothing of it;
 * and given a password or its provider over `amqp` to a host off the loopback, unless
 * `securedElsewhere` says its leg is secured elsewhere (spec 15.33).
 *
 * @example
 * const adapter = createAmqpBrokerAdapter({ id: 'server', password, url: 'amqps://broker:5671' });
 * const participant = createBrokerParticipant({ adapter });
 */
export const createAmqpBrokerAdapter = (options: IAmqpBrokerAdapterOptions): IAmqpBrokerAdapter => {
  const {
    delivery = BROKER_DELIVERIES.AT_LEAST_ONCE,
    id,
    password,
    passwordProvider,
    url,
    virtualHost,
  } = options;
  // * its own bounds of its platform run on its platform's clock
  const platform = options[PLATFORM] ?? PLATFORM_CLOCK;
  // * a tls of no member is none
  const tls = tlsOf(options.tls);
  const idleTimeout = assertHeldWithin('idleTimeout', options.idleTimeout ?? IDLE_TIMEOUT, {
    ceiling: LONGEST_IDLE_TIMEOUT,
  });
  const connectTimeout = assertHeldFinite(
    'connectTimeout',
    options.connectTimeout ?? CONNECT_TIMEOUT
  );
  const linkCredit = assertCount('linkCredit', {
    largest: LARGEST_CREDIT,
    value: options.linkCredit ?? LINK_CREDIT,
  });
  const maximumMessageSize = assertCount('maximumMessageSize', {
    largest: LARGEST_UINT,
    value: options.maximumMessageSize ?? MAXIMUM_MESSAGE_SIZE,
  });

  if (typeof id !== 'string' || !isToken(id)) {
    throw new ProgrammerError(
      "an AMQP 1.0 adapter's id is the user its broker authenticates, a token of base64url's alphabet, 1 to 64 characters"
    );
  }

  // * read from its text before any parser, so that no parser's reading of it is ever named
  if (holdsUserInformation(url)) {
    throw new ProgrammerError(USER_INFORMATION);
  }

  const scheme = schemeOf(url);

  if (scheme === 'ws' || scheme === 'wss') {
    throw new ProgrammerError(
      'an AMQP 1.0 broker is reached by a URL of amqp or amqps naming its host: no open-source RabbitMQ 4 carries AMQP 1.0 over a WebSocket'
    );
  }

  if (!isBrokerUrlWellFormed(url)) {
    throw new ProgrammerError(
      'an AMQP 1.0 broker is reached by a URL of amqp or amqps naming its host'
    );
  }

  let parsed: URL;

  try {
    parsed = new URL(url);
  } catch {
    throw new ProgrammerError(
      'an AMQP 1.0 broker is reached by a URL of amqp or amqps naming its host'
    );
  }

  const read = urlHostOf(url);

  if (
    (parsed.protocol !== 'amqp:' && parsed.protocol !== 'amqps:') ||
    read === undefined ||
    !isHostName(read)
  ) {
    throw new ProgrammerError(
      'an AMQP 1.0 broker is reached by a URL of amqp or amqps naming its host'
    );
  }

  if (!isNode()) {
    throw new ProgrammerError(
      'an AMQP 1.0 adapter runs in Node alone: a page opens no TCP connection, and no open-source RabbitMQ 4 carries AMQP 1.0 over a WebSocket'
    );
  }

  if (tls !== undefined && parsed.protocol !== 'amqps:') {
    throw new ProgrammerError("an adapter's tls is carried over amqps");
  }

  if (tls !== undefined) {
    assertTls(tls);
  }

  assertAuthentication({ password, passwordProvider, tls });

  // * PLAIN's password crosses off the machine under TLS, or over a leg its application says is
  // secured elsewhere (RFC 4616 §5); its leg's security stays as its URL says
  if (
    (password !== undefined || passwordProvider !== undefined) &&
    !(parsed.protocol === 'amqps:' || isSecureUrl(url)) &&
    options.securedElsewhere !== true
  ) {
    throw new ProgrammerError(IN_THE_CLEAR);
  }

  const isAtMostOnce = delivery === BROKER_DELIVERIES.AT_MOST_ONCE;
  const isTls = parsed.protocol === 'amqps:';
  const host = read.replace(/^\[(.*)\]$/, '$1');
  // * a name without its final dot, none for an address (spec 13.4)
  const serverName = tlsServerNameOf(read);
  const port = parsed.port === '' ? (isTls ? 5671 : 5672) : Number(parsed.port);
  // * a localhost name connected to the loopback itself, asking no resolver; rhea reads no proxy
  const loopbackSaid = loopbackSentenceOf(host);
  const emitter = createEmitter<{ down: [IBrokerDown]; message: [IBrokerMessage] }>();
  const capabilities = Object.freeze({
    ...ALL_CAPABILITIES,
    // * a settled transfer has no outcome, so no word of a subscriber
    noSubscriber: !isAtMostOnce,
  });
  // * a container of its own, whose errors no endpoint heard are its own: none reaches the process
  const container = rhea.create_container({ id });

  container.on('error', () => {
    // each endpoint's end is heard where it is held
  });

  let current: IIncarnation | undefined;
  // each start and each stop its own, so that a stop as a start asks its password ends that start
  let starts = 0;
  let isStarting = false;
  // the start under way's ask, its provider's signal, which its stop aborts
  let asking: AbortController | undefined;
  // what its last link's senders' ATTACHes said, read while it is down
  const lastBounds: Record<SendingKind, number> = { inboxes: LARGEST_UINT, names: LARGEST_UINT };
  let unsettled = 0;

  const notUp = (): GenericError => {
    return new GenericError(`the link of ${id} is not up`);
  };

  const live = (): IIncarnation | undefined => {
    return current?.isLinked === true && !current.isRetired ? current : undefined;
  };

  const kindOf = (topic: BrokerTopic): SendingKind => {
    return topic[1] === 'i' ? 'inboxes' : 'names';
  };

  // what each sending session holds failed, it let go
  const endSending = (sending: ISending, error: Error): void => {
    if (sending.isEnded) {
      return;
    }

    sending.isEnded = true;
    platform.clearTimeout(sending.timer);

    for (const { fail } of sending.waiting.splice(0)) {
      fail(error);
    }

    for (const settle of sending.pending.values()) {
      settle({ error });
    }

    sending.pending.clear();
  };

  // * what it was handed to publish before its stop, sent and its outcome come first: settles once
  // nothing waits on a sender's credit or for its outcome (spec 15.24)
  const drain = (incarnation: IIncarnation): Promise<void> => {
    return new Promise<void>((resolve) => {
      incarnation.drained = () => {
        const isDrained = Object.values(incarnation.sending).every((sending) => {
          return (
            sending === undefined ||
            sending.isEnded ||
            (sending.waiting.length === 0 && sending.pending.size === 0)
          );
        });

        if (isDrained) {
          incarnation.drained = undefined;
          resolve();
        }
      };
      incarnation.drained();
    });
  };

  // * its stop, once, within one bounded shutdown: no down told, a stop is no loss, and no
  // publication taken from it; what it was handed sent first, then what is left failed, each
  // receiver detached, each session ended and its CLOSE sent
  const endOf = async (incarnation: IIncarnation): Promise<void> => {
    incarnation.isLinked = false;
    incarnation.isUp = false;

    // * each name attached again, given no credit yet, let go at once, its session ended
    for (const receiving of incarnation.names.values()) {
      if (receiving.isReattaching) {
        receiving.isLeaving = true;
        endSession(receiving.session);
      }
    }

    const { connection } = incarnation;
    // * one bounded shutdown: what does not come within it is not waited for
    const bounded = Promise.withResolvers<void>();
    const timer = platform.setTimeout(bounded.resolve, Math.min(connectTimeout, LONGEST_TIMER));
    const gone = new Promise<void>((resolve) => {
      connection.once('connection_close', () => {
        resolve();
      });
      connection.once('disconnected', () => {
        resolve();
      });
    });

    // ! before what waits is failed below: what it was handed goes first, its outcome awaited
    await Promise.race([bounded.promise, gone, drain(incarnation)]);
    incarnation.drained = undefined;
    incarnation.isRetired = true;

    if (current === incarnation) {
      current = undefined;
      unsettled = 0;
    }

    const stopped = new GenericError(`the link of ${id} stopped`);

    for (const fail of incarnation.failures) {
      fail(stopped);
    }

    incarnation.failures.clear();

    for (const sending of Object.values(incarnation.sending)) {
      if (sending !== undefined) {
        endSending(sending, stopped);
      }
    }

    const { inbox } = incarnation;

    // ! its inbox deleted by its broker's management, as its unsubscription deletes it: an exclusive
    // queue outlives its connection's CLOSE until its broker ends it, taking what comes meanwhile;
    // after the drain, so that what waits on a sender's credit is never overtaken
    if (inbox !== undefined && connection.is_open()) {
      const given = new AbortController();

      inbox.isDeleting = true;
      await Promise.race([
        bounded.promise,
        gone,
        deleteInbox(connection, { queue: topicOf(inbox.topic), signal: given.signal }).catch(() => {
          // * refused or lost: its link ends all the same, the queue with it
        }),
      ]);
      given.abort();
    }

    if (connection.is_open()) {
      // * each receiver detached, its DETACH awaited, then each session ended
      const receivings = [
        ...(incarnation.inbox === undefined ? [] : [incarnation.inbox]),
        ...incarnation.names.values(),
      ];

      await Promise.race([
        bounded.promise,
        gone,
        Promise.all(
          receivings.map(({ receiver }) => {
            return new Promise<void>((resolve) => {
              if (receiver === undefined || !receiver.is_open()) {
                resolve();

                return;
              }

              receiver.once('receiver_close', () => {
                resolve();
              });
              close(receiver);
            });
          })
        ),
      ]);

      for (const { session } of receivings) {
        endSession(session);
      }

      endSession(incarnation.inboxSession);

      for (const sending of Object.values(incarnation.sending)) {
        endSession(sending?.session);
      }

      // * then its CLOSE, of no error, and its peer's awaited
      try {
        connection.close();
      } catch {
        // its socket ended
      }

      await Promise.race([bounded.promise, gone]);
    }

    platform.clearTimeout(timer);
    abandon(connection);
  };

  // * an incarnation ended: what it awaits failed, what it holds let go, its connection abandoned;
  // `down` told once, where it was up
  const retire = (incarnation: IIncarnation, error: Error): void => {
    if (incarnation.isRetired) {
      return;
    }

    const wasUp = incarnation.isUp;

    incarnation.isRetired = true;
    incarnation.isLinked = false;
    incarnation.isUp = false;

    for (const fail of incarnation.failures) {
      fail(error);
    }

    incarnation.failures.clear();

    for (const sending of Object.values(incarnation.sending)) {
      if (sending !== undefined) {
        endSending(sending, error);
      }
    }

    abandon(incarnation.connection);

    if (current === incarnation) {
      current = undefined;
      unsettled = 0;
    }

    if (wasUp) {
      emitter.emit('down', { isTakenOver: false });
    }
  };

  // an operation of `incarnation`, failed as it ends, given up as `signal` aborts, `onAbort` then
  // undoing what it began
  const awaited = <T>(
    incarnation: IIncarnation,
    {
      begin,
      onAbort,
      signal,
    }: {
      begin: (settle: { reject: (error: Error) => void; resolve: (value: T) => void }) => void;
      onAbort?: ((error: Error) => void) | undefined;
      signal?: AbortSignal | undefined;
    }
  ): Promise<T> => {
    return new Promise<T>((resolve, reject) => {
      let isSettled = false;
      const done = (): void => {
        isSettled = true;
        incarnation.failures.delete(failure);
        signal?.removeEventListener('abort', abort);
      };
      const failure = (error: Error): void => {
        if (!isSettled) {
          done();
          reject(error);
        }
      };
      const abort = (): void => {
        if (!isSettled && signal !== undefined) {
          const error = toCancelError(signal);

          done();
          reject(error);
          onAbort?.(error);
        }
      };

      if (signal?.aborted === true) {
        reject(toCancelError(signal));

        return;
      }

      if (incarnation.isRetired) {
        reject(notUp());

        return;
      }

      incarnation.failures.add(failure);
      signal?.addEventListener('abort', abort, { once: true });
      begin({
        reject: failure,
        resolve: (value) => {
          if (!isSettled) {
            done();
            resolve(value);
          }
        },
      });
    });
  };

  // a session to begin at once, counted until rhea freed its channel
  const sessionOf = (incarnation: IIncarnation, { isName }: { isName: boolean }): Session => {
    const { channels, connection, nameChannels } = incarnation;
    const session = connection.create_session();

    channels.add(session);

    if (isName) {
      nameChannels.add(session);
    }

    session.once('session_close', () => {
      // ! rhea frees its channel two ticks after it tells its END: a session made before then would
      // take the next one
      laterTask(() => {
        channels.delete(session);
        nameChannels.delete(session);
        admit(incarnation);
      });
    });

    return session;
  };

  // * each session that waits given its channel, in its queue's order, while its broker's channel-max
  // leaves one (spec 15.34)
  const admit = (incarnation: IIncarnation): void => {
    const { channelMax, channels, nameChannels, waiting } = incarnation;

    // ! one channel kept for its management's session, which counts apart
    while (!incarnation.isRetired && channels.size < channelMax) {
      // * no name's session once its stop was called, a sending one still, for what it was handed
      const isNameLeft =
        incarnation.stopping === undefined &&
        nameChannels.size + SESSIONS_BESIDE_NAMES <= channelMax;
      const queue = [
        ...(isNameLeft ? [waiting.again] : []),
        waiting.sending,
        ...(isNameLeft ? [waiting.asked] : []),
      ].find(({ length }) => {
        return length > 0;
      });
      const next = queue?.shift();

      if (next === undefined) {
        return;
      }

      if (next.isWanted()) {
        next.use(sessionOf(incarnation, { isName: queue !== waiting.sending }));
      }
    }
  };

  // a session begun, settled once its broker's BEGIN came, failed as it ends first
  const begun = (session: Session): Promise<void> => {
    return new Promise<void>((resolve, reject) => {
      session.once('session_open', () => {
        resolve();
      });
      session.once('session_close', (context: EventContext) => {
        reject(
          new GenericError(
            `a session of ${id} ended as it began: ${conditionOf(context.session?.error)}`
          )
        );
      });
      session.begin();
    });
  };

  // ! the credit its broker left it: rhea counts a transfer against its credit only once it writes
  // it, a turn after it is asked, so what it was asked and has not written yet is deducted
  const creditOf = (sending: ISending): number => {
    const { credit, delivery_count: transferred } = sending.sender as unknown as {
      credit: number;
      delivery_count: number;
    };

    return credit - (sending.sent - transferred);
  };

  // * the next publications its credit frees, in their order
  const release = (sending: ISending): void => {
    const { sender } = sending;

    while (
      sender !== undefined &&
      !sending.isEnded &&
      sending.isAttached &&
      sending.waiting.length > 0 &&
      creditOf(sending) > 0 &&
      sender.sendable()
    ) {
      sending.waiting.shift()?.send(sender);
    }
  };

  // a sending session and its sender to the anonymous terminus, begun once a channel is free; its end
  // refuses what it held
  const openSending = (incarnation: IIncarnation, kind: SendingKind): ISending => {
    const sending: ISending = {
      isAttached: false,
      isEnded: false,
      isRefused: false,
      maximumMessageSize: LARGEST_UINT,
      pending: new Map(),
      sender: undefined,
      sent: 0,
      session: undefined,
      timer: undefined,
      waiting: [],
    };
    const ended = (context: EventContext): void => {
      const error = context.sender?.error ?? context.session?.error;

      answerDetach(context.sender);

      if (incarnation.sending[kind] === sending) {
        incarnation.sending[kind] = undefined;
      }

      endSending(
        sending,
        new GenericError(
          sending.isRefused
            ? `its broker refused the sender of ${id} to ${kind}: ${conditionOf(error)}`
            : `the broker of ${id} ended the session that sends to ${kind}: ${conditionOf(error)}`
        )
      );

      try {
        sending.session?.close();
      } catch {
        // its connection ended
      }
    };
    // * each outcome read on the delivery it names: accepted taken, released no subscriber, any
    // other a refusal naming what it says
    const outcome = (state: 'accepted' | 'modified' | 'rejected' | 'released') => {
      return (context: EventContext): void => {
        const { delivery: settled } = context;
        const settle = settled === undefined ? undefined : sending.pending.get(settled);

        if (settled === undefined || settle === undefined) {
          return;
        }

        sending.pending.delete(settled);

        if (state === 'accepted' || state === 'released') {
          settle({
            published:
              state === 'accepted' ? BROKER_PUBLISHED.TAKEN : BROKER_PUBLISHED.NO_SUBSCRIBER,
          });

          return;
        }

        const { error } = (settled.remote_state ?? {}) as { error?: unknown };

        settle({
          error: new GenericError(
            `the broker of ${id} refused a publication, ${state}${error === undefined || error === null ? '' : `: ${conditionOf(error)}`}`
          ),
        });
      };
    };

    incarnation.sending[kind] = sending;

    // ! one asked after its link's start has its sender attached within one connectTimeout, or its link
    // is lost: a server that could send nothing would go on taking OPENs and answer none (spec 15.34)
    if (incarnation.isLinked) {
      sending.timer = platform.setTimeout(
        () => {
          // * from its stop's call, that stop's own bound holds it
          if (incarnation.stopping === undefined) {
            retire(
              incarnation,
              new GenericError(
                `the link of ${id} was lost: its sender to ${kind} was not attached within ${String(connectTimeout)} ms, its connectTimeout${unfreed(incarnation, sending)}`
              )
            );
          }
        },
        Math.min(connectTimeout, LONGEST_TIMER)
      );
    }

    incarnation.waiting.sending.push({
      isWanted: () => {
        return !sending.isEnded;
      },
      use: (session) => {
        const sender = session.open_sender({
          rcv_settle_mode: 0,
          snd_settle_mode: isAtMostOnce ? 1 : 0,
          target: {},
          treat_modified_as_released: false,
        });

        sending.session = session;
        sending.sender = sender;
        session.on('session_close', ended);
        sender.on('sender_close', ended);
        for (const state of ['accepted', 'modified', 'rejected', 'released'] as const) {
          sender.on(state, outcome(state));
        }

        sender.once('sender_open', () => {
          // * an ATTACH that names no target is a refusal, its DETACH to follow (AMQP 1.0 §2.6.3):
          // nothing goes on it, and its end refuses what waits
          if (isNone(terminusOf(sender, 'target'))) {
            sending.isRefused = true;

            return;
          }

          sending.isAttached = true;
          platform.clearTimeout(sending.timer);
          sending.maximumMessageSize = boundOf(sender.max_message_size);
          lastBounds[kind] = sending.maximumMessageSize;
          release(sending);
        });
        sender.on('sendable', () => {
          release(sending);
        });
        session.begin();
      },
    });
    admit(incarnation);

    return sending;
  };

  // * a message handed on with its topic, its payload no parcel where it is not one Data section or
  // passes its receive bound; settled `accepted` once, on the receiver it came on, one more credit
  // granted
  const handOn = (
    incarnation: IIncarnation,
    { context, receiving }: { context: EventContext; receiving: IReceiving }
  ): void => {
    const { delivery: received, message, receiver } = context;
    const payload = payloadOf(message);
    const isTaken =
      payload !== undefined && payload.length <= adapter.receiveBound(receiving.topic);
    const isSettledAlready = received?.remote_settled === true;
    let isSettled = false;

    if (!isSettledAlready) {
      unsettled += 1;
      receiving.handedOn += 1;
    }

    emitter.emit('message', {
      payload: isTaken ? new Uint8Array(payload) : new Uint8Array(0),
      settle: () => {
        if (isSettled) {
          return;
        }

        isSettled = true;

        // * a message of a lost receiver is never settled on its successor, nor on it once it
        // ended, what it handed on counted no more
        if (
          current !== incarnation ||
          incarnation.isRetired ||
          receiving.receiver !== receiver ||
          receiver === undefined ||
          !receiver.is_open()
        ) {
          return;
        }

        if (!isSettledAlready) {
          unsettled -= 1;
          receiving.handedOn -= 1;
          received?.accept();
        }

        if (!receiving.isLeaving) {
          receiver.add_credit(1);
        } else if (receiving.handedOn === 0) {
          receiving.drained?.();
        }
      },
      topic: receiving.topic,
    });
  };

  // a receiver of `receiving`'s queue on `session`, held once its ATTACH named its source and its
  // credit went; refused as its ATTACH names none and a DETACH follows, or as its session ends
  const attach = (
    incarnation: IIncarnation,
    {
      onLost,
      receiving,
      session,
    }: { onLost: (condition: string) => void; receiving: IReceiving; session: Session }
  ): Promise<void> => {
    return new Promise<void>((resolve, reject) => {
      let isHeld = false;
      let isEnded = false;
      const receiver = session.open_receiver({
        autoaccept: false,
        credit_window: 0,
        rcv_settle_mode: 0,
        snd_settle_mode: isAtMostOnce ? 1 : 0,
        source: { address: queueAddressOf(receiving.topic) },
      });
      const ended = (error: unknown): void => {
        if (isEnded) {
          return;
        }

        isEnded = true;

        // * what it handed on is settled on it no more, nor counted
        if (receiving.receiver === receiver) {
          if (current === incarnation && !incarnation.isRetired) {
            unsettled -= receiving.handedOn;
          }

          receiving.handedOn = 0;
        }

        const condition = conditionOf(error);

        if (isHeld) {
          onLost(condition);
        } else {
          reject(
            new GenericError(
              `the broker of ${id} refused the subscription to ${topicOf(receiving.topic)}: ${condition}`
            )
          );
        }
      };

      receiving.receiver = receiver;
      receiving.handedOn = 0;
      receiving.session = session;
      session.on('session_close', (context: EventContext) => {
        ended(context.session?.error);
      });
      receiver.on('receiver_close', (context: EventContext) => {
        answerDetach(receiver);
        ended(context.receiver?.error);
      });
      receiver.on('message', (context: EventContext) => {
        // * none handed on once let go: unsettled, it goes back to its queue
        if (!incarnation.isRetired && receiving.receiver === receiver && !receiving.isLeaving) {
          handOn(incarnation, { context, receiving });
        }
      });
      receiver.once('receiver_open', () => {
        const source = (receiver as unknown as { remote?: { attach?: { source?: unknown } } })
          .remote?.attach?.source;

        // * an ATTACH that names no source is a refusal, its DETACH to follow (AMQP 1.0 §2.6.3)
        if (isNone(source) || isEnded) {
          return;
        }

        // ! an ATTACH answered on a session whose END went, as a name let go as it attached again
        // ends it: that session still reads but sends nothing, no credit among it (AMQP 1.0
        // §2.5.5), and its end settles what waits on it
        if (!session.is_open()) {
          return;
        }

        // ! none to a name's first receiver an unsubscription met as it attached, so that its
        // broker sends it nothing before its DETACH: under at most once, a message sent settled
        // and not handed on would be lost
        if (!receiving.isLeaving) {
          // * its inbox's receiver `linkCredit`; a name's 1, so that its queue hands a member one
          // OPEN at a time, the others waiting there for whichever member reads next (AMQP 1.0
          // §2.6.7)
          receiver.add_credit(receiving.topic[1] === 'i' ? linkCredit : 1);
        }

        receiving.isReattaching = false;
        isHeld = true;
        resolve();
      });
    });
  };

  // a receiver's DETACH, asked: whatever came after is its own
  const close = (endpoint: Receiver | undefined): void => {
    try {
      endpoint?.close();
    } catch {
      // its connection ended
    }
  };

  // * a held name's receiver its broker ended: attached again once, on a fresh session, its core
  // told nothing; that refused, or the name lost again on this link, is the link lost
  const lostName = (incarnation: IIncarnation, receiving: IReceiving) => {
    return (condition: string): void => {
      const key = topicOf(receiving.topic);

      endSession(receiving.session);

      // ! nor attached again during a stop, which lets each name go
      if (receiving.isLeaving || incarnation.isRetired || incarnation.stopping !== undefined) {
        return;
      }

      if (incarnation.reattached.has(key)) {
        retire(
          incarnation,
          new GenericError(`the link of ${id} lost the name ${key} twice: ${condition}`)
        );

        return;
      }

      incarnation.reattached.add(key);
      receiving.isReattaching = true;
      receiving.session = undefined;

      // * within one connectTimeout, past which its link is lost
      const timer = platform.setTimeout(
        () => {
          if (
            receiving.isReattaching &&
            !receiving.isLeaving &&
            !incarnation.isRetired &&
            incarnation.stopping === undefined
          ) {
            endSession(receiving.session);
            retire(
              incarnation,
              new GenericError(
                `the link of ${id} could not attach the name ${key} again within ${String(connectTimeout)} ms, its connectTimeout${unfreed(incarnation, receiving)}`
              )
            );
          }
        },
        Math.min(connectTimeout, LONGEST_TIMER)
      );
      // its bound cleared as the link ends, which no answer follows
      const cleared = (): void => {
        platform.clearTimeout(timer);
        incarnation.failures.delete(cleared);
      };

      incarnation.failures.add(cleared);
      incarnation.waiting.again.push({
        // ! a name let go meanwhile is never attached again
        isWanted: () => {
          return !receiving.isLeaving;
        },
        use: (session) => {
          session.begin();
          // ! one let go as it attaches is none either: its let-go ended this session, no loss
          attach(incarnation, {
            onLost: lostName(incarnation, receiving),
            receiving,
            session,
          }).then(cleared, (reason: unknown) => {
            cleared();

            if (!receiving.isLeaving) {
              retire(
                incarnation,
                new GenericError(
                  `the link of ${id} could not attach the name ${key} again: ${toError(reason).message}`
                )
              );
            }
          });
        },
      });
      admit(incarnation);
    };
  };

  // * its inbox: declared exclusive on its own connection, bound to its root's exchange by its own
  // name, then its receiver attached; any refusal or end meanwhile retires the link, the queue
  // ending with its connection
  const subscribeInbox = (
    incarnation: IIncarnation,
    { signal, topic }: { signal?: AbortSignal | undefined; topic: BrokerTopic }
  ): Promise<void> => {
    const queue = topicOf(topic);
    const receiving: IReceiving = {
      drained: undefined,
      handedOn: 0,
      isDeleting: false,
      isLeaving: false,
      isReattaching: false,
      receiver: undefined,
      session: undefined,
      topic,
    };
    const exchange = topic[0] ?? '';
    const retiring = (error: Error): void => {
      retire(incarnation, new GenericError(`the link of ${id} was retired: ${error.message}`));
    };
    let timer: TimeoutId | undefined;

    return awaited<void>(incarnation, {
      begin: ({ reject, resolve }) => {
        timer = platform.setTimeout(
          () => {
            const error = new GenericError(
              `the inbox of ${id} was not held within ${String(connectTimeout)} ms`
            );

            reject(error);
            retiring(error);
          },
          Math.min(connectTimeout, LONGEST_TIMER)
        );
        const failed = (reason: unknown): void => {
          const error = toError(reason);

          reject(error);
          retiring(error);
        };
        const session = incarnation.inboxSession;

        if (session === undefined) {
          failed(notUp());

          return;
        }

        incarnation.inbox = receiving;
        declareInbox(incarnation.connection, { queue, signal })
          .then(() => {
            return bindInbox(incarnation.connection, { exchange, queue, signal });
          })
          .then(() => {
            if (incarnation.isRetired) {
              throw notUp();
            }

            return attach(incarnation, {
              onLost: (condition) => {
                if (!receiving.isDeleting) {
                  retire(
                    incarnation,
                    new GenericError(`the link of ${id} lost its inbox: ${condition}`)
                  );
                }
              },
              receiving,
              session,
            });
          })
          .then(() => {
            // * up once its inbox's receiver attached, not before
            incarnation.isUp = !incarnation.isRetired;
            resolve();
          }, failed);
      },
      onAbort: retiring,
      signal,
    }).finally(() => {
      platform.clearTimeout(timer);
    });
  };

  // * a name: a receiver of its queue on a session of its own, its group the queue itself; one met
  // under way is waited for, held once its ATTACH named its source
  const subscribeName = (
    incarnation: IIncarnation,
    { signal, topic }: { signal?: AbortSignal | undefined; topic: BrokerTopic }
  ): Promise<void> => {
    const key = topicOf(topic);
    const held = incarnation.names.get(key);

    if (held !== undefined && !held.isLeaving) {
      return Promise.resolve();
    }

    const pending = incarnation.pending.get(key);

    if (pending !== undefined) {
      // ! one an unsubscription met before this came, or one given up, is never held: the name is
      // then subscribed anew; any other's outcome is this one's
      const isMet = pending.receiving.isLeaving;
      const again = (): Promise<void> => {
        return subscribeName(incarnation, { signal, topic });
      };

      return awaited<void>(incarnation, {
        begin: ({ reject, resolve }) => {
          pending.attached
            .then(
              () => {
                if (isMet) {
                  return again();
                }

                // * its outcome this one's: met as it attached, it fails
                if (pending.receiving.isLeaving) {
                  throw metOf(key);
                }

                return undefined;
              },
              (reason: unknown) => {
                if (isMet || pending.isGivenUp) {
                  return again();
                }

                throw reason;
              }
            )
            .then(resolve, (reason: unknown) => {
              reject(toError(reason));
            });
        },
        signal,
      });
    }

    // ! a name that the names it holds and asks leave no session is refused at once; one whose channel
    // an ended session holds waits for it (spec 15.34)
    const asked = [...incarnation.pending.values()].filter((entry) => {
      return !entry.receiving.isLeaving;
    });

    if (incarnation.names.size + asked.length + SESSIONS_BESIDE_NAMES > incarnation.channelMax) {
      return Promise.reject(
        new GenericError(
          `the broker of ${id} gives ${String(incarnation.channelMax + 1)} sessions a connection, its channel-max ${String(incarnation.channelMax)}, so no session for ${key}`
        )
      );
    }

    const receiving: IReceiving = {
      drained: undefined,
      handedOn: 0,
      isDeleting: false,
      isLeaving: false,
      isReattaching: false,
      receiver: undefined,
      session: undefined,
      topic,
    };
    const settled = (): void => {
      if (incarnation.pending.get(key)?.receiving === receiving) {
        incarnation.pending.delete(key);
      }
    };
    const forget = (): void => {
      settled();
      receiving.isLeaving = true;
      endSession(receiving.session);
    };
    let leave = noop;
    let timer: TimeoutId | undefined;
    // its bound cleared as it settles, or as its link ends
    const cleared = (): void => {
      platform.clearTimeout(timer);
      incarnation.failures.delete(cleared);
    };
    const attached = awaited<void>(incarnation, {
      begin: ({ reject, resolve }) => {
        incarnation.failures.add(cleared);
        // * let go before its session began: at once, nothing of it asked
        leave = () => {
          cleared();
          forget();
          reject(metOf(key));
        };
        // * held within connectTimeout of its asking, its session's BEGIN and its ATTACH's answer,
        // past which it fails, its link kept: its session ended then, or once it begins, and its
        // receiver never given credit (spec 15.34)
        timer = platform.setTimeout(
          () => {
            // ! its stop under way fails it in its own words once what it was handed went, as it
            // fails what else that link awaits
            if (incarnation.stopping !== undefined) {
              return;
            }

            cleared();
            reject(
              new GenericError(
                `the subscription of ${id} to ${key} was not held within ${String(connectTimeout)} ms, its connectTimeout${unfreed(incarnation, receiving)}`
              )
            );
            forget();
          },
          Math.min(connectTimeout, LONGEST_TIMER)
        );
        incarnation.waiting.asked.push({
          isWanted: () => {
            return !receiving.isLeaving;
          },
          use: (session) => {
            session.begin();
            attach(incarnation, {
              onLost: lostName(incarnation, receiving),
              receiving,
              session,
            }).then(
              () => {
                cleared();
                settled();

                // * one an unsubscription met as it attached is that unsubscription's to let go
                if (!receiving.isLeaving) {
                  incarnation.names.set(key, receiving);
                }

                resolve();
              },
              (reason: unknown) => {
                cleared();
                forget();
                reject(toError(reason));
              }
            );
          },
        });
        admit(incarnation);
      },
      onAbort: () => {
        cleared();
        entry.isGivenUp = true;
        forget();
      },
      signal,
    });
    const entry = { attached, isGivenUp: false, leave, receiving };

    if (!incarnation.isRetired && signal?.aborted !== true) {
      incarnation.pending.set(key, entry);
    }

    // * one an unsubscription met as it attached fails, never held; its let-go awaits `attached`
    // itself, which DETACHes it (spec 15.34)
    return attached.then(() => {
      if (receiving.isLeaving) {
        throw metOf(key);
      }
    });
  };

  // * a name let go within one connectTimeout: its DETACH once what its receiver handed on was
  // settled, then its session ended once its broker answered it; past that bound, its link lost,
  // which `losing` holds for its caller to end once it failed
  const letGo = (
    incarnation: IIncarnation,
    { losing, receiving }: { losing: { lost?: Error | undefined }; receiving: IReceiving }
  ): Promise<void> => {
    const key = topicOf(receiving.topic);
    let timer: TimeoutId | undefined;

    return awaited<void>(incarnation, {
      begin: ({ reject, resolve }) => {
        const { receiver, session } = receiving;
        const done = (): void => {
          endSession(session);
          resolve();
        };
        // * once: its drain is told no more as its DETACH goes
        const detach = (): void => {
          receiving.drained = undefined;
          receiver?.once('receiver_close', done);
          session?.once('session_close', done);
          close(receiver);
        };

        if (receiver === undefined || !receiver.is_open()) {
          done();

          return;
        }

        // ! what it handed on is settled before its DETACH goes: one detached unsettled goes back
        // to its queue, and an OPEN whose connection its server took and has since closed would be
        // answered anew, its pair gone
        timer = platform.setTimeout(
          () => {
            losing.lost = new GenericError(
              `the link of ${id} was lost: it let the name ${key} go within no ${String(connectTimeout)} ms, its connectTimeout`
            );
            reject(losing.lost);
          },
          Math.min(connectTimeout, LONGEST_TIMER)
        );

        if (receiving.handedOn === 0) {
          detach();

          return;
        }

        receiving.drained = detach;
      },
    }).finally(() => {
      platform.clearTimeout(timer);
    });
  };

  const ending = (incarnation: IIncarnation) => {
    return (context: EventContext): void => {
      const error = context.connection.error ?? context.error;
      const said = error === undefined ? '' : `: ${conditionOf(error)}`;
      // where it went, when its every attempt to connect a localhost name failed: its socket's
      // own error, no socket opened (spec 13.4)
      const where =
        loopbackSaid === undefined || incarnation.isUp || !isConnectFailure(context.error)
          ? ''
          : `; ${loopbackSaid}`;

      retire(
        incarnation,
        new GenericError(
          incarnation.isLinked
            ? `the link of ${id} went down${said}`
            : `the link of ${id} ended as it started${said}${where}`
        )
      );
    };
  };

  // * its password asked of its provider, raced against its start's own signal, its stop and its
  // connectTimeout: whichever ends the ask aborts its provider's signal with that start's outcome,
  // and a later answer serves nothing (spec 15.33)
  const askPassword = (
    provider: NonNullable<IAmqpBrokerAdapterOptions['passwordProvider']>,
    { ask, signal }: { ask: AbortController; signal: AbortSignal | undefined }
  ): Promise<string> => {
    return new Promise<string>((resolve, reject) => {
      let isSettled = false;
      const settle = (): boolean => {
        if (isSettled) {
          return false;
        }

        isSettled = true;
        platform.clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        ask.signal.removeEventListener('abort', giveUp);

        return true;
      };
      const giveUp = (): void => {
        if (settle()) {
          reject(toError(ask.signal.reason));
        }
      };
      const cancel = (): void => {
        ask.abort(toCancelError(signal as AbortSignal));
      };
      const timer = platform.setTimeout(
        () => {
          ask.abort(
            new GenericError(
              `the link of ${id} had no password within ${String(connectTimeout)} ms, its connectTimeout`
            )
          );
        },
        Math.min(connectTimeout, LONGEST_TIMER)
      );

      ask.signal.addEventListener('abort', giveUp, { once: true });

      if (signal?.aborted === true) {
        cancel();

        return;
      }

      signal?.addEventListener('abort', cancel, { once: true });
      // * a throw as it is called fails its start as a rejection does
      void Promise.resolve()
        .then(() => {
          return provider({ signal: ask.signal });
        })
        .then(
          (answer: unknown) => {
            if (!settle()) {
              return;
            }

            if (isPassword(answer)) {
              resolve(answer);
            } else {
              reject(new ProgrammerError(NOT_A_PASSWORD));
            }
          },
          (reason: unknown) => {
            if (settle()) {
              reject(new GenericError('the password provider failed', { cause: reason }));
            }
          }
        );
    });
  };

  const linkWith = async ({
    ask,
    signal,
  }: {
    ask: AbortController;
    signal: AbortSignal | undefined;
  }): Promise<void> => {
    const asked = starts;
    // * one connectTimeout from its start's call: its password's ask, then its OPEN and sessions
    const deadline = platform.performance.now() + connectTimeout;
    const secret =
      passwordProvider === undefined
        ? password
        : await askPassword(passwordProvider, { ask, signal });

    if (asked !== starts) {
      throw new GenericError(`the link of ${id} stopped as it started`);
    }

    const leftOf = (): number => {
      return Math.max(0, Math.min(deadline - platform.performance.now(), LONGEST_TIMER));
    };
    // * a localhost name raced on the loopback before its connection is built, within its start's
    // connectTimeout, given up by its start's signal or its stop
    let raced: unknown;

    if (isLocalhostName(host)) {
      try {
        raced = await raceLoopback(port, {
          clock: platform,
          signal: signal === undefined ? ask.signal : AbortSignal.any([ask.signal, signal]),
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
        const where =
          loopbackSaid === undefined || !isConnectFailure(reason) ? '' : `; ${loopbackSaid}`;

        throw new GenericError(
          `the link of ${id} ended as it started: ${toError(reason).message}${where}`,
          { cause: reason }
        );
      }

      if (asked !== starts) {
        (raced as { destroy(): void }).destroy();

        throw new GenericError(`the link of ${id} stopped as it started`);
      }
    }

    const left = leftOf();

    const connectionOptions: ConnectionOptions = {
      container_id: id,
      host,
      id: `${id}-${String(starts)}`,
      idle_time_out: idleTimeout,
      port,
      reconnect: false,
      ...(virtualHost === undefined ? {} : { hostname: `vhost:${virtualHost}` }),
      // * its SASL init's hostname, in the clear as under TLS: its server name, or an address as
      // read without brackets (spec 15.33); rhea would put its host there as given
      sasl_init_hostname: serverName ?? host,
      ...(raced === undefined ? {} : { connect: loopbackConnectOf(raced) }),
      ...(isTls
        ? {
            // ! an address is no server name (RFC 6066 §3), and Node refuses one: an empty name sends
            // none, where rhea would put the host in place of none, and Node checks the certificate
            // against the host
            servername: serverName ?? '',
            transport: 'tls' as const,
            ...nodeTlsOf(tls),
            ...(tls?.certificate === undefined ? {} : { enable_sasl_external: true }),
          }
        : {}),
      // * SASL PLAIN under its id, unless its client certificate authenticates it by EXTERNAL
      ...(tls?.certificate === undefined
        ? { username: id, ...(secret === undefined ? {} : { password: secret }) }
        : {}),
    };
    const connection = container.connect(connectionOptions);
    const held: IIncarnation = {
      channelMax: 65_535,
      channels: new Set(),
      connection,
      drained: undefined,
      failures: new Set(),
      inbox: undefined,
      inboxSession: undefined,
      isLinked: false,
      isRetired: false,
      isUp: false,
      names: new Map(),
      nameChannels: new Set(),
      pending: new Map(),
      reattached: new Set(),
      sending: { inboxes: undefined, names: undefined },
      stopping: undefined,
      waiting: { again: [], asked: [], sending: [] },
    };

    current = held;
    // * its link lost: once, as its connection ends, unless it was stopped
    connection.on('disconnected', ending(held));
    connection.on('connection_close', ending(held));
    connection.on('error', () => {
      // its end is heard as it disconnects
    });
    connection.on('protocol_error', () => {
      // its end is heard as it disconnects
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const timer = platform.setTimeout(() => {
          fail(
            new GenericError(
              `the link of ${id} had no OPEN and no sessions within ${String(connectTimeout)} ms, its connectTimeout`
            )
          );
        }, left);
        let isSettled = false;
        const fail = (error: Error): void => {
          if (isSettled) {
            return;
          }

          isSettled = true;
          platform.clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          held.failures.delete(fail);
          reject(error);
        };
        const abort = (): void => {
          fail(toCancelError(signal as AbortSignal));
        };

        if (signal?.aborted === true) {
          abort();

          return;
        }

        held.failures.add(fail);
        signal?.addEventListener('abort', abort, { once: true });
        connection.once('connection_open', () => {
          const remote = (
            connection as unknown as { remote?: { open?: { channel_max?: unknown } } }
          ).remote?.open?.channel_max;

          held.channelMax = typeof remote === 'number' ? remote : 65_535;

          // ! its stop asks its inbox's deletion on a session of its management's: a link of three
          // could never ask it
          if (held.channelMax + 1 < SESSIONS_BESIDE_NAMES) {
            fail(
              new GenericError(
                `the broker of ${id} gives ${String(held.channelMax + 1)} sessions a connection, its channel-max ${String(held.channelMax)}, and its link takes ${String(SESSIONS_BESIDE_NAMES)}`
              )
            );

            return;
          }

          const inboxSession = sessionOf(held, { isName: false });

          held.inboxSession = inboxSession;
          // * its inbox's session ended is its link lost
          inboxSession.on('session_close', (context: EventContext) => {
            retire(
              held,
              new GenericError(
                `the broker of ${id} ended its inbox's session: ${conditionOf(context.session?.error)}`
              )
            );
          });

          const inboxes = openSending(held, 'inboxes');
          const names = openSending(held, 'names');

          Promise.all([
            begun(inboxSession),
            ...[inboxes, names].map((sending) => {
              return new Promise<void>((attached, refused) => {
                if (sending.isAttached) {
                  attached();

                  return;
                }

                sending.sender?.once('sender_open', () => {
                  if (sending.isAttached) {
                    attached();
                  }
                });
                sending.sender?.once('sender_close', (context: EventContext) => {
                  if (sending.isRefused) {
                    refused(
                      new GenericError(
                        `its broker refused a sender of ${id}: ${conditionOf(context.sender?.error)}`
                      )
                    );
                  }
                });
                sending.session?.once('session_close', (context: EventContext) => {
                  refused(
                    new GenericError(
                      `a sending session of ${id} ended as it began: ${conditionOf(context.session?.error)}`
                    )
                  );
                });
              });
            }),
          ]).then(
            () => {
              if (isSettled) {
                return;
              }

              isSettled = true;
              platform.clearTimeout(timer);
              signal?.removeEventListener('abort', abort);
              held.failures.delete(fail);
              resolve();
            },
            (reason: unknown) => {
              fail(toError(reason));
            }
          );
        });
      });
    } catch (reason) {
      retire(held, toError(reason));

      throw toError(reason);
    }

    held.isLinked = true;
  };

  const adapter: IAmqpBrokerAdapter = {
    capabilities,
    delivery,
    id,
    isSecure: isTls || isSecureUrl(url),
    type: TRANSPORT_AMQP,
    get isLinked() {
      return live()?.isUp === true;
    },
    get unsettled() {
      return unsettled;
    },

    // * its sender's ATTACH's bound, the last link's while it is down
    maximumPayloadBytes: (topic) => {
      const kind = kindOf(topic);
      const sending = live()?.sending[kind];
      const bound = sending?.isAttached === true ? sending.maximumMessageSize : lastBounds[kind];

      return largestPayload(exchangeAddressOf(topic), bound) ?? 0;
    },
    off: (
      event: 'down' | 'message',
      listener: ((down: IBrokerDown) => void) | ((message: IBrokerMessage) => void)
    ) => {
      emitter.off(event, listener as never);
    },
    on: (
      event: 'down' | 'message',
      listener: ((down: IBrokerDown) => void) | ((message: IBrokerMessage) => void)
    ) => {
      emitter.on(event, listener as never);
    },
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

      if (signal?.aborted === true) {
        return Promise.reject(toCancelError(signal));
      }

      const kind = kindOf(topic);
      const address = exchangeAddressOf(topic);
      const hasLife = expiresAfter !== undefined;
      const counted = messageBytes(encoder.encode(address).length, payload.length, { hasLife });
      const pastOf = (bound: number): GenericError | undefined => {
        // ! counted before it goes: its broker ends the sending session on one past its bound
        return counted > bound
          ? new GenericError(
              `a message of ${byteCountOf(counted)}, past its sender's max-message-size, ${byteCountOf(bound)}`
            )
          : undefined;
      };
      const sending = incarnation.sending[kind] ?? openSending(incarnation, kind);
      const past = pastOf(sending.isAttached ? sending.maximumMessageSize : lastBounds[kind]);

      if (past !== undefined) {
        return Promise.reject(past);
      }

      let bytes: Uint8Array;

      try {
        bytes = encodeMessage(address, payload, hasLife ? { ttl: ttlOf(expiresAfter) } : undefined);
      } catch (reason) {
        return Promise.reject(
          new GenericError(
            `a message to ${address} is none of the profile's: ${toError(reason).message}`
          )
        );
      }

      return new Promise<BrokerPublished>((resolve, reject) => {
        let isSent = false;
        let isSettled = false;
        let sent: Delivery | undefined;
        const settle = ({ error, published }: { error?: Error; published?: BrokerPublished }) => {
          if (isSettled) {
            return;
          }

          isSettled = true;
          signal?.removeEventListener('abort', leave);

          if (error !== undefined) {
            reject(error);
          } else {
            resolve(published ?? BROKER_PUBLISHED.TAKEN);
          }

          incarnation.drained?.();
        };
        const entry = {
          fail: (error: Error) => {
            settle({ error });
          },
          send: (sender: Sender) => {
            isSent = true;

            const refused = pastOf(sending.maximumMessageSize);

            if (refused !== undefined) {
              settle({ error: refused });

              return;
            }

            sending.sent += 1;
            sent = sender.send(Buffer.from(bytes), undefined, 0);

            if (isAtMostOnce) {
              settle({ published: BROKER_PUBLISHED.TAKEN });
            } else {
              sending.pending.set(sent, settle);
            }
          },
        };
        // * given up, its link kept: one waiting on credit leaves unsent; one sent is forgotten, its
        // outcome its own delivery's, which nothing else reads
        const leave = (): void => {
          if (signal === undefined || isSettled) {
            return;
          }

          if (!isSent) {
            const index = sending.waiting.indexOf(entry);

            if (index !== -1) {
              sending.waiting.splice(index, 1);
            }
          } else if (sent !== undefined) {
            sending.pending.delete(sent);
          }

          settle({ error: toCancelError(signal) });
        };

        signal?.addEventListener('abort', leave, { once: true });
        sending.waiting.push(entry);
        release(sending);
      });
    },
    receiveBound: (topic) => {
      return largestPayload(exchangeAddressOf(topic), maximumMessageSize) ?? 0;
    },
    start: async (startOptions) => {
      if (current !== undefined || isStarting) {
        throw new ProgrammerError(`the link of ${id} is up already`);
      }

      isStarting = true;

      const ask = new AbortController();

      asking = ask;

      try {
        await linkWith({ ask, signal: startOptions?.signal });
      } finally {
        // * a start its stop ended no longer holds the next
        if (asking === ask) {
          asking = undefined;
          isStarting = false;
        }

        // ! its provider's signal aborted once its start ended, linked or not, in a later turn,
        // so that its listeners run outside the start's own stack
        if (passwordProvider !== undefined) {
          // oxlint-disable-next-line no-restricted-properties -- a deferral to the next turn, which no clock times
          globalThis.setTimeout(() => {
            ask.abort();
          }, 0);
        }
      }
    },
    stop: async () => {
      const incarnation = current;

      starts += 1;

      // * a start that asks its password ends at once, whether or not its provider hears its
      // signal, and the next start links and asks anew
      if (asking !== undefined) {
        asking.abort(new GenericError(`the link of ${id} stopped as it started`));
        asking = undefined;
        isStarting = false;
      }

      if (incarnation === undefined) {
        return;
      }

      incarnation.stopping ??= endOf(incarnation);
      await incarnation.stopping;
    },
    subscribe: (topic, subscription?: IBrokerSubscription) => {
      if (!isOfTokens(topic)) {
        return Promise.reject(new GenericError('a subscription to a topic that is not of tokens'));
      }

      const incarnation = live();

      if (incarnation === undefined) {
        return Promise.reject(notUp());
      }

      // * no will, so no departure
      if (topic[1] === 'd') {
        return Promise.reject(
          new GenericError(`the adapter of ${id} offers no will, so no departure to subscribe`)
        );
      }

      if (topic[1] === 'i') {
        return subscribeInbox(incarnation, { signal: subscription?.signal, topic });
      }

      return subscribeName(incarnation, { signal: subscription?.signal, topic });
    },
    unsubscribe: (topic) => {
      const incarnation = live();

      if (incarnation === undefined) {
        return Promise.reject(notUp());
      }

      const key = topicOf(topic);

      // * an inbox, deleted by its broker's management within connectTimeout, handing on and
      // crediting what comes meanwhile: its receiver's DETACH is no loss
      if (topic[1] === 'i') {
        const inbox = incarnation.inbox;
        const given = new AbortController();
        let timer: TimeoutId | undefined;

        if (inbox !== undefined) {
          inbox.isDeleting = true;
        }

        return awaited<void>(incarnation, {
          begin: ({ reject, resolve }) => {
            timer = platform.setTimeout(
              () => {
                reject(
                  new GenericError(
                    `the broker of ${id} answered the deletion of ${key} within no ${String(connectTimeout)} ms, its connectTimeout`
                  )
                );
                given.abort();
              },
              Math.min(connectTimeout, LONGEST_TIMER)
            );
            deleteInbox(incarnation.connection, { queue: key, signal: given.signal }).then(
              () => {
                if (incarnation.inbox === inbox) {
                  incarnation.inbox = undefined;
                }

                // * its messages end with it: its receiver ended at once, where its broker did not
                close(inbox?.receiver);
                resolve();
              },
              (reason: unknown) => {
                // * its deletion refused, its inbox still held: its end is its link lost again
                if (inbox !== undefined) {
                  inbox.isDeleting = false;
                }

                reject(toError(reason));
              }
            );
          },
        }).finally(() => {
          platform.clearTimeout(timer);
        });
      }

      const receiving = incarnation.names.get(key);
      const pending = incarnation.pending.get(key);
      const losing: { lost?: Error | undefined } = {};
      let leaving: Promise<void>;

      if (receiving !== undefined) {
        receiving.isLeaving = true;
        incarnation.names.delete(key);
        leaving = letGo(incarnation, { losing, receiving });
      } else if (pending === undefined) {
        return Promise.resolve();
      } else {
        // * a subscription under way, met: never held, and let go once its ATTACH is answered
        pending.receiving.isLeaving = true;

        // * its session still waits for a channel: nothing to detach
        if (pending.receiving.session === undefined) {
          pending.leave();
        }

        leaving = pending.attached.then(
          () => {
            return letGo(incarnation, { losing, receiving: pending.receiving });
          },
          (reason: unknown) => {
            // ! its link ended before its ATTACH was answered, lost or stopped: the let-go fails
            // with it, as what else that link awaits does (spec 15.34)
            if (incarnation.isRetired) {
              throw toError(reason);
            }

            // refused or given up while its link holds: nothing is held to let go
          }
        );
      }

      // ! a let-go past its bound fails before its link is told lost: made first, this ends its link
      // a microtask behind what its caller made as it awaited it
      leaving.catch(() => {
        const { lost } = losing;

        if (lost !== undefined) {
          queueMicrotask(() => {
            retire(incarnation, lost);
          });
        }
      });

      return leaving;
    },
  };

  return adapter;
};
