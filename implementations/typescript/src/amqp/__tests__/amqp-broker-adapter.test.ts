// ── AMQP broker adapter ───────────────────────────────────────────────────────

// The adapter over rhea against a scripted AMQP 1.0 peer, which reads each session, link, message
// and management request as it goes and answers each itself; and links through the RabbitMQ
// `BEAD_AMQP_URL` names. The C# side's `AmqpBrokerAdapterTests` play the same sentences.

// dependencies

import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { type AddressInfo, createConnection, createServer, Socket } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, test } from '@playwright/test';
import rhea, { type Delivery, type EventContext } from 'rhea';
import type { Connection, Container, Receiver, Sender, Session } from '../endpoints';
import { createBrokerTransportServer } from '../../broker/broker-transport-server';
import { createLinkRelay, type ILinkRelay } from '../../net/__tests__/link-relay';
import { TLS_FIXTURE } from '../../net/__tests__/tls-fixture';
import { requestOf } from '../management';
import {
  createAmqpBrokerAdapter,
  type IAmqpBrokerAdapter,
  type IAmqpBrokerAdapterOptions,
  MAXIMUM_MESSAGE_SIZE,
  TRANSPORT_AMQP,
} from '../amqp-broker-adapter';
import { encodeMessage, largestPayload, LARGEST_UINT } from '../messages';
import { ParcelKind, readParcel, writeParcel } from '../../broker/parcel';
import { BrokerDeniedError } from '../../broker/broker-denied-error';
import { createBrokerParticipant } from '../../broker/broker-participant';
import { BROKER_DELIVERIES, BROKER_PUBLISHED } from '../../transport/constants';
import { CancelError, GenericError, ProgrammerError } from '../../transport/errors';
import { PLATFORM } from '../../runtime/clock';
import type { BrokerTopic, IBrokerDown, IBrokerMessage } from '../../transport/types';
import {
  createAmqpScript,
  type IAmqpScript,
  type IAmqpScriptedLink,
  type IScriptedAttach,
} from './script';
import {
  closedPort,
  PROBE,
  replaceResolver,
  startDropping,
  watchResolver,
} from '../../net/__tests__/loopbacks-fixtures';
import { createTlsFront, PKI } from '../../net/__tests__/tls-front';
import { createTestClock, duesOn } from '../../transport/__tests__/fixtures';

// constants

const ID = 'ada';
const INBOX = Object.freeze(['bead', 'i', ID]);
const INBOX_QUEUE = '/queues/bead.i.ada';
const NAME = Object.freeze(['bead', 's', 'interop']);
const NAME_QUEUE = '/queues/bead.s.interop';
const OTHER = Object.freeze(['bead', 's', 'other']);
const OTHER_QUEUE = '/queues/bead.s.other';
const PEER_EXCHANGE = '/exchanges/bead/bead.i.peer';
const PASSWORD = 'secret';

// the words that refuse a password in the clear off the machine, and a URL's user information
const IN_THE_CLEAR =
  'a password crosses off the machine under TLS or over a leg secured elsewhere: link over amqps, or to a host on the loopback, or say its leg is secured elsewhere';
const USER_INFORMATION =
  "a broker's URL holds no user information: its id is its user, and its password its own";
// a secret a URL's user information holds, which no refusal names
const SECRET = 'probe-secret-7f3a';

// the fixture's certificate as a client's, under its key
const CERTIFIED = Object.freeze({ certificate: TLS_FIXTURE.cert, key: TLS_FIXTURE.key });

// the body sections rhea writes, which its typings leave untyped
const SECTIONS = rhea.message as unknown as Record<
  'data_section' | 'data_sections' | 'sequence_section',
  (content: unknown) => unknown
>;

// the RabbitMQ the fixture's twins play against, where one is given, and the run's password
const AMQP_URL = process.env['BEAD_AMQP_URL'];
const AMQP_PASSWORD = process.env['BEAD_AMQP_PASSWORD'] ?? '';
const AMQP_TLS_URL = process.env['BEAD_AMQP_TLS_URL'];
const IS_AMQP_REQUIRED = process.env['BEAD_AMQP_REQUIRED'] === '1';
const NO_BROKER = 'no broker: BEAD_AMQP_URL is not set (node tools/amqp-broker.mjs start)';
// the user that reads what its broker's queues are, granted nothing a participant is
const FIXTURE_USER = 'fixture';

// helpers

