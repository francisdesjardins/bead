// dependencies

import type { IClock } from '../runtime/clock';
import type { EmitterListener, IEventIteratorOptions, ITransportMessage } from '../transport/types';
import type { CredentialScheme } from '../envelope/constants';
import type { IMetricsRegistry } from '../debug/metrics-registry';
import type { AccessTokenProvider } from '../credentials/authenticating';
import type {
  DebugDirection,
  DefaultCredential,
  ICredentials,
  IRouterResult,
  IntakeLimitsOptions,
  IRouterLike,
  IRouterLimits,
  IRouterRequest,
  RedactedHeader,
  RouterActivity,
  RouterLimitsOptions,
  ServerConnectionHandle,
  SessionToken,
} from './types';

// interfaces

/**
 * A router's client side over one transport: it writes the requests the service manager sends and
 * pairs each result and failure with its request by call id, answers the server's requests with
 * the resolvers registered in it, and triggers each notification registered in it through the call
 * that subscribed it.
 */
export interface IRouterClient<
  Transport extends IRouterClientTransportLike = IRouterClientTransportLike,
> extends IRouterLike<RouterClientConnectionHandle> {
  /**
   * The credential every call presents but one that gives its own, or `NONE` (spec 13.4): a `JWT`, or
   * an `ELSEWHERE` with what its transport carries beside each request; none when not given, and
   * once a call that presented it was refused SESSION_REQUIRED, which `credentialWithdrawn` tells.
   * Withdrawn, every call that would present it fails before it goes, SESSION_REQUIRED, nothing
   * sent, until it is given again — a credential, or `undefined`, which says "none" in writing; a
   * call that gives its own credential, `NONE` among them, goes: a call that needs no identity
   * presents none, and so does the call that renews. A refusal withdraws it only while it is still
   * the credential the refused call presented, by value: given other bytes since, it is kept; set
   * again to the same bytes, it is withdrawn. `OPAQUE`, which a call asks for alone, or a `JWT` past
   * what its limits hold, is a {@link ProgrammerError}, and nothing changes.
   */
  credential: DefaultCredential | undefined;
  /**
   * Whether the default credential was withdrawn, and not given since (spec 13.4): while it is, a
   * call that gives no credential of its own fails before it goes, SESSION_REQUIRED.
   */
  readonly isCredentialWithdrawn: boolean;
  /**
   * What it reads, writes and holds by: its options', {@link LIMIT_DEFAULTS}' where they say nothing.
   * A relay reads them, to refuse at the opening what this router would refuse after.
   */
  readonly limits: IRouterLimits;
  /**
   * The session the server last announced; `undefined` before one, once the server announced its
   * end, and after a close or a reconnection. The client learns it, and presents it, `OPAQUE`, only
   * on a call that asks for it: that call is bound to the session it knows.
   */
  readonly sessionToken: SessionToken | undefined;
  readonly transport: Transport;

  /**
   * Every `event` from now on, as its arguments, for `for await`; the signal, a `break` or a throw
   * ends it.
   */
  events<K extends ROUTER_CLIENT_EVENTS>(
    event: K,
    options?: IEventIteratorOptions
  ): AsyncIterableIterator<RouterClientEventMap[K], undefined>;
  off<K extends ROUTER_CLIENT_EVENTS>(
    event: K,
    listener: EmitterListener<RouterClientEventMap[K]>
  ): this;
  on<K extends ROUTER_CLIENT_EVENTS>(
    event: K,
    listener: EmitterListener<RouterClientEventMap[K]>
  ): this;
  once<K extends ROUTER_CLIENT_EVENTS>(
    event: K,
    listener: EmitterListener<RouterClientEventMap[K]>
  ): this;
  /**
   * Sends a request and resolves with its result, header and payload. With `subscribes`, the call
   * subscribes that notification: bound to its call id before it goes out, and unbound however the
   * call fails. Rejects with a {@link FailureError} for a failure answered, a payload too large
   * (PAYLOAD_TOO_LARGE) or every call id in use (CAPACITY_EXCEEDED); a {@link ProgrammerError} when
   * it `subscribes` a notification other than the one this router holds for the procedure, for a
   * procedure's payload limit that is not a whole number above 0, or a timeout longer than a timer
   * holds; a {@link TimeoutError}, a {@link CancelError}, a {@link DisconnectError} when the
   * connection closes first or the router was disposed, or what the transport's `send` does. A call
   * presenting a credential its transport cannot carry — an `ELSEWHERE` over one that carries none,
   * a `JWT` or an `ELSEWHERE` over one that is not secure — rejects with a {@link FailureError},
   * DESTINATION_UNREACHABLE, before it goes.
   */
  request(payload: Uint8Array, request: IRouterRequest): Promise<IRouterResult>;
  /**
   * What `using` calls: stops listening to the transport, rejects every request still waiting with
   * a {@link DisconnectError}, and aborts the signal of each of the server's requests still being
   * answered with one. Nothing more goes out, not even a cancel: a request or an answer after it is
   * a {@link DisconnectError}. What its transport throws as it is let go of is thrown once the rest
   * is let go of too, by the first dispose alone: a later one returns.
   */
  [Symbol.dispose](): void;
  /**
   * What `await using` calls: the dispose `using` makes, settling once what it lets go was let go —
   * behind a call made before it, in a later turn when made within a telling (spec 9.0, 9.1); a
   * second settles with the first. It rejects with what its transport throws as it is let go of,
   * once the rest is let go of too, each time.
   */
  [Symbol.asyncDispose](): Promise<void>;
}

