// ── WebSocket transport server ────────────────────────────────────────────────

// dependencies

import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
  STATUS_CODES,
} from 'node:http';
import {
  CLOSE_EVENT,
  CLOSE_TIMEOUT,
  CONNECTION_EVENT,
  ERROR_EVENT,
  MESSAGE_EVENT,
  REFUSAL_EVENT,
  TRANSPORT_WEBSOCKET_BINARYTYPE,
  TRANSPORT_WEBSOCKET,
  WS_LARGEST_COUNT,
  WS_TOO_BIG_CODE,
} from '../transport/constants';
import {
  assertHeld,
  assertHeldFinite,
  LONGEST_TIMER,
  PLATFORM,
  PLATFORM_CLOCK,
  type TimeoutId,
} from '../runtime/clock';
import { createPromise } from '../runtime/create-promise';
import { byteCountOf, closedWithOf, ProgrammerError, toError, tooBigOf } from '../transport/errors';
import { gaugesOf } from '../transport/gauges';
import { assertHeartbeat, createHeartbeat, HEARTBEAT } from '../transport/heartbeat';
import { createHold, type IHold } from '../transport/hold';
import { noop } from '../runtime/noop';
import { ReadyState } from '../transport/ready-state';
import { bytesOf, createSendQueue, type ISendQueue } from './send-queue';
import { closingPongOf } from './closing-pong';
import type { Data, ITransportMessage } from '../transport/types';
import {
  ABNORMAL_CLOSURE,
  GOING_AWAY,
  MESSAGE_TOO_BIG,
  NORMAL_CLOSURE,
  POLICY_VIOLATION,
  TRY_AGAIN_LATER,
} from './frame';
import { createFrameMeter, type IFrameVerdict, rateDueOf } from './frame-meter';
import { createMessageBudget } from './message-budget';
import {
  assertHosts,
  assertListeningAddress,
  assertOrigins,
  credentialOf,
  type ReadField,
} from '../screening/hosts-and-origins';
import { ignoreExpectations } from '../http/server-fields';
import {
  assertCount,
  assertMessageBytes,
  BODY_GRACE_PERIOD,
  boundHeadOf,
  createSendPace,
  droppedOf,
  HEADERS_TIMEOUT,
  type ISendPace,
  lateOf,
  lingerOn,
  MAXIMUM_CONNECTIONS,
  MAXIMUM_CONNECTIONS_PER_ADDRESS,
  MAXIMUM_MESSAGE_FRAMES,
  MESSAGE_BYTES_BUDGET,
  MINIMUM_BODY_BYTES_PER_SECOND,
  MINIMUM_SEND_BYTES_PER_SECOND,
  SEND_GRACE_PERIOD,
} from '../transport/server-bounds';
import { createTransportServer, generateHandle } from '../transport/create-transport-server';
import { type ITransportServerBound, listenOn } from '../net/listening';
import { LOCALHOST } from '../transport/transport-server';
import { takingOf } from '../transport/procedures-taken';
import { clientAddressOf, trustedProxiesOf } from '../screening/trusted-proxies';
import { ipClientAddressOf } from '../transport/client-address';
import type {
  IDrawingRequest,
  IIncomingMessageLike,
  IServerSocketLike,
  ITransportServerAddress,
  ITransportServerClientAware,
  ITransportServerStartOptions,
  IUpgradeSocketLike,
  WebSocketTransportServer,
} from '../transport/server-types';
import type {
  IWebSocketServerConstructor,
  IWebSocketServerLike,
  IWebSocketTransportServerOptions,
} from './server-types';
import { importWebSocketServer, WS_IMPORT } from './ws-import';
import {
  BUSY_HANDSHAKE,
  hasContent,
  type IHandshakeRefusal,
  MALFORMED_HANDSHAKE,
  refusalOfHandshake,
  toldOfHandshake,
} from '../screening/websocket-handshake';

export type { IProcedureAddress } from '../router/types';
export { CLOSE_TIMEOUT, TRANSPORT_WEBSOCKET_BINARYTYPE } from '../transport/constants';
export { HEARTBEAT } from '../transport/heartbeat';
export { HOST_REFUSAL, ORIGIN_REFUSAL } from '../screening/hosts-and-origins';
export {
  BODY_GRACE_PERIOD,
  HEADERS_TIMEOUT,
  MAXIMUM_CONNECTIONS,
  MAXIMUM_CONNECTIONS_PER_ADDRESS,
  MAXIMUM_MESSAGE_FRAMES,
  MESSAGE_BYTES_BUDGET,
  MINIMUM_BODY_BYTES_PER_SECOND,
  MINIMUM_SEND_BYTES_PER_SECOND,
  SEND_GRACE_PERIOD,
} from '../transport/server-bounds';
export type {
  IDrawingRequest,
  IIncomingMessageLike,
  IServerSocketLike,
  IUpgradeSocketLike,
  WebSocketTransportServer,
} from '../transport/server-types';
export type {
  IWebSocketServerConstructor,
  IWebSocketServerLike,
  IWebSocketTransportServerOptions,
} from './server-types';
export { WEBSOCKET_REFUSALS } from '../screening/websocket-handshake';

// constants

/** The largest message by default: a router's largest envelope by default (spec 15.3). */
export const MAXIMUM_MESSAGE_BYTES = 16_778_240;

/**
 * What waits for one connection's socket at most, by default: what a peer that keeps every rule can
 * be owed at once under a router's limits by default — the answers to the 64 calls it has answered
 * and the server's 64 commands to it, a chunk each, the 4 transfers it receives, a window each, and
 * two envelopes of the server's own besides, as an HTTP outbox holds (spec 15.12).
 */
export const MAXIMUM_UNSENT_BYTES = 184_551_424;

/** What an omitted start option resolves to. */
export const START_DEFAULTS = Object.freeze({
  address: LOCALHOST,
  findOpenPort: false,
  port: 80,
} satisfies ITransportServerStartOptions);

// helpers