/** An adapter of `ID` to `script`, its password `PASSWORD` unless a provider or a certificate is told. */
const adapterOf = (
  script: IAmqpScript,
  options?: Partial<IAmqpBrokerAdapterOptions>
): IAmqpBrokerAdapter => {
  const password =
    options?.passwordProvider === undefined && options?.tls === undefined ? PASSWORD : undefined;

  return createAmqpBrokerAdapter({ id: ID, password, url: script.url, ...options });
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
const builtRefusalOf = (options: IAmqpBrokerAdapterOptions): string => {
  const refusal = refusalOf(() => {
    return createAmqpBrokerAdapter(options);
  });

  expect(refusal).toBeInstanceOf(ProgrammerError);

  return (refusal as Error).message;
};

/** `adapter` started, its link the script's next. */
const linkUp = async ({
  adapter,
  script,
}: {
  adapter: IAmqpBrokerAdapter;
  script: IAmqpScript;
}): Promise<IAmqpScriptedLink> => {
  const starting = adapter.start();
  const link = await script.link();

  await starting;

  return link;
};

/** `adapter` started and its inbox held, its link the script's next. */
const inboxUp = async (scripted: {
  adapter: IAmqpBrokerAdapter;
  script: IAmqpScript;
}): Promise<IAmqpScriptedLink> => {
  const link = await linkUp(scripted);

  await scripted.adapter.subscribe(INBOX);

  return link;
};

/** The messages and the downs `adapter` tells, as they come. */
const heardOf = (adapter: IAmqpBrokerAdapter) => {
  const messages: IBrokerMessage[] = [];
  const downs: IBrokerDown[] = [];

  adapter.on('message', (message) => {
    messages.push(message);
  });
  adapter.on('down', (down) => {
    downs.push(down);
  });

  return { downs, messages };
};

/** Polls `isDone` on the real clock until it holds, within `within` milliseconds. */
const until = async (isDone: () => boolean, within = 5_000): Promise<void> => {
  const deadline = Date.now() + within;

  while (!isDone() && Date.now() < deadline) {
    await sleep(5);
  }
};

/** The credit a script's sender holds, as its peer's FLOW last gave it. */
const creditOf = (sender: Sender): number => {
  return (sender as unknown as { credit: number }).credit;
};

/** The script's sender of the adapter's receiver of `address`, its credit come. */
const senderOf = async (link: IAmqpScriptedLink, address: string): Promise<Sender> => {
  const { link: sender } = await link.attachOf(address, { role: 'receiver' });

  await until(() => {
    return (sender as Sender).sendable();
  });

  return sender as Sender;
};

/** A message of one Data section of `payload`, as a broker delivers one. */
const dataOf = (payload: Uint8Array) => {
  return { body: SECTIONS.data_section(Buffer.from(payload)) };
};

/** The outcome a delivery was settled with, as its peer said it: `accepted`, … or none yet. */
const outcomeOf = (delivery: Delivery): string | undefined => {
  return (delivery.remote_state as { constructor?: { composite_type?: string } } | undefined)
    ?.constructor?.composite_type;
};

/** The kinds of the parcels the adapter published to `address`, in their order. */
const kindsTo = (link: IAmqpScriptedLink, address: string): number[] => {
  return link.deliveries
    .filter(({ message }) => {
      return message.to === address;
    })
    .map(({ message }) => {
      return (message.body as { content: Uint8Array }).content[1] ?? 0;
    });
};

const attachesOf = (
  link: IAmqpScriptedLink,
  { address, role }: { address: string | undefined; role: 'receiver' | 'sender' }
): IScriptedAttach[] => {
  return link.attaches.filter((attach) => {
    return attach.address === address && attach.role === role;
  });
};

/** Credit to each sender of the adapter's parcels, for ten more. */
const creditParcels = (link: IAmqpScriptedLink): void => {
  for (const attach of attachesOf(link, { address: undefined, role: 'sender' })) {
    link.grantCredit(attach, 10);
  }
};

/** A publication's outcome, or what refused it. */
const settledOf = (pending: Promise<unknown>): Promise<unknown> => {
  return pending.then(
    (value) => {
      return value;
    },
    (error: unknown) => {
      return error instanceof Error ? error : new Error(String(error));
    }
  );
};

/** How `pending` settled, read as it stands: its value, `done` for none, or its refusal's words. */
const watchedOf = (pending: Promise<unknown>) => {
  const watched: { said: unknown } = { said: undefined };

  void settledOf(pending).then((settled) => {
    watched.said = settled instanceof Error ? settled.message : (settled ?? 'done');
  });

  return watched;
};

/** What `pending` settled with, within a second of it: what is done at once. */
const atOnce = (pending: Promise<unknown>): Promise<unknown> => {
  return Promise.race([settledOf(pending), sleep(1_000, 'not at once')]);
};

/**
 * Three seconds of real time, in which what must not happen would: past the two seconds of spec
 * 15.12, Node's one-second check and a server's heartbeat.
 */
const silence = (): Promise<void> => {
  return sleep(3_000);
};

const nameOf = (name: string): BrokerTopic => {
  return ['bead', 's', name];
};

const queueOf = (name: string): string => {
  return `/queues/bead.s.${name}`;
};

/** An adapter up under a scripted broker's channel-max of `channelMax`, holding each of `names`. */
const narrowUp = async ({
  channelMax,
  connectTimeout = 10_000,
  names,
}: {
  channelMax: number;
  connectTimeout?: number;
  names: readonly string[];
}) => {
  const script = await createAmqpScript({ channelMax });
  const adapter = adapterOf(script, { connectTimeout });
  const { downs } = heardOf(adapter);
  const link = await inboxUp({ adapter, script });

  for (const name of names) {
    await adapter.subscribe(nameOf(name));
  }

  return {
    adapter,
    downs,
    link,
    script,
    /** Detaches the adapter's last sender to inboxes: its session's END follows. */
    detachSender: () => {
      const [first, , ...later] = attachesOf(link, { address: undefined, role: 'sender' });

      (later.at(-1) ?? first)?.link.close({ condition: 'amqp:not-found' });
    },
    holdEnds: () => {
      script.policy.end = () => {
        return 'hold';
      };
    },
    /** Each END read from here on answered: those held already stay held. */
    answerEnds: () => {
      script.policy.end = () => {
        return 'answer';
      };
    },
    /** The highest channel the adapter began a session on. */
    highest: () => {
      return Math.max(
        ...link.sessions.map((session) => {
          return (session as unknown as { remote: { channel: number } }).remote.channel;
        })
      );
    },
    publish: () => {
      return adapter.publish({ payload: Uint8Array.of(1), topic: ['bead', 'i', 'peer'] });
    },
    [Symbol.asyncDispose]: async () => {
      script.policy.end = () => {
        return 'answer';
      };
      link.releaseEnds();
      await adapter.stop();
      await script[Symbol.asyncDispose]();
    },
  };
};

// ── against a broker ──

/** A connection of rhea's to the broker at `url` as `user`, its OPEN answered. */
const brokerConnectionOf = async (url: string, user: string): Promise<Connection> => {
  const parsed = new URL(url);
  const container: Container = rhea.create_container({ id: `test-${user}` });

  container.on('error', () => {
    // read where it is held
  });

  const connection: Connection = container.connect({
    host: parsed.hostname,
    password: AMQP_PASSWORD,
    port: Number(parsed.port),
    reconnect: false,
    username: user,
  });

  connection.on('disconnected', () => {
    // read where it is held
  });
  await once(connection, 'connection_open');

  return connection;
};

/** Whether the broker at `url` holds the queue `name`, as its management answers the fixture user. */
const holdsQueue = async (url: string, name: string): Promise<boolean> => {
  const connection = await brokerConnectionOf(url, FIXTURE_USER);

  try {
    const { status } = await requestOf(connection, {
      method: 'GET',
      path: `/queues/${encodeURIComponent(name)}`,
    });

    return status === 200;
  } finally {
    connection.close();
  }
};

/** A relay of the test's own in front of the broker at `url`, each chunk held `delay` ms each way. */
const relayTo = (url: string, options?: { delay?: number }): Promise<ILinkRelay> => {
  const parsed = new URL(url);

  return createLinkRelay({
    delay: options?.delay ?? 0,
    host: parsed.hostname,
    port: Number(parsed.port),
  });
};

/** The fixture's broker, or the skip that says none is given. */
const brokerUrl = (): string => {
  test.skip(AMQP_URL === undefined && !IS_AMQP_REQUIRED, NO_BROKER);
  expect(AMQP_URL, NO_BROKER).toBeDefined();

  return AMQP_URL ?? '';
};

// definition

test.describe('createAmqpBrokerAdapter', () => {
  test('refuses an AMQP 1.0 id that is no token', async () => {
    for (const id of ['', 'a\0b', 'a'.repeat(65), 'a'.repeat(65_536), 'a.b', 'é', 'a b']) {
      expect(builtRefusalOf({ id, url: 'amqp://127.0.0.1', password: PASSWORD })).toBe(
        "an AMQP 1.0 adapter's id is the user its broker authenticates, a token of base64url's alphabet, 1 to 64 characters"
      );
    }
    for (const id of ['ada', 'a'.repeat(64), 'A-_0']) {
      const adapter = createAmqpBrokerAdapter({ id, url: 'amqp://127.0.0.1', password: PASSWORD });

      expect(adapter.id).toBe(id);
      await adapter.stop();
    }
  });

  // spec 13.4, 15.26
  test('refuses an AMQP 1.0 URL whose host is no host name as it is built, as -a.example', () => {
    const words = 'an AMQP 1.0 broker is reached by a URL of amqp or amqps naming its host';

    for (const scheme of ['amqp', 'amqps']) {
      for (const host of ['-a.example', `${'a'.repeat(64)}.example`]) {
        const error = refusalOf(() => {
          return createAmqpBrokerAdapter({ id: ID, url: `${scheme}://${host}` });
        });

        expect(
          [error instanceof ProgrammerError, (error as Error).message, (error as Error).cause],
          host
        ).toEqual([true, words, undefined]);
      }
    }
  });

  test('refuses an AMQP 1.0 URL in words that name nothing of it', async () => {
    const words = 'an AMQP 1.0 broker is reached by a URL of amqp or amqps naming its host';
    const urls = [
      'http://sentinel.example/p?token=sentinel#sentinel',
      'unknown://sentinel.example/',
      'sentinel.example:1883',
      'localhost:1883',
      'ada:pw＠sentinel.example',
      'amqp:127.0.0.1',
      'amqp:/127.0.0.1',
      'amqp://',
      'amqp://sentinel.example:0',
      'amqp://sentinel.example:+1883',
      'amqp://sentinel.example:65536',
      'amqp://[::1]junk?token=sentinel',
      'amqp://[:::1]/',
      'amqp://sentinel.123/',
      'amqp://sentinel.example\\x',
    ];
    for (const url of urls) {
      const error = refusalOf(() => {
        return createAmqpBrokerAdapter({ id: ID, url, password: PASSWORD });
      });

      expect(error).toBeInstanceOf(ProgrammerError);
      expect(error).toMatchObject({ message: words });
      expect((error as Error).cause).toBeUndefined();
      expect(String(error)).not.toMatch(/sentinel|s3ntinel/u);
    }
    for (const url of [
      'amqp://sentinel.example/?token=sentinel',
      'amqp://sentinel.example/#sentinel',
    ]) {
      expect(builtRefusalOf({ id: ID, url, tls: CERTIFIED })).toBe(
        "an adapter's tls is carried over amqps"
      );
    }
    for (const url of [
      'ws://sentinel.example/?token=sentinel',
      'wss://[::1]junk/',
      'ws:sentinel.example',
      'ws://sentinel.example:0',
    ]) {
      expect(builtRefusalOf({ id: ID, url, password: PASSWORD })).toBe(
        'an AMQP 1.0 broker is reached by a URL of amqp or amqps naming its host: no open-source RabbitMQ 4 carries AMQP 1.0 over a WebSocket'
      );
    }
    for (const url of ['amqp://127.0.0.1:05672', 'amqp://127.0.0.1:']) {
      const adapter = createAmqpBrokerAdapter({ id: ID, url, password: PASSWORD });

      expect(adapter.isSecure).toBe(true);
      await adapter.stop();
    }

    // * a colon with no port names none: amqps dials its own, 5671 (spec 15.33)
    await using secured = await createAmqpScript({
      port: 5671,
      tls: { ca: TLS_FIXTURE.cert, cert: PKI.addressedServer, key: PKI.addressedServerKey },
    });
    const dialed = createAmqpBrokerAdapter({
      id: ID,
      tls: { ...CERTIFIED, authorities: PKI.root },
      url: 'amqps://127.0.0.1:',
    });

    try {
      expect((await linkUp({ adapter: dialed, script: secured })).open).toMatchObject({
        container_id: ID,
      });
    } finally {
      await dialed.stop();
    }
  });

  test('refuses simultaneous invalid AMQP options in one order', async () => {
    let asked = 0;
    const provider = (): string => {
      asked += 1;

      return PASSWORD;
    };
    let options: IAmqpBrokerAdapterOptions = {
      id: '',
      url: 'ftp://user@sentinel.example:0/?token=sentinel',
      idleTimeout: 0,
      linkCredit: 0,
      maximumMessageSize: 0,
      connectTimeout: 0,
      tls: { certificate: TLS_FIXTURE.cert },
      password: '',
      passwordProvider: provider,
    };
    const rows: { change: Partial<IAmqpBrokerAdapterOptions>; words: string; exact?: boolean }[] = [
      { change: {}, words: 'idleTimeout' },
      { change: { idleTimeout: 1_000 }, words: 'connectTimeout' },
      { change: { connectTimeout: 1_000 }, words: 'linkCredit' },
      { change: { linkCredit: 1 }, words: 'maximumMessageSize' },
      {
        change: { maximumMessageSize: 2_048 },
        words:
          "an AMQP 1.0 adapter's id is the user its broker authenticates, a token of base64url's alphabet, 1 to 64 characters",
        exact: true,
      },
      { change: { id: ID }, words: USER_INFORMATION, exact: true },
      {
        change: { url: 'ws://sentinel.example:0' },
        words:
          'an AMQP 1.0 broker is reached by a URL of amqp or amqps naming its host: no open-source RabbitMQ 4 carries AMQP 1.0 over a WebSocket',
        exact: true,
      },
      {
        change: { url: 'amqp://sentinel.123:0' },
        words: 'an AMQP 1.0 broker is reached by a URL of amqp or amqps naming its host',
        exact: true,
      },
      {
        change: { url: 'amqp://127.0.0.1' },
        words: "an adapter's tls is carried over amqps",
        exact: true,
      },
      {
        change: { url: 'amqps://127.0.0.1' },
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
        change: { tls: undefined, password: undefined },
        words: 'an AMQP link authenticates by a password or by its client certificate',
        exact: true,
      },
      {
        change: { tls: undefined, password: '' },
        words: 'a password is a non-empty string holding no NUL',
        exact: true,
      },
      {
        change: { password: PASSWORD, url: 'amqp://broker.example' },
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

    const adapter = createAmqpBrokerAdapter({ ...options, securedElsewhere: true });

    expect(asked).toBe(0);
    await adapter.stop();
  });

  test.describe.configure({ timeout: 20_000 });

  let script: IAmqpScript;

  test.beforeEach(async () => {
    script = await createAmqpScript();
  });

  test.afterEach(async () => {
    await script[Symbol.asyncDispose]();
  });

  test('opens a fresh connection each start, its container-id its id, SASL PLAIN as its id or EXTERNAL under a certificate, its idle-time-out its own, and leaves no library to reconnect or recover it (spec 15.33)', async () => {
    let asked = 0;
    const adapter = adapterOf(script, {
      idleTimeout: 1_500,
      passwordProvider: () => {
        asked += 1;

        return `${PASSWORD}-${String(asked)}`;
      },
    });
    const { downs } = heardOf(adapter);
    const link = await linkUp({ adapter, script });

    expect(link.open).toMatchObject({ container_id: ID, idle_time_out: 1_500 });
    expect(link.open['hostname'] ?? null).toBeNull();
    expect(link.plain).toEqual({ password: `${PASSWORD}-1`, username: ID });
    // * not up before its inbox's receiver attached
    expect([adapter.type, adapter.isLinked]).toEqual([TRANSPORT_AMQP, false]);
    // * its inbox's session and its two sending ones, each sender to the anonymous terminus
    expect(link.sessions).toHaveLength(3);
    expect(attachesOf(link, { address: undefined, role: 'sender' })).toHaveLength(2);
    // * one link at a time: a start while it is up is refused
    await expect(adapter.start()).rejects.toThrow('the link of ada is up already');
    await adapter.stop();

    // a password asked at each link's start, renewed with each incarnation, on a fresh connection
    const again = await inboxUp({ adapter, script });

    expect(again.connection).not.toBe(link.connection);
    expect(again.plain).toEqual({ password: `${PASSWORD}-2`, username: ID });

    // * no link comes of its own once one is lost
    again.cut();
    await until(() => {
      return downs.length > 0;
    });
    expect(downs).toEqual([{ isTakenOver: false }]);
    await expect(script.link({ within: 1_500 })).rejects.toThrow('no link came');

    // its virtual host, its OPEN's hostname
    const hosted = adapterOf(script, { virtualHost: 'tenant' });
    const hostedLink = await linkUp({ adapter: hosted, script });

    expect(hostedLink.open['hostname']).toBe('vhost:tenant');
    await hosted.stop();

    // under a client certificate its broker maps to its id, over TLS: SASL EXTERNAL, no password
    const secured = await createAmqpScript({ tls: TLS_FIXTURE });

    try {
      const certified = createAmqpBrokerAdapter({
        id: ID,
        tls: { ...CERTIFIED, authorities: TLS_FIXTURE.cert },
        url: secured.url,
      });
      const bare = await linkUp({ adapter: certified, script: secured });

      expect(bare.open).toMatchObject({ container_id: ID });
      expect(bare.plain).toBeUndefined();
      expect(certified.isSecure).toBe(true);
      await certified.stop();
    } finally {
      await secured[Symbol.asyncDispose]();
    }

    // a certificate in the clear is refused as it is built
    expect(() => {
      return createAmqpBrokerAdapter({ id: ID, tls: CERTIFIED, url: script.url });
    }).toThrow("an adapter's tls is carried over amqps");
  });

  test('sends each frame as it is written, in the clear and over TLS, with no wait for the acknowledgement of the one before', async () => {
    const secured = await createAmqpScript({ tls: TLS_FIXTURE });
    const setNoDelay = Socket.prototype.setNoDelay;
    const told: { isOn: boolean | undefined; socket: Socket }[] = [];

    Socket.prototype.setNoDelay = function setNoDelayTold(this: Socket, isOn?: boolean): Socket {
      told.push({ isOn, socket: this });

      return setNoDelay.call(this, isOn);
    };

    try {
      const plain = adapterOf(script);
      const certified = createAmqpBrokerAdapter({
        id: ID,
        tls: { ...CERTIFIED, authorities: TLS_FIXTURE.cert },
        url: secured.url,
      });

      await linkUp({ adapter: plain, script });
      await linkUp({ adapter: certified, script: secured });

      // * the adapter's own sockets, known by the port they reach once connected: the script's are
      // their peers
      const reached = told.map(({ isOn, socket }) => {
        return { isOn, port: socket.remotePort };
      });

      for (const { url } of [script, secured]) {
        expect(reached).toContainEqual({ isOn: true, port: Number(new URL(url).port) });
      }

      await plain.stop();
      await certified.stop();
    } finally {
      Socket.prototype.setNoDelay = setNoDelay;
      await secured[Symbol.asyncDispose]();
    }
  });

  test("fails its start over TLS where its broker's certificate chains to no authority it trusts", async () => {
    await using secured = await createAmqpScript({ tls: TLS_FIXTURE });

    for (const authentication of [{ password: PASSWORD }, { tls: CERTIFIED }]) {
      const adapter = createAmqpBrokerAdapter({
        connectTimeout: 1_000,
        id: ID,
        url: secured.url,
        ...authentication,
      });
      const { downs } = heardOf(adapter);
      const failure = await settledOf(adapter.start());

      expect(failure).toBeInstanceOf(GenericError);
      expect(String(failure)).toContain('self-signed certificate');
      expect((failure as Error).message).toMatch(
        /^the link of ada ended before its OPEN and sessions: /u
      );
      expect(String(failure)).not.toContain(PASSWORD);
      expect([adapter.isLinked, downs]).toEqual([false, []]);
      await adapter.stop();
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
      // * the script asks a certificate under the fixture's: its broker judged by the PKI's root, the
      // adapter presents the fixture's
      await using secured = await createAmqpScript({ tls: { ca: TLS_FIXTURE.cert, cert, key } });
      const { port } = new URL(secured.url);
      const tls = { ...CERTIFIED, authorities: PKI.root };
      const taken = createAmqpBrokerAdapter({ id: ID, tls, url: `amqps://${named}:${port}` });

      await linkUp({ adapter: taken, script: secured });
      expect(taken.isSecure).toBe(true);
      await taken.stop();

      const refused = createAmqpBrokerAdapter({ id: ID, tls, url: `amqps://${other}:${port}` });
      const failure = await settledOf(refused.start());

      expect(failure).toBeInstanceOf(GenericError);
      expect(String(failure)).toContain('does not match certificate');
      expect(refused.isLinked).toBe(false);
      // * no OPEN came: its broker's certificate was refused before it
      await expect(secured.link({ within: 200 })).rejects.toThrow('no link came');
      await refused.stop();
    }
  });

  test('refuses its inbox when either management link is refused and closes its connection without telling a loss', async () => {
    for (const refused of ['sender', 'receiver'] as const) {
      const adapter = adapterOf(script);
      const { downs } = heardOf(adapter);
      const link = await linkUp({ adapter, script });

      script.policy.attach = ({ address, role }) => {
        return address === '/management' && role === refused
          ? { refuse: { condition: 'amqp:not-allowed', description: 'management denied' } }
          : 'take';
      };

      try {
        const denied = (await settledOf(adapter.subscribe(INBOX))) as Error;

        expect(denied).toBeInstanceOf(BrokerDeniedError);
        expect(denied.message).toContain('amqp:not-allowed, management denied');
        await link.closed;
        expect([adapter.isLinked, downs]).toEqual([false, []]);
        expect(
          link.requests.map(({ method }) => {
            return method;
          })
        ).not.toContain('PUT');
      } finally {
        await adapter.stop();
      }
    }
  });

  test("reads its link down from its AMQP 1.0 stop's call", async () => {
    const adapter = adapterOf(script);

    await inboxUp({ adapter, script });
    expect(adapter.isLinked).toBe(true);

    const stopping = adapter.stop();

    expect(adapter.isLinked).toBe(false);
    await stopping;
    expect(adapter.isLinked).toBe(false);
  });

  test('keeps AMQP 1.0 deliveries counted during its stop until they settle or their link ends', async () => {
    const adapter = adapterOf(script);
    const { messages } = heardOf(adapter);
    const link = await inboxUp({ adapter, script });
    const sender = await senderOf(link, INBOX_QUEUE);
    const first = sender.send(dataOf(Uint8Array.of(1)));

    sender.send(dataOf(Uint8Array.of(2)));
    await until(() => {
      return messages.length === 2;
    });
    expect(adapter.unsettled).toBe(2);

    script.policy.answer = () => {
      return 'hold';
    };

    const stopping = adapter.stop();

    try {
      expect(adapter.unsettled).toBe(2);
      await link.until(() => {
        return link.requests.some(({ method }) => {
          return method === 'DELETE';
        });
      });
      expect(adapter.unsettled).toBe(2);

      messages[0]?.settle();
      expect(adapter.unsettled).toBe(1);
      await until(() => {
        return outcomeOf(first) === 'accepted';
      });
    } finally {
      link.requests
        .find(({ method }) => {
          return method === 'DELETE';
        })
        ?.answer(200);
      await stopping;
    }

    expect(adapter.unsettled).toBe(0);
    messages[1]?.settle();
    expect(adapter.unsettled).toBe(0);
  });

  test('fails its queued publications and pending name subscription when stopped and lets none reach its next link', async () => {
    script.policy.credit = 1;

    // * a short connectTimeout, past which its stop fails what waits on its credit
    const adapter = adapterOf(script, { connectTimeout: 500 });
    const { downs } = heardOf(adapter);
    const link = await inboxUp({ adapter, script });
    expect(await adapter.publish({ payload: Uint8Array.of(1), topic: INBOX })).toBe(
      BROKER_PUBLISHED.TAKEN
    );
    const waiting = settledOf(adapter.publish({ payload: Uint8Array.of(2), topic: INBOX }));

    script.policy.attach = ({ address }) => {
      return address === NAME_QUEUE ? 'hold' : 'take';
    };

    const begun = link.sessions.length;
    const subscribing = settledOf(adapter.subscribe(NAME));

    await link.until(() => {
      return link.deliveries.length === 1 && link.sessions.length === begun + 1;
    });
    expect(link.deliveries).toHaveLength(1);
    await adapter.stop();

    for (const pending of [waiting, subscribing]) {
      expect(await pending).toBeInstanceOf(Error);
      expect(((await pending) as Error).message).toBe('the link of ada stopped');
    }

    await link.closed;
    expect([downs, adapter.isLinked, adapter.unsettled]).toEqual([[], false, 0]);
    expect(link.deliveries).toHaveLength(1);
    script.policy.attach = () => {
      return 'take';
    };
    script.policy.settle = () => {
      return 'accepted';
    };

    const next = await inboxUp({ adapter, script });

    expect(await adapter.publish({ payload: Uint8Array.of(3), topic: INBOX })).toBe(
      BROKER_PUBLISHED.TAKEN
    );
    expect(
      next.deliveries.map(({ message }) => {
        return [...(message.body as { content: Uint8Array }).content];
      })
    ).toEqual([[3]]);
    expect([downs, adapter.isLinked]).toEqual([[], true]);
    await adapter.stop();
  });

  test('fails a transmitted publication without an outcome, a queued publication and a pending name subscription alike when stopped, none NoSubscriber', async () => {
    script.policy.credit = 1;
    script.policy.settle = () => {
      return 'hold';
    };

    // * a short connectTimeout, past which its stop fails what has no outcome yet
    const adapter = adapterOf(script, { connectTimeout: 500 });
    const { downs } = heardOf(adapter);
    const link = await inboxUp({ adapter, script });
    const sent = settledOf(adapter.publish({ payload: Uint8Array.of(1), topic: INBOX }));
    const waiting = settledOf(adapter.publish({ payload: Uint8Array.of(2), topic: INBOX }));

    script.policy.attach = ({ address }) => {
      return address === NAME_QUEUE ? 'hold' : 'take';
    };

    const begun = link.sessions.length;
    const subscribing = settledOf(adapter.subscribe(NAME));

    await link.until(() => {
      return link.deliveries.length === 1 && link.sessions.length === begun + 1;
    });
    await adapter.stop();

    // * what an ending session held is never its broker's released
    for (const pending of [sent, waiting, subscribing]) {
      expect(await pending).toBeInstanceOf(Error);
      expect(((await pending) as Error).message).toBe('the link of ada stopped');
    }

    await link.closed;
    expect([downs, adapter.isLinked, adapter.unsettled]).toEqual([[], false, 0]);
    expect(link.deliveries).toHaveLength(1);
  });

  test('fails an inbox subscription awaiting its ATTACH with its stop and tells no loss (spec 15.33)', async () => {
    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);
    const link = await linkUp({ adapter, script });

    let isAttaching = false;

    script.policy.attach = ({ address }) => {
      isAttaching ||= address === INBOX_QUEUE;

      return address === INBOX_QUEUE ? 'hold' : 'take';
    };

    const subscribing = settledOf(adapter.subscribe(INBOX));

    await link.until(() => {
      return isAttaching;
    });
    await adapter.stop();
    expect(await subscribing).toBeInstanceOf(Error);
    expect(((await subscribing) as Error).message).toBe('the link of ada stopped');
    await link.closed;
    expect([downs, adapter.isLinked]).toEqual([[], false]);
  });

  test("names its broker's refusal of a name or of an OPEN, though its connection ends right behind it (spec 15.21, 15.24)", async () => {
    const error = { condition: 'amqp:unauthorized-access' };

    // * a start, then a connect, refused by its session's end, a connect by its OPEN's outcome, and one
    // by the end of its fresh sender's session
    for (const path of ['name', 'OPEN', 'outcome', 'sender'] as const) {
      const participant = createBrokerParticipant({
        adapter: adapterOf(script),
        heartbeat: Infinity,
        reconnects: false,
      });

      await participant.start();

      const link = await script.link();

      if (path === 'sender') {
        const { length } = link.ended;
        const senders = link.attaches.filter(({ address, role }) => {
          return role === 'sender' && address === undefined;
        });

        for (const { session } of senders) {
          session.close();
        }

        await link.until(() => {
          return link.ended.length === length + senders.length;
        });
      }

      script.policy.attach = ({ address, role }) => {
        return address === '/queues/bead.s.denied' || (path === 'sender' && role === 'sender')
          ? 'hold'
          : 'take';
      };
      script.policy.settle = () => {
        return 'hold';
      };

      const refused = settledOf(
        path === 'name'
          ? participant.server({ names: ['denied'] }).start()
          : participant.client().connect({ server: 'denied' })
      );

      await link.until(() => {
        return path === 'name' || path === 'sender'
          ? link.heldAttaches === 1
          : link.deliveries.length === 1;
      });

      const [open] = link.deliveries;

      if (path === 'outcome') {
        open?.delivery.reject(error);
      } else {
        (open?.receiver.session ?? link.sessions.at(-1))?.close(error);
      }

      link.connection.close();

      const failure = (await refused) as Error;

      expect(failure.message, path).toContain('amqp:unauthorized-access');
      expect(path === 'name' ? failure : failure.cause, path).toBeInstanceOf(BrokerDeniedError);
      await participant.stop();
      script.policy.attach = () => {
        return 'take';
      };
    }
  });

  test("names its broker's refusal of its inbox, by its management's answer, its ATTACH or its session's end, though its connection ends right behind it (spec 15.21, 15.24)", async () => {
    const error = { condition: 'amqp:unauthorized-access' };
    const { answer } = script.policy;

    for (const way of ['PUT', 'POST', 'DETACH', 'END', 'END as PUT is asked'] as const) {
      const isAsked = way === 'PUT' || way === 'POST';
      const held = way === 'END as PUT is asked' ? 'PUT' : way;

      script.policy.answer = (request) => {
        return request.method === held ? 'hold' : answer(request);
      };
      script.policy.attach = ({ address }) => {
        return address === INBOX_QUEUE ? 'hold' : 'take';
      };

      const participant = createBrokerParticipant({
        adapter: adapterOf(script),
        heartbeat: Infinity,
        reconnects: false,
      });
      const refused = settledOf(participant.start());
      const link = await script.link();

      await link.until(() => {
        return isAsked || held === 'PUT'
          ? link.requests.some(({ method }) => {
              return method === held;
            })
          : link.heldAttaches === 1;
      });

      if (isAsked) {
        link.requests.at(-1)?.answer(400, { body: 'refused' });
        link.connection.close();
      } else if (way !== 'DETACH') {
        // * its inbox's session, the first it began
        link.sessions[0]?.close(error);
        link.connection.close();
      } else {
        script.policy.attach = () => {
          return { refuse: error };
        };
        link.releaseAttaches();
        // * behind the DETACH the script writes at its next turn
        setImmediate(() => {
          link.connection.close();
        });
      }

      const failure = (await refused) as Error;

      expect(failure, way).toBeInstanceOf(BrokerDeniedError);
      expect(failure.message, way).toContain(isAsked ? '400: refused' : 'amqp:unauthorized-access');
      await participant.stop();
    }
  });

  test("names its broker's refusal of its inbox by the end of its management's session or link, though its connection ends right behind it, and never by that connection's end alone (spec 15.21, 15.24, 15.33)", async () => {
    const error = { condition: 'amqp:unauthorized-access' };
    const { answer } = script.policy;

    for (const method of ['PUT', 'POST'] as const) {
      for (const way of ['END', 'DETACH', 'CLOSE'] as const) {
        script.policy.answer = (request) => {
          return request.method === method ? 'hold' : answer(request);
        };

        const adapter = adapterOf(script);
        const { downs } = heardOf(adapter);
        const link = await linkUp({ adapter, script });
        const refused = settledOf(adapter.subscribe(INBOX));

        await link.until(() => {
          return link.requests.some((request) => {
            return request.method === method;
          });
        });

        const { link: receiver, session } = link.attaches.at(-1) as IScriptedAttach;

        if (way === 'END') {
          session.close(error);
        } else if (way === 'DETACH') {
          receiver.close(error);
        }

        link.connection.close();

        const failure = (await refused) as Error;

        expect(failure instanceof BrokerDeniedError, `${method} ${way}`).toBe(way !== 'CLOSE');

        if (way !== 'CLOSE') {
          expect(failure.message, `${method} ${way}`).toContain('amqp:unauthorized-access');
        }

        await adapter.stop();
        expect(downs, `${method} ${way}`).toEqual([]);
      }
    }
  });

  test("tells its link lost behind its broker's refusal of an inbox asked again while it is up (spec 15.24, 15.33)", async () => {
    const error = { condition: 'amqp:unauthorized-access' };
    const { answer } = script.policy;

    for (const way of [
      '400',
      '400, CLOSE',
      '400, END, CLOSE',
      'END',
      'END, CLOSE',
      'DETACH',
      'ATTACH',
    ] as const) {
      const adapter = adapterOf(script);
      const { downs } = heardOf(adapter);

      script.policy.answer = answer;
      script.policy.attach = () => {
        return 'take';
      };

      const link = await inboxUp({ adapter, script });

      await adapter.unsubscribe(INBOX);
      script.policy.answer = (request) => {
        return request.method !== 'PUT' || way === 'ATTACH' ? answer(request) : 'hold';
      };
      script.policy.attach = ({ address }) => {
        return way === 'ATTACH' && address === INBOX_QUEUE ? { endSession: error } : 'take';
      };

      const refused = settledOf(adapter.subscribe(INBOX));

      if (way !== 'ATTACH') {
        await link.until(() => {
          return link.requests.at(-1)?.method === 'PUT';
        });

        const { link: receiver, session } = link.attaches.at(-1) as IScriptedAttach;

        if (way.startsWith('400')) {
          link.requests.at(-1)?.answer(400);
        }

        if (way === 'DETACH') {
          receiver.close(error);
        }

        if (way.includes('END')) {
          session.close(error);
        }

        if (way.endsWith('CLOSE')) {
          link.connection.close();
        }
      }

      const refusal = await refused;

      expect(refusal, way).toBeInstanceOf(BrokerDeniedError);
      // * by the first refusal it read, whatever its session's end says behind it
      expect(String(refusal).includes('400'), way).toBe(way.startsWith('400'));
      expect([adapter.isLinked, downs], way).toEqual([false, [{ isTakenOver: false }]]);
      await adapter.stop();
    }
  });

  test("fails an inbox asked again as lost, never as refused, its management's session and its connection ended behind its binding's answer (spec 15.24, 15.33)", async () => {
    const { answer } = script.policy;
    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);
    const link = await inboxUp({ adapter, script });

    await adapter.unsubscribe(INBOX);
    script.policy.answer = (request) => {
      return request.method === 'POST' ? 'hold' : answer(request);
    };

    const subscribing = settledOf(adapter.subscribe(INBOX));

    await link.until(() => {
      return link.requests.at(-1)?.method === 'POST';
    });

    const { session } = link.attaches.at(-1) as IScriptedAttach;

    link.requests.at(-1)?.answer(204);
    session.close({ condition: 'amqp:unauthorized-access' });
    link.connection.close();

    const failure = await subscribing;

    expect(failure).toBeInstanceOf(GenericError);
    expect(failure).not.toBeInstanceOf(BrokerDeniedError);
    expect(downs).toEqual([{ isTakenOver: false }]);
    await adapter.stop();
  });

  test("fails an inbox its broker did not refuse once its link's loss was told (spec 15.24)", async () => {
    const { answer } = script.policy;

    for (const way of ['cancel', 'silence', 'CLOSE'] as const) {
      const adapter = adapterOf(script, way === 'silence' ? { connectTimeout: 1_000 } : {});

      script.policy.answer = answer;

      const link = await inboxUp({ adapter, script });

      await adapter.unsubscribe(INBOX);
      script.policy.answer = () => {
        return 'hold';
      };

      const asked = link.requests.length;
      const cancel = new AbortController();
      const heard: string[] = [];

      adapter.on('down', () => {
        heard.push('down');
      });

      const subscribing = settledOf(
        adapter.subscribe(INBOX, { signal: cancel.signal }).finally(() => {
          heard.push('failed');
        })
      );

      await link.until(() => {
        return link.requests.length > asked;
      });

      if (way === 'cancel') {
        cancel.abort();
      }

      if (way === 'CLOSE') {
        link.connection.close();
      }

      const failure = await subscribing;

      expect(failure, way).toBeInstanceOf(Error);
      expect(failure, way).not.toBeInstanceOf(BrokerDeniedError);
      expect(heard, way).toEqual(['down', 'failed']);
      await adapter.stop();
    }
  });

  test("fails the let-go of a name once its link's loss was told, its DETACH unanswered (spec 15.24, 15.34)", async () => {
    const { answer, detach } = script.policy;

    for (const way of ['400', 'END', 'CLOSE', 'cut', 'stop', 'bound'] as const) {
      const adapter = adapterOf(script, way === 'bound' ? { connectTimeout: 1_000 } : {});

      script.policy.answer = answer;
      script.policy.detach = detach;

      const link = await inboxUp({ adapter, script });
      const heard: string[] = [];

      await adapter.subscribe(NAME);

      const { session } = link.attaches.find(({ address, role }) => {
        return address === INBOX_QUEUE && role === 'receiver';
      }) as IScriptedAttach;

      if (way === '400') {
        await adapter.unsubscribe(INBOX);
        script.policy.answer = (request) => {
          return request.method === 'PUT' ? 'hold' : answer(request);
        };
      }

      script.policy.detach = ({ address }) => {
        return address === NAME_QUEUE || way === 'bound' ? 'hold' : 'answer';
      };
      adapter.on('down', () => {
        const until = performance.now() + (way === 'bound' ? 250 : 0);

        while (performance.now() < until) {
          // * this name's own bound, passed while its loss is told
        }

        heard.push('down');
      });

      if (way === 'bound') {
        const other = ['bead', 's', 'other'];

        // * let go first: its bound, just ahead of this name's, loses their link
        await adapter.subscribe(other);
        void settledOf(adapter.unsubscribe(other));
        await link.until(() => {
          return link.detached.length === 1;
        });
      }

      const leaving = settledOf(
        adapter.unsubscribe(NAME).finally(() => {
          heard.push('failed');
        })
      );

      await link.until(() => {
        return link.detached.some(({ address }) => {
          return address === NAME_QUEUE;
        });
      });

      if (way === '400') {
        const refused = settledOf(adapter.subscribe(INBOX));

        await link.until(() => {
          return link.requests.at(-1)?.method === 'PUT';
        });
        link.requests.at(-1)?.answer(400);
        await refused;
      }

      if (way === 'END') {
        session.close({ condition: 'amqp:resource-deleted' });
      }

      if (way === 'CLOSE') {
        link.connection.close();
      }

      if (way === 'cut') {
        link.cut();
      }

      if (way === 'stop') {
        await adapter.stop();
      }

      expect(await leaving, way).toBeInstanceOf(Error);
      // * a stop tells no loss
      expect(heard, way).toEqual(way === 'stop' ? ['failed'] : ['down', 'failed']);
      await adapter.stop();
    }
  });

  test('lets a name go by its DETACH though its connection ends right behind it (spec 15.24, 15.34)', async () => {
    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);
    const link = await inboxUp({ adapter, script });

    await adapter.subscribe(NAME);
    script.policy.detach = () => {
      return 'hold';
    };

    const leaving = settledOf(adapter.unsubscribe(NAME));

    await link.until(() => {
      return link.detached.length === 1;
    });
    link.detached[0]?.link.close();
    link.connection.close();
    expect(await leaving).toBeUndefined();
    await until(() => {
      return downs.length === 1;
    });
    expect(downs).toEqual([{ isTakenOver: false }]);
    await adapter.stop();
  });

  test("holds its inbox though its management's session ends behind the declaration's answer, and refuses it by that end though its stop was asked (spec 15.33)", async () => {
    const error = { condition: 'amqp:unauthorized-access' };
    const { answer } = script.policy;

    script.policy.answer = (request) => {
      return request.method === 'PUT' ? 'hold' : answer(request);
    };
    script.policy.settle = () => {
      return 'hold';
    };

    for (const isStopped of [false, true]) {
      const adapter = adapterOf(script);
      const link = await linkUp({ adapter, script });
      // * no outcome to it, so that a stop drains it as that session ends
      const publishing = settledOf(adapter.publish({ payload: Uint8Array.of(1), topic: NAME }));
      const subscribing = settledOf(adapter.subscribe(INBOX));

      await link.until(() => {
        return link.requests.length === 1;
      });

      const { session } = link.attaches.at(-1) as IScriptedAttach;

      if (isStopped) {
        void adapter.stop();
      } else {
        link.requests[0]?.answer(201);
      }

      session.close(error);

      if (isStopped) {
        expect(await subscribing).toBeInstanceOf(BrokerDeniedError);
      } else {
        expect(await subscribing).toBeUndefined();
        expect(adapter.isLinked).toBe(true);
        link.connection.close();
      }

      await publishing;
      await adapter.stop();
    }
  });

  test('settles a start whose name its broker granted, then ended, its connection right behind, that end refusing nothing (spec 15.21, 15.24)', async () => {
    const participant = createBrokerParticipant({
      adapter: adapterOf(script),
      heartbeat: Infinity,
      reconnects: false,
    });

    await participant.start();

    const link = await script.link();

    script.policy.attach = ({ address }) => {
      return address === '/queues/bead.s.granted' ? 'hold' : 'take';
    };

    const starting = participant.server({ names: ['granted'] }).start();

    await link.until(() => {
      return link.heldAttaches === 1;
    });
    script.policy.attach = () => {
      return 'take';
    };
    link.releaseAttaches();
    link.sessions.at(-1)?.close({ condition: 'amqp:resource-deleted' });
    link.connection.close();
    await starting;
    await participant.stop();
  });

  test('reads each outcome its broker gave before it ended its connection, and fails as lost, never as refused, each publication it gave none (spec 15.21, 15.24)', async () => {
    for (const isTaken of [true, false]) {
      const adapter = adapterOf(script);
      const link = await linkUp({ adapter, script });

      await adapter.subscribe(INBOX);
      script.policy.settle = () => {
        return 'hold';
      };

      const handed = Array.from({ length: 65 }, () => {
        return settledOf(adapter.publish({ payload: Uint8Array.of(1), topic: NAME }));
      });

      await link.until(() => {
        return link.deliveries.length === handed.length;
      });

      for (const { delivery } of link.deliveries.slice(0, -1)) {
        if (isTaken) {
          delivery.accept();
        } else {
          delivery.release();
        }
      }

      link.connection.close();

      const settled = await Promise.all(handed);
      const lost = settled.pop() as Error;

      expect(new Set(settled)).toEqual(
        new Set([isTaken ? BROKER_PUBLISHED.TAKEN : BROKER_PUBLISHED.NO_SUBSCRIBER])
      );
      expect(lost.message).toMatch(/^the link of ada /);
      expect(lost).not.toBeInstanceOf(BrokerDeniedError);
      await adapter.stop();
    }
  });

  test('tells each publication its outcome or the end of the session that held it, others written as that session ends, and keeps its link (spec 15.33)', async () => {
    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);

    await inboxUp({ adapter, script });

    const ended = new Set<Session>();
    let transfers = 0;

    // * one transfer in ten ends the session it came on, and nothing more is answered there
    script.policy.settle = ({ receiver }) => {
      const session = receiver.session as Session;

      if (ended.has(session)) {
        return 'hold';
      }

      transfers += 1;

      if (transfers % 10 !== 0) {
        return 'accepted';
      }

      ended.add(session);
      session.close({ condition: 'amqp:resource-deleted' });

      return 'hold';
    };

    const told = await Promise.all(
      Array.from({ length: 12 }, async () => {
        const said: string[] = [];

        for (let each = 0; each < 25; each += 1) {
          const settled = await settledOf(
            adapter.publish({ payload: Uint8Array.of(1), topic: NAME })
          );

          said.push(settled instanceof BrokerDeniedError ? settled.message : String(settled));
        }

        return said;
      })
    );

    expect(new Set(told.flat())).toEqual(
      new Set([
        BROKER_PUBLISHED.TAKEN,
        'the broker of ada ended the session that sends to names: amqp:resource-deleted',
      ])
    );
    expect([downs, adapter.isLinked]).toEqual([[], true]);
    await adapter.stop();
  });

  test('attaches again each name whose session its broker ends as a message of it is settled, and keeps its link (spec 15.33)', async () => {
    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);
    const names = ['n0', 'n1', 'n2', 'n3', 'n4', 'n5'];

    adapter.on('message', (message) => {
      message.settle();
    });

    const link = await inboxUp({ adapter, script });

    for (const name of names) {
      await adapter.subscribe(nameOf(name));

      const sender = await senderOf(link, queueOf(name));

      // * its session ended at the first outcome read on it
      sender.once('accepted', () => {
        (sender.session as Session).close({ condition: 'amqp:resource-deleted' });
      });
      sender.send(dataOf(Uint8Array.of(1)));
    }

    for (const name of names) {
      await link.until(() => {
        const [, again] = attachesOf(link, { address: queueOf(name), role: 'receiver' });

        return again !== undefined && creditOf(again.link as Sender) > 0;
      });
    }

    expect([downs, adapter.isLinked]).toEqual([[], true]);
    await adapter.stop();
  });

  test("begins another link from its inbox's refusal, its own let go of as it is told (spec 15.24)", async () => {
    const adapter = adapterOf(script);

    for (const method of ['PUT', 'POST'] as const) {
      script.policy.answer = (request) => {
        return request.method === method ? 400 : 201;
      };
      await linkUp({ adapter, script });

      const refused = adapter.subscribe(INBOX);

      // ! in the turn its caller hears the refusal in
      await refused.then(undefined, (reason: unknown) => {
        expect(reason).toBeInstanceOf(BrokerDeniedError);

        return adapter.start();
      });
      await script.link();
      await adapter.stop();
    }
  });

  test("fails by its link's end, never as refused by its broker, an inbox whose connection ends as it is attached and a publication whose connection ends as its stop drains (spec 15.21, 15.24)", async () => {
    // * an ATTACH of no source goes ahead of a CLOSE alone: a cut drops what its broker's socket holds
    for (const { isCut, way } of [
      { isCut: false, way: 'inbox' },
      { isCut: true, way: 'inbox' },
      { isCut: false, way: 'inbox of no source' },
      { isCut: false, way: 'draining' },
      { isCut: true, way: 'draining' },
    ] as const) {
      const isDraining = way === 'draining';
      const adapter = adapterOf(script);

      script.policy.settle = () => {
        return 'hold';
      };
      script.policy.attach = ({ address }) => {
        return address === INBOX_QUEUE && !isDraining ? 'hold' : 'take';
      };
      await adapter.start();

      const link = await script.link();
      const holding = adapter.subscribe(INBOX);

      if (isDraining) {
        await holding;
      }

      const failing = settledOf(
        isDraining ? adapter.publish({ payload: Uint8Array.of(1), topic: NAME }) : holding
      );

      await link.until(() => {
        return isDraining ? link.deliveries.length === 1 : link.heldAttaches === 1;
      });

      const stopping = isDraining ? adapter.stop() : undefined;

      // * an ATTACH of no source, and no DETACH to say why: its connection's end says nothing of it
      if (way === 'inbox of no source') {
        script.policy.attach = () => {
          return { refuse: {} };
        };
        link.releaseAttaches();
      }

      if (isCut) {
        link.cut();
      } else {
        link.connection.close();
      }

      const failure = await failing;

      expect(failure, way).toBeInstanceOf(GenericError);
      expect(failure, way).not.toBeInstanceOf(BrokerDeniedError);
      await stopping;
      await adapter.stop();
    }
  });

  test('refuses its start when a sending link is refused, and a publication whose fresh sending link is refused, sending nothing on it and keeping its link (spec 15.33)', async () => {
    const refusing = (): void => {
      script.policy.attach = ({ address, role }) => {
        return address === undefined && role === 'sender'
          ? { refuse: { condition: 'amqp:not-allowed', description: 'sender denied' } }
          : 'take';
      };
    };

    refusing();

    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);
    const starting = settledOf(adapter.start());
    const first = await script.link();

    const failure = await starting;

    // * neither a subscription nor a publication: its start's own words
    expect(failure).not.toBeInstanceOf(BrokerDeniedError);
    expect(String(failure)).toContain('amqp:not-allowed, sender denied');
    await first.closed;
    expect([downs, adapter.isLinked]).toEqual([[], false]);
    script.policy.attach = () => {
      return 'take';
    };

    // * the inboxes' sending session ended: the next publication begins another, refused
    const link = await inboxUp({ adapter, script });

    expect(await adapter.publish({ payload: Uint8Array.of(1), topic: INBOX })).toBe(
      BROKER_PUBLISHED.TAKEN
    );

    const ended = link.deliveries[0]?.receiver.session;

    ended?.close();
    await link.until(() => {
      return ended?.is_closed() === true;
    });
    refusing();

    const refused = await settledOf(adapter.publish({ payload: Uint8Array.of(2), topic: INBOX }));

    expect(refused).toBeInstanceOf(BrokerDeniedError);
    expect(String(refused)).toContain('amqp:not-allowed, sender denied');
    expect([link.deliveries.length, downs, adapter.isLinked]).toEqual([1, [], true]);
    script.policy.attach = () => {
      return 'take';
    };
    expect(await adapter.publish({ payload: Uint8Array.of(3), topic: INBOX })).toBe(
      BROKER_PUBLISHED.TAKEN
    );
    expect(link.deliveries).toHaveLength(2);
    await adapter.stop();
  });

  test('refuses a publication and a subscription whose signal is aborted without sending either or losing its link', async () => {
    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);
    const link = await inboxUp({ adapter, script });
    const begun = link.sessions.length;
    const declared = link.requests.length;

    try {
      for (const topic of [INBOX, NAME]) {
        await expect(
          adapter.publish({ payload: Uint8Array.of(1), signal: AbortSignal.abort(), topic })
        ).rejects.toThrow();
        await expect(adapter.subscribe(topic, { signal: AbortSignal.abort() })).rejects.toThrow();
      }

      expect([link.deliveries, link.sessions.length, link.requests.length]).toEqual([
        [],
        begun,
        declared,
      ]);
      expect([downs, adapter.isLinked]).toEqual([[], true]);
      expect(await adapter.publish({ payload: Uint8Array.of(2), topic: INBOX })).toBe(
        BROKER_PUBLISHED.TAKEN
      );
    } finally {
      await adapter.stop();
    }
  });

  test('fails a start whose sending links remain unanswered within connectTimeout and starts a fresh link afterwards', async () => {
    script.policy.attach = ({ address }) => {
      return address === undefined ? 'hold' : 'take';
    };

    const adapter = adapterOf(script, { connectTimeout: 1_000 });
    const { downs } = heardOf(adapter);
    const starting = settledOf(adapter.start());
    const link = await script.link();

    await link.until(() => {
      return link.sessions.length === 3;
    });
    expect(String(await starting)).toContain('within 1000 ms');
    await link.closed;
    expect([downs, adapter.isLinked]).toEqual([[], false]);
    script.policy.attach = () => {
      return 'take';
    };

    const next = await inboxUp({ adapter, script });

    expect(next.connection).not.toBe(link.connection);
    expect(adapter.isLinked).toBe(true);
    await adapter.stop();
  });

  test('fails its start when a sending session ends before its sender attaches and opens a fresh link afterwards', async () => {
    script.policy.attach = ({ address, role }) => {
      return address === undefined && role === 'sender'
        ? { endSession: { condition: 'amqp:unauthorized-access' } }
        : 'take';
    };

    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);
    const starting = settledOf(adapter.start());
    const link = await script.link();

    expect(String(await starting)).toContain('amqp:unauthorized-access');
    await link.closed;
    expect([downs, adapter.isLinked, link.deliveries, link.requests]).toEqual([[], false, [], []]);
    script.policy.attach = () => {
      return 'take';
    };

    const next = await inboxUp({ adapter, script });

    expect(next.connection).not.toBe(link.connection);
    expect(adapter.isLinked).toBe(true);
    await adapter.stop();
  });

  test("reports no payload room when its sender's bound cannot hold a message and refuses even an empty publication", async () => {
    script.policy.maximumMessageSize = 1;

    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);
    const link = await inboxUp({ adapter, script });

    for (const topic of [INBOX, NAME]) {
      expect(adapter.maximumPayloadBytes(topic)).toBe(0);
      await expect(adapter.publish({ payload: new Uint8Array(), topic })).rejects.toThrow(
        "past its sender's max-message-size, 1 byte"
      );
    }

    expect([adapter.isLinked, downs, link.deliveries]).toEqual([true, [], []]);
    await adapter.stop();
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
    await inboxUp({ adapter, script });
    expect([asks, adapter.isLinked]).toEqual([2, true]);
    await adapter.stop();
  });

  test('fails a start with its stop when stopped as its sessions begin', async () => {
    script.policy.begin = () => {
      return 'hold';
    };

    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);
    const starting = settledOf(adapter.start());
    const link = await script.link();

    await until(() => {
      return link.beginsHeld.length > 0;
    });
    await adapter.stop();
    expect(await starting).toEqual(new GenericError('the link of ada stopped'));
    expect([adapter.isLinked, downs]).toEqual([false, []]);
  });

  test('ends a start stopped before its socket opens and starts a fresh link afterwards', async () => {
    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);
    const starting = settledOf(adapter.start());

    await adapter.stop();
    expect(await starting).toEqual(new GenericError('the link of ada stopped'));
    expect([adapter.isLinked, downs]).toEqual([false, []]);
    await inboxUp({ adapter, script });
    expect(adapter.isLinked).toBe(true);
    await adapter.stop();

    // * stopped as it races a localhost name on the loopback: no socket of it left open (spec 13.4)
    await using dropping = await startDropping();
    const raced = createAmqpBrokerAdapter({
      id: ID,
      password: PASSWORD,
      url: `amqp://${PROBE}:${String(dropping.port)}`,
    });
    const racing = settledOf(raced.start());

    await raced.stop();
    expect(await racing).toEqual(new GenericError('the link of ada stopped as it started'));
    await sleep(50);
    await expect
      .poll(() => {
        return dropping.open;
      })
      .toBe(0);
  });

  test('fails an inbox declaration left unanswered within connectTimeout and closes its connection without telling a loss', async () => {
    const adapter = adapterOf(script, { connectTimeout: 1_000 });
    const { downs } = heardOf(adapter);
    const link = await linkUp({ adapter, script });

    script.policy.answer = () => {
      return 'hold';
    };

    const subscribing = settledOf(adapter.subscribe(INBOX));

    await link.until(() => {
      return link.requests.length === 1;
    });
    expect(String(await subscribing)).toContain('within 1000 ms');
    await link.closed;
    expect(
      link.requests.map(({ method }) => {
        return method;
      })
    ).toEqual(['PUT']);
    expect([downs, adapter.isLinked, adapter.unsettled]).toEqual([[], false, 0]);
    await adapter.stop();
  });

  test("declares its inbox exclusive, classic and not durable through management on its own connection, binds it to its root's exchange, and is up once its receiver attached (spec 15.33)", async () => {
    const adapter = adapterOf(script);
    const link = await linkUp({ adapter, script });
    let isHeld = false;

    script.policy.attach = ({ address }) => {
      return address === INBOX_QUEUE ? 'hold' : 'take';
    };

    const subscribing = adapter.subscribe(INBOX).then(() => {
      isHeld = true;
    });

    await link.attachOf(INBOX_QUEUE, { role: 'receiver' }).catch(() => {
      return undefined;
    });
    await link.until(() => {
      return link.requests.length === 2;
    });
    expect(
      link.requests.map(({ body, method, path }) => {
        return { body, method, path };
      })
    ).toEqual([
      {
        body: {
          arguments: { 'x-queue-type': 'classic' },
          auto_delete: false,
          durable: false,
          exclusive: true,
        },
        method: 'PUT',
        path: '/queues/bead.i.ada',
      },
      {
        body: {
          arguments: {},
          binding_key: 'bead.i.ada',
          destination_queue: 'bead.i.ada',
          source: 'bead',
        },
        method: 'POST',
        path: '/bindings',
      },
    ]);

    // * held once its receiver's ATTACH named its source, not before
    await sleep(100);
    expect(isHeld).toBe(false);
    link.releaseAttaches();
    await subscribing;
    expect(attachesOf(link, { address: INBOX_QUEUE, role: 'receiver' })).toHaveLength(1);
    expect(adapter.isLinked).toBe(true);
    await adapter.stop();
  });

  test('tells its down to each of its listeners though one throws, its participant linked again (spec 15.24)', async () => {
    const adapter = adapterOf(script);

    adapter.on('down', () => {
      throw new Error('a listener that throws');
    });

    const participant = createBrokerParticipant({ adapter, heartbeat: Infinity });
    const starting = participant.start();
    const first = await script.link();

    await starting;
    first.cut();
    await script.link();
    await until(() => {
      return participant.isLinked;
    });
    expect([participant.isLinked, adapter.isLinked]).toEqual([true, true]);
    await participant.stop();
  });

  test("hands a message to each of its listeners ahead of its link's down, though the first still runs as that link is cut (spec 15.33)", async () => {
    const adapter = adapterOf(script);
    const heard: string[] = [];
    const link = await inboxUp({ adapter, script });
    const inboxSender = await senderOf(link, INBOX_QUEUE);

    adapter.on('message', () => {
      const until = performance.now() + 250;

      link.cut();

      while (performance.now() < until) {
        // * long enough for a down told on its own
      }
    });
    adapter.on('message', () => {
      heard.push('message');
    });
    adapter.on('down', () => {
      heard.push('down');
    });
    inboxSender.send(dataOf(Uint8Array.of(1)));
    await until(() => {
      return heard.length === 2;
    });
    expect(heard).toEqual(['message', 'down']);
    await adapter.stop();
  });

  test('reports once, as a server of two names stops, that its broker let neither go (spec 15.21)', async () => {
    const adapter = adapterOf(script, { connectTimeout: 1_000 });
    const participant = createBrokerParticipant({ adapter, heartbeat: Infinity });
    const reported: string[] = [];

    participant.on('error', ({ message }) => {
      reported.push(message);
    });

    const server = participant.server({ names: ['one', 'two'] });
    const starting = participant.start();

    await script.link();
    await starting;
    await server.start();
    script.policy.detach = () => {
      return 'hold';
    };
    await server.stop();
    // * the link lost for it is up again: whatever its loss failed was told
    await script.link();
    await until(() => {
      return participant.isLinked;
    });
    expect(reported).toEqual([expect.stringContaining('it let the name bead.s.one go')]);
    await participant.stop();
  });

  test('fails its start on a declaration answered other than 200 or 201, naming it, and while another connection of its id holds the inbox, its participant linking once it is let go (spec 15.33)', async () => {
    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);

    script.policy.answer = (request) => {
      if (request.method === 'PUT') {
        request.answer(400, { body: 'cannot obtain exclusive access to locked queue' });

        return 'hold';
      }

      return 204;
    };

    const link = await linkUp({ adapter, script });

    await expect(adapter.subscribe(INBOX)).rejects.toThrow(
      'its broker answered the declaration of bead.i.ada 400: cannot obtain exclusive access to locked queue'
    );
    // * its connection closed, its inbox ending with it, and no loss told: it was never up
    await link.closed;
    expect([adapter.isLinked, downs]).toEqual([false, []]);

    // its participant's start fails with it, and links once the inbox is let go
    const participant = createBrokerParticipant({ adapter, heartbeat: Infinity });

    await expect(participant.start()).rejects.toThrow('400');
    script.policy.answer = (request) => {
      return request.method === 'PUT' ? 200 : 204;
    };
    await participant.start();
    expect(participant.isLinked).toBe(true);
    await participant.stop();

    // * and on its binding answered other than 204, naming it
    script.policy.answer = (request) => {
      return request.method === 'PUT' ? 201 : 403;
    };

    const bound = await linkUp({ adapter, script });

    await expect(adapter.subscribe(INBOX)).rejects.toThrow(
      'its broker answered the binding of bead.i.ada 403'
    );
    await bound.closed;
    expect([adapter.isLinked, downs]).toEqual([false, []]);
  });

  test("fails its start and closes its connection when its management's link is detached, its session ended or its connection lost between its inbox's declaration and its binding, and leaves no queue of its id behind (spec 15.33)", async () => {
    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);
    const between = (
      act: (link: IAmqpScriptedLink, binding: IScriptedAttach | undefined) => void
    ) => {
      return async (): Promise<string> => {
        script.policy.answer = (request) => {
          return request.method === 'PUT' ? 201 : 'hold';
        };

        const link = await linkUp({ adapter, script });
        const subscribing = settledOf(adapter.subscribe(INBOX));

        await link.until(() => {
          return link.requests.some(({ method }) => {
            return method === 'POST';
          });
        });
        act(link, link.attaches.at(-1));

        const settled = await subscribing;

        await link.closed;

        return String(settled);
      };
    };

    expect(
      await between((_link, binding) => {
        binding?.link.close({ condition: 'amqp:internal-error' });
      })()
    ).toContain("the management's receiver ended as it asked POST /bindings: amqp:internal-error");
    expect(
      await between((_link, binding) => {
        binding?.session.close({ condition: 'amqp:internal-error' });
      })()
    ).toContain("the management's session ended as it asked POST /bindings: amqp:internal-error");
    expect(
      await between((link) => {
        link.cut();
      })()
    ).toContain('the link of ada went down');
    // * each time its connection closed, no loss told, since it was never up, and no attempt of its
    // own after
    expect(downs).toEqual([]);
    expect(adapter.isLinked).toBe(false);
  });

  test("tells its link lost once on the end of its connection, or of its inbox's session or receiver, closes its connection, and lets nothing of a lost link reach the next (spec 15.33)", async () => {
    const adapter = adapterOf(script);
    const { downs, messages } = heardOf(adapter);

    // its connection cut
    const first = await inboxUp({ adapter, script });
    const inboxSender = await senderOf(first, INBOX_QUEUE);

    inboxSender.send(dataOf(Uint8Array.of(1)));
    await until(() => {
      return messages.length > 0;
    });
    script.policy.settle = () => {
      return 'hold';
    };

    const publishing = adapter.publish({ payload: Uint8Array.of(1), topic: INBOX });
    // ! the downs told as it failed, read where a participant reads them: its down told first, so
    // that its participant reads the failure as its link's loss, never as a refusal (spec 15.21)
    const toldAsItFailed = publishing.then(
      () => {
        return -1;
      },
      () => {
        return downs.length;
      }
    );
    const pending = settledOf(publishing);

    await first.until(() => {
      return first.deliveries.length > 0;
    });
    first.cut();
    expect(await pending).toBeInstanceOf(GenericError);
    expect(await toldAsItFailed).toBe(1);
    await until(() => {
      return downs.length > 0;
    });

    // * its inbox's receiver detached, its connection closed
    const second = await inboxUp({ adapter, script });

    // ! a message of the former link settled now reaches nothing of the next
    messages[0]?.settle();
    expect(adapter.unsettled).toBe(0);
    (await second.attachOf(INBOX_QUEUE, { role: 'receiver' })).link.close({
      condition: 'amqp:resource-deleted',
    });
    await second.closed;
    await until(() => {
      return downs.length > 1;
    });

    // * its inbox's session ended, its connection closed
    const third = await inboxUp({ adapter, script });

    (await third.attachOf(INBOX_QUEUE, { role: 'receiver' })).session.close({
      condition: 'amqp:internal-error',
    });
    await third.closed;
    await until(() => {
      return downs.length > 2;
    });
    expect(downs).toEqual([{ isTakenOver: false }, { isTakenOver: false }, { isTakenOver: false }]);
    // * what is asked of a link that is down is refused at once
    await expect(adapter.publish({ payload: Uint8Array.of(1), topic: INBOX })).rejects.toThrow(
      'the link of ada is not up'
    );
    await expect(adapter.subscribe(NAME)).rejects.toThrow('the link of ada is not up');
    await expect(adapter.unsubscribe(NAME)).rejects.toThrow('the link of ada is not up');

    // a listener let go hears no loss after, nor a message
    const later: IBrokerDown[] = [];
    const heard: IBrokerMessage[] = [];
    const listener = (down: IBrokerDown): void => {
      later.push(down);
    };
    const hearing = (message: IBrokerMessage): void => {
      heard.push(message);
    };
    const fourth = await inboxUp({ adapter, script });

    adapter.on('down', listener);
    adapter.off('down', listener);
    adapter.on('message', hearing);
    adapter.off('message', hearing);
    (await senderOf(fourth, INBOX_QUEUE)).send(dataOf(Uint8Array.of(4)));
    await until(() => {
      return messages.length > 1;
    });
    fourth.cut();
    await until(() => {
      return downs.length > 3;
    });
    expect([downs.length, later, heard]).toEqual([4, [], []]);
  });

  test("attaches a held name's receiver again once, on a fresh session, when its broker ends it, telling no loss, and tells its link lost when that is refused or the name is lost again, never attaching a name it lets go (spec 15.33)", async () => {
    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);
    const link = await inboxUp({ adapter, script });

    await adapter.subscribe(NAME);

    const [held] = attachesOf(link, { address: NAME_QUEUE, role: 'receiver' });

    // * ended by its broker: attached again, on a session of its own, and no loss told
    held?.link.close({ condition: 'amqp:resource-deleted' });
    await link.until(() => {
      return attachesOf(link, { address: NAME_QUEUE, role: 'receiver' }).length === 2;
    });

    const [, again] = attachesOf(link, { address: NAME_QUEUE, role: 'receiver' });

    expect(again?.session).not.toBe(held?.session);
    await sleep(100);
    expect([downs, adapter.isLinked]).toEqual([[], true]);

    // lost again on the same link: its link lost
    again?.session.close({ condition: 'amqp:unauthorized-access' });
    await link.closed;
    await until(() => {
      return downs.length > 0;
    });

    // * attached again and refused: its link lost
    const next = await inboxUp({ adapter, script });

    await adapter.subscribe(NAME);
    script.policy.attach = ({ address }) => {
      return address === NAME_QUEUE ? { refuse: { condition: 'amqp:not-found' } } : 'take';
    };
    attachesOf(next, { address: NAME_QUEUE, role: 'receiver' })[0]?.link.close({
      condition: 'amqp:resource-deleted',
    });
    await next.closed;
    await until(() => {
      return downs.length > 1;
    });
    expect(attachesOf(next, { address: NAME_QUEUE, role: 'receiver' })).toHaveLength(2);

    // * a name let go is never attached again
    script.policy.attach = () => {
      return 'take';
    };

    const last = await inboxUp({ adapter, script });

    await adapter.subscribe(NAME);
    await adapter.unsubscribe(NAME);
    await sleep(100);
    expect(attachesOf(last, { address: NAME_QUEUE, role: 'receiver' })).toHaveLength(1);
    expect([downs.length, adapter.isLinked]).toEqual([2, true]);

    // * let go while its receiver is attached again: let go at once, its session ended before
    // that ATTACH is answered, and given no credit when that answer comes late (AMQP 1.0 §2.5.5)
    await adapter.subscribe(NAME);
    script.policy.attach = ({ address }) => {
      return address === NAME_QUEUE ? 'hold' : 'take';
    };

    const begun = last.sessions.length;

    attachesOf(last, { address: NAME_QUEUE, role: 'receiver' })
      .at(-1)
      ?.link.close({ condition: 'amqp:resource-deleted' });
    await last.until(() => {
      return last.sessions.length === begun + 1;
    });

    const reattaching = last.sessions.at(-1);

    script.policy.end = (session) => {
      return session === reattaching ? 'hold' : 'answer';
    };
    await adapter.unsubscribe(NAME);
    await last.until(() => {
      return last.endsHeld.includes(reattaching as never);
    });

    const attached = last.attaches.length;

    last.releaseAttaches();
    await sleep(100);
    expect(
      last.attaches.slice(attached).map((attach) => {
        return creditOf(attach.link as Sender);
      })
    ).toEqual([0]);
    expect(last.pastEnd).toEqual([]);
    last.releaseEnds();
    await sleep(100);
    expect([downs.length, adapter.isLinked]).toEqual([2, true]);
    await adapter.stop();

    // * subscribed again as it attaches again: held at once, its one receiver credited once its
    // ATTACH is answered
    script.policy.attach = () => {
      return 'take';
    };
    script.policy.end = () => {
      return 'answer';
    };

    const subscribing = await inboxUp({ adapter, script });

    await adapter.subscribe(NAME);
    script.policy.attach = ({ address }) => {
      return address === NAME_QUEUE ? 'hold' : 'take';
    };

    const opened = subscribing.sessions.length;
    const taken = subscribing.attaches.length;

    attachesOf(subscribing, { address: NAME_QUEUE, role: 'receiver' })
      .at(-1)
      ?.link.close({ condition: 'amqp:resource-deleted' });
    await subscribing.until(() => {
      return subscribing.sessions.length === opened + 1;
    });
    await adapter.subscribe(NAME);
    subscribing.releaseAttaches();
    await sleep(100);
    expect(subscribing.sessions).toHaveLength(opened + 1);
    expect(
      subscribing.attaches.slice(taken).map((attach) => {
        return creditOf(attach.link as Sender);
      })
    ).toEqual([1]);
    expect([downs.length, adapter.isLinked]).toEqual([2, true]);
    await adapter.stop();
  });

  test('holds one receiver of a name subscribed again after an unsubscription met it as it attached again, the one let go given no credit, whether its ATTACH is answered before that subscription, after it or never (spec 15.33)', async () => {
    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);

    for (const answered of ['before', 'after', 'never'] as const) {
      script.policy.attach = () => {
        return 'take';
      };
      script.policy.end = () => {
        return 'answer';
      };

      const link = await inboxUp({ adapter, script });

      await adapter.subscribe(NAME);
      script.policy.attach = ({ address }) => {
        return address === NAME_QUEUE ? 'hold' : 'take';
      };

      // its broker ends the name's receiver: attached again, its ATTACH held
      const begun = link.sessions.length;

      attachesOf(link, { address: NAME_QUEUE, role: 'receiver' })
        .at(-1)
        ?.link.close({ condition: 'amqp:resource-deleted' });
      await link.until(() => {
        return link.sessions.length === begun + 1;
      });

      const reattaching = link.sessions.at(-1);

      script.policy.end = (session) => {
        return session === reattaching ? 'hold' : 'answer';
      };

      // * let go as it attaches again: its session ended at once, before its ATTACH is answered
      await adapter.unsubscribe(NAME);
      await link.until(() => {
        return link.endsHeld.includes(reattaching as never);
      });

      const attached = link.attaches.length;

      script.policy.attach = () => {
        return 'take';
      };

      if (answered === 'before') {
        link.releaseAttaches();
        await sleep(100);
      }

      // * then subscribed anew: a receiver of its own, on a session of its own, credited
      await adapter.subscribe(NAME);

      if (answered === 'after') {
        link.releaseAttaches();
      }

      await sleep(100);

      // * the receiver let go is given no credit, and nothing goes on its session past its END
      const credits = link.attaches
        .slice(attached)
        .filter((attach) => {
          return attach.address === NAME_QUEUE && attach.role === 'receiver';
        })
        .map((attach) => {
          return [attach.session === reattaching, creditOf(attach.link as Sender)];
        });

      expect(credits).toEqual(
        {
          after: [
            [false, 1],
            [true, 0],
          ],
          before: [
            [true, 0],
            [false, 1],
          ],
          never: [[false, 1]],
        }[answered]
      );
      expect(link.pastEnd).toEqual([]);
      link.releaseEnds();
      await sleep(100);

      // * its next let-go detaches that one, and leaves no receiver of the name behind
      const detached = link.detached.length;

      await adapter.unsubscribe(NAME);
      expect(
        link.detached.slice(detached).map((attach) => {
          return attach.session === reattaching;
        })
      ).toEqual([false]);
      expect([downs.length, adapter.isLinked, link.pastEnd]).toEqual([0, true, []]);
      await adapter.stop();
    }
  });

  test('holds a name its broker ended as it first attached by its reattachment alone, so that an unsubscription as it attaches again ends that session and a later subscription attaches anew (spec 15.33)', async () => {
    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);
    const link = await inboxUp({ adapter, script });

    script.policy.attach = ({ address }) => {
      return address === NAME_QUEUE ? 'hold' : 'take';
    };

    // * its broker ends its first receiver as it answers its ATTACH: subscribed, and attached again
    const begun = link.sessions.length;
    const subscribing = adapter.subscribe(NAME);

    await link.until(() => {
      return link.sessions.length === begun + 1;
    });
    await sleep(50);
    link.releaseAttaches();
    attachesOf(link, { address: NAME_QUEUE, role: 'receiver' })
      .at(-1)
      ?.link.close({ condition: 'amqp:resource-deleted' });
    await subscribing;
    await link.until(() => {
      return link.sessions.length === begun + 2;
    });

    const reattaching = link.sessions.at(-1);

    script.policy.end = (session) => {
      return session === reattaching ? 'hold' : 'answer';
    };

    // * let go as it attaches again: that session ended at once, before its ATTACH is answered
    await adapter.unsubscribe(NAME);
    await link.until(() => {
      return link.endsHeld.includes(reattaching as never);
    });

    const attached = link.attaches.length;

    link.releaseAttaches();
    await sleep(100);
    expect(
      link.attaches.slice(attached).map((attach) => {
        return creditOf(attach.link as Sender);
      })
    ).toEqual([0]);
    expect(link.pastEnd).toEqual([]);
    link.releaseEnds();

    // * subscribed later: attached anew, and credited
    script.policy.attach = () => {
      return 'take';
    };

    const anew = link.attaches.length;

    await adapter.subscribe(NAME);
    await sleep(100);
    expect(
      link.attaches.slice(anew).map((attach) => {
        return [attach.address, creditOf(attach.link as Sender)];
      })
    ).toEqual([[NAME_QUEUE, 1]]);
    expect([downs.length, adapter.isLinked, link.pastEnd]).toEqual([0, true, []]);
    await adapter.stop();
  });

  test('lets a name attached again go once what it handed on was settled, its DETACH after its DISPOSITION, held from before its credit went (spec 15.33, 15.34)', async () => {
    const adapter = adapterOf(script);
    const { downs, messages } = heardOf(adapter);
    const link = await inboxUp({ adapter, script });

    await adapter.subscribe(NAME);

    // its broker ends the name's receiver: attached again, credited, and a message handed on
    attachesOf(link, { address: NAME_QUEUE, role: 'receiver' })[0]?.link.close({
      condition: 'amqp:resource-deleted',
    });
    await link.until(() => {
      return attachesOf(link, { address: NAME_QUEUE, role: 'receiver' }).length === 2;
    });

    const again = attachesOf(link, { address: NAME_QUEUE, role: 'receiver' })[1] as IScriptedAttach;
    const sender = again.link as Sender;

    await until(() => {
      return sender.sendable();
    });

    const delivery = sender.send(dataOf(Uint8Array.of(1)));
    let outcomeAtDetach: string | undefined;

    link.connection.on('sender_close', (closing: EventContext) => {
      if (closing.sender === sender) {
        outcomeAtDetach = outcomeOf(delivery);
      }
    });
    await until(() => {
      return messages.length === 1;
    });

    // * let go before what it handed on is settled: no DETACH until its DISPOSITION went
    let isLetGo = false;
    const unsubscribing = adapter.unsubscribe(NAME).then(() => {
      isLetGo = true;
    });

    await sleep(100);
    expect([isLetGo, link.detached.includes(again), link.ended.includes(again.session)]).toEqual([
      false,
      false,
      false,
    ]);
    messages[0]?.settle();
    await unsubscribing;
    expect([outcomeAtDetach, link.detached.includes(again)]).toEqual(['accepted', true]);
    expect([downs.length, adapter.isLinked]).toEqual([0, true]);
    await adapter.stop();
  });

  test('stops while a name attaches again by ending that session at once, its receiver given no credit, and attaches no name its broker ends during its stop (spec 15.33)', async () => {
    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);
    const link = await inboxUp({ adapter, script });

    await adapter.subscribe(NAME);

    // its broker ends the name's receiver: attached again, its ATTACH held, and the deletion of
    // its inbox that its stop asks held too
    script.policy.attach = ({ address }) => {
      return address === NAME_QUEUE ? 'hold' : 'take';
    };
    script.policy.answer = () => {
      return 'hold';
    };

    const begun = link.sessions.length;

    attachesOf(link, { address: NAME_QUEUE, role: 'receiver' })[0]?.link.close({
      condition: 'amqp:resource-deleted',
    });
    await link.until(() => {
      return link.sessions.length === begun + 1;
    });

    const reattaching = link.sessions.at(-1);

    script.policy.end = (session) => {
      return session === reattaching ? 'hold' : 'answer';
    };

    const stopping = adapter.stop();

    await link.until(() => {
      return link.requests.some(({ method }) => {
        return method === 'DELETE';
      });
    });

    // * its ATTACH answered as its stop deletes its inbox: its session ended, never credited
    const attached = link.attaches.length;

    link.releaseAttaches();
    await sleep(100);
    expect(
      link.attaches.slice(attached).map((attach) => {
        return creditOf(attach.link as Sender);
      })
    ).toEqual([0]);
    expect([link.endsHeld.includes(reattaching as never), link.pastEnd]).toEqual([true, []]);
    link.releaseEnds();
    link.requests
      .find(({ method }) => {
        return method === 'DELETE';
      })
      ?.answer(200);
    await stopping;
    expect([downs, adapter.isLinked]).toEqual([[], false]);

    // * a name its broker ends as its stop sends what it was handed is never attached again
    script.policy.attach = () => {
      return 'take';
    };
    script.policy.answer = ({ method }) => {
      return method === 'PUT' ? 201 : method === 'POST' ? 204 : 200;
    };
    script.policy.end = () => {
      return 'answer';
    };

    const next = await inboxUp({ adapter, script });

    await adapter.subscribe(NAME);
    script.policy.settle = () => {
      return 'hold';
    };

    const publishing = settledOf(adapter.publish({ payload: Uint8Array.of(1), topic: INBOX }));

    await next.until(() => {
      return next.deliveries.length === 1;
    });

    const stoppingNext = adapter.stop();
    const sessions = next.sessions.length;

    attachesOf(next, { address: NAME_QUEUE, role: 'receiver' })[0]?.link.close({
      condition: 'amqp:resource-deleted',
    });
    await sleep(100);
    expect(next.sessions.length).toBe(sessions);
    script.policy.settle = () => {
      return 'accepted';
    };
    next.deliveries[0]?.delivery.accept();
    await stoppingNext;
    await publishing;
    expect([downs, adapter.isLinked]).toEqual([[], false]);
  });

  test('attaches a name again within one connectTimeout, past which its link is lost (spec 15.33, 15.37)', async () => {
    const adapter = adapterOf(script, { connectTimeout: 400 });
    const { downs } = heardOf(adapter);

    // * its ATTACH answered within it: held and credited, its link kept
    const within = await inboxUp({ adapter, script });

    await adapter.subscribe(NAME);
    script.policy.attach = ({ address }) => {
      return address === NAME_QUEUE ? 'hold' : 'take';
    };

    const opened = within.sessions.length;

    attachesOf(within, { address: NAME_QUEUE, role: 'receiver' })[0]?.link.close({
      condition: 'amqp:resource-deleted',
    });
    await within.until(() => {
      return within.sessions.length === opened + 1;
    });
    await sleep(200);

    const taken = within.attaches.length;

    within.releaseAttaches();
    await sleep(400);
    expect(
      within.attaches.slice(taken).map((attach) => {
        return creditOf(attach.link as Sender);
      })
    ).toEqual([1]);
    expect([downs, adapter.isLinked]).toEqual([[], true]);
    script.policy.attach = () => {
      return 'take';
    };
    await adapter.stop();

    // * not answered within it: its link lost
    const past = await inboxUp({ adapter, script });

    await adapter.subscribe(NAME);
    script.policy.attach = ({ address }) => {
      return address === NAME_QUEUE ? 'hold' : 'take';
    };

    const begun = past.sessions.length;

    attachesOf(past, { address: NAME_QUEUE, role: 'receiver' })[0]?.link.close({
      condition: 'amqp:resource-deleted',
    });
    await past.until(() => {
      return past.sessions.length === begun + 1;
    });
    await sleep(200);
    expect([downs, adapter.isLinked]).toEqual([[], true]);
    await until(() => {
      return downs.length > 0;
    });
    expect([downs.length, adapter.isLinked]).toEqual([1, false]);
    script.policy.attach = () => {
      return 'take';
    };
  });

  test('reports its sending session ended by its broker as the refusal of each publication it held, naming its condition', async () => {
    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);
    const link = await inboxUp({ adapter, script });

    script.policy.settle = () => {
      return 'hold';
    };

    const publishing = [1, 2].map((index) => {
      return settledOf(adapter.publish({ payload: Uint8Array.of(index), topic: INBOX }));
    });

    await link.until(() => {
      return link.deliveries.length === 2;
    });

    const sessions = link.sessions.length;

    link.deliveries[0]?.receiver.session.close({
      condition: 'amqp:unauthorized-access',
      description: 'write access to topic bead.i.ada denied',
    });

    for (const settled of await Promise.all(publishing)) {
      expect(String(settled)).toContain(
        'the broker of ada ended the session that sends to inboxes: amqp:unauthorized-access'
      );
    }

    expect([adapter.isLinked, downs]).toEqual([true, []]);

    // * the next publication on a session and a sender of its own
    script.policy.settle = () => {
      return 'accepted';
    };
    expect(await adapter.publish({ payload: Uint8Array.of(3), topic: INBOX })).toBe(
      BROKER_PUBLISHED.TAKEN
    );
    expect(link.sessions).toHaveLength(sessions + 1);
    expect(link.deliveries[2]?.receiver.session).not.toBe(link.deliveries[0]?.receiver.session);

    // and one to a name, on its own sending session, which the inboxes' end left alone
    expect(await adapter.publish({ payload: Uint8Array.of(4), topic: NAME })).toBe(
      BROKER_PUBLISHED.TAKEN
    );
    expect(link.deliveries[3]?.receiver.session).not.toBe(link.deliveries[2]?.receiver.session);
    await adapter.stop();
  });

  // spec 15.16, 15.24
  test('refuses as it is asked a message or a receiver to a topic that is not of tokens, and sends or attaches neither', async () => {
    const adapter = adapterOf(script);
    // the receivers it attached, its management's reply link aside
    const receivers = (link: IAmqpScriptedLink): (string | undefined)[] => {
      return link.attaches
        .filter(({ address, role }) => {
          return role === 'receiver' && address !== '/management';
        })
        .map(({ address }) => {
          return address;
        });
    };

    // * refused first, its link not up: no word of its topic
    await expect(
      adapter.publish({ payload: Uint8Array.of(0), topic: ['bead', 'i', 'a/b'] })
    ).rejects.toThrow(new GenericError('a publication to a topic that is not of tokens'));

    const link = await linkUp({ adapter, script });

    // * each refused at once: the first message its broker reads is the one after them
    for (const topic of [
      ['bead', 'i', 'a/b'],
      ['bead', 's', 'a.b'],
      ['bead', 'i', ''],
    ]) {
      await expect(adapter.publish({ payload: Uint8Array.of(1), topic })).rejects.toThrow(
        'a publication to a topic that is not of tokens'
      );
    }

    expect(await adapter.publish({ payload: Uint8Array.of(2), topic: INBOX })).toBe(
      BROKER_PUBLISHED.TAKEN
    );
    expect(
      link.deliveries.map(({ message }) => {
        return message.to;
      })
    ).toEqual(['/exchanges/bead/bead.i.ada']);

    // and the first receiver it attaches is the one after the refused, an inbox's and a name's
    await expect(adapter.subscribe(['bead', 'i', 'a/b'])).rejects.toThrow(
      new GenericError('a subscription to a topic that is not of tokens')
    );
    await expect(adapter.subscribe(['bead', 's', '#'])).rejects.toThrow(
      'a subscription to a topic that is not of tokens'
    );
    await adapter.subscribe(INBOX);
    expect(receivers(link)).toEqual([INBOX_QUEUE]);
    await adapter.stop();
  });

  test('subscribes a name on a session of its own, unsettled, first, no max-message-size, held once its ATTACH named its source (spec 15.34)', async () => {
    const adapter = adapterOf(script);
    const link = await inboxUp({ adapter, script });
    let isHeld = false;

    script.policy.attach = ({ address }) => {
      return address === NAME_QUEUE ? 'hold' : 'take';
    };

    const subscribing = adapter.subscribe(NAME, { group: 'interop' }).then(() => {
      isHeld = true;
    });

    await link.until(() => {
      return link.sessions.length === 6;
    });
    await sleep(100);
    expect(isHeld).toBe(false);
    link.releaseAttaches();
    await subscribing;

    // * a name held, subscribed again, is held at once, no second ATTACH
    await adapter.subscribe(NAME);
    expect(attachesOf(link, { address: NAME_QUEUE, role: 'receiver' })).toHaveLength(1);

    const [name] = attachesOf(link, { address: NAME_QUEUE, role: 'receiver' });
    const [inbox] = attachesOf(link, { address: INBOX_QUEUE, role: 'receiver' });

    // * its group the name's queue itself, on a session no other link holds
    expect(name?.session).not.toBe(inbox?.session);
    expect(name?.attach).toMatchObject({ rcv_settle_mode: 0, snd_settle_mode: 0 });
    expect(name?.attach['max_message_size'] ?? null).toBeNull();
    expect(inbox?.attach['max_message_size'] ?? null).toBeNull();
    await adapter.stop();

    // * its stop: each receiver detached, then its CLOSE of no error
    expect(link.detached).toEqual(expect.arrayContaining([name, inbox]));
    expect(link.closeFrame?.error ?? null).toBeNull();
    expect(link.closeFrame).toBeDefined();

    // at most once, settled
    const quick = adapterOf(script, { delivery: BROKER_DELIVERIES.AT_MOST_ONCE });
    const quickLink = await linkUp({ adapter: quick, script });

    script.policy.attach = () => {
      return 'take';
    };
    await quick.subscribe(NAME);
    expect(
      attachesOf(quickLink, { address: NAME_QUEUE, role: 'receiver' })[0]?.attach
    ).toMatchObject({ snd_settle_mode: 1 });
    await quick.stop();
  });

  test("refuses a name whose ATTACH names no source and is detached, whose session its broker ends, or past its broker's channel-max, naming it, and keeps every other (spec 15.34)", async () => {
    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);
    const link = await inboxUp({ adapter, script });

    await adapter.subscribe(NAME);
    script.policy.attach = ({ address }) => {
      if (address === '/queues/bead.s.absent') {
        return { refuse: { condition: 'amqp:not-found', description: 'no queue bead.s.absent' } };
      }

      if (address === '/queues/bead.s.denied') {
        return { endSession: { condition: 'amqp:unauthorized-access' } };
      }

      return 'take';
    };
    await expect(adapter.subscribe(['bead', 's', 'absent'])).rejects.toThrow(
      'the broker of ada refused the subscription to bead.s.absent: amqp:not-found, no queue bead.s.absent'
    );
    await expect(adapter.subscribe(['bead', 's', 'denied'])).rejects.toThrow(
      'the broker of ada refused the subscription to bead.s.denied: amqp:unauthorized-access'
    );
    await sleep(100);
    expect(link.detached).toEqual(
      attachesOf(link, { address: '/queues/bead.s.absent', role: 'receiver' })
    );
    expect([downs, adapter.isLinked]).toEqual([[], true]);
    await adapter.stop();

    // * past its broker's channel-max: four sessions beside its names, so two names under 5
    const narrow = await createAmqpScript({ channelMax: 5 });

    try {
      const bounded = adapterOf(narrow);
      const boundedLink = await inboxUp({ adapter: bounded, script: narrow });

      await bounded.subscribe(['bead', 's', 'one']);
      await bounded.subscribe(['bead', 's', 'two']);

      const begun = boundedLink.sessions.length;

      await expect(bounded.subscribe(['bead', 's', 'three'])).rejects.toThrow(
        'the broker of ada gives 6 sessions a connection, its channel-max 5, so no session for bead.s.three'
      );
      // * refused before a session began for it
      await sleep(50);
      expect(boundedLink.sessions).toHaveLength(begun);
      expect(bounded.isLinked).toBe(true);
      await bounded.stop();
    } finally {
      await narrow[Symbol.asyncDispose]();
    }

    // * sessions it ended whose END its broker never answered hold their channels: two names failed
    // past their bound, so a third under channel-max 5 waits, and fails at its own, its link kept
    const holding = await createAmqpScript({ channelMax: 5 });

    try {
      const bounded = adapterOf(holding, { connectTimeout: 1_000 });
      const boundedLink = await inboxUp({ adapter: bounded, script: holding });

      holding.policy.attach = ({ address }) => {
        return address?.startsWith('/queues/bead.s.') === true ? 'hold' : 'take';
      };
      holding.policy.end = () => {
        return 'hold';
      };

      for (const queue of ['bead.s.one', 'bead.s.two']) {
        expect(
          await Promise.race([
            settledOf(bounded.subscribe(queue.split('.'))),
            sleep(10_000, 'no failure'),
          ]),
          `ended: ${queue} failed past its bound`
        ).toMatchObject({
          message: `the subscription of ada to ${queue} was not held within 1000 ms, its connectTimeout`,
        });
      }

      await boundedLink.until(() => {
        return boundedLink.endsHeld.length === 2;
      });

      const begun = boundedLink.sessions.length;

      await expect(bounded.subscribe(['bead', 's', 'three'])).rejects.toThrow(
        "the subscription of ada to bead.s.three was not held within 1000 ms, its connectTimeout, no session of its link freed a channel under its broker's channel-max, 5"
      );
      // * a BEGIN for it would have come before the next TRANSFER (AMQP 1.0 §2.4)
      await bounded.publish({ payload: Uint8Array.of(1), topic: ['bead', 'i', 'peer'] });
      expect(boundedLink.sessions, 'ended: no session began for it').toHaveLength(begun);
      expect(bounded.isLinked, 'ended: its link kept').toBe(true);
      await bounded.stop();
    } finally {
      await holding[Symbol.asyncDispose]();
    }
  });

  test("tells its link lost before it fails a name's subscription whose ATTACH is pending, its connection cut or closed by its broker (spec 15.21, 15.24, 15.33)", async () => {
    // * the cut and a CLOSE naming an error; rhea holds its inbox on channel 0 for the whole link,
    // so no name's session is on a channel below it
    const legs: [string, (link: IAmqpScriptedLink) => void][] = [
      [
        'cut',
        (link) => {
          link.cut();
        },
      ],
      [
        'closed, amqp:internal-error',
        (link) => {
          link.connection.close({ condition: 'amqp:internal-error', description: 'scripted' });
        },
      ],
    ];

    for (const [name, end] of legs) {
      // the adapter alone: its down told before the subscription fails, in the loss's words
      {
        const adapter = adapterOf(script);
        const { downs } = heardOf(adapter);
        const link = await inboxUp({ adapter, script });

        script.policy.attach = ({ address }) => {
          return address === NAME_QUEUE ? 'hold' : 'take';
        };

        const subscribing = adapter.subscribe(NAME);
        const toldAsItFailed = subscribing.then(
          () => {
            return -1;
          },
          (error: unknown) => {
            return { downs: downs.length, message: (error as Error).message };
          }
        );

        await link.until(() => {
          return link.heldAttaches === 1;
        });
        script.policy.attach = () => {
          return 'take';
        };
        end(link);
        expect(await toldAsItFailed, `${name}: its loss told first`).toMatchObject({
          downs: 1,
          message: expect.stringMatching(/^the link of ada went down/u),
        });
        expect(downs, `${name}: told once`).toHaveLength(1);
        await adapter.stop();
      }

      // * a participant over it: its server's start settles started, nothing is reported, and its
      // next link serves the name
      {
        const participant = createBrokerParticipant({
          adapter: adapterOf(script),
          heartbeat: Infinity,
          reconnect: { delay: 0 },
        });
        const reported: string[] = [];

        participant.on('error', (error) => {
          reported.push(error.message);
        });

        const starting = participant.start();
        const link = await script.link();

        await starting;
        script.policy.attach = ({ address }) => {
          return address === NAME_QUEUE ? 'hold' : 'take';
        };

        const serving = participant.server({ names: ['interop'] }).start();

        await link.until(() => {
          return link.heldAttaches === 1;
        });
        script.policy.attach = () => {
          return 'take';
        };
        end(link);
        await serving;

        const next = await script.link();

        await next.attachOf(NAME_QUEUE, { role: 'receiver' });
        await until(() => {
          return [...participant.names].includes('interop');
        });
        expect([...participant.names], `${name}: its next link serves it`).toEqual(['interop']);
        expect(reported, `${name}: nothing reported`).toEqual([]);
        await participant.stop();
      }
    }
  });

  test("fails a name's subscription not held within connectTimeout, ends its session and keeps its link, gives no credit to an ATTACH answered after that END, and lets that name go at once (spec 15.34)", async () => {
    test.setTimeout(60_000);

    const pastBound = (queue: string): string => {
      return `the subscription of ada to ${queue} was not held within 1000 ms, its connectTimeout`;
    };

    // * its ATTACH withheld: past its bound, its session's END, then the late ATTACH, given no
    // credit, and that END answered; its let-go settles at once, and its link takes another name
    {
      const adapter = adapterOf(script, { connectTimeout: 1_000 });
      const { downs } = heardOf(adapter);
      const link = await inboxUp({ adapter, script });

      script.policy.attach = ({ address }) => {
        return address === NAME_QUEUE ? 'hold' : 'take';
      };
      script.policy.end = () => {
        return 'hold';
      };

      const subscribing = settledOf(adapter.subscribe(NAME));
      const failure = await Promise.race([subscribing, sleep(10_000, 'no failure')]);

      expect(failure, 'attach: failed past its bound').toBeInstanceOf(GenericError);
      expect(failure, 'attach: in its words').toMatchObject({
        message: pastBound('bead.s.interop'),
      });
      await link.until(() => {
        return link.endsHeld.length === 1;
      });
      await adapter.unsubscribe(NAME);
      script.policy.attach = () => {
        return 'take';
      };
      script.policy.end = () => {
        return 'answer';
      };
      link.releaseAttaches();
      link.releaseEnds();
      await adapter.subscribe(['bead', 's', 'second']);

      // ! a FLOW for the late ATTACH would have come before the next ATTACH (AMQP 1.0 §2.4)
      const [late] = attachesOf(link, { address: NAME_QUEUE, role: 'receiver' });

      expect(creditOf(late?.link as Sender), 'attach: no credit').toBe(0);
      expect(link.pastEnd, 'attach: nothing past its END').toEqual([]);
      expect([adapter.isLinked, downs], 'attach: its link kept').toEqual([true, []]);
      await adapter.stop();
    }

    // * its BEGIN withheld: past its bound, and its END once its BEGIN came
    {
      const adapter = adapterOf(script, { connectTimeout: 1_000 });
      const { downs } = heardOf(adapter);
      const link = await inboxUp({ adapter, script });

      script.policy.begin = () => {
        return 'hold';
      };

      const subscribing = settledOf(adapter.subscribe(NAME));
      const failure = await Promise.race([subscribing, sleep(10_000, 'no failure')]);

      expect(failure, 'begin: failed past its bound').toBeInstanceOf(GenericError);
      expect(failure, 'begin: in its words').toMatchObject({
        message: pastBound('bead.s.interop'),
      });
      script.policy.begin = () => {
        return 'answer';
      };
      // * an END that went would come before this publication's frames (AMQP 1.0 §2.4)
      await adapter.publish({ payload: Uint8Array.of(1), topic: ['bead', 'i', 'peer'] });
      expect(
        link.beginsHeld.flatMap(({ performatives }) => {
          return performatives;
        }),
        'begin: no END before its BEGIN came'
      ).not.toContain('end');

      const sessions = link.sessions.length;

      link.releaseBegins();
      await link.until(() => {
        return link.ended.includes(link.sessions[sessions] as Session);
      });
      await adapter.subscribe(['bead', 's', 'second']);
      expect([adapter.isLinked, downs], 'begin: its link kept').toEqual([true, []]);
      await adapter.stop();
    }

    // * a participant's name whose ATTACH is withheld as it links anew: reported in the timeout's
    // words, then up with its other name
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

      await starting;
      script.policy.attach = ({ address }) => {
        return address === '/queues/bead.s.beta' ? 'hold' : 'take';
      };
      first.cut();
      await script.link();
      await until(() => {
        return states.length === 3;
      }, 10_000);
      expect(states, 'participant: up again').toEqual(['up', 'down', 'up']);
      expect(reported, 'participant: reported').toEqual([
        `the name beta is not served: ${pastBound('bead.s.beta')}`,
      ]);
      expect([...participant.names], 'participant: unheld').toEqual(['alpha']);
      script.policy.attach = () => {
        return 'take';
      };
      await participant.stop();
    }
  });

  test("waits for the channel an ended session holds, begins each name's session as its broker's END comes, in the order asked, and fails one past its connectTimeout, naming channel-max, its link kept (spec 15.34)", async () => {
    test.setTimeout(60_000);

    const waits = async (): Promise<void> => {
      await using narrow = await narrowUp({ channelMax: 5, names: ['one', 'two'] });
      const { adapter, downs, link } = narrow;

      narrow.holdEnds();
      await adapter.unsubscribe(nameOf('one'));
      await adapter.unsubscribe(nameOf('two'));
      await link.until(() => {
        return link.endsHeld.length === 2;
      });

      const begun = link.sessions.length;
      const three = watchedOf(adapter.subscribe(nameOf('three')));
      const four = watchedOf(adapter.subscribe(nameOf('four')));

      await silence();
      expect(link.sessions, 'no BEGIN while both ENDs are held').toHaveLength(begun);
      expect([three.said, four.said]).toEqual([undefined, undefined]);

      link.releaseEnd();
      await link.until(() => {
        return three.said !== undefined;
      });
      expect([three.said, four.said, link.sessions.length], 'the first asked, alone').toEqual([
        'done',
        undefined,
        begun + 1,
      ]);
      link.releaseEnd();
      await link.until(() => {
        return four.said !== undefined;
      });
      expect([four.said, link.sessions.length], 'then the second').toEqual(['done', begun + 2]);

      // * past what the names held leave: refused at once, waiting for nothing
      expect(await atOnce(adapter.subscribe(nameOf('five')))).toMatchObject({
        message:
          'the broker of ada gives 6 sessions a connection, its channel-max 5, so no session for bead.s.five',
      });
      expect(narrow.highest()).toBeLessThanOrEqual(5);
      expect([downs, adapter.isLinked]).toEqual([[], true]);
    };

    const fails = async (): Promise<void> => {
      await using narrow = await narrowUp({
        channelMax: 5,
        connectTimeout: 1_000,
        names: ['one', 'two'],
      });
      const { adapter, downs } = narrow;

      narrow.holdEnds();
      await adapter.unsubscribe(nameOf('one'));
      expect(await settledOf(adapter.subscribe(nameOf('three')))).toMatchObject({
        message:
          "the subscription of ada to bead.s.three was not held within 1000 ms, its connectTimeout, no session of its link freed a channel under its broker's channel-max, 5",
      });
      await silence();
      expect([downs, adapter.isLinked], 'its link kept').toEqual([[], true]);
    };

    await Promise.all([waits(), fails()]);
  });

  test('lets go at once of a name whose session waits for a channel, beginning none (spec 15.34)', async () => {
    test.setTimeout(60_000);

    const asked = async (): Promise<void> => {
      await using narrow = await narrowUp({ channelMax: 5, names: ['one', 'two'] });
      const { adapter, downs, link } = narrow;

      narrow.holdEnds();
      await adapter.unsubscribe(nameOf('one'));
      await adapter.unsubscribe(nameOf('two'));
      await link.until(() => {
        return link.endsHeld.length === 2;
      });

      const begun = link.sessions.length;
      const three = watchedOf(adapter.subscribe(nameOf('three')));

      expect(await atOnce(adapter.unsubscribe(nameOf('three')))).toBeUndefined();
      expect(three.said).toBe('the subscription to bead.s.three was let go as it attached');
      narrow.answerEnds();
      link.releaseEnds();
      await silence();
      expect(link.sessions, 'asked: no BEGIN').toHaveLength(begun);
      expect([downs, adapter.isLinked]).toEqual([[], true]);
    };

    const attachedAgain = async (): Promise<void> => {
      await using narrow = await narrowUp({ channelMax: 5, names: ['one', 'two'] });
      const { adapter, downs, link } = narrow;

      narrow.holdEnds();
      await adapter.unsubscribe(nameOf('one'));
      attachesOf(link, { address: queueOf('two'), role: 'receiver' })[0]?.link.close({
        condition: 'amqp:resource-deleted',
      });
      await link.until(() => {
        return link.endsHeld.length === 2;
      });

      const begun = link.sessions.length;

      expect(await atOnce(adapter.unsubscribe(nameOf('two')))).toBeUndefined();
      narrow.answerEnds();
      link.releaseEnds();
      await silence();
      expect(link.sessions, 'attached again: no BEGIN').toHaveLength(begun);
      expect([downs, adapter.isLinked]).toEqual([[], true]);
    };

    const stopped = async (): Promise<void> => {
      await using narrow = await narrowUp({ channelMax: 5, names: ['one', 'two'] });
      const { adapter, link, script } = narrow;

      // * a publication without credit keeps its stop's drain open past the END
      script.policy.credit = 0;
      narrow.detachSender();
      await link.until(() => {
        return link.ended.length === 3;
      });

      const published = watchedOf(narrow.publish());

      await link.until(() => {
        return attachesOf(link, { address: undefined, role: 'sender' }).length === 3;
      });
      script.policy.credit = 1_000;
      narrow.holdEnds();
      await adapter.unsubscribe(nameOf('one'));
      await link.until(() => {
        return link.endsHeld.length === 1;
      });

      const three = watchedOf(adapter.subscribe(nameOf('three')));
      const begun = link.sessions.length;
      const stopping = watchedOf(adapter.stop());

      narrow.answerEnds();
      link.releaseEnd();
      await silence();
      expect(link.sessions, 'its stop: no BEGIN').toHaveLength(begun);
      expect([published.said, three.said, stopping.said]).toEqual([
        undefined,
        undefined,
        undefined,
      ]);
      link.grantCredit(
        attachesOf(link, { address: undefined, role: 'sender' })[2] as IScriptedAttach,
        1
      );
      await link.until(() => {
        return stopping.said !== undefined;
      });
      expect([published.said, three.said]).toEqual([
        BROKER_PUBLISHED.TAKEN,
        'the link of ada stopped',
      ]);
      expect(attachesOf(link, { address: queueOf('three'), role: 'receiver' })).toEqual([]);
    };

    await Promise.all([asked(), attachedAgain(), stopped()]);
  });

  test("attaches a lost name again before a sending session and a new name that wait for a channel, none past its broker's channel-max (spec 15.33, 15.34)", async () => {
    test.setTimeout(60_000);

    const againOf = async (link: IAmqpScriptedLink): Promise<void> => {
      attachesOf(link, { address: queueOf('two'), role: 'receiver' })[0]?.link.close({
        condition: 'amqp:resource-deleted',
      });
      await link.until(() => {
        return attachesOf(link, { address: queueOf('two'), role: 'receiver' }).length === 2;
      });
    };

    const beforeSending = async (): Promise<void> => {
      await using narrow = await narrowUp({ channelMax: 5, names: ['one', 'two'] });
      const { adapter, downs, link } = narrow;

      narrow.holdEnds();
      narrow.detachSender();
      await link.until(() => {
        return link.endsHeld.length === 1;
      });

      const published = watchedOf(narrow.publish());

      narrow.answerEnds();
      await againOf(link);
      await silence();
      expect([published.said, downs, adapter.isLinked]).toEqual([undefined, [], true]);
      expect(narrow.highest()).toBeLessThanOrEqual(4);
    };

    const beforeAsked = async (): Promise<void> => {
      await using narrow = await narrowUp({
        channelMax: 5,
        connectTimeout: 1_000,
        names: ['one', 'two'],
      });
      const { adapter, downs, link } = narrow;

      narrow.holdEnds();
      await adapter.unsubscribe(nameOf('one'));
      await link.until(() => {
        return link.endsHeld.length === 1;
      });

      const three = watchedOf(adapter.subscribe(nameOf('three')));

      narrow.answerEnds();
      await againOf(link);
      await link.until(() => {
        return three.said !== undefined;
      });
      expect(three.said, 'the new name fails alone').toContain('its connectTimeout, no session');
      await silence();
      expect([downs, adapter.isLinked]).toEqual([[], true]);
      expect(narrow.highest()).toBeLessThanOrEqual(4);
    };

    const sendingBeforeAsked = async (): Promise<void> => {
      await using narrow = await narrowUp({ channelMax: 5, names: ['one', 'two'] });
      const { adapter, link } = narrow;

      narrow.holdEnds();
      await adapter.unsubscribe(nameOf('one'));
      narrow.detachSender();
      await link.until(() => {
        return link.endsHeld.length === 2;
      });

      const three = watchedOf(adapter.subscribe(nameOf('three')));
      const published = watchedOf(narrow.publish());

      link.releaseEnd();
      await link.until(() => {
        return published.said !== undefined;
      });
      await silence();
      expect([published.said, three.said]).toEqual([BROKER_PUBLISHED.TAKEN, undefined]);
      link.releaseEnd();
      await link.until(() => {
        return three.said !== undefined;
      });
      expect(three.said).toBe('done');
      expect(narrow.highest()).toBeLessThanOrEqual(4);
    };

    await Promise.all([beforeSending(), beforeAsked(), sendingBeforeAsked()]);
  });

  test('begins its next sending session once a channel is free, its publications waiting in it, and loses its link where its sender is not attached within its connectTimeout (spec 15.33, 15.34)', async () => {
    test.setTimeout(60_000);

    const lost =
      'the link of ada was lost: its sender to inboxes was not attached within 1000 ms, its connectTimeout';
    const unfreed = (channelMax: number): string => {
      return `, no session of its link freed a channel under its broker's channel-max, ${String(channelMax)}`;
    };

    const waits = async (): Promise<void> => {
      await using narrow = await narrowUp({ channelMax: 4, names: ['one'] });
      const { adapter, downs, link } = narrow;

      narrow.holdEnds();
      narrow.detachSender();
      await link.until(() => {
        return link.endsHeld.length === 1;
      });

      const begun = link.sessions.length;
      const published = watchedOf(narrow.publish());
      const bound = sleep(11_000);

      await silence();
      expect([published.said, link.sessions.length, adapter.isLinked]).toEqual([
        undefined,
        begun,
        true,
      ]);
      link.releaseEnd();
      await link.until(() => {
        return published.said !== undefined;
      });
      expect(published.said).toBe(BROKER_PUBLISHED.TAKEN);
      await bound;
      expect([downs, adapter.isLinked], 'its bound cleared').toEqual([[], true]);
    };

    const withheld = async (what: 'ATTACH' | 'BEGIN' | 'END'): Promise<void> => {
      await using narrow = await narrowUp({
        channelMax: 4,
        connectTimeout: 1_000,
        names: ['one'],
      });
      const { adapter, downs, link, script } = narrow;

      if (what === 'END') {
        narrow.holdEnds();
        narrow.detachSender();
        await link.until(() => {
          return link.endsHeld.length === 1;
        });
      } else {
        script.policy[what === 'BEGIN' ? 'begin' : 'attach'] = () => {
          return 'hold';
        };
        attachesOf(link, { address: undefined, role: 'sender' })[0]?.session.close({
          condition: 'amqp:not-found',
        });
        await sleep(200);
      }

      expect(await settledOf(narrow.publish()), what).toMatchObject({
        message: `${lost}${what === 'END' ? unfreed(4) : ''}`,
      });
      expect([downs.length, adapter.isLinked], `${what}: one down`).toEqual([1, false]);
    };

    const stopped = async (): Promise<void> => {
      await using narrow = await narrowUp({
        channelMax: 4,
        connectTimeout: 6_000,
        names: ['one'],
      });
      const { adapter, downs, link } = narrow;

      narrow.holdEnds();
      narrow.detachSender();
      await link.until(() => {
        return link.endsHeld.length === 1;
      });

      const published = watchedOf(narrow.publish());

      await sleep(4_000);

      const stopping = watchedOf(adapter.stop());

      await sleep(5_000);
      expect([published.said, stopping.said], "its stop past the session's bound").toEqual([
        undefined,
        undefined,
      ]);
      await link.until(() => {
        return stopping.said !== undefined;
      });
      expect([published.said, downs]).toEqual(['the link of ada stopped', []]);
    };

    // * a name that waits beside it fails with that loss, before its own bound
    const besideAName = async (): Promise<void> => {
      await using narrow = await narrowUp({
        channelMax: 5,
        connectTimeout: 1_000,
        names: ['one', 'two'],
      });
      const { adapter, downs, link } = narrow;

      narrow.holdEnds();
      await adapter.unsubscribe(nameOf('one'));
      narrow.detachSender();
      await link.until(() => {
        return link.endsHeld.length === 2;
      });

      const published = watchedOf(narrow.publish());

      await sleep(500);

      const three = watchedOf(adapter.subscribe(nameOf('three')));

      await link.until(() => {
        return three.said !== undefined;
      });
      expect([published.said, three.said]).toEqual([
        `${lost}${unfreed(5)}`,
        `${lost}${unfreed(5)}`,
      ]);
      expect(downs).toHaveLength(1);
    };

    // * a link lost while all three kinds wait fails each at once, and none reaches the next link
    const cut = async (): Promise<void> => {
      await using narrow = await narrowUp({
        channelMax: 5,
        connectTimeout: 1_500,
        names: ['one', 'two'],
      });
      const { adapter, downs, link, script } = narrow;

      narrow.holdEnds();
      await adapter.unsubscribe(nameOf('one'));
      narrow.detachSender();
      await link.until(() => {
        return link.endsHeld.length === 2;
      });

      const published = watchedOf(narrow.publish());
      const three = watchedOf(adapter.subscribe(nameOf('three')));

      attachesOf(link, { address: queueOf('two'), role: 'receiver' })[0]?.link.close({
        condition: 'amqp:resource-deleted',
      });
      await link.until(() => {
        return link.endsHeld.length === 3;
      });
      link.cut();
      await link.until(() => {
        return published.said !== undefined && three.said !== undefined;
      });
      expect([published.said, three.said]).toEqual([
        expect.stringMatching(/^the link of ada went down/u),
        expect.stringMatching(/^the link of ada went down/u),
      ]);
      narrow.answerEnds();

      const next = await inboxUp({ adapter, script });

      await silence();
      expect([next.deliveries, downs.length, adapter.isLinked]).toEqual([[], 1, true]);
      expect(
        next.attaches.filter(({ address }) => {
          return address === queueOf('two') || address === queueOf('three');
        })
      ).toEqual([]);
    };

    await Promise.all([
      waits(),
      withheld('END'),
      withheld('BEGIN'),
      withheld('ATTACH'),
      stopped(),
      besideAName(),
      cut(),
    ]);
  });

  test('links under a channel-max of 3, one session of its management at a time, and fails its start under one of 2, naming it (spec 15.33, 15.34)', async () => {
    const narrow = await createAmqpScript({ channelMax: 3 });

    try {
      const adapter = adapterOf(narrow, { connectTimeout: 10_000 });
      const link = await linkUp({ adapter, script: narrow });

      narrow.policy.end = () => {
        return 'hold';
      };

      const held = watchedOf(adapter.subscribe(INBOX));

      await link.until(() => {
        return link.endsHeld.length === 1;
      });
      await silence();
      expect([link.sessions.length, link.requests.length, held.said]).toEqual([4, 1, undefined]);
      narrow.policy.end = () => {
        return 'answer';
      };
      link.releaseEnd();
      await link.until(() => {
        return held.said !== undefined;
      });
      expect(held.said).toBe('done');
      await adapter.stop();
      expect(
        link.requests.map(({ method }) => {
          return method;
        })
      ).toEqual(['PUT', 'POST', 'DELETE']);
      expect(
        Math.max(
          ...link.sessions.map((session) => {
            return (session as unknown as { remote: { channel: number } }).remote.channel;
          })
        )
      ).toBe(3);
    } finally {
      await narrow[Symbol.asyncDispose]();
    }

    const under = await createAmqpScript({ channelMax: 2 });

    try {
      const adapter = adapterOf(under);
      const starting = adapter.start();
      const refused = atOnce(starting);
      const link = await under.link();

      expect(await refused).toMatchObject({
        message:
          'the broker of ada gives 3 sessions a connection, its channel-max 2, and its link takes 4',
      });
      await link.closed;
      expect(link.sessions).toEqual([]);
      await adapter.stop();
    } finally {
      await under[Symbol.asyncDispose]();
    }
  });

  test('ends the session of a sender its broker detached, its channel free for the next (spec 15.33)', async () => {
    await using narrow = await narrowUp({ channelMax: 9, names: [] });
    const { downs, link } = narrow;
    const ended = link.ended.length;

    for (let count = 1; count <= 12; count += 1) {
      narrow.detachSender();
      await link.until(() => {
        return link.ended.length === ended + count;
      });
      expect(await settledOf(narrow.publish()), String(count)).toBe(BROKER_PUBLISHED.TAKEN);
    }

    expect(narrow.highest()).toBeLessThanOrEqual(9);
    expect(downs).toEqual([]);
  });

  test("grants its inbox's receiver linkCredit as it attaches and one more as each message is settled, never as it arrives (spec 15.34)", async () => {
    const adapter = adapterOf(script, { linkCredit: 3 });
    const { messages } = heardOf(adapter);
    const link = await inboxUp({ adapter, script });
    const sender = await senderOf(link, INBOX_QUEUE);

    await until(() => {
      return creditOf(sender) === 3;
    });
    expect(creditOf(sender)).toBe(3);

    for (const index of [1, 2, 3]) {
      sender.send(dataOf(Uint8Array.of(index)));
    }

    await until(() => {
      return messages.length === 3;
    });
    await sleep(100);
    // * none restored as they arrive
    expect([creditOf(sender), adapter.unsettled]).toEqual([0, 3]);
    messages[0]?.settle();
    await until(() => {
      return creditOf(sender) === 1;
    });
    expect([creditOf(sender), adapter.unsettled]).toEqual([1, 2]);
    messages[1]?.settle();
    messages[2]?.settle();
    await until(() => {
      return creditOf(sender) === 3;
    });
    expect([creditOf(sender), adapter.unsettled]).toEqual([3, 0]);
    await adapter.stop();
  });

  test('deletes its inbox by name when it has no local receiving link', async () => {
    const adapter = adapterOf(script);

    try {
      const link = await linkUp({ adapter, script });
      await adapter.unsubscribe(INBOX);
      expect(
        link.requests.map(({ method, path }) => {
          return { method, path };
        })
      ).toEqual([{ method: 'DELETE', path: INBOX_QUEUE }]);
      await adapter.subscribe(INBOX);
      expect(adapter.isLinked).toBe(true);
    } finally {
      await adapter.stop();
    }
  });

  // spec 15.37.2
  test("grants a name's receiver a credit of 1, so that of the OPENs its broker holds for a member with room for one it hands on one, the others left in the name's queue, none refused (spec 15.34)", async () => {
    const adapter = adapterOf(script);
    const participant = createBrokerParticipant({ adapter, heartbeat: Infinity });
    const server = createBrokerTransportServer(participant, {
      isInGroup: true,
      maximumConnections: 1,
      names: ['interop'],
    });
    const starting = server.start();
    const link = await script.link();

    await starting;

    const inbox = await senderOf(link, INBOX_QUEUE);
    const name = await senderOf(link, NAME_QUEUE);

    expect([creditOf(inbox), creditOf(name)]).toEqual([1_000, 1]);

    // * three OPENs waiting in the name's queue, its broker handing on as many as its credit lets
    const waiting = [1, 2, 3].map((index) => {
      return dataOf(
        writeParcel({
          acceptor: new Uint8Array(8),
          bound: 65_536,
          id: 'peer',
          incarnation: new Uint8Array(16),
          kind: ParcelKind.OPEN,
          opener: Uint8Array.of(0xa0 + index, 0, 0, 0, 0, 0, 0, index),
          sequence: 1,
        })
      );
    });
    const handed: Delivery[] = [];
    let isOffering = false;
    const offer = (): void => {
      while (isOffering && waiting.length > 0 && name.sendable()) {
        handed.push(name.send(waiting.shift() as never));
      }
    };

    name.on('sendable', offer);
    handed.push(name.send(waiting.shift() as never));

    // * the first taken, half-open, which leaves the name held; its third leg fills the server
    await link.until(() => {
      return kindsTo(link, PEER_EXCHANGE).length === 1;
    });

    const delivered = link.deliveries.find(({ message }) => {
      return message.to === PEER_EXCHANGE;
    });
    const accept = readParcel(
      (delivered?.message.body as { content?: Uint8Array } | undefined)?.content ?? new Uint8Array()
    );

    inbox.send(
      dataOf(
        writeParcel({
          acceptor: 'parcel' in accept ? accept.parcel.acceptor : new Uint8Array(8),
          kind: ParcelKind.PING,
          opener: Uint8Array.of(0xa1, 0, 0, 0, 0, 0, 0, 1),
          sequence: 2,
        })
      )
    );

    // the name let go, every other left in its queue, unsent or detached unsettled
    await link.until(() => {
      return link.detached.some(({ address, role }) => {
        return address === NAME_QUEUE && role === 'receiver';
      });
    });
    isOffering = true;
    offer();
    await sleep(100);
    expect(kindsTo(link, PEER_EXCHANGE)).toEqual([ParcelKind.ACCEPT, ParcelKind.PONG]);
    expect(outcomeOf(handed[0] as Delivery)).toBe('accepted');
    expect(
      handed.filter((delivery) => {
        return outcomeOf(delivery) === undefined;
      }).length + waiting.length
    ).toBe(2);
    await server.stop();
    await participant.stop();
  });

  test('lets a name go once its DETACH came, and its inbox once management deleted it, telling no loss (spec 15.34)', async () => {
    const adapter = adapterOf(script);
    const { downs, messages } = heardOf(adapter);
    const link = await inboxUp({ adapter, script });

    await adapter.subscribe(NAME);

    const [name] = attachesOf(link, { address: NAME_QUEUE, role: 'receiver' });
    const sender = await senderOf(link, NAME_QUEUE);

    sender.send(dataOf(Uint8Array.of(1)));
    await until(() => {
      return messages.length === 1;
    });

    // ! its DETACH waits for what it handed on to be settled, and none is credited once let go
    let isLetGo = false;
    const unsubscribing = adapter.unsubscribe(NAME).then(() => {
      isLetGo = true;
    });

    await sleep(100);
    expect([link.detached.includes(name as never), isLetGo]).toEqual([false, false]);
    messages[0]?.settle();
    await unsubscribing;
    // * its DETACH, then its session ended
    expect([link.detached.includes(name as never), creditOf(sender)]).toEqual([true, 0]);
    await link.until(() => {
      return link.ended.includes(name?.session as never);
    });

    // * subscribed again and let go holding nothing, its DETACH at once: what its broker hands on
    // before it answered that DETACH is not handed on, and the name is let go once it did
    script.policy.detach = ({ address }) => {
      return address === NAME_QUEUE ? 'hold' : 'answer';
    };
    await adapter.subscribe(NAME);

    const again = attachesOf(link, { address: NAME_QUEUE, role: 'receiver' })[1] as IScriptedAttach;
    const againSender = again.link as Sender;

    await until(() => {
      return againSender.sendable();
    });

    let isLetGoAgain = false;
    const unsubscribingAgain = adapter.unsubscribe(NAME).then(() => {
      isLetGoAgain = true;
    });

    await link.until(() => {
      return link.detached.includes(again);
    });
    againSender.send(dataOf(Uint8Array.of(2)));
    await sleep(100);
    expect([isLetGoAgain, messages.length]).toEqual([false, 1]);
    link.releaseDetaches();
    await unsubscribingAgain;
    script.policy.detach = () => {
      return 'answer';
    };

    // its inbox deleted by its broker's management, its receiver's DETACH no loss
    script.policy.answer = () => {
      return 'hold';
    };

    let isGone = false;
    const leaving = adapter.unsubscribe(INBOX).then(() => {
      isGone = true;
    });

    await link.until(() => {
      return link.requests.some(({ method }) => {
        return method === 'DELETE';
      });
    });

    const request = link.requests.find(({ method }) => {
      return method === 'DELETE';
    });

    expect(request?.path).toBe('/queues/bead.i.ada');
    (await link.attachOf(INBOX_QUEUE, { role: 'receiver' })).link.close({
      condition: 'amqp:resource-deleted',
    });
    await sleep(100);
    expect(isGone).toBe(false);
    request?.answer(200);
    await leaving;
    await sleep(100);
    expect([downs, adapter.isLinked]).toEqual([[], true]);

    // a name it does not hold let go at once
    await adapter.unsubscribe(['bead', 's', 'other']);
    await adapter.stop();

    // * an inbox whose deletion is answered other than 200 is refused, naming it, and still held:
    // its end then its link lost
    script.policy.answer = (asked) => {
      return asked.method === 'DELETE' ? 500 : asked.method === 'PUT' ? 201 : 204;
    };

    const kept = await inboxUp({ adapter, script });

    await expect(adapter.unsubscribe(INBOX)).rejects.toThrow(
      'its broker answered the deletion of bead.i.ada 500'
    );
    (await kept.attachOf(INBOX_QUEUE, { role: 'receiver' })).link.close({
      condition: 'amqp:resource-deleted',
    });
    await until(() => {
      return downs.length > 0;
    });
    expect([downs, adapter.isLinked]).toEqual([[{ isTakenOver: false }], false]);
  });

  test("lets a name go at its AMQP stop once a message not settled yet is settled and its DETACH answered while its stop waits for another name's DETACH (spec 15.34)", async () => {
    const other = ['bead', 's', 'other'];
    const adapter = adapterOf(script, { connectTimeout: 2_000 });
    const { downs, messages } = heardOf(adapter);
    const link = await inboxUp({ adapter, script });

    await adapter.subscribe(NAME);
    await adapter.subscribe(other);
    const detached: (string | undefined)[] = [];

    script.policy.detach = ({ address }) => {
      detached.push(address);

      return address === '/queues/bead.s.other' ? 'hold' : 'answer';
    };
    (await senderOf(link, NAME_QUEUE)).send(dataOf(Uint8Array.of(1)));
    await until(() => {
      return messages.length === 1;
    });

    const leaving = adapter.unsubscribe(NAME);
    const stopping = adapter.stop();

    // * its stop drained, and waiting for the other name's DETACH
    await until(() => {
      return detached.includes('/queues/bead.s.other');
    });
    messages[0]?.settle();
    await leaving;
    await stopping;
    expect(downs).toEqual([]);
  });

  test('fails as stopped, ahead of its stop, an unsubscription whose DETACH its broker answers in no time as its AMQP link stops (spec 15.34)', async () => {
    const adapter = adapterOf(script, { connectTimeout: 1_000 });
    const { downs } = heardOf(adapter);
    const told: string[] = [];

    await inboxUp({ adapter, script });
    await adapter.subscribe(NAME);
    script.policy.detach = ({ address }) => {
      return address === NAME_QUEUE ? 'hold' : 'answer';
    };

    const leaving = adapter.unsubscribe(NAME).catch((error: unknown) => {
      told.push(String(error));
    });

    await adapter.stop();
    told.push('stopped');
    await leaving;
    expect(told).toEqual([expect.stringContaining('the link of ada stopped'), 'stopped']);
    expect(downs).toEqual([]);
  });

  test("lets go at its AMQP stop a name met as it attached, its ATTACH and its DETACH answered while its stop waits for another name's DETACH (spec 15.34)", async () => {
    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);
    const link = await inboxUp({ adapter, script });

    await adapter.subscribe(OTHER);
    script.policy.attach = ({ address, role }) => {
      return address === NAME_QUEUE && role === 'receiver' ? 'hold' : 'take';
    };
    script.policy.detach = ({ address }) => {
      return address === OTHER_QUEUE ? 'hold' : 'answer';
    };

    const subscribing = settledOf(adapter.subscribe(NAME));

    await link.until(() => {
      return link.heldAttaches === 1;
    });

    const leaving = watchedOf(adapter.unsubscribe(NAME));
    const stopping = watchedOf(adapter.stop());

    // * its stop drained, and waiting for the other name's DETACH
    await link.until(() => {
      return link.detached.some(({ address }) => {
        return address === OTHER_QUEUE;
      });
    });
    expect(leaving.said).toBeUndefined();
    link.releaseAttaches();
    await until(() => {
      return leaving.said !== undefined;
    });
    expect([leaving.said, stopping.said]).toEqual(['done', undefined]);
    expect(await subscribing).toBeInstanceOf(GenericError);
    link.releaseDetaches();
    await until(() => {
      return stopping.said !== undefined;
    });
    expect([stopping.said, downs]).toEqual(['done', []]);
  });

  test('fails with its AMQP stop a name whose ATTACH is answered meanwhile, its receiver given no credit (spec 15.33)', async () => {
    for (const awaited of ["a publication's credit", "another name's DETACH"]) {
      const isSending = awaited === "a publication's credit";
      const adapter = adapterOf(script);

      script.policy.attach = () => {
        return 'take';
      };
      script.policy.credit = isSending ? 0 : 1_000;

      const link = await linkUp({ adapter, script });

      script.policy.credit = 1_000;
      await adapter.subscribe(INBOX);
      await adapter.subscribe(OTHER);
      script.policy.attach = ({ address, role }) => {
        return address === NAME_QUEUE && role === 'receiver' ? 'hold' : 'take';
      };
      script.policy.detach = ({ address }) => {
        return !isSending && address === OTHER_QUEUE ? 'hold' : 'answer';
      };

      const subscribing = settledOf(adapter.subscribe(NAME));

      await link.until(() => {
        return link.heldAttaches === 1;
      });

      const publishing = isSending
        ? settledOf(adapter.publish({ payload: Uint8Array.of(7), topic: ['bead', 'i', 'peer'] }))
        : undefined;
      const stopping = watchedOf(adapter.stop());

      if (!isSending) {
        await link.until(() => {
          return link.detached.some(({ address }) => {
            return address === OTHER_QUEUE;
          });
        });
      }

      link.releaseAttaches();
      expect(await subscribing, awaited).toMatchObject({ message: 'the link of ada stopped' });
      expect(stopping.said, awaited).toBeUndefined();

      if (isSending) {
        creditParcels(link);
        expect(await publishing).toBe(BROKER_PUBLISHED.TAKEN);
      } else {
        // * the CLOSE that comes behind it read with whatever credit went
        await sleep(50);
        link.releaseDetaches();
      }

      await until(() => {
        return stopping.said !== undefined;
      });
      expect(stopping.said, awaited).toBe('done');

      // * its every frame read: no credit went
      await link.closed;

      const { link: sender } = await link.attachOf(NAME_QUEUE, { role: 'receiver' });

      expect(creditOf(sender as Sender), awaited).toBe(0);
    }
  });

  test('sends at its AMQP stop what waits on its credit, though a let-go passes its own bound meanwhile and fails in its own words (spec 15.33, 15.34)', async () => {
    const clock = createTestClock();
    const adapter = adapterOf(script, { connectTimeout: 1_000, [PLATFORM]: clock });
    const { downs } = heardOf(adapter);

    script.policy.credit = 0;

    const link = await linkUp({ adapter, script });

    script.policy.credit = 1_000;
    await adapter.subscribe(INBOX);
    await adapter.subscribe(NAME);
    script.policy.detach = ({ address }) => {
      return address === NAME_QUEUE ? 'hold' : 'answer';
    };

    const leaving = settledOf(adapter.unsubscribe(NAME));

    await link.until(() => {
      return link.detached.length === 1;
    });
    await clock.tickAsync(700);

    const publishing = settledOf(
      adapter.publish({ payload: Uint8Array.of(7), topic: ['bead', 'i', 'peer'] })
    );
    const stopping = watchedOf(adapter.stop());

    await clock.tickAsync(300);
    expect(await leaving).toMatchObject({
      message:
        'the link of ada stopped: it let the name bead.s.interop go within no 1000 ms, its connectTimeout',
    });
    expect(stopping.said).toBeUndefined();
    creditParcels(link);
    expect(await publishing).toBe(BROKER_PUBLISHED.TAKEN);
    await until(() => {
      return stopping.said !== undefined;
    });
    expect([stopping.said, downs]).toEqual(['done', []]);
  });

  test("begins the deletion of its inbox asked again once the END of its management's last session came, under a channel-max with no channel beside (spec 15.34)", async () => {
    const narrow = await createAmqpScript({ channelMax: 4 });

    try {
      const adapter = adapterOf(narrow, { connectTimeout: 5_000 });
      const link = await inboxUp({ adapter, script: narrow });

      await adapter.subscribe(NAME);
      narrow.policy.end = () => {
        return 'hold';
      };

      const first = adapter.unsubscribe(INBOX);

      await link.until(() => {
        return link.endsHeld.length === 1;
      });

      const begun = link.sessions.length;
      const second = watchedOf(adapter.unsubscribe(INBOX));

      // * no session begun for it, and no refusal of its library's, while that END is held
      await silence();
      expect([link.sessions.length, second.said]).toEqual([begun, undefined]);
      narrow.policy.end = () => {
        return 'answer';
      };
      link.releaseEnds();
      await first;
      await link.until(() => {
        return second.said !== undefined;
      });
      expect(second.said).toBe('done');
      await adapter.stop();
    } finally {
      await narrow[Symbol.asyncDispose]();
    }
  });

  test('fails at its own bound an inbox let go ahead of its AMQP stop, which settles within its own (spec 15.33, 15.34)', async () => {
    const clock = createTestClock();
    const adapter = adapterOf(script, { connectTimeout: 1_000, [PLATFORM]: clock });
    const link = await inboxUp({ adapter, script });

    // * a broker that answers no session, no request and no end more
    script.policy.begin = () => {
      return 'hold';
    };
    script.policy.close = () => {
      return 'hold';
    };
    script.policy.detach = () => {
      return 'hold';
    };
    script.policy.end = () => {
      return 'hold';
    };

    const leaving = settledOf(adapter.unsubscribe(INBOX));

    await link.until(() => {
      return link.beginsHeld.length === 1;
    });
    await clock.tickAsync(500);

    const stopping = watchedOf(adapter.stop());

    // * at its own bound, no END of its management's waited for past it
    await clock.tickAsync(500);
    expect(await leaving).toMatchObject({
      message:
        'the broker of ada answered the deletion of bead.i.ada within no 1000 ms, its connectTimeout',
    });
    expect(stopping.said).toBeUndefined();
    await clock.tickAsync(500);
    await until(() => {
      return stopping.said !== undefined;
    });
    expect(stopping.said).toBe('done');
  });

  test('counts what its next link hands on, though the caller of a let-go past its bound stops and links it anew as that fails (spec 15.24)', async () => {
    const adapter = adapterOf(script, { connectTimeout: 300 });
    const { messages } = heardOf(adapter);

    await inboxUp({ adapter, script });
    await adapter.subscribe(NAME);
    script.policy.detach = () => {
      return 'hold';
    };
    await adapter.unsubscribe(NAME).catch(async () => {
      const stopping = adapter.stop();

      script.policy.detach = () => {
        return 'answer';
      };
      await stopping;

      const next = await inboxUp({ adapter, script });

      await adapter.subscribe(NAME);
      (await senderOf(next, NAME_QUEUE)).send(dataOf(Uint8Array.of(1)));
    });
    await until(() => {
      return messages.length === 1;
    });
    // * the former link's end counts nothing of this one
    await sleep(100);
    expect(adapter.unsettled).toBe(1);
    messages[0]?.settle();
    expect(adapter.unsettled).toBe(0);
    await adapter.stop();
  });

  test('settles its AMQP stop, though the caller of a let-go waits for that stop as its let-go fails (spec 15.33)', async () => {
    const adapter = adapterOf(script, { connectTimeout: 500 });

    await inboxUp({ adapter, script });
    await adapter.subscribe(NAME);
    script.policy.detach = () => {
      return 'hold';
    };

    const waited = adapter.unsubscribe(NAME).catch(async () => {
      await stopping;

      return 'stopped';
    });
    const stopping = adapter.stop();

    expect(await waited).toBe('stopped');
  });

  test('settles its AMQP stop, though the caller of a publication or a start it fails waits for it (spec 15.33)', async () => {
    for (const call of ["a publication's credit", "a publication's session", 'a start']) {
      const isStarting = call === 'a start';
      const isSession = call === "a publication's session";

      script.policy.attach = () => {
        return 'take';
      };
      script.policy.credit = call === "a publication's credit" ? 0 : 1_000;

      // * a start whose provider never gives its password
      const adapter = adapterOf(script, {
        connectTimeout: 500,
        passwordProvider: isStarting
          ? () => {
              return new Promise<string>(() => {});
            }
          : undefined,
      });

      if (!isStarting) {
        const link = await linkUp({ adapter, script });

        script.policy.credit = 1_000;
        await adapter.subscribe(INBOX);

        if (isSession) {
          // * its session to inboxes ended by its broker: the publication's is another, never answered
          const ended = link.ended.length;

          script.policy.attach = () => {
            return 'hold';
          };
          attachesOf(link, { address: undefined, role: 'sender' })[0]?.link.close();
          await link.until(() => {
            return link.ended.length > ended;
          });
        }
      }

      const failing = isStarting
        ? adapter.start()
        : adapter.publish({ payload: Uint8Array.of(7), topic: ['bead', 'i', 'peer'] });
      const waited = failing.then(
        () => {
          return 'not failed';
        },
        async () => {
          await stopping;

          return 'stopped';
        }
      );

      await sleep(50);

      const stopping = adapter.stop();

      expect(await waited, call).toBe('stopped');
    }
  });

  test('fails each publication of a lost AMQP link, though the caller of one waits for the other (spec 15.24)', async () => {
    script.policy.credit = 0;

    const adapter = adapterOf(script, { connectTimeout: 500 });
    const link = await linkUp({ adapter, script });

    script.policy.credit = 1_000;
    await adapter.subscribe(INBOX);
    await adapter.subscribe(NAME);
    script.policy.detach = () => {
      return 'hold';
    };

    const publishing = [1, 2, 3].map((payload) => {
      return adapter.publish({ payload: Uint8Array.of(payload), topic: ['bead', 'i', 'peer'] });
    });
    const waited = publishing.map((own) => {
      return own.catch(() => {
        return Promise.allSettled(publishing);
      });
    });

    // * lost by a let-go past its bound
    expect(await settledOf(adapter.unsubscribe(NAME))).toBeInstanceOf(GenericError);

    for (const others of await Promise.all(waited)) {
      expect(others).toEqual([
        expect.objectContaining({ status: 'rejected' }),
        expect.objectContaining({ status: 'rejected' }),
        expect.objectContaining({ status: 'rejected' }),
      ]);
    }

    await link.closed;
  });

  test('settles its AMQP stop behind the start, the subscription or the publication it fails (spec 15.33)', async () => {
    for (const call of ['start', 'subscription', 'publication']) {
      const adapter = adapterOf(script, { connectTimeout: 200 });

      script.policy.attach = ({ address, role }) => {
        return (call === 'start' && role === 'sender') || address === NAME_QUEUE ? 'hold' : 'take';
      };
      script.policy.credit = 0;

      const failing: Promise<unknown>[] = [];

      if (call === 'start') {
        failing.push(adapter.start());

        const link = await script.link();

        await link.until(() => {
          return link.heldAttaches > 0;
        });
      } else {
        const link = await linkUp({ adapter, script });

        if (call === 'publication') {
          failing.push(
            adapter.publish({ payload: Uint8Array.of(7), topic: ['bead', 'i', 'peer'] })
          );
        } else {
          // * and one that waits for it
          failing.push(adapter.subscribe(NAME), adapter.subscribe(NAME));
          await link.until(() => {
            return link.heldAttaches > 0;
          });
        }
      }

      const failed = failing.map(watchedOf);

      await adapter.stop();

      for (const { said } of failed) {
        expect(said, call).toContain('ada');
      }
    }
  });

  test('tells its AMQP link lost, though the caller of a let-go past its bound waits for another (spec 15.34)', async () => {
    const adapter = adapterOf(script, { connectTimeout: 300 });
    const { downs } = heardOf(adapter);

    await inboxUp({ adapter, script });
    await adapter.subscribe(NAME);
    await adapter.subscribe(OTHER);
    script.policy.detach = () => {
      return 'hold';
    };

    const waited = adapter.unsubscribe(NAME).catch(() => {
      return settledOf(second);
    });

    // * the other's bound passes behind this one's
    await sleep(100);

    const second = adapter.unsubscribe(OTHER);

    expect(String(await waited)).toContain('the link of ada was lost');
    expect(downs).toHaveLength(1);
  });

  test('holds a name given its credit ahead of its AMQP stop, and detaches it (spec 15.33)', async () => {
    for (const awaited of ["a publication's credit", "another name's DETACH"]) {
      const isSending = awaited === "a publication's credit";
      const adapter = adapterOf(script);

      script.policy.credit = isSending ? 0 : 1_000;

      const link = await linkUp({ adapter, script });

      script.policy.credit = 1_000;
      await adapter.subscribe(INBOX);
      await adapter.subscribe(OTHER);
      script.policy.detach = ({ address }) => {
        return !isSending && address === OTHER_QUEUE ? 'hold' : 'answer';
      };

      const subscribing = watchedOf(adapter.subscribe(NAME));

      // * its credit read: its stop asked as soon as that credit went
      await senderOf(link, NAME_QUEUE);

      const publishing = isSending
        ? settledOf(adapter.publish({ payload: Uint8Array.of(7), topic: ['bead', 'i', 'peer'] }))
        : undefined;
      const stopping = watchedOf(adapter.stop());

      await until(() => {
        return subscribing.said !== undefined;
      });
      expect([subscribing.said, stopping.said], awaited).toEqual(['done', undefined]);

      if (isSending) {
        creditParcels(link);
        expect(await publishing).toBe(BROKER_PUBLISHED.TAKEN);
      } else {
        await link.until(() => {
          return link.detached.some(({ address }) => {
            return address === OTHER_QUEUE;
          });
        });
        link.releaseDetaches();
      }

      await link.closed;
      expect(
        link.detached.map(({ address }) => {
          return address;
        }),
        awaited
      ).toContain(NAME_QUEUE);
      await until(() => {
        return stopping.said !== undefined;
      });
      expect(stopping.said, awaited).toBe('done');
    }
  });

  test('settles its AMQP stop within its own bound, though the caller of a let-go it fails waits for it (spec 15.33)', async () => {
    const clock = createTestClock();
    const adapter = adapterOf(script, { connectTimeout: 1_000, [PLATFORM]: clock });
    const link = await inboxUp({ adapter, script });

    await adapter.subscribe(NAME);
    script.policy.close = () => {
      return 'hold';
    };
    script.policy.detach = ({ address }) => {
      return address === NAME_QUEUE ? 'hold' : 'answer';
    };

    const waited = adapter.unsubscribe(NAME).catch(async () => {
      await stopping;

      return 'stopped';
    });

    await link.until(() => {
      return link.detached.length === 1;
    });

    const stopping = adapter.stop();

    // * its CLOSE answered only once 0.6 of its bound passed
    await link.until(() => {
      return link.isCloseHeld;
    });
    await clock.tickAsync(600);
    link.releaseClose();

    // * what its bound leaves, and no more
    await clock.tickAsync(400);
    expect(await atOnce(waited)).toBe('stopped');
  });

  test('settles its AMQP stop behind the caller of a let-go that failed at its own bound (spec 15.34)', async () => {
    const clock = createTestClock();
    const adapter = adapterOf(script, { connectTimeout: 1_000, [PLATFORM]: clock });
    const link = await inboxUp({ adapter, script });
    const told: string[] = [];

    await adapter.subscribe(NAME);
    script.policy.close = () => {
      return 'hold';
    };
    script.policy.detach = ({ address }) => {
      return address === NAME_QUEUE ? 'hold' : 'answer';
    };

    const following = adapter.unsubscribe(NAME).catch(() => {
      told.push('let-go');
    });

    await link.until(() => {
      return link.detached.length === 1;
    });
    await clock.tickAsync(500);

    const stopping = adapter.stop().then(() => {
      told.push('stop');
    });

    await link.until(() => {
      return link.isCloseHeld;
    });
    await clock.tickAsync(500);
    link.releaseClose();
    await Promise.all([following, stopping]);
    expect(told).toEqual(['let-go', 'stop']);
  });

  test('lets go at its AMQP stop a name met as it attached, once its subscription passes its own bound (spec 15.34)', async () => {
    const clock = createTestClock();
    const adapter = adapterOf(script, { connectTimeout: 1_000, [PLATFORM]: clock });
    const { downs } = heardOf(adapter);

    script.policy.credit = 0;

    const link = await linkUp({ adapter, script });

    script.policy.credit = 1_000;
    await adapter.subscribe(INBOX);
    script.policy.attach = ({ address, role }) => {
      return address === NAME_QUEUE && role === 'receiver' ? 'hold' : 'take';
    };

    const subscribing = settledOf(adapter.subscribe(NAME));

    await link.until(() => {
      return link.heldAttaches === 1;
    });

    const leaving = watchedOf(adapter.unsubscribe(NAME));

    await clock.tickAsync(500);

    const publishing = settledOf(
      adapter.publish({ payload: Uint8Array.of(7), topic: ['bead', 'i', 'peer'] })
    );
    const stopping = watchedOf(adapter.stop());

    await clock.tickAsync(500);
    await until(() => {
      return leaving.said !== undefined;
    });
    expect([leaving.said, stopping.said]).toEqual(['done', undefined]);
    expect(await subscribing).toMatchObject({ message: 'the link of ada stopped' });
    creditParcels(link);
    expect(await publishing).toBe(BROKER_PUBLISHED.TAKEN);
    await until(() => {
      return stopping.said !== undefined;
    });
    expect([stopping.said, downs]).toEqual(['done', []]);
  });

  test('settles an AMQP stop asked as its link is lost behind the let-go that loss fails (spec 15.34)', async () => {
    // * a name let go, and an inbox
    for (const topic of [NAME, INBOX]) {
      const adapter = adapterOf(script);
      const told: string[] = [];
      const link = await inboxUp({ adapter, script });

      await adapter.subscribe(NAME);
      script.policy.answer = () => {
        return 'hold';
      };
      script.policy.detach = () => {
        return 'hold';
      };

      const asked = link.requests.length;
      const following = adapter.unsubscribe(topic).catch(() => {
        told.push('let-go');
      });

      await link.until(() => {
        return link.detached.length > 0 || link.requests.length > asked;
      });

      const stopped = new Promise<void>((resolve) => {
        adapter.on('down', () => {
          void adapter.stop().then(() => {
            told.push('stop');
            resolve();
          });
        });
      });

      link.cut();
      await Promise.all([following, stopped]);
      expect(told, topic.join('.')).toEqual(['let-go', 'stop']);
      script.policy.answer = ({ method }) => {
        return method === 'PUT' ? 201 : method === 'POST' ? 204 : 200;
      };
    }
  });

  test('asks its broker each of the deletions of its inbox asked at once, under a channel-max with no channel beside (spec 15.34)', async () => {
    const narrow = await createAmqpScript({ channelMax: 4 });

    try {
      const answered = narrow.policy.answer;
      const adapter = adapterOf(narrow);

      narrow.policy.answer = (request) => {
        return request.method === 'DELETE' ? 409 : answered(request);
      };
      await inboxUp({ adapter, script: narrow });
      await adapter.subscribe(NAME);

      for (let round = 0; round < 100; round += 1) {
        // * each refused by its broker, its inbox held still
        const failures = await Promise.all(
          [1, 2, 3, 4].map(() => {
            return settledOf(adapter.unsubscribe(INBOX));
          })
        );

        for (const failure of failures) {
          expect(String(failure)).toContain('409');
        }
      }

      await adapter.stop();
    } finally {
      await narrow[Symbol.asyncDispose]();
    }
  });

  test("begins a name's session on the channel another gave back while its inbox is let go (spec 15.34)", async () => {
    const narrow = await createAmqpScript({ channelMax: 4 });

    try {
      const adapter = adapterOf(narrow);
      const link = await inboxUp({ adapter, script: narrow });
      let [held, asked] = [NAME, OTHER];

      await adapter.subscribe(held);

      // * its management's session under way: every channel taken
      narrow.policy.answer = () => {
        return 'hold';
      };

      const requested = link.requests.length;
      const deleting = adapter.unsubscribe(INBOX);

      await link.until(() => {
        return link.requests.length > requested;
      });

      for (let run = 0; run < 200; run += 1) {
        await Promise.all([adapter.unsubscribe(held), adapter.subscribe(asked)]);
        [held, asked] = [asked, held];
      }

      link.requests.at(-1)?.answer(200);
      await deleting;
      await adapter.stop();
    } finally {
      await narrow[Symbol.asyncDispose]();
    }
  });

  test('settles its AMQP stop at once, though the caller of a let-go already settled waits for it (spec 15.33)', async () => {
    for (const isRefused of [false, true]) {
      // * on a clock that stands still, so that no bound can let it through
      const adapter = adapterOf(script, { [PLATFORM]: createTestClock() });

      await inboxUp({ adapter, script });
      await adapter.subscribe(NAME);

      const { answer } = script.policy;
      let isAnswered = false;

      // * that let-go's answer alone, never its stop's own
      script.policy.answer = (request) => {
        if (isRefused && !isAnswered && request.method === 'DELETE') {
          isAnswered = true;

          return 409;
        }

        return answer(request);
      };

      const waited = settledOf(adapter.unsubscribe(isRefused ? INBOX : NAME)).then(async () => {
        await adapter.stop();

        return 'stopped';
      });

      expect(await atOnce(waited), isRefused ? 'refused' : 'granted').toBe('stopped');
      expect(isAnswered).toBe(isRefused);
    }
  });

  test('settles an AMQP stop asked again as one fails a let-go with that one, its start refused meanwhile (spec 15.33)', async () => {
    const adapter = adapterOf(script);
    const link = await inboxUp({ adapter, script });
    const told: string[] = [];

    await adapter.subscribe(NAME);
    script.policy.detach = () => {
      return 'hold';
    };

    const following = adapter.unsubscribe(NAME).catch(() => {
      told.push('let-go');
    });

    await link.until(() => {
      return link.detached.length === 1;
    });

    const first = adapter.stop().then(() => {
      told.push('first');
    });
    const second = adapter.stop().then(() => {
      told.push('second');
    });

    expect(await settledOf(adapter.start())).toBeInstanceOf(GenericError);
    expect(told).toEqual([]);

    // * the broker ends the connection of its own, that DETACH unanswered
    link.cut();
    await Promise.all([first, second, following]);
    expect(told).toEqual(['let-go', 'first', 'second']);
  });

  test("fails the let-go of its inbox its broker never answered, though a name's loses its AMQP link meanwhile (spec 15.34)", async () => {
    const adapter = adapterOf(script, { connectTimeout: 400 });
    const link = await inboxUp({ adapter, script });

    await adapter.subscribe(NAME);
    script.policy.answer = () => {
      return 'hold';
    };
    script.policy.detach = () => {
      return 'hold';
    };

    // * the two bounds pass together
    const inbox = settledOf(adapter.unsubscribe(INBOX));
    const name = settledOf(adapter.unsubscribe(NAME));

    expect(await inbox).toBeInstanceOf(GenericError);
    expect(await name).toBeInstanceOf(GenericError);
    await link.closed;
  });

  test('holds a name whose subscription is given up once its receiver has its credit, and detaches it as it is let go (spec 15.34)', async () => {
    const adapter = adapterOf(script);
    const { messages } = heardOf(adapter);
    const giving = new AbortController();
    const link = await inboxUp({ adapter, script });
    const subscribing = settledOf(adapter.subscribe(NAME, { signal: giving.signal }));
    const sender = await senderOf(link, NAME_QUEUE);

    giving.abort();
    expect(await subscribing).toBeUndefined();
    sender.send(dataOf(Uint8Array.of(1)));
    await until(() => {
      return messages.length === 1;
    });
    messages[0]?.settle();
    await adapter.unsubscribe(NAME);
    expect(
      link.detached.map(({ address }) => {
        return address;
      })
    ).toContain(NAME_QUEUE);
    await adapter.stop();
  });

  test('keeps its AMQP link as its broker refuses one deletion of its inbox and grants the other (spec 15.34)', async () => {
    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);
    const link = await inboxUp({ adapter, script });
    const asked = link.requests.length;

    script.policy.answer = () => {
      return 'hold';
    };

    const first = settledOf(adapter.unsubscribe(INBOX));

    await link.until(() => {
      return link.requests.length === asked + 1;
    });

    const second = settledOf(adapter.unsubscribe(INBOX));

    link.requests.at(-1)?.answer(409);
    expect(String(await first)).toContain('409');

    // * the receiver of a queue deleted is detached ahead of its deletion's answer, as RabbitMQ does
    await link.until(() => {
      return link.requests.length === asked + 2;
    });
    (await link.attachOf(INBOX_QUEUE, { role: 'receiver' })).link.close({
      condition: 'amqp:resource-deleted',
    });
    await link.until(() => {
      return link.detached.some(({ address }) => {
        return address === INBOX_QUEUE;
      });
    });
    link.requests.at(-1)?.answer(200);
    expect(await second).toBeUndefined();
    expect([downs, adapter.isLinked]).toEqual([[], true]);
    await adapter.stop();
  });

  test('writes nothing behind its CLOSE, though the deletion of its inbox at its AMQP stop is never answered (spec 15.33)', async () => {
    const adapter = adapterOf(script, { connectTimeout: 400 });
    const link = await inboxUp({ adapter, script });

    script.policy.answer = () => {
      return 'hold';
    };
    script.policy.close = () => {
      return 'hold';
    };

    const stopping = adapter.stop();

    await link.until(() => {
      return link.isCloseHeld;
    });

    // * its CLOSE held: what it could still write would come within this wait
    await sleep(100);
    expect(link.pastClose).toEqual([]);
    await stopping;
  });

  test('writes nothing behind its CLOSE, though a DETACH its AMQP stop left unanswered is answered there (spec 15.33)', async () => {
    const adapter = adapterOf(script);
    const link = await inboxUp({ adapter, script });

    await adapter.subscribe(NAME);
    script.policy.close = () => {
      return 'hold';
    };
    script.policy.detach = ({ address }) => {
      return address === NAME_QUEUE ? 'hold' : 'answer';
    };

    const leaving = adapter.unsubscribe(NAME);
    const stopping = adapter.stop();

    await link.until(() => {
      return link.isCloseHeld;
    });
    link.releaseDetaches();
    await leaving;
    link.releaseClose();
    await stopping;
    await link.closed;
    expect(link.pastClose).toEqual([]);
  });

  test('answers behind its CLOSE, as rhea does, the DETACH its broker sends there of its own', async () => {
    const adapter = adapterOf(script);
    const { messages } = heardOf(adapter);
    const link = await inboxUp({ adapter, script });

    await adapter.subscribe(NAME);
    script.policy.close = () => {
      return 'hold';
    };

    // * a name let go whose message is not settled yet, so that no DETACH of its own went
    const sender = await senderOf(link, NAME_QUEUE);

    sender.send(dataOf(Uint8Array.of(1)));
    await until(() => {
      return messages.length === 1;
    });

    const leaving = settledOf(adapter.unsubscribe(NAME));
    const stopping = adapter.stop();

    await link.until(() => {
      return link.isCloseHeld;
    });
    sender.close();
    await link.until(() => {
      return link.pastClose.length > 0;
    });
    link.releaseClose();
    await Promise.all([leaving, stopping]);
    await link.closed;
    expect(link.pastClose).toEqual(['detach']);
  });

  test('lets a name go within one connectTimeout, what it handed on settled and its DETACH answered, and tells its link lost past it (spec 15.34, 15.37)', async () => {
    const adapter = adapterOf(script, { connectTimeout: 300 });
    const { downs, messages } = heardOf(adapter);
    const told: string[] = [];

    adapter.on('down', () => {
      told.push('down');
    });

    const link = await inboxUp({ adapter, script });
    const lostWithin =
      'the link of ada was lost: it let the name bead.s.interop go within no 300 ms, its connectTimeout';

    await adapter.subscribe(NAME);

    // * what it handed on not settled within it: no DETACH goes, and its link is lost, its let-go
    // failed before its link is told lost, so that a stop that let it go reads that bound passed
    // (spec 15.21)
    const sender = await senderOf(link, NAME_QUEUE);
    const delivery = sender.send(dataOf(Uint8Array.of(1)));

    await until(() => {
      return messages.length === 1;
    });

    const leaving = adapter.unsubscribe(NAME);

    leaving.catch(() => {
      told.push('failed');
    });
    await expect(leaving).rejects.toThrow(lostWithin);
    await link.closed;
    expect([downs, adapter.isLinked, adapter.unsettled]).toEqual([
      [{ isTakenOver: false }],
      false,
      0,
    ]);
    expect(told, 'its let-go failed, then its link told lost').toEqual(['failed', 'down']);
    expect(attachesOf(link, { address: NAME_QUEUE, role: 'receiver' })[0]).toBeDefined();
    expect(
      link.detached.map(({ address }) => {
        return address;
      })
    ).not.toContain(NAME_QUEUE);
    messages[0]?.settle();
    expect(outcomeOf(delivery)).toBeUndefined();

    // * its DETACH not answered within it: its link lost the same
    script.policy.detach = ({ address }) => {
      return address === NAME_QUEUE ? 'hold' : 'answer';
    };

    const unanswered = await inboxUp({ adapter, script });

    await adapter.subscribe(NAME);
    await expect(adapter.unsubscribe(NAME)).rejects.toThrow(lostWithin);
    expect(
      unanswered.detached.map(({ address }) => {
        return address;
      })
    ).toContain(NAME_QUEUE);
    await unanswered.closed;
    expect([downs.length, adapter.isLinked]).toEqual([2, false]);

    // * its link lost as it lets a name go: its let-go fails, naming that loss
    script.policy.detach = () => {
      return 'answer';
    };

    const cut = await inboxUp({ adapter, script });

    await adapter.subscribe(NAME);
    (await senderOf(cut, NAME_QUEUE)).send(dataOf(Uint8Array.of(2)));
    await until(() => {
      return messages.length === 2;
    });

    const cutting = settledOf(adapter.unsubscribe(NAME));

    cut.cut();
    expect(String(await cutting)).toContain('the link of ada went down');
    expect([downs.length, adapter.isLinked]).toEqual([3, false]);
  });

  test('waits, subscribing a name under way, for its ATTACH to name its source, and fails a subscription an unsubscription met once it attached, given no credit and never held (spec 15.34)', async () => {
    const adapter = adapterOf(script);
    const { downs, messages } = heardOf(adapter);
    const link = await inboxUp({ adapter, script });
    const held: string[] = [];

    script.policy.attach = ({ address }) => {
      return address === NAME_QUEUE ? 'hold' : 'take';
    };

    // * subscribed twice under way: one session and its ATTACH, and neither held before its broker
    // answered it
    const begun = link.sessions.length;
    const subscribing = [1, 2].map((index) => {
      return adapter.subscribe(NAME).then(() => {
        held.push(`subscribed ${String(index)}`);
      });
    });

    await link.until(() => {
      return link.sessions.length === begun + 1 && link.heldAttaches === 1;
    });
    await sleep(100);
    expect([held, link.sessions.length]).toEqual([[], begun + 1]);
    link.releaseAttaches();
    await Promise.all(subscribing);
    expect([held, attachesOf(link, { address: NAME_QUEUE, role: 'receiver' })]).toEqual([
      ['subscribed 1', 'subscribed 2'],
      [expect.anything()],
    ]);
    await adapter.unsubscribe(NAME);

    // * an unsubscription meets one under way: that subscription fails once attached, and the name is
    // let go then, given no credit, so that its broker sends it nothing before its DETACH, and never
    // held
    script.policy.detach = ({ address }) => {
      return address === NAME_QUEUE ? 'hold' : 'answer';
    };

    const subscribed = settledOf(adapter.subscribe(NAME));

    await link.until(() => {
      return link.sessions.length === begun + 2 && link.heldAttaches === 1;
    });

    const unsubscribing = adapter.unsubscribe(NAME).then(() => {
      held.push('let go');
    });

    await sleep(100);
    expect(held).toHaveLength(2);
    link.releaseAttaches();

    const met = attachesOf(link, { address: NAME_QUEUE, role: 'receiver' })[1] as IScriptedAttach;

    await link.until(() => {
      return link.detached.includes(met);
    });
    await sleep(100);
    expect([held, messages, creditOf(met.link as Sender)]).toEqual([
      ['subscribed 1', 'subscribed 2'],
      [],
      0,
    ]);
    link.releaseDetaches();
    await unsubscribing;
    expect(String(await subscribed)).toContain('let go as it attached');
    expect([held.at(-1), messages]).toEqual(['let go', []]);
    script.policy.detach = () => {
      return 'answer';
    };

    // * one asked once an unsubscription met the one under way subscribes anew, once that is let go
    script.policy.attach = ({ address }) => {
      return address === NAME_QUEUE ? 'hold' : 'take';
    };

    // ! a BEGIN can arrive before its ATTACH: release only once the script holds that ATTACH
    const before = link.sessions.length;
    const letGoFirst = settledOf(adapter.subscribe(NAME));

    await link.until(() => {
      return link.sessions.length === before + 1 && link.heldAttaches === 1;
    });

    const leaving = adapter.unsubscribe(NAME);
    const anew = adapter.subscribe(NAME);

    link.releaseAttaches();
    expect(String(await letGoFirst)).toContain('let go as it attached');
    await leaving;
    await link.until(() => {
      return link.sessions.length === before + 2 && link.heldAttaches === 1;
    });
    link.releaseAttaches();
    await anew;
    expect(attachesOf(link, { address: NAME_QUEUE, role: 'receiver' }).at(-1)?.session).toBe(
      link.sessions.at(-1)
    );
    await adapter.unsubscribe(NAME);

    // a subscription refused: one that met it fails with it, an unsubscription that met it holds
    // nothing to let go, and one asked after that subscribes anew, refused in its turn
    script.policy.attach = ({ address }) => {
      return address === NAME_QUEUE ? { refuse: { condition: 'amqp:not-found' } } : 'take';
    };

    const refusedAt = link.sessions.length;
    const refused = [adapter.subscribe(NAME), adapter.subscribe(NAME)];
    const letGo = adapter.unsubscribe(NAME);
    const refusedAnew = adapter.subscribe(NAME);

    for (const outcome of await Promise.all([...refused, refusedAnew].map(settledOf))) {
      expect(String(outcome)).toContain('amqp:not-found');
    }

    await letGo;
    expect(link.sessions).toHaveLength(refusedAt + 2);

    // * one given up, which another met: that other subscribes anew, and is held
    script.policy.attach = ({ address }) => {
      return address === NAME_QUEUE ? 'hold' : 'take';
    };

    const given = new AbortController();
    const begunGivenUp = link.sessions.length;
    const first = settledOf(adapter.subscribe(NAME, { signal: given.signal }));
    const second = adapter.subscribe(NAME);

    await link.until(() => {
      return link.sessions.length === begunGivenUp + 1 && link.heldAttaches === 1;
    });
    given.abort();
    expect(await first).toBeInstanceOf(Error);
    await link.until(() => {
      return link.sessions.length === begunGivenUp + 2 && link.heldAttaches === 2;
    });
    link.releaseAttaches();
    await second;
    expect(attachesOf(link, { address: NAME_QUEUE, role: 'receiver' }).at(-1)?.session).toBe(
      link.sessions.at(-1)
    );
    expect([downs, adapter.isLinked]).toEqual([[], true]);
    await adapter.stop();
  });

  test('fails the let-go of a name whose subscription is under way once its link is lost (spec 15.34)', async () => {
    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);
    const link = await inboxUp({ adapter, script });

    script.policy.attach = ({ address }) => {
      return address === NAME_QUEUE ? 'hold' : 'take';
    };

    const begun = link.sessions.length;
    const subscribed = settledOf(adapter.subscribe(NAME));

    await link.until(() => {
      return link.sessions.length === begun + 1 && link.heldAttaches === 1;
    });

    // * met before its ATTACH is answered, then its link lost: both fail with that loss
    const letGo = settledOf(adapter.unsubscribe(NAME));

    link.cut();

    const [subscription, leaving] = await Promise.all([subscribed, letGo]);

    expect(subscription).toBeInstanceOf(GenericError);
    expect(leaving).toBeInstanceOf(GenericError);
    expect((subscription as Error).message).toContain('the link of ada went down');
    expect((leaving as Error).message).toBe((subscription as Error).message);
    await adapter.stop();
    expect([downs, adapter.isLinked]).toEqual([[{ isTakenOver: false }], false]);
  });

  test('hands on and credits what comes to its inbox while its deletion is under way, and keeps its inbox where its deletion is refused or not answered within connectTimeout (spec 15.34, 15.37)', async () => {
    const adapter = adapterOf(script, { connectTimeout: 300, linkCredit: 2 });
    const { downs, messages } = heardOf(adapter);
    const link = await inboxUp({ adapter, script });
    const sender = await senderOf(link, INBOX_QUEUE);
    const deletions: { answer: (status: number) => void }[] = [];

    script.policy.answer = (request) => {
      if (request.method === 'DELETE') {
        deletions.push(request);

        return 'hold';
      }

      return request.method === 'PUT' ? 201 : 204;
    };

    // * a parcel during its deletion: handed on, and its credit given back as it is settled
    const deleting = settledOf(adapter.unsubscribe(INBOX));

    await link.until(() => {
      return deletions.length === 1;
    });
    sender.send(dataOf(Uint8Array.of(1)));
    await until(() => {
      return messages.length === 1;
    });
    messages[0]?.settle();
    await until(() => {
      return creditOf(sender) === 2;
    });
    expect(creditOf(sender)).toBe(2);

    // its deletion refused: its inbox still held, handing on and crediting
    deletions[0]?.answer(500);
    expect(String(await deleting)).toContain('its broker answered the deletion of bead.i.ada 500');
    sender.send(dataOf(Uint8Array.of(2)));
    await until(() => {
      return messages.length === 2;
    });
    expect([downs, adapter.isLinked]).toEqual([[], true]);

    // * its deletion not answered within connectTimeout: refused, naming it, its inbox still held
    await expect(adapter.unsubscribe(INBOX)).rejects.toThrow(
      'the broker of ada answered the deletion of bead.i.ada within no 300 ms, its connectTimeout'
    );
    sender.send(dataOf(Uint8Array.of(3)));
    await until(() => {
      return messages.length === 3;
    });
    expect([downs, adapter.isLinked]).toEqual([[], true]);

    // its end then its link lost
    (await link.attachOf(INBOX_QUEUE, { role: 'receiver' })).link.close({
      condition: 'amqp:resource-deleted',
    });
    await until(() => {
      return downs.length > 0;
    });
    expect([downs, adapter.isLinked]).toEqual([[{ isTakenOver: false }], false]);
  });

  test("publishes each parcel as one message of format 0 to the anonymous terminus, unsettled, its to the topic's exchange address, a life its header's ttl in milliseconds rounded up where one is asked, and nothing else (spec 15.35)", async () => {
    const adapter = adapterOf(script);
    const link = await linkUp({ adapter, script });
    const payload = Uint8Array.of(1, 2, 3);

    for (const expiresAfter of [undefined, 0.5, 1_000, 1_000.2, 60_000]) {
      expect(
        await adapter.publish({
          payload,
          topic: INBOX,
          ...(expiresAfter === undefined ? {} : { expiresAfter }),
        })
      ).toBe(BROKER_PUBLISHED.TAKEN);

      const delivered = link.deliveries.at(-1);

      expect(Buffer.from(delivered?.bytes ?? []).toString('hex')).toBe(
        Buffer.from(
          encodeMessage(
            '/exchanges/bead/bead.i.ada',
            payload,
            expiresAfter === undefined ? undefined : { ttl: Math.max(1, Math.ceil(expiresAfter)) }
          )
        ).toString('hex')
      );
      expect([delivered?.delivery.format, delivered?.delivery.remote_settled]).toEqual([0, false]);
    }

    // * each sender of no address: the anonymous terminus, unsettled
    for (const sender of attachesOf(link, { address: undefined, role: 'sender' })) {
      expect(sender.attach).toMatchObject({ snd_settle_mode: 0 });
      expect(
        (sender.attach['target'] as { address?: unknown } | undefined)?.address ?? null
      ).toBeNull();
    }

    // and a name's through its own sender, to its exchange address
    expect(await adapter.publish({ payload, topic: NAME })).toBe(BROKER_PUBLISHED.TAKEN);
    expect(link.deliveries.at(-1)?.message.to).toBe('/exchanges/bead/bead.s.interop');
    expect(link.deliveries.at(-1)?.receiver).not.toBe(link.deliveries[0]?.receiver);
    await adapter.stop();

    // at most once, each settled as it goes, with no outcome to read
    const quick = adapterOf(script, { delivery: BROKER_DELIVERIES.AT_MOST_ONCE });
    const quickLink = await linkUp({ adapter: quick, script });

    expect([quick.delivery, quick.capabilities.noSubscriber]).toEqual([
      BROKER_DELIVERIES.AT_MOST_ONCE,
      false,
    ]);
    expect(await quick.publish({ payload, topic: INBOX })).toBe(BROKER_PUBLISHED.TAKEN);
    await quickLink.until(() => {
      return quickLink.deliveries.length > 0;
    });
    expect(quickLink.deliveries[0]?.delivery.remote_settled).toBe(true);
    await quick.stop();
  });

  test("holds its publications to its sender's credit, the next going as credit comes, in their order, and delays no receiver for them (spec 15.35)", async () => {
    script.policy.credit = 2;

    const adapter = adapterOf(script);
    const link = await inboxUp({ adapter, script });
    const publishing = [1, 2, 3, 4, 5].map((index) => {
      return adapter.publish({ payload: Uint8Array.of(index), topic: INBOX });
    });

    await sleep(100);
    expect(link.deliveries).toHaveLength(2);

    // * a name subscribed past them, its credit none of theirs
    await adapter.subscribe(NAME);
    expect(link.deliveries).toHaveLength(2);

    const receiver = link.deliveries[0]?.receiver as Receiver;

    for (const expected of [3, 4, 5]) {
      receiver.add_credit(1);
      await link.until(() => {
        return link.deliveries.length === expected;
      });
    }

    expect(await Promise.all(publishing)).toEqual(
      publishing.map(() => {
        return BROKER_PUBLISHED.TAKEN;
      })
    );
    expect(
      link.deliveries.map(({ message }) => {
        return [...(message.body as { content: Buffer }).content];
      })
    ).toEqual([[1], [2], [3], [4], [5]]);
    await adapter.stop();
  });

  // spec 15.24, 15.35
  test("sends what waits on its link credit before its stop's close, within its connectTimeout, and fails what has not gone by then", async () => {
    script.policy.credit = 1;

    const clock = createTestClock();
    const adapter = adapterOf(script, { connectTimeout: 1_000, [PLATFORM]: clock });
    const { downs } = heardOf(adapter);
    const link = await inboxUp({ adapter, script });
    const publishing = [1, 2, 3].map((index) => {
      return adapter.publish({ payload: Uint8Array.of(index), topic: INBOX });
    });

    await link.until(() => {
      return link.deliveries.length === 1;
    });

    // * its stop takes no publication, and sends what waits first, as credit comes
    const stopping = adapter.stop();
    const refused = await settledOf(adapter.publish({ payload: Uint8Array.of(4), topic: INBOX }));

    expect(refused, 'none taken once it stops').toMatchObject({
      message: 'the link of ada is not up',
    });

    const receiver = link.deliveries[0]?.receiver as Receiver;

    for (const expected of [2, 3]) {
      expect(link.closeFrame, 'not closed while one waits').toBeUndefined();
      receiver.add_credit(1);
      await link.until(() => {
        return link.deliveries.length === expected;
      });
    }

    await stopping;
    expect(await Promise.all(publishing), 'each taken').toEqual([
      BROKER_PUBLISHED.TAKEN,
      BROKER_PUBLISHED.TAKEN,
      BROKER_PUBLISHED.TAKEN,
    ]);
    await link.closed;
    expect(
      link.deliveries.map(({ message }) => {
        return [...(message.body as { content: Buffer }).content];
      }),
      'each sent before its close'
    ).toEqual([[1], [2], [3]]);
    expect(link.closeFrame, 'its close').toBeDefined();
    expect(link.closeFrame?.error ?? null, 'of no error').toBeNull();

    // * its broker grants no credit and settles nothing: past its connectTimeout, what has not gone
    // fails, and its close goes
    script.policy.settle = () => {
      return 'hold';
    };

    const silent = await inboxUp({ adapter, script });
    const unanswered = [5, 6].map((index) => {
      return settledOf(adapter.publish({ payload: Uint8Array.of(index), topic: INBOX }));
    });

    await silent.until(() => {
      return silent.deliveries.length === 1;
    });

    let isStopped = false;
    const stoppingSilent = adapter.stop().then(() => {
      isStopped = true;
    });

    expect(duesOn(clock)).toContain(1_000);
    await clock.tickAsync(999);
    expect(isStopped, 'its connectTimeout waited').toBe(false);
    expect(silent.closeFrame, 'not closed while one waits').toBeUndefined();
    await clock.tickAsync(1);
    await stoppingSilent;
    expect(await Promise.all(unanswered), 'each failed').toEqual([
      expect.objectContaining({ message: 'the link of ada stopped' }),
      expect.objectContaining({ message: 'the link of ada stopped' }),
    ]);
    await silent.closed;
    expect(silent.deliveries, 'the second never sent').toHaveLength(1);
    expect(downs, 'no loss told').toEqual([]);
  });

  // spec 15.33
  test('settles a stop of its AMQP link asked again with the one under way, its start refused meanwhile', async () => {
    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);
    const link = await inboxUp({ adapter, script });

    script.policy.settle = () => {
      return 'hold';
    };

    const publishing = adapter.publish({ payload: Uint8Array.of(1), topic: ['bead', 'i', 'bob'] });

    await link.until(() => {
      return link.deliveries.length === 1;
    });

    const deletions = (): IAmqpScriptedLink['requests'] => {
      return link.requests.filter(({ method }) => {
        return method === 'DELETE';
      });
    };
    const isRefused = async (): Promise<void> => {
      expect(await settledOf(adapter.start())).toMatchObject({
        message: 'the link of ada is up already',
      });
    };

    const { answer } = script.policy;

    script.policy.answer = () => {
      return 'hold';
    };

    // * asked again as it drains, then as it awaits its inbox's deletion
    const stops = [watchedOf(adapter.stop()), watchedOf(adapter.stop())];

    await isRefused();
    link.deliveries[0]?.delivery.accept();
    expect(await publishing).toBe(BROKER_PUBLISHED.TAKEN);
    await link.until(() => {
      return deletions().length === 1;
    });
    stops.push(watchedOf(adapter.stop()));
    await isRefused();
    await sleep(100);
    expect(
      stops.map(({ said }) => {
        return said;
      }),
      'none settled before its broker deleted its inbox'
    ).toEqual([undefined, undefined, undefined]);

    deletions()[0]?.answer(200);
    await link.until(() => {
      return stops.every(({ said }) => {
        return said !== undefined;
      });
    });
    await link.closed;
    expect(deletions(), 'one deletion for the three').toHaveLength(1);
    expect(link.closeFrame?.error ?? null, 'its close, of no error').toBeNull();
    expect(downs, 'no loss told').toEqual([]);

    script.policy.answer = answer;
    await inboxUp({ adapter, script });
    expect(adapter.isLinked).toBe(true);
    await adapter.stop();
  });

  // spec 15.33
  test('settles a stop of its AMQP link asked again with the one under way though its start or its inbox is given up meanwhile', async () => {
    for (const given of ['its start', 'its inbox'] as const) {
      await using own = await createAmqpScript();
      const adapter = adapterOf(own);
      const { downs } = heardOf(adapter);
      const giving = new AbortController();
      const order: string[] = [];
      const noted = (what: string) => {
        return () => {
          order.push(what);
        };
      };

      // * what its link asks, what it was handed and each of its ends held
      own.policy.settle = () => {
        return 'hold';
      };
      own.policy.answer = () => {
        return 'hold';
      };

      if (given === 'its start') {
        own.policy.attach = () => {
          return 'hold';
        };
      }

      const starting = settledOf(adapter.start({ signal: giving.signal }));
      const link = await own.link();
      let asked = starting;

      if (given === 'its inbox') {
        await starting;
        void settledOf(adapter.publish({ payload: Uint8Array.of(1), topic: ['bead', 'i', 'bob'] }));
        asked = settledOf(adapter.subscribe(INBOX, { signal: giving.signal }));
        await link.until(() => {
          return link.deliveries.length === 1 && link.requests.length === 1;
        });
      } else {
        await link.until(() => {
          return link.heldAttaches === 2;
        });
      }

      const first = adapter.stop().then(noted('first'));

      giving.abort();
      const refused = settledOf(adapter.start());
      const second = adapter.stop().then(noted('second'));

      expect(await asked, `${given}: given up`).toBeInstanceOf(Error);
      expect(await refused, `${given}: a start meanwhile`).toMatchObject({
        message: 'the link of ada is up already',
      });
      await Promise.all([first, second]);
      expect(order, `${given}: the first settled first`).toEqual(['first', 'second']);
      expect(downs, `${given}: no loss told`).toEqual([]);
    }
  });

  // spec 15.33
  test('ends the connection of its AMQP link once its broker leaves its start or its CLOSE unanswered, 5 seconds later at most', async () => {
    // * in front of its broker, forwarding both ways until it is told to answer nothing
    const { hostname, port } = new URL(script.url);
    let isSilent = true;
    let ended = 0;
    const front = createServer((socket) => {
      const broker = isSilent
        ? undefined
        : createConnection({ host: hostname, port: Number(port) });

      for (const each of [socket, broker]) {
        each?.on('error', () => {
          // its end is heard as it closes
        });
      }

      socket.on('data', (chunk) => {
        broker?.write(chunk);
      });
      socket.on('close', () => {
        ended += 1;
        broker?.destroy();
      });
      broker?.on('data', (chunk) => {
        if (!isSilent) {
          socket.write(chunk);
        }
      });
    });

    front.listen(0, '127.0.0.1');
    await once(front, 'listening');

    const adapter = adapterOf(script, {
      connectTimeout: 500,
      url: `amqp://127.0.0.1:${String((front.address() as AddressInfo).port)}`,
    });
    // ! past the 5 seconds, and far under its idle-time-out
    const endedOf = async (count: number, what: string): Promise<void> => {
      await expect
        .poll(
          () => {
            return ended;
          },
          { message: what, timeout: 8_000 }
        )
        .toBe(count);
    };

    // * its broker takes each connection and says nothing
    for (let start = 0; start < 3; start += 1) {
      expect(await settledOf(adapter.start())).toMatchObject({
        message: 'the link of ada had no OPEN and no sessions within 500 ms, its connectTimeout',
      });
    }

    await endedOf(3, "each failed start's connection ended");

    // * its broker silent from its stop's call, its CLOSE unanswered
    isSilent = false;
    await adapter.start();
    isSilent = true;
    await adapter.stop();
    await endedOf(4, "its stop's connection ended");
    front.close();
  });

  test("deletes its inbox through its broker's management at its stop, once what it was handed has its outcome and before it detaches its receivers and closes its connection (spec 15.33)", async () => {
    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);
    const link = await inboxUp({ adapter, script });

    await adapter.subscribe(NAME);
    script.policy.settle = () => {
      return 'hold';
    };

    const publishing = adapter.publish({ payload: Uint8Array.of(1), topic: ['bead', 'i', 'bob'] });

    await link.until(() => {
      return link.deliveries.length === 1;
    });

    const deletions = (): IAmqpScriptedLink['requests'] => {
      return link.requests.filter(({ method }) => {
        return method === 'DELETE';
      });
    };
    const receivers = (): IScriptedAttach[] => {
      return link.detached.filter(({ address }) => {
        return address === INBOX_QUEUE || address === NAME_QUEUE;
      });
    };

    script.policy.answer = () => {
      return 'hold';
    };

    const stopping = adapter.stop();

    await sleep(100);
    expect(deletions(), 'none while what it was handed awaits its outcome').toEqual([]);
    link.deliveries[0]?.delivery.accept();
    expect(await publishing).toBe(BROKER_PUBLISHED.TAKEN);
    await link.until(() => {
      return deletions().length === 1;
    });
    expect(deletions()[0]?.path).toBe(INBOX_QUEUE);
    await sleep(100);
    expect(
      [receivers(), link.closeFrame],
      'none detached nor closed before its broker deleted it'
    ).toEqual([[], undefined]);
    deletions()[0]?.answer(200);
    await stopping;
    await link.closed;
    expect(
      receivers().map(({ address }) => {
        return address;
      }),
      'its receivers detached, its inbox first'
    ).toEqual([INBOX_QUEUE, NAME_QUEUE]);
    expect(link.closeFrame?.error ?? null, 'its close, of no error').toBeNull();
    expect(downs, 'no loss told').toEqual([]);
  });

  test('reads accepted as taken, released as no subscriber, and rejected or any other outcome as refused (spec 15.35)', async () => {
    const adapter = adapterOf(script);
    const link = await inboxUp({ adapter, script });
    const answered = async (
      outcome: 'accepted' | 'modified' | 'rejected' | 'released'
    ): Promise<unknown> => {
      script.policy.settle = () => {
        return outcome;
      };

      return settledOf(adapter.publish({ payload: Uint8Array.of(1), topic: NAME }));
    };

    expect(await answered('accepted')).toBe(BROKER_PUBLISHED.TAKEN);
    expect(await answered('released')).toBe(BROKER_PUBLISHED.NO_SUBSCRIBER);
    expect(String(await answered('rejected'))).toContain(
      'the broker of ada refused a publication, rejected: amqp:precondition-failed, scripted'
    );
    expect(String(await answered('modified'))).toContain(
      'the broker of ada refused a publication, modified'
    );
    expect([adapter.capabilities.noSubscriber, adapter.isLinked]).toEqual([true, true]);
    expect(link.deliveries).toHaveLength(4);
    await adapter.stop();
  });

  test("refuses a publication past its sender's max-message-size before it goes (spec 15.35)", async () => {
    script.policy.maximumMessageSize = 1_024;

    const adapter = adapterOf(script);

    // * before any link, what a uint holds
    expect(adapter.maximumPayloadBytes(INBOX)).toBe(
      largestPayload('/exchanges/bead/bead.i.ada', LARGEST_UINT)
    );

    const link = await linkUp({ adapter, script });
    const room = adapter.maximumPayloadBytes(INBOX);

    // its bound counts a life, whatever the publication
    expect(room).toBe(largestPayload('/exchanges/bead/bead.i.ada', 1_024));
    expect(
      await adapter.publish({ expiresAfter: 1_000, payload: new Uint8Array(room), topic: INBOX })
    ).toBe(BROKER_PUBLISHED.TAKEN);
    await expect(
      adapter.publish({ expiresAfter: 1_000, payload: new Uint8Array(room + 1), topic: INBOX })
    ).rejects.toThrow("a message of 1025 bytes, past its sender's max-message-size, 1024 bytes");
    await sleep(50);
    expect(link.deliveries).toHaveLength(1);

    // * the last link's bound while it is down
    link.cut();
    await until(() => {
      return !adapter.isLinked;
    });
    expect(adapter.maximumPayloadBytes(INBOX)).toBe(room);
  });

  test("checks a replacement sender's smaller bound before queued publications go and keeps its other sender and link", async () => {
    for (const topic of [INBOX, NAME]) {
      script.policy.maximumMessageSize = 4_096;

      const adapter = adapterOf(script);
      const { downs } = heardOf(adapter);
      const link = await inboxUp({ adapter, script });
      const room = adapter.maximumPayloadBytes(topic);
      const other = topic === INBOX ? NAME : INBOX;
      const otherRoom = adapter.maximumPayloadBytes(other);

      await adapter.publish({ payload: Uint8Array.of(1), topic });

      const ended = link.deliveries[0]?.receiver.session;

      ended?.close();
      await link.until(() => {
        return ended?.is_closed() === true;
      });

      const attaching = Promise.withResolvers<void>();

      script.policy.attach = ({ address, role }) => {
        if (address === undefined && role === 'sender') {
          attaching.resolve();

          return 'hold';
        }

        return 'take';
      };

      const oversized = settledOf(
        adapter.publish({ expiresAfter: 1_000, payload: new Uint8Array(room), topic })
      );
      const fitting = adapter.publish({ payload: Uint8Array.of(2), topic });

      await attaching.promise;
      expect(link.deliveries).toHaveLength(1);
      expect(adapter.maximumPayloadBytes(topic)).toBe(room);
      script.policy.maximumMessageSize = 1_024;
      script.policy.attach = () => {
        return 'take';
      };
      link.releaseAttaches();
      expect(String(await oversized)).toContain("past its sender's max-message-size, 1024 bytes");
      expect(await fitting).toBe(BROKER_PUBLISHED.TAKEN);
      expect(adapter.maximumPayloadBytes(other)).toBe(otherRoom);
      expect(await adapter.publish({ payload: Uint8Array.of(3), topic: other })).toBe(
        BROKER_PUBLISHED.TAKEN
      );
      expect(
        link.deliveries.map(({ message }) => {
          return [...(message.body as { content: Uint8Array }).content];
        })
      ).toEqual([[1], [2], [3]]);
      expect([adapter.isLinked, downs]).toEqual([true, []]);
      await adapter.stop();
    }
  });

  test('cancels a publication awaiting its replacement sender and sends only its successor when the late ATTACH comes', async () => {
    for (const topic of [INBOX, NAME]) {
      const adapter = adapterOf(script);
      const { downs } = heardOf(adapter);
      const link = await inboxUp({ adapter, script });

      await adapter.publish({ payload: Uint8Array.of(1), topic });

      const ended = link.deliveries[0]?.receiver.session;

      ended?.close();
      await link.until(() => {
        return ended?.is_closed() === true;
      });

      const attaching = Promise.withResolvers<void>();

      script.policy.attach = ({ address, role }) => {
        if (address === undefined && role === 'sender') {
          attaching.resolve();

          return 'hold';
        }

        return 'take';
      };

      const given = new AbortController();
      const publishing = settledOf(
        adapter.publish({ payload: Uint8Array.of(2), signal: given.signal, topic })
      );

      await attaching.promise;
      given.abort();
      expect(await publishing).toBeInstanceOf(CancelError);
      expect(link.deliveries).toHaveLength(1);

      const successor = adapter.publish({ payload: Uint8Array.of(3), topic });

      script.policy.attach = () => {
        return 'take';
      };
      link.releaseAttaches();
      expect(await successor).toBe(BROKER_PUBLISHED.TAKEN);
      expect(
        link.deliveries.map(({ message }) => {
          return [...(message.body as { content: Uint8Array }).content];
        })
      ).toEqual([[1], [3]]);
      expect([adapter.isLinked, downs]).toEqual([true, []]);
      await adapter.stop();
    }
  });

  test('hands each message on before its accepted, which goes once it is settled, on the receiver it came on, and once, never released or modified (spec 15.36)', async () => {
    const adapter = adapterOf(script);
    const { messages } = heardOf(adapter);
    const link = await inboxUp({ adapter, script });
    const sender = await senderOf(link, INBOX_QUEUE);
    const delivery = sender.send(dataOf(Uint8Array.of(9)));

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
    expect(outcomeOf(delivery)).toBeUndefined();

    messages[0]?.settle();
    messages[0]?.settle();
    await until(() => {
      return outcomeOf(delivery) !== undefined;
    });
    expect([outcomeOf(delivery), delivery.remote_settled, adapter.unsettled]).toEqual([
      'accepted',
      true,
      0,
    ]);
    expect(messages).toHaveLength(1);

    // * a name's message, on its own receiver, settled there
    await adapter.subscribe(NAME);

    const named = await senderOf(link, NAME_QUEUE);
    const opened = named.send(dataOf(Uint8Array.of(7)));

    await until(() => {
      return messages.length > 1;
    });
    expect(messages[1]?.topic).toEqual(['bead', 's', 'interop']);
    messages[1]?.settle();
    await until(() => {
      return outcomeOf(opened) !== undefined;
    });
    expect(outcomeOf(opened)).toBe('accepted');

    // ! a name's message settled once its receiver was attached again is settled on neither, and
    // counted no more
    const [held] = attachesOf(link, { address: NAME_QUEUE, role: 'receiver' });
    const lost = named.send(dataOf(Uint8Array.of(8)));

    await until(() => {
      return messages.length > 2;
    });
    held?.link.close({ condition: 'amqp:internal-error' });
    await link.until(() => {
      return attachesOf(link, { address: NAME_QUEUE, role: 'receiver' }).length === 2;
    });
    expect(adapter.unsettled).toBe(0);
    messages[2]?.settle();
    await sleep(100);
    expect(outcomeOf(lost)).toBeUndefined();
    await adapter.stop();

    // * at most once: a message its broker settled is handed on, no accepted to go, and one more
    // credit granted as it is settled
    const quick = adapterOf(script, { delivery: BROKER_DELIVERIES.AT_MOST_ONCE, linkCredit: 1 });
    const { messages: quickly } = heardOf(quick);
    const quickLink = await inboxUp({ adapter: quick, script });
    const quickSender = await senderOf(quickLink, INBOX_QUEUE);
    const presettled = quickSender.send(dataOf(Uint8Array.of(9)));

    (presettled as unknown as { settled: boolean }).settled = true;
    await until(() => {
      return quickly.length === 1;
    });
    expect([quick.unsettled, creditOf(quickSender)]).toEqual([0, 0]);
    quickly[0]?.settle();
    await until(() => {
      return creditOf(quickSender) === 1;
    });
    expect(outcomeOf(presettled)).toBeUndefined();
    await quick.stop();
  });

  test('hands on a message whose body is other than one Data section, or whose payload passes its receive bound, as no parcel, its link kept (spec 15.36)', async () => {
    const adapter = adapterOf(script, { maximumMessageSize: 2_048 });
    const { downs, messages } = heardOf(adapter);
    const link = await inboxUp({ adapter, script });
    const sender = await senderOf(link, INBOX_QUEUE);
    const bound = adapter.receiveBound(INBOX);

    expect(bound).toBe(largestPayload('/exchanges/bead/bead.i.ada', 2_048));

    for (const message of [
      { body: 'a value' },
      { body: SECTIONS.data_sections([Buffer.of(1), Buffer.of(2)]) },
      { body: SECTIONS.sequence_section([1, 2]) },
      { body: { content: Buffer.of(1), typecode: 0x75 } },
      dataOf(new Uint8Array(bound + 1)),
      dataOf(new Uint8Array(bound)),
    ]) {
      sender.send(message);
    }

    await until(() => {
      return messages.length === 6;
    });
    expect(
      messages.map(({ payload }) => {
        return payload.length;
      })
    ).toEqual([0, 0, 0, 0, 0, bound]);

    for (const message of messages) {
      message.settle();
    }

    await sleep(50);
    expect([downs, adapter.isLinked, adapter.unsettled]).toEqual([[], true, 0]);
    await adapter.stop();
  });

  // spec 15.37.2
  test('announces as its receive bound the largest payload of a message to its inbox within its maximumMessageSize, and refuses as it is built a maximumMessageSize outside 1 to 4,294,967,295 and a linkCredit outside 1 to 2,147,483,647 (spec 15.37)', () => {
    const bounded = adapterOf(script, { maximumMessageSize: 4_096 });

    expect([
      adapterOf(script).receiveBound(['bead', 'i', 'server']),
      bounded.receiveBound(['bead', 'i', 'peer']),
      bounded.receiveBound(['bead', 'i', 'server']),
    ]).toEqual([16_777_156, 4_038, 4_036]);
    expect(MAXIMUM_MESSAGE_SIZE).toBe(16_777_216);

    // * a bound no message of the topic fits within takes no payload; what it publishes, before any
    // sender's ATTACH named a bound, is held within 4,294,967,295 bytes
    expect(adapterOf(script, { maximumMessageSize: 1 }).receiveBound(INBOX)).toBe(0);
    expect(adapterOf(script).maximumPayloadBytes(NAME)).toBe(
      largestPayload('/exchanges/bead/bead.s.interop', LARGEST_UINT)
    );

    // * a bound whose receive bound is under 1,024 is refused as its participant is built, and one
    // out of its range, or what is no whole number, as the adapter is
    expect(() => {
      return createBrokerParticipant({ adapter: adapterOf(script, { maximumMessageSize: 1_000 }) });
    }).toThrow("a participant's inbox takes a parcel of 1,024 bytes at least");

    for (const maximumMessageSize of [0, -1, 1.5, LARGEST_UINT + 1, Infinity, Number.NaN]) {
      expect(() => {
        return adapterOf(script, { maximumMessageSize });
      }).toThrow(ProgrammerError);
    }

    for (const linkCredit of [0, -1, 1.5, 2_147_483_648]) {
      expect(() => {
        return adapterOf(script, { linkCredit });
      }).toThrow(ProgrammerError);
    }

    expect([
      adapterOf(script, { maximumMessageSize: LARGEST_UINT }).receiveBound(INBOX),
      adapterOf(script, { linkCredit: 2_147_483_647 }).receiveBound(INBOX),
    ]).toEqual([largestPayload('/exchanges/bead/bead.i.ada', LARGEST_UINT), 16_777_159]);
  });

  test("gives up a start, a subscription or a publication its signal aborts: a start's connection closed, a name's session ended, a publication that waits on credit left unsent", async () => {
    const adapter = adapterOf(script);
    const { downs } = heardOf(adapter);

    // * a start, its senders' ATTACHes held: its connection closed
    script.policy.attach = ({ address, role }) => {
      return address === undefined && role === 'sender' ? 'hold' : 'take';
    };

    const given = new AbortController();
    const starting = adapter.start({ signal: given.signal });
    const held = await script.link();

    await held.until(() => {
      return held.sessions.length === 3;
    });
    given.abort();
    await expect(starting).rejects.toThrow();
    await held.closed;
    expect(downs).toEqual([]);
    await expect(adapter.start({ signal: AbortSignal.abort() })).rejects.toThrow();

    // a stop as it asks its password ends that start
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

    // * a localhost name's race of the loopback given up by its signal, or by a signal aborted
    // already: no socket of it left open (spec 13.4)
    {
      await using dropping = await startDropping();
      const raced = createAmqpBrokerAdapter({
        id: ID,
        password: PASSWORD,
        url: `amqp://${PROBE}:${String(dropping.port)}`,
      });
      const racing = new AbortController();
      const racingStart = settledOf(raced.start({ signal: racing.signal }));

      racing.abort();
      expect(await racingStart).toBeInstanceOf(CancelError);
      expect(await settledOf(raced.start({ signal: AbortSignal.abort() }))).toBeInstanceOf(
        CancelError
      );
      await sleep(50);
      await expect
        .poll(() => {
          return dropping.open;
        })
        .toBe(0);
    }

    // * a name's subscription, its ATTACH held: its session ended, its link kept
    script.policy.attach = ({ address }) => {
      return address === NAME_QUEUE ? 'hold' : 'take';
    };

    const link = await inboxUp({ adapter, script });
    const begun = link.sessions.length;
    const cancelled = new AbortController();
    const subscribing = adapter.subscribe(NAME, { signal: cancelled.signal });

    await link.until(() => {
      return link.sessions.length === begun + 1;
    });

    const nameSession = link.sessions[begun];

    cancelled.abort();
    await expect(subscribing).rejects.toThrow();
    await link.until(() => {
      return link.ended.includes(nameSession as never);
    });
    expect([downs, adapter.isLinked]).toEqual([[], true]);

    await adapter.stop();

    // * a publication waiting on credit: left unsent, its link kept
    script.policy.attach = () => {
      return 'take';
    };
    script.policy.credit = 1;
    script.policy.settle = () => {
      return 'hold';
    };

    const credited = await inboxUp({ adapter, script });
    const first = settledOf(adapter.publish({ payload: Uint8Array.of(1), topic: INBOX }));
    const leaving = new AbortController();
    const waiting = adapter.publish({
      payload: Uint8Array.of(2),
      signal: leaving.signal,
      topic: INBOX,
    });

    await credited.until(() => {
      return credited.deliveries.length === 1;
    });
    leaving.abort();
    await expect(waiting).rejects.toThrow();

    const [{ delivery: sent, receiver } = credited.deliveries[0] as never] = credited.deliveries;

    receiver.add_credit(10);
    await sleep(100);
    expect(credited.deliveries).toHaveLength(1);
    sent.accept();
    expect(await first).toBe(BROKER_PUBLISHED.TAKEN);

    // * a publication given up once it went is forgotten, its link kept
    const abandoned = new AbortController();
    const publishing = adapter.publish({
      payload: Uint8Array.of(3),
      signal: abandoned.signal,
      topic: INBOX,
    });

    await credited.until(() => {
      return credited.deliveries.length === 2;
    });
    abandoned.abort();
    await expect(publishing).rejects.toThrow();
    credited.deliveries[1]?.delivery.accept();
    await sleep(50);
    expect([downs, adapter.isLinked]).toEqual([[], true]);
    await adapter.stop();

    // * its inbox's subscription given up as it is declared: its link retired, its queue with it
    script.policy.answer = () => {
      return 'hold';
    };

    const declaring = await linkUp({ adapter, script });
    const inboxCancelled = new AbortController();
    const inboxSubscribing = adapter.subscribe(INBOX, { signal: inboxCancelled.signal });

    await declaring.until(() => {
      return declaring.requests.length === 1;
    });
    inboxCancelled.abort();
    await expect(inboxSubscribing).rejects.toThrow();
    // * its connection closed, and no loss told: it was never up
    await declaring.closed;
    expect([downs, adapter.isLinked]).toEqual([[], false]);
  });

  // spec 15.26, 15.33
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
    await script.link();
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
    const failing = settledOf(adapter.start()).then((error) => {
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

    // * its answer, come too late, opens no connection
    late.resolve(PASSWORD);
    await expect(script.link({ within: 300 })).rejects.toThrow('no link came');
    expect([adapter.isLinked, downs]).toEqual([false, []]);

    // * one connectTimeout from its start's call: its OPEN and sessions wait what its ask left of it
    script.policy.attach = ({ address }) => {
      return address === undefined ? 'hold' : 'take';
    };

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

    const waiting = settledOf(slow.start()).then((error) => {
      isSettled = true;

      return error;
    });

    await clock.tickAsync(449);
    expect(isSettled, 'its password still awaited').toBe(false);
    await clock.tickAsync(1);
    const held = await script.link();

    await clock.tickAsync(149);
    expect(isSettled, 'its OPEN and sessions still awaited').toBe(false);
    await clock.tickAsync(1);
    expect(String(await waiting)).toContain(
      'the link of ada had no OPEN and no sessions within 600 ms, its connectTimeout'
    );
    expect(clock.now - began, 'one connectTimeout from its call').toBe(600);
    await held.closed;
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
    const starting = settledOf(adapter.start());

    await until(() => {
      return asked === 1;
    });
    await adapter.stop();

    const error = await starting;

    expect(error).toBeInstanceOf(GenericError);
    expect((error as Error).message).toBe('the link of ada stopped as it started');
    await expect(script.link({ within: 200 })).rejects.toThrow('no link came');

    const link = await linkUp({ adapter, script });

    expect(link.plain).toEqual({ password: `${PASSWORD}-2`, username: ID });
    expect(asked).toBe(2);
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
    const starting = settledOf(adapter.start({ signal: given.signal }));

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
    expect(await settledOf(adapter.start({ signal: AbortSignal.abort() }))).toBeInstanceOf(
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
      const error = await settledOf(adapter.start());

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
        return createAmqpBrokerAdapter({ id: ID, password, url: script.url });
      });

      expect(built).toBeInstanceOf(ProgrammerError);
      expect((built as Error).message).toBe(refusal);

      const answered = await settledOf(
        adapterOf(script, {
          passwordProvider: () => {
            return password;
          },
        }).start()
      );

      expect(answered).toBeInstanceOf(ProgrammerError);
      expect((answered as Error).message).toBe(refusal);
    }

    // * and an answer that is no string: none is never taken for no password, so never ANONYMOUS
    const unanswered = await settledOf(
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
    // whether its signal was live as it answered
    const live: boolean[] = [];
    const adapter = adapterOf(script, {
      connectTimeout: 1_000,
      passwordProvider: async ({ signal }) => {
        signals.push(signal);
        await sleep(20);
        live.push(!signal.aborted);

        return PASSWORD;
      },
    });

    await linkUp({ adapter, script });
    await until(() => {
      return signals[0]?.aborted === true;
    });
    expect([signals[0]?.aborted, live]).toEqual([true, [true]]);
    await adapter.stop();

    // and a start that fails, its senders' ATTACHes held past its connectTimeout
    script.policy.attach = ({ address }) => {
      return address === undefined ? 'hold' : 'take';
    };

    const failing = settledOf(adapter.start());
    const held = await script.link();

    expect(String(await failing)).toContain('had no OPEN and no sessions within 1000 ms');
    await until(() => {
      return signals[1]?.aborted === true;
    });
    expect(
      signals.map(({ aborted }) => {
        return aborted;
      })
    ).toEqual([true, true]);
    expect(live).toEqual([true, true]);
    await held.closed;
  });

  test('refuses a password beside a client certificate, both a password and its provider, and neither', () => {
    const secured = 'amqps://127.0.0.1:5671';
    const provider = (): string => {
      return PASSWORD;
    };
    const refusals = [
      { password: PASSWORD, tls: CERTIFIED },
      { passwordProvider: provider, tls: CERTIFIED },
      { password: PASSWORD, passwordProvider: provider },
      // * both, and a certificate: the first refusal, in one order on every side
      { password: PASSWORD, passwordProvider: provider, tls: CERTIFIED },
      // * neither: PLAIN's password is one octet at least, and its link never ANONYMOUS
      {},
      // * nor the authorities alone, which authenticate nothing
      { tls: { authorities: TLS_FIXTURE.cert } },
    ].map((given) => {
      const refusal = refusalOf(() => {
        return createAmqpBrokerAdapter({ id: ID, url: secured, ...given });
      });

      expect(refusal).toBeInstanceOf(ProgrammerError);

      return (refusal as Error).message;
    });

    expect(refusals).toEqual([
      'a link authenticates by its client certificate or by a password, not both',
      'a link authenticates by its client certificate or by a password, not both',
      'a link takes a password or a password provider, not both',
      'a link takes a password or a password provider, not both',
      'an AMQP link authenticates by a password or by its client certificate',
      'an AMQP link authenticates by a password or by its client certificate',
    ]);
  });

  test('exposes its configured delivery policy before its link opens', () => {
    for (const delivery of [undefined, 'at-least-once', 'at-most-once'] as const) {
      const adapter = adapterOf(script, { delivery });

      expect(adapter.delivery).toBe(delivery ?? 'at-least-once');
      expect(adapter.isLinked).toBe(false);
    }
  });

  test('refuses a departure, offering no will (spec 15.32)', async () => {
    const adapter = adapterOf(script);

    expect(adapter.capabilities).toEqual({
      expiry: true,
      groups: true,
      noSubscriber: true,
      will: false,
    });

    const link = await linkUp({ adapter, script });

    await expect(adapter.subscribe(['bead', 'd', 'bob'])).rejects.toThrow(
      'the adapter of ada offers no will, so no departure to subscribe'
    );
    expect(link.sessions).toHaveLength(3);
    await adapter.stop();
  });

  test('is secure over amqps, and over amqp to the loopback alone', () => {
    const secureOf = (given: string | { securedElsewhere: boolean; url: string }): boolean => {
      const options = typeof given === 'string' ? { url: given } : given;

      return createAmqpBrokerAdapter({ id: ID, password: PASSWORD, ...options }).isSecure;
    };

    expect(
      [
        'amqps://broker.example:5671',
        'amqp://127.0.0.1:5672',
        'amqp://localhost',
        'amqp://[::1]:5672',
        // * its password taken off the loopback, its leg still in the clear (spec 15.33)
        { securedElsewhere: true, url: 'amqp://broker.example:5672' },
        // * its host read once, as a special scheme's host whatever its scheme (spec 13.4)
        'amqp://LOCALHOST',
        'amqp://127.1:5672',
        'amqp://loc%61lhost',
      ].map(secureOf)
    ).toEqual([true, true, true, true, false, true, true, true]);

    // what is none of its two is refused as it is built, and so is an id that is none
    for (const refused of [
      { id: ID, password: PASSWORD, url: 'mqtt://broker.example' },
      { id: ID, password: PASSWORD, url: 'no url' },
      { id: '', password: PASSWORD, url: 'amqp://127.0.0.1' },
    ]) {
      expect(() => {
        return createAmqpBrokerAdapter(refused);
      }).toThrow(ProgrammerError);
    }
  });

  // spec 15.39
  test('takes a password beside tls that names authorities alone', () => {
    const provider = (): string => {
      return PASSWORD;
    };

    for (const given of [{ password: PASSWORD }, { passwordProvider: provider }]) {
      expect(() => {
        return createAmqpBrokerAdapter({
          id: ID,
          tls: { authorities: TLS_FIXTURE.cert },
          url: 'amqps://127.0.0.1:5671',
          ...given,
        });
      }).not.toThrow();
    }
  });

  // spec 15.33
  test("refuses a password or its provider over amqp off the loopback, after its password's other refusals and its host's", () => {
    let asked = 0;
    const provider = (): string => {
      asked += 1;

      return PASSWORD;
    };
    const refused: string[] = [];

    for (const url of ['amqp://broker.example', 'amqp://10.0.0.1']) {
      for (const given of [{ password: PASSWORD }, { passwordProvider: provider }]) {
        refused.push(builtRefusalOf({ id: ID, url, ...given }));
      }
    }

    expect(refused).toEqual(
      Array.from({ length: 4 }, () => {
        return IN_THE_CLEAR;
      })
    );
    // * refused as it is built: its provider never asked
    expect(asked).toBe(0);

    // under TLS, or to a host on the loopback
    for (const url of ['amqps://broker.example', 'amqp://127.0.0.1']) {
      expect(() => {
        return createAmqpBrokerAdapter({ id: ID, password: PASSWORD, url });
      }).not.toThrow();
    }

    // * after its password's other refusals and its host's, in one order on every side
    const ordered = [
      builtRefusalOf({
        id: ID,
        password: PASSWORD,
        passwordProvider: provider,
        url: 'amqp://broker.example',
      }),
      builtRefusalOf({ id: ID, password: '', url: 'amqp://broker.example' }),
      builtRefusalOf({ id: ID, password: PASSWORD, url: 'amqp://foo.123' }),
    ];

    expect(ordered).toEqual([
      'a link takes a password or a password provider, not both',
      'a password is a non-empty string holding no NUL',
      'an AMQP 1.0 broker is reached by a URL of amqp or amqps naming its host',
    ]);

    for (const message of [...refused, ...ordered]) {
      expect(message).not.toContain(PASSWORD);
    }
  });

  // spec 15.33
  test('takes a password over amqp off the loopback where its application says its leg is secured elsewhere, its leg still in the clear', () => {
    const provider = (): string => {
      return PASSWORD;
    };

    for (const given of [{ password: PASSWORD }, { passwordProvider: provider }]) {
      const adapter = createAmqpBrokerAdapter({
        id: ID,
        securedElsewhere: true,
        url: 'amqp://broker.example',
        ...given,
      });

      expect(adapter.isSecure).toBe(false);
    }

    // * false is unsaid: it refuses in the clear
    expect(
      builtRefusalOf({
        id: ID,
        password: PASSWORD,
        securedElsewhere: false,
        url: 'amqp://broker.example',
      })
    ).toBe(IN_THE_CLEAR);
  });

  // spec 15.33
  test('refuses an amqp URL that holds user information before its scheme, naming nothing of it', () => {
    const backslash = String.fromCharCode(92);
    const cases: { holds?: string; url: string }[] = [
      { url: `amqp://user:${SECRET}@broker.example` },
      { url: 'amqp://@broker.example' },
      // on the loopback
      { url: `amqp://user:${SECRET}@127.0.0.1` },
      { url: 'amqps://user@broker.example' },
      { url: `amqp:user:${SECRET}@broker.example` },
      // which the WebSocket refusal would take
      { url: `ws://user:${SECRET}@broker.example` },
      // * the second span alone: a network-path reference (RFC 3986 §4.2)
      { url: '//user@broker.example:5672' },
      { holds: backslash, url: `amqp://user:${SECRET}${backslash}@broker.example` },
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
  });

  test('refuses a WebSocket URL and a page, naming why', () => {
    for (const url of ['ws://broker.example/amqp', 'wss://broker.example/amqp']) {
      expect(() => {
        return createAmqpBrokerAdapter({ id: ID, url });
      }).toThrow('no open-source RabbitMQ 4 carries AMQP 1.0 over a WebSocket');
    }

    // * a page: no Node beneath it
    const { process: node } = globalThis;

    Object.defineProperty(globalThis, 'process', { configurable: true, value: undefined });

    try {
      expect(() => {
        return createAmqpBrokerAdapter({ id: ID, url: 'amqp://127.0.0.1' });
      }).toThrow('an AMQP 1.0 adapter runs in Node alone');
    } finally {
      Object.defineProperty(globalThis, 'process', { configurable: true, value: node });
    }
  });
});

