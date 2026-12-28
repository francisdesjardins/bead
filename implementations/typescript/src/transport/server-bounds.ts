// ── Server bounds ─────────────────────────────────────────────────────────────

// dependencies

import { type IClock, LONGEST_TIMER, type TimeoutId } from '../runtime/clock';
import { GenericError, ProgrammerError } from './errors';
import { laterTask } from '../runtime/later-task';
import { writtenOf } from '../runtime/written-of';

// interfaces

/**
 * What waits for one socket, held to a pace: told of each envelope handed to the socket, and
 * stopped once the socket is gone.
 */
export interface ISendPace {
  /** An envelope of `bytes` handed to the socket: its deadline moved, its check armed. */
  hand(bytes: number): void;
  /** Nothing more is judged: the socket is gone, or done. */
  stop(): void;
}

/**
 * The answers one socket carries at once and still holds, in the order it was handed them: each a
 * place its pace takes as it begins to judge, and leaves as it stops.
 */
export type SendQueue = Set<object>;

/** What a pace hears of what it judges. */
export interface ISendPaceHooks {
  clock: IClock;
  /** What waits passed its deadline: told once. */
  late: () => void;
  /** The answers its socket carries beside what it judges, over HTTP; none otherwise. */
  queue?: SendQueue | undefined;
  /** What waits for the socket right now, in bytes. */
  unsent: () => number;
}

/** What a socket's pace is held to: the slowest it may take what waits, past a grace. */
export interface ISendPaceOptions {
  /** The slowest, in bytes a second, a socket may take what waits for it; 0 holds none. */
  minimumSendBytesPerSecond: number;
  /** The least time, in milliseconds, an envelope is given to be taken. */
  sendGracePeriod: number;
}

/**
 * The part of Node's HTTP server whose own bounds hold a request's head, which `node:http`'s and
 * `node:https`'s have and `node:http2`'s has not.
 */
export interface IHeadBoundServerLike {
  connectionsCheckingInterval?: number | undefined;
  headersTimeout?: number | undefined;
  keepAliveTimeout?: number | undefined;
  keepAliveTimeoutBuffer?: number | undefined;
  requestTimeout?: number | undefined;
}

/** The part of an HTTP/2 stream an idle bound reads: Node's `Http2Stream`. */
export interface IBoundStreamLike {
  once(event: 'close' | 'finish', listener: () => void): unknown;
}

/** The part of a response `onWritten` hears: Node's, and HTTP/2's compatibility one. */
export interface IWrittenResponseLike {
  on(event: 'finish', listener: () => void): unknown;
  readonly writableFinished: boolean;
}

/** The part of an HTTP/2 session an idle bound holds: Node's `Http2Session`. */
export interface ISessionLike {
  close(): unknown;
  destroy(): unknown;
  on(event: 'stream', listener: (stream: IBoundStreamLike) => void): unknown;
  once(event: 'close', listener: () => void): unknown;
  /** Its socket, whose addresses and ports Node lets read, and no more. */
  readonly socket?: SocketName | undefined;
}

/** What names a socket: the address and the port of both its ends. */
type SocketName = Pick<
  IPeerSocketLike,
  'localAddress' | 'localPort' | 'remoteAddress' | 'remotePort'
>;

// the part of an HTTP/2 stream `resetOn` reads and closes: Node's `Http2Stream`, its `state` and
// `close(code)` documented
interface IResettableStreamLike {
  readonly closed?: boolean | undefined;
  readonly destroyed?: boolean | undefined;
  readonly state?: { readonly localClose?: number; readonly remoteClose?: number } | undefined;
  close(code?: number): void;
  once(event: 'close' | 'finish', listener: () => void): unknown;
}

/** The part of a socket a TLS server hands its `connection` and `secureConnection`. */
export interface IPeerSocketLike {
  readonly localAddress?: string | undefined;
  readonly localPort?: number | undefined;
  readonly remoteAddress?: string | undefined;
  readonly remotePort?: number | undefined;
  destroy(): unknown;
  once(event: 'close', listener: () => void): unknown;
}

/**
 * The part of Node's TLS server whose handshakes an idle bound times: `node:https`'s, and
 * `node:http2`'s secure one.
 */
export interface IHandshakeServerLike {
  on(
    event: 'connection' | 'secureConnection',
    listener: (socket: IPeerSocketLike) => void
  ): unknown;
  setSecureContext(context: unknown): unknown;
  /** `node:http2`'s alone, under TLS or in clear. */
  updateSettings?(settings: unknown): unknown;
}

