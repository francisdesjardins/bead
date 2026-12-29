// ── Participant port ──────────────────────────────────────────────────────────

// dependencies

import type { IParcel } from './parcel';
import type { IBrokerParticipant } from './broker-participant';
import type { IClock } from '../runtime/clock';
import { type ConnectError, ProgrammerError } from '../transport/errors';
import type { BrokerPublished, IBrokerAdapter, IBrokerPeer } from '../transport/types';

// interfaces

/** What owns a connection — a server's transport, a client's — told what befalls it. */
export interface IBrokerConnectionOwner {
  /** Its third leg came, at its acceptor: the connection opens. */
  readonly opened?: (() => void) | undefined;
  /** Its server's handle once drawn, or `server` on a client. */
  readonly connectionHandle?: (() => string | undefined) | undefined;
  /** An envelope came whole, with the credential its DATA carried. */
  envelope(message: { credential?: string | undefined; data: Uint8Array }): void;
  /**
   * It ended: clean by a CLOSE of 1000 alone; `why`, what ended it where nothing is reported: a
   * connect under way fails with it.
   */
  end(wasClean: boolean, why?: ConnectError): void;
  /**
   * What it was lost or closed for of its own, before its end: whether it told it on `error`, which
   * its participant's trace then tells as a `report` (debugging 13.6).
   */
  report(error: Error): boolean;
  /** How a report names it. */
  subject(): string;
}

/** One connection, by both its halves, as its owner reaches it. */
export interface IBrokerConnection {
  readonly acceptor: Uint8Array;
  /** Whether it waits for its third leg, at its acceptor. */
  readonly isHalfOpen: boolean;
  readonly opener: Uint8Array;
  /** What it holds in parts of an envelope coming. */
  readonly partsBytes: number;
  readonly peer: IBrokerPeer;
  /** What its broker has not taken yet of what it published. */
  readonly unsentBytes: number;
  readonly maximumUnsentBytes: number;
  /** Closes it with a CLOSE of `code`, forgotten as it goes; its owner told, clean for 1000 alone. */
  close(code: number): void;
  /** Forgets it, sending nothing: a half-open connection whose third leg never came. */
  forget(): void;
  /**
   * Holds each envelope that comes whole for it from now on, its router paused (spec 15.12): in
   * order, its peer's CLOSE behind them, to `maximumHeldEnvelopeBytes`, past which it is lost; its
   * link reads on, which carries other connections. Idempotent.
   */
  pause(): void;
  /** Ends it at once, unclean, by a RESET to its peer. */
  reset(): void;
  /**
   * Hands on what it holds, in order, from a microtask, never within this call, asking before
   * each whether it was paused again; then a CLOSE held behind them ends it. Idempotent.
   */
  resume(): void;
  /** Sends an envelope, in parts past what its peer takes whole, a credential beside it. */
  send(
    data: Uint8Array,
    options?: { credential?: string | undefined; isCredential?: boolean | undefined }
  ): Promise<void>;
}

/** What a client's connect is told of the answers naming its half. */
export interface IBrokerAnswers {
  accept(parcel: IParcel): void;
  /** Its participant's link went down, or stopped, before an answer came. */
  fail(error: Error): void;
  refuse(parcel: IParcel): void;
}

/**
 * A server's transport, as the OPENs to the names it serves reach it, each held unanswered while its
 * participant's link is not up (spec 15.18, 15.21).
 */
export interface IBrokerServing {
  /** Its participant's link told `up`: each OPEN it holds answered, in the order it came. */
  answerHeld(): void;
  /** Each OPEN it holds refused 503 `busy` where `isRefused` says so, forgotten otherwise. */
  endHeld(options: { isRefused: boolean }): void;
  offer(open: IParcel, name: string): void;
  /** What its participant reports of one of its names: a subscription refused once it started. */
  report(error: Error): void;
}

