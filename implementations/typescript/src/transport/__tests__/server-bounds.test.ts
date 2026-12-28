import { EventEmitter } from 'node:events';
import { expect, test } from '@playwright/test';
import type { Listened } from '../../runtime/listened';
import { GenericError, ProgrammerError } from '../errors';
import { LONGEST_TIMER } from '../../runtime/clock';
import { createTestClock, delaysOn, hasRef } from './fixtures';
import {
  answerBeforeClose,
  assertCount,
  boundHandshakeOf,
  boundHeadOf,
  boundKeptOf,
  boundSessionOf,
  createSendPace,
  droppedOf,
  followAnswerOf,
  HEADERS_TIMEOUT,
  lateOf,
  lingerOn,
  MINIMUM_SEND_BYTES_PER_SECOND,
  resetOn,
  SEND_GRACE_PERIOD,
  type SendQueue,
} from '../server-bounds';

interface ILingeringSocketEvents {
  close: [];
  end: [];
  finish: [];
}

// helpers

/** A socket as Node's closes one once its answer is written: its destroy armed on its `finish`. */
const createLingeringSocket = () => {
  const emitter: Listened<EventEmitter, ILingeringSocketEvents> = new EventEmitter();
  const socket = Object.assign(emitter, {
    destroyed: 0,
    destroy: () => {
      socket.destroyed += 1;

      return socket;
    },
  });

  // what Node's `destroySoon` arms as it ends the socket's write side
  socket.once('finish', socket.destroy);

  return socket;
};

/** An HTTP/2 session as an idle bound holds it: its closes and its destroys counted. */
const createBoundSession = () => {
  const session = Object.assign(new EventEmitter(), {
    close: () => {
      session.closes += 1;
    },
    closes: 0,
    destroy: () => {
      session.destroys += 1;
    },
    destroys: 0,
  });

  return session;
};

/** Node's HTTP server as its bounds are set: its times at their defaults. */
const createBoundServer = () => {
  return Object.assign(new EventEmitter(), {
    headersTimeout: 60_000,
    keepAliveTimeout: 5_000,
    keepAliveTimeoutBuffer: 1_000,
  });
};

/** A socket of Node's HTTP server: what it read and wrote, and its time, 0 while it has none. */
const createKeptSocket = () => {
  const socket = Object.assign(new EventEmitter(), {
    bytesRead: 100,
    bytesWritten: 0,
    destroy: () => {
      socket.destroys += 1;
    },
    destroys: 0,
    timeout: 0,
  });

  return socket;
};

type BoundServer = ReturnType<typeof createBoundServer>;
type KeptSocket = ReturnType<typeof createKeptSocket>;

/** A request whole on `socket`, handed to `server`'s listeners. */
const requestedOn = (server: BoundServer, socket: KeptSocket) => {
  const request = Object.assign(new EventEmitter(), { httpVersionMajor: 1, socket });
  const response = new EventEmitter();

  server.emit('request', request, response);
  request.emit('end');

  return { response };
};

/** A request answered on `socket`, `behind` bytes read past it meanwhile, its time set as Node's. */
const answeredOn = (
  server: BoundServer,
  socket: KeptSocket,
  {
    behind = 0,
    timeout = server.keepAliveTimeout + server.keepAliveTimeoutBuffer,
  }: { behind?: number; timeout?: number } = {}
): void => {
  const { response } = requestedOn(server, socket);

  socket.bytesRead += behind;
  socket.bytesWritten += 200;
  socket.timeout = timeout;
  response.emit('close');
};

/** A raw socket a TLS server hands its `connection`, from `127.0.0.1` and `remotePort`. */
const createPeerSocket = (remotePort: number) => {
  const socket = Object.assign(new EventEmitter(), {
    destroy: () => {
      socket.destroys += 1;
    },
    destroys: 0,
    remoteAddress: '127.0.0.1',
    remotePort,
    write: (data: unknown) => {
      socket.written.push(data);
    },
    written: [] as unknown[],
  });

  return socket;
};

type PeerSocket = ReturnType<typeof createPeerSocket>;

/** An HTTP/2 stream as Node's: its state's two closes, and the code of each `close` it was asked. */
const createResettableStream = (state: { localClose: number; remoteClose: number }) => {
  const stream = Object.assign(new EventEmitter(), {
    close: (code?: number) => {
      stream.closes.push(code);
    },
    closed: false,
    closes: [] as (number | undefined)[],
    destroyed: false,
    state,
  });

  return stream;
};

