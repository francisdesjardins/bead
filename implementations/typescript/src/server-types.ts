// dependencies

import type {
  IRelayOptions,
  IRouterServerOptions,
  ISessionManager,
  ISessionManagerOptions,
  PacingLimitsOptions,
} from './router/server-types';
import type { IRouterServer, IRouterServerTransportLike } from './router/router-server';
import type {
  AdmissionFailure,
  IAdmissionRequest,
  ICredentials,
  IntakeLimitsOptions,
  IServiceManagerServer,
  IServiceManagerOptions,
  RouterLimitsOptions,
} from './router/types';
import type {
  ITransportServerConnection,
  ITransportServerRefusal,
  TransportServerConnectionHandle,
} from './transport/server-types';
import type { IClock } from './runtime/clock';
import type { EmitterListener, IGauges, ITransportMessage } from './transport/types';
import type { IMetricsRegistry } from './debug/metrics-registry';
import type { IHealth, ServerGauges } from './health';

// interfaces

/**
 * What an application serves its clients with: its three layers — the transport server, the router
 * on it, the services on the router — and the sessions whose tokens the router announces to the
 * connections.
 */
export interface IServer<
  Transport extends IServerTransportLike = IServerTransportLike,
  Data = unknown,
> {
  readonly router: IRouterServer<Transport>;
  /**
   * A server's services, made on {@link IServer.router}: its commands, and its request and
   * notification resolvers.
   */
  readonly services: IServiceManagerServer<TransportServerConnectionHandle>;
  /**
   * The connections' sessions. A session is made by a request — a resolver stores it with
   * `sessions.set` — and goes with its connection. Its connection timeout closes the connection;
   * its session timeout ends the session, and the notifications its connection subscribed to, while
   * the connection stays.
   */
  readonly sessions: ISessionManager<Data>;
  readonly transport: Transport;

  /**
   * What each layer holds right now, for diagnosis: its counts, their ceilings, its anomalies, and
   * how many connections it keeps anything for that the transport no longer holds — no handle, token
   * or address.
   */
  gauges(): ServerGauges;
  /**
   * The verdict on {@link IServer.gauges}, as the IETF draft "Health Check Response Format for HTTP
   * APIs" writes one: `fail` for an orphan or an anomaly, `warn` for a count near its ceiling. What
   * timers hold in closures — a heartbeat's, a stalled transfer's — no gauge sees.
   */
  health(): IHealth;
  /**
   * A `beforeRequest` that lets through only a call with a session, its call's, never its
   * connection's (spec 13.5): what every procedure but the one that makes the session asks for. It
   * refuses with its `refusal`, SESSION_REQUIRED, which its router answers a call that presented a
   * credential with ACCESS_DENIED (spec 9.2, step 6). A composition by `&&` loses that refusal and
   * answers ACCESS_DENIED; a caller that wants to keep SESSION_REQUIRED puts `refusal` on its own
   * function.
   */
  requireSession: ((
    request: Pick<IAdmissionRequest<TransportServerConnectionHandle>, 'session'>
  ) => boolean) & { readonly refusal: AdmissionFailure };
  /**
   * A relay's `beforeRoute`, its server's by default (spec 14.3, step 1): a call whose header
   * presents a `JWT`, or an `ELSEWHERE` its transport carried, which the relay forwards for its
   * destination to verify, read from its credential scheme alone unless the relay verifies. It
   * refuses any other, one that presents none or `OPAQUE`, in a session or in none, with its
   * `refusal`, ACCESS_DENIED, its detail naming the default.
   */
  requireCredential: ((
    request: Pick<IAdmissionRequest<TransportServerConnectionHandle>, 'header'>
  ) => boolean) & { readonly refusal: AdmissionFailure };
  /**
   * A relay's `beforeRoute` that lends leg B's session to every requester in a session at the
   * relay, at every destination (spec 14.3, step 1, 14.7): a call in leg A's connection's session,
   * or one presenting a credential `requireCredential` admits. It reads no destination; a
   * `beforeRoute` that checks the destination against the session is the one to write. It refuses a
   * call in none that presented none with its `refusal`, SESSION_REQUIRED.
   */
  shareLegBSession: ((
    request: Pick<IAdmissionRequest<TransportServerConnectionHandle>, 'header' | 'session'>
  ) => boolean) & { readonly refusal: AdmissionFailure };
  /**
   * What `await using` calls: the layers come apart in the reverse of the order they were built in
   * — the router stops listening to the transport, rejecting what still waits for an answer, the
   * sessions stop their timers, then the transport is disposed, or stopped where it has no
   * dispose. A step that fails keeps no other from its end, and the first failure is what it gives.
   * A later dispose settles with the first and gives its outcome.
   */
  [Symbol.asyncDispose](): Promise<void>;
}

