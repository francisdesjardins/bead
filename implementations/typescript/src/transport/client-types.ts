// dependencies

import type { IClock, PLATFORM } from '../runtime/clock';
import type { CLOSE_EVENT, ERROR_EVENT, MESSAGE_EVENT } from './constants';
import type {
  ClientAddress,
  Data,
  EmitterListener,
  IEventIteratorOptions,
  IMemoryEndLike,
  IMemoryTransportServerLike,
  IReadyStateMethods,
  ITlsOptions,
  ITransportMessage,
  IWorkerPortLike,
} from './types';
import type { dispose } from './client-symbols';
import type { IClosingPongSocket } from '../websocket/closing-pong';

// interfaces

/** What every connect takes: when to give up on it. */
export interface ITransportClientConnectOptions {
  /**
   * Aborting it gives up on the connection with a {@link CancelError}; one already aborted does so
   * before the transport is reached.
   */
  signal?: AbortSignal | undefined;
  /**
   * Milliseconds before `connect` rejects with a {@link TimeoutError}: from 1 to 2³¹ − 1, rounded to
   * the nearest whole one, or `Infinity`, which never times out. Any other, 0 among them, rejects
   * with a {@link ProgrammerError}.
   */
  timeout?: number | undefined;
}

/**
 * What a connect over the network takes besides: where it goes, its host and its port named, as on
 * every side; a connect that leaves either out is refused with a {@link ProgrammerError}, the state
 * untouched.
 */
export interface ITransportClientAddressOptions extends ITransportClientConnectOptions {
  /** The host to reach. */
  host: string;
  /** The port to reach it on, a whole number from 1 to 65,535. */
  port: number;
}

export interface ITransportClientDisconnectOptions {
  /** Reported as `wasClean` on the `close` event. */
  isClean?: boolean | undefined;
  /** Drops the socket at once instead of waiting for its close handshake. */
  isQuick?: boolean | undefined;
}

/** What every transport client takes, and each transport extends with its own. */
export interface ITransportClientOptions {
  /**
   * The clock its connects, its waits and its reconnection run on, and the layers built on it with
   * it; the platform's when not given.
   */
  clock?: IClock | undefined;
}

/**
 * How a transport client's `reconnect` connects again, and a broker participant's link once lost
 * (spec 15.21).
 */
export interface ITransportClientReconnectOptions {
  /**
   * Milliseconds to wait after a failed attempt before the next one, or a function of the previous
   * wait and the number of the attempt that failed; 1,000 by default. The first attempt goes at
   * once; one of 0 arms no timer, one from 1 to 2³¹ − 1 is rounded to the nearest whole one, which
   * `tap` hears, and any other — `Infinity` among them — is a {@link ProgrammerError}: a number's
   * where it is given (spec 1.4), a function's answer at the attempt it follows, before `tap`
   * hears it. A delay of 0 waits a later task of the platform, which fake timers on the globals
   * hold, as they hold its timers.
   */
  delay?: TransportClientReconnectDelay | undefined;
  /**
   * Attempts before giving up with a {@link ReconnectError}; there is always at least one. Its
   * owner's default when left out: 5 for a transport client's `reconnect`, without end for a broker
   * participant's link.
   */
  maximumAttempts?: number | undefined;
  /**
   * Aborting it stops the attempts with a {@link CancelError}: it is read before each attempt and
   * during each wait. A transport client's attempt under way is handed it, and a connection it
   * opened is closed, if the client still holds it open; a broker participant's attempt under way
   * is not cut short.
   */
  signal?: AbortSignal | undefined;
  /**
   * Told the wait and the number of the attempt that failed, before waiting; 0 for a broker
   * participant's wait behind a link lost too soon.
   */
  tap?: TransportClientReconnectTapCallback | undefined;
}

/** A transport's client side: one connection, its state, its events and its reconnection. */
export interface ITransportClient<
  Socket extends object = object,
  ConnectOptions extends ITransportClientConnectOptions = ITransportClientAddressOptions,
