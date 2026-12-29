// ── Broker participant ────────────────────────────────────────────────────────

// dependencies

import { BrokerDeniedError } from './broker-denied-error';
import {
  CloseCode,
  HALF_BYTES,
  hexOfByte,
  INCARNATION_BYTES,
  type IParcel,
  isKindToCome,
  isToken,
  kindNamed,
  LARGEST_RECEIVE_BOUND,
  LEAST_RECEIVE_BOUND,
  type ParcelFields,
  ParcelFlag,
  ParcelKind,
  PARCEL_LAYOUT,
  readParcel,
  writeParcel,
  FIRST_ADVISORY_KIND,
  type IParcelPrefix,
} from './parcel';
import {
  createBrokerParts,
  createBrokerSequence,
  createHeldBytes,
  gapOf,
  HELD_BYTES_BUDGET,
  type IBrokerLoss,
  type IBrokerParts,
  partsOf,
  SEQUENCE_VERDICTS,
} from './sequence';
import { assertHeldFinite, type IClock, PLATFORM, PLATFORM_CLOCK } from '../runtime/clock';
import { BROKER_DELIVERIES, BROKER_PUBLISHED } from '../transport/constants';
import { createEmitter, tellError } from '../runtime/emitter';
import {
  byteCountOf,
  ConnectError,
  GenericError,
  notServedOf,
  ProgrammerError,
  ReconnectError,
  toError,
  wrapReason,
} from '../transport/errors';
import { gaugesOf } from '../transport/gauges';
import {
  assertHeartbeat,
  createSilenceHeartbeat,
  HEARTBEAT,
  type ISilenceHeartbeat,
} from '../transport/heartbeat';
import { nextTask } from '../runtime/later-task';
import { noop } from '../runtime/noop';
import { announceParticipantToDevtools } from '../debug/participant-devtools';
import {
  type IBrokerAnswers,
  type IBrokerConnection,
  type IBrokerParticipantPort,
  type IBrokerServing,
  PARTICIPANT_PORT,
} from './participant-port';
import { assertHeldReconnection, attemptReconnection, SOONEST } from '../transport/reconnection';
import {
  type IParticipantDebugEvent,
  type ParcelVerdict,
  participantHexOf,
  participantParcelOf,
} from '../debug/participant';
export { PARCEL_VERDICTS } from '../debug/participant';
export type { IParticipantDebugEvent, ParcelVerdict } from '../debug/participant';
import type {
  BrokerDelivery,
  BrokerPublished,
  BrokerTopic,
  IBrokerAdapter,
  IBrokerDown,
  IBrokerMessage,
  IBrokerPeer,
  IGauges,
} from '../transport/types';
import { createBrokerTransportClient } from './broker-transport-client';
import type {
  BrokerTransportClient,
  IBrokerTransportClientOptions,
  ITransportClientReconnectOptions,
} from '../transport/client-types';
import { createBrokerTransportServer } from './broker-transport-server';
import { assertCount } from '../transport/server-bounds';
import type {
  BrokerTransportServer,
  IBrokerTransportServerOptions,
} from '../transport/server-types';

export { BROKER_DELIVERIES, BROKER_PUBLISHED, TRANSPORT_BROKER } from '../transport/constants';
export { BrokerDeniedError } from './broker-denied-error';
export type {
  BrokerDelivery,
  BrokerPublished,
  BrokerTopic,
  IBrokerAdapter,
  IBrokerCapabilities,
  IBrokerDown,
  IBrokerMessage,
  IBrokerPublication,
  IBrokerStart,
  IBrokerSubscription,
  IGauges,
} from '../transport/types';

// interfaces

export interface IBrokerParticipantOptions {
  /**
   * The clock its own bound of its platform runs on, its heartbeat, and its `clock` when none is
   * given: the platform's, which only a test replaces.
   *
   * @internal
   */
  readonly [PLATFORM]?: IClock | undefined;
  /** Its one link to its broker: the adapter of that broker's client. */
  adapter: IBrokerAdapter;
  /** Announces this participant to the page's hook unless false; independent of each client's option. */
  devtools?: boolean | undefined;
  /**
   * Milliseconds from an envelope's first part before `minimumBodyBytesPerSecond` holds its parts,
   * at both ends (spec 15.20): from 1 to 2³¹ − 1, rounded to the nearest whole one; 0 and
   * `Infinity` are refused. Defaults to {@link BODY_GRACE_PERIOD}.
   */
  bodyGracePeriod?: number | undefined;
  /**
   * The clock its parts' rate and its link's reconnection run on, and its transports'; the
   * platform's when not given. Its heartbeat runs on its platform's clock whatever it is.
   */
  clock?: IClock | undefined;
  /**
   * Milliseconds a connection is silent before it is pinged, and a ping unanswered before it is
   * closed with 4001 (spec 15.21): from 1 to 2³¹ − 1, rounded to the nearest whole one, or
   * `Infinity` for none; 0 is refused. Defaults to {@link HEARTBEAT}.
   */
  heartbeat?: number | undefined;
  /**
   * The bytes it holds in parts across its connections; a part past them loses its connection,
   * 4000 (spec 15.20). A whole number above 0. Defaults to {@link HELD_BYTES_BUDGET}.
   */
  heldBytesBudget?: number | undefined;
  /**
   * What it holds of the envelopes of one connection its router paused, past which it loses that
   * connection, a CLOSE of 4000 (spec 15.23): a whole number above 0, charged to no budget of its
   * parts. Each connection's `maximumUnsentBytes`, its transport's, when not given: the most a
   * conforming peer has under way on it.
   */
  maximumHeldEnvelopeBytes?: number | undefined;
  /**
   * One envelope's parts together, at most, at both ends; past them its connection closes with
   * 1009 (spec 15.20). A whole number above 0, its router's `maximumEnvelopeBytes` at least.
   * Defaults to {@link MAXIMUM_ENVELOPE_PARTS_BYTES}, the default envelope's limit.
   */
  maximumEnvelopePartsBytes?: number | undefined;
  /**
   * The slowest, in bytes a second, an envelope's parts may come once `bodyGracePeriod` passed, on
   * its clock (spec 15.20): a whole number above 0. Defaults to
   * {@link MINIMUM_BODY_BYTES_PER_SECOND}.
   */
  minimumBodyBytesPerSecond?: number | undefined;
  /**
   * How its link connects again once lost, each time as a new incarnation (spec 15.21), as a
   * transport client's `reconnect` takes it: `delay` 1,000 milliseconds between attempts by
   * default, a fixed one held as it is built whatever `reconnects`; `maximumAttempts` without end by
   * default; `signal` read before each attempt and during each wait, an attempt under way not cut
   * short; `tap` told each wait. A delay of 0 waits a later task of the platform, which fake timers
   * on the globals hold, as they hold its timers. A link it brought, lost before its `up` or within
   * a second of it, is no attempt that failed: the attempts and their delays begin anew behind it,
   * after a wait of a second, or of the fixed delay where that is longer, which `tap` is told as
   * attempt 0 and `delay`'s function is not asked for. A stop ends it at once, in a wait or during an attempt, the stop its cause
   * unless its signal ended first. Once it ends it is reported on `error`, what ended it the
   * `cause`, and the next start or connect links it anew.
   */
  reconnect?: ITransportClientReconnectOptions | undefined;
  /**
   * Whether its link connects again once lost, as `reconnect` says: true by default; `false` leaves
   * it down, reported, until a start or a connect links it anew.
   */
  reconnects?: boolean | undefined;
  /**
   * The delivery its application requires: one at least once of an adapter that gives at most once
   * is a {@link ProgrammerError} as it is built (spec 15.19).
   */
  requireDelivery?: BrokerDelivery | undefined;
  /** Its topics' first token, one for every participant of a deployment: `bead` by default. */
  root?: string | undefined;
}

/**
 * One link of a side to a broker (spec 15.16), its connections' inbox: a server's transport over it
 * serves names, and each client's transport over it holds one connection; both draw their
 * connections through it, which numbers their parcels, cuts their envelopes in parts, holds their
 * heartbeat and ends them as its link ends.
 */
export interface IBrokerParticipant {
  readonly adapter: IBrokerAdapter;
  readonly clock: IClock;
  /** Its adapter's id, the identity its broker authenticates its link by. */
  readonly id: string;
  /** Its link's incarnation, drawn as its link started; none before. */
  readonly incarnation: Uint8Array | undefined;
  /** Whether its link is up, its `up` told: its inbox and the names it asks before `up` subscribed. */
  readonly isLinked: boolean;
  /** Whether a listener watches its trace of parcels (debugging 13). */
  readonly isDebugging: boolean;
  /** The names its broker holds for it. */
  readonly names: ReadonlySet<string>;
  readonly root: string;
  /**
   * What it holds: `connections`, those open, and `halfOpen`, those whose third leg has not come;
   * `partsBytes`, what it holds in parts, and `unsentBytes`, what waits for its broker, with the
   * largest of each one connection holds; and `departures`, the peers' departures it subscribes.
   */
  gauges(): IGauges;
  off(event: 'error', listener: (error: Error) => void): this;
  off(event: 'debug', listener: (event: IParticipantDebugEvent) => void): this;
  /** What it reports of its own: a message that is no parcel, or its link given up on. */
  on(event: 'error', listener: (error: Error) => void): this;
  /** Each parcel's verdict, its link's transitions, its names and its reports. */
  on(event: 'debug', listener: (event: IParticipantDebugEvent) => void): this;
  /**
   * Starts its link: its incarnation drawn, its inbox and its servers' names subscribed; settles
   * at once while it is up or links anew after a loss, sharing its first start, and links anew once
   * it is down, its stop settled among it, as another incarnation. A {@link ProgrammerError} while
   * its stop is under way, or once disposed (spec 15.21).
   */
  start(options?: { signal?: AbortSignal | undefined }): Promise<void>;
  /**
   * Ends its link in place, and with it what is under way: lets go of each name its broker holds
   * or was asked to hold while its link is up, kept wanted for its next link, refuses 503 `busy`
   * each OPEN its servers hold for its link's `up` while its adapter is up, and forgets them
   * otherwise, closes each of its connections with 1001,
   * those unsubscriptions handed first, gives up its link's start under way and awaits it, fails
   * each connect and ends each reconnection; then awaits its broker's word on each name, within its
   * adapter's bound, refusing 503 `busy` an OPEN its broker hands it meanwhile, a name it refuses to
   * let go reported and held until its stop settles; then stops its adapter, which sends those
   * CLOSEs before it ends the link, so its broker publishes no will. Its transports, their routers
   * and its listeners are kept, and its next start, a server's start or a client's connect over it
   * links it anew, resetting each peer whose CLOSE its broker did not take. A stop called again
   * settles with the first; a participant no longer in use is disposed (spec 15.18, 15.21). An
   * adapter that awaits its participant's stop from within one of its own calls waits on itself.
   */
  stop(): Promise<void>;
  /** A client's transport over it, one connection at a time through a server's name. */
  client(options?: IBrokerTransportClientOptions): BrokerTransportClient;
  /**
   * A server's transport over it, serving the names it is given, its own until its dispose
   * settles (spec 15.16). A name its broker refuses to let go is freed by this participant's stop.
   * Its `error` tells each report of this participant too, after its own dispose as well while no
   * other server transport of this participant stands. Keep what a listener of it uses until this
   * participant's dispose settles, or take the listener off first.
   */
  server(options: IBrokerTransportServerOptions): BrokerTransportServer;
  /**
   * Stops it, then ends it for good: its adapter's listeners let go, its DevTools announcement
   * withdrawn. A start, and a client's connect or reconnect or a server's start over it, made
   * after it, is a {@link ProgrammerError}; a stop or a dispose after it settles with it (spec
   * 15.21). An adapter that awaits it from within one of its own calls waits on itself.
   */
  [Symbol.asyncDispose](): Promise<void>;
}