/** Settles once the event loop turned `count` times, a later task each. */
const turnsOf = (count: number): Promise<void> => {
  return new Promise<void>((resolve) => {
    const turn = (left: number): void => {
      if (left === 0) {
        resolve();

        return;
      }

      setImmediate(() => {
        turn(left - 1);
      });
    };

    turn(count);
  });
};

// definition

test.describe('createSendPace', () => {
  test('holds what waits to its pace: a deadline the longer of its grace and its bytes at its rate, judged each second, late once past it', async () => {
    // * its timer is its stack's platform clock's, here a test's, stepped from check to check
    const platform = createTestClock();
    let unsent = 0;
    const lates: number[] = [];
    const pace = createSendPace(
      {
        clock: platform,
        late: () => {
          lates.push(unsent);
        },
        unsent: () => {
          return unsent;
        },
      },
      { minimumSendBytesPerSecond: 1_000, sendGracePeriod: 1_500 }
    );

    // 10 bytes take 10 ms at its rate: its grace stands
    unsent = 10;
    pace.hand(10);

    const [check] = platform.armed;

    // judged each second, keeping no process alive
    expect([platform.armed.length, check?.delay, check && hasRef(check.handle)]).toEqual([
      1,
      1_000,
      false,
    ]);

    await platform.tickAsync(1_000);

    expect(lates).toEqual([]);

    await platform.tickAsync(1_000);

    // late once, and judged no more
    expect([lates, platform.cleared]).toEqual([[10], [check?.handle]]);
    expect(platform.countTimers()).toBe(0);
  });

  test('moves its deadline by the time each envelope takes, the later of now and the deadline before, and runs none while nothing waits', async () => {
    const platform = createTestClock();
    let unsent = 0;
    let isLate = false;
    const pace = createSendPace(
      {
        clock: platform,
        late: () => {
          isLate = true;
        },
        unsent: () => {
          return unsent;
        },
      },
      { minimumSendBytesPerSecond: 80, sendGracePeriod: 20 }
    );

    // two envelopes of 50 bytes: 625 ms each, the second after the first, due at 1,250 ms
    unsent = 100;
    pace.hand(50);
    pace.hand(50);
    await platform.tickAsync(1_000);

    expect(isLate).toBe(false);

    await platform.tickAsync(1_000);

    expect(isLate).toBe(true);

    // nothing waiting, its check stops, and the next envelope starts from now
    const next = createSendPace(
      {
        clock: platform,
        late: () => {
          throw new Error('nothing waited');
        },
        unsent: () => {
          return unsent;
        },
      },
      { minimumSendBytesPerSecond: 1_000, sendGracePeriod: 20 }
    );

    unsent = 0;
    next.hand(10);
    await platform.tickAsync(1_000);

    expect(platform.cleared).toContain(platform.armed[1]?.handle);
    expect(platform.countTimers()).toBe(0);
  });

  // spec 15.12
  test('counts none of the time what it judges waits behind another of its queue, and judges it by its own once that one ends', async () => {
    const platform = createTestClock();
    const queue: SendQueue = new Set();
    const lates: string[] = [];
    let unsent = 1;
    const handed = (name: string, bytes: number): void => {
      createSendPace(
        {
          clock: platform,
          late: () => {
            lates.push(name);
          },
          queue,
          unsent: () => {
            return unsent;
          },
        },
        { minimumSendBytesPerSecond: 1_000, sendGracePeriod: 1_500 }
      ).hand(bytes);
    };

    // 4,500 bytes take 4.5 s at the rate, and the two behind them have the grace alone
    handed('first', 4_500);
    handed('second', 10);
    handed('third', 10);
    await platform.tickAsync(4_000);

    expect(lates).toEqual([]);

    await platform.tickAsync(1_000);

    expect(lates).toEqual(['first']);

    // the second has its own 1.5 s from there, then the third its own
    await platform.tickAsync(1_000);

    expect(lates).toEqual(['first']);

    await platform.tickAsync(1_000);

    expect(lates).toEqual(['first', 'second']);

    await platform.tickAsync(1_000);

    expect(lates).toEqual(['first', 'second']);

    // taken, it leaves its queue, and one handed then waits behind none
    unsent = 0;
    await platform.tickAsync(1_000);
    unsent = 1;
    handed('fourth', 10);
    await platform.tickAsync(1_000);

    expect(lates).toEqual(['first', 'second']);

    await platform.tickAsync(1_000);

    expect(lates).toEqual(['first', 'second', 'fourth']);
    expect(queue.size).toBe(0);
  });

  test("holds none at a rate of 0, and its defaults are Kestrel's, 240 bytes a second past 5 s", () => {
    const platform = createTestClock();
    const pace = createSendPace(
      {
        clock: platform,
        late: () => {
          throw new Error('no pace held');
        },
        unsent: () => {
          return 1;
        },
      },
      { minimumSendBytesPerSecond: 0, sendGracePeriod: 1 }
    );

    pace.hand(1_000_000);

    expect(platform.armed).toEqual([]);
    expect([MINIMUM_SEND_BYTES_PER_SECOND, SEND_GRACE_PERIOD, HEADERS_TIMEOUT]).toEqual([
      240, 5_000, 30_000,
    ]);
  });
});