> extends IReadyStateMethods {
  /** The clock it runs on, which a layer built on it runs on too. */
  readonly clock: IClock;
  /**
   * Whether it is secure, judged by what it was given, never by what a name resolves to (spec 13.4):
   * the URL of its current or last connect under TLS, `wss` or `https`, or to a loopback host; a
   * worker, which never leaves the machine. Not before its first connect.
   */
  readonly isSecure: boolean;
  /** The current or last connection, possibly closed; `null` before the first and once dropped. */
  socket: Socket | null;

  /**
   * Whether it carries `credential` beside an envelope it sends (spec 15.1): over HTTP, any field
   * value, in each `POST`'s `Authorization`; over a WebSocket, the bytes its open connection's
   * upgrade carried alone, compared in constant time, and none while it is not open; over a worker,
   * none. A call presenting `ELSEWHERE` with a credential it does not carry fails before it
   * goes, DESTINATION_UNREACHABLE (spec 13.4).
   */
  carries(credential: string): boolean;
  /**
   * Opens the connection. Refused with a {@link ProgrammerError} for a timeout `timeout` does not
   * take, or an option its transport does not, which leaves the state, and the target a
   * reconnection replays, as they were; with a {@link ProgrammerError} unless UNINITIALIZED or
   * CLOSED; and with a {@link CancelError}, nothing changed, when its signal is aborted already.
   * Then it rejects with a {@link ConnectError} when it cannot open or is disposed meanwhile, a
   * {@link TimeoutError}, or a {@link CancelError}, by the first of these to come, or with a
   * {@link ProgrammerError} when its clock arms no timer for its timeout. Its options are optional
   * where every member of them is, as a worker's are, and required where one is, as where an
   * address or a server is.
   */
  connect(...[options]: ConnectParameters<ConnectOptions>): Promise<void>;
  /**
   * Closes the connection and emits `close`. Rejects with a {@link ReadyStateError} unless OPEN. What
   * fails as it closes, the socket's close or over HTTP the `DELETE` of a `fetch` given, is told on
   * `error`, then the close, unclean; it resolves all the same.
   */
  disconnect(options?: ITransportClientDisconnectOptions): Promise<void>;
  /**
   * Every `event` from now on, as its arguments, for `for await`; the signal, a `break` or a throw
   * ends it.
   */
  events<K extends TRANSPORT_CLIENT_EVENTS>(
    event: K,
    options?: IEventIteratorOptions
  ): AsyncIterableIterator<TransportClientEventMap[K], undefined>;
  off<K extends TRANSPORT_CLIENT_EVENTS>(
    event: K,
    listener: EmitterListener<TransportClientEventMap[K]>
  ): this;
  on<K extends TRANSPORT_CLIENT_EVENTS>(
    event: K,
    listener: EmitterListener<TransportClientEventMap[K]>
  ): this;
  once<K extends TRANSPORT_CLIENT_EVENTS>(
    event: K,
    listener: EmitterListener<TransportClientEventMap[K]>
  ): this;
  /**
   * Pauses it whole, its router behind (spec 15.12, decision 0046): it emits no more `message`, and
   * holds what it already received, in order, until `resume`; while it holds anything, what comes
   * next waits behind it, paused or not. What it holds of a connection goes with that connection; a
   * pause outlasts it, until a resume. Idempotent, it emits nothing within it.
   */
  pause(): void;
  /**
   * Connects again with the options of the last accepted `connect`, replacing an open socket
   * without a `close`; it is RECONNECTING as `reconnect` is emitted. Attempts that run out end
   * CLOSED without a `close`; a cancel once an attempt opened closes the connection that attempt
   * opened, if the client still holds it open, which emits one; a misuse, a fixed `delay` out of
   * bounds among them, or an already aborted signal leaves the state as it was, no `reconnect`
   * emitted. Rejects with a {@link ProgrammerError}, a {@link ReconnectError} or a
   * {@link CancelError}, `the reconnection was cancelled`, its signal's reason its `cause`, or its
   * client's dispose's, a {@link DisconnectError}; an error thrown by `tap` passes through, and so
   * does a {@link ProgrammerError} an attempt rejects with, which the next would meet again.
   */
  reconnect(options?: ITransportClientReconnectOptions): Promise<void>;
  /**
   * Resumes it: what it holds it emits, in order, from a later turn of its own, never within this
   * call, asking before each whether it was paused again. Idempotent, it emits nothing within it.
   */
  resume(): void;
  /**
   * Resolves once the message is on its way, not once it is delivered: over a socket, once the
   * socket has accepted it; over HTTP, on the head of its exchange's answer — the server had it —
   * or on its exchange lost, which closes the connection. Rejects, nothing sent, with a
   * {@link ReadyStateError} before its open, uninitialized or connecting, and with a
   * {@link DisconnectError} once its state is a close's, closing, closed or reconnecting (debugging
   * 9.7); with a {@link ProgrammerError} for a text message, its connection kept; over HTTP with a
   * {@link GenericError} on a refusal the server marked, nothing tried; the socket's own error
   * passes through. Its credential goes over HTTP in the `Authorization` of its `POST`, over a
   * WebSocket in its upgrade's, which its connect is given; a worker carries none.
   */
  send(message: ITransportMessage): Promise<void>;
  /**
   * What `await using` calls: ends it for good. A reconnection under way is cancelled, as its
   * signal's abort does. An open client disconnects, and a connecting one is dropped. It ends closed
   * once it settles, whatever its state before it, one never connected among them. A disconnect it
   * finds still waiting on its server it cuts short, telling that close once, as the disconnect
   * asked, before it settles. A connect or a reconnect after it is a {@link ProgrammerError}, `the
   * transport client is disposed`, its state kept; a later dispose settles with the first (spec
   * 15.15).
   */
  [Symbol.asyncDispose](): Promise<void>;
}

