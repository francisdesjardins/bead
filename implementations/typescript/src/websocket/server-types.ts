// dependencies

import type { Server } from 'node:http';
import type { IClock, PLATFORM } from '../runtime/clock';
import type {
  IIncomingMessageLike,
  IServerSocketLike,
  ITransportServerOptions,
  IUpgradeSocketLike,
} from '../transport/server-types';
import type { WS_IMPORT } from './ws-import';

// interfaces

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