test.describe('droppedOf', () => {
  // spec 15.1, 15.12
  test('reports a connection dropped behind its pace by its handle, naming minimumSendBytesPerSecond and sendGracePeriod with their values', () => {
    const dropped = droppedOf(
      'type=HTTP;ip=192.0.2.9;ordinal=1',
      lateOf({ minimumSendBytesPerSecond: 240, sendGracePeriod: 5_000 })
    );

    expect([dropped instanceof GenericError, dropped.message]).toEqual([
      true,
      'type=HTTP;ip=192.0.2.9;ordinal=1 is dropped: what waits for its socket was not taken by its deadline, at minimumSendBytesPerSecond 240 past sendGracePeriod 5000 ms',
    ]);
  });
});

test.describe('assertCount', () => {
  test('holds a whole number above 0, or from 0 where 0 holds none, and refuses any other naming its option', () => {
    expect([
      assertCount('n', { value: 1 }),
      assertCount('n', { mayBeNone: true, value: 0 }),
    ]).toEqual([1, 0]);

    for (const [value, mayBeNone, refusal] of [
      [0, false, 'n is a whole number above 0, not 0'],
      [1.5, false, 'n is a whole number above 0, not 1.5'],
      [Infinity, false, 'n is a whole number above 0, not Infinity'],
      [-1, true, 'n is a whole number, not -1'],
      [Number.NaN, true, 'n is a whole number, not NaN'],
      ['1', true, 'n is a whole number, not "1"'],
    ] as const) {
      expect(() => {
        return assertCount('n', { mayBeNone, value });
      }).toThrow(new ProgrammerError(refusal));
    }
  });

  test('refuses a count JSON cannot write by its kind', () => {
    for (const [value, written] of [
      [Object.create(null) as unknown, 'an object'],
      [{ count: 1n }, 'an object'],
      [[1], 'an array'],
      [1n, '1n'],
    ] as const) {
      expect(() => {
        return assertCount('n', { value });
      }, written).toThrow(new ProgrammerError(`n is a whole number above 0, not ${written}`));
    }
  });
});

test.describe('boundHeadOf', () => {
  test("sets a server's headersTimeout and keepAliveTimeout, no requestTimeout and a check each second, and leaves one without them as it is", () => {
    const http1 = {
      connectionsCheckingInterval: 30_000,
      headersTimeout: 60_000,
      keepAliveTimeout: 5_000,
      requestTimeout: 300_000,
    };
    // * `node:http2`'s secure server with `allowHTTP1` on Node 24, which has no keepAliveTimeout
    const secure = { connectionsCheckingInterval: 30_000, headersTimeout: 60_000 };
    const http2 = {};

    boundHeadOf(http1, { headersTimeout: 1_234 });
    boundHeadOf(secure, { headersTimeout: 1_234 });
    boundHeadOf(http2, { headersTimeout: 1_234 });

    expect([http1, secure, http2]).toEqual([
      {
        connectionsCheckingInterval: 1_000,
        headersTimeout: 1_234,
        keepAliveTimeout: 1_234,
        requestTimeout: 0,
      },
      {
        connectionsCheckingInterval: 1_000,
        headersTimeout: 1_234,
        keepAliveTimeout: 1_234,
        requestTimeout: 0,
      },
      {},
    ]);
  });

  test("refuses a server whose keepAliveTimeout is neither Node's default nor the one that holds, and leaves it as it was", () => {
    const given = { headersTimeout: 60_000, keepAliveTimeout: 65_000 };

    expect(() => {
      boundHeadOf(given, { headersTimeout: 30_000 });
    }).toThrow(
      new ProgrammerError(
        'the server createServer built has a keepAliveTimeout of 65000, where 30000 holds: give it as the option keepAliveTimeout'
      )
    );
    expect(given).toEqual({ headersTimeout: 60_000, keepAliveTimeout: 65_000 });

    boundHeadOf(given, { headersTimeout: 30_000, keepAliveTimeout: 65_000 });

    expect([given.headersTimeout, given.keepAliveTimeout]).toEqual([30_000, 65_000]);
  });
});