/** What a participant's transports reach of it. */
export interface IBrokerParticipantPort {
  readonly adapter: IBrokerAdapter;
  readonly clock: IClock;
  readonly id: string;
  /** Its own leg, as an OPEN or an ACCEPT marks it. */
  readonly isSecure: boolean;
  /**
   * Whether its adapter is up: its start settled in the link under way or up, and neither a loss
   * heard nor its stop called since.
   */
  readonly isAdapterUp: boolean;
  /** Whether it was disposed: a call over it since is its application's misuse (spec 15.21). */
  readonly isDisposed: boolean;
  /** The names it holds a subscription to. */
  readonly names: ReadonlySet<string>;
  /**
   * The signal of its stop to come, or of the stop under way, read at each call: aborted as that
   * stop is called, apart from its adapter's start's signal; a client's connect and reconnection
   * end by the one they read, the stop its reason, and one read once that stop settled is the next.
   */
  readonly stopped: AbortSignal;
  /** Waits for answers naming `opener`'s half, until the returned function lets it go. */
  awaitAnswers(opener: Uint8Array, answers: IBrokerAnswers): () => void;
  /**
   * A connection, by both halves: at its acceptor half-open, its ACCEPT sent, marked secure as
   * `isSecure` says of its own leg, its adapter's unless told; at its opener open, its third leg
   * sent.
   */
  connect(
    pair: { acceptor: Uint8Array; isOpener: boolean; opener: Uint8Array; peer: IBrokerPeer },
    options: {
      isSecure?: boolean | undefined;
      maximumUnsentBytes: number;
      owner: IBrokerConnectionOwner;
      /** The name its OPEN came to, none at its opener. */
      name?: string | undefined;
    }
  ): IBrokerConnection;
  /** A half, 8 bytes from a cryptographic source, never all zero, none it holds. */
  drawHalf(): Uint8Array;
  /**
   * Resolves once its link is up, linking it while it is down; `isStart`, its application's start,
   * links anew a participant whose link was taken over, which nothing else does. While its stop is
   * under way a start is refused as a misuse, and a connect fails, stopped as it connected, as it
   * does at once once a stop overtakes it; once disposed, either is a misuse. A connect's misuse its
   * adapter meets fails it as a {@link ConnectError}, which another attempt may mend. It takes no
   * signal: the link is one every server and client of the participant shares, and a caller gives up
   * its own wait.
   */
  linked(options?: { isStart?: boolean | undefined }): Promise<void>;
  /**
   * Publishes an OPEN of `opener`'s half to a server's name, living `expiresAfter` milliseconds in
   * its broker where its adapter offers a message's life (spec 15.18). A word that fails is a
   * {@link ConnectError}: its broker's refusal, named, its cause, while the link it went on stands;
   * otherwise its stop's or its link's loss, as a connect awaiting its answer fails (spec 15.21).
   */
  open(
    name: string,
    { expiresAfter, opener }: { expiresAfter?: number | undefined; opener: Uint8Array }
  ): Promise<BrokerPublished>;
  /** Refuses an OPEN with `status`, to the inbox it names. */
  refuse(open: IParcel, status: number): void;
  /**
   * Asks again the let-go of `name` once an OPEN reached it while its server does not want it and its
   * broker holds it still, a let-go of it having failed: joins one under way, and reports no failure
   * again (spec 15.21).
   */
  release(name: string): void;

  /** Whether the broker holds this name and no server wants it. */
  isLeft(name: string): boolean;
  /**
   * Hears each of its reports after its own `error` listeners, what a server transport repeats, until
   * what it returns is called; the last to call it goes on hearing them while none listens, until its
   * dispose settles. What a debug listener throws is told by its `error` alone (debugging 13.6).
   */
  relay(listener: (error: Error) => void): () => void;
  report(error: Error): void;
  /**
   * A RESET of `connection`'s pair to its peer's inbox, once it was forgotten: held to no
   * `maximumUnsentBytes` of its own, as a REFUSE is not.
   */
  reset(connection: IBrokerConnection): void;
  /** Holds `names` for one server's transport of it; one another holds already is a {@link ProgrammerError}. */
  reserve(names: readonly string[]): () => void;
  serve(name: string, serving: IBrokerServing): void;
  /**
   * The start of a server of `names` begins: until what it returns is called, once its names
   * settled, the RESETs its participant's last stop left to the peers of those names wait (spec
   * 15.21).
   */
  starting(names: Iterable<string>): () => void;
  /**
   * `name` not served, for `reason`, once its server's transport started: reported by that transport
   * alone, and told on its participant's trace, once for each end of a link that refused several
   * (spec 15.21; debugging 13.6).
   */
  unserved(name: string, reason: unknown): void;
  /**
   * Subscribes `name`, in its group when given, while wanted, and lets it go once not: settles once
   * its broker holds it, or let it go, failing on a subscription its broker refused. A subscription
   * a let-go met settles as one that did not hold, never failing (spec 15.21).
   */
  want(
    name: string,
    { group, isWanted }: { group?: string | undefined; isWanted: boolean }
  ): Promise<void>;
}

// constants

/** The port its transports reach it by: kept off its public face. */
export const PARTICIPANT_PORT: unique symbol = Symbol('bead.brokerParticipant');

// definition

/** The participant a transport is built over, by its port. */
export const portOf = (participant: IBrokerParticipant): IBrokerParticipantPort => {
  const port = (participant as unknown as Record<symbol, IBrokerParticipantPort | undefined>)[
    PARTICIPANT_PORT
  ];

  if (port === undefined) {
    throw new ProgrammerError('a broker transport is built over a participant of this package');
  }

  return port;
};