/**
 * The client as its implementation reaches it: the public one, its `emit`, its `removeAllListeners`,
 * and the drop that only the implementation and {@link createTransportClient} use. An application
 * closes with `disconnect`, cancels a connect with its `signal`, or lets `await using` do either.
 */
export interface ITransportClientInternal<
  Socket extends object = object,
  ConnectOptions extends ITransportClientConnectOptions = ITransportClientAddressOptions,
> extends ITransportClient<Socket, ConnectOptions> {
  emit<K extends TRANSPORT_CLIENT_EVENTS>(event: K, ...params: TransportClientEventMap[K]): boolean;
  removeAllListeners(event?: TRANSPORT_CLIENT_EVENTS): this;
  /**
   * The drop: the socket let go without a handshake and without a `close`, a connect in flight
   * rejecting, a disconnect in flight resolving, its close handed to `dropped`. It is not final: a
   * reconnection replaces a connection by it, and a connect may follow it.
   */
  [dispose](): void;
}

/**
 * What a transport supplies to {@link createTransportClient}. It sets OPEN on every successful
 * connect, and moves its client through CONNECTING, CLOSING and CLOSED, emitting `close`, except
 * while `client.isReconnecting()`, when the shared half owns those; its `[dispose]` never touches the
 * state. Its `[dispose]` tells nothing: a disconnect it drops while that disconnect waits on its
 * server it hands to `dropped`, whose close the client's dispose tells.
 */
export interface ITransportClientImplementation<
  ConnectOptions extends ITransportClientConnectOptions,
> {
  /**
   * Refuses, by throwing, what a connect is given that it cannot take, before the state moves and
   * before the target a reconnection replays is kept: as a timeout refused is.
   */
  assertConnect?(options: ConnectOptions): void;
  /** Whether it carries `credential` beside an envelope it sends; none, without it. */
  carries?(credential: string): boolean;
  /** The clock it runs on, which the shared half waits on too; the platform's when none. */
  readonly clock?: IClock | undefined;
  /** Whether it is secure, as its last connect was given; not, without it. */
  readonly isSecure?: boolean | undefined;
  /**
   * A signal of its owner's end, read as a reconnection is called: one under way ends as it aborts,
   * cancelled, its reason the `cause`; one called once it aborted is told, then ends so before any
   * attempt.
   */
  readonly lifetime?: AbortSignal | undefined;
  connect(options: ConnectOptions): Promise<void>;
  disconnect(options?: ITransportClientDisconnectOptions): Promise<void>;
  /**
   * Pauses it, as {@link ITransportClient.pause} says: required, so each transport states what it
   * pauses.
   */
  pause(): void;
  /** Resumes it, as {@link ITransportClient.resume} says. */
  resume(): void;
  send(message: ITransportMessage): Promise<void>;
  [dispose](): void;
}

/** What {@link createTransportClient} gives its transport beside the client. */
export interface ITransportClientDefineOptions {
  /**
   * What a `[dispose]` calls for a disconnect it drops while that disconnect waits on its server,
   * before it settles it: the close that disconnect asked. The client's dispose tells it once its
   * drop returns; a drop by itself tells nothing.
   */
  readonly dropped: (wasClean: boolean, wasQuick: boolean) => void;
  /**
   * Tells `error` to each of its listeners within a guard (spec 15.1): what one throws is dropped,
   * and the listeners after it are told all the same. Returns whether it had any.
   */
  readonly report: (error: Error) => boolean;
  /**
   * Calls each listener of a `message` or a `close` within a guard (spec 15.1): what one throws is
   * reported through `error`, and the listeners after it are called all the same. Returns whether
   * `event` had any.
   */
  readonly tell: <K extends TransportClientToldEvent>(
    event: K,
    params: TransportClientEventMap[K]
  ) => boolean;
}

// types

/**
 * What a connect takes: its options, optional where every member of them is and required where one
 * is (decision 0047).
 */
export type ConnectParameters<ConnectOptions extends ITransportClientConnectOptions> =
  // an object of no member is options of which every member is optional
  Record<never, never> extends ConnectOptions
    ? [options?: ConnectOptions]
    : [options: ConnectOptions];