/** The part of a socket a kept socket's bound reads and ends: Node's `net.Socket`. */
export interface IKeptSocketLike {
  readonly bytesRead: number;
  readonly bytesWritten: number;
  readonly timeout?: number | undefined;
  destroy(): unknown;
  once(event: 'close', listener: () => void): unknown;
}

/** The part of a request a kept socket's bound reads: Node's `IncomingMessage`. */
interface IKeptRequestLike {
  readonly complete?: boolean;
  readonly httpVersionMajor?: number;
  readonly socket?: object | null;
  once(event: 'end', listener: () => void): unknown;
}

/** The span between two heads of a kept socket, begun at the first: its timer, once one is armed. */
interface IKeptSpan {
  timer: TimeoutId | undefined;
}

/** An answer a kept socket's bound follows: Node's `IncomingMessage` and its `ServerResponse`. */
export interface IFollowedAnswer {
  readonly request: object;
  readonly response: object;
}

/** The part of Node's HTTP server a kept socket's bound hears: each request, and its answer's end. */
interface IKeptServerLike {
  on(event: 'request', listener: (request: object, response: object) => void): unknown;
}

/** How long, in milliseconds, a server waits for a head, and the clock its timers run on. */
export interface IHeadBoundOptions {
  /** How long a TLS handshake or a head may take, and a socket go from its open with no head. */
  headersTimeout: number;
  /** How long a socket may go past an answer, or a session with none under way, with no head. */
  keepAliveTimeout: number;
  /** Its stack's platform clock, whatever clock the server is given. */
  platform: IClock;
}

/** What bounds a session: its idle span, and what finds its socket by its name. */
export interface ISessionBoundOptions extends Pick<
  IHeadBoundOptions,
  'keepAliveTimeout' | 'platform'
> {
  readonly socketOf?: ((name: string) => IPeerSocketLike | undefined) | undefined;
}

/** The part of a socket Node hands its server's `clientError`: Node's `net.Socket`. */
export interface IClientErrorSocketLike {
  readonly writable: boolean;
  destroy(error?: Error): unknown;
  write(data: string): unknown;
}

/** The part of Node's HTTP server that tells its parser's refusals: its `clientError`. */
export interface IClientErrorServerLike {
  on(
    event: 'clientError',
    listener: (error: Error, socket: IClientErrorSocketLike) => void
  ): unknown;
}

/**
 * The part of a socket an answer written before its request's body is whole closes in stages:
 * Node's `net.Socket`.
 */
export interface ILingeringSocketLike {
  destroy(): unknown;
  once(event: 'close' | 'end', listener: () => void): unknown;
  removeListener(event: 'finish', listener: () => unknown): unknown;
}

// constants

/** The connections a server holds at once, by default, at an HTTP or a WebSocket address. */
export const MAXIMUM_CONNECTIONS = 10_000;

/** The connections one address holds at once, by default, at an HTTP or a WebSocket address. */
export const MAXIMUM_CONNECTIONS_PER_ADDRESS = 64;

/**
 * The slowest, by default, a socket may take what waits for it once its grace passed: 240 bytes a
 * second, Kestrel's `MinResponseDataRate` (spec 15.12).
 */
export const MINIMUM_SEND_BYTES_PER_SECOND = 240;

/** The least time, by default, an envelope is given to be taken by its socket: 5 seconds. */
export const SEND_GRACE_PERIOD = 5_000;

/** How long, by default, a request's head may take to come whole: 30 seconds (spec 15.12). */
export const HEADERS_TIMEOUT = 30_000;

/**
 * The bytes a WebSocket server holds of messages partway, by default, across its connections:
 * 256 MiB (spec 15.12).
 */
export const MESSAGE_BYTES_BUDGET = 268_435_456;

/** The frames of one WebSocket message, by default, the first among them (spec 15.3). */
export const MAXIMUM_MESSAGE_FRAMES = 16_384;

// the range of a message bound (spec 15.3): from spec 12.2's smallest envelope, on a transport built
// alone, to its largest
const SMALLEST_MESSAGE_BYTES = 64;
const LARGEST_MESSAGE_BYTES = 1_073_741_823;

/** How long a WebSocket message comes, by default, before its rate is held: 5 seconds. */
export const BODY_GRACE_PERIOD = 5_000;

