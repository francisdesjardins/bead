import { connect as connectTcp } from 'node:net';
import { once } from 'node:events';
import { connect, type ConnectionOptions } from 'node:tls';
import { expect } from '@playwright/test';
import { BEAD_MEDIA_TYPE } from '../../transport/constants';
import { closedAfter, host } from './http-transport-server-fixtures';
import type { TestTlsSocket } from '../../net/__tests__/tls-front';
import { TLS_FIXTURE } from '../../net/__tests__/tls-fixture';

/**
 * What the HTTP/2 tests of a transport and a gateway share: a request written frame by frame, so
 * that it carries what Node's client refuses to send.
 */

/** A raw TLS connection, with the socket events its TLS types leave out. */
export const connectTestTLS = (options: ConnectionOptions): TestTlsSocket => {
  return connect(options);
};

// interfaces

/** Where a raw `POST` over HTTP/2 goes, and the type of the body it declares. */
export interface IRawRequestOptions {
  /** Its `:authority`; the server's own unless given, and none when `null`. */
  authority?: string | null;
  /** Its `content-type`; Bead's media type unless given. */
  contentType?: string;
  /** Leaves the stream open after its head, with no body sent. */
  isOpen?: boolean;
  /** Its `:path`; `/bead` unless given. */
  path?: string;
  /** Its `:scheme`; `https` unless given. */
  scheme?: string;
}

/** A frame a raw session read: its type, its stream, its END_STREAM, and what it carries. */
export interface IRawFrame {
  /** A RST_STREAM's error code. */
  readonly code?: number | undefined;
  readonly isEndStream: boolean;
  /** A DATA's octets. */
  readonly octets?: number | undefined;
  /** A HEADERS' `:status`, `undefined` where its block is not read as one. */
  readonly status?: number | undefined;
  readonly stream: number;
  /** `DATA`, `HEADERS`, `RST_STREAM` or `GOAWAY`; SETTINGS, PING and WINDOW_UPDATE are not kept. */
  readonly type: string;
}

/** How a stream of a raw session ended, read from its frames. */
export interface IRawStreamEnd {
  /** Whether a frame came on it after its reset. */
  readonly isAfterReset: boolean;
  /** Whether its END_STREAM came, on its HEADERS or a DATA, before any reset. */
  readonly isWhole: boolean;
  /** Its RST_STREAM's code; none without one. */
  readonly reset?: number | undefined;
  /** Its first HEADERS' `:status`. */
  readonly status?: number | undefined;
}

/** A request a raw session writes: its fields after `:method`, `:scheme`, `:authority`, `:path`. */
export interface IRawSessionRequest {
  /** The DATA written after its head, which ends it unless `isOpen`. */
  body?: Uint8Array | undefined;
  fields?: readonly (readonly [string, string])[] | undefined;
  /** Leaves its stream open after what it writes. */
  isOpen?: boolean | undefined;
  method?: string | undefined;
  path: string;
}

// constants

// the `:status` of each static index of RFC 7541 Appendix A that names one
const STATIC_STATUSES: Readonly<Record<number, number>> = Object.freeze({
  8: 200,
  9: 204,
  10: 206,
  11: 304,
  12: 400,
  13: 404,
  14: 500,
});

// the Huffman codes of the ten digits (RFC 7541 Appendix B)
const HUFFMAN_DIGITS: ReadonlyMap<string, string> = new Map([
  ['00000', '0'],
  ['00001', '1'],
  ['00010', '2'],
  ['011001', '3'],
  ['011010', '4'],
  ['011011', '5'],
  ['011100', '6'],
  ['011101', '7'],
  ['011110', '8'],
  ['011111', '9'],
]);

// helpers

// an HTTP/2 frame (RFC 9113 §4.1): its type, its flags, its stream and its payload
const frameOf = (
  type: number,
  {
    flags = 0,
    payload = Buffer.alloc(0),
    stream = 0,
  }: { flags?: number; payload?: Buffer; stream?: number }
) => {
  const head = Buffer.alloc(9);

  head.writeUIntBE(payload.length, 0, 3);
  head.writeUInt8(type, 3);
  head.writeUInt8(flags, 4);
  head.writeUInt32BE(stream, 5);

  return Buffer.concat([head, payload]);
};

