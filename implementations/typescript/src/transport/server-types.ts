// dependencies

import type { Server } from 'node:http';
import type { IProcedureAddress } from '../router/types';
import type { IClock, PLATFORM } from '../runtime/clock';
import type {
  CLOSE_EVENT,
  CONNECTION_EVENT,
  ERROR_EVENT,
  MESSAGE_EVENT,
  REFUSAL_EVENT,
  TRANSPORTS,
} from './constants';
import type {
  Data,
  EmitterListener,
  IEventIteratorOptions,
  IEventMethods,
  IGauges,
  IReadyStateMethods,
  IMemoryPeerLike,
  IMemoryTransportServerLike,
  ITransportMessage,
  IWorkerMessageEventLike,
  IWorkerPortLike,
} from './types';
import type { IHTTPPolicyOption } from '../screening/http-policy';
import type {
  IBoundStreamLike,
  IClientErrorSocketLike,
  IHeadBoundServerLike,
  ILingeringSocketLike,
} from './server-bounds';
import type { WS_IMPORT } from '../websocket/ws-import';
import type { IClosingPongSocket } from '../websocket/closing-pong';

// interfaces

/** Where a started server listens. */
export interface ITransportServerAddress {
  /**
   * What it bound: the address it was given, `localhost` when both loopbacks took it, and
   * `127.0.0.1` where the IPv6 loopback is absent.
   */
  address: string;
  port: number;
}

/** One connection, as `clients` reports it. */
export interface ITransportServerClient {
  address: string;
  connectionHandle: TransportServerConnectionHandle;
  /**
   * When the connection last delivered a message, in milliseconds since the epoch, as its server's
   * clock reads the wall clock; `undefined` until it has.
   */
  lastActivity: number | undefined;
  port: number;
  type: TRANSPORTS;
}

/**
 * A refusal its transport judged of its own (spec 15.1): a request refused as it arrived, or whose
 * body it refused as it came, marked in `bead-refusal` — never the 404 that ends an exchange or a
 * listen already taken as its connection closes, which `close` tells, nor what HTTP refuses of its
 * own, unmarked. It carries nothing else of the request: neither its target, nor a connection's
 * token, nor a credential, nor any other field; and it names no connection, a refusal being a
 * request's. Each string is visible ASCII, spaces and tabs, as the client wrote it: a listener that
 * logs one quotes it.
 */
export interface ITransportServerRefusal {
  /**
   * The client's address, as `clients` reports one (spec 15.12): over HTTP or WebSocket, the
   * `X-Forwarded-For` entry reached past the proxies its `trustedProxies` names, else the socket's,
   * in its one form; `undefined` for a socket already gone.
   */
  address: string | undefined;
  /**
   * The request's authority as it came, its port included: its absolute-form target's, else its
   * `Host`; `''` for an empty `Host`, `undefined` when it names none.
   */
  authority: string | undefined;
  /** Its `Origin` as it came, its field lines joined by `, `; `undefined` when it sends none. */
  origin: string | undefined;
  /** The client's port, as `clients` reports one: behind a proxy it trusts, the nearest one's. */
  port: number;
  /** The mark it was refused with, its `bead-refusal`: `host-refused`, `busy`… */
  reason: string;
  status: number;
}

/** One connection with its socket, as a transport registers it. */
export interface ITransportServerClientAware<Socket> extends ITransportServerClient {
  socket: Socket;
}

/**
 * What a connection's platform opened it with, as its `connection` event tells it: the transport's
 * own socket, and the request that opened it — over a WebSocket a frozen copy of its upgrade, its
 * headers aside; over HTTP the drawing request; none where nothing opened it but a peer.
 */
export interface ITransportServerConnection<Socket = unknown, Request = unknown> {
  readonly request: Request;
  readonly socket: Socket;
}

/**
 * What names a connection a transport holds (spec 15.1): its type, who it came from, its peer's port
 * when it comes on a socket of its own, and the rank its transport took it at, which none shares.
 */
export interface ITransportServerHandleInfo {
  ip: string;
  ordinal: number;
  port?: number | undefined;
  type: TRANSPORTS;
}

/** What every transport server takes, and each transport extends with its own. */
export interface ITransportServerOptions {
  /**
   * The clock its timers run on, and the layers built on it with it; the platform's when not given.
   */
  clock?: IClock | undefined;
  /**
   * The procedures each of its connections takes (spec 9.11), by their addresses: its router answers
   * a request that names no destination to any other as one to no resolver, `SERVICE_UNKNOWN` or
   * `PROCEDURE_UNKNOWN`, before anything else of it is read. Every procedure when not given, none
   * when empty; an address named twice is one. A service id or a procedure id that is not a whole
   * number from 1 to 65535, service 0 among them, is a {@link ProgrammerError} as the server is built
   * (9.12). It grants no access: each procedure it takes keeps its own admission.
   */
  procedures?: readonly IProcedureAddress[] | undefined;
}

export interface ITransportServerStartOptions {
  /**
   * Where it listens (spec 15.12): `localhost` by default, both loopbacks, `127.0.0.1` and `::1` on
   * one port, a keyword never resolved; or an IP address, bare, as RFC 3986 writes one, which it
   * listens on alone, `0.0.0.0` or `::` for every interface, which a container needs. On
   * `localhost`, `127.0.0.1` binds first, on `port` or one drawn there, then `::1` on that port; a
   * port another socket holds on either fails the start, a drawn one is drawn again, eight times at
   * most; where the IPv6 loopback is absent, it listens on `127.0.0.1` alone and reports it. Any
   * other name — `LOCALHOST`, `localhost.`, a name under `.localhost` among them — a bracketed or
   * zoned address, an IPv4-mapped one or a form outside the grammar, `127.1` or `0` among them, is a
   * {@link ProgrammerError} as the start begins, ending CLOSED. A worker's listens on none.
   */
  address?: string | undefined;
  /** Lets the system pick a free port, which `start` then reports; `port` is ignored. */
  findOpenPort?: boolean | undefined;
  /** The port to listen on; `0` lets the system pick one, as `findOpenPort` does. */
  port?: number | undefined;
  /** Aborting it gives up on starting with a {@link CancelError}, ending CLOSED. */
  signal?: AbortSignal | undefined;
}

/** A transport's server side: its connections, their events, and its own start and stop. */
export interface ITransportServer<
  Socket extends object = object,
  Request = unknown,