/**
 * The slowest a WebSocket message may come, by default, once its grace passed: 240 bytes of
 * payload a second, Kestrel's `MinRequestBodyDataRate` (spec 15.12).
 */
export const MINIMUM_BODY_BYTES_PER_SECOND = 240;

/**
 * How long a socket closed in stages reads on and drops what still comes once its write side ended,
 * unless its client closes first: 2 seconds, as Apache httpd lingers (RFC 9112 §9.6).
 */
export const LINGER_MILLISECONDS = 2_000;

// how often what waits for a socket, and a server's heads, are judged
const CHECK_MILLISECONDS = 1_000;

// the `keepAliveTimeout` of a server of Node's given none
const NODE_KEEP_ALIVE_TIMEOUT = 5_000;

// what follows the answers of each server whose kept sockets are bound
const followers = new WeakMap<object, (answer: IFollowedAnswer) => void>();

// what Node's HTTP server answers each refusal of its parser's with, by its code, 400 for any
// other, as its `socketOnError` writes it when no listener hears `clientError`
const PARSER_REFUSALS: Readonly<Record<string, string>> = Object.freeze({
  ERR_HTTP_REQUEST_TIMEOUT: '408 Request Timeout',
  HPE_CHUNK_EXTENSIONS_OVERFLOW: '413 Payload Too Large',
  HPE_HEADER_OVERFLOW: '431 Request Header Fields Too Large',
});

// HTTP/2's error code of a stream closed with nothing wrong (RFC 9113 §7)
const NO_ERROR = 0x0;

// the turns of the event loop `resetOn` checks a stream in before it checks on a timer
const RESET_TURNS = 16;

// how often `resetOn` checks a stream once those turns passed, in milliseconds
const RESET_CHECK_MILLISECONDS = 50;

// helpers

/**
 * `value` held as a count: a whole number above 0, or from 0 where `mayBeNone` says 0 holds none;
 * any other is a {@link ProgrammerError} naming the option `name`.
 */
export const assertCount = (
  name: string,
  { mayBeNone = false, value }: { mayBeNone?: boolean; value: unknown }
): number => {
  if (!Number.isSafeInteger(value) || (value as number) < (mayBeNone ? 0 : 1)) {
    throw new ProgrammerError(
      `${name} is a whole number${mayBeNone ? '' : ' above 0'}, not ${writtenOf(value)}`
    );
  }

  return value as number;
};

/**
 * `value` held as a WebSocket's message bound (spec 15.3): a whole number from `minimum`, 64 unless
 * given, to 1,073,741,823, spec 12.2's largest envelope; any other is a {@link ProgrammerError}
 * naming the option `name`, its range and the value. A side given its router's limits holds it from
 * their `maximumEnvelopeBytes`.
 */
export const assertMessageBytes = (
  name: string,
  { minimum = SMALLEST_MESSAGE_BYTES, value }: { minimum?: number; value: unknown }
): number => {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < minimum ||
    value > LARGEST_MESSAGE_BYTES
  ) {
    throw new ProgrammerError(
      `${name} is a whole number from ${String(minimum)} to ${String(LARGEST_MESSAGE_BYTES)}, not ${writtenOf(value)}`
    );
  }

  return value;
};

/**
 * A connection dropped behind a bound, as its server reports it on `error` (spec 15.1, 15.12): its
 * handle, then `why`, which names the bound in the spec's spelling and its value.
 */
export const droppedOf = (connectionHandle: string, why: string): GenericError => {
  return new GenericError(`${connectionHandle} is dropped: ${why}`);
};

/**
 * Why a connection whose socket held what waits for it past its deadline is dropped, naming the
 * pace's bounds in the spec's spelling and their values (spec 15.12).
 */
export const lateOf = ({
  minimumSendBytesPerSecond,
  sendGracePeriod,
}: ISendPaceOptions): string => {
  return `what waits for its socket was not taken by its deadline, at minimumSendBytesPerSecond ${String(minimumSendBytesPerSecond)} past sendGracePeriod ${String(sendGracePeriod)} ms`;
};

// a socket's name, both its ends (RFC 9293 §3.4): two open sockets share their peer's address and
// port where each is to another address of their server
const nameOf = ({
  localAddress,
  localPort,
  remoteAddress,
  remotePort,
}: SocketName): string | undefined => {
  return remoteAddress === undefined || remotePort === undefined
    ? undefined
    : [remoteAddress, remotePort, localAddress, localPort].join('|');
};