// a name's operation under way, released as its participant hears its link end: its caller
// settled then, and its adapter's answer, whenever it comes, judged by none (spec 15.21)
interface INameReleasing {
  isReleased: boolean;
  readonly released: PromiseWithResolvers<void>;
}

// a name's subscription under way: the link it was asked on, and the let-go that met it, if any
interface INameSubscribing extends INameReleasing {
  /** Its broker granted it while the let-go that met it was under way. */
  isGranted: boolean;
  readonly link: number;
  /** The let-go that met it: once failed, a grant holds the name, unless its participant stops. */
  met: { hasFailed: boolean; isStop: boolean } | undefined;
}

// a name's let-go under way: the link it was asked on, what it met, and its end, which a second
// let-go of the name awaits
interface INameLeaving extends INameReleasing {
  /** Its failure is not reported: an OPEN asked it again of a name a let-go left held. */
  isQuiet: boolean;
  /** Its participant's stop asked it or joined it. */
  isStop: boolean;
  left: Promise<void>;
  readonly link: number;
  readonly met: INameSubscribing | undefined;
}

// * a name its servers' transports want, read and written in its participant's turn alone: whether
// wanted, whether held, by its broker's word from its SUBACK to its UNSUBACK and as its pull lists
// it, whether held only because a let-go of it failed, and its operations under way (spec 15.21)
interface INameEntry {
  group: string | undefined;
  wantedGroup: string | undefined;
  isHeld: boolean;
  /** Held only because a let-go of it failed: a residual, asked again once wanted. */
  isResidual: boolean;
  isWanted: boolean;
  leaving: INameLeaving | undefined;
  subscribing: INameSubscribing | undefined;
  /** A subscription asked while an operation of the name is under way, waiting unhanded. */
  waiting: PromiseWithResolvers<void> | undefined;
}

// a connection's pair, by its halves and its peer's id: what a RESET names
interface IPair {
  readonly acceptor: Uint8Array;
  readonly opener: Uint8Array;
  readonly peer: string;
}

// a pair whose end its broker did not take, and the name its OPEN came to, none at its opener
interface IUnclosed extends IPair {
  readonly name: string | undefined;
}

// one stop of a participant: marked as it is called, its adapter's start's signal then its clients'
// aborted; its successor drawn as it settles
interface IStopRecord {
  isMarked: boolean;
  /** Its clients' connects and reconnections, and its own reconnection, end by it. */
  readonly ending: AbortController;
  /** Its adapter's start under way gives up on it. */
  readonly stopping: AbortController;
}

// constants

/** One envelope's parts together, at most, by default: the default envelope's limit (spec 15.23). */
export const MAXIMUM_ENVELOPE_PARTS_BYTES = 16_778_240;

/** How long parts come, by default, before their rate is held: 5 seconds (spec 15.12). */
export const BODY_GRACE_PERIOD = 5_000;

/** The slowest parts may come by default once their grace passed: 240 bytes a second (spec 15.12). */
export const MINIMUM_BODY_BYTES_PER_SECOND = 240;

/** Its topics' first token by default. */
export const ROOT = 'bead';

const ZERO_HALF = new Uint8Array(HALF_BYTES);

// helpers

const keyOf = (bytes: Uint8Array): string => {
  return Array.from(bytes, (byte) => {
    return byte.toString(16).padStart(2, '0');
  }).join('');
};

const pairOf = ({ acceptor, opener }: { acceptor: Uint8Array; opener: Uint8Array }): string => {
  return `${keyOf(opener)}${keyOf(acceptor)}`;
};

const isSame = (one: Uint8Array, other: Uint8Array): boolean => {
  return one.length === other.length && keyOf(one) === keyOf(other);
};

// a stop to come, unmarked
const stopRecordOf = (): IStopRecord => {
  return {
    ending: new AbortController(),
    isMarked: false,
    stopping: new AbortController(),
  };
};

const drawn = (length: number): Uint8Array => {
  return globalThis.crypto.getRandomValues(new Uint8Array(length));
};

// definition

/**
 * A participant over `adapter` (spec 15.16 to 15.24): its link started once, each time as a new
 * incarnation drawn from a cryptographic source, its inbox subscribed before anything goes, its will
 * a GONE of that incarnation where its adapter takes one. Every message is taken — handed on, or
 * dropped as a copy — and then acknowledged: a parcel of a pair it holds by its connection's
 * sequence, a copy dropped, a gap a loss; an ACCEPT for no connect it awaits answered with a RESET;
 * an OPEN to a name by the server's transport serving it, or refused 503 when none does; a GONE by
 * the connections bound to the incarnation it names. A message that is no parcel is dropped and
 * reported, one that holds `retained` rather than `isRetained` among them; a retained one dropped in
 * silence. As its link goes down it closes each connection, unclean, connects anew, and resets each
 * peer it held a connection with. Its stop ends its link in place, its next link another
 * incarnation; its dispose ends it for good (spec 15.21).
 *
 * @example
 * const participant = createBrokerParticipant({ adapter: broker.adapter({ id: 'server' }) });
 * const transport = participant.server({ names: ['interop'] });
 * await transport.start();
 */