test.describe('boundKeptOf', () => {
  test('ends a kept socket a second past keepAliveTimeout, one that read something past its request a second past headersTimeout more, and none whose next head came whole or that answered one untold', async () => {
    const platform = createTestClock();
    const server = createBoundServer();
    const options = { headersTimeout: 5_000, keepAliveTimeout: 2_000, platform };

    boundHeadOf(server, options);
    boundKeptOf(server, options);

    // Node's own time past a head's 408, its hint the bound's
    expect([server.keepAliveTimeout, server.keepAliveTimeoutBuffer]).toEqual([2_000, 7_000]);

    const [silent, begun, whole, untold, behind, busy] = [
      createKeptSocket(),
      createKeptSocket(),
      createKeptSocket(),
      createKeptSocket(),
      createKeptSocket(),
      createKeptSocket(),
    ];

    for (const socket of [silent, begun, whole, untold]) {
      answeredOn(server, socket);
    }

    // a byte read while its answer was under way is another head's
    answeredOn(server, behind, { behind: 1 });
    // * an application's own `server.timeout` is no kept socket's
    answeredOn(server, busy, { timeout: 120_000 });

    expect(
      platform.armed.map(({ handle }) => {
        return hasRef(handle);
      })
    ).toEqual([false, false, false, false, false]);

    begun.bytesRead += 1;
    whole.timeout = 0;
    untold.bytesRead += 40;
    untold.bytesWritten += 40;
    const destroysOf = () => {
      return [silent, begun, whole, untold, behind, busy].map(({ destroys }) => {
        return destroys;
      });
    };

    await platform.tickAsync(2_999);
    expect(destroysOf()).toEqual([0, 0, 0, 0, 0, 0]);
    await platform.tickAsync(1);
    expect(destroysOf()).toEqual([1, 0, 0, 0, 0, 0]);
    await platform.tickAsync(5_999);
    expect(destroysOf()).toEqual([1, 0, 0, 0, 0, 0]);
    await platform.tickAsync(1);
    expect(destroysOf()).toEqual([1, 1, 0, 0, 1, 0]);
  });

  test("times a socket answered before its request's body is whole from that body's end, and not again once a later request was told", async () => {
    const platform = createTestClock();
    const server = createBoundServer();
    const options = { headersTimeout: 5_000, keepAliveTimeout: 2_000, platform };

    boundHeadOf(server, options);
    boundKeptOf(server, options);

    const [reading, later] = [createKeptSocket(), createKeptSocket()];
    const requests = [reading, later].map((socket) => {
      const request = Object.assign(new EventEmitter(), {
        complete: false,
        httpVersionMajor: 1,
        socket,
      });
      const response = new EventEmitter();

      server.emit('request', request, response);
      socket.timeout = server.keepAliveTimeout + server.keepAliveTimeoutBuffer;
      response.emit('close');

      return request;
    });

    // its body still comes: nothing times it but Node, whose parser is asked each half second
    expect(delaysOn(platform)).toEqual([500, 500]);

    for (const request of requests) {
      request.complete = true;
      request.socket.bytesRead += 1_000;
    }

    requests[0]?.emit('end');
    expect(delaysOn(platform)).toEqual([500, 3_000]);

    // a request behind it answered before the application read the end of that body
    answeredOn(server, later);
    await platform.tickAsync(1_000);
    requests[1]?.emit('end');
    expect(delaysOn(platform)).toEqual([3_000, 3_000]);
    await platform.tickAsync(1_999);
    expect([reading.destroys, later.destroys]).toEqual([0, 0]);
    await platform.tickAsync(1);
    expect([reading.destroys, later.destroys]).toEqual([1, 1]);
  });

  test('times a socket answered early whose route reads no end of its body by the longer of its two times once that body is whole, and asks nothing of one that closed', async () => {
    const platform = createTestClock();
    const server = createBoundServer();
    const options = { headersTimeout: 5_000, keepAliveTimeout: 2_000, platform };

    boundHeadOf(server, options);
    boundKeptOf(server, options);

    const [abandoned, closed] = [createKeptSocket(), createKeptSocket()];

    // its close was listened to as its first request came, ahead of its later answers'
    answeredOn(server, closed);

    const [request, cut] = [abandoned, closed].map((socket) => {
      return {
        request: Object.assign(new EventEmitter(), {
          complete: false,
          httpVersionMajor: 1,
          socket,
        }),
        response: new EventEmitter(),
      };
    });

    server.emit('request', request?.request, request?.response);
    server.emit('request', cut?.request, cut?.response);
    abandoned.timeout = server.keepAliveTimeout + server.keepAliveTimeoutBuffer;
    request?.response.emit('close');
    closed.emit('close');
    cut?.response.emit('close');
    expect(delaysOn(platform)).toEqual([500]);

    await platform.tickAsync(500);
    expect(delaysOn(platform)).toEqual([500]);
    Object.assign(request?.request ?? {}, { complete: true });
    // the body's last bytes, and a head's first ones maybe, which has 5 s then
    abandoned.bytesRead += 1_000;
    await platform.tickAsync(500);
    expect(delaysOn(platform)).toEqual([6_000]);
    // its end read later times nothing again
    request?.request.emit('end');
    expect(delaysOn(platform)).toEqual([6_000]);
    await platform.tickAsync(5_999);
    expect(abandoned.destroys).toBe(0);
    await platform.tickAsync(1);
    expect(abandoned.destroys).toBe(1);
  });

  test("follows an answer its server's request event does not tell, one told twice once, and none on a server it does not bind", async () => {
    const platform = createTestClock();
    const server = createBoundServer();
    const options = { headersTimeout: 5_000, keepAliveTimeout: 2_000, platform };

    boundHeadOf(server, options);
    boundKeptOf(server, options);

    const socket = createKeptSocket();
    const answer = {
      request: Object.assign(new EventEmitter(), { complete: true, httpVersionMajor: 1, socket }),
      response: new EventEmitter(),
    };

    followAnswerOf(new EventEmitter(), answer);
    expect(answer.response.listenerCount('close')).toBe(0);

    followAnswerOf(server, answer);
    expect(answer.response.listenerCount('close')).toBe(1);
    // * a listener of the application's own may hand its request on
    server.emit('request', answer.request, answer.response);
    expect(answer.response.listenerCount('close')).toBe(1);

    socket.timeout = server.keepAliveTimeout + server.keepAliveTimeoutBuffer;
    answer.response.emit('close');
    await platform.tickAsync(3_000);
    expect(socket.destroys).toBe(1);
  });

  test('takes its time off at the next request and at the close, and holds the longest times to the longest timer', () => {
    const platform = createTestClock();
    const server = createBoundServer();
    const longest = { headersTimeout: LONGEST_TIMER, keepAliveTimeout: LONGEST_TIMER, platform };
    const http2: EventEmitter & { headersTimeout?: number } = new EventEmitter();
    const socket = createKeptSocket();

    boundHeadOf(server, longest);
    boundKeptOf(server, longest);
    // a server with no such times is left as it is
    boundKeptOf(http2, longest);

    expect(http2.listenerCount('request')).toBe(0);
    expect(server.keepAliveTimeout + server.keepAliveTimeoutBuffer).toBe(LONGEST_TIMER);

    answeredOn(server, socket);
    expect(delaysOn(platform)).toEqual([LONGEST_TIMER]);

    const { response } = requestedOn(server, socket);

    expect(delaysOn(platform)).toEqual([]);

    socket.timeout = server.keepAliveTimeout + server.keepAliveTimeoutBuffer;
    response.emit('close');
    expect(delaysOn(platform)).toHaveLength(1);
    socket.emit('close');
    expect(delaysOn(platform)).toEqual([]);
  });
});