/** What a server is built on: its transport, and its sessions when they are not its own. */
export interface IServerLayers<Transport extends IServerTransportLike, Data = unknown> {
  /**
   * Builds the sessions on the clock it is given, the transport's, which they must run on;
   * `createSessionManager` when not given. The server reports what a listener of theirs throws, on
   * its router's `error`. A wrapper keeps that report when it copies the manager by a spread; one
   * that calls the manager method by method loses it, and a manager written by hand handles what its
   * own listeners throw.
   */
  sessions?: ((options: { clock: IClock }) => ISessionManager<Data>) | undefined;
  transport: Transport;
}

/**
 * The layers of a server as `createServer` takes them apart: those it is given, then what builds its
 * router and its services, each on the one under it, which its tests alone give.
 */
export interface IServerLayersInternal<
  Transport extends IServerTransportLike,
  Data = unknown,
> extends IServerLayers<Transport, Data> {
  /**
   * Builds the router on the transport, which the server gives its sessions' tokens and its limits;
   * `createRouterServer` when not given.
   */
  router?:
    | ((transport: Transport, options: IRouterServerOptions) => IRouterServer<Transport>)
    | undefined;
  /**
   * Builds the services on the router, which the server gives the means to close a connection that
   * lets a command go unanswered; `createServiceManager` when not given.
   */
  services?:
    | ((
        router: IRouterServer<Transport>,
        options: IServiceManagerOptions<TransportServerConnectionHandle>
      ) => IServiceManagerServer<TransportServerConnectionHandle>)
    | undefined;
}

export interface IServerOptions {
  /** The clock the server runs on: its transport's, which one given must be. */
  clock?: IClock | undefined;
  /**
   * What its router resolves a request presenting a `JWT` or an `ELSEWHERE` with: a `JWT`'s keys,
   * audience and key set, an `ELSEWHERE`'s verifier. A scheme it is given nothing for is refused,
   * CREDENTIAL_UNSUPPORTED.
   */
  credentials?: ICredentials | undefined;
  /**
   * What its router holds untaken of each connection within one task, past which it pauses that
   * connection's transport (spec 15.12), which it is built with: `INTAKE_DEFAULTS`' where these say
   * nothing, each 1 at least, or the server is a {@link ProgrammerError}.
   */
  intake?: IntakeLimitsOptions | undefined;
  /**
   * How much the router reads, writes and holds, which it is built with: {@link LIMIT_DEFAULTS}'
   * where these say nothing. They must hold together, or the server is a {@link ProgrammerError}.
   */
  limits?: RouterLimitsOptions | undefined;
  /**
   * Milliseconds a connection with no session may stay silent before it is closed — one that never
   * opened a session, or one whose session ended, counted from that end; over HTTP, a listen held
   * is no silence, and the count starts anew at its end. From 1 to {@link LONGEST_TIMER}, rounded to
   * the nearest whole one, or `Infinity` for never, the default; anything else, 0 among them, is a
   * {@link ProgrammerError}.
   */
  connectionInactivityTimeout?: number | undefined;
  /**
   * Whether a connection that lets a command go unanswered past its timeout is closed; a command's
   * own `closeOnTimeout` says otherwise for that command. Not when not given.
   */
  closeOnCommandTimeout?: boolean | undefined;
  /**
   * The registry its router counts its calls and its notifications into, which it is built with:
   * served at `/metrics`, say, beside `/health`. None counts nothing.
   */
  metricsRegistry?: IMetricsRegistry | undefined;
  /**
   * What a paced subscription queues at most, which its router is built with: `PACING_DEFAULTS`'
   * where it says nothing.
   */
  pacing?: PacingLimitsOptions | undefined;
  /**
   * How the router relays a request that names a destination registered in it. Its `beforeRoute`
   * is `requireCredential` when not given: a relay is a door to what is behind it, which a
   * credential it forwards opens for its destination to verify, and leg A's session does not.
   * `shareLegBSession` lends leg B's session to every requester in a session of leg A's, at every
   * destination: a choice to write, as a `beforeRoute` that checks the destination against the
   * requester's session is.
   */
  relay?: IRelayOptions | undefined;
  /**
   * How its sessions are built: what one stored without its timeouts takes, on the server's clock.
   * Given beside a layer `sessions`, which builds them itself, it is a {@link ProgrammerError}.
   */
  sessions?: Omit<ISessionManagerOptions, 'clock'> | undefined;
}