// what each stream of a bounded session is over by, sooner than its close
const overs = new WeakMap<object, () => void>();

// a timer that keeps no process alive: a browser's has no `unref`
const unrefOf = (timer: TimeoutId): TimeoutId => {
  (timer as { unref?: () => unknown }).unref?.();

  return timer;
};

/**
 * Sets the bounds Node's HTTP server holds a request's head to, before it listens: its head within
 * `headersTimeout`, judged each second; its `keepAliveTimeout`, which each answer hints, the same
 * unless given (spec 15.12); and no time for the whole request, a body's rate being the
 * transport's own. A server without them, `node:http2`'s in clear, is left as it is; its secure one
 * with `allowHTTP1` has them, and is set alike. A server the application gave another
 * `keepAliveTimeout` is a {@link ProgrammerError}, never set over in silence.
 */
export const boundHeadOf = (
  server: IHeadBoundServerLike,
  {
    headersTimeout,
    keepAliveTimeout = headersTimeout,
  }: Pick<IHeadBoundOptions, 'headersTimeout'> & Partial<IHeadBoundOptions>
): void => {
  if (typeof server.headersTimeout !== 'number') {
    return;
  }

  const { keepAliveTimeout: given = NODE_KEEP_ALIVE_TIMEOUT } = server;

  if (given !== NODE_KEEP_ALIVE_TIMEOUT && given !== keepAliveTimeout) {
    throw new ProgrammerError(
      `the server createServer built has a keepAliveTimeout of ${writtenOf(given)}, where ${writtenOf(keepAliveTimeout)} holds: give it as the option keepAliveTimeout`
    );
  }

  server.headersTimeout = headersTimeout;
  // ! Node adds its buffer to it, and a timer past the longest fires at once
  server.keepAliveTimeout = Math.min(keepAliveTimeout, LONGEST_TIMER - CHECK_MILLISECONDS);
  server.requestTimeout = 0;
  server.connectionsCheckingInterval = CHECK_MILLISECONDS;
};

/**
 * Holds an HTTP/1.1 socket kept past an answer to `keepAliveTimeout` for the first byte of its next
 * head, a check late, nothing written (spec 15.12). A socket that read something within it has
 * `headersTimeout` more, a check late again: a head begun has come whole or had its 408 by then, and
 * empty lines alone (RFC 9112 §2.2) end there, since Node tells no head's first byte. Set after
 * {@link boundHeadOf}. Its timers run on `platform` and keep no process alive.
 */