test.describe('boundSessionOf', () => {
  test('holds an HTTP/2 session to headers timeout from its call, stopped by a stream, run again in full once its last stream closes, a reset one among them, a PING moving nothing', async () => {
    const platform = createTestClock();
    const session = createBoundSession();
    const [first, second] = [new EventEmitter(), new EventEmitter()];

    boundSessionOf(session, { keepAliveTimeout: 1_000, platform });

    // armed at the call, keeping no process alive
    expect(
      platform.armed.map(({ delay, handle }) => {
        return [delay, hasRef(handle)];
      })
    ).toEqual([[1_000, false]]);

    await platform.tickAsync(999);
    session.emit('stream', first);

    expect(delaysOn(platform)).toEqual([]);

    await platform.tickAsync(5_000);
    session.emit('stream', second);
    first.emit('close');
    await platform.tickAsync(5_000);

    expect([session.closes, delaysOn(platform)]).toEqual([0, []]);

    // the last stream reset: its close is its end, and the time runs again in full
    second.emit('close');
    await platform.tickAsync(999);
    session.emit('ping');
    session.emit('remoteSettings');

    expect([session.closes, delaysOn(platform)]).toEqual([0, [1_000]]);

    // one whose answer was written whole is over, and its close, later, runs nothing again
    const written = new EventEmitter();

    session.emit('stream', written);
    await platform.tickAsync(5_000);
    written.emit('finish');
    await platform.tickAsync(999);
    written.emit('close');

    expect([session.closes, delaysOn(platform)]).toEqual([0, [1_000]]);

    await platform.tickAsync(1);

    expect([session.closes, session.destroys]).toEqual([1, 0]);
  });

  test('destroys a session that has not closed 2 s past its close, and arms nothing more once it closed', async () => {
    const platform = createTestClock();
    const lingering = createBoundSession();
    const closing = createBoundSession();
    const closed = createBoundSession();

    for (const session of [lingering, closing, closed]) {
      boundSessionOf(session, { keepAliveTimeout: 1_000, platform });
    }

    // one ended before its time: nothing of it fires
    closed.emit('close');
    await platform.tickAsync(1_000);

    expect([lingering.closes, closing.closes, closed.closes]).toEqual([1, 1, 0]);

    closing.emit('close');
    await platform.tickAsync(1_999);

    expect([lingering.destroys, closing.destroys]).toEqual([0, 0]);

    await platform.tickAsync(1);

    expect([lingering.destroys, closing.destroys]).toEqual([1, 0]);

    // a stream that ends once the session closed runs nothing again
    const stream = new EventEmitter();

    closed.emit('stream', stream);
    stream.emit('close');

    expect(delaysOn(platform)).toEqual([]);
  });
});