> extends IReadyStateMethods {
  /**
   * Where the server listens, or will, as its start reports it: the defaults until the first
   * `start`.
   */
  readonly address: string;
  /** A copy, so a caller may consume it; each entry is what the connection looked like then. */
  readonly clients: ITransportServerClient[];
  /** The clock it runs on, which a layer built on it runs on too. */
  readonly clock: IClock;
  readonly port: number;
  readonly type: TRANSPORTS;

  /**
   * Whether it carries a credential beside an envelope it sends a connection: none of this package's
   * does — an answer, a listen's batch, a WebSocket's message, a worker's — so its router fails a
   * command presenting an `ELSEWHERE` before it goes, and its relay sends none on it (spec 13.4).
   */
  carriesCredential(connectionHandle: TransportServerConnectionHandle): boolean;
  /** Closes one connection. Resolves `false` for an unknown handle, otherwise `true` once it closed. */
  close(connectionHandle: TransportServerConnectionHandle): Promise<boolean>;
  /**
   * Whether a connection is secure (spec 13.4): as its application says what stands in front of
   * the server, when it says, whatever the server listens on; otherwise by what the server listens
   * on, never by what a name resolves to — under TLS, on the loopback, 127.0.0.0/8 or `::1`, or
   * never leaving the machine, as a worker.
   */
  isSecure(connectionHandle: TransportServerConnectionHandle): boolean;
  /**
   * Every `event` from now on, as its arguments, for `for await`; the signal, a `break` or a throw
   * ends it.
   */
  events<K extends TRANSPORT_SERVER_EVENTS>(
    event: K,
    options?: IEventIteratorOptions
  ): AsyncIterableIterator<TransportServerEventMap<Socket, Request>[K], undefined>;
  /** What it holds right now, for diagnosis: its connections, and what its transport keeps of them. */
  gauges(): IGauges<TransportServerConnectionHandle>;
  off<K extends TRANSPORT_SERVER_EVENTS>(
    event: K,
    listener: EmitterListener<TransportServerEventMap<Socket, Request>[K]>
  ): this;
  on<K extends TRANSPORT_SERVER_EVENTS>(
    event: K,
    listener: EmitterListener<TransportServerEventMap<Socket, Request>[K]>
  ): this;
  once<K extends TRANSPORT_SERVER_EVENTS>(
    event: K,
    listener: EmitterListener<TransportServerEventMap<Socket, Request>[K]>
  ): this;
  /**
   * Pauses a connection, its router behind on it (spec 15.12, decision 0046): it emits no more
   * `message` of it, and holds what it already received, in order, until `resume`; while it holds
   * anything, what comes next waits behind it, paused or not. Idempotent, it emits nothing within
   * it; an unknown handle is let be.
   */
  pause(connectionHandle: TransportServerConnectionHandle): void;
  /**
   * Resumes a connection: what it holds it emits, in order, from a later turn of its own, never
   * within this call, asking before each whether it was paused again. Idempotent, it emits nothing
   * within it; an unknown handle is let be.
   */
  resume(connectionHandle: TransportServerConnectionHandle): void;
  /**
   * Hands a message to one connection. A message for a connection that is gone, or not open, is
   * dropped and resolves: the loss shows as that connection's `close`. A text message is refused with
   * a {@link ProgrammerError}, whichever handle it is given for. A socket carries any bytes.
   * Over HTTP, an answer goes to the exchange of its request, and anything else waits for its client
   * to listen; a connection whose client does not listen rejects all but an answer with a
   * {@link GenericError} — bytes that are no envelope with a {@link ProgrammerError}. No server
   * carries a credential: an answer and what a listen brings back carry none, nor does a socket.
   */
  send(
    message: ITransportMessage,
    connectionHandle: TransportServerConnectionHandle
  ): Promise<void>;
  /**
   * Listens. Rejects with a {@link ProgrammerError} unless UNINITIALIZED or CLOSED, or once
   * disposed, its state kept; a {@link CancelError}, or the system's own error — `EADDRINUSE` for a
   * port taken — ending CLOSED. A stop or a dispose that meets it ends it: it rejects with a
   * {@link GenericError}, stopped as it started, once that stop or that dispose settled.
   */
  start(options?: ITransportServerStartOptions): Promise<ITransportServerAddress>;
  /**
   * Closes every connection, each emitting its `close`, then stops listening. Resolves at once when
   * never started or already stopped, and shares a stop in progress. One that comes as it starts
   * ends that start.
   */
  stop(): Promise<void>;
  /**
   * Whether a connection takes a procedure (spec 9.11), which its router asks of each request that
   * names no destination: present only on a server given `procedures`, so a router over one given
   * none never asks.
   */
  takesProcedure?(
    connectionHandle: TransportServerConnectionHandle,
    address: IProcedureAddress
  ): boolean;
  /**
   * What `await using` calls: {@link ITransportServer.stop}, then final, a start after it a
   * {@link ProgrammerError}, its state kept; a later dispose settles with the first (decision
   * 0003).
   */
  [Symbol.asyncDispose](): Promise<void>;
}

/**
 * The server as its implementation reaches it: the public one, its `emit` and its
 * `removeAllListeners`.
 */
export interface ITransportServerInternal<
  Socket extends object = object,
  Request = unknown,
> extends ITransportServer<Socket, Request> {
  emit<K extends TRANSPORT_SERVER_EVENTS>(
    event: K,
    ...params: TransportServerEventMap<Socket, Request>[K]
  ): boolean;
  removeAllListeners(event?: TRANSPORT_SERVER_EVENTS): this;
}

/**
 * What a transport supplies to {@link createTransportServer}. It registers each connection in the
 * `connections` it is handed and removes it before emitting its `close`; the shared half owns the
 * ready state, and hands `close` and `send` a connection it found registered, never a handle.
 */
export interface ITransportServerImplementation<Socket = unknown> {
  /** The clock it runs on; the platform's when none. */
  readonly clock?: IClock | undefined;
  /**
   * Whether it is secure whatever it listens on: under TLS, or never leaving the machine, as a
   * worker; when not, it is so on a loopback address alone.
   */
  readonly isSecure?: boolean | undefined;
  /**
   * What its application says stands in front of it, believed before what it listens on and
   * {@link ITransportServerImplementation.isSecure}: `true` for TLS terminated before it, `false`
   * for a proxy that serves the network in the clear; nothing, when it says nothing.
   */
  readonly secure?: boolean | undefined;
  readonly defaults: TransportServerResolvedStartOptions;
  readonly type: TRANSPORTS;
  /**
   * Refuses, by throwing, a start its owner forbids, before anything else is held and before the
   * state moves: as a stopped broker participant's server's.
   */
  assertStart?(): void;
  close(connection: ITransportServerClientAware<Socket>): Promise<void>;
  /** What the transport keeps of its connections besides the registry, counted; none, when nothing. */
  gauges?(): IGauges<TransportServerConnectionHandle>;
  /**
   * Pauses a connection it holds, as {@link ITransportServer.pause} says: required, so each
   * transport states what it pauses; it takes no lock it holds as it tells a listener.
   */
  pause(connection: ITransportServerClientAware<Socket>): void;
  /** Resumes a connection it holds, as {@link ITransportServer.resume} says. */
  resume(connection: ITransportServerClientAware<Socket>): void;
  send(message: ITransportMessage, connection: ITransportServerClientAware<Socket>): Promise<void>;
  /**
   * Listens. Its `signal` aborts as its caller gives it up or as its server stops; a start that
   * ignores it makes that stop wait for its end. One that awaits its own server's stop or dispose
   * waits on itself.
   */
  start(
    options: TransportServerResolvedStartOptions & { signal?: AbortSignal | undefined }
  ): Promise<ITransportServerAddress>;
  /**
   * Stops listening. Also called once a start that a stop met has ended, whether it bound or
   * failed: it lets go of whatever there is.
   */
  stop(): Promise<void>;
  /**
   * Whether a connection takes a procedure, as {@link ITransportServer.takesProcedure} says: given
   * only by a transport given procedures, the server then answering by it.
   */
  takesProcedure?(
    connectionHandle: TransportServerConnectionHandle,
    address: IProcedureAddress
  ): boolean;
}

/** What {@link createTransportServer} gives its transport beside the server and its registry. */
export interface ITransportServerDefineOptions<Socket = unknown, Request = unknown> {
  /**
   * Whether `event` has a listener now: what a transport builds for its listeners alone, a
   * refusal's record, it builds once this holds.
   */
  readonly isHeard: (event: TransportServerToldEvent) => boolean;
  /**
   * Tells `error` to each of its listeners within a guard (spec 15.1), with the connection it
   * concerns, `undefined` for none: what one throws is dropped, and the listeners after it are
   * told all the same. Returns whether it had any.
   */
  readonly report: (
    error: Error,
    connectionHandle: TransportServerConnectionHandle | undefined
  ) => boolean;
  /**
   * Calls each listener of `event` but `error` within a guard (spec 15.1): what one throws is
   * reported through `error`, with the connection `params` ends with — `undefined` for a
   * refusal, which names none — and the listeners after it are called all the same. Returns
   * whether `event` had any.
   */
  readonly tell: <K extends TransportServerToldEvent>(
    event: K,
    params: TransportServerEventMap<Socket, Request>[K]
  ) => boolean;
}

// types

/**
 * What names a connection its transport holds (spec 15.1), which {@link generateHandle} writes:
 * `type=WS;ip=127.0.0.1;port=50000;ordinal=3`, one on a socket of its own, by its peer's port and
 * the rank its transport took it at; `type=HTTP;ip=127.0.0.1;ordinal=7`, one a transport draws, or a
 * worker takes, by its rank alone. A transport gives none twice, so no two connections it holds
 * share one, two sockets from one address and port among them; `type=BROKER;participant=peer;ordinal=2`,
 * one over a broker, by its peer participant's id (spec 15.18). Its form is this implementation's,
 * written for a reader of a trace: an application compares a handle whole. A handle is never a
 * secret: it names a connection in reports and events, and no token enters it.
 */
