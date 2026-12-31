// ── MQTT broker adapter ───────────────────────────────────────────────────────

// The adapter over MQTT.js against a scripted MQTT 5 peer, which writes each answer itself and reads
// every packet as it goes; and a link over the WebSocket of the Mosquitto `BEAD_MQTT_URL` names.
// The C# side's `MqttBrokerAdapterTests` play the same sentences.

// dependencies

import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { type AddressInfo, connect, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { MqttClient } from 'mqtt';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, test } from '@playwright/test';
import { build } from 'esbuild';
import {
  parser,
  generate,
  type IPublishPacket,
  type ISubscribePacket,
  type Packet,
} from 'mqtt-packet';
import { type WebSocket as WsSocket, WebSocketServer as WsServer } from 'ws';
import { fromHexadecimal, VECTORS } from '../../envelope/__tests__/vectors';
import { hasIPv6Loopback } from '../../net/__tests__/addresses';
import { ParcelKind, readParcel, writeParcel } from '../../broker/parcel';
import { BrokerDeniedError } from '../../broker/broker-denied-error';
import { createBrokerParticipant } from '../../broker/broker-participant';
import { BROKER_DELIVERIES, BROKER_PUBLISHED } from '../../transport/constants';
import { CancelError, GenericError, ProgrammerError } from '../../transport/errors';
import { PLATFORM, PLATFORM_CLOCK } from '../../runtime/clock';
import {
  createMqttBrokerAdapter,
  type IMqttBrokerAdapter,
  type IMqttBrokerAdapterOptions,
  MAXIMUM_PACKET_SIZE,
  TRANSPORT_MQTT,
} from '../mqtt-broker-adapter';
import { LARGEST_PACKET_SIZE, largestPayload } from '../packets';
import type {
  BrokerDelivery,
  IBrokerDown,
  IBrokerMessage,
  IBrokerStart,
} from '../../transport/types';
import { createLinkRelay } from '../../net/__tests__/link-relay';
import { TLS_FIXTURE } from '../../net/__tests__/tls-fixture';
import { createFrameRelay, unwholeOf } from './frame-relay';
import {
  type TestTcpSocket,
  closedPort,
  PROBE,
  replaceResolver,
  startDropping,
  startHeard,
  watchResolver,
} from '../../net/__tests__/loopbacks-fixtures';
import { createMqttScript, type IMqttScript, type IScriptedLink } from './script';
import { codesOf, createTlsFront, PKI } from '../../net/__tests__/tls-front';
import { createTestClock, duesOn, nodeBufferOf } from '../../transport/__tests__/fixtures';
import type { Listened } from '../../runtime/listened';

// interfaces

interface IPacketParserEvents {
  packet: [packet: Packet];
}

type TestPacketParser = Listened<ReturnType<typeof parser>, IPacketParserEvents>;

// constants

const ID = 'ada';
const INBOX = Object.freeze(['bead', 'i', ID]);
const NAME = Object.freeze(['bead', 's', 'interop']);
const PASSWORD = 'secret';

// the words that refuse a password in the clear off the machine, and a URL's user information
const IN_THE_CLEAR =
  'a password crosses off the machine under TLS or over a leg secured elsewhere: link over mqtts or wss, or to a host on the loopback, or say its leg is secured elsewhere';
const USER_INFORMATION =
  "a broker's URL holds no user information: its id is its user, and its password its own";
// a secret a URL's user information holds, which no refusal names
const SECRET = 'probe-secret-7f3a';

// the fixture's certificate as a client's, under its key
const CERTIFIED = Object.freeze({ certificate: TLS_FIXTURE.cert, key: TLS_FIXTURE.key });

// how long a case waits on what its adapter does, as the script waits on a packet
const PATIENCE = 5_000;

// the Mosquitto the broker's legs play against, where one is given, and the user the WebSocket leg
// links as, which no case and no interop leg is
const MQTT_URL = process.env['BEAD_MQTT_URL'];
const MQTT_WS_URL = process.env['BEAD_MQTT_WS_URL'];
const MQTT_PASSWORD = process.env['BEAD_MQTT_PASSWORD'] ?? '';
const IS_MQTT_REQUIRED = process.env['BEAD_MQTT_REQUIRED'] === '1';
const NO_BROKER = 'no broker: BEAD_MQTT_URL is not set (node tools/mqtt-broker.mjs start)';
const FIXTURE_USER = 'fixture';
// ! users of the broker's that read every name, each linked by one case alone: a link of an id a
// case links meanwhile would take it over
const GROUP_USERS = Object.freeze(['quiet', 'late', 'flagged']);
// a CONNACK of 0x00, and the fixed header of a PUBLISH announcing 16,777,216 bytes after it
const CONNACK_BYTES = Object.freeze([0x20, 0x03, 0x00, 0x00, 0x00]);
// the same, its Session Present 1
const SESSION_PRESENT_BYTES = Object.freeze([0x20, 0x03, 0x01, 0x00, 0x00]);
const PAST_BYTES = Object.freeze([0x32, 0x80, 0x80, 0x80, 0x08]);

// helpers

/** An adapter of `ID` to `script`, its password `PASSWORD` unless a provider or a certificate is told. */
const adapterOf = (
  script: IMqttScript,
  options?: Partial<IMqttBrokerAdapterOptions>
): IMqttBrokerAdapter => {
  const password =
    options?.passwordProvider === undefined && options?.tls === undefined ? PASSWORD : undefined;

  return createMqttBrokerAdapter({ id: ID, password, url: script.url, ...options });
};

/** How a broker ends the link that asked it a name it refuses, and what its refusal says. */
const REFUSING_ENDINGS = [
  ['its SUBACK', '0x87'],
  ['its DISCONNECT', 'DISCONNECT 0x87, Not authorized'],
  ['both', '0x87'],
] as const;

/**
 * A broker over `script` that serves each link, but refuses `admin` the next `refusals` times it is
 * asked, ending that link by its SUBACK then its FIN, by a DISCONNECT in its SUBACK's place, or by
 * both in one write, once it read each name of `refused`, which it leaves unanswered.
 */
const refusingOf = (
  script: IMqttScript,
  given: {
    ending: (typeof REFUSING_ENDINGS)[number][0];
    refusals: number;
    refused?: readonly string[];
  }
) => {
  const { ending, refused = ['admin'] } = given;
  const links: IScriptedLink[] = [];
  const state = { isServing: true, refusals: given.refusals };

  const served = async (link: IScriptedLink): Promise<void> => {
    links.push(link);
    link.send({ cmd: 'connack', properties: {}, reasonCode: 0, sessionPresent: false });

    const left = new Set(
      refused.map((name) => {
        return `bead/s/${name}`;
      })
    );

    while (state.isServing && !link.isClosed) {
      const packet = await link.next(undefined, { within: 100 }).catch(() => {
        return undefined;
      });

      if (packet?.cmd === 'unsubscribe') {
        link.send({ cmd: 'unsuback', granted: [0], messageId: packet.messageId ?? 0 });
      } else if (packet?.cmd === 'subscribe') {
        const messageId = packet.messageId ?? 0;
        const isRefused =
          state.refusals > 0 &&
          packet.subscriptions.some(({ topic }) => {
            return left.delete(topic);
          });

        if (!isRefused) {
          link.send({ cmd: 'suback', granted: [1], messageId });

          continue;
        }

        if (left.size > 0) {
          continue;
        }

        state.refusals -= 1;
        link.write(
          Uint8Array.of(
            ...(ending === 'its DISCONNECT'
              ? []
              : [0x90, 4, messageId >> 8, messageId & 0xff, 0, 0x87]),
            ...(ending === 'its SUBACK' ? [] : [0xe0, 2, 0x87, 0])
          )
        );
        link.end();

        return;
      }
    }
  };
  const serving = (async (): Promise<void> => {
    const each: Promise<void>[] = [];

    while (state.isServing) {
      const link = await script.link({ within: 100 }).catch(() => {
        return undefined;
      });

      if (link !== undefined) {
        each.push(served(link));
      }
    }
    await Promise.all(each);
  })();

  return {
    links,
    /** Refuses `admin` the next `count` times. */
    refuse: (count: number): void => {
      state.refusals = count;
    },
    stop: (): Promise<void> => {
      state.isServing = false;

      return serving;
    },
  };
};

const refusalOf = (build: () => unknown): unknown => {
  try {
    build();
  } catch (error) {
    return error;
  }

  return undefined;
};

/** The words of the {@link ProgrammerError} that refuses an adapter of `options` as it is built. */
const builtRefusalOf = (options: IMqttBrokerAdapterOptions): string => {
  const refusal = refusalOf(() => {
    return createMqttBrokerAdapter(options);
  });

  expect(refusal).toBeInstanceOf(ProgrammerError);

  return (refusal as Error).message;
};

const failureOf = (pending: Promise<unknown>): Promise<unknown> => {
  return pending.then(
    () => {
      return undefined;
    },
    (error: unknown) => {
      return error;
    }
  );
};

/** `adapter` started, its link the script's next, answered by a CONNACK of `properties`. */
const linkUp = async (
  { adapter, script }: { adapter: IMqttBrokerAdapter; script: IMqttScript },
  options?: {
    properties?: Record<string, unknown> | undefined;
    will?: IBrokerStart['will'];
  }
): Promise<IScriptedLink & { connect: Packet }> => {
  const starting = adapter.start({ will: options?.will });
  const link = await script.link();

  link.send({
    cmd: 'connack',
    properties: options?.properties ?? {},
    reasonCode: 0,
    sessionPresent: false,
  });
  await starting;

  return link;
};

/** A SUBACK of `code` to the next SUBSCRIBE `link` reads, which it gives back. */
const subackOf = async (link: IScriptedLink, code: number): Promise<ISubscribePacket> => {
  const subscribe = (await link.next('subscribe')) as ISubscribePacket;

  link.send({
    cmd: 'suback',
    granted: [code],
    messageId: subscribe.messageId ?? 0,
    properties: {},
  });

  return subscribe;
};

/**
 * `stopping` settled, each UNSUBSCRIBE `link` reads meanwhile answered by an UNSUBACK of 0x00; the
 * filters they named, in their order.
 */
const unsubackedOf = async (link: IScriptedLink, stopping: Promise<unknown>): Promise<string[]> => {
  const filters: string[] = [];
  const stop = { isSettled: false };

  void stopping.finally(() => {
    stop.isSettled = true;
  });

  while (!stop.isSettled) {
    const unsubscribe = await link.next('unsubscribe', { within: 20 }).catch(() => {
      return undefined;
    });

    if (unsubscribe !== undefined) {
      filters.push(...(unsubscribe as { unsubscriptions: string[] }).unsubscriptions);
      link.send({
        cmd: 'unsuback',
        granted: [0],
        messageId: unsubscribe.messageId ?? 0,
        properties: {},
      });
    }
  }

  await stopping;

  return filters;
};

/** The messages and the downs `adapter` tells, as they come, each message settled at once where asked. */
const heardOf = (adapter: IMqttBrokerAdapter, options?: { isSettling?: boolean | undefined }) => {
  const messages: IBrokerMessage[] = [];
  const downs: IBrokerDown[] = [];

  adapter.on('message', (message) => {
    messages.push(message);

    if (options?.isSettling === true) {
      message.settle();
    }
  });
  adapter.on('down', (down) => {
    downs.push(down);
  });

  return { downs, messages };
};

/** Whether `link`'s adapter end closed within {@link PATIENCE}, its timer cleared either way. */
const closedWithin = async (link: IScriptedLink): Promise<boolean> => {
  const patience = new AbortController();

  try {
    return await Promise.race([
      link.closed.then(() => {
        return true;
      }),
      sleep(PATIENCE, false, { signal: patience.signal }),
    ]);
  } finally {
    // ! a timer left running outlives its case, and a later case of the worker counts it
    patience.abort();
  }
};

/** Polls `isDone` on the real clock until it holds, within five seconds. */
const until = async (isDone: () => boolean): Promise<void> => {
  const deadline = Date.now() + 5_000;

  while (!isDone() && Date.now() < deadline) {
    await sleep(5);
  }
};

/** `run`, each MQTT.js client that connects meanwhile kept in its order, its hook restored after. */
const withClients = async (run: (clients: MqttClient[]) => Promise<void>): Promise<void> => {
  const connect = MqttClient.prototype.connect;
  const clients: MqttClient[] = [];
  const hooked = mock.method(MqttClient.prototype, 'connect', function (this: MqttClient) {
    clients.push(this);

    return connect.call(this);
  });

  try {
    await run(clients);
  } finally {
    hooked.mock.restore();
  }
};

/**
 * A broker over a WebSocket of subprotocol mqtt, which answers each CONNECT by `answer`, a binary
 * CONNACK of 0x00 unless told; its server, its URL, and its close.
 */
const wsBrokerOf = async (answer?: (socket: WsSocket) => void, options?: { host?: string }) => {
  let capture: (value: { connect: Packet; host: string; target: string }) => void = () => {};
  const captured = new Promise<{ connect: Packet; host: string; target: string }>((resolve) => {
    capture = resolve;
  });
  const broker = new WsServer({
    handleProtocols: () => {
      return 'mqtt';
    },
    host: options?.host ?? '127.0.0.1',
    port: 0,
  });

  await once(broker, 'listening');
  broker.on('connection', (socket, request) => {
    const reader: TestPacketParser = parser({ protocolVersion: 5 });

    reader.once('packet', (connect: Packet) => {
      capture({ connect, host: request.headers.host ?? '', target: request.url ?? '' });
      if (answer === undefined) {
        socket.send(Uint8Array.from(CONNACK_BYTES));
      } else {
        answer(socket);
      }
    });
    socket.on('message', (data) => {
      reader.parse(nodeBufferOf(data));
    });
  });

  return {
    [Symbol.asyncDispose]: () => {
      return new Promise<void>((resolve) => {
        broker.close(() => {
          resolve();
        });
      });
    },
    broker,
    captured,
    url: `ws://${options?.host === '::1' ? '[::1]' : '127.0.0.1'}:${String((broker.address() as AddressInfo).port)}/mqtt`,
  };
};

/**
 * `client`'s receiving seam, the first `bytes.length` bytes it receives pushed as one read, which
 * must be `bytes`, whatever chunks TCP hands it; what comes after passes as it comes. The reads it
 * pushed so.
 */
const oneReadOf = (client: MqttClient, bytes: readonly number[]): { reads: number } => {
  const { stream } = client;
  const push = stream.push.bind(stream);
  const pushed = { reads: 0 };
  let received = Buffer.alloc(0);

  stream.push = (chunk: Buffer | null): boolean => {
    if (chunk === null || pushed.reads > 0) {
      return push(chunk);
    }

    received = Buffer.concat([received, chunk]);

    if (received.length < bytes.length) {
      return true;
    }

    expect(received).toEqual(Buffer.from(bytes));
    pushed.reads += 1;

    return push(received);
  };

  return pushed;
};

const cmdsOf = (link: Pick<IScriptedLink, 'packets'>): Packet['cmd'][] => {
  return link.packets.map(({ cmd }) => {
    return cmd;
  });
};

const publishOf = (
  packet: Partial<Omit<IPublishPacket, 'payload'>> & { payload: Uint8Array; topic: string }
): IPublishPacket => {
  return {
    cmd: 'publish',
    dup: false,
    qos: 1,
    retain: false,
    ...packet,
    payload: Buffer.from(packet.payload),
  };
};

/** A PUBACK to `identifier`, of `code`. */
const pubackBytes = (identifier: number, code: number): number[] => {
  return [0x40, 0x03, identifier >> 8, identifier & 0xff, code];
};

/** A SUBACK (9) or an UNSUBACK (11) to `identifier`, of `codes`, after `properties`. */
const ackBytes = (
  type: 9 | 11,
  {
    codes,
    identifier,
    properties = [],
  }: { codes: number[]; identifier: number; properties?: number[] }
): number[] => {
  return [
    type << 4,
    3 + properties.length + codes.length,
    identifier >> 8,
    identifier & 0xff,
    properties.length,
    ...properties,
    ...codes,
  ];
};

// a PUBLISH of QoS 0 to its inbox, written behind a packet a case plays
const INBOX_PUBLISH = Object.freeze([
  0x30,
  0x0e,
  0x00,
  0x0a,
  ...Buffer.from('bead/i/ada'),
  0x00,
  0x78,
]);

// an identifier no request of a link uses
const UNUSED = 0x7777;

// a broker's upgrade answered by hand, including bytes behind its head
const rawUpgradeOf = async (answer: (head: string) => string) => {
  const sockets = new Set<Socket>();
  let behind = 0;
  const server = createServer((socket: TestTcpSocket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    let head = '';
    const read = (chunk: Buffer): void => {
      head += chunk.toString('latin1');

      if (!head.includes('\r\n\r\n')) {
        return;
      }

      socket.off('data', read);
      socket.on('data', ({ length }: Buffer) => {
        behind += length;
      });
      const key = /^Sec-WebSocket-Key:\s*(.+)\r$/imu.exec(head)?.[1]?.trim() ?? '';
      // RFC 6455's handshake hash, which guards no secret
      const accept = createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      socket.write(
        answer(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: mqtt\r\n\r\n`
        ),
        'latin1'
      );
    };
    socket.on('data', read);
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  return {
    /** How many bytes came behind its clients' upgrades. */
    behind: () => {
      return behind;
    },
    url: `ws://127.0.0.1:${String((server.address() as AddressInfo).port)}/mqtt`,
    cut: () => {
      for (const socket of sockets) {
        socket.destroy();
      }
    },
    [Symbol.asyncDispose]: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }

      server.close();
      await once(server, 'close');
    },
  };
};

// a frame a broker writes, unmasked, of a payload under 64 KiB
const frameOf = (opcode: number, payload: readonly number[] | Uint8Array = []): Buffer => {
  const { length } = payload;

  return Buffer.from([
    0x80 | opcode,
    ...(length < 126 ? [length] : [126, length >> 8, length & 0xff]),
    ...payload,
  ]);
};

// a close frame of `code` and `reason`, or of no body where no code is given
const closeFrameOf = (code?: number, reason = ''): Buffer => {
  return code === undefined
    ? frameOf(0x8)
    : frameOf(0x8, [code >> 8, code & 0xff, ...Buffer.from(reason)]);
};

/** The close MQTT.js's own `ws` would write, held at its sender until `held.send` sends it. */
const holdSenderClose = () => {
  const require = createRequire(import.meta.url);
  const { Sender } = createRequire(require.resolve('mqtt'))('ws') as {
    // oxlint-disable-next-line bead/options-last -- `ws`'s own `Sender.close`, whatever it takes
    Sender: { prototype: { close: (...args: unknown[]) => void } };
  };
  const close = Sender.prototype.close;
  const held: { send?: () => void } = {};
  const hooked = mock.method(
    Sender.prototype,
    'close',
    // oxlint-disable-next-line bead/options-last -- `ws`'s own `Sender.close`, whatever it takes
    function (this: typeof Sender.prototype, ...args: unknown[]) {
      held.send = () => {
        close.apply(this, args);
      };
    }
  );

  return {
    held,
    [Symbol.dispose]: () => {
      hooked.mock.restore();
    },
  };
};

/** A frame its broker read, unmasked. */
interface IRawFrame {
  readonly opcode: number;
  readonly payload: Buffer;
}

/** One connection to {@link rawWsBrokerOf}: what its broker read on it, and its socket. */
interface IRawWsLink {
  /** Each close frame read, its code and reason, a close of no body's code none. */
  readonly closes: { code: number | undefined; reason: string }[];
  /** Its connection's end as its broker read it: a FIN, a reset, or neither yet. */
  readonly end: { isFin: boolean; isReset: boolean };
  /** Every frame read whole after its 101, in its order. */
  readonly frames: IRawFrame[];
  /** How many frames came whole before the one it holds, none held yet as `isHeld` is `false`. */
  heldAt: number;
  /** Whether its broker reads nothing more, held at the head of a frame of `holdsAt` bytes. */
  isHeld: boolean;
  /** Every MQTT packet its binary frames carried, in its order. */
  readonly packets: Packet[];
  /** Its broker reads again. */
  resume: () => void;
  /** Its broker's socket, open on its own side until it ends it. */
  readonly socket: Socket;
  /** How many bytes came of a frame not whole. */
  unread: () => number;
}

/**
 * A broker that answers its upgrade by hand and reads and writes raw frames after its 101, its
 * sockets half-open, which `ws`'s own server cannot be: it answers a close by itself. A CONNECT is
 * answered by a CONNACK of 0x00 unless `isAnswered` is `false`; `onPacket` is told each packet, and
 * `onClose` each close frame. It stops reading at the head of the first frame of `holdsAt` bytes or
 * more, until it resumes.
 */
const rawWsBrokerOf = async (options?: {
  holdsAt?: number;
  isAnswered?: boolean;
  onClose?: (link: IRawWsLink) => void;
  onPacket?: (link: IRawWsLink, packet: Packet) => void;
}) => {
  const links: IRawWsLink[] = [];
  const server = createServer({ allowHalfOpen: true }, (socket: TestTcpSocket) => {
    const link: IRawWsLink = {
      closes: [],
      end: { isFin: false, isReset: false },
      frames: [],
      heldAt: -1,
      isHeld: false,
      packets: [],
      resume: () => {
        link.isHeld = false;
        readFrames(Buffer.alloc(0));
        socket.resume();
      },
      socket,
      unread: () => {
        return chunks.reduce((sum, { length }) => {
          return sum + length;
        }, 0);
      },
    };
    const reader: TestPacketParser = parser({ protocolVersion: 5 });
    let head = '';
    // the bytes of frames not read yet, joined once `needed` of them came
    let chunks: Buffer[] = [];
    let needed = 2;

    links.push(link);
    reader.on('packet', (packet: Packet) => {
      link.packets.push(packet);

      if (packet.cmd === 'connect' && options?.isAnswered !== false) {
        socket.write(frameOf(0x2, CONNACK_BYTES));
      }

      options?.onPacket?.(link, packet);
    });
    socket.on('end', () => {
      link.end.isFin = true;
    });
    socket.on('error', () => {
      link.end.isReset = true;
    });

    // * each frame unmasked as it comes whole, its extended length of 16 or 64 bits read
    const readFrames = (chunk: Buffer): void => {
      chunks.push(chunk);

      if (link.isHeld || link.unread() < needed) {
        return;
      }

      let buffered = Buffer.concat(chunks);
      const isShortOf = (bytes: number): boolean => {
        needed = bytes;

        return buffered.length < bytes;
      };

      for (;;) {
        chunks = [buffered];

        if (isShortOf(2)) {
          return;
        }

        const isMasked = (buffered[1]! & 0x80) !== 0;
        let length = buffered[1]! & 0x7f;
        let offset = 2;

        if (length === 126) {
          if (isShortOf(4)) {
            return;
          }

          length = buffered.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (isShortOf(10)) {
            return;
          }

          length = Number(buffered.readBigUInt64BE(2));
          offset = 10;
        }

        if (length >= (options?.holdsAt ?? Infinity) && link.heldAt < 0) {
          link.heldAt = link.frames.length;
          link.isHeld = true;
          socket.pause();

          return;
        }

        const mask = isMasked ? buffered.subarray(offset, offset + 4) : Buffer.alloc(4);

        offset += isMasked ? 4 : 0;

        if (isShortOf(offset + length)) {
          return;
        }

        const payload = Buffer.from(buffered.subarray(offset, offset + length));

        for (let index = 0; index < payload.length; index += 1) {
          payload[index]! ^= mask[index % 4]!;
        }

        const frame = { opcode: buffered[0]! & 0x0f, payload };

        buffered = buffered.subarray(offset + length);
        link.frames.push(frame);

        if (frame.opcode === 0x8) {
          link.closes.push({
            code: payload.length >= 2 ? payload.readUInt16BE(0) : undefined,
            reason: payload.subarray(2).toString(),
          });
          options?.onClose?.(link);
        } else if (frame.opcode === 0x2) {
          reader.parse(payload);
        }
      }
    };
    const readHead = (chunk: Buffer): void => {
      head += chunk.toString('latin1');

      const end = head.indexOf('\r\n\r\n');

      if (end < 0) {
        return;
      }

      socket.off('data', readHead);
      const key = /^Sec-WebSocket-Key:\s*(.+)\r$/imu.exec(head)?.[1]?.trim() ?? '';
      // RFC 6455's handshake hash, which guards no secret
      const accept = createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');

      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: mqtt\r\n\r\n`,
        'latin1'
      );
      socket.on('data', readFrames);
      readFrames(Buffer.from(head.slice(end + 4), 'latin1'));
    };

    socket.on('data', readHead);
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  return {
    links,
    url: `ws://127.0.0.1:${String((server.address() as AddressInfo).port)}/mqtt`,
    [Symbol.asyncDispose]: async () => {
      for (const { socket } of links) {
        socket.destroy();
      }

      server.close();
      await once(server, 'close');
    },
  };
};

// a DISCONNECT of 0x8E, Session taken over
const TAKEN_OVER_BYTES = Object.freeze([0xe0, 0x01, 0x8e]);

// how long a case waits past a settle for a down that must not come: `ws`'s `close`, which follows
// its socket's destruction
const NO_DOWN_WAIT = 1_500;

// how long a case waits on the real clock once its test clock stands 1 ms before a bound
const BOUND_WAIT = 250;

// how long a case waits for what a loss or its broker's end brings at once
const LOSS_WAIT = 1_500;

const MEBIBYTE = 1_048_576;
const REASON_SUCCESS = 0x00;

const PINGRESP = Uint8Array.of(0xd0, 0x00);
// a packet of the reserved type 0 (MQTT 5.0 §2.1.2), which no client reads
const UNREADABLE = Uint8Array.of(0x00, 0x00);
const BEAT = Object.freeze([...Buffer.from('beat')]);
// the payload of a publication asked behind a frame under way, which its broker must never read
const MARKER = Uint8Array.of(0x02);

/** A PUBLISH of QoS 1 to its inbox as written, its payload its identifier. */
const inboxBytes = (messageId: number): Buffer => {
  return generate(
    publishOf({
      messageId,
      payload: Uint8Array.of(messageId >> 8, messageId & 0xff),
      topic: 'bead/i/ada',
    }),
    { protocolVersion: 5 }
  );
};

/** An UNSUBACK of 0x00 to `unsubscribe`, as written. */
const unsubackBytes = (unsubscribe: Packet): Buffer => {
  return Buffer.from(ackBytes(11, { codes: [0x00], identifier: unsubscribe.messageId ?? 0 }));
};

// 1 MiB of publications at most once to its inbox, 1 KiB each: past what any stream holds unread
const FLOOD_PACKETS = (() => {
  const one = generate(publishOf({ payload: new Uint8Array(1_024), qos: 0, topic: 'bead/i/ada' }), {
    protocolVersion: 5,
  });

  return Buffer.concat(
    Array.from({ length: 1_024 }, () => {
      return one;
    })
  );
})();
// the same, each packet one binary frame
const FLOOD = (() => {
  const length = FLOOD_PACKETS.length / 1_024;
  const frame = frameOf(0x2, FLOOD_PACKETS.subarray(0, length));

  return Buffer.concat(
    Array.from({ length: 1_024 }, () => {
      return frame;
    })
  );
})();

/** An adapter of `ID` to `broker`, over a WebSocket. */
const wsAdapterOf = (
  broker: { readonly url: string },
  options?: Partial<IMqttBrokerAdapterOptions>
): IMqttBrokerAdapter => {
  return createMqttBrokerAdapter({ id: ID, password: PASSWORD, url: broker.url, ...options });
};

/** A broker that grants each SUBSCRIBE and lets each filter go at once. */
const answerAsHeld = (link: IRawWsLink, packet: Packet): void => {
  if (packet.cmd === 'subscribe') {
    link.socket.write(
      frameOf(0x2, ackBytes(9, { codes: [0x01], identifier: packet.messageId ?? 0 }))
    );
  } else if (packet.cmd === 'unsubscribe') {
    link.socket.write(frameOf(0x2, unsubackBytes(packet)));
  }
};

/** A broker that answers its client's close by its own, then ends its writing. */
const answerClose = (link: IRawWsLink): void => {
  link.socket.write(closeFrameOf(1000));
  link.socket.end();
};

/** A stop under way, and whether it settled. */
interface IWatched {
  readonly isSettled: boolean;
}

const watched = (stopping: Promise<void>): IWatched => {
  const stop = { isSettled: false };

  void stopping.finally(() => {
    stop.isSettled = true;
  });

  return stop;
};

/** Whether `stop` settles within `milliseconds` of the real clock. */
const isWithin = async (stop: IWatched, milliseconds: number): Promise<boolean> => {
  const deadline = Date.now() + milliseconds;

  while (!stop.isSettled && Date.now() < deadline) {
    await sleep(5);
  }

  return stop.isSettled;
};

/** Whether a down is told at once. */
const isTold = async (downs: readonly IBrokerDown[]): Promise<boolean> => {
  const deadline = Date.now() + LOSS_WAIT;

  while (downs.length === 0 && Date.now() < deadline) {
    await sleep(5);
  }

  return downs.length > 0;
};

/**
 * `link`'s adapter end closed, rather than its writing alone: what its broker writes after meets a
 * reset (RFC 9293 §3.6.1), where one that still reads drops it.
 */
const expectClosed = async (link: IScriptedLink): Promise<void> => {
  link.write(PINGRESP);
  await sleep(BOUND_WAIT);

  if (!link.isClosed) {
    link.write(PINGRESP);
  }

  expect(await closedWithin(link)).toBe(true);
};

/**
 * Publications at most once of 1 MiB asked of `adapter`, each once the one before is taken, until its
 * broker, which reads nothing, holds one unwritten: how many were taken, and what that one fails with.
 */
const stallOf = async (
  adapter: IMqttBrokerAdapter
): Promise<{ taken: number; unwritten: Promise<unknown> }> => {
  for (let taken = 0; taken < 64; taken += 1) {
    const payload = new Uint8Array(MEBIBYTE);

    payload[0] = taken;

    const outcome = { isSettled: false };
    const publishing = failureOf(adapter.publish({ payload, topic: INBOX })).finally(() => {
      outcome.isSettled = true;
    });

    await Promise.race([publishing, sleep(BOUND_WAIT)]);

    if (!outcome.isSettled) {
      return { taken, unwritten: publishing };
    }
  }

  throw new Error('its broker reads nothing, and 64 MiB went');
};

/** The first byte of each payload of 1 MiB read whole, in its order. */
const wholeOf = (link: Pick<IScriptedLink, 'packets'>): number[] => {
  return link.packets
    .filter((packet) => {
      return packet.cmd === 'publish' && packet.payload.length === MEBIBYTE;
    })
    .map((packet) => {
      return (packet as { payload: Buffer }).payload[0] ?? -1;
    });
};

/** What a stalled link's broker read: each publication taken, whole, in order, and no DISCONNECT. */
const expectTaken = (link: Pick<IScriptedLink, 'packets'>, taken: number): void => {
  const whole = wholeOf(link);

  expect(whole).toEqual([...whole.keys()]);
  expect(whole.length).toBeGreaterThanOrEqual(taken);
  expect(cmdsOf(link)).not.toContain('disconnect');
};

/** 64 publications of 1 MiB, asked of a link whose broker stopped reading at the first. */
interface IHold {
  /** The first of them neither taken nor failed. */
  readonly firstUnsettled: () => number;
  /** What gives each up. */
  readonly givingUp: readonly AbortController[];
  /** What each settles with, a failure or nothing. */
  readonly settling: readonly Promise<unknown>[];
  /** The index of each taken. */
  readonly taken: readonly number[];
}

/** `adapter`'s broker held at the head of a frame of 1 MiB, 64 of them asked, each in its own turn. */
const holdOf = async ({
  adapter,
  link,
}: {
  adapter: IMqttBrokerAdapter;
  link: IRawWsLink;
}): Promise<IHold> => {
  const givingUp: AbortController[] = [];
  const settling: Promise<unknown>[] = [];
  const settled = new Set<number>();
  const taken: number[] = [];

  for (let index = 0; index < 64; index += 1) {
    const payload = new Uint8Array(MEBIBYTE);
    const signal = new AbortController();

    payload[0] = index;
    givingUp.push(signal);
    settling.push(
      adapter
        .publish({ payload, signal: signal.signal, topic: INBOX })
        .then(
          () => {
            taken.push(index);

            return undefined;
          },
          (error: unknown) => {
            return error;
          }
        )
        .finally(() => {
          settled.add(index);
        })
    );
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }

  await until(() => {
    return link.isHeld;
  });
  expect(link.isHeld).toBe(true);
  // ! until both systems' buffers are full: on Linux they take whole frames past the held one, its
  // close behind them
  await sleep(BOUND_WAIT);

  return {
    firstUnsettled: () => {
      return settling.findIndex((_, index) => {
        return !settled.has(index);
      });
    },
    givingUp,
    settling,
    taken,
  };
};

/**
 * What its broker read of `hold` once it read again, to its connection's end: whole publications in
 * their order, each taken among them, then at most the leading pieces of one more, never its payload
 * nor what waited behind; `pongs` of its ping. Only a pong may follow its close. A last frame may be cut
 * short where `isCut` alone.
 */
const expectReadPastHold = (
  link: IRawWsLink,
  { hold, isCut = false, pongs = 0 }: { hold: IHold; isCut?: boolean; pongs?: number }
): void => {
  const whole = wholeOf(link);
  const past = link.frames.slice(link.heldAt);
  const last = past.findLastIndex(({ payload }) => {
    return payload.length >= MEBIBYTE;
  });
  const pieces = Buffer.concat(
    past
      .slice(last + 1)
      .filter(({ opcode }) => {
        return opcode === 0x2;
      })
      .map(({ payload }) => {
        return payload;
      })
  );
  // * what MQTT.js writes of a PUBLISH before its payload: its header and its topic, then its
  // identifier at least once and its properties, a packet in pieces
  const qos =
    (
      link.packets.findLast(({ cmd }) => {
        return cmd === 'publish';
      }) as IPublishPacket | undefined
    )?.qos ?? 1;
  const head = generate(
    publishOf({ messageId: 1, payload: new Uint8Array(MEBIBYTE), qos, topic: 'bead/i/ada' }),
    { protocolVersion: 5 }
  ).subarray(0, -MEBIBYTE);

  expect(whole).toEqual([...whole.keys()]);
  expect(whole.length).toBeLessThan(64);
  expect(whole).toEqual(expect.arrayContaining([...hold.taken]));
  expect(pieces.length).toBeLessThanOrEqual(head.length);
  expect(pieces.subarray(0, 16)).toEqual(head.subarray(0, Math.min(16, pieces.length)));
  expect(cmdsOf(link)).not.toContain('disconnect');
  expect(
    link.frames.filter(({ opcode }) => {
      return opcode === 0xa;
    })
  ).toEqual(
    Array.from({ length: pongs }, () => {
      return { opcode: 0xa, payload: Buffer.from(BEAT) };
    })
  );

  if (link.closes.length > 0) {
    const closeAt = link.frames.findIndex(({ opcode }) => {
      return opcode === 0x8;
    });
    expect(
      link.frames.slice(closeAt + 1).every(({ opcode }) => {
        return opcode === 0xa;
      })
    ).toBe(true);
  }

  if (!isCut) {
    expect(link.unread()).toBe(0);
  }
};

/** A relay in front of `port` that keeps the length of each TLS record its client writes, whole. */
const recordRelayOf = async (port: number) => {
  const records: number[] = [];
  const sockets = new Set<Socket>();
  let buffered = Buffer.alloc(0);
  const server = createServer({ allowHalfOpen: true }, (client) => {
    const onward = connect({ allowHalfOpen: true, host: '127.0.0.1', port });

    for (const socket of [client, onward]) {
      sockets.add(socket);
      socket.on('error', () => {});
    }

    client.on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);

      // * a record's header: its type, its version, then its length on two bytes (RFC 8446 §5.1)
      while (buffered.length >= 5 && buffered.length >= 5 + buffered.readUInt16BE(3)) {
        const length = 5 + buffered.readUInt16BE(3);

        records.push(length);
        buffered = buffered.subarray(length);
      }
    });
    client.pipe(onward).pipe(client);
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  return {
    port: (server.address() as AddressInfo).port,
    records,
    [Symbol.asyncDispose]: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }

      server.close();
      await once(server, 'close');
    },
  };
};

// definition

test.describe('createMqttBrokerAdapter', () => {
  test('fails its start on a disconnect or another packet before its CONNACK', async () => {
    // * each with a CONNACK and a PUBLISH to its inbox right behind it, which put no link up
    const cases = [
      { packet: [0xe0, 0x02, 0x87, 0x00], reason: 'DISCONNECT 0x87, Not authorized' },
      { packet: [0xe0, 0x02, 0x8e, 0x05], reason: 'DISCONNECT 0x8E, Session taken over' },
      { packet: [0xe0, 0x00], reason: 'DISCONNECT 0x00, Normal disconnection' },
      { packet: [...PINGRESP], reason: 'its broker sent another packet first' },
      { packet: [...INBOX_PUBLISH], reason: 'its broker sent another packet first' },
    ];

    for (const { packet, reason } of cases) {
      const adapter = adapterOf(script);
      const { downs, messages } = heardOf(adapter);
      const starting = failureOf(adapter.start());
      const link = await script.link();

      link.write(Uint8Array.from([...packet, ...CONNACK_BYTES, ...INBOX_PUBLISH]));
      expect(await starting).toMatchObject({
        message: `the link of ada ended before its CONNACK: ${reason}`,
      });
      expect(await closedWithin(link)).toBe(true);
      expect(adapter.isLinked).toBe(false);
      expect(cmdsOf(link)).toEqual(['connect']);
      await sleep(BOUND_WAIT);
      expect([downs, messages]).toEqual([[], []]);
      await adapter.stop();
    }
  });

  test('fails its start over a WebSocket whose upgrade answers no subprotocol mqtt', async () => {
    const field = 'Sec-WebSocket-Protocol: mqtt\r\n';

    // * none, another case, `mqtt` beside another token, `mqtt` on two lines, and an empty value
    for (const answered of [
      '',
      'Sec-WebSocket-Protocol: MQTT\r\n',
      'Sec-WebSocket-Protocol: mqtt, mqttv3.1\r\n',
      `${field}${field}`,
      'Sec-WebSocket-Protocol: \r\n',
    ]) {
      await using broker = await rawUpgradeOf((head) => {
        return head.replace(field, answered);
      });
      const adapter = createMqttBrokerAdapter({ id: ID, password: PASSWORD, url: broker.url });
      const { downs } = heardOf(adapter);

      expect(await failureOf(adapter.start()), answered).toMatchObject({
        message:
          "the link of ada ended before its CONNACK: its broker's upgrade answered no subprotocol mqtt",
      });
      expect(adapter.isLinked).toBe(false);
      await sleep(BOUND_WAIT);
      // * no CONNECT, nor a close: no WebSocket opened
      expect(broker.behind(), answered).toBe(0);
      expect(downs).toEqual([]);
      await adapter.stop();
    }
  });

  test('fails its start over a WebSocket whose upgrade is no 101, accepts another key or names an extension', async () => {
    for (const fault of ['status', 'key', 'extension']) {
      await using broker = await rawUpgradeOf((head) => {
        if (fault === 'status') {
          return head.replace('101 Switching Protocols', '200 OK');
        }

        if (fault === 'key') {
          return head.replace(
            /Sec-WebSocket-Accept: .+\r/u,
            'Sec-WebSocket-Accept: AAAAAAAAAAAAAAAAAAAAAAAAAAA=\r'
          );
        }

        return head.replace('\r\n\r\n', '\r\nSec-WebSocket-Extensions: permessage-deflate\r\n\r\n');
      });
      const adapter = createMqttBrokerAdapter({ id: ID, password: PASSWORD, url: broker.url });
      const failure = await failureOf(adapter.start());

      expect(failure).toBeInstanceOf(GenericError);
      expect(failure).toHaveProperty(
        'message',
        expect.stringContaining('the link of ada ended before its CONNACK:')
      );
      expect(failure).toHaveProperty(
        'message',
        expect.stringContaining(
          fault === 'status'
            ? '200'
            : fault === 'key'
              ? 'Sec-WebSocket-Accept'
              : 'Sec-WebSocket-Extensions'
        )
      );
      expect(adapter.isLinked).toBe(false);
      await adapter.stop();
    }
  });

  test('loses its link where its broker reads nothing under a steady flow at most once, its Keep Alive counted from what was written', async () => {
    const adapter = adapterOf(script, {
      delivery: BROKER_DELIVERIES.AT_MOST_ONCE,
      keepAlive: 1_000,
      connectTimeout: 500,
    });
    const { downs } = heardOf(adapter);
    const link = await linkUp({ adapter, script });
    const publishing: Promise<unknown>[] = [];
    const payload = new Uint8Array(1_048_576);
    link.pause();
    for (let index = 0; index < 64; index += 1) {
      publishing.push(
        adapter.publish({ payload, topic: INBOX }).catch((error: unknown) => {
          return error;
        })
      );
    }
    const started = Date.now();
    try {
      while (downs.length === 0 && Date.now() - started < PATIENCE) {
        publishing.push(
          adapter.publish({ payload: Uint8Array.of(1), topic: INBOX }).catch((error: unknown) => {
            return error;
          })
        );
        // real I/O and the MQTT library's Keep Alive run on the platform's clock
        await sleep(200);
      }
      expect(downs).toEqual([{ isTakenOver: false }]);
      expect(Date.now() - started).toBeLessThan(3_000);
      const failed = (await Promise.all(publishing)).filter((outcome) => {
        return outcome !== BROKER_PUBLISHED.TAKEN;
      });
      expect(failed.length).toBeGreaterThan(0);
      for (const failure of failed) {
        expect(String(failure)).toContain('the link of ada went down');
      }
    } finally {
      link.resume();
      await adapter.stop();
    }
  });

  test("names the broker's OPEN refusal when a PUBACK of 0x87 comes before its DISCONNECT (spec 15.21, 15.28)", async () => {
    for (let attempt = 0; attempt < 12; attempt += 1) {
      await using participant = createBrokerParticipant({ adapter: adapterOf(script) });
      const starting = participant.start();
      const link = await script.link();
      link.send({ cmd: 'connack', properties: {}, reasonCode: 0, sessionPresent: false });
      await subackOf(link, 1);
      await starting;

      const opening = participant
        .client()
        .connect({ server: 'peer' })
        .catch((reason: unknown) => {
          return reason;
        });
      const open = (await link.next('publish')) as IPublishPacket;
      expect(open.topic).toBe('bead/s/peer');
      const identifier = open.messageId ?? 0;

      link.write(
        Uint8Array.of(0x40, 4, identifier >> 8, identifier & 0xff, 0x87, 0, 0xe0, 2, 0x87, 0)
      );
      link.end();

      expect(String(await opening)).toContain('its broker refused an OPEN');
      expect(String(await opening)).toContain('PUBACK 0x87');

      // * its library's error beneath the refusal, its Reason Code read there
      const refused = ((await opening) as Error).cause as Error;

      expect(refused).toBeInstanceOf(BrokerDeniedError);
      expect(refused.cause).toMatchObject({ code: 0x87 });
    }
  });

  test('holds what waits for its broker to maximumUnsentBytes over a link at most once whose broker reads nothing, and loses the connection with a CLOSE of 4000 past it', async () => {
    const bound = 1_048_576;
    const size = 60_000;
    const adapter = adapterOf(script, { delivery: BROKER_DELIVERIES.AT_MOST_ONCE });
    await using participant = createBrokerParticipant({ adapter, heartbeat: Infinity });
    const client = participant.client({ maximumUnsentBytes: bound });
    const errors: string[] = [];
    client.on('error', (error) => {
      errors.push(error.message);
    });
    const connecting = client.connect({ server: 'interop' });
    const link = await script.link();
    link.send({ cmd: 'connack', reasonCode: 0, sessionPresent: false, properties: {} });
    await subackOf(link, 1);
    const opened = (await link.next('publish')) as IPublishPacket;
    const read = readParcel(new Uint8Array(opened.payload as Buffer));
    expect('parcel' in read).toBe(true);
    if (!('parcel' in read)) {
      throw new Error('its OPEN does not read');
    }
    expect(opened.topic).toBe('bead/s/interop');
    const half = new Uint8Array(8);
    half.set([0x0b, 0x0b], 6);
    link.pause();
    link.send({
      cmd: 'publish',
      qos: 0,
      retain: false,
      dup: false,
      topic: 'bead/i/ada',
      payload: Buffer.from(
        writeParcel({
          kind: ParcelKind.ACCEPT,
          flags: 0,
          opener: read.parcel.opener,
          acceptor: half,
          sequence: 1,
          id: 'bob',
          incarnation: Uint8Array.from([...new Uint8Array(8), ...half]),
          bound: 65_536,
        })
      ),
    });
    await connecting;
    let largest = 0;
    try {
      for (
        let sent = 0;
        sent * size < 64 * 1_048_576 && errors.length === 0 && client.isOpen();
        sent += 1
      ) {
        await client.send({ data: new Uint8Array(size) }).catch(() => {});
        // separate writes need real I/O turns while the broker reads nothing
        await sleep(1);
        const unsent = participant.gauges().counts['largestUnsentBytes'] ?? 0;
        expect(unsent).toBeLessThanOrEqual(bound);
        largest = Math.max(largest, unsent);
      }
      await until(() => {
        return errors.length > 0;
      });
      expect(errors).toEqual([
        'the connection to bob is closed with 4000: what waits for its broker would pass maximumUnsentBytes, 1048576 bytes',
      ]);
      expect(largest + size).toBeGreaterThan(bound);
      expect(client.isClosed()).toBe(true);
      expect(adapter.isLinked).toBe(true);
    } finally {
      link.resume();
    }
    await until(() => {
      return link.packets.some((packet) => {
        if (packet.cmd !== 'publish' || packet.topic !== 'bead/i/bob') {
          return false;
        }
        const parcel = readParcel(new Uint8Array(packet.payload as Buffer));
        return 'parcel' in parcel && parcel.parcel.kind === ParcelKind.CLOSE;
      });
    });
    const parcels = link.packets
      .filter((packet) => {
        return packet.cmd === 'publish' && packet.topic === 'bead/i/bob';
      })
      .map((packet) => {
        const parcel = readParcel(new Uint8Array((packet as IPublishPacket).payload as Buffer));
        if (!('parcel' in parcel)) {
          throw new Error('a parcel does not read');
        }
        return parcel.parcel;
      });
    const data = parcels.filter((parcel) => {
      return parcel.kind === ParcelKind.DATA;
    });
    expect(data.length).toBeGreaterThan(0);
    expect(
      data.map((parcel) => {
        return parcel.sequence;
      })
    ).toEqual(
      data.map((_, index) => {
        return index + 3;
      })
    );
    expect(parcels.at(-1)).toMatchObject({
      code: 4000,
      kind: ParcelKind.CLOSE,
      sequence: data.length + 3,
    });
    await unsubackedOf(link, participant[Symbol.asyncDispose]());
  });

  test('opens its WebSocket on a 101 whose Connection lists Upgrade among other tokens, reading what came behind it', async () => {
    await using broker = await rawUpgradeOf((head) => {
      return (
        head.replace('Connection: Upgrade', 'Connection: keep-alive, Upgrade') +
        Buffer.from([0x82, 5, ...CONNACK_BYTES]).toString('latin1')
      );
    });
    const adapter = createMqttBrokerAdapter({ id: ID, password: PASSWORD, url: broker.url });

    try {
      await adapter.start();
      expect(adapter.isLinked).toBe(true);
    } finally {
      broker.cut();
      await adapter.stop();
    }
  });

  test("answers a ping with a pong of its payload between a message's fragments", async () => {
    const ponged: { payload?: Buffer } = {};
    await using broker = await wsBrokerOf((socket) => {
      socket.once('pong', (payload) => {
        ponged.payload = payload;
      });
      socket.send(Uint8Array.from(CONNACK_BYTES.slice(0, 2)), { fin: false });
      socket.ping('beat');
      socket.send(Uint8Array.from(CONNACK_BYTES.slice(2)), { fin: true });
    });
    const adapter = createMqttBrokerAdapter({ id: ID, password: PASSWORD, url: broker.url });

    try {
      await adapter.start();
      expect(adapter.isLinked).toBe(true);
      await until(() => {
        return ponged.payload !== undefined;
      });
      expect(ponged.payload).toEqual(Buffer.from('beat'));
    } finally {
      await adapter.stop();
    }
  });

  test('loses its link once its MQTT WebSocket peer closes or ends without a close frame', async () => {
    for (const clean of [false, true]) {
      await using broker = await wsBrokerOf();
      const adapter = createMqttBrokerAdapter({ id: ID, password: PASSWORD, url: broker.url });
      const { downs } = heardOf(adapter);

      await adapter.start();
      expect(adapter.isLinked).toBe(true);
      const socket = [...broker.broker.clients][0]!;
      const closed = once(socket, 'close');

      if (clean) {
        socket.close();
      } else {
        socket.terminate();
      }
      const [code, reason] = (await closed) as unknown[];

      // * a close of no body answered with 1000 (RFC 6455 §7.4.1)
      if (clean) {
        expect(code).toBe(1000);
        expect(reason).toEqual(Buffer.alloc(0));
      }

      await until(() => {
        return downs.length > 0;
      });
      expect(downs).toEqual([{ isTakenOver: false }]);
      expect(adapter.isLinked).toBe(false);
      await adapter.stop();
    }
  });

  test('ends its MQTT WebSocket with a close frame after its DISCONNECT packet', async () => {
    await using broker = await wsBrokerOf();
    const adapter = createMqttBrokerAdapter({ id: ID, password: PASSWORD, url: broker.url });
    const { downs } = heardOf(adapter);

    await adapter.start();
    const socket = [...broker.broker.clients][0]!;
    const order: string[] = [];
    let packet = Buffer.alloc(0);
    socket.on('message', (payload) => {
      packet = Buffer.concat([packet, Buffer.from(payload as Buffer)]);

      if (packet.length === 4) {
        expect(packet).toEqual(Buffer.from([0xe0, 2, 0, 0]));
        order.push('disconnect');
      }
    });
    const closed = once(socket, 'close').then((outcome: unknown[]) => {
      expect(outcome[0]).toBe(1000);
      expect(outcome[1]).toEqual(Buffer.alloc(0));
      order.push('close');
    });

    await adapter.stop();
    await closed;
    expect(order).toEqual(['disconnect', 'close']);
    expect(adapter.isLinked).toBe(false);
    expect(downs).toEqual([]);
  });

  // * a raw broker after its 101 from here on: `ws`'s own server answers a close by itself

  test('drains its MQTT WebSocket, answering a ping after its close', async () => {
    await using broker = await rawWsBrokerOf();
    const adapter = createMqttBrokerAdapter({ id: ID, password: PASSWORD, url: broker.url });
    await adapter.start();
    const link = broker.links[0]!;
    const stop = { isSettled: false };
    const stopping = adapter.stop().finally(() => {
      stop.isSettled = true;
    });

    await until(() => {
      return link.closes.length > 0;
    });
    expect(cmdsOf(link)).toEqual(['connect', 'disconnect']);
    expect(link.closes).toEqual([{ code: 1000, reason: '' }]);
    const frames = link.frames.length;

    link.socket.write(frameOf(0x9, BEAT));
    await until(() => {
      return link.frames.length > frames;
    });
    expect(link.frames.slice(frames)).toEqual([{ opcode: 0xa, payload: Buffer.from(BEAT) }]);
    expect(link.end).toEqual({ isFin: false, isReset: false });
    expect(stop.isSettled).toBe(false);

    link.socket.write(closeFrameOf(1000));
    await until(() => {
      return link.end.isFin || link.end.isReset;
    });
    expect(link.end).toEqual({ isFin: true, isReset: false });
    expect(link.frames).toHaveLength(frames + 1);
    expect(stop.isSettled).toBe(false);
    link.socket.end();
    await stopping;
  });

  test("loses its link over an MQTT WebSocket while its answer to the broker's close waits to be written", async () => {
    await using broker = await rawWsBrokerOf();
    using close = holdSenderClose();
    const adapter = createMqttBrokerAdapter({ id: ID, password: PASSWORD, url: broker.url });
    const { downs } = heardOf(adapter);
    await adapter.start();
    const link = broker.links[0]!;

    link.socket.write(closeFrameOf(1001, 'going away'));
    await until(() => {
      return close.held.send !== undefined && downs.length > 0;
    });
    expect(close.held.send).toBeDefined();
    expect(downs).toEqual([{ isTakenOver: false }]);
    expect(adapter.isLinked).toBe(false);
    expect(link.closes).toEqual([]);

    close.held.send?.();
    await until(() => {
      return link.closes.length > 0;
    });
    expect(link.closes).toEqual([{ code: 1001, reason: 'going away' }]);
    link.socket.end();
    await adapter.stop();
  });

  test('closes its MQTT WebSocket writer gate before telling its link is down', async () => {
    await using broker = await rawWsBrokerOf({
      isAnswered: false,
      onPacket: (link, packet) => {
        // * a Receive Maximum of 1: its second publication waits on a PUBACK that never comes
        if (packet.cmd === 'connect') {
          link.socket.write(frameOf(0x2, [0x20, 0x06, 0x00, 0x00, 0x03, 0x21, 0x00, 0x01]));
        }
      },
    });
    const adapter = createMqttBrokerAdapter({ id: ID, password: PASSWORD, url: broker.url });
    const { downs } = heardOf(adapter);
    await adapter.start();
    const link = broker.links[0]!;

    const sent = failureOf(adapter.publish({ payload: Uint8Array.of(1), topic: INBOX }));
    await until(() => {
      return cmdsOf(link).includes('publish');
    });
    const queued = failureOf(adapter.publish({ payload: Uint8Array.of(2), topic: INBOX }));

    link.socket.write(closeFrameOf(1001));
    await until(() => {
      return downs.length > 0;
    });
    expect(downs).toEqual([{ isTakenOver: false }]);
    expect(await sent).toBeInstanceOf(GenericError);
    expect(await queued).toBeInstanceOf(GenericError);
    await until(() => {
      return link.end.isFin || link.end.isReset;
    });
    expect(link.closes).toEqual([{ code: 1001, reason: '' }]);
    expect(cmdsOf(link)).toEqual(['connect', 'publish']);
    link.socket.end();
    await adapter.stop();
  });

  test('ends its MQTT WebSocket without a reset when its stop times out after its DISCONNECT is written', async () => {
    await using broker = await rawWsBrokerOf();
    using close = holdSenderClose();
    const clock = createTestClock();
    const adapter = createMqttBrokerAdapter({
      connectTimeout: 500,
      id: ID,
      password: PASSWORD,
      url: broker.url,
      [PLATFORM]: clock,
    });
    await adapter.start();
    const link = broker.links[0]!;
    const stopping = adapter.stop();

    await until(() => {
      return close.held.send !== undefined && cmdsOf(link).includes('disconnect');
    });
    expect(close.held.send).toBeDefined();
    expect(cmdsOf(link)).toEqual(['connect', 'disconnect']);
    expect(link.closes).toEqual([]);

    await clock.tickAsync(500);
    await stopping;
    await until(() => {
      return link.end.isFin || link.end.isReset;
    });
    expect(link.end).toEqual({ isFin: true, isReset: false });
    expect(link.closes).toEqual([]);
  });

  test('stops before its MQTT WebSocket receives its CONNACK', async () => {
    await using broker = await rawWsBrokerOf({ isAnswered: false });
    const adapter = createMqttBrokerAdapter({ id: ID, password: PASSWORD, url: broker.url });
    const { downs } = heardOf(adapter);
    const starting = failureOf(adapter.start());
    await until(() => {
      return (
        broker.links[0]?.packets.some(({ cmd }) => {
          return cmd === 'connect';
        }) === true
      );
    });
    const link = broker.links[0]!;

    await adapter.stop();
    expect(await starting).toBeInstanceOf(GenericError);
    await until(() => {
      return link.closes.length > 0;
    });
    expect(cmdsOf(link)).toEqual(['connect']);
    expect(link.closes).toEqual([{ code: 1000, reason: '' }]);
    expect(adapter.isLinked).toBe(false);
    expect(downs).toEqual([]);

    link.socket.end(closeFrameOf(1000));
    await until(() => {
      return link.end.isFin || link.end.isReset;
    });
    expect(link.end).toEqual({ isFin: true, isReset: false });
    expect(link.closes).toHaveLength(1);
  });

  test("holds its stop over an MQTT WebSocket until its broker's close and the end of its connection", async () => {
    await using broker = await rawWsBrokerOf();
    const clock = createTestClock();
    const adapter = createMqttBrokerAdapter({
      id: ID,
      password: PASSWORD,
      url: broker.url,
      [PLATFORM]: clock,
    });
    const { downs } = heardOf(adapter);

    await adapter.start();
    const link = broker.links[0]!;
    const stop = { isSettled: false };
    const stopping = adapter.stop().finally(() => {
      stop.isSettled = true;
    });

    await until(() => {
      return link.closes.length > 0;
    });
    expect(cmdsOf(link)).toEqual(['connect', 'disconnect']);
    expect(link.closes).toEqual([{ code: 1000, reason: '' }]);

    // * its broker silent, 1 ms before its close bound
    await clock.tickAsync(4_999);
    await sleep(BOUND_WAIT);
    expect(stop.isSettled).toBe(false);

    // * its broker's close read, its TCP held
    link.socket.write(closeFrameOf(1000));
    await sleep(BOUND_WAIT);
    expect(stop.isSettled).toBe(false);

    link.socket.end();
    await until(() => {
      return stop.isSettled;
    });
    expect(stop.isSettled).toBe(true);
    await stopping;
    expect(link.closes).toHaveLength(1);
    expect(downs).toEqual([]);
  });

  test('ends its stop over an MQTT WebSocket once its connect timeout passed, its broker silent after its close', async () => {
    await using broker = await rawWsBrokerOf();
    const clock = createTestClock();
    const adapter = createMqttBrokerAdapter({
      connectTimeout: 500,
      id: ID,
      password: PASSWORD,
      url: broker.url,
      [PLATFORM]: clock,
    });
    const { downs } = heardOf(adapter);

    await adapter.start();
    const link = broker.links[0]!;
    const stop = { isSettled: false };
    const stopping = adapter.stop().finally(() => {
      stop.isSettled = true;
    });

    await until(() => {
      return link.closes.length > 0;
    });
    expect(cmdsOf(link)).toEqual(['connect', 'disconnect']);
    expect(link.closes).toEqual([{ code: 1000, reason: '' }]);
    const frames = link.frames.length;

    await clock.tickAsync(499);
    await sleep(BOUND_WAIT);
    expect(stop.isSettled).toBe(false);
    expect(link.end).toEqual({ isFin: false, isReset: false });

    await clock.tickAsync(1);
    await until(() => {
      return stop.isSettled && (link.end.isFin || link.end.isReset);
    });
    expect(stop.isSettled).toBe(true);
    expect(link.end.isFin || link.end.isReset).toBe(true);
    await stopping;
    expect(link.frames).toHaveLength(frames);
    await sleep(NO_DOWN_WAIT);
    expect(downs).toEqual([]);
  });

  test('ends its stop over an MQTT WebSocket five seconds after its close, its broker silent', async () => {
    await using broker = await rawWsBrokerOf();
    const clock = createTestClock();
    const adapter = createMqttBrokerAdapter({
      connectTimeout: 30_000,
      id: ID,
      password: PASSWORD,
      url: broker.url,
      [PLATFORM]: clock,
    });
    const { downs } = heardOf(adapter);

    await adapter.start();
    const link = broker.links[0]!;
    const stop = { isSettled: false };
    const stopping = adapter.stop().finally(() => {
      stop.isSettled = true;
    });

    await until(() => {
      return link.closes.length > 0;
    });
    expect(cmdsOf(link)).toEqual(['connect', 'disconnect']);
    expect(link.closes).toEqual([{ code: 1000, reason: '' }]);
    const frames = link.frames.length;

    await clock.tickAsync(4_999);
    await sleep(BOUND_WAIT);
    expect(stop.isSettled).toBe(false);
    expect(link.end).toEqual({ isFin: false, isReset: false });

    await clock.tickAsync(1);
    await until(() => {
      return stop.isSettled && (link.end.isFin || link.end.isReset);
    });
    expect(stop.isSettled).toBe(true);
    expect(link.end.isFin || link.end.isReset).toBe(true);
    await stopping;
    expect(link.frames).toHaveLength(frames);
    await sleep(NO_DOWN_WAIT);
    expect(downs).toEqual([]);
  });

  test('sends one close of 1000 at its stop over an MQTT WebSocket whose broker closes as it reads its DISCONNECT', async () => {
    // * as Mosquitto 2.1.4 does: its close, then its FIN, as it reads the DISCONNECT
    await using broker = await rawWsBrokerOf({
      onPacket: (link, packet) => {
        if (packet.cmd === 'disconnect') {
          link.socket.write(closeFrameOf(1000));
          link.socket.end();
        }
      },
    });
    const adapter = createMqttBrokerAdapter({ id: ID, password: PASSWORD, url: broker.url });
    const { downs } = heardOf(adapter);

    await adapter.start();
    const link = broker.links[0]!;

    await adapter.stop();
    await until(() => {
      return link.end.isFin || link.end.isReset;
    });
    await sleep(NO_DOWN_WAIT);
    expect(cmdsOf(link)).toEqual(['connect', 'disconnect']);
    expect(link.closes).toEqual([{ code: 1000, reason: '' }]);
    expect(link.end).toEqual({ isFin: true, isReset: false });
    expect(downs).toEqual([]);
  });

  test("answers its broker's close over an MQTT WebSocket with its code and reason, its link lost as it reads it", async () => {
    // * going away; what Mosquitto sends, 1000 of no reason; a service restart
    for (const [code, reason] of [
      [1001, 'going away'],
      [1000, ''],
      [1012, ''],
    ] as const) {
      await using broker = await rawWsBrokerOf();
      const adapter = createMqttBrokerAdapter({ id: ID, password: PASSWORD, url: broker.url });
      const { downs } = heardOf(adapter);

      await adapter.start();
      const link = broker.links[0]!;

      link.socket.write(closeFrameOf(code, reason));
      await until(() => {
        return link.closes.length > 0 && downs.length > 0;
      });
      expect(link.closes, String(code)).toEqual([{ code, reason }]);
      expect(downs).toEqual([{ isTakenOver: false }]);
      expect(adapter.isLinked).toBe(false);
      expect(link.socket.writableEnded).toBe(false);

      const frames = link.frames.length;

      link.socket.end();
      await sleep(NO_DOWN_WAIT);
      expect(link.frames).toHaveLength(frames);
      expect(downs).toEqual([{ isTakenOver: false }]);
      await adapter.stop();
    }
  });

  test("ends its MQTT WebSocket five seconds after its broker's close, its broker keeping the connection open", async () => {
    await using broker = await rawWsBrokerOf();
    const clock = createTestClock();
    const adapter = createMqttBrokerAdapter({
      connectTimeout: 1_000,
      id: ID,
      password: PASSWORD,
      url: broker.url,
      [PLATFORM]: clock,
    });
    const { downs } = heardOf(adapter);

    await adapter.start();
    const link = broker.links[0]!;

    link.socket.write(closeFrameOf(1000));
    await until(() => {
      return link.closes.length > 0 && downs.length > 0;
    });
    expect(link.closes).toEqual([{ code: 1000, reason: '' }]);
    expect(downs).toEqual([{ isTakenOver: false }]);

    // ! its writing ended once both closes passed (RFC 6455 §7.1.1): what ends its connection is
    // read as the reset a write of its broker's meets once it closed
    await clock.tickAsync(4_999);
    link.socket.write(frameOf(0x9));
    await sleep(BOUND_WAIT);
    expect(link.end.isReset).toBe(false);

    await clock.tickAsync(1);
    await until(() => {
      if (!link.end.isReset) {
        link.socket.write(frameOf(0x9));
      }

      return link.end.isReset;
    });
    expect(link.end.isReset).toBe(true);
    await adapter.stop();
  });

  test('hands on and acknowledges nothing its broker sends over an MQTT WebSocket once its DISCONNECT went', async () => {
    // * a PUBLISH of QoS 1 to its inbox as it reads the DISCONNECT; its own close, then its FIN, as
    // it reads the client's
    await using broker = await rawWsBrokerOf({
      onClose: (link) => {
        link.socket.write(closeFrameOf(1000));
        link.socket.end();
      },
      onPacket: (link, packet) => {
        if (packet.cmd === 'disconnect') {
          const publish = generate(
            publishOf({ messageId: 1, payload: Uint8Array.of(7), topic: 'bead/i/ada' }),
            { protocolVersion: 5 }
          );

          link.socket.write(frameOf(0x2, [...publish]));
        }
      },
    });
    const adapter = createMqttBrokerAdapter({ id: ID, password: PASSWORD, url: broker.url });
    const { messages } = heardOf(adapter);

    await adapter.start();
    const link = broker.links[0]!;

    await adapter.stop();
    await until(() => {
      return link.end.isFin || link.end.isReset;
    });
    expect(link.closes).toEqual([{ code: 1000, reason: '' }]);
    expect(cmdsOf(link)).toEqual(['connect', 'disconnect']);
    expect(messages).toEqual([]);
  });

  test('sends one close of 1000 over its MQTT WebSocket when its start gets no CONNACK', async () => {
    await using broker = await rawWsBrokerOf({
      isAnswered: false,
      onClose: (link) => {
        link.socket.write(closeFrameOf(1000));
        link.socket.end();
      },
    });
    const adapter = createMqttBrokerAdapter({
      connectTimeout: 300,
      id: ID,
      password: PASSWORD,
      url: broker.url,
    });
    const asked = performance.now();
    const failure = await failureOf(adapter.start());
    const elapsed = performance.now() - asked;

    expect(failure).toMatchObject({
      message: 'the link of ada had no CONNACK within 300 ms, its connectTimeout',
    });
    expect(elapsed).toBeLessThan(800);

    const link = broker.links[0]!;

    await until(() => {
      return link.end.isFin || link.end.isReset;
    });
    expect(cmdsOf(link)).toEqual(['connect']);
    expect(link.closes).toEqual([{ code: 1000, reason: '' }]);
  });

  test('sends one close of 1000 over its MQTT WebSocket when it loses its link on a packet it cannot read', async () => {
    await using broker = await rawWsBrokerOf({
      onClose: (link) => {
        link.socket.write(closeFrameOf(1000));
        link.socket.end();
      },
    });
    const adapter = createMqttBrokerAdapter({ id: ID, password: PASSWORD, url: broker.url });
    const { downs } = heardOf(adapter);

    await adapter.start();
    const link = broker.links[0]!;

    // * a packet of the reserved type 0 (MQTT 5.0 §2.1.2)
    link.socket.write(frameOf(0x2, [0x00, 0x00]));
    await until(() => {
      return downs.length > 0 && (link.end.isFin || link.end.isReset);
    });
    expect(link.closes).toEqual([{ code: 1000, reason: '' }]);
    expect(downs).toEqual([{ isTakenOver: false }]);
    await adapter.stop();
  });

  test("answers its broker's close behind a DISCONNECT of 0x8E over an MQTT WebSocket, its link taken over", async () => {
    await using broker = await rawWsBrokerOf();
    const adapter = createMqttBrokerAdapter({ id: ID, password: PASSWORD, url: broker.url });
    const { downs } = heardOf(adapter);

    await adapter.start();
    const link = broker.links[0]!;

    // * Mosquitto's takeover in one write: its DISCONNECT, its close of 1000, its FIN
    link.socket.end(Buffer.concat([frameOf(0x2, TAKEN_OVER_BYTES), closeFrameOf(1000)]));
    await until(() => {
      return downs.length > 0 && (link.end.isFin || link.end.isReset);
    });
    await sleep(NO_DOWN_WAIT);
    expect(link.closes).toEqual([{ code: 1000, reason: '' }]);
    expect(link.end).toEqual({ isFin: true, isReset: false });
    expect(downs).toEqual([{ isTakenOver: true }]);
    await adapter.stop();
  });

  test("hands on every message read whole before its broker's close over an MQTT WebSocket, whether its DISCONNECT, a packet its client cannot read or nothing comes ahead of that close (spec 15.26, 15.29)", async () => {
    const ends = { disconnect: [0xe0, 0x01, 0x8b], none: [], unreadable: [0x00, 0x00] };

    for (const [name, end] of Object.entries(ends)) {
      for (const isJoined of [false, true]) {
        await using broker = await rawWsBrokerOf();
        const adapter = createMqttBrokerAdapter({ id: ID, password: PASSWORD, url: broker.url });
        const { downs, messages } = heardOf(adapter);

        adapter.on('message', (message) => {
          message.settle();
        });
        await adapter.start();
        // * large ones, which MQTT.js handles over several turns
        const packets = [1, 2, 3].map((messageId) => {
          const payload = new Uint8Array(20_000).fill(messageId);

          return generate(publishOf({ messageId, payload, qos: 1, topic: 'bead/i/ada' }), {
            protocolVersion: 5,
          });
        });

        if (end.length > 0) {
          packets.push(Buffer.from(end));
        }

        // * each packet its own WebSocket message, or all in one, the close right behind
        const sent = (isJoined ? [Buffer.concat(packets)] : packets).map((packet) => {
          return frameOf(0x2, packet);
        });

        broker.links[0]!.socket.end(Buffer.concat([...sent, closeFrameOf(1000)]));
        await until(() => {
          return downs.length > 0;
        });
        expect
          .soft(
            messages.map(({ payload }) => {
              return payload[0];
            }),
            `${name}, ${isJoined ? 'one message' : 'a message each'}`
          )
          .toEqual([1, 2, 3]);
        await adapter.stop();
      }
    }
  });

  // * MQTT.js destroys its stream on a PINGREQ left unanswered, and handles nothing it had not taken
  test('loses a silent link over an MQTT WebSocket at once, though messages it read wait behind one its application has not settled', async () => {
    await using broker = await rawWsBrokerOf();
    const adapter = createMqttBrokerAdapter({
      id: ID,
      keepAlive: 1_000,
      password: PASSWORD,
      url: broker.url,
    });
    const { downs, messages } = heardOf(adapter);

    await adapter.start();
    const link = broker.links[0]!;

    for (let messageId = 1; messageId <= 50; messageId += 1) {
      const packet = publishOf({
        messageId,
        payload: new Uint8Array(20_000),
        qos: 1,
        topic: 'bead/i/ada',
      });

      link.socket.write(frameOf(0x2, generate(packet, { protocolVersion: 5 })));
    }

    // * its broker answers no PINGREQ, and no close, which its link would wait on for 5 seconds
    await until(() => {
      return cmdsOf(link).includes('pingreq');
    });
    const began = performance.now();

    await until(() => {
      return downs.length > 0;
    });
    expect(performance.now() - began).toBeLessThan(3_000);
    expect(messages).toHaveLength(1);
    link.socket.destroy();
    await adapter.stop();
  });

  test('links over wss to a broker under the authorities it is given', async () => {
    await using broker = await wsBrokerOf();
    await using front = await createTlsFront(Number(new URL(broker.url).port), {
      requiresCertificate: false,
      serves: 'named',
    });
    const adapter = createMqttBrokerAdapter({
      id: ID,
      password: PASSWORD,
      tls: { authorities: PKI.root },
      url: `wss://localhost:${String(front.port)}/mqtt`,
    });

    try {
      await adapter.start();
      expect(adapter.isLinked).toBe(true);
      expect(adapter.isSecure).toBe(true);
    } finally {
      await adapter.stop();
    }
  });

  test('loses its link on a second CONNACK or a malformed packet', async () => {
    for (const packet of [Uint8Array.from(CONNACK_BYTES), Uint8Array.of(0x41, 0x02, 0, 1)]) {
      const adapter = adapterOf(script);
      const { downs } = heardOf(adapter);
      const link = await linkUp({ adapter, script });

      link.write(packet);
      expect(await closedWithin(link)).toBe(true);
      expect(downs).toEqual([{ isTakenOver: false }]);
      expect(adapter.isLinked).toBe(false);
      expect(cmdsOf(link)).not.toContain('disconnect');
      await adapter.stop();
    }
  });

  test("catches a password provider's panic as it is called or polled before any socket opens", async () => {
    const thrown = new Error('the vault panics');

    for (const passwordProvider of [
      (): string => {
        throw thrown;
      },
      (): Promise<string> => {
        return Promise.reject(thrown);
      },
    ]) {
      const adapter = adapterOf(script, { passwordProvider });
      const error = await failureOf(adapter.start());

      expect(error).toBeInstanceOf(GenericError);
      expect(error).toMatchObject({ cause: thrown, message: 'the password provider failed' });
      expect(adapter.isLinked).toBe(false);
      await adapter.stop();
    }

    await expect(script.link({ within: 50 })).rejects.toThrow('no link came');
  });

  test.describe.configure({ timeout: 20_000 });

  let script: IMqttScript;

  test.beforeEach(async () => {
    script = await createMqttScript();
  });

  test.afterEach(async () => {
    await script[Symbol.asyncDispose]();
  });

  test('keeps its participant id as its Client Identifier whatever its URL query names', async () => {
    for (const host of ['localhost', '127.0.0.1']) {
      for (const query of ['clientId=query-id', 'clientId=', 'clientId=a&clientId=b']) {
        const adapter = adapterOf(script, {
          url: `${script.url.replace('127.0.0.1', host)}?${query}`,
        });

        try {
          const { connect } = await linkUp({ adapter, script });

          expect(connect).toMatchObject({ clientId: ID, username: ID });
        } finally {
          await adapter.stop();
        }

        await using broker = await wsBrokerOf();
        const web = createMqttBrokerAdapter({ id: ID, url: `${broker.url}?${query}&token=x` });

        try {
          await web.start();
          const captured = await broker.captured;

          expect(captured.connect).toMatchObject({ clientId: ID, username: ID });
          expect(captured.target).toBe(`/mqtt?${query}&token=x`);
        } finally {
          await web.stop();
        }
      }
    }
  });

  test('starts over a WebSocket to the IPv6 loopback, its request keeping its path and query', async () => {
    test.skip(!(await hasIPv6Loopback()), 'no IPv6 loopback');
    await using broker = await wsBrokerOf(undefined, { host: '::1' });
    const adapter = createMqttBrokerAdapter({ id: ID, url: `${broker.url}?token=x` });

    try {
      await adapter.start();
      const captured = await broker.captured;

      expect(captured.target).toBe('/mqtt?token=x');
      expect(captured.host).toBe(new URL(broker.url).host);
      expect(captured.connect).toMatchObject({ clientId: ID, username: ID });
    } finally {
      await adapter.stop();
    }
  });

  // spec 15.26
  test('sends the request target its URL writes in its upgrade', async () => {
    for (const [given, target] of [
      ["/a%2fb/%41[c]?token=a|b'c[d]{e}", '/a%2fb/%41%5Bc%5D?token=a%7Cb%27c%5Bd%5D%7Be%7D'],
      ['/a/../é%zz?t=%#f', '/%C3%A9%25zz?t=%25'],
      ['/a%00b?', '/a%00b?'],
      ['?%7e', '/?%7e'],
    ] as const) {
      await using broker = await wsBrokerOf();
      const adapter = createMqttBrokerAdapter({ id: ID, url: broker.url.replace('/mqtt', given) });

      try {
        await adapter.start();
        expect((await broker.captured).target, given).toBe(target);
      } finally {
        await adapter.stop();
      }
    }
  });

  test('sets aside the spaces and tabs at either end of an MQTT 5 URL', async () => {
    for (const url of [` ${script.url}`, `\t${script.url}`, `${script.url} `, `${script.url}\t`]) {
      const adapter = createMqttBrokerAdapter({ id: ID, url });

      try {
        expect((await linkUp({ adapter, script })).connect).toMatchObject({
          clientId: ID,
          username: ID,
        });
      } finally {
        await adapter.stop();
      }
    }
  });

  test('leaves out the CONNECT properties whose value is 0', async () => {
    for (const vector of VECTORS.mqttConnect) {
      const adapter = createMqttBrokerAdapter({
        id: vector.id,
        keepAlive: vector.keepAlive * 1_000,
        maximumPacketSize: vector.maximumPacketSize,
        url: script.url,
      });

      try {
        const link = await linkUp(
          { adapter, script },
          vector.will === undefined
            ? {}
            : {
                will: {
                  topic: vector.will.topic.split('/'),
                  payload: fromHexadecimal(vector.will.payload),
                },
              }
        );
        const bytes = Buffer.from(link.connectBytes);
        const properties: Record<string, string> = {};

        expect(bytes.subarray(0, 2).toString('hex')).toBe(vector.fixedHeader);
        expect(bytes.length).toBe(2 + (bytes[1] ?? 0));
        expect(bytes.subarray(9, 10).toString('hex')).toBe(vector.connectFlags);
        const end = 13 + (bytes[12] ?? 0);
        let at = 13;

        while (at < end) {
          const identifier = bytes.subarray(at, at + 1).toString('hex');
          const length = identifier === '21' ? 2 : identifier === '27' ? 4 : 0;

          expect(length, `property ${identifier}`).toBeGreaterThan(0);
          expect(properties[identifier]).toBeUndefined();
          properties[identifier] = bytes.subarray(at + 1, at + 1 + length).toString('hex');
          at += 1 + length;
        }

        expect(at).toBe(end);
        expect(properties).toEqual(vector.properties);
        const afterId = end + 2 + bytes.readUInt16BE(end);

        expect(bytes.subarray(end + 2, afterId).toString('utf8')).toBe(vector.id);
        if (vector.will === undefined) {
          expect(vector.willProperties).toBeUndefined();
          expect(bytes.subarray(afterId + 2).toString('utf8')).toBe(vector.id);
          expect(bytes.readUInt16BE(afterId)).toBe(vector.id.length);
        } else {
          expect(bytes[afterId]).toBe(0);
          expect(
            bytes.subarray(afterId + 1, afterId + 1 + (bytes[afterId] ?? 0)).toString('hex')
          ).toBe(vector.willProperties);
        }
      } finally {
        await adapter.stop();
      }
    }
  });

  test('refuses mqtt and mqtts in a page, which opens no TCP connection', () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'process');

    Object.defineProperty(globalThis, 'process', { configurable: true, value: undefined });
    try {
      for (const url of ['mqtt://broker.example', 'mqtts://broker.example']) {
        for (const tls of [undefined, CERTIFIED]) {
          expect(builtRefusalOf({ id: ID, tls, url })).toBe(
            'a page opens no TCP connection: its MQTT 5 broker is reached over ws or wss'
          );
        }
      }
    } finally {
      Object.defineProperty(globalThis, 'process', descriptor as PropertyDescriptor);
    }
  });

  test('refuses an MQTT 5 id that is no token', async () => {
    for (const id of ['', 'a\0b', 'a'.repeat(65), 'a'.repeat(65_536), 'a.b', 'é', 'a b']) {
      expect(builtRefusalOf({ id, url: 'mqtt://127.0.0.1', password: PASSWORD })).toBe(
        "an MQTT 5 adapter's id is its Client Identifier, a token of base64url's alphabet, 1 to 64 characters"
      );
    }
    for (const id of ['ada', 'a'.repeat(64), 'A-_0']) {
      const adapter = createMqttBrokerAdapter({ id, url: 'mqtt://127.0.0.1', password: PASSWORD });

      expect(adapter.id).toBe(id);
      await adapter.stop();
    }
  });

  // spec 13.4, 15.26
  test('refuses an MQTT 5 URL whose host is no host name as it is built, as -a.example', () => {
    const words = 'an MQTT 5 broker is reached by a URL of mqtt, mqtts, ws or wss naming its host';

    for (const scheme of ['mqtt', 'mqtts', 'ws', 'wss']) {
      for (const host of ['-a.example', `${'a'.repeat(64)}.example`]) {
        const error = refusalOf(() => {
          return createMqttBrokerAdapter({ id: ID, url: `${scheme}://${host}` });
        });

        expect(
          [error instanceof ProgrammerError, (error as Error).message, (error as Error).cause],
          host
        ).toEqual([true, words, undefined]);
      }
    }
  });

  test('refuses an MQTT 5 URL in words that name nothing of it', async () => {
    const words = 'an MQTT 5 broker is reached by a URL of mqtt, mqtts, ws or wss naming its host';
    const urls = [
      'http://sentinel.example/p?token=sentinel#sentinel',
      'unknown://sentinel.example/',
      'sentinel.example:1883',
      'localhost:1883',
      'ada:pw＠sentinel.example',
      'mqtt:127.0.0.1',
      'mqtt:/127.0.0.1',
      'mqtt://',
      'mqtt://sentinel.example:0',
      'mqtt://sentinel.example:+1883',
      'mqtt://sentinel.example:65536',
      'mqtt://[::1]junk?token=sentinel',
      'mqtt://sentinel.123/',
      'mqtt://sentinel.example\\x',
    ];
    urls.push(
      'ws:sentinel.example/mqtt?token=sentinel',
      'ws:/sentinel.example/mqtt?token=sentinel',
      'ws:///sentinel.example/mqtt',
      'ws:\\sentinel.example\\mqtt',
      'ws://sentinel.example\\mqtt',
      'ws://sentinel.example/mqtt?token=a\\sentinel',
      'ws://sentinel.example:0/mqtt'
    );
    for (const url of urls) {
      const error = refusalOf(() => {
        return createMqttBrokerAdapter({ id: ID, url, password: PASSWORD });
      });

      expect(error).toBeInstanceOf(ProgrammerError);
      expect(error).toMatchObject({ message: words });
      expect((error as Error).cause).toBeUndefined();
      expect(String(error)).not.toMatch(/sentinel|s3ntinel/u);
    }
    for (const url of [
      'mqtt://sentinel.example/?token=sentinel',
      'ws://sentinel.example/?token=sentinel',
    ]) {
      expect(builtRefusalOf({ id: ID, url, tls: CERTIFIED })).toBe(
        "an adapter's tls is carried over mqtts or wss"
      );
    }
    await using fixed = await createMqttScript({ port: 1883 });

    for (const url of ['mqtt://127.0.0.1:01883', 'mqtt://127.0.0.1:']) {
      const adapter = createMqttBrokerAdapter({ id: ID, url });

      try {
        expect((await linkUp({ adapter, script: fixed })).connect).toMatchObject({
          clientId: ID,
          username: ID,
        });
      } finally {
        await adapter.stop();
      }
    }

    // * a colon with no port names none: mqtts takes its own, 8883 (spec 15.26)
    await using secured = await createMqttScript({
      port: 8883,
      tls: { cert: PKI.addressedServer, key: PKI.addressedServerKey },
    });
    const adapter = createMqttBrokerAdapter({
      id: ID,
      tls: { authorities: PKI.root },
      url: 'mqtts://127.0.0.1:',
    });

    try {
      expect((await linkUp({ adapter, script: secured })).connect).toMatchObject({
        clientId: ID,
        username: ID,
      });
    } finally {
      await adapter.stop();
    }
  });

  test('refuses simultaneous invalid MQTT options in one order', async () => {
    let asked = 0;
    const provider = (): string => {
      asked += 1;

      return PASSWORD;
    };
    let options: IMqttBrokerAdapterOptions = {
      id: '',
      url: 'ftp://user@sentinel.example:0/?token=sentinel',
      keepAlive: 0,
      maximumPacketSize: 0,
      connectTimeout: 0,
      tls: { certificate: TLS_FIXTURE.cert },
      password: '',
      passwordProvider: provider,
    };
    const rows: { change: Partial<IMqttBrokerAdapterOptions>; words: string; exact?: boolean }[] = [
      { change: {}, words: 'keepAlive' },
      { change: { keepAlive: 1_000 }, words: 'connectTimeout' },
      {
        change: { connectTimeout: 1_000 },
        words:
          "an MQTT 5 adapter's id is its Client Identifier, a token of base64url's alphabet, 1 to 64 characters",
        exact: true,
      },
      { change: { id: ID }, words: 'maximumPacketSize' },
      { change: { maximumPacketSize: 2_048 }, words: USER_INFORMATION, exact: true },
      {
        change: { url: 'mqtt://sentinel.123:0' },
        words: 'an MQTT 5 broker is reached by a URL of mqtt, mqtts, ws or wss naming its host',
        exact: true,
      },
      {
        change: { url: 'mqtt://127.0.0.1' },
        words: "an adapter's tls is carried over mqtts or wss",
        exact: true,
      },
      {
        change: { url: 'mqtts://127.0.0.1' },
        words: 'a TLS client certificate is given with its key, and a key with its certificate',
        exact: true,
      },
      {
        change: { tls: CERTIFIED },
        words: 'a link takes a password or a password provider, not both',
        exact: true,
      },
      {
        change: { passwordProvider: undefined },
        words: 'a link authenticates by its client certificate or by a password, not both',
        exact: true,
      },
      {
        change: { tls: undefined, password: '' },
        words: 'a password is a non-empty string holding no NUL',
        exact: true,
      },
      {
        change: { password: PASSWORD, url: 'mqtt://broker.example' },
        words: IN_THE_CLEAR,
        exact: true,
      },
    ];

    for (const row of rows) {
      options = { ...options, ...row.change };
      const refusal = builtRefusalOf(options);

      if (row.exact === true) {
        expect(refusal).toBe(row.words);
      } else {
        expect(refusal).toContain(row.words);
      }
    }

    const adapter = createMqttBrokerAdapter({ ...options, securedElsewhere: true });

    expect(asked).toBe(0);
    await adapter.stop();
  });

  test('connects a link that keeps no session, its id its Client Identifier, its password under its id or none under a certificate, Topic Alias Maximum 0, its Maximum Packet Size and its Keep Alive (spec 15.26)', async () => {
    let asked = 0;
    const adapter = adapterOf(script, {
      keepAlive: 1_500,
      maximumPacketSize: 2_048,
      passwordProvider: () => {
        asked += 1;

        return `${PASSWORD}-${String(asked)}`;
      },
    });
    const { connect } = await linkUp({ adapter, script });

    expect(connect).toMatchObject({
      clean: true,
      clientId: ID,
      keepalive: 2,
      properties: {
        maximumPacketSize: 2_048,
        receiveMaximum: 65_535,
      },
      protocolVersion: 5,
      username: ID,
    });
    expect(String((connect as { password?: Buffer }).password)).toBe(`${PASSWORD}-1`);
    expect(
      (connect as { properties?: { sessionExpiryInterval?: number } }).properties
        ?.sessionExpiryInterval ?? 0
    ).toBe(0);
    expect(adapter.type).toBe(TRANSPORT_MQTT);
    await adapter.stop();

    // * a password asked at each link's start, renewed with each incarnation
    const again = await linkUp({ adapter, script });

    expect(String((again.connect as { password?: Buffer }).password)).toBe(`${PASSWORD}-2`);
    await adapter.stop();

    // under a client certificate its broker ties to its id, over TLS: neither User Name nor
    // Password
    const secured = await createMqttScript({ tls: TLS_FIXTURE });

    try {
      const certified = createMqttBrokerAdapter({
        id: ID,
        tls: { ...CERTIFIED, authorities: TLS_FIXTURE.cert },
        url: secured.url,
      });
      const { connect: bare } = await linkUp({ adapter: certified, script: secured });

      expect(bare).toMatchObject({ clientId: ID, protocolVersion: 5 });
      expect((bare as { username?: string }).username).toBeUndefined();
      expect((bare as { password?: Buffer }).password).toBeUndefined();
      expect(certified.isSecure).toBe(true);
      await certified.stop();

      // * under the authorities alone, its broker judged by them: its User Name and its Password
      const trusting = createMqttBrokerAdapter({
        id: ID,
        password: PASSWORD,
        tls: { authorities: TLS_FIXTURE.cert },
        url: secured.url,
      });
      const { connect: named } = await linkUp({ adapter: trusting, script: secured });

      expect((named as { username?: string }).username).toBe(ID);
      expect(String((named as { password?: Buffer }).password)).toBe(PASSWORD);
      await trusting.stop();
    } finally {
      await secured[Symbol.asyncDispose]();
    }

    // a certificate in the clear is refused as it is built
    expect(() => {
      return createMqttBrokerAdapter({ id: ID, tls: CERTIFIED, url: script.url });
    }).toThrow("an adapter's tls is carried over mqtts or wss");
  });

  test('fails its start on a refusing CONNACK, naming its code and its MQTT 5 name', async () => {
    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);

    for (const [code, name] of [
      [0x80, 'Unspecified error'],
      [0x81, 'Malformed Packet'],
      [0x82, 'Protocol Error'],
      [0x83, 'Implementation specific error'],
      [0x84, 'Unsupported Protocol Version'],
      [0x85, 'Client Identifier not valid'],
      [0x86, 'Bad User Name or Password'],
      [0x87, 'Not authorized'],
      [0x88, 'Server unavailable'],
      [0x89, 'Server busy'],
      [0x8a, 'Banned'],
      [0x8c, 'Bad authentication method'],
      [0x90, 'Topic Name invalid'],
      [0x95, 'Packet too large'],
      [0x97, 'Quota exceeded'],
      [0x99, 'Payload format invalid'],
      [0x9a, 'Retain not supported'],
      [0x9b, 'QoS not supported'],
      [0x9c, 'Use another server'],
      [0x9d, 'Server moved'],
      [0x9f, 'Connection rate exceeded'],
      [0x01, undefined],
    ] as const) {
      const starting = adapter.start();
      const link = await script.link();

      link.send({ cmd: 'connack', reasonCode: code, sessionPresent: false });

      const reason = `0x${code.toString(16).toUpperCase().padStart(2, '0')}${name === undefined ? '' : `, ${name}`}`;

      await expect(starting).rejects.toMatchObject({
        message: `its broker refused the link of ada: CONNACK ${reason}`,
      });
      expect(adapter.isLinked).toBe(false);
      expect(await closedWithin(link)).toBe(true);
      expect(cmdsOf(link)).toEqual(['connect']);
    }

    expect(downs).toEqual([]);
  });

  // spec 15.26; MQTT-3.2.2-4
  test('fails its start on a CONNACK whose Session Present is 1, its DISCONNECT of 0x82 sent before it closes (spec 15.26)', async () => {
    const adapter = adapterOf(script);
    const { downs, messages } = heardOf(adapter);
    const starting = failureOf(adapter.start());
    const link = await script.link();

    // * a PUBLISH behind its CONNACK in one write, dropped
    link.write(Uint8Array.from([...SESSION_PRESENT_BYTES, ...INBOX_PUBLISH]));
    expect(await starting).toMatchObject({
      message: expect.stringContaining('Session Present 1'),
    });
    expect(adapter.isLinked).toBe(false);
    expect(await link.next('disconnect')).toMatchObject({ reasonCode: 0x82 });
    expect(await link.ended).toBe('fin');
    expect(await closedWithin(link)).toBe(true);
    expect(cmdsOf(link)).toEqual(['connect', 'disconnect']);
    expect([downs, messages]).toEqual([[], []]);

    await linkUp({ adapter, script });
    expect(adapter.isLinked).toBe(true);
    await adapter.stop();
    expect(downs).toEqual([]);

    // * over a WebSocket, its close of 1000 behind its DISCONNECT
    await using broker = await rawWsBrokerOf({
      isAnswered: false,
      onClose: answerClose,
      onPacket: ({ socket }, { cmd }) => {
        if (cmd === 'connect') {
          socket.write(frameOf(0x2, SESSION_PRESENT_BYTES));
        }
      },
    });
    const webSocket = wsAdapterOf(broker);

    expect(await failureOf(webSocket.start())).toMatchObject({
      message: expect.stringContaining('Session Present 1'),
    });
    await until(() => {
      return broker.links[0]!.end.isFin;
    });
    expect(broker.links[0]!.packets.at(-1)).toMatchObject({ cmd: 'disconnect', reasonCode: 0x82 });
    expect(cmdsOf(broker.links[0]!)).toEqual(['connect', 'disconnect']);
    expect(broker.links[0]!.closes).toEqual([{ code: 1000, reason: '' }]);
    expect(broker.links[0]!.end).toEqual({ isFin: true, isReset: false });
    await webSocket.stop();
  });

  test('ends its connection five seconds after its start failed on a Session Present of 1, its broker silent behind its DISCONNECT (spec 15.26)', async () => {
    const clock = createTestClock();
    await using peer = await createMqttScript({ isHalfOpen: true });
    const adapter = adapterOf(peer, { [PLATFORM]: clock });
    const starting = failureOf(adapter.start());
    const link = await peer.link();

    link.write(Uint8Array.from(SESSION_PRESENT_BYTES));
    await starting;
    expect(await link.ended).toBe('fin');
    expect(cmdsOf(link)).toEqual(['connect', 'disconnect']);

    // * its broker's end still read, 1 ms before its bound
    await clock.tickAsync(4_999);
    link.write(PINGRESP);
    await sleep(BOUND_WAIT);
    link.write(PINGRESP);
    await sleep(BOUND_WAIT);
    expect(link.isClosed).toBe(false);

    await clock.tickAsync(1);
    await expectClosed(link);
    await adapter.stop();
  });

  test('fails its start on a CONNACK whose Maximum QoS is 0, naming it (spec 15.26)', async () => {
    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);
    const limiting = adapter.start();
    const link = await script.link();

    link.send({
      cmd: 'connack',
      properties: { maximumQoS: 0 },
      reasonCode: 0,
      sessionPresent: false,
    });
    await expect(limiting).rejects.toThrow(
      'the broker of ada says Maximum QoS 0, and its link is of QoS 1'
    );
    expect(downs).toEqual([]);

    // * a start that fails sends nothing: no DISCONNECT
    expect(await closedWithin(link)).toBe(true);
    expect(cmdsOf(link)).toEqual(['connect']);

    // a CONNACK that refuses fails it too, naming its reason
    const starting = adapter.start();
    const refused = await script.link();

    refused.send({ cmd: 'connack', reasonCode: 0x86, sessionPresent: false });
    await expect(starting).rejects.toThrow('CONNACK 0x86, Bad User Name or Password');

    // and so does no CONNACK within connectTimeout
    const waiting = adapterOf(script, { connectTimeout: 200 });

    await expect(waiting.start()).rejects.toThrow('no CONNACK within 200 ms');
  });

  test('fails its start where its broker cannot be reached, over TCP, TLS or a WebSocket, naming why', async () => {
    // a port no one listens on
    await using closed = await closedPort();
    const { port } = closed;

    for (const url of [
      `mqtt://127.0.0.1:${String(port)}`,
      `mqtts://127.0.0.1:${String(port)}`,
      `ws://127.0.0.1:${String(port)}/mqtt`,
      `wss://127.0.0.1:${String(port)}/mqtt`,
    ]) {
      const adapter = adapterOf(script, { connectTimeout: 1_000, url });
      const { downs } = heardOf(adapter);

      await expect(adapter.start()).rejects.toThrow(
        /^the link of ada (ended before its CONNACK|had no CONNACK within 1000 ms)/
      );
      expect([adapter.isLinked, downs]).toEqual([false, []]);
    }
  });

  test("fails its start over TLS where its broker's certificate chains to no authority it trusts", async () => {
    const secured = await createMqttScript({ tls: TLS_FIXTURE });

    try {
      const untrusting = createMqttBrokerAdapter({
        id: ID,
        tls: CERTIFIED,
        url: secured.url,
      });

      await expect(untrusting.start()).rejects.toThrow('the link of ada ended before its CONNACK');
      // * no CONNECT went: its broker's certificate was refused before it
      await expect(secured.link({ within: 200 })).rejects.toThrow('no link came');
    } finally {
      await secured[Symbol.asyncDispose]();
    }
  });

  // spec 15.39
  test("links over TLS by a host its broker's certificate names, and fails its start by one it does not", async () => {
    // * each leaf names one host alone, which takes it, and the other host of the same script
    // refuses it
    for (const [cert, key, named, other] of [
      [PKI.namedServer, PKI.namedServerKey, 'localhost', '127.0.0.1'],
      [PKI.addressedServer, PKI.addressedServerKey, '127.0.0.1', 'localhost'],
    ] as const) {
      await using secured = await createMqttScript({ tls: { cert, key } });
      const { port } = new URL(secured.url);
      const taken = createMqttBrokerAdapter({
        id: ID,
        password: PASSWORD,
        tls: { authorities: PKI.root },
        url: `mqtts://${named}:${port}`,
      });

      await linkUp({ adapter: taken, script: secured });
      await taken.stop();

      const refused = createMqttBrokerAdapter({
        id: ID,
        password: PASSWORD,
        tls: { authorities: PKI.root },
        url: `mqtts://${other}:${port}`,
      });

      await expect(refused.start()).rejects.toThrow('the link of ada ended before its CONNACK');
      // * no CONNECT went: its broker's certificate was refused before it
      await expect(secured.link({ within: 200 })).rejects.toThrow('no link came');
    }
  });

  test('pings during publications at most once and lets a SUBACK extend its unanswered ping wait', async () => {
    const adapter = adapterOf(script, {
      delivery: BROKER_DELIVERIES.AT_MOST_ONCE,
      keepAlive: 1_000,
    });
    const { downs } = heardOf(adapter);
    const link = await linkUp({ adapter, script });
    const flow = { ends: false, taken: 0 };
    const failures: unknown[] = [];
    const publishing = (async () => {
      while (!flow.ends) {
        try {
          await adapter.publish({ topic: INBOX, payload: Uint8Array.of(7) });
          flow.taken += 1;
        } catch (error) {
          failures.push(error);
          break;
        }
        await sleep(80);
      }
    })();
    try {
      await link.next('pingreq', { within: 2_000 });
      expect(flow.taken).toBeGreaterThan(1);
      expect(flow.ends).toBe(false);
      const subscribing = adapter.subscribe(INBOX);
      const subscribe = (await link.next('subscribe')) as ISubscribePacket;
      await sleep(200);
      expect(subscribe.messageId).toBeDefined();
      link.send({ cmd: 'suback', messageId: subscribe.messageId!, granted: [1] });
      await subscribing;
      await sleep(450);
      expect(adapter.isLinked).toBe(true);
      expect(downs).toEqual([]);
      expect(failures).toEqual([]);
      link.send({ cmd: 'pingresp' });
    } finally {
      flow.ends = true;
      await publishing;
      await adapter.stop();
    }
  });

  test('dates its Keep Alive from the last packet it wrote, whatever it reads, and takes a PINGRESP alone for the answer to its PINGREQ (spec 15.26)', async () => {
    test.skip(
      true,
      'divergence: MQTT.js dates its PINGREQ from what it reads, and a SUBACK restarts its wait'
    );
    const clock = createTestClock();
    const adapter = adapterOf(script, {
      delivery: BROKER_DELIVERIES.AT_MOST_ONCE,
      keepAlive: 2_000,
      [PLATFORM]: clock,
    });
    const { downs } = heardOf(adapter);
    const link = await linkUp({ adapter, script });

    // * a publication each 1,500 ms, no answer to any: no PINGREQ
    for (let index = 0; index < 4; index += 1) {
      await clock.tickAsync(1_500);
      await adapter.publish({ payload: Uint8Array.of(index), topic: INBOX });
    }

    await clock.tickAsync(1_999);
    await expect(link.next('pingreq', { within: 100 })).rejects.toThrow('no pingreq came');

    // * what it reads dates nothing: a message, then a PINGREQ 2,000 ms after its last write
    link.write(inboxBytes(9));
    await clock.tickAsync(1);
    await link.next('pingreq');

    // * a SUBACK is no PINGRESP
    const subscribing = adapter.subscribe(INBOX);

    await subackOf(link, 1);
    await subscribing;
    await clock.tickAsync(999);
    expect([adapter.isLinked, downs]).toEqual([true, []]);
    await clock.tickAsync(1);
    expect([adapter.isLinked, downs]).toEqual([false, [{ isTakenOver: false }]]);
    expect(await closedWithin(link)).toBe(true);
    expect(cmdsOf(link)).not.toContain('disconnect');
  });

  test('keeps a Server Keep Alive shorter than its own: a PINGREQ once nothing went for that long (spec 15.26)', async () => {
    const adapter = adapterOf(script, { keepAlive: 30_000 });
    const link = await linkUp({ adapter, script }, { properties: { serverKeepAlive: 1 } });
    const startedAt = Date.now();

    await link.next('pingreq', { within: 3_000 });
    expect(Date.now() - startedAt).toBeLessThan(2_500);
    link.send({ cmd: 'pingresp' });
    await adapter.stop();
  });

  test('keeps its own Keep Alive under a Server Keep Alive of 0 or longer than its own (spec 15.26)', async () => {
    // * a longer one of 3, not 2, so that a side that took it, its PINGREQ at 3,000 ms, fails
    for (const serverKeepAlive of [0, 3]) {
      const adapter = adapterOf(script, { keepAlive: 1_000 });
      const link = await linkUp({ adapter, script }, { properties: { serverKeepAlive } });
      const startedAt = Date.now();

      await link.next('pingreq', { within: 3_000 });
      expect(Date.now() - startedAt).toBeLessThan(2_500);
      link.send({ cmd: 'pingresp' });
      await adapter.stop();
    }
  });

  test('loses its link once its PINGREQ has no PINGRESP within half its Keep Alive in force (spec 15.26)', async () => {
    // * each silent broker has its own adapter and test clock
    const isLostUnder = async ({
      keepAlive,
      properties,
    }: {
      keepAlive: number;
      properties: Record<string, unknown>;
    }): Promise<void> => {
      const silent = await createMqttScript();
      const clock = createTestClock();
      const adapter = adapterOf(silent, { keepAlive, [PLATFORM]: clock });

      try {
        const { downs } = heardOf(adapter);
        const link = await linkUp({ adapter, script: silent }, { properties });

        await clock.tickAsync(2_000);
        await link.next('pingreq');
        await clock.tickAsync(999);
        expect(downs).toEqual([]);
        expect(adapter.isLinked).toBe(true);
        await clock.tickAsync(1);
        await until(() => {
          return downs.length > 0;
        });
        expect(downs).toEqual([{ isTakenOver: false }]);
        expect(adapter.isLinked).toBe(false);
        expect(await closedWithin(link)).toBe(true);
        // * told once, its link lost, not taken over, and no DISCONNECT sent
        expect(downs).toEqual([{ isTakenOver: false }]);
        expect(cmdsOf(link)).toEqual(['connect', 'pingreq']);
      } finally {
        await adapter.stop();
        await silent[Symbol.asyncDispose]();
      }
    };

    await Promise.all([
      // (a) no Server Keep Alive
      isLostUnder({ keepAlive: 2_000, properties: {} }),
      // (b) a Server Keep Alive shorter than its own
      isLostUnder({ keepAlive: 30_000, properties: { serverKeepAlive: 2 } }),
      // (c) a Server Keep Alive of 0
      isLostUnder({ keepAlive: 2_000, properties: { serverKeepAlive: 0 } }),
    ]);

    // * calls pending at the loss, a SUBACK and two PUBACKs withheld, one publication on each side
    // of the SUBSCRIBE: its loss told first, then each call failed in its words, none refused
    {
      const adapter = adapterOf(script, { keepAlive: 1_000 });
      const log: string[] = [];

      adapter.on('down', () => {
        log.push('down');
      });

      const link = await linkUp({ adapter, script });
      const failed = (pending: Promise<unknown>): Promise<void> => {
        return failureOf(pending).then((failure) => {
          log.push(`failed: ${String((failure as Error | undefined)?.message)}`);
        });
      };
      const calls = [
        failed(adapter.publish({ payload: Uint8Array.of(1), topic: ['bead', 'i', 'bob'] })),
        failed(adapter.subscribe(NAME)),
        failed(adapter.publish({ payload: Uint8Array.of(2), topic: ['bead', 'i', 'bob'] })),
      ];

      await link.next('publish');
      await link.next('subscribe');
      await link.next('publish');
      await link.next('pingreq', { within: 3_000 });
      await Promise.race([Promise.all(calls), sleep(10_000)]);
      expect(log, 'pending: its loss first, then each call in its words').toEqual([
        'down',
        'failed: the link of ada went down',
        'failed: the link of ada went down',
        'failed: the link of ada went down',
      ]);
      await adapter.stop();
    }

    // * a server's start on an up link, its SUBACK withheld: its link down, then its start settles
    // started, nothing reported
    {
      const participant = createBrokerParticipant({
        adapter: adapterOf(script, { keepAlive: 1_000 }),
        heartbeat: Infinity,
        reconnect: { delay: 60_000 },
      });
      const log: string[] = [];

      participant.on('debug', (event) => {
        if (event.event === 'link') {
          log.push(`link ${String(event.state)}`);
        }
      });
      participant.on('error', (error) => {
        log.push(`report: ${error.message}`);
      });

      const starting = participant.start();
      const link = await script.link();

      link.send({ cmd: 'connack', properties: {}, reasonCode: 0, sessionPresent: false });
      await subackOf(link, 1);
      await starting;

      const server = participant.server({ names: ['interop'] });
      const serving = failureOf(server.start()).then((failure) => {
        log.push(failure === undefined ? 'started' : `failed: ${(failure as Error).message}`);
      });

      await link.next('subscribe');
      await link.next('pingreq', { within: 3_000 });
      await Promise.race([serving, sleep(10_000)]);
      expect(log, 'participant: its link down, then its start started').toEqual([
        'link up',
        'link down',
        'started',
      ]);
      await participant.stop();
    }
  });

  test('fails a start whose name its MQTT broker refuses as it ends the link, by a SUBACK of 0x87, a DISCONNECT of 0x87 or both at once, and links again without it (spec 15.21, 15.27)', async () => {
    for (const [ending, said] of REFUSING_ENDINGS) {
      for (const isRefusedFirst of [false, true]) {
        const what = `${ending}, ${isRefusedFirst ? 'asked first' : 'asked second'}`;
        const refusing = refusingOf(script, { ending, refusals: 1 });
        const participant = createBrokerParticipant({
          adapter: adapterOf(script),
          heartbeat: Infinity,
          reconnect: { delay: 50 },
        });
        const names = isRefusedFirst ? ['admin', 'interop'] : ['interop', 'admin'];
        const reported: string[] = [];
        const outcomes = Promise.all(
          names.map((name) => {
            const server = participant.server({ names: [name] });

            server.on('error', ({ message }) => {
              reported.push(message);
            });

            return server.start().then(
              () => {
                return `${name} started`;
              },
              (error: unknown) => {
                return (error as Error).message;
              }
            );
          })
        );

        try {
          // * a DISCONNECT names no subscription: alone, it refuses each one it leaves unanswered
          const isEachRefused = isRefusedFirst && ending === 'its DISCONNECT';
          const refusalOfEach = (name: string): string => {
            return `the broker of ada refused one of the 2 subscriptions it left unanswered, bead/s/${name} among them: ${said}`;
          };
          const permitted = isEachRefused ? refusalOfEach('interop') : 'interop started';
          const refused = isEachRefused
            ? refusalOfEach('admin')
            : `the broker of ada refused the subscription to bead/s/admin: ${said}`;

          expect(await outcomes, what).toEqual(
            isRefusedFirst ? [refused, permitted] : [permitted, refused]
          );
          await until(() => {
            return refusing.links.length === 2 && participant.isLinked;
          });
          expect(reported, what).toEqual([]);
          expect([...participant.names], what).toEqual(isEachRefused ? [] : ['interop']);
        } finally {
          await participant.stop();
          await refusing.stop();
        }
      }
    }
  });

  test('asks again at each link a name its MQTT broker refuses a started server as it ends the link, by a SUBACK of 0x87, a DISCONNECT of 0x87 or both at once, and serves it once granted (spec 15.21, 15.27)', async () => {
    for (const [ending, said] of REFUSING_ENDINGS) {
      const refusing = refusingOf(script, { ending, refusals: 0 });
      const participant = createBrokerParticipant({
        adapter: adapterOf(script),
        heartbeat: Infinity,
        reconnect: { delay: 50 },
      });
      const server = participant.server({ names: ['interop', 'admin'] });
      const reported: string[] = [];

      server.on('error', ({ message }) => {
        reported.push(message);
      });

      try {
        await server.start();
        refusing.refuse(2);
        refusing.links[0]?.cut();
        await until(() => {
          return participant.names.size === 2 && refusing.links.length === 4;
        });

        const refusal = `the name admin is not served: the broker of ada refused the subscription to bead/s/admin: ${said}`;

        expect([participant.isLinked, reported], ending).toEqual([true, [refusal, refusal]]);
      } finally {
        await participant.stop();
        await refusing.stop();
      }
    }
  });

  test('reports once, on each server, a DISCONNECT of 0x87 that leaves several of its names unanswered, naming how many (spec 15.21, 15.27)', async () => {
    const refusing = refusingOf(script, {
      ending: 'its DISCONNECT',
      refusals: 0,
      refused: ['admin', 'interop', 'echo', 'other'],
    });
    const participant = createBrokerParticipant({
      adapter: adapterOf(script),
      heartbeat: Infinity,
      reconnect: { delay: 50 },
    });
    const servers = [['admin', 'interop', 'echo'], ['other']].map((names) => {
      return participant.server({ names });
    });
    const reported = servers.map((server) => {
      const words: string[] = [];

      server.on('error', ({ message }) => {
        words.push(message);
      });

      return words;
    });

    try {
      for (const server of servers) {
        await server.start();
      }
      refusing.refuse(2);
      refusing.links[0]?.cut();
      await until(() => {
        return participant.names.size === 4 && refusing.links.length === 4;
      });

      const refusalOfOne = (name: string): string => {
        return `the name ${name} is not served: the broker of ada refused one of the 4 subscriptions it left unanswered, bead/s/${name} among them: DISCONNECT 0x87, Not authorized`;
      };

      expect(reported, 'one a link').toEqual([
        [refusalOfOne('admin'), refusalOfOne('admin')],
        [refusalOfOne('other'), refusalOfOne('other')],
      ]);
      expect(participant.isLinked).toBe(true);
    } finally {
      await participant.stop();
      await refusing.stop();
    }
  });

  test('refuses no name by a DISCONNECT of 0x87 that may refuse a publication, unanswered, refused just before by its PUBACK or of QoS 0, and serves each at its next link (spec 15.21, 15.27)', async () => {
    for (const how of ['unanswered', 'refused by its PUBACK', 'of QoS 0'] as const) {
      const participant = createBrokerParticipant({
        adapter: adapterOf(
          script,
          how === 'of QoS 0' ? { delivery: BROKER_DELIVERIES.AT_MOST_ONCE } : {}
        ),
        heartbeat: Infinity,
        reconnect: { delay: 50 },
      });
      const server = participant.server({ names: ['interop'] });
      const reported: string[] = [];

      server.on('error', ({ message }) => {
        reported.push(message);
      });

      const granted = async (link: IScriptedLink): Promise<void> => {
        const { messageId } = await link.next('subscribe');

        link.send({ cmd: 'suback', granted: [1], messageId: messageId ?? 0 });
      };

      try {
        const linking = participant.start();
        const first = await script.link();

        first.send({ cmd: 'connack', properties: {}, reasonCode: 0, sessionPresent: false });
        await granted(first);
        await linking;

        // * an OPEN to a name it may not reach, ahead of its own name's SUBSCRIBE
        const connecting = failureOf(participant.client().connect({ server: 'forbidden' }));
        const { messageId = 0 } = await first.next('publish');
        const starting = server.start();

        await first.next('subscribe');
        first.write(
          Uint8Array.of(
            ...(how === 'refused by its PUBACK'
              ? [0x40, 3, messageId >> 8, messageId & 0xff, 0x87]
              : []),
            0xe0,
            2,
            0x87,
            0
          )
        );
        first.end();
        await starting;
        await connecting;

        const second = await script.link();

        second.send({ cmd: 'connack', properties: {}, reasonCode: 0, sessionPresent: false });
        await granted(second);
        await granted(second);
        await until(() => {
          return participant.isLinked;
        });
        expect([participant.isLinked, [...participant.names], reported], how).toEqual([
          true,
          ['interop'],
          [],
        ]);
        second.cut();
      } finally {
        await participant.stop();
      }
    }
  });

  test('refuses a name by a DISCONNECT of 0x87 whatever its participant published behind its SUBSCRIBE (spec 15.21, 15.27)', async () => {
    for (const delivery of [BROKER_DELIVERIES.AT_LEAST_ONCE, BROKER_DELIVERIES.AT_MOST_ONCE]) {
      const participant = createBrokerParticipant({
        adapter: adapterOf(script, { delivery }),
        heartbeat: Infinity,
        reconnect: { delay: 50 },
      });
      const granted = async (link: IScriptedLink): Promise<void> => {
        const { messageId } = await link.next('subscribe');

        link.send({ cmd: 'suback', granted: [1], messageId: messageId ?? 0 });
      };

      try {
        const failing = failureOf(participant.server({ names: ['admin'] }).start());
        const first = await script.link();

        first.send({ cmd: 'connack', properties: {}, reasonCode: 0, sessionPresent: false });
        await granted(first);
        await first.next('subscribe');

        const connecting = failureOf(participant.client().connect({ server: 'elsewhere' }));

        await first.next('publish');
        first.write(Uint8Array.of(0xe0, 2, 0x87, 0));
        first.end();
        expect(await failing, delivery).toMatchObject({
          message:
            'the broker of ada refused the subscription to bead/s/admin: DISCONNECT 0x87, Not authorized',
        });
        await connecting;

        const second = await script.link();

        second.send({ cmd: 'connack', properties: {}, reasonCode: 0, sessionPresent: false });
        await granted(second);
        await until(() => {
          return participant.isLinked;
        });
        expect([participant.isLinked, [...participant.names]], delivery).toEqual([true, []]);
        second.cut();
      } finally {
        await participant.stop();
      }
    }
  });

  test('links again after a DISCONNECT of 0x87 its broker writes with its CONNACK, counted by no maximumAttempts, its inbox not asked there (spec 15.21, 15.26)', async () => {
    const errors: string[] = [];
    await using participant = createBrokerParticipant({
      adapter: adapterOf(script),
      reconnect: { delay: 10, maximumAttempts: 1 },
    });
    participant.on('error', (error) => {
      errors.push(error.message);
    });
    const starting = participant.start();
    const first = await script.link();
    first.send({ cmd: 'connack', properties: {}, reasonCode: 0, sessionPresent: false });
    await subackOf(first, 1);
    await starting;
    first.end();

    // * each link's CONNACK of 0x00 and its DISCONNECT of 0x87, in one write
    for (let refused = 0; refused < 2; refused += 1) {
      const link = await script.link();

      link.write(Uint8Array.of(0x20, 3, 0, 0, 0, 0xe0, 2, 0x87, 0));
      link.end();
      await link.closed;
      expect(
        link.packets.filter(({ cmd }) => {
          return cmd === 'subscribe';
        })
      ).toEqual([]);
    }

    const last = await script.link();
    last.send({ cmd: 'connack', properties: {}, reasonCode: 0, sessionPresent: false });
    await subackOf(last, 1);
    await until(() => {
      return participant.isLinked;
    });
    expect(errors).toEqual([]);
    last.cut();
  });

  test('tells its down to each of its listeners though one throws, its participant linked again (spec 15.24)', async () => {
    const adapter = adapterOf(script);

    adapter.on('down', () => {
      throw new Error('a listener that throws');
    });

    const participant = createBrokerParticipant({
      adapter,
      heartbeat: Infinity,
      reconnect: { delay: 50 },
    });
    const linking = async (): Promise<IScriptedLink> => {
      const link = await script.link();

      link.send({ cmd: 'connack', properties: {}, reasonCode: 0, sessionPresent: false });

      const { messageId = 0 } = await link.next('subscribe');

      link.send({ cmd: 'suback', granted: [1], messageId });

      return link;
    };

    try {
      const starting = participant.start();
      const first = await linking();

      await starting;
      first.cut();

      const second = await linking();

      await until(() => {
        return participant.isLinked;
      });
      expect([participant.isLinked, adapter.isLinked]).toEqual([true, true]);
      second.cut();
    } finally {
      await participant.stop();
    }
  });

  test('refuses a name by a DISCONNECT of 0x87 once each publication before it was answered, by a PUBACK of two bytes, of three, or of another failure (spec 15.21, 15.27)', async () => {
    // * each PUBACK's Reason Code, none where it is of two bytes; the last refused a publication, and
    // another was taken since
    for (const codes of [[undefined], [0x00], [0x97], [0x87, 0x00]]) {
      const participant = createBrokerParticipant({
        adapter: adapterOf(script),
        heartbeat: Infinity,
        reconnect: { delay: 50 },
      });
      const reported: string[] = [];
      const [permitted, refused] = ['interop', 'admin'].map((name) => {
        const server = participant.server({ names: [name] });

        server.on('error', ({ message }) => {
          reported.push(message);
        });

        return server;
      });
      const granted = async (link: IScriptedLink): Promise<void> => {
        const { messageId } = await link.next('subscribe');

        link.send({ cmd: 'suback', granted: [1], messageId: messageId ?? 0 });
      };

      try {
        const starting = permitted?.start();
        const first = await script.link();

        first.send({ cmd: 'connack', properties: {}, reasonCode: 0, sessionPresent: false });
        await granted(first);
        await granted(first);
        await starting;

        const connecting: Promise<unknown>[] = [];

        for (const code of codes) {
          connecting.push(failureOf(participant.client().connect({ server: 'elsewhere' })));

          const { messageId = 0 } = await first.next('publish');
          const identifier = [messageId >> 8, messageId & 0xff];

          first.write(
            Uint8Array.of(
              0x40,
              code === undefined ? 2 : 3,
              ...identifier,
              ...(code === undefined ? [] : [code])
            )
          );
        }

        const failing = failureOf(refused?.start() ?? Promise.resolve());

        await first.next('subscribe');
        first.write(Uint8Array.of(0xe0, 2, 0x87, 0));
        first.end();
        expect(await failing, String(codes)).toMatchObject({
          message:
            'the broker of ada refused the subscription to bead/s/admin: DISCONNECT 0x87, Not authorized',
        });
        await Promise.all(connecting);

        const second = await script.link();

        second.send({ cmd: 'connack', properties: {}, reasonCode: 0, sessionPresent: false });
        await granted(second);
        await granted(second);
        await until(() => {
          return participant.isLinked;
        });
        expect([participant.isLinked, [...participant.names], reported], String(codes)).toEqual([
          true,
          ['interop'],
          [],
        ]);
        second.cut();
      } finally {
        await participant.stop();
      }
    }
  });

  test('fails a start whose name its MQTT broker refuses behind a message, over a WebSocket it closes behind that refusal (spec 15.21, 15.27)', async () => {
    const broker = new WsServer({
      handleProtocols: () => {
        return 'mqtt';
      },
      host: '127.0.0.1',
      port: 0,
    });

    await once(broker, 'listening');
    broker.on('connection', (socket: WsSocket) => {
      const reader: TestPacketParser = parser({ protocolVersion: 5 });

      reader.on('packet', (packet: Packet) => {
        if (packet.cmd === 'connect') {
          socket.send(Uint8Array.from(CONNACK_BYTES));
        } else if (packet.cmd === 'subscribe') {
          const messageId = packet.messageId ?? 0;
          const suback = [0x90, 4, messageId >> 8, messageId & 0xff, 0];

          if (packet.subscriptions[0]?.topic !== 'bead/s/admin') {
            socket.send(Uint8Array.of(...suback, 1));

            return;
          }

          // * a PUBLISH of QoS 1 to its inbox, the refusal, then its close
          socket.send(
            Buffer.concat([
              Buffer.from([0x32, 17, 0, 10]),
              Buffer.from('bead/i/ada'),
              Buffer.from([0, 9, 0, 1, 2]),
              Buffer.from([...suback, 0x87]),
            ])
          );
          socket.close();
        }
      });
      socket.on('message', (data) => {
        reader.parse(nodeBufferOf(data));
      });
    });

    const participant = createBrokerParticipant({
      adapter: createMqttBrokerAdapter({
        id: ID,
        url: `ws://127.0.0.1:${String((broker.address() as AddressInfo).port)}/mqtt`,
      }),
      heartbeat: Infinity,
      reconnect: { delay: 50 },
    });

    try {
      expect(await failureOf(participant.server({ names: ['admin'] }).start())).toMatchObject({
        message: 'the broker of ada refused the subscription to bead/s/admin: 0x87',
      });
    } finally {
      await participant.stop();
      broker.close();
    }
  });

  test('runs a Keep Alive under a second as its CONNECT announces it, a whole second rounded up (spec 15.26)', async () => {
    const clock = createTestClock();
    const adapter = adapterOf(script, { keepAlive: 200, [PLATFORM]: clock });
    const { downs } = heardOf(adapter);
    const link = await linkUp({ adapter, script });

    expect(link.connect).toMatchObject({ keepalive: 1 });
    await clock.tickAsync(999);
    await expect(link.next('pingreq', { within: 100 })).rejects.toThrow('no pingreq came');
    await clock.tickAsync(1);
    await link.next('pingreq');

    // * its PINGRESP awaited half of the second it runs, not half of 200 ms
    await clock.tickAsync(499);
    expect([adapter.isLinked, downs]).toEqual([true, []]);
    link.send({ cmd: 'pingresp' });
    await adapter.stop();
    expect(
      cmdsOf(link).filter((cmd) => {
        return cmd === 'pingreq';
      })
    ).toHaveLength(1);
  });

  test("leaves MQTT.js's default timer variant on the platform clock", async () => {
    await withClients(async (clients) => {
      for (const platform of [undefined, PLATFORM_CLOCK]) {
        const adapter = adapterOf(script, { [PLATFORM]: platform });

        await linkUp({ adapter, script });
        expect(clients.at(-1)?.options.timerVariant).toBe('auto');
        await adapter.stop();
      }
    });
  });

  test('leaves a will of its GONE, QoS 1, RETAIN 0 and a Will Delay Interval of 0, and stops with a DISCONNECT of 0x00 (spec 15.26)', async () => {
    const adapter = adapterOf(script);
    const gone = writeParcel({
      acceptor: new Uint8Array(8),
      id: ID,
      incarnation: new Uint8Array(16).fill(7),
      kind: ParcelKind.GONE,
      opener: new Uint8Array(8),
      sequence: 0,
    });
    const link = await linkUp(
      { adapter, script },
      { will: { payload: gone, topic: ['bead', 'd', ID] } }
    );

    expect((link.connect as { will?: unknown }).will).toMatchObject({
      qos: 1,
      retain: false,
      topic: `bead/d/${ID}`,
    });
    expect((link.connect as { will?: unknown }).will).not.toHaveProperty('properties');
    expect(new Uint8Array((link.connect as { will: { payload: Buffer } }).will.payload)).toEqual(
      gone
    );

    const { downs } = heardOf(adapter);
    // what its stop finds unsettled fails, nothing of it left to a later link
    const pending = adapter.subscribe(INBOX).catch((reason: unknown) => {
      return reason;
    });

    await link.next('subscribe');
    // * its SUBSCRIBE under way let go before its DISCONNECT
    expect(await unsubackedOf(link, adapter.stop())).toEqual(['bead/i/ada']);
    expect(await pending).toMatchObject({ message: 'the link of ada stopped' });

    const disconnect = await link.next('disconnect');

    expect((disconnect as { reasonCode?: number }).reasonCode ?? 0).toBe(0);
    await link.closed;
    expect(downs).toEqual([]);
  });

  test("ends a participant's link with a DISCONNECT of 0x00 when its stop meets its inbox's SUBSCRIBE (spec 15.21)", async () => {
    const adapter = adapterOf(script);
    const participant = createBrokerParticipant({ adapter, heartbeat: Infinity });
    const starting = failureOf(participant.start());
    const link = await script.link();

    link.send({ cmd: 'connack', properties: {}, reasonCode: 0, sessionPresent: false });
    // * its inbox's SUBSCRIBE left unanswered: its adapter's stop ends it, no signal of the stop
    await link.next('subscribe');
    expect(await unsubackedOf(link, participant.stop())).toEqual(['bead/i/ada']);
    expect(await starting).toMatchObject({ message: 'the participant ada stopped as it started' });

    const disconnect = await link.next('disconnect');

    expect((disconnect as { reasonCode?: number }).reasonCode ?? 0).toBe(0);
    await link.closed;
    expect(
      link.packets.map(({ cmd }) => {
        return cmd;
      })
    ).toEqual(['connect', 'subscribe', 'unsubscribe', 'disconnect']);
  });

  test('tells its link taken over on a DISCONNECT of 0x8E, and lost on any other end (spec 15.26)', async () => {
    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);
    const first = await linkUp({ adapter, script });

    first.send({ cmd: 'disconnect', reasonCode: 0x8e });
    first.end();
    await until(() => {
      return downs.length > 0;
    });
    expect(downs).toEqual([{ isTakenOver: true }]);

    // a DISCONNECT of another reason, and a cut, are a link lost
    const second = await linkUp({ adapter, script });

    second.send({ cmd: 'disconnect', reasonCode: 0x95 });
    second.end();
    await until(() => {
      return downs.length > 1;
    });

    const third = await linkUp({ adapter, script });

    third.cut();
    await until(() => {
      return downs.length > 2;
    });
    expect(downs).toEqual([{ isTakenOver: true }, { isTakenOver: false }, { isTakenOver: false }]);
  });

  test("ends its link as it reads its broker's DISCONNECT, its network connection kept open (spec 15.26)", async () => {
    for (const [code, told] of [
      [0x00, 'was lost: DISCONNECT 0x00, Normal disconnection'],
      [0x8b, 'was lost: DISCONNECT 0x8B, Server shutting down'],
      [0x8e, 'was taken over'],
      // * a code its table does not name, by its code alone
      [0x7f, 'was lost: DISCONNECT 0x7F'],
    ] as const) {
      const adapter = adapterOf(script);
      const { downs, messages } = heardOf(adapter);
      const link = await linkUp({ adapter, script });
      const publishing = failureOf(adapter.publish({ payload: Uint8Array.of(1), topic: NAME }));

      await link.next('publish');
      // * a PUBLISH to its inbox behind it in one write, never handed on
      link.write(Uint8Array.from([0xe0, 0x01, code, ...INBOX_PUBLISH]));
      expect(await isTold(downs), told).toBe(true);
      expect(downs).toEqual([{ isTakenOver: code === 0x8e }]);
      expect(await publishing).toMatchObject({ message: `the link of ada ${told}` });
      expect(adapter.isLinked).toBe(false);
      expect(await closedWithin(link)).toBe(true);
      expect(cmdsOf(link)).toEqual(['connect', 'publish']);
      await sleep(BOUND_WAIT);
      expect([downs.length, messages.length]).toEqual([1, 0]);
      await adapter.stop();
    }
  });

  test('tells its link taken over on a DISCONNECT of 0x8E behind a message its application has not settled (spec 15.21)', async () => {
    // * its connection closed behind it, kept open, and a packet no client reads behind it
    for (const behind of ['end', 'open', 'unreadable']) {
      await using peer = await createMqttScript({ isHalfOpen: true });
      const adapter = adapterOf(peer);
      const { downs, messages } = heardOf(adapter);
      const link = await linkUp({ adapter, script: peer });

      link.write(inboxBytes(9));
      await until(() => {
        return messages.length > 0;
      });
      link.write(
        Uint8Array.from([...TAKEN_OVER_BYTES, ...(behind === 'unreadable' ? UNREADABLE : [])])
      );

      if (behind === 'end') {
        link.end();
      }

      expect(await isTold(downs), behind).toBe(true);
      expect(downs, behind).toEqual([{ isTakenOver: true }]);
      expect(adapter.isLinked).toBe(false);
      expect(adapter.unsettled).toBe(0);
      messages[0]!.settle();
      await sleep(BOUND_WAIT);
      expect(cmdsOf(link)).toEqual(['connect']);
      await adapter.stop();
    }
  });

  test('tells its link taken over on a DISCONNECT of 0x8E behind a PUBREL whose PUBCOMP its broker does not read (spec 15.26)', async () => {
    await using peer = await createMqttScript({ isHalfOpen: true });
    const adapter = adapterOf(peer, { delivery: BROKER_DELIVERIES.AT_MOST_ONCE });
    const { downs } = heardOf(adapter);
    const link = await linkUp({ adapter, script: peer });

    link.pause();

    const { unwritten } = await stallOf(adapter);

    link.write(Uint8Array.from([0x62, 0x02, 0x00, 0x07, ...TAKEN_OVER_BYTES]));
    expect(await isTold(downs)).toBe(true);
    expect(downs).toEqual([{ isTakenOver: true }]);
    expect(adapter.isLinked).toBe(false);
    await unwritten;
  });

  test("hands on what came before its broker's DISCONNECT in one read, and nothing behind it (spec 15.26)", async () => {
    const adapter = adapterOf(script);
    const { downs, messages } = heardOf(adapter, { isSettling: true });
    const link = await linkUp({ adapter, script });
    const publishing = adapter.publish({ payload: Uint8Array.of(1), topic: NAME });
    const { messageId } = await link.next('publish');

    // * two messages and a PUBACK, then the DISCONNECT, a third message behind it
    link.write(
      Uint8Array.from([
        ...inboxBytes(1),
        ...inboxBytes(2),
        ...pubackBytes(messageId ?? 0, 0x00),
        ...TAKEN_OVER_BYTES,
        ...inboxBytes(3),
      ])
    );
    expect(await publishing).toBe(BROKER_PUBLISHED.TAKEN);
    expect(await isTold(downs)).toBe(true);
    await sleep(BOUND_WAIT);
    expect(downs).toEqual([{ isTakenOver: true }]);
    expect(
      messages.map(({ payload }) => {
        return payload[1];
      })
    ).toEqual([1, 2]);
    // * each settled as it was handed on, its PUBACK gone before its link's end, which differs by
    // side (docs/support.md)
    await until(() => {
      return cmdsOf(link).length === 4;
    });
    expect(cmdsOf(link)).toEqual(['connect', 'publish', 'puback', 'puback']);
    await adapter.stop();
  });

  test("hands on each message its broker's end of the connection comes behind with no DISCONNECT, none of them settled (spec 15.26)", async () => {
    const adapter = adapterOf(script);
    const { downs, messages } = heardOf(adapter);
    const link = await linkUp({ adapter, script });

    link.write(Uint8Array.from([...inboxBytes(1), ...inboxBytes(2), ...inboxBytes(3)]));
    link.end();
    expect(await isTold(downs)).toBe(true);
    expect(downs).toEqual([{ isTakenOver: false }]);
    expect(
      messages.map(({ payload }) => {
        return payload[1];
      })
    ).toEqual([1, 2, 3]);
    await adapter.stop();
  });

  test("hands on each message its broker's DISCONNECT comes behind, none of them settled (spec 15.26)", async () => {
    const adapter = adapterOf(script);
    const { downs, messages } = heardOf(adapter);
    const link = await linkUp({ adapter, script });
    const publishing = adapter.publish({ payload: Uint8Array.of(1), topic: NAME });
    const { messageId } = await link.next('publish');

    link.write(
      Uint8Array.from([
        ...inboxBytes(1),
        ...inboxBytes(2),
        ...pubackBytes(messageId ?? 0, 0x00),
        ...TAKEN_OVER_BYTES,
        ...inboxBytes(3),
      ])
    );
    expect(await publishing).toBe(BROKER_PUBLISHED.TAKEN);
    expect(await isTold(downs)).toBe(true);

    for (const message of messages) {
      message.settle();
    }

    await sleep(BOUND_WAIT);
    expect(downs).toEqual([{ isTakenOver: true }]);
    expect(
      messages.map(({ payload }) => {
        return payload[1];
      })
    ).toEqual([1, 2]);
    expect([cmdsOf(link), adapter.unsettled]).toEqual([['connect', 'publish'], 0]);
    await adapter.stop();
  });

  test('loses its link, no DISCONNECT, on a packet of a first byte its client does not read, its start failed before its CONNACK (spec 15.26, 15.29)', async () => {
    // * each that byte alone, its Remaining Length unread
    const cases = [
      [0x00, 'a packet of the reserved type 0'],
      [0x22, 'a CONNACK'],
      [0x36, 'a PUBLISH'],
      [0x38, 'a PUBLISH'],
      [0x41, 'a PUBACK'],
      [0x60, 'a PUBREL'],
      [0xc0, 'a PINGREQ'],
      [0xf0, 'an AUTH'],
    ] as const;

    for (const [first, packet] of cases) {
      const message = `the link of ada went down: its broker sent ${packet} (first byte 0x${first
        .toString(16)
        .padStart(2, '0')
        .toUpperCase()}), which its client does not read`;
      const adapter = adapterOf(script);
      const { downs, messages } = heardOf(adapter);
      const link = await linkUp({ adapter, script });
      const publishing = failureOf(adapter.publish({ payload: Uint8Array.of(1), topic: NAME }));

      await link.next('publish');
      link.write(Uint8Array.of(first));
      expect(await publishing).toMatchObject({ message });
      expect(await closedWithin(link)).toBe(true);
      expect(await isTold(downs)).toBe(true);
      expect(downs).toEqual([{ isTakenOver: false }]);
      expect(cmdsOf(link)).toEqual(['connect', 'publish']);

      const starting = failureOf(adapter.start());
      const refused = await script.link();

      refused.write(Uint8Array.of(first));
      expect(await starting).toMatchObject({ message });
      expect(await closedWithin(refused)).toBe(true);
      expect(cmdsOf(refused)).toEqual(['connect']);
      expect([downs.length, messages.length]).toEqual([1, 0]);
      await adapter.stop();
    }
  });

  test('fails its start on a CONNACK whose reserved flags are set, no DISCONNECT (spec 15.26)', async () => {
    // * beside a Session Present of 1, and a code that refuses, all the same
    for (const [flags, code] of [
      [0x02, 0x00],
      [0x81, 0x00],
      [0x02, 0x87],
    ] as const) {
      const adapter = adapterOf(script);
      const { downs } = heardOf(adapter);
      const starting = failureOf(adapter.start());
      const link = await script.link();

      link.write(Uint8Array.of(0x20, 0x03, flags, code, 0x00));
      expect(await starting).toMatchObject({
        message:
          "the link of ada went down: its broker sent a malformed packet: a CONNACK's reserved flags set",
      });
      expect(await closedWithin(link)).toBe(true);
      expect(cmdsOf(link)).toEqual(['connect']);
      expect(downs).toEqual([]);
      await adapter.stop();
    }
  });

  test("completes a QoS 2 message's exchange, handed on to nobody, its link kept (spec 15.29)", async () => {
    await using peer = await createMqttScript({ isHalfOpen: true });
    const adapter = adapterOf(peer);
    const { downs, messages } = heardOf(adapter, { isSettling: true });
    const link = await linkUp({ adapter, script: peer });
    const exactlyOnceBytes = (isDuplicate: boolean): Buffer => {
      return generate(
        {
          ...publishOf({ messageId: 7, payload: Uint8Array.of(1), qos: 2, topic: 'bead/i/ada' }),
          dup: isDuplicate,
        },
        { protocolVersion: 5 }
      );
    };

    const pubrel = Buffer.of(0x62, 0x02, 0x00, 0x07);

    // * as sent, then as sent again, each answered, its PUBREL too; one of QoS 1 behind them handed on
    link.write(
      Buffer.concat([
        exactlyOnceBytes(false),
        exactlyOnceBytes(true),
        pubrel,
        Buffer.from(inboxBytes(9)),
      ])
    );
    expect(await link.next('pubrec')).toMatchObject({ messageId: 7, reasonCode: 0 });
    expect(await link.next('pubrec')).toMatchObject({ messageId: 7, reasonCode: 0 });
    expect(await link.next('pubcomp')).toMatchObject({ messageId: 7, reasonCode: 0 });
    expect(await link.next('puback')).toMatchObject({ messageId: 9 });
    expect(
      messages.map(({ payload }) => {
        return payload[1];
      })
    ).toEqual([9]);
    expect([adapter.isLinked, adapter.unsettled, downs]).toEqual([true, 0, []]);

    // * its stop's DISCONNECT asked, one more is dropped, no PUBREC sent
    const stopping = adapter.stop();

    await link.next('disconnect');
    link.write(exactlyOnceBytes(false));
    await sleep(BOUND_WAIT);
    link.end();
    await stopping;
    expect(cmdsOf(link)).toEqual([
      'connect',
      'pubrec',
      'pubrec',
      'pubcomp',
      'puback',
      'disconnect',
    ]);
  });

  test('answers no PUBREL read once its stop asked its DISCONNECT (spec 15.26)', async () => {
    await using peer = await createMqttScript({ isHalfOpen: true });
    const adapter = adapterOf(peer, { delivery: BROKER_DELIVERIES.AT_MOST_ONCE });
    const { downs, messages } = heardOf(adapter, { isSettling: true });
    const link = await linkUp({ adapter, script: peer });

    link.write(
      generate(
        publishOf({ messageId: 7, payload: Uint8Array.of(1), qos: 2, topic: 'bead/i/ada' }),
        {
          protocolVersion: 5,
        }
      )
    );
    await link.next('pubrec');

    // * its DISCONNECT asked and held behind what its broker does not read yet, that message's PUBREL
    // read then, and one of no message
    link.pause();

    const { unwritten } = await stallOf(adapter);
    const stop = watched(adapter.stop());

    await sleep(BOUND_WAIT);
    expect(stop.isSettled).toBe(false);
    link.write(Buffer.of(0x62, 0x02, 0x00, 0x07, 0x62, 0x02, 0x00, 0x08));
    await sleep(BOUND_WAIT);
    link.resume();
    expect(await link.ended).toBe('fin');
    link.end();
    expect(await isWithin(stop, LOSS_WAIT)).toBe(true);
    await unwritten;
    expect(cmdsOf(link).at(-1)).toBe('disconnect');
    expect(cmdsOf(link)).not.toContain('pubcomp');
    expect([downs, messages]).toEqual([[], []]);
  });

  test('tells its link taken over on a DISCONNECT of 0x8E whatever else it carries, a Session Expiry Interval among it (spec 15.21)', async () => {
    // * judged by its code alone, which its broker closes behind ([MQTT-3.14.4-2]): a Session Expiry
    // Interval, which a broker never sends ([MQTT-3.14.2-2]), and a Reason String; a Property Length
    // past its body; a property no DISCONNECT has; one twice; a Reason String that is no UTF-8
    for (const behind of [
      [0x09, 0x11, 0, 0, 0, 0, 0x1f, 0x00, 0x01, 0x6e],
      [0x05],
      [0x02, 0x24, 0x01],
      [0x0a, 0x11, 0, 0, 0, 0, 0x11, 0, 0, 0, 0],
      [0x05, 0x1f, 0x00, 0x02, 0xc3, 0x28],
    ]) {
      const adapter = adapterOf(script);
      const { downs } = heardOf(adapter);
      const link = await linkUp({ adapter, script });

      link.write(Uint8Array.of(0xe0, 1 + behind.length, 0x8e, ...behind));
      expect(await isTold(downs), String(behind)).toBe(true);
      expect(downs).toEqual([{ isTakenOver: true }]);
      expect(adapter.isLinked).toBe(false);
      expect(await closedWithin(link)).toBe(true);
      expect(cmdsOf(link)).toEqual(['connect']);
      await adapter.stop();
    }
  });

  test('subscribes at QoS 1, No Local 0, Retain As Published 0 and Retain Handling 2, a group as its shared subscription, held once its SUBACK grants QoS 1, refused on QoS 0 or 2 granted, its filter kept, and on 0x80 or more (spec 15.27)', async () => {
    const adapter = adapterOf(script);
    const link = await linkUp({ adapter, script });
    let isHeld = false;
    const subscribing = adapter.subscribe(INBOX).then(() => {
      isHeld = true;
    });
    const subscribe = (await link.next('subscribe')) as ISubscribePacket;

    expect(subscribe.subscriptions).toEqual([
      { nl: false, qos: 1, rap: false, rh: 2, topic: 'bead/i/ada' },
    ]);
    await sleep(50);
    expect(isHeld).toBe(false);
    link.send({ cmd: 'suback', granted: [1], messageId: subscribe.messageId ?? 0, properties: {} });
    await subscribing;

    // * a group's own filter, which its UNSUBSCRIBE names again
    const grouped = adapter.subscribe(NAME, { group: 'interop' });
    const shared = await subackOf(link, 1);

    await grouped;
    expect(shared.subscriptions[0]?.topic).toBe('$share/interop/bead/s/interop');

    const leaving = adapter.unsubscribe(NAME);
    const unsubscribe = await link.next('unsubscribe');

    expect((unsubscribe as { unsubscriptions: string[] }).unsubscriptions).toEqual([
      '$share/interop/bead/s/interop',
    ]);
    link.send({
      cmd: 'unsuback',
      granted: [0],
      messageId: unsubscribe.messageId ?? 0,
      properties: {},
    });
    await leaving;

    // QoS 0 or 2 granted is refused, its filter kept, since its broker holds it
    for (const [code, name] of [
      [0x00, 'bob'],
      [0x02, 'carol'],
    ] as const) {
      const downgraded = adapter.subscribe(['bead', 'd', name]);

      await subackOf(link, code);
      await expect(downgraded).rejects.toThrow(code === 0 ? '0x00' : '0x02');
    }

    // * 0x80 or more is refused, its filter forgotten, its table naming the code or not
    for (const [code, name] of [
      [0x87, 'eve'],
      [0x95, 'mallory'],
    ] as const) {
      const failed = adapter.subscribe(['bead', 'd', name]);

      await subackOf(link, code);
      await expect(failed).rejects.toThrow(code === 0x87 ? '0x87' : '0x95');
    }

    expect(adapter.isLinked).toBe(true);
    // * its stop lets go of what its broker holds, QoS 0 or 2 granted among it, and of nothing
    // refused at 0x80 or more
    expect(await unsubackedOf(link, adapter.stop())).toEqual([
      'bead/i/ada',
      'bead/d/bob',
      'bead/d/carol',
    ]);
  });

  test('lets a subscription go once its UNSUBACK came, naming the topic itself where it held none, and refuses it on a code of 0x80 or more (spec 15.27)', async () => {
    const adapter = adapterOf(script);
    const link = await linkUp({ adapter, script });
    const answered = async (
      topic: readonly string[],
      code: number
    ): Promise<string | undefined> => {
      const leaving = adapter.unsubscribe(topic);
      const unsubscribe = await link.next('unsubscribe');

      link.send({
        cmd: 'unsuback',
        granted: [code],
        messageId: unsubscribe.messageId ?? 0,
        properties: {},
      });
      await leaving;

      return (unsubscribe as { unsubscriptions: string[] }).unsubscriptions[0];
    };

    // * one its broker held none of is let go all the same, 0x11
    expect(await answered(['bead', 'd', 'bob'], 0x11)).toBe('bead/d/bob');
    expect(await answered(['bead', 'd', 'bob'], 0x00)).toBe('bead/d/bob');

    const subscribing = adapter.subscribe(['bead', 'd', 'eve']);

    await subackOf(link, 1);
    await subscribing;

    // * each refusal MQTT 5 names an UNSUBACK by, and 0x95, which its table does not: a code under
    // 0x80 it does not name loses its link instead (spec 15.29)
    for (const code of [0x80, 0x83, 0x87, 0x8f, 0x91, 0x95]) {
      const refused = `0x${code.toString(16).padStart(2, '0').toUpperCase()}`;

      await expect(answered(['bead', 'd', 'eve'], code), refused).rejects.toThrow(refused);
    }

    // its link kept, and the filter refused its stop's to let go
    expect(adapter.isLinked).toBe(true);
    expect(await unsubackedOf(link, adapter.stop())).toEqual(['bead/d/eve']);
  });

  test('fails an unsubscription whose UNSUBACK has not come within connectTimeout, its link kept and no will gone, then reads the late UNSUBACK (spec 15.27)', async () => {
    const adapter = adapterOf(script, { connectTimeout: 300 });
    const { downs } = heardOf(adapter);
    const link = await linkUp(
      { adapter, script },
      { will: { payload: Uint8Array.of(1), topic: ['bead', 'd', ID] } }
    );
    const other = ['bead', 's', 'other'];

    for (const topic of [NAME, other]) {
      const subscribing = adapter.subscribe(topic);

      await subackOf(link, 1);
      await subscribing;
    }

    // * neither UNSUBACK comes within its connectTimeout: each fails, naming it, its link kept
    const startedAt = Date.now();
    const leaving = [NAME, other].map((topic) => {
      return failureOf(adapter.unsubscribe(topic));
    });
    const unsubscribes = [await link.next('unsubscribe'), await link.next('unsubscribe')];

    for (const failure of await Promise.all(leaving)) {
      expect(failure, 'failed').toBeInstanceOf(GenericError);
      expect(failure, 'naming its connectTimeout').toMatchObject({
        message: expect.stringContaining('within 300 ms, its connectTimeout'),
      });
    }

    expect(Date.now() - startedAt, 'its connectTimeout waited').toBeGreaterThanOrEqual(250);
    expect([adapter.isLinked, link.isClosed, downs], 'its link kept').toEqual([true, false, []]);

    // * the late UNSUBACK of the first read, which lets its filter go; the second's kept for its stop
    link.send({
      cmd: 'unsuback',
      granted: [0],
      messageId: unsubscribes[0]?.messageId ?? 0,
      properties: {},
    });
    await sleep(50);
    expect([adapter.isLinked, link.isClosed], 'read, its link kept').toEqual([true, false]);
    expect(await unsubackedOf(link, adapter.stop()), 'its stop lets the second go').toEqual([
      'bead/s/other',
    ]);
    expect(
      ((await link.next('disconnect')) as { reasonCode?: number }).reasonCode ?? 0,
      'its DISCONNECT, no will'
    ).toBe(0);
    expect(downs, 'no loss told').toEqual([]);
  });

  test('fails a subscription whose SUBACK has not come within connectTimeout, its link kept, lets its filter go by an UNSUBSCRIBE sent then, and holds nothing of the late SUBACK (spec 15.27)', async () => {
    test.setTimeout(60_000);

    const pastBound = (filter: string): string => {
      return `the subscription of ada to ${filter} had no SUBACK within 1000 ms, its connectTimeout`;
    };
    /** Its subscription to `topic` failed past its bound, naming it, its link kept; and the UNSUBSCRIBE that went then. */
    const pastItsBound = async (
      { adapter, link }: { adapter: IMqttBrokerAdapter; link: IScriptedLink },
      topic: readonly string[]
    ) => {
      const subscribing = failureOf(adapter.subscribe(topic));
      const subscribe = await link.next('subscribe');
      const failure = await Promise.race([subscribing, sleep(10_000, 'no failure')]);

      expect(failure, 'failed').toBeInstanceOf(GenericError);
      expect(failure, 'naming its bound').toMatchObject({ message: pastBound(topic.join('/')) });
      expect(adapter.isLinked, 'its link kept').toBe(true);

      const unsubscribe = (await link.next('unsubscribe')) as Packet & {
        unsubscriptions: string[];
      };

      return { subscribe, unsubscribe };
    };
    const acknowledge = (
      link: IScriptedLink,
      {
        cmd,
        messageId,
        code,
      }: { cmd: 'suback' | 'unsuback'; messageId: number | undefined; code: number }
    ): void => {
      link.send({ cmd, granted: [code], messageId: messageId ?? 0, properties: {} });
    };

    // * granted late: read, holding nothing; its UNSUBSCRIBE's UNSUBACK lets it go, and its stop
    // lets go of nothing more
    {
      const adapter = adapterOf(script, { connectTimeout: 1_000 });
      const { downs } = heardOf(adapter);
      const link = await linkUp({ adapter, script });
      const { subscribe, unsubscribe } = await pastItsBound({ adapter, link }, NAME);

      expect(unsubscribe.unsubscriptions, 'granted: its filter let go').toEqual(['bead/s/interop']);
      acknowledge(link, { cmd: 'suback', code: 1, messageId: subscribe.messageId });
      acknowledge(link, { cmd: 'unsuback', code: 0, messageId: unsubscribe.messageId });

      // * the same link takes a second subscription, its script granting it: its SUBACK is read
      // after the late answers
      const second = adapter.subscribe(INBOX);

      await subackOf(link, 1);
      await second;
      expect([adapter.isLinked, downs], 'granted: its link kept').toEqual([true, []]);
      expect(await unsubackedOf(link, adapter.stop()), 'granted: its stop').toEqual(['bead/i/ada']);
      expect(
        ((await link.next('disconnect')) as { reasonCode?: number }).reasonCode ?? 0,
        'granted: its DISCONNECT'
      ).toBe(0);
      expect(downs, 'granted: no loss told').toEqual([]);
    }

    // * refused late, 0x87: nothing more told
    {
      const adapter = adapterOf(script, { connectTimeout: 1_000 });
      const { downs } = heardOf(adapter);
      const link = await linkUp({ adapter, script });
      const { subscribe, unsubscribe } = await pastItsBound({ adapter, link }, [
        'bead',
        'd',
        'bob',
      ]);

      acknowledge(link, { cmd: 'suback', code: 0x87, messageId: subscribe.messageId });
      acknowledge(link, { cmd: 'unsuback', code: 0, messageId: unsubscribe.messageId });

      const second = adapter.subscribe(INBOX);

      await subackOf(link, 1);
      await second;
      expect([adapter.isLinked, downs], 'refused: its link kept').toEqual([true, []]);
      expect(await unsubackedOf(link, adapter.stop()), 'refused: its stop').toEqual(['bead/i/ada']);
    }

    // * asked again before the late UNSUBACK came: held, that UNSUBACK letting go only the record
    // its own UNSUBSCRIBE named, so that its stop lets the second go
    {
      const adapter = adapterOf(script, { connectTimeout: 1_000 });
      const link = await linkUp({ adapter, script });
      const { unsubscribe } = await pastItsBound({ adapter, link }, NAME);
      const again = adapter.subscribe(NAME);

      await subackOf(link, 1);
      await again;
      acknowledge(link, { cmd: 'unsuback', code: 0, messageId: unsubscribe.messageId });

      // * its inbox's SUBACK, sent after that UNSUBACK, read after it
      const inbox = adapter.subscribe(INBOX);

      await subackOf(link, 1);
      await inbox;
      expect(
        (await unsubackedOf(link, adapter.stop())).toSorted(),
        'again: its stop lets the second go'
      ).toEqual(['bead/i/ada', 'bead/s/interop']);
    }

    // * a participant's name whose SUBACK is withheld as it links anew: reported in those words,
    // then up with its other name
    {
      const participant = createBrokerParticipant({
        adapter: adapterOf(script, { connectTimeout: 1_000 }),
        heartbeat: Infinity,
        reconnect: { delay: 0 },
      });
      const states: string[] = [];
      const reported: string[] = [];

      participant.on('debug', (event) => {
        if (event.event === 'link') {
          states.push(String(event.state));
        }
      });

      const server = participant.server({ names: ['alpha', 'beta'] });

      server.on('error', (error) => {
        reported.push(error.message);
      });
      const starting = server.start();
      const first = await script.link();

      first.send({ cmd: 'connack', properties: {}, reasonCode: 0, sessionPresent: false });
      await subackOf(first, 1);
      await subackOf(first, 1);
      await subackOf(first, 1);
      await starting;
      first.cut();

      const second = await script.link();

      second.send({ cmd: 'connack', properties: {}, reasonCode: 0, sessionPresent: false });
      await subackOf(second, 1);

      // * alpha granted, beta's SUBACK withheld
      for (const _ of [0, 1]) {
        const subscribe = (await second.next('subscribe')) as ISubscribePacket;

        if (subscribe.subscriptions[0]?.topic === 'bead/s/alpha') {
          acknowledge(second, { cmd: 'suback', code: 1, messageId: subscribe.messageId });
        }
      }

      await until(() => {
        return states.length === 3;
      });
      expect(states, 'name: up again').toEqual(['up', 'down', 'up']);
      expect(reported, 'name: reported').toEqual([
        `the name beta is not served: ${pastBound('bead/s/beta')}`,
      ]);
      expect([...participant.names], 'name: unheld').toEqual(['alpha']);
      await unsubackedOf(second, participant.stop());
    }

    // * a participant's inbox whose SUBACK is withheld as it links anew: that attempt fails, its
    // adapter's stop ending that link, DISCONNECT and all, and the next attempt links
    {
      const participant = createBrokerParticipant({
        adapter: adapterOf(script, { connectTimeout: 1_000 }),
        heartbeat: Infinity,
        reconnect: { delay: 0 },
      });
      const states: string[] = [];
      const reported: string[] = [];

      participant.on('debug', (event) => {
        if (event.event === 'link') {
          states.push(String(event.state));
        }
      });
      participant.on('error', (error) => {
        reported.push(error.message);
      });

      const starting = participant.start();
      const first = await script.link();

      first.send({ cmd: 'connack', properties: {}, reasonCode: 0, sessionPresent: false });
      await subackOf(first, 1);
      await starting;
      first.cut();

      const withheld = await script.link();

      withheld.send({ cmd: 'connack', properties: {}, reasonCode: 0, sessionPresent: false });
      await withheld.next('subscribe');
      expect(
        ((await withheld.next('disconnect', { within: 10_000 })) as { reasonCode?: number })
          .reasonCode ?? 0,
        'inbox: its link ended by its DISCONNECT'
      ).toBe(0);

      const third = await script.link({ within: 10_000 });

      third.send({ cmd: 'connack', properties: {}, reasonCode: 0, sessionPresent: false });
      await subackOf(third, 1);
      await until(() => {
        return states.length === 3;
      });
      expect(states, 'inbox: up again').toEqual(['up', 'down', 'up']);
      expect(reported, 'inbox: nothing reported').toEqual([]);
      await unsubackedOf(third, participant.stop());
    }
  });

  test('keeps the Packet Identifier of a request its broker has not answered out of every later request on its link, and fails a request that finds none free (spec 15.27)', async () => {
    test.setTimeout(180_000);

    const bob = ['bead', 'i', 'bob'];

    // * a SUBSCRIBE and its UNSUBSCRIBE never answered, then 65,535 QoS 1 PUBLISHes, each
    // acknowledged at once: none takes their identifiers
    {
      const adapter = adapterOf(script, { connectTimeout: 1_000 });
      const link = await linkUp({ adapter, script });
      const subscribing = failureOf(adapter.subscribe(NAME));
      const subscribe = await link.next('subscribe');

      expect(
        await Promise.race([subscribing, sleep(10_000, 'no failure')]),
        'its subscription failed at its bound'
      ).toBeInstanceOf(GenericError);

      const unsubscribe = await link.next('unsubscribe');
      const taken = new Set([subscribe.messageId, unsubscribe.messageId]);
      let reused = 0;

      for (let sent = 0; sent < 65_535; sent += 1_000) {
        const count = Math.min(1_000, 65_535 - sent);
        const publishing = Array.from({ length: count }, () => {
          return adapter.publish({ payload: Uint8Array.of(1), topic: bob });
        });

        for (let read = 0; read < count; read += 1) {
          const { messageId = 0 } = await link.next('publish');

          reused += taken.has(messageId) ? 1 : 0;
          link.write(Uint8Array.from(pubackBytes(messageId, 0)));
        }

        await Promise.all(publishing);
      }

      expect(reused, 'no publication took their identifiers').toBe(0);
      link.cut();
      await adapter.stop();
    }

    // * a Receive Maximum of 65,535, nothing answered: one SUBSCRIBE and 65,534 QoS 1 PUBLISHes
    // awaiting take every identifier, and a further subscription fails at once
    {
      const adapter = adapterOf(script, { connectTimeout: 60_000 });
      const link = await linkUp({ adapter, script }, { properties: { receiveMaximum: 65_535 } });
      const subscribing = failureOf(adapter.subscribe(NAME));

      await link.next('subscribe');

      const settled = { count: 0 };
      const publishing = Array.from({ length: 65_534 }, () => {
        return adapter.publish({ payload: Uint8Array.of(1), topic: bob }).finally(() => {
          settled.count += 1;
        });
      });

      for (let read = 0; read < 65_534; read += 1) {
        await link.next('publish', { within: 60_000 });
      }

      expect(
        await Promise.race([
          failureOf(adapter.subscribe(['bead', 'd', 'bob'])),
          sleep(10_000, 'no failure'),
        ]),
        'none free: failed at once'
      ).toMatchObject({ message: 'every Packet Identifier of its link awaits an answer' });
      expect(settled.count, 'none free: nothing settled').toBe(0);
      link.cut();
      await Promise.allSettled([subscribing, ...publishing]);
      await adapter.stop();
    }
  });

  test('refuses a group once its CONNACK says Shared Subscription Available 0 or its SUBACK 0x9E (spec 15.25)', async () => {
    const adapter = adapterOf(script);
    const link = await linkUp(
      { adapter, script },
      { properties: { sharedSubscriptionAvailable: false } }
    );

    await expect(adapter.subscribe(NAME, { group: 'interop' })).rejects.toThrow(
      'no shared subscription'
    );
    await sleep(50);
    expect(
      link.packets.filter(({ cmd }) => {
        return cmd === 'subscribe';
      })
    ).toEqual([]);
    await adapter.stop();

    // its SUBACK's 0x9E refuses that group, and every one after it on that link
    const again = await linkUp({ adapter, script });
    const first = adapter.subscribe(NAME, { group: 'interop' });

    await subackOf(again, 0x9e);
    await expect(first).rejects.toThrow('0x9E');
    await expect(adapter.subscribe(NAME, { group: 'interop' })).rejects.toThrow(
      'no shared subscription'
    );
    await adapter.stop();

    // and an adapter told its broker offers none states it, and refuses one as asked
    const none = adapterOf(script, { groups: false });

    expect(none.capabilities.groups).toBe(false);
    expect(adapter.capabilities.groups).toBe(true);
    await expect(none.subscribe(NAME, { group: 'interop' })).rejects.toThrow(ProgrammerError);
  });

  test('publishes at QoS 1 and RETAIN 0, a life in whole seconds rounded up where one is asked, and no other property (spec 15.28)', async () => {
    const adapter = adapterOf(script);
    const link = await linkUp({ adapter, script });
    const payload = Uint8Array.of(1, 2, 3);

    for (const expiresAfter of [undefined, 1, 1_000, 1_001, 60_000]) {
      const publishing = adapter.publish({
        payload,
        topic: INBOX,
        ...(expiresAfter === undefined ? {} : { expiresAfter }),
      });
      const publish = (await link.next('publish')) as IPublishPacket;

      link.send({ cmd: 'puback', messageId: publish.messageId ?? 0, reasonCode: 0 });
      expect(await publishing).toBe(BROKER_PUBLISHED.TAKEN);
      expect({
        payload: [...new Uint8Array(publish.payload as Buffer)],
        properties: publish.properties ?? {},
        qos: publish.qos,
        retain: publish.retain,
        topic: publish.topic,
      }).toEqual({
        payload: [1, 2, 3],
        properties:
          expiresAfter === undefined
            ? {}
            : { messageExpiryInterval: Math.max(1, Math.ceil(expiresAfter / 1_000)) },
        qos: 1,
        retain: false,
        topic: 'bead/i/ada',
      });
    }

    await adapter.stop();

    // at most once, each of QoS 0, which no PUBACK answers
    const quick = adapterOf(script, { delivery: BROKER_DELIVERIES.AT_MOST_ONCE });
    const quickLink = await linkUp({ adapter: quick, script });

    expect([quick.delivery, quick.capabilities.noSubscriber]).toEqual([
      BROKER_DELIVERIES.AT_MOST_ONCE,
      false,
    ]);
    // its bound counts no Packet Identifier, which a QoS 0 PUBLISH has none of
    expect(quick.maximumPayloadBytes(INBOX)).toBe(
      largestPayload('bead/i/ada', LARGEST_PACKET_SIZE, { qos: 0 })
    );
    expect(await quick.publish({ payload, topic: INBOX })).toBe(BROKER_PUBLISHED.TAKEN);
    expect(((await quickLink.next('publish')) as IPublishPacket).qos).toBe(0);
    await quick.stop();
  });

  test("holds its QoS 1 publications to its CONNACK's Receive Maximum, the next one going once a PUBACK came, and delays no other packet for them (spec 15.28)", async () => {
    const adapter = adapterOf(script);
    const link = await linkUp({ adapter, script }, { properties: { receiveMaximum: 2 } });
    const publishing = [1, 2, 3, 4, 5].map((index) => {
      return adapter.publish({ payload: Uint8Array.of(index), topic: INBOX });
    });

    await sleep(100);

    const sent = (): IPublishPacket[] => {
      return link.packets.filter(({ cmd }) => {
        return cmd === 'publish';
      }) as IPublishPacket[];
    };

    expect(sent()).toHaveLength(2);

    // * a SUBSCRIBE goes past them, its quota none of theirs
    const subscribing = adapter.subscribe(['bead', 'd', 'bob']);

    await subackOf(link, 1);
    await subscribing;
    expect(sent()).toHaveLength(2);

    for (const expected of [3, 4, 5]) {
      const oldest = sent()[expected - 3];

      link.send({ cmd: 'puback', messageId: oldest?.messageId ?? 0, reasonCode: 0 });
      await until(() => {
        return sent().length === expected;
      });
      expect(sent()).toHaveLength(expected);
    }

    for (const publish of sent().slice(3)) {
      link.send({ cmd: 'puback', messageId: publish.messageId ?? 0, reasonCode: 0 });
    }

    expect(await Promise.all(publishing)).toEqual(
      publishing.map(() => {
        return BROKER_PUBLISHED.TAKEN;
      })
    );
    expect(
      sent().map(({ payload }) => {
        return new Uint8Array(payload as Buffer)[0];
      })
    ).toEqual([1, 2, 3, 4, 5]);
    expect(await unsubackedOf(link, adapter.stop())).toEqual(['bead/d/bob']);
  });

  // spec 15.24, 15.28
  test("sends what waits on its broker's Receive Maximum before its stop's DISCONNECT, within its connectTimeout, and fails what has not gone by then", async () => {
    const adapter = adapterOf(script, { connectTimeout: 1_000 });
    const { downs } = heardOf(adapter);
    const link = await linkUp({ adapter, script }, { properties: { receiveMaximum: 1 } });
    const sent = (): IPublishPacket[] => {
      return link.packets.filter(({ cmd }) => {
        return cmd === 'publish';
      }) as IPublishPacket[];
    };
    const publishing = [1, 2, 3].map((index) => {
      return adapter.publish({ payload: Uint8Array.of(index), topic: INBOX });
    });

    await until(() => {
      return sent().length === 1;
    });

    // * its stop takes no publication, and sends what waits first, one PUBACK at a time
    const stopping = adapter.stop();
    const refused = await failureOf(adapter.publish({ payload: Uint8Array.of(4), topic: INBOX }));

    expect(refused, 'none taken once it stops').toMatchObject({
      message: 'the link of ada is not up',
    });

    for (const index of [0, 1, 2]) {
      await until(() => {
        return sent().length === index + 1;
      });
      expect(sent(), 'one at a time').toHaveLength(index + 1);
      link.send({ cmd: 'puback', messageId: sent()[index]?.messageId ?? 0, reasonCode: 0 });
    }

    await stopping;
    expect(await Promise.all(publishing), 'each taken').toEqual([
      BROKER_PUBLISHED.TAKEN,
      BROKER_PUBLISHED.TAKEN,
      BROKER_PUBLISHED.TAKEN,
    ]);

    const disconnect = await link.next('disconnect');

    expect((disconnect as { reasonCode?: number }).reasonCode ?? 0, 'no will').toBe(0);
    expect(
      link.packets
        .filter(({ cmd }) => {
          return cmd === 'publish' || cmd === 'disconnect';
        })
        .map((packet) => {
          return packet.cmd === 'publish'
            ? new Uint8Array(packet.payload as Buffer)[0]
            : packet.cmd;
        }),
      'each sent before its DISCONNECT'
    ).toEqual([1, 2, 3, 'disconnect']);

    // * its broker answers none: past its connectTimeout, what has not gone fails, and its
    // DISCONNECT goes
    const silent = await linkUp({ adapter, script }, { properties: { receiveMaximum: 1 } });
    const unanswered = [5, 6].map((index) => {
      return failureOf(adapter.publish({ payload: Uint8Array.of(index), topic: INBOX }));
    });

    await silent.next('publish');

    const startedAt = Date.now();

    await adapter.stop();
    expect(Date.now() - startedAt, 'its connectTimeout waited').toBeGreaterThanOrEqual(900);
    expect(await Promise.all(unanswered), 'each failed').toEqual([
      expect.objectContaining({ message: 'the link of ada stopped' }),
      expect.objectContaining({ message: 'the link of ada stopped' }),
    ]);
    expect(
      ((await silent.next('disconnect')) as { reasonCode?: number }).reasonCode ?? 0,
      'its DISCONNECT, no will'
    ).toBe(0);
    expect(
      silent.packets.filter(({ cmd }) => {
        return cmd === 'publish';
      }),
      'the second never sent'
    ).toHaveLength(1);
    expect(downs, 'no loss told').toEqual([]);
  });

  test('lets go at its stop of each subscription its link holds once what it was handed went, one UNSUBSCRIBE per filter sent at once and their UNSUBACKs of 0x00 or 0x11 awaited together, then sends its DISCONNECT of 0x00 (spec 15.24, 15.26)', async () => {
    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);
    const link = await linkUp({ adapter, script });

    // * its inbox, a name of its group and a peer's departure
    for (const [topic, group] of [
      [INBOX, undefined],
      [NAME, 'interop'],
      [['bead', 'd', 'bob'], undefined],
    ] as const) {
      const subscribing = adapter.subscribe(topic, group === undefined ? undefined : { group });

      await subackOf(link, 1);
      await subscribing;
    }

    const publishing = adapter.publish({ payload: Uint8Array.of(1), topic: ['bead', 'i', 'bob'] });
    const publish = await link.next('publish');
    const stopping = adapter.stop();
    const sentOf = (cmd: Packet['cmd']): Packet[] => {
      return link.packets.filter((packet) => {
        return packet.cmd === cmd;
      });
    };

    await sleep(100);
    expect(sentOf('unsubscribe'), 'none while what it was handed awaits its PUBACK').toEqual([]);
    link.send({ cmd: 'puback', messageId: publish.messageId ?? 0, reasonCode: 0 });
    expect(await publishing).toBe(BROKER_PUBLISHED.TAKEN);

    // * each read before any UNSUBACK is sent: all of them at once
    const unsubscribes = [
      await link.next('unsubscribe'),
      await link.next('unsubscribe'),
      await link.next('unsubscribe'),
    ];

    expect(
      unsubscribes.map((unsubscribe) => {
        return (unsubscribe as { unsubscriptions: string[] }).unsubscriptions;
      }),
      'one filter each'
    ).toEqual([['bead/i/ada'], ['$share/interop/bead/s/interop'], ['bead/d/bob']]);

    // * 0x11, none held, lets one go as 0x00 does
    for (const [index, unsubscribe] of unsubscribes.entries()) {
      await sleep(50);
      expect(sentOf('disconnect'), 'its DISCONNECT once every UNSUBACK came').toEqual([]);
      link.send({
        cmd: 'unsuback',
        granted: [index === 1 ? 0x11 : 0x00],
        messageId: unsubscribe.messageId ?? 0,
        properties: {},
      });
    }

    await stopping;
    expect(((await link.next('disconnect')) as { reasonCode?: number }).reasonCode ?? 0).toBe(0);
    expect(
      link.packets.map(({ cmd }) => {
        return cmd;
      })
    ).toEqual([
      'connect',
      'subscribe',
      'subscribe',
      'subscribe',
      'publish',
      'unsubscribe',
      'unsubscribe',
      'unsubscribe',
      'disconnect',
    ]);
    expect(downs, 'no loss told').toEqual([]);
  });

  test("sends its stop's DISCONNECT of 0x00 all the same where an UNSUBACK refuses or none comes, what it was handed and its UNSUBACKs awaited within one connectTimeout of its call (spec 15.26, 15.30)", async () => {
    const clock = createTestClock();
    const adapter = adapterOf(script, { connectTimeout: 1_000, [PLATFORM]: clock });
    const { downs } = heardOf(adapter);
    const link = await linkUp({ adapter, script });

    for (const topic of [INBOX, ['bead', 'd', 'bob']]) {
      const subscribing = adapter.subscribe(topic);

      await subackOf(link, 1);
      await subscribing;
    }

    const publishing = adapter.publish({ payload: Uint8Array.of(1), topic: ['bead', 'i', 'bob'] });
    const publish = await link.next('publish');
    const startedAt = clock.now;
    let isStopped = false;
    const stopping = adapter.stop().then(() => {
      isStopped = true;
    });

    // * most of its connectTimeout spent on what it was handed
    expect(duesOn(clock)).toContain(1_000);
    await clock.tickAsync(700);
    expect(isStopped).toBe(false);
    link.send({ cmd: 'puback', messageId: publish.messageId ?? 0, reasonCode: 0 });
    expect(await publishing).toBe(BROKER_PUBLISHED.TAKEN);

    const refused = await link.next('unsubscribe');

    await link.next('unsubscribe');
    // the second's UNSUBACK withheld
    link.send({
      cmd: 'unsuback',
      granted: [0x80],
      messageId: refused.messageId ?? 0,
      properties: {},
    });
    await until(() => {
      return duesOn(clock).includes(300);
    });
    expect(duesOn(clock)).toContain(300);
    await clock.tickAsync(299);
    expect(isStopped, 'its connectTimeout waited').toBe(false);
    await clock.tickAsync(1);
    await stopping;
    expect(clock.now - startedAt, 'one connectTimeout from its call').toBe(1_000);
    expect(
      ((await link.next('disconnect')) as { reasonCode?: number }).reasonCode ?? 0,
      'its DISCONNECT, no will'
    ).toBe(0);
    expect(downs, 'no loss told').toEqual([]);
  });

  test("lets each filter go at its stop in an UNSUBSCRIBE of its own, none past its CONNACK's Maximum Packet Size (spec 15.26, 15.27)", async () => {
    const maximumPacketSize = 64;
    const adapter = adapterOf(script);
    const link = await linkUp({ adapter, script }, { properties: { maximumPacketSize } });
    const departures = ['amy', 'bea', 'cyd', 'dot', 'eve'].map((peer) => {
      return ['bead', 'd', `${peer}-${'x'.repeat(30)}`];
    });

    for (const topic of departures) {
      const subscribing = adapter.subscribe(topic);

      await subackOf(link, 1);
      await subscribing;
    }

    const filters = await unsubackedOf(link, adapter.stop());
    const unsubscribes = link.packets.filter(({ cmd }) => {
      return cmd === 'unsubscribe';
    }) as (Packet & { unsubscriptions: string[] })[];

    expect(filters).toEqual(
      departures.map((topic) => {
        return topic.join('/');
      })
    );
    expect(
      unsubscribes.map(({ unsubscriptions }) => {
        return unsubscriptions.length;
      }),
      'one filter each'
    ).toEqual([1, 1, 1, 1, 1]);

    for (const unsubscribe of unsubscribes) {
      expect(generate(unsubscribe, { protocolVersion: 5 }).length).toBeLessThanOrEqual(
        maximumPacketSize
      );
    }

    // * one packet of them all would pass it, which its broker ends the link for, its will sent
    expect(
      generate(
        { cmd: 'unsubscribe', messageId: 1, properties: {}, unsubscriptions: filters },
        { protocolVersion: 5 }
      ).length
    ).toBeGreaterThan(maximumPacketSize);
  });

  test('lets go at its stop of a filter whose SUBSCRIBE went with no SUBACK yet, its subscription failed (spec 15.27)', async () => {
    const adapter = adapterOf(script);
    const link = await linkUp({ adapter, script });
    const subscribing = failureOf(adapter.subscribe(NAME, { group: 'interop' }));
    const subscribe = await link.next('subscribe');
    const stopping = adapter.stop();
    const unsubscribe = await link.next('unsubscribe');

    expect((unsubscribe as { unsubscriptions: string[] }).unsubscriptions).toEqual([
      '$share/interop/bead/s/interop',
    ]);
    // * its SUBACK, come behind, holds nothing: its broker read the UNSUBSCRIBE after it
    link.send({ cmd: 'suback', granted: [1], messageId: subscribe.messageId ?? 0, properties: {} });
    link.send({
      cmd: 'unsuback',
      granted: [0],
      messageId: unsubscribe.messageId ?? 0,
      properties: {},
    });
    await stopping;
    expect(await subscribing).toMatchObject({ message: 'the link of ada stopped' });
    expect(((await link.next('disconnect')) as { reasonCode?: number }).reasonCode ?? 0).toBe(0);
  });

  test("sends an UNSUBSCRIBE asked while its filter's SUBACK has not come at once, before what is asked after it, and lets the filter go on its UNSUBACK (spec 15.21, 15.27)", async () => {
    const adapter = adapterOf(script);
    const link = await linkUp({ adapter, script });
    const from = link.packets.length;
    const subscribing = adapter.subscribe(NAME, { group: 'interop' });
    const subscribe = await link.next('subscribe');

    // * its UNSUBSCRIBE goes at once, never behind that SUBACK, and before what is asked after it
    const leaving = adapter.unsubscribe(NAME);
    const publishing = adapter.publish({ payload: Uint8Array.of(1), topic: ['bead', 'i', 'bob'] });
    const unsubscribe = await link.next('unsubscribe');
    const publish = await link.next('publish');

    expect(
      link.packets.slice(from).map(({ cmd }) => {
        return cmd;
      }),
      'read before any answer'
    ).toEqual(['subscribe', 'unsubscribe', 'publish']);
    link.send({ cmd: 'suback', granted: [1], messageId: subscribe.messageId ?? 0, properties: {} });
    await subscribing;
    link.send({
      cmd: 'unsuback',
      granted: [0],
      messageId: unsubscribe.messageId ?? 0,
      properties: {},
    });
    await leaving;
    link.send({ cmd: 'puback', messageId: publish.messageId ?? 0, reasonCode: 0 });
    expect(await publishing).toBe(BROKER_PUBLISHED.TAKEN);

    // * its filter let go: its stop asks no UNSUBSCRIBE of it
    expect(await unsubackedOf(link, adapter.stop())).toEqual([]);
  });

  test('keeps a subscription asked again while its UNSUBSCRIBE awaits its UNSUBACK, which its stop then lets go (spec 15.27)', async () => {
    const adapter = adapterOf(script);
    const link = await linkUp({ adapter, script });
    const subscribing = adapter.subscribe(NAME, { group: 'interop' });

    await subackOf(link, 1);
    await subscribing;

    // * let go, then asked again before that UNSUBACK came
    const leaving = adapter.unsubscribe(NAME);
    const unsubscribe = await link.next('unsubscribe');
    const again = adapter.subscribe(NAME, { group: 'interop' });
    const subscribe = await link.next('subscribe');

    link.send({
      cmd: 'unsuback',
      granted: [0],
      messageId: unsubscribe.messageId ?? 0,
      properties: {},
    });
    link.send({ cmd: 'suback', granted: [1], messageId: subscribe.messageId ?? 0, properties: {} });
    await leaving;
    await again;
    expect(await unsubackedOf(link, adapter.stop())).toEqual(['$share/interop/bead/s/interop']);
  });

  test("sends no UNSUBSCRIBE at its stop ahead of a publication that waits on its broker's Receive Maximum (spec 15.26, 15.28)", async () => {
    const adapter = adapterOf(script);
    const link = await linkUp({ adapter, script }, { properties: { receiveMaximum: 2 } });
    const subscribing = adapter.subscribe(INBOX);

    await subackOf(link, 1);
    await subscribing;

    const sent = (): IPublishPacket[] => {
      return link.packets.filter(({ cmd }) => {
        return cmd === 'publish';
      }) as IPublishPacket[];
    };
    // * a peer's CLOSE each, as a participant's stop hands them on
    const publishing = [1, 2, 3, 4].map((index) => {
      return adapter.publish({ payload: Uint8Array.of(index), topic: ['bead', 'i', 'bob'] });
    });

    await until(() => {
      return sent().length === 2;
    });

    const stopping = adapter.stop();

    for (const index of [0, 1, 2, 3]) {
      await until(() => {
        return sent().length === Math.min(index + 2, 4);
      });
      await sleep(20);
      expect(
        link.packets.filter(({ cmd }) => {
          return cmd === 'unsubscribe';
        }),
        'none while one waits'
      ).toEqual([]);
      link.send({ cmd: 'puback', messageId: sent()[index]?.messageId ?? 0, reasonCode: 0 });
    }

    expect(await unsubackedOf(link, stopping)).toEqual(['bead/i/ada']);
    expect(await Promise.all(publishing)).toEqual([
      BROKER_PUBLISHED.TAKEN,
      BROKER_PUBLISHED.TAKEN,
      BROKER_PUBLISHED.TAKEN,
      BROKER_PUBLISHED.TAKEN,
    ]);
    await link.next('disconnect');
    expect(
      link.packets.map(({ cmd }) => {
        return cmd;
      })
    ).toEqual([
      'connect',
      'subscribe',
      'publish',
      'publish',
      'publish',
      'publish',
      'unsubscribe',
      'disconnect',
    ]);
  });

  test('reads a PUBACK of 0x00, or of none, as taken, 0x10 as no subscriber, and 0x80 or more as refused (spec 15.28)', async () => {
    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);
    const link = await linkUp({ adapter, script });
    // * each PUBACK as its bytes, its Remaining Length 2 where it carries no code
    const answered = async (code: number | undefined) => {
      const publishing = adapter.publish({ payload: Uint8Array.of(1), topic: NAME });
      const identifier = (await link.next('publish')).messageId ?? 0;

      link.write(
        Uint8Array.from(
          code === undefined
            ? [0x40, 0x02, identifier >> 8, identifier & 0xff]
            : pubackBytes(identifier, code)
        )
      );

      return publishing;
    };

    expect(await answered(undefined)).toBe(BROKER_PUBLISHED.TAKEN);
    expect(await answered(0x00)).toBe(BROKER_PUBLISHED.TAKEN);
    expect(await answered(0x10)).toBe(BROKER_PUBLISHED.NO_SUBSCRIBER);

    // * each refusal its table names, and 0x95, which it does not
    for (const code of [0x80, 0x83, 0x87, 0x90, 0x91, 0x97, 0x99, 0x95]) {
      const refused = `0x${code.toString(16).padStart(2, '0').toUpperCase()}`;

      await expect(answered(code), refused).rejects.toThrow(refused);
    }

    expect(adapter.isLinked).toBe(true);
    expect(downs).toEqual([]);
    expect(adapter.capabilities.noSubscriber).toBe(true);
    await adapter.stop();
  });

  test("refuses a publication past its CONNACK's Maximum Packet Size before it goes (spec 15.28)", async () => {
    const adapter = adapterOf(script);
    const link = await linkUp({ adapter, script }, { properties: { maximumPacketSize: 1_024 } });
    const room = adapter.maximumPayloadBytes(INBOX);

    // its bound counts a life, whatever the publication
    expect(room).toBe(largestPayload('bead/i/ada', 1_024));

    const fits = adapter.publish({
      expiresAfter: 1_000,
      payload: new Uint8Array(room),
      topic: INBOX,
    });
    const publish = await link.next('publish');

    link.send({ cmd: 'puback', messageId: publish.messageId ?? 0, reasonCode: 0 });
    expect(await fits).toBe(BROKER_PUBLISHED.TAKEN);
    await expect(
      adapter.publish({ expiresAfter: 1_000, payload: new Uint8Array(room + 1), topic: INBOX })
    ).rejects.toThrow("past its broker's Maximum Packet Size, 1024 bytes");
    await sleep(50);
    expect(
      link.packets.filter(({ cmd }) => {
        return cmd === 'publish';
      })
    ).toHaveLength(1);
    await adapter.stop();
  });

  // spec 15.16, 15.24
  test('refuses as it is asked a PUBLISH or a SUBSCRIBE to a topic that is not of tokens, and sends neither', async () => {
    const adapter = adapterOf(script);

    // * refused first, its link not up: no word of its topic
    await expect(
      adapter.publish({ payload: Uint8Array.of(0), topic: ['bead', 'i', 'a/b'] })
    ).rejects.toThrow(new GenericError('a publication to a topic that is not of tokens'));

    const link = await linkUp({ adapter, script });

    // * each refused at once: the next packet its broker reads is the PUBLISH after them
    for (const topic of [
      ['bead', 'i', 'a/b'],
      ['bead', 'i', '+'],
      ['bead', 'i', ''],
    ]) {
      await expect(adapter.publish({ payload: Uint8Array.of(1), topic })).rejects.toThrow(
        'a publication to a topic that is not of tokens'
      );
    }

    const publishing = adapter.publish({ payload: Uint8Array.of(2), topic: INBOX });
    const publish = (await link.next()) as IPublishPacket;

    expect([publish.cmd, publish.topic]).toEqual(['publish', 'bead/i/ada']);
    link.send({ cmd: 'puback', messageId: publish.messageId ?? 0, reasonCode: 0 });
    expect(await publishing).toBe(BROKER_PUBLISHED.TAKEN);

    // and the next packet its broker reads is the SUBSCRIBE after the refused, a group's among them
    await expect(adapter.subscribe(['bead', 'i', '#'])).rejects.toThrow(
      new GenericError('a subscription to a topic that is not of tokens')
    );
    await expect(adapter.subscribe(['bead', 's', 'a.b'], { group: 'interop' })).rejects.toThrow(
      'a subscription to a topic that is not of tokens'
    );

    const subscribing = adapter.subscribe(INBOX);
    const subscribe = (await link.next()) as ISubscribePacket;

    expect([subscribe.cmd, subscribe.subscriptions[0]?.topic]).toEqual(['subscribe', 'bead/i/ada']);
    link.send({ cmd: 'suback', granted: [1], messageId: subscribe.messageId ?? 0, properties: {} });
    await subscribing;
    expect(await unsubackedOf(link, adapter.stop())).toEqual(['bead/i/ada']);
  });

  test("writes 1 byte for a CONNACK's Maximum Packet Size of 1", async () => {
    const adapter = adapterOf(script);

    await linkUp({ adapter, script }, { properties: { maximumPacketSize: 1 } });
    await expect(adapter.publish({ payload: new Uint8Array(), topic: INBOX })).rejects.toThrow(
      /, past its broker's Maximum Packet Size, 1 byte$/u
    );
    await adapter.stop();
  });

  test("reports no payload room where its CONNACK's Maximum Packet Size cannot hold a PUBLISH to the topic, and refuses even an empty publication (spec 15.28)", async () => {
    const adapter = adapterOf(script);
    const link = await linkUp({ adapter, script }, { properties: { maximumPacketSize: 16 } });

    expect(adapter.maximumPayloadBytes(INBOX)).toBe(0);
    await expect(adapter.publish({ payload: new Uint8Array(), topic: INBOX })).rejects.toThrow(
      "past its broker's Maximum Packet Size, 16 bytes"
    );
    expect(adapter.isLinked).toBe(true);
    await sleep(50);
    expect(
      link.packets.filter(({ cmd }) => {
        return cmd === 'publish';
      })
    ).toHaveLength(0);
    await adapter.stop();
  });

  test("tells its link up once its CONNACK came, and bounds what it publishes by that CONNACK's Maximum Packet Size, the last link's while it is down (spec 15.30)", async () => {
    const adapter = adapterOf(script);
    const read = (): [boolean, number] => {
      return [adapter.isLinked, adapter.maximumPayloadBytes(INBOX)];
    };
    const boundOf = (packetSize: number): number | undefined => {
      return largestPayload('bead/i/ada', packetSize);
    };

    // * before any link, what MQTT 5 writes at most
    expect(read()).toEqual([false, boundOf(LARGEST_PACKET_SIZE)]);

    const first = await linkUp({ adapter, script }, { properties: { maximumPacketSize: 1_024 } });

    expect(read()).toEqual([true, boundOf(1_024)]);
    first.cut();
    await until(() => {
      return !adapter.isLinked;
    });

    // the last link's while it is down, and while the next one starts
    expect(read()).toEqual([false, boundOf(1_024)]);

    const starting = adapter.start();
    const second = await script.link();

    expect(read()).toEqual([false, boundOf(1_024)]);
    second.send({ cmd: 'connack', properties: {}, reasonCode: 0, sessionPresent: false });
    await starting;
    expect(read()).toEqual([true, boundOf(LARGEST_PACKET_SIZE)]);
    await adapter.stop();
    expect(read()).toEqual([false, boundOf(LARGEST_PACKET_SIZE)]);
  });

  test('acknowledges its MQTT messages in the order they came', async () => {
    const adapter = adapterOf(script);
    const { messages } = heardOf(adapter);
    const link = await linkUp({ adapter, script });
    const identifiers = [9, 10, 11];

    for (const messageId of identifiers) {
      link.send(publishOf({ messageId, payload: Uint8Array.of(messageId), topic: 'bead/i/ada' }));
    }

    for (const [index, messageId] of identifiers.entries()) {
      await until(() => {
        return messages.length > index;
      });
      expect(messages[index]?.payload[0]).toBe(messageId);
      messages[index]?.settle();
      expect(await link.next('puback')).toMatchObject({ messageId });
    }

    expect(adapter.unsettled).toBe(0);
    await adapter.stop();
  });

  // docs/support.md, Differences, "The order of an MQTT 5 link's PUBACKs"
  test('hands on nobody the messages behind one left unsettled, and acknowledges none of them at its stop (spec 15.26)', async () => {
    const adapter = adapterOf(script, { connectTimeout: 1_000 });
    const { messages } = heardOf(adapter);
    const link = await linkUp({ adapter, script });

    link.write(Buffer.concat([9, 10, 11].map(inboxBytes)));
    await until(() => {
      return messages.length > 0;
    });

    // * its first bound passes, no message more handed on meanwhile
    await adapter.stop();
    expect(messages).toHaveLength(1);
    expect(cmdsOf(link)).toEqual(['connect', 'disconnect']);
  });

  test('hands each message on before its PUBACK, which goes once it is settled, and once (spec 15.29)', async () => {
    const adapter = adapterOf(script);
    const { messages } = heardOf(adapter);
    const link = await linkUp({ adapter, script });

    link.send(publishOf({ messageId: 7, payload: Uint8Array.of(9), topic: 'bead/i/ada' }));
    await until(() => {
      return messages.length > 0;
    });
    expect(
      messages.map(({ payload, topic }) => {
        return { payload: [...payload], topic };
      })
    ).toEqual([{ payload: [9], topic: ['bead', 'i', 'ada'] }]);
    expect(adapter.unsettled).toBe(1);
    await sleep(50);
    expect(
      link.packets.filter(({ cmd }) => {
        return cmd === 'puback';
      })
    ).toEqual([]);

    messages[0]?.settle();
    messages[0]?.settle();

    const puback = await link.next('puback');

    expect(puback).toMatchObject({ messageId: 7 });
    expect((puback as { reasonCode?: number }).reasonCode ?? 0).toBe(0);
    expect(adapter.unsettled).toBe(0);
    await sleep(50);
    expect(
      link.packets.filter(({ cmd }) => {
        return cmd === 'puback';
      })
    ).toHaveLength(1);
    expect(messages).toHaveLength(1);

    // * one of QoS 0, which no PUBACK answers, handed on with nothing to acknowledge
    link.send(publishOf({ payload: Uint8Array.of(8), qos: 0, topic: 'bead/i/ada' }));
    await until(() => {
      return messages.length > 1;
    });
    messages[1]?.settle();
    expect([[...(messages[1]?.payload ?? [])], adapter.unsettled]).toEqual([[8], 0]);
    await adapter.stop();
  });

  test('drops a message whose RETAIN is 1, acknowledging it (spec 15.29)', async () => {
    const adapter = adapterOf(script);
    const participant = createBrokerParticipant({ adapter, heartbeat: Infinity });
    const errors: Error[] = [];

    participant.on('error', (error) => {
      errors.push(error);
    });

    const starting = participant.start();
    const link = await script.link();

    link.send({ cmd: 'connack', properties: {}, reasonCode: 0, sessionPresent: false });
    await subackOf(link, 1);
    await starting;
    link.send(
      publishOf({ messageId: 3, payload: Uint8Array.of(0xff), retain: true, topic: 'bead/i/ada' })
    );

    const puback = await link.next('puback');

    expect(puback).toMatchObject({ messageId: 3 });
    expect((puback as { reasonCode?: number }).reasonCode ?? 0).toBe(0);
    expect(adapter.unsettled).toBe(0);
    expect(errors).toEqual([]);
    expect(await unsubackedOf(link, participant.stop())).toEqual(['bead/i/ada']);
  });

  test('closes its link, no DISCONNECT, on a packet past its own Maximum Packet Size, read at its length (spec 15.29)', async () => {
    const adapter = adapterOf(script, { maximumPacketSize: 1_100 });
    const { downs, messages } = heardOf(adapter);
    const isClosedIn = async (link: IScriptedLink): Promise<void> => {
      expect(await closedWithin(link)).toBe(true);
      expect(
        link.packets.filter(({ cmd }) => {
          return cmd === 'disconnect' || cmd === 'puback';
        })
      ).toEqual([]);
    };

    // (a) a PUBLISH of 1,118 bytes in all, whole, after its CONNACK
    const whole = await linkUp({ adapter, script });

    whole.send(publishOf({ messageId: 1, payload: new Uint8Array(1_100), topic: 'bead/i/ada' }));
    await isClosedIn(whole);
    await until(() => {
      return downs.length > 0;
    });
    expect(downs).toEqual([{ isTakenOver: false }]);

    // * (b) a fixed header alone announcing 16,777,221 bytes: judged at its length, no body awaited
    const announced = await linkUp({ adapter, script });

    announced.write(Uint8Array.of(0x32, 0x80, 0x80, 0x80, 0x08));
    await isClosedIn(announced);
    await until(() => {
      return downs.length > 1;
    });
    expect(downs).toEqual([{ isTakenOver: false }, { isTakenOver: false }]);

    // (c) its CONNACK's fixed header alone announcing as much: its start fails, no down told
    const starting = failureOf(adapter.start());
    const early = await script.link();

    early.write(Uint8Array.of(0x20, 0x80, 0x80, 0x80, 0x08));
    expect(await starting).toMatchObject({
      message: expect.stringContaining('past its Maximum Packet Size'),
    });
    await isClosedIn(early);
    await sleep(50);
    expect(downs).toEqual([{ isTakenOver: false }, { isTakenOver: false }]);
    expect(messages).toEqual([]);
    expect(adapter.isLinked).toBe(false);
  });

  test('writes 1 byte for its own Maximum Packet Size of 1', async () => {
    const adapter = adapterOf(script, { maximumPacketSize: 1 });
    const starting = failureOf(adapter.start());
    const link = await script.link();

    // a CONNACK of 5 bytes, past it
    link.write(Uint8Array.of(0x20, 0x03, 0x00, 0x00, 0x00));
    expect(await starting).toMatchObject({
      message: expect.stringMatching(/, past its Maximum Packet Size, 1 byte$/u),
    });
    expect(await closedWithin(link)).toBe(true);
  });

  test('loses its link, no DISCONNECT, on a packet its client cannot read (spec 15.29)', async () => {
    const adapter = adapterOf(script);
    const { downs, messages } = heardOf(adapter);
    // * a PUBLISH to its inbox carrying a property MQTT 5 does not define, 0x7F, and a Remaining
    // Length still continuing at its fourth byte (MQTT 5.0 §2.2.2.2, §1.5.5)
    const unreadable = [0x30, 0x0f, 0x00, 0x0a, ...Buffer.from('bead/i/ada'), 0x02, 0x7f, 0x00];
    const isLostIn = async (link: IScriptedLink, count: number): Promise<void> => {
      expect(await closedWithin(link)).toBe(true);
      await until(() => {
        return downs.length >= count;
      });
      expect(downs).toEqual(
        Array.from({ length: count }, () => {
          return { isTakenOver: false };
        })
      );
      expect(adapter.isLinked).toBe(false);
      expect(cmdsOf(link)).toEqual(['connect']);
    };

    for (const [index, bytes] of [unreadable, [0x30, 0xff, 0xff, 0xff, 0xff, 0x01]].entries()) {
      const link = await linkUp({ adapter, script });

      link.write(Uint8Array.from(bytes));
      await isLostIn(link, index + 1);
    }

    // ! MQTT.js's parser tells its refusal ahead of the CONNACK before it in one read, which
    // MQTT.js handles after: its start succeeds, and its link is lost once
    await withClients(async (clients) => {
      const starting = failureOf(adapter.start());
      const link = await script.link();
      const bytes = [...CONNACK_BYTES, ...unreadable];

      expect(clients[0]).toBeDefined();

      const pushed = oneReadOf(clients[0]!, bytes);

      link.write(Uint8Array.from(bytes));
      expect(await starting).toBeUndefined();
      await isLostIn(link, 3);
      expect(pushed.reads).toBe(1);
    });

    // * that property in an UNSUBACK of 0x00: what awaits it fails with that loss, never let go
    const link = await linkUp({ adapter, script });
    const leaving = failureOf(adapter.unsubscribe(NAME));
    const { messageId } = await link.next('unsubscribe');

    link.write(
      Uint8Array.from(
        ackBytes(11, { codes: [0x00], identifier: messageId ?? 0, properties: [0x7f, 0x00] })
      )
    );
    expect(await leaving).toMatchObject({
      message: `the link of ${ID} went down: its broker sent a malformed packet: an UNSUBACK's properties`,
    });
    expect(await closedWithin(link)).toBe(true);
    expect(downs).toHaveLength(4);
    expect(messages).toEqual([]);
    await adapter.stop();
  });

  test('loses its link, no DISCONNECT, on an acknowledgement of a Reason Code under 0x80 its table does not name or of a count of codes other than one, awaited or not, its start failed before its CONNACK (spec 15.26, 15.27, 15.28, 15.29)', async () => {
    test.setTimeout(60_000);

    const adapter = adapterOf(script);
    const { downs, messages } = heardOf(adapter);
    const lost = `the link of ${ID} went down: its broker sent`;
    // * its request asked, then the acknowledgement `bytesOf` writes for its identifier, the PUBLISH
    // to its inbox behind it in one write
    const awaitedCases: {
      ask: () => Promise<unknown>;
      bytesOf: (identifier: number) => number[];
      cmd: Packet['cmd'];
      packet: string;
      malformedProperties?: true;
    }[] = [
      {
        ask: () => {
          return adapter.unsubscribe(['bead', 'd', 'bob']);
        },
        bytesOf: (identifier) => {
          return ackBytes(11, { codes: [0x01], identifier });
        },
        cmd: 'unsubscribe',
        packet: 'UNSUBACK',
      },
      {
        ask: () => {
          return adapter.subscribe(['bead', 'd', 'bob']);
        },
        bytesOf: (identifier) => {
          return ackBytes(9, { codes: [0x03], identifier });
        },
        cmd: 'subscribe',
        packet: 'SUBACK',
      },
      {
        ask: () => {
          return adapter.publish({ payload: Uint8Array.of(1), topic: NAME });
        },
        bytesOf: (identifier) => {
          return pubackBytes(identifier, 0x01);
        },
        cmd: 'publish',
        packet: 'PUBACK',
      },
      ...[[0x01, 0x01], [0x01, 0x87], []].map((codes) => {
        return {
          ask: () => {
            return adapter.subscribe(['bead', 'd', 'bob']);
          },
          bytesOf: (identifier: number) => {
            return ackBytes(9, { codes, identifier });
          },
          cmd: 'subscribe' as const,
          packet: 'SUBACK',
        };
      }),
      ...[[0x00, 0x11], []].map((codes) => {
        return {
          ask: () => {
            return adapter.unsubscribe(['bead', 'd', 'bob']);
          },
          bytesOf: (identifier: number) => {
            return ackBytes(11, { codes, identifier });
          },
          cmd: 'unsubscribe' as const,
          packet: 'UNSUBACK',
        };
      }),
      // * a property MQTT 5 does not define and a code its table does not name: the property trips first
      {
        ask: () => {
          return adapter.subscribe(['bead', 'd', 'bob']);
        },
        bytesOf: (identifier) => {
          return ackBytes(9, { codes: [0x03], identifier, properties: [0x7f, 0x00] });
        },
        cmd: 'subscribe',
        malformedProperties: true,
        packet: 'SUBACK',
      },
    ];
    const isLostIn = async (link: IScriptedLink, count: number): Promise<void> => {
      expect(await closedWithin(link)).toBe(true);
      await until(() => {
        return downs.length >= count;
      });
      expect(downs).toHaveLength(count);
      expect(downs.at(-1)).toEqual({ isTakenOver: false });
      expect(adapter.isLinked).toBe(false);
      expect(cmdsOf(link)).not.toContain('disconnect');
    };

    for (const [
      index,
      { ask, bytesOf, cmd, malformedProperties, packet },
    ] of awaitedCases.entries()) {
      const link = await linkUp({ adapter, script });
      const failing = failureOf(ask());
      const request = await link.next(cmd);

      link.write(Uint8Array.from([...bytesOf(request.messageId ?? 0), ...INBOX_PUBLISH]));
      // * failed with the loss, never refused nor taken
      const reason = malformedProperties
        ? `a malformed packet: a ${packet}'s properties`
        : `an? ${packet} of `;
      expect(await failing, `${String(index)}: ${packet}`).toMatchObject({
        message: expect.stringMatching(new RegExp(`^${lost} ${reason}`, 'u')),
      });
      await isLostIn(link, index + 1);
    }

    // * no request awaiting it
    const unawaited = [
      ackBytes(11, { codes: [0x01], identifier: UNUSED }),
      pubackBytes(UNUSED, 0x01),
      ackBytes(9, { codes: [0x01, 0x01], identifier: UNUSED }),
      ackBytes(11, { codes: [], identifier: UNUSED }),
    ];

    for (const [index, bytes] of unawaited.entries()) {
      const link = await linkUp({ adapter, script });

      link.write(Uint8Array.from([...bytes, ...INBOX_PUBLISH]));
      await isLostIn(link, awaitedCases.length + index + 1);
    }

    // * before its CONNACK, in the same write: another packet first, its code unread, no down
    const starting = failureOf(adapter.start());
    const early = await script.link();

    early.write(
      Uint8Array.from([...ackBytes(11, { codes: [0x01], identifier: UNUSED }), ...CONNACK_BYTES])
    );
    expect(await starting).toMatchObject({
      message: `the link of ${ID} ended before its CONNACK: its broker sent another packet first`,
    });
    expect(await closedWithin(early)).toBe(true);
    await sleep(50);
    expect(downs).toHaveLength(awaitedCases.length + unawaited.length);
    expect(cmdsOf(early)).toEqual(['connect']);
    expect(adapter.isLinked).toBe(false);
    expect(messages).toEqual([]);
  });

  test('loses its link, no DISCONNECT, on a packet too short for its Packet Identifier or of a Packet Identifier of 0 (spec 15.29)', async () => {
    const kept: string[] = [];

    for (const { bytes, name } of VECTORS.mqttMalformed) {
      const adapter = adapterOf(script);
      const { downs, messages } = heardOf(adapter);
      const link = await linkUp({ adapter, script });

      // * a PUBLISH to its inbox behind it in one write, never handed on
      link.write(Uint8Array.from([...fromHexadecimal(bytes), ...INBOX_PUBLISH]));
      await until(() => {
        return downs.length > 0 || messages.length > 0;
      });

      if (downs.length !== 1 || messages.length > 0 || adapter.isLinked) {
        kept.push(name);
      }

      expect(cmdsOf(link)).not.toContain('disconnect');
      await adapter.stop();
    }

    expect(kept, 'the packets that left it a link').toEqual([]);
  });

  test('ends its stop at once without DISCONNECT on an unreadable packet and tells its loss while an acknowledgement is pending (spec 15.26, 15.29)', async () => {
    test.setTimeout(60_000);

    const adapter = adapterOf(script, { connectTimeout: 5_000 });
    const { downs } = heardOf(adapter);
    const lost = `the link of ${ID} went down: its broker sent`;
    // a PUBLISH to its inbox carrying a property MQTT 5 does not define, 0x7F
    const unreadable = [0x30, 0x0f, 0x00, 0x0a, ...Buffer.from('bead/i/ada'), 0x02, 0x7f, 0x00];
    const subscribed = async (link: IScriptedLink, topics: readonly (readonly string[])[]) => {
      for (const topic of topics) {
        const subscribing = adapter.subscribe(topic);

        await subackOf(link, 1);
        await subscribing;
      }
    };
    // * a packet read during stop ends the link without DISCONNECT
    const endsAtOnce = async (
      link: IScriptedLink,
      {
        bytes,
        stopping,
        tellsLoss,
      }: { bytes: number[]; stopping: Promise<void>; tellsLoss?: boolean }
    ): Promise<void> => {
      const writtenAt = Date.now();
      const before = downs.length;

      link.write(Uint8Array.from(bytes));
      await stopping;
      expect(Date.now() - writtenAt, 'its stop settled at once').toBeLessThan(2_500);
      expect(await closedWithin(link)).toBe(true);
      expect(cmdsOf(link)).not.toContain('disconnect');
      expect(downs.slice(before)).toEqual(tellsLoss === true ? [{ isTakenOver: false }] : []);
      expect(adapter.isLinked).toBe(false);
    };

    // (a) in its let-go, a PUBLISH it cannot read
    {
      const link = await linkUp({ adapter, script });

      await subscribed(link, [INBOX]);

      const stopping = adapter.stop();

      await link.next('unsubscribe');
      await endsAtOnce(link, { bytes: unreadable, stopping });
    }

    // (b) in its let-go, an UNSUBACK of 0x01 while another's is withheld, and (c) one of no code
    for (const codes of [[0x01], []]) {
      const link = await linkUp({ adapter, script });

      await subscribed(link, [INBOX, ['bead', 'd', 'bob']]);

      const stopping = adapter.stop();
      const first = await link.next('unsubscribe');

      await link.next('unsubscribe');
      await endsAtOnce(link, {
        bytes: ackBytes(11, { codes, identifier: first.messageId ?? 0 }),
        stopping,
      });
    }

    // (d) in its drain, a PUBACK of 0x01 to its publication, which fails with the loss
    {
      const link = await linkUp({ adapter, script });
      const publishing = failureOf(adapter.publish({ payload: Uint8Array.of(1), topic: NAME }));
      const publish = await link.next('publish');
      const stopping = adapter.stop();

      await sleep(50);
      await endsAtOnce(link, {
        bytes: pubackBytes(publish.messageId ?? 0, 0x01),
        stopping,
        tellsLoss: true,
      });
      expect(await publishing).toMatchObject({
        message: expect.stringContaining(`${lost} a PUBACK of 0x01`),
      });
    }

    // (e) a SUBACK of two codes to a SUBSCRIBE under way at its stop
    {
      const link = await linkUp({ adapter, script });
      const subscribing = failureOf(adapter.subscribe(INBOX));
      const subscribe = await link.next('subscribe');
      const stopping = adapter.stop();

      await link.next('unsubscribe');
      await endsAtOnce(link, {
        bytes: ackBytes(9, { codes: [0x01, 0x01], identifier: subscribe.messageId ?? 0 }),
        stopping,
        tellsLoss: true,
      });
      expect(await subscribing).toMatchObject({ message: expect.stringContaining(lost) });
    }
  });

  test('reads an acknowledgement of 0x80 or more its table does not name as a refusal, awaited or not, naming its code, its link kept (spec 15.27, 15.28)', async () => {
    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);
    const link = await linkUp({ adapter, script });

    // * a PUBACK of 0x95, as Mosquitto 2.1.4 sends one past its message_size_limit: refused, the
    // next publication taken
    const refused = adapter.publish({ payload: Uint8Array.of(1), topic: NAME });
    const publish = await link.next('publish');

    link.write(Uint8Array.from(pubackBytes(publish.messageId ?? 0, 0x95)));
    await expect(refused).rejects.toThrow('0x95');

    const taken = adapter.publish({ payload: Uint8Array.of(2), topic: NAME });
    const next = await link.next('publish');

    link.send({ cmd: 'puback', messageId: next.messageId ?? 0, reasonCode: 0 });
    expect(await taken).toBe(BROKER_PUBLISHED.TAKEN);

    // a SUBACK of 0x95: refused, its filter forgotten, since 0x80 or more installs none
    const subscribing = adapter.subscribe(['bead', 'd', 'bob']);
    const subscribe = await link.next('subscribe');

    link.write(
      Uint8Array.from(ackBytes(9, { codes: [0x95], identifier: subscribe.messageId ?? 0 }))
    );
    await expect(subscribing).rejects.toThrow('0x95');

    // an UNSUBACK of 0x95: refused, its filter kept for its stop
    const held = adapter.subscribe(['bead', 'd', 'eve']);

    await subackOf(link, 1);
    await held;

    const leaving = adapter.unsubscribe(['bead', 'd', 'eve']);
    const unsubscribe = await link.next('unsubscribe');

    link.write(
      Uint8Array.from(ackBytes(11, { codes: [0x95], identifier: unsubscribe.messageId ?? 0 }))
    );
    await expect(leaving).rejects.toThrow('0x95');

    // * an UNSUBACK of 0xFF no request awaits: ignored
    link.write(Uint8Array.from(ackBytes(11, { codes: [0xff], identifier: UNUSED })));
    await sleep(100);
    expect(downs).toEqual([]);
    expect(adapter.isLinked).toBe(true);
    expect(cmdsOf(link)).not.toContain('disconnect');
    expect(await unsubackedOf(link, adapter.stop())).toEqual(['bead/d/eve']);
  });

  test('hands on what came before a packet its client cannot read in one read, in its order, then loses its link (spec 15.29)', async () => {
    const adapter = adapterOf(script);
    const { downs, messages } = heardOf(adapter);
    const settling = { isAsked: true };
    // * past the 16 KiB at which a stream's pipe pauses
    const large = Buffer.from(
      generate(publishOf({ messageId: 12, payload: new Uint8Array(40_000), topic: 'bead/i/ada' }), {
        protocolVersion: 5,
      })
    );
    const guarded = [
      ackBytes(11, { codes: [0x01], identifier: UNUSED }),
      [0x36],
      [0x32, 0xff, 0xff, 0xff, 0x7f],
    ];
    const cases = [
      // its guard's: an acknowledgement, a first byte, a length past its bound
      ...guarded.map((tail) => {
        return { isSettled: true, tail };
      }),
      ...guarded.map((tail) => {
        return { isSettled: false, tail };
      }),
      // its parser's: a property MQTT 5 does not name, read once what came before it is settled
      // (docs/support.md, "What ends an MQTT 5 stop's waits")
      {
        isSettled: true,
        tail: [0x30, 0x0f, 0x00, 0x0a, ...Buffer.from('bead/i/ada'), 0x02, 0x7f, 0x00],
      },
    ];

    adapter.on('message', ({ settle }) => {
      if (settling.isAsked) {
        settle();
      }
    });

    for (const [index, { isSettled, tail }] of cases.entries()) {
      const link = await linkUp({ adapter, script });
      const publishing = adapter.publish({ payload: Uint8Array.of(1), topic: NAME });
      const identifier = (await link.next('publish')).messageId ?? 0;

      settling.isAsked = isSettled;
      messages.length = 0;
      link.write(
        Uint8Array.from([
          ...inboxBytes(9),
          ...large,
          ...pubackBytes(identifier, 0x00),
          ...inboxBytes(10),
          ...tail,
          ...inboxBytes(11),
        ])
      );
      expect(await publishing).toBe(BROKER_PUBLISHED.TAKEN);
      expect(await closedWithin(link)).toBe(true);
      await until(() => {
        return downs.length > index;
      });
      // ! nothing of its link handed on once its down was told
      await sleep(30);
      expect(
        messages.map(({ payload }) => {
          return payload.length === 2 ? payload[1] : payload.length;
        })
      ).toEqual([9, 40_000, 10]);
      expect(downs).toHaveLength(index + 1);
      // * a message settled as it is handed on acknowledged before that end, one let go never
      expect(
        cmdsOf(link).filter((cmd) => {
          return cmd === 'puback';
        })
      ).toHaveLength(isSettled ? 3 : 0);
      expect(cmdsOf(link)).not.toContain('disconnect');
    }
  });

  test('reads on behind an acknowledgement its broker does not read', async () => {
    const adapter = adapterOf(script, { delivery: BROKER_DELIVERIES.AT_MOST_ONCE });
    const { downs, messages } = heardOf(adapter);
    const link = await linkUp({ adapter, script });

    link.pause();

    const { unwritten } = await stallOf(adapter);

    // * a message at least once settled as it comes, one of QoS 2 and its release, then its broker's
    // DISCONNECT, each its own read
    adapter.on('message', ({ settle }) => {
      settle();
    });

    for (const bytes of [
      inboxBytes(9),
      [0x34, 0x0f, 0x00, 0x0a, ...Buffer.from('bead/i/ada'), 0x00, 0x07, 0x00],
      [0x62, 0x02, 0x00, 0x07],
      TAKEN_OVER_BYTES,
    ]) {
      link.write(Uint8Array.from(bytes));
      await sleep(BOUND_WAIT);
    }

    expect(await isTold(downs)).toBe(true);
    expect(downs).toEqual([{ isTakenOver: true }]);
    expect(messages).toHaveLength(1);
    expect(await unwritten).toBeInstanceOf(GenericError);
    link.resume();
  });

  test('loses its link once on a packet past its Maximum Packet Size beside its CONNACK in one read (spec 15.29)', async () => {
    const adapter = adapterOf(script, { maximumPacketSize: 1_100 });
    const { downs, messages } = heardOf(adapter);
    const connect = MqttClient.prototype.connect;
    const clients: MqttClient[] = [];
    const hooked = mock.method(MqttClient.prototype, 'connect', function (this: MqttClient) {
      clients.push(this);

      return connect.call(this);
    });

    try {
      const starting = failureOf(adapter.start());
      const link = await script.link();

      const client = clients[0];

      expect(client).toBeDefined();

      const stream = client!.stream;
      const push = stream.push.bind(stream);
      const bytes = Buffer.from([0x20, 0x03, 0, 0, 0, 0x32, 0x80, 0x80, 0x80, 0x08]);
      let received = Buffer.alloc(0);
      let reads = 0;

      // * one read at the guard, whatever chunks TCP hands the test's receiving seam
      stream.push = (chunk: Buffer | null): boolean => {
        if (chunk === null) {
          return push(null);
        }

        received = Buffer.concat([received, chunk]);

        if (received.length < bytes.length) {
          return true;
        }

        expect(received).toEqual(bytes);
        reads += 1;

        return push(received);
      };
      link.write(bytes);
      expect(await closedWithin(link)).toBe(true);
      const failure = await starting;

      expect(reads).toBe(1);
      expect(failure).toBeUndefined();
      expect(downs).toEqual([{ isTakenOver: false }]);
      expect(messages).toEqual([]);
      expect(adapter.isLinked).toBe(false);
      expect(
        link.packets.map(({ cmd }) => {
          return cmd;
        })
      ).toEqual(['connect']);
      await adapter.stop();
    } finally {
      hooked.mock.restore();
      await adapter.stop();
    }
  });

  test('loses its link once on a packet past its Maximum Packet Size after its CONNACK before its caller resumes (spec 15.29)', async () => {
    const adapter = adapterOf(script, { maximumPacketSize: 1_100 });
    const { downs, messages } = heardOf(adapter);
    const connect = MqttClient.prototype.connect;
    const clients: MqttClient[] = [];
    const hooked = mock.method(MqttClient.prototype, 'connect', function (this: MqttClient) {
      clients.push(this);

      return connect.call(this);
    });

    try {
      const start = { isSettled: false };
      const starting = failureOf(
        adapter.start().finally(() => {
          start.isSettled = true;
        })
      );
      const link = await script.link();

      const client = clients[0];

      expect(client).toBeDefined();

      const held = client!;
      const stream = held.stream;
      const push = stream.push.bind(stream);
      // * a CONNACK of 0x00 whose Maximum Packet Size (0x27) is 1,024 bytes, then the header
      const bytes = Buffer.from([
        0x20, 0x08, 0, 0, 0x05, 0x27, 0, 0, 0x04, 0, 0x32, 0x80, 0x80, 0x80, 0x08,
      ]);
      let received = Buffer.alloc(0);
      let isBetween = false;

      // * the broker's header waits at the receiving seam for MQTT.js's accepted CONNACK;
      // its connect listeners run before the adapter's start settles, its link up already
      held.once('connect', () => {
        expect(held.connected).toBe(true);
        expect(start.isSettled).toBe(false);
        expect(adapter.isLinked).toBe(true);
        isBetween = true;
        push(received.subarray(10));
      });
      stream.push = (chunk: Buffer | null): boolean => {
        if (chunk === null) {
          return push(null);
        }

        received = Buffer.concat([received, chunk]);

        if (received.length < bytes.length) {
          return true;
        }

        expect(received).toEqual(bytes);

        return push(received.subarray(0, 10));
      };
      link.write(bytes);
      expect(await closedWithin(link)).toBe(true);
      const failure = await starting;

      expect(isBetween).toBe(true);
      expect(failure).toBeUndefined();
      expect(downs).toEqual([{ isTakenOver: false }]);
      expect(messages).toEqual([]);
      expect(adapter.isLinked).toBe(false);
      expect(adapter.maximumPayloadBytes(INBOX)).toBe(largestPayload('bead/i/ada', 1_024));
      expect(
        link.packets.map(({ cmd }) => {
          return cmd;
        })
      ).toEqual(['connect']);
    } finally {
      hooked.mock.restore();
      await adapter.stop();
    }
  });

  test('loses its link once as its network connection ends after its CONNACK before its caller resumes (spec 15.26)', async () => {
    const adapter = adapterOf(script);
    const { downs, messages } = heardOf(adapter);

    await withClients(async (clients) => {
      try {
        const start = { isSettled: false };
        const starting = failureOf(
          adapter.start().finally(() => {
            start.isSettled = true;
          })
        );
        const link = await script.link();
        const held = clients[0];
        let isBetween = false;

        expect(held).toBeDefined();
        // * its network connection ends as MQTT.js's connect listeners run, its start unsettled
        held!.once('connect', () => {
          expect(start.isSettled).toBe(false);
          isBetween = true;
          held!.stream.destroy();
        });
        link.send({ cmd: 'connack', properties: {}, reasonCode: 0, sessionPresent: false });
        expect(await closedWithin(link)).toBe(true);
        expect(await starting).toBeUndefined();
        await until(() => {
          return downs.length > 0;
        });
        await sleep(50);
        expect(isBetween).toBe(true);
        expect(downs).toEqual([{ isTakenOver: false }]);
        expect(messages).toEqual([]);
        expect(adapter.isLinked).toBe(false);
        expect(cmdsOf(link)).toEqual(['connect']);
      } finally {
        await adapter.stop();
      }
    });
  });

  test('fails its start on a CONNACK that refuses or says Maximum QoS 0 beside a packet past its Maximum Packet Size in one read, naming the CONNACK (spec 15.26, 15.29)', async () => {
    const answers = [
      { connack: [0x20, 0x03, 0x00, 0x86, 0x00], named: 'CONNACK 0x86, Bad User Name or Password' },
      { connack: [0x20, 0x03, 0x00, 0x01, 0x00], named: 'CONNACK 0x01' },
      // * its properties a Maximum QoS (0x24) of 0
      { connack: [0x20, 0x05, 0x00, 0x00, 0x02, 0x24, 0x00], named: 'Maximum QoS 0' },
    ];

    await withClients(async (clients) => {
      for (const [index, { connack, named }] of answers.entries()) {
        const adapter = adapterOf(script, { maximumPacketSize: 1_100 });
        const { downs, messages } = heardOf(adapter);

        try {
          const starting = failureOf(adapter.start());
          const link = await script.link();
          const client = clients[index];
          const bytes = [...connack, ...PAST_BYTES];

          expect(client).toBeDefined();

          const pushed = oneReadOf(client!, bytes);

          link.write(Uint8Array.from(bytes));

          const failure = await starting;

          expect(await closedWithin(link)).toBe(true);
          expect(pushed.reads).toBe(1);
          expect(failure).toBeInstanceOf(GenericError);
          expect((failure as Error).message).toContain(named);
          expect((failure as Error).message).not.toContain('past its Maximum Packet Size');
          await sleep(50);
          expect(downs).toEqual([]);
          expect(messages).toEqual([]);
          expect(adapter.isLinked).toBe(false);
          expect(cmdsOf(link)).toEqual(['connect']);
        } finally {
          await adapter.stop();
        }
      }
    });
  });

  test('fails its start on a CONNACK that refuses, says Session Present 1 or says Maximum QoS 0 beside a PUBREL and a PUBLISH of QoS 1 in one read, handing nothing on and acknowledging nothing (spec 15.26)', async () => {
    const answers = [
      {
        cmds: ['connect'],
        connack: [0x20, 0x03, 0x00, 0x86, 0x00],
        named: 'CONNACK 0x86, Bad User Name or Password',
      },
      // * alone told to its broker
      {
        cmds: ['connect', 'disconnect'],
        connack: SESSION_PRESENT_BYTES,
        named: 'Session Present 1',
      },
      // * its properties a Maximum QoS (0x24) of 0
      {
        cmds: ['connect'],
        connack: [0x20, 0x05, 0x00, 0x00, 0x02, 0x24, 0x00],
        named: 'Maximum QoS 0',
      },
    ];
    // ! the PUBREL first: behind a PUBLISH that stalls its client, a PUBCOMP could not show
    const pubrel = [0x62, 0x02, 0x00, 0x07];
    // * a PUBLISH of QoS 1 to its inbox, packet identifier 7, one byte of payload
    const publish = [0x32, 0x10, 0x00, 0x0a, ...Buffer.from('bead/i/ada'), 0x00, 0x07, 0x00, 0xff];

    await withClients(async (clients) => {
      for (const [index, { cmds, connack, named }] of answers.entries()) {
        const adapter = adapterOf(script);
        const messages: IBrokerMessage[] = [];
        const downs: IBrokerDown[] = [];

        // * each message settled as it is heard, so that one handed on writes its PUBACK
        adapter.on('message', (message) => {
          messages.push(message);
          message.settle();
        });
        adapter.on('down', (down) => {
          downs.push(down);
        });

        try {
          const starting = failureOf(adapter.start());
          const link = await script.link();
          const client = clients[index];
          const bytes = [...connack, ...pubrel, ...publish];

          expect(client).toBeDefined();

          const pushed = oneReadOf(client!, bytes);

          link.write(Uint8Array.from(bytes));

          const failure = await starting;

          expect(await closedWithin(link)).toBe(true);
          expect(pushed.reads).toBe(1);
          expect(failure).toBeInstanceOf(GenericError);
          expect((failure as Error).message).toContain(named);
          await sleep(50);
          expect(messages).toEqual([]);
          expect(downs).toEqual([]);
          expect(adapter.isLinked).toBe(false);
          expect(cmdsOf(link)).toEqual(cmds);
        } finally {
          await adapter.stop();
        }
      }
    });
  });

  test('stops its link with a DISCONNECT of 0x00 after its CONNACK before its caller resumes, its start succeeding and no down told (spec 15.26)', async () => {
    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);

    await withClients(async (clients) => {
      try {
        const start = { isSettled: false };
        const starting = failureOf(
          adapter.start().finally(() => {
            start.isSettled = true;
          })
        );
        const link = await script.link();
        const held = clients[0];
        const stop: { stopping?: Promise<void> } = {};

        expect(held).toBeDefined();
        // * its stop as MQTT.js's connect listeners run, its start unsettled
        held!.once('connect', () => {
          expect(start.isSettled).toBe(false);
          stop.stopping = adapter.stop();
        });
        link.send({ cmd: 'connack', properties: {}, reasonCode: 0, sessionPresent: false });
        expect(await starting).toBeUndefined();
        expect(stop.stopping).toBeDefined();
        await stop.stopping;

        const disconnect = await link.next('disconnect');

        expect((disconnect as { reasonCode?: number }).reasonCode ?? 0).toBe(0);
        expect(await closedWithin(link)).toBe(true);
        await sleep(50);
        expect(downs).toEqual([]);
        expect(adapter.isLinked).toBe(false);
        expect(cmdsOf(link)).toEqual(['connect', 'disconnect']);
      } finally {
        await adapter.stop();
      }
    });
  });

  test("takes a start from its down's listener once its link is lost beside its CONNACK (spec 15.26)", async () => {
    const adapter = adapterOf(script, { maximumPacketSize: 1_100 });
    const { downs } = heardOf(adapter);
    const restart: { failure?: Promise<unknown> } = {};

    // * synchronously, as its down is told
    adapter.on('down', () => {
      restart.failure ??= failureOf(adapter.start());
    });

    await withClients(async (clients) => {
      try {
        const starting = failureOf(adapter.start());
        const link = await script.link();
        const client = clients[0];
        const bytes = [...CONNACK_BYTES, ...PAST_BYTES];

        expect(client).toBeDefined();
        oneReadOf(client!, bytes);
        link.write(Uint8Array.from(bytes));
        expect(await starting).toBeUndefined();
        await until(() => {
          return downs.length > 0;
        });
        expect(downs).toEqual([{ isTakenOver: false }]);
        expect(restart.failure).toBeDefined();

        // * its restart taken, not refused as up already: a second link comes, its CONNECT read
        const second = await script.link();

        expect(second.connect.cmd).toBe('connect');
        await adapter.stop();

        const failure = await restart.failure;

        expect(failure).not.toBeInstanceOf(ProgrammerError);
        expect(String(failure)).not.toContain('up already');
      } finally {
        await adapter.stop();
      }
    });
  });

  test('tells its link taken over, its start succeeding, on a DISCONNECT of 0x8E beside its CONNACK in one read (spec 15.21, 15.26)', async () => {
    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);

    await withClients(async (clients) => {
      try {
        const starting = failureOf(adapter.start());
        const link = await script.link();
        const client = clients[0];
        // * a DISCONNECT of 0x8E, Session taken over, no property
        const bytes = [...CONNACK_BYTES, 0xe0, 0x02, 0x8e, 0x00];

        expect(client).toBeDefined();

        const pushed = oneReadOf(client!, bytes);

        link.write(Uint8Array.from(bytes));
        expect(await starting).toBeUndefined();
        link.end();
        expect(await closedWithin(link)).toBe(true);
        await until(() => {
          return downs.length > 0;
        });
        await sleep(50);
        expect(pushed.reads).toBe(1);
        expect(downs).toEqual([{ isTakenOver: true }]);
        expect(adapter.isLinked).toBe(false);
        expect(cmdsOf(link)).toEqual(['connect']);
      } finally {
        await adapter.stop();
      }
    });
  });

  test('announces as its receive bound the largest payload of a message to its inbox within its Maximum Packet Size, a life counted (spec 15.30)', () => {
    expect(adapterOf(script).receiveBound(['bead', 'i', 'server'])).toBe(16_777_188);
    expect(
      adapterOf(script, { maximumPacketSize: 4_096 }).receiveBound(['bead', 'i', 'peer'])
    ).toBe(4_072);
    // * a topic whose PUBLISH alone passes the bound leaves no payload any room
    expect(
      adapterOf(script, { maximumPacketSize: 4_096 }).receiveBound(['bead', 'i', 'p'.repeat(4_096)])
    ).toBe(0);
    expect(MAXIMUM_PACKET_SIZE).toBe(16_777_216);

    // a bound whose receive bound is under 1,024 is refused as its participant is built, and one
    // past what MQTT 5 writes as the adapter is
    expect(() => {
      return createBrokerParticipant({ adapter: adapterOf(script, { maximumPacketSize: 1_000 }) });
    }).toThrow("a participant's inbox takes a parcel of 1,024 bytes at least");
    expect(() => {
      return adapterOf(script, { maximumPacketSize: 268_435_461 });
    }).toThrow(ProgrammerError);
  });

  test("tells its link lost once, and nothing of a lost link reaches the next: no message, no acknowledgement, no PUBACK's reason, no quota (spec 15.26)", async () => {
    const adapter = adapterOf(script);
    const { downs, messages } = heardOf(adapter);
    const first = await linkUp({ adapter, script }, { properties: { receiveMaximum: 1 } });

    first.send(publishOf({ messageId: 5, payload: Uint8Array.of(1), topic: 'bead/i/ada' }));
    await until(() => {
      return messages.length > 0;
    });

    const pending = adapter.publish({ payload: Uint8Array.of(1), topic: INBOX });
    const waiting = adapter.publish({ payload: Uint8Array.of(2), topic: INBOX });
    // ! the downs told as it failed, read where a participant reads them: its down told first, so
    // that its participant reads the failure as its link's loss, never as a refusal (spec 15.21)
    const toldAsItFailed = pending.then(
      () => {
        return -1;
      },
      () => {
        return downs.length;
      }
    );
    const sent = await first.next('publish');

    first.cut();
    await expect(pending).rejects.toThrow(GenericError);
    expect(await toldAsItFailed).toBe(1);
    await expect(waiting).rejects.toThrow(GenericError);
    await until(() => {
      return downs.length > 0;
    });
    await sleep(50);
    expect(downs).toEqual([{ isTakenOver: false }]);

    // * the next link's quota is its own, and the former's message is acknowledged on none
    const second = await linkUp({ adapter, script }, { properties: { receiveMaximum: 1 } });

    messages[0]?.settle();
    expect(adapter.unsettled).toBe(0);
    // a PUBACK of the former's packet identifier taken as no reason of the next
    second.send({ cmd: 'puback', messageId: sent.messageId ?? 0, reasonCode: 0x10 });
    // ! read before the next publication, whose identifier, the lowest free, is the former's again:
    // a message sent after it on the link is read after it
    second.send(publishOf({ payload: Uint8Array.of(9), qos: 0, topic: 'bead/i/ada' }));
    await until(() => {
      return messages.length > 1;
    });

    const next = adapter.publish({ payload: Uint8Array.of(3), topic: INBOX });
    const publish = await second.next('publish');

    second.send({ cmd: 'puback', messageId: publish.messageId ?? 0, reasonCode: 0 });
    expect(await next).toBe(BROKER_PUBLISHED.TAKEN);
    await sleep(50);
    expect(
      second.packets.filter(({ cmd }) => {
        return cmd === 'puback';
      })
    ).toEqual([]);
    expect(downs).toHaveLength(1);

    // a listener let go hears no loss after
    const later: IBrokerDown[] = [];
    const listener = (down: IBrokerDown): void => {
      later.push(down);
    };

    adapter.on('down', listener);
    adapter.off('down', listener);
    second.cut();
    await until(() => {
      return downs.length > 1;
    });
    expect(later).toEqual([]);
  });

  test('refuses what is asked while its link is down, and leaves no library to reconnect, subscribe again or hold a publication (spec 15.26)', async () => {
    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);

    await expect(adapter.publish({ payload: Uint8Array.of(1), topic: INBOX })).rejects.toThrow(
      'the link of ada is not up'
    );
    await expect(adapter.subscribe(INBOX)).rejects.toThrow('the link of ada is not up');
    await expect(adapter.unsubscribe(INBOX)).rejects.toThrow('the link of ada is not up');

    const link = await linkUp({ adapter, script });
    const subscribing = adapter.subscribe(INBOX);

    // one link at a time: a start of a link up is refused
    await expect(adapter.start()).rejects.toThrow('the link of ada is up already');
    await subackOf(link, 1);
    await subscribing;
    link.cut();
    await until(() => {
      return downs.length > 0;
    });
    await expect(adapter.publish({ payload: Uint8Array.of(1), topic: INBOX })).rejects.toThrow(
      'the link of ada is not up'
    );

    // no link comes of its own, and the next one subscribes nothing nor sends what was refused
    await expect(script.link({ within: 1_500 })).rejects.toThrow('no link came');

    const next = await linkUp({ adapter, script });

    await sleep(100);
    expect(
      next.packets.map(({ cmd }) => {
        return cmd;
      })
    ).toEqual(['connect']);
    await adapter.stop();
  });

  test('gives up a start, a subscription or a publication its signal aborts, a publication that waits on its quota leaving it unsent, and retires its link where what it asked may have gone (spec 15.26)', async () => {
    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);
    const given = new AbortController();
    const starting = adapter.start({ signal: given.signal });

    await script.link();
    given.abort();
    await expect(starting).rejects.toThrow();
    expect(downs).toEqual([]);
    await expect(adapter.start({ signal: AbortSignal.abort() })).rejects.toThrow();

    // * its signal, or its stop, as its CONNACK is read, ahead of the adapter's own judgment: that
    // CONNACK puts no link up, and no down is told
    await withClients(async (clients) => {
      const connack: Packet = {
        cmd: 'connack',
        properties: {},
        reasonCode: 0,
        sessionPresent: false,
      };
      const aborted = new AbortController();
      const abortedStart = failureOf(adapter.start({ signal: aborted.signal }));
      const abortedLink = await script.link();

      clients[0]?.prependListener('packetreceive', () => {
        aborted.abort();
      });
      abortedLink.send(connack);
      expect(await abortedStart).toBeInstanceOf(CancelError);

      const stop: { stopping?: Promise<void> } = {};
      const stoppedStart = failureOf(adapter.start());
      const stoppedLink = await script.link();

      clients[1]?.prependListener('packetreceive', () => {
        stop.stopping ??= adapter.stop();
      });
      stoppedLink.send(connack);
      expect(String(await stoppedStart)).toContain('the link of ada stopped as it started');
      await stop.stopping;

      // * a start that fails sends nothing: no DISCONNECT (spec 15.26)
      for (const link of [abortedLink, stoppedLink]) {
        expect(await closedWithin(link)).toBe(true);
        expect(cmdsOf(link)).toEqual(['connect']);
      }
    });
    expect([downs, adapter.isLinked]).toEqual([[], false]);

    // a stop before its CONNACK ends the start, and one as it asks its password, too
    const stoppedEarly = adapter.start();

    await script.link();
    await adapter.stop();
    await expect(stoppedEarly).rejects.toThrow('before its CONNACK');

    const asking = Promise.withResolvers<string>();
    const asked = adapterOf(script, {
      passwordProvider: () => {
        return asking.promise;
      },
    });
    const askedStart = asked.start();

    await asked.stop();
    asking.resolve(PASSWORD);
    await expect(askedStart).rejects.toThrow('the link of ada stopped as it started');

    // * a localhost name's race of the loopback given up by its signal, by its stop, or by a signal
    // aborted already: no socket of it left open (spec 13.4)
    {
      await using dropping = await startDropping();
      const raced = createMqttBrokerAdapter({
        id: ID,
        password: PASSWORD,
        url: `mqtt://${PROBE}:${String(dropping.port)}`,
      });
      const racing = new AbortController();
      const racingStart = failureOf(raced.start({ signal: racing.signal }));

      racing.abort();
      expect(await racingStart).toBeInstanceOf(CancelError);

      const stoppedRace = failureOf(raced.start());

      await raced.stop();
      expect(await stoppedRace).toEqual(new GenericError('the link of ada stopped as it started'));
      expect(await failureOf(raced.start({ signal: AbortSignal.abort() }))).toBeInstanceOf(
        CancelError
      );
      await sleep(50);
      await expect
        .poll(() => {
          return dropping.open;
        })
        .toBe(0);
    }

    const link = await linkUp({ adapter, script }, { properties: { receiveMaximum: 1 } });
    const first = adapter.publish({ payload: Uint8Array.of(1), topic: INBOX });
    const leaving = new AbortController();
    const waiting = adapter.publish({
      payload: Uint8Array.of(2),
      signal: leaving.signal,
      topic: INBOX,
    });

    await link.next('publish');
    leaving.abort();
    await expect(waiting).rejects.toThrow();

    // * its link kept: the first still awaits its PUBACK, and the next goes after it
    const sent = link.packets.filter(({ cmd }) => {
      return cmd === 'publish';
    });

    link.send({ cmd: 'puback', messageId: sent[0]?.messageId ?? 0, reasonCode: 0 });
    expect(await first).toBe(BROKER_PUBLISHED.TAKEN);
    await sleep(50);
    expect(
      link.packets.filter(({ cmd }) => {
        return cmd === 'publish';
      })
    ).toHaveLength(1);
    expect(downs).toEqual([]);

    // a subscription given up once its SUBSCRIBE went retires its link
    const cancelled = new AbortController();
    const subscribing = adapter.subscribe(INBOX, { signal: cancelled.signal });

    await link.next('subscribe');
    cancelled.abort();
    await expect(subscribing).rejects.toThrow();
    await until(() => {
      return downs.length > 0;
    });
    expect(downs).toEqual([{ isTakenOver: false }]);
    await link.closed;

    // and a signal aborted already sends nothing
    const again = await linkUp({ adapter, script });

    await expect(adapter.subscribe(INBOX, { signal: AbortSignal.abort() })).rejects.toThrow();
    await expect(
      adapter.publish({ payload: Uint8Array.of(1), signal: AbortSignal.abort(), topic: INBOX })
    ).rejects.toThrow();
    await sleep(50);
    expect(
      again.packets.map(({ cmd }) => {
        return cmd;
      })
    ).toEqual(['connect']);

    // and a publication given up once its PUBLISH went retires its link, too
    const abandoned = new AbortController();
    const publishing = adapter.publish({
      payload: Uint8Array.of(3),
      signal: abandoned.signal,
      topic: INBOX,
    });

    await again.next('publish');
    abandoned.abort();
    await expect(publishing).rejects.toThrow();
    await until(() => {
      return downs.length > 1;
    });
    expect(downs).toEqual([{ isTakenOver: false }, { isTakenOver: false }]);
    await again.closed;
    await adapter.stop();
  });

  test('takes a publication at most once once its packet is written, holding it while its broker reads nothing', async () => {
    const adapter = adapterOf(script, { delivery: BROKER_DELIVERIES.AT_MOST_ONCE });
    const link = await linkUp({ adapter, script });
    const taken: number[] = [];

    link.pause();

    // * far past what its socket holds unread, all asked in one turn
    const publishing = Array.from({ length: 64 }, async (_, index) => {
      const published = await adapter.publish({ payload: new Uint8Array(MEBIBYTE), topic: INBOX });

      taken.push(index);

      return published;
    });

    await sleep(300);
    expect(taken.length).toBeLessThan(64);
    expect(taken).toEqual([...taken.keys()]);
    expect(adapter.isLinked).toBe(true);

    // * each taken once its broker reads on
    link.resume();
    expect(new Set(await Promise.all(publishing))).toEqual(new Set([BROKER_PUBLISHED.TAKEN]));
    await adapter.stop();
    expect(wholeOf(link)).toHaveLength(64);
  });

  test('settles each publication at most once left unwritten at its stop by what comes of it, taken as it is written and failed where its link ends first (spec 15.24)', async () => {
    const cases = [
      // * its broker reads on once its stop is asked, or never does
      { count: 64, isRead: true, size: MEBIBYTE },
      { count: 64, isRead: false, size: MEBIBYTE },
      // * small ones, many to what its socket takes at once
      { count: 32_768, isRead: false, size: 1_024 },
    ];

    for (const { count, isRead, size } of cases) {
      const adapter = adapterOf(script, {
        connectTimeout: isRead ? 30_000 : 500,
        delivery: BROKER_DELIVERIES.AT_MOST_ONCE,
      });
      const { downs } = heardOf(adapter);
      const link = await linkUp({ adapter, script });
      const settled: unknown[] = [];

      link.pause();

      const publishing = Array.from({ length: count }, async (_, index) => {
        const payload = Buffer.alloc(size);

        payload.writeUInt32BE(index);
        settled[index] = await adapter
          .publish({ payload, topic: INBOX })
          .catch((error: unknown) => {
            return (error as Error).message;
          });
      });
      const stopping = adapter.stop();

      await sleep(BOUND_WAIT);
      expect(settled).not.toContain('the link of ada stopped');

      if (isRead) {
        link.resume();
      }

      await stopping;
      await Promise.all(publishing);

      const taken = settled.filter((outcome) => {
        return outcome === BROKER_PUBLISHED.TAKEN;
      }).length;

      if (!isRead) {
        link.resume();
        expect(await closedWithin(link)).toBe(true);
      }

      const read = link.packets.flatMap((packet) => {
        return packet.cmd === 'publish' ? [(packet.payload as Buffer).readUInt32BE()] : [];
      });

      expect(read).toEqual([...read.keys()]);
      expect(downs).toEqual([]);

      if (isRead) {
        expect([taken, read.length]).toEqual([count, count]);
        expect(cmdsOf(link).at(-1)).toBe('disconnect');
      } else {
        expect(taken).toBeLessThan(count);
        expect(new Set(settled.slice(taken))).toEqual(new Set(['the link of ada stopped']));
        // * none told failed was read whole, but the one its socket was writing
        expect(read.length - taken).toBeGreaterThanOrEqual(0);
        expect(read.length - taken).toBeLessThanOrEqual(1);
        expect(cmdsOf(link)).not.toContain('disconnect');
      }
    }
  });

  test('retires its link where a publication at most once is given up before its packet is written (spec 15.26, 15.28)', async () => {
    const adapter = adapterOf(script, { delivery: BROKER_DELIVERIES.AT_MOST_ONCE });
    const { downs } = heardOf(adapter);
    const link = await linkUp({ adapter, script });
    const payload = new Uint8Array(1_048_576);
    const held: Promise<unknown>[] = [];

    link.pause();

    // * far past what its network connection holds unread, each asked in a turn of its own: MQTT.js
    // corks its stream for a turn, and Windows takes one write whole whatever its size
    for (let index = 0; index < 64; index += 1) {
      held.push(
        adapter.publish({ payload, topic: INBOX }).then(
          (published) => {
            return published;
          },
          (error: unknown) => {
            return String(error);
          }
        )
      );
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    }

    const signal = new AbortController();
    const outcome = { isSettled: false };
    const givenUp = failureOf(
      adapter.publish({ payload: Uint8Array.of(1), signal: signal.signal, topic: INBOX })
    ).finally(() => {
      outcome.isSettled = true;
    });

    await sleep(100);
    expect(outcome.isSettled, 'held behind what is not written').toBe(false);
    signal.abort();
    expect(await givenUp).toBeInstanceOf(CancelError);

    // * it may go yet, so its link goes
    await until(() => {
      return downs.length > 0;
    });
    expect(downs).toEqual([{ isTakenOver: false }]);

    for (const each of await Promise.all(held)) {
      if (each !== BROKER_PUBLISHED.TAKEN) {
        expect(each).toContain(
          'the link of ada was retired: what it was asked was given up once it may have gone'
        );
      }
    }

    // * its network connection closed, no DISCONNECT: what waited never written whole
    link.resume();
    expect(await closedWithin(link)).toBe(true);
    expect(cmdsOf(link)).not.toContain('disconnect');
    expect(
      link.packets.filter(({ cmd }) => {
        return cmd === 'publish';
      }).length
    ).toBeLessThan(64);
    await adapter.stop();
  });

  test('settles its MQTT stop, though the caller of a start it fails waits for it (spec 15.26)', async () => {
    for (const isAskingPassword of [true, false]) {
      const asked = Promise.withResolvers<void>();
      const adapter = adapterOf(
        script,
        isAskingPassword
          ? {
              passwordProvider: () => {
                asked.resolve();

                return new Promise<string>(() => {});
              },
            }
          : undefined
      );
      const stopping = Promise.withResolvers<void>();
      const waited = adapter.start().catch(async () => {
        await stopping.promise;

        return 'stopped';
      });

      await (isAskingPassword ? asked.promise : script.link());
      stopping.resolve(adapter.stop());
      expect(await waited).toBe('stopped');
    }
  });

  test('ends its start once stopped in the microtask after its password is answered and asks anew at its next start', async () => {
    let asks = 0;
    const adapter = adapterOf(script, {
      passwordProvider: () => {
        asks += 1;

        if (asks === 1) {
          queueMicrotask(() => {
            queueMicrotask(() => {
              void adapter.stop();
            });
          });
        }

        return PASSWORD;
      },
    });

    await expect(adapter.start()).rejects.toThrow('the link of ada stopped as it started');
    expect(adapter.isLinked).toBe(false);
    await linkUp({ adapter, script });
    expect([asks, adapter.isLinked]).toEqual([2, true]);
    await adapter.stop();
  });

  // spec 15.26
  test('asks its password provider outside the call to start, before the start settles', async () => {
    // whether the application's call to start runs, as each ask of its provider saw it
    let isCalling = false;
    const asked: boolean[] = [];
    const adapter = adapterOf(script, {
      passwordProvider: () => {
        asked.push(isCalling);

        return PASSWORD;
      },
    });

    isCalling = true;
    const starting = adapter.start();
    isCalling = false;
    const link = await script.link();

    link.send({ cmd: 'connack', properties: {}, reasonCode: 0, sessionPresent: false });
    await starting;

    // read once the start settled: a provider not asked yet would pass a read before it
    expect(asked).toEqual([false]);
    await adapter.stop();
  });

  test('fails its start once its password provider outlives its connect timeout, and takes no late answer', async () => {
    const clock = createTestClock();
    const late = Promise.withResolvers<string>();
    const adapter = adapterOf(script, {
      [PLATFORM]: clock,
      connectTimeout: 200,
      passwordProvider: () => {
        return late.promise;
      },
    });
    const { downs } = heardOf(adapter);
    let isSettled = false;
    const failing = failureOf(adapter.start()).then((error) => {
      isSettled = true;

      return error;
    });

    await clock.tickAsync(199);
    expect(isSettled, 'its password still awaited').toBe(false);
    await clock.tickAsync(1);

    const error = await failing;

    expect(error).toBeInstanceOf(GenericError);
    expect((error as Error).message).toBe(
      'the link of ada had no password within 200 ms, its connectTimeout'
    );

    // * its answer, come too late, opens no network connection
    late.resolve(PASSWORD);
    await expect(script.link({ within: 300 })).rejects.toThrow('no link came');
    expect([adapter.isLinked, downs]).toEqual([false, []]);

    // * one connectTimeout from its start's call: its CONNACK waits what its ask left of it
    const slow = adapterOf(script, {
      [PLATFORM]: clock,
      connectTimeout: 600,
      passwordProvider: async () => {
        await new Promise<void>((resolve) => {
          clock.setTimeout(() => {
            resolve();
          }, 450);
        });

        return PASSWORD;
      },
    });
    const began = clock.now;

    isSettled = false;

    const waiting = failureOf(slow.start()).then((error) => {
      isSettled = true;

      return error;
    });

    await clock.tickAsync(449);
    expect(isSettled, 'its password still awaited').toBe(false);
    await clock.tickAsync(1);
    await script.link();
    await clock.tickAsync(149);
    expect(isSettled, 'its CONNACK still awaited').toBe(false);
    await clock.tickAsync(1);
    expect(String(await waiting)).toContain(
      'the link of ada had no CONNACK within 600 ms, its connectTimeout'
    );
    expect(clock.now - began, 'one connectTimeout from its call').toBe(600);
  });

  test('ends its start once stopped as its password is asked, and links at the next start, asked anew', async () => {
    let asked = 0;
    const adapter = adapterOf(script, {
      passwordProvider: () => {
        asked += 1;

        // * the first ask never answers, nor hears its signal
        return asked === 1
          ? new Promise<string>(() => {
              // it never settles
            })
          : `${PASSWORD}-${String(asked)}`;
      },
    });
    const starting = failureOf(adapter.start());

    await until(() => {
      return asked === 1;
    });
    await adapter.stop();

    const error = await starting;

    expect(error).toBeInstanceOf(GenericError);
    expect((error as Error).message).toBe('the link of ada stopped as it started');
    await expect(script.link({ within: 200 })).rejects.toThrow('no link came');

    const { connect } = await linkUp({ adapter, script });

    expect(String((connect as { password?: Buffer }).password)).toBe(`${PASSWORD}-2`);
    expect([asked, adapter.isLinked]).toEqual([2, true]);
    await adapter.stop();
  });

  test('ends its start at its own cancellation as its password is asked', async () => {
    const signals: AbortSignal[] = [];
    const adapter = adapterOf(script, {
      passwordProvider: ({ signal }) => {
        signals.push(signal);

        return new Promise<string>(() => {
          // it never settles
        });
      },
    });
    const given = new AbortController();
    const starting = failureOf(adapter.start({ signal: given.signal }));

    await until(() => {
      return signals.length === 1;
    });
    expect(signals[0]?.aborted).toBe(false);
    given.abort();
    expect(await starting).toBeInstanceOf(CancelError);
    // * its provider's signal aborted with it
    expect(signals[0]?.aborted).toBe(true);
    await expect(script.link({ within: 200 })).rejects.toThrow('no link came');

    // and a signal aborted already asks nothing
    expect(await failureOf(adapter.start({ signal: AbortSignal.abort() }))).toBeInstanceOf(
      CancelError
    );
    expect(signals).toHaveLength(1);
  });

  test('fails its start when its password provider throws, its throw the cause', async () => {
    const thrown = new Error('the vault is down');

    // * as it is called, or as it answers
    for (const passwordProvider of [
      (): string => {
        throw thrown;
      },
      (): Promise<string> => {
        return Promise.reject(thrown);
      },
    ]) {
      const adapter = adapterOf(script, { passwordProvider });
      const error = await failureOf(adapter.start());

      expect(error).toBeInstanceOf(GenericError);
      expect(error).toMatchObject({ cause: thrown, message: 'the password provider failed' });
      expect(adapter.isLinked).toBe(false);
    }

    await expect(script.link({ within: 200 })).rejects.toThrow('no link came');
  });

  test('refuses a password that is empty or holds a NUL, as built or as answered', async () => {
    const refusal = 'a password is a non-empty string holding no NUL';

    for (const password of ['', `${PASSWORD}\0`]) {
      const built = refusalOf(() => {
        return createMqttBrokerAdapter({ id: ID, password, url: script.url });
      });

      expect(built).toBeInstanceOf(ProgrammerError);
      expect((built as Error).message).toBe(refusal);

      const answered = await failureOf(
        adapterOf(script, {
          passwordProvider: () => {
            return password;
          },
        }).start()
      );

      expect(answered).toBeInstanceOf(ProgrammerError);
      expect((answered as Error).message).toBe(refusal);
    }

    // * and an answer that is no string: none is never taken for no password
    const unanswered = await failureOf(
      adapterOf(script, {
        passwordProvider: () => {
          return undefined as unknown as string;
        },
      }).start()
    );

    expect(unanswered).toBeInstanceOf(ProgrammerError);
    expect((unanswered as Error).message).toBe(refusal);
    await expect(script.link({ within: 200 })).rejects.toThrow('no link came');
  });

  test("aborts its password provider's signal once its start ends, linked or not", async () => {
    const signals: AbortSignal[] = [];
    const adapter = adapterOf(script, {
      passwordProvider: ({ signal }) => {
        signals.push(signal);

        return PASSWORD;
      },
    });
    const starting = adapter.start();
    const link = await script.link();

    // * live while its start is under way
    expect(signals[0]?.aborted).toBe(false);
    link.send({ cmd: 'connack', properties: {}, reasonCode: 0, sessionPresent: false });
    await starting;
    await until(() => {
      return signals[0]?.aborted === true;
    });
    expect([signals[0]?.aborted, adapter.isLinked]).toEqual([true, true]);
    await adapter.stop();

    // and a start its CONNACK refuses
    const refusing = failureOf(adapter.start());
    const refused = await script.link();

    refused.send({ cmd: 'connack', reasonCode: 0x86, sessionPresent: false });
    expect(String(await refusing)).toContain('Bad User Name or Password');
    await until(() => {
      return signals[1]?.aborted === true;
    });
    expect(
      signals.map(({ aborted }) => {
        return aborted;
      })
    ).toEqual([true, true]);
  });

  test('refuses a password beside a client certificate, and both a password and its provider', async () => {
    const secured = 'mqtts://127.0.0.1:8883';
    const provider = (): string => {
      return PASSWORD;
    };
    const refusals = [
      { password: PASSWORD, tls: CERTIFIED },
      { passwordProvider: provider, tls: CERTIFIED },
      { password: PASSWORD, passwordProvider: provider },
      // * both, and a certificate: the first refusal, in one order on every side
      { password: PASSWORD, passwordProvider: provider, tls: CERTIFIED },
    ].map((given) => {
      const refusal = refusalOf(() => {
        return createMqttBrokerAdapter({ id: ID, url: secured, ...given });
      });

      expect(refusal).toBeInstanceOf(ProgrammerError);

      return (refusal as Error).message;
    });

    expect(refusals).toEqual([
      'a link authenticates by its client certificate or by a password, not both',
      'a link authenticates by its client certificate or by a password, not both',
      'a link takes a password or a password provider, not both',
      'a link takes a password or a password provider, not both',
    ]);

    // neither: its User Name, its id, with no Password
    const bare = createMqttBrokerAdapter({ id: ID, url: script.url });
    const { connect } = await linkUp({ adapter: bare, script });

    expect((connect as { username?: string }).username).toBe(ID);
    expect((connect as { password?: Buffer }).password).toBeUndefined();
    await bare.stop();
  });

  // spec 15.39
  test('takes a password beside tls that names authorities alone', () => {
    const provider = (): string => {
      return PASSWORD;
    };

    for (const given of [{ password: PASSWORD }, { passwordProvider: provider }]) {
      expect(() => {
        return createMqttBrokerAdapter({
          id: ID,
          tls: { authorities: TLS_FIXTURE.cert },
          url: 'mqtts://127.0.0.1:8883',
          ...given,
        });
      }).not.toThrow();
    }
  });

  // spec 15.26
  test("refuses a password or its provider over mqtt or ws off the loopback, after its password's other refusals and its host's", () => {
    let asked = 0;
    const provider = (): string => {
      asked += 1;

      return PASSWORD;
    };
    const refused: string[] = [];

    for (const url of [
      'mqtt://broker.example:1883',
      'mqtt://10.0.0.1:1883',
      'ws://broker.example/mqtt',
      'ws://10.0.0.1/mqtt',
    ]) {
      for (const given of [{ password: PASSWORD }, { passwordProvider: provider }]) {
        refused.push(builtRefusalOf({ id: ID, url, ...given }));
      }
    }

    expect(refused).toEqual(
      Array.from({ length: 8 }, () => {
        return IN_THE_CLEAR;
      })
    );
    // * refused as it is built: its provider never asked
    expect(asked).toBe(0);

    // under TLS, or to a host on the loopback
    for (const url of [
      'mqtts://broker.example',
      'wss://broker.example/mqtt',
      'mqtt://127.0.0.1',
      'mqtt://localhost',
      'mqtt://[::1]',
    ]) {
      expect(() => {
        return createMqttBrokerAdapter({ id: ID, password: PASSWORD, url });
      }).not.toThrow();
    }

    // * after its password's other refusals and its host's, in one order on every side
    const ordered = [
      builtRefusalOf({
        id: ID,
        password: PASSWORD,
        passwordProvider: provider,
        url: 'mqtt://broker.example',
      }),
      builtRefusalOf({ id: ID, password: '', url: 'mqtt://broker.example' }),
      builtRefusalOf({ id: ID, password: PASSWORD, url: 'mqtt://foo.123:1883' }),
    ];

    expect(ordered).toEqual([
      'a link takes a password or a password provider, not both',
      'a password is a non-empty string holding no NUL',
      'an MQTT 5 broker is reached by a URL of mqtt, mqtts, ws or wss naming its host',
    ]);

    for (const message of [...refused, ...ordered]) {
      expect(message).not.toContain(PASSWORD);
    }
  });

  // spec 15.26
  test('takes a password over mqtt or ws off the loopback where its application says its leg is secured elsewhere, its leg still in the clear', () => {
    const provider = (): string => {
      return PASSWORD;
    };

    for (const url of ['mqtt://broker.example', 'ws://10.0.0.1/mqtt']) {
      for (const given of [{ password: PASSWORD }, { passwordProvider: provider }]) {
        const adapter = createMqttBrokerAdapter({ id: ID, securedElsewhere: true, url, ...given });

        expect(adapter.isSecure).toBe(false);
      }
    }

    // * false is unsaid: it refuses in the clear, and never under TLS
    expect(
      builtRefusalOf({
        id: ID,
        password: PASSWORD,
        securedElsewhere: false,
        url: 'mqtt://broker.example',
      })
    ).toBe(IN_THE_CLEAR);
    expect(
      createMqttBrokerAdapter({
        id: ID,
        password: PASSWORD,
        securedElsewhere: false,
        url: 'mqtts://broker.example',
      }).isSecure
    ).toBe(true);
  });

  // spec 15.26
  test('refuses a URL that holds user information before its scheme, naming nothing of it', () => {
    const backslash = String.fromCharCode(92);
    const tab = String.fromCharCode(9);
    const nbsp = String.fromCharCode(0xa0);
    const bom = String.fromCharCode(0xfeff);
    const cases: { holds?: string; url: string }[] = [
      { url: `mqtt://user:${SECRET}@broker.example:1883` },
      { url: 'mqtt://user@broker.example' },
      { url: 'mqtt://@broker.example:1883' },
      { url: `mqtt://:${SECRET}@broker.example` },
      // on the loopback
      { url: `mqtt://user:${SECRET}@127.0.0.1:1883` },
      { url: `mqtt://user:${SECRET}@[::1]junk:1884` },
      { url: `ws://user:${SECRET}@broker.example/mqtt` },
      { holds: backslash, url: `ws:${backslash}${backslash}user:${SECRET}@broker.example/mqtt` },
      { url: `MQTT://user:${SECRET}@broker.example` },
      // which its scheme would refuse
      { url: `http://user:${SECRET}@broker.example` },
      { url: `mqtt:user:${SECRET}@broker.example` },
      { holds: tab, url: `mqtt:/${tab}/user:${SECRET}@broker.example` },
      { url: `ws:user:${SECRET}@broker.example/mqtt` },
      // * the second span alone: a network-path reference (RFC 3986 §4.2)
      { url: '//user@broker.example:1883' },
      { url: ' //user@broker.example:1883' },
      { holds: nbsp, url: `${nbsp}//user@broker.example:1883` },
      { holds: bom, url: `${bom}//user@broker.example:1883` },
      // * the first span alone
      { url: `a/b://user:${SECRET}@broker.example` },
      { url: `mqtt://user:${SECRET}@broker example:1883` },
      { holds: backslash, url: `mqtt://user:${SECRET}${backslash}@broker.example` },
    ];

    for (const { holds, url } of cases) {
      if (holds !== undefined) {
        expect(url).toContain(holds);
      }

      const message = builtRefusalOf({ id: ID, password: PASSWORD, url });

      expect(message).toBe(USER_INFORMATION);
      expect(message).not.toContain(SECRET);
      expect(message).not.toContain(url);
    }

    // * an @ in its query is no user information
    expect(() => {
      return createMqttBrokerAdapter({ id: ID, url: 'ws://127.0.0.1:9001/mqtt?x=a@b' });
    }).not.toThrow();
  });

  test('refuses a TLS client certificate in a page, whose browser chooses it', () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'process');

    Object.defineProperty(globalThis, 'process', { configurable: true, value: undefined });

    try {
      expect(() => {
        return createMqttBrokerAdapter({
          id: ID,
          tls: CERTIFIED,
          url: 'wss://broker.example/mqtt',
        });
      }).toThrow(
        'a page chooses no TLS client certificate, its browser does: authenticate it by a password'
      );
    } finally {
      Object.defineProperty(globalThis, 'process', descriptor as PropertyDescriptor);
    }
  });

  test('is secure over mqtts and wss, and over mqtt and ws to the loopback alone', () => {
    const secureOf = (url: string): boolean => {
      return createMqttBrokerAdapter({ id: ID, url }).isSecure;
    };

    expect(
      [
        'mqtts://broker.example:8883',
        'wss://broker.example/mqtt',
        'mqtt://127.0.0.1:1883',
        'ws://localhost:9001/mqtt',
        'mqtt://[::1]:1883',
        'mqtt://broker.example:1883',
        'ws://broker.example/mqtt',
        // * its host read once, as a special scheme's host whatever its scheme (spec 13.4)
        'mqtt://LOCALHOST:1883',
        'mqtt://127.1:1883',
        'mqtt://loc%61lhost:1883',
        'ws://127.1/mqtt',
      ].map(secureOf)
    ).toEqual([true, true, true, true, true, false, false, true, true, true, true]);
    // what is none of its four is refused as it is built, and so is an IPv6 address followed by
    // anything but its port (RFC 3986 §3.2.2), and an id that is none
    for (const refused of [
      { id: ID, url: 'http://broker.example' },
      { id: ID, url: 'no url' },
      { id: ID, url: 'mqtt://[::1]junk:1884' },
      { id: ID, url: 'mqtt://[::1]junk' },
      { id: ID, url: 'ws://[::1]junk/mqtt' },
      { id: ID, url: 'mqtt://user@[::1]junk:1884' },
      { id: '', url: 'mqtt://127.0.0.1' },
    ]) {
      expect(() => {
        return createMqttBrokerAdapter(refused);
      }).toThrow(ProgrammerError);
    }
  });

  // ── its stop's waits and its close, over TCP and over a WebSocket (spec 15.26) ──

  test('acknowledges each MQTT publication it handed on as it stops before its DISCONNECT goes', async () => {
    // * its inbox let go by an UNSUBACK its broker writes beside a PUBLISH of QoS 1: before it, settled
    // as it is heard or later, and behind it, settled later
    for (const arm of [
      { isLater: false, isPublishFirst: true },
      { isLater: true, isPublishFirst: true },
      { isLater: true, isPublishFirst: false },
    ]) {
      await using peer = await createMqttScript();
      const adapter = adapterOf(peer);
      const heard = { count: 0 };

      adapter.on('message', (message) => {
        heard.count += 1;

        if (arm.isLater) {
          setImmediate(() => {
            message.settle();
          });
        } else {
          message.settle();
        }
      });

      const link = await linkUp({ adapter, script: peer });
      const subscribing = adapter.subscribe(INBOX);

      await subackOf(link, 1);
      await subscribing;

      const stopping = adapter.stop();
      const unsubscribe = await link.next('unsubscribe');
      const parts = [inboxBytes(9), unsubackBytes(unsubscribe)];

      link.write(Buffer.concat(arm.isPublishFirst ? parts : parts.toReversed()));
      await stopping;
      expect(adapter.unsettled).toBe(0);
      expect(await closedWithin(link)).toBe(true);

      const after = cmdsOf(link).slice(cmdsOf(link).indexOf('unsubscribe') + 1);

      if (arm.isPublishFirst) {
        expect(heard.count).toBe(1);
      }

      expect(after, JSON.stringify(arm)).toEqual([
        ...Array.from({ length: heard.count }, () => {
          return 'puback';
        }),
        'disconnect',
      ]);
    }
  });

  test('acknowledges nothing it settles once its MQTT stop asked its DISCONNECT, the message counted until its link ends', async () => {
    await using broker = await rawWsBrokerOf({
      onPacket: (link, packet) => {
        answerAsHeld(link, packet);

        if (packet.cmd === 'disconnect') {
          link.socket.write(FLOOD);
        }
      },
    });
    const clock = createTestClock();
    const adapter = wsAdapterOf(broker, { connectTimeout: 500, [PLATFORM]: clock });
    const { downs, messages } = heardOf(adapter);

    await adapter.start();
    await adapter.subscribe(INBOX);
    const link = broker.links[0]!;

    link.socket.write(frameOf(0x2, inboxBytes(9)));
    await until(() => {
      return messages.length > 0;
    });

    const stop = watched(adapter.stop());

    expect(adapter.isLinked, 'its link down from its call').toBe(false);
    await until(() => {
      return cmdsOf(link).includes('unsubscribe');
    });
    await clock.tickAsync(499);
    await sleep(BOUND_WAIT);
    expect(cmdsOf(link), 'none before its bound').not.toContain('disconnect');

    await clock.tickAsync(1);
    await until(() => {
      return link.closes.length > 0;
    });
    expect(cmdsOf(link).at(-1)).toBe('disconnect');
    expect(link.closes).toEqual([{ code: 1000, reason: '' }]);
    expect(adapter.unsettled).toBe(1);

    messages[0]!.settle();
    await sleep(BOUND_WAIT);
    expect(adapter.unsettled, 'counted until its link ends').toBe(1);

    const frames = link.frames.length;

    link.socket.write(closeFrameOf(1000));
    link.socket.end();
    expect(await isWithin(stop, LOSS_WAIT)).toBe(true);
    await until(() => {
      return link.end.isFin || link.end.isReset;
    });
    expect(link.frames).toHaveLength(frames);
    expect(cmdsOf(link)).not.toContain('puback');
    expect(messages).toHaveLength(1);
    expect(adapter.unsettled).toBe(0);
    expect(downs).toEqual([]);
  });

  test('drops an MQTT publication read before its DISCONNECT is asked and not handed on by then', async () => {
    // * read before its stop, held by MQTT.js behind the one handed on
    {
      await using broker = await rawWsBrokerOf({ onPacket: answerAsHeld });
      const clock = createTestClock();
      const adapter = wsAdapterOf(broker, { connectTimeout: 500, [PLATFORM]: clock });
      const { messages } = heardOf(adapter);

      await adapter.start();
      await adapter.subscribe(INBOX);
      const link = broker.links[0]!;

      link.socket.write(frameOf(0x2, [...inboxBytes(9), ...inboxBytes(10)]));
      await until(() => {
        return messages.length > 0;
      });

      const stop = watched(adapter.stop());

      await until(() => {
        return cmdsOf(link).includes('unsubscribe');
      });
      await clock.tickAsync(500);
      await until(() => {
        return link.closes.length > 0;
      });
      expect(cmdsOf(link).at(-1)).toBe('disconnect');
      expect(link.closes).toEqual([{ code: 1000, reason: '' }]);
      await sleep(BOUND_WAIT);
      expect(stop.isSettled).toBe(false);

      link.socket.write(closeFrameOf(1000));
      link.socket.end();
      expect(await isWithin(stop, LOSS_WAIT)).toBe(true);
      await until(() => {
        return link.end.isFin || link.end.isReset;
      });
      expect(messages).toHaveLength(1);
      expect(cmdsOf(link)).not.toContain('puback');
    }

    // * read once its DISCONNECT went, and 1 MiB behind it
    await using broker = await rawWsBrokerOf({
      onClose: (link) => {
        link.socket.write(closeFrameOf(1000));
        link.socket.end();
      },
      onPacket: (link, packet) => {
        if (packet.cmd === 'disconnect') {
          link.socket.write(frameOf(0x2, inboxBytes(9)));
          link.socket.write(FLOOD);
        }
      },
    });
    const adapter = wsAdapterOf(broker);
    const { messages } = heardOf(adapter);

    await adapter.start();
    expect(await isWithin(watched(adapter.stop()), LOSS_WAIT)).toBe(true);
    expect(messages).toEqual([]);
    expect(cmdsOf(broker.links[0]!)).toEqual(['connect', 'disconnect']);
    expect(broker.links[0]!.closes).toEqual([{ code: 1000, reason: '' }]);
  });

  test('acknowledges each MQTT publication it heard before its DISCONNECT where its broker keeps sending during its stop', async () => {
    await using peer = await createMqttScript();
    const clock = createTestClock();
    const adapter = adapterOf(peer, { connectTimeout: 500, [PLATFORM]: clock });
    const heard: number[] = [];
    // each settled before its DISCONNECT was asked
    const acknowledged: number[] = [];
    let isAsked = false;

    adapter.on('message', (message) => {
      const identifier = Buffer.from(message.payload).readUInt16BE();

      heard.push(identifier);
      setTimeout(() => {
        if (!isAsked) {
          acknowledged.push(identifier);
        }

        message.settle();
      }, 50);
    });

    let link!: IScriptedLink;

    await withClients(async (clients) => {
      link = await linkUp({ adapter, script: peer });
      clients[0]!.on('packetsend', ({ cmd }: Packet) => {
        isAsked ||= cmd === 'disconnect';
      });
    });

    const subscribing = adapter.subscribe(INBOX);

    await subackOf(link, 1);
    await subscribing;

    const calledAt = Date.now();
    const stop = watched(adapter.stop());
    const unsubscribe = await link.next('unsubscribe');

    link.write(Buffer.concat([inboxBytes(1), unsubackBytes(unsubscribe)]));

    let identifier = 1;

    // * more in one write than its bound leaves time to settle, so that the next one is dropped
    // before its DISCONNECT is written
    link.write(
      Buffer.concat(
        Array.from({ length: 30 }, () => {
          identifier += 1;

          return inboxBytes(identifier);
        })
      )
    );

    const flowing = setInterval(() => {
      identifier += 1;
      link.write(inboxBytes(identifier));
    }, 10);

    try {
      await sleep(500 - (Date.now() - calledAt));
      await clock.tickAsync(500);
      await link.next('disconnect');
    } finally {
      clearInterval(flowing);
    }

    expect(await isWithin(stop, LOSS_WAIT)).toBe(true);
    expect(heard[0], 'the one ahead of its UNSUBACK heard').toBe(1);

    const pubacks = link.packets
      .filter(({ cmd }) => {
        return cmd === 'puback';
      })
      .map(({ messageId }) => {
        return messageId;
      });

    expect(pubacks[0]).toBe(1);
    expect(pubacks).toEqual(acknowledged);
    expect(cmdsOf(link).at(-1)).toBe('disconnect');
    expect(adapter.unsettled).toBe(0);
  });

  test("holds its stop over MQTT over TCP until its broker's end, what it wrote and its DISCONNECT read whole though its broker wrote after its stop", async () => {
    await using peer = await createMqttScript({ isHalfOpen: true });
    const adapter = adapterOf(peer, { delivery: BROKER_DELIVERIES.AT_MOST_ONCE });
    const { downs } = heardOf(adapter);
    const link = await linkUp({ adapter, script: peer });

    link.pause();

    for (let index = 0; index < 8; index += 1) {
      expect(await adapter.publish({ payload: new Uint8Array(16_384), topic: INBOX })).toBe(
        BROKER_PUBLISHED.TAKEN
      );
    }

    const stop = watched(adapter.stop());

    await sleep(BOUND_WAIT);
    link.write(PINGRESP);
    await sleep(BOUND_WAIT);
    expect(stop.isSettled).toBe(false);

    link.resume();
    expect(await link.ended).toBe('fin');
    expect(cmdsOf(link)).toEqual([
      'connect',
      ...Array.from({ length: 8 }, () => {
        return 'publish';
      }),
      'disconnect',
    ]);
    expect((link.packets.at(-1) as { reasonCode?: number }).reasonCode ?? 0).toBe(0);
    await sleep(BOUND_WAIT);
    expect(stop.isSettled, "its broker's side open").toBe(false);

    link.end();
    expect(await isWithin(stop, LOSS_WAIT)).toBe(true);
    await sleep(NO_DOWN_WAIT);
    expect(downs).toEqual([]);
  });

  test('ends its stop over MQTT over TCP five seconds after its DISCONNECT is written or at its connect timeout, its broker silent', async () => {
    // * its close's 5 seconds, then its DISCONNECT's connectTimeout, the shorter
    for (const { bound, connectTimeout } of [
      { bound: 5_000, connectTimeout: 30_000 },
      { bound: 1_000, connectTimeout: 1_000 },
    ]) {
      await using peer = await createMqttScript({ isHalfOpen: true });
      const clock = createTestClock();
      const adapter = adapterOf(peer, { connectTimeout, [PLATFORM]: clock });
      const { downs } = heardOf(adapter);
      const link = await linkUp({ adapter, script: peer });
      const stop = watched(adapter.stop());

      expect(await link.ended).toBe('fin');
      expect(cmdsOf(link)).toEqual(['connect', 'disconnect']);
      await until(() => {
        return duesOn(clock).includes(5_000);
      });
      await clock.tickAsync(bound - 1);
      await sleep(BOUND_WAIT);
      expect(stop.isSettled, String(bound)).toBe(false);

      await clock.tickAsync(1);
      expect(await isWithin(stop, LOSS_WAIT)).toBe(true);
      await expectClosed(link);
      await sleep(NO_DOWN_WAIT);
      expect(downs).toEqual([]);
      expect(duesOn(clock), 'no timer left').toEqual([]);
    }
  });

  test('ends its writing over MQTT over TLS with its close_notify at its stop', async () => {
    for (const maxVersion of ['TLSv1.2', 'TLSv1.3'] as const) {
      await using peer = await createMqttScript({
        isHalfOpen: true,
        tls: { cert: TLS_FIXTURE.cert, key: TLS_FIXTURE.key, maxVersion },
      });
      await using relay = await recordRelayOf(Number(new URL(peer.url).port));
      const adapter = createMqttBrokerAdapter({
        id: ID,
        password: PASSWORD,
        tls: { authorities: TLS_FIXTURE.cert },
        url: `mqtts://localhost:${String(relay.port)}`,
      });
      const link = await linkUp({ adapter, script: peer });

      await sleep(100);

      const before = relay.records.length;
      const stop = watched(adapter.stop());

      expect(await link.ended).toBe('fin');
      expect(cmdsOf(link)).toEqual(['connect', 'disconnect']);
      await until(() => {
        return relay.records.length > before + 1;
      });
      // * its DISCONNECT's record, then its close_notify's, before its FIN
      expect(relay.records.slice(before + 1), maxVersion).toEqual([
        maxVersion === 'TLSv1.2' ? 31 : 24,
      ]);
      link.end();
      expect(await isWithin(stop, LOSS_WAIT)).toBe(true);
    }
  });

  test('ends its connection over MQTT over TCP at its connect timeout where its DISCONNECT is still unwritten, or at once where its link is lost first', async () => {
    // * at its bound, its link still up
    {
      await using peer = await createMqttScript({ isHalfOpen: true });
      const clock = createTestClock();
      const adapter = adapterOf(peer, {
        connectTimeout: 1_000,
        delivery: BROKER_DELIVERIES.AT_MOST_ONCE,
        [PLATFORM]: clock,
      });
      const { downs } = heardOf(adapter);
      const link = await linkUp({ adapter, script: peer });

      link.pause();

      const { taken, unwritten } = await stallOf(adapter);
      const stop = watched(adapter.stop());

      await until(() => {
        return duesOn(clock).includes(1_000);
      });
      await clock.tickAsync(999);
      await sleep(BOUND_WAIT);
      expect(stop.isSettled).toBe(false);
      await clock.tickAsync(1);
      expect(await isWithin(stop, LOSS_WAIT)).toBe(true);
      expect(await unwritten).toMatchObject({ message: 'the link of ada stopped' });
      link.resume();
      expect(await link.ended).toBe('fin');
      expectTaken(link, taken);
      await expectClosed(link);
      await sleep(NO_DOWN_WAIT);
      expect(downs).toEqual([]);
    }

    // * where its link is lost first: its broker's end, a packet it cannot read, a PUBACK of 0x01, its
    // broker's DISCONNECT, and its broker's end behind a PUBLISH of QoS 1, which ends nothing by itself
    await Promise.all(
      [
        (link: IScriptedLink) => {
          link.end();
        },
        (link: IScriptedLink) => {
          link.write(UNREADABLE);
        },
        (link: IScriptedLink) => {
          link.write(Uint8Array.from(pubackBytes(1, 0x01)));
        },
        (link: IScriptedLink) => {
          link.write(Uint8Array.from(TAKEN_OVER_BYTES));
        },
        async (link: IScriptedLink, { stop }: { stop: IWatched }) => {
          link.write(inboxBytes(9));
          await sleep(BOUND_WAIT);
          expect(stop.isSettled, 'a PUBLISH is no loss').toBe(false);
          link.end();
        },
      ].map(async (lose) => {
        await using peer = await createMqttScript({ isHalfOpen: true });
        const adapter = adapterOf(peer, { delivery: BROKER_DELIVERIES.AT_MOST_ONCE });
        const { downs, messages } = heardOf(adapter);
        const link = await linkUp({ adapter, script: peer });

        link.pause();

        const { taken, unwritten } = await stallOf(adapter);
        const stop = watched(adapter.stop());

        await sleep(BOUND_WAIT);
        expect(stop.isSettled).toBe(false);
        await lose(link, { stop });
        expect(await isWithin(stop, LOSS_WAIT)).toBe(true);
        // * no down told, so what is left fails by its stop, never by a loss
        expect(await unwritten).toMatchObject({ message: 'the link of ada stopped' });
        link.resume();
        expect(await link.ended).toBe('fin');
        expectTaken(link, taken);
        await expectClosed(link);
        await sleep(NO_DOWN_WAIT);
        expect(downs).toEqual([]);
        expect(messages).toEqual([]);
      })
    );
  });

  test('drops what it reads over MQTT over TCP once its stop ended its writing, a packet it cannot read and a publication at least once among it', async () => {
    const stopped = async () => {
      const peer = await createMqttScript({ isHalfOpen: true });
      const adapter = adapterOf(peer);
      const heard = heardOf(adapter);
      const link = await linkUp({ adapter, script: peer });
      const stop = watched(adapter.stop());

      expect(await link.ended).toBe('fin');
      expect(cmdsOf(link)).toEqual(['connect', 'disconnect']);

      return { ...heard, link, peer, stop };
    };

    await Promise.all([
      // (a) a packet it cannot read, a PUBACK of 0x01, a PUBLISH past its Maximum Packet Size, and
      // what no broker may send it: a Topic Alias, a PUBREL, a second CONNACK, an AUTH
      ...[
        UNREADABLE,
        Uint8Array.from(pubackBytes(UNUSED, 0x01)),
        Uint8Array.from(PAST_BYTES),
        Uint8Array.of(0x30, 0x06, 0x00, 0x00, 0x03, 0x23, 0x00, 0x01),
        Uint8Array.of(0x62, 0x02, 0x00, 0x01),
        Uint8Array.of(0x20, 0x03, 0x00, 0x00, 0x00),
        Uint8Array.of(0xf0, 0x00),
      ].map(async (bytes) => {
        const { downs, link, peer, stop } = await stopped();
        await using _ = peer;

        link.write(bytes);
        await sleep(BOUND_WAIT);
        expect(stop.isSettled, String(bytes[0])).toBe(false);
        link.end();
        expect(await isWithin(stop, LOSS_WAIT)).toBe(true);
        await sleep(NO_DOWN_WAIT);
        expect(downs).toEqual([]);
      }),
      // (b) a PUBLISH of QoS 1, and 1 MiB of publications at most once behind it
      (async () => {
        const { downs, link, messages, peer, stop } = await stopped();
        await using _ = peer;

        link.write(Buffer.concat([inboxBytes(9), FLOOD_PACKETS]));
        link.end();
        expect(await isWithin(stop, LOSS_WAIT)).toBe(true);
        await sleep(NO_DOWN_WAIT);
        expect(messages).toEqual([]);
        expect(cmdsOf(link)).toEqual(['connect', 'disconnect']);
        expect(downs).toEqual([]);
      })(),
    ]);
  });

  test('sends no PINGREQ and waits on past its Keep Alive over MQTT over TCP once its stop asked its DISCONNECT', async () => {
    await using peer = await createMqttScript({ isHalfOpen: true });
    const adapter = adapterOf(peer, { keepAlive: 1_000 });
    const { downs } = heardOf(adapter);
    const link = await linkUp({ adapter, script: peer });
    const stop = watched(adapter.stop());

    expect(await link.ended).toBe('fin');
    // * past a PINGREQ at 1 s, its PINGRESP's 500 ms and Node's check of its timers, a second late at
    // most
    await sleep(3_000);
    expect(stop.isSettled).toBe(false);
    expect(cmdsOf(link)).toEqual(['connect', 'disconnect']);
    link.end();
    expect(await isWithin(stop, LOSS_WAIT)).toBe(true);
    await sleep(NO_DOWN_WAIT);
    expect(downs).toEqual([]);
  });

  test("loses its link at once at its broker's end over MQTT, a write its broker does not read under way", async () => {
    const options = { delivery: BROKER_DELIVERIES.AT_MOST_ONCE, keepAlive: 60_000 };

    await Promise.all([
      (async () => {
        await using peer = await createMqttScript({ isHalfOpen: true });
        const adapter = adapterOf(peer, options);
        const { downs } = heardOf(adapter);
        const link = await linkUp({ adapter, script: peer });

        link.pause();

        const { taken, unwritten } = await stallOf(adapter);

        link.end();
        expect(await isTold(downs)).toBe(true);
        expect(await unwritten).toBeInstanceOf(GenericError);
        link.resume();
        expect(await link.ended).toBe('fin');
        expectTaken(link, taken);
        await sleep(NO_DOWN_WAIT);
        expect(downs).toEqual([{ isTakenOver: false }]);
        await adapter.stop();
      })(),
      (async () => {
        await using broker = await rawWsBrokerOf({ holdsAt: MEBIBYTE });
        const adapter = wsAdapterOf(broker, options);
        const { downs } = heardOf(adapter);

        await adapter.start();
        const link = broker.links[0]!;
        const { taken, unwritten } = await stallOf(adapter);

        link.socket.end();
        expect(await isTold(downs)).toBe(true);
        expect(await unwritten).toBeInstanceOf(GenericError);
        link.resume();
        await until(() => {
          return link.end.isFin || link.end.isReset;
        });
        expect(link.end).toEqual({ isFin: true, isReset: false });
        expectTaken(link, taken);
        await sleep(NO_DOWN_WAIT);
        expect(downs).toEqual([{ isTakenOver: false }]);
        await adapter.stop();
      })(),
    ]);
  });

  test('settles a stop of its MQTT link asked again with the one under way, its start refused meanwhile', async () => {
    const isRefused = async (adapter: IMqttBrokerAdapter): Promise<void> => {
      expect(await failureOf(adapter.start())).toMatchObject({
        message: 'the link of ada is up already',
      });
    };

    // (a) its DISCONNECT unwritten
    {
      await using peer = await createMqttScript({ isHalfOpen: true });
      const clock = createTestClock();
      const adapter = adapterOf(peer, {
        connectTimeout: 1_000,
        delivery: BROKER_DELIVERIES.AT_MOST_ONCE,
        [PLATFORM]: clock,
      });
      const { downs } = heardOf(adapter);
      const link = await linkUp({ adapter, script: peer });

      link.pause();
      await stallOf(adapter);

      const stop = watched(adapter.stop());

      await until(() => {
        return duesOn(clock).includes(1_000);
      });
      await clock.tickAsync(500);

      const again = watched(adapter.stop());

      await isRefused(adapter);
      await clock.tickAsync(499);
      await sleep(BOUND_WAIT);
      expect([stop.isSettled, again.isSettled]).toEqual([false, false]);
      await clock.tickAsync(1);
      expect(await isWithin(stop, LOSS_WAIT)).toBe(true);
      expect(await isWithin(again, LOSS_WAIT)).toBe(true);
      await sleep(NO_DOWN_WAIT);
      expect(downs).toEqual([]);
    }

    // (b) its DISCONNECT written, over TCP
    {
      await using peer = await createMqttScript({ isHalfOpen: true });
      const adapter = adapterOf(peer, { delivery: BROKER_DELIVERIES.AT_MOST_ONCE });
      const link = await linkUp({ adapter, script: peer });
      const stop = watched(adapter.stop());

      expect(await link.ended).toBe('fin');

      const again = watched(adapter.stop());

      await isRefused(adapter);
      await sleep(BOUND_WAIT);
      expect([stop.isSettled, again.isSettled]).toEqual([false, false]);
      link.end();
      expect(await isWithin(stop, LOSS_WAIT)).toBe(true);
      expect(await isWithin(again, LOSS_WAIT)).toBe(true);

      const next = await linkUp({ adapter, script: peer });

      expect(adapter.isLinked).toBe(true);
      next.end();
      await adapter.stop();
    }

    // (c) and over a WebSocket
    await using broker = await rawWsBrokerOf();
    const adapter = wsAdapterOf(broker, { delivery: BROKER_DELIVERIES.AT_MOST_ONCE });

    await adapter.start();
    const link = broker.links[0]!;
    const stop = watched(adapter.stop());

    await until(() => {
      return link.closes.length > 0;
    });

    const again = watched(adapter.stop());

    await isRefused(adapter);
    await sleep(BOUND_WAIT);
    expect([stop.isSettled, again.isSettled]).toEqual([false, false]);
    link.socket.write(closeFrameOf(1000));
    link.socket.end();
    expect(await isWithin(stop, LOSS_WAIT)).toBe(true);
    expect(await isWithin(again, LOSS_WAIT)).toBe(true);
    await adapter.start();
    expect(adapter.isLinked).toBe(true);
    broker.links[1]!.socket.destroy();
    await adapter.stop();
  });

  test('ends its MQTT stop at once where its link is lost while it waits for a message to be settled', async () => {
    const stopping = async (options?: Partial<IMqttBrokerAdapterOptions>) => {
      const peer = await createMqttScript({ isHalfOpen: true });
      const adapter = adapterOf(peer, options);
      const heard = heardOf(adapter);
      const link = await linkUp({ adapter, script: peer });

      link.write(inboxBytes(9));
      await until(() => {
        return heard.messages.length > 0;
      });

      const stop = watched(adapter.stop());

      await sleep(BOUND_WAIT);
      expect(stop.isSettled).toBe(false);

      return { ...heard, adapter, link, peer, stop };
    };

    await Promise.all([
      // * its broker's end, and a reset
      ...['end', 'cut'].map(async (loss) => {
        const { adapter, downs, link, peer, stop } = await stopping();
        await using _ = peer;

        link[loss as 'cut' | 'end']();
        expect(await isWithin(stop, LOSS_WAIT), loss).toBe(true);
        expect(adapter.unsettled).toBe(0);
        await sleep(NO_DOWN_WAIT);
        expect(downs).toEqual([]);
        expect(cmdsOf(link)).toEqual(['connect']);
      }),
      // * its broker's close over a WebSocket, and a message of text
      ...[closeFrameOf(1001), frameOf(0x1, BEAT)].map(async (loss) => {
        await using broker = await rawWsBrokerOf();
        const adapter = wsAdapterOf(broker);
        const { downs, messages } = heardOf(adapter);

        await adapter.start();
        const link = broker.links[0]!;

        link.socket.write(frameOf(0x2, inboxBytes(9)));
        await until(() => {
          return messages.length > 0;
        });

        const stop = watched(adapter.stop());

        await sleep(BOUND_WAIT);
        expect(stop.isSettled).toBe(false);
        link.socket.write(loss);
        expect(await isWithin(stop, LOSS_WAIT)).toBe(true);
        expect(adapter.unsettled).toBe(0);
        await sleep(NO_DOWN_WAIT);
        expect(downs).toEqual([]);
        expect(cmdsOf(link)).toEqual(['connect']);
      }),
      // * its broker's end behind more bytes than its stream takes: read once its first bound passed
      (async () => {
        const clock = createTestClock();
        const { downs, link, peer, stop } = await stopping({
          connectTimeout: 500,
          [PLATFORM]: clock,
        });
        await using _ = peer;

        link.write(FLOOD_PACKETS);
        link.end();
        await clock.tickAsync(499);
        await sleep(BOUND_WAIT);
        expect(stop.isSettled, 'its first bound').toBe(false);
        await clock.tickAsync(1);
        expect(await isWithin(stop, LOSS_WAIT)).toBe(true);
        await sleep(NO_DOWN_WAIT);
        expect(downs).toEqual([]);
      })(),
      // * a packet its client does not read, or its broker's DISCONNECT, behind that message, its
      // broker keeping the connection open
      ...[[...UNREADABLE], [0x36], [...TAKEN_OVER_BYTES]].map(async (bytes) => {
        const { adapter, downs, link, peer, stop } = await stopping();
        await using _ = peer;

        link.write(Uint8Array.from(bytes));
        expect(await isWithin(stop, LOSS_WAIT), String(bytes)).toBe(true);
        expect(adapter.unsettled).toBe(0);
        await sleep(NO_DOWN_WAIT);
        expect(cmdsOf(link)).toEqual(['connect']);
        expect(downs).toEqual([]);
      }),
    ]);
  });

  test('tells its MQTT link lost before it fails a pending subscription and publication (spec 15.24)', async () => {
    await using script = await createMqttScript();
    const adapter = adapterOf(script);
    const link = await linkUp({ adapter, script });
    const order: string[] = [];
    const down = Promise.withResolvers<void>();
    adapter.on('down', () => {
      order.push('down');
      down.resolve();
    });

    const subscribing = failureOf(adapter.subscribe(NAME)).then((failure) => {
      order.push('subscribe');
      return failure;
    });
    await link.next('subscribe');
    const publishing = failureOf(adapter.publish({ payload: Uint8Array.of(1), topic: INBOX })).then(
      (failure) => {
        order.push('publish');
        return failure;
      }
    );
    await link.next('publish');

    link.cut();
    const [subscriptionFailure, publicationFailure] = await Promise.all([
      subscribing,
      publishing,
      down.promise,
    ]);
    await adapter.stop();

    expect(subscriptionFailure).toMatchObject({ message: expect.stringContaining('went down') });
    expect(publicationFailure).toMatchObject({ message: expect.stringContaining('went down') });
    expect(order[0], JSON.stringify(order)).toBe('down');
    expect(order.slice(1).sort()).toEqual(['publish', 'subscribe']);
  });

  test('tells its MQTT link lost while stopping before pending operations fail and the stop settles (spec 15.24)', async () => {
    await using script = await createMqttScript();
    const adapter = adapterOf(script);
    const link = await linkUp({ adapter, script });
    const order: string[] = [];
    adapter.on('down', () => {
      order.push('down');
    });

    const subscribing = failureOf(adapter.subscribe(NAME)).then((failure) => {
      order.push('subscribe');
      return failure;
    });
    await link.next('subscribe');
    const publishing = failureOf(adapter.publish({ payload: Uint8Array.of(1), topic: INBOX })).then(
      (failure) => {
        order.push('publish');
        return failure;
      }
    );
    await link.next('publish');

    const stopping = adapter.stop().then(() => {
      order.push('stop');
    });

    link.cut();
    const [subscriptionFailure, publicationFailure] = await Promise.all([
      subscribing,
      publishing,
      stopping,
    ]);

    expect(subscriptionFailure).toMatchObject({ message: expect.stringContaining('went down') });
    expect(publicationFailure).toMatchObject({ message: expect.stringContaining('went down') });
    expect(order[0], JSON.stringify(order)).toBe('down');
    expect(order.slice(1, 3).sort()).toEqual(['publish', 'subscribe']);
    expect(order[3]).toBe('stop');
  });

  test('tells its down before a subscription without its SUBACK fails with its link as that link ends at its stop, refused by no DISCONNECT of 0x87 (spec 15.24, 15.27)', async () => {
    await Promise.all(
      [
        {
          code: 0x87,
          said: 'the link of ada was lost: DISCONNECT 0x87, Not authorized',
        },
        { code: 0x8e, said: 'the link of ada was taken over' },
        { code: undefined, said: 'the link of ada went down' },
      ].map(async ({ code, said }) => {
        await using peer = await createMqttScript();
        const adapter = adapterOf(peer);
        const { downs } = heardOf(adapter);
        const link = await linkUp({ adapter, script: peer });
        const order: string[] = [];

        adapter.on('down', () => {
          order.push('down');
        });

        const subscribing = failureOf(adapter.subscribe(NAME)).then((failure) => {
          order.push('subscribe');

          return failure;
        });

        await link.next('subscribe');

        const stopping = adapter.stop().then(() => {
          order.push('stop');
        });

        // * its UNSUBACK withheld, whose coming would have its stop ask its DISCONNECT
        await link.next('unsubscribe');

        if (code === undefined) {
          link.end();
        } else {
          link.write(Uint8Array.of(0xe0, 0x01, code));
        }

        expect(await subscribing).toMatchObject({
          message: expect.stringContaining(said),
          name: 'GenericError',
        });
        await stopping;
        expect(order, said).toEqual(['down', 'subscribe', 'stop']);
        expect(downs).toEqual([{ isTakenOver: code === 0x8e }]);
      })
    );
  });

  // docs/support.md, Differences, "What is asked of an MQTT 5 adapter between its CONNACK and its
  // start's end"
  test('sends in the order asked what it is asked to publish as soon as its MQTT link says it is up (spec 15.24)', async () => {
    await using peer = await createMqttScript();
    const adapter = adapterOf(peer);
    const starting = adapter.start();
    const link = await peer.link();

    link.send({ cmd: 'connack', properties: {}, reasonCode: 0, sessionPresent: false });
    await until(() => {
      return adapter.isLinked;
    });

    const publishing = [0, 1, 2, 3, 4, 5, 6, 7].map((index) => {
      return failureOf(adapter.publish({ payload: Uint8Array.of(index), topic: INBOX }));
    });
    const sent = (): number[] => {
      return link.packets.flatMap((packet) => {
        return packet.cmd === 'publish' ? [Number(packet.payload[0])] : [];
      });
    };

    await until(() => {
      return sent().length === 8;
    });
    expect(sent()).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    link.cut();
    await Promise.all(publishing);
    await starting;
  });

  test("fails by its MQTT link's loss, behind its down, an unsubscription without its UNSUBACK at its stop beside a subscription awaited, or lets it go at an UNSUBACK that comes by then (spec 15.26)", async () => {
    for (const isAnswered of [false, true]) {
      await using peer = await createMqttScript();
      const adapter = adapterOf(peer);
      const link = await linkUp({ adapter, script: peer });
      const order: string[] = [];

      adapter.on('down', () => {
        order.push('down');
      });

      const subscribing = failureOf(adapter.subscribe(NAME));

      await link.next('subscribe');

      const leaving = failureOf(adapter.unsubscribe(INBOX)).then((failure) => {
        order.push('unsubscribe');

        return failure;
      });
      const unsubscribe = await link.next('unsubscribe');
      const stopping = adapter.stop().then(() => {
        order.push('stop');
      });

      // * its stop's own, that of the subscription
      await link.next('unsubscribe');
      await sleep(BOUND_WAIT);
      expect(order).toEqual([]);

      if (isAnswered) {
        link.write(unsubackBytes(unsubscribe));
        expect(await leaving).toBeUndefined();
      }

      link.cut();
      await stopping;
      expect(order).toEqual(
        isAnswered ? ['unsubscribe', 'down', 'stop'] : ['down', 'unsubscribe', 'stop']
      );

      if (!isAnswered) {
        expect(await leaving).toMatchObject({ message: 'the link of ada went down' });
      }

      expect(await subscribing).toMatchObject({
        message: expect.stringContaining('the link of ada went down'),
      });
    }
  });

  test('settles its MQTT stop behind a subscription without its SUBACK and an unsubscription without its UNSUBACK, failed as stopped as its broker ends its side on the DISCONNECT (spec 15.26)', async () => {
    for (let round = 0; round < 20; round += 1) {
      await using peer = await createMqttScript();
      const adapter = adapterOf(peer);
      const { downs } = heardOf(adapter);
      const link = await linkUp({ adapter, script: peer });
      const order: unknown[] = [];

      void failureOf(adapter.subscribe(NAME)).then((failure) => {
        order.push(failure);
      });
      await link.next('subscribe');
      void failureOf(adapter.unsubscribe(INBOX)).then((failure) => {
        order.push(failure);
      });
      await link.next('unsubscribe');

      const stopping = adapter.stop();

      // * its stop's own, that of the subscription
      link.write(unsubackBytes(await link.next('unsubscribe')));
      await stopping;
      order.push('stop');
      expect(order).toEqual([
        expect.objectContaining({ message: 'the link of ada stopped' }),
        expect.objectContaining({ message: 'the link of ada stopped' }),
        'stop',
      ]);
      expect(downs).toEqual([]);
    }
  });

  test("sends its MQTT stop's DISCONNECT ahead of an UNSUBACK its application awaits, whose unsubscription fails at its own connectTimeout, or as stopped where its link ends first (spec 15.26, 15.27)", async () => {
    // * its broker's UNSUBACK behind that DISCONNECT, no word of it taken: its connectTimeout from its
    // UNSUBSCRIBE, or its link's end 5 seconds after its DISCONNECT
    for (const { connectTimeout, left, said } of [
      {
        connectTimeout: 2_000,
        left: 1_500,
        said: 'the subscription of ada to bead/s/interop had no UNSUBACK within 2000 ms, its connectTimeout',
      },
      { connectTimeout: 30_000, left: 5_000, said: 'the link of ada stopped' },
    ]) {
      await using peer = await createMqttScript({ isHalfOpen: true });
      const clock = createTestClock();
      const adapter = adapterOf(peer, { connectTimeout, [PLATFORM]: clock });
      const { downs } = heardOf(adapter);
      const link = await linkUp({ adapter, script: peer });
      const leaving = failureOf(adapter.unsubscribe(NAME));
      const leave = { isSettled: false };

      void leaving.then(() => {
        leave.isSettled = true;
      });

      const unsubscribe = await link.next('unsubscribe');

      await clock.tickAsync(500);

      const stop = watched(adapter.stop());

      // * its clock standing: no wait of its stop's ended
      await link.next('disconnect');
      link.write(unsubackBytes(unsubscribe));
      await until(() => {
        return duesOn(clock).includes(5_000);
      });
      await clock.tickAsync(left - 1);
      await sleep(BOUND_WAIT);
      expect(leave.isSettled, said).toBe(false);
      await clock.tickAsync(1);
      expect(await leaving).toMatchObject({ message: said });
      link.end();
      expect(await isWithin(stop, LOSS_WAIT)).toBe(true);
      expect(downs).toEqual([]);
    }
  });

  test('takes at its MQTT stop the word of an UNSUBACK behind a message its application has not settled, 0x00 or 0x87 (spec 15.26, 15.27)', async () => {
    for (const { code, said } of [
      { code: 0x00, said: undefined },
      {
        code: 0x87,
        said: expect.objectContaining({
          message: expect.stringMatching(
            /^the broker of ada refused to let the subscription to bead\/s\/interop go: 0x87/
          ),
        }),
      },
    ]) {
      await using peer = await createMqttScript();
      const adapter = adapterOf(peer);
      const { messages } = heardOf(adapter);
      const link = await linkUp({ adapter, script: peer });
      const leaving = failureOf(adapter.unsubscribe(NAME));
      const { messageId } = await link.next('unsubscribe');

      link.write(inboxBytes(9));
      await until(() => {
        return messages.length === 1;
      });

      const stop = watched(adapter.stop());

      link.write(Uint8Array.from(ackBytes(11, { codes: [code], identifier: messageId ?? 0 })));
      expect(await leaving).toEqual(said);
      expect(stop.isSettled, 'held by the message left unsettled').toBe(false);
      messages[0]?.settle();
      expect(await isWithin(stop, LOSS_WAIT)).toBe(true);
      expect(cmdsOf(link)).toEqual(['connect', 'unsubscribe', 'puback', 'disconnect']);
    }
  });

  test('lets a subscription go over MQTT on an UNSUBACK behind a message its application has not settled, and holds the one asked again behind it (spec 15.27)', async () => {
    await using peer = await createMqttScript();
    const adapter = adapterOf(peer, { connectTimeout: 2_000 });
    const { messages } = heardOf(adapter);
    const link = await linkUp({ adapter, script: peer });
    const subscribing = adapter.subscribe(NAME);

    await subackOf(link, 1);
    await subscribing;

    const leaving = adapter.unsubscribe(NAME);
    const unsubscribe = await link.next('unsubscribe');

    link.write(inboxBytes(9));
    await until(() => {
      return messages.length === 1;
    });
    link.write(unsubackBytes(unsubscribe));
    await leaving;

    // * a second let go behind that UNSUBACK, which MQTT.js still holds back, and a PINGRESP
    const other = failureOf(adapter.unsubscribe(INBOX));

    link.write(Buffer.concat([PINGRESP, unsubackBytes(await link.next('unsubscribe'))]));
    expect(await other).toBeUndefined();

    const again = adapter.subscribe(NAME);

    await subackOf(link, 1);
    await again;
    messages[0]?.settle();
    await link.next('puback');

    // * the one asked again let go at its stop: that UNSUBACK took the first alone
    expect(await unsubackedOf(link, adapter.stop())).toEqual(['bead/s/interop']);
  });

  // docs/support.md, Differences, "An UNSUBACK behind an MQTT 5 message not handed on yet"
  test('fails at its connectTimeout an unsubscription whose UNSUBACK comes behind an MQTT message not handed on yet, one before it left unsettled', async () => {
    await using peer = await createMqttScript();
    const adapter = adapterOf(peer, { connectTimeout: 1_000 });
    const { messages } = heardOf(adapter);
    const link = await linkUp({ adapter, script: peer });
    const leaving = failureOf(adapter.unsubscribe(NAME));
    const unsubscribe = await link.next('unsubscribe');

    link.write(Buffer.concat([inboxBytes(9), inboxBytes(10), unsubackBytes(unsubscribe)]));
    expect(await leaving).toMatchObject({
      message: expect.stringContaining('had no UNSUBACK within 1000 ms, its connectTimeout'),
    });
    expect(messages, 'the second held behind the first').toHaveLength(1);
    messages[0]?.settle();
    await until(() => {
      return messages.length === 2;
    });
    messages[1]?.settle();
    await adapter.stop();
  });

  const losesOnAcknowledgementProperties = async (type: 9 | 11, holdMessage: boolean) => {
    const cases = [
      { label: 'an undefined property', properties: [0x7f, 0x00] },
      { label: 'two Reason Strings', properties: [0x1f, 0x00, 0x00, 0x1f, 0x00, 0x00] },
      { label: 'a Reason String length past the packet', properties: [0x1f, 0x00, 0x05, 0x61] },
    ];

    for (const { label, properties } of cases) {
      await test.step(label, async () => {
        await using peer = await createMqttScript();
        const adapter = adapterOf(peer, { connectTimeout: 2_000 });
        const { downs, messages } = heardOf(adapter);
        const link = await linkUp({ adapter, script: peer });
        const asking = failureOf(type === 9 ? adapter.subscribe(NAME) : adapter.unsubscribe(NAME));
        const { messageId } = await link.next(type === 9 ? 'subscribe' : 'unsubscribe');

        if (holdMessage) {
          link.write(inboxBytes(9));
          await until(() => {
            return messages.length === 1;
          });
        }

        const codes = [type === 9 ? 0x01 : 0x00];
        link.write(
          Uint8Array.from(ackBytes(type, { codes, identifier: messageId ?? 0, properties }))
        );
        expect.soft(await asking, label).toMatchObject({
          message: expect.stringContaining(`the link of ${ID} went down: its broker sent`),
        });
        const closed = await closedWithin(link);
        expect.soft(closed, label).toBe(true);

        if (closed) {
          await until(() => {
            return downs.length === 1;
          });
          expect(cmdsOf(link)).not.toContain('disconnect');
        } else {
          link.end();
        }

        messages[0]?.settle();
        await adapter.stop();
      });
    }
  };

  test('loses its link on a SUBACK with malformed properties (spec 15.29)', async () => {
    await losesOnAcknowledgementProperties(9, false);
  });

  test('loses its link on a SUBACK with malformed properties behind an unsettled message (spec 15.29)', async () => {
    await losesOnAcknowledgementProperties(9, true);
  });

  test('loses its link on an UNSUBACK with malformed properties behind an unsettled message (spec 15.29)', async () => {
    await losesOnAcknowledgementProperties(11, true);
  });

  test('fails as stopped, no down told, what is left as its MQTT link is lost at its stop with no SUBACK nor PUBACK awaited, or once its DISCONNECT is asked (spec 15.24, 15.26)', async () => {
    await Promise.all([
      // * an unsubscription without its UNSUBACK
      (async () => {
        await using peer = await createMqttScript();
        const adapter = adapterOf(peer);
        const { downs } = heardOf(adapter);
        const link = await linkUp({ adapter, script: peer });
        const leaving = failureOf(adapter.unsubscribe(NAME));

        await link.next('unsubscribe');
        link.write(inboxBytes(9));
        await until(() => {
          return adapter.unsettled === 1;
        });

        const stop = watched(adapter.stop());

        await sleep(BOUND_WAIT);
        expect(stop.isSettled, 'held by the message left unsettled').toBe(false);
        link.cut();
        expect(await isWithin(stop, LOSS_WAIT)).toBe(true);
        expect(await leaving).toMatchObject({ message: 'the link of ada stopped' });
        expect(downs, 'its stop settled behind any').toEqual([]);
      })(),
      // * publications without their PUBACK, its DISCONNECT asked behind what its broker does not read
      (async () => {
        await using peer = await createMqttScript();
        const adapter = adapterOf(peer, { connectTimeout: 2_000 });
        const { downs } = heardOf(adapter);
        const link = await linkUp({ adapter, script: peer });

        link.pause();

        const publishing = Array.from({ length: 64 }, () => {
          return failureOf(adapter.publish({ payload: new Uint8Array(MEBIBYTE), topic: INBOX }));
        });
        const stop = watched(adapter.stop());

        // * past its first bound, within its DISCONNECT's
        await sleep(2_500);
        expect(stop.isSettled, 'its DISCONNECT unwritten').toBe(false);
        link.cut();
        expect(await isWithin(stop, LOSS_WAIT)).toBe(true);
        expect(await publishing.at(-1)).toMatchObject({ message: 'the link of ada stopped' });
        expect(downs, 'its stop settled behind any').toEqual([]);
      })(),
      // * a publication at most once left unwritten, its stop held by a message left unsettled
      (async () => {
        await using peer = await createMqttScript();
        const adapter = adapterOf(peer, { delivery: 'at-most-once' });
        const { downs } = heardOf(adapter);
        const link = await linkUp({ adapter, script: peer });

        link.write(inboxBytes(9));
        await until(() => {
          return adapter.unsettled === 1;
        });
        link.pause();

        const { unwritten } = await stallOf(adapter);
        const stop = watched(adapter.stop());

        await sleep(BOUND_WAIT);
        expect(stop.isSettled, 'held by the message left unsettled').toBe(false);
        link.cut();
        expect(await isWithin(stop, LOSS_WAIT)).toBe(true);
        expect(await unwritten).toMatchObject({ message: 'the link of ada stopped' });
        expect(downs, 'its stop settled behind any').toEqual([]);
      })(),
    ]);
  });

  test('ends its MQTT stop at once where its link is lost while it waits for a PUBACK, what it awaited failing with that loss', async () => {
    await Promise.all(
      [
        {
          lose: (link: IScriptedLink) => {
            link.end();
          },
          said: 'went down',
        },
        {
          lose: (link: IScriptedLink) => {
            link.cut();
          },
          said: 'went down',
        },
        {
          lose: (link: IScriptedLink) => {
            link.write(UNREADABLE);
          },
          said: 'went down',
        },
        // * its broker's DISCONNECT of 0x8E, its connection kept open
        {
          lose: (link: IScriptedLink) => {
            link.write(Uint8Array.from(TAKEN_OVER_BYTES));
          },
          said: 'was taken over',
        },
      ].map(async ({ lose, said }) => {
        await using peer = await createMqttScript({ isHalfOpen: true });
        const adapter = adapterOf(peer);
        const { downs } = heardOf(adapter);
        const link = await linkUp({ adapter, script: peer });
        const publishing = failureOf(
          adapter.publish({ payload: Uint8Array.of(1), topic: ['bead', 'i', 'bob'] })
        );

        await link.next('publish');

        const stop = watched(adapter.stop());

        await sleep(BOUND_WAIT);
        expect(stop.isSettled).toBe(false);
        lose(link);
        expect(await isWithin(stop, LOSS_WAIT)).toBe(true);
        expect(await publishing).toMatchObject({
          message: expect.stringContaining(`the link of ada ${said}`),
        });
        expect(downs).toEqual([{ isTakenOver: said === 'was taken over' }]);
        expect(cmdsOf(link)).not.toContain('disconnect');
      })
    );
  });

  // * a broker that stops reading from here on, a frame its link writes under way

  test("answers its broker's close over an MQTT WebSocket once the frame it is writing is written, and drops the packets queued behind it", async () => {
    await using broker = await rawWsBrokerOf({ holdsAt: MEBIBYTE });
    const adapter = wsAdapterOf(broker);
    const { downs } = heardOf(adapter);

    await adapter.start();
    const link = broker.links[0]!;

    // * one packet, several messages: MQTT.js writes it in pieces
    const single = adapter.publish({ payload: Uint8Array.of(1), topic: INBOX });

    await until(() => {
      return cmdsOf(link).includes('publish');
    });
    expect(link.frames.length - 1).toBeGreaterThan(1);
    link.socket.write(
      frameOf(0x2, pubackBytes(link.packets.at(-1)?.messageId ?? 0, REASON_SUCCESS))
    );
    expect(await single).toBe(BROKER_PUBLISHED.TAKEN);

    const hold = await holdOf({ adapter, link });
    const marker = failureOf(adapter.publish({ payload: MARKER, topic: INBOX }));

    await sleep(BOUND_WAIT);
    link.socket.write(closeFrameOf(1001, 'going away'));
    expect(await isTold(downs)).toBe(true);
    expect(await marker).toBeInstanceOf(GenericError);
    await Promise.all(hold.settling);
    expect(hold.taken).toEqual([]);

    link.resume();
    await until(() => {
      return link.end.isFin || link.end.isReset;
    });
    expectReadPastHold(link, { hold });
    expect(link.closes).toEqual([{ code: 1001, reason: 'going away' }]);
    expect(link.end).toEqual({ isFin: true, isReset: false });
    link.socket.end();
    await sleep(NO_DOWN_WAIT);
    expect(downs).toEqual([{ isTakenOver: false }]);
    await adapter.stop();
  });

  // * its marker given up behind the frame under way, at `delivery`
  const givesUpBehindAFrame = async (delivery: BrokerDelivery): Promise<void> => {
    await using broker = await rawWsBrokerOf({ holdsAt: MEBIBYTE, onClose: answerClose });
    const adapter = wsAdapterOf(broker, { delivery });
    const { downs } = heardOf(adapter);

    await adapter.start();
    const link = broker.links[0]!;
    const hold = await holdOf({ adapter, link });
    const givingUp = new AbortController();
    const marker = failureOf(
      adapter.publish({ payload: MARKER, signal: givingUp.signal, topic: INBOX })
    );

    await sleep(BOUND_WAIT);
    givingUp.abort();
    expect(await marker).toBeInstanceOf(CancelError);
    expect(await isTold(downs)).toBe(true);
    await Promise.all(hold.settling);

    link.resume();
    await until(() => {
      return link.end.isFin || link.end.isReset;
    });
    expectReadPastHold(link, { hold });
    expect(link.closes).toEqual([{ code: 1000, reason: '' }]);
    expect(link.end).toEqual({ isFin: true, isReset: false });
    await sleep(NO_DOWN_WAIT);
    expect(downs).toEqual([{ isTakenOver: false }]);
    await adapter.stop();
  };

  test('closes its MQTT WebSocket with 1000 once the frame it is writing is written when a publication at least once is given up, and drops the packets queued behind it', async () => {
    await givesUpBehindAFrame(BROKER_DELIVERIES.AT_LEAST_ONCE);
  });

  test('closes its MQTT WebSocket with 1000 once the frame it is writing is written when a publication at most once is given up before it is written, and drops the packets queued behind it', async () => {
    await givesUpBehindAFrame(BROKER_DELIVERIES.AT_MOST_ONCE);
  });

  test("answers its broker's close behind a ping over an MQTT WebSocket once the frame it is writing is written", async () => {
    await using broker = await rawWsBrokerOf({ holdsAt: MEBIBYTE });
    const adapter = wsAdapterOf(broker);
    const { downs } = heardOf(adapter);

    await adapter.start();
    const link = broker.links[0]!;
    const hold = await holdOf({ adapter, link });

    link.socket.write(Buffer.concat([frameOf(0x9, BEAT), closeFrameOf(1001, 'going away')]));
    expect(await isTold(downs)).toBe(true);

    link.resume();
    await until(() => {
      return link.end.isFin || link.end.isReset;
    });
    expectReadPastHold(link, { hold, pongs: 1 });
    expect(link.closes).toEqual([{ code: 1001, reason: 'going away' }]);
    // * its pong, then its answer, nothing between them
    expect(
      link.frames.slice(-2).map(({ opcode }) => {
        return opcode;
      })
    ).toEqual([0xa, 0x8]);
    link.socket.end();
    await sleep(NO_DOWN_WAIT);
    expect(downs).toEqual([{ isTakenOver: false }]);
    await adapter.stop();
  });

  test('ends its stop over an MQTT WebSocket once its connect timeout passed, its DISCONNECT unwritten behind the frame it is writing', async () => {
    await using broker = await rawWsBrokerOf({ holdsAt: MEBIBYTE });
    const clock = createTestClock();
    const adapter = wsAdapterOf(broker, { connectTimeout: 500, [PLATFORM]: clock });
    const { downs } = heardOf(adapter);

    await adapter.start();
    const link = broker.links[0]!;
    const hold = await holdOf({ adapter, link });
    const stop = watched(adapter.stop());

    // * its drain's bound, no PUBACK coming, then its DISCONNECT's
    await clock.tickAsync(500);
    await until(() => {
      return duesOn(clock).includes(500);
    });
    await clock.tickAsync(499);
    await sleep(BOUND_WAIT);
    expect(stop.isSettled).toBe(false);
    await clock.tickAsync(1);
    expect(await isWithin(stop, LOSS_WAIT)).toBe(true);
    await sleep(NO_DOWN_WAIT);
    expect(downs).toEqual([]);

    link.resume();
    await until(() => {
      return link.end.isFin || link.end.isReset;
    });
    expectReadPastHold(link, { hold, isCut: true });
    expect(link.closes).toEqual([]);
    expect(link.end).toEqual({ isFin: true, isReset: false });
  });

  test('closes its MQTT WebSocket with 1000 once the frame it is writing is written when the publication at most once it carries is given up', async () => {
    await using broker = await rawWsBrokerOf({ holdsAt: MEBIBYTE, onClose: answerClose });
    const adapter = wsAdapterOf(broker, { delivery: BROKER_DELIVERIES.AT_MOST_ONCE });
    const { downs } = heardOf(adapter);

    await adapter.start();
    const link = broker.links[0]!;
    const hold = await holdOf({ adapter, link });

    await sleep(BOUND_WAIT);

    const first = hold.firstUnsettled();

    hold.givingUp[first]!.abort();
    expect(await hold.settling[first]).toBeInstanceOf(CancelError);
    expect(await isTold(downs)).toBe(true);
    await Promise.all(hold.settling);

    link.resume();
    await until(() => {
      return link.end.isFin || link.end.isReset;
    });
    expectReadPastHold(link, { hold });
    expect(link.closes).toEqual([{ code: 1000, reason: '' }]);
    expect(link.end).toEqual({ isFin: true, isReset: false });
    await sleep(NO_DOWN_WAIT);
    expect(downs).toEqual([{ isTakenOver: false }]);
    await adapter.stop();
  });

  // * a ping before its marker is given up, or once its link is lost, and the pongs its broker reads
  const pingsBehindAFrame = async (options: { isLost: boolean; pongs: number }): Promise<void> => {
    await using broker = await rawWsBrokerOf({ holdsAt: MEBIBYTE, onClose: answerClose });
    const adapter = wsAdapterOf(broker);
    const { downs } = heardOf(adapter);

    await adapter.start();
    const link = broker.links[0]!;
    const hold = await holdOf({ adapter, link });
    const givingUp = new AbortController();
    const marker = failureOf(
      adapter.publish({ payload: MARKER, signal: givingUp.signal, topic: INBOX })
    );

    await sleep(BOUND_WAIT);

    if (!options.isLost) {
      link.socket.write(frameOf(0x9, BEAT));
      await sleep(BOUND_WAIT);
    }

    givingUp.abort();
    expect(await marker).toBeInstanceOf(CancelError);
    expect(await isTold(downs)).toBe(true);

    if (options.isLost) {
      link.socket.write(frameOf(0x9, BEAT));
    }

    await sleep(BOUND_WAIT);
    link.resume();
    await until(() => {
      return link.end.isFin || link.end.isReset;
    });
    expectReadPastHold(link, { hold, pongs: options.pongs });
    expect(link.closes).toEqual([{ code: 1000, reason: '' }]);
    expect(link.end).toEqual({ isFin: true, isReset: false });
    await sleep(NO_DOWN_WAIT);
    expect(downs).toEqual([{ isTakenOver: false }]);
    await adapter.stop();
  };

  test('closes its MQTT WebSocket with 1000 once the frame it is writing is written when a ping came behind it and a publication is given up', async () => {
    await pingsBehindAFrame({ isLost: false, pongs: 1 });
  });

  test("ends its MQTT WebSocket with no close where the frame it is writing is still unwritten 5 seconds after its broker's close", async () => {
    for (const elapsed of [4_999, 5_000]) {
      await using broker = await rawWsBrokerOf({ holdsAt: MEBIBYTE });
      const clock = createTestClock();
      const adapter = wsAdapterOf(broker, { [PLATFORM]: clock });
      const { downs } = heardOf(adapter);

      await adapter.start();
      const link = broker.links[0]!;
      const hold = await holdOf({ adapter, link });

      link.socket.write(closeFrameOf(1001, 'going away'));
      expect(await isTold(downs)).toBe(true);
      await until(() => {
        return duesOn(clock).includes(5_000);
      });
      expect(duesOn(clock)).toContain(5_000);
      await clock.tickAsync(elapsed);
      link.resume();
      await until(() => {
        return link.end.isFin || link.end.isReset;
      });
      expect(link.end.isFin || link.end.isReset).toBe(true);
      expectReadPastHold(link, { hold, isCut: elapsed === 5_000 });
      expect(link.closes, String(elapsed)).toEqual(
        elapsed === 5_000 ? [] : [{ code: 1001, reason: 'going away' }]
      );
      link.socket.end();
      await sleep(NO_DOWN_WAIT);
      expect(downs).toEqual([{ isTakenOver: false }]);
      await adapter.stop();
    }
  });

  test('answers a ping its broker sends over an MQTT WebSocket once its link is lost, its close waiting behind the frame it is writing', async () => {
    await pingsBehindAFrame({ isLost: true, pongs: 1 });
  });

  test('ends its stop at once over an MQTT WebSocket where its link is lost before its DISCONNECT is written, its close behind the frame it is writing', async () => {
    const losses = [
      closeFrameOf(1001, 'going away'),
      frameOf(0x2, UNREADABLE),
      frameOf(0x2, pubackBytes(1, 0x01)),
      // * a PUBLISH of QoS 1, which ends nothing, then its broker's close
      frameOf(0x2, inboxBytes(9)),
    ];

    await Promise.all(
      losses.map(async (loss, index) => {
        await using broker = await rawWsBrokerOf({ holdsAt: MEBIBYTE });
        const adapter = wsAdapterOf(broker, { delivery: BROKER_DELIVERIES.AT_MOST_ONCE });
        const { downs, messages } = heardOf(adapter);

        await adapter.start();
        const link = broker.links[0]!;
        const hold = await holdOf({ adapter, link });
        const stop = watched(adapter.stop());

        await sleep(BOUND_WAIT);
        expect(stop.isSettled).toBe(false);
        link.socket.write(loss);

        if (index === 3) {
          await sleep(BOUND_WAIT);
          expect(stop.isSettled, 'a PUBLISH is no loss').toBe(false);
          link.socket.write(closeFrameOf(1001, 'going away'));
        }

        expect(await isWithin(stop, LOSS_WAIT), String(index)).toBe(true);
        link.resume();
        await until(() => {
          return link.closes.length > 0;
        });
        link.socket.end();
        await until(() => {
          return link.end.isFin || link.end.isReset;
        });
        expectReadPastHold(link, { hold });
        expect(link.closes).toEqual([{ code: 1000, reason: '' }]);
        await sleep(NO_DOWN_WAIT);
        expect(downs).toEqual([]);
        expect(messages).toEqual([]);
      })
    );
  });

  test("hears its link's loss behind a ping over an MQTT WebSocket, a write its broker does not read under way", async () => {
    const options = { delivery: BROKER_DELIVERIES.AT_MOST_ONCE, keepAlive: 60_000 };
    const held = async () => {
      const broker = await rawWsBrokerOf({ holdsAt: MEBIBYTE });
      const adapter = wsAdapterOf(broker, options);
      const heard = heardOf(adapter);

      await adapter.start();
      const link = broker.links[0]!;

      await holdOf({ adapter, link });

      return { ...heard, adapter, broker, link };
    };

    await Promise.all([
      // (a) its link up, its broker ending its side with no close
      (async () => {
        const { adapter, broker, downs, link } = await held();
        await using _ = broker;

        link.socket.write(frameOf(0x9, BEAT));
        await sleep(100);
        link.socket.end();
        expect(await isTold(downs)).toBe(true);
        await sleep(NO_DOWN_WAIT);
        expect(downs).toEqual([{ isTakenOver: false }]);
        await adapter.stop();
      })(),
      // (b) its stop asked: its broker's close, a packet it cannot read, its broker's end
      ...[closeFrameOf(1001, 'going away'), frameOf(0x2, UNREADABLE), undefined].map(
        async (loss) => {
          const { adapter, broker, downs, link } = await held();
          await using _ = broker;
          const stop = watched(adapter.stop());

          await sleep(BOUND_WAIT);
          expect(stop.isSettled).toBe(false);
          link.socket.write(frameOf(0x9, BEAT));
          await sleep(100);

          if (loss === undefined) {
            link.socket.end();
          } else {
            link.socket.write(loss);
          }

          expect(await isWithin(stop, LOSS_WAIT)).toBe(true);
          await sleep(NO_DOWN_WAIT);
          expect(downs).toEqual([]);
        }
      ),
    ]);
  });

  test('drops what it reads over an MQTT WebSocket once its DISCONNECT is written, a packet it cannot read among it', async () => {
    await Promise.all(
      [UNREADABLE, Uint8Array.from(pubackBytes(UNUSED, 0x01)), Uint8Array.from(PAST_BYTES)].map(
        async (bytes) => {
          await using broker = await rawWsBrokerOf();
          const adapter = wsAdapterOf(broker);
          const { downs, messages } = heardOf(adapter);

          await adapter.start();
          const link = broker.links[0]!;
          const stop = watched(adapter.stop());

          await until(() => {
            return link.closes.length > 0;
          });
          expect(cmdsOf(link)).toEqual(['connect', 'disconnect']);
          expect(link.closes).toEqual([{ code: 1000, reason: '' }]);
          link.socket.write(frameOf(0x2, bytes));
          await sleep(BOUND_WAIT);
          expect(stop.isSettled, String(bytes[0])).toBe(false);
          link.socket.write(closeFrameOf(1000));
          link.socket.end();
          expect(await isWithin(stop, LOSS_WAIT)).toBe(true);
          await sleep(NO_DOWN_WAIT);
          expect(downs).toEqual([]);
          expect(messages).toEqual([]);
        }
      )
    );
  });

  test("reads on to its broker's close over an MQTT WebSocket once its link is lost, what its broker sends meanwhile dropped", async () => {
    // * a publication given up as it awaits its PUBACK, then a message left unsettled besides, 1 MiB
    // behind it
    for (const isHeld of [false, true]) {
      await using broker = await rawWsBrokerOf({
        onClose: (link) => {
          for (let index = 0; index < 3; index += 1) {
            link.socket.write(frameOf(0x2, INBOX_PUBLISH));
          }
        },
      });
      const adapter = wsAdapterOf(broker);
      const { downs, messages } = heardOf(adapter);

      await adapter.start();
      const link = broker.links[0]!;

      if (isHeld) {
        link.socket.write(Buffer.concat([frameOf(0x2, inboxBytes(9)), FLOOD]));
        await until(() => {
          return messages.length > 0;
        });
        await sleep(BOUND_WAIT);
      }

      const heard = messages.length;
      const givingUp = new AbortController();
      const publishing = failureOf(
        adapter.publish({ payload: Uint8Array.of(1), signal: givingUp.signal, topic: INBOX })
      );

      await until(() => {
        return cmdsOf(link).includes('publish');
      });
      givingUp.abort();
      expect(await publishing).toBeInstanceOf(CancelError);
      await until(() => {
        return link.closes.length > 0;
      });
      expect(link.closes).toEqual([{ code: 1000, reason: '' }]);

      const answeredAt = Date.now();

      link.socket.write(closeFrameOf(1000));
      link.socket.end();
      await until(() => {
        return link.end.isFin || link.end.isReset;
      });
      expect(Date.now() - answeredAt, String(isHeld)).toBeLessThan(LOSS_WAIT);
      expect(link.end).toEqual({ isFin: true, isReset: false });
      await sleep(NO_DOWN_WAIT);
      expect(messages).toHaveLength(heard);
      expect(downs).toEqual([{ isTakenOver: false }]);
      await adapter.stop();
    }
  });

  test('links over a WebSocket in Node from a one-file bundle that holds MQTT.js, no package beside it', async () => {
    await using broker = await wsBrokerOf();
    const folder = await mkdtemp(join(tmpdir(), 'bead-bundle-'));

    try {
      const outfile = join(folder, 'link.mjs');

      await build({
        // * MQTT.js is CommonJS, which asks Node's own modules by `require`
        banner: {
          js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
        },
        bundle: true,
        external: ['bufferutil', 'utf-8-validate'],
        format: 'esm',
        logLevel: 'silent',
        outfile,
        platform: 'node',
        stdin: {
          contents: `
            import { createMqttBrokerAdapter } from '../mqtt-broker-adapter';

            const adapter = createMqttBrokerAdapter({ id: 'ada', password: 'secret', url: process.argv[2] });

            await adapter.start();
            console.log(String(adapter.isLinked));
            await adapter.stop();
          `,
          loader: 'ts',
          resolveDir: fileURLToPath(new URL('.', import.meta.url)),
        },
      });

      const { stdout } = await promisify(execFile)(process.execPath, [outfile, broker.url], {
        cwd: folder,
        timeout: PATIENCE,
      });

      expect(stdout.trim()).toBe('true');
    } finally {
      await rm(folder, { force: true, recursive: true });
    }
  });
});

test.describe('createMqttBrokerAdapter, against a broker over MQTT 5', () => {
  // ! one at a time, and beside nothing else of the broker's: a second link of an id takes over,
  // and its groups link the cases' own users, so `test:mqtt` runs on one worker
  test.describe.configure({ mode: 'serial' });

  test('lets one member of a group go at its stop, a name the others serve still taken, and finds no subscriber for its inbox once it stopped, nor for the name once the last did (spec 15.21, 15.26)', async () => {
    test.skip(MQTT_URL === undefined && !IS_MQTT_REQUIRED, NO_BROKER);
    expect(MQTT_URL, NO_BROKER).toBeDefined();

    const [leaving, staying, caller] = GROUP_USERS.map((id) => {
      return createMqttBrokerAdapter({ id, password: MQTT_PASSWORD, url: MQTT_URL ?? '' });
    }) as [IMqttBrokerAdapter, IMqttBrokerAdapter, IMqttBrokerAdapter];
    const name = ['bead', 's', `stopping-${String(Date.now())}`];
    const payload = Uint8Array.of(1);
    const heard: number[] = [];

    // ! settled as it is taken, as the core does: MQTT.js's hook holds its packet pump until then
    leaving.on('message', (message) => {
      message.settle();
    });
    staying.on('message', (message) => {
      heard.push(message.payload[0] ?? 0);
      message.settle();
    });

    try {
      await Promise.all([staying.start(), caller.start()]);
      await staying.subscribe(name, { group: 'stopping' });

      // * at once after each stop, as the race the stop closes was
      for (let round = 0; round < 5; round += 1) {
        await leaving.start();
        await leaving.subscribe(['bead', 'i', leaving.id]);
        await leaving.subscribe(name, { group: 'stopping' });
        await leaving.stop();
        expect(
          await caller.publish({ payload, topic: ['bead', 'i', leaving.id] }),
          `its inbox, round ${String(round)}`
        ).toBe(BROKER_PUBLISHED.NO_SUBSCRIBER);
        expect(
          await caller.publish({ payload: Uint8Array.of(round), topic: name }),
          `the name, round ${String(round)}`
        ).toBe(BROKER_PUBLISHED.TAKEN);
      }

      // * each taken by the member that stays
      await until(() => {
        return heard.length === 5;
      });
      expect(heard).toEqual([0, 1, 2, 3, 4]);
      await staying.stop();
      expect(await caller.publish({ payload, topic: name })).toBe(BROKER_PUBLISHED.NO_SUBSCRIBER);
    } finally {
      for (const adapter of [leaving, staying, caller]) {
        await adapter.stop();
      }
    }
  });

  test("a group member's stop answers each OPEN that comes during it by another member or refuses it 503, none lost (spec 15.21)", async () => {
    test.skip(MQTT_URL === undefined && !IS_MQTT_REQUIRED, NO_BROKER);
    expect(MQTT_URL, NO_BROKER).toBeDefined();
    test.setTimeout(30_000);

    const broker = new URL(MQTT_URL ?? '');
    // * the stopping member a round trip of 300 ms away, as the window its stop closes was
    const relay = await createLinkRelay({
      delay: 150,
      host: broker.hostname,
      port: Number(broker.port),
    });
    const [stopping, twin, calling] = GROUP_USERS.map((id, index) => {
      return createBrokerParticipant({
        adapter: createMqttBrokerAdapter({
          id,
          password: MQTT_PASSWORD,
          url: index === 0 ? `mqtt://127.0.0.1:${String(relay.port)}` : (MQTT_URL ?? ''),
        }),
        devtools: false,
      });
    }) as [
      ReturnType<typeof createBrokerParticipant>,
      ReturnType<typeof createBrokerParticipant>,
      ReturnType<typeof createBrokerParticipant>,
    ];
    const name = `stopping-${String(Date.now())}`;
    const outcomes: string[] = [];
    // each connect's outcome: opened by a member, refused 503 by the stopping one, or lost
    const connectOnce = async (): Promise<void> => {
      const client = calling.client();

      try {
        await client.connect({ server: name, timeout: 3_000 });
        outcomes.push('opened');
        await client.disconnect();
      } catch (error) {
        const { message } = error as Error;

        outcomes.push(message.includes('503 busy') ? 'refused 503' : `lost: ${message}`);
      }
    };

    try {
      await stopping.server({ isInGroup: true, names: [name] }).start();
      await twin.server({ isInGroup: true, names: [name] }).start();
      await calling.start();

      for (let round = 0; round < 2; round += 1) {
        const connects: Promise<void>[] = [];
        const stop = { isSettled: false };
        const stopped = stopping.stop().then(() => {
          stop.isSettled = true;
        });

        // * a connect at once, then every 20 ms through its stop and a round trip past it
        while (!stop.isSettled) {
          connects.push(connectOnce());
          await sleep(20);
        }

        for (let after = 0; after < 15; after += 1) {
          connects.push(connectOnce());
          await sleep(20);
        }

        await stopped;
        await Promise.all(connects);
        await stopping.start();
      }
    } finally {
      for (const participant of [calling, twin, stopping]) {
        await participant[Symbol.asyncDispose]();
      }

      await relay[Symbol.asyncDispose]();
    }

    // * each answered: by another member, or refused 503 by the stopping one, none waiting out its
    // connect
    expect(
      outcomes.filter((outcome) => {
        return outcome.startsWith('lost');
      }),
      'none lost'
    ).toEqual([]);
    expect(outcomes.length, 'each connect made').toBeGreaterThan(20);
  });

  // [MQTT-6.0.0-2] lets a WebSocket message hold several packets: each held to its Maximum Packet
  // Size alone, on every side
  test('reads a WebSocket message of two packets past its Maximum Packet Size together, each within it', async () => {
    await using broker = await wsBrokerOf();
    const publish = generate(
      {
        cmd: 'publish',
        dup: false,
        payload: Buffer.alloc(680),
        qos: 0,
        retain: false,
        topic: `bead/i/${ID}`,
      },
      { protocolVersion: 5 }
    );
    const adapter = createMqttBrokerAdapter({
      id: ID,
      maximumPacketSize: 1_024,
      password: PASSWORD,
      url: broker.url,
    });
    const heard = heardOf(adapter);

    adapter.on('message', (message) => {
      message.settle();
    });
    expect(
      publish.length < 1_024 && publish.length * 2 > 1_024 + 14,
      `${String(publish.length)} bytes a packet`
    ).toBe(true);

    try {
      await adapter.start();
      // * one message of two PUBLISHes of 700 bytes or so each
      [...broker.broker.clients][0]?.send(Buffer.concat([publish, publish]));
      await until(() => {
        return heard.messages.length === 2;
      });
      expect([heard.messages.length, heard.downs]).toEqual([2, []]);
      expect(adapter.isLinked).toBe(true);
    } finally {
      await adapter.stop();
    }
  });

  test('reads a packet across two WebSocket messages whole (spec 15.25)', async () => {
    // * its CONNACK in two binary messages, split after its fixed header
    await using broker = await wsBrokerOf((socket) => {
      socket.send(Uint8Array.from(CONNACK_BYTES.slice(0, 2)));
      socket.send(Uint8Array.from(CONNACK_BYTES.slice(2)));
    });
    const adapter = createMqttBrokerAdapter({ id: ID, password: PASSWORD, url: broker.url });
    const { downs } = heardOf(adapter);

    try {
      await adapter.start();
      expect([adapter.isLinked, downs]).toEqual([true, []]);
    } finally {
      await adapter.stop();
    }
  });

  test("offers no extension in its WebSocket's upgrade to its broker, permessage-deflate among them", async () => {
    await using broker = await wsBrokerOf();
    const offered: unknown[] = [];
    const adapter = createMqttBrokerAdapter({ id: ID, password: PASSWORD, url: broker.url });

    broker.broker.on('connection', (_socket, request) => {
      offered.push(request.headers['sec-websocket-extensions']);
    });

    try {
      await adapter.start();
      expect(offered).toEqual([undefined]);
      expect(adapter.isLinked).toBe(true);
    } finally {
      await adapter.stop();
    }
  });

  // ! `ws` hands a message on once its last fragment came: its packet is judged at its Remaining
  // Length only then, where the C# and Rust sides judge it as its first fragment comes; a row of
  // docs/support.md
  test('loses its link on a WebSocket message holding a packet past its Maximum Packet Size once its last fragment came', async () => {
    await using broker = await wsBrokerOf();
    const adapter = createMqttBrokerAdapter({
      id: ID,
      maximumPacketSize: 1_024,
      password: PASSWORD,
      url: broker.url,
    });
    const { downs, messages } = heardOf(adapter);
    // * a PUBLISH of 2,003 bytes, its fixed header announcing a Remaining Length of 2,000
    const publish = generate(
      {
        cmd: 'publish',
        dup: false,
        payload: Buffer.alloc(1_987),
        qos: 0,
        retain: false,
        topic: `bead/i/${ID}`,
      },
      { protocolVersion: 5 }
    );

    expect([publish.length, [...publish.subarray(0, 3)]]).toEqual([2_003, [0x30, 0xd0, 0x0f]]);

    try {
      await adapter.start();

      const socket = [...broker.broker.clients][0];
      const read: Buffer[] = [];

      expect(socket).toBeDefined();
      if (socket === undefined) {
        throw new Error('the broker accepted no WebSocket');
      }
      socket.on('message', (data) => {
        read.push(nodeBufferOf(data));
      });

      const closed = once(socket, 'close');

      // its fixed header and its topic's first bytes, then the rest, one message of two fragments
      socket.send(publish.subarray(0, 8), { binary: true, fin: false });
      await sleep(100);
      expect([downs, adapter.isLinked], 'its first fragment held').toEqual([[], true]);
      socket.send(publish.subarray(8), { binary: true, fin: true });
      await until(() => {
        return downs.length > 0;
      });
      expect(downs).toEqual([{ isTakenOver: false }]);
      await closed;
      expect(
        read.filter((data) => {
          return data[0] === 0xe0;
        }),
        'no DISCONNECT'
      ).toEqual([]);
      expect(messages).toEqual([]);
      expect(adapter.isLinked).toBe(false);
    } finally {
      await adapter.stop();
    }
  });

  test('gives its WebSocket in Node a message bound of 100 MiB, or of its Maximum Packet Size where larger', async () => {
    await using broker = await wsBrokerOf();

    await withClients(async (clients) => {
      for (const maximumPacketSize of [1_024, LARGEST_PACKET_SIZE]) {
        const adapter = createMqttBrokerAdapter({
          id: ID,
          maximumPacketSize,
          password: PASSWORD,
          url: broker.url,
        });

        try {
          await adapter.start();
        } finally {
          await adapter.stop();
        }
      }

      // * `ws`'s own bound, 100 MiB, as its options reach MQTT.js, then the largest packet's
      expect(
        clients.map(({ options }) => {
          return options.wsOptions;
        })
      ).toEqual([
        {
          finishRequest: expect.any(Function),
          maxPayload: 104_857_600,
          perMessageDeflate: false,
        },
        {
          finishRequest: expect.any(Function),
          maxPayload: 268_435_460,
          perMessageDeflate: false,
        },
      ]);
      expect(LARGEST_PACKET_SIZE).toBe(268_435_460);
    });
  });

  // [MQTT-6.0.0-1] closes the link on a text message: MQTT.js reads its bytes, a row of docs/support.md
  test('begins no PUBACK its link ends behind over a WebSocket in Node, which writes a packet in several frames (spec 15.26)', async () => {
    await using broker = await wsBrokerOf();

    // * two messages, each settled as it is handed on, then what ends its link: its broker's
    // DISCONNECT, and a packet its client does not read
    for (const last of [TAKEN_OVER_BYTES, [0x00, 0x00]]) {
      const adapter = createMqttBrokerAdapter({ id: ID, password: PASSWORD, url: broker.url });
      const { downs, messages } = heardOf(adapter, { isSettling: true });

      await adapter.start();

      const socket = [...broker.broker.clients].at(-1);
      if (socket === undefined) {
        throw new Error('the broker accepted no WebSocket');
      }
      const received: Buffer[] = [];

      socket.on('message', (data) => {
        received.push(nodeBufferOf(data));
      });

      const closed = once(socket, 'close');

      socket.send(Uint8Array.from([...inboxBytes(1), ...inboxBytes(2), ...last]));
      await closed;
      expect(await isTold(downs)).toBe(true);
      expect([messages.length, received]).toEqual([2, []]);
      await adapter.stop();
    }
  });

  test('loses an MQTT WebSocket link on text that is not UTF-8', async () => {
    await using broker = await wsBrokerOf();
    const adapter = createMqttBrokerAdapter({ id: ID, password: PASSWORD, url: broker.url });
    const { downs, messages } = heardOf(adapter);
    try {
      await adapter.start();
      const socket = [...broker.broker.clients][0];
      expect(socket).toBeDefined();
      if (socket === undefined) {
        throw new Error('the broker accepted no WebSocket');
      }
      const received: Buffer[] = [];
      socket.on('message', (data) => {
        received.push(nodeBufferOf(data));
      });
      const closed = new Promise<number>((resolve) => {
        socket.once('close', (code) => {
          resolve(code);
        });
      });
      socket.send(Buffer.from([0xc3, 0x28]), { binary: false });
      expect(await closed).toBe(1007);
      await until(() => {
        return downs.length > 0;
      });
      expect(downs).toEqual([{ isTakenOver: false }]);
      expect(adapter.isLinked).toBe(false);
      expect(messages).toEqual([]);
      expect(received).toEqual([]);
    } finally {
      await adapter.stop();
    }
  });

  test('closes its MQTT WebSocket with 1000 on a text message, its link lost or its start failed (spec 15.25)', async () => {
    const message =
      'the link of ada went down: its broker sent a text WebSocket message, which MQTT never sends';

    // * a CONNACK, whose bytes are UTF-8, and an empty one
    for (const text of [CONNACK_BYTES, []]) {
      await using broker = await rawWsBrokerOf({
        isAnswered: false,
        onPacket: ({ socket }) => {
          // * a binary CONNACK behind it, which puts no link up
          socket.write(Buffer.concat([frameOf(0x1, text), frameOf(0x2, CONNACK_BYTES)]));
        },
      });
      const adapter = wsAdapterOf(broker);
      const { downs } = heardOf(adapter);

      expect(await failureOf(adapter.start())).toMatchObject({ message });
      expect(adapter.isLinked).toBe(false);

      const link = broker.links[0]!;

      await until(() => {
        return link.closes.length > 0;
      });
      expect(link.closes).toEqual([{ code: 1000, reason: '' }]);
      answerClose(link);
      await until(() => {
        return link.end.isFin;
      });
      expect(cmdsOf(link)).toEqual(['connect']);
      expect(downs).toEqual([]);
      await adapter.stop();
    }

    for (const text of [INBOX_PUBLISH, []]) {
      await using broker = await rawWsBrokerOf();
      const adapter = wsAdapterOf(broker);
      const { downs, messages } = heardOf(adapter);

      await adapter.start();

      const link = broker.links[0]!;
      const publishing = failureOf(adapter.publish({ payload: Uint8Array.of(1), topic: NAME }));

      await until(() => {
        return link.packets.length > 1;
      });
      link.socket.write(Buffer.concat([frameOf(0x1, text), frameOf(0x2, INBOX_PUBLISH)]));
      expect(await publishing).toMatchObject({ message });
      expect(await isTold(downs)).toBe(true);
      expect(downs).toEqual([{ isTakenOver: false }]);
      await until(() => {
        return link.closes.length > 0;
      });
      expect(link.closes).toEqual([{ code: 1000, reason: '' }]);

      // * what its broker still sends read and dropped, to its close: no reset
      for (let index = 0; index < 8; index += 1) {
        link.socket.write(frameOf(0x2, inboxBytes(9)));
        await sleep(10);
      }

      answerClose(link);
      await until(() => {
        return link.end.isFin || link.end.isReset;
      });
      expect(link.end).toEqual({ isFin: true, isReset: false });
      expect(messages).toEqual([]);
      expect(cmdsOf(link)).toEqual(['connect', 'publish']);
      await adapter.stop();
    }
  });

  // docs/support.md, "Differences": the other sides judge it at its first fragment
  test('loses its MQTT link on a text WebSocket message sent in two fragments', async () => {
    await using broker = await rawWsBrokerOf();
    const adapter = wsAdapterOf(broker);
    const { downs } = heardOf(adapter);

    await adapter.start();

    const link = broker.links[0]!;
    const [head, ...rest] = frameOf(0x1, BEAT);

    // * its FIN unset, then a continuation of no byte, its FIN set
    link.socket.write(Buffer.from([head! & 0x7f, ...rest]));
    await sleep(BOUND_WAIT);
    expect([adapter.isLinked, downs]).toEqual([true, []]);
    link.socket.write(frameOf(0x0));
    expect(await isTold(downs)).toBe(true);
    expect(downs).toEqual([{ isTakenOver: false }]);
    await adapter.stop();
  });

  test('keeps its MQTT link on a binary WebSocket message of no byte', async () => {
    await using broker = await rawWsBrokerOf({ onClose: answerClose });
    const adapter = wsAdapterOf(broker);
    const { downs, messages } = heardOf(adapter, { isSettling: true });

    await adapter.start();

    const link = broker.links[0]!;

    link.socket.write(
      Buffer.concat([frameOf(0x2), frameOf(0x2, INBOX_PUBLISH), frameOf(0x2), frameOf(0x2)])
    );
    await until(() => {
      return messages.length > 0;
    });
    await sleep(BOUND_WAIT);
    expect([adapter.isLinked, downs, messages.length]).toEqual([true, [], 1]);
    await adapter.stop();
    expect(cmdsOf(link)).toEqual(['connect', 'disconnect']);
  });

  test('carries a link over a WebSocket of subprotocol mqtt (spec 15.25)', async () => {
    test.skip(MQTT_WS_URL === undefined && !IS_MQTT_REQUIRED, NO_BROKER);
    expect(MQTT_WS_URL, NO_BROKER).toBeDefined();

    const adapter = createMqttBrokerAdapter({
      id: FIXTURE_USER,
      password: MQTT_PASSWORD,
      url: MQTT_WS_URL ?? '',
    });
    const inbox = ['bead', 'i', FIXTURE_USER];
    const kinds: unknown[] = [];

    // ! settled as it is taken, as the core does: MQTT.js's hook holds its packet pump until then
    adapter.on('message', (message) => {
      const read = readParcel(message.payload);

      kinds.push('parcel' in read ? read.parcel.kind : read);
      message.settle();
    });
    await adapter.start();

    try {
      await adapter.subscribe(inbox);

      const parcel = writeParcel({
        acceptor: Uint8Array.of(8, 7, 6, 5, 4, 3, 2, 1),
        kind: ParcelKind.RESET,
        opener: Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8),
        sequence: 0,
      });

      expect(await adapter.publish({ expiresAfter: 5_000, payload: parcel, topic: inbox })).toBe(
        BROKER_PUBLISHED.TAKEN
      );
      // * its PUBACK gone: a count read in its settle's own turn differs by side (docs/support.md)
      await until(() => {
        return kinds.length > 0 && adapter.unsettled === 0;
      });
      expect(kinds).toEqual([ParcelKind.RESET]);
      expect(adapter.unsettled).toBe(0);
      // an inbox no one reads is the broker's 0x10
      expect(await adapter.publish({ payload: parcel, topic: ['bead', 'i', 'nobody'] })).toBe(
        BROKER_PUBLISHED.NO_SUBSCRIBER
      );
    } finally {
      await adapter.stop();
    }
  });

  test('sends each WebSocket message to its broker as one binary frame, a burst past 64 KiB among them (spec 15.25)', async () => {
    test.skip(MQTT_WS_URL === undefined && !IS_MQTT_REQUIRED, NO_BROKER);
    expect(MQTT_WS_URL, NO_BROKER).toBeDefined();

    await using relay = await createFrameRelay(MQTT_WS_URL ?? '');
    const adapter = createMqttBrokerAdapter({
      id: FIXTURE_USER,
      password: MQTT_PASSWORD,
      url: relay.url,
    });
    const inbox = ['bead', 'i', FIXTURE_USER];
    const heard: Uint8Array[] = [];

    adapter.on('message', (message) => {
      heard.push(message.payload);
      message.settle();
    });
    await adapter.start();

    try {
      await adapter.subscribe(inbox);

      // * each the largest its broker takes, together past 64 KiB, all asked at once
      const size = adapter.maximumPayloadBytes(inbox);
      const payloads = Array.from({ length: Math.ceil(196_608 / size) }, (_, index) => {
        return new Uint8Array(size).fill(index);
      });

      expect(
        await Promise.all(
          payloads.map((payload) => {
            return adapter.publish({ payload, topic: inbox });
          })
        )
      ).toEqual(
        payloads.map(() => {
          return BROKER_PUBLISHED.TAKEN;
        })
      );
      await until(() => {
        return heard.length === payloads.length;
      });
      for (const [index, payload] of payloads.entries()) {
        const echoed = heard[index];
        expect(
          echoed === undefined ? undefined : Buffer.compare(echoed, payload),
          `echo ${String(index + 1)}`
        ).toBe(0);
      }
      expect(adapter.isLinked).toBe(true);
      // * what its client sent, each message one frame: none ends no message, none continues one
      expect(relay.frames.length).toBeGreaterThan(payloads.length);
      expect(unwholeOf(relay.frames)).toEqual([]);
    } finally {
      await adapter.stop();
    }
  });
});

// spec 13.4.2: a link to a host on the loopback, connected by Bead to the loopback itself
test.describe('createMqttBrokerAdapter, on the loopback', () => {
  test("reaches a localhost name on the loopback whatever the platform's resolver answers, over TCP", async () => {
    await using script = await createMqttScript();
    using resolver = replaceResolver();
    const adapter = createMqttBrokerAdapter({
      id: ID,
      password: PASSWORD,
      url: script.url.replace('127.0.0.1', PROBE),
    });
    const { connect } = await linkUp({ adapter, script });

    expect([connect.cmd, resolver.asked]).toEqual(['connect', []]);
    await adapter.stop();
  });

  test("reaches a localhost name on the loopback whatever the platform's resolver answers, over a WebSocket", async () => {
    await using server = await startHeard();
    using resolver = replaceResolver();
    const adapter = createMqttBrokerAdapter({
      connectTimeout: 2_000,
      id: ID,
      password: PASSWORD,
      url: `ws://${PROBE}:${String(server.port)}/mqtt`,
    });

    // * its upgrade refused, which reached the loopback by its name, and says nothing of it
    const refused = await failureOf(adapter.start());

    expect(refused).toBeInstanceOf(GenericError);
    expect((refused as GenericError).message).not.toContain('no resolver asked');
    expect([
      resolver.asked,
      server.heard.map(({ host }) => {
        return host;
      }),
    ]).toEqual([[], [`${PROBE}:${String(server.port)}`]]);
  });

  test("says nothing of the loopback once a localhost name's connect opened a socket", async () => {
    // * a port nothing listens on, its connect refused at both addresses, then a socket that opened
    // and closed unanswered
    await using closed = await closedPort();
    await using dropping = await startDropping();
    using resolver = replaceResolver();
    const messages: string[] = [];

    for (const port of [closed.port, dropping.port]) {
      const adapter = createMqttBrokerAdapter({
        connectTimeout: 2_000,
        id: ID,
        password: PASSWORD,
        url: `mqtt://${PROBE}:${String(port)}`,
      });
      const failure = await failureOf(adapter.start());

      expect(failure).toBeInstanceOf(GenericError);
      messages.push((failure as GenericError).message);
    }

    expect(
      messages.map((message) => {
        return message.includes(
          `${PROBE} names the loopback: connected to 127.0.0.1 and ::1, no resolver asked`
        );
      })
    ).toEqual([true, false]);
    expect(resolver.asked).toEqual([]);
  });

  // spec 13.4; the WHATWG URL Standard, host parsing
  test('connects a host written 127.0.0.1. or 127.1 to the loopback, asking no resolver, and names it 127.0.0.1', async () => {
    // * over TLS, its broker's certificate naming 127.0.0.1 alone: the host it read is the one its
    // handshake checked
    await using script = await createMqttScript({
      tls: { cert: PKI.addressedServer, key: PKI.addressedServerKey },
    });
    const { port } = new URL(script.url);
    using resolver = watchResolver();

    for (const written of ['127.0.0.1.', '127.1']) {
      const adapter = createMqttBrokerAdapter({
        id: ID,
        password: PASSWORD,
        tls: { authorities: PKI.root },
        url: `mqtts://${written}:${port}`,
      });
      const { connect } = await linkUp({ adapter, script });

      expect([written, connect.cmd, adapter.isSecure]).toEqual([written, 'connect', true]);
      await adapter.stop();
    }

    expect(resolver.asked).toEqual([]);
  });

  // spec 13.4, 15.39; RFC 6066 §3
  test('links over TLS naming its broker without its final dot', async () => {
    await using script = await createMqttScript();
    // * `localhost.` is off the loopback, so a resolver is asked, which answers the loopback
    using resolver = replaceResolver('127.0.0.1');
    const { port } = new URL(script.url);
    const adapterTo = (host: string, frontPort: number) => {
      return createMqttBrokerAdapter({
        id: ID,
        password: PASSWORD,
        tls: { authorities: PKI.root },
        url: `mqtts://${host}:${String(frontPort)}`,
      });
    };

    // * the leaf names `localhost` alone, which the handshake checked
    {
      await using front = await createTlsFront(Number(port), { serves: 'named' });
      const adapter = adapterTo('localhost.', front.port);
      const { connect } = await linkUp({ adapter, script });

      await adapter.stop();
      expect([connect.cmd, resolver.asked, front.serverNames]).toEqual([
        'connect',
        ['localhost.'],
        ['localhost'],
      ]);
    }

    // * a name the leaf does not hold refused on it, no CONNECT reaching the broker
    {
      await using front = await createTlsFront(Number(port), { serves: 'named' });
      const refused = await failureOf(adapterTo('other.localhost.', front.port).start());

      await front.ended(1);
      expect([
        refused instanceof GenericError,
        codesOf(refused).includes('ERR_TLS_CERT_ALTNAME_INVALID'),
        front.serverNames,
        front.piped,
      ]).toEqual([true, true, ['other.localhost'], 0]);
    }
  });

  // spec 13.4, 15.39; RFC 6066 §3
  test('links over a secure WebSocket naming its broker without its final dot', async () => {
    await using broker = await wsBrokerOf();
    using resolver = replaceResolver('127.0.0.1');
    const { port } = new URL(broker.url);
    const adapterTo = (host: string, frontPort: number) => {
      return createMqttBrokerAdapter({
        id: ID,
        password: PASSWORD,
        tls: { authorities: PKI.root },
        url: `wss://${host}:${String(frontPort)}/mqtt`,
      });
    };

    // * the leaf names `localhost` alone, which the handshake checked, and the upgrade's Host keeps
    // the dot
    {
      await using front = await createTlsFront(Number(port), { serves: 'named' });
      const adapter = adapterTo('localhost.', front.port);

      try {
        await adapter.start();
        expect([(await broker.captured).host, resolver.asked, front.serverNames]).toEqual([
          `localhost.:${String(front.port)}`,
          ['localhost.'],
          ['localhost'],
        ]);
      } finally {
        await adapter.stop();
      }
    }

    // * a name the leaf does not hold refused on it, no upgrade reaching the broker
    {
      await using front = await createTlsFront(Number(port), { serves: 'named' });
      const refused = await failureOf(adapterTo('other.localhost.', front.port).start());

      await front.ended(1);
      expect([
        refused instanceof GenericError,
        codesOf(refused).includes('ERR_TLS_CERT_ALTNAME_INVALID'),
        front.serverNames,
        front.piped,
      ]).toEqual([true, true, ['other.localhost'], 0]);
    }
  });

  // spec 13.4; RFC 3696 §2
  test('refuses a host the URL Standard fails on, foo.123 or x%20.localhost, before any socket opens', () => {
    using resolver = watchResolver();

    for (const host of ['foo.123', 'x%20.localhost']) {
      for (const scheme of ['mqtt', 'mqtts']) {
        expect(() => {
          return createMqttBrokerAdapter({ id: ID, url: `${scheme}://${host}:1883` });
        }).toThrow(
          new ProgrammerError(
            'an MQTT 5 broker is reached by a URL of mqtt, mqtts, ws or wss naming its host'
          )
        );
      }
    }

    expect(resolver.asked).toEqual([]);
  });

  test("sends nothing through the platform's proxy to a host on the loopback", async () => {
    await using script = await createMqttScript();
    const proxied: number[] = [];
    const proxy = createServer((socket) => {
      proxied.push(socket.remotePort ?? 0);
      socket.destroy();
    });

    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');

    const { MQTTJS_SOCKS_PROXY: previous } = process.env;

    // * the proxy MQTT.js reads from its environment, for every link it connects itself
    process.env['MQTTJS_SOCKS_PROXY'] =
      `socks5h://127.0.0.1:${String((proxy.address() as AddressInfo).port)}`;

    try {
      for (const named of ['127.0.0.1', PROBE]) {
        const adapter = createMqttBrokerAdapter({
          id: ID,
          password: PASSWORD,
          url: script.url.replace('127.0.0.1', named),
        });

        await linkUp({ adapter, script });
        await adapter.stop();
      }

      expect(proxied).toEqual([]);

      // a host off the machine goes through it
      const away = createMqttBrokerAdapter({
        connectTimeout: 2_000,
        id: ID,
        url: 'mqtt://bead.invalid:1883',
      });

      expect(await failureOf(away.start())).toBeInstanceOf(GenericError);
      expect(proxied.length).toBe(1);
    } finally {
      if (previous === undefined) {
        delete process.env['MQTTJS_SOCKS_PROXY'];
      } else {
        process.env['MQTTJS_SOCKS_PROXY'] = previous;
      }

      proxy.close();
    }
  });
});