/** Event name → the arguments its listeners receive. */
export type TransportClientEventMap = {
  /**
   * `wasClean` is what `disconnect` was told, and false when the peer or the network closed;
   * `wasQuick` is what `disconnect` was told: true when it dropped the socket without a handshake.
   */
  close: [wasClean: boolean, wasQuick: boolean];
  /**
   * What a listener of its `message`, its `close` or its `reconnect` threw, which changes nothing the
   * client does; and, once open, what the client closes its connection for of its own — a protocol
   * error, a message or an envelope past its bound, a batch that does not read — once, as the
   * connection ends, before its `close` (spec 15.1). A connect that fails rejects; a server or a
   * network that ends the connection shows as `close` alone. What a listener of it throws is
   * dropped, the listeners after it told all the same.
   */
  error: [error: Error];
  /**
   * An envelope, and the credential carried beside it, which no client is ever given: an answer and
   * what a listen brings back carry none. Not emitted while the client is closing.
   */
  message: [message: ITransportMessage];
  /**
   * A reconnection starts: what was sent on the connection it replaces will not be answered there. An
   * open connection it replaces emits no `close`, so this is the one sign of it.
   */
  reconnect: [];
};

/** The events a client emits, named by the table that types them. */
export type TRANSPORT_CLIENT_EVENTS = keyof TransportClientEventMap;

/** The events its transport tells a client's listeners of within a guard. */
export type TransportClientToldEvent = CLOSE_EVENT | MESSAGE_EVENT;

export type TransportClientOnCloseCallback = EmitterListener<TransportClientEventMap[CLOSE_EVENT]>;
export type TransportClientOnErrorCallback = EmitterListener<TransportClientEventMap[ERROR_EVENT]>;
export type TransportClientOnMessageCallback = EmitterListener<
  TransportClientEventMap[MESSAGE_EVENT]
>;

/**
 * What a connection's credential comes from: the credential itself, or a function that hands it at
 * each attempt, its `signal` aborted once the attempt ends.
 */
export type CredentialSource =
  | string
  | ((options: { signal: AbortSignal }) => string | Promise<string>);

/** A reconnection's wait, in milliseconds, or a function of the previous one and the attempt. */
export type TransportClientReconnectDelay = number | TransportClientReconnectDelayResolver;
export type TransportClientReconnectDelayResolver = (
  previousDelay: number | undefined,
  attempt: number
) => number;
export type TransportClientReconnectTapCallback = (nextDelay: number, attempt: number) => void;

// ── WebSocket ─────────────────────────────────────────────────────────────────

// interfaces

export interface ICloseEventLike {
  code: number;
  reason: string;
}

export interface IMessageEventLike {
  /** `unknown` because `ws` types it with the `Buffer[]` of `'fragments'`, which `binaryType` excludes. */
  data: unknown;
}

/** The raw socket under a WebSocket, as `ws` shows it with its upgrade's response. */
export interface IRawSocketLike extends IClosingPongSocket {
  /** Each read of it, what a heartbeat counts as read (spec 15.3). */
  on?(event: 'data', listener: (chunk: Uint8Array) => void): unknown;
}

/** The response to an upgrade, as `ws` hands it over: Node's. */
export interface IUpgradeResponseLike {
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  /** The socket it came on, which the WebSocket keeps once upgraded. */
  readonly socket?: IRawSocketLike | undefined;
  readonly statusCode?: number | undefined;
  /** Reads its body to its end, unread, so its socket is free to go. */
  resume?(): unknown;
}

/** The part of a WebSocket this transport touches — met by the global `WebSocket` and by `ws`. */
export interface IWebSocketLike {
  binaryType: string;
  /** The bytes handed to it that its socket has not taken yet. */
  readonly bufferedAmount?: number | undefined;
  /**
   * The subprotocol its upgrade took, empty for none, once open (WHATWG WebSockets §2.2): the
   * global `WebSocket` and `ws` carry it; an injected socket without it is not judged by it.
   */
  readonly protocol?: string;
  readonly readyState: number;
  onclose: Handler<ICloseEventLike> | null;
  onerror: Handler<unknown> | null;
  onmessage: Handler<IMessageEventLike> | null;
  onopen: Handler<unknown> | null;
  close(code?: number, reason?: string): void;
  /**
   * `ws`'s alone: a pong read and the data it carries (RFC 6455 §5.5.3); a browser's socket cannot
   * ping, and answers its server's pings by itself.
   */
  on?(event: 'pong' | 'ping', listener: (data: Uint8Array) => void): unknown;
  /** As `on`: an upgrade answered 101, its response and the socket it came on. */
  on?(event: 'upgrade', listener: (response: IUpgradeResponseLike) => void): unknown;
  /**
   * As `on`: an upgrade answered by any status but 101, its response readable (RFC 6455 §4.1),
   * which a browser's socket never shows.
   */
  on?(
    event: 'unexpected-response',
    listener: (request: unknown, response: IUpgradeResponseLike) => void
  ): unknown;
  /**
   * `ws`'s alone: stops reading its socket, what it parsed of the read under way still emitted; a
   * browser's socket has none.
   */
  pause?(): void;
  /** As `on`: a ping carrying `data`, ahead of what it was not handed yet. */
  ping?(data: Uint8Array): void;
  /** As `pause`: reads its socket again. */
  resume?(): void;
  /**
   * Sends `data`; `ws`'s calls `callback` once it is written out, what wakes the transport's queue
   * while it holds a `bufferedAmount`.
   */
  send(data: Data, callback?: (error?: Error) => void): void;
  /** As `on`: drops the socket without a close handshake. */
  terminate?(): void;
}