/** A client's router with its `emit` and its `removeAllListeners`, which no application is given. */
export interface IRouterClientInternal<
  Transport extends IRouterClientTransportLike = IRouterClientTransportLike,
> extends IRouterClient<Transport> {
  /**
   * Tells `event` to its listeners. What one throws reaches the caller, as with Node's
   * `EventEmitter`, but for `error`, whose listeners are each called within a guard.
   */
  emit<K extends ROUTER_CLIENT_EVENTS>(event: K, ...params: RouterClientEventMap[K]): boolean;
  removeAllListeners(event?: ROUTER_CLIENT_EVENTS): this;
}

/** What a client's router is built with. */
export interface IRouterClientOptions {
  /** Gives the access token its connection signs in with (spec 13.13); never beside `credential`. */
  accessToken?: AccessTokenProvider | undefined;
  /** The clock it runs on: its transport's, which one given must be. */
  clock?: IClock | undefined;
  /**
   * The credential every call presents by default, as {@link IRouterClient.credential} says; none
   * when not given.
   */
  credential?: DefaultCredential | undefined;
  /**
   * What it resolves a command presenting a `JWT` or an `ELSEWHERE` with, as a server does: a
   * `JWT`'s keys, audience and key set, an `ELSEWHERE`'s verifier; a scheme it is given nothing for
   * is refused, CREDENTIAL_UNSUPPORTED. Keys or a key set without an audience, and a key set given
   * no issuer, are a {@link ProgrammerError}.
   */
  credentials?: ICredentials | undefined;
  /**
   * What it holds untaken of what its server sent within one task, past which it pauses its
   * transport, resumed in the next (spec 15.12): {@link INTAKE_DEFAULTS}' where these say nothing,
   * each 1 at least, or the router is a {@link ProgrammerError}.
   */
  intake?: IntakeLimitsOptions | undefined;
  /**
   * How much the router reads, writes and holds: {@link LIMIT_DEFAULTS}' where these say nothing.
   * They must hold together, or the router is a {@link ProgrammerError}.
   */
  limits?: RouterLimitsOptions | undefined;
  /**
   * The registry it counts its calls and its notifications into, its `_OTHER` series made as it is
   * given it: each resolver and notification registered, and each requester made, declared to it.
   * None counts nothing, and costs nothing.
   */
  metricsRegistry?: IMetricsRegistry | undefined;
}