test.describe('boundHandshakeOf', () => {
  test('destroys a socket whose TLS handshake has not ended within headers timeout, nothing written, keeps one whose handshake ended or that closed, and holds none on a server not under TLS, whose sessions find their sockets', async () => {
    const platform = createTestClock();
    const secure = Object.assign(new EventEmitter(), { setSecureContext: () => {} });
    const clear = new EventEmitter();
    const over2 = Object.assign(new EventEmitter(), { updateSettings: () => {} });
    const [silent, shaken, gone] = [1, 2, 3].map((remotePort) => {
      return createPeerSocket(remotePort);
    }) as [PeerSocket, PeerSocket, PeerSocket];

    const socketOf = boundHandshakeOf(secure, { headersTimeout: 1_000, platform });
    boundHandshakeOf(clear, { headersTimeout: 1_000, platform });

    expect(clear.eventNames()).toEqual([]);

    // * HTTP/2 in clear: no handshake to time, and a session finds its socket all the same
    const openedOf = boundHandshakeOf(over2, { headersTimeout: 1_000, platform });
    const opened = createPeerSocket(5);

    over2.emit('connection', opened);
    expect([openedOf('127.0.0.1|5||'), delaysOn(platform)]).toEqual([opened, []]);
    opened.emit('close');
    expect(openedOf('127.0.0.1|5||')).toBeUndefined();

    for (const socket of [silent, shaken, gone]) {
      secure.emit('connection', socket);
    }

    // * a socket gone before it is read names no peer: none to wait for, nothing armed
    const unnamed = Object.assign(createPeerSocket(4), {
      remoteAddress: undefined as string | undefined,
    });

    secure.emit('connection', unnamed);

    // the TLS socket its handshake gives is another object, of the same peer
    const secured = createPeerSocket(2);

    secure.emit('secureConnection', secured);

    expect([socketOf('127.0.0.1|2||'), socketOf('127.0.0.1|1||')]).toEqual([secured, undefined]);

    // the same peer to another address of its server is another socket
    const elsewhere = Object.assign(createPeerSocket(2), {
      localAddress: '127.0.0.2',
      localPort: 1,
    });

    secure.emit('secureConnection', elsewhere);

    expect([socketOf('127.0.0.1|2||'), socketOf('127.0.0.1|2|127.0.0.2|1')]).toEqual([
      secured,
      elsewhere,
    ]);

    secured.emit('close');

    expect(socketOf('127.0.0.1|2||')).toBeUndefined();

    gone.emit('close');

    expect(
      platform.armed.map(({ delay, handle }) => {
        return [delay, hasRef(handle)];
      })
    ).toEqual([
      [1_000, false],
      [1_000, false],
      [1_000, false],
    ]);

    await platform.tickAsync(999);

    // the silent socket's alone
    expect([silent.destroys, delaysOn(platform)]).toEqual([0, [1_000]]);

    await platform.tickAsync(1);

    expect(
      [silent, shaken, gone].map(({ destroys, written }) => {
        return [destroys, written];
      })
    ).toEqual([
      [1, []],
      [0, []],
      [0, []],
    ]);
    expect(unnamed.destroys).toBe(0);

    // * two sockets of one peer, each to another address of its server: each its own timer, so
    // both live on once their handshakes ended
    const pair = ['127.0.0.1', '127.0.0.2'].map((localAddress) => {
      return Object.assign(createPeerSocket(5), { localAddress, localPort: 1 });
    });

    for (const event of ['connection', 'secureConnection']) {
      for (const socket of pair) {
        secure.emit(event, socket);
      }
    }

    await platform.tickAsync(1_000);

    expect(
      pair.map(({ destroys }) => {
        return destroys;
      })
    ).toEqual([0, 0]);
  });
});