/** `CONNECTING` and `OPEN` are read from the injected constructor, so `ws` and the global agree. */
export interface IWebSocketConstructor {
  /**
   * `options` is `ws`'s alone, its `headers` written on the upgrade, its `closeTimeout` what it
   * waits on a close within, its own 1009's among them, from ws 8.22; `maxFragments` the frames of
   * one message it takes; `perMessageDeflate: false`
   * offers no compression; `ca`, `cert` and `key` its client's TLS, which Node's TLS takes. The
   * global `WebSocket` takes two parameters, and still meets it.
   */
  new (
    url: string,
    protocols?: string | string[],
    options?: {
      ca?: string;
      cert?: string;
      closeTimeout?: number;
      headers?: Record<string, string>;
      key?: string;
      maxFragments?: number;
      maxPayload?: number;
      perMessageDeflate?: false;
    }
  ): IWebSocketLike;
  readonly CONNECTING: number;
  readonly OPEN: number;
}

export interface IWebSocketTransportClientConnectOptions extends ITransportClientAddressOptions {
  /**
   * The credential its upgrade carries, in its `Authorization`, as given (spec 15.2): what a call
   * presenting `ELSEWHERE` over it stands for at its server, resolved per request. A string is
   * written again by a reconnection; a function is asked at each attempt, the first connect's and
   * every reconnection's, before its upgrade goes, where a credential past its end is renewed, as
   * SignalR's `accessTokenFactory` is. Refused with a {@link ProgrammerError}, the state untouched:
   * when it is neither a function nor a field value, anything but visible ASCII, spaces and tabs,
   * or a space or a tab first or last (RFC 9110 §5.5); over a URL that leaves the machine in the
   * clear, `ws://` off the loopback (spec 13.4), the upgrade being where it would cross; and over a
   * `WebSocket` constructor without `ws`'s shape, a page's or Node's global, which writes no field
   * of its caller's choosing: a page presents a `JWT`.
   *
   * What a function throws fails that attempt, its cause, which a reconnection counts as a refused
   * connect; a value it hands that is no field value fails it with a {@link ProgrammerError}, which
   * a reconnection does not try again. Only one call is pending per function, by its identity:
   * another attempt using the same one waits for its earlier call to settle, then calls anew;
   * another function is asked at once. The attempt's signal is aborted in a later turn once it
   * ends, opened or not. Cancellation, timeout and disposal bound each wait. The function's own
   * cancellation is its failure while the attempt's signal stays live.
   */
  credential?: CredentialSource | undefined;
  /**
   * The path the server answers on, written as spec 15.40 writes it: the URL Standard's `pathname`
   * setter, held to RFC 3986, an escape as given; `/` by default. One whose written path holds
   * `%00` is a {@link ConnectError} at its connect, before anything moves.
   */
  pathname?: string | undefined;
  /**
   * The subprotocols offered in the handshake, in the given order. Each is a token and no two
   * are alike in any ASCII case. An invalid list is a {@link ProgrammerError} at its connect,
   * before anything moves (spec 15.2, 15.15).
   */
  protocols?: string[] | undefined;
  /** `wss` rather than `ws`. */
  secured?: boolean | undefined;
}