/** The part of a transport client this router uses — met by any of this package's. */
export interface IRouterClientTransportLike {
  /**
   * Whether it carries `credential` beside an envelope it sends — over HTTP, any field value, in
   * each `POST`'s `Authorization`; over a WebSocket, the bytes its upgrade carried alone; a worker
   * none. None does without it: a call presenting `ELSEWHERE` with a credential it does not carry
   * fails before it goes, DESTINATION_UNREACHABLE (spec 13.4).
   */
  carries?(credential: string): boolean;
  /** Whether its connection is open; one without it is taken as open. */
  isOpen?(): boolean;
  /** The clock it runs on, which the router runs on too. */
  readonly clock: IClock;
  /**
   * Disconnects it — its server has the router refuse its commands past what their resolvers
   * outlive (spec 9.2, step 3). One without it stays connected.
   */
  disconnect?(options?: { isClean?: boolean | undefined }): Promise<unknown>;
  /**
   * Whether it is secure: under TLS, on the loopback, or never leaving the machine, as a worker;
   * none is without it. A call presenting a `JWT` or an `ELSEWHERE` over one that is not fails before
   * it goes, DESTINATION_UNREACHABLE (spec 13.4).
   */
  readonly isSecure?: boolean | undefined;
  off(event: 'close', listener: (wasClean: boolean, wasQuick: boolean) => void): unknown;
  off(event: 'message', listener: (message: ITransportMessage) => void): unknown;
  off(event: 'reconnect', listener: () => void): unknown;
  on(event: 'close', listener: (wasClean: boolean, wasQuick: boolean) => void): unknown;
  on(event: 'message', listener: (message: ITransportMessage) => void): unknown;
  on(event: 'reconnect', listener: () => void): unknown;
  /**
   * Pauses it whole, its router behind (spec 15.12, decision 0046): it hands nothing more, and
   * holds what it already received, whole or still arriving, in order, until `resume`; while it
   * holds anything, what comes next waits behind it, paused or not. What it holds of a connection
   * goes with that connection; a pause outlasts it, until a resume. One whose peer is its
   * application's own code holds without bound, and says so. Idempotent, it tells no listener
   * within it.
   */
  pause(): void;
  /**
   * Resumes it: what it holds it hands on, in order, from a later step of its own, never within
   * this call, asking before each hand whether it was paused again. Idempotent, it tells no
   * listener within it.
   */
  resume(): void;
  send(message: ITransportMessage): Promise<void>;
}

/** An envelope as the router sent or took it, and its one peer, the server. */
export interface IRouterDebugInfo {
  connectionHandle: RouterClientConnectionHandle;
  direction: DebugDirection;
  /** A copy, its credential reported by its scheme alone. */
  header: RedactedHeader;
}

// types

/** What the router just did: sent a request, took a response, or took a notification. */
export type RouterClientActivity = RouterActivity;

/** Who a request reaching the client came from: always its one peer, the server. */
export type RouterClientConnectionHandle = ServerConnectionHandle;

/** Event name → the arguments its listeners receive. */
export type RouterClientEventMap = {
  /** What the router just did. What a listener throws is reported to `error`, and changes nothing. */
  activity: [activity: RouterClientActivity];
  /**
   * The default credential was withdrawn, a call that presented it refused SESSION_REQUIRED: its
   * scheme alone, never its bytes, so the application renews it, by a call that presents none, and
   * gives it again. Until then, a call that would present it fails before it goes. What a listener
   * throws is reported to `error`, and changes nothing.
   */
  credentialWithdrawn: [credentialScheme: CredentialScheme];
  /**
   * Each envelope, out or in; built only while someone listens. What a listener throws is reported
   * to `error`, and changes nothing of the envelope.
   */
  debug: [info: IRouterDebugInfo];
  /**
   * What went wrong with an envelope no call was waiting on, or in a resolver or a notification.
   * What a listener of it throws is dropped, the listeners after it told all the same (spec 15.1).
   */
  error: [error: Error];
};

/** The events a client router emits, named by the table that types them. */
export type ROUTER_CLIENT_EVENTS = keyof RouterClientEventMap;