test.describe('createAmqpBrokerAdapter, against a broker over AMQP 1.0', () => {
  // ! one at a time, and beside nothing else of the broker's: each twin links the users the cases
  // link, two links of one id refuse each other, and the cases empty the name's queue, so
  // `test:amqp` runs on one worker
  test.describe.configure({ mode: 'serial', retries: 0, timeout: 30_000 });

  test('starts participants over amqps with SASL EXTERNAL, sends and receives a parcel, and stops their links', async () => {
    test.skip(
      AMQP_TLS_URL === undefined && !IS_AMQP_REQUIRED,
      'no broker: BEAD_AMQP_TLS_URL is not set (node tools/amqp-broker.mjs start)'
    );
    expect(AMQP_TLS_URL).toBeDefined();

    const authorities = readFileSync(process.env['BEAD_AMQP_CA'] ?? '', 'utf8');
    const certificates = process.env['BEAD_AMQP_CERTIFICATES'] ?? '';
    const adapterFor = (id: string): IAmqpBrokerAdapter => {
      return createAmqpBrokerAdapter({
        id,
        tls: {
          authorities,
          certificate: readFileSync(join(certificates, `${id}.pem`), 'utf8'),
          key: readFileSync(join(certificates, `${id}.key`), 'utf8'),
        },
        url: AMQP_TLS_URL ?? '',
      });
    };
    const servingAdapter = adapterFor('ada');
    const callingAdapter = adapterFor('bob');
    const serving = createBrokerParticipant({ adapter: servingAdapter, heartbeat: Infinity });
    const calling = createBrokerParticipant({ adapter: callingAdapter, heartbeat: Infinity });
    const server = serving.server({ names: ['interop'] });
    const client = calling.client();
    const received: number[][] = [];
    const answered: number[][] = [];
    const payload = Uint8Array.of(0xa1, 0x16, 0, 2, 0, 0, 0, 1);

    server.on('message', ({ data }) => {
      received.push([...(data as Uint8Array)]);
    });
    client.on('message', ({ data }) => {
      answered.push([...(data as Uint8Array)]);
    });

    try {
      await serving.start();
      await calling.start();
      expect([
        serving.isLinked,
        calling.isLinked,
        servingAdapter.isSecure,
        callingAdapter.isSecure,
      ]).toEqual([true, true, true, true]);
      await server.start();
      await client.connect({ server: 'interop' });
      await client.send({ data: payload });
      await until(() => {
        return received.length === 1;
      });
      expect(received).toEqual([[...payload]]);
      const handle = server.clients[0]?.connectionHandle;
      expect(handle).toBeDefined();
      await server.send({ data: payload }, handle ?? 'type=BROKER;participant=bob;ordinal=1');
      await until(() => {
        return answered.length === 1;
      });
      expect(answered).toEqual([[...payload]]);
      await client.disconnect();
      await server.stop();
    } finally {
      await calling.stop();
      await serving.stop();
    }

    expect([
      calling.isLinked,
      serving.isLinked,
      callingAdapter.isLinked,
      servingAdapter.isLinked,
    ]).toEqual([false, false, false, false]);
    expect(await holdsQueue(brokerUrl(), 'bead.i.ada')).toBe(false);
    expect(await holdsQueue(brokerUrl(), 'bead.i.bob')).toBe(false);
  });

  test('fails its start on a declaration answered other than 200 or 201, naming it, and while another connection of its id holds the inbox, its participant linking once it is let go (spec 15.33)', async () => {
    // ! three of the fixture's heartbeat of 10 s and its close: about 40 s
    test.setTimeout(120_000);

    const url = brokerUrl();
    const id = 'late';
    const relay = await relayTo(url);
    const holder = createAmqpBrokerAdapter({
      id,
      idleTimeout: 1_000,
      password: AMQP_PASSWORD,
      url: `amqp://127.0.0.1:${String(relay.port)}`,
    });
    const refusals: string[] = [];
    const counting = Object.assign(Object.create(holder) as IAmqpBrokerAdapter, {
      subscribe: (topic: BrokerTopic, options?: Parameters<IAmqpBrokerAdapter['subscribe']>[1]) => {
        return holder.subscribe(topic, options).catch((reason: unknown) => {
          refusals.push(String(reason));

          throw reason;
        });
      },
    });
    const participant = createBrokerParticipant({
      adapter: counting,
      heartbeat: Infinity,
      reconnect: { delay: 1_000 },
    });

    try {
      await participant.start();

      // * another connection of its id refused its inbox while the first holds it
      const second = createAmqpBrokerAdapter({ id, password: AMQP_PASSWORD, url });

      await second.start();
      await expect(second.subscribe(['bead', 'i', id])).rejects.toThrow(
        'its broker answered the declaration of bead.i.late 400'
      );
      expect(second.isLinked).toBe(false);

      // * the holder silent: its next link refused until its broker reaps the first, then linked
      const former = participant.incarnation;

      relay.silence();
      await until(() => {
        return participant.isLinked && participant.incarnation !== former;
      }, 100_000);
      expect(participant.isLinked).toBe(true);
      expect(refusals.length).toBeGreaterThan(0);
      expect(refusals[0]).toContain('400');
    } finally {
      await participant.stop();
      await relay[Symbol.asyncDispose]();
    }
  });

  test("fails its start and closes its connection when its management's link is detached, its session ended or its connection lost between its inbox's declaration and its binding, and leaves no queue of its id behind (spec 15.33)", async () => {
    const url = brokerUrl();
    const id = 'coming';
    const relay = await relayTo(url);
    const adapter = createAmqpBrokerAdapter({
      id,
      password: AMQP_PASSWORD,
      url: `amqp://127.0.0.1:${String(relay.port)}`,
    });

    try {
      await adapter.start();

      const subscribing = settledOf(adapter.subscribe(['bead', 'i', id]));

      // * its connection lost once its queue is declared
      for (let tries = 0; tries < 200 && !(await holdsQueue(url, `bead.i.${id}`)); tries += 1) {
        await sleep(5);
      }

      relay.cut();
      await subscribing;

      // its queue gone with its connection
      for (let tries = 0; tries < 100 && (await holdsQueue(url, `bead.i.${id}`)); tries += 1) {
        await sleep(50);
      }

      expect(await holdsQueue(url, `bead.i.${id}`)).toBe(false);
      expect(adapter.isLinked).toBe(false);
    } finally {
      await adapter.stop();
      await relay[Symbol.asyncDispose]();
    }
  });

  test('refuses each publication a sending session held as it ends, keeps its link, and begins another for the next (spec 15.33)', async () => {
    const url = brokerUrl();
    const adapter = createAmqpBrokerAdapter({ id: 'flagged', password: AMQP_PASSWORD, url });

    await adapter.start();

    try {
      // * up once its inbox's receiver attached
      await adapter.subscribe(['bead', 'i', 'flagged']);

      // * a name its access control denies, which ends the session that sends to names, then one it may
      // call, in one turn: sent first, that one could be taken before the session ends
      const denied = settledOf(
        adapter.publish({ payload: Uint8Array.of(1), topic: ['bead', 's', 'interop-ts'] })
      );
      const beside = settledOf(
        adapter.publish({ expiresAfter: 1_000, payload: Uint8Array.of(0), topic: NAME })
      );

      expect(String(await denied)).toContain('amqp:unauthorized-access');
      expect(String(await beside)).toContain('amqp:unauthorized-access');
      expect(adapter.isLinked).toBe(true);
      // the next on a session of its own: a name no deployment provisioned, released
      expect(
        await adapter.publish({ payload: Uint8Array.of(2), topic: ['bead', 's', 'nobody'] })
      ).toBe(BROKER_PUBLISHED.NO_SUBSCRIBER);
    } finally {
      await adapter.stop();
    }
  });

  test("names its broker's refusal of its inbox by the end of its management's session or link, though its connection ends right behind it, and never by that connection's end alone (spec 15.21, 15.24, 15.33)", async () => {
    const adapter = createAmqpBrokerAdapter({
      id: 'ada',
      password: AMQP_PASSWORD,
      url: brokerUrl(),
    });

    await adapter.start();

    try {
      // * another's inbox, which its broker's permissions refuse it
      const denied = (await settledOf(adapter.subscribe(['bead', 'i', 'other']))) as Error;

      expect(denied).toBeInstanceOf(BrokerDeniedError);
      expect(denied.message).toContain('amqp:unauthorized-access');
    } finally {
      await adapter.stop();
    }
  });

  test("refuses a name whose ATTACH names no source and is detached, whose session its broker ends, or past its broker's channel-max, naming it, and keeps every other (spec 15.34)", async () => {
    const url = brokerUrl();
    const adapter = createAmqpBrokerAdapter({ id: 'quiet', password: AMQP_PASSWORD, url });
    const { downs } = heardOf(adapter);

    await adapter.start();

    try {
      await adapter.subscribe(['bead', 'i', 'quiet']);
      await adapter.subscribe(NAME);
      await expect(adapter.subscribe(['bead', 's', 'nobody'])).rejects.toThrow('amqp:not-found');
      await expect(adapter.subscribe(['bead', 's', 'interop-ts'])).rejects.toThrow(
        'amqp:unauthorized-access'
      );
      expect([downs, adapter.isLinked]).toEqual([[], true]);
    } finally {
      await adapter.stop();
    }
  });

  test('hands on a message whose body is other than one Data section, or whose payload passes its receive bound, as no parcel, its link kept (spec 15.36)', async () => {
    const url = brokerUrl();
    const receiving = createAmqpBrokerAdapter({
      id: 'busy',
      maximumMessageSize: 2_048,
      password: AMQP_PASSWORD,
      url,
    });
    const sending = createAmqpBrokerAdapter({ id: 'peer', password: AMQP_PASSWORD, url });
    const { downs, messages } = heardOf(receiving);
    const inbox = ['bead', 'i', 'busy'];

    receiving.on('message', (message) => {
      message.settle();
    });
    await receiving.start();
    await sending.start();

    try {
      await receiving.subscribe(inbox);

      // * a message of its broker's max_message_size, past its own bound, then one within it
      const largest = sending.maximumPayloadBytes(inbox);

      expect(largest).toBeGreaterThan(receiving.receiveBound(inbox));
      expect(await sending.publish({ payload: new Uint8Array(largest), topic: inbox })).toBe(
        BROKER_PUBLISHED.TAKEN
      );
      expect(await sending.publish({ payload: Uint8Array.of(5), topic: inbox })).toBe(
        BROKER_PUBLISHED.TAKEN
      );
      await until(() => {
        return messages.length === 2;
      });
      expect(
        messages.map(({ payload }) => {
          return [...payload];
        })
      ).toEqual([[], [5]]);
      expect([downs, receiving.isLinked, receiving.unsettled]).toEqual([[], true, 0]);
    } finally {
      await sending.stop();
      await receiving.stop();
    }
  });

  test('stops by detaching its receivers and closing its connection with no error, its inbox gone with it (spec 15.33)', async () => {
    const url = brokerUrl();
    const adapter = createAmqpBrokerAdapter({ id: 'other', password: AMQP_PASSWORD, url });
    const { downs } = heardOf(adapter);

    await adapter.start();
    await adapter.subscribe(['bead', 'i', 'other']);
    await adapter.subscribe(NAME);
    expect(await holdsQueue(url, 'bead.i.other')).toBe(true);
    await adapter.stop();

    for (let tries = 0; tries < 100 && (await holdsQueue(url, 'bead.i.other')); tries += 1) {
      await sleep(20);
    }

    expect(await holdsQueue(url, 'bead.i.other')).toBe(false);
    expect([downs, adapter.isLinked]).toEqual([[], false]);
  });

  test('finds no subscriber for a parcel to its inbox once its stop settled, its broker having deleted it (spec 15.21, 15.33)', async () => {
    const url = brokerUrl();
    const adapter = createAmqpBrokerAdapter({ id: 'other', password: AMQP_PASSWORD, url });
    const caller = createAmqpBrokerAdapter({ id: 'coming', password: AMQP_PASSWORD, url });
    const inbox = ['bead', 'i', 'other'];

    try {
      await caller.start();

      // * at once after each stop, as the race the stop closes was
      for (let round = 0; round < 5; round += 1) {
        await adapter.start();
        await adapter.subscribe(inbox);
        await adapter.stop();
        expect(
          await caller.publish({ payload: Uint8Array.of(round), topic: inbox }),
          `round ${String(round)}`
        ).toBe(BROKER_PUBLISHED.NO_SUBSCRIBER);
      }
    } finally {
      await adapter.stop();
      await caller.stop();
    }
  });

  test("carries a link through RabbitMQ's topic exchange, a name's queue consumed by two in turn (spec 15.32)", async () => {
    const url = brokerUrl();
    const ids = ['ada', 'bob'];
    const adapters = ids.map((id) => {
      return createAmqpBrokerAdapter({ id, password: AMQP_PASSWORD, url });
    });
    const caller = createAmqpBrokerAdapter({ id: 'coming', password: AMQP_PASSWORD, url });
    const heard: Map<string, number[]> = new Map(
      ids.map((id) => {
        return [id, []];
      })
    );
    const marker = 0xb7;

    for (const [index, adapter] of adapters.entries()) {
      adapter.on('message', (message) => {
        const [first, second] = message.payload;

        if (first === marker && second !== undefined) {
          heard.get(ids[index] ?? '')?.push(second);
        }

        message.settle();
      });
    }

    const fixture = await brokerConnectionOf(url, FIXTURE_USER);

    try {
      // * what earlier runs left in the name's queue purged
      await requestOf(fixture, { method: 'DELETE', path: '/queues/bead.s.interop/messages' });

      for (const [index, adapter] of adapters.entries()) {
        await adapter.start();
        await adapter.subscribe(['bead', 'i', ids[index] ?? '']);
        await adapter.subscribe(NAME, { group: 'interop' });
      }

      await caller.start();
      await caller.subscribe(['bead', 'i', 'coming']);

      for (let index = 0; index < 8; index += 1) {
        expect(
          await caller.publish({
            expiresAfter: 5_000,
            payload: Uint8Array.of(marker, index),
            topic: NAME,
          })
        ).toBe(BROKER_PUBLISHED.TAKEN);
      }

      await until(() => {
        return [...heard.values()].flat().length === 8;
      });

      // * each once, to one of the two, each of them some
      expect(
        [...heard.values()].flat().toSorted((left, right) => {
          return left - right;
        })
      ).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);

      for (const each of heard.values()) {
        expect(each.length).toBeGreaterThan(0);
      }

      // an inbox's parcel taken, and one to an inbox no one holds released
      expect(
        await caller.publish({ payload: Uint8Array.of(marker, 9), topic: ['bead', 'i', 'ada'] })
      ).toBe(BROKER_PUBLISHED.TAKEN);
      await until(() => {
        return heard.get('ada')?.includes(9) === true;
      });
      expect(
        await caller.publish({ payload: Uint8Array.of(1), topic: ['bead', 'i', 'twin'] })
      ).toBe(BROKER_PUBLISHED.NO_SUBSCRIBER);
    } finally {
      fixture.close();
      await caller.stop();

      for (const adapter of adapters) {
        await adapter.stop();
      }
    }
  });

  test("an OPEN that comes during a participant's stop waits in its name's queue and is answered at its next link (spec 15.21, 15.38)", async () => {
    const url = brokerUrl();
    // * the stopping participant a round trip of 300 ms away, so that its broker hands it the OPEN
    // before it read its DETACH
    const relay = await relayTo(url, { delay: 150 });
    const serving = createBrokerParticipant({
      adapter: createAmqpBrokerAdapter({
        id: 'other',
        password: AMQP_PASSWORD,
        url: `amqp://127.0.0.1:${String(relay.port)}`,
      }),
      devtools: false,
    });
    const calling = createBrokerParticipant({
      adapter: createAmqpBrokerAdapter({ id: 'coming', password: AMQP_PASSWORD, url }),
      devtools: false,
    });
    const fixture = await brokerConnectionOf(url, FIXTURE_USER);
    const reported: string[] = [];

    serving.on('error', ({ message }) => {
      reported.push(message);
    });

    try {
      // * what earlier runs left in the name's queue purged
      await requestOf(fixture, { method: 'DELETE', path: '/queues/bead.s.interop/messages' });

      const server = serving.server({ names: ['interop'] });
      let opened = 0;

      server.on('connection', () => {
        opened += 1;
      });
      await server.start();

      // * a connection it holds, whose CLOSE its stop sends and awaits a round trip
      const holding = calling.client();
      const closes: boolean[] = [];

      holding.on('close', (wasClean) => {
        closes.push(wasClean);
      });
      await holding.connect({ server: 'interop' });
      await until(() => {
        return opened === 1;
      });

      // * an OPEN published as its stop lets its name go: its receiver hands it nothing, and it
      // goes back to its name's queue, where its connect waits
      const stopping = serving.stop();
      const client = calling.client();
      const outcome = { value: 'waiting' };
      const connecting = client.connect({ server: 'interop', timeout: 15_000 }).then(
        () => {
          outcome.value = 'opened';
        },
        (error: unknown) => {
          outcome.value = `failed: ${String(error)}`;
        }
      );

      await stopping;
      await sleep(500);
      expect([outcome.value, opened], "waiting in its name's queue").toEqual(['waiting', 1]);
      expect(closes, 'the connection it held closed with 1001').toEqual([false]);

      // * its next link serves the name, and takes it, its third leg a round trip later
      await serving.start();
      await connecting;
      await until(() => {
        return opened === 2;
      });
      expect([outcome.value, opened], 'answered at its next link').toEqual(['opened', 2]);
      expect(reported, 'nothing reported').toEqual([]);
      await client.disconnect();
    } finally {
      await requestOf(fixture, { method: 'DELETE', path: '/queues/bead.s.interop/messages' }).catch(
        () => {
          return undefined;
        }
      );
      fixture.close();
      await calling[Symbol.asyncDispose]();
      await serving[Symbol.asyncDispose]();
      await relay[Symbol.asyncDispose]();
    }
  });
});