export interface IWebSocketTransportClientOptions extends ITransportClientOptions {
  /**
   * The clock its own bounds of its platform run on, its heartbeat and a localhost name's race, and
   * its `clock` when none is given: the platform's, which only a test replaces.
   *
   * @internal
   */
  readonly [PLATFORM]?: IClock | undefined;
  /**
   * Defaults to {@link TRANSPORT_WEBSOCKET_BINARYTYPE}. `ws`'s `'fragments'` is left out: it delivers
   * an array of buffers, which is not a {@link Data}. `'nodebuffer'` needs `ws`; the global
   * WebSocket ignores it and keeps delivering Blobs.
   */
  binaryType?: 'arraybuffer' | 'blob' | 'nodebuffer' | undefined;
  /**
   * Milliseconds a close may last from the moment it begins, whichever end begins it. The heartbeat
   * ends there, and what still waits for the server as they pass is lost with the connection. It
   * bounds `disconnect`, a dispose's close and the 1009 a message past `maximumMessageBytes` fails it
   * with, on the real clock whatever `clock` is, and is given to `ws` as its own. From 1 to 2³¹ − 1,
   * rounded to the nearest whole one, or `Infinity` to wait without end, which the timer `ws` arms on
   * every close holds to 2³¹ − 1; any other, 0 among them, is a {@link ProgrammerError}. Without end,
   * a server that answers nothing, or one gone behind a proxy, keeps a `disconnect` or a dispose
   * waiting. The global `WebSocket` takes none, its platform's bound applying. Defaults to
   * {@link CLOSE_TIMEOUT}.
   */
  closeTimeout?: number | undefined;
  /**
   * Milliseconds the server is silent before it is pinged, and a ping waits for its echo, rounded to
   * the nearest whole one, from 1 to 2³¹ − 1, and `Infinity` for none; 0 is refused: a server whose
   * echo has not come within it is dropped, and the client closes (spec 15.3). Defaults to
   * {@link HEARTBEAT}. The wait for the echo starts again at each read of a message: a server that
   * sends nothing while it takes longer than two heartbeats to read one message is dropped, since the
   * ping waits behind it. Only a socket that can ping beats — `ws`'s; a browser's cannot, and its
   * server's pings stand for it.
   */
  heartbeat?: number | undefined;
  /**
   * The largest message it reads, in bytes, where its `WebSocket` takes a bound — `ws`'s, which
   * closes a connection that sends a larger one with 1009, told on `error` naming it and its value;
   * the global `WebSocket` takes none, its
   * platform's bound applying. `ws` is given it as its `maxPayload`. A whole number from 64 to
   * 1,073,741,823, spec 12.2's smallest and largest envelopes; any other is a
   * {@link ProgrammerError} (spec 15.3). Defaults to {@link MAXIMUM_MESSAGE_BYTES}, the default
   * envelope's limit: a router whose `maximumEnvelopeBytes` is raised needs it raised alike, as
   * `createWebSocketClient` does.
   */
  maximumMessageBytes?: number | undefined;
  /**
   * The frames of one message it reads, the first and an empty one among them, control frames
   * aside, where its `WebSocket` takes a bound — `ws`'s, given it as its `maxFragments`, which
   * closes a connection that sends more with 1008 once the payload of the frame past them came,
   * told on `error` naming it and its value (spec 15.3); the global `WebSocket` takes none, its
   * platform's bound applying. A whole number above 0, never without end. Defaults to
   * {@link MAXIMUM_MESSAGE_FRAMES}.
   */
  maximumMessageFrames?: number | undefined;
  /**
   * Its TLS in Node (spec 15.39), given to `ws` on each connect under `wss` and held unused under
   * `ws`. Refused with a {@link ProgrammerError} as it is built: in a page, beside a `WebSocket`
   * without `ws`'s shape, the global one among them, and as {@link ITlsOptions} says. A handshake
   * its server refuses fails the connect, the platform's error its cause.
   */
  tls?: ITlsOptions | undefined;
  /**
   * Defaults to the global `WebSocket`; pass `ws`'s where there is none, where a connect gives a
   * credential, which `ws` alone writes on the upgrade, and where `tls` is given. In Node, a host on
   * the loopback is reached through undici's own, where the package resolves, which connects a
   * localhost name to the loopback asking no resolver, and goes through no proxy (spec 13.4); `ws`
   * given connects it so too. Another given, and a page's, connect as their platform does: a resolver
   * that sends a localhost name off the machine takes a credential judged secure there.
   */
  WebSocket?: IWebSocketConstructor | undefined;
}

// types

// Declared as methods and read back as properties: a method's parameters are compared both ways,
// which is what lets the DOM's `(this: WebSocket, ev: CloseEvent) => any` and `ws`'s own handler
// types both satisfy these without a cast.
type Handler<E> = { handler(event: E): void }['handler'];

export type WebSocketTransportClient = ITransportClient<
  IWebSocketLike,
  IWebSocketTransportClientConnectOptions
>;

// ── HTTP ──────────────────────────────────────────────────────────────────────

// interfaces

/** A connection the server drew for an HTTP client, as it shows it: where its exchanges go, never its token. */
export interface IHTTPClientConnection {
  readonly url: string;
}

