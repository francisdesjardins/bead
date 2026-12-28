import { EventEmitter } from 'node:events';
import type { Server } from 'node:http';
import { WebSocketServer } from 'ws';
import type {
  TransportServerConnectionHandle,
  TransportServerEventMap,
} from '../../transport/transport-server';
import type {
  IIncomingMessageLike,
  IServerSocketLike,
  IWebSocketServerConstructor,
  WebSocketTransportServer,
} from '../websocket-transport-server';

/**
 * A `WebSocketServer` a test scripts by hand, for the branches a real one does not take on demand:
 * an error after listening, one before it, a peer that never answers a close, a close that throws.
 * The transport's HTTP server, which it is given, records its listen arguments without opening a
 * socket; its `listening` and its `error` are what the test scripts, as `ws` forwards them.
 */

interface IFakeWebSocketServerEvents {
  connection: [socket: IServerSocketLike, request: IIncomingMessageLike];
  error: [error: Error];
  listening: [];
  wsClientError: [error: Error, socket: object, request: IIncomingMessageLike];
}

export interface IFakeSocket extends IServerSocketLike {
  closeCodes: number[];
  /** What the peer sends, or does: `message`, `pong`, `close`. */
  hear(event: string, ...params: unknown[]): void;
  /** The pings the socket was asked to send. */
  pings: number;
  /** What the socket was asked to send, in order. */
  sent: unknown[];
  wasTerminated: boolean;
}

export const createFakeSocket = (behaviour?: {
  onClose?: 'answer' | 'ignore' | 'throw';
  /** Whether the peer answers a ping; it does not by default. */
  onPing?: 'answer' | 'ignore';
  /** A terminate that throws, as a socket an application gives may: the socket never closes. */
  onTerminate?: 'throw';
}) => {
  const emitter = new EventEmitter();
  const socket: IFakeSocket = {
    binaryType: 'nodebuffer',
    closeCodes: [],
    readyState: 1,
    wasTerminated: false,
    hear: (event, ...params) => {
      emitter.emit(event, ...params);
    },
    close: (code) => {
      socket.closeCodes.push(code ?? 1005);
      if (behaviour?.onClose === 'throw') {
        throw new Error('close refused');
      }
      if (behaviour?.onClose !== 'ignore') {
        emitter.emit('close', code ?? 1005);
      }
    },
    on: (event: string, listener: (...params: never[]) => void) => {
      return emitter.on(event, listener as (...params: unknown[]) => void);
    },
    once: (event: string, listener: () => void) => {
      return emitter.once(event, listener);
    },
    ping: (data) => {
      socket.pings += 1;
      if (behaviour?.onPing === 'answer') {
        emitter.emit('pong', data);
      }
    },
    pings: 0,
    send: (data) => {
      socket.sent.push(data);
    },
    sent: [],
    terminate: () => {
      socket.wasTerminated = true;
      if (behaviour?.onTerminate === 'throw') {
        throw new Error('terminate refused');
      }
      emitter.emit('close', 1006);
    },
  };
  return socket;
};

/**
 * `address` is what the server reports once listening: an object for a port, as `ws` gives on TCP,
 * or a string or `null`, as Node gives for a pipe or a server not listening.
 */