export type TransportServerConnectionHandle =
  | `type=${TRANSPORTS};ip=${string};ordinal=${number}`
  | `type=${TRANSPORTS};ip=${string};port=${number};ordinal=${number}`
  | `type=${TRANSPORTS};participant=${string};ordinal=${number}`;

/** The connections by handle: what a transport registers each one in and removes it from. */
export type TransportServerConnections<Socket> = Map<
  TransportServerConnectionHandle,
  ITransportServerClientAware<Socket>
>;

/** The start options with every default applied. */
export type TransportServerResolvedStartOptions = Readonly<{
  address: string;
  findOpenPort: boolean;
  port: number;
}>;

/** Event name → the arguments its listeners receive. */
export type TransportServerEventMap<Socket = unknown, Request = unknown> = {
  /** `wasClean` is whether the connection closed normally (1000). */
  close: [wasClean: boolean, connectionHandle: TransportServerConnectionHandle];
  /** What its platform opened the connection with, then its handle, once it is registered. */
  connection: [
    connection: ITransportServerConnection<Socket, Request>,
    connectionHandle: TransportServerConnectionHandle,
  ];
  /**
   * What went wrong on a connection, or what a listener of its other events threw, which changes
   * nothing the server does; when it ends the connection, its `close` follows. No handle,
   * `undefined`, is the server's own error, or what a `refusal` listener threw, which no connection
   * was told with.
   * What a listener of it throws is dropped, the listeners after it told all the same (spec 15.1).
   */
  error: [error: Error, connectionHandle: TransportServerConnectionHandle | undefined];
  /**
   * A listen held on the connection, `isHeld`, once its refusals passed, and its end, while the
   * connection stands: over HTTP alone, whose listen is no silence (spec 13.7). A transport that has
   * no listen never emits it.
   */
  listen: [isHeld: boolean, connectionHandle: TransportServerConnectionHandle];
  /** An envelope, and the credential carried beside it: over HTTP alone, with a request. */
  message: [message: ITransportMessage, connectionHandle: TransportServerConnectionHandle];
  /**
   * Each refusal the transport judged of its own, once written: what to add to `hosts` or
   * `origins`, or who is refused. A worker's never refuses.
   */
  refusal: [refusal: ITransportServerRefusal];
};

/** The events a server emits, named by the table that types them. */
export type TRANSPORT_SERVER_EVENTS = keyof TransportServerEventMap;

/** The events a server tells its listeners of within a guard: every one but `error`. */
export type TransportServerToldEvent = Exclude<TRANSPORT_SERVER_EVENTS, ERROR_EVENT>;

export type TransportServerOnCloseCallback = EmitterListener<TransportServerEventMap[CLOSE_EVENT]>;
export type TransportServerOnConnectionCallback<
  Socket = unknown,
  Request = unknown,
> = EmitterListener<TransportServerEventMap<Socket, Request>[CONNECTION_EVENT]>;
export type TransportServerOnErrorCallback = EmitterListener<TransportServerEventMap[ERROR_EVENT]>;
export type TransportServerOnMessageCallback = EmitterListener<
  TransportServerEventMap[MESSAGE_EVENT]
>;
export type TransportServerOnRefusalCallback = EmitterListener<
  TransportServerEventMap[REFUSAL_EVENT]
>;

// ── WebSocket ─────────────────────────────────────────────────────────────────

// interfaces

/** The part of a connection's socket this transport touches — met by `ws`'s. */
export interface IServerSocketLike {
  binaryType: string;
  /** The bytes handed to it that its socket has not taken yet: what waits for it. */
  readonly bufferedAmount?: number | undefined;
  readonly readyState: number;
  close(code?: number, reason?: string): void;
  on(event: 'close', listener: (code: number) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'message', listener: (data: unknown, isBinary: boolean) => void): unknown;
  /** A ping or pong read, and the data it carries (RFC 6455 §5.5.2 and §5.5.3). */
  on(event: 'ping' | 'pong', listener: (data: Uint8Array) => void): unknown;
  once(event: 'close', listener: () => void): unknown;
  /** Stops reading its socket; what it parsed of the read under way it still emits. */
  pause?(): void;
  /** Sends a ping carrying `data`, ahead of what it was not handed yet. */
  ping(data: Uint8Array): void;
  /** Reads its socket again. */
  resume?(): void;
  /**
   * Sends `data`, behind what it was handed before, calling `callback` once it is written out, as
   * `ws` does: what wakes the transport's queue, while it holds a `bufferedAmount`.
   */
  send(data: Data, callback?: (error?: Error) => void): void;
  terminate(): void;
}

/**
 * The part of the request that opened a connection this transport reads — met by Node's: its
 * fields, as `headers` gives them and each line as it came, its method, its version, and its
 * socket's address.
 */
export interface IIncomingMessageLike {
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly httpVersion: string;
  readonly method?: string | undefined;
  /** Its fields as they came, each name before its value: what counts a field given twice. */
  readonly rawHeaders: readonly string[];
  readonly socket: IClosingPongSocket & {
    readonly remoteAddress?: string | undefined;
    readonly remotePort?: number | undefined;
    /** What its socket holds unwritten, which a close frame written at once is among. */
    readonly writableLength?: number | undefined;
    /** Ends its writing, once what it holds is written: a TCP FIN. */
    end?(): unknown;
    /**
     * The listeners of its reads, its WebSocket's own alone once upgraded, which the transport's
     * frame meter takes the place of (spec 15.3, 15.12).
     */
    listeners?(event: 'data'): unknown[];
    /**
     * Each read of its socket once upgraded, what its heartbeat counts as read (spec 15.3); one
     * without it counts each message and pong its WebSocket emits.
     */
    on?(event: 'data', listener: (chunk: Uint8Array) => void): unknown;
    removeListener?(event: 'data', listener: (chunk: Uint8Array) => void): unknown;
    /** Reads its socket again, a socket that failed reading on to its peer's end. */
    resume?(): unknown;
  };
  /** Its target, which names its authority when it is in absolute-form. */
  readonly url?: string | undefined;
}

/** The socket of a request the transport answers itself, raw: a `CONNECT`'s, or an upgrade's. */
export interface IUpgradeSocketLike {
  destroy(): unknown;
  end(data: string): unknown;
  on(event: 'error', listener: () => void): unknown;
  once(event: 'finish', listener: () => void): unknown;
}

/** The part of a WebSocket server this transport touches — met by `ws`'s `WebSocketServer`. */
export interface IWebSocketServerLike {
  address(): { address: string; port: number } | string | null;
  close(callback?: (error?: Error) => void): void;
  on(
    event: 'connection',
    listener: (socket: IServerSocketLike, request: IIncomingMessageLike) => void
  ): unknown;
  /** Its HTTP server's error, which `ws` forwards. */
  on(event: 'error', listener: (error: Error) => void): unknown;
  /** Its HTTP server's `listening`, which `ws` forwards. */
  on(event: 'listening', listener: () => void): unknown;
  /** An upgrade `ws` cannot read, which it leaves to the listener to answer. */
  on(
    event: 'wsClientError',
    // oxlint-disable-next-line bead/options-last -- ws's own, a `wsClientError` listener's
    listener: (error: Error, socket: IUpgradeSocketLike, request: IIncomingMessageLike) => void
  ): unknown;
}

export interface IWebSocketServerConstructor {
  /**
   * `server` is the transport's own HTTP server, which `ws` upgrades on and leaves open when it
   * closes; `closeTimeout`, the transport's, which `ws` waits on a close within, its own 1009's
   * among them, from ws 8.22; `handleProtocols`, the transport's, which selects no subprotocol
   * (spec 15.2); `maxFragments` and `maxPayload`, the transport's `maximumMessageFrames` and
   * `maximumMessageBytes`, which its frame meter judges first where it reads the connection's
   * socket.
   */
  new (options: {
    closeTimeout?: number | undefined;
    handleProtocols: () => false;
    maxFragments?: number | undefined;
    maxPayload?: number | undefined;
    server: Server;
  }): IWebSocketServerLike;
}