// a field as a literal never indexed nor Huffman-coded (RFC 7541 §6.2.3), its name and its value
// shorter than 127 octets
const literalOf = ([name, value]: readonly [string, string]) => {
  return Buffer.concat([
    Buffer.from([0x10, name.length]),
    Buffer.from(name, 'latin1'),
    Buffer.from([value.length]),
    Buffer.from(value, 'latin1'),
  ]);
};

/**
 * How the server under TLS on `port` ends a `POST` over HTTP/2 of the fields given, each written as
 * it is, so that a field may come in two lines where Node's client sends one, or carry what Node's
 * client refuses: the code its stream was reset with, or none when it answered.
 */
export const rawResetOverHTTP2 = (
  port: number,
  fields: readonly (readonly [string, string])[],
  {
    authority = `${host}:${String(port)}`,
    contentType = BEAD_MEDIA_TYPE,
    isOpen = false,
    path = '/bead',
    scheme = 'https',
  }: IRawRequestOptions = {}
) => {
  return new Promise<number | undefined>((resolve, reject) => {
    const socket = connectTestTLS({
      ALPNProtocols: ['h2'],
      ca: TLS_FIXTURE.cert,
      host,
      port,
      servername: 'localhost',
    });
    let read = Buffer.alloc(0);
    const end = (code: number | undefined) => {
      socket.destroy();
      resolve(code);
    };

    socket.once('error', reject);
    socket.once('secureConnect', () => {
      const request: (readonly [string, string])[] = [
        [':method', 'POST'],
        [':scheme', scheme],
        ...(authority === null ? [] : [[':authority', authority] as const]),
        [':path', path],
        ['content-type', contentType],
        ...fields,
      ];

      // its preface, its SETTINGS, then its HEADERS, END_HEADERS and optionally END_STREAM
      socket.write('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n');
      socket.write(frameOf(0x4, {}));
      socket.write(
        frameOf(0x1, {
          flags: isOpen ? 0x4 : 0x5,
          payload: Buffer.concat(request.map(literalOf)),
          stream: 1,
        })
      );
    });
    socket.on('data', (chunk: Buffer) => {
      read = Buffer.concat([read, chunk]);

      while (read.length >= 9 && read.length >= 9 + read.readUIntBE(0, 3)) {
        const length = read.readUIntBE(0, 3);
        const [type, flags] = [read.readUInt8(3), read.readUInt8(4)];
        const payload = read.subarray(9, 9 + length);

        read = read.subarray(9 + length);

        if (type === 0x4 && flags === 0) {
          socket.write(frameOf(0x4, { flags: 0x1 }));
        } else if (type === 0x3) {
          end(payload.readUInt32BE(0));
        } else if (type === 0x1 || type === 0x7) {
          end(undefined);
        }
      }
    });
  });
};

// digits Huffman-coded, their padding of ones ignored; none where a code is no digit's
const huffmanDigitsOf = (bytes: Buffer): string | undefined => {
  let digits = '';
  let code = '';

  for (const byte of bytes) {
    for (const bit of byte.toString(2).padStart(8, '0')) {
      code += bit;

      const digit = HUFFMAN_DIGITS.get(code);

      if (digit !== undefined) {
        digits += digit;
        code = '';
      } else if (code.length > 6 && !/^1+$/u.test(code)) {
        return undefined;
      }
    }
  }

  return digits;
};

// the `:status` of a header block, its first field: indexed, or a literal of name index 8, the
// session's dynamic table held at 0 octets so that none is ever indexed there
const statusOf = (block: Buffer): number | undefined => {
  let at = 0;

  // a dynamic table size update, which comes before the first field
  while (((block[at] ?? 0) & 0xe0) === 0x20) {
    at += 1;
  }

  const first = block[at] ?? 0;

  if ((first & 0x80) !== 0) {
    return STATIC_STATUSES[first & 0x7f];
  }

  if (((first & 0x40) !== 0 ? first & 0x3f : first & 0x0f) !== 8) {
    return undefined;
  }

  const prefix = block[at + 1] ?? 0;
  const value = block.subarray(at + 2, at + 2 + (prefix & 0x7f));
  const digits = (prefix & 0x80) === 0 ? value.toString('latin1') : huffmanDigitsOf(value);

  return digits === undefined ? undefined : Number(digits);
};

/** The octets of the DATA that came on `stream` among `frames`. */
export const bodyOctetsOf = (frames: readonly IRawFrame[], stream: number): number => {
  return frames.reduce((total, frame) => {
    return total + (frame.stream === stream ? (frame.octets ?? 0) : 0);
  }, 0);
};