export const createBrokerParticipant = (options: IBrokerParticipantOptions): IBrokerParticipant => {
  const {
    adapter,
    heldBytesBudget = HELD_BYTES_BUDGET,
    maximumEnvelopePartsBytes = MAXIMUM_ENVELOPE_PARTS_BYTES,
    maximumHeldEnvelopeBytes,
    minimumBodyBytesPerSecond = MINIMUM_BODY_BYTES_PER_SECOND,
    reconnect = {},
    reconnects = true,
    requireDelivery,
    root = ROOT,
  } = options;
  // * its own bound of its platform runs on its platform's clock, and so does a participant given
  // none
  const platform = options[PLATFORM] ?? PLATFORM_CLOCK;
  const clock = options.clock ?? platform;
  const { id } = adapter;

  if (!isToken(id)) {
    throw new ProgrammerError(
      `a participant's id is a token of base64url's alphabet, 1 to 64 characters, not ${JSON.stringify(id)}`
    );
  }

  if (!isToken(root)) {
    throw new ProgrammerError(
      `a participant's root is a token of base64url's alphabet, 1 to 64 characters, not ${JSON.stringify(root)}`
    );
  }

  if (
    requireDelivery === BROKER_DELIVERIES.AT_LEAST_ONCE &&
    adapter.delivery === BROKER_DELIVERIES.AT_MOST_ONCE
  ) {
    throw new ProgrammerError(
      `its application requires delivery at least once, and the adapter of ${id} gives it at most once`
    );
  }

  const heartbeat = assertHeartbeat(options.heartbeat ?? HEARTBEAT);
  const bodyGracePeriod = assertHeldFinite(
    'bodyGracePeriod',
    options.bodyGracePeriod ?? BODY_GRACE_PERIOD
  );

  // * a fixed delay held as it is given, whether or not it reconnects (spec 1.4)
  assertHeldReconnection(reconnect);

  assertCount('heldBytesBudget', { value: heldBytesBudget });

  if (maximumHeldEnvelopeBytes !== undefined) {
    assertCount('maximumHeldEnvelopeBytes', { value: maximumHeldEnvelopeBytes });
  }

  assertCount('maximumEnvelopePartsBytes', { value: maximumEnvelopePartsBytes });
  assertCount('minimumBodyBytesPerSecond', { value: minimumBodyBytesPerSecond });

  const topicOf = (kind: 'd' | 'i' | 's', token: string): BrokerTopic => {
    return Object.freeze([root, kind, token]);
  };
  const inbox = topicOf('i', id);
  // * asked once, with its inbox, whose topic a broker's packet counts (spec 15.30)
  const receiveBound = Math.min(adapter.receiveBound(inbox), LARGEST_RECEIVE_BOUND);

  if (receiveBound < LEAST_RECEIVE_BOUND) {
    throw new ProgrammerError(
      `a participant's inbox takes a parcel of 1,024 bytes at least, and the adapter of ${id} takes ${String(receiveBound)}`
    );
  }

  // a DATA that carries a credential lives twice its heartbeat in its broker, none without one (spec
  // 15.22)
  const credentialLife = heartbeat === Infinity ? undefined : 2 * heartbeat;
  const emitter = createEmitter<{ error: [Error]; debug: [IParticipantDebugEvent] }>();
  const held = createHeldBytes(heldBytesBudget);
  const partsBounds = {
    bodyGracePeriod,
    clock,
    maximumEnvelopePartsBytes,
    minimumBodyBytesPerSecond,
  };
  // its connections by both halves, half-open ones among them
  const connections = new Map<string, IConnectionRecord>();
  // the connects awaiting their answer, by the opener's half
  const awaiting = new Map<string, IBrokerAnswers>();
  // the connects whose OPEN's word has not come, by the same half: where their link was lost since,
  // what that loss fails each with unless that word is a refusal
  const unsaid = new Map<string, { lost?: string }>();
  // the servers' transports, by the names they serve
  const serving = new Map<string, IBrokerServing>();
  // the names its servers' transports hold, each one's alone, from the time each is built
  const reserved = new Set<string>();
  // the names its servers' transports want, by name
  const names = new Map<string, INameEntry>();
  // the departures it subscribes, by peer, while it holds a connection with it
  const departures = new Map<string, { count: number; isAsked: boolean; isHeld: boolean }>();

  let ordinal = 0;
  let incarnation: Uint8Array | undefined;
  let linking: Promise<void> | undefined;
  // its reconnection under way, which its fence gives up
  let relinking: AbortController | undefined;
  // whether a loss is being told, its next link not yet begun, a takeover aside
  let isGoingDown = false;
  let isLinked = false;
  // ! disposed: final, a call since is its application's misuse
  let isDisposed = false;
  // ! taken over by another link of its id: it connects no more until its application starts it
  let isTakenOver = false;
  // a link under way, and each down heard as one connects: that attempt fails
  let isLinking = false;
  let downsAsItLinks = 0;
  // * its link's names' phase: from its inbox's SUBACK until it tells `up`, the names it asks
  // then its link's own, and each name held then kept for its `up`, in its broker's order
  let isDrawn = false;
  const heldForUp: string[] = [];
  // ! its stop letting its names go, until its link reads down: a name asked meanwhile, as a full
  // group's room its CLOSEs free, is kept for its next link, unasked (spec 15.18, 15.21)
  let isLettingAll = false;
  // ! a stop of a link not up: what its broker answers of that link's names tells nothing until
  // that stop settles (debugging 13.5)
  let isNamesQuiet = false;
  // each link its own token, so that a former link's end clears nothing of the next
  let linkToken = 0;
  // * its adapter up: its start settled in the link under way or up, and neither a loss heard nor
  // its stop called since
  let isAdapterUp = false;
  // * the attempt its first start shared, which a start shares while its link links anew; let go
  // as that start fails, its link stays down, a takeover or a stop
  let started: Promise<void> | undefined;
  // aborted at its fence: a connect awaiting its link fails at once
  let fences = new AbortController();
  // each link and each down its own, so that what a former link asked does nothing on the next
  let epoch = 0;
  // ! the link its names' operations are asked on: moved by each loss heard, a stop's among them,
  // and by each link's start, never by a stop itself, so that a stop tells the let-go it joined
  let nameLink = 0;
  // * the record of its stop to come, renewed as that stop settles: each operation reads the one
  // current at its call, so that what a stop ended is told as its, though a start follows at once
  let current = stopRecordOf();
  // its adapter's start under way, which its stop awaits before it stops its adapter
  let starting: Promise<void> | undefined;
  // * its adapter's stop that ends an attempt failed once its start settled, which its stop awaits
  // beside its start (spec 15.21)
  let unlinking: Promise<void> | undefined;
  // * its own reconnection under way, whose end its stop reports before its `stopped`
  let reconnection: Promise<void> | undefined;
  // its last stop's end, which every later stop shares until its next link starts
  let stopped: Promise<void> | undefined;
  // its dispose, which every later stop and dispose shares
  let disposed: Promise<void> | undefined;
  // * the pairs whose CLOSE or RESET its broker did not take as it stopped, each with the name its
  // OPEN came to: its next link resets each
  const unclosed: IUnclosed[] = [];
  // the names of the servers' transports whose start is under way, each until that start settled
  const startingNames = new Set<string>();
  // settled once each such name whose link ended as it was asked was judged
  let startWords: Promise<void> | undefined;
  // the end of a link that each server's transport last reported as its broker's refusal
  const endings = new WeakMap<IBrokerServing, unknown>();
  // * whether a reconnection brought its link, no start nor connect, and when that link told `up`
  // (spec 15.21)
  let isBrought = false;
  let upAt = 0;

  const isDebugging = (): boolean => {
    return emitter.listenerCount('debug') > 0;
  };
  // what a debug listener throws is reported; what a listener of `error` throws is dropped (spec
  // 15.1)
  const debug = (event: IParticipantDebugEvent): void => {
    emitter.emitEach('debug', {
      onError: (reason) => {
        tellError(emitter, [toError(reason)]);
      },
      params: [event],
    });
  };
  const relays = new Set<(error: Error) => void>();
  // ! the last server transport disposed, told while none stands: what this participant's stop
  // reports reaches its server's listeners still (spec 15.21)
  let last: ((error: Error) => void) | undefined;
  const report = (error: Error): void => {
    if (isDebugging()) {
      debug({ event: 'report', report: error.message });
    }
    tellError(emitter, [error]);
    for (const relay of relays.size > 0 ? relays : [last]) {
      relay?.(error);
    }
  };
  const traceParcel = (
    parcel: IParcelPrefix | undefined,
    event: Omit<IParticipantDebugEvent, 'event'>
  ): void => {
    debug({
      ...(parcel === undefined ? {} : participantParcelOf(parcel)),
      ...event,
      event: 'parcel',
    });
  };
  const transition = (
    state: 'up' | 'down' | 'taken-over' | 'stopped',
    ended?: readonly number[]
  ): void => {
    if (isDebugging()) {
      debug({
        event: 'link',
        state,
        incarnation: incarnation === undefined ? undefined : participantHexOf(incarnation),
        ended,
      });
    }
  };

  // a publication with its life, where its adapter offers one and one is asked
  const publicationOf = (
    topic: BrokerTopic,
    { expiresAfter, payload }: { expiresAfter?: number | undefined; payload: Uint8Array }
  ) => {
    return adapter.capabilities.expiry === true && expiresAfter !== undefined
      ? { expiresAfter, payload, topic }
      : { payload, topic };
  };

  // * a parcel on the link: none where it was refused, reported naming the refusal, to its
  // connection where it has one, unless its stop or its link's loss failed it (spec 15.1, 15.21)
  const publish = (
    topic: BrokerTopic,
    payload: Uint8Array,
    {
      expiresAfter,
      parcel,
      record,
    }: {
      expiresAfter?: number | undefined;
      parcel: IParcelPrefix;
      record?: IConnectionRecord | undefined;
    }
  ): Promise<BrokerPublished | undefined> => {
    const asked = epoch;
    // ! the stop current at its call: a refusal its stop took is not reported, whenever it comes
    const stop = current;

    if (isDebugging()) {
      traceParcel(parcel, {
        bytes: payload.length,
        direction: 'tx',
        topic,
        connection: record?.ordinal,
        connectionHandle: record?.handle(),
      });
    }
    return adapter
      .publish(publicationOf(topic, { expiresAfter, payload }))
      .catch((reason: unknown) => {
        // * its broker's refusal, given before its adapter told that link's loss, is reported though
        // that loss was told since (spec 15.21)
        if (
          (isLinked && asked === epoch) ||
          (reason instanceof BrokerDeniedError && !isMarked(stop))
        ) {
          const refused = new GenericError(
            `its broker refused ${kindNamed(parcel.kind)}: ${toError(reason).message}`,
            { cause: reason }
          );

          if (record === undefined) {
            report(refused);
          } else {
            record.report(refused);
          }
        }

        return undefined;
      });
  };

  // ── names and departures ──

  const tellName = (
    name: string,
    { group, isHeld }: { group: string | undefined; isHeld: boolean }
  ): void => {
    if (isNamesQuiet) {
      return;
    }

    // * as its link connects, a name held is kept for its `up`, and one let go before it told
    // nothing (debugging 13.5)
    if (isDrawn) {
      const at = heldForUp.indexOf(name);

      if (isHeld && at === -1) {
        heldForUp.push(name);
      } else if (!isHeld && at !== -1) {
        heldForUp.splice(at, 1);
      }

      return;
    }

    if (isDebugging()) {
      debug({ event: 'names', name, isHeld, group });
    }
  };

  // * held only because a let-go of it failed: told held once, after that failure's report
  const holdResidual = (name: string, entry: INameEntry): void => {
    entry.isResidual = true;

    if (!entry.isHeld) {
      entry.isHeld = true;
      tellName(name, { group: entry.group, isHeld: true });
    }
  };

  const isHeldOtherwise = (entry: INameEntry): boolean => {
    return entry.isHeld && entry.group !== entry.wantedGroup;
  };

  const heldOtherwise = (name: string, { group }: INameEntry): GenericError => {
    return new GenericError(
      `the name ${name} is still held ${group === undefined ? 'alone' : 'in its group'}, its let-go having failed`
    );
  };

  // * a subscription that waits asked once nothing of its name is under way, if its name is wanted
  // and not held but as a residual; settled otherwise, held or not, never failing (spec 15.21)
  const drain = (name: string, entry: INameEntry): void => {
    const { waiting } = entry;

    if (waiting === undefined || entry.subscribing !== undefined || entry.leaving !== undefined) {
      return;
    }

    entry.waiting = undefined;

    if ((isLinked || isDrawn) && entry.isWanted && isHeldOtherwise(entry)) {
      waiting.reject(heldOtherwise(name, entry));
    } else if ((isLinked || isDrawn) && entry.isWanted && (!entry.isHeld || entry.isResidual)) {
      subscribe(name, entry).then(waiting.resolve, waiting.reject);
    } else {
      waiting.resolve();
    }
  };

  // * a name refused once its server's transport started: reported by that transport alone (spec 15.21;
  // debugging 13.6)
  const unserved = (name: string, reason: unknown): void => {
    const server = serving.get(name);

    if (server === undefined) {
      return;
    }

    // * a link's end that refused several of its names is one refusal, reported once: an error, by its
    // identity, where two refusals may carry one code
    if (reason instanceof BrokerDeniedError && reason.cause instanceof Error) {
      if (endings.get(server) === reason.cause) {
        return;
      }

      endings.set(server, reason.cause);
    }

    const error = notServedOf(name, reason);

    if (isDebugging()) {
      debug({ event: 'report', report: error.message });
    }

    server.report(error);
  };

  // * a name held by its broker's word: from its SUBACK, on the link that asked it, unless a let-go
  // met it; asked as it is called, so that a stop before its SUBACK lets it go
  const subscribe = async (name: string, entry: INameEntry): Promise<void> => {
    // ! the stop current at its call: a refusal its stop's adapter gives is no refusal to report
    const record = current;
    const subscribing: INameSubscribing = {
      isGranted: false,
      isReleased: false,
      link: nameLink,
      met: undefined,
      released: Promise.withResolvers<void>(),
    };
    let refusal: Error | undefined;

    entry.group = entry.wantedGroup;
    entry.subscribing = subscribing;

    try {
      // * its broker's word, or its release as its link ends: a refusal after it is the race's
      await Promise.race([
        adapter.subscribe(
          topicOf('s', name),
          entry.group === undefined ? {} : { group: entry.group }
        ),
        subscribing.released.promise.then(() => {
          return startingNames.has(name) ? startWords : undefined;
        }),
      ]);
    } catch (reason) {
      refusal = toError(reason);
    }

    if (entry.subscribing === subscribing) {
      entry.subscribing = undefined;
    }

    // ! released, or a lost link's word, whenever it comes: nothing of it, and nothing of it holds
    // back the next, but its broker's refusal its adapter gave before it told that loss, which fails
    // who asked it (spec 15.21)
    if (subscribing.isReleased || subscribing.link !== nameLink) {
      if (
        refusal instanceof BrokerDeniedError &&
        subscribing.met === undefined &&
        !isMarked(record)
      ) {
        // ! its start fails some microtasks later, by when its next link may ask its names
        if (startingNames.has(name)) {
          entry.isWanted = false;
        }

        throw refusal;
      }

      return;
    }

    const { met } = subscribing;

    // * one a let-go met holds nothing, its refusal unreported, unless that let-go failed as its
    // server's transport stopped or filled: the name then held, told after that failure's report
    if (met !== undefined) {
      if (refusal === undefined) {
        subscribing.isGranted = true;

        if (met.hasFailed && !met.isStop) {
          holdResidual(name, entry);
        }
      }

      drain(name, entry);

      return;
    }

    if (refusal !== undefined) {
      drain(name, entry);

      // * one its adapter's stop failed had no answer: a stop as its link connects reports nothing
      // of it (spec 15.21)
      if (isMarked(record)) {
        return;
      }

      throw refusal;
    }

    // * asked again of a name held as a residual: its grant tells nothing
    entry.isResidual = false;
    if (!entry.isHeld) {
      entry.isHeld = true;
      tellName(name, { group: entry.group, isHeld: true });
    }

    drain(name, entry);
  };

  // * one let-go a name: one under way joined, a subscription that waits cancelled, and one under
  // way met, its unsubscription handed at once, never behind its answer (spec 15.21)
  const letGo = (
    name: string,
    entry: INameEntry,
    { isQuiet = false, isStop = false }: { isQuiet?: boolean; isStop?: boolean }
  ): Promise<void> => {
    const { leaving, subscribing, waiting } = entry;

    if (waiting !== undefined) {
      entry.waiting = undefined;
      waiting.resolve();
    }

    if (leaving !== undefined) {
      if (isStop) {
        leaving.isQuiet = false;
        leaving.isStop = true;

        if (leaving.met?.met !== undefined) {
          leaving.met.met.isStop = true;
        }
      }

      return leaving.left;
    }

    // * one a let-go met already, whose let-go answered, is met again: what it holds is that let-go's
    // to say, and a participant's stop that met it marks it for good, so that its grant holds nothing
    const meets = subscribing !== undefined;

    if ((!meets && !entry.isHeld) || (!isLinked && !isDrawn && !isStop)) {
      return Promise.resolve();
    }

    if (meets) {
      subscribing.met = { hasFailed: false, isStop: isStop || subscribing.met?.isStop === true };
    }

    let asking: Promise<void>;

    // ! asked as it is called: an adapter that throws fails it as one that refuses
    try {
      asking = adapter.unsubscribe(topicOf('s', name));
    } catch (reason) {
      asking = Promise.reject(toError(reason));
    }

    const own: INameLeaving = {
      isQuiet,
      isReleased: false,
      isStop,
      left: Promise.resolve(),
      link: nameLink,
      met: meets ? subscribing : undefined,
      released: Promise.withResolvers<void>(),
    };

    const answered = asking.then(
      () => {
        // ! released: its answer is judged by none
        if (own.isReleased) {
          return;
        }

        if (entry.leaving === own) {
          entry.leaving = undefined;
        }

        if (own.link === nameLink && entry.isHeld) {
          entry.isHeld = false;
          entry.isResidual = false;
          tellName(name, { group: entry.group, isHeld: false });
        }

        drain(name, entry);
      },
      (reason: unknown) => {
        if (own.isReleased) {
          return;
        }

        if (entry.leaving === own) {
          entry.leaving = undefined;
        }

        if (own.link === nameLink) {
          const error = toError(reason);

          if (!own.isQuiet && error.message !== `the link of ${id} is not up`) {
            report(error);
          }

          if (entry.isHeld) {
            entry.isResidual = true;
          }

          if (own.met?.met !== undefined) {
            own.met.met.hasFailed = true;

            if (own.met.isGranted && !own.met.met.isStop) {
              holdResidual(name, entry);
            }
          }
        }

        drain(name, entry);
      }
    );

    // * its broker's word, or its release as its link ends, which judges nothing
    own.left = Promise.race([
      answered,
      own.released.promise.then(() => {
        if (entry.leaving === own) {
          entry.leaving = undefined;
        }

        drain(name, entry);
      }),
    ]);
    entry.leaving = own;

    return own.left;
  };

  const want = (
    name: string,
    { group, isWanted }: { group?: string | undefined; isWanted: boolean }
  ): Promise<void> => {
    const entry = names.get(name) ?? {
      group,
      wantedGroup: group,
      isHeld: false,
      isResidual: false,
      isWanted,
      leaving: undefined,
      subscribing: undefined,
      waiting: undefined,
    };
    names.set(name, entry);
    entry.isWanted = isWanted;

    if (!isWanted) {
      return letGo(name, entry, {});
    }

    entry.wantedGroup = group;

    if (isLettingAll) {
      return Promise.resolve();
    }

    // ! one asked while an operation of its name is under way waits for it, unhanded (spec 15.21)
    if (entry.subscribing !== undefined || entry.leaving !== undefined) {
      entry.waiting ??= Promise.withResolvers<void>();

      return entry.waiting.promise;
    }

    if ((!isLinked && !isDrawn) || (entry.isHeld && !entry.isResidual)) {
      return Promise.resolve();
    }

    if (isHeldOtherwise(entry)) {
      void letGo(name, entry, { isQuiet: true });
      entry.waiting = Promise.withResolvers<void>();

      return entry.waiting.promise;
    }

    return subscribe(name, entry);
  };

  // * what its names' operations of a link left ended as its participant sees them: each released,
  // its caller settled in this turn, nothing of that link holds back the next, and a subscription
  // that waited settles (spec 15.21)
  const forgetOperations = (): void => {
    for (const [name, entry] of names) {
      const { leaving, subscribing, waiting } = entry;

      entry.leaving = undefined;
      entry.subscribing = undefined;
      entry.waiting = undefined;

      for (const operation of [leaving, subscribing]) {
        if (operation !== undefined) {
          // ! what an adapter's own calls carry of a refusal its broker gave before that end comes some
          // microtasks behind it: a start's name is judged, and the next link's names asked, a task
          // later (spec 15.21, 15.24)
          if (operation === subscribing && startingNames.has(name)) {
            startWords = nextTask();
          }

          operation.isReleased = true;
          operation.released.resolve();
        }
      }

      waiting?.resolve();
    }
  };

  // * what its broker held for a link ends with it, telling nothing: its next link asks it anew
  const forgetNames = (): void => {
    for (const entry of names.values()) {
      entry.isHeld = false;
      entry.isResidual = false;
    }
  };

  // each server's transport over it once, though it serves several names
  const servers = (): Set<IBrokerServing> => {
    return new Set(serving.values());
  };

  // * each OPEN its servers hold for its link's `up`: refused 503 `busy`, or forgotten (spec 15.21)
  const endHeld = ({ isRefused }: { isRefused: boolean }): void => {
    for (const server of servers()) {
      server.endHeld({ isRefused });
    }
  };

  // * a peer's departure subscribed while a connection with it is held, where a will can be left
  const depart = (peer: string, change: 1 | -1): void => {
    if (adapter.capabilities.will !== true) {
      return;
    }

    const entry = departures.get(peer) ?? { count: 0, isAsked: false, isHeld: false };

    entry.count += change;
    departures.set(peer, entry);

    if (entry.count > 0 && !entry.isAsked && isLinked) {
      entry.isAsked = true;
      adapter.subscribe(topicOf('d', peer)).then(() => {
        entry.isHeld = departures.get(peer) === entry;
      }, noop);
    }

    if (entry.count === 0) {
      departures.delete(peer);

      if (isLinked) {
        adapter.unsubscribe(topicOf('d', peer)).catch(noop);
      }
    }
  };

  // ── connections ──

  interface IConnectionRecord {
    readonly ordinal: number;
    handle(): string | undefined;
    readonly connection: IBrokerConnection;
    /** Its peer's id and incarnation, which a GONE names. */
    readonly peer: IBrokerPeer;
    /** The name its OPEN came to, none at its opener. */
    readonly name: string | undefined;
    /** Closed with a CLOSE of `code`, as its connection's `close`: whether its broker took it. */
    closeWith(code: number, why?: ConnectError): Promise<boolean>;
    /**
     * Dropped as its link went down, its peer gone or its participant stopped: unclean, unreported,
     * nothing sent; `why` handed to its owner, what a connect under way fails with.
     */
    drop(why?: ConnectError): void;
    /** What befell it of its own, given to its owner. */
    report(error: Error): void;
    take(parcel: IParcel, bytes: number, options?: { flags?: number | undefined }): void;
    violate(
      read: { prefix: IParcelPrefix; reason: string },
      bytes: number,
      options?: { flags?: number | undefined }
    ): void;
  }

  const connect: IBrokerParticipantPort['connect'] = (
    { acceptor, isOpener, opener, peer },
    { isSecure = adapter.isSecure, maximumUnsentBytes, name: openedTo, owner }
  ) => {
    const connectionOrdinal = ++ordinal;
    const key = pairOf({ acceptor, opener });
    const peerInbox = topicOf('i', peer.id);
    const received = createBrokerSequence(2);
    let nextSend = 1;
    let unsentBytes = 0;
    let isHalfOpen = !isOpener;
    let isEnded = false;
    let beat: ISilenceHeartbeat | undefined;
    // * what its router paused it for: each envelope come whole held in order, its bytes counted
    // apart from its parts', and the CLOSE that came behind them, whether clean (spec 15.12, 15.23)
    const heldBound = maximumHeldEnvelopeBytes ?? maximumUnsentBytes;
    const heldEnvelopes: { credential?: string | undefined; data: Uint8Array }[] = [];
    let heldEnvelopeBytes = 0;
    let isPaused = false;
    let isReleasing = false;
    let closing: boolean | undefined;

    const forget = (): void => {
      if (isEnded) {
        return;
      }

      isEnded = true;
      connections.delete(key);
      parts.stop();
      beat?.stop();
      heldEnvelopes.length = 0;
      heldEnvelopeBytes = 0;

      if (!isHalfOpen) {
        depart(peer.id, -1);
      }
    };

    const end = (wasClean: boolean, why?: ConnectError): void => {
      if (!isEnded) {
        forget();
        owner.end(wasClean, why);
      }
    };

    // a parcel of this connection, numbered unless it is a RESET, held to what may wait for its
    // broker: what its broker said of it, none where it did not go
    const published = (
      fields: Omit<ParcelFields, 'acceptor' | 'opener' | 'sequence'>,
      options?: { expiresAfter?: number | undefined }
    ): Promise<BrokerPublished | undefined> | undefined => {
      const isReset = fields.kind === ParcelKind.RESET;

      // * its peer's CLOSE came, held behind what it holds: nothing goes after a CLOSE
      if (closing !== undefined) {
        return undefined;
      }

      const parcel: IParcel = {
        ...fields,
        flags: (fields.flags ?? 0) | (fields.credential === undefined ? 0 : ParcelFlag.CREDENTIAL),
        layout: PARCEL_LAYOUT,
        acceptor,
        opener,
        sequence: isReset ? 0 : nextSend,
      };
      const bytes = writeParcel(parcel);

      // ! held before its sequence is taken: the CLOSE that loses the connection is the next, with
      // no gap before it
      if (unsentBytes + bytes.length > maximumUnsentBytes && fields.kind !== ParcelKind.CLOSE) {
        lose({
          code: CloseCode.LOST,
          reason: `what waits for its broker would pass maximumUnsentBytes, ${byteCountOf(maximumUnsentBytes)}`,
        });

        return undefined;
      }

      if (!isReset) {
        nextSend += 1;
      }

      unsentBytes += bytes.length;

      const publishing = publish(peerInbox, bytes, { ...options, parcel, record });

      void publishing.then((outcome) => {
        unsentBytes -= bytes.length;

        // a parcel its broker refused, or no subscriber took: its peer's inbox is gone, as a
        // dropped socket's peer
        if (outcome !== BROKER_PUBLISHED.TAKEN) {
          end(false);
        }
      });

      return publishing;
    };
    const sendParcel = (
      fields: Omit<ParcelFields, 'acceptor' | 'opener' | 'sequence'>,
      options?: { expiresAfter?: number | undefined }
    ): void => {
      void published(fields, options);
    };

    // closed with a CLOSE of `code`: whether its broker took it, or none went
    const closeWith = (code: number, why?: ConnectError): Promise<boolean> => {
      if (isEnded) {
        return Promise.resolve(true);
      }

      const sent = published({ code, kind: ParcelKind.CLOSE });

      end(code === CloseCode.NORMAL_CLOSURE, why);

      return (
        sent?.then((outcome) => {
          return outcome === BROKER_PUBLISHED.TAKEN;
        }) ?? Promise.resolve(true)
      );
    };

    // * lost of its own: its peer told by a CLOSE, the loss reported, its end unclean
    const lose = ({ code, reason }: IBrokerLoss): void => {
      if (isEnded) {
        return;
      }

      sendParcel({ code, kind: ParcelKind.CLOSE });
      forget();
      record.report(
        new GenericError(`${owner.subject()} is closed with ${String(code)}: ${reason}`)
      );
      owner.end(false);
    };

    const parts: IBrokerParts = createBrokerParts({ held, slow: lose }, partsBounds);

    const open = (): void => {
      isHalfOpen = false;
      depart(peer.id, 1);
      beat =
        heartbeat === Infinity
          ? undefined
          : createSilenceHeartbeat(
              heartbeat,
              {
                drop: () => {
                  void closeWith(CloseCode.UNANSWERED);
                },
                ping: () => {
                  sendParcel({ kind: ParcelKind.PING });
                },
              },
              { clock: platform }
            );
    };

    // an envelope come whole handed on to its owner; or, while its router paused it or anything is
    // held, held behind what is held, in order, the connection lost past what it may hold
    const hand = (envelope: { credential?: string | undefined; data: Uint8Array }): void => {
      if (!isPaused && heldEnvelopes.length === 0) {
        return (owner.envelope(envelope), undefined);
      }

      if (heldEnvelopeBytes + envelope.data.length > heldBound) {
        return (
          lose({
            code: CloseCode.LOST,
            reason: `what it holds for its router, paused, would pass maximumHeldEnvelopeBytes, ${byteCountOf(heldBound)}`,
          }),
          undefined
        );
      }

      heldEnvelopeBytes += envelope.data.length;
      heldEnvelopes.push(envelope);
    };

    // * a resume's turn: what it holds handed on, in order, each after asking whether its router
    // paused it again, which handing one may do; then a CLOSE held behind them ends it (spec 15.21)
    const release = (): void => {
      isReleasing = false;

      while (!isPaused && !isEnded && heldEnvelopes.length > 0) {
        const envelope = heldEnvelopes.shift() as { credential?: string; data: Uint8Array };

        heldEnvelopeBytes -= envelope.data.length;
        owner.envelope(envelope);
      }

      if (!isPaused && heldEnvelopes.length === 0 && closing !== undefined) {
        end(closing);
      }
    };

    // a CLOSE ends its connection once all before it was handed on: at once, unless what its
    // router paused it for is held, which it then waits behind, its heartbeat stopped
    const takeClose = (isClean: boolean): void => {
      if (heldEnvelopes.length === 0) {
        return (end(isClean), undefined);
      }

      closing = isClean;
      beat?.stop();
    };

    const takeData = (parcel: IParcel): void => {
      const { carried = new Uint8Array(), credential, flags = 0 } = parcel;

      // ! a server carries no credential toward its client (spec 15.22)
      if (isOpener && credential !== undefined) {
        lose({
          code: CloseCode.PROTOCOL_ERROR,
          reason: "a DATA toward its client carries a credential, which no server's does",
        });

        return;
      }

      const verdict = parts.add(carried, { credential, isLast: (flags & ParcelFlag.MORE) === 0 });

      if ('lost' in verdict) {
        lose(verdict.lost);

        return;
      }

      if ('envelope' in verdict) {
        hand({ credential: verdict.credential, data: verdict.envelope });
      }
    };

    let incomingBytes = 0;
    let incomingOptions: { flags?: number | undefined } | undefined;
    const trace = (parcel: IParcelPrefix, verdict: ParcelVerdict): void => {
      if (incomingOptions !== undefined) {
        traceParcel(parcel, {
          bytes: incomingBytes,
          flags: incomingOptions.flags,
          direction: 'rx',
          topic: inbox,
          verdict,
          connection: record.ordinal,
          connectionHandle: record.handle(),
          ...(verdict === 'loss' ? { awaited: received.awaited, came: parcel.sequence } : {}),
        });
      }
    };
    const record: IConnectionRecord = {
      ordinal: connectionOrdinal,
      handle: () => {
        return isOpener ? 'server' : owner.connectionHandle?.();
      },
      connection: {
        maximumUnsentBytes,
        acceptor,
        get isHalfOpen() {
          return isHalfOpen;
        },
        opener,
        get partsBytes() {
          return parts.bytes;
        },
        peer,
        get unsentBytes() {
          return unsentBytes;
        },
        close: closeWith,
        forget: () => {
          end(false);
        },
        pause: () => {
          isPaused = true;
        },
        reset: () => {
          if (!isEnded) {
            sendParcel({ kind: ParcelKind.RESET });
            end(false);
          }
        },
        resume: () => {
          isPaused = false;

          if (!isReleasing && !isEnded) {
            isReleasing = true;
            queueMicrotask(release);
          }
        },
        send: (data, sendOptions) => {
          if (isEnded) {
            return Promise.resolve();
          }

          const credential = sendOptions?.credential;
          const isCredential = sendOptions?.isCredential === true;
          const room = Math.min(peer.bound, adapter.maximumPayloadBytes(peerInbox));
          let pieces: Uint8Array[];

          try {
            pieces = partsOf(data, {
              credentialBytes: credential === undefined ? 0 : credential.length,
              room,
            });
          } catch (reason) {
            return Promise.reject(toError(reason));
          }

          for (const [index, carried] of pieces.entries()) {
            const isCarrying = index === 0 && credential !== undefined;

            sendParcel(
              {
                carried,
                ...(isCarrying ? { credential } : {}),
                flags: index < pieces.length - 1 ? ParcelFlag.MORE : 0,
                kind: ParcelKind.DATA,
              },
              isCarrying || isCredential ? { expiresAfter: credentialLife } : {}
            );
          }

          return Promise.resolve();
        },
      },
      name: openedTo,
      peer,
      closeWith,
      drop: (why) => {
        end(false, why);
      },
      // * traced once its owner told it, never where its owner dropped it (debugging 13.6)
      report: (error) => {
        if (owner.report(error) && isDebugging()) {
          debug({
            event: 'report',
            report: error.message,
            connection: record.ordinal,
            connectionHandle: record.handle(),
          });
        }
      },
      take: (parcel, bytes, incoming: { flags?: number | undefined } | undefined) => {
        incomingOptions = incoming;
        incomingBytes = bytes;

        // * its peer's CLOSE held behind what it holds: nothing comes after a CLOSE but a RESET,
        // which ends it at once, what it holds lost with it
        if (closing !== undefined && parcel.kind !== ParcelKind.RESET) {
          return;
        }

        beat?.heard();

        if (parcel.kind === ParcelKind.RESET) {
          trace(parcel, 'taken');
          end(false);

          return;
        }

        if (parcel.layout !== PARCEL_LAYOUT) {
          trace(parcel, 'taken');
          lose({
            code: CloseCode.PROTOCOL_ERROR,
            reason: `a parcel of a layout to come, ${hexOfByte(parcel.layout)}`,
          });

          return;
        }

        const verdict = received.take(parcel.sequence);

        if (verdict === SEQUENCE_VERDICTS.COPY) {
          trace(parcel, 'copy');
          return undefined;
        }

        if (verdict === SEQUENCE_VERDICTS.LOSS) {
          trace(parcel, 'loss');
          lose(gapOf({ awaited: received.awaited, came: parcel.sequence }));

          return;
        }

        // * its third leg: the opener's first parcel naming both halves proves it reads its inbox
        if (isHalfOpen) {
          open();
          owner.opened?.();
        }

        trace(parcel, parcel.kind >= FIRST_ADVISORY_KIND ? 'advisory' : 'taken');
        if (parcel.kind >= FIRST_ADVISORY_KIND) {
          return undefined;
        }

        if (parts.bytes > 0 && parcel.kind !== ParcelKind.DATA) {
          lose({
            code: CloseCode.PROTOCOL_ERROR,
            reason: `${kindNamed(parcel.kind)} between an envelope's parts`,
          });

          return;
        }

        switch (parcel.kind) {
          case ParcelKind.DATA:
            takeData(parcel);

            return;
          case ParcelKind.PING:
            sendParcel({ answers: parcel.sequence, kind: ParcelKind.PONG });

            return;
          case ParcelKind.PONG:
            return undefined;
          case ParcelKind.CLOSE:
            takeClose(parcel.code === CloseCode.NORMAL_CLOSURE);

            return;
          default:
            lose({
              code: CloseCode.PROTOCOL_ERROR,
              reason: `${kindNamed(parcel.kind)} on a connection open`,
            });

            return;
        }
      },
      violate: (
        { prefix, reason },
        bytes,
        incoming: { flags?: number | undefined } | undefined
      ) => {
        incomingOptions = incoming;
        incomingBytes = bytes;

        // nothing comes after a CLOSE: what comes once one is held behind what it holds is dropped
        if (closing !== undefined) {
          return;
        }

        beat?.heard();

        // a kind to come is taken in its order: a copy dropped, a gap a loss
        if (isKindToCome(prefix.kind) && prefix.sequence <= Number.MAX_SAFE_INTEGER) {
          const verdict = received.take(prefix.sequence);

          if (verdict === SEQUENCE_VERDICTS.COPY) {
            trace(prefix, 'copy');
            return;
          }

          if (verdict === SEQUENCE_VERDICTS.LOSS) {
            trace(prefix, 'loss');
            lose(gapOf({ awaited: received.awaited, came: prefix.sequence }));

            return;
          }
        }

        trace(prefix, 'does-not-read');
        lose({ code: CloseCode.PROTOCOL_ERROR, reason: `a parcel that does not read: ${reason}` });
      },
    };

    connections.set(key, record);

    if (isOpener) {
      // the ACCEPT taken was its acceptor's first; its third leg goes at once
      nextSend = 2;
      open();
      sendParcel({ kind: ParcelKind.PING });
    } else {
      sendParcel({
        bound: receiveBound,
        flags: isSecure ? ParcelFlag.SECURE : 0,
        id,
        incarnation,
        kind: ParcelKind.ACCEPT,
      });
    }

    return record.connection;
  };

  const isZero8 = (half: Uint8Array): boolean => {
    return half.every((byte) => {
      return byte === 0;
    });
  };

  const drawHalf = (): Uint8Array => {
    for (;;) {
      const half = drawn(HALF_BYTES);
      const key = keyOf(half);
      const isHeld =
        isZero8(half) ||
        awaiting.has(key) ||
        [...connections.keys()].some((pair) => {
          return pair.startsWith(key) || pair.endsWith(key);
        });

      if (!isHeld) {
        return half;
      }
    }
  };

  // ── what comes ──

  const reset = (
    peerId: string,
    { acceptor, opener }: { acceptor: Uint8Array; opener: Uint8Array }
  ): Promise<BrokerPublished | undefined> => {
    const parcel = {
      acceptor,
      kind: ParcelKind.RESET,
      layout: PARCEL_LAYOUT,
      flags: 0,
      opener,
      sequence: 0,
    };
    return publish(topicOf('i', peerId), writeParcel(parcel), { parcel });
  };

  const resetOf = ({ acceptor, id: peerId, opener }: IParcel): void => {
    if (peerId !== undefined) {
      void reset(peerId, { acceptor, opener });
    }
  };

  const refuse = (open: IParcel, status: number): void => {
    if (open.id === undefined) {
      return;
    }

    const parcel = {
      acceptor: ZERO_HALF,
      kind: ParcelKind.REFUSE,
      layout: PARCEL_LAYOUT,
      flags: 0,
      ...(status === 426 ? { layouts: [PARCEL_LAYOUT] } : {}),
      opener: open.opener,
      sequence: 1,
      status,
    };
    void publish(topicOf('i', open.id), writeParcel(parcel), { parcel });
  };

  const takeAtInbox = (payload: Uint8Array): void => {
    const read = readParcel(payload);

    if ('refused' in read && read.refused === 'no-parcel') {
      if (isDebugging()) {
        traceParcel(undefined, {
          direction: 'rx',
          topic: inbox,
          bytes: payload.length,
          verdict: 'no-parcel',
        });
      }
      report(new GenericError(`a message to the inbox of ${id} is no parcel: ${read.reason}`));

      return;
    }

    if ('prefix' in read) {
      const record = connections.get(pairOf(read.prefix));
      if (record === undefined) {
        if (isDebugging()) {
          traceParcel(read.prefix, {
            flags: payload[2],
            direction: 'rx',
            topic: inbox,
            bytes: payload.length,
            verdict: 'does-not-read',
          });
        }
      } else {
        record.violate(read, payload.length, isDebugging() ? { flags: payload[2] } : undefined);
      }
      return;
    }

    const { parcel } = read;
    const record = connections.get(pairOf(parcel));

    if (record !== undefined) {
      record.take(parcel, payload.length, isDebugging() ? { flags: payload[2] } : undefined);

      return;
    }

    const answers = awaiting.get(keyOf(parcel.opener));
    if (isDebugging()) {
      traceParcel(parcel, {
        flags: payload[2],
        direction: 'rx',
        topic: inbox,
        bytes: payload.length,
        verdict:
          answers !== undefined &&
          (parcel.kind === ParcelKind.ACCEPT || parcel.kind === ParcelKind.REFUSE)
            ? 'taken'
            : 'pair-not-held',
      });
    }

    if (parcel.kind === ParcelKind.ACCEPT && parcel.layout === PARCEL_LAYOUT) {
      // * the first ACCEPT naming its half opens its connect; any other is reset, its router told nothing
      if (answers === undefined) {
        resetOf(parcel);
      } else {
        answers.accept(parcel);
      }

      return;
    }

    if (parcel.kind === ParcelKind.REFUSE) {
      answers?.refuse(parcel);
    }

    return undefined;
  };

  // what a parcel to a name, or a GONE, read as
  const traceRead = (
    read: ReturnType<typeof readParcel>,
    { payload, topic }: { payload: Uint8Array; topic: BrokerTopic }
  ): void => {
    traceParcel('parcel' in read ? read.parcel : 'prefix' in read ? read.prefix : undefined, {
      flags: 'parcel' in read || 'prefix' in read ? payload[2] : undefined,
      direction: 'rx',
      topic,
      bytes: payload.length,
      verdict:
        'parcel' in read
          ? read.parcel.kind >= FIRST_ADVISORY_KIND
            ? 'advisory'
            : 'taken'
          : read.refused,
    });
  };

  const isLeft = (name: string): boolean => {
    const entry = names.get(name);

    return entry !== undefined && entry.isResidual && !entry.isWanted;
  };

  const release = (name: string): void => {
    const entry = names.get(name);

    if (entry !== undefined && isLeft(name) && (isLinked || isDrawn)) {
      void letGo(name, entry, { isQuiet: true });
    }
  };

  const takeAtName = (name: string, payload: Uint8Array): void => {
    const read = readParcel(payload);

    if (isDebugging()) {
      traceRead(read, { payload, topic: topicOf('s', name) });
    }
    // * no parcel, or an OPEN that does not read, names no connection: dropped and reported
    if (!('parcel' in read)) {
      if (!('prefix' in read)) {
        report(new GenericError(`a message to the name ${name} is no parcel: ${read.reason}`));
      } else if (read.prefix.kind === ParcelKind.OPEN) {
        report(
          new GenericError(`an OPEN to the name ${name} does not read, dropped: ${read.reason}`)
        );
      }

      return;
    }

    if (read.parcel.kind !== ParcelKind.OPEN) {
      return undefined;
    }

    const server = serving.get(name);

    if (server === undefined && isLeft(name)) {
      // ! its transport never started, its name left held by a former one
      release(name);
    } else if (server === undefined) {
      refuse(read.parcel, 503);
    } else {
      server.offer(read.parcel, name);
    }
  };

  // * a GONE closes each connection bound to the id and the incarnation it names, never another
  const takeAtDeparture = (payload: Uint8Array, topic: BrokerTopic): void => {
    const read = readParcel(payload);
    if (isDebugging()) {
      traceRead(read, { payload, topic });
    }

    if (!('parcel' in read) || read.parcel.kind !== ParcelKind.GONE) {
      return;
    }

    const { id: gone, incarnation: of } = read.parcel;

    for (const record of connections.values()) {
      if (record.peer.id === gone && of !== undefined && isSame(record.peer.incarnation, of)) {
        record.drop();
      }
    }
  };

  // ! taken, handed on or dropped as a copy, then acknowledged: never once a router is done with it
  const take = (message: IBrokerMessage): void => {
    const { isRetained, payload, topic } = message;
    const [first, kind, token = ''] = topic;

    try {
      // ! an adapter that says retained, not isRetained, would hand a kept message on as a parcel
      if (Object.hasOwn(message, 'retained')) {
        if (isDebugging()) {
          traceParcel(undefined, {
            direction: 'rx',
            topic,
            bytes: payload.length,
            verdict: 'no-parcel',
          });
        }
        report(
          new ProgrammerError(
            'a broker message says it was kept by isRetained: one holding retained is no parcel'
          )
        );

        return;
      }

      if (
        isRetained === true ||
        first !== root ||
        topic.length !== 3 ||
        !(
          (kind === 'i' && token === id) ||
          (kind === 's' && reserved.has(token)) ||
          (kind === 'd' && departures.has(token))
        )
      ) {
        if (isDebugging()) {
          traceParcel(undefined, {
            direction: 'rx',
            topic,
            bytes: payload.length,
            verdict: isRetained === true ? 'retained' : 'off-topic',
          });
        }
        if (isRetained !== true && first === root && topic.length === 3 && kind === 's') {
          release(token);
        }
        return;
      }

      if (kind === 'i' && token === id) {
        takeAtInbox(payload);
      } else if (kind === 's') {
        takeAtName(token, payload);
      } else if (kind === 'd') {
        takeAtDeparture(payload, topic);
      }
    } finally {
      message.settle();
    }
  };

  // ── the link ──

  // a link its stop overtook as it connected, what its adapter failed with as its cause
  const stoppedAsItStarted = (cause?: unknown): GenericError => {
    return new GenericError(
      `the participant ${id} stopped as it started`,
      cause === undefined ? undefined : { cause }
    );
  };
  // a connect its stop overtook, what it awaited failing with as its cause
  const stoppedAsItConnected = (cause?: unknown): ConnectError => {
    return new ConnectError(
      `the participant ${id} stopped as it connected`,
      cause === undefined ? undefined : { cause }
    );
  };

  // read afresh at each call: its stop may come at any await of a link
  const isMarked = (record: IStopRecord): boolean => {
    return record.isMarked;
  };

  // a RESET to each peer of `pairs`, whose connection it ended unheard
  const resetEach = (pairs: readonly IPair[]): void => {
    for (const { acceptor, opener, peer } of pairs) {
      void reset(peer, { acceptor, opener });
    }
  };

  // * a RESET to each peer its last stop could not close, once no start under way asks the name that
  // peer had opened to, which it then finds held (spec 15.21)
  // ! sent once: a broker that ends its link on a publication it refuses would end each link after it
  const resetUnclosed = (): void => {
    if (!isLinked) {
      return;
    }

    for (const pair of unclosed.splice(0)) {
      if (pair.name !== undefined && startingNames.has(pair.name)) {
        unclosed.push(pair);
      } else {
        resetEach([pair]);
      }
    }
  };

  // starts a link, a new incarnation, its inbox and its names subscribed before anything goes
  const link = async (signal?: AbortSignal): Promise<void> => {
    // ! the stop current as it starts, read after each await: a later one is not this link's
    const record = current;
    const drawnIncarnation = drawn(INCARNATION_BYTES);
    const will =
      adapter.capabilities.will === true
        ? {
            payload: writeParcel({
              acceptor: ZERO_HALF,
              id,
              incarnation: drawnIncarnation,
              kind: ParcelKind.GONE,
              opener: ZERO_HALF,
              sequence: 0,
            }),
            topic: topicOf('d', id),
          }
        : undefined;

    const downsBefore = downsAsItLinks;
    // its adapter's start settled in this attempt: its link is its adapter's to end
    let isStarted = false;

    linkToken += 1;

    const token = linkToken;

    // * a stop called from here stops this link, and none before it is shared any more
    stopped = undefined;
    isLinking = true;
    isAdapterUp = false;
    // * a link begins with its adapter's start: what its names' operations ask from here is its own
    nameLink += 1;
    forgetOperations();
    // * its incarnation drawn as it starts, which each of its link events names (debugging 13.5)
    incarnation = drawnIncarnation;
    // ! a former link's names held none on this one: each asked anew, telling nothing
    forgetNames();

    // ! stopped as it started: nothing of this link goes on, and its stop ends it once its start
    // settled; read before its loss, so that a stop after a loss fails it stopped (spec 15.21)
    const assertConnects = (): void => {
      if (isMarked(record)) {
        throw stoppedAsItStarted();
      }

      // ! a link that went down as it connected is none: this attempt fails, and the next links
      // anew, rather than call it up and miss its loss
      if (downsAsItLinks !== downsBefore) {
        throw new GenericError(`the link of ${id} went down as it connected`);
      }
    };

    try {
      try {
        // * its stop's signal to its start alone: a SUBSCRIBE given up by a signal retires its link
        // with no DISCONNECT, so its will would go; its adapter's stop ends that one cleanly
        starting = adapter.start({
          signal:
            signal === undefined
              ? record.stopping.signal
              : AbortSignal.any([signal, record.stopping.signal]),
          will,
        });
        await starting;
        isStarted = true;

        if (!isMarked(record)) {
          if (token === linkToken && downsAsItLinks === downsBefore) {
            isAdapterUp = true;
          }

          await adapter.subscribe(inbox, { signal });
        }
      } catch (reason) {
        throw isMarked(record) ? stoppedAsItStarted(reason) : reason;
      }

      assertConnects();
      await startWords;
      assertConnects();
      epoch += 1;
      isDrawn = true;

      // * its names asked together, none awaiting another's answer, in the order their servers'
      // transports were made; a name its broker refuses at a later link is reported and left
      // unheld (spec 15.21)
      await Promise.all(
        [...reserved].map(async (name) => {
          const entry = names.get(name);

          if (entry === undefined) {
            return;
          }

          try {
            await want(name, { group: entry.wantedGroup, isWanted: entry.isWanted });
          } catch (reason) {
            unserved(name, reason);
          }
        })
      );
      assertConnects();

      // ! up in one run, nothing awaited: its names held told, then its up, then each OPEN its
      // servers held answered in the order it came, before any that comes later, then each RESET its
      // last stop left it (spec 15.18, 15.21)
      isDrawn = false;
      isLinked = true;
      upAt = clock.performance.now();

      for (const name of heldForUp.splice(0)) {
        const entry = names.get(name);

        if (entry?.isHeld === true) {
          tellName(name, { group: entry.group, isHeld: true });
        }
      }

      transition('up');

      for (const server of servers()) {
        server.answerHeld();
      }

      resetUnclosed();
    } catch (reason) {
      // ! failed once its adapter's start settled: its adapter's stop ends that link before it
      // fails, so that its next attempt or start links anew; a stop called meanwhile waits for it
      // (spec 15.21)
      if (isStarted && !isMarked(record) && token === linkToken) {
        isAdapterUp = false;
        unlinking = adapter.stop().catch(noop);
        await unlinking;
      }

      throw reason;
    } finally {
      // * this link's own exit: a later link's state stays its own
      if (token === linkToken) {
        isLinking = false;
        isDrawn = false;
        heldForUp.length = 0;
      }
    }
  };

  const linked = (linkOptions?: {
    isStart?: boolean | undefined;
    signal?: AbortSignal | undefined;
  }): Promise<void> => {
    const isStart = linkOptions?.isStart === true;
    // ! the stop current at its call, which alone it answers to
    const record = current;

    if (isDisposed) {
      return Promise.reject(new ProgrammerError(`the participant ${id} is disposed`));
    }

    // * while a stop is under way, a start is a misuse; a connect fails, as one it overtook does
    if (record.isMarked) {
      return Promise.reject(
        isStart ? new ProgrammerError(`the participant ${id} is stopping`) : stoppedAsItConnected()
      );
    }

    if (isTakenOver && !isStart) {
      return Promise.reject(
        new GenericError(
          `the link of ${id} was taken over by another link of its id, and connects no more until it is started again`
        )
      );
    }

    isTakenOver = false;

    if (isLinked) {
      return Promise.resolve();
    }

    // ! called from a `close` its link's loss tells: judged once that loss is over, since the
    // attempt shared until then is the lost link's
    if (isGoingDown) {
      return Promise.resolve().then(() => {
        return linked(linkOptions);
      });
    }

    // * a start while its link links anew after a loss settles as its first start did, a connect
    // awaiting its up (spec 15.21)
    if (isStart && started !== undefined) {
      return started;
    }

    // * one attempt shared, the first start's or a reconnection's; one that fails is let go by
    // itself alone, so the next call starts another and a former one lets go of none after it
    if (linking === undefined) {
      // * a start or a connect links it, no reconnection
      isBrought = false;

      const attempt: Promise<void> = link(linkOptions?.signal).catch((reason: unknown) => {
        if (linking === attempt) {
          linking = undefined;
        }

        if (started === attempt) {
          started = undefined;
        }

        throw toError(reason);
      });

      linking = attempt;
      started = attempt;
    }

    const shared = linking;

    if (isStart) {
      return shared;
    }

    // ! the fence current at its call: a takeover fails it at once, though the attempt it awaits
    // settles later (spec 15.21)
    const fenced = fences.signal;

    // * a connect fails at once as a stop or a takeover overtakes it, though the link it awaits
    // ends later; an adapter's misuse fails it as a connect, which another attempt may mend, as
    // its own reconnection takes it, and the start its application called meets it as it is
    return new Promise<void>((resolve, reject) => {
      const overtaken = (): void => {
        fenced.removeEventListener('abort', takenOver);
        reject(stoppedAsItConnected());
      };
      const takenOver = (): void => {
        record.ending.signal.removeEventListener('abort', overtaken);
        reject(
          new ConnectError(
            `the link of ${id} was taken over by another link of its id as it connected`
          )
        );
      };

      record.ending.signal.addEventListener('abort', overtaken, { once: true });
      fenced.addEventListener('abort', takenOver, { once: true });
      shared.then(
        () => {
          record.ending.signal.removeEventListener('abort', overtaken);
          fenced.removeEventListener('abort', takenOver);
          resolve();
        },
        (reason: unknown) => {
          record.ending.signal.removeEventListener('abort', overtaken);
          fenced.removeEventListener('abort', takenOver);
          reject(
            record.isMarked
              ? stoppedAsItConnected(reason)
              : reason instanceof ProgrammerError
                ? wrapReason(ConnectError, reason)
                : toError(reason)
          );
        }
      );
    });
  };

  // * its link lost: each connection closed, unclean, unreported; a new incarnation connected by
  // its own reconnection, without end unless its application bounds it, ended at once by its stop;
  // then a RESET to each peer it held a connection with
  const relink = async (held: readonly IPair[], fenced: AbortSignal): Promise<void> => {
    const { delay = 1_000, maximumAttempts = Infinity, signal, tap } = reconnect;
    // ! the stop current as its link went down: its signal ends it, in a wait or once an attempt
    // failed, the stop the cause of its cancel
    const { ending } = current;
    // * a link its reconnection brought, lost too soon, has a wait go first, so that a
    // broker that ends each link is never linked again without a wait (spec 15.21)
    const isLost = isBrought && clock.performance.now() - upAt < SOONEST;
    // the attempts that brought no link, which its end's words count
    let made = 0;

    isBrought = true;

    try {
      await attemptReconnection(
        async () => {
          const downsBefore = downsAsItLinks;

          made += 1;

          try {
            await link();
          } catch (reason) {
            // * a link its broker took, then lost before its `up`, is lost too soon as one lost behind
            // it: which came first is its broker's timing. Its inbox refused, it brought no link
            if (downsAsItLinks !== downsBefore && !(reason instanceof BrokerDeniedError)) {
              made = 0;

              return false;
            }

            // * every failure of a link another attempt may mend, an adapter's misuse among them
            throw wrapReason(ConnectError, reason);
          }

          return true;
        },
        {
          clock,
          delay,
          isLost,
          maximumAttempts,
          signal: AbortSignal.any(
            signal === undefined ? [ending.signal, fenced] : [ending.signal, signal, fenced]
          ),
          tap,
        }
      );
    } catch (reason) {
      const cause = toError(reason);

      throw new GenericError(
        cause instanceof ReconnectError
          ? `the link of ${id} went down, and ${String(made)} attempts did not bring it back`
          : `the link of ${id} went down, and its reconnection ended: ${cause.message}`,
        { cause }
      );
    }

    resetEach(held);
  };

  // a connect awaiting its answer fails: what it opened toward is the former link's
  const failAwaiting = (why: string): void => {
    for (const answers of awaiting.values()) {
      answers.fail(new ConnectError(why));
    }

    awaiting.clear();
  };

  // * fenced: two holders of one id that each linked anew would take each other over without end;
  // the later link keeps the id (spec 15.21)
  const fence = (): void => {
    isTakenOver = true;
    linking = undefined;
    started = undefined;
    relinking?.abort();
    relinking = undefined;
    // * what its servers held for its link's up is forgotten, and each connect awaiting that link
    // fails at once (spec 15.21)
    endHeld({ isRefused: false });
    fences.abort();
    fences = new AbortController();
    report(new GenericError(`the link of ${id} was taken over by another link of its id`));
  };

  const lose = (event?: IBrokerDown): void => {
    // * a loss heard, whether or not a stop is under way: what its names' operations asked of that
    // link is that link's, read as that loss (spec 15.21)
    nameLink += 1;
    isAdapterUp = false;

    if (!isLinked) {
      // * linking or stopping: what that link was asked settles now, each name's held mark left to
      // its stop's end
      forgetOperations();

      // * down as it connects, its stop's to take where one is under way: the attempt fails,
      // telling nothing, and what its link held ends with it; taken over, it is told so, and none
      // follows it (spec 15.21)
      if (isLinking && !current.isMarked) {
        downsAsItLinks += 1;
        isDrawn = false;
        heldForUp.length = 0;
        forgetNames();

        if (event?.isTakenOver === true) {
          transition('taken-over', []);
          fence();
        }
      }

      return;
    }

    isLinked = false;
    epoch += 1;

    const ended = isDebugging()
      ? [...connections.values()].map((record) => {
          return record.ordinal;
        })
      : undefined;
    const former: IPair[] = [...connections.values()].map(({ connection, peer }) => {
      return { acceptor: connection.acceptor, opener: connection.opener, peer: peer.id };
    });

    // * a connect under way fails in the same words, whether it awaits its answer or its connection
    // ends with the link (spec 15.21)
    const why =
      event?.isTakenOver === true
        ? `the link of ${id} was taken over by another link of its id as it connected`
        : `the link of ${id} went down as it connected`;

    for (const record of connections.values()) {
      record.drop(new ConnectError(why));
    }

    // ! an OPEN whose word has not come fails its connect by that word, which its adapter gives right
    // behind this loss: its broker may have refused it first (spec 15.21, 15.24)
    for (const [key, answers] of awaiting) {
      const open = unsaid.get(key);

      if (open === undefined) {
        answers.fail(new ConnectError(why));
      } else {
        open.lost = why;
      }
    }

    awaiting.clear();

    // * what its link held or was asked ends with it
    forgetOperations();
    forgetNames();
    departures.clear();
    transition(event?.isTakenOver === true ? 'taken-over' : 'down', ended);

    if (event?.isTakenOver === true) {
      fence();

      return;
    }

    if (!reconnects) {
      linking = undefined;
      started = undefined;

      report(new GenericError(`the link of ${id} went down`));

      return;
    }

    const fencing = new AbortController();

    relinking = fencing;

    const relinked = relink(former, fencing.signal).catch((reason: unknown) => {
      // * ended: it stays down, what its servers held for its up forgotten, and the next start or
      // connect links it anew (spec 15.21)
      if (linking === relinked) {
        linking = undefined;
        started = undefined;
        endHeld({ isRefused: false });
      }

      // * taken over as it linked anew: its fence reported it
      if (!isTakenOver) {
        report(toError(reason));
      }

      // * a connect awaiting its link fails as a connect, in its end's words (spec 15.21)
      throw wrapReason(ConnectError, reason);
    });

    linking = relinked;
    linking.catch(noop);

    // * its end, reported in its own settle, which its stop awaits before its `stopped`
    const reconnecting = relinked.then(noop, noop).finally(() => {
      if (reconnection === reconnecting) {
        reconnection = undefined;
      }
    });

    reconnection = reconnecting;
  };

  const down = (event?: IBrokerDown): void => {
    isGoingDown = event?.isTakenOver !== true;

    try {
      lose(event);
    } finally {
      isGoingDown = false;
    }
  };

  // * its link ended in place with what is under way, its adapter stopped once its start under way
  // settled and its broker let each name go, which sends each CLOSE first; shared until its next
  // link starts (spec 15.21)
  const stopInPlace = (): Promise<void> => {
    if (stopped !== undefined) {
      return stopped;
    }

    const { promise, reject, resolve } = Promise.withResolvers<void>();

    // ! kept before its adapter is asked anything: a stop its adapter makes meanwhile shares this one
    stopped = promise;

    const record = current;

    const stopping = async (): Promise<void> => {
      // ! before its adapter or a listener is called: a start either makes meanwhile is a misuse
      record.isMarked = true;

      const ended = isDebugging()
        ? [...connections.values()].map((each) => {
            return each.ordinal;
          })
        : undefined;

      // * the reconnection it ends, reported before its `stopped` (spec 15.21; debugging 13.5)
      const taken = reconnection;

      // ! a link up before it is shared by no later call, which links anew
      linking = undefined;
      started = undefined;
      relinking = undefined;

      // * in its turn, before its CLOSEs and before it reads its link down: each name its broker
      // holds or was asked to hold let go, one under way joined, each kept wanted for its next link
      // (spec 15.18, 15.21)
      isLettingAll = true;

      const letting = isLinked
        ? [...names].map(([name, entry]) => {
            return letGo(name, entry, { isStop: true });
          })
        : [];

      // * each CLOSE handed to its adapter before its stop: each pair its broker does not take is
      // reset at its next link
      const closes = [...connections.values()].map((each) => {
        const { connection, name, peer } = each;
        const pair: IUnclosed = {
          acceptor: connection.acceptor,
          name,
          opener: connection.opener,
          peer: peer.id,
        };

        return each.closeWith(CloseCode.GOING_AWAY, stoppedAsItConnected()).then((isTaken) => {
          return isTaken ? undefined : pair;
        });
      });

      // * the RESETs a server's start still held go beside those CLOSEs, on the link that is up, and
      // each its broker does not take waits for its next link as they do
      startingNames.clear();

      if (isLinked) {
        closes.push(
          ...unclosed.splice(0).map(async (pair) => {
            const outcome = await reset(pair.peer, pair);

            return outcome === BROKER_PUBLISHED.TAKEN ? undefined : pair;
          })
        );
      }

      failAwaiting(`the participant ${id} stopped as it connected`);
      // * each OPEN its servers hold for its link's up: refused 503 `busy` while its adapter is up,
      // handed before its adapter's stop, and forgotten otherwise (spec 15.21)
      endHeld({ isRefused: isAdapterUp });
      isNamesQuiet = !isLinked;
      isAdapterUp = false;
      epoch += 1;
      isLinked = false;
      isLettingAll = false;
      isDrawn = false;
      heldForUp.length = 0;
      // * its adapter's start under way, given up, settles before its stop: the two never overlap,
      // and what that start brought up after the stop ends with it
      record.stopping.abort(stoppedAsItStarted());
      record.ending.abort(new GenericError(`the participant ${id} stopped`));

      try {
        await Promise.all([starting?.catch(noop), unlinking]);
        // * its adapter up while its broker lets each name go, or until it hears its link lost: an
        // OPEN it hands meanwhile is refused 503, that REFUSE among what its adapter's stop sends
        await Promise.all(letting);
        await adapter.stop();
      } finally {
        // ! an OPEN its link took as it ended, after its CLOSEs went, holds a connection on a link
        // ended: dropped, unclean
        for (const each of connections.values()) {
          each.drop();
        }

        for (const pair of await Promise.all(closes)) {
          if (pair !== undefined) {
            unclosed.push(pair);
          }
        }

        // * a name its broker did not let go, refused or past its bound, held until here
        forgetOperations();
        forgetNames();
        isNamesQuiet = false;

        departures.clear();
        await taken;

        if (!isTakenOver) {
          transition('stopped', ended);
        }

        // ! renewed as it settles, never at the next start: a call made since reads a fresh one
        current = stopRecordOf();
      }
    };

    const settling = stopping();

    // ! its signals are aborted within that call. What threw ahead of them ended nothing: its link
    // stands, or still comes up, and its mark, which that link reads too, is taken back at once
    record.isMarked = record.ending.signal.aborted;
    settling.then(resolve, reject);

    return promise;
  };

  adapter.on('message', take);
  adapter.on('down', down);

  const port: IBrokerParticipantPort = {
    adapter,
    clock,
    id,
    isSecure: adapter.isSecure,
    get isAdapterUp() {
      return isAdapterUp;
    },
    get isDisposed() {
      return isDisposed;
    },
    get names() {
      return new Set(
        [...names.entries()]
          .filter(([, { isHeld }]) => {
            return isHeld;
          })
          .map(([name]) => {
            return name;
          })
      );
    },
    get stopped() {
      return current.ending.signal;
    },
    awaitAnswers: (opener, answers) => {
      const key = keyOf(opener);

      awaiting.set(key, answers);

      return () => {
        if (awaiting.get(key) === answers) {
          awaiting.delete(key);
        }
      };
    },
    connect,
    drawHalf,
    linked,
    open: async (name, { expiresAfter, opener }) => {
      if (!isLinked || incarnation === undefined) {
        throw new GenericError(`the link of ${id} is not up`);
      }

      const parcel = {
        acceptor: ZERO_HALF,
        layout: PARCEL_LAYOUT,
        bound: receiveBound,
        flags: adapter.isSecure ? ParcelFlag.SECURE : 0,
        id,
        incarnation,
        kind: ParcelKind.OPEN,
        opener,
        sequence: 1,
      };
      const payload = writeParcel(parcel);
      const topic = topicOf('s', name);
      const asked = epoch;
      const stop = current;
      const key = keyOf(opener);
      const open: { lost?: string } = {};

      unsaid.set(key, open);

      if (isDebugging()) {
        traceParcel(parcel, { direction: 'tx', topic, bytes: payload.length });
      }

      // * its word judged against the link it went on: a refusal there, or its broker's given before
      // that link was told lost, named, its cause; else what ended that link, its stop or its loss
      // (spec 15.21)
      let published: BrokerPublished;

      try {
        published = await adapter.publish(publicationOf(topic, { expiresAfter, payload }));
      } catch (reason) {
        if (asked === epoch || (reason instanceof BrokerDeniedError && !isMarked(stop))) {
          throw new ConnectError(
            `its broker refused ${kindNamed(ParcelKind.OPEN)}: ${toError(reason).message}`,
            { cause: reason }
          );
        }

        throw new ConnectError(
          isMarked(stop)
            ? `the participant ${id} stopped as it connected`
            : (open.lost ?? `the link of ${id} went down as it connected`)
        );
      } finally {
        unsaid.delete(key);
      }

      if (open.lost !== undefined && published !== BROKER_PUBLISHED.NO_SUBSCRIBER) {
        throw new ConnectError(open.lost);
      }

      return published;
    },
    refuse,
    // * a residual its server does not want, which an OPEN reached: asked one at a time, its
    // failure reported once already (spec 15.21)
    release,
    isLeft,
    relay: (listener) => {
      relays.add(listener);
      last = undefined;

      return () => {
        relays.delete(listener);
        last = relays.size > 0 ? undefined : listener;
      };
    },
    report,
    reset: ({ acceptor, opener, peer }) => {
      resetEach([{ acceptor, opener, peer: peer.id }]);
    },
    reserve: (given) => {
      for (const name of given) {
        if (reserved.has(name)) {
          throw new ProgrammerError(
            `the name ${name} is served already by a server transport of this participant`
          );
        }
      }

      for (const name of given) {
        reserved.add(name);
      }

      let isHeld = true;

      return () => {
        for (const name of isHeld ? given : []) {
          reserved.delete(name);
          serving.delete(name);
        }

        isHeld = false;
      };
    },
    serve: (name, server) => {
      serving.set(name, server);
    },
    starting: (given) => {
      for (const name of given) {
        startingNames.add(name);
      }

      return () => {
        for (const name of given) {
          startingNames.delete(name);
        }

        resetUnclosed();
      };
    },
    unserved,
    want,
  };

  let withdraw = noop;
  const participant: IBrokerParticipant & { [PARTICIPANT_PORT]: IBrokerParticipantPort } = {
    adapter,
    clock,
    id,
    get incarnation() {
      return incarnation;
    },
    get isLinked() {
      return isLinked;
    },
    root,
    get isDebugging() {
      return isDebugging();
    },
    get names() {
      return port.names;
    },
    gauges: () => {
      let halfOpen = 0;
      let unsentBytes = 0;
      let largestPartsBytes = 0;
      let largestUnsentBytes = 0;
      let unsentCeiling = 0;
      let largestUnsentCeiling = Infinity;

      for (const { connection } of connections.values()) {
        halfOpen += connection.isHalfOpen ? 1 : 0;
        unsentBytes += connection.unsentBytes;
        largestPartsBytes = Math.max(largestPartsBytes, connection.partsBytes);
        unsentCeiling += connection.maximumUnsentBytes;
        // * the connection with the most unsent bytes, the smallest ceiling among those tied
        // (debugging 13.8)
        if (
          connection.unsentBytes > largestUnsentBytes ||
          (connection.unsentBytes === largestUnsentBytes &&
            connection.maximumUnsentBytes < largestUnsentCeiling)
        ) {
          largestUnsentBytes = connection.unsentBytes;
          largestUnsentCeiling = connection.maximumUnsentBytes;
        }
      }

      return gaugesOf({
        ceilings: {
          largestPartsBytes: maximumEnvelopePartsBytes,
          partsBytes: held.budget,
          ...(connections.size === 0
            ? {}
            : { unsentBytes: unsentCeiling, largestUnsentBytes: largestUnsentCeiling }),
        },
        counts: {
          connections: connections.size - halfOpen,
          departures: [...departures.values()].filter(({ isHeld }) => {
            return isHeld;
          }).length,
          halfOpen,
          largestPartsBytes,
          largestUnsentBytes,
          partsBytes: held.held,
          unsentBytes,
        },
      });
    },
    off: (
      event: 'error' | 'debug',
      listener: ((error: Error) => void) | ((event: IParticipantDebugEvent) => void)
    ) => {
      if (event === 'error') {
        emitter.off(event, listener as (error: Error) => void);
      } else {
        emitter.off(event, listener as (event: IParticipantDebugEvent) => void);
      }

      return participant;
    },
    on: (
      event: 'error' | 'debug',
      listener: ((error: Error) => void) | ((event: IParticipantDebugEvent) => void)
    ) => {
      if (event === 'error') {
        emitter.on(event, listener as (error: Error) => void);
      } else {
        emitter.on(event, listener as (event: IParticipantDebugEvent) => void);
      }

      return participant;
    },
    start: async (startOptions) => {
      await linked({ isStart: true, signal: startOptions?.signal });
    },
    // * once disposed, a stop settles with its dispose
    stop: () => {
      return disposed ?? stopInPlace();
    },
    client: (clientOptions) => {
      return createBrokerTransportClient(participant, clientOptions);
    },
    server: (serverOptions) => {
      return createBrokerTransportServer(participant, serverOptions);
    },
    [PARTICIPANT_PORT]: port,
    // ! final: stopped first, then its adapter's listeners and its announcement let go, once
    [Symbol.asyncDispose]: () => {
      if (disposed !== undefined) {
        return disposed;
      }

      const { promise, reject, resolve } = Promise.withResolvers<void>();

      // ! kept first, as its stop is
      disposed = promise;

      const disposing = async (): Promise<void> => {
        isDisposed = true;
        await stopInPlace();
        withdraw();
        adapter.off('message', take);
        adapter.off('down', down);
        last = undefined;
      };

      disposing().then(resolve, reject);

      return promise;
    },
  };

  withdraw = options.devtools === false ? noop : announceParticipantToDevtools(participant);

  return participant;
};