export interface IWebSocketTransportServerOptions extends ITransportServerOptions {
  /**
   * The clock its own bounds of its platform run on, its heartbeat, its close handshake's bound,
   * its pace and its linger, and its `clock` when none is given: the platform's, which only a test
   * replaces.
   *
   * @internal
   */
  readonly [PLATFORM]?: IClock | undefined;
  /**
   * What imports `ws`, which only a test replaces.
   *
   * @internal
   */
  readonly [WS_IMPORT]?: (() => Promise<unknown>) | undefined;
  /** Defaults to {@link TRANSPORT_WEBSOCKET_BINARYTYPE}, for every connection. */
  binaryType?: 'arraybuffer' | 'blob' | 'nodebuffer' | undefined;
  /**
   * Milliseconds a message may come before `minimumBodyBytesPerSecond` holds it, from its first
   * byte, on the server's clock: from 1 to 2³¹ − 1, rounded to the nearest whole one; 0 and
   * `Infinity` are refused. A message past it is cast off before one within it when a charge would
   * pass `messageBytesBudget`. Defaults to {@link BODY_GRACE_PERIOD}.
   */
  bodyGracePeriod?: number | undefined;
  /**
   * Milliseconds a connection's close may last from the moment it begins, whichever end begins it.
   * The heartbeat ends there, and what still waits for the peer as they pass is lost with the
   * connection. It bounds `close`, `stop` and each close a failure sends, its 1009 among them, on its
   * platform's clock whatever `clock` is, and is given to `ws` as its own. From 1 to 2³¹ − 1, rounded
   * to the nearest whole one, or `Infinity` to wait without end, which the timer `ws` arms on every
   * close holds to 2³¹ − 1; any other, 0 among them, is a {@link ProgrammerError}. Without end, a peer
   * that answers nothing, or one gone behind a proxy, keeps its connection's place and a `stop`
   * waiting. Defaults to {@link CLOSE_TIMEOUT}.
   */
  closeTimeout?: number | undefined;
  /**
   * Milliseconds a request's head may take to come whole, judged each second by Node's own parser,
   * which answers it 408 past them, unmarked, its connection closed (spec 15.12): from 1 to
   * 2³¹ − 1, rounded to the nearest whole one; 0 and `Infinity` are refused. A socket before its
   * upgrade with no answer under way is closed past them too. Defaults to {@link HEADERS_TIMEOUT}.
   */
  headersTimeout?: number | undefined;
  /**
   * Milliseconds a connection is silent before it is pinged, and a ping waits for its echo, rounded
   * to the nearest whole one, from 1 to 2³¹ − 1, and `Infinity` for none; 0 is refused: a
   * connection whose echo has not come within it is dropped, and its `close` says it was not clean
   * (spec 15.3). Defaults to {@link HEARTBEAT}. The wait for the echo starts again at each read of a
   * message: a peer that sends nothing while it takes longer than two heartbeats to read one message
   * is dropped, since the ping waits behind it. A heartbeat keeps nothing of a session alive: it
   * tells a live connection from a dead one, and the session's own timers still count what the peer
   * sends.
   */
  heartbeat?: number | undefined;
  /**
   * The hosts a request at the server's address may name besides those every server takes —
   * `localhost`, a name under `.localhost`, an IP literal — by its authority: its absolute-form
   * target's, else its `Host` (spec 15.12). Any other, an empty one and none are refused 403,
   * whatever the request, before anything else of it is read, which a page that rebinds its name to
   * this server's address cannot pass: a server a browser, a proxy that keeps `Host`, or a service
   * reaches by a name names it here. Each entry is a host without its port, compared by the
   * request's host on any port, ASCII case-insensitively, an IDN host in punycode. `[]`, or none, is
   * those every server takes alone; `['*']` takes every host and makes none of their origins its
   * own, so a page that rebinds its name passes this check and is refused by `origins`'. An entry
   * with a port, an empty one, one that is no host, or `*` beside another is a
   * {@link ProgrammerError} as the server is built. A refusal is told on the wire, to a client
   * over `ws`, and by the server's `refusal`; a page's WebSocket reads nothing of it but its close.
   * A `Host` missing, repeated or no host is answered 400 before it, as HTTP answers it (RFC 9112
   * §3.2).
   */
  hosts?: readonly string[] | undefined;
  /**
   * The largest message a connection may send, in bytes, the spec's `maximumMessageBytes`: the
   * head of a frame whose announced length takes its message past it, a continuation's among them,
   * fails its connection with 1009 without waiting for its payload, reported on `error` naming the
   * bound, its close unclean whatever the peer answers (spec 15.3). `ws` is given it as its
   * `maxPayload`. A whole number from 64 to 1,073,741,823, spec 12.2's smallest and largest
   * envelopes; any other is a {@link ProgrammerError}. Defaults to {@link MAXIMUM_MESSAGE_BYTES},
   * the default envelope's limit: a router whose `maximumEnvelopeBytes` is raised needs it raised
   * alike, as `createWebSocketServer` does.
   */
  maximumMessageBytes?: number | undefined;
  /**
   * The frames of one message, the first and an empty one among them, control frames aside: the
   * head of the frame past them fails its connection with 1008, reported on `error` naming it, its
   * close unclean (spec 15.3). A whole number above 0, never without end; `ws` is given it as its
   * `maxFragments`. Defaults to {@link MAXIMUM_MESSAGE_FRAMES}.
   */
  maximumMessageFrames?: number | undefined;
  /**
   * The connections the server holds at once, across every address it listens on; past them, an
   * upgrade is refused 503 `busy` before its 101, with `Retry-After` (spec 15.2, step 8). An upgrade
   * takes its place as it is judged, after its origin, and holds it until its socket closes. A whole
   * number above 0. Defaults to {@link MAXIMUM_CONNECTIONS}.
   */
  maximumConnections?: number | undefined;
  /**
   * The connections one client address holds at once, read as `trustedProxies` and
   * `unnamedProxies` read it; past them, its upgrade is refused 503 `busy`. Behind a proxy it
   * neither names nor counts, every client is the proxy's address, and the connections past this
   * number are refused. A whole number above 0. Defaults to {@link MAXIMUM_CONNECTIONS_PER_ADDRESS}.
   */
  maximumConnectionsPerAddress?: number | undefined;
  /**
   * The bytes that may wait for one connection's socket — handed to it and not yet taken: an
   * envelope that would take them past it drops the connection, reported on `error` naming it, its
   * close unclean (spec 15.12). A whole number above 0. Defaults to {@link MAXIMUM_UNSENT_BYTES};
   * `createWebSocketServer` derives it from its router's limits.
   */
  maximumUnsentBytes?: number | undefined;
  /**
   * The bytes the server holds of messages partway, across its connections (spec 15.12): each
   * payload byte of a message, from its first frame's head to its last frame's end, the control
   * frames' between its frames among it, is charged as it is read, and each head, a control frame's
   * included, once it is whole, its bytes and 128 more, never what it announces; a message's charge
   * is released once it is whole, or once its connection fails. A charge decides byte by byte: the
   * byte that would pass it casts off the connection whose message holds the most, its own sum
   * counting that byte, then, among equal sums, the one whose message began first, its own only
   * when it comes first, until the charge fits: each fails with 1013, reported on `error` naming it,
   * its close unclean. What a server holds of a message may
   * pass its charge, up to twice it, a buffer growing by doubling. It holds where `ws`'s
   * `WebSocketServer` hands the transport the raw socket of each upgrade, as Node's own upgrade
   * does. A whole number above 0. Defaults to {@link MESSAGE_BYTES_BUDGET}; its gauge is
   * `messageBytes`.
   */
  messageBytesBudget?: number | undefined;
  /**
   * The slowest, in bytes of payload a second, a message may come once `bodyGracePeriod` passed,
   * on the server's clock: a message that brought _R_ bytes and none more by its first byte plus
   * the longer of the grace and _R_ at this rate fails its connection with 1008, reported on `error`
   * naming it, its close unclean; heads, masks and control frames count for nothing, and the time
   * its router holds the connection paused does not count (spec 15.12). A whole number above 0.
   * Defaults to {@link MINIMUM_BODY_BYTES_PER_SECOND}.
   */
  minimumBodyBytesPerSecond?: number | undefined;
  /**
   * The slowest, in bytes a second, a connection's socket may take what waits for it, once
   * `sendGracePeriod` passed, as Kestrel holds a response to its `MinResponseDataRate`: each
   * envelope handed moves the connection's deadline by the time its bytes take at it, and one whose
   * socket holds something past its deadline, judged each second on its platform's clock, is
   * dropped, reported on `error` naming it, its close unclean (spec 15.12). A whole number; 0 holds
   * none. Defaults to {@link MINIMUM_SEND_BYTES_PER_SECOND}.
   */
  minimumSendBytesPerSecond?: number | undefined;
  /**
   * The origins an upgrade that sends an `Origin` may come from, besides the server's own —
   * `http://` or `https://` followed by its authority, in any ASCII case, when its host is one the
   * server takes by name, never by `*` — each compared exactly, checked on the upgrade, after its
   * version and its form; any other is refused 403, since no same-origin policy guards an upgrade.
   * One with no `Origin` comes from anywhere. A WebSocket answers no CORS, which no browser asks of
   * an upgrade. None, when not given. Each entry is an origin as a browser serializes it (RFC 6454
   * §6.2): `*`, which no origin is, `null`, which every page with no origin of its own sends, and
   * any other are a {@link ProgrammerError} as the server is built.
   */
  origins?: readonly string[] | undefined;
  /**
   * What stands in front of it, which it cannot tell (spec 13.4): `true` for TLS terminated before
   * it, which makes each connection secure; `false` for a proxy that serves the network in the
   * clear, which leaves each in the clear, a loopback listener among them. When not given, a
   * connection is secure as the server listens on a loopback address alone.
   */
  secure?: boolean | undefined;
  /**
   * The least milliseconds an envelope handed to a connection's socket is given to be taken, before
   * `minimumSendBytesPerSecond` holds it: from 1 to 2³¹ − 1, rounded to the nearest whole one; 0 and
   * `Infinity` are refused. Defaults to {@link SEND_GRACE_PERIOD}.
   */
  sendGracePeriod?: number | undefined;
  /**
   * The proxies whose `X-Forwarded-For` the transport believes, on an upgrade (spec 15.12): each an
   * IP address in the form a server listens on, or a network, that address, `/` and its prefix's
   * length (RFC 4632 §3.1, RFC 4291 §2.3), from 1, its bits past the prefix zero. While the address
   * reached is one they hold, the field's next entry from the right is the client's, when it is an
   * address — bare, or as RFC 7239 §6 writes a node, its port dropped — held in one form,
   * IPv4-mapped as IPv4 and IPv6 as RFC 5952 writes it: the address a connection's handle and
   * `clients` name, its bound per address counts, and a refusal tells; its port stays the
   * socket's; `unnamedProxies` counts those it cannot name. A proxy neither listed nor counted is a
   * client as any other: every client behind it is named and counted by the proxy's address, past
   * whose `maximumConnectionsPerAddress` an upgrade is refused. None, when not given, the loopback
   * among them. A name, and a network of prefix 0, which would trust what every
   * client writes, are a {@link ProgrammerError} as the server is built, as is any other entry.
   * `Forwarded` is never read.
   */
  trustedProxies?: readonly string[] | undefined;
  /**
   * How many proxies on every path to it `trustedProxies` does not name (spec 15.12): one for each
   * proxy whose addresses its platform does not publish — a PaaS router, a serverless platform's
   * front end — where a proxy whose addresses are published is named, never counted: Google Cloud's
   * global load balancer by its ranges and its forwarding rule's address, Cloudflare by its ranges,
   * an AWS ALB by its VPC's network. The walk spends one on each address the list does not hold,
   * none on one it holds, and stops where neither remains. It counts the proxies the list does not
   * name alone, unlike a count of every hop — Envoy's `xff_num_trusted_hops`, Express's
   * `trust proxy` n — so a proxy both named and counted hands the client an entry it wrote. A count is
   * believed as told: a request that reaches the server by a path with fewer such proxies, straight
   * to its socket among them, is read by entries its client wrote; a server so reachable names its
   * proxies instead. A whole number from 0 to 8, 0 when not given; any other, `Infinity` among it,
   * is a {@link ProgrammerError} as the server is built.
   */
  unnamedProxies?: number | undefined;
  /**
   * The class that takes its upgrades: `ws`'s `WebSocketServer` by default, imported as the server
   * first starts, once its address is judged and before it binds. With no `ws` to be found, that
   * start is a {@link ProgrammerError}.
   */
  WebSocketServer?: IWebSocketServerConstructor | undefined;
}