/**
 * What a server over one transport takes beside its transport's options: a server's options, its
 * clock its transport's, and one `sessions` for the two a server has, a layer's and an option's.
 */
export interface IFacadeServerOptions<Data = unknown> extends Omit<
  IServerOptions,
  'clock' | 'sessions'
> {
  /**
   * How its sessions are built: what one stored without its timeouts takes, or a function that
   * builds them on the clock it is given, as {@link IServerLayers} takes one.
   */
  sessions?:
    | NonNullable<IServerLayers<never, Data>['sessions']>
    | NonNullable<IServerOptions['sessions']>
    | undefined;
}

/** What builds a server's sessions, on the clock it is given, or what the server's own are built with. */
export type ServerSessionsGiven<Data = unknown> = NonNullable<
  IFacadeServerOptions<Data>['sessions']
>;

/**
 * The part of a transport server a server uses, besides what its router does — met by this
 * package's. It asks only for connections named by a handle, and to be told when one opens, speaks or
 * closes, and, over HTTP, when a listen is held and when it ends; a transport over a broker meets it
 * once its handles have a shape of their own. It carries its `error` and its `refusal` as each of
 * this package's does, which the server hears nothing of: an application hears them through
 * `server.transport`, whichever transport it built (decision 0023).
 */
export interface IServerTransportLike extends IRouterServerTransportLike {
  close(connectionHandle: TransportServerConnectionHandle): Promise<boolean>;
  /**
   * What it holds, counted: the connections it holds are the ones the other layers may keep anything
   * for. One that counts nothing leaves the server's own for those.
   */
  gauges?(): IGauges<TransportServerConnectionHandle>;
  off(
    event: 'close',
    listener: EmitterListener<
      [wasClean: boolean, connectionHandle: TransportServerConnectionHandle]
    >
  ): unknown;
  off(
    event: 'connection',
    listener: EmitterListener<
      [connection: ITransportServerConnection, connectionHandle: TransportServerConnectionHandle]
    >
  ): unknown;
  off(
    event: 'error',
    listener: EmitterListener<
      [error: Error, connectionHandle: TransportServerConnectionHandle | undefined]
    >
  ): unknown;
  off(
    event: 'listen',
    listener: EmitterListener<[isHeld: boolean, connectionHandle: TransportServerConnectionHandle]>
  ): unknown;
  off(
    event: 'message',
    listener: EmitterListener<
      [message: ITransportMessage, connectionHandle: TransportServerConnectionHandle]
    >
  ): unknown;
  off(event: 'refusal', listener: EmitterListener<[refusal: ITransportServerRefusal]>): unknown;
  on(
    event: 'close',
    listener: EmitterListener<
      [wasClean: boolean, connectionHandle: TransportServerConnectionHandle]
    >
  ): unknown;
  on(
    event: 'connection',
    listener: EmitterListener<
      [connection: ITransportServerConnection, connectionHandle: TransportServerConnectionHandle]
    >
  ): unknown;
  /**
   * What went wrong on a connection, or what a listener of its events threw; no handle, `undefined`,
   * for the transport's own, or a `refusal` listener's.
   */
  on(
    event: 'error',
    listener: EmitterListener<
      [error: Error, connectionHandle: TransportServerConnectionHandle | undefined]
    >
  ): unknown;
  /** A listen held on a connection, `isHeld`, and its end; one that has no listen never says it. */
  on(
    event: 'listen',
    listener: EmitterListener<[isHeld: boolean, connectionHandle: TransportServerConnectionHandle]>
  ): unknown;
  on(
    event: 'message',
    listener: EmitterListener<
      [message: ITransportMessage, connectionHandle: TransportServerConnectionHandle]
    >
  ): unknown;
  /** Each refusal it judges of its own, once written (spec 15.1); a worker's never refuses. */
  on(event: 'refusal', listener: EmitterListener<[refusal: ITransportServerRefusal]>): unknown;
  /**
   * Closes every connection, and stops listening. A server calls it as it is disposed on a
   * transport that has no `Symbol.asyncDispose`. One that has it is disposed and not stopped, so
   * its dispose stops it first. A transport that awaits its server's dispose from its own waits on
   * itself: give that server a transport object with no dispose.
   */
  stop(): Promise<void>;
}