/** What this transport hands `fetch`. */
export interface IFetchInit {
  body?: Uint8Array<ArrayBuffer> | undefined;
  headers: Record<string, string>;
  /** Set on a DELETE, so it outlives a page that is closing. */
  keepalive?: boolean | undefined;
  method: 'DELETE' | 'GET' | 'POST';
  /**
   * Always `'manual'`: a redirect is judged as any status, never followed, since following it would
   * carry the connection's token where it was not judged (spec 15.6).
   */
  redirect: 'manual';
  signal?: AbortSignal | undefined;
}

/** The part of a response this transport reads — met by `fetch`'s. */
export interface IFetchResponseLike {
  /** Its body as it comes, which a listen reads; none on a 204. */
  readonly body: ReadableStream<Uint8Array> | null;
  readonly headers: { get(name: string): string | null };
  readonly ok: boolean;
  /** Whether the fetch followed a redirect, as `fetch`'s says; one that does not say followed none. */
  readonly redirected?: boolean | undefined;
  readonly status: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface IHTTPTransportClientConnectOptions extends ITransportClientAddressOptions {
  /**
   * The path the server answers on, written as spec 15.40 writes it: the URL Standard's `pathname`
   * setter, held to RFC 3986, an escape as given; `/bead` by default. One whose written path holds
   * `%00` is a {@link ConnectError} at its connect, before anything moves.
   */
  pathname?: string | undefined;
  /** `https` rather than `http`. */
  secured?: boolean | undefined;
}

export interface IHTTPTransportClientOptions extends ITransportClientOptions {
  /**
   * The clock its own bounds of its platform run on, its disconnect's `DELETE` and a localhost
   * name's race, and its `clock` when none is given: the platform's, which only a test replaces.
   *
   * @internal
   */
  readonly [PLATFORM]?: IClock | undefined;
  /**
   * Milliseconds from its first send a client sends again an envelope that is no request, refused
   * `busy` — 429, or 503 — once its `Retry-After` passed; still refused past them, its exchange is
   * lost, and its connection with it (spec 15.6, 15.7): from 1 to 2³¹ − 1, rounded to the nearest
   * whole one, or `Infinity` for as long as it is refused; 0 is refused. Defaults to
   * {@link EXCHANGE_TIMEOUT}. A request refused `busy` rejects its send at once.
   */
  exchangeTimeout?: number | undefined;
  /**
   * Defaults to the global `fetch`, or with `tls` to undici's. In Node, a host on the loopback is
   * reached through undici's own, where the package resolves, which connects a localhost name to the
   * loopback asking no resolver, and goes through no proxy (spec 13.4). One given, and a page's,
   * connect as their platform does: a resolver that sends a localhost name off the machine takes a
   * credential judged secure there. One given honours `redirect`, and follows no redirect: one whose
   * answer says it followed one fails the connect, and loses the connection of a send or a listen.
   */
  fetch?: FetchLike | undefined;
  /**
   * Milliseconds the client goes on listening again, its listens lost, before it counts its
   * connection lost: the server's own inactivity timeout by default, past which the server would
   * have closed it; `Infinity` for as long as the server does not say it is gone. From 1 to 2³¹ − 1
   * otherwise, rounded to the nearest whole one; 0 is refused. Defaults to
   * {@link INACTIVITY_TIMEOUT}.
   */
  inactivityTimeout?: number | undefined;
  /**
   * Whether the client listens for what the server sends of its own — a notification, a command, a
   * relayed request, a cancel: it says so at connect, and, once the server says it back, listens as
   * long as it is connected. One that does not is refused a subscription. Defaults to `true`.
   */
  isListening?: boolean | undefined;
  /**
   * The largest answer taken, in bytes: an envelope's limit; one past it closes the connection, told
   * on `error` first, naming it and its value. It is checked once the answer is read, and it bounds
   * each envelope a listen brings back, alone, as it comes. A whole number above 0; any other is a
   * {@link ProgrammerError} as the client is built. Defaults to {@link MAXIMUM_BODY_BYTES}.
   */
  maximumBodyBytes?: number | undefined;
  /**
   * Milliseconds between a listen that brought nothing back and the next: `0` listens again at once,
   * and from 1 to 2³¹ − 1, rounded to the nearest whole one, waits; `Infinity` is refused. A pause
   * past the server's inactivity timeout loses the connection. Defaults to `0`.
   */
  pause?: number | undefined;
  /**
   * Its TLS in Node (spec 15.39), through undici's own `fetch` and an `Agent` of the client's on
   * each exchange under `https`, and held unused under `http`. Refused with a
   * {@link ProgrammerError} as it is built: in a page, beside a `fetch` given, where the package
   * undici does not resolve, and as {@link ITlsOptions} says. A handshake its server refuses fails
   * the connect, never a connection drawn and then lost.
   */
  tls?: ITlsOptions | undefined;
  /**
   * Milliseconds each listen asks the server to wait for something to bring back, which the server
   * caps; `0` asks it to answer at once, which polls, and from 1 to 2³¹ − 1, rounded to the nearest
   * whole one, to wait; `Infinity` is refused. Defaults to {@link WAIT}.
   */
  wait?: number | undefined;
}

// types

/** The part of `fetch` this transport calls — met by the global one. */
export type FetchLike = (url: string, init: IFetchInit) => Promise<IFetchResponseLike>;

export type HTTPTransportClient = ITransportClient<
  IHTTPClientConnection,
  IHTTPTransportClientConnectOptions
>;

// ── Broker ────────────────────────────────────────────────────────────────────

// interfaces

/** What a {@link BrokerRefusedError} holds of a connect refused (spec 15.18, 15.6). */
export interface IBrokerRefusal {
  /** The layouts a 426 names. */
  layouts?: readonly number[] | undefined;
  /** `malformed`, `layout-refused`, `busy`, or `no-subscriber`. */
  reason: string;
  /** The REFUSE's status; none for `no-subscriber`. */
  status?: number | undefined;
}

/** What a broker connect takes besides: the server it opens a connection to, by its name. */
export interface IBrokerTransportClientConnectOptions extends ITransportClientConnectOptions {
  /** The server's name, a token (spec 15.16): its OPEN goes there, to one participant serving it. */
  server: string;
}

export interface IBrokerTransportClientOptions {
  /**
   * What may wait on its connection for its broker, handed to its adapter and not yet taken; a
   * parcel past it loses the connection, 4000, told on `error` (spec 15.23). A whole number above
   * 0. Defaults to {@link MAXIMUM_UNSENT_BYTES}.
   */
  maximumUnsentBytes?: number | undefined;
}

// types

/** A client of a broker's transport. Its socket is an object that stands for its connection. */
export type BrokerTransportClient = ITransportClient<object, IBrokerTransportClientConnectOptions>;

// ── Memory ────────────────────────────────────────────────────────────────────

// interfaces

/**
 * What an in-memory connect takes besides: the server it connects to, and who connects, as its
 * server's router is to see it. A reconnection connects to the same server.
 */
export interface IMemoryTransportClientConnectOptions extends ITransportClientConnectOptions {
  /** Not a member: `clientAddress` tells the client's address, as on `ITransportMessage`. */
  address?: never;
  /**
   * The client's address its server hands with each envelope and names its connection by (spec
   * 15.13): that of the client a gateway connects for, say. When not given, none is handed, and the
   * connection's handle says `local`. An IP address is bare, and held in the form of section 15.12.
   * A participant's id is visible ASCII but `;`, which ends a handle's part. Any other address is a
   * {@link ProgrammerError}.
   */
  clientAddress?: ClientAddress | undefined;
  /** The port its server hands beside the address: a whole number from 0 to 65535; none by default. */
  port?: number | undefined;
  /** What it connects to: an in-memory transport server of the same process. */
  server: IMemoryTransportServerLike;
}

/** What an in-memory transport client takes: what every transport client does. */
export type IMemoryTransportClientOptions = ITransportClientOptions;

// types

/** A client of the in-memory transport: its socket is its server's end of the connection. */
export type MemoryTransportClient = ITransportClient<
  IMemoryEndLike,
  IMemoryTransportClientConnectOptions
>;

// ── Worker ────────────────────────────────────────────────────────────────────

// interfaces

/**
 * What a worker's `error` says, the shape of HTML's `ErrorEvent`: each member where it is given, none
 * for a script that failed to load.
 */
export interface IWorkerErrorEventLike {
  readonly colno?: number;
  readonly filename?: string;
  readonly lineno?: number;
  readonly message?: string;
}

/**
 * What a page posts its connects to: a `Worker`, or any port to one. Its `error`, when it has one,
 * fails the connect under way, or closes the connection, unclean, told first on the client's
 * `error`.
 */
export interface IWorkerLike {
  addEventListener?(type: 'error', listener: (event: IWorkerErrorEventLike) => void): void;
  postMessage(message: unknown, transfer: readonly unknown[]): void;
  removeEventListener?(type: 'error', listener: (event: IWorkerErrorEventLike) => void): void;
}

/** A connection's two ends: the client's own, and the one it hands the worker. */
export interface IWorkerChannelLike {
  readonly port1: IWorkerPortLike;
  readonly port2: unknown;
}

export interface IWorkerTransportClientOptions extends ITransportClientOptions {
  /** Makes each connection's channel; the global `MessageChannel` by default. */
  MessageChannel?: (new () => IWorkerChannelLike) | undefined;
  worker: IWorkerLike;
}

// types

export type WorkerTransportClient = ITransportClient<
  IWorkerPortLike,
  ITransportClientConnectOptions
>;