// types

/**
 * Its `connection` event shows the upgrade that opened a connection as the HTTP transport's shows a
 * connect, headers aside: a frozen {@link IDrawingRequest}, never the platform's request, which
 * holds the credential the connection carries.
 */
export type WebSocketTransportServer = ITransportServer<IServerSocketLike, IDrawingRequest>;

// ── HTTP ──────────────────────────────────────────────────────────────────────

// interfaces

/**
 * A connection the HTTP transport drew, as its events and `clients` show it: the order it was drawn
 * in, and nothing more. What the transport keeps of it — its token, its exchanges — stays inside.
 */
export interface IDrawnConnection {
  readonly ordinal: number;
}

/**
 * The request that drew a connection — an HTTP connect, a WebSocket upgrade — as the `connection`
 * event shows it: nothing of its headers, its credential among them.
 */
export interface IDrawingRequest {
  readonly method: string | undefined;
  readonly remoteAddress: string;
  readonly remotePort: number | undefined;
  readonly url: string | undefined;
}

/** The part of a request this transport reads — met by Node's, and by HTTP/2's compatibility one. */
export interface IHTTPRequestLike {
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  /** `1.0`, `1.1` or `2.0`: an HTTP/1.1 request names its host, which an HTTP/1.0 one may not. */
  readonly httpVersion: string;
  readonly httpVersionMajor: number;
  /** Whether its body came whole; Node's has it, and HTTP/2's compatibility one. */
  readonly complete?: boolean | undefined;
  readonly method?: string | undefined;
  /**
   * Its fields as they came, each name before its value: what counts an `Authorization`, a `Host`
   * or a `Content-Type` given twice, which `headers` keeps once, and what an `Origin`, a
   * `Content-Encoding` or another field spec 15.12 joins is read from.
   */
  readonly rawHeaders: readonly string[];
  /** Whether any of its body was read; Node's has it, and HTTP/2's compatibility one. */
  readonly readableDidRead?: boolean | undefined;
  /** Whether its body was read to its end; Node's has it, and HTTP/2's compatibility one. */
  readonly readableEnded?: boolean | undefined;
  /** Its socket's peer; over HTTP/1, Node's socket, which an answer written early closes in stages. */
  readonly socket: Partial<ILingeringSocketLike> & {
    /** Whether it is gone; Node's has it. */
    readonly destroyed?: boolean | undefined;
    readonly remoteAddress?: string | undefined;
    readonly remotePort?: number | undefined;
    /** Whether its write side ended, its connection closing; Node's has it. */
    readonly writableEnded?: boolean | undefined;
  };
  readonly url?: string | undefined;
  destroy(): unknown;
  on(event: 'close' | 'end', listener: () => void): unknown;
  on(event: 'data', listener: (chunk: Uint8Array) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

/** The part of a response this transport writes — met by Node's, and by HTTP/2's compatibility one. */
export interface IHTTPResponseLike {
  readonly headersSent: boolean;
  readonly writableFinished: boolean;
  /** The bytes written that its socket has not taken yet; Node's has it. */
  readonly writableLength?: number | undefined;
  destroy(): unknown;
  end(): unknown;
  // oxlint-disable-next-line typescript/unified-signatures -- two, as HTTP/2's response has them: one optional parameter would meet neither its `end(callback)` nor its `end(data)`
  end(data: Uint8Array): unknown;
  /** Sends the head now; HTTP/2's has it, though its type says nothing of it. */
  flushHeaders?(): void;
  on(event: 'close' | 'finish', listener: () => void): unknown;
  /** Node's over HTTP/1: `socket` once it holds its socket, the answers before it ended. */
  once?(event: 'socket', listener: () => void): unknown;
  /**
   * Its socket; over HTTP/1, Node's is `null` while an answer before it on that socket is under
   * way, and stays so behind one that closes its connection.
   */
  readonly socket?: object | null | undefined;
  /** HTTP/2's stream, which a malformed request or an answer cut partway closes with its error code. */
  readonly stream?: { close(code?: number): void } | undefined;
  /** Sets a field the head carries, which `writeHead` merges with its own. */
  setHeader(name: string, value: string): unknown;
  /** The request it answers, its method among it; Node's has it. */
  readonly req?: { readonly method?: string | undefined } | undefined;
  /** Node's over HTTP/1: whether its connection is to be kept once it ends, as its request asks. */
  readonly shouldKeepAlive?: boolean | undefined;
  /** Node's over HTTP/1: whether it frames a body of no length in chunks, which HTTP/1.0 has not. */
  readonly useChunkedEncodingByDefault?: boolean | undefined;
  write(chunk: Uint8Array): unknown;
  /** Sends 100 once the request head admits its body (RFC 9110 §10.1.1). */
  writeContinue?(): void;
  writeHead(statusCode: number, headers?: Record<string, string>): unknown;
}

/**
 * The part of an HTTP/2 session this transport touches: its streams, which its idle bound counts,
 * its close, and the end of it.
 */
export interface IHTTPSessionLike {
  close(): unknown;
  destroy(): unknown;
  on(event: 'stream', listener: (stream: IBoundStreamLike) => void): unknown;
  once(event: 'close', listener: () => void): unknown;
}

/**
 * The part of an HTTP server this transport touches — met by `node:http`'s, `node:https`'s and
 * `node:http2`'s.
 */
export interface IHTTPServerLike extends IHeadBoundServerLike {
  address(): { address: string; port: number } | string | null;
  close(callback?: (error?: Error) => void): unknown;
  /** Ends the keep-alive sockets too, without which a stop waits on them; HTTP/1's since Node 18.2. */
  closeAllConnections?(): void;
  // oxlint-disable-next-line bead/options-last -- Node's own, `listen(port, host, callback)`
  listen(port: number, host: string, callback?: () => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  /** HTTP/1's: each refusal of its parser's, which a listener answers in Node's place. */
  on(
    event: 'clientError',
    listener: (error: Error, socket: IClientErrorSocketLike) => void
  ): unknown;
  /** HTTP/2's: each session, which a stop closes, since it outlives the server's close. */
  on(event: 'session', listener: (session: IHTTPSessionLike) => void): unknown;
}

/**
 * An HTTP transport server's options: its members one by one, or a policy of them (spec 15.12),
 * which `httpPolicyOf` builds and a gateway takes too, its members given once, there or here.
 */
export interface IHTTPTransportServerOptions extends ITransportServerOptions, IHTTPPolicyOption {
  /**
   * The clock its own bounds of its platform run on, its pace and its linger, and its `clock` when
   * none is given: the platform's, which only a test replaces.
   *
   * @internal
   */
  readonly [PLATFORM]?: IClock | undefined;
  /**
   * The bytes of body the exchanges under way may hold together, counted as they come; past them,
   * an exchange is refused 503. Defaults to {@link BODY_BYTES_BUDGET}.
   */
  bodyBytesBudget?: number | undefined;
  /**
   * Milliseconds a body may come before `minimumBodyBytesPerSecond` holds it, from its head: from 1
   * to 2³¹ − 1, rounded to the nearest whole one; 0 and `Infinity` are refused. Defaults to
   * {@link BODY_GRACE_PERIOD}.
   */
  bodyGracePeriod?: number | undefined;
  /**
   * Builds a server on the transport's listener: `node:http`'s `createServer` by default,
   * `(listener) => createServer({ key, cert }, listener)` from `node:https`, or
   * `createSecureServer({ allowHTTP1: true, … }, listener)` from `node:http2`. The transport sets
   * its `headersTimeout` and its `keepAliveTimeout` to its own, its `keepAliveTimeoutBuffer` past
   * both, its `requestTimeout` to 0 and its `connectionsCheckingInterval` to a second before it
   * listens, where the server has them, as `node:http`'s, `node:https`'s and the secure one of
   * `node:http2` do; it times each kept socket, each HTTP/2 session and each TLS handshake itself.
   * A server given another `keepAliveTimeout` than the transport's fails the start with a
   * {@link ProgrammerError}: give the transport's option. Node's default, 5,000, cannot be told from
   * one given, nor any value of a `node:http2` server's on Node 24.9, which shows none. It is
   * called once per address the transport binds, told it as `address`: on `localhost`, twice,
   * `127.0.0.1` then `::1`, so every server it builds is to be configured alike — a certificate
   * rotated by `setSecureContext`, an SNI context added, a timeout, a `tlsClientError` listener —
   * since one kept alone serves one loopback. A port drawn again listens again on the servers it
   * built, never calling it again. A server that listens to `checkContinue` or `checkExpectation`
   * itself answers `Expect` itself, the transport leaving it each event; otherwise the transport
   * takes both, and hands each request to `listener` once. An application that mounts a gateway on
   * its own server calls `routeExpectations` from `./http-gateway` for the same behavior. A request
   * listener hands on the response
   * it is given, the same object: the 100 owed is kept against it. A request the listener keeps for
   * a route of the application's own is handed on with its `Expect` as it came. A `100-continue`
   * alone gets its 100 as the route first reads the body, once, whether the read or the route's own
   * `response.writeContinue()` writes it. A route that set its head before that read has its head
   * sent then, and no 100; none comes once its answer ended.
   */
  createServer?:
    | ((listener: HTTPRequestListener, options: { address: string }) => IHTTPServerLike)
    | undefined;
  /**
   * Milliseconds a request handed on waits for its answer before its exchange counts as lost, which
   * closes its connection: from 1 to 2³¹ − 1, rounded to the nearest whole one, or `Infinity` for
   * ever; 0 is refused. Defaults to {@link EXCHANGE_TIMEOUT}.
   */
  exchangeTimeout?: number | undefined;
  /**
   * The hosts a request may name besides those every server takes — `localhost`, a name under
   * `.localhost`, an IP literal — by its authority: its absolute-form target's, else over HTTP/2 its
   * `:authority`, else its `Host` (spec 15.12). Any other, an empty one and none are refused 403
   * before anything else is read, which a page that rebinds its name to this server's address
   * cannot pass: a server a browser, a proxy that keeps `Host`, or a service reaches by a name names
   * it here. Over HTTP/2 an empty authority and none are reset first. Each entry is a host without
   * its port, compared by the request's host on any port, ASCII case-insensitively, an IDN host in
   * punycode. `[]`, or none, is those every server takes alone; `['*']` takes every host and makes
   * none of their origins its own, so a page that rebinds its name passes this check and is refused by `origins`'. An entry with a port, an empty one, one
   * that is no host, or `*` beside another is a {@link ProgrammerError} as the server is built. A refusal is told on the wire, to an HTTP client, and by the server's
   * `refusal`. An HTTP/1.1 request without a `Host`, with two, or with an authority that is no host is answered
   * 400 before it, unmarked, as HTTP answers it (RFC 9112 §3.2); over HTTP/2, its stream is reset,
   * as is that of a request with neither `:authority` nor `Host`, under `*` too (RFC 9113 §8.3.1).
   */
  hosts?: readonly string[] | undefined;
  /**
   * Milliseconds a request's head may take to come whole, judged each second by the server's own
   * parser, which answers it 408 past them, unmarked, its connection closed (spec 15.12): from 1 to
   * 2³¹ − 1, rounded to the nearest whole one; 0 and `Infinity` are refused. A TLS handshake, and a
   * socket that sends no head from its open, are closed past them too. Defaults to
   * {@link HEADERS_TIMEOUT}.
   */
  headersTimeout?: number | undefined;
  /**
   * Milliseconds a socket is kept past its last answer before the first byte of its next head, and
   * an HTTP/2 session with no answer under way before a head whole, then closed without another
   * response, within 2 seconds (spec 15.12): from 1 to 2³¹ − 1, rounded to the nearest whole one; 0
   * and `Infinity` are refused. Behind a proxy or a load balancer, longer than it keeps an idle
   * socket, or a request may cross the close; under 5 s, it may cross one of a Bead client's, which
   * keeps an idle socket 4 s, or 2 s less than what the server's `Keep-Alive` field hints on the
   * TypeScript side. Defaults to `headersTimeout`, given or not.
   */
  keepAliveTimeout?: number | undefined;
  /**
   * Milliseconds a connection may go with no exchange under way before it is closed: from 1 to
   * 2³¹ − 1, rounded to the nearest whole one, or `Infinity` for never; 0 is refused. It tells a
   * client alive from one gone, as a WebSocket's heartbeat does: a listen held is an exchange under
   * way, so a client that listens again as each listen ends — or pauses less than this — stays. A
   * session's own timers still count what the client says. Defaults to {@link INACTIVITY_TIMEOUT}.
   */
  inactivityTimeout?: number | undefined;
  /** The largest body, in bytes: an envelope's limit. Defaults to {@link MAXIMUM_BODY_BYTES}. */
  maximumBodyBytes?: number | undefined;
  /**
   * The connections drawn at once; past them, a connect is refused 503. Defaults to
   * {@link MAXIMUM_CONNECTIONS}.
   */
  maximumConnections?: number | undefined;
  /**
   * The connections one address holds at once; past them, its connect is refused 503. Defaults to
   * {@link MAXIMUM_CONNECTIONS_PER_ADDRESS}.
   */
  maximumConnectionsPerAddress?: number | undefined;
  /**
   * The bytes one connection's outbox holds — what the server sent of its own and no listen
   * acknowledged yet; past them, the connection is dropped, its client behind, reported on `error`
   * naming `maximumOutboxBytes` and its value, its close unclean (spec 15.9). Defaults to
   * {@link MAXIMUM_OUTBOX_BYTES}.
   */
  maximumOutboxBytes?: number | undefined;
  /**
   * Milliseconds a listen waits at most for something to bring back, whatever `wait` it asks: from 1
   * to 2³¹ − 1, rounded to the nearest whole one; 0 and `Infinity` are refused. An intermediary's
   * own timeout must be longer. Defaults to {@link MAXIMUM_WAIT}.
   */
  maximumWait?: number | undefined;
  /**
   * The requests one connection has waiting for their answer at once; past them, one more is refused
   * 429, and a cancel, which takes no place, never is. Defaults to {@link MAXIMUM_WAITING_EXCHANGES}.
   */
  maximumWaitingExchanges?: number | undefined;
  /**
   * The slowest, in bytes a second, a body may come once `bodyGracePeriod` passed, on the server's
   * clock: a body that brought _R_ bytes and none more by its head's reading plus the longer of the
   * grace and _R_ at this rate is refused 408 `too-slow`, its connection closed in stages, its Bead
   * connection kept (spec 15.12). A whole number above 0. Defaults to
   * {@link MINIMUM_BODY_BYTES_PER_SECOND}.
   */
  minimumBodyBytesPerSecond?: number | undefined;
  /**
   * The slowest, in bytes a second, a socket may take an answer, or a listen's batch, once
   * `sendGracePeriod` passed, as Kestrel holds a response to its `MinResponseDataRate`, judged each
   * second on its platform's clock: an answer or a batch past its deadline is lost, its connection
   * dropped at both ends and reported on `error` naming it and `sendGracePeriod` with their values
   * (spec 15.7, 15.12). A whole number; 0 holds none. Defaults to
   * {@link MINIMUM_SEND_BYTES_PER_SECOND}.
   */
  minimumSendBytesPerSecond?: number | undefined;
  /**
   * The origins an exchange that sends an `Origin` may come from, besides the server's own —
   * `http://` or `https://` followed by its authority, in any ASCII case, when its host is one the
   * server takes by name, never by `*` — each compared exactly; any other is refused 403. One with
   * no `Origin` comes from anywhere. It serves a proxy that rewrites the host, a page under
   * `hosts: ['*']`, and a page of another origin, to which the server answers CORS (spec 15.12): its
   * preflight 204, and on every answer once its origin is judged `Access-Control-Allow-Origin` and
   * every field exposed, never `Access-Control-Allow-Credentials`. None, when not given. Each entry
   * is an origin as a browser serializes it (RFC 6454 §6.2): `*`, which no origin is, `null`, which
   * every page with no origin of its own sends — a sandboxed frame of any site among them — and any
   * other are a {@link ProgrammerError} as the server is built.
   */
  origins?: readonly string[] | undefined;
  /**
   * The path the server answers on, written as spec 15.40 writes it: the URL Standard's `pathname`
   * setter, held to RFC 3986, an escape as given; {@link PATHNAME} by default. A request at any
   * other path is 404, compared octet for octet, and a `pathname` whose written path holds `%00` is
   * a {@link ProgrammerError} as the server is built.
   */
  pathname?: string | undefined;
  /**
   * What stands in front of it, which it cannot tell (spec 13.4): `true` for TLS terminated before
   * it, which makes each connection secure; `false` for a proxy that serves the network in the
   * clear, which leaves each in the clear, a loopback listener or a server of its own under TLS
   * among them. When not given, a connection is secure as the server is under TLS or listens on a
   * loopback address.
   */
  secure?: boolean | undefined;
  /**
   * The least milliseconds an answer, or a listen's batch, is given to be taken by its socket, before
   * `minimumSendBytesPerSecond` holds it: from 1 to 2³¹ − 1, rounded to the nearest whole one; 0 and
   * `Infinity` are refused. Defaults to {@link SEND_GRACE_PERIOD}.
   */
  sendGracePeriod?: number | undefined;
  /**
   * The proxies whose `X-Forwarded-For` the transport believes (spec 15.12): each an IP address in
   * the form a server listens on, or a network, that address, `/` and its prefix's length (RFC 4632
   * §3.1, RFC 4291 §2.3), from 1, its bits past the prefix zero. While the address reached is one
   * they hold, the field's next entry from the right is the client's, when it is an address — bare,
   * or as RFC 7239 §6 writes a node, its port dropped — held in one form, IPv4-mapped as IPv4 and
   * IPv6 as RFC 5952 writes it; `unnamedProxies` counts those it cannot name. A proxy neither
   * listed nor counted is a client as any other, every client behind it
   * its address: a told `busy` naming it, or a `largestAddressConnections` near its ceiling, is a
   * proxy to list. None, when not given, the loopback among them. A name, and a network of prefix 0,
   * which would trust what every client writes, are a {@link ProgrammerError} as the server is
   * built, as is any other entry. `Forwarded` is never read.
   */
  trustedProxies?: readonly string[] | undefined;
  /**
   * How many proxies on every path to it `trustedProxies` does not name (spec 15.12): one for each
   * proxy whose addresses its platform does not publish — a PaaS router, a serverless platform's
   * front end — where a proxy whose addresses are published is named, never counted: Google Cloud's
   * global load balancer by its ranges and its forwarding rule's address, Cloudflare by its ranges,
   * an AWS ALB by its VPC's network. The walk spends one on each address the list does not hold,
   * none on one it holds, and stops where neither remains. It counts the proxies the list does not
   * name alone, unlike a count of every hop — Envoy's `xff_num_trusted_hops`, Express's
   * `trust proxy` n — so a proxy both named and counted hands the client an entry it wrote. A count is
   * believed as told: a request that reaches the server by a path with fewer such proxies, straight
   * to its socket among them, is read by entries its client wrote; a server so reachable names its
   * proxies instead. A whole number from 0 to 8, 0 when not given; any other, `Infinity` among it,
   * is a {@link ProgrammerError} as the server is built.
   */
  unnamedProxies?: number | undefined;
}

// types

/** What the transport hands the server it builds: every exchange, on every path. */
export type HTTPRequestListener = (request: IHTTPRequestLike, response: IHTTPResponseLike) => void;

export type HTTPTransportServer = ITransportServer<IDrawnConnection, IDrawingRequest> & {
  /**
   * Whether a connection carries both ways — what the server sends of its own as well as its
   * answers: one whose client said at connect that it listens, for the connection's life.
   */
  isTwoWay(connectionHandle: TransportServerConnectionHandle): boolean;
};

// ── Broker ────────────────────────────────────────────────────────────────────

// interfaces

/** A broker server transport's options (spec 15.18, 15.23): the names it serves, and its bounds. */
export interface IBrokerTransportServerOptions {
  /**
   * Milliseconds a half-open connection waits for its client's first parcel naming both halves,
   * before it is forgotten, telling nothing, on its participant's clock: from 1 to 2³¹ − 1, rounded
   * to the nearest whole one; 0 and `Infinity` are refused. Defaults to {@link ACCEPT_TIMEOUT}.
   */
  acceptTimeout?: number | undefined;
  /**
   * Whether it serves each name in a group, its broker handing each OPEN to one member, which a name
   * served by several participants needs (spec 15.18): it lets its names go while it holds
   * `maximumConnections` open connections, never counting a half-open one, and takes them again
   * once it holds fewer. Its adapter must offer groups.
   */
  isInGroup?: boolean | undefined;
  /**
   * The connections it holds at once, half-open ones among them; past them, an OPEN takes the place
   * of the oldest half-open connection, or is refused 503 `busy` where none is half-open (spec
   * 15.18). A whole number above 0. Defaults to {@link MAXIMUM_CONNECTIONS}.
   */
  maximumConnections?: number | undefined;
  /**
   * The connections of one participant's id it holds at once, half-open ones among them; past
   * them, its OPEN takes the place of that id's oldest half-open connection, or is refused 503
   * `busy` where that id holds none (spec 15.18). A whole number above 0. Defaults to
   * {@link MAXIMUM_CONNECTIONS_PER_ADDRESS}.
   */
  maximumConnectionsPerAddress?: number | undefined;
  /**
   * What may wait on one connection for its broker, handed to its adapter and not yet taken; a parcel
   * past it loses the connection, 4000, reported naming it (spec 15.23). A whole number above 0.
   * Defaults to {@link MAXIMUM_UNSENT_BYTES}.
   */
  maximumUnsentBytes?: number | undefined;
  /**
   * The names it serves, each a token given once, as a host name stands for the servers behind it
   * (spec 15.16).
   */
  names: readonly string[];
  /**
   * The procedures each of its connections takes (spec 9.11), as a server transport's `procedures`
   * says, on every name it serves that {@link IBrokerTransportServerOptions.proceduresByName} gives
   * none: every procedure when not given, none when empty.
   */
  procedures?: readonly IProcedureAddress[] | undefined;
  /**
   * The procedures a connection takes by the name its OPEN reached (spec 9.11, 15.18), in place of
   * `procedures` on that name. A name it does not serve is a {@link ProgrammerError} as the server is
   * built, as is an address out of 16.2's ranges in any list (9.12).
   */
  proceduresByName?: Readonly<Record<string, readonly IProcedureAddress[]>> | undefined;
  /**
   * What its application says of its own leg (spec 13.4): `false` leaves each connection in the
   * clear; when not given, one is secure while its own leg and its peer's are.
   */
  secure?: boolean | undefined;
}

// types

/**
 * A server's transport over a broker participant. A connection's socket is an object that stands for
 * it, and no request opened it.
 */
export type BrokerTransportServer = ITransportServer<object, undefined>;

// ── Joined ────────────────────────────────────────────────────────────────────

// interfaces

/**
 * What a join asks of each transport server it joins — met by each of this package's: the type its
 * handles open with, its connections' flags, sends and closes, its events, its gauges and its stop.
 */
export interface IJoinableTransportServer {
  /** The clock it runs on, which every transport joined shares. */
  readonly clock: IClock;
  /** What each handle it draws opens with, `type=…;`, which no other transport joined shares. */
  readonly type: string;
  carriesCredential?(connectionHandle: TransportServerConnectionHandle): boolean;
  close(connectionHandle: TransportServerConnectionHandle): Promise<boolean>;
  gauges?(): IGauges<TransportServerConnectionHandle>;
  isSecure?(connectionHandle: TransportServerConnectionHandle): boolean;
  isTwoWay?(connectionHandle: TransportServerConnectionHandle): boolean;
  off<K extends TRANSPORT_SERVER_EVENTS>(
    event: K,
    listener: EmitterListener<TransportServerEventMap[K]>
  ): unknown;
  on<K extends TRANSPORT_SERVER_EVENTS>(
    event: K,
    listener: EmitterListener<TransportServerEventMap[K]>
  ): unknown;
  pause(connectionHandle: TransportServerConnectionHandle): void;
  resume(connectionHandle: TransportServerConnectionHandle): void;
  send(
    message: ITransportMessage,
    connectionHandle: TransportServerConnectionHandle
  ): Promise<void>;
  stop(): Promise<void>;
  takesProcedure?(
    connectionHandle: TransportServerConnectionHandle,
    address: IProcedureAddress
  ): boolean;
}

/**
 * One transport server over several (spec 15.14), which a server is built on as on any: each
 * connection is the transport's that drew its handle, which its flags, its sends and its closes go
 * to; each transport's events are its own, told on; its stop and its gauges reach each.
 */
export interface IJoinedTransportServer<
  Transports extends readonly IJoinableTransportServer[] = readonly IJoinableTransportServer[],
> extends IEventMethods<TransportServerEventMap, IJoinedTransportServer<Transports>> {
  /** The clock every transport joined runs on: its first's. */
  readonly clock: IClock;
  /** The transports it joins, in the order it was given them: what an application starts. */
  readonly transports: Transports;

  /** As the transport that drew the handle says; `false` for a handle none of them drew. */
  carriesCredential(connectionHandle: TransportServerConnectionHandle): boolean;
  /** Closes one connection through its transport; `false` for a handle none of them drew. */
  close(connectionHandle: TransportServerConnectionHandle): Promise<boolean>;
  /**
   * What every transport holds, summed: each count and each ceiling of one name added, their
   * connections and their anomalies together; a transport that counts nothing, its connections as
   * its events told them.
   */
  gauges(): IGauges<TransportServerConnectionHandle>;
  /** As the transport that drew the handle says; `false` for a handle none of them drew. */
  isSecure(connectionHandle: TransportServerConnectionHandle): boolean;
  /** As the transport that drew the handle says, two-way without it; `false` for one none drew. */
  isTwoWay(connectionHandle: TransportServerConnectionHandle): boolean;
  /** Pauses one connection through its transport (spec 15.12); a handle none drew is let be. */
  pause(connectionHandle: TransportServerConnectionHandle): void;
  /** Resumes one connection through its transport; a handle none drew is let be. */
  resume(connectionHandle: TransportServerConnectionHandle): void;
  /** Hands a message to one connection through its transport; dropped for a handle none drew. */
  send(
    message: ITransportMessage,
    connectionHandle: TransportServerConnectionHandle
  ): Promise<void>;
  /**
   * Whether a connection takes a procedure (spec 9.11), as the transport that drew the handle says,
   * every procedure without it; `false` for a handle none of them drew. Present only when one of its
   * transports has it, so a router over a join none of whose transports names procedures never asks.
   */
  takesProcedure?(
    connectionHandle: TransportServerConnectionHandle,
    address: IProcedureAddress
  ): boolean;
  /**
   * Stops every transport it joins, and settles once each has: rejected with the first that
   * rejected, in their order, once the others settled.
   */
  stop(): Promise<void>;
  /**
   * What `await using` calls: disposes every transport it joins, each final, or stops one that
   * cannot be disposed, and settles as {@link IJoinedTransportServer.stop} does; a later dispose
   * settles with the first (decision 0003). A transport whose own dispose awaits its join's waits
   * on itself.
   */
  [Symbol.asyncDispose](): Promise<void>;
}

// ── Memory ────────────────────────────────────────────────────────────────────

// types

/**
 * An in-memory transport server's options: the clock it runs on, and the procedures it takes;
 * nothing to bound.
 */
export type IMemoryTransportServerOptions = ITransportServerOptions;

/**
 * A server of the in-memory transport: each connection's socket is its client's end, the address
 * and port it gave; what a client connects to by {@link IMemoryTransportServerLike.accept}.
 */
export type MemoryTransportServer = ITransportServer<IMemoryPeerLike, undefined> &
  IMemoryTransportServerLike;

// ── Worker ────────────────────────────────────────────────────────────────────

// interfaces

/** Where a worker hears its page: its global scope — `self` — or any port to it. */
export interface IWorkerScopeLike {
  addEventListener(type: 'message', listener: (event: IWorkerMessageEventLike) => void): void;
  removeEventListener(type: 'message', listener: (event: IWorkerMessageEventLike) => void): void;
}

export interface IWorkerTransportServerOptions extends ITransportServerOptions {
  /** Where connects come: a worker's `self`, or a port a test holds. */
  scope: IWorkerScopeLike;
}

// types

export type WorkerTransportServer = ITransportServer<IWorkerPortLike, undefined>;