export const boundKeptOf = (
  server: IHeadBoundServerLike,
  { headersTimeout, keepAliveTimeout, platform }: IHeadBoundOptions
): void => {
  if (typeof server.headersTimeout !== 'number') {
    return;
  }

  // ! Node's own time on a kept socket ends a head begun in time, and moves at each read, an empty
  // line's too: it is put past a head's 408, where it ends only what the timers below were not told
  const span = Math.min(keepAliveTimeout + headersTimeout + 2 * CHECK_MILLISECONDS, LONGEST_TIMER);

  server.keepAliveTimeoutBuffer = span - (server.keepAliveTimeout ?? 0);

  const kept = new WeakMap<IKeptSocketLike, IKeptSpan>();
  const followed = new WeakSet<object>();

  // ! `take` and `idle` stand apart from the listeners of a request: a timer, or the socket's own
  // listener, made among them would hold that request, and the body it read, as long as its socket
  const take = (socket: IKeptSocketLike): IKeptSpan => {
    const last = kept.get(socket);
    const next: IKeptSpan = { timer: undefined };

    if (last === undefined) {
      socket.once('close', () => {
        platform.clearTimeout(kept.get(socket)?.timer);
        kept.delete(socket);
      });
    } else {
      platform.clearTimeout(last.timer);
    }

    kept.set(socket, next);

    return next;
  };

  // times a socket from its answer's end, `bytesRead` what it had read with its request, `silence`
  // what it has for its next read
  const idle = (
    socket: IKeptSocketLike,
    {
      bytesRead,
      current,
      silence = keepAliveTimeout,
    }: { readonly bytesRead: number; readonly current: IKeptSpan; readonly silence?: number }
  ): void => {
    // * Node times a socket once its last answer ended, none pipelined behind it; a body read to
    // its end after a later request is told times nothing
    if (socket.timeout !== span || kept.get(socket) !== current) {
      return;
    }

    const { bytesWritten } = socket;

    const wait = (milliseconds: number, past: () => void): void => {
      current.timer = unrefOf(
        platform.setTimeout(
          () => {
            // ! a head read whole takes Node's time off, an upgrade's among them, and an answer
            // no event told moves what its socket wrote
            if (socket.timeout === span && socket.bytesWritten === bytesWritten) {
              past();
            }
          },
          Math.min(milliseconds, LONGEST_TIMER)
        )
      );
    };

    const end = (): void => {
      socket.destroy();
    };

    wait(silence + CHECK_MILLISECONDS, () => {
      if (socket.bytesRead === bytesRead) {
        end();
      } else {
        wait(headersTimeout + CHECK_MILLISECONDS, end);
      }
    });
  };

  const follow = (answer: IFollowedAnswer): void => {
    const request = answer.request as IKeptRequestLike;
    const response = answer.response as { once(event: 'close', listener: () => void): unknown };
    const socket = request.socket as IKeptSocketLike | null | undefined;

    if (
      request.httpVersionMajor !== 1 ||
      socket === undefined ||
      socket === null ||
      followed.has(response)
    ) {
      return;
    }

    followed.add(response);

    const current = take(socket);

    // what the socket had read with this request whole: past it, a head's bytes or an empty line's
    let { bytesRead } = socket;
    let isWhole = false;
    let isOwed = false;

    // ! a route that stops reading its body hears no `end`, so Node's parser is asked too, each half
    // second to keep within 15.12's 2 seconds. A head begun since that body's end is not told from
    // it: the socket has a head's time where that is the longer
    const ask = (): void => {
      if (kept.get(socket) !== current) {
        return;
      }

      if (request.complete === false) {
        current.timer = unrefOf(platform.setTimeout(ask, CHECK_MILLISECONDS / 2));

        return;
      }

      // ! a timer that fired still holds its callback, and this request with it: `idle` puts none in
      // its place on a socket upgraded meanwhile
      current.timer = undefined;
      isOwed = false;
      idle(socket, {
        bytesRead: socket.bytesRead,
        current,
        silence: Math.max(keepAliveTimeout, headersTimeout),
      });
    };

    // ! a request with no body, or its body in its head's read, is whole once Node's parser returns:
    // its `end` waits for a reader, the answer's end at the latest, and what came between is no
    // longer told from it
    queueMicrotask(() => {
      isWhole = request.complete === true;
    });
    request.once('end', () => {
      if (!isWhole) {
        isWhole = true;
        ({ bytesRead } = socket);
      }

      if (isOwed) {
        platform.clearTimeout(current.timer);
        idle(socket, { bytesRead, current });
      }
    });
    response.once('close', () => {
      // ! a route may answer before its request's body is whole, and read on: until it is, Node's
      // own time holds the socket, moved by each read of that body
      isOwed = !isWhole && request.complete === false;

      if (isOwed) {
        ask();
      } else {
        idle(socket, { bytesRead: isWhole ? bytesRead : socket.bytesRead, current });
      }
    });
  };

  followers.set(server, follow);
  (server as unknown as IKeptServerLike).on('request', (request, response) => {
    follow({ request, response });
  });
};

/**
 * Follows an answer `server`'s `request` event does not tell, one an application's own
 * `checkContinue` or `checkExpectation` listener writes, for the bound {@link boundKeptOf} set.
 */
export const followAnswerOf = (server: object, answer: IFollowedAnswer): void => {
  followers.get(server)?.(answer);
};

/**
 * Holds an HTTP/2 session with no answer under way to `keepAliveTimeout` (spec 15.12): its time runs
 * from the call, stops at each stream it opens, and runs again in full once its last stream has
 * written its answer whole or closed, a stream reset among them; a PING or a SETTINGS moves
 * nothing. Past its time, the session closes, its GOAWAY Node's own, and is destroyed
 * {@link LINGER_MILLISECONDS} later unless it closed by then, the socket `socketOf` finds with it.
 * Its timers run on `platform` and keep no process alive.
 */