// spec 13.4.2: a connection to a localhost name, connected by Bead to the loopback itself
test.describe('createAmqpBrokerAdapter, on the loopback', () => {
  test("reaches a localhost name on the loopback whatever the platform's resolver answers", async () => {
    const headers: Buffer[] = [];
    const listener = createServer((socket) => {
      socket.once('data', (data) => {
        headers.push(data.subarray(0, 8));
        socket.destroy();
      });
    });

    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');

    using resolver = replaceResolver();
    const adapter = createAmqpBrokerAdapter({
      connectTimeout: 2_000,
      id: ID,
      password: PASSWORD,
      url: `amqp://${PROBE}:${String((listener.address() as AddressInfo).port)}`,
    });

    try {
      // * its protocol header read where the name was connected, the link refused there
      expect(await settledOf(adapter.start())).toBeInstanceOf(GenericError);
      expect(resolver.asked).toEqual([]);
      // the SASL protocol header (AMQP 1.0 §5.3.1)
      expect(
        headers.map((header) => {
          return [...header];
        })
      ).toEqual([[0x41, 0x4d, 0x51, 0x50, 3, 1, 0, 0]]);
    } finally {
      listener.close();
    }
  });

  // spec 13.4; the WHATWG URL Standard, host parsing
  test('connects a host written 127.0.0.1. or 127.1 to the loopback, asking no resolver, and names it 127.0.0.1', async () => {
    // * over TLS, its broker's certificate naming 127.0.0.1 alone: the host it read is the one its
    // handshake checked
    await using secured = await createAmqpScript({
      tls: { ca: TLS_FIXTURE.cert, cert: PKI.addressedServer, key: PKI.addressedServerKey },
    });
    const { port } = new URL(secured.url);
    const tls = { ...CERTIFIED, authorities: PKI.root };
    using resolver = watchResolver();

    for (const written of ['127.0.0.1.', '127.1']) {
      const adapter = createAmqpBrokerAdapter({ id: ID, tls, url: `amqps://${written}:${port}` });

      await linkUp({ adapter, script: secured });
      expect([written, adapter.isSecure]).toEqual([written, true]);
      await adapter.stop();
    }

    expect(resolver.asked).toEqual([]);
  });

  // spec 13.4, 15.33, 15.39; RFC 6066 §3; AMQP 1.0 security §5.3.3.2
  test('links over AMQP 1.0 naming its broker without its final dot, in its TLS server name and its SASL hostname', async () => {
    // * a peer that offers PLAIN and EXTERNAL, notes each SASL init, and fails it, which ends the
    // connection: no broker behind it
    const inits: { hostname: string | undefined; mechanism: string }[] = [];
    const container: Container = rhea.create_container({ id: 'sasl' });
    const mechanisms = container.sasl_server_mechanisms as unknown as Record<string, unknown>;

    for (const mechanism of ['PLAIN', 'EXTERNAL']) {
      mechanisms[mechanism] = () => {
        const noted = { outcome: undefined as boolean | undefined };

        return Object.assign(noted, {
          start: (_response: unknown, hostname: string | undefined) => {
            inits.push({ hostname, mechanism });
            noted.outcome = false;
          },
        });
      };
    }

    container.on('error', () => {
      // a SASL failed is the test's outcome
    });
    container.on('disconnected', () => {
      // and so is the connection it ended
    });

    const listener = container.listen({ host: '127.0.0.1', port: 0 });

    await once(listener, 'listening');

    try {
      const port = (listener.address() as AddressInfo).port;
      // * `localhost.` is off the loopback, so a resolver is asked, which answers the loopback
      using resolver = replaceResolver('127.0.0.1');
      const tls = {
        authorities: PKI.root,
        certificate: PKI.clientChain,
        key: PKI.clientKey,
      };

      // * under TLS, the leaf naming `localhost` alone, which the handshake checked: EXTERNAL
      {
        await using front = await createTlsFront(port, {
          requiresCertificate: true,
          serves: 'named',
        });
        const adapter = createAmqpBrokerAdapter({
          connectTimeout: 2_000,
          id: ID,
          tls,
          url: `amqps://localhost.:${String(front.port)}`,
        });

        expect(await settledOf(adapter.start())).toBeInstanceOf(GenericError);
        await adapter.stop();
        expect([resolver.asked, front.serverNames, inits.splice(0)]).toEqual([
          ['localhost.'],
          ['localhost'],
          [{ hostname: 'localhost', mechanism: 'EXTERNAL' }],
        ]);
      }

      // * a name the leaf does not hold refused on it, no SASL reaching the peer
      {
        await using front = await createTlsFront(port, {
          requiresCertificate: true,
          serves: 'named',
        });
        const adapter = createAmqpBrokerAdapter({
          connectTimeout: 2_000,
          id: ID,
          tls,
          url: `amqps://other.localhost.:${String(front.port)}`,
        });
        const refused = await settledOf(adapter.start());

        await front.ended(1);
        await adapter.stop();
        expect([
          refused instanceof GenericError,
          // * rhea carries the words of Node's refusal, not its error
          String(refused).includes("does not match certificate's altnames"),
          front.serverNames,
          front.piped,
          inits,
        ]).toEqual([true, true, ['other.localhost'], 0, []]);
      }

      // * in the clear, PLAIN over a leg its application says is secured elsewhere
      {
        const adapter = createAmqpBrokerAdapter({
          connectTimeout: 2_000,
          id: ID,
          password: PASSWORD,
          securedElsewhere: true,
          url: `amqp://localhost.:${String(port)}`,
        });

        expect(await settledOf(adapter.start())).toBeInstanceOf(GenericError);
        await adapter.stop();
        expect(inits).toEqual([{ hostname: 'localhost', mechanism: 'PLAIN' }]);
      }
    } finally {
      listener.close();
    }
  });

  // spec 13.4; RFC 3696 §2
  test('refuses a host the URL Standard fails on, foo.123 or x%20.localhost, before any socket opens', () => {
    using resolver = watchResolver();

    for (const host of ['foo.123', 'x%20.localhost']) {
      for (const scheme of ['amqp', 'amqps']) {
        expect(() => {
          return createAmqpBrokerAdapter({
            id: ID,
            password: PASSWORD,
            url: `${scheme}://${host}:5672`,
          });
        }).toThrow(
          new ProgrammerError(
            'an AMQP 1.0 broker is reached by a URL of amqp or amqps naming its host'
          )
        );
      }
    }

    expect(resolver.asked).toEqual([]);
  });

  test("says nothing of the loopback once a localhost name's connect opened a socket", async () => {
    // * a port nothing listens on, its connect refused at both addresses, then a socket that opened
    // and closed unanswered
    await using closed = await closedPort();
    await using dropping = await startDropping();
    using resolver = replaceResolver();
    const messages: string[] = [];

    for (const port of [closed.port, dropping.port]) {
      const adapter = createAmqpBrokerAdapter({
        connectTimeout: 2_000,
        id: ID,
        password: PASSWORD,
        url: `amqp://${PROBE}:${String(port)}`,
      });
      const failure = await settledOf(adapter.start());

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
});