/** How `stream` ended among `frames`: its status, whether it came whole, and its reset after it. */
export const streamEndOf = (frames: readonly IRawFrame[], stream: number): IRawStreamEnd => {
  const own = frames.filter((frame) => {
    return frame.stream === stream;
  });
  const resetAt = own.findIndex(({ type }) => {
    return type === 'RST_STREAM';
  });
  const before = resetAt === -1 ? own : own.slice(0, resetAt);

  return {
    isAfterReset: resetAt !== -1 && resetAt < own.length - 1,
    isWhole: before.some(({ isEndStream }) => {
      return isEndStream;
    }),
    reset: own[resetAt]?.code,
    status: own.find(({ type }) => {
      return type === 'HEADERS';
    })?.status,
  };
};

/**
 * A raw HTTP/2 session to the server on `port`, under TLS unless `cleartext` is set, its
 * dynamic table held at 0 octets: each
 * frame it reads past the first HEADERS of a stream kept, so that a reset behind a whole answer is
 * seen, and a stream ended by the client alone when a request says so. Each stream's window is
 * `initialWindowSize`, the protocol's own 65,535 octets unless given, and neither a stream's nor the
 * session's is given back but by `widen`.
 */
export const rawSessionOverHTTP2 = async (
  port: number,
  {
    cleartext = false,
    initialWindowSize = 65_535,
  }: { cleartext?: boolean; initialWindowSize?: number } = {}
) => {
  const socket = cleartext
    ? connectTcp({ host, port })
    : connectTestTLS({
        ALPNProtocols: ['h2'],
        ca: TLS_FIXTURE.cert,
        host,
        port,
        servername: 'localhost',
      });
  const frames: IRawFrame[] = [];
  let read = Buffer.alloc(0);

  socket.on('error', () => {});
  socket.on('data', (chunk: Buffer) => {
    read = Buffer.concat([read, chunk]);

    while (read.length >= 9 && read.length >= 9 + read.readUIntBE(0, 3)) {
      const length = read.readUIntBE(0, 3);
      const [type, flags] = [read.readUInt8(3), read.readUInt8(4)];
      const stream = read.readUInt32BE(5) & 0x7f_ff_ff_ff;
      const payload = read.subarray(9, 9 + length);

      read = read.subarray(9 + length);

      if (type === 0x4 && (flags & 0x1) === 0) {
        socket.write(frameOf(0x4, { flags: 0x1 }));
      } else if (type === 0x6 && (flags & 0x1) === 0) {
        socket.write(frameOf(0x6, { flags: 0x1, payload }));
      } else if (type === 0x1) {
        // its padding and its priority taken off its block
        const padded =
          (flags & 0x8) === 0 ? payload : payload.subarray(1, length - (payload[0] ?? 0));
        const block = (flags & 0x20) === 0 ? padded : padded.subarray(5);

        frames.push({
          isEndStream: (flags & 0x1) !== 0,
          status: statusOf(block),
          stream,
          type: 'HEADERS',
        });
      } else if (type === 0x0) {
        frames.push({ isEndStream: (flags & 0x1) !== 0, octets: length, stream, type: 'DATA' });
      } else if (type === 0x3) {
        frames.push({
          code: payload.readUInt32BE(0),
          isEndStream: false,
          stream,
          type: 'RST_STREAM',
        });
      } else if (type === 0x7) {
        frames.push({ code: payload.readUInt32BE(4), isEndStream: false, stream, type: 'GOAWAY' });
      }
    }
  });
  await once(socket, cleartext ? 'connect' : 'secureConnect');
  // its preface, then a SETTINGS whose SETTINGS_HEADER_TABLE_SIZE is 0, its
  // SETTINGS_INITIAL_WINDOW_SIZE beside it (RFC 9113 §6.5.2)
  const settings = Buffer.from([0x0, 0x1, 0x0, 0x0, 0x0, 0x0, 0x0, 0x4, 0x0, 0x0, 0x0, 0x0]);

  settings.writeUInt32BE(initialWindowSize, 8);
  socket.write('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n');
  socket.write(frameOf(0x4, { payload: settings }));

  return {
    frames,
    /** Writes DATA on `stream`, ending it unless `isOpen`. */
    data: (stream: number, { body, isOpen = false }: { body: Uint8Array; isOpen?: boolean }) => {
      socket.write(frameOf(0x0, { flags: isOpen ? 0 : 0x1, payload: Buffer.from(body), stream }));
    },
    /** Writes a request on `stream`: its HEADERS, then its body's DATA where it has one. */
    request: (
      stream: number,
      { body, fields = [], isOpen = false, method = 'POST', path }: IRawSessionRequest
    ) => {
      const head = [
        [':method', method],
        [':scheme', cleartext ? 'http' : 'https'],
        [':authority', `${host}:${String(port)}`],
        [':path', path],
        ...fields,
      ] as const;
      const isEndedByHead = body === undefined && !isOpen;

      socket.write(
        frameOf(0x1, {
          flags: isEndedByHead ? 0x5 : 0x4,
          payload: Buffer.concat(head.map(literalOf)),
          stream,
        })
      );

      // 16,384 octets a frame at most, before a server's SETTINGS raise it (RFC 9113 §4.2)
      for (let at = 0; body !== undefined && (at === 0 || at < body.length); at += 16_384) {
        socket.write(
          frameOf(0x0, {
            flags: isOpen || at + 16_384 < body.length ? 0 : 0x1,
            payload: Buffer.from(body.subarray(at, at + 16_384)),
            stream,
          })
        );
      }
    },
    /** Ends `stream` by a trailer section of `fields` (RFC 9113 §8.1). */
    trailers: (stream: number, fields: readonly (readonly [string, string])[]) => {
      socket.write(
        frameOf(0x1, { flags: 0x5, payload: Buffer.concat(fields.map(literalOf)), stream })
      );
    },
    /** Gives `octets` back to the window of `stream`, the session's when 0 (RFC 9113 §6.9). */
    widen: (stream: number, octets: number) => {
      const payload = Buffer.alloc(4);

      payload.writeUInt32BE(octets);
      socket.write(frameOf(0x8, { payload, stream }));
    },
    /** Waits until `condition` holds of the frames read, within `within` milliseconds. */
    until: async (condition: (read: readonly IRawFrame[]) => boolean, within: number) => {
      await expect
        .poll(
          () => {
            return condition(frames);
          },
          { intervals: [10], timeout: within }
        )
        .toBe(true);
    },
    [Symbol.asyncDispose]: () => {
      socket.destroy();

      return Promise.resolve();
    },
  };
};

