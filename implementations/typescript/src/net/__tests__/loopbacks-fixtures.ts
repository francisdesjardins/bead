// ── Loopback fixtures ─────────────────────────────────────────────────────────

// What the twins of a client's connect to the loopback share (spec 13.4): a resolver that answers
// a localhost name elsewhere, a proxy that takes every request, and a Node where undici does not
// resolve.

// dependencies

import { once } from 'node:events';
import { createServer as createHttpServer, type IncomingMessage } from 'node:http';
import { connect, createServer as createTcpServer, type AddressInfo, type Socket } from 'node:net';
import { getGlobalDispatcher, ProxyAgent, setGlobalDispatcher } from 'undici';
import type { ITransportServer } from '../../transport/server-types';

import type { Listened } from '../../runtime/listened';

// interfaces

// an address `dns.lookup` answers with, when it is asked for all of them
interface ILookupAddress {
  address: string;
  family: number;
}

// what `dns.lookup` answers with: an error, or one address and its family, or all of them
// oxlint-disable-next-line max-params, bead/options-last -- dns.lookup's own callback, which Node calls
type Answer = (error: Error | null, address: string | ILookupAddress[], family?: number) => void;

// what `dns.lookup` is asked: its options, the family alone, or nothing but its callback
type Asked = { all?: boolean } | number | Answer;

// `dns.lookup`'s own shape
// oxlint-disable-next-line max-params, bead/options-last -- dns.lookup's own shape, which Node calls
type Lookup = (hostname: string, options: Asked, callback?: Answer) => void;

// the part of `node:dns` a test replaces: its lookup
interface IDnsLike {
  lookup: Lookup;
}

/** What a request that reached a server or a proxy said: its first line and its fields. */
export interface IHeard {
  readonly authorization: string | undefined;
  readonly host: string | undefined;
  readonly line: string;
}

interface ITestTcpSocketEvents {
  close: [hadError: boolean];
  data: [chunk: Buffer];
  end: [];
  error: [error: Error];
}

export type TestTcpSocket = Listened<Socket, ITestTcpSocketEvents>;

// constants

/** A localhost name, which no resolver may be asked for. */
export const PROBE = 'bead-probe.localhost';

/** An address of TEST-NET-1 (RFC 5737), where nothing answers: a resolver's answer for a localhost name. */
export const ELSEWHERE = '192.0.2.7';

// helpers

// a connection from `localPort` on `address`, any when none, to a listener of its own there, both
// held until disposed
const heldFrom = async (address: string, localPort?: number) => {
  const accepted = new Set<Socket>();
  const listener = createTcpServer((socket) => {
    accepted.add(socket);
    socket.on('error', () => {
      // let go as it is disposed
    });
  });
  const disposed = async (): Promise<void> => {
    for (const socket of accepted) {
      socket.destroy();
    }

    await new Promise<void>((resolve) => {
      listener.close(() => {
        resolve();
      });
    });
  };

  listener.listen(0, address);
  await once(listener, 'listening');

  const socket = connect({
    host: address,
    port: (listener.address() as AddressInfo).port,
    // * an explicit bind holds the local endpoint against a listener on Windows too
    localAddress: address,
    ...(localPort === undefined ? {} : { localPort }),
  });

  socket.on('error', () => {
    // its connect's own failure, which `once` rejects with
  });

  try {
    await once(socket, 'connect');
  } catch (error) {
    socket.destroy();
    await disposed();
    throw error;
  }

  return {
    port: socket.localPort ?? 0,
    // * let go by a reset, which leaves no TIME_WAIT on the port for a listener to meet
    release: async () => {
      socket.resetAndDestroy();
      await disposed();
    },
    [Symbol.asyncDispose]: async () => {
      socket.destroy();
      await disposed();
    },
  };
};

// whether `hostname` is a localhost name, a trailing dot or not, as the replaced resolver answers it
const isLocalhost = (hostname: string): boolean => {
  const name = hostname.toLowerCase().replace(/\.$/u, '');

  return name === 'localhost' || name.endsWith('.localhost');
};

// definition

/**
 * Node's own `dns.lookup` replaced, until disposed, by one that answers a localhost name with
 * `answer` and notes it, and hands any other name on: what `net.connect`, the global `fetch` and
 * `WebSocket` and `ws` all ask.
 */