test.describe('answerBeforeClose', () => {
  // RFC 9112 §9.6
  test("lets the answer under way end behind a request that asked its connection closed, and answers every other refusal of its parser's as Node does", () => {
    const http1 = Object.assign(new EventEmitter(), { headersTimeout: 1_000 });
    const http2: EventEmitter & { headersTimeout?: number } = new EventEmitter();
    const socketOf = (answer: { _headerSent: boolean } | null) => {
      const socket = {
        _httpMessage: answer,
        destroyed: [] as (Error | undefined)[],
        destroy: (error?: Error) => {
          socket.destroyed.push(error);
        },
        writable: true,
        write: (data: string) => {
          socket.written.push(data);
        },
        written: [] as string[],
      };

      return socket;
    };
    const refusalOf = (code: string): Error => {
      return Object.assign(new Error(code), { code });
    };

    answerBeforeClose(http1);
    answerBeforeClose(http2);

    // * an answer under way, its head written or not: left to end
    const underWay = socketOf({ _headerSent: true });

    http1.emit('clientError', refusalOf('HPE_CLOSED_CONNECTION'), underWay);

    expect([underWay.written, underWay.destroyed]).toEqual([[], []]);

    // none under way, or another refusal: answered as Node answers it, then destroyed
    for (const [code, answer, written] of [
      ['HPE_CLOSED_CONNECTION', null, '400 Bad Request'],
      ['HPE_INVALID_METHOD', null, '400 Bad Request'],
      ['ERR_HTTP_REQUEST_TIMEOUT', null, '408 Request Timeout'],
      ['HPE_CHUNK_EXTENSIONS_OVERFLOW', null, '413 Payload Too Large'],
      ['HPE_HEADER_OVERFLOW', { _headerSent: false }, '431 Request Header Fields Too Large'],
      ['HPE_INVALID_METHOD', { _headerSent: true }, undefined],
    ] as const) {
      const socket = socketOf(answer);
      const error = refusalOf(code);

      http1.emit('clientError', error, socket);

      expect(socket.written).toEqual(
        written === undefined ? [] : [`HTTP/1.1 ${written}\r\nConnection: close\r\n\r\n`]
      );
      expect(socket.destroyed).toEqual([error]);
    }

    // a refusal with no code of its parser's answered 400; a socket no longer writable, nothing
    const uncoded = socketOf(null);
    const unwritable = socketOf(null);
    const uncodedError = new Error('Parse Error');

    unwritable.writable = false;
    http1.emit('clientError', uncodedError, uncoded);
    http1.emit('clientError', uncodedError, unwritable);

    expect([uncoded.written, unwritable.written, unwritable.destroyed]).toEqual([
      ['HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'],
      [],
      [uncodedError],
    ]);

    // a server without a head's bounds heard nothing
    expect(http2.listenerCount('clientError')).toBe(0);
  });
});