export const boundSessionOf = (
  session: ISessionLike,
  { keepAliveTimeout, platform, socketOf }: ISessionBoundOptions
): void => {
  // read while its socket is open: a socket gone has no name
  const name = nameOf(session.socket ?? {});
  // ! each stream's end is heard once, on every path: one left open keeps the session for ever
  const open = new Set<IBoundStreamLike>();
  let idle: TimeoutId | undefined;
  let linger: TimeoutId | undefined;
  let isClosed = false;

  const arm = (): void => {
    idle = unrefOf(
      platform.setTimeout(() => {
        idle = undefined;
        session.close();
        linger = unrefOf(
          platform.setTimeout(() => {
            linger = undefined;
            session.destroy();

            // ! a session destroyed waits for the write its socket holds, which a client that reads
            // nothing never takes
            if (name !== undefined) {
              socketOf?.(name)?.destroy();
            }
          }, LINGER_MILLISECONDS)
        );
      }, keepAliveTimeout)
    );
  };

  session.on('stream', (stream) => {
    open.add(stream);
    platform.clearTimeout(idle);
    idle = undefined;

    const over = (): void => {
      if (open.delete(stream) && open.size === 0 && !isClosed && linger === undefined) {
        arm();
      }
    };

    overs.set(stream, over);
    stream.once('close', over);
    // ! Node's compatibility response ends by an empty frame of its own, which waits for a window
    // that is full, so an answer written whole may never close its stream: it is over once written
    stream.once('finish', over);
  });
  session.once('close', () => {
    isClosed = true;
    platform.clearTimeout(idle);
    platform.clearTimeout(linger);
    idle = undefined;
    linger = undefined;
  });
  arm();
};

/**
 * The stream of `response` answers no more, though its reset waits behind what its socket holds:
 * its session's idle span runs as from its close. An answer over HTTP/1.1 has none.
 */
export const streamOver = (response: object): void => {
  const { stream } = response as { readonly stream?: object };

  if (stream !== undefined) {
    overs.get(stream)?.();
  }
};

/**
 * Tells `written` once `response` was written whole: its own `finish`, and over HTTP/2 its stream's
 * too, since Node emits the response's from the stream's `close`, which a full window holds back.
 * Told twice there, it is judged by the response's `writableFinished`.
 */
export const onWritten = (response: IWrittenResponseLike, written: () => void): void => {
  const { stream } = response as { readonly stream?: Partial<IBoundStreamLike> };
  const judge = (): void => {
    // ! a stream's reset ends its response by `finish` too, what it held unwritten
    if (response.writableFinished) {
      written();
    }
  };

  response.on('finish', judge);
  stream?.once?.('finish', judge);
};

/**
 * Holds each TLS handshake on `server` to `headersTimeout` (spec 15.12): a socket whose handshake
 * has not ended by then is destroyed, nothing written. A socket is told from its `connection` to
 * its `secureConnection` by its addresses and ports, which no two open sockets share. A server
 * that is not under TLS, which has no `setSecureContext`, has none to hold. Its timers run on
 * `platform` and keep no process alive. Gives what finds the open socket of a name once its
 * handshake ended, or, over HTTP/2 in clear, once it opened.
 */
export const boundHandshakeOf = (
  server: object,
  { headersTimeout, platform }: Pick<IHeadBoundOptions, 'headersTimeout' | 'platform'>
): ((name: string) => IPeerSocketLike | undefined) => {
  const opened = new Map<string, IPeerSocketLike>();
  const socketOf = (name: string): IPeerSocketLike | undefined => {
    return opened.get(name);
  };

  const keep = (key: string, socket: IPeerSocketLike): void => {
    opened.set(key, socket);
    socket.once('close', () => {
      if (opened.get(key) === socket) {
        opened.delete(key);
      }
    });
  };

  const secure = server as IHandshakeServerLike;
  const { setSecureContext, updateSettings } = server as Partial<IHandshakeServerLike>;

  if (typeof setSecureContext !== 'function') {
    // * a server of HTTP/1.1 alone opens no session, whose bound would look for its socket
    if (typeof updateSettings === 'function') {
      secure.on('connection', (socket) => {
        const key = nameOf(socket);

        if (key !== undefined) {
          keep(key, socket);
        }
      });
    }

    return socketOf;
  }

  const pending = new Map<string, TimeoutId>();

  const settle = (key: string): void => {
    platform.clearTimeout(pending.get(key));
    pending.delete(key);
  };

  secure.on('connection', (socket) => {
    const key = nameOf(socket);

    // * a socket gone before it is read has no peer to wait for
    if (key === undefined) {
      return;
    }

    const timer = unrefOf(
      platform.setTimeout(() => {
        pending.delete(key);
        socket.destroy();
      }, headersTimeout)
    );

    pending.set(key, timer);
    // its own timer alone: once it is gone, another socket may come from its address and port
    socket.once('close', () => {
      if (pending.get(key) === timer) {
        settle(key);
      }
    });
  });
  secure.on('secureConnection', (socket) => {
    const key = nameOf(socket);

    if (key !== undefined) {
      settle(key);
      keep(key, socket);
    }
  });

  return socketOf;
};