export const replaceResolver = (answer: string = ELSEWHERE): Disposable & { asked: string[] } => {
  const dns = process.getBuiltinModule('node:dns') as unknown as IDnsLike;
  const { lookup } = dns;
  const asked: string[] = [];

  // oxlint-disable-next-line max-params, bead/options-last -- dns.lookup's own shape, which Node calls
  dns.lookup = (hostname, options, callback) => {
    if (!isLocalhost(hostname)) {
      lookup(hostname, options, callback);

      return;
    }

    asked.push(hostname);

    const done = typeof options === 'function' ? options : callback;
    const all = typeof options === 'object' && options.all === true;

    queueMicrotask(() => {
      if (all) {
        done?.(null, [{ address: answer, family: 4 }]);
      } else {
        done?.(null, answer, 4);
      }
    });
  };

  return {
    asked,
    [Symbol.dispose]: () => {
      dns.lookup = lookup;
    },
  };
};

/**
 * Node's own `dns.lookup` watched, until disposed: every name it is asked for noted, then handed on
 * to it, so that a host the URL Standard reads as an address is seen to ask no resolver.
 */
export const watchResolver = (): Disposable & { asked: string[] } => {
  const dns = process.getBuiltinModule('node:dns') as unknown as IDnsLike;
  const { lookup } = dns;
  const asked: string[] = [];

  // oxlint-disable-next-line max-params, bead/options-last -- dns.lookup's own shape, which Node calls
  dns.lookup = (hostname, options, callback) => {
    asked.push(hostname);
    lookup(hostname, options, callback);
  };

  return {
    asked,
    [Symbol.dispose]: () => {
      dns.lookup = lookup;
    },
  };
};

/**
 * A Node where the package undici does not resolve, until disposed: its module resolution, which
 * `process.getBuiltinModule('node:module')` reaches, finds none.
 */
export const withoutUndici = (): Disposable => {
  const own = Object.getOwnPropertyDescriptor(process, 'getBuiltinModule');
  const getBuiltinModule = process.getBuiltinModule.bind(process);

  process.getBuiltinModule = (id: string) => {
    return id === 'node:module'
      ? {
          createRequire: () => {
            return {
              resolve: () => {
                throw new Error('Cannot find module undici');
              },
            };
          },
        }
      : getBuiltinModule(id);
  };

  return {
    [Symbol.dispose]: () => {
      if (own !== undefined) {
        Object.defineProperty(process, 'getBuiltinModule', own);
      }
    },
  };
};

/**
 * A port nothing listens on, held until disposed, as the C# side's `ClosedPort` and the Rust side's
 * `closed_port` are: the local port of a connection held open on 127.0.0.1, and of one on ::1 where
 * this machine has it, so that a connect to either is refused. Another test's draw of a port never
 * takes it meanwhile. On Linux, a listen on that port by its number is not kept off. Given a
 * loopback, it is held there alone, drawn free on both: the other one's is for a listener of that
 * family alone.
 */
// ! Node binds no TCP socket without listening on it, so a connection's own end holds the port; a
// port let go before its connect is one another test's listener may take in the meantime
export const closedPort = async (
  loopback?: string
): Promise<AsyncDisposable & { port: number }> => {
  for (;;) {
    const ipv4 = await heldFrom('127.0.0.1');

    try {
      const ipv6 = await heldFrom('::1', ipv4.port);

      if (loopback !== undefined) {
        const [held, other] = loopback === '::1' ? [ipv6, ipv4] : [ipv4, ipv6];

        await other.release();

        return held;
      }

      return {
        port: ipv4.port,
        [Symbol.asyncDispose]: async () => {
          await ipv6[Symbol.asyncDispose]();
          await ipv4[Symbol.asyncDispose]();
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') {
        // * a machine without the IPv6 loopback refuses its connect there all the same
        if (loopback === '::1') {
          await ipv4.release();

          return {
            port: ipv4.port,
            [Symbol.asyncDispose]: () => {
              return Promise.resolve();
            },
          };
        }

        return ipv4;
      }

      // * taken on ::1 already: another port
      await ipv4[Symbol.asyncDispose]();
    }
  }
};

/**
 * Starts `server` on the loopback `address` alone, on a port drawn free on both loopbacks, and
 * holds that port on the other one until disposed, as the C# side's `StartedAloneOn` and the Rust
 * side's `started_alone_on` do; drawn again where another socket took it between.
 */
// ! a draw of port 0 gives a port free on its own family only, which another test's listener may
// hold on the other loopback. A localhost name's connect tries the IPv4 one first and reaches that
// listener
export const startedAloneOn = async (
  server: Pick<ITransportServer, 'start'>,
  address: string
): Promise<AsyncDisposable & { port: number }> => {
  for (let attempt = 0; ; attempt += 1) {
    const held = await closedPort(address === '::1' ? '127.0.0.1' : '::1');

    try {
      await server.start({ address, port: held.port });

      return held;
    } catch (error) {
      await held[Symbol.asyncDispose]();

      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || attempt >= 64) {
        throw error;
      }

      // * taken on the loopback given: another draw
    }
  }
};