test.describe('lingerOn', () => {
  test('reads on once its answer is written and destroys the socket once its client ends it', () => {
    const socket = createLingeringSocket();
    const response = new EventEmitter();

    lingerOn(socket, response, { clock: createTestClock() });
    response.emit('finish');
    // its write side flushed: Node would destroy it now
    socket.emit('finish');

    expect(socket.destroyed).toBe(0);

    socket.emit('end');

    expect(socket.destroyed).toBe(1);
    socket.emit('close');
  });

  test("destroys a socket whose client never ends it after 2 s, on the platform's clock", async () => {
    // * its timer is its stack's platform clock's, here a test's, stepped to its due
    const platform = createTestClock();
    const socket = createLingeringSocket();
    const response = new EventEmitter();

    lingerOn(socket, response, { clock: platform });
    response.emit('finish');

    // armed for 2 s, keeping no process alive
    expect(
      platform.armed.map(({ delay, handle }) => {
        return [delay, hasRef(handle)];
      })
    ).toEqual([[2_000, false]]);

    await platform.tickAsync(1_999);

    expect(socket.destroyed).toBe(0);

    await platform.tickAsync(1);

    expect(socket.destroyed).toBe(1);
  });
});

test.describe('resetOn', () => {
  test('closes NO_ERROR the HTTP/2 stream of an answer written before its request ended once its last frame went, and leaves one whose request ended, that closed, or an answer with no stream', async () => {
    const clock = createTestClock();
    const early = createResettableStream({ localClose: 0, remoteClose: 0 });
    const ended = createResettableStream({ localClose: 0, remoteClose: 1 });
    const endedSince = createResettableStream({ localClose: 0, remoteClose: 0 });
    const gone = createResettableStream({ localClose: 0, remoteClose: 0 });
    const closed = createResettableStream({ localClose: 0, remoteClose: 0 });

    for (const stream of [early, ended, endedSince, gone, closed]) {
      resetOn({ stream }, { clock });
      stream.emit('finish');
    }

    resetOn({}, { clock });
    resetOn({ stream: {} }, { clock });

    await turnsOf(1);

    // * its last DATA frame not yet written: it waits for its `localClose`
    expect(early.closes).toEqual([]);

    early.state.localClose = 1;
    endedSince.state.remoteClose = 1;
    gone.emit('close');
    closed.closed = true;

    await turnsOf(2);

    expect(early.closes).toEqual([0]);

    for (const stream of [ended, endedSince, gone, closed]) {
      expect(stream.closes).toEqual([]);
    }
  });

  test("checks a later task apart 16 times, then every 50 ms on the platform's clock keeping no process alive, and leaves a stream whose last frame never went as it is past 2 s", async () => {
    const platform = createTestClock();
    const stream = createResettableStream({ localClose: 0, remoteClose: 0 });

    resetOn({ stream }, { clock: platform });
    stream.emit('finish');

    await turnsOf(16);

    expect(platform.armed).toEqual([]);

    await turnsOf(1);

    expect(
      platform.armed.map(({ delay, handle }) => {
        return [delay, hasRef(handle)];
      })
    ).toEqual([[50, false]]);

    await platform.tickAsync(1_950);

    expect(stream.closes).toEqual([]);
    expect(delaysOn(platform)).toEqual([50]);

    await platform.tickAsync(50);

    expect(stream.closes).toEqual([]);
    expect(delaysOn(platform)).toEqual([]);
  });
});