// what reads one connection's raw socket below `ws`: its frame meter, its share of the budget and
// its rate's clock
interface IMetered {
  /** Its router paused it: its rate's clock stops. */
  pause(): void;
  /** Its socket is read again: its rate's clock runs on. */
  resume(): void;
  /** Hands nothing more on and charges nothing more: its connection failed or ended. */
  stop(): void;
}

// an HTTP server of the transport's, bound on one address, and its `WebSocketServer`: serving once
// it listens, until a stop, or a start that does not keep it, lets it go
interface IListener {
  readonly http: Server;
  readonly instance: IWebSocketServerLike;
  readonly stopServing: () => void;
}

// what an upgrade that took a place keeps: its end, its raw socket destroyed, and its place given
// back, once
interface IUpgradeTaken {
  readonly destroy: () => void;
  readonly giveBack: () => void;
}

// lets go of what a start opened: an HTTP server still binding its address is closed once it
// listens, since it closes nothing before then
const closeListener = (listener: IListener): void => {
  const { http, instance } = listener;

  listener.stopServing();
  instance.close();

  if (!http.listening) {
    http.once('listening', () => {
      http.close();
    });
  }

  http.close();
};

// the values of every line of the field `name` an upgrade carries, as they came: `headers` keeps
// the first of two, or joins them, so they are read where each stands
const linesOf = (request: IIncomingMessageLike, name: ReadField): string[] => {
  const lines: string[] = [];
  const { rawHeaders } = request;

  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    if (rawHeaders[index]?.toLowerCase() === name) {
      lines.push(rawHeaders[index + 1] ?? '');
    }
  }

  return lines;
};

// an upgrade's `X-Forwarded-For`, every line of it joined by `, ` (RFC 9110 §5.3); none when it
// carries none
const forwardedOf = (request: IIncomingMessageLike): string | undefined => {
  const lines = linesOf(request, 'x-forwarded-for');

  return lines.length === 0 ? undefined : lines.join(', ');
};

// ! an upgrade that carries an `Origin` carries no credential: a page's browser writes its own
// authentication on it (Fetch, credentials mode `include`), as the server's JSDoc says
const upgradeCredentialOf = (request: IIncomingMessageLike): string | undefined => {
  return linesOf(request, 'origin').length > 0
    ? undefined
    : credentialOf(linesOf(request, 'authorization'));
};

// definition

/**
 * A transport server over WebSocket connections.
 *
 * A text message is delivered as a `string` and a binary one per `binaryType`. `error` tells, with
 * a connection's handle (spec 15.1): a protocol error on it; a bound it is dropped behind, or a
 * verdict it is failed for — a message past `maximumMessageBytes`, 1009;
 * past `maximumMessageFrames`, or slower than `minimumBodyBytesPerSecond`, 1008; cast off by
 * `messageBytesBudget`, 1013; a frame head RFC 6455 forbids, 1002 — each a `GenericError` naming
 * the bound in the spec's spelling and its value, or the rule; each told once, as its connection
 * ends, its close begun, before
 * its unclean `close`, so a listener that throws keeps nothing open; and what a listener of its
 * other events threw, as it threw. A peer that drops without its closing handshake, its TCP connection
 * ended or reset, emits no `error`: its unclean `close` tells it; nor does a peer its heartbeat
 * drops, nor its own drop of a peer that never answered a close within `closeTimeout`. Each
 * connection is pinged once nothing of it has been read for `heartbeat`, its ping ahead of what it
 * holds unsent, and dropped once the pong that echoes that ping has not come within `heartbeat`
 * (spec 15.3): a peer gone without a word — a network cut, a machine asleep — ends in a `close`
 * rather than never. A peer that keeps sending within each `heartbeat` is never pinged.
 *
 * An upgrade that carries no `Origin` carries one credential, its `Authorization`, as it came,
 * whole, its surrounding whitespace removed, none when empty or absent: every message of its
 * connection is delivered with it, which a request presenting `ELSEWHERE` stands for, resolved per
 * request as over HTTP (spec 15.2). An upgrade that carries an `Origin` carries none, whatever its
 * `Authorization`: a page's browser writes its own authentication on it, so a page presents a
 * `JWT`. A credential given to `send` is not carried: nothing is toward a client. A `connection`
 * listener is shown the upgrade headers aside, its method, its target and its peer.
 *
 * A request at its address is judged in the order of spec 15.2, `hosts` and `origins` among its
 * steps as the HTTP transport's (spec 15.12): 400 as HTTP answers it to a `Host` missing, repeated
 * or no host, or to an absolute-form target that names none; 403 to a host it does not take; 405 to
 * a method but `GET` or `HEAD`; 426 to a request that asks no WebSocket, and to a version but 13;
 * 400 to a malformed upgrade, two `Authorization` lines among it; 403 to an `Origin` neither its
 * own nor among `origins`; each refusal as {@link refusalOfHandshake} writes it. A connection, and
 * a refusal, name the client's address: behind the proxies `trustedProxies` names and
 * `unnamedProxies` counts, the upgrade's `X-Forwarded-For` entry the walk reaches, as the HTTP
 * transport reads it (spec 15.12), else its socket's. It listens on `localhost` by default, both
 * loopbacks on one port. Each message is an envelope at most by default,
 * {@link MAXIMUM_MESSAGE_BYTES}.
 *
 * Where `ws` hands it the raw socket of each upgrade, as Node's own upgrade does, a frame meter
 * reads each read of it before `ws` does, taking the place of `ws`'s listener: it judges each frame
 * at its head (spec 15.3) — a message past `maximumMessageBytes`, 1009, a frame past
 * `maximumMessageFrames`, 1008, a head RFC 6455 forbids, 1002 — and charges each message partway to
 * `messageBytesBudget` and holds it to `minimumBodyBytesPerSecond` (spec 15.12). What a read brings
 * before the frame a verdict falls at is read as it would be; nothing from that frame on is. A
 * connection a verdict fails sends its close, ends its writing, and reads on, dropping what comes
 * unparsed, to the peer's end or to `closeTimeout`, which `ws` is given too, and drops it then, so
 * its close is unclean whatever the peer answers (RFC 6455 §7.1.7). A `WebSocketServer` that gives
 * no raw socket is held by `ws`'s own bounds alone, its `maxPayload` and `maxFragments`, given
 * `maximumMessageBytes` and `maximumMessageFrames`, and no budget or rate.
 *
 * A connection its router paused reads no more of its socket, `ws` paused, and holds in order what
 * `ws` still emits of the read under way, one socket read at most; resumed, it hands that on from a
 * microtask, its router pausing it again at its bound, and reads its socket once nothing is held,
 * so TCP's window paces its peer. One this side closes reads on to its peer's Close, dropping what
 * it held and what comes (spec 15.12).
 *
 * @example
 * const server = createWebSocketTransportServer();
 * server.on('message', ({ data }, connectionHandle) => {});
 * const { port } = await server.start({ findOpenPort: true });
 * await server.stop();
 */