/**
 * Lets the answer under way on a socket end when Node's parser refuses what comes behind a request
 * that asked its connection closed, `HPE_CLOSED_CONNECTION`: Node would write a bare 400 in its
 * place, its request already handed on, where the answer goes and Node closes its socket behind it
 * (RFC 9112 §9.6). Every other refusal of the parser's is answered as Node answers it. A server
 * without a head's bounds, `node:http2`'s, is left as it is.
 */
export const answerBeforeClose = (server: IHeadBoundServerLike & IClientErrorServerLike): void => {
  if (typeof server.headersTimeout !== 'number') {
    return;
  }

  server.on('clientError', (error, socket) => {
    // ! Node's own: the response its socket writes, `null` once none is under way
    const answer = (socket as { _httpMessage?: { _headerSent?: boolean } | null })._httpMessage;
    const code = (error as { code?: unknown }).code;
    const isUnderWay = answer !== undefined && answer !== null;

    if (code === 'HPE_CLOSED_CONNECTION' && isUnderWay) {
      return;
    }

    // * a refusal written where no answer began on the socket, then its close, as Node's own
    if (socket.writable && (!isUnderWay || answer._headerSent !== true)) {
      const refusal = typeof code === 'string' ? PARSER_REFUSALS[code] : undefined;

      socket.write(`HTTP/1.1 ${refusal ?? '400 Bad Request'}\r\nConnection: close\r\n\r\n`);
    }

    socket.destroy(error);
  });
};

/**
 * Closes `socket` in stages once the answer written on it ends (RFC 9112 §9.6): Node ends its write
 * side, and destroys it once that side is flushed, which resets a client still sending and may
 * erase the answer it has not read yet. So it reads on, dropping what comes, until its client
 * closes or {@link LINGER_MILLISECONDS} pass, on `clock`, its stack's platform clock, which bounds
 * the platform's own close.
 */
export const lingerOn = (
  socket: ILingeringSocketLike,
  response: { on(event: 'finish', listener: () => void): unknown },
  { clock }: { clock: IClock }
): void => {
  response.on('finish', () => {
    // ! Node armed the socket's destroy on its `finish`, once as it is written; `once` keeps the
    // listener's own function, so it is found and taken off
    // oxlint-disable-next-line typescript/unbound-method -- found by identity, never called here
    socket.removeListener('finish', socket.destroy);

    const timer = clock.setTimeout(() => {
      socket.destroy();
    }, LINGER_MILLISECONDS);

    // a browser's timer has no `unref`
    (timer as { unref?: () => unknown }).unref?.();
    socket.once('end', () => {
      socket.destroy();
    });
    socket.once('close', () => {
      clock.clearTimeout(timer);
    });
  });
};

/**
 * Resets `NO_ERROR` the HTTP/2 stream of an answer written before its request's body ended, once
 * the answer's last frame went, so that its client sends no more of the body and its session is
 * kept (RFC 9113 §8.1), as Kestrel's and h2's streams do. A stream whose request had ended is left
 * as it is; so is a response over HTTP/1, which has no stream. Installed as a request is taken,
 * before any answer can be written, it judges at the stream's own `finish` by what its client did,
 * never at the compatibility response's, which Node emits from the stream's `close`. It checks for
 * {@link LINGER_MILLISECONDS} at most, on `clock`, its stack's platform clock.
 */