export const createFakeWebSocketServer = (options?: {
  address?: { address: string; port: number } | string | null;
}) => {
  // each instance keeps the options it was built with
  const instances: (EventEmitter<IFakeWebSocketServerEvents> & {
    closeCount: number;
    listened: unknown[] | undefined;
    options: unknown;
  })[] = [];
  const reported =
    options === undefined || !('address' in options)
      ? { address: '127.0.0.1', port: 50_000 }
      : options.address;

  // a function rather than an arrow, since the transport calls it with `new`; it forwards the
  // `error` of the server it is given, as `ws` does, its `listening` the test's to tell
  const FakeWebSocketServer = function (serverOptions: unknown) {
    const emitter = Object.assign(new EventEmitter<IFakeWebSocketServerEvents>(), {
      closeCount: 0,
      listened: undefined as unknown[] | undefined,
      options: serverOptions,
    });
    const { server: http } = serverOptions as { server: Server };

    // ! a scripted port is no TCP reservation: real binds race the errors the test tells by hand
    http.listen = (port?: unknown, host?: unknown) => {
      emitter.listened = [port, host];
      return http;
    };
    instances.push(emitter);
    http.on('error', (error) => {
      emitter.emit('error', error);
    });
    return Object.assign(emitter, {
      address: () => {
        return reported;
      },
      close: () => {
        emitter.closeCount += 1;
      },
    });
  } as unknown as IWebSocketServerConstructor;

  // the request of an upgrade taken, from `socket`
  const requestOf = (socket: IIncomingMessageLike['socket']): IIncomingMessageLike => {
    return { headers: {}, httpVersion: '1.1', rawHeaders: [], socket };
  };

  /**
   * A connection from `10.0.0.1`, on `remotePort`, 40,000 unless it says, its upgraded socket `raw`
   * where it gives one: the handle `server` drew for it, as its `connection` event tells it, never
   * one the test predicts.
   */
  const connect = (
    socket: IServerSocketLike,
    {
      raw = {},
      remotePort = 40_000,
      server,
    }: {
      raw?: IIncomingMessageLike['socket'];
      remotePort?: number;
      server: WebSocketTransportServer;
    }
  ): TransportServerConnectionHandle => {
    const request = requestOf(Object.assign(raw, { remoteAddress: '10.0.0.1', remotePort }));
    let drawn: TransportServerConnectionHandle | undefined;
    const listener = (...params: TransportServerEventMap['connection']) => {
      [, drawn] = params;
    };

    server.on('connection', listener);
    instances.at(-1)?.emit('connection', socket, request);
    server.off('connection', listener);

    if (drawn === undefined) {
      throw new Error('the transport took no connection');
    }

    return drawn;
  };

  /** A connection whose TCP socket was torn down before the server saw it: it reports no address. */
  const connectGone = (socket: IServerSocketLike) => {
    const request = requestOf({});
    instances.at(-1)?.emit('connection', socket, request);
  };

  /** The instance at `index`, once the transport built it. */
  const builtAt = async (index: number) => {
    for (let turn = 0; instances[index] === undefined && turn < 1_000; turn += 1) {
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
    }

    return instances[index];
  };

  /**
   * Tells each of `count` instances, in turn from `from`, that it listens, as `ws` forwards its
   * server's `listening`, each once the transport built it: on `localhost`, two, `127.0.0.1` then
   * `::1`.
   */
  const listenEach = async (count: number, from = 0) => {
    for (let index = from; index < from + count; index += 1) {
      (await builtAt(index))?.emit('listening');
    }
  };

  return { builtAt, connect, connectGone, FakeWebSocketServer, instances, listenEach, requestOf };
};

/**
 * `ws`'s own `WebSocketServer`, its HTTP server binding as it would on every address but `refused`,
 * where its listen fails with `error` instead, as a bind fails for want of an address: what a
 * scripted server cannot give, a real port that a real client reaches.
 */
export const createRefusingWebSocketServer = (refused: string, error: Error) => {
  // a function rather than an arrow, since the transport calls it with `new`
  return function (serverOptions: { maxPayload?: number | undefined; server: Server }) {
    const { server: http } = serverOptions;
    const listen = http.listen.bind(http) as (port: number, host: string) => Server;

    http.listen = ((port: number, host: string) => {
      if (host !== refused) {
        return listen(port, host);
      }

      // as Node tells a bind refused: after the listen returned
      process.nextTick(() => {
        http.emit('error', error);
      });

      return http;
    }) as Server['listen'];

    return new WebSocketServer(serverOptions);
  } as unknown as IWebSocketServerConstructor;
};