/** A client's preface and an empty SETTINGS (RFC 9113 §3.4): a session begun, no request in it. */
export const PREFACE_AND_SETTINGS = Buffer.concat([
  Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n'),
  frameOf(0x4, {}),
]);

/** A PING (RFC 9113 §6.7), its 8 bytes of data zero. */
export const PING = frameOf(0x6, { payload: Buffer.alloc(8) });

/**
 * The first of a HEADERS never whole: END_STREAM without END_HEADERS, on stream 1, its one field
 * `:method: GET`, no CONTINUATION behind it.
 */
export const HEADERS_NEVER_WHOLE = frameOf(0x1, {
  flags: 0x1,
  payload: Buffer.from([0x82]),
  stream: 1,
});

/**
 * A socket under TLS to the server on `port`, offering `alpn` alone, once its handshake ended: what
 * it reads, as it comes, and whether it closed.
 */
export const tlsSocketOn = async (port: number, alpn: string) => {
  const socket = connectTestTLS({
    ALPNProtocols: [alpn],
    ca: TLS_FIXTURE.cert,
    host,
    port,
    servername: 'localhost',
  });
  const read = { isClosed: false, text: '' };

  socket.on('data', (chunk: Buffer) => {
    read.text += chunk.toString('latin1');
  });
  socket.on('error', () => {});
  socket.on('close', () => {
    read.isClosed = true;
  });
  await once(socket, 'secureConnect');

  return { read, socket };
};

/**
 * When each of sockets under TLS to `port` over `h2` closes, from its handshake's end, each having
 * written one of `prefixes` and nothing more: in milliseconds, or `undefined` past 5 s.
 */
export const idleEndsOverHTTP2 = async (port: number, prefixes: readonly Buffer[]) => {
  const opened = await Promise.all(
    prefixes.map(async (prefix) => {
      const { socket } = await tlsSocketOn(port, 'h2');
      const ending = closedAfter(socket);

      socket.write(prefix);

      return { ending, socket };
    })
  );

  try {
    return await Promise.all(
      opened.map(({ ending }) => {
        return ending;
      })
    );
  } finally {
    for (const { socket } of opened) {
      socket.destroy();
    }
  }
};