export const resetOn = (
  response: { readonly stream?: unknown },
  { clock }: { clock: IClock }
): void => {
  const stream = response.stream as IResettableStreamLike | undefined;

  if (stream === undefined || typeof stream.once !== 'function') {
    return undefined;
  }

  let isGone = false;

  stream.once('close', () => {
    isGone = true;
  });
  // ! the stream's `finish` comes before nghttp2 wrote the last DATA frame: a close one turn later
  // sends the reset ahead of END_STREAM and loses the answer, so it waits for `localClose`. Node
  // resets by itself only a stream its server never read (`kMaybeDestroy`)
  stream.once('finish', () => {
    if (stream.state?.remoteClose === 1) {
      return undefined;
    }

    const from = clock.performance.now();
    let turns = 0;

    const check = (): void => {
      if (isGone || stream.closed === true || stream.destroyed === true) {
        return undefined;
      }

      const state = stream.state;

      if (state?.remoteClose === 1) {
        return undefined;
      }

      if (state?.localClose === 1) {
        return (stream.close(NO_ERROR), undefined);
      }

      // * past its bound, left as it is: a close before END_STREAM went would lose the answer
      if (clock.performance.now() - from >= LINGER_MILLISECONDS) {
        return undefined;
      }

      turns += 1;

      if (turns <= RESET_TURNS) {
        laterTask(check);

        return undefined;
      }

      const timer = clock.setTimeout(check, RESET_CHECK_MILLISECONDS);

      // a browser's timer has no `unref`
      (timer as { unref?: () => unknown }).unref?.();

      return undefined;
    };

    laterTask(check);

    return undefined;
  });

  return undefined;
};

// the answers each socket carries, by its HTTP/2 session or its HTTP/1.1 socket
const queues = new WeakMap<object, SendQueue>();

/**
 * The answers of the socket `response` goes by: its session's over HTTP/2, and over HTTP/1.1 its
 * socket's, which writes the answers to pipelined requests in turn. One that shows neither, a test's
 * own, has a queue of its own.
 */
export const sendQueueOf = (response: object): SendQueue => {
  // Node's own, its response's request and HTTP/2's stream
  const { req, stream } = response as {
    readonly req?: { readonly socket?: object | null };
    readonly stream?: { readonly session?: object };
  };
  const carrier = (stream === undefined ? req?.socket : stream.session) ?? response;
  const known = queues.get(carrier);

  if (known !== undefined) {
    return known;
  }

  const queue: SendQueue = new Set();

  queues.set(carrier, queue);

  return queue;
};

// definition

/**
 * Holds what waits for one socket to a pace, as Kestrel holds a response to its
 * `MinResponseDataRate` (spec 15.12): each envelope of _S_ bytes handed moves the deadline to the
 * later of now plus the longer of `sendGracePeriod` and _S_ at `minimumSendBytesPerSecond`, and the
 * deadline before plus that time. While `unsent` says something waits, it is judged each second,
 * and `late` hears once it waits past its deadline; nothing waiting, no deadline runs. The time it
 * waits behind another of its `queue` moves its deadline as much, and counts against that other
 * alone, as Kestrel holds a session's responses to one `MinResponseDataRate`. Its timer
 * runs on `clock`, its stack's platform clock, whatever clock the server is given, since it bounds
 * what the platform's socket does, as the heartbeat does (decision 0011); it keeps no process
 * alive. A rate of 0 holds none.
 */
export const createSendPace = (
  { clock, late, queue, unsent }: ISendPaceHooks,
  { minimumSendBytesPerSecond, sendGracePeriod }: ISendPaceOptions
): ISendPace => {
  let deadline: number | undefined;
  let timer: TimeoutId | undefined;
  // when it was last judged, or began to be, and whether it then waited behind another
  let judged = 0;
  let wasBehind = false;
  const place = {};

  const stop = (): void => {
    clock.clearInterval(timer);
    timer = undefined;
    deadline = undefined;
    queue?.delete(place);
  };

  const isBehind = (): boolean => {
    const [first] = queue ?? [];

    return first !== undefined && first !== place;
  };

  const check = (): void => {
    if (unsent() === 0) {
      return (stop(), undefined);
    }

    const now = clock.performance.now();

    // * the time since it was last judged is not its own where it waited behind another, the second
    // in which that other ended included
    if (deadline !== undefined && wasBehind) {
      deadline += now - judged;
    }

    judged = now;
    wasBehind = isBehind();

    if (deadline !== undefined && now > deadline) {
      stop();
      late();
    }

    return undefined;
  };

  return {
    hand: (bytes) => {
      if (minimumSendBytesPerSecond === 0) {
        return;
      }

      const now = clock.performance.now();
      const takes = (bytes * 1_000) / minimumSendBytesPerSecond;
      const earliest = now + Math.max(sendGracePeriod, takes);

      deadline = deadline === undefined ? earliest : Math.max(earliest, deadline + takes);

      if (timer === undefined) {
        queue?.add(place);
        judged = now;
        wasBehind = isBehind();
        timer = clock.setInterval(check, CHECK_MILLISECONDS);
        (timer as { unref?: () => unknown }).unref?.();
      }
    },
    stop,
  };
};