export const createWebSocketTransportServer = (
  options: IWebSocketTransportServerOptions = {}
): WebSocketTransportServer => {
  const {
    binaryType = TRANSPORT_WEBSOCKET_BINARYTYPE,
    bodyGracePeriod: givenBodyGracePeriod = BODY_GRACE_PERIOD,
    closeTimeout: givenCloseTimeout = CLOSE_TIMEOUT,
    headersTimeout: givenHeadersTimeout = HEADERS_TIMEOUT,
    heartbeat: givenHeartbeat = HEARTBEAT,
    hosts,
    maximumConnections = MAXIMUM_CONNECTIONS,
    maximumConnectionsPerAddress = MAXIMUM_CONNECTIONS_PER_ADDRESS,
    maximumMessageBytes: givenMaximumMessageBytes = MAXIMUM_MESSAGE_BYTES,
    maximumMessageFrames = MAXIMUM_MESSAGE_FRAMES,
    maximumUnsentBytes = MAXIMUM_UNSENT_BYTES,
    messageBytesBudget = MESSAGE_BYTES_BUDGET,
    minimumBodyBytesPerSecond = MINIMUM_BODY_BYTES_PER_SECOND,
    minimumSendBytesPerSecond = MINIMUM_SEND_BYTES_PER_SECOND,
    origins = [],
    procedures,
    secure,
    sendGracePeriod: givenSendGracePeriod = SEND_GRACE_PERIOD,
    trustedProxies,
    unnamedProxies,
  } = options;
  // * its own bounds of its platform run on its platform's clock, and so does a server given none
  const platform = options[PLATFORM] ?? PLATFORM_CLOCK;
  const clock = options.clock ?? platform;
  const heartbeat = assertHeartbeat(givenHeartbeat);
  const closeTimeout = assertHeld('a close timeout', givenCloseTimeout);
  const headersTimeout = assertHeldFinite('headersTimeout', givenHeadersTimeout);
  assertCount('maximumConnections', { value: maximumConnections });
  assertCount('maximumConnectionsPerAddress', { value: maximumConnectionsPerAddress });
  // a message is one envelope: from spec 12.2's smallest envelope to its largest (spec 15.3)
  const maximumMessageBytes = assertMessageBytes('maximumMessageBytes', {
    value: givenMaximumMessageBytes,
  });
  assertCount('maximumMessageFrames', { value: maximumMessageFrames });
  assertCount('maximumUnsentBytes', { value: maximumUnsentBytes });
  assertCount('messageBytesBudget', { value: messageBytesBudget });
  assertCount('minimumBodyBytesPerSecond', { value: minimumBodyBytesPerSecond });
  assertCount('minimumSendBytesPerSecond', { mayBeNone: true, value: minimumSendBytesPerSecond });
  const pace = {
    minimumSendBytesPerSecond,
    sendGracePeriod: assertHeldFinite('sendGracePeriod', givenSendGracePeriod),
  };
  // a message partway's rate (spec 15.12)
  const rate = {
    bodyGracePeriod: assertHeldFinite('bodyGracePeriod', givenBodyGracePeriod),
    minimumBodyBytesPerSecond,
  };
  assertHosts(hosts);
  assertOrigins(origins);
  const proxies = trustedProxiesOf(trustedProxies, { unnamedProxies });
  const taking = takingOf(procedures, 'a WebSocket transport server');
  // the class given, or `ws`'s, once a start imported it, for the transport's life
  let found = options.WebSocketServer;
  const judged = { hosts, origins };

  const decoder = new TextDecoder();

  return createTransportServer<IServerSocketLike, IDrawingRequest>(
    (server, connections, { isHeard, report, tell }) => {
      // what the start under way, or the last, opened and keeps: one listener an address bound
      const listeners = new Set<IListener>();
      // the rank of the last connection taken, across its starts: no handle is given twice
      let ordinal = 0;
      // the places upgrades took, across every address bound, and those each client address took;
      // an address that holds none is not kept
      let placed = 0;
      const perAddress = new Map<string, number>();
      // the upgrades refused for those bounds, which `onRequest` answers busy
      const refusedBusy = new WeakSet<IIncomingMessageLike>();
      // what waits for each connection's socket, held to its pace
      const paces = new WeakMap<IServerSocketLike, ISendPace>();
      // what each connection holds that its socket was not handed yet, so its ping goes ahead of
      // it (spec 15.3)
      const queues = new WeakMap<IServerSocketLike, ISendQueue>();
      // what each connection's socket still brought once its router paused it, one read at most,
      // its socket paused until it is handed on (spec 15.12, decision 0046)
      const holds = new WeakMap<IServerSocketLike, IHold<ITransportMessage>>();
      // the sockets this side closes, which read on to their peer's Close, paused no more
      const closing = new WeakSet<IServerSocketLike>();
      // * the bytes of messages partway, across every connection (spec 15.12), and what reads each
      // connection's raw socket below `ws`, where its upgrade gave one
      const budget = createMessageBudget(messageBytesBudget);
      const meters = new WeakMap<IServerSocketLike, IMetered>();

      const heldBy = (address: string): number => {
        return perAddress.get(address) ?? 0;
      };

      // what waits for a connection's socket: what its queue holds, and what its socket was handed
      // and has not taken yet (spec 15.12)
      const unsentOf = (socket: IServerSocketLike): number => {
        return (socket.bufferedAmount ?? 0) + (queues.get(socket)?.heldBytes ?? 0);
      };

      // what each upgrade that took a place keeps, by its raw socket: the place's return, once, and
      // that socket's end, for a drop that threw and never ended it
      const upgrades = new WeakMap<object, IUpgradeTaken>();

      // ! a place is taken as its upgrade is judged, before its handshake completes, and given back
      // once, as its connection ends or its socket closes, whichever comes first, whatever became of
      // it, so upgrades that cross take no more than are left (spec 15.2, step 8)
      const place = (request: IncomingMessage, address: string): boolean => {
        if (placed >= maximumConnections || heldBy(address) >= maximumConnectionsPerAddress) {
          return false;
        }

        let isHeld = true;

        const giveBack = (): void => {
          if (!isHeld) {
            return;
          }

          isHeld = false;
          placed -= 1;

          const others = heldBy(address) - 1;

          if (others === 0) {
            perAddress.delete(address);
          } else {
            perAddress.set(address, others);
          }
        };

        placed += 1;
        perAddress.set(address, heldBy(address) + 1);
        request.socket.once(CLOSE_EVENT, giveBack);
        upgrades.set(request.socket, {
          destroy: () => {
            request.socket.destroy();
          },
          giveBack,
        });

        return true;
      };

      // what went wrong on each connection, its first alone, told as it closes: `ws` emits at most
      // one error a socket, and a drop ends it
      const failures = new WeakMap<IServerSocketLike, Error>();

      const fail = (socket: IServerSocketLike, error: Error): void => {
        if (!failures.has(socket)) {
          failures.set(socket, error);
        }
      };

      // the end of each connection held, told by its socket's close or by a drop of it that throws
      const endings = new WeakMap<IServerSocketLike, () => void>();

      // ! a drop always completes: what a socket the application gave throws as it is terminated is
      // its connection's error, and the connection is ended here, since that socket may never
      // close; a socket no connection holds has none to end. False when it threw
      const terminate = (socket: IServerSocketLike): boolean => {
        try {
          socket.terminate();

          return true;
        } catch (reason) {
          fail(socket, toError(reason));
          endings.get(socket)?.();

          return false;
        }
      };

      // ! a connection behind its bounds is dropped, its close unclean, then reported as it closes,
      // naming the bound, so an operator tells it from a network that failed (RFC 6455 §7.1.7),
      // and a listener that throws keeps it open no longer
      const drop = (
        { connectionHandle, socket }: ITransportServerClientAware<IServerSocketLike>,
        why: string
      ): void => {
        paces.get(socket)?.stop();
        fail(socket, droppedOf(connectionHandle, why));
        terminate(socket);
      };

      // resolves once `socket` has closed, dropping it when the handshake takes longer than allowed:
      // on its platform's clock, whatever the server's is, since it bounds the platform's own close
      // against a peer that does not answer (decision 0011)
      const closeSocket = (socket: IServerSocketLike, code: number): Promise<void> => {
        // ! a socket that closes reads on to its peer's Close, so its handshake never waits on its
        // own pause: what it held is dropped with it (RFC 6455 §7.1.1)
        closing.add(socket);
        holds.get(socket)?.drop();
        holds.get(socket)?.resume();
        socket.resume?.();
        meters.get(socket)?.resume();

        return createPromise((resolve) => {
          // a drop that throws ended the connection here: its socket's close is waited on no more
          const dropSocket = (): void => {
            if (!terminate(socket)) {
              resolve();
            }
          };
          // `Infinity` waits on the peer without end, where Node's timer would take it for 1 ms
          const timeoutId =
            closeTimeout === Infinity ? undefined : platform.setTimeout(dropSocket, closeTimeout);

          socket.once(CLOSE_EVENT, () => {
            platform.clearTimeout(timeoutId);
            resolve();
          });

          try {
            // what its queue holds goes ahead of its close
            queues.get(socket)?.flush();
            socket.close(code);
          } catch (reason) {
            // ! what it threw is the connection's first error, a terminate's that throws after it
            // reported no more (spec 15.1); its close never went out, so no answer is waited on
            fail(socket, toError(reason));
            platform.clearTimeout(timeoutId);
            dropSocket();
          }
        });
      };

      // ! a verdict sends its close, ends its writing, and drops what comes to the peer's end or
      // the close timeout, its close unclean (RFC 6455 §7.1.7)
      const failBy = (
        { connectionHandle, socket }: ITransportServerClientAware<IServerSocketLike>,
        { code, raw, why }: { code: number; raw: IIncomingMessageLike['socket']; why: string }
      ): void => {
        meters.get(socket)?.stop();
        fail(
          socket,
          code === MESSAGE_TOO_BIG
            ? tooBigOf(connectionHandle, { maximumMessageBytes })
            : closedWithOf(connectionHandle, { code, why })
        );
        void closeSocket(socket, code);
        raw.resume?.();

        // a close `ws` queues behind a send in flight leaves the writing to end with the connection
        if ((socket.bufferedAmount ?? 0) <= (raw.writableLength ?? 0)) {
          raw.end?.();
        }
      };

      // why a verdict fails a connection, naming the bound and its value, or the rule its head
      // broke (spec 15.3, 15.12)
      const whyOf = ({ code, reason }: IFrameVerdict): string => {
        return code === POLICY_VIOLATION
          ? `${reason}, ${String(maximumMessageFrames)} frames`
          : `a frame head RFC 6455 forbids, ${reason}`;
      };
      const overBudget = `the messages partway would pass messageBytesBudget, ${byteCountOf(messageBytesBudget)}`;
      const tooSlow = `a message came slower than minimumBodyBytesPerSecond, ${byteCountOf(rate.minimumBodyBytesPerSecond)} a second, past bodyGracePeriod, ${String(rate.bodyGracePeriod)} ms`;

      /**
       * Reads each read of a connection's raw socket below `ws`, whose own listener of its reads,
       * `reader`, is handed what its frame meter lets through: each frame judged at its head
       * (spec 15.3), each message partway charged to the budget and held to its rate (spec 15.12).
       * `heard` stamps its heartbeat at every read, after a verdict too.
       */
      const meterOf = (
        connection: ITransportServerClientAware<IServerSocketLike>,
        {
          heard,
          raw,
          reader,
        }: {
          heard: (isMessage: boolean) => void;
          raw: IIncomingMessageLike['socket'];
          reader: (chunk: Uint8Array) => void;
        }
      ): IMetered => {
        const timers = server.clock;
        const meter = createFrameMeter({
          maximumMessageBytes,
          maximumMessageFrames,
          side: 'server',
        });
        // nothing more handed on or charged: a verdict, `ws`'s own failure, the peer's close read,
        // or the connection's end
        let isStopped = false;
        // * the message partway's first byte, on the server's clock, moved on by the time its router
        // held it paused; its payload so far; and the rate's timer, armed for its due
        let began: number | undefined;
        let payload = 0;
        let pausedAt: number | undefined;
        let due: TimeoutId | undefined;

        const failWith = (code: number, why: string): void => {
          if (!isStopped) {
            failBy(connection, { code, raw, why });
          }
        };

        const unpace = (): void => {
          timers.clearTimeout(due);
          due = undefined;
        };

        // the rate's timer, for the message partway while its socket is read (spec 15.12)
        const pace = (): void => {
          unpace();

          if (began === undefined || pausedAt !== undefined || isStopped) {
            return;
          }

          const dueAt = rateDueOf(began, { ...rate, payload });

          due = timers.setTimeout(
            () => {
              due = undefined;
              failWith(POLICY_VIOLATION, tooSlow);
            },
            // ! a millisecond at least, counted whole: Bead arms no timer for less (decision 0011)
            Math.max(1, Math.ceil(dueAt - timers.performance.now()))
          );
          // a browser's timer has no `unref`
          (due as { unref?: () => unknown }).unref?.();
        };

        const holder = budget.holderOf({
          castOff: () => {
            failWith(TRY_AGAIN_LATER, overBudget);
          },
        });

        const stop = (): void => {
          isStopped = true;
          unpace();
          holder.release();
          began = undefined;
        };

        raw.on?.('data', (chunk) => {
          if (isStopped) {
            heard(false);

            return;
          }

          const { handed: cut, hasMessage, shares, verdict } = meter.read(chunk);

          heard(hasMessage);

          let handed = cut;
          let isCastOff = false;

          // * each message's share charged in the order the read brought it, one whole released
          // at once; those before a verdict's frame charged first, so a cast-off at an earlier
          // byte wins over the verdict (spec 15.3, 15.12)
          for (const share of shares) {
            if (share.isFirst) {
              began = timers.performance.now();
              payload = 0;
              holder.begin();
            }

            if (!holder.charge(share.charge)) {
              handed = share.from;
              isCastOff = true;
              break;
            }

            payload += share.payload;

            if (share.isWhole) {
              holder.release();
              began = undefined;
            }
          }

          // ! `ws`'s own listener, called as its socket's: what came before the cut is read as it
          // would be, a message whole ahead of it handed on, before a verdict closes the socket
          if (handed > 0) {
            reader.call(raw, handed === chunk.length ? chunk : chunk.subarray(0, handed));
          }

          if (isCastOff) {
            failWith(TRY_AGAIN_LATER, overBudget);
          } else if (verdict !== undefined) {
            failWith(verdict.code, whyOf(verdict));
          } else if (meter.isEnded) {
            // the peer's close read: `ws` reads nothing past it, and the connection closes
            stop();
          } else {
            pace();
          }
        });

        return {
          pause: () => {
            if (began !== undefined && pausedAt === undefined) {
              pausedAt = timers.performance.now();
              unpace();
            }
          },
          resume: () => {
            if (pausedAt === undefined) {
              return;
            }

            if (began !== undefined) {
              began += timers.performance.now() - pausedAt;
            }

            pausedAt = undefined;
            pace();
          },
          stop: () => {
            stop();
            budget.forget(holder);
          },
        };
      };

      // the client's address: the socket's, in the one form, or, behind the proxies the transport
      // names and counts, the `X-Forwarded-For` entry of its upgrade the walk reaches (spec 15.12)
      const addressOf = (request: IIncomingMessageLike): string | undefined => {
        const { remoteAddress } = request.socket;

        return remoteAddress === undefined
          ? undefined
          : clientAddressOf(remoteAddress, {
              forwarded: forwardedOf(request),
              trustedProxies: proxies,
            });
      };

      const dateOf = (): string => {
        return new Date(server.clock.Date.now()).toUTCString();
      };

      // writes a refusal by `write`, then tells it, when it is marked, the transport's own (spec
      // 15.1): every refusal at the address is an upgrade's, as it arrives; its record is built
      // for a listener alone, before the write, which may close its socket
      const refuse = (
        request: IIncomingMessageLike,
        { refusal: given, write }: { refusal: IHandshakeRefusal; write: () => void }
      ): void => {
        const { refusal: reason, status } = given;
        const { remotePort } = request.socket;
        const refusal =
          reason === undefined || !isHeard(REFUSAL_EVENT)
            ? undefined
            : {
                address: addressOf(request),
                ...toldOfHandshake(request),
                port: remotePort ?? 0,
                reason,
                status,
              };

        write();

        if (refusal !== undefined) {
          tell(REFUSAL_EVENT, [refusal]);
        }
      };

      // a refusal written raw where no response is at hand, a `CONNECT`'s or an upgrade's ws could
      // not read, and its socket ended
      const answer = (socket: IUpgradeSocketLike, { fields, status }: IHandshakeRefusal): void => {
        socket.on(ERROR_EVENT, () => {
          socket.destroy();
        });
        socket.once('finish', () => {
          socket.destroy();
        });
        socket.end(
          [
            `HTTP/1.1 ${String(status)} ${STATUS_CODES[status] ?? ''}`,
            `date: ${dateOf()}`,
            ...Object.entries(fields).map(([name, value]) => {
              return `${name}: ${value}`;
            }),
            '',
            '',
          ].join('\r\n')
        );
      };

      // what one HTTP server answers of its own, made as it starts: `isStopped` says whether that
      // server's stop began, so a head that ends after it is judged by its own server, not a later one
      const answersOf = (isStopped: () => boolean) => {
        // ! Node raises `request` for no upgrade the callback takes: one the judgement takes here is
        // one the stop or the bounds refused, busy, or one Node did not read as an upgrade, malformed
        const onRequest = (request: IncomingMessage, response: ServerResponse): void => {
          const refusal =
            refusalOfHandshake(request, judged) ??
            (isStopped() || refusedBusy.has(request) ? BUSY_HANDSHAKE : MALFORMED_HANDSHAKE);

          refuse(request, {
            refusal,
            write: () => {
              // * a refusal of an upgrade that declares a body closes its socket in stages, so a
              // client still sending reads it before the close (RFC 9112 §9.6; spec 15.12)
              if (hasContent(request)) {
                lingerOn(request.socket, response, { clock: platform });
              }

              response.sendDate = false;
              response.writeHead(refusal.status, { date: dateOf(), ...refusal.fields }).end();
            },
          });
        };

        // ! what the callback takes, ws takes, but for `Upgrade`: ws compares its whole value with
        // `websocket`, where RFC 9110 §7.8 makes it a list, so it is set to the token the judgement
        // found; once the stop began, ws listens no more, and Node would drop the upgrade unanswered
        const shouldUpgradeCallback = (request: IncomingMessage): boolean => {
          if (isStopped() || refusalOfHandshake(request, judged) !== undefined) {
            return false;
          }

          // its bounds judged after its origin; a socket already gone has no address, and is
          // dropped as it connects
          const address = addressOf(request);

          if (address !== undefined && !place(request, address)) {
            refusedBusy.add(request);

            return false;
          }

          request.headers.upgrade = 'websocket';

          return true;
        };

        return { onRequest, shouldUpgradeCallback };
      };

      // a `CONNECT` keeps an event of its own, where it is refused for its host or its method
      const onConnect = (request: IncomingMessage, socket: IUpgradeSocketLike): void => {
        const refusal = refusalOfHandshake(request, judged) ?? MALFORMED_HANDSHAKE;

        refuse(request, {
          refusal,
          write: () => {
            answer(socket, refusal);
          },
        });
      };

      // a guard: ws reads nothing the judgement has not taken, and would refuse it 400
      const onClientError = (
        _error: Error,
        socket: IUpgradeSocketLike,
        // oxlint-disable-next-line bead/options-last -- ws's own, a `wsClientError` listener's
        request: IIncomingMessageLike
      ): void => {
        refuse(request, {
          refusal: MALFORMED_HANDSHAKE,
          write: () => {
            answer(socket, MALFORMED_HANDSHAKE);
          },
        });
      };

      const onConnection = (socket: IServerSocketLike, request: IIncomingMessageLike): void => {
        // read now: a socket already gone reports neither
        const address = addressOf(request);
        const { remotePort } = request.socket;
        // read once, and handed beside every envelope of the connection (spec 15.2)
        const credential = upgradeCredentialOf(request);
        // its place and its raw socket, where its upgrade took one
        const taken = upgrades.get(request.socket);

        // a socket gone has no peer to name, and its close is on its way
        if (address === undefined || remotePort === undefined) {
          return (terminate(socket), undefined);
        }

        // its connection's, one for every envelope it brings
        const clientAddress = ipClientAddressOf(address);

        // * the listener `ws` reads its raw socket by, which the frame meter takes the place of
        const raw = request.socket;
        const readers = raw.listeners?.('data');

        if (readers !== undefined && readers.length !== 1) {
          report(
            new ProgrammerError(
              `an upgraded socket is read by ws's own listener alone, not by ${String(readers.length)}`
            ),
            undefined
          );

          return (terminate(socket), undefined);
        }

        // drawn as it is taken, never from the peer's address alone, which another socket may share
        const connectionHandle = generateHandle({
          ip: address,
          ordinal: (ordinal += 1),
          port: remotePort,
          type: TRANSPORT_WEBSOCKET,
        });
        const connection: ITransportServerClientAware<IServerSocketLike> = {
          address,
          connectionHandle,
          lastActivity: undefined,
          port: remotePort,
          socket,
          type: TRANSPORT_WEBSOCKET,
        };

        connections.set(connectionHandle, connection);
        queues.set(socket, createSendQueue(socket));
        holds.set(
          socket,
          createHold(
            (message) => {
              if (connections.get(connectionHandle) === connection) {
                tell(MESSAGE_EVENT, [message, connectionHandle]);
              }
            },
            {
              // its socket read again once what it held was handed on, its rate's clock running on
              onReleased: () => {
                socket.resume?.();
                meters.get(socket)?.resume();
              },
            }
          )
        );
        paces.set(
          socket,
          createSendPace(
            {
              clock: platform,
              late: () => {
                drop(connection, lateOf(pace));
              },
              unsent: () => {
                return unsentOf(socket);
              },
            },
            pace
          )
        );

        socket.binaryType = binaryType;

        // a socket that is closing has its close handshake, bounded by `closeTimeout`, to end it;
        // its ping goes to `ws` at once, ahead of what its queue holds (spec 15.3)
        const beating = createHeartbeat(
          heartbeat,
          {
            drop: () => {
              terminate(socket);
            },
            isOpen: () => {
              return socket.readyState === ReadyState.OPEN;
            },
            ping: (data) => {
              socket.ping(data);
            },
          },
          { clock: platform }
        );

        // * what is read of the connection: each read of its raw socket, a frame's part among it,
        // metered below `ws` where its upgrade gave the socket with `ws`'s own listener; a socket
        // given without one, each message and pong it emits
        const [given] = readers ?? [];

        if (typeof given === 'function') {
          const reader = given as (chunk: Uint8Array) => void;

          raw.removeListener?.('data', reader);
          meters.set(
            socket,
            meterOf(connection, {
              heard: (isMessage) => {
                beating.heard(isMessage);
              },
              raw,
              reader,
            })
          );
        } else if (raw.on !== undefined) {
          const meter = createFrameMeter({
            maximumMessageBytes: Infinity,
            maximumMessageFrames: Infinity,
            side: 'server',
          });
          raw.on('data', (chunk) => {
            beating.heard(meter.read(chunk).hasMessage);
          });
        }

        socket.on(
          'ping',
          closingPongOf(socket, {
            raw,
            masks: false,
            hasFailed: () => {
              return failures.has(socket);
            },
          })
        );
        socket.on('pong', (data) => {
          beating.answer(data);
        });

        // * its end, once: its one error, then its close, unclean once it failed, what a listener of
        // `error` throws dropped (spec 15.1); a stop's clear tells none
        let isEnded = false;

        const end = (code: number): void => {
          // ! a socket whose drop threw may still close after this side ended its connection
          if (isEnded) {
            return;
          }

          isEnded = true;
          beating.stop();
          meters.get(socket)?.stop();
          paces.get(socket)?.stop();
          queues.get(socket)?.clear();
          holds.get(socket)?.drop();
          // given back before its close is told, so a client that comes again on it is taken
          taken?.giveBack();

          const failure = failures.get(socket);

          if (failure !== undefined) {
            report(failure, connectionHandle);
          }

          if (connections.get(connectionHandle) === connection) {
            connections.delete(connectionHandle);
            tell(CLOSE_EVENT, [code === NORMAL_CLOSURE && failure === undefined, connectionHandle]);
          }
        };

        // ! a drop that threw left its TCP connection open: its raw socket is destroyed here, as
        // `ws`'s own terminate does (RFC 6455 §7.1.1)
        endings.set(socket, () => {
          taken?.destroy();
          end(ABNORMAL_CLOSURE);
        });
        socket.on(CLOSE_EVENT, (code) => {
          end(code);
        });

        // ! `ws` fails the connection before it emits its error, and reads nothing more: a message
        // past its bound is told as Bead's own, naming the bound and its value (spec 15.3)
        socket.on(ERROR_EVENT, (error) => {
          // `ws` reads nothing more of its socket: its listener, the meter's now, hands nothing on
          meters.get(socket)?.stop();
          fail(
            socket,
            (error as NodeJS.ErrnoException).code === WS_TOO_BIG_CODE
              ? tooBigOf(connectionHandle, { cause: error, maximumMessageBytes })
              : error
          );
        });

        socket.on(MESSAGE_EVENT, (data, isBinary) => {
          // ! a socket this side closes reads on to its peer's Close, and drops what comes
          if (closing.has(socket)) {
            return undefined;
          }

          connection.lastActivity = server.clock.Date.now();
          if (raw.on === undefined) {
            beating.heard(true);
          }

          // a text frame arrives as bytes whatever `binaryType` says
          const delivered = isBinary ? (data as Data) : decoder.decode(data as ArrayBufferView);

          // handed with the address and port of its connection, which an access refused names; held
          // behind what is held while its router paused it, ws emitting the rest of its read
          return (
            holds.get(socket)?.offer({
              clientAddress,
              credential,
              data: delivered,
              port: remotePort,
            }),
            undefined
          );
        });

        // ! a stop that began as this registered closes it with its own, going away: its snapshot of
        // the connections was taken already, or its registry cleared; reached only by an injected
        // `WebSocketServer` that delivers a connection after its `close()`, since ws takes none then
        if (!server.isOpen()) {
          void closeSocket(socket, GOING_AWAY);
        }

        // last and synchronous: a listener meets a connection already registered and wired, and before
        // any frame that arrived with the upgrade request is read; it is shown the upgrade headers
        // aside, a frozen copy, so no event carries its credential (spec 15.1)
        const upgrade: IDrawingRequest = Object.freeze({
          method: request.method,
          remoteAddress: address,
          remotePort,
          url: request.url,
        });

        tell(CONNECTION_EVENT, [Object.freeze({ request: upgrade, socket }), connectionHandle]);
      };

      return {
        clock,
        defaults: START_DEFAULTS,
        secure,
        type: TRANSPORT_WEBSOCKET,
        ...taking,

        start: async ({ address, findOpenPort, port, signal }) => {
          assertListeningAddress(address);

          // * a stop that meets this import ends the start at once: nothing is bound yet
          found ??= await createPromise<IWebSocketServerConstructor>(
            (resolve, reject) => {
              importWebSocketServer(options[WS_IMPORT]).then(resolve, reject);
            },
            { signal }
          );

          const WebSocketServer = found;

          // one address and port: an HTTP server of its own, which ws forwards `listening` and
          // `error` of, serving until it is let go
          const bind = (host: string, given: number): Promise<ITransportServerBound> => {
            return createPromise((resolve, reject) => {
              let isServing = false;
              // a head is judged by its own server: one that ends after it was let go is refused, as
              // is one that ends before the start settled
              const { onRequest, shouldUpgradeCallback } = answersOf(() => {
                return !isServing || !server.isOpen();
              });
              const http = createServer({ shouldUpgradeCallback }, onRequest);

              // * Expect ignored, no 100 and no 417: every answer here comes from its head (spec 15.2)
              ignoreExpectations(http);

              // its head within `headersTimeout`, judged each second, its 408 Node's own, and a
              // socket idle before its upgrade no longer; no time for the whole request, which an
              // upgrade has no body to need (spec 15.12)
              boundHeadOf(http, { headersTimeout });
              const listener: IListener = {
                http,
                // ! its own close timer, which `ws` arms on every close, its 1009 among them: the
                // transport's, so a peer that never answers is dropped after one bound; for
                // `Infinity`, the longest a timer holds, which Node would take for 1 ms
                instance: new WebSocketServer({
                  closeTimeout: closeTimeout === Infinity ? LONGEST_TIMER : closeTimeout,
                  // ! no subprotocol selected, whatever an upgrade offers (spec 15.2): `ws` would
                  // echo the first, claiming a protocol Bead does not speak, and write back a
                  // bearer a page passes as a subprotocol
                  handleProtocols: () => {
                    return false;
                  },
                  // behind the frame meter, which judges both first where it reads the socket;
                  // ! never without end: `ws` truncates a count to 32 bits
                  maxFragments: Math.min(maximumMessageFrames, WS_LARGEST_COUNT),
                  maxPayload: maximumMessageBytes,
                  server: http,
                }),
                stopServing: () => {
                  isServing = false;
                },
              };
              const { instance } = listener;
              let isListening = false;

              const release = (): void => {
                listeners.delete(listener);
                closeListener(listener);
              };

              listeners.add(listener);
              http.on('connect', onConnect);

              instance.on(ERROR_EVENT, (error) => {
                if (isListening) {
                  return (report(error, undefined), undefined);
                }

                release();

                return (reject(error), undefined);
              });

              instance.on('listening', () => {
                const addressInfo = instance.address();

                isListening = true;
                // a start given up meanwhile let it go already
                isServing = listeners.has(listener);

                resolve({
                  close: release,
                  port:
                    typeof addressInfo === 'object' && addressInfo !== null
                      ? addressInfo.port
                      : port,
                });
              });

              instance.on(CONNECTION_EVENT, onConnection);
              instance.on('wsClientError', onClientError);
              http.listen(given, host);
            });
          };

          let binding: Promise<ITransportServerAddress> | undefined;

          try {
            return await createPromise<ITransportServerAddress>(
              (resolve, reject) => {
                binding = listenOn(bind, { address, findOpenPort, port, signal });
                binding.then(resolve, reject);
              },
              { signal }
            );
          } catch (reason) {
            // ! its stop met it: a bind begun ends first, or its port would go on accepting once that
            // stop settled; its caller's own cancel waits for none
            if (server.isClosing()) {
              await binding?.then(noop, noop);
            }

            // an error before listening, or an abort: close what was opened, listening or not, and
            // once it listens when its address is still being bound
            for (const listener of listeners) {
              closeListener(listener);
            }

            listeners.clear();

            throw reason;
          }
        },

        stop: async () => {
          const stopped = [...listeners];

          listeners.clear();

          // first, so no connection arrives while the open ones are closing; the port is free once it
          // returns, and its callback is not awaited because it also waits on peers that never
          // upgraded; ws leaves open the server it was given
          for (const { http, instance, stopServing } of stopped) {
            stopServing();
            instance.close();
            http.close();
            http.closeIdleConnections();
          }

          await Promise.all(
            connections
              .values()
              .map(({ socket }) => {
                return closeSocket(socket, GOING_AWAY);
              })
              .toArray()
          );
        },

        close: ({ socket }) => {
          return closeSocket(socket, NORMAL_CLOSURE);
        },

        // ! ws stops its socket, and emits what it already parsed of the read under way, which the
        // hold keeps in order; a socket closing reads on, paused no more
        pause: ({ socket }) => {
          if (closing.has(socket)) {
            return;
          }

          holds.get(socket)?.pause();
          socket.pause?.();
          meters.get(socket)?.pause();
        },
        // what it held handed on from a microtask, its socket read again once nothing is held
        resume: ({ socket }) => {
          holds.get(socket)?.resume();
        },

        // what each socket holds that it has not taken yet, all together and the most one holds,
        // under its ceiling; the places upgrades hold, the busiest address's under its own; and the
        // bytes of messages partway, under the budget
        gauges: () => {
          let unsentBytes = 0;
          let largestUnsentBytes = 0;
          let largestAddressConnections = 0;

          for (const { socket } of connections.values()) {
            const unsent = unsentOf(socket);

            unsentBytes += unsent;
            largestUnsentBytes = Math.max(largestUnsentBytes, unsent);
          }

          for (const held of perAddress.values()) {
            largestAddressConnections = Math.max(largestAddressConnections, held);
          }

          return gaugesOf({
            ceilings: {
              connections: maximumConnections,
              largestAddressConnections: maximumConnectionsPerAddress,
              largestUnsentBytes: maximumUnsentBytes,
              messageBytes: messageBytesBudget,
            },
            counts: {
              largestAddressConnections,
              largestUnsentBytes,
              messageBytes: budget.held,
              unsentBytes,
            },
          });
        },

        // a credential given here is not carried: nothing is toward a client, and the router fails a
        // command that presents one before it goes, DESTINATION_UNREACHABLE (decision 0032)
        send: ({ data }, connection) => {
          const { socket } = connection;

          return createPromise((resolve) => {
            // `ReadyState` keeps the WebSocket numbering, so its OPEN is the socket's
            if (socket.readyState !== ReadyState.OPEN) {
              return (resolve(), undefined);
            }

            const bytes = bytesOf(data);

            // ! the backstop judged before it goes: what waits for the socket never passes it, and the
            // envelope is one the transport had, lost with the connection (spec 15.12)
            if (unsentOf(socket) + bytes > maximumUnsentBytes) {
              drop(
                connection,
                `what waits for its socket would pass maximumUnsentBytes, ${byteCountOf(maximumUnsentBytes)}`
              );

              return (resolve(), undefined);
            }

            // behind what its queue holds, its ping going ahead of it (spec 15.3)
            queues.get(socket)?.send(data, bytes);
            paces.get(socket)?.hand(bytes);

            return (resolve(), undefined);
          });
        },
      };
    }
  );
};
