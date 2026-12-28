// dependencies

import type { IMetricsRegistry } from './debug/metrics-registry';
import type { AccessTokenProvider } from './credentials/authenticating';
import type {
  IRouterClient,
  IRouterClientOptions,
  IRouterClientTransportLike,
  RouterClientConnectionHandle,
} from './router/client-types';
import type {
  DefaultCredential,
  ICredentials,
  IntakeLimitsOptions,
  IServiceManagerClient,
  RouterLimitsOptions,
} from './router/types';

// interfaces

/**
 * What an application talks to a server with: its three layers — the transport, the router on it,
 * the services on the router — and the transport's connection.
 */
export interface IClient<Transport extends IClientTransportLike = IClientTransportLike> {
  readonly router: IRouterClient<Transport>;
  /**
   * A client's services, made on {@link IClient.router}: its requests and notifications, and its
   * command resolvers.
   */
  readonly services: IServiceManagerClient<RouterClientConnectionHandle>;
  readonly transport: Transport;

  /** Connects the transport, with its options, optional where every member of them is. */
  connect(...[options]: Parameters<Transport['connect']>): Promise<void>;
  disconnect(options?: Parameters<Transport['disconnect']>[0]): Promise<void>;
  /** Reconnects the transport; a dispose aborts it, along with the signal given. */
  reconnect(options?: Parameters<Transport['reconnect']>[0]): Promise<void>;
  /**
   * What `await using` calls: a reconnection under way is aborted, so none reopens a connection
   * nothing owns; then the layers come apart in the reverse of the order they were built in. The
   * router stops listening to the transport, rejecting what still waits for an answer. The
   * transport's dispose closes it: over a connection it holds, open or closing, once the router's
   * own dispose ran, behind a call made before it (spec 9.1); otherwise within this call, a connect
   * under way failing (spec 15.15).
   * Each layer is let go of whatever the one before it threw, and it rejects with the first
   * failure, what the transport threw as the router let go of it or what its own dispose failed
   * with. A later one settles with the first and gives its outcome.
   */
  [Symbol.asyncDispose](): Promise<void>;
}

/**
 * The layers of a client as `createClient` takes them apart: the transport it is given, then what
 * builds each layer on the one under it, which its tests alone give.
 */
export interface IClientLayers<Transport extends IClientTransportLike> {
  /**
   * Builds the router on the transport, with the client's limits and the transport's clock, which it
   * must run on; `createRouterClient` when not given.
   */
  router?:
    | ((transport: Transport, options: IRouterClientOptions) => IRouterClient<Transport>)
    | undefined;
  /** Builds the services on the router; `createServiceManager` when not given. */
  services?:
    | ((router: IRouterClient<Transport>) => IServiceManagerClient<RouterClientConnectionHandle>)
    | undefined;
  transport: Transport;
}

export interface IClientOptions {
  /** Gives the access token each of its connections signs in with (spec 13.13). */
  accessToken?: AccessTokenProvider | undefined;
  /**
   * The credential every call presents by default, which its router keeps as its `credential`: a
   * `JWT`, or an `ELSEWHERE` with what its transport carries beside each request; none when not
   * given.
   */
  credential?: DefaultCredential | undefined;
  /**
   * What its router resolves a command presenting a `JWT` or an `ELSEWHERE` with, as a server does.
   */
  credentials?: ICredentials | undefined;
  /**
   * Whether it announces itself to a DevTools hook the page defines (decision 0015): it does unless
   * this is `false`. Announced, it builds nothing for a `debug` event until the hook watches.
   */
  devtools?: boolean | undefined;
  /**
   * What its router holds untaken of what its server sent within one task, past which it pauses
   * its transport (spec 15.12), which it is built with: `INTAKE_DEFAULTS`' where these say nothing,
   * each 1 at least, or the client is a {@link ProgrammerError}.
   */
  intake?: IntakeLimitsOptions | undefined;
  /**
   * How much the router reads, writes and holds, which it is built with: {@link LIMIT_DEFAULTS}'
   * where these say nothing. They must hold together, or the client is a {@link ProgrammerError}.
   */
  limits?: RouterLimitsOptions | undefined;
  /**
   * The registry its router counts its calls and its notifications into, which it is built with;
   * none counts nothing.
   */
  metricsRegistry?: IMetricsRegistry | undefined;
}

/**
 * The part of a transport client a client uses, besides what its router does — met by any of this
 * package's. The options are the transport's own: {@link IClient} reads them back from it.
 */
export interface IClientTransportLike extends IRouterClientTransportLike {
  connect(options: never): Promise<void>;
  disconnect(options?: unknown): Promise<void>;
  /** Whether it closes, waiting on its server: as {@link IClientTransportLike.isOpen}. */
  isClosing(): boolean;
  /**
   * Whether it is open. A client's dispose lets a call made before it go over a connection its
   * transport holds, open or closing, and ends a transport that holds none within its call.
   */
  isOpen(): boolean;
  reconnect(options?: { signal?: AbortSignal | undefined }): Promise<void>;
  /**
   * Ends it for good: a reconnection under way is cancelled, as its signal's abort does; an open
   * connection is closed cleanly, as its disconnect does, then what it holds is let go, a connect
   * under way failing. A connect or a reconnect after it is a {@link ProgrammerError}, its state
   * kept; a later dispose settles with the first (spec 15.15).
   */
  [Symbol.asyncDispose](): Promise<void>;
}