/**
 * A server on 127.0.0.1 that notes each request and each upgrade it is sent, answers a request as
 * `answer` does, 404 by default, and refuses every upgrade with 403.
 */
export const startHeard = async (
  answer?: (request: IncomingMessage) => { headers?: Record<string, string>; status: number }
) => {
  const heard: IHeard[] = [];
  const noted = (request: IncomingMessage): void => {
    heard.push({
      authorization: request.headers.authorization,
      host: request.headers.host,
      line: `${request.method ?? ''} ${request.url ?? ''}`,
    });
  };
  const server = createHttpServer((request, reply) => {
    noted(request);
    request.resume();

    const { headers, status } = answer?.(request) ?? { status: 404 };

    reply.writeHead(status, headers);
    reply.end();
  });

  server.on('upgrade', (request, socket) => {
    noted(request);
    socket.end('HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  return {
    heard,
    port: (server.address() as AddressInfo).port,
    [Symbol.asyncDispose]: () => {
      server.closeAllConnections();

      return new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
};

/**
 * A listener on 127.0.0.1 that takes each connection and ends it once it is sent its first bytes,
 * answering nothing: a socket that opened and closed unanswered. It counts the connections it took
 * that are still open, so a client that sent nothing is seen to have closed its own.
 */
export const startDropping = async () => {
  const sockets = new Set<Socket>();
  const listener = createTcpServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {
      // a client that gave up
    });
    socket.once('close', () => {
      sockets.delete(socket);
    });
    socket.once('data', () => {
      socket.end();
    });
  });

  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');

  return {
    get open(): number {
      return sockets.size;
    },
    port: (listener.address() as AddressInfo).port,
    [Symbol.asyncDispose]: () => {
      for (const socket of sockets) {
        socket.destroy();
      }

      return new Promise<void>((resolve) => {
        listener.close(() => {
          resolve();
        });
      });
    },
  };
};

/**
 * The platform's proxy, until disposed: a listener on 127.0.0.1 that notes the first line of each
 * request it is sent and answers 502, which the global dispatcher, the global `fetch`'s and
 * `WebSocket`'s, sends every request through, as Node's own does under `NODE_USE_ENV_PROXY` and
 * `HTTP_PROXY`.
 */
export const startPlatformProxy = async () => {
  const received: string[] = [];
  const sockets = new Set<Socket>();
  const proxy = createTcpServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {
      // a client that gave up
    });
    socket.once('data', (data) => {
      received.push(data.toString('latin1').split('\r\n')[0] ?? '');
      socket.end('HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\nconnection: close\r\n\r\n');
    });
  });

  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');

  const previous = getGlobalDispatcher();
  const dispatcher = new ProxyAgent(
    `http://127.0.0.1:${String((proxy.address() as AddressInfo).port)}`
  );

  setGlobalDispatcher(dispatcher);

  return {
    received,
    [Symbol.asyncDispose]: async () => {
      setGlobalDispatcher(previous);
      await dispatcher.close();

      for (const socket of sockets) {
        socket.destroy();
      }

      await new Promise<void>((resolve) => {
        proxy.close(() => {
          resolve();
        });
      });
    },
  };
};

/** The outcome of `run`: what it resolved with, or the reason it rejected with. */
export const settledOf = async (run: () => Promise<unknown>): Promise<unknown> => {
  return run().then(
    (value) => {
      return value;
    },
    (reason: unknown) => {
      return reason;
    }
  );
};

// ports Fetch blocks (https://fetch.spec.whatwg.org/#port-blocking), tried in turn: another process
// may hold one
const BLOCKED_PORTS: readonly number[] = [10_080, 6_697, 6_669, 6_668, 6_667, 6_666, 6_665, 6_000];

/**
 * A listener on the IPv4 loopback that closes each socket it accepts and counts them: on a port
 * Fetch blocks when `isBlocked`, else on one the system draws.
 */
export const startCounting = async (isBlocked = false) => {
  const counted = { sockets: 0 };
  const server = createTcpServer((socket) => {
    counted.sockets += 1;
    socket.on('error', () => {});
    socket.destroy();
  });

  for (const port of isBlocked ? BLOCKED_PORTS : [0]) {
    const isListening = await new Promise<boolean>((resolve) => {
      server.once('error', () => {
        resolve(false);
      });
      server.listen(port, '127.0.0.1', () => {
        resolve(true);
      });
    });

    if (isListening) {
      break;
    }
  }

  return {
    counted,
    port: (server.address() as AddressInfo).port,
    [Symbol.asyncDispose]: async () => {
      server.close();
      await once(server, 'close');
    },
  };
};
