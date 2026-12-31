// dependencies

import { expect, test } from '@playwright/test';
import type { Packet } from 'mqtt-packet';
import { createClient } from '../../client';
import { createServer } from '../../server';
import { CredentialScheme } from '../../envelope/constants';
import { PAYLOAD_CODECS } from '../../envelope/payloads';
import { hexadecimalOf } from '../../router/__tests__/expected-envelope';
import {
  encodeParcel,
  type IParcel,
  KIND_NAMES,
  ParcelFlag,
  ParcelKind,
  readParcel,
  writeParcel,
} from '../parcel';
import {
  BROKER_DELIVERIES,
  BROKER_PUBLISHED,
  createBrokerParticipant,
} from '../broker-participant';
import { BrokerDeniedError } from '../broker-denied-error';
import { ACCEPT_TIMEOUT } from '../broker-transport-server';
import { CancelError, ConnectError, GenericError, ProgrammerError } from '../../transport/errors';
import {
  createMemoryBroker,
  type IMemoryBroker,
  type IMemoryBrokerAdapter,
  MEMORY_BROKER_FAULTS,
} from '../memory-broker';
import { createMqttBrokerAdapter } from '../../mqtt/mqtt-broker-adapter';
import { participantHexOf } from '../../debug/participant';
import { noop } from '../../runtime/noop';
import type {
  BrokerPublished,
  BrokerTopic,
  IBrokerAdapter,
  IBrokerMessage,
} from '../../transport/types';
import { createTestClock, delaysOn, trapUncaught } from '../../transport/__tests__/fixtures';
import { createMqttScript, type IScriptedLink } from '../../mqtt/__tests__/script';
import {
  askedOf,
  createNameControl,
  type INameControl,
  passAll,
  REFUSED,
  untilHolds,
} from './name-control';

// interfaces

/** A peer of the test's own: an adapter, and the parcels it read, in their order. */
interface IPeer {
  readonly adapter: IMemoryBrokerAdapter;
  readonly heard: { parcel: IParcel | undefined; topic: string }[];
}

// constants

const NAME: BrokerTopic = ['bead', 's', 'interop'];
const INCARNATION = Uint8Array.from({ length: 16 }, (_, index) => {
  return 0xc0 + index;
});
const HALF = Uint8Array.of(0xa1, 0, 0, 0, 0, 0, 0, 1);

// helpers

/** Lets every turn the broker queued run, and the event loop past them. */
const settled = (): Promise<void> => {
  return new Promise(setImmediate);
};

/**
 * Three seconds of real time, in which what must not happen would: past the two seconds of spec
 * 15.12, Node's one-second check and a server's heartbeat.
 */
const silence = (): Promise<void> => {
  return new Promise((resolve) => {
    setTimeout(resolve, 3_000);
  });
};

/** Waits, a millisecond at a time, until `condition` holds; past two seconds, fails naming `what`. */
const until = async (condition: () => boolean, what: string): Promise<void> => {
  for (let count = 0; count < 2_000 && !condition(); count += 1) {
    await new Promise((resolve) => {
      setTimeout(resolve, 1);
    });
  }

  expect(condition(), what).toBe(true);
};

/** The starts of its link `log` holds, its first among them. */
const startsIn = (log: string[]): number => {
  return log.filter((entry) => {
    return entry.startsWith('start');
  }).length;
};

/** What `participant` reports, each kept whole, its `cause` among it. */
const hearing = (heard: {
  on(event: 'error', listener: (error: Error) => void): unknown;
}): Error[] => {
  const reported: Error[] = [];

  heard.on('error', (error) => {
    reported.push(error);
  });

  return reported;
};

const wordsOf = (reported: Error[]): string[] => {
  return reported.map(({ message }) => {
    return message;
  });
};

/** A peer over `broker`, its inbox subscribed, and the name too when `isServing`. */
const peerOf = async (
  broker: IMemoryBroker,
  { id, isServing = false }: { id: string; isServing?: boolean }
): Promise<IPeer> => {
  const adapter = broker.adapter({ id });
  const heard: IPeer['heard'] = [];

  adapter.on('message', ({ payload, settle, topic }) => {
    const read = readParcel(payload);

    heard.push({ parcel: 'parcel' in read ? read.parcel : undefined, topic: topic.join('/') });
    settle();
  });
  await adapter.start();
  await adapter.subscribe(['bead', 'i', id]);

  if (isServing) {
    await adapter.subscribe(NAME);
  }

  return { adapter, heard };
};

/** An adapter that logs what its participant asks of it, in its order, as `adapter` does it. */
const loggedOf = (adapter: IBrokerAdapter, log: string[]): IBrokerAdapter => {
  const logged = Object.create(adapter) as IBrokerAdapter;

  return Object.assign(logged, {
    publish: (publication: Parameters<IBrokerAdapter['publish']>[0]) => {
      log.push(`publish ${publication.topic.join('/')}`);

      return adapter.publish(publication);
    },
    start: (options?: Parameters<IBrokerAdapter['start']>[0]) => {
      log.push(
        options?.will === undefined ? 'start' : `start, its will to ${options.will.topic.join('/')}`
      );

      return adapter.start(options);
    },
    subscribe: (topic: BrokerTopic, options?: Parameters<IBrokerAdapter['subscribe']>[1]) => {
      log.push(`subscribe ${topic.join('/')}`);

      return adapter.subscribe(topic, options);
    },
  });
};

/**
 * An adapter whose every start, while `holding.isHolding`, waits for the test to release it, its
 * signal unheard, as a CONNACK that comes after its participant's stop went.
 */
const heldOf = (adapter: IBrokerAdapter) => {
  const releases: (() => void)[] = [];
  const holding = { isHolding: true };
  const held = Object.assign(Object.create(adapter) as IBrokerAdapter, {
    start: (options?: Parameters<IBrokerAdapter['start']>[0]) => {
      if (!holding.isHolding) {
        return adapter.start(options);
      }

      return new Promise<void>((resolve, reject) => {
        releases.push(() => {
          adapter.start(options).then(resolve, reject);
        });
      });
    },
  });

  return { held, holding, releases };
};

/**
 * An adapter whose CLOSE of the opener `holding.opener` names, when it names one, is held, never
 * handed on, until the test settles it, refused by an error or answered as given; every other
 * publication as `adapter` does it.
 */
const holdingCloseOf = (adapter: IBrokerAdapter) => {
  const closes: ((outcome: BrokerPublished | Error) => void)[] = [];
  const holding: { opener: Uint8Array | undefined } = { opener: undefined };
  const held = Object.assign(Object.create(adapter) as IBrokerAdapter, {
    publish: (publication: Parameters<IBrokerAdapter['publish']>[0]) => {
      const read = readParcel(publication.payload);
      const { opener } = holding;

      if (
        opener === undefined ||
        !('parcel' in read) ||
        read.parcel.kind !== ParcelKind.CLOSE ||
        hexadecimalOf(read.parcel.opener) !== hexadecimalOf(opener)
      ) {
        return adapter.publish(publication);
      }

      // * a CLOSE its broker has not answered yet: held until the test settles it
      return new Promise<BrokerPublished>((resolve, reject) => {
        closes.push((outcome) => {
          if (outcome instanceof Error) {
            reject(outcome);
          } else {
            resolve(outcome);
          }
        });
      });
    },
  });

  return { closes, held, holding };
};

/**
 * An adapter that holds each parcel of the kinds `kinds` names, never handed on, until the test
 * settles it, writing down its kind in `held`, refuses at once each of the kinds `refuses` names, as
 * a PUBACK of 0x87 would, writing it down in `refused`, answers at once each of the kinds `unheard`
 * names as taken by no subscriber, and calls `atPing` as a PING goes; every other publication as
 * `adapter` does it. Each list is read at each publication.
 */
const holdingKindsOf = (
  adapter: IBrokerAdapter,
  {
    atPing,
    kinds,
    refuses = [],
    unheard = [],
  }: {
    atPing?: (() => void) | undefined;
    kinds: number[];
    refuses?: number[];
    unheard?: number[];
  }
) => {
  const held: number[] = [];
  const refused: IParcel[] = [];
  const settles: ((outcome: BrokerPublished | Error) => void)[] = [];
  const holding = Object.assign(Object.create(adapter) as IBrokerAdapter, {
    publish: (publication: Parameters<IBrokerAdapter['publish']>[0]) => {
      const read = readParcel(publication.payload);
      const kind = 'parcel' in read ? read.parcel.kind : undefined;

      if (kind === ParcelKind.PING) {
        atPing?.();
      }

      if ('parcel' in read && kind !== undefined && refuses.includes(kind)) {
        refused.push(read.parcel);

        return Promise.reject(new GenericError('a PUBACK of 0x87, Not authorized'));
      }

      if (kind !== undefined && unheard.includes(kind)) {
        return Promise.resolve(BROKER_PUBLISHED.NO_SUBSCRIBER);
      }

      if (kind === undefined || !kinds.includes(kind)) {
        return adapter.publish(publication);
      }

      // * a parcel of a kind it holds, its broker's word on it held until the test settles it
      held.push(kind);

      return new Promise<BrokerPublished>((resolve, reject) => {
        settles.push((outcome) => {
          if (outcome instanceof Error) {
            reject(outcome);
          } else {
            resolve(outcome);
          }
        });
      });
    },
  });

  return { held, holding, refused, settles };
};

/**
 * An adapter that writes `handed <name>` into `log` for each name its participant hands it, in
 * their order; that holds each name's answer in `answers`, by name, while `holding.isHolding`, until the
 * test gives it; that admits `holding.capacity` names of a link and refuses each further one as it
 * is handed, as an AMQP 1.0 broker's `channel-max` makes its adapter do (spec 15.34), its inbox not
 * counted; and that holds its inbox's answer in `inbox.grants` while `inbox.isHolding`.
 */
const handingOf = (adapter: IBrokerAdapter, log: string[]) => {
  const answers = new Map<string, () => void>();
  const holding = { capacity: Infinity, isHolding: false };
  const inbox = { grants: [] as (() => void)[], isHolding: false };
  // the names its link admitted, counted anew at each start
  let admitted = 0;
  const handing = Object.assign(Object.create(adapter) as IBrokerAdapter, {
    start: (options?: Parameters<IBrokerAdapter['start']>[0]) => {
      admitted = 0;

      return adapter.start(options);
    },
    subscribe: (topic: BrokerTopic, options?: Parameters<IBrokerAdapter['subscribe']>[1]) => {
      if (topic[1] === 'i' && inbox.isHolding) {
        return new Promise<void>((resolve, reject) => {
          inbox.grants.push(() => {
            adapter.subscribe(topic, options).then(resolve, reject);
          });
        });
      }

      if (topic[1] !== 's') {
        return adapter.subscribe(topic, options);
      }

      const name = topic[2] ?? '';

      log.push(`handed ${name}`);

      if (admitted >= holding.capacity) {
        return Promise.reject(
          new GenericError(
            `its broker refused the subscription to bead/s/${name}: no channel left under its channel-max`
          )
        );
      }

      admitted += 1;

      const subscribing = adapter.subscribe(topic, options);

      if (!holding.isHolding) {
        return subscribing;
      }

      subscribing.catch(noop);

      return new Promise<void>((resolve, reject) => {
        answers.set(name, () => {
          answers.delete(name);
          subscribing.then(resolve, reject);
        });
      });
    },
  });

  return { answers, handing, holding, inbox };
};

/** What a peer's publication to the inbox of `id` meets over `broker`: a subscriber, or none. */
const inboxOf = async (broker: IMemoryBroker, id: string) => {
  const peer = broker.adapter({ id: `${id}-peer` });

  await peer.start();

  const published = await peer.publish({ payload: Uint8Array.of(1), topic: ['bead', 'i', id] });

  await peer.stop();

  return published;
};

/** Each `report` `participant` tells its trace: its words, and the connection it names. */
const tracedOf = (participant: ReturnType<typeof createBrokerParticipant>) => {
  const traced: { connection: number | undefined; report: string | undefined }[] = [];

  participant.on('debug', (event) => {
    if (event.event === 'report') {
      traced.push({ connection: event.connection, report: event.report });
    }
  });

  return traced;
};

/** The states of the link `participant` tells its trace, in their order. */
const linkStatesOf = (participant: ReturnType<typeof createBrokerParticipant>): string[] => {
  const states: string[] = [];

  participant.on('debug', (event) => {
    if (event.event === 'link') {
      states.push(String(event.state));
    }
  });

  return states;
};

/** The ACCEPT a peer answers an OPEN with, its own half `acceptor`, its bound 65,536 unless told. */
const acceptOf = (
  open: IParcel,
  { acceptor, bound = 65_536, id }: { acceptor: Uint8Array; bound?: number; id: string }
) => {
  return writeParcel({
    acceptor,
    bound,
    flags: ParcelFlag.SECURE,
    id,
    incarnation: INCARNATION,
    kind: ParcelKind.ACCEPT,
    opener: open.opener,
    sequence: 1,
  });
};

/**
 * A participant `ada` of `options` whose `count` client transports each hold a connection to a
 * peer of the test's own, `acceptor`: what each heard, how each closed, and the parcels the peer
 * sends on each, numbered from 2, behind its ACCEPT.
 */
const heldConnections = async (
  options: Omit<Parameters<typeof createBrokerParticipant>[0], 'adapter'>,
  { count, maximumUnsentBytes }: { count: number; maximumUnsentBytes?: number }
) => {
  const broker = createMemoryBroker();
  const peer = await peerOf(broker, { id: 'acceptor', isServing: true });
  const participant = createBrokerParticipant({
    adapter: broker.adapter({ id: 'ada' }),
    ...options,
  });
  const reported: string[] = [];
  const connections: {
    client: ReturnType<typeof participant.client>;
    closes: boolean[];
    told: number[][];
    send: (fields: Omit<IParcel, 'acceptor' | 'layout' | 'opener' | 'sequence'>) => Promise<void>;
  }[] = [];

  for (let index = 0; index < count; index += 1) {
    const client = participant.client({ maximumUnsentBytes });
    const acceptor = Uint8Array.of(0xa1, 0, 0, 0, 0, 0, 1, index + 1);
    const told: number[][] = [];
    const closes: boolean[] = [];
    const connecting = client.connect({ server: 'interop' });

    client.on('message', ({ data }) => {
      told.push([...(data as Uint8Array)]);
    });
    client.on('close', (wasClean) => {
      closes.push(wasClean);
    });
    client.on('error', ({ message }) => {
      reported.push(message);
    });
    await settled();

    const opener = peer.heard.findLast(({ topic }) => {
      return topic === NAME.join('/');
    })?.parcel?.opener;

    if (opener === undefined) {
      throw new Error('no OPEN came');
    }

    await peer.adapter.publish({
      payload: acceptOf({ opener } as IParcel, { acceptor, id: 'acceptor' }),
      topic: ['bead', 'i', 'ada'],
    });
    await connecting;
    await settled();

    let sequence = 1;

    connections.push({
      client,
      closes,
      send: (fields) => {
        const isReset = fields.kind === ParcelKind.RESET;

        sequence += isReset ? 0 : 1;

        return peer.adapter
          .publish({
            payload: writeParcel({
              ...fields,
              acceptor,
              opener,
              sequence: isReset ? 0 : sequence,
            }),
            topic: ['bead', 'i', 'ada'],
          })
          .then(() => {
            return undefined;
          });
      },
      told,
    });
  }

  return { connections, participant, peer, reported };
};

/**
 * An adapter whose every stop waits for the test to release it, as a broker slow to take a
 * DISCONNECT: its participant's stop under way meanwhile.
 */
const stopsHeldOf = (adapter: IBrokerAdapter) => {
  const releases: (() => void)[] = [];
  const held = Object.assign(Object.create(adapter) as IBrokerAdapter, {
    stop: () => {
      return new Promise<void>((resolve, reject) => {
        releases.push(() => {
          adapter.stop().then(resolve, reject);
        });
      });
    },
  });

  return { held, releases };
};

/**
 * An adapter that logs what its participant asks of it, in its order, but its peers' departures,
 * which each connection's end lets go: each unsubscription of a name held while
 * `holding.isHoldingUnsubscribes` says so, its broker holding the name until the test settles it,
 * or refused; each subscription of a name answered once the test grants it, its broker holding it
 * from its call, while `holding.isHoldingSubscribes` says so; and each stop held while
 * `holding.isHoldingStops` says so.
 */
const lettingOf = (adapter: IBrokerAdapter) => {
  const log: string[] = [];
  const holding = {
    isHoldingStops: false,
    isHoldingSubscribes: false,
    isHoldingUnsubscribes: true,
  };
  const unsubscribes: { refuse: (error: Error) => void; settle: () => void }[] = [];
  const grants: (() => void)[] = [];
  const stops: (() => void)[] = [];
  const noted = (what: string): void => {
    if (!what.includes('bead/d/')) {
      log.push(what);
    }
  };
  const held = Object.assign(Object.create(adapter) as IBrokerAdapter, {
    publish: (publication: Parameters<IBrokerAdapter['publish']>[0]) => {
      noted(`publish ${publication.topic.join('/')}`);

      return adapter.publish(publication);
    },
    stop: () => {
      noted('stop');

      if (!holding.isHoldingStops) {
        return adapter.stop();
      }

      return new Promise<void>((resolve, reject) => {
        stops.push(() => {
          adapter.stop().then(resolve, reject);
        });
      });
    },
    subscribe: (topic: BrokerTopic, options?: Parameters<IBrokerAdapter['subscribe']>[1]) => {
      noted(`subscribe ${topic.join('/')}`);

      const subscribing = adapter.subscribe(topic, options);

      if (topic[1] !== 's' || !holding.isHoldingSubscribes) {
        return subscribing;
      }

      return new Promise<void>((resolve, reject) => {
        grants.push(() => {
          subscribing.then(resolve, reject);
        });
      });
    },
    unsubscribe: (topic: BrokerTopic) => {
      noted(`unsubscribe ${topic.join('/')}`);

      if (topic[1] !== 's' || !holding.isHoldingUnsubscribes) {
        return adapter.unsubscribe(topic);
      }

      return new Promise<void>((resolve, reject) => {
        unsubscribes.push({
          refuse: reject,
          settle: () => {
            adapter.unsubscribe(topic).then(resolve, reject);
          },
        });
      });
    },
  });

  return { grants, held, holding, log, stops, unsubscribes };
};

/**
 * A participant `server` over `letting`, serving `interop`, started, and a client of a participant
 * `client`'s connected to it: what the server's transport tells, and how the client closed.
 */
const lettingServerOf = async (broker: IMemoryBroker, letting: ReturnType<typeof lettingOf>) => {
  const participant = createBrokerParticipant({ adapter: letting.held });
  const server = participant.server({ names: ['interop'] });
  const clients = createBrokerParticipant({ adapter: broker.adapter({ id: 'client' }) });
  const client = clients.client();
  const told = {
    closes: [] as boolean[],
    messages: 0,
    opened: 0,
    refusals: [] as [string | undefined, number, string][],
  };

  server.on('connection', () => {
    told.opened += 1;
  });
  server.on('message', () => {
    told.messages += 1;
  });
  server.on('refusal', ({ address, reason, status }) => {
    told.refusals.push([address, status, reason]);
  });
  client.on('close', (wasClean) => {
    told.closes.push(wasClean);
  });
  await server.start();
  await client.connect({ server: 'interop' });
  await until(() => {
    return told.opened === 1;
  }, 'its server told it open');

  return { clients, participant, server, told };
};

/** The `names` events `participant` tells its trace, each its name and whether held. */
const namesOf = (participant: ReturnType<typeof createBrokerParticipant>): string[] => {
  const told: string[] = [];

  participant.on('debug', (event) => {
    if (event.event === 'names') {
      told.push(`${String(event.name)} ${event.isHeld === true ? 'held' : 'let go'}`);
    }
  });

  return told;
};

/** Stops `participant`, whose adapter `holding` holds each stop, once that stop is held. */
const stoppedOf = async (
  participant: ReturnType<typeof createBrokerParticipant>,
  holding: ReturnType<typeof stopsHeldOf>
): Promise<void> => {
  const stopping = participant.stop();

  await until(() => {
    return holding.releases.length === 1;
  }, "its adapter's stop held");
  holding.releases.shift()?.();
  await stopping;
};

/** An adapter that logs each listener its participant hooks or lets go, and its stops, into `log`. */
const listenedOf = (adapter: IBrokerAdapter, log: string[]): IBrokerAdapter => {
  const listened = Object.create(adapter) as IBrokerAdapter;
  const each = (verb: 'off' | 'on') => {
    return (event: 'down' | 'message', listener: never): unknown => {
      log.push(`${verb} ${event}`);

      return adapter[verb](event as 'message', listener);
    };
  };

  return Object.assign(listened, {
    off: each('off'),
    on: each('on'),
    stop: () => {
      log.push('stop');

      return adapter.stop();
    },
  });
};

/**
 * A participant `srv` over the MQTT 5 adapter, linked to a scripted broker of a Receive Maximum of
 * 1, whose server transport holds `count` connections, each of a peer `c1`, `c2`… the script plays:
 * what the broker read, in its order, from each SUBSCRIBE to its DISCONNECT, and each parcel it read;
 * each PUBLISH answered while `acknowledging` says so; each SUBSCRIBE granted at once, but one of a
 * topic `subscribing.refuses` names, refused once with 0x80, and one of a topic `subscribing.holds`
 * names, whose SUBACK waits in `subacks` for the test; each UNSUBSCRIBE at once; and its next link
 * once its participant starts again, each link in `links`.
 */
const scriptedServerOf = async ({
  connectTimeout,
  count,
}: {
  connectTimeout: number;
  count: number;
}) => {
  const script = await createMqttScript();
  const adapter = createMqttBrokerAdapter({
    connectTimeout,
    id: 'srv',
    password: 'secret',
    url: script.url,
  });
  const participant = createBrokerParticipant({ adapter, devtools: false, heartbeat: Infinity });
  const server = participant.server({ names: ['interop'] });
  const seen: string[] = [];
  // * each PUBLISH answered while it acknowledges, or while it has answers left; held otherwise
  const acknowledging = { answers: 0, isAcknowledging: true };
  const held: { link: IScriptedLink; messageId: number }[] = [];
  const accepts = new Map<string, Uint8Array>();
  const read: { parcel: IParcel | undefined; topic: string }[] = [];
  const subscribing = { holds: [] as string[], refuses: [] as string[] };
  const subacks: (() => void)[] = [];
  const links: IScriptedLink[] = [];
  let opened = 0;

  server.on('connection', () => {
    opened += 1;
  });

  const pump = async (link: IScriptedLink): Promise<void> => {
    while (!link.isClosed) {
      let packet: Packet;

      try {
        packet = await link.next(undefined, { within: 100 });
      } catch {
        continue;
      }

      if (packet.cmd === 'subscribe') {
        const topic = packet.subscriptions[0]?.topic ?? '';
        const refused = subscribing.refuses.indexOf(topic);
        const answer = (code: number): void => {
          link.send({
            cmd: 'suback',
            granted: [code],
            messageId: packet.messageId ?? 0,
            properties: {},
          });
        };

        seen.push(`SUBSCRIBE ${topic}`);

        if (refused !== -1) {
          subscribing.refuses.splice(refused, 1);
          answer(0x80);
        } else if (subscribing.holds.includes(topic)) {
          subacks.push(() => {
            answer(1);
          });
        } else {
          answer(1);
        }
      } else if (packet.cmd === 'publish') {
        const payload = readParcel(new Uint8Array(packet.payload as Buffer));
        const parcel = 'parcel' in payload ? payload.parcel : undefined;
        const code = parcel?.code === undefined ? '' : ` ${String(parcel.code)}`;

        read.push({ parcel, topic: packet.topic });
        seen.push(
          `PUBLISH ${packet.topic} ${parcel === undefined ? 'none' : (KIND_NAMES[parcel.kind] ?? '')}${code}`
        );

        if (parcel?.kind === ParcelKind.ACCEPT) {
          accepts.set(packet.topic, parcel.acceptor);
        }

        if (acknowledging.isAcknowledging || acknowledging.answers > 0) {
          acknowledging.answers = Math.max(0, acknowledging.answers - 1);
          link.send({ cmd: 'puback', messageId: packet.messageId ?? 0, reasonCode: 0 });
        } else {
          held.push({ link, messageId: packet.messageId ?? 0 });
        }
      } else if (packet.cmd === 'unsubscribe') {
        // * each let go at once: a stop awaits its UNSUBACK before its adapter's stop; its peers'
        // departures, which each connection's end lets go, left out
        const filters = packet.unsubscriptions.filter((filter) => {
          return !filter.startsWith('bead/d/');
        });

        if (filters.length > 0) {
          seen.push(`UNSUBSCRIBE ${filters.join(' ')}`);
        }

        link.send({
          cmd: 'unsuback',
          granted: packet.unsubscriptions.map(() => {
            return 0;
          }),
          messageId: packet.messageId ?? 0,
          properties: {},
        });
      } else if (packet.cmd === 'disconnect') {
        seen.push(`DISCONNECT 0x${(packet.reasonCode ?? 0).toString(16).padStart(2, '0')}`);
      }
    }
  };
  // its next link, once `starting` asks it: a CONNACK of a Receive Maximum of 1
  const linked = async (starting: Promise<unknown>): Promise<IScriptedLink> => {
    const link = await script.link();

    links.push(link);
    link.send({
      cmd: 'connack',
      properties: { receiveMaximum: 1 },
      reasonCode: 0,
      sessionPresent: false,
    });
    void pump(link);
    await starting;

    return link;
  };
  const first = await linked(server.start());
  let messageId = 100;

  // * each peer's OPEN to the name, then its third leg once its ACCEPT came
  for (let index = 1; index <= count; index += 1) {
    const id = `c${String(index)}`;
    const opener = Uint8Array.of(0, 0, 0, 0, 0, 0, 0, index);

    messageId += 1;
    first.send({
      cmd: 'publish',
      dup: false,
      messageId,
      payload: Buffer.from(
        writeParcel({
          acceptor: new Uint8Array(8),
          bound: 65_536,
          flags: 0,
          id,
          incarnation: INCARNATION,
          kind: ParcelKind.OPEN,
          opener,
          sequence: 1,
        })
      ),
      qos: 1,
      retain: false,
      topic: 'bead/s/interop',
    });
    await until(() => {
      return accepts.has(`bead/i/${id}`);
    }, `the ACCEPT of ${id}`);
    messageId += 1;
    first.send({
      cmd: 'publish',
      dup: false,
      messageId,
      payload: Buffer.from(
        writeParcel({
          acceptor: accepts.get(`bead/i/${id}`) ?? new Uint8Array(8),
          kind: ParcelKind.PING,
          opener,
          sequence: 2,
        })
      ),
      qos: 1,
      retain: false,
      topic: 'bead/i/srv',
    });
  }

  // * each open, its PONG answered: nothing waits on the quota
  await until(() => {
    return (
      opened === count &&
      seen.filter((line) => {
        return line.endsWith(' PONG');
      }).length === count
    );
  }, 'each connection open');
  await settled();

  return {
    accepts,
    acknowledging,
    links,
    participant,
    read,
    seen,
    subacks,
    subscribing,
    acknowledgeHeld: () => {
      for (const each of held.splice(0)) {
        each.link.send({ cmd: 'puback', messageId: each.messageId, reasonCode: 0 });
      }
    },
    relinked: async () => {
      await linked(participant.start());
    },
    [Symbol.asyncDispose]: async () => {
      await participant[Symbol.asyncDispose]();
      await script[Symbol.asyncDispose]();
    },
  };
};

/** An envelope of `length` bytes, each `byte`, in one DATA. */
const dataOf = (byte: number, length = 1) => {
  return { carried: new Uint8Array(length).fill(byte), kind: ParcelKind.DATA };
};

/**
 * A participant `server` over `control`'s seam, linking anew at once, its transport serving
 * `interop`, in a group where `maximumConnections` or `isGroup` says so, started: what it reports,
 * what its transport reports, and what it tells, in order, from its link's states to its names'.
 */
const controlledOf = async (
  control: INameControl,
  { isGroup = false, maximumConnections }: { isGroup?: boolean; maximumConnections?: number } = {}
) => {
  const broker = createMemoryBroker();
  const adapter = broker.adapter({ id: 'server' });
  const participant = createBrokerParticipant({
    adapter: control.wrap(adapter),
    heartbeat: Infinity,
    reconnect: { delay: 0 },
  });
  const server = participant.server(
    isGroup || maximumConnections !== undefined
      ? { isInGroup: true, maximumConnections, names: ['interop'] }
      : { names: ['interop'] }
  );
  const reported = hearing(participant);
  const served = {
    closed: 0,
    opened: 0,
    refusals: [] as number[],
    reported: [] as string[],
  };
  // * its link's states, its names, its reports and each CLOSE it sends, in their order
  const told: string[] = [];

  participant.on('debug', (event) => {
    if (event.event === 'link') {
      told.push(`link ${String(event.state)}`);
    } else if (event.event === 'names') {
      told.push(`${String(event.name)} ${event.isHeld === true ? 'held' : 'let go'}`);
    } else if (event.event === 'report') {
      told.push('report');
    } else if (event.kind === 'CLOSE' && event.direction === 'tx') {
      told.push('CLOSE');
    }
  });
  server.on('close', () => {
    served.closed += 1;
  });
  server.on('connection', () => {
    served.opened += 1;
  });
  server.on('error', ({ message }) => {
    served.reported.push(message);
  });
  server.on('refusal', ({ status }) => {
    served.refusals.push(status);
  });
  await server.start();

  return { adapter, broker, participant, reported, served, server, told };
};

/** What `controlled` holds: the names its participant lists and the count its transport gauges. */
const holdingOf = ({ participant, server }: Awaited<ReturnType<typeof controlledOf>>) => {
  return { gauge: server.gauges().counts['names'], names: [...participant.names] };
};

/** A client of a participant `id`'s over `broker`, connected to `interop`. */
const connectedOf = async (broker: IMemoryBroker, id: string) => {
  const participant = createBrokerParticipant({
    adapter: broker.adapter({ id }),
    heartbeat: Infinity,
  });
  const client = participant.client();

  await client.connect({ server: 'interop' });

  return { client, participant };
};

/** Publishes from `peer`, an adapter `id`'s, an OPEN of `opener`'s half to `interop`. */
const openFrom = (
  { adapter }: IPeer,
  { id, opener }: { id: string; opener: Uint8Array }
): Promise<BrokerPublished> => {
  return adapter.publish({
    payload: writeParcel({
      acceptor: new Uint8Array(8),
      bound: 65_536,
      flags: 0,
      id,
      incarnation: INCARNATION,
      kind: ParcelKind.OPEN,
      opener,
      sequence: 1,
    }),
    topic: NAME,
  });
};

/** Gives every answer `control` holds, so that nothing its participant asked is left waiting. */
const answerAll = (control: INameControl): void => {
  for (const held of [...control.subscribes, ...control.unsubscribes]) {
    held.answer();
  }
};

/** What a let-go past its adapter's bound fails with: its adapter's own words for it. */
const PAST_BOUND = new GenericError(
  'the broker of server answered the unsubscription of bead/s/interop within no 300 ms, its connectTimeout'
);

/** Lets every turn the broker queued run, ten times over: idle, nothing left under way to run. */
const idle = async (): Promise<void> => {
  for (let count = 0; count < 10; count += 1) {
    await settled();
  }
};

/** How `promise` settled, read as it stands: neither settled nor failed while it is under way. */
const outcomeOf = (promise: Promise<unknown>) => {
  const outcome: { error: Error | undefined; isSettled: boolean } = {
    error: undefined,
    isSettled: false,
  };

  promise.then(
    () => {
      outcome.isSettled = true;
    },
    (reason: unknown) => {
      outcome.isSettled = true;
      outcome.error = reason as Error;
    }
  );

  return outcome;
};

/**
 * A participant `server` over `control`'s seam, on a test clock its broker shares, linking anew at
 * once, its transport serving `names`, started: what it reports; what it tells, in order, from its
 * link's states and its names to each OPEN it takes, each ACCEPT and REFUSE it sends and each RESET
 * it takes; each link event whole; and what its adapter is asked beneath the seam, its inbox's
 * SUBSCRIBE held while `inbox.isHolding`.
 */
const linkingOf = async (
  control: INameControl,
  {
    maximumAttempts,
    maximumConnections,
    maximumConnectionsPerAddress,
    names = ['interop'],
  }: {
    maximumAttempts?: number;
    maximumConnections?: number;
    maximumConnectionsPerAddress?: number;
    names?: string[];
  } = {}
) => {
  const clock = createTestClock();
  const broker = createMemoryBroker({ clock });
  const adapter = broker.adapter({ id: 'server' });
  const seam = control.wrap(adapter);
  const calls: string[] = [];
  const inbox = { grants: [] as (() => void)[], isHolding: false };
  const starts = { isRefused: false };
  const logged = Object.assign(Object.create(seam) as IBrokerAdapter, {
    publish: (publication: Parameters<IBrokerAdapter['publish']>[0]) => {
      const read = readParcel(publication.payload);

      if ('parcel' in read && read.parcel.kind === ParcelKind.REFUSE) {
        calls.push('publish REFUSE');
      }

      return seam.publish(publication);
    },
    start: (startOptions?: Parameters<IBrokerAdapter['start']>[0]) => {
      return starts.isRefused
        ? Promise.reject(new GenericError('its broker is away'))
        : seam.start(startOptions);
    },
    stop: () => {
      calls.push('stop');

      return seam.stop();
    },
    subscribe: (topic: BrokerTopic, options?: Parameters<IBrokerAdapter['subscribe']>[1]) => {
      calls.push(`subscribe ${topic.join('/')}`);

      if (topic[1] !== 'i' || !inbox.isHolding) {
        return seam.subscribe(topic, options);
      }

      // * its inbox's SUBACK held until the test grants it, as one that came before its link's
      // loss was read
      return new Promise<void>((resolve, reject) => {
        inbox.grants.push(() => {
          if (adapter.isLinked) {
            seam.subscribe(topic, options).then(resolve, reject);
          } else {
            resolve();
          }
        });
      });
    },
    unsubscribe: (topic: BrokerTopic) => {
      calls.push(`unsubscribe ${topic.join('/')}`);

      return seam.unsubscribe(topic);
    },
  });
  const participant = createBrokerParticipant({
    adapter: logged,
    clock,
    heartbeat: Infinity,
    reconnect: maximumAttempts === undefined ? { delay: 0 } : { delay: 0, maximumAttempts },
  });
  const server = participant.server({
    maximumConnections,
    maximumConnectionsPerAddress,
    names,
  });
  const reported = hearing(participant);
  const told: string[] = [];
  const links: {
    ended: readonly number[] | undefined;
    incarnation: string | undefined;
    state: string;
  }[] = [];

  participant.on('debug', (event) => {
    const peer = event.topic?.[2] ?? '';

    if (event.event === 'link') {
      told.push(`link ${String(event.state)}`);
      links.push({
        ended: event.ended,
        incarnation: event.incarnation,
        state: String(event.state),
      });
    } else if (event.event === 'names') {
      told.push(`${String(event.name)} ${event.isHeld === true ? 'held' : 'let go'}`);
    } else if (event.event === 'report') {
      told.push('report');
    } else if (event.direction === 'rx' && event.kind === 'OPEN') {
      told.push(`rx OPEN ${String(event.id)} ${String(event.verdict)}`);
    } else if (event.direction === 'rx' && event.kind === 'RESET') {
      told.push('rx RESET');
    } else if (event.direction === 'tx' && event.kind === 'ACCEPT') {
      told.push(`tx ACCEPT ${peer}`);
    } else if (event.direction === 'tx' && event.kind === 'REFUSE') {
      told.push(`tx REFUSE ${peer} ${String(event.status)}`);
    }
  });
  await server.start();

  return {
    adapter,
    broker,
    calls,
    clock,
    inbox,
    links,
    participant,
    reported,
    server,
    starts,
    told,
  };
};

/** Lets pass the second `linking`'s participant waits behind a link lost before its up. */
const passed = async ({ clock }: Awaited<ReturnType<typeof linkingOf>>): Promise<void> => {
  await until(() => {
    return delaysOn(clock).includes(1_000);
  }, 'its wait behind a link lost before its up');
  await clock.tickAsync(1_000);
};

/** A participant `id`'s over `linking`'s broker and clock, with `count` client transports of it. */
const clientsOf = (
  { broker, clock }: Awaited<ReturnType<typeof linkingOf>>,
  { count = 1, id }: { count?: number; id: string }
) => {
  const participant = createBrokerParticipant({
    adapter: broker.adapter({ id }),
    clock,
    heartbeat: Infinity,
  });

  return {
    clients: Array.from({ length: count }, () => {
      return participant.client();
    }),
    participant,
  };
};

/** The open and half-open connections `server` gauges. */
const connectionsOf = ({ server }: Awaited<ReturnType<typeof linkingOf>>) => {
  const { counts } = server.gauges();

  return { connections: counts['connections'], halfOpen: counts['halfOpen'] };
};

/** What `told` holds from `from` on that begins with `prefix`. */
const toldOf = (told: string[], { from, prefix }: { from: number; prefix: string }): string[] => {
  return told.slice(from).filter((each) => {
    return each.startsWith(prefix);
  });
};

// definition

test.describe('broker participant', () => {
  test('subscribes its inbox before anything goes, takes its id from its adapter, and draws its incarnation and each half from a cryptographic source (spec 15.24)', async () => {
    const broker = createMemoryBroker();
    const log: string[] = [];
    const drawn: Uint8Array[] = [];
    const { crypto } = globalThis;
    const getRandomValues = crypto.getRandomValues.bind(crypto);

    Object.defineProperty(crypto, 'getRandomValues', {
      configurable: true,
      value: (array: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> => {
        const filled = getRandomValues(array);

        drawn.push(filled.slice());

        return filled;
      },
    });

    try {
      const peer = await peerOf(broker, { id: 'acceptor', isServing: true });
      const participant = createBrokerParticipant({
        adapter: loggedOf(broker.adapter({ id: 'ada' }), log),
      });
      const client = participant.client();

      expect(participant.id).toBe('ada');
      expect(participant.incarnation).toBeUndefined();

      const connecting = client.connect({ server: 'interop' });

      await settled();

      const open = peer.heard[0]?.parcel;

      expect(open?.kind).toBe(ParcelKind.OPEN);

      if (open !== undefined) {
        await peer.adapter.publish({
          payload: acceptOf(open, { acceptor: HALF, id: 'acceptor' }),
          topic: ['bead', 'i', 'ada'],
        });
      }

      await connecting;

      // * its link, its inbox, and then its first parcel: nothing goes before its inbox is held
      expect(log).toEqual([
        'start, its will to bead/d/ada',
        'subscribe bead/i/ada',
        'publish bead/s/interop',
        'subscribe bead/d/acceptor',
        'publish bead/i/acceptor',
      ]);

      // its incarnation and its half, each as its source drew them, the OPEN naming its id
      expect(participant.incarnation).toHaveLength(16);
      expect(
        drawn.map((bytes) => {
          return hexadecimalOf(bytes);
        })
      ).toEqual([
        hexadecimalOf(participant.incarnation ?? new Uint8Array()),
        hexadecimalOf(open?.opener ?? new Uint8Array()),
      ]);
      expect(open).toMatchObject({ id: 'ada', incarnation: participant.incarnation, sequence: 1 });

      await client.disconnect();
      await participant.stop();
    } finally {
      Reflect.deleteProperty(crypto, 'getRandomValues');
    }

    // an id that is no token is refused as it is built, whatever its broker takes
    expect(() => {
      return createBrokerParticipant({ adapter: broker.adapter({ id: 'a.b' }) });
    }).toThrow(ProgrammerError);
  });

  test('closes each connection as its link goes down, and connects anew as another incarnation, resetting its peers', async () => {
    const broker = createMemoryBroker();
    const peer = await peerOf(broker, { id: 'acceptor', isServing: true });
    // ! no will: what its peer hears is the RESET it sends once linked again
    const adapter = broker.adapter({
      capabilities: { groups: true, noSubscriber: true },
      id: 'ada',
    });
    const participant = createBrokerParticipant({ adapter, reconnect: { delay: 0 } });
    const client = participant.client();
    const closes: [boolean, boolean][] = [];

    client.on('close', (wasClean, wasQuick) => {
      closes.push([wasClean, wasQuick]);
    });

    const connecting = client.connect({ server: 'interop' });

    await settled();

    const open = peer.heard[0]?.parcel;

    if (open !== undefined) {
      await peer.adapter.publish({
        payload: acceptOf(open, { acceptor: HALF, id: 'acceptor' }),
        topic: ['bead', 'i', 'ada'],
      });
    }

    await connecting;
    await settled();

    const former = participant.incarnation;
    // a connect its link goes down under, its OPEN unanswered
    const pending = participant
      .client()
      .connect({ server: 'interop' })
      .catch((reason: unknown) => {
        return reason;
      });

    await settled();
    peer.heard.length = 0;
    adapter.lose();
    await settled();
    await settled();

    expect(await pending).toMatchObject({
      message: 'the link of ada went down as it connected',
      name: 'ConnectError',
    });

    // * its connection told closed, unclean and not quick, as a dropped socket's; its link connected
    // anew
    expect(closes).toEqual([[false, false]]);
    expect(client.isClosed()).toBe(true);
    expect(participant.isLinked).toBe(true);
    expect(participant.incarnation).toHaveLength(16);
    expect(hexadecimalOf(participant.incarnation ?? new Uint8Array())).not.toBe(
      hexadecimalOf(former ?? new Uint8Array())
    );

    // a RESET of the pair it held, once its inbox is held again
    expect(
      peer.heard.map(({ parcel, topic }) => {
        return [topic, parcel?.kind, parcel?.sequence];
      })
    ).toEqual([['bead/i/acceptor', ParcelKind.RESET, 0]]);
    expect(peer.heard[0]?.parcel).toMatchObject({ acceptor: HALF, opener: open?.opener });

    await participant.stop();

    // without a reconnection, a link lost stays down, and says so
    const lone = broker.adapter({ id: 'bob' });
    const alone = createBrokerParticipant({ adapter: lone, reconnects: false });
    const reported: string[] = [];

    alone.on('error', ({ message }) => {
      reported.push(message);
    });
    await alone.start();
    lone.lose();
    await settled();

    expect([alone.isLinked, reported]).toEqual([false, ['the link of bob went down']]);
  });

  test('a parcel that would pass maximumUnsentBytes loses its connection with a CLOSE of 4000 whose sequence is the next, reported naming the bound', async () => {
    const broker = createMemoryBroker();
    const peer = await peerOf(broker, { id: 'acceptor', isServing: true });
    const participant = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });
    const client = participant.client({ maximumUnsentBytes: 2_048 });
    const reported: string[] = [];

    client.on('error', ({ message }) => {
      reported.push(message);
    });

    const connecting = client.connect({ server: 'interop' });

    await settled();

    const open = peer.heard[0]?.parcel;

    if (open !== undefined) {
      await peer.adapter.publish({
        payload: acceptOf(open, { acceptor: HALF, bound: 1_024, id: 'acceptor' }),
        topic: ['bead', 'i', 'ada'],
      });
    }

    await connecting;
    await settled();

    // its third leg's PING, the second of its sequence
    expect(peer.heard.at(-1)?.parcel).toMatchObject({ kind: ParcelKind.PING, sequence: 2 });
    peer.heard.length = 0;

    // * an envelope in three parts of 1,024, 1,024 and 536 bytes, sent at once: each part held to
    // the bound, the third would pass it and goes not, and the CLOSE that loses the connection
    // takes its sequence, the next
    await client.send({ data: new Uint8Array(2_500) });
    await settled();

    expect(
      peer.heard.map(({ parcel }) => {
        return [parcel?.kind, parcel?.sequence, parcel?.code];
      })
    ).toEqual([
      [ParcelKind.DATA, 3, undefined],
      [ParcelKind.DATA, 4, undefined],
      [ParcelKind.CLOSE, 5, 4000],
    ]);
    expect(reported).toEqual([
      'the connection to acceptor is closed with 4000: what waits for its broker would pass maximumUnsentBytes, 2048 bytes',
    ]);

    await participant.stop();
  });

  // spec 15.12.17, 15.23.5
  test('holds what comes for a paused connection, in order, and loses it alone past maximumHeldEnvelopeBytes', async () => {
    const { connections, participant, peer, reported } = await heldConnections(
      { maximumHeldEnvelopeBytes: 100 },
      { count: 2 }
    );
    const [held, other] = connections;

    if (held === undefined || other === undefined) {
      throw new Error('two connections');
    }

    // * held while paused, in order, its link reading on for the other connection
    held.client.pause();
    await held.send(dataOf(1, 40));
    await held.send(dataOf(2, 40));
    await other.send(dataOf(9));
    await settled();

    expect([held.told, other.told]).toEqual([[], [[9]]]);

    held.client.resume();
    await settled();

    expect(
      held.told.map(([byte]) => {
        return byte;
      })
    ).toEqual([1, 2]);

    // * past what one connection may hold: that connection lost, a CLOSE of 4000, and no other
    held.client.pause();
    peer.heard.length = 0;
    await held.send(dataOf(3, 40));
    await held.send(dataOf(4, 40));
    await held.send(dataOf(5, 40));
    await settled();
    await other.send(dataOf(10));
    await settled();

    expect([held.closes, held.client.isOpen()]).toEqual([[false], false]);
    expect(
      peer.heard.map(({ parcel }) => {
        return [parcel?.kind, parcel?.code];
      })
    ).toEqual([[ParcelKind.CLOSE, 4000]]);
    expect(reported).toEqual([
      'the connection to acceptor is closed with 4000: what it holds for its router, paused, would pass maximumHeldEnvelopeBytes, 100 bytes',
    ]);
    expect([other.told, other.closes, other.client.isOpen()]).toEqual([[[9], [10]], [], true]);
    expect(() => {
      return createBrokerParticipant({
        adapter: createMemoryBroker().adapter({ id: 'bob' }),
        maximumHeldEnvelopeBytes: 0,
      });
    }).toThrow(new ProgrammerError('maximumHeldEnvelopeBytes is a whole number above 0, not 0'));

    await participant.stop();
  });

  test('writes 1 byte for a maximumHeldEnvelopeBytes of 1', async () => {
    const { connections, participant, reported } = await heldConnections(
      { maximumHeldEnvelopeBytes: 1 },
      { count: 1 }
    );
    const [held] = connections;

    if (held === undefined) {
      throw new Error('one connection');
    }

    held.client.pause();
    await held.send(dataOf(1, 2));
    await settled();

    expect([held.closes, reported]).toEqual([
      [false],
      [
        'the connection to acceptor is closed with 4000: what it holds for its router, paused, would pass maximumHeldEnvelopeBytes, 1 byte',
      ],
    ]);

    await participant.stop();
  });

  // spec 15.12.17, 15.23.5
  test('a resume with a hand already queued keeps the order of what is held', async () => {
    const { connections, participant } = await heldConnections({}, { count: 1 });
    const [held] = connections;

    if (held === undefined) {
      throw new Error('one connection');
    }

    held.client.pause();
    await held.send(dataOf(1));
    await settled();

    // * the next one's hand queued ahead of the resume's release: held behind what is held
    const sending = held.send(dataOf(2));

    held.client.resume();
    await sending;
    await settled();
    await held.send(dataOf(3));
    await settled();

    expect(
      held.told.map(([byte]) => {
        return byte;
      })
    ).toEqual([1, 2, 3]);

    await participant.stop();
  });

  // spec 15.12.17, 15.21
  test('a CLOSE behind held envelopes comes after them, and a RESET drops them', async () => {
    const { connections, participant, peer } = await heldConnections({}, { count: 2 });
    const [closing, reset] = connections;

    if (closing === undefined || reset === undefined) {
      throw new Error('two connections');
    }

    // * a CLOSE that comes while anything is held waits behind it
    closing.client.pause();
    await closing.send(dataOf(1));
    await closing.send({ code: 1000, kind: ParcelKind.CLOSE });
    await settled();

    expect([closing.told, closing.closes, closing.client.isOpen()]).toEqual([[], [], true]);

    // nothing comes after a CLOSE: a DATA behind it dropped, and nothing of this side's goes
    const heard = peer.heard.length;

    await closing.send(dataOf(9));
    await closing.client.send({ data: Uint8Array.of(0xa1, 0x16) });
    await settled();

    expect(peer.heard.length).toBe(heard);

    closing.client.resume();
    await settled();

    expect([closing.told, closing.closes, closing.client.isOpen()]).toEqual([[[1]], [true], false]);

    // * a RESET ends it at once, whatever its order, what is held lost with it
    reset.client.pause();
    await reset.send(dataOf(2));
    await reset.send({ kind: ParcelKind.RESET });
    await settled();

    expect([reset.closes, reset.client.isOpen()]).toEqual([[false], false]);

    reset.client.resume();
    await settled();

    expect(reset.told).toEqual([]);

    await participant.stop();
  });

  // spec 15.23.4, 15.23.5
  test('one connection held to its bound fails the parts of no other connection', async () => {
    const { connections, participant } = await heldConnections(
      { heldBytesBudget: 2_048 },
      { count: 2, maximumUnsentBytes: 65_536 }
    );
    const [held, other] = connections;

    if (held === undefined || other === undefined) {
      throw new Error('two connections');
    }

    // * past the budget of the parts, held whole: charged to none of it
    held.client.pause();

    for (const byte of [1, 2, 3]) {
      await held.send(dataOf(byte, 1_000));
    }

    await settled();

    // the other's envelope in two parts of 600 bytes, under the budget alone
    await other.send({ ...dataOf(7, 600), flags: ParcelFlag.MORE });
    await other.send(dataOf(8, 600));
    await settled();

    expect([
      other.told.map(({ length }) => {
        return length;
      }),
      other.closes,
    ]).toEqual([[1_200], []]);
    expect([held.told, held.closes, held.client.isOpen()]).toEqual([[], [], true]);

    held.client.resume();
    await settled();

    expect(
      held.told.map(([byte]) => {
        return byte;
      })
    ).toEqual([1, 2, 3]);

    await participant.stop();
  });

  test('closes each connection bound to the incarnation a GONE names, and none bound to another', async () => {
    const broker = createMemoryBroker();
    const participant = createBrokerParticipant({ adapter: broker.adapter({ id: 'server' }) });
    const transport = participant.server({ names: ['interop'] });
    const ada = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });
    const bob = createBrokerParticipant({ adapter: broker.adapter({ id: 'bob' }) });
    const tester = await peerOf(broker, { id: 'tester' });
    const closes: [boolean, string][] = [];

    transport.on('close', (wasClean, connectionHandle) => {
      closes.push([wasClean, connectionHandle]);
    });
    await transport.start();

    const adaClient = ada.client();
    const bobClient = bob.client();

    await adaClient.connect({ server: 'interop' });
    await bobClient.connect({ server: 'interop' });
    await settled();

    const goneOf = (incarnation: Uint8Array): Uint8Array => {
      return writeParcel({
        acceptor: new Uint8Array(8),
        id: 'ada',
        incarnation,
        kind: ParcelKind.GONE,
        opener: new Uint8Array(8),
        sequence: 0,
      });
    };

    expect(transport.gauges().counts['departures']).toBe(2);

    // a GONE of another incarnation of ada's closes none
    await tester.adapter.publish({ payload: goneOf(INCARNATION), topic: ['bead', 'd', 'ada'] });
    await settled();

    expect(closes).toEqual([]);

    // * one of its incarnation closes ada's connection, unclean, and bob's stays
    await tester.adapter.publish({
      payload: goneOf(ada.incarnation ?? new Uint8Array()),
      topic: ['bead', 'd', 'ada'],
    });
    await settled();

    expect(closes).toEqual([[false, 'type=BROKER;participant=ada;ordinal=1']]);
    expect(
      transport.clients.map(({ address }) => {
        return address;
      })
    ).toEqual(['bob']);
    expect(transport.gauges().counts['departures']).toBe(1);

    await bobClient.disconnect();
    await adaClient[Symbol.asyncDispose]();
    await Promise.all([participant.stop(), ada.stop(), bob.stop()]);
  });

  test('acknowledges a message once taken or dropped as a copy, never after its router is done with it', async () => {
    const broker = createMemoryBroker();
    const adapter = broker.adapter({ id: 'server' });
    const participant = createBrokerParticipant({ adapter });
    const transport = participant.server({ names: ['interop'] });
    const peer = await peerOf(broker, { id: 'peer' });
    const unsettledAtMessage: number[] = [];

    // * a router that never gets done with what it was handed
    transport.on('message', () => {
      unsettledAtMessage.push(adapter.unsettled);
    });
    await transport.start();
    await peer.adapter.publish({
      payload: writeParcel({
        acceptor: new Uint8Array(8),
        bound: 65_536,
        flags: ParcelFlag.SECURE,
        id: 'peer',
        incarnation: INCARNATION,
        kind: ParcelKind.OPEN,
        opener: HALF,
        sequence: 1,
      }),
      topic: NAME,
    });
    await settled();

    const acceptor = peer.heard[0]?.parcel?.acceptor ?? new Uint8Array(8);
    const pair = { acceptor, opener: HALF };

    await peer.adapter.publish({
      payload: writeParcel({ ...pair, kind: ParcelKind.PING, sequence: 2 }),
      topic: ['bead', 'i', 'server'],
    });

    const data = writeParcel({
      ...pair,
      carried: Uint8Array.of(0xa1, 0x16, 0x00, 0x02, 0, 0, 0, 1),
      kind: ParcelKind.DATA,
      sequence: 3,
    });

    // a message and its copy, handed in one turn
    broker.fault(MEMORY_BROKER_FAULTS.COPY);
    await peer.adapter.publish({ payload: data, topic: ['bead', 'i', 'server'] });
    await settled();

    // * handed on once, while its message was still unacknowledged; it and its copy acknowledged since
    expect(unsettledAtMessage).toEqual([1]);
    expect(adapter.unsettled).toBe(0);

    // a message that is no parcel, and a retained one, are acknowledged too
    await peer.adapter.publish({ payload: Uint8Array.of(0xb1), topic: ['bead', 'i', 'server'] });
    await peer.adapter.publishRetained({ payload: data, topic: ['bead', 'i', 'server'] });
    await settled();

    expect(adapter.unsettled).toBe(0);

    await participant.stop();
  });

  test('is refused as built when its application requires delivery at least once of an adapter that gives it at most once', () => {
    const broker = createMemoryBroker({ delivery: BROKER_DELIVERIES.AT_MOST_ONCE });

    expect(() => {
      return createBrokerParticipant({
        adapter: broker.adapter({ id: 'ada' }),
        requireDelivery: BROKER_DELIVERIES.AT_LEAST_ONCE,
      });
    }).toThrow(
      new ProgrammerError(
        'its application requires delivery at least once, and the adapter of ada gives it at most once'
      )
    );

    // what it does not require, it is built over
    expect(
      createBrokerParticipant({ adapter: broker.adapter({ id: 'bob' }) }).adapter.delivery
    ).toBe(BROKER_DELIVERIES.AT_MOST_ONCE);
    expect(
      createBrokerParticipant({
        adapter: createMemoryBroker().adapter({ id: 'carol' }),
        requireDelivery: BROKER_DELIVERIES.AT_LEAST_ONCE,
      }).adapter.delivery
    ).toBe(BROKER_DELIVERIES.AT_LEAST_ONCE);
  });

  test('is refused as built over an adapter whose inbox takes a parcel under 1,024 bytes', () => {
    const narrow = createMemoryBroker({ maximumMessageBytes: 1_023 }).adapter({ id: 'ada' });

    expect(() => {
      return createBrokerParticipant({ adapter: narrow });
    }).toThrow(
      new ProgrammerError(
        "a participant's inbox takes a parcel of 1,024 bytes at least, and the adapter of ada takes 1023"
      )
    );
    expect(
      createBrokerParticipant({
        adapter: createMemoryBroker({ maximumMessageBytes: 1_024 }).adapter({ id: 'ada' }),
      }).id
    ).toBe('ada');
  });

  test('is refused as built with a minimumBodyBytesPerSecond of 0, as an HTTP server is', () => {
    const adapter = createMemoryBroker().adapter({ id: 'ada' });

    expect(() => {
      return createBrokerParticipant({ adapter, minimumBodyBytesPerSecond: 0 });
    }).toThrow(new ProgrammerError('minimumBodyBytesPerSecond is a whole number above 0, not 0'));
    expect(createBrokerParticipant({ adapter, minimumBodyBytesPerSecond: 1 }).id).toBe('ada');
  });

  test('refuses a server transport a name another of its server transports serves', () => {
    const participant = createBrokerParticipant({
      adapter: createMemoryBroker().adapter({ id: 'server' }),
    });

    participant.server({ names: ['interop', 'echo'] });
    expect(() => {
      return participant.server({ names: ['other', 'echo'] });
    }).toThrow(
      new ProgrammerError(
        'the name echo is served already by a server transport of this participant'
      )
    );

    // the one refused holds none of its names
    expect(participant.server({ names: ['other'] })).toBeDefined();
  });

  test('refuses a server transport whose names give one name twice (spec 15.16)', () => {
    const participant = createBrokerParticipant({
      adapter: createMemoryBroker().adapter({ id: 'server' }),
    });

    expect(() => {
      return participant.server({ names: ['echo', 'other', 'echo'] });
    }).toThrow(new ProgrammerError('the name echo is given twice'));

    // * the one refused reserved nothing
    expect(participant.server({ names: ['echo'] })).toBeDefined();
  });

  test('a parcel that does not read closes its connection with 1002 at once, but a kind to come, which is taken in its order', async () => {
    const broker = createMemoryBroker();
    const peer = await peerOf(broker, { id: 'acceptor', isServing: true });
    const participant = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });
    const client = participant.client();
    const reported: string[] = [];

    client.on('error', ({ message }) => {
      reported.push(message);
    });

    const connecting = client.connect({ server: 'interop' });

    await settled();

    const opener = peer.heard[0]?.parcel?.opener ?? new Uint8Array(8);

    await peer.adapter.publish({
      payload: acceptOf({ opener } as IParcel, { acceptor: HALF, id: 'acceptor' }),
      topic: ['bead', 'i', 'ada'],
    });
    await connecting;
    await settled();
    peer.heard.length = 0;

    // * a kind to come below the next awaited is a copy, dropped in silence
    await peer.adapter.publish({
      payload: encodeParcel({ acceptor: HALF, kind: 0x0a, opener, sequence: 1 }),
      topic: ['bead', 'i', 'ada'],
    });
    await settled();
    expect([client.isOpen(), peer.heard, reported]).toEqual([true, [], []]);

    // any other that does not read closes at once, whatever its sequence, a copy's among them
    const kept = encodeParcel({ acceptor: HALF, kind: ParcelKind.PING, opener, sequence: 1 });

    kept[3] = 1;
    await peer.adapter.publish({ payload: kept, topic: ['bead', 'i', 'ada'] });
    await settled();

    expect(
      peer.heard.map(({ parcel }) => {
        return [parcel?.kind, parcel?.sequence, parcel?.code];
      })
    ).toEqual([[ParcelKind.CLOSE, 3, 1002]]);
    expect(reported).toEqual([
      'the connection to acceptor is closed with 1002: a parcel that does not read: a kept byte that is not 0',
    ]);

    await participant.stop();
  });

  test('refuses a send whose room fits no part and keeps the connection, on the client and the server alike', async () => {
    const broker = createMemoryBroker();
    // an adapter whose broker publishes 28 bytes at most to a peer's inbox: a prefix, and no more
    const narrowOf = (id: string): IBrokerAdapter => {
      return Object.assign(Object.create(broker.adapter({ id })) as IBrokerAdapter, {
        maximumPayloadBytes: () => {
          return 28;
        },
      });
    };
    const serving = createBrokerParticipant({ adapter: narrowOf('server') });
    const server = serving.server({ names: ['interop'] });
    const connecting = createBrokerParticipant({ adapter: narrowOf('ada') });
    const client = connecting.client();
    const refusal = 'a parcel of 28 bytes leaves no byte of an envelope beside its credential';

    await server.start();
    await client.connect({ server: 'interop' });
    await settled();

    const [{ connectionHandle } = { connectionHandle: undefined }] = server.clients;

    await expect(client.send({ data: new Uint8Array(1) })).rejects.toThrow(refusal);
    await expect(
      server.send(
        { data: new Uint8Array(1) },
        connectionHandle ?? 'type=BROKER;participant=ada;ordinal=1'
      )
    ).rejects.toThrow(refusal);
    await settled();

    expect([client.isOpen(), server.gauges().counts['connections']]).toEqual([true, 1]);

    await connecting.stop();
    await serving.stop();
  });

  test('holds a connection secure only while both its legs are', async () => {
    for (const insecure of ['ada', 'server']) {
      const broker = createMemoryBroker();
      const adapterOf = (id: string): IBrokerAdapter => {
        const adapter = broker.adapter({ id });

        return id === insecure
          ? Object.assign(Object.create(adapter) as IBrokerAdapter, { isSecure: false })
          : adapter;
      };
      const serving = createBrokerParticipant({ adapter: adapterOf('server') });
      // its application saying its own leg secure changes nothing of its peer's
      const server = serving.server({
        names: ['interop'],
        ...(insecure === 'ada' ? { secure: true } : {}),
      });
      const connecting = createBrokerParticipant({ adapter: adapterOf('ada') });
      const client = connecting.client();

      await server.start();
      await client.connect({ server: 'interop' });
      await settled();

      const handle = server.clients[0]?.connectionHandle ?? 'type=BROKER;participant=ada;ordinal=1';

      // * one leg not secure, as its OPEN or its ACCEPT says: neither end holds it secure
      expect([client.isOpen(), client.isSecure, server.isSecure(handle)], insecure).toEqual([
        true,
        false,
        false,
      ]);

      await connecting.stop();
      await serving.stop();
    }
  });

  test('starts anew once a start failed', async () => {
    const broker = createMemoryBroker();
    const adapter = broker.adapter({ id: 'ada' });
    const participant = createBrokerParticipant({ adapter });

    // its broker holds a link of its id already: its first start is refused
    await adapter.start();
    await expect(participant.start()).rejects.toThrow('the link of ada is up already');
    await adapter.stop();

    // * the next starts another
    await participant.start();

    expect(participant.isLinked).toBe(true);

    await participant.stop();
  });

  test("counts its connections, half-open among them, what they hold in parts and what waits for its broker, by the same keys on its own face and its server transport's", async () => {
    const broker = createMemoryBroker();
    const participant = createBrokerParticipant({
      adapter: broker.adapter({ id: 'server' }),
      heldBytesBudget: 4_096,
      maximumEnvelopePartsBytes: 2_048,
    });
    const server = participant.server({
      maximumConnections: 8,
      maximumUnsentBytes: 65_536,
      names: ['interop'],
    });
    const peer = await peerOf(broker, { id: 'peer' });
    const inbox: BrokerTopic = ['bead', 'i', 'server'];

    await server.start();
    await peer.adapter.publish({
      payload: writeParcel({
        acceptor: new Uint8Array(8),
        bound: 65_536,
        id: 'peer',
        incarnation: INCARNATION,
        kind: ParcelKind.OPEN,
        opener: HALF,
        sequence: 1,
      }),
      topic: NAME,
    });
    await settled();

    const acceptor = peer.heard[0]?.parcel?.acceptor ?? new Uint8Array(8);
    const none = {
      departures: 0,
      largestPartsBytes: 0,
      largestUnsentBytes: 0,
      partsBytes: 0,
      unsentBytes: 0,
    };

    // half-open, its third leg awaited
    expect(participant.gauges().counts).toEqual({ ...none, connections: 0, halfOpen: 1 });

    // * open, and 100 bytes of an envelope held in parts
    await peer.adapter.publish({
      payload: writeParcel({ acceptor, kind: ParcelKind.PING, opener: HALF, sequence: 2 }),
      topic: inbox,
    });
    await peer.adapter.publish({
      payload: writeParcel({
        acceptor,
        carried: new Uint8Array(100),
        flags: ParcelFlag.MORE,
        kind: ParcelKind.DATA,
        opener: HALF,
        sequence: 3,
      }),
      topic: inbox,
    });
    await settled();

    const held = {
      ...none,
      connections: 1,
      departures: 1,
      halfOpen: 0,
      largestPartsBytes: 100,
      partsBytes: 100,
    };

    expect(participant.gauges().counts).toEqual(held);
    expect(server.gauges().counts).toEqual({ ...held, names: 1 });
    expect(participant.gauges().ceilings).toEqual({
      largestPartsBytes: 2_048,
      partsBytes: 4_096,
      unsentBytes: 65_536,
      largestUnsentBytes: 65_536,
    });
    expect(server.gauges().ceilings).toEqual({
      connections: 8,
      halfOpen: 8,
      largestPartsBytes: 2_048,
      largestUnsentBytes: 65_536,
      partsBytes: 4_096,
    });

    await participant.stop();

    // * a tie: the most unsent bytes against the smallest ceiling among the connections tied, the
    // larger held last
    const tied = createBrokerParticipant({ adapter: broker.adapter({ id: 'tied' }) });
    const opener = await peerOf(broker, { id: 'opener' });

    for (const [name, maximumUnsentBytes] of [
      ['small', 1_000_000],
      ['large', 2_000_000],
    ] as const) {
      await tied.server({ maximumUnsentBytes, names: [name] }).start();
      await opener.adapter.publish({
        payload: writeParcel({
          acceptor: new Uint8Array(8),
          bound: 65_536,
          id: 'opener',
          incarnation: INCARNATION,
          kind: ParcelKind.OPEN,
          opener: Uint8Array.of(0xa2, 0, 0, 0, 0, 0, 0, maximumUnsentBytes / 1_000_000),
          sequence: 1,
        }),
        topic: ['bead', 's', name],
      });
      await settled();
    }

    expect(
      [tied.gauges().counts['largestUnsentBytes'], tied.gauges().counts['halfOpen']],
      'tied: two idle connections'
    ).toEqual([0, 2]);
    expect(tied.gauges().ceilings, 'tied: the smallest ceiling').toMatchObject({
      largestUnsentBytes: 1_000_000,
      unsentBytes: 3_000_000,
    });
    await tied.stop();
  });

  test('is refused as built with a root that is no token, and names each topic by the root it is given', async () => {
    const broker = createMemoryBroker();
    const log: string[] = [];

    expect(() => {
      return createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }), root: 'a.b' });
    }).toThrow(
      new ProgrammerError(
        `a participant's root is a token of base64url's alphabet, 1 to 64 characters, not "a.b"`
      )
    );

    const participant = createBrokerParticipant({
      adapter: loggedOf(broker.adapter({ id: 'bob' }), log),
      root: 'deploy',
    });

    await participant.start();

    expect([participant.root, log]).toEqual([
      'deploy',
      ['start, its will to deploy/d/bob', 'subscribe deploy/i/bob'],
    ]);

    await participant.stop();
  });

  // spec 15.1
  test('drops what an error listener throws, the next error listener told, and the participant goes on', async () => {
    using uncaught = trapUncaught();
    const broker = createMemoryBroker();
    const peer = await peerOf(broker, { id: 'acceptor', isServing: true });
    const participant = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });
    const heard: string[] = [];

    participant.on('error', () => {
      throw new Error('an error listener that throws');
    });
    participant.on('error', ({ message }) => {
      heard.push(message);
    });
    await participant.start();

    // a report of its own: a message that is no parcel
    await peer.adapter.publish({ payload: Uint8Array.of(0xb1), topic: ['bead', 'i', 'ada'] });
    await settled();

    // * it takes the next parcel: the ACCEPT that opens its connection
    const client = participant.client();
    const connecting = client.connect({ server: 'interop' });

    await settled();

    const open = peer.heard.at(-1)?.parcel;

    expect(open?.kind).toBe(ParcelKind.OPEN);

    if (open !== undefined) {
      await peer.adapter.publish({
        payload: acceptOf(open, { acceptor: HALF, id: 'acceptor' }),
        topic: ['bead', 'i', 'ada'],
      });
    }

    await connecting;

    // the report told the next listener once, the throw of the first told to none
    expect([client.isOpen(), heard, uncaught.thrown]).toEqual([
      true,
      ["a message to the inbox of ada is no parcel: 1 byte, under a parcel's 28"],
      [],
    ]);

    await client.disconnect();
    await participant.stop();
  });

  // debugging 13.6
  test("tells what a debug listener throws by its own error alone, and what it reports by its server's transport after it", async () => {
    const broker = createMemoryBroker();
    const peer = await peerOf(broker, { id: 'peer', isServing: false });
    const participant = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });
    const heard: string[] = [];
    const server = participant.server({ names: ['interop'] });

    server.on('error', ({ message }) => {
      heard.push(`server: ${message}`);
    });
    participant.on('error', ({ message }) => {
      heard.push(`participant: ${message}`);
    });
    let hasThrown = false;

    participant.on('debug', () => {
      if (!hasThrown) {
        hasThrown = true;
        throw new Error('a debug listener that throws');
      }
    });
    await server.start();
    await peer.adapter.publish({ payload: Uint8Array.of(0xb1), topic: ['bead', 'i', 'ada'] });
    await expect
      .poll(() => {
        return heard.some((line) => {
          return line.startsWith('server: a message');
        });
      })
      .toBe(true);
    await server.stop();
    await participant.stop();

    expect(heard).toEqual([
      'participant: a debug listener that throws',
      "participant: a message to the inbox of ada is no parcel: 1 byte, under a parcel's 28",
      "server: a message to the inbox of ada is no parcel: 1 byte, under a parcel's 28",
    ]);
  });

  test('lets a listener go, fails a connect awaiting its answer as it stops, and stops once', async () => {
    const broker = createMemoryBroker();
    const silent = await peerOf(broker, { id: 'silent', isServing: true });
    const participant = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });
    const reported: string[] = [];
    const listener = ({ message }: Error): void => {
      reported.push(message);
    };

    participant.on('error', listener);

    // a connect whose OPEN reached a name nobody answers
    const pending = participant
      .client()
      .connect({ server: 'interop' })
      .catch((reason: unknown) => {
        return reason;
      });

    await settled();

    // a listener let go of hears no more
    await silent.adapter.publish({ payload: Uint8Array.of(0xb1), topic: ['bead', 'i', 'ada'] });
    await settled();
    participant.off('error', listener);
    await silent.adapter.publish({ payload: Uint8Array.of(0xb1), topic: ['bead', 'i', 'ada'] });
    await settled();

    expect(
      silent.heard.map(({ parcel }) => {
        return parcel?.kind;
      })
    ).toEqual([ParcelKind.OPEN]);
    expect(participant.gauges().counts).toMatchObject({ connections: 0, departures: 0 });

    await participant.stop();

    // * the connect fails as its participant stops, and a second stop does nothing
    expect(await pending).toMatchObject({
      message: 'the participant ada stopped as it connected',
      name: 'ConnectError',
    });
    await participant.stop();

    expect([participant.isLinked, reported]).toEqual([
      false,
      ["a message to the inbox of ada is no parcel: 1 byte, under a parcel's 28"],
    ]);

    // * taken over, then stopped: a stop leaves the fence, so a connect reads the takeover's words
    const cat = broker.adapter({ id: 'cat' });
    const fenced = createBrokerParticipant({ adapter: cat, reconnects: false });
    const fencing = hearing(fenced);

    await fenced.start();
    cat.takeOver();
    await until(() => {
      return fencing.length > 0;
    }, 'its takeover reported');
    await fenced.stop();

    const refused = fenced.client().connect({ server: 'interop' });

    await expect(refused, 'not a misuse').rejects.not.toBeInstanceOf(ProgrammerError);
    await expect(refused, "the takeover's words").rejects.toThrow(
      'the link of cat was taken over by another link of its id, and connects no more until it is started again'
    );
    await fenced[Symbol.asyncDispose]();
    await participant[Symbol.asyncDispose]();
  });

  test("fails a start its stop overtakes, what its adapter's start failed with as its cause", async () => {
    const broker = createMemoryBroker();
    const calls: string[] = [];
    const ada = broker.adapter({ id: 'ada' });
    // an adapter whose start waits for its stop's signal, then gives up
    const giving = Object.assign(Object.create(ada) as IBrokerAdapter, {
      start: (options?: Parameters<IBrokerAdapter['start']>[0]) => {
        calls.push('start');

        return new Promise<void>((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => {
            reject(new GenericError('the adapter gave up its start'));
          });
        });
      },
      stop: () => {
        calls.push('stop');

        return ada.stop();
      },
    });
    const participant = createBrokerParticipant({ adapter: giving });
    const starting = participant.start().catch((reason: unknown) => {
      return reason;
    });

    await until(() => {
      return calls.length > 0;
    }, 'its start asked');
    await participant.stop();

    // * its start fails as a link fails, its adapter's failure its cause, by its words
    const failed = await starting;

    expect(failed, "a link's failure").toBeInstanceOf(GenericError);
    expect(failed, 'not a misuse').not.toBeInstanceOf(ProgrammerError);
    expect(failed).toMatchObject({
      cause: { message: 'the adapter gave up its start' },
      message: 'the participant ada stopped as it started',
    });
    expect(calls, 'its adapter stopped once').toEqual(['start', 'stop']);
  });

  test("closes a connection with 1002 for a parcel of a layout to come, an ACCEPT on it open, or another kind between an envelope's parts, and with 4000 at a gap a kind to come leaves", async () => {
    const opened = { acceptor: HALF, sequence: 2 };
    const part = {
      ...opened,
      carried: Uint8Array.of(0xa1),
      flags: ParcelFlag.MORE,
      kind: ParcelKind.DATA,
    };
    const cases: {
      code: number;
      parcels: (opener: Uint8Array) => Uint8Array[];
      reason: string;
    }[] = [
      {
        code: 1002,
        parcels: (opener) => {
          return [encodeParcel({ ...opened, kind: ParcelKind.PING, layout: 0xb2, opener })];
        },
        reason: 'a parcel of a layout to come, 0xB2',
      },
      {
        code: 1002,
        parcels: (opener) => {
          return [
            writeParcel({
              ...opened,
              bound: 65_536,
              id: 'acceptor',
              incarnation: INCARNATION,
              kind: ParcelKind.ACCEPT,
              opener,
            }),
          ];
        },
        reason: 'an ACCEPT on a connection open',
      },
      {
        code: 1002,
        parcels: (opener) => {
          return [
            writeParcel({ ...part, opener }),
            writeParcel({ acceptor: HALF, answers: 2, kind: ParcelKind.PONG, opener, sequence: 3 }),
          ];
        },
        reason: "a PONG between an envelope's parts",
      },
      {
        code: 1002,
        parcels: (opener) => {
          return [
            writeParcel({ ...part, opener }),
            writeParcel({
              acceptor: HALF,
              code: 1000,
              kind: ParcelKind.CLOSE,
              opener,
              sequence: 3,
            }),
          ];
        },
        reason: "a CLOSE between an envelope's parts",
      },
      {
        code: 4000,
        parcels: (opener) => {
          return [encodeParcel({ acceptor: HALF, kind: 0x0a, opener, sequence: 5 })];
        },
        reason: 'a parcel lost: 2 was awaited, and 5 came',
      },
    ];

    for (const { code, parcels, reason } of cases) {
      const broker = createMemoryBroker();
      const peer = await peerOf(broker, { id: 'acceptor', isServing: true });
      const participant = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });
      const client = participant.client();
      const reported: string[] = [];
      const closes: boolean[] = [];

      client.on('error', ({ message }) => {
        reported.push(message);
      });
      client.on('close', (wasClean) => {
        closes.push(wasClean);
      });

      const connecting = client.connect({ server: 'interop' });

      await settled();

      const opener = peer.heard[0]?.parcel?.opener ?? new Uint8Array(8);

      await peer.adapter.publish({
        payload: acceptOf({ opener } as IParcel, { acceptor: HALF, id: 'acceptor' }),
        topic: ['bead', 'i', 'ada'],
      });
      await connecting;
      await settled();
      peer.heard.length = 0;

      for (const payload of parcels(opener)) {
        await peer.adapter.publish({ payload, topic: ['bead', 'i', 'ada'] });
      }

      await settled();

      // * its CLOSE the next of its sequence, after its OPEN and its third leg; reported, unclean
      expect(
        peer.heard.map(({ parcel }) => {
          return [parcel?.kind, parcel?.sequence, parcel?.code];
        }),
        reason
      ).toEqual([[ParcelKind.CLOSE, 3, code]]);
      expect([reported, closes], reason).toEqual([
        [`the connection to acceptor is closed with ${String(code)}: ${reason}`],
        [false],
      ]);

      await participant.stop();
    }
  });

  test("ends a connection unclean once its broker refuses a parcel to its peer's inbox, reporting the refusal, or says no subscriber takes it, reporting nothing", async () => {
    for (const isRefused of [false, true]) {
      const broker = createMemoryBroker();
      const peer = await peerOf(broker, { id: 'acceptor', isServing: true });
      const adapter = broker.adapter({ id: 'ada' });
      const participant = createBrokerParticipant({ adapter });
      const client = participant.client();
      const reported: string[] = [];
      const closes: boolean[] = [];

      client.on('error', ({ message }) => {
        reported.push(message);
      });
      client.on('close', (wasClean) => {
        closes.push(wasClean);
      });

      const connecting = client.connect({ server: 'interop' });

      await settled();
      await peer.adapter.publish({
        payload: acceptOf(peer.heard[0]?.parcel ?? ({ opener: new Uint8Array(8) } as IParcel), {
          acceptor: HALF,
          id: 'acceptor',
        }),
        topic: ['bead', 'i', 'ada'],
      });
      await connecting;
      await settled();

      // * its own link refused by its broker under it, or its peer's inbox gone, as a dropped
      // socket's peer: the refusal alone reported, naming it (spec 15.1, 15.21)
      await (isRefused ? adapter.stop() : peer.adapter.stop());
      await client.send({ data: Uint8Array.of(0xa1, 0x16, 0x00, 0x02, 0, 0, 0, 1) });
      await settled();

      expect([client.isClosed(), closes, reported], String(isRefused)).toEqual([
        true,
        [false],
        isRefused ? ['its broker refused a DATA: the link of ada is not up'] : [],
      ]);

      await participant.stop();
    }
  });

  // spec 15.1, 15.21
  test('reports a parcel its broker refuses, naming the refusal, and reports nothing of one no subscriber takes', async () => {
    const broker = createMemoryBroker();
    const adapter = broker.adapter({ id: 'server' });
    const inboxes: string[] = [];
    // * the ACCEPT to ada refused, the one to bob taken by no subscriber
    const scripted = Object.assign(Object.create(adapter) as IBrokerAdapter, {
      publish: (publication: Parameters<IBrokerAdapter['publish']>[0]) => {
        const [, kind, id] = publication.topic;

        if (kind !== 'i') {
          return adapter.publish(publication);
        }

        inboxes.push(id ?? '');

        return id === 'ada'
          ? Promise.reject(new GenericError('a PUBACK of 0x87, Not authorized'))
          : Promise.resolve(BROKER_PUBLISHED.NO_SUBSCRIBER);
      },
    });
    const participant = createBrokerParticipant({ adapter: scripted });
    const server = participant.server({ names: ['interop'] });
    const peer = await peerOf(broker, { id: 'peer' });
    const reported: [string, string | undefined][] = [];

    server.on('error', ({ message }, connectionHandle) => {
      reported.push([message, connectionHandle]);
    });
    await server.start();

    for (const [index, id] of ['ada', 'bob'].entries()) {
      await peer.adapter.publish({
        payload: writeParcel({
          acceptor: new Uint8Array(8),
          bound: 65_536,
          id,
          incarnation: INCARNATION,
          kind: ParcelKind.OPEN,
          opener: Uint8Array.of(0xb0, 0, 0, 0, 0, 0, 0, index + 1),
          sequence: 1,
        }),
        topic: NAME,
      });
    }

    // * both ACCEPTs' outcomes taken once each half-open connection ended, unclean, its handle none
    await until(() => {
      return inboxes.length === 2;
    }, 'both ACCEPTs published');
    await until(() => {
      const { connections, halfOpen } = server.gauges().counts;

      return connections === 0 && halfOpen === 0;
    }, 'both half-open connections ended');

    expect(inboxes).toEqual(['ada', 'bob']);
    expect(reported).toEqual([
      ['its broker refused an ACCEPT: a PUBACK of 0x87, Not authorized', undefined],
    ]);

    await Promise.all([participant.stop(), peer.adapter.stop()]);
  });

  // spec 15.1, 15.21
  test("reports a CLOSE its broker refuses once its client let its connection go, and nothing where no subscriber takes it, its stop or its link's loss fails it, or another connection took its place", async () => {
    for (const outcome of [
      'refused',
      'no subscriber',
      'stopped',
      'link lost',
      'connected again',
      'connected again, let go too',
      'a later connect failed',
      'a later connect under way behind its ACCEPT',
    ]) {
      const broker = createMemoryBroker();
      const peer = await peerOf(broker, { id: 'acceptor', isServing: true });
      const adapter = broker.adapter({ id: 'ada' });
      const { closes, held, holding } = holdingCloseOf(adapter);
      // * an OPEN refused once the test asks it, and a PING that settles the held CLOSE once armed
      const refuses: number[] = [];
      const armed: { atPing?: (() => void) | undefined } = {};
      const { holding: refusing } = holdingKindsOf(held, {
        atPing: () => {
          armed.atPing?.();
        },
        kinds: [],
        refuses,
      });
      const participant = createBrokerParticipant({ adapter: refusing, reconnects: false });
      const lost = hearing(participant);
      const traced = tracedOf(participant);
      const client = participant.client();
      const reported: string[] = [];
      const isOpenAsReported: boolean[] = [];

      client.on('error', ({ message }) => {
        reported.push(message);
        isOpenAsReported.push(client.isOpen());
      });

      // its connect answered by the peer's ACCEPT, its third leg heard: the opener's half
      const accepted = async (): Promise<Uint8Array> => {
        const connecting = client.connect({ server: 'interop' });

        await until(() => {
          return peer.heard.length === 1;
        }, 'its OPEN');

        const open = peer.heard[0]?.parcel ?? ({ opener: new Uint8Array(8) } as IParcel);

        await peer.adapter.publish({
          payload: acceptOf(open, { acceptor: HALF, id: 'acceptor' }),
          topic: ['bead', 'i', 'ada'],
        });
        await connecting;
        await until(() => {
          return peer.heard.length === 2;
        }, 'its third leg');
        peer.heard.length = 0;

        return open.opener;
      };

      // * its CLOSE held as its client lets its connection go, or as its participant stops
      holding.opener = await accepted();

      const closing = outcome === 'stopped' ? participant.stop() : client.disconnect();

      await until(() => {
        return closes.length === 1;
      }, `its CLOSE held: ${outcome}`);

      if (outcome === 'link lost') {
        adapter.lose();
        await until(() => {
          return lost.length > 0;
        }, 'its link lost');
      } else if (outcome === 'connected again') {
        // * its client connected anew, another connection in the place of the one let go
        await accepted();
      } else if (outcome === 'connected again, let go too') {
        // * the connection in its place let go in turn: the last its connect returned open
        await accepted();
        await client.disconnect();
      } else if (outcome === 'a later connect failed') {
        // * a later connect that never opened: the one let go is still the last returned open
        refuses.push(ParcelKind.OPEN);

        expect(
          await client.connect({ server: 'interop' }).catch((reason: unknown) => {
            return (reason as Error).message;
          }),
          outcome
        ).toBe('its broker refused an OPEN: a PUBACK of 0x87, Not authorized');
      } else if (outcome === 'a later connect under way behind its ACCEPT') {
        // * its CLOSE refused as a later connect's third leg goes, before that connect returns
        armed.atPing = () => {
          armed.atPing = undefined;
          closes.shift()?.(new GenericError('a PUBACK of 0x87, Not authorized'));
        };
        await accepted();
      }

      // ! its broker's own refusal as its stop is under way, which that stop silences too
      closes.shift()?.(
        outcome === 'no subscriber'
          ? BROKER_PUBLISHED.NO_SUBSCRIBER
          : outcome === 'stopped'
            ? new BrokerDeniedError('a PUBACK of 0x87, Not authorized')
            : new GenericError('a PUBACK of 0x87, Not authorized')
      );
      await closing;

      const isReported =
        outcome === 'refused' ||
        outcome === 'a later connect failed' ||
        outcome === 'a later connect under way behind its ACCEPT';

      // * its broker's refusal reported, naming it, of the connection its connect returned open
      // last; nothing where none came, or where its stop, its link's loss or a connection in its
      // place failed it (spec 15.1, 15.21)
      if (isReported) {
        await until(() => {
          return reported.length > 0;
        }, 'its refusal reported');
      }

      await settled();

      expect(reported, outcome).toEqual(
        isReported ? ['its broker refused a CLOSE: a PUBACK of 0x87, Not authorized'] : []
      );
      // and its trace tells a connection's report where it told one alone (debugging 13.6)
      expect(
        traced
          .filter(({ connection }) => {
            return connection !== undefined;
          })
          .map(({ report }) => {
            return report;
          }),
        outcome
      ).toEqual(reported);

      // * reported while the later connect was under way, which opens after
      if (outcome === 'a later connect under way behind its ACCEPT') {
        expect([isOpenAsReported, client.isOpen()], outcome).toEqual([[false], true]);
      }

      await Promise.all([participant.stop(), peer.adapter.stop()]);
    }
  });

  // spec 15.15, 15.21
  test('lets go of the connection its connect drew once that connect failed, and reports nothing its broker refuses of that connection or of its OPEN, telling no close', async () => {
    for (const path of [
      'timed out',
      'closed as it opened',
      'cancelled as it opened',
      'disposed as it opened',
    ]) {
      const broker = createMemoryBroker();
      const peer = await peerOf(broker, { id: 'acceptor', isServing: true });
      const controller = new AbortController();
      const disposing: { client?: { [Symbol.asyncDispose]: () => Promise<void> } } = {};
      // * its OPEN held past its connect's time; or the PING of the connection an ACCEPT drew,
      // with the RESET that lets that connection go once its connect is cancelled or disposed
      const kinds =
        path === 'timed out'
          ? [ParcelKind.OPEN]
          : path === 'closed as it opened'
            ? [ParcelKind.PING]
            : [ParcelKind.PING, ParcelKind.RESET];
      const { held, holding, settles } = holdingKindsOf(broker.adapter({ id: 'ada' }), {
        atPing: () => {
          if (path === 'cancelled as it opened') {
            controller.abort(new Error('cancelled'));
          } else if (path === 'disposed as it opened') {
            void disposing.client?.[Symbol.asyncDispose]();
          }
        },
        kinds,
      });
      const participant = createBrokerParticipant({ adapter: holding });
      const told = hearing(participant);
      const traced = tracedOf(participant);
      const client = participant.client();
      const reported: string[] = [];
      const closes: boolean[] = [];

      disposing.client = client;
      client.on('error', ({ message }) => {
        reported.push(message);
      });
      client.on('close', (wasClean) => {
        closes.push(wasClean);
      });

      const connecting = client
        .connect({
          server: 'interop',
          signal: controller.signal,
          timeout: path === 'timed out' ? 50 : Infinity,
        })
        .catch((reason: unknown) => {
          return reason;
        });

      if (path !== 'timed out') {
        await until(() => {
          return peer.heard.length === 1;
        }, `its OPEN: ${path}`);

        const opener = peer.heard[0]?.parcel?.opener ?? new Uint8Array(8);

        // * its ACCEPT, and, closing it as it opens, a RESET behind it
        void peer.adapter.publish({
          payload: acceptOf({ opener } as IParcel, { acceptor: HALF, id: 'acceptor' }),
          topic: ['bead', 'i', 'ada'],
        });

        if (path === 'closed as it opened') {
          void peer.adapter.publish({
            payload: writeParcel({ acceptor: HALF, kind: ParcelKind.RESET, opener, sequence: 0 }),
            topic: ['bead', 'i', 'ada'],
          });
        }
      }

      // * its connect fails as 15.15 tells it apart: timed out, cancelled, disposed, or its
      // connection closed as it opened
      expect(await connecting, path).toMatchObject(
        path === 'timed out'
          ? { name: 'TimeoutError' }
          : path === 'cancelled as it opened'
            ? { name: 'CancelError' }
            : {
                message:
                  path === 'disposed as it opened'
                    ? 'the transport client was disposed as it connected'
                    : 'the server closed the connection as it opened',
                name: 'ConnectError',
              }
      );

      await until(() => {
        return held.length === kinds.length;
      }, `what it holds: ${path}`);

      expect(held, path).toEqual(kinds);

      // * each refused once its connect failed: its OPEN's refusal a late failure of what its
      // connect awaited, and its connection's, one whose connect never opened, each reported
      // nowhere (spec 15.15, 15.21)
      for (const _ of kinds) {
        settles.shift()?.(new GenericError('a PUBACK of 0x87, Not authorized'));
      }

      await settled();

      // and a connection its connect never returned tells no close, and its trace no report
      expect([reported, told, closes, client.isClosed(), traced], path).toEqual([
        [],
        [],
        [],
        true,
        [],
      ]);

      await Promise.all([participant.stop(), peer.adapter.stop()]);
    }
  });

  // spec 15.15, 15.21
  test('reports nothing its broker refuses of a connection whose connect never opened, whether the refusal comes before that connect failed or as a dispose gives it up', async () => {
    for (const path of [
      'refused once it closed as it opened',
      'refused as a dispose gives it up',
    ]) {
      const broker = createMemoryBroker();
      const peer = await peerOf(broker, { id: 'acceptor', isServing: true });
      const disposing: { client?: { [Symbol.asyncDispose]: () => Promise<void> } } = {};
      const isClosed = path === 'refused once it closed as it opened';
      // * its PING refused at once, behind its server's RESET that closes its connection as it opens
      // and before its connect returns; or a dispose gives its connect up as its PING goes, refused
      // at once
      const { holding } = holdingKindsOf(broker.adapter({ id: 'ada' }), {
        atPing: () => {
          if (!isClosed) {
            void disposing.client?.[Symbol.asyncDispose]();
          }
        },
        kinds: [],
        refuses: [ParcelKind.PING],
      });
      const participant = createBrokerParticipant({ adapter: holding });
      const told = hearing(participant);
      const traced = tracedOf(participant);
      const client = participant.client();
      const reported: string[] = [];
      const closes: boolean[] = [];

      disposing.client = client;
      client.on('error', ({ message }) => {
        reported.push(message);
      });
      client.on('close', (wasClean) => {
        closes.push(wasClean);
      });

      const connecting = client.connect({ server: 'interop' }).catch((reason: unknown) => {
        return reason;
      });

      await until(() => {
        return peer.heard.length === 1;
      }, `its OPEN: ${path}`);

      const opener = peer.heard[0]?.parcel?.opener ?? new Uint8Array(8);

      void peer.adapter.publish({
        payload: acceptOf({ opener } as IParcel, { acceptor: HALF, id: 'acceptor' }),
        topic: ['bead', 'i', 'ada'],
      });

      if (isClosed) {
        void peer.adapter.publish({
          payload: writeParcel({ acceptor: HALF, kind: ParcelKind.RESET, opener, sequence: 0 }),
          topic: ['bead', 'i', 'ada'],
        });
      }

      expect(await connecting, path).toMatchObject({
        message: isClosed
          ? 'the server closed the connection as it opened'
          : 'the transport client was disposed as it connected',
        name: 'ConnectError',
      });

      await settled();

      // and its trace tells no report (debugging 13.6)
      expect([reported, told, closes, client.isClosed(), traced], path).toEqual([
        [],
        [],
        [],
        true,
        [],
      ]);

      await Promise.all([participant.stop(), peer.adapter.stop()]);
    }
  });

  // spec 15.21
  test('fails a connect naming what ended it, its cause, where its broker refuses its OPEN or its connection ends as it opens, and reports nothing', async () => {
    for (const path of [
      'OPEN refused',
      'OPEN failed by its link loss',
      'PING refused',
      'PING taken by no subscriber',
      'lost to a gap',
      'closed with 1002',
      'lost its link as it opened',
      'stopped',
      'stopped as its opening waits',
      'closed by its server',
    ]) {
      const broker = createMemoryBroker();
      const peer = await peerOf(broker, { id: 'acceptor', isServing: true });
      const adapter = broker.adapter({ id: 'ada' });
      const stopping: { participant?: { stop: () => Promise<void> } } = {};
      // * its OPEN or its PING refused at once, its OPEN held, its PING taken by no subscriber, or,
      // as its PING goes, its link lost or its participant stopped, at once or from a microtask
      // once its ACCEPT was taken
      const { held, holding, settles } = holdingKindsOf(adapter, {
        atPing: () => {
          if (path === 'stopped') {
            void stopping.participant?.stop();
          } else if (path === 'stopped as its opening waits') {
            queueMicrotask(() => {
              void stopping.participant?.stop();
            });
          } else if (path === 'lost its link as it opened') {
            adapter.lose();
          }
        },
        kinds: path === 'OPEN failed by its link loss' ? [ParcelKind.OPEN] : [],
        refuses:
          path === 'OPEN refused'
            ? [ParcelKind.OPEN]
            : path === 'PING refused'
              ? [ParcelKind.PING]
              : [],
        unheard: path === 'PING taken by no subscriber' ? [ParcelKind.PING] : [],
      });
      const participant = createBrokerParticipant({ adapter: holding });
      const told = hearing(participant);
      const traced = tracedOf(participant);
      const client = participant.client();
      const reported: string[] = [];
      const closes: boolean[] = [];

      stopping.participant = participant;
      client.on('error', ({ message }) => {
        reported.push(message);
      });
      client.on('close', (wasClean) => {
        closes.push(wasClean);
      });

      const connecting = client.connect({ server: 'interop' }).catch((reason: unknown) => {
        return reason;
      });

      if (path === 'OPEN failed by its link loss') {
        // * its link lost as its OPEN's word is held, then that word failed by that loss
        await until(() => {
          return held.length === 1;
        }, `its OPEN held: ${path}`);
        adapter.on('down', () => {
          settles.shift()?.(new GenericError('its link was lost'));
        });
        adapter.lose();
      } else if (path !== 'OPEN refused') {
        await until(() => {
          return peer.heard.length === 1;
        }, `its OPEN: ${path}`);

        const opener = peer.heard[0]?.parcel?.opener ?? new Uint8Array(8);

        // * its ACCEPT, and behind it a parcel past the next awaited, a DATA carrying a credential,
        // or its server's RESET
        void peer.adapter.publish({
          payload: acceptOf({ opener } as IParcel, { acceptor: HALF, id: 'acceptor' }),
          topic: ['bead', 'i', 'ada'],
        });

        if (path === 'lost to a gap') {
          void peer.adapter.publish({
            payload: writeParcel({ acceptor: HALF, kind: ParcelKind.PING, opener, sequence: 3 }),
            topic: ['bead', 'i', 'ada'],
          });
        } else if (path === 'closed with 1002') {
          void peer.adapter.publish({
            payload: writeParcel({
              acceptor: HALF,
              carried: Uint8Array.of(1),
              credential: 'Bearer token',
              kind: ParcelKind.DATA,
              opener,
              sequence: 2,
            }),
            topic: ['bead', 'i', 'ada'],
          });
        } else if (path === 'closed by its server') {
          void peer.adapter.publish({
            payload: writeParcel({ acceptor: HALF, kind: ParcelKind.RESET, opener, sequence: 0 }),
            topic: ['bead', 'i', 'ada'],
          });
        }
      }

      const failed = (await connecting) as Error;

      // * what ended it, named, its cause where it is a refusal or a loss of its own; its link's
      // loss as a connect awaiting its answer fails; its server's close or its participant's stop
      // in their own words, with no cause (spec 15.21)
      const cause =
        path === 'OPEN refused'
          ? 'a PUBACK of 0x87, Not authorized'
          : path === 'PING refused'
            ? 'its broker refused a PING: a PUBACK of 0x87, Not authorized'
            : path === 'lost to a gap'
              ? 'the connection to acceptor is closed with 4000: a parcel lost: 2 was awaited, and 3 came'
              : path === 'closed with 1002'
                ? "the connection to acceptor is closed with 1002: a DATA toward its client carries a credential, which no server's does"
                : undefined;
      const words =
        path === 'OPEN refused'
          ? 'its broker refused an OPEN: a PUBACK of 0x87, Not authorized'
          : path === 'OPEN failed by its link loss' || path === 'lost its link as it opened'
            ? 'the link of ada went down as it connected'
            : path === 'stopped' || path === 'stopped as its opening waits'
              ? 'the participant ada stopped as it connected'
              : path === 'PING taken by no subscriber' || path === 'closed by its server'
                ? 'the server closed the connection as it opened'
                : cause;

      expect(
        [failed.name, failed.message, (failed.cause as Error | undefined)?.message],
        path
      ).toEqual(['ConnectError', words, cause]);

      // * its PING's refusal carries its broker's word beneath it
      if (path === 'PING refused') {
        expect(((failed.cause as Error).cause as Error | undefined)?.message, path).toBe(
          'a PUBACK of 0x87, Not authorized'
        );
      }

      await settled();

      // and nothing reported, no close told, its trace telling no report (debugging 13.6)
      expect([reported, told, closes, client.isClosed(), traced], path).toEqual([
        [],
        [],
        [],
        true,
        [],
      ]);

      await Promise.all([participant.stop(), peer.adapter.stop()]);
    }
  });

  // spec 15.1, 15.18, 15.21
  test('resets an ACCEPT that comes once its connect timed out, and tells no close', async () => {
    const clock = createTestClock();
    const broker = createMemoryBroker({ clock });
    const peer = await peerOf(broker, { id: 'acceptor', isServing: true });
    // * the RESET of its pair refused, as any parcel of no connection may be
    const { holding, refused } = holdingKindsOf(broker.adapter({ id: 'ada' }), {
      kinds: [],
      refuses: [ParcelKind.RESET],
    });
    const participant = createBrokerParticipant({ adapter: holding, clock });
    const told = hearing(participant);
    const traced = tracedOf(participant);
    const client = participant.client();
    const reported: string[] = [];
    const closes: boolean[] = [];

    client.on('error', ({ message }) => {
      reported.push(message);
    });
    client.on('close', (wasClean) => {
      closes.push(wasClean);
    });

    const connecting = client
      .connect({ server: 'interop', timeout: 1_000 })
      .catch((reason: unknown) => {
        return reason;
      });

    await until(() => {
      return peer.heard.length === 1;
    }, 'its OPEN');

    const opener = peer.heard[0]?.parcel?.opener ?? new Uint8Array(8);

    // * its time out as its ACCEPT comes, its time first: the ACCEPT finds no connect, and the
    // participant answers it with a RESET of its pair (spec 15.18)
    await clock.tickAsync(1_000);

    expect(await connecting).toMatchObject({ name: 'TimeoutError' });

    await peer.adapter.publish({
      payload: acceptOf({ opener } as IParcel, { acceptor: HALF, id: 'acceptor' }),
      topic: ['bead', 'i', 'ada'],
    });
    await until(() => {
      return told.length === 1;
    }, 'its RESET refused');
    await settled();

    expect(
      refused.map((parcel) => {
        return [parcel.kind, hexadecimalOf(parcel.opener), hexadecimalOf(parcel.acceptor)];
      })
    ).toEqual([[ParcelKind.RESET, hexadecimalOf(opener), hexadecimalOf(HALF)]]);
    // * its refusal reported by its participant, of no connection, as any parcel of none; its
    // client tells nothing (spec 15.1, 15.21)
    expect([reported, wordsOf(told), closes, client.isClosed()]).toEqual([
      [],
      ['its broker refused a RESET: a PUBACK of 0x87, Not authorized'],
      [],
      true,
    ]);
    // and its trace tells that report alone, naming no connection (debugging 13.6)
    expect(traced).toEqual([
      {
        connection: undefined,
        report: 'its broker refused a RESET: a PUBACK of 0x87, Not authorized',
      },
    ]);

    await Promise.all([participant.stop(), peer.adapter.stop()]);
  });

  // spec 15.15, 15.21
  test('keeps open a connect whose signal the listener of its first message cancels, and tells no close', async () => {
    const broker = createMemoryBroker();
    const peer = await peerOf(broker, { id: 'acceptor', isServing: true });
    const controller = new AbortController();
    // * a RESET refused, so that one sent would be reported
    const { holding, refused } = holdingKindsOf(broker.adapter({ id: 'ada' }), {
      kinds: [],
      refuses: [ParcelKind.RESET],
    });
    const participant = createBrokerParticipant({ adapter: holding });
    const told = hearing(participant);
    const traced = tracedOf(participant);
    const client = participant.client();
    const reported: string[] = [];
    const closes: boolean[] = [];
    const messages: Uint8Array[] = [];

    client.on('error', ({ message }) => {
      reported.push(message);
    });
    client.on('close', (wasClean) => {
      closes.push(wasClean);
    });
    // * its first message's listener cancels the connect that opened it
    client.on('message', ({ data }) => {
      messages.push(data as Uint8Array);
      controller.abort(new Error('cancelled'));
    });

    const connecting = client.connect({ server: 'interop', signal: controller.signal });

    await until(() => {
      return peer.heard.length === 1;
    }, 'its OPEN');

    const opener = peer.heard[0]?.parcel?.opener ?? new Uint8Array(8);

    // * its ACCEPT, and a DATA behind it, heard before its connect returns
    void peer.adapter.publish({
      payload: acceptOf({ opener } as IParcel, { acceptor: HALF, id: 'acceptor' }),
      topic: ['bead', 'i', 'ada'],
    });
    void peer.adapter.publish({
      payload: writeParcel({
        acceptor: HALF,
        carried: Uint8Array.of(0xa1, 0x16, 0x00, 0x02, 0, 0, 0, 1),
        kind: ParcelKind.DATA,
        opener,
        sequence: 2,
      }),
      topic: ['bead', 'i', 'ada'],
    });

    await connecting;
    await until(() => {
      return messages.length === 1 && controller.signal.aborted;
    }, 'its first message heard, its signal aborted');
    // * the abort's listeners run, then each turn they would post
    await settled();

    // * its connect opened stays open: its signal ended at its return (spec 15.15)
    expect([client.isOpen(), messages.length, closes, reported, told, traced, refused]).toEqual([
      true,
      1,
      [],
      [],
      [],
      [],
      [],
    ]);
    // and its peer hears no RESET
    expect(
      peer.heard.map(({ parcel }) => {
        return parcel?.kind;
      })
    ).toEqual([ParcelKind.OPEN, ParcelKind.PING]);

    await Promise.all([participant.stop(), peer.adapter.stop()]);
  });

  test('reports a CLOSE its broker refuses once its server let its connection go, with its handle', async () => {
    const broker = createMemoryBroker();
    const { closes, held, holding } = holdingCloseOf(broker.adapter({ id: 'server' }));
    const participant = createBrokerParticipant({ adapter: held });
    const server = participant.server({ names: ['interop'] });
    const peer = await peerOf(broker, { id: 'peer' });
    const opener = Uint8Array.of(0xb0, 0, 0, 0, 0, 0, 0, 1);
    const reported: [string, string | undefined][] = [];
    const traced: [string | undefined, string | undefined][] = [];

    participant.on('debug', (event) => {
      if (event.event === 'report') {
        traced.push([event.report, event.connectionHandle]);
      }
    });
    server.on('error', ({ message }, connectionHandle) => {
      reported.push([message, connectionHandle]);
    });
    await server.start();
    await peer.adapter.publish({
      payload: writeParcel({
        acceptor: new Uint8Array(8),
        bound: 65_536,
        id: 'peer',
        incarnation: INCARNATION,
        kind: ParcelKind.OPEN,
        opener,
        sequence: 1,
      }),
      topic: NAME,
    });
    await until(() => {
      return peer.heard.length === 1;
    }, 'its ACCEPT');
    await peer.adapter.publish({
      payload: writeParcel({
        acceptor: peer.heard[0]?.parcel?.acceptor ?? new Uint8Array(8),
        kind: ParcelKind.PING,
        opener,
        sequence: 2,
      }),
      topic: ['bead', 'i', 'server'],
    });
    await until(() => {
      return server.clients.length === 1;
    }, 'its connection open');

    const [{ connectionHandle } = { connectionHandle: undefined }] = server.clients;

    if (connectionHandle === undefined) {
      throw new Error('the server holds no connection');
    }

    // * its CLOSE held as its server lets the connection go, then refused: reported with its handle
    holding.opener = opener;

    const closing = server.close(connectionHandle);

    await until(() => {
      return closes.length === 1;
    }, 'its CLOSE held');
    closes.shift()?.(new GenericError('a PUBACK of 0x87, Not authorized'));
    await closing;
    await until(() => {
      return reported.length > 0;
    }, 'its refusal reported');

    expect(reported).toEqual([
      [
        'its broker refused a CLOSE: a PUBACK of 0x87, Not authorized',
        'type=BROKER;participant=peer;ordinal=1',
      ],
    ]);
    // and its trace tells the same report, of the same connection (debugging 13.6)
    expect(traced).toEqual(reported);

    await Promise.all([participant.stop(), peer.adapter.stop()]);
  });

  // spec 15.1, 15.18
  test('reports a RESET of no connection its broker refuses on its participant and on its server with no handle, and nothing of one no subscriber takes', async () => {
    const broker = createMemoryBroker();
    const adapter = broker.adapter({ id: 'server' });
    const inboxes: string[] = [];
    // * the RESET to ada refused, the one to bob taken by no subscriber
    const scripted = Object.assign(Object.create(adapter) as IBrokerAdapter, {
      publish: (publication: Parameters<IBrokerAdapter['publish']>[0]) => {
        const [, kind, id] = publication.topic;

        if (kind !== 'i') {
          return adapter.publish(publication);
        }

        inboxes.push(id ?? '');

        return id === 'ada'
          ? Promise.reject(new GenericError('a PUBACK of 0x87, Not authorized'))
          : Promise.resolve(BROKER_PUBLISHED.NO_SUBSCRIBER);
      },
    });
    const participant = createBrokerParticipant({ adapter: scripted });
    const told = hearing(participant);
    const server = participant.server({ names: ['interop'] });
    const peer = await peerOf(broker, { id: 'peer' });
    const reported: [string, string | undefined][] = [];

    server.on('error', ({ message }, connectionHandle) => {
      reported.push([message, connectionHandle]);
    });
    await server.start();

    // * an ACCEPT of a connect it never made, answered by a RESET to the inbox it names
    for (const [index, id] of ['ada', 'bob'].entries()) {
      await peer.adapter.publish({
        payload: acceptOf({ opener: Uint8Array.of(0xb0, 0, 0, 0, 0, 0, 0, index + 1) } as IParcel, {
          acceptor: HALF,
          id,
        }),
        topic: ['bead', 'i', 'server'],
      });
    }

    await until(() => {
      return inboxes.length === 2 && told.length > 0 && reported.length > 0;
    }, 'both RESETs published, the refused one reported');
    await settled();

    expect(inboxes).toEqual(['ada', 'bob']);
    expect(
      told.map(({ message }) => {
        return message;
      })
    ).toEqual(['its broker refused a RESET: a PUBACK of 0x87, Not authorized']);
    expect(reported).toEqual([
      ['its broker refused a RESET: a PUBACK of 0x87, Not authorized', undefined],
    ]);

    await Promise.all([participant.stop(), peer.adapter.stop()]);
  });

  test('keeps a connection whose parts come at their rate past the grace, and hands their envelope on whole', async () => {
    const clock = createTestClock();
    const broker = createMemoryBroker({ clock });
    const peer = await peerOf(broker, { id: 'acceptor', isServing: true });
    const participant = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }), clock });
    const client = participant.client();
    const told: number[] = [];
    const closes: boolean[] = [];

    client.on('message', ({ data }) => {
      told.push((data as Uint8Array).length);
    });
    client.on('close', (wasClean) => {
      closes.push(wasClean);
    });

    const connecting = client.connect({ server: 'interop' });

    await settled();

    const opener = peer.heard[0]?.parcel?.opener ?? new Uint8Array(8);
    const partOf = (
      sequence: number,
      { isLast = false, length }: { isLast?: boolean; length: number }
    ): Uint8Array => {
      return writeParcel({
        acceptor: HALF,
        carried: new Uint8Array(length),
        flags: isLast ? 0 : ParcelFlag.MORE,
        kind: ParcelKind.DATA,
        opener,
        sequence,
      });
    };

    await peer.adapter.publish({
      payload: acceptOf({ opener } as IParcel, { acceptor: HALF, id: 'acceptor' }),
      topic: ['bead', 'i', 'ada'],
    });
    await connecting;
    await settled();

    // * 2,600 bytes by the grace's end, owed by 10,833 ms at 240 bytes a second: not late, held on
    await peer.adapter.publish({
      payload: partOf(2, { length: 1_300 }),
      topic: ['bead', 'i', 'ada'],
    });
    await settled();
    await clock.tickAsync(4_000);
    await peer.adapter.publish({
      payload: partOf(3, { length: 1_300 }),
      topic: ['bead', 'i', 'ada'],
    });
    await settled();
    await clock.tickAsync(1_000);
    await peer.adapter.publish({
      payload: partOf(4, { isLast: true, length: 1 }),
      topic: ['bead', 'i', 'ada'],
    });
    await settled();

    expect([told, closes, client.isOpen()]).toEqual([[2_601], [], true]);

    await participant.stop();
  });

  test('fails a link that goes down as it connects, at its start or as it links anew, and fences it where another link of its id took it over then (spec 15.21)', async () => {
    const broker = createMemoryBroker();
    const adapter = broker.adapter({ id: 'ada' });
    // * its inbox's SUBSCRIBE held until the test grants it, as a SUBACK that came before its
    // link's loss was read
    const grants: (() => void)[] = [];
    const granting = Object.assign(Object.create(adapter) as IBrokerAdapter, {
      subscribe: (topic: BrokerTopic, options?: Parameters<IBrokerAdapter['subscribe']>[1]) => {
        if (topic[1] !== 'i') {
          return adapter.subscribe(topic, options);
        }

        return new Promise<void>((resolve, reject) => {
          grants.push(() => {
            if (adapter.isLinked) {
              adapter.subscribe(topic, options).then(resolve, reject);
            } else {
              resolve();
            }
          });
        });
      },
    });
    const participant = createBrokerParticipant({
      adapter: granting,
      reconnect: { delay: 0, maximumAttempts: 5 },
    });
    const reported: string[] = [];
    const links: {
      ended: readonly number[] | undefined;
      incarnation: string | undefined;
      state: string;
    }[] = [];
    const asked = async (): Promise<void> => {
      for (let count = 0; count < 100 && grants.length === 0; count += 1) {
        await settled();
      }
    };

    participant.on('error', ({ message }) => {
      reported.push(message);
    });
    participant.on('debug', (event) => {
      if (event.event === 'link') {
        links.push({
          ended: event.ended,
          incarnation: event.incarnation,
          state: String(event.state),
        });
      }
    });

    // a loss as it subscribes its inbox fails its start, though its SUBACK came
    const starting = participant.start();

    await asked();
    adapter.lose();
    await settled();
    grants.shift()?.();
    await expect(starting).rejects.toThrow('the link of ada went down as it connected');
    expect([participant.isLinked, reported, links]).toEqual([false, [], []]);

    // * the next start links anew
    const again = participant.start();

    await asked();
    grants.shift()?.();
    await again;
    expect(participant.isLinked).toBe(true);

    // a takeover as it links anew fences it: told and reported once, and no attempt after it
    adapter.lose();
    await asked();

    const drawnIncarnation = participantHexOf(participant.incarnation ?? new Uint8Array());

    adapter.takeOver();
    await settled();
    expect(reported).toEqual(['the link of ada was taken over by another link of its id']);
    grants.shift()?.();

    for (let count = 0; count < 10; count += 1) {
      await settled();
    }

    expect([reported, grants.length, participant.isLinked]).toEqual([
      ['the link of ada was taken over by another link of its id'],
      0,
      false,
    ]);
    expect(
      links.map(({ ended, incarnation, state }) => {
        return { ended, isDrawn: incarnation === drawnIncarnation, state };
      }),
      'up, down, then taken over once, naming the incarnation drawn as it linked anew'
    ).toEqual([
      { ended: undefined, isDrawn: false, state: 'up' },
      { ended: [], isDrawn: false, state: 'down' },
      { ended: [], isDrawn: true, state: 'taken-over' },
    ]);
    await expect(participant.client().connect({ server: 'interop' })).rejects.toThrow(
      'the link of ada was taken over by another link of its id, and connects no more until it is started again'
    );
    await participant.stop();
  });

  test("reports its link given up on once its reconnection's attempts run out", async () => {
    const broker = createMemoryBroker();
    const adapter = broker.adapter({ id: 'ada' });
    const participant = createBrokerParticipant({
      adapter,
      reconnect: { delay: 0, maximumAttempts: 2 },
    });
    const reported = new Promise<Error>((resolve) => {
      participant.on('error', resolve);
    });

    await participant.start();
    adapter.lose();

    // * its broker holds its id's link of another start already: each attempt is refused
    await adapter.start();

    expect(await reported).toMatchObject({
      message: 'the link of ada went down, and 2 attempts did not bring it back',
    });
    expect(participant.isLinked).toBe(false);

    await participant.stop();
  });

  test('reports its reconnection ended once its signal is aborted', async () => {
    const broker = createMemoryBroker();
    const adapter = broker.adapter({ id: 'ada' });
    const cancelling = new AbortController();
    const participant = createBrokerParticipant({
      adapter,
      reconnect: { delay: 60_000, signal: cancelling.signal },
    });
    const reported = new Promise<Error>((resolve) => {
      participant.on('error', resolve);
    });

    await participant.start();
    adapter.lose();

    // * each attempt is refused, and the wait before the next one is cut short
    await adapter.start();
    cancelling.abort();

    expect(await reported).toMatchObject({
      message:
        'the link of ada went down, and its reconnection ended: the reconnection was cancelled',
    });
    expect(participant.isLinked).toBe(false);

    await participant.stop();
  });

  // spec 1.4, 15.21
  test("refuses a fixed reconnection delay out of bounds as it is built, and ends its reconnection, reported, on a function's answer out of bounds", async () => {
    const broker = createMemoryBroker();
    const adapter = broker.adapter({ id: 'ada' });

    // * a fixed delay held as it is built, whether or not it reconnects
    for (const [delay, reconnects, written] of [
      [0.4, undefined, '0.4'],
      [2 ** 31, true, '2147483648'],
      [Infinity, false, 'Infinity'],
    ] as const) {
      expect(() => {
        return createBrokerParticipant({ adapter, reconnect: { delay }, reconnects });
      }, `${written} refused as it is built`).toThrow(
        new ProgrammerError(
          `a delay is 0 for at once, or a number of milliseconds from 1 to 2147483647, not ${written}`
        )
      );
    }

    expect(adapter.isLinked, 'nothing started').toBe(false);

    // a function's answer held at each attempt: out of bounds, its reconnection ends, reported,
    // its refusal the report's cause
    const participant = createBrokerParticipant({
      adapter,
      reconnect: {
        delay: () => {
          return Infinity;
        },
      },
    });
    const reported = hearing(participant);

    await participant.start();
    adapter.lose();
    await adapter.start();
    await until(() => {
      return reported.length > 0;
    }, 'its reconnection ended');
    await settled();

    expect(wordsOf(reported), 'reported once').toEqual([
      'the link of ada went down, and its reconnection ended: a delay is 0 for at once, or a number of milliseconds from 1 to 2147483647, not Infinity',
    ]);
    expect(reported[0]?.cause, "its refusal the report's cause").toBeInstanceOf(ProgrammerError);
    expect(participant.isLinked, 'down').toBe(false);

    await participant.stop();
  });

  // spec 15.21
  test('reconnects without end when given a delay alone', async () => {
    const broker = createMemoryBroker();
    const adapter = broker.adapter({ id: 'ada' });
    const log: string[] = [];
    const participant = createBrokerParticipant({
      adapter: loggedOf(adapter, log),
      reconnect: { delay: 1 },
    });
    const reported = hearing(participant);

    await participant.start();
    adapter.lose();
    await adapter.start();

    // * past the 5 attempts a transport client's reconnection makes when it names none
    await until(() => {
      return startsIn(log) > 8;
    }, 'its attempts past five');
    expect([wordsOf(reported), participant.isLinked], 'nothing reported, down').toEqual([
      [],
      false,
    ]);

    // its broker lets it through: linked again, by its own reconnection
    await adapter.stop();
    await until(() => {
      return participant.isLinked;
    }, 'linked again');
    expect(wordsOf(reported), 'nothing reported').toEqual([]);

    await participant.stop();
  });

  test('ends its reconnection by the first to come of its signal and its stop, the stop its cause only where it came first', async () => {
    for (const isStopFirst of [true, false]) {
      const clock = createTestClock();
      const broker = createMemoryBroker({ clock });
      const adapter = broker.adapter({ id: 'ada' });
      const tapped: number[] = [];
      const giving = new AbortController();
      const cause = new Error('let go');
      const participant = createBrokerParticipant({
        adapter,
        clock,
        reconnect: {
          delay: 10_000,
          signal: giving.signal,
          tap: (delay) => {
            tapped.push(delay);
          },
        },
      });
      const reported = hearing(participant);

      await participant.start();
      adapter.lose();
      await adapter.start();
      await until(() => {
        return tapped.length === 1;
      }, 'its first wait told');

      let stopping: Promise<void>;

      if (isStopFirst) {
        stopping = participant.stop();
        giving.abort(cause);
      } else {
        giving.abort(cause);
        stopping = participant.stop();
      }

      await stopping;
      await until(() => {
        return reported.length === 1;
      }, 'its reconnection ended');
      expect(wordsOf(reported)).toEqual([
        'the link of ada went down, and its reconnection ended: the reconnection was cancelled',
      ]);

      const failure = reported[0]?.cause;

      expect(failure).toBeInstanceOf(CancelError);
      if (isStopFirst) {
        expect((failure as Error).cause).toMatchObject({ message: 'the participant ada stopped' });
      } else {
        expect((failure as Error).cause).toBe(cause);
      }
    }
  });

  // spec 15.21
  test('ends its reconnection at once as it is stopped, in a wait or in an attempt, told so, the stop its cause', async () => {
    // in a wait: on the test's clock, a delay of 10 s never advanced, its first attempt refused
    const clock = createTestClock();
    const broker = createMemoryBroker({ clock });
    const adapter = broker.adapter({ id: 'ada' });
    const log: string[] = [];
    const tapped: number[] = [];
    const participant = createBrokerParticipant({
      adapter: loggedOf(adapter, log),
      clock,
      reconnect: {
        delay: 10_000,
        tap: (delay) => {
          tapped.push(delay);
        },
      },
    });
    const reported = hearing(participant);

    await participant.start();
    adapter.lose();
    await adapter.start();
    await until(() => {
      return tapped.length === 1;
    }, 'its first wait told');

    const before = clock.now;

    // * its stop ends its link, the test's own among it: its broker would let it through now
    await participant.stop();
    await until(() => {
      return reported.length > 0;
    }, 'its reconnection ended');
    await settled();

    // * ended at once, told once, the stop its cause
    expect(wordsOf(reported), 'told so, once').toEqual([
      'the link of ada went down, and its reconnection ended: the reconnection was cancelled',
    ]);
    expect(reported[0]?.cause, 'cancelled').toBeInstanceOf(CancelError);
    expect(reported[0]?.cause, 'the stop its cause').toMatchObject({
      cause: { message: 'the participant ada stopped' },
      message: 'the reconnection was cancelled',
    });
    expect(clock.now, 'the clock not moved').toBe(before);
    expect(tapped, 'no wait told after its stop').toEqual([10_000]);
    expect(startsIn(log), 'no attempt after its stop').toBe(2);
    expect([participant.isLinked, adapter.isLinked], 'linked no more').toEqual([false, false]);

    // in an attempt: its attempt's start held, then its stop
    const bob = broker.adapter({ id: 'bob' });
    const holding = heldOf(bob);
    const taps: number[] = [];
    const linking = createBrokerParticipant({
      adapter: holding.held,
      clock,
      reconnect: {
        delay: 10_000,
        tap: (delay) => {
          taps.push(delay);
        },
      },
    });
    const told = hearing(linking);

    holding.holding.isHolding = false;
    await linking.start();
    holding.holding.isHolding = true;
    bob.lose();
    await until(() => {
      return holding.releases.length > 0;
    }, "its attempt's start held");

    const stopping = linking.stop();

    holding.releases.shift()?.();
    await stopping;
    await until(() => {
      return told.length > 0;
    }, 'its reconnection ended');
    await settled();

    // * its attempt fails, and its reconnection ends at once, no wait told after it, the stop its
    // cause
    expect(wordsOf(told), 'told so, once').toEqual([
      'the link of bob went down, and its reconnection ended: the reconnection was cancelled',
    ]);
    expect(told[0]?.cause, 'the stop its cause').toMatchObject({
      cause: { message: 'the participant bob stopped' },
      message: 'the reconnection was cancelled',
    });
    expect(taps, 'no wait told').toEqual([]);
    expect(clock.now, 'the clock not moved').toBe(before);
    expect([linking.isLinked, bob.isLinked], 'linked no more').toEqual([false, false]);
  });

  // spec 15.21
  test('ends its reconnection before any attempt once its signal is aborted', async () => {
    const broker = createMemoryBroker();
    const adapter = broker.adapter({ id: 'ada' });
    const log: string[] = [];
    const cancelling = new AbortController();
    const participant = createBrokerParticipant({
      adapter: loggedOf(adapter, log),
      reconnect: { delay: 0, signal: cancelling.signal },
    });
    const reported = hearing(participant);

    await participant.start();

    // * aborted before its link goes down, its broker letting it through
    cancelling.abort();
    adapter.lose();
    await until(() => {
      return reported.length > 0;
    }, 'its reconnection ended');
    await settled();

    expect(wordsOf(reported), 'reported once').toEqual([
      'the link of ada went down, and its reconnection ended: the reconnection was cancelled',
    ]);
    expect(startsIn(log), 'no attempt, its start alone').toBe(1);
    expect(participant.isLinked, 'down').toBe(false);

    await participant.stop();
  });

  // spec 15.21
  test('links anew at its next start once its reconnection ended', async () => {
    const broker = createMemoryBroker();
    const adapter = broker.adapter({ id: 'ada' });
    const participant = createBrokerParticipant({
      adapter,
      reconnect: { delay: 0, maximumAttempts: 2 },
    });
    const reported = hearing(participant);

    await participant.start();

    const former = participant.incarnation;

    adapter.lose();
    await adapter.start();
    await until(() => {
      return reported.length > 0;
    }, 'given up on');
    expect(wordsOf(reported), 'reported').toEqual([
      'the link of ada went down, and 2 attempts did not bring it back',
    ]);

    // its broker lets it through: it stays down until it is started
    await adapter.stop();
    await settled();
    expect(participant.isLinked, 'down').toBe(false);

    // * its next start links it anew, another incarnation, not the first start's outcome
    await participant.start();
    expect([participant.isLinked, adapter.isLinked], 'linked anew').toEqual([true, true]);
    expect(participant.incarnation, 'another incarnation').not.toEqual(former);

    await participant.stop();
  });

  // spec 15.21
  test('reports its reconnection ended when its delay function or its tap throws', async () => {
    const broker = createMemoryBroker();
    const ada = broker.adapter({ id: 'ada' });
    const bob = broker.adapter({ id: 'bob' });
    const delayBroke = new Error('its delay broke');
    const tapBroke = new Error('its tap broke');
    const throwing = createBrokerParticipant({
      adapter: ada,
      reconnect: {
        delay: () => {
          throw delayBroke;
        },
      },
    });
    const tapping = createBrokerParticipant({
      adapter: bob,
      reconnect: {
        delay: 0,
        tap: () => {
          throw tapBroke;
        },
      },
    });
    const reported = [hearing(throwing), hearing(tapping)];

    await throwing.start();
    await tapping.start();
    ada.lose();
    await ada.start();
    bob.lose();
    await bob.start();
    await until(() => {
      return reported.every((each) => {
        return each.length > 0;
      });
    }, 'each reconnection ended');
    await settled();

    // * each told once, what it threw its cause
    expect(reported.map(wordsOf), 'each reported once').toEqual([
      ['the link of ada went down, and its reconnection ended: its delay broke'],
      ['the link of bob went down, and its reconnection ended: its tap broke'],
    ]);
    expect(reported[0]?.[0]?.cause, "its delay's throw, a misuse").toMatchObject({
      cause: delayBroke,
      name: 'ProgrammerError',
    });
    expect(reported[1]?.[0]?.cause, "its tap's throw, as it is").toBe(tapBroke);
    expect([throwing.isLinked, tapping.isLinked], 'each down').toEqual([false, false]);

    await throwing.stop();
    await tapping.stop();
  });

  // spec 1.4
  test('takes a turn of its platform between two attempts at a delay of 0, over an adapter that refuses its start at once', async () => {
    const broker = createMemoryBroker();
    const adapter = broker.adapter({ id: 'ada' });
    let starts = 0;
    let ranAt: number | undefined;
    const refusing = Object.assign(Object.create(adapter) as IBrokerAdapter, {
      start: (options?: Parameters<IBrokerAdapter['start']>[0]) => {
        starts += 1;

        return starts === 1
          ? adapter.start(options)
          : Promise.reject(new GenericError('refused at once'));
      },
    });
    const participant = createBrokerParticipant({
      adapter: refusing,
      reconnect: {
        delay: 0,
        maximumAttempts: 3,
        tap: (_delay, attempt) => {
          // * a task queued as its first wait is told
          if (attempt === 1) {
            setImmediate(() => {
              ranAt = starts;
            });
          }
        },
      },
    });
    const reported = hearing(participant);

    await participant.start();
    adapter.lose();
    await until(() => {
      return reported.length > 0;
    }, 'its attempts spent');

    expect(ranAt, 'that task runs before its second attempt').toBe(2);
    expect(wordsOf(reported)).toEqual([
      'the link of ada went down, and 3 attempts did not bring it back',
    ]);

    await participant.stop();
  });

  test('fails a link its stop meets as it connects, at its start or as it links anew, and stops its adapter once that start settles, nothing left subscribed (spec 15.21)', async () => {
    const broker = createMemoryBroker();

    // at its start: both its stops await the start under way, which then fails
    const ada = broker.adapter({ id: 'ada' });
    const atStart = heldOf(ada);
    const starting = createBrokerParticipant({ adapter: atStart.held });
    const links = linkStatesOf(starting);
    const started = starting.start().catch((reason: unknown) => {
      return reason;
    });

    await settled();

    const stops = [starting.stop(), starting.stop()];
    const settledStops: number[] = [];

    for (const [index, stop] of stops.entries()) {
      void stop.then(() => {
        settledStops.push(index);
      });
    }

    await settled();
    expect(settledStops, 'neither stop settles while its start is held').toEqual([]);
    atStart.releases.shift()?.();
    await Promise.all(stops);
    expect(settledStops, 'both settle once it is released').toEqual([0, 1]);

    const failed = await started;

    expect(failed, 'its start failed, as a link fails').toBeInstanceOf(GenericError);
    expect(failed).toMatchObject({ message: 'the participant ada stopped as it started' });
    expect([starting.isLinked, ada.isLinked, links], 'its adapter stopped, no up told').toEqual([
      false,
      false,
      ['stopped'],
    ]);
    expect(await inboxOf(broker, 'ada'), 'its inbox let go').toBe(BROKER_PUBLISHED.NO_SUBSCRIBER);

    // with no turn between them: whatever its start's outcome, nothing of its link is left
    const cy = broker.adapter({ id: 'cy' });
    const sudden = createBrokerParticipant({ adapter: cy });
    const suddenLinks = linkStatesOf(sudden);
    const suddenStart = sudden.start().catch(noop);

    void sudden.stop();
    await sudden.stop();
    await suddenStart;
    expect([sudden.isLinked, cy.isLinked], 'linked no more').toEqual([false, false]);
    expect(await inboxOf(broker, 'cy'), 'its inbox let go').toBe(BROKER_PUBLISHED.NO_SUBSCRIBER);
    expect(suddenLinks.slice(suddenLinks.indexOf('stopped')), 'no up told after its stop').toEqual([
      'stopped',
    ]);

    // as it links anew: its reconnection ends at once, no wait told after the stop
    const bob = broker.adapter({ id: 'bob' });
    const anew = heldOf(bob);
    const taps: number[] = [];
    const linking = createBrokerParticipant({
      adapter: anew.held,
      reconnect: {
        delay: 0,
        tap: (delay) => {
          taps.push(delay);
        },
      },
    });
    const reported = hearing(linking);

    anew.holding.isHolding = false;
    await linking.start();
    anew.holding.isHolding = true;
    bob.lose();
    await until(() => {
      return anew.releases.length > 0;
    }, 'an attempt under way');

    const relinking = linking.stop();

    anew.releases.shift()?.();
    await relinking;
    await until(() => {
      return reported.length > 0;
    }, 'its reconnection ended');
    await settled();
    expect(wordsOf(reported), 'told so, once').toEqual([
      'the link of bob went down, and its reconnection ended: the reconnection was cancelled',
    ]);
    expect(
      [taps, linking.isLinked, bob.isLinked],
      'no wait after its stop, linked no more'
    ).toEqual([[], false, false]);
    expect(await inboxOf(broker, 'bob'), 'its inbox let go').toBe(BROKER_PUBLISHED.NO_SUBSCRIBER);
  });

  test('serves its names again once its link connects anew, its former peers reset', async () => {
    const broker = createMemoryBroker();
    const adapter = broker.adapter({ id: 'server' });
    const participant = createBrokerParticipant({ adapter, reconnect: { delay: 0 } });
    const transport = participant.server({ names: ['interop'] });
    const ada = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });
    const first = ada.client();
    const closes: boolean[] = [];

    first.on('close', (wasClean) => {
      closes.push(wasClean);
    });
    await transport.start();
    await first.connect({ server: 'interop' });
    await settled();

    const former = participant.incarnation;

    adapter.lose();

    for (let turn = 0; turn < 20 && !(participant.isLinked && closes.length > 0); turn += 1) {
      await settled();
    }

    // * its connection closed, unclean; its name held again, by another incarnation
    expect([closes, participant.isLinked, transport.gauges().counts['names']]).toEqual([
      [false],
      true,
      1,
    ]);
    expect(hexadecimalOf(participant.incarnation ?? new Uint8Array())).not.toBe(
      hexadecimalOf(former ?? new Uint8Array())
    );

    const second = ada.client();

    await second.connect({ server: 'interop' });
    await settled();

    expect(
      transport.clients.map(({ connectionHandle }) => {
        return connectionHandle;
      })
    ).toEqual(['type=BROKER;participant=ada;ordinal=2']);

    await second.disconnect();
    await Promise.all([participant.stop(), ada.stop()]);
  });

  test('reports what reaches a name but a parcel and an OPEN that does not read, and drops in silence any other parcel there, a parcel at its inbox that names no connection, and anything but a GONE at a departure', async () => {
    const broker = createMemoryBroker();
    const participant = createBrokerParticipant({ adapter: broker.adapter({ id: 'server' }) });
    const transport = participant.server({ names: ['interop'] });
    const ada = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });
    const client = ada.client();
    const tester = await peerOf(broker, { id: 'tester' });
    const reported: string[] = [];
    const told: [string, string | undefined][] = [];

    participant.on('error', ({ message }) => {
      reported.push(message);
    });
    transport.on('error', ({ message }, connectionHandle) => {
      told.push([message, connectionHandle]);
    });
    await transport.start();
    await client.connect({ server: 'interop' });
    await settled();

    const open = writeParcel({
      acceptor: new Uint8Array(8),
      bound: 65_536,
      id: 'tester',
      incarnation: INCARNATION,
      kind: ParcelKind.OPEN,
      opener: HALF,
      sequence: 1,
    });
    // an OPEN of a layout to come whose id runs past its bytes, and one whose kept byte is not 0
    const cut = encodeParcel({
      acceptor: new Uint8Array(8),
      id: 'tester',
      kind: ParcelKind.OPEN,
      layout: 0xb2,
      opener: HALF,
      sequence: 1,
    }).slice(0, 31);
    const kept = open.slice();
    const ping = writeParcel({ acceptor: HALF, kind: ParcelKind.PING, opener: HALF, sequence: 2 });
    const unread = ping.slice();

    kept[3] = 1;
    unread[3] = 1;

    for (const payload of [Uint8Array.of(0xb1), cut, kept, ping, unread]) {
      await tester.adapter.publish({ payload, topic: NAME });
    }

    // at its inbox, an ACCEPT of a layout to come and a parcel that does not read, naming no pair
    for (const payload of [
      encodeParcel({
        acceptor: HALF,
        kind: ParcelKind.ACCEPT,
        layout: 0xb2,
        opener: HALF,
        sequence: 1,
      }),
      unread,
    ]) {
      await tester.adapter.publish({ payload, topic: ['bead', 'i', 'server'] });
    }

    // at a departure it subscribes, no parcel and a parcel but a GONE
    for (const payload of [Uint8Array.of(0xb1), ping]) {
      await tester.adapter.publish({ payload, topic: ['bead', 'd', 'ada'] });
    }

    await settled();

    const reports = [
      "a message to the name interop is no parcel: 1 byte, under a parcel's 28",
      'an OPEN to the name interop does not read, dropped: an OPEN whose id runs past its bytes',
      'an OPEN to the name interop does not read, dropped: a kept byte that is not 0',
    ];

    // * each reported by its participant, and by its server transport with no handle
    expect(reported).toEqual(reports);
    expect(told).toEqual(
      reports.map((message) => {
        return [message, undefined];
      })
    );
    expect([tester.heard, client.isOpen(), transport.clients.length]).toEqual([[], true, 1]);

    await client.disconnect();
    await Promise.all([participant.stop(), ada.stop()]);
  });

  test('drops and reports a message that holds retained, which says it was kept by isRetained', async () => {
    const broker = createMemoryBroker();
    const inner = broker.adapter({ id: 'server' });
    const wrapped = new Map<unknown, unknown>();
    // * an adapter written for 0.9.0: each message it hands on holds retained, false or true
    const adapter = Object.assign(Object.create(inner) as IBrokerAdapter, {
      off: (event: string, listener: (message: IBrokerMessage) => void) => {
        return inner.off(
          event as 'message',
          (wrapped.get(listener) ?? listener) as typeof listener
        );
      },
      on: (event: string, listener: (message: IBrokerMessage) => void) => {
        const holding =
          event === 'message'
            ? (message: IBrokerMessage) => {
                listener({ ...message, retained: false } as IBrokerMessage);
              }
            : listener;

        wrapped.set(listener, holding);

        return inner.on(event as 'message', holding);
      },
    });
    const participant = createBrokerParticipant({ adapter });
    const transport = participant.server({ names: ['interop'] });
    const tester = await peerOf(broker, { id: 'tester' });
    const reported = hearing(participant);
    const verdicts: unknown[] = [];

    participant.on('debug', ({ direction, verdict }) => {
      if (direction === 'rx') {
        verdicts.push(verdict);
      }
    });

    await transport.start();
    await tester.adapter.publish({
      payload: writeParcel({
        acceptor: new Uint8Array(8),
        bound: 65_536,
        id: 'tester',
        incarnation: INCARNATION,
        kind: ParcelKind.OPEN,
        opener: HALF,
        sequence: 1,
      }),
      topic: NAME,
    });
    await settled();

    // * no value of retained is read: an OPEN that holds it is no parcel, settled, and opens nothing
    expect(wordsOf(reported)).toEqual([
      'a broker message says it was kept by isRetained: one holding retained is no parcel',
    ]);
    expect(reported[0]).toBeInstanceOf(ProgrammerError);
    expect([tester.heard, transport.clients.length, inner.unsettled]).toEqual([[], 0, 0]);
    // * traced as a message that is no parcel while a debug listener watches
    expect(verdicts).toEqual(['no-parcel']);

    await participant.stop();
  });

  test('gives every part of an authentication the life of a credential, and none to a call that carries none (spec 15.22)', async () => {
    const procedure = { serviceId: 1, serviceRevision: 1, procedureId: 2, procedureName: 'echo' };
    const limits = { chunkBytes: 2_048 };
    for (const [size, parts] of [
      [100, 1],
      [1_800, 2],
      [9_000, 13],
    ] as const) {
      const broker = createMemoryBroker({ maximumMessageBytes: 1_024 });
      const adapter = broker.adapter({ id: 'client' });
      const lives: (number | undefined)[] = [];
      const recording = Object.assign(Object.create(adapter) as IBrokerAdapter, {
        publish: (publication: Parameters<IBrokerAdapter['publish']>[0]) => {
          const read = readParcel(publication.payload);
          if ('parcel' in read && read.parcel.kind === ParcelKind.DATA) {
            lives.push(publication.expiresAfter);
          }

          return adapter.publish(publication);
        },
      });
      await using participant = createBrokerParticipant({ adapter: recording, heartbeat: 30_000 });
      await using serving = createBrokerParticipant({
        adapter: broker.adapter({ id: 'server' }),
        heartbeat: 30_000,
      });
      const transport = serving.server({ names: ['interop'] });
      let verified = 0;
      await using server = createServer(
        { transport },
        {
          limits,
          credentials: {
            audiences: ['api'],
            verifyAccessToken: ({ token }) => {
              verified = token.length;

              return {
                aud: 'api',
                exp: Date.now() / 1000 + 600,
                iss: 'https://issuer.example',
                sub: 'ada',
              };
            },
          },
        }
      );
      await using client = createClient(
        { transport: participant.client() },
        {
          limits,
          accessToken: () => {
            return 'a'.repeat(size);
          },
        }
      );
      server.services.getRequestResolver(procedure, { serializer: PAYLOAD_CODECS.raw })(
        (request, response) => {
          return response(request.payload);
        }
      );
      await transport.start();
      await client.connect({ server: 'interop' });
      lives.length = 0;

      const request = client.services.getRequest(procedure, { serializer: PAYLOAD_CODECS.raw });
      const input = Uint8Array.of(42);
      await expect(request(input)).resolves.toEqual(input);
      expect(verified).toBe(size);
      expect(lives).toEqual([...Array<number>(parts).fill(60_000), undefined]);

      lives.length = 0;
      await expect(
        request(input, { credential: { scheme: CredentialScheme.NONE } })
      ).resolves.toEqual(input);
      expect(lives).toEqual([undefined]);
    }
  });

  test('gives no life to a publication of an adapter that offers none', async () => {
    const broker = createMemoryBroker();
    const peer = await peerOf(broker, { id: 'acceptor', isServing: true });
    const lives: (number | undefined)[] = [];
    const adapter = broker.adapter({
      capabilities: { groups: true, noSubscriber: true, will: true },
      id: 'ada',
    });
    const recorded = Object.assign(Object.create(adapter) as IBrokerAdapter, {
      publish: (publication: Parameters<IBrokerAdapter['publish']>[0]) => {
        lives.push(publication.expiresAfter);

        return adapter.publish(publication);
      },
    });
    const participant = createBrokerParticipant({ adapter: recorded, heartbeat: 30_000 });
    const client = participant.client();
    const connecting = client.connect({ server: 'interop', timeout: 10_000 });

    await settled();

    const open = peer.heard[0]?.parcel;

    if (open !== undefined) {
      await peer.adapter.publish({
        payload: acceptOf(open, { acceptor: HALF, id: 'acceptor' }),
        topic: ['bead', 'i', 'ada'],
      });
    }

    await connecting;
    // * its OPEN, its third leg, and a DATA that carries a credential: none with a life
    await client.send({ credential: 'Bearer token', data: Uint8Array.of(1) });
    await settled();
    expect(lives).toEqual([undefined, undefined, undefined]);
    await client.disconnect();
    await participant.stop();
  });

  test('a participant taken over reports it, connects no more, and fails each connect naming it until it is started again (spec 15.21)', async () => {
    const broker = createMemoryBroker();
    const peer = await peerOf(broker, { id: 'acceptor', isServing: true });
    const adapter = broker.adapter({ id: 'ada' });
    const clock = createTestClock();
    const participant = createBrokerParticipant({ adapter, clock, reconnect: { delay: 1_000 } });
    const client = participant.client();
    const reported: string[] = [];
    const closes: boolean[] = [];

    participant.on('error', ({ message }) => {
      reported.push(message);
    });
    client.on('close', (wasClean) => {
      closes.push(wasClean);
    });

    const connecting = client.connect({ server: 'interop' });

    await settled();

    const open = peer.heard[0]?.parcel;

    if (open !== undefined) {
      await peer.adapter.publish({
        payload: acceptOf(open, { acceptor: HALF, id: 'acceptor' }),
        topic: ['bead', 'i', 'ada'],
      });
    }

    await connecting;

    // a connect its link is taken over under fails, naming it
    const pending = participant
      .client()
      .connect({ server: 'interop' })
      .catch((reason: unknown) => {
        return reason;
      });

    await settled();
    adapter.takeOver();
    await settled();

    expect(await pending).toMatchObject({
      message: 'the link of ada was taken over by another link of its id as it connected',
      name: 'ConnectError',
    });
    // * each connection closed unclean, reported, and no link anew past its reconnection's delay
    expect(closes).toEqual([false]);
    expect(reported).toEqual(['the link of ada was taken over by another link of its id']);
    await clock.tickAsync(5_000);
    await settled();
    expect(participant.isLinked).toBe(false);
    expect(adapter.isLinked).toBe(false);
    await expect(participant.client().connect({ server: 'interop' })).rejects.toThrow(
      'the link of ada was taken over by another link of its id, and connects no more until it is started again'
    );
    expect(adapter.isLinked).toBe(false);

    // its application's start links it anew, as another incarnation
    const former = participant.incarnation;

    await participant.start();
    expect(participant.isLinked).toBe(true);
    expect(hexadecimalOf(participant.incarnation ?? new Uint8Array())).not.toBe(
      hexadecimalOf(former ?? new Uint8Array())
    );
    await participant.stop();
  });

  // ── a stop in place, its next link, and a dispose (spec 15.21) ──

  test("stops in place and starts again as another incarnation, its server transports' names served again and its listeners kept, no will gone (spec 15.21)", async () => {
    const broker = createMemoryBroker();
    const watching = await peerOf(broker, { id: 'watching' });
    const adapter = broker.adapter({ id: 'server' });
    const participant = createBrokerParticipant({ adapter });
    const transport = participant.server({ names: ['interop'] });
    const ada = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });
    const client = ada.client();
    const closes = { client: [] as boolean[], server: [] as boolean[] };

    await watching.adapter.subscribe(['bead', 'd', 'server']);
    transport.on('close', (wasClean) => {
      closes.server.push(wasClean);
    });
    client.on('close', (wasClean) => {
      closes.client.push(wasClean);
    });
    await transport.start();
    await client.connect({ server: 'interop' });
    await until(() => {
      return transport.clients.length === 1;
    }, 'its server told it open');

    const links = linkStatesOf(participant);
    const reported = hearing(participant);
    const former = participant.incarnation;

    await participant.stop();

    // * each connection closed with a CLOSE of 1001, unclean at both ends, its link ended, its name
    // held no more, its server's transport kept
    await until(() => {
      return closes.client.length === 1;
    }, 'its client told its close');
    expect(closes, 'closed with 1001').toEqual({ client: [false], server: [false] });
    expect([participant.isLinked, adapter.isLinked], 'its link ended').toEqual([false, false]);
    expect(transport.gauges().counts['names'], 'its name held no more').toBe(0);
    expect(participant.names.size, 'none held').toBe(0);
    expect(transport.isOpen(), "its server's transport kept").toBe(true);

    // * its next start: another incarnation, its name served again, each listener kept
    await participant.start();
    expect(participant.isLinked, 'linked anew').toBe(true);
    expect(
      hexadecimalOf(participant.incarnation ?? new Uint8Array()),
      'another incarnation'
    ).not.toBe(hexadecimalOf(former ?? new Uint8Array()));
    await until(() => {
      return transport.gauges().counts['names'] === 1;
    }, 'its name served again');

    const again = ada.client();

    await again.connect({ server: 'interop' });
    expect(again.isOpen(), 'served anew').toBe(true);
    expect(links, 'its trace heard on').toEqual(['stopped', 'up']);
    expect(wordsOf(reported), 'nothing reported').toEqual([]);
    await settled();
    expect(
      watching.heard.filter(({ topic }) => {
        return topic === 'bead/d/server';
      }),
      'no will gone'
    ).toEqual([]);
    await again.disconnect();
    await ada[Symbol.asyncDispose]();
    await participant[Symbol.asyncDispose]();
  });

  test("refuses a start while its stop is under way, and links anew at a start, a connect or a server's start once that stop settled (spec 15.21)", async () => {
    const broker = createMemoryBroker();
    const serving = createBrokerParticipant({ adapter: broker.adapter({ id: 'server' }) });

    await serving.server({ names: ['interop'] }).start();

    const holding = stopsHeldOf(broker.adapter({ id: 'ada' }));
    const participant = createBrokerParticipant({ adapter: holding.held });

    await participant.start();

    const incarnations = [hexadecimalOf(participant.incarnation ?? new Uint8Array())];

    // * a start while its stop is under way: its application's misuse, refused
    const stopping = participant.stop();

    await until(() => {
      return holding.releases.length === 1;
    }, "its adapter's stop held");

    const refused = participant.start();

    await expect(refused, 'a misuse').rejects.toBeInstanceOf(ProgrammerError);
    await expect(refused, 'its words').rejects.toThrow('the participant ada is stopping');

    // * a connect while its stop is under way fails, as one that stop overtook does
    await expect(
      participant.client().connect({ server: 'interop' }),
      'a connect as it stops'
    ).rejects.toThrow('the participant ada stopped as it connected');
    holding.releases.shift()?.();
    await stopping;
    expect(participant.isLinked, 'down').toBe(false);

    // * a connect once that stop settled, then a stop with no turn between them: that stop ends
    // what the connect would link
    const connecting = participant
      .client()
      .connect({ server: 'interop' })
      .catch((reason: unknown) => {
        return reason;
      });

    await stoppedOf(participant, holding);

    const overtaken = (await connecting) as Error;

    // * the stop's failure, with no cause, as on every side
    expect([overtaken.name, overtaken.message, overtaken.cause], 'the connect fails').toEqual([
      'ConnectError',
      'the participant ada stopped as it connected',
      undefined,
    ]);
    await settled();
    expect(participant.isLinked, 'linked by none').toBe(false);

    // * once that stop settled, a start links it anew
    await participant.start();
    expect(participant.isLinked, 'linked anew by a start').toBe(true);
    incarnations.push(hexadecimalOf(participant.incarnation ?? new Uint8Array()));

    // * so does a client's connect over it
    await stoppedOf(participant, holding);
    await participant.client().connect({ server: 'interop' });
    expect(participant.isLinked, 'linked anew by a connect').toBe(true);
    incarnations.push(hexadecimalOf(participant.incarnation ?? new Uint8Array()));

    // * and a server's start over it
    await stoppedOf(participant, holding);
    await participant.server({ names: ['own'] }).start();
    expect(participant.isLinked, "linked anew by a server's start").toBe(true);
    expect([...participant.names], 'its name served').toEqual(['own']);
    incarnations.push(hexadecimalOf(participant.incarnation ?? new Uint8Array()));
    expect(new Set(incarnations).size, 'each link another incarnation').toBe(4);
    await stoppedOf(participant, holding);
    await participant[Symbol.asyncDispose]();
    await serving[Symbol.asyncDispose]();
  });

  test('refuses a start once disposed, lets its adapter go, and disposes once, stopping it first (spec 15.21)', async () => {
    const broker = createMemoryBroker();
    const ada = broker.adapter({ id: 'ada' });
    const log: string[] = [];
    const participant = createBrokerParticipant({ adapter: listenedOf(loggedOf(ada, log), log) });
    const links = linkStatesOf(participant);

    await participant.start();
    expect(log, 'its adapter heard').toEqual([
      'on message',
      'on down',
      'start, its will to bead/d/ada',
      'subscribe bead/i/ada',
    ]);

    // * two disposes: one stop of its adapter, then its listeners let go of, once
    await Promise.all([participant[Symbol.asyncDispose](), participant[Symbol.asyncDispose]()]);
    expect(log.slice(4), 'stopped first, then let go of, once').toEqual([
      'stop',
      'off message',
      'off down',
    ]);
    expect([participant.isLinked, ada.isLinked], 'neither linked').toEqual([false, false]);

    // * a start once disposed: its application's misuse, refused before anything moves
    const refused = participant.start();

    await expect(refused, 'a misuse').rejects.toBeInstanceOf(ProgrammerError);
    await expect(refused, 'its words').rejects.toThrow('the participant ada is disposed');

    // * a stop or a dispose after it settles with it, nothing asked of its adapter, nothing told
    await participant.stop();
    await participant[Symbol.asyncDispose]();
    await settled();
    expect(log, 'nothing more asked').toHaveLength(7);
    expect(links, 'its stop told once').toEqual(['up', 'stopped']);
  });

  // decision 0003
  test('asks its adapter once for a stop or a dispose its adapter makes of it meanwhile, every one settling', async () => {
    for (const how of ['stop', 'dispose'] as const) {
      const broker = createMemoryBroker();
      const ada = broker.adapter({ id: 'ada' });
      const asked = { stop: 0, unsubscribe: 0 };
      let within: Promise<void> | undefined;
      const end = (): Promise<void> => {
        return how === 'stop' ? participant.stop() : participant[Symbol.asyncDispose]();
      };
      const adapter = Object.assign(Object.create(ada) as IBrokerAdapter, {
        stop: () => {
          asked.stop += 1;

          return ada.stop();
        },
        unsubscribe: (topic: BrokerTopic) => {
          asked.unsubscribe += 1;
          // ! once alone: with nothing kept, each would make another
          within ??= asked.unsubscribe === 1 ? end() : undefined;

          return ada.unsubscribe(topic);
        },
      });
      const participant = createBrokerParticipant({ adapter });

      await participant.server({ names: ['interop'] }).start();

      const first = end();

      // * the one promise, so what settles one settles the other
      expect(within, how).toBe(first);

      const settling = outcomeOf(first);

      await expect
        .poll(() => {
          return settling.isSettled;
        }, how)
        .toBe(true);
      expect(settling.error, how).toBeUndefined();
      expect(asked, how).toEqual({ stop: 1, unsubscribe: 1 });
      await participant[Symbol.asyncDispose]();
    }
  });

  test('refuses a start made within its stop, by its adapter as a name is let go or by a listener told of a close (spec 15.21)', async () => {
    for (const where of ['unsubscribe', 'close'] as const) {
      const broker = createMemoryBroker();
      const ada = broker.adapter({ id: 'ada' });
      let isArmed = false;
      let starts = 0;
      let within: Promise<void> | undefined;
      const startWithin = (): void => {
        if (isArmed) {
          isArmed = false;
          within = participant.start();
          within.catch(noop);
        }
      };
      const adapter = Object.assign(Object.create(ada) as IBrokerAdapter, {
        start: (startOptions?: Parameters<IBrokerAdapter['start']>[0]) => {
          starts += 1;

          return ada.start(startOptions);
        },
        unsubscribe: (topic: BrokerTopic) => {
          if (where === 'unsubscribe') {
            startWithin();
          }

          return ada.unsubscribe(topic);
        },
      });
      const participant = createBrokerParticipant({ adapter });
      const server = participant.server({ names: ['interop'] });

      await server.start();

      const peer = createBrokerParticipant({ adapter: broker.adapter({ id: 'bob' }) });

      await peer.client().connect({ server: 'interop' });
      server.on('close', () => {
        if (where === 'close') {
          startWithin();
        }
      });
      isArmed = true;
      await participant.stop();
      expect(isArmed, `made within ${where}`).toBe(false);

      const refused = outcomeOf(within ?? Promise.resolve());

      await settled();
      expect(refused.error, where).toBeInstanceOf(ProgrammerError);
      expect(refused.error?.message, where).toBe('the participant ada is stopping');
      expect([participant.isLinked, starts], where).toEqual([false, 1]);
      await participant[Symbol.asyncDispose]();
      await peer[Symbol.asyncDispose]();
    }
  });

  // spec 15.21
  test('lets a start be made once a stop of it settled, its adapter throwing at once as a parcel of that stop is handed to it', async () => {
    // * a link that is up, one whose name awaits its broker's word, then one a number of microtasks
    // past that word, which reads the stop's mark at one of them
    for (const at of ['up', 'as it links anew', ...Array.from({ length: 16 }).keys()]) {
      const when = String(at);
      const broker = createMemoryBroker();
      const ada = broker.adapter({ id: 'ada' });
      const granted = Promise.withResolvers<void>();
      let isHeld = false;
      let isHolding = false;
      let isThrowing = false;
      let thrown = 0;
      const adapter = Object.assign(Object.create(ada) as IBrokerAdapter, {
        publish: (publication: Parameters<IBrokerAdapter['publish']>[0]) => {
          if (isThrowing) {
            thrown += 1;

            throw new Error('no publish');
          }

          return ada.publish(publication);
        },
        subscribe: async (
          topic: BrokerTopic,
          subscribeOptions?: Parameters<IBrokerAdapter['subscribe']>[1]
        ) => {
          await ada.subscribe(topic, subscribeOptions);

          if (isHolding && topic.includes('interop')) {
            isHeld = true;
            await granted.promise;
          }
        },
      });
      const participant = createBrokerParticipant({ adapter, reconnect: { delay: 0 } });
      const peer = createBrokerParticipant({ adapter: broker.adapter({ id: 'bob' }) });

      await participant.server({ names: ['interop'] }).start();
      await peer.start();

      // * its CLOSE handed over by a link that is up; by one that comes up, the REFUSE of an OPEN held
      if (at !== 'up') {
        isHolding = true;
        ada.lose();
        await until(() => {
          return isHeld;
        }, 'its name asked again');
      }

      const connected = outcomeOf(peer.client().connect({ server: 'interop' }));

      if (at === 'up') {
        await until(() => {
          return connected.isSettled;
        }, 'its connection');
      }

      await settled();

      if (typeof at === 'number') {
        granted.resolve();

        for (let count = 0; count < at; count += 1) {
          await Promise.resolve();
        }
      }

      isThrowing = true;

      const stopping = participant.stop();

      // ! within the same turn: a link up by now would throw of its own
      isThrowing = false;
      await stopping.catch(noop);
      granted.resolve();
      await settled();

      const started = outcomeOf(participant.start());

      await settled();
      expect(thrown, when).toBe(1);
      expect(started.error, when).toBeUndefined();
      expect([started.isSettled, participant.isLinked], when).toEqual([true, true]);
      await peer[Symbol.asyncDispose]();
    }
  });

  // decision 0003
  test("gives what its adapter's stop fails with, by a stop and by a dispose, each time", async () => {
    for (const how of ['stop', 'dispose'] as const) {
      const ada = createMemoryBroker().adapter({ id: 'ada' });
      const adapter = Object.assign(Object.create(ada) as IBrokerAdapter, {
        stop: async () => {
          await ada.stop();

          throw new Error('no stop');
        },
      });
      const participant = createBrokerParticipant({ adapter });
      const end = (): Promise<void> => {
        return how === 'stop' ? participant.stop() : participant[Symbol.asyncDispose]();
      };

      await participant.start();

      for (const settling of [outcomeOf(end()), outcomeOf(end())]) {
        await expect
          .poll(() => {
            return settling.isSettled;
          }, how)
          .toBe(true);
        expect(settling.error?.message, how).toBe('no stop');
      }
    }
  });

  test('attributes to its stop what that stop ended, though a start follows it at once, and lets the next link stand (spec 15.21)', async () => {
    const broker = createMemoryBroker();
    const serving = createBrokerParticipant({ adapter: broker.adapter({ id: 'server' }) });

    await serving.server({ names: ['interop'] }).start();

    const ada = broker.adapter({ id: 'ada' });
    const holding = heldOf(ada);
    const participant = createBrokerParticipant({ adapter: holding.held, reconnects: false });
    const reported = hearing(participant);
    const waiting = participant.client();
    const again = participant.client();

    holding.holding.isHolding = false;
    await again.connect({ server: 'interop' });
    ada.lose();
    await until(() => {
      return reported.length > 0 && again.isClosed();
    }, 'its link down, its client closed');
    holding.holding.isHolding = true;

    // a link's start, a connect awaiting it and a client's reconnection in flight, its start held
    const caught = (pending: Promise<unknown>): Promise<unknown> => {
      return pending.catch((reason: unknown) => {
        return reason;
      });
    };
    const starting = caught(participant.start());

    await until(() => {
      return holding.releases.length === 1;
    }, 'its start held');

    const ended: string[] = [];
    const connecting = caught(waiting.connect({ server: 'interop' })).finally(() => {
      ended.push('connect');
    });
    const reconnecting = caught(again.reconnect({ delay: 60_000 })).finally(() => {
      ended.push('reconnection');
    });

    await settled();

    const stopping = participant.stop();

    // * the connect and the reconnection end at once, its start held still
    await until(() => {
      return ended.length === 2;
    }, 'each ended');
    holding.releases.shift()?.();
    await stopping;

    // ! a start, with no turn between it and the stop's end
    const restarting = participant.start();

    await until(() => {
      return holding.releases.length === 1;
    }, 'its next start held');
    holding.releases.shift()?.();
    await restarting;

    // * each told as the stop's, though a start followed it at once
    expect(await starting, 'its start').toMatchObject({
      message: 'the participant ada stopped as it started',
    });
    expect(await connecting, 'the connect').toMatchObject({
      message: 'the participant ada stopped as it connected',
      name: 'ConnectError',
    });

    const reconnected = await reconnecting;

    expect(reconnected, 'the reconnection cancelled').toBeInstanceOf(CancelError);
    expect(reconnected, 'its stop its cause').toMatchObject({
      cause: { message: 'the participant ada stopped' },
      message: 'the reconnection was cancelled',
    });

    // * the next link stands: linked, and a connect goes through it
    await settled();
    expect(participant.isLinked, 'linked').toBe(true);
    await waiting.connect({ server: 'interop' });
    expect(waiting.isOpen(), 'open').toBe(true);
    expect(wordsOf(reported), 'its loss alone reported').toEqual(['the link of ada went down']);
    await participant[Symbol.asyncDispose]();
    await serving[Symbol.asyncDispose]();
  });

  test("sends each connection's CLOSE of 1001 before its adapter's DISCONNECT, past its broker's Receive Maximum (spec 15.21)", async () => {
    await using scripted = await scriptedServerOf({ connectTimeout: 5_000, count: 3 });

    // * its broker holds its PUBACKs as the stop begins, as one a round trip away does, then gives
    // them: each CLOSE goes before the DISCONNECT, one at a time at a Receive Maximum of 1
    scripted.acknowledging.isAcknowledging = false;

    const from = scripted.seen.length;
    const stopping = scripted.participant.stop();

    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
    expect(
      scripted.seen.slice(from),
      'its name let go, then one CLOSE alone, its PUBACK held'
    ).toEqual(['UNSUBSCRIBE bead/s/interop', 'PUBLISH bead/i/c1 CLOSE 1001']);
    scripted.acknowledging.isAcknowledging = true;
    scripted.acknowledgeHeld();
    await stopping;
    await until(() => {
      return scripted.seen.at(-1) === 'DISCONNECT 0x00';
    }, 'its DISCONNECT read');
    expect(
      scripted.seen.slice(from),
      'its name, each CLOSE, its inbox, then the DISCONNECT'
    ).toEqual([
      'UNSUBSCRIBE bead/s/interop',
      'PUBLISH bead/i/c1 CLOSE 1001',
      'PUBLISH bead/i/c2 CLOSE 1001',
      'PUBLISH bead/i/c3 CLOSE 1001',
      'UNSUBSCRIBE bead/i/srv',
      'DISCONNECT 0x00',
    ]);
    await scripted.participant[Symbol.asyncDispose]();
  });

  test('resets at its next link each peer whose CLOSE its broker did not take as it stopped (spec 15.21)', async () => {
    await using scripted = await scriptedServerOf({ connectTimeout: 500, count: 2 });

    // * the CLOSE of the first its broker takes; the second's it never answers, past the stop's
    // connectTimeout
    scripted.acknowledging.isAcknowledging = false;
    scripted.acknowledging.answers = 1;

    const from = scripted.seen.length;

    await scripted.participant.stop();
    expect(scripted.seen.slice(from), 'each CLOSE, the second unanswered').toEqual([
      'UNSUBSCRIBE bead/s/interop',
      'PUBLISH bead/i/c1 CLOSE 1001',
      'PUBLISH bead/i/c2 CLOSE 1001',
      'UNSUBSCRIBE bead/i/srv',
      'DISCONNECT 0x00',
    ]);

    scripted.acknowledging.isAcknowledging = true;

    // * an attempt that fails before its up, its inbox refused: no RESET goes, each kept for the
    // next link that tells up
    const failed = scripted.seen.length;

    scripted.subscribing.refuses.push('bead/i/srv');
    await expect(scripted.relinked(), 'its start failed').rejects.toThrow(
      'the broker of srv refused the subscription to bead/i/srv'
    );
    await until(() => {
      return scripted.seen.slice(failed).includes('DISCONNECT 0x00');
    }, "that attempt's DISCONNECT read");
    expect(scripted.seen.slice(failed), 'no RESET').toEqual([
      'SUBSCRIBE bead/i/srv',
      'DISCONNECT 0x00',
    ]);

    // * its next link, its name's SUBACK held while the second opens a new pair: its ACCEPT, then
    // the RESET of its old pair, on its inbox, nothing before them nor between them
    const formerAcceptor = scripted.accepts.get('bead/i/c2') ?? new Uint8Array(8);
    const formerOpener = Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 2);
    const newOpener = Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0x12);
    const next = scripted.seen.length;
    const readFrom = scripted.read.length;
    let opens = 0;

    scripted.participant.on('debug', (event) => {
      if (event.direction === 'rx' && event.kind === 'OPEN') {
        opens += 1;
      }
    });
    scripted.subscribing.holds.push('bead/s/interop');

    const relinking = scripted.relinked();

    await until(() => {
      return scripted.subacks.length === 1;
    }, "its name's SUBACK held");
    scripted.links.at(-1)?.send({
      cmd: 'publish',
      dup: false,
      messageId: 900,
      payload: Buffer.from(
        writeParcel({
          acceptor: new Uint8Array(8),
          bound: 65_536,
          flags: 0,
          id: 'c2',
          incarnation: INCARNATION,
          kind: ParcelKind.OPEN,
          opener: newOpener,
          sequence: 1,
        })
      ),
      qos: 1,
      retain: false,
      topic: 'bead/s/interop',
    });
    await until(() => {
      return opens === 1;
    }, 'its OPEN read');
    scripted.subscribing.holds.length = 0;
    scripted.subacks.shift()?.();
    await relinking;

    const toSecond = () => {
      return scripted.read.slice(readFrom).filter(({ topic }) => {
        return topic === 'bead/i/c2';
      });
    };

    await until(() => {
      return toSecond().length >= 2;
    }, 'two parcels read on its inbox');
    await new Promise((resolve) => {
      setTimeout(resolve, 200);
    });
    expect(
      toSecond()
        .slice(0, 2)
        .map(({ parcel }) => {
          return {
            acceptor: parcel?.kind === ParcelKind.RESET ? hexadecimalOf(parcel.acceptor) : '',
            kind: KIND_NAMES[parcel?.kind ?? -1],
            opener: hexadecimalOf(parcel?.opener ?? new Uint8Array(0)),
          };
        }),
      'the ACCEPT of its new pair, then the RESET of its old one'
    ).toEqual([
      { acceptor: '', kind: 'ACCEPT', opener: hexadecimalOf(newOpener) },
      {
        acceptor: hexadecimalOf(formerAcceptor),
        kind: 'RESET',
        opener: hexadecimalOf(formerOpener),
      },
    ]);
    expect(scripted.seen.slice(next), 'its link, then a RESET of the second alone').toEqual([
      'SUBSCRIBE bead/i/srv',
      'SUBSCRIBE bead/s/interop',
      'PUBLISH bead/i/c2 ACCEPT',
      'PUBLISH bead/i/c2 RESET',
    ]);

    // * a stop and a start again: none left to reset
    await scripted.participant.stop();

    const last = scripted.seen.length;

    await scripted.relinked();
    await new Promise((resolve) => {
      setTimeout(resolve, 200);
    });
    expect(
      scripted.seen.slice(last).filter((line) => {
        return line.includes('RESET');
      }),
      'no RESET again'
    ).toEqual([]);
    expect(scripted.subacks, 'no SUBACK left held').toEqual([]);
    await scripted.participant[Symbol.asyncDispose]();
  });

  // ── a stop that lets each name go first (spec 15.18, 15.21) ──

  test("a participant's stop lets each name go and closes each connection with 1001 at its call, then stops its adapter once its broker let each go, each served again at its next link (spec 15.21)", async () => {
    const broker = createMemoryBroker();
    const letting = lettingOf(broker.adapter({ id: 'server' }));
    const { clients, participant, server, told } = await lettingServerOf(broker, letting);
    const from = letting.log.length;
    let isStopped = false;
    const stopping = participant.stop().then(() => {
      isStopped = true;
    });

    // * in its turn, its name's unsubscription, then its CLOSE: its link down, its connection
    // forgotten, nothing handed on after its call, its adapter up
    expect(letting.log.slice(from), "its name's unsubscription, then its CLOSE").toEqual([
      'unsubscribe bead/s/interop',
      'publish bead/i/client',
    ]);
    expect(participant.isLinked, 'down from its call').toBe(false);
    expect(server.gauges().counts['connections'], 'its connection forgotten').toBe(0);
    await until(() => {
      return told.closes.length === 1;
    }, 'its client told its close');
    expect(told.closes, 'with 1001').toEqual([false]);
    expect(told.messages, 'nothing handed on').toBe(0);
    await settled();
    expect(isStopped, "awaiting its broker's word").toBe(false);

    // * its adapter stopped once its broker let its name go
    letting.unsubscribes.shift()?.settle();
    await stopping;
    expect(letting.log.slice(from), "then its adapter's stop").toEqual([
      'unsubscribe bead/s/interop',
      'publish bead/i/client',
      'stop',
    ]);
    expect(participant.names.size, 'none held').toBe(0);

    // * served again at its next link
    await participant.start();
    await until(() => {
      return server.gauges().counts['names'] === 1;
    }, 'served again');

    const disposing = participant[Symbol.asyncDispose]();

    await until(() => {
      return letting.unsubscribes.length === 1;
    }, 'let go of again');
    letting.unsubscribes.shift()?.settle();
    await disposing;
    await clients[Symbol.asyncDispose]();
  });

  test('refuses 503 an OPEN that comes while its stop lets its names go, its adapter up (spec 15.18, 15.21)', async () => {
    const broker = createMemoryBroker();
    const letting = lettingOf(broker.adapter({ id: 'server' }));
    const { clients, participant, told } = await lettingServerOf(broker, letting);
    const late = await peerOf(broker, { id: 'late' });
    const stopping = participant.stop();

    // * its broker holds its name still: the OPEN reaches it, and is refused 503, its adapter up
    const opener = Uint8Array.of(0xa4, 0, 0, 0, 0, 0, 0, 4);

    await expect(
      late.adapter.publish({
        payload: writeParcel({
          acceptor: new Uint8Array(8),
          bound: 65_536,
          flags: 0,
          id: 'late',
          incarnation: INCARNATION,
          kind: ParcelKind.OPEN,
          opener,
          sequence: 1,
        }),
        topic: NAME,
      }),
      'its broker holds its name'
    ).resolves.toBe(BROKER_PUBLISHED.TAKEN);
    await until(() => {
      return late.heard.length > 0;
    }, 'the OPEN answered');
    expect(
      late.heard.map(({ parcel }) => {
        return [parcel?.kind, hexadecimalOf(parcel?.opener ?? new Uint8Array()), parcel?.status];
      }),
      'refused 503'
    ).toEqual([[ParcelKind.REFUSE, hexadecimalOf(opener), 503]]);
    expect(told.refusals, 'told').toEqual([['late', 503, 'busy']]);
    expect(told.opened, 'no connection told').toBe(1);
    letting.unsubscribes.shift()?.settle();
    await stopping;
    await late.adapter.stop();
    await participant[Symbol.asyncDispose]();
    await clients[Symbol.asyncDispose]();
  });

  test('refuses 503 an OPEN to a name whose server has not started (spec 15.18, 15.21)', async () => {
    const broker = createMemoryBroker();
    const adapter = broker.adapter({ id: 'server' });
    await using participant = createBrokerParticipant({ adapter });
    const server = participant.server({ names: ['interop'] });
    const late = await peerOf(broker, { id: 'late' });
    const opener = Uint8Array.of(0xa4, 0, 0, 0, 0, 0, 0, 4);
    let opened = 0;

    server.on('connection', () => {
      opened += 1;
    });
    await participant.start();
    // * its broker holds the name, as one its last run left there
    await adapter.subscribe(NAME);
    await expect(
      late.adapter.publish({
        payload: writeParcel({
          acceptor: new Uint8Array(8),
          bound: 65_536,
          flags: 0,
          id: 'late',
          incarnation: INCARNATION,
          kind: ParcelKind.OPEN,
          opener,
          sequence: 1,
        }),
        topic: NAME,
      }),
      'its broker hands the name the OPEN'
    ).resolves.toBe(BROKER_PUBLISHED.TAKEN);
    await until(() => {
      return late.heard.length > 0;
    }, 'the OPEN answered');
    expect(
      late.heard.map(({ parcel }) => {
        return [parcel?.kind, hexadecimalOf(parcel?.opener ?? new Uint8Array()), parcel?.status];
      }),
      'refused 503'
    ).toEqual([[ParcelKind.REFUSE, hexadecimalOf(opener), 503]]);
    expect(opened, 'no connection told').toBe(0);
    await late.adapter.stop();
  });

  test('lets go at its stop a name whose subscription is under way (spec 15.21)', async () => {
    const broker = createMemoryBroker();
    const letting = lettingOf(broker.adapter({ id: 'server' }));

    letting.holding.isHoldingSubscribes = true;
    letting.holding.isHoldingUnsubscribes = false;
    letting.holding.isHoldingStops = true;

    const participant = createBrokerParticipant({ adapter: letting.held });
    const names = namesOf(participant);
    const asking = await peerOf(broker, { id: 'asking' });

    await participant.start();

    const server = participant.server({ names: ['interop'] });
    const starting = server.start().catch((reason: unknown) => {
      return reason;
    });

    await until(() => {
      return letting.grants.length === 1;
    }, 'its name asked of its broker');

    // * asked, unanswered: its stop lets it go all the same, its broker's word on it coming after
    const from = letting.log.length;
    const stopping = participant.stop();

    expect(letting.log.slice(from), 'its name let go of').toEqual(['unsubscribe bead/s/interop']);
    letting.grants.shift()?.();
    await until(() => {
      return letting.stops.length === 1;
    }, "its adapter's stop held");
    await expect(
      asking.adapter.publish({ payload: Uint8Array.of(0), topic: NAME }),
      "let go before its adapter's stop"
    ).resolves.toBe(BROKER_PUBLISHED.NO_SUBSCRIBER);
    expect(participant.names.size, 'never held').toBe(0);
    expect(
      names.filter((each) => {
        return each.endsWith(' held');
      }),
      'never told held'
    ).toEqual([]);
    letting.stops.shift()?.();
    await stopping;
    await starting;
    await asking.adapter.stop();
    letting.holding.isHoldingStops = false;
    await participant[Symbol.asyncDispose]();
  });

  test('reports a name its broker refuses to let go at its stop, keeps it held, and stops all the same (spec 15.21)', async () => {
    const broker = createMemoryBroker();
    const letting = lettingOf(broker.adapter({ id: 'server' }));
    const { clients, participant, server } = await lettingServerOf(broker, letting);
    const reported = hearing(participant);
    const names = namesOf(participant);

    letting.holding.isHoldingStops = true;

    const stopping = participant.stop();

    letting.unsubscribes
      .shift()
      ?.refuse(new GenericError('its broker refused to let bead/s/interop go: 0x80'));

    // * reported, held still, and its adapter stopped all the same
    await until(() => {
      return letting.stops.length === 1;
    }, "its adapter's stop held");
    expect(wordsOf(reported), 'reported').toEqual([
      'its broker refused to let bead/s/interop go: 0x80',
    ]);
    expect([...participant.names], 'held still').toEqual(['interop']);
    expect(server.gauges().counts['names'], 'counted').toBe(1);
    expect(names, 'told nothing').toEqual([]);
    letting.stops.shift()?.();
    await stopping;

    // * its stopped clears it
    expect(participant.names.size, 'none held once stopped').toBe(0);
    expect(server.gauges().counts['names'], 'none counted').toBe(0);
    letting.holding.isHoldingStops = false;
    await participant[Symbol.asyncDispose]();
    await clients[Symbol.asyncDispose]();
  });

  test('reports a name its broker refuses as it links anew, leaves it unheld, and keeps its link (spec 15.21)', async () => {
    const broker = createMemoryBroker();
    const inner = broker.adapter({ id: 'server' });
    let asked = 0;
    const refusing = Object.assign(Object.create(inner) as IBrokerAdapter, {
      subscribe: (topic: BrokerTopic, options?: Parameters<IBrokerAdapter['subscribe']>[1]) => {
        // * its name served at its first link, refused at the next
        if (topic[1] === 's') {
          asked += 1;

          if (asked > 1) {
            return Promise.reject(
              new GenericError('its broker refused the subscription to bead/s/interop: 0x87')
            );
          }
        }

        return inner.subscribe(topic, options);
      },
    });
    const participant = createBrokerParticipant({ adapter: refusing, reconnect: { delay: 0 } });
    const server = participant.server({ names: ['interop'] });
    const other = participant.server({ names: ['echo'] });
    const reported = hearing(server);
    const elsewhere = [participant, other].map(hearing);

    await server.start();
    expect([...participant.names], 'served').toEqual(['interop']);
    inner.lose();
    await until(() => {
      return reported.length > 0;
    }, 'its refusal reported');
    expect(wordsOf(reported), 'reported').toEqual([
      'the name interop is not served: its broker refused the subscription to bead/s/interop: 0x87',
    ]);
    expect(elsewhere, 'by its own server alone').toEqual([[], []]);
    expect([participant.isLinked, [...participant.names]], 'linked, unheld').toEqual([true, []]);
    await participant.stop();
  });

  test('reports a name whose adapter throws as it is asked to let it go at its stop, as one that refuses, and stops all the same (spec 15.21)', async () => {
    const broker = createMemoryBroker();
    const letting = lettingOf(broker.adapter({ id: 'server' }));
    const { clients, participant } = await lettingServerOf(broker, letting);
    const reported = hearing(participant);

    const { unsubscribe } = letting.held;

    // * its name's alone: what else it lets go, it lets go as it would
    letting.held.unsubscribe = (topic) => {
      if (topic[1] === 's') {
        throw new GenericError('an adapter that throws as it is asked');
      }

      return unsubscribe(topic);
    };
    await participant.stop();
    expect(wordsOf(reported), 'reported').toEqual(['an adapter that throws as it is asked']);
    expect([participant.isLinked, participant.names.size], 'stopped').toEqual([false, 0]);
    await participant[Symbol.asyncDispose]();
    await clients[Symbol.asyncDispose]();
  });

  test('tells nothing of a name its link lost as it stopped (spec 15.21)', async () => {
    const broker = createMemoryBroker();
    const inner = broker.adapter({ id: 'server' });
    const letting = lettingOf(inner);
    const { clients, participant } = await lettingServerOf(broker, letting);
    const reported = hearing(participant);
    const names = namesOf(participant);

    letting.holding.isHoldingStops = true;

    const stopping = participant.stop();

    // * its link lost as it lets its name go: what fails then is that loss, reported by none
    inner.lose();
    await settled();
    letting.unsubscribes
      .shift()
      ?.refuse(new GenericError('the UNSUBACK of bead/s/interop never came'));
    await until(() => {
      return letting.stops.length === 1;
    }, "its adapter's stop held");
    expect(wordsOf(reported), 'nothing reported').toEqual([]);
    expect(names, 'told nothing').toEqual([]);
    letting.stops.shift()?.();
    await stopping;
    expect(participant.names.size, 'none held once stopped').toBe(0);
    expect(wordsOf(reported), 'nothing reported once stopped').toEqual([]);

    // * its link lost as it lets its name go, its broker letting it go after: told nothing all the
    // same, and held until its stop settles
    await participant.start();
    await until(() => {
      return participant.names.size === 1;
    }, 'its name held at its next link');
    names.length = 0;

    const restopping = participant.stop();

    await until(() => {
      return letting.unsubscribes.length === 1;
    }, 'its name let go of again');
    inner.lose();
    await settled();
    letting.unsubscribes.shift()?.settle();
    await until(() => {
      return letting.stops.length === 1;
    }, "its adapter's stop held again");
    expect(names, 'told nothing, let go').toEqual([]);
    expect(participant.names.size, 'held until its stop settles').toBe(1);
    letting.stops.shift()?.();
    await restopping;
    expect(participant.names.size, 'none held once stopped again').toBe(0);
    expect(wordsOf(reported), 'nothing reported, let go').toEqual([]);
    letting.holding.isHoldingStops = false;
    await participant[Symbol.asyncDispose]();
    await clients[Symbol.asyncDispose]();
  });

  // ── a name its server's transport lets go, against its broker's words (spec 15.18, 15.21) ──

  test("reports no name its broker refuses to let go as its server's transport stops once its link was lost (spec 15.21)", async () => {
    for (const [isLost, error] of [
      [true, REFUSED],
      [true, PAST_BOUND],
      [false, REFUSED],
      [false, PAST_BOUND],
    ] as const) {
      const what = `${isLost ? 'its link lost' : 'no loss'}, ${error.message}`;
      const control = createNameControl();
      const controlled = await controlledOf(control);
      const traced = tracedOf(controlled.participant);

      try {
        const from = controlled.told.length;

        control.isHoldingUnsubscribes = true;

        const stopping = controlled.server.stop();

        await untilHolds(() => {
          return control.unsubscribes.length === 1;
        });

        if (isLost) {
          // * its lost link's refusal comes once the next link is up
          controlled.adapter.lose();
          await untilHolds(() => {
            return controlled.told.slice(from).includes('link up');
          });
        }

        control.unsubscribes[0]?.refuse(error);
        await stopping;
        await settled();

        const reported = isLost ? [] : [error.message];

        expect(wordsOf(controlled.reported), what).toEqual(reported);
        expect(controlled.served.reported, what).toEqual(reported);
        expect(
          traced.map(({ report }) => {
            return report;
          }),
          what
        ).toEqual(reported);
        expect(controlled.participant.isLinked, what).toBe(true);
        expect(controlled.told.slice(from), what).toEqual(
          isLost ? ['link down', 'link up'] : ['report']
        );
      } finally {
        passAll(control);
        await controlled.participant.stop();
      }
    }
  });

  test("reports once a name its broker refuses to let go as its server's transport stops, keeps it held as its connections end, and lets it go at its participant's stop (spec 15.21)", async () => {
    for (const leg of ['no connection', 'one connection open', 'in a group'] as const) {
      const control = createNameControl();
      const controlled = await controlledOf(control, { isGroup: leg === 'in a group' });
      const client =
        leg === 'one connection open' ? await connectedOf(controlled.broker, 'client') : undefined;
      const late =
        leg === 'in a group' ? await peerOf(controlled.broker, { id: 'late' }) : undefined;

      try {
        await untilHolds(() => {
          return controlled.served.opened === (client === undefined ? 0 : 1);
        });

        const from = controlled.told.length;
        const asked = askedOf(control, 'unsubscribe');

        // * every let-go its server's transport asks refused
        control.refusing = REFUSED;
        await controlled.server.stop();
        await settled();
        expect(holdingOf(controlled), `${leg}: held after its stop`).toEqual({
          gauge: 1,
          names: ['interop'],
        });

        if (client !== undefined) {
          await untilHolds(() => {
            return controlled.served.closed === 1;
          });
          await settled();
          expect(holdingOf(controlled), `${leg}: held as its connection ended`).toEqual({
            gauge: 1,
            names: ['interop'],
          });
        }

        if (late !== undefined) {
          // * an OPEN its broker hands the name: dropped, its let-go asked once more
          await openFrom(late, { id: 'late', opener: HALF });
          await untilHolds(() => {
            return askedOf(control, 'unsubscribe') === asked + 2;
          });
          expect(late.heard, leg).toEqual([]);
        }

        expect(askedOf(control, 'unsubscribe') - asked, `${leg}: its asks`).toBe(
          late === undefined ? 1 : 2
        );
        expect(wordsOf(controlled.reported), `${leg}: reported once`).toEqual([REFUSED.message]);
        expect(holdingOf(controlled), `${leg}: held still`).toEqual({
          gauge: 1,
          names: ['interop'],
        });

        // * its participant's stop asks once more, and lets it go
        control.refusing = undefined;
        await controlled.participant.stop();
        expect(askedOf(control, 'unsubscribe') - asked, `${leg}: asked at its stop`).toBe(
          late === undefined ? 2 : 3
        );
        expect(
          controlled.told.slice(from).filter((each) => {
            return each !== 'CLOSE';
          }),
          `${leg}: told`
        ).toEqual(['report', 'interop let go', 'link stopped']);
        expect([...controlled.participant.names], `${leg}: cleared`).toEqual([]);
      } finally {
        passAll(control);
        await late?.adapter.stop();
        await client?.participant.stop();
        await controlled.participant.stop();
      }
    }
  });

  test('asks its broker for no name again once its stop let them go, though its CLOSEs bring its full group back under maximumConnections (spec 15.18, 15.21)', async () => {
    const control = createNameControl();
    const controlled = await controlledOf(control, { maximumConnections: 1 });
    const client = await connectedOf(controlled.broker, 'client');
    const { promise: stopping, resolve: freeStop } = Promise.withResolvers<void>();

    try {
      // * its full group's let-go answered before the stop: one still held would keep back a name
      // asked again, and hide it
      await untilHolds(() => {
        return controlled.participant.names.size === 0 && controlled.served.opened === 1;
      });

      const asked = askedOf(control, 'subscribe');

      control.stopping = stopping;

      const stopped = outcomeOf(controlled.participant.stop());

      await silence();
      expect(askedOf(control, 'subscribe') - asked, 'asked again as it stops').toBe(0);
      expect(stopped.isSettled, 'its stop held').toBe(false);
      freeStop();
      await untilHolds(() => {
        return stopped.isSettled;
      });
      control.stopping = undefined;
      await controlled.participant.start();
      await settled();
      expect(askedOf(control, 'subscribe') - asked, 'asked at its next link').toBe(1);
      expect(holdingOf(controlled)).toEqual({ gauge: 1, names: ['interop'] });
    } finally {
      freeStop();
      passAll(control);
      await client.participant.stop();
      await controlled.participant.stop();
    }
  });

  test('serves at its next start a name its stop could not let go, asking its broker for it again, and lets it go at the stop after (spec 15.21)', async () => {
    for (const isRefused of [false, true]) {
      const what = isRefused ? 'its subscription refused' : 'its subscription granted';
      const control = createNameControl();
      const controlled = await controlledOf(control);
      let client: Awaited<ReturnType<typeof connectedOf>> | undefined;

      try {
        control.refusing = REFUSED;
        await controlled.server.stop();
        control.refusing = undefined;

        const from = controlled.told.length;
        const subscribed = askedOf(control, 'subscribe');

        if (isRefused) {
          control.isHoldingSubscribes = true;

          const starting = controlled.server.start().then(
            () => {
              return 'started';
            },
            (reason: unknown) => {
              return reason instanceof Error ? reason.message : String(reason);
            }
          );

          await untilHolds(() => {
            return control.subscribes.length === 1;
          });
          control.subscribes[0]?.refuse();
          expect(await starting, what).toContain(REFUSED.message);
          expect(askedOf(control, 'subscribe') - subscribed, what).toBe(1);

          // * its failed start asks that let-go again, and the name goes
          await settled();
          expect(controlled.told.slice(from), what).toEqual(['interop let go']);
          expect(holdingOf(controlled), what).toEqual({ gauge: 0, names: [] });

          continue;
        }

        await controlled.server.start();
        expect(askedOf(control, 'subscribe') - subscribed, `${what}: asked again`).toBe(1);
        expect(controlled.told.slice(from), `${what}: nothing told`).toEqual([]);

        // * served: an OPEN accepted
        client = await connectedOf(controlled.broker, 'client');
        await untilHolds(() => {
          return controlled.served.opened === 1;
        });

        const asked = askedOf(control, 'unsubscribe');

        await controlled.server.stop();
        await settled();
        expect(askedOf(control, 'unsubscribe') - asked, `${what}: let go once`).toBe(1);
        expect(controlled.told.slice(from), `${what}: after its CLOSE`).toEqual([
          'CLOSE',
          'interop let go',
        ]);
        expect(holdingOf(controlled), what).toEqual({ gauge: 0, names: [] });
        expect(wordsOf(controlled.reported), what).toEqual([REFUSED.message]);
      } finally {
        passAll(control);
        await client?.participant.stop();
        await controlled.participant.stop();
      }
    }
  });

  test('asks no name of a server whose start failed as its participant links anew, and serves them all at its next start (spec 15.21)', async () => {
    test.setTimeout(20_000);

    for (const isLinkedBefore of [true, false]) {
      const what = isLinkedBefore ? 'over a participant linked' : 'as it linked its participant';
      const control = createNameControl();
      const participant = createBrokerParticipant({
        adapter: control.wrap(createMemoryBroker().adapter({ id: 'server' })),
        heartbeat: Infinity,
      });
      const server = participant.server({ names: ['orders', 'admin'] });

      try {
        if (isLinkedBefore) {
          await participant.start();
        }

        control.isHoldingSubscribes = true;

        const starting = outcomeOf(server.start());

        await untilHolds(() => {
          return control.subscribes.length === 2;
        });
        control.subscribes[0]?.grant();
        await settled();
        control.subscribes[1]?.refuse();
        await untilHolds(() => {
          return starting.isSettled;
        });
        expect(starting.error?.message, what).toContain(REFUSED.message);

        const asked = askedOf(control, 'subscribe');

        control.isHoldingSubscribes = false;
        await participant.stop();
        await participant.start();
        await silence();
        expect(askedOf(control, 'subscribe') - asked, `${what}: at its next link`).toBe(0);
        expect([...participant.names], what).toEqual([]);

        await server.start();
        expect(askedOf(control, 'subscribe') - asked, `${what}: at its next start`).toBe(2);
        expect([...participant.names], what).toEqual(['orders', 'admin']);
        expect(server.gauges().counts['names'], what).toBe(2);
      } finally {
        passAll(control);
        await participant.stop();
      }
    }
  });

  test("waits at its start for a name's subscription its stop met, then asks that name again (spec 15.21)", async () => {
    for (const isGranted of [true, false]) {
      const what = isGranted ? 'its SUBACK granted' : 'its SUBACK refused';
      const control = createNameControl();
      const controlled = await controlledOf(control, { maximumConnections: 1 });
      const client = await connectedOf(controlled.broker, 'client');

      try {
        await untilHolds(() => {
          return controlled.participant.names.size === 0 && controlled.served.opened === 1;
        });

        const subscribed = askedOf(control, 'subscribe');

        // * its rejoin's SUBACK held, and its stop's let-go refused first
        control.isHoldingSubscribes = true;
        control.isHoldingUnsubscribes = true;
        await client.client.disconnect();
        await untilHolds(() => {
          return control.subscribes.length === 1;
        });

        const stopping = controlled.server.stop();

        await untilHolds(() => {
          return control.unsubscribes.length === 1;
        });
        control.unsubscribes[0]?.refuse();
        await stopping;

        const from = controlled.told.length;

        control.isHoldingSubscribes = false;

        const starting = controlled.server.start();

        await settled();
        expect(askedOf(control, 'subscribe') - subscribed, `${what}: none before its SUBACK`).toBe(
          1
        );

        if (isGranted) {
          control.subscribes[0]?.grant();
        } else {
          control.subscribes[0]?.refuse();
        }

        await starting;
        await settled();
        expect(askedOf(control, 'subscribe') - subscribed, `${what}: two in all`).toBe(2);
        expect(controlled.told.slice(from), `${what}: held once`).toEqual(['interop held']);
        expect(holdingOf(controlled), what).toEqual({ gauge: 1, names: ['interop'] });
      } finally {
        passAll(control);
        await client.participant.stop();
        await controlled.participant.stop();
      }
    }
  });

  test("reports once a name its broker refuses to let go as its server's transport stops while its participant links anew (spec 15.21)", async () => {
    for (const isGranted of [true, false]) {
      const what = isGranted ? 'its SUBACK granted' : 'its SUBACK refused';
      const control = createNameControl();
      const controlled = await controlledOf(control);

      try {
        const from = controlled.told.length;

        // * its link lost, and its relink's subscription held
        control.isHoldingSubscribes = true;
        controlled.adapter.lose();
        await untilHolds(() => {
          return control.subscribes.length === 1;
        });

        // * its stop's let-go meets that subscription, asked on the new link, refused first
        control.isHoldingUnsubscribes = true;

        const stopping = controlled.server.stop();

        await untilHolds(() => {
          return control.unsubscribes.length === 1;
        });
        control.unsubscribes[0]?.refuse();
        await settled();

        if (isGranted) {
          control.subscribes[0]?.grant();
        } else {
          control.subscribes[0]?.refuse();
        }

        await stopping;
        await untilHolds(() => {
          return controlled.told.slice(from).includes('link up');
        });
        await settled();
        expect(wordsOf(controlled.reported), what).toEqual([REFUSED.message]);
        expect(controlled.told.slice(from), what).toEqual(
          isGranted
            ? ['link down', 'report', 'interop held', 'link up']
            : ['link down', 'report', 'link up']
        );
        expect(holdingOf(controlled), what).toEqual(
          isGranted ? { gauge: 1, names: ['interop'] } : { gauge: 0, names: [] }
        );
      } finally {
        passAll(control);
        await controlled.participant.stop();
      }
    }
  });

  test("asks again the let-go of a name its stopped server's transport drops an OPEN to, and tells it once let go (spec 15.21)", async () => {
    for (const isRefusedAgain of [false, true]) {
      const what = isRefusedAgain ? 'its second ask refused' : 'its second ask granted';
      const control = createNameControl();
      const controlled = await controlledOf(control, { isGroup: true });
      const first = await peerOf(controlled.broker, { id: 'first' });
      const second = await peerOf(controlled.broker, { id: 'second' });

      try {
        control.refusing = REFUSED;
        await controlled.server.stop();
        control.refusing = undefined;
        control.isHoldingUnsubscribes = true;

        const from = controlled.told.length;

        const seen: string[] = [];

        controlled.participant.on('debug', (event) => {
          if (event.direction === 'rx' && event.kind === 'OPEN') {
            seen.push(event.id ?? '');
          }
        });

        // * an OPEN dropped asks its let-go again
        await openFrom(first, { id: 'first', opener: HALF });
        await untilHolds(() => {
          return control.unsubscribes.length === 1;
        });

        // * another, while that ask is under way, asks nothing
        await openFrom(second, { id: 'second', opener: HALF });
        await untilHolds(() => {
          return seen.includes('second');
        });
        expect(first.heard, what).toEqual([]);
        expect(second.heard, what).toEqual([]);
        expect(askedOf(control, 'unsubscribe'), what).toBe(2);
        expect(controlled.served.refusals, what).toEqual([]);

        if (isRefusedAgain) {
          control.unsubscribes[0]?.refuse();
        } else {
          control.unsubscribes[0]?.grant();
        }

        await settled();
        expect(askedOf(control, 'unsubscribe'), `${what}: two in all`).toBe(2);
        expect(wordsOf(controlled.reported), `${what}: reported once`).toEqual([REFUSED.message]);
        expect(controlled.told.slice(from), what).toEqual(isRefusedAgain ? [] : ['interop let go']);
        expect(holdingOf(controlled), what).toEqual(
          isRefusedAgain ? { gauge: 1, names: ['interop'] } : { gauge: 0, names: [] }
        );
      } finally {
        passAll(control);
        await first.adapter.stop();
        await second.adapter.stop();
        await controlled.participant.stop();
      }
    }
  });

  test("asks again at its group's next fill the let-go of a name its broker refused to let go at maximumConnections (spec 15.18)", async () => {
    const control = createNameControl();
    const controlled = await controlledOf(control, { maximumConnections: 1 });
    const second = await peerOf(controlled.broker, { id: 'second' });
    let first: Awaited<ReturnType<typeof connectedOf>> | undefined;
    let third: Awaited<ReturnType<typeof connectedOf>> | undefined;

    try {
      const from = controlled.told.length;
      const subscribed = askedOf(control, 'subscribe');

      // * its group fills, and its let-go is refused: reported, held
      control.refusing = REFUSED;
      first = await connectedOf(controlled.broker, 'first');
      await untilHolds(() => {
        return askedOf(control, 'unsubscribe') === 1 && controlled.reported.length === 1;
      });

      // * full: an OPEN refused 503 asks its let-go again, refused too, not reported
      await openFrom(second, { id: 'second', opener: HALF });
      await untilHolds(() => {
        return second.heard.length === 1 && askedOf(control, 'unsubscribe') === 2;
      });
      await settled();
      expect(holdingOf(controlled), 'held, full').toEqual({ gauge: 1, names: ['interop'] });

      // * below it: its subscription asked again, its grant telling nothing
      control.refusing = undefined;
      await first.client.disconnect();
      await untilHolds(() => {
        return askedOf(control, 'subscribe') === subscribed + 1;
      });
      await settled();

      // * full again: its let-go asked, granted, and told once
      third = await connectedOf(controlled.broker, 'third');
      await untilHolds(() => {
        return controlled.participant.names.size === 0;
      });
      await settled();
      expect(askedOf(control, 'unsubscribe'), 'three let-gos asked').toBe(3);
      expect(askedOf(control, 'subscribe') - subscribed, 'one subscription asked').toBe(1);
      expect(wordsOf(controlled.reported), 'reported once').toEqual([REFUSED.message]);
      expect(controlled.told.slice(from), 'let go once').toEqual(['report', 'interop let go']);
      expect(holdingOf(controlled)).toEqual({ gauge: 0, names: [] });
    } finally {
      passAll(control);
      await second.adapter.stop();
      await first?.participant.stop();
      await third?.participant.stop();
      await controlled.participant.stop();
    }
  });

  // ── what a link was asked, settled as its participant hears it end (spec 15.21) ──

  test("settles its server's transport's stop once its participant hears the link that asked its let-go lost, and starts it again before that answer comes (spec 15.21)", async () => {
    const control = createNameControl();
    const controlled = await controlledOf(control);

    try {
      const from = controlled.told.length;

      control.isHoldingUnsubscribes = true;

      const stopping = controlled.server.stop();

      await untilHolds(() => {
        return control.unsubscribes.length === 1;
      });
      controlled.adapter.lose();
      await untilHolds(() => {
        return controlled.told.slice(from).includes('link up');
      });

      // * settled by the loss, its let-go's answer still held
      await stopping;
      control.isHoldingUnsubscribes = false;
      await controlled.server.start();
      expect(holdingOf(controlled), 'held on its next link').toEqual({
        gauge: 1,
        names: ['interop'],
      });

      // ! the lost link's word: it holds, tells and reports nothing
      control.unsubscribes[0]?.answer();
      await settled();
      expect(wordsOf(controlled.reported), 'nothing reported').toEqual([]);
      expect(controlled.told.slice(from), 'told').toEqual(['link down', 'link up', 'interop held']);
      expect(holdingOf(controlled), 'held still').toEqual({ gauge: 1, names: ['interop'] });
    } finally {
      answerAll(control);
      passAll(control);
      await controlled.participant.stop();
    }
  });

  test("settles started a server's start made as its participant connects anew, and serves its names at that link (spec 15.21)", async () => {
    for (const isGranted of [true, false]) {
      const control = createNameControl();
      const wrap = control.wrap;
      const reconnecting = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      const asked: string[] = [];
      let isHoldingStart = false;

      control.wrap = (adapter) => {
        const wrapped = wrap(adapter);
        const subscribe = wrapped.subscribe;

        return Object.assign(wrapped, {
          start: async (options?: Parameters<IBrokerAdapter['start']>[0]) => {
            if (isHoldingStart) {
              reconnecting.resolve();
              await released.promise;
            }

            return adapter.start(options);
          },
          subscribe: (topic: BrokerTopic, options?: Parameters<IBrokerAdapter['subscribe']>[1]) => {
            asked.push(topic.join('/'));

            return subscribe(topic, options);
          },
        });
      };

      const controlled = await controlledOf(control);

      try {
        await controlled.server.stop();

        const reported = hearing(controlled.server);
        const from = controlled.told.length;
        const mark = asked.length;

        isHoldingStart = true;
        control.isHoldingSubscribes = true;
        controlled.adapter.lose();
        await reconnecting.promise;
        await controlled.server.start();
        expect(controlled.server.isOpen()).toBe(true);
        expect(asked.slice(mark)).toEqual([]);
        expect(holdingOf(controlled)).toEqual({ gauge: 0, names: [] });

        released.resolve();
        await untilHolds(() => {
          return control.subscribes.length === 1;
        });
        expect(asked.slice(mark)).toEqual(['bead/i/server', 'bead/s/interop']);
        expect(controlled.told.slice(from)).toEqual(['link down']);

        if (isGranted) {
          control.subscribes[0]?.grant();
        } else {
          control.subscribes[0]?.refuse();
        }
        await untilHolds(() => {
          return controlled.told.slice(from).includes('link up');
        });
        expect(controlled.server.isOpen()).toBe(true);

        if (isGranted) {
          expect(holdingOf(controlled)).toEqual({ gauge: 1, names: ['interop'] });
          expect(reported).toHaveLength(0);
          expect(controlled.told.slice(from)).toEqual(['link down', 'interop held', 'link up']);

          const peer = await connectedOf(controlled.broker, 'client');

          await peer.participant.stop();
        } else {
          expect(holdingOf(controlled)).toEqual({ gauge: 0, names: [] });
          expect(reported).toHaveLength(1);
          expect(controlled.reported).toHaveLength(0);
          expect(controlled.told.slice(from)).toEqual(['link down', 'report', 'link up']);
        }
      } finally {
        released.resolve();
        answerAll(control);
        passAll(control);
        await controlled.participant.stop();
      }
    }

    const control = createNameControl();
    const wrap = control.wrap;
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const groups: (string | undefined)[] = [];
    let isHoldingStart = false;

    control.wrap = (adapter) => {
      const wrapped = wrap(adapter);
      const subscribe = wrapped.subscribe;

      return Object.assign(wrapped, {
        start: async (options?: Parameters<IBrokerAdapter['start']>[0]) => {
          if (isHoldingStart) {
            held.resolve();
            await release.promise;
          }

          return adapter.start(options);
        },
        subscribe: (topic: BrokerTopic, options?: Parameters<IBrokerAdapter['subscribe']>[1]) => {
          if (topic[1] === 's') {
            groups.push(options?.group);
          }

          return subscribe(topic, options);
        },
      });
    };

    const controlled = await controlledOf(control);

    try {
      control.isHoldingUnsubscribes = true;
      const disposing = controlled.server[Symbol.asyncDispose]();

      await untilHolds(() => {
        return control.unsubscribes.length === 1;
      });
      isHoldingStart = true;
      controlled.adapter.lose();
      await held.promise;
      await disposing;
      const next = controlled.participant.server({ isInGroup: true, names: ['interop'] });

      await next.start();
      expect(next.isOpen()).toBe(true);
      expect(groups).toEqual([undefined]);
      control.isHoldingUnsubscribes = false;
      release.resolve();
      await untilHolds(() => {
        return controlled.participant.isLinked;
      });
      expect(groups).toEqual([undefined, 'interop']);
      expect(holdingOf({ ...controlled, server: next })).toEqual({ gauge: 1, names: ['interop'] });
    } finally {
      release.resolve();
      answerAll(control);
      passAll(control);
      await controlled.participant.stop();
    }
  });

  test("settles started its server's transport's start once its participant hears the link that asked its subscription lost, and stops it before that answer comes (spec 15.21)", async () => {
    // * a late grant: the start settled started by the loss, its name held on the next link
    {
      const control = createNameControl();
      const controlled = await controlledOf(control);

      try {
        await controlled.server.stop();

        const from = controlled.told.length;

        control.isHoldingSubscribes = true;

        const starting = controlled.server.start();

        await untilHolds(() => {
          return control.subscribes.length === 1;
        });
        control.isHoldingSubscribes = false;
        controlled.adapter.lose();
        await untilHolds(() => {
          return controlled.told.slice(from).includes('link up');
        });
        await starting;
        expect(holdingOf(controlled), 'a late grant: held on its next link').toEqual({
          gauge: 1,
          names: ['interop'],
        });
        await controlled.server.stop();

        // ! the lost link's word: it holds, tells and reports nothing
        control.subscribes[0]?.grant();
        await settled();
        expect(wordsOf(controlled.reported), 'a late grant: nothing reported').toEqual([]);
        expect(controlled.told.slice(from), 'a late grant: told').toEqual([
          'link down',
          'interop held',
          'link up',
          'interop let go',
        ]);
        expect(holdingOf(controlled), 'a late grant: let go').toEqual({ gauge: 0, names: [] });
      } finally {
        answerAll(control);
        passAll(control);
        await controlled.participant.stop();
      }
    }

    // * the loss's own failure, as an adapter gives it once it told its link down
    {
      const control = createNameControl();
      const controlled = await controlledOf(control);

      try {
        await controlled.server.stop();

        const from = controlled.told.length;

        control.isHoldingSubscribes = true;

        const starting = controlled.server.start();

        await untilHolds(() => {
          return control.subscribes.length === 1;
        });
        control.isHoldingSubscribes = false;
        controlled.adapter.lose();
        control.subscribes[0]?.refuse(new GenericError('the link of server went down'));
        await starting;
        await untilHolds(() => {
          return controlled.told.slice(from).includes('link up');
        });
        await settled();
        expect(wordsOf(controlled.reported), 'its loss: nothing reported').toEqual([]);
        expect(controlled.told.slice(from), 'its loss: told').toEqual([
          'link down',
          'interop held',
          'link up',
        ]);
        expect(holdingOf(controlled), 'its loss: held on its next link').toEqual({
          gauge: 1,
          names: ['interop'],
        });
      } finally {
        answerAll(control);
        passAll(control);
        await controlled.participant.stop();
      }
    }

    // * linking: its relink's subscription held, and its link lost again before up
    {
      const control = createNameControl();
      const controlled = await controlledOf(control);

      try {
        const from = controlled.told.length;

        control.isHoldingSubscribes = true;
        controlled.adapter.lose();
        await untilHolds(() => {
          return control.subscribes.length === 1;
        });
        control.isHoldingSubscribes = false;
        controlled.adapter.lose();
        await untilHolds(() => {
          return controlled.told.slice(from).includes('link up');
        });
        await controlled.server.stop();

        // ! the lost link's word: it holds, tells and reports nothing
        control.subscribes[0]?.grant();
        await settled();
        expect(wordsOf(controlled.reported), 'linking: nothing reported').toEqual([]);
        expect(controlled.told.slice(from), 'linking: told').toEqual([
          'link down',
          'interop held',
          'link up',
          'interop let go',
        ]);
        expect(holdingOf(controlled), 'linking: let go').toEqual({ gauge: 0, names: [] });
      } finally {
        answerAll(control);
        passAll(control);
        await controlled.participant.stop();
      }
    }
  });

  test("settles its stop once it hears its link lost as it awaits its broker's word on a name (spec 15.21)", async () => {
    const control = createNameControl();
    const controlled = await controlledOf(control);

    try {
      const from = controlled.told.length;

      control.isHoldingUnsubscribes = true;

      const stopping = controlled.participant.stop();

      await untilHolds(() => {
        return control.unsubscribes.length === 1;
      });
      controlled.adapter.lose();

      // * settled by the loss, its let-go's answer still held
      await stopping;
      expect(controlled.told.slice(from), 'stopped').toEqual(['link stopped']);

      // ! the lost link's word: it holds, tells and reports nothing
      control.unsubscribes[0]?.answer();
      await settled();
      expect(wordsOf(controlled.reported), 'nothing reported').toEqual([]);
      expect(controlled.told.slice(from), 'told').toEqual(['link stopped']);
      expect([...controlled.participant.names], 'none held').toEqual([]);
    } finally {
      answerAll(control);
      passAll(control);
      await controlled.participant.stop();
    }
  });

  test("settles started a server's start whose subscription its stop met once that stop ended its link, though its adapter never answered (spec 15.21)", async () => {
    const control = createNameControl();
    const controlled = await controlledOf(control);

    try {
      await controlled.server.stop();

      const from = controlled.told.length;

      control.isHoldingSubscribes = true;

      const starting = controlled.server.start();

      await untilHolds(() => {
        return control.subscribes.length === 1;
      });

      // * its let-go answers: its stop ends its link, its subscription's answer still held
      await controlled.participant.stop();
      await starting;
      expect(wordsOf(controlled.reported), 'nothing reported').toEqual([]);
      expect(controlled.told.slice(from), 'stopped').toEqual(['link stopped']);

      // ! the ended link's word: it holds, tells and reports nothing
      control.subscribes[0]?.grant();
      await settled();
      expect(wordsOf(controlled.reported), 'nothing reported once answered').toEqual([]);
      expect(controlled.told.slice(from), 'told').toEqual(['link stopped']);
      expect([...controlled.participant.names], 'none held').toEqual([]);
    } finally {
      answerAll(control);
      passAll(control);
      await controlled.participant.stop();
    }
  });

  // ── a link that connects until up, each OPEN held until then (spec 15.18, 15.21) ──

  test('ends a reconnection bounded to one attempt by one that brings no link, after a link lost again as it subscribes its names, telling its link down once and holding no name (spec 15.21)', async () => {
    const control = createNameControl();
    const linking = await linkingOf(control, { maximumAttempts: 1, names: ['alpha', 'beta'] });
    const { adapter, participant, reported, told } = linking;
    const client = participant.client();

    try {
      const from = told.length;

      control.isHoldingSubscribes = true;
      adapter.lose();
      await until(() => {
        return control.subscribes.length === 2;
      }, 'its names asked anew');
      control.subscribes[0]?.grant();

      // * a connect awaits its link's up, through its names' subscriptions
      const connecting = outcomeOf(client.connect({ server: 'alpha', timeout: 60_000 }));

      await idle();
      adapter.lose();
      linking.starts.isRefused = true;
      await passed(linking);
      await until(() => {
        return reported.length === 1;
      }, 'its reconnection ended');
      await idle();

      const ended = 'the link of server went down, and 1 attempts did not bring it back';

      expect(wordsOf(reported), 'reported').toEqual([ended]);
      expect(told.slice(from), 'told once down, no name since').toEqual(['link down', 'report']);
      expect(connecting, "the connect failed at once, in its end's words").toMatchObject({
        error: { message: ended, name: 'ConnectError' },
        isSettled: true,
      });
      expect(connecting.error, "a connect's failure").toBeInstanceOf(ConnectError);
      expect(
        [participant.isLinked, [...participant.names], linking.server.gauges().counts['names']],
        'down, holding no name'
      ).toEqual([false, [], 0]);
    } finally {
      answerAll(control);
      passAll(control);
      await participant.stop();
    }
  });

  test('holds an OPEN its broker hands it as its participant subscribes its names anew, and answers it once its link is up, though that link was lost first (spec 15.18, 15.21)', async () => {
    // * held, then answered at up: its ACCEPT after its link's up
    {
      const control = createNameControl();
      const linking = await linkingOf(control);
      const { clients, participant: clientele } = clientsOf(linking, { id: 'client' });

      try {
        const from = linking.told.length;

        control.isHoldingSubscribes = true;
        linking.adapter.lose();
        await until(() => {
          return control.subscribes.length === 1;
        }, 'held: its name asked anew');

        const connecting = outcomeOf(
          clients[0]?.connect({ server: 'interop', timeout: 60_000 }) ??
            Promise.reject(new Error('no client'))
        );

        await until(() => {
          return linking.told.includes('rx OPEN client taken');
        }, 'held: the OPEN taken');
        await idle();
        expect(connecting.isSettled, 'held: its connect under way').toBe(false);
        expect(linking.told.slice(from), 'held: no ACCEPT nor REFUSE').toEqual([
          'link down',
          'rx OPEN client taken',
        ]);
        expect(connectionsOf(linking), 'held: half-open').toEqual({ connections: 0, halfOpen: 1 });
        control.subscribes[0]?.grant();
        await until(() => {
          return connecting.isSettled;
        }, 'held: its connect settled');
        expect(connecting.error, 'held: its connect opened').toBeUndefined();
        expect(linking.told.slice(from), 'held: answered at up').toEqual([
          'link down',
          'rx OPEN client taken',
          'interop held',
          'link up',
          'tx ACCEPT client',
        ]);
      } finally {
        answerAll(control);
        passAll(control);
        await Promise.all([linking.participant.stop(), clientele.stop()]);
      }
    }

    // * a loss before up keeps it for the next link's up
    {
      const control = createNameControl();
      const linking = await linkingOf(control);
      const { clients, participant: clientele } = clientsOf(linking, { id: 'client' });
      let closed = 0;

      linking.server.on('close', () => {
        closed += 1;
      });

      try {
        const from = linking.told.length;

        control.isHoldingSubscribes = true;
        linking.adapter.lose();
        await until(() => {
          return control.subscribes.length === 1;
        }, 'lost: its name asked anew');

        const connecting = outcomeOf(
          clients[0]?.connect({ server: 'interop', timeout: 60_000 }) ??
            Promise.reject(new Error('no client'))
        );

        await until(() => {
          return linking.told.includes('rx OPEN client taken');
        }, 'lost: the OPEN taken');
        linking.adapter.lose();
        await passed(linking);
        await until(() => {
          return control.subscribes.length === 2;
        }, 'lost: its name asked on its next attempt');
        await idle();
        expect(toldOf(linking.told, { from, prefix: 'link' }), 'lost: down once').toEqual([
          'link down',
        ]);
        expect([closed, connectionsOf(linking).halfOpen], 'lost: none dropped, held still').toEqual(
          [0, 1]
        );
        control.subscribes[1]?.grant();
        await until(() => {
          return connecting.isSettled;
        }, 'lost: its connect settled');
        expect(connecting.error, 'lost: its connect opened').toBeUndefined();
        expect(toldOf(linking.told, { from, prefix: 'link' }), 'lost: up').toEqual([
          'link down',
          'link up',
        ]);
      } finally {
        answerAll(control);
        passAll(control);
        await Promise.all([linking.participant.stop(), clientele.stop()]);
      }
    }

    // * answered in the order they came, before one that comes after up
    {
      const control = createNameControl();
      const linking = await linkingOf(control);
      const ones = ['one', 'two', 'three'].map((id) => {
        return clientsOf(linking, { id });
      });

      try {
        const from = linking.told.length;

        control.isHoldingSubscribes = true;
        linking.adapter.lose();
        await until(() => {
          return control.subscribes.length === 1;
        }, 'ordered: its name asked anew');

        const connecting = ones.slice(0, 2).map(({ clients }) => {
          return outcomeOf(
            clients[0]?.connect({ server: 'interop', timeout: 60_000 }) ??
              Promise.reject(new Error('no client'))
          );
        });

        await until(() => {
          return toldOf(linking.told, { from, prefix: 'rx OPEN' }).length === 2;
        }, 'ordered: both OPENs taken');
        control.subscribes[0]?.grant();
        await until(() => {
          return linking.told.slice(from).includes('link up');
        }, 'ordered: up');
        connecting.push(
          outcomeOf(
            ones[2]?.clients[0]?.connect({ server: 'interop', timeout: 60_000 }) ??
              Promise.reject(new Error('no client'))
          )
        );
        await until(() => {
          return connecting.every(({ isSettled }) => {
            return isSettled;
          });
        }, 'ordered: each connect settled');
        expect(
          connecting.map(({ error }) => {
            return error;
          }),
          'ordered: each opened'
        ).toEqual([undefined, undefined, undefined]);
        expect(
          linking.told.slice(from).filter((each) => {
            return each.startsWith('tx ACCEPT') || each === 'link up';
          }),
          'ordered: in the order they came'
        ).toEqual(['link up', 'tx ACCEPT one', 'tx ACCEPT two', 'tx ACCEPT three']);
      } finally {
        answerAll(control);
        passAll(control);
        await Promise.all([
          linking.participant.stop(),
          ...ones.map(({ participant }) => {
            return participant.stop();
          }),
        ]);
      }
    }

    // * never forgotten by time: its ACCEPT, once up, reset by a client whose connect timed out
    {
      const control = createNameControl();
      const linking = await linkingOf(control);
      const { clients, participant: clientele } = clientsOf(linking, { id: 'client' });

      try {
        const from = linking.told.length;

        control.isHoldingSubscribes = true;
        linking.adapter.lose();
        await until(() => {
          return control.subscribes.length === 1;
        }, 'late: its name asked anew');

        const connecting = outcomeOf(
          clients[0]?.connect({ server: 'interop', timeout: 1_000 }) ??
            Promise.reject(new Error('no client'))
        );

        await until(() => {
          return linking.told.includes('rx OPEN client taken');
        }, 'late: the OPEN taken');
        await linking.clock.tickAsync(1_000);
        await idle();
        expect(connecting, 'late: its connect timed out').toMatchObject({
          error: { name: 'TimeoutError' },
          isSettled: true,
        });

        // * past its acceptTimeout and a second more, before its link is up
        await linking.clock.tickAsync(ACCEPT_TIMEOUT + 1_000);
        await idle();
        expect(connectionsOf(linking).halfOpen, 'late: held still').toBe(1);
        control.subscribes[0]?.grant();
        await until(() => {
          return linking.told.includes('rx RESET');
        }, 'late: its ACCEPT reset');
        await idle();
        expect(linking.told.slice(from), 'late: its ACCEPT after up, then reset').toEqual([
          'link down',
          'rx OPEN client taken',
          'interop held',
          'link up',
          'tx ACCEPT client',
          'rx RESET',
        ]);
        expect(connectionsOf(linking).halfOpen, 'late: none half-open').toBe(0);
      } finally {
        answerAll(control);
        passAll(control);
        await Promise.all([linking.participant.stop(), clientele.stop()]);
      }
    }
  });

  test("lets go of no name at its stop before its link is up, one name granted and one awaiting its answer, its adapter's stop ending them (spec 15.21)", async () => {
    const control = createNameControl();
    const linking = await linkingOf(control, { names: ['alpha', 'beta'] });
    const { adapter, calls, links, participant, reported, told } = linking;

    try {
      const from = told.length;
      const linksFrom = links.length;

      control.isHoldingSubscribes = true;
      adapter.lose();
      await until(() => {
        return control.subscribes.length === 2;
      }, 'its names asked anew');
      control.subscribes[0]?.grant();
      await idle();

      const drawnIncarnation = participantHexOf(participant.incarnation ?? new Uint8Array());
      const callsFrom = calls.length;

      // * its reconnection's end reported before its stopped, the stop settled after both
      await participant.stop();
      expect(reported.length, 'its reconnection ended').toBe(1);
      await idle();
      expect(told.slice(from), 'told').toEqual(['link down', 'report', 'link stopped']);
      expect(wordsOf(reported), 'reported').toEqual([
        'the link of server went down, and its reconnection ended: the reconnection was cancelled',
      ]);
      expect(
        links.slice(linksFrom).map(({ incarnation }) => {
          return incarnation === drawnIncarnation;
        }),
        'its stopped names the incarnation drawn as its link started'
      ).toEqual([false, true]);
      expect(calls.slice(callsFrom), "no unsubscription, its adapter's stop alone").toEqual([
        'stop',
      ]);

      // ! the stopped link's word: it tells nothing
      control.subscribes[1]?.grant();
      await idle();
      expect(told.slice(from), 'nothing more told').toEqual([
        'link down',
        'report',
        'link stopped',
      ]);
    } finally {
      answerAll(control);
      passAll(control);
      await participant.stop();
    }
  });

  test('tells its link taken over once for a takeover heard as it subscribes its names anew, failing at once a connect that awaits its link, and tells it stopped for one heard as it stops (spec 15.21)', async () => {
    const taken = 'the link of server was taken over by another link of its id';

    // * taken over as it subscribes its names: fenced, its connect failed at once
    {
      const control = createNameControl();
      const linking = await linkingOf(control);
      const { adapter, links, participant, reported } = linking;
      const client = participant.client();

      try {
        const linksFrom = links.length;

        control.isHoldingSubscribes = true;
        adapter.lose();
        await until(() => {
          return control.subscribes.length === 1;
        }, 'fenced: its name asked anew');

        const drawnIncarnation = participantHexOf(participant.incarnation ?? new Uint8Array());
        const connecting = outcomeOf(client.connect({ server: 'interop', timeout: 60_000 }));

        await idle();
        adapter.takeOver();
        await until(() => {
          return reported.length === 1;
        }, 'fenced: reported');
        await idle();
        expect(
          links.slice(linksFrom).map(({ ended, incarnation, state }) => {
            return { ended, isDrawn: incarnation === drawnIncarnation, state };
          }),
          'fenced: down, then taken over once'
        ).toEqual([
          { ended: [], isDrawn: false, state: 'down' },
          { ended: [], isDrawn: true, state: 'taken-over' },
        ]);
        expect(wordsOf(reported), 'fenced: reported once').toEqual([taken]);
        expect(connecting, 'fenced: its connect failed at once').toMatchObject({
          error: { message: `${taken} as it connected` },
          isSettled: true,
        });
        await expect(
          client.connect({ server: 'interop', timeout: 60_000 }),
          'fenced: a connect after it'
        ).rejects.toThrow(`${taken}, and connects no more until it is started again`);
      } finally {
        answerAll(control);
        passAll(control);
        await participant.stop();
      }
    }

    // * taken over as it stops, as it subscribes its names or its inbox: its stop ends the link
    for (const phase of ['names', 'inbox'] as const) {
      const control = createNameControl();
      const linking = await linkingOf(control);
      const { adapter, inbox, links, participant, reported } = linking;

      try {
        const linksFrom = links.length;

        if (phase === 'names') {
          control.isHoldingSubscribes = true;
        } else {
          inbox.isHolding = true;
        }

        adapter.lose();
        await until(() => {
          return control.subscribes.length + inbox.grants.length === 1;
        }, `${phase}: asked anew`);

        const stopping = participant.stop();

        adapter.takeOver();
        // * its inbox's SUBACK read as its stop runs: the attempt it ends settles, and the stop after
        // its end's report
        inbox.grants.shift()?.();
        await stopping;
        await until(() => {
          return reported.length === 1;
        }, `${phase}: its reconnection ended`);
        await idle();
        expect(
          links.slice(linksFrom).map(({ state }) => {
            return state;
          }),
          `${phase}: down, then stopped`
        ).toEqual(['down', 'stopped']);
        expect(wordsOf(reported), `${phase}: reported`).toEqual([
          'the link of server went down, and its reconnection ended: the reconnection was cancelled',
        ]);
      } finally {
        answerAll(control);
        passAll(control);
        await participant.stop();
      }
    }
  });

  test('fails its start stopped as it started when its stop follows a loss heard as it subscribes its names (spec 15.21)', async () => {
    const control = createNameControl();
    const linking = await linkingOf(control);
    const { adapter, participant, told } = linking;

    try {
      // * stopped, then started again: its server's name asked before its link is up
      await participant.stop();

      const from = told.length;

      control.isHoldingSubscribes = true;

      const starting = participant.start();

      await until(() => {
        return control.subscribes.length === 1;
      }, 'its name asked');

      // ! its stop in the turn its loss is heard, before its start goes on
      let stopping: Promise<void> | undefined;

      adapter.on('down', () => {
        stopping ??= participant.stop();
      });
      adapter.lose();
      await expect(starting, 'its start failed').rejects.toThrow(
        'the participant server stopped as it started'
      );
      await stopping;
      await idle();
      expect(toldOf(told, { from, prefix: 'link' }), 'stopped alone').toEqual(['link stopped']);
    } finally {
      answerAll(control);
      passAll(control);
      await participant.stop();
    }
  });

  test("tells its link down before a server's start settles whose subscription its adapter failed after telling that loss (spec 15.21, 15.24)", async () => {
    const control = createNameControl();
    const linking = await linkingOf(control);
    const { adapter, participant, reported, server, told } = linking;

    try {
      // * its server stopped, then started again, its name's subscription held
      await server.stop();
      control.isHoldingSubscribes = true;

      const from = told.length;
      let toldAsItStarted: string[] | undefined;
      const starting = server.start().then(() => {
        // ! read as the start settles, in the first reaction it runs
        toldAsItStarted = toldOf(told, { from, prefix: 'link' });
      });

      await until(() => {
        return control.subscribes.length === 1;
      }, "its start's subscription asked");

      // ! its adapter tells the loss, then fails that subscription in the loss's words, in one
      // call, its participant's listener told first
      let failed = 0;

      adapter.on('down', () => {
        if (failed === 0) {
          failed += 1;
          control.subscribes[0]?.refuse(new GenericError('the link of server was lost'));
        }
      });
      adapter.lose();
      await starting;
      expect(failed, "its start's subscription failed").toBe(1);
      expect(toldAsItStarted, 'its link told down as its start settled').toEqual(['link down']);
      await idle();
      expect(wordsOf(reported), 'nothing reported').toEqual([]);
    } finally {
      answerAll(control);
      passAll(control);
      await participant.stop();
    }
  });

  test('subscribes again at its next link a name its broker granted on a link lost before it was up (spec 15.21)', async () => {
    const control = createNameControl();
    const linking = await linkingOf(control, { names: ['alpha', 'beta'] });
    const { adapter, calls, participant, told } = linking;
    const { clients, participant: clientele } = clientsOf(linking, { id: 'client' });

    try {
      const from = told.length;

      control.isHoldingSubscribes = true;
      adapter.lose();
      await until(() => {
        return control.subscribes.length === 2;
      }, 'its names asked anew');
      control.subscribes[0]?.grant();
      await idle();

      const callsFrom = calls.length;

      adapter.lose();
      await passed(linking);
      await until(() => {
        return control.subscribes.length === 4;
      }, 'its names asked on its next attempt');
      control.subscribes[2]?.grant();
      control.subscribes[3]?.grant();
      await until(() => {
        return told.slice(from).includes('link up');
      }, 'up');
      await idle();
      expect(
        calls.slice(callsFrom).filter((each) => {
          return each === 'subscribe bead/s/alpha';
        }),
        'alpha asked again'
      ).toEqual(['subscribe bead/s/alpha']);
      expect(told.slice(from), 'told').toEqual(['link down', 'alpha held', 'beta held', 'link up']);
      expect([...participant.names], 'both held').toEqual(['alpha', 'beta']);
      await expect(
        clients[0]?.connect({ server: 'alpha', timeout: 60_000 }),
        'a connect to alpha opens'
      ).resolves.toBeUndefined();
    } finally {
      answerAll(control);
      passAll(control);
      await Promise.all([participant.stop(), clientele.stop()]);
    }
  });

  test("bounds the OPENs it holds before its participant's link is up as half-open connections, and refuses or forgets them at a stop, a takeover or its reconnection's end (spec 15.18, 15.21)", async () => {
    const busy = 'the server refused the connection: 503 busy';

    // * past maximumConnectionsPerAddress: its id's oldest held one refused at once
    {
      const control = createNameControl();
      const linking = await linkingOf(control, { maximumConnectionsPerAddress: 1 });
      const { clients, participant: clientele } = clientsOf(linking, { count: 2, id: 'client' });

      try {
        const from = linking.told.length;

        control.isHoldingSubscribes = true;
        linking.adapter.lose();
        await until(() => {
          return control.subscribes.length === 1;
        }, 'per address: its name asked anew');

        const first = outcomeOf(
          clients[0]?.connect({ server: 'interop', timeout: 60_000 }) ??
            Promise.reject(new Error('no client'))
        );

        await until(() => {
          return linking.told.includes('rx OPEN client taken');
        }, 'per address: the first OPEN taken');

        const second = outcomeOf(
          clients[1]?.connect({ server: 'interop', timeout: 60_000 }) ??
            Promise.reject(new Error('no client'))
        );

        await until(() => {
          return first.isSettled;
        }, 'per address: the first refused');
        expect(first.error?.message, 'per address: the first refused 503').toBe(busy);
        expect(second.isSettled, 'per address: the second held').toBe(false);
        control.subscribes[0]?.grant();
        await until(() => {
          return second.isSettled;
        }, 'per address: the second settled');
        expect(second.error, 'per address: the second opened').toBeUndefined();
        expect(linking.told.slice(from), 'per address: told').toEqual([
          'link down',
          'rx OPEN client taken',
          'rx OPEN client taken',
          'tx REFUSE client 503',
          'interop held',
          'link up',
          'tx ACCEPT client',
        ]);
      } finally {
        answerAll(control);
        passAll(control);
        await Promise.all([linking.participant.stop(), clientele.stop()]);
      }
    }

    // * past maximumConnections: the oldest held one refused at once
    {
      const control = createNameControl();
      const linking = await linkingOf(control, { maximumConnections: 2 });
      const ones = ['one', 'two', 'three'].map((id) => {
        return clientsOf(linking, { id });
      });

      try {
        const from = linking.told.length;

        control.isHoldingSubscribes = true;
        linking.adapter.lose();
        await until(() => {
          return control.subscribes.length === 1;
        }, 'overall: its name asked anew');

        const connecting: ReturnType<typeof outcomeOf>[] = [];

        for (const { clients } of ones) {
          const taken = toldOf(linking.told, { from, prefix: 'rx OPEN' }).length;

          connecting.push(
            outcomeOf(
              clients[0]?.connect({ server: 'interop', timeout: 60_000 }) ??
                Promise.reject(new Error('no client'))
            )
          );
          await until(() => {
            return toldOf(linking.told, { from, prefix: 'rx OPEN' }).length === taken + 1;
          }, 'overall: its OPEN taken');
        }

        await until(() => {
          return connecting[0]?.isSettled === true;
        }, 'overall: the first refused');
        expect(connecting[0]?.error?.message, 'overall: the first refused 503').toBe(busy);
        expect(connectionsOf(linking).halfOpen, 'overall: two held').toBe(2);
        control.subscribes[0]?.grant();
        await until(() => {
          return connecting.every(({ isSettled }) => {
            return isSettled;
          });
        }, 'overall: each settled');
        expect(
          connecting.slice(1).map(({ error }) => {
            return error;
          }),
          'overall: the others opened'
        ).toEqual([undefined, undefined]);
        expect(
          linking.told.slice(from).filter((each) => {
            return each.startsWith('tx ') || each === 'link up';
          }),
          'overall: in their order, at up'
        ).toEqual(['tx REFUSE one 503', 'link up', 'tx ACCEPT two', 'tx ACCEPT three']);
      } finally {
        answerAll(control);
        passAll(control);
        await Promise.all([
          linking.participant.stop(),
          ...ones.map(({ participant }) => {
            return participant.stop();
          }),
        ]);
      }
    }

    // * its participant's stop, its adapter up: refused, handed before its adapter's stop
    {
      const control = createNameControl();
      const linking = await linkingOf(control);
      const { clients, participant: clientele } = clientsOf(linking, { id: 'client' });

      try {
        control.isHoldingSubscribes = true;
        linking.adapter.lose();
        await until(() => {
          return control.subscribes.length === 1;
        }, 'stopped: its name asked anew');

        const connecting = outcomeOf(
          clients[0]?.connect({ server: 'interop', timeout: 60_000 }) ??
            Promise.reject(new Error('no client'))
        );

        await until(() => {
          return linking.told.includes('rx OPEN client taken');
        }, 'stopped: the OPEN taken');

        const callsFrom = linking.calls.length;

        await linking.participant.stop();
        await until(() => {
          return connecting.isSettled;
        }, 'stopped: its connect settled');
        expect(connecting.error?.message, 'stopped: refused 503').toBe(busy);
        expect(
          linking.calls.slice(callsFrom).filter((each) => {
            return each === 'publish REFUSE' || each === 'stop';
          }),
          "stopped: its REFUSE before its adapter's stop"
        ).toEqual(['publish REFUSE', 'stop']);
      } finally {
        answerAll(control);
        passAll(control);
        await Promise.all([linking.participant.stop(), clientele.stop()]);
      }
    }

    // * taken over, or its reconnection ended: forgotten, telling nothing, its connect timing out
    for (const end of ['taken over', 'ended'] as const) {
      const control = createNameControl();
      const linking = await linkingOf(control, end === 'ended' ? { maximumAttempts: 1 } : {});
      const { clients, participant: clientele } = clientsOf(linking, { id: 'client' });

      try {
        const from = linking.told.length;

        control.isHoldingSubscribes = true;
        linking.adapter.lose();
        await until(() => {
          return control.subscribes.length === 1;
        }, `${end}: its name asked anew`);

        const connecting = outcomeOf(
          clients[0]?.connect({ server: 'interop', timeout: 2_000 }) ??
            Promise.reject(new Error('no client'))
        );

        await until(() => {
          return linking.told.includes('rx OPEN client taken');
        }, `${end}: the OPEN taken`);

        if (end === 'taken over') {
          linking.adapter.takeOver();
        } else {
          linking.adapter.lose();
          linking.starts.isRefused = true;
          await passed(linking);
        }

        await until(() => {
          return linking.reported.length === 1;
        }, `${end}: reported`);
        await idle();
        expect(
          linking.told.slice(from).filter((each) => {
            return each.startsWith('tx ');
          }),
          `${end}: no ACCEPT nor REFUSE`
        ).toEqual([]);
        expect(connectionsOf(linking).halfOpen, `${end}: forgotten`).toBe(0);
        expect(connecting.isSettled, `${end}: its connect under way`).toBe(false);
        await linking.clock.tickAsync(2_000);
        await idle();
        expect(connecting, `${end}: its connect timed out`).toMatchObject({
          error: { name: 'TimeoutError' },
          isSettled: true,
        });
      } finally {
        answerAll(control);
        passAll(control);
        await Promise.all([linking.participant.stop(), clientele.stop()]);
      }
    }
  });

  test('answers a start called as its participant subscribes its names anew, before its link is up (spec 15.21)', async () => {
    const control = createNameControl();
    const linking = await linkingOf(control);
    const { adapter, participant, told } = linking;

    try {
      const from = told.length;

      control.isHoldingSubscribes = true;
      adapter.lose();
      await until(() => {
        return control.subscribes.length === 1;
      }, 'its name asked anew');

      const starting = outcomeOf(participant.start());

      await idle();
      expect(
        [starting.isSettled, starting.error, participant.isLinked],
        'its start settled, its link not up'
      ).toEqual([true, undefined, false]);
      control.subscribes[0]?.grant();
      await until(() => {
        return told.slice(from).includes('link up');
      }, 'up');
      expect(participant.isLinked, 'up').toBe(true);
    } finally {
      answerAll(control);
      passAll(control);
      await participant.stop();
    }
  });

  test("keeps an OPEN held as its link connects when its adapter fails a name's subscription after telling its loss, reports nothing, and answers that OPEN at the next link's up (spec 15.21)", async () => {
    const lost = new GenericError('the link of server went down');

    // * its loss told, then its name's subscription failed: the next link's up answers the OPEN
    {
      const control = createNameControl();
      const linking = await linkingOf(control);
      const { clients, participant: clientele } = clientsOf(linking, { id: 'client' });

      try {
        const from = linking.told.length;

        control.isHoldingSubscribes = true;
        linking.adapter.lose();
        await until(() => {
          return control.subscribes.length === 1;
        }, 'lost: its name asked anew');

        const connecting = outcomeOf(
          clients[0]?.connect({ server: 'interop', timeout: 60_000 }) ??
            Promise.reject(new Error('no client'))
        );

        await until(() => {
          return linking.told.includes('rx OPEN client taken');
        }, 'lost: the OPEN taken');
        linking.adapter.lose();
        await idle();
        control.subscribes[0]?.refuse(lost);
        await passed(linking);
        await until(() => {
          return control.subscribes.length === 2;
        }, 'lost: its name asked on its next attempt');
        await idle();
        expect(connectionsOf(linking).halfOpen, 'lost: held still').toBe(1);
        control.subscribes[1]?.grant();
        await until(() => {
          return connecting.isSettled;
        }, 'lost: its connect settled');
        expect(connecting.error, 'lost: its connect opened').toBeUndefined();
        expect(linking.told.slice(from), 'lost: answered at the next up, nothing reported').toEqual(
          ['link down', 'rx OPEN client taken', 'interop held', 'link up', 'tx ACCEPT client']
        );
        expect(wordsOf(linking.reported), 'lost: reported').toEqual([]);
      } finally {
        answerAll(control);
        passAll(control);
        await Promise.all([linking.participant.stop(), clientele.stop()]);
      }
    }

    // * taken over, then its name's subscription failed: told taken over, never up, nothing more
    {
      const control = createNameControl();
      const linking = await linkingOf(control);

      try {
        const from = linking.told.length;

        control.isHoldingSubscribes = true;
        linking.adapter.lose();
        await until(() => {
          return control.subscribes.length === 1;
        }, 'taken: its name asked anew');
        linking.adapter.takeOver();
        await idle();
        control.subscribes[0]?.refuse(lost);
        await idle();
        expect(toldOf(linking.told, { from, prefix: 'link' }), 'taken: no up').toEqual([
          'link down',
          'link taken-over',
        ]);
        expect(wordsOf(linking.reported), 'taken: its takeover alone reported').toEqual([
          'the link of server was taken over by another link of its id',
        ]);
        expect(control.subscribes.length, 'taken: nothing asked again').toBe(1);
      } finally {
        answerAll(control);
        passAll(control);
        await linking.participant.stop();
      }
    }
  });

  test("ends its adapter's link before an attempt fails on its inbox's subscription, so that its next start and its next attempt link anew (spec 15.21)", async () => {
    const broker = createMemoryBroker();
    const adapter = broker.adapter({ id: 'ada' });
    const log: string[] = [];
    const refusing = { count: 0 };
    const refusal = 'the broker of ada refused the subscription to bead/i/ada: 0x87';
    const seam = Object.assign(Object.create(adapter) as IBrokerAdapter, {
      start: (options?: Parameters<IBrokerAdapter['start']>[0]) => {
        log.push('start');

        return adapter.start(options);
      },
      stop: () => {
        log.push('stop');

        return adapter.stop();
      },
      subscribe: (topic: BrokerTopic, options?: Parameters<IBrokerAdapter['subscribe']>[1]) => {
        log.push(`subscribe ${topic.join('/')}`);

        // * its inbox refused while the test says so, its adapter's link left up
        if (topic[1] === 'i' && refusing.count > 0) {
          refusing.count -= 1;

          return Promise.reject(new GenericError(refusal));
        }

        return adapter.subscribe(topic, options);
      },
    });
    const participant = createBrokerParticipant({
      adapter: seam,
      heartbeat: Infinity,
      reconnect: { delay: 0 },
    });
    const reported = hearing(participant);
    const states = linkStatesOf(participant);

    try {
      // * at its start: its adapter stopped before that start fails, and the next links anew
      refusing.count = 1;
      await expect(participant.start(), 'start: failed').rejects.toThrow(refusal);
      expect(log, 'start: its adapter stopped').toEqual(['start', 'subscribe bead/i/ada', 'stop']);
      await participant.start();
      expect([participant.isLinked, log.slice(3)], 'start: linked anew').toEqual([
        true,
        ['start', 'subscribe bead/i/ada'],
      ]);

      // * as it links anew: its attempt's adapter stopped, and its next attempt links
      const from = log.length;

      refusing.count = 1;
      adapter.lose();
      await until(() => {
        return states.includes('down') && participant.isLinked;
      }, 'relink: up again');
      expect(log.slice(from), 'relink: its adapter stopped between its attempts').toEqual([
        'start',
        'subscribe bead/i/ada',
        'stop',
        'start',
        'subscribe bead/i/ada',
      ]);
      expect(states, 'relink: down once, then up').toEqual(['up', 'down', 'up']);
      expect(wordsOf(reported), 'nothing reported').toEqual([]);
    } finally {
      await participant.stop();
    }
  });

  test('reports a name whose subscription its adapter fails past its bound as it links anew, leaves it unheld, tells up without it, and asks nothing of it as a connection of its server opens or ends (spec 15.21)', async () => {
    const pastBound =
      'the subscription of server to bead/s/beta had no SUBACK within 1000 ms, its connectTimeout';
    const broker = createMemoryBroker();
    const inner = broker.adapter({ id: 'server' });
    const asked: string[] = [];
    const failing = { isArmed: false };
    const seam = Object.assign(Object.create(inner) as IBrokerAdapter, {
      subscribe: (topic: BrokerTopic, options?: Parameters<IBrokerAdapter['subscribe']>[1]) => {
        if (topic[1] === 's') {
          asked.push(`subscribe ${topic[2] ?? ''}`);

          // * `beta` failed once past its adapter's bound, its broker holding nothing of it
          if (topic[2] === 'beta' && failing.isArmed) {
            failing.isArmed = false;

            return Promise.reject(new GenericError(pastBound));
          }
        }

        return inner.subscribe(topic, options);
      },
      unsubscribe: (topic: BrokerTopic) => {
        if (topic[1] === 's') {
          asked.push(`unsubscribe ${topic[2] ?? ''}`);
        }

        return inner.unsubscribe(topic);
      },
    });
    const participant = createBrokerParticipant({
      adapter: seam,
      heartbeat: Infinity,
      reconnect: { delay: 0 },
    });
    const told: string[] = [];

    participant.on('debug', (event) => {
      if (event.event === 'link') {
        told.push(`link ${String(event.state)}`);
      } else if (event.event === 'names') {
        told.push(`${String(event.name)} ${event.isHeld === true ? 'held' : 'let go'}`);
      } else if (event.event === 'report') {
        told.push('report');
      }
    });

    const server = participant.server({ names: ['alpha', 'beta'] });
    const reported = hearing(server);
    const clientele = createBrokerParticipant({
      adapter: broker.adapter({ id: 'client' }),
      heartbeat: Infinity,
    });

    try {
      await server.start();

      // * its link anew: `beta` reported in its adapter's words, unheld, and `up` told without it
      const from = told.length;
      const askedFrom = asked.length;

      failing.isArmed = true;
      inner.lose();
      await until(() => {
        return told.slice(from).includes('link up');
      }, 'up again');
      await idle();
      expect(wordsOf(reported), "reported in its adapter's words").toEqual([
        `the name beta is not served: ${pastBound}`,
      ]);
      expect(told.slice(from), 'up without it').toEqual([
        'link down',
        'report',
        'alpha held',
        'link up',
      ]);
      expect([...participant.names], 'unheld').toEqual(['alpha']);
      expect(asked.slice(askedFrom), 'each asked once').toEqual([
        'subscribe alpha',
        'subscribe beta',
      ]);

      // * a connection of its server that opens and ends asks nothing of it
      const leg = asked.length;
      const client = clientele.client();

      await client.connect({ server: 'alpha' });
      await client.disconnect();
      await idle();

      // ! an ask of `beta` from that end would reach its adapter before `gamma`'s
      await participant.server({ names: ['gamma'] }).start();
      expect(asked.slice(leg), 'nothing asked of it').toEqual(['subscribe gamma']);
      expect([...participant.names].toSorted(), 'still unheld').toEqual(['alpha', 'gamma']);
    } finally {
      await Promise.all([participant.stop(), clientele.stop()]);
    }
  });

  test("asks every name of its started servers' transports before awaiting any answer, in the order they were made, and tells up once each is answered, as it links anew (spec 15.21)", async () => {
    const broker = createMemoryBroker();
    const inner = broker.adapter({ id: 'server' });
    // * what its adapter is handed and what its participant tells, in one order
    const log: string[] = [];
    const { answers, handing, holding, inbox } = handingOf(inner, log);
    const participant = createBrokerParticipant({
      adapter: handing,
      heartbeat: Infinity,
      reconnect: { delay: 0 },
    });

    participant.on('debug', (event) => {
      if (event.event === 'link') {
        log.push(`link ${String(event.state)}`);
      } else if (event.event === 'names') {
        log.push(`${String(event.name)} ${event.isHeld === true ? 'held' : 'let go'}`);
      } else if (event.event === 'report') {
        log.push('report');
      }
    });

    const reported = hearing(participant);
    // * made A, then S, then B: their creation order, which their names are asked in
    const first = participant.server({ names: ['a1', 'a2'] });
    const underWay = participant.server({ names: ['s'] });
    const third = participant.server({ names: ['b'] });
    const heard: string[] = [];
    const answerEach = (names: string[]): void => {
      for (const name of names) {
        answers.get(name)?.();
      }
    };

    for (const [label, server] of [
      ['A', first],
      ['S', underWay],
      ['B', third],
    ] as const) {
      server.on('error', ({ message }) => {
        heard.push(`${label} ${message}`);
      });
    }

    try {
      // * B started before A: its first-start order is not its creation order
      await third.start();
      await first.start();

      // * leg 1: no name asked before its inbox is held, then every one at once, in their order
      let from = log.length;

      inbox.isHolding = true;
      holding.isHolding = true;
      inner.lose();
      await until(() => {
        return inbox.grants.length === 1;
      }, 'its inbox asked anew');
      await settled();
      expect(toldOf(log, { from, prefix: 'handed' }), 'no name before its inbox').toEqual([]);
      inbox.isHolding = false;
      inbox.grants.shift()?.();
      await until(() => {
        return toldOf(log, { from, prefix: 'handed' }).length === 3;
      }, 'three names handed');
      expect(toldOf(log, { from, prefix: 'handed' }), 'each once, in their order').toEqual([
        'handed a1',
        'handed a2',
        'handed b',
      ]);
      expect(answers.size, 'none answered').toBe(3);
      expect(log.slice(from), 'up not told').not.toContain('link up');
      answerEach(['b', 'a2']);
      await until(() => {
        return participant.names.has('b') && participant.names.has('a2');
      }, 'b and a2 held');
      await settled();
      expect(log.slice(from), 'up awaits a1').not.toContain('link up');
      answerEach(['a1']);
      await until(() => {
        return log.slice(from).includes('link up');
      }, 'up again');
      expect(log.slice(from), "its names in its broker's order, then up").toEqual([
        'link down',
        'handed a1',
        'handed a2',
        'handed b',
        'b held',
        'a2 held',
        'a1 held',
        'link up',
      ]);

      // * leg 2: a capacity of two refuses the last name in that order, and up goes without it
      from = log.length;
      holding.isHolding = false;
      holding.capacity = 2;
      inner.lose();
      await until(() => {
        return log.slice(from).includes('link up');
      }, 'up without b');
      await settled();
      const refusal =
        'the name b is not served: its broker refused the subscription to bead/s/b: no channel left under its channel-max';

      expect([wordsOf(reported), heard], 'b reported once, on B alone').toEqual([
        [],
        [`B ${refusal}`],
      ]);
      expect(log.slice(from), 'up without it').toEqual([
        'link down',
        'handed a1',
        'handed a2',
        'handed b',
        'report',
        'a1 held',
        'a2 held',
        'link up',
      ]);
      expect([...participant.names].toSorted(), 'a1 and a2 held').toEqual(['a1', 'a2']);

      // * leg 3: a start under way's names after up, A's and B's asked first (support.md)
      holding.capacity = Infinity;
      await participant.stop();
      from = log.length;
      holding.isHolding = true;

      const starting = outcomeOf(underWay.start());

      await until(() => {
        return toldOf(log, { from, prefix: 'handed' }).length === 3;
      }, 'three names handed');
      await settled();
      expect(toldOf(log, { from, prefix: 'handed' }), "A's and B's, not s").toEqual([
        'handed a1',
        'handed a2',
        'handed b',
      ]);
      answerEach(['a1', 'a2', 'b']);
      await until(() => {
        return answers.has('s');
      }, 's handed');
      expect(log.slice(from), 'up, then s').toEqual([
        'handed a1',
        'handed a2',
        'handed b',
        'a1 held',
        'a2 held',
        'b held',
        'link up',
        'handed s',
      ]);
      answerEach(['s']);
      await until(() => {
        return starting.isSettled;
      }, 'S started');
      expect(starting.error, 'S started').toBeUndefined();
      expect([wordsOf(reported).length, heard.length], 'no report').toEqual([0, 1]);

      // * leg 4: a capacity of three with a start under way refuses s, after up, and fails S's
      // start alone; its link and A's and B's names kept (support.md)
      await underWay.stop();
      await participant.stop();
      from = log.length;
      holding.isHolding = false;
      holding.capacity = 3;
      await expect(underWay.start(), "S's start failed, naming s").rejects.toThrow(
        'its broker refused the subscription to bead/s/s'
      );
      expect(log.slice(from), 'a1, a2 and b held, up, then s refused').toEqual([
        'handed a1',
        'handed a2',
        'handed b',
        'a1 held',
        'a2 held',
        'b held',
        'link up',
        'handed s',
      ]);
      expect(
        [participant.isLinked, [...participant.names].toSorted()],
        "linked, A's and B's names held"
      ).toEqual([true, ['a1', 'a2', 'b']]);
      expect([wordsOf(reported).length, heard.length], 'no report').toEqual([0, 1]);
    } finally {
      holding.isHolding = false;
      answerEach([...answers.keys()]);
      await participant.stop();
    }
  });

  test('links anew past the refusal of a name whose started server stopped as its answer was awaited, reporting nothing (spec 15.21)', async () => {
    const broker = createMemoryBroker();
    const inner = broker.adapter({ id: 'server' });
    const refusals: ((reason: Error) => void)[] = [];
    let isRefusing = false;
    let starts = 0;
    const refusing = Object.assign(Object.create(inner) as IBrokerAdapter, {
      start: (options?: Parameters<IBrokerAdapter['start']>[0]) => {
        starts += 1;

        return inner.start(options);
      },
      subscribe: (topic: BrokerTopic, options?: Parameters<IBrokerAdapter['subscribe']>[1]) => {
        if (!isRefusing || topic[1] !== 's' || topic[2] !== 'a') {
          return inner.subscribe(topic, options);
        }

        return new Promise<void>((_resolve, reject) => {
          refusals.push(reject);
        });
      },
    });
    const participant = createBrokerParticipant({
      adapter: refusing,
      heartbeat: Infinity,
      reconnect: { delay: 0 },
    });
    const links = linkStatesOf(participant);
    const reported = hearing(participant);
    const server = participant.server({ names: ['a'] });
    const heard: string[] = [];

    server.on('error', ({ message }) => {
      heard.push(message);
    });
    await server.start();

    const before = starts;
    const from = links.length;

    isRefusing = true;
    inner.lose();
    await until(() => {
      return refusals.length === 1;
    }, 'its name asked anew');

    // * its server stopped as its name's answer is awaited, then that name refused
    const stopping = server.stop();

    refusals.shift()?.(new GenericError('its broker refused the subscription to bead/s/a'));
    await stopping;
    await until(() => {
      return links.slice(from).includes('up');
    }, 'up again');
    await settled();

    // * that attempt went on: one start, up told, and nothing reported
    expect(starts - before, 'one start').toBe(1);
    expect(links.slice(from), 'down, then up').toEqual(['down', 'up']);
    expect([wordsOf(reported), heard], 'nothing reported').toEqual([[], []]);
    expect(participant.isLinked, 'linked').toBe(true);
    await participant.stop();
  });

  test("reports nothing of a name whose subscription its adapter's stop fails, at a stop as its link connects (spec 15.21)", async () => {
    const control = createNameControl();
    const linking = await linkingOf(control);
    const { adapter, participant, reported, told } = linking;

    try {
      const from = told.length;

      control.isHoldingSubscribes = true;
      control.failingAtStop = new GenericError('the link of server stopped');
      adapter.lose();
      await until(() => {
        return control.subscribes.length === 1;
      }, 'its name asked anew');
      await participant.stop();
      passAll(control);

      // * whatever its failure told would ride it before its `stopped`: the next `up` is past it
      await participant.start();
      expect(wordsOf(reported), "its reconnection's end alone reported").toEqual([
        'the link of server went down, and its reconnection ended: the reconnection was cancelled',
      ]);
      expect(told.slice(from), 'told').toEqual([
        'link down',
        'report',
        'link stopped',
        'interop held',
        'link up',
      ]);
    } finally {
      answerAll(control);
      passAll(control);
      await participant.stop();
    }
  });

  test("reports its reconnection's end before its stopped, at a stop in a reconnection's wait and at one as an attempt's start is under way (spec 15.21; debugging 13.5)", async () => {
    const cancelled =
      'the link of ada went down, and its reconnection ended: the reconnection was cancelled';
    /** A participant `ada`'s over its own memory broker, its starts held or refused as the test says. */
    const participantOf = (
      reconnect: Parameters<typeof createBrokerParticipant>[0]['reconnect']
    ) => {
      const clock = createTestClock();
      const broker = createMemoryBroker({ clock });
      const adapter = broker.adapter({ id: 'ada' });
      const starts = { isHolding: false, isRefusing: false, releases: [] as (() => void)[] };
      const seam = Object.assign(Object.create(adapter) as IBrokerAdapter, {
        start: (options?: Parameters<IBrokerAdapter['start']>[0]) => {
          if (starts.isRefusing) {
            return Promise.reject(new GenericError('the link of ada had no CONNACK'));
          }

          if (!starts.isHolding) {
            return adapter.start(options);
          }

          return new Promise<void>((resolve, reject) => {
            starts.releases.push(() => {
              adapter.start(options).then(resolve, reject);
            });
          });
        },
      });
      const participant = createBrokerParticipant({
        adapter: seam,
        clock,
        heartbeat: Infinity,
        reconnect,
      });
      const told: string[] = [];

      participant.on('debug', (event) => {
        if (event.event === 'link') {
          told.push(String(event.state));
        } else if (event.event === 'report') {
          told.push(`report: ${String(event.report)}`);
        }
      });
      participant.on('error', noop);

      return { adapter, participant, starts, told };
    };

    // * in its wait: told ended before its stopped, the stop settled after both
    {
      const tapped: number[] = [];
      const { adapter, participant, starts, told } = participantOf({
        delay: 10_000,
        tap: (delay) => {
          tapped.push(delay);
        },
      });

      await participant.start();
      starts.isRefusing = true;
      adapter.lose();
      await until(() => {
        return tapped.length === 1;
      }, 'wait: its first wait told');
      await participant.stop();
      expect(told, 'wait: its end, then its stopped').toEqual([
        'up',
        'down',
        `report: ${cancelled}`,
        'stopped',
      ]);
    }

    // * as an attempt's start is under way: the same order
    {
      const { adapter, participant, starts, told } = participantOf({ delay: 10_000 });

      await participant.start();
      starts.isHolding = true;
      adapter.lose();
      await until(() => {
        return starts.releases.length === 1;
      }, "attempt: its attempt's start held");

      const stopping = participant.stop();

      starts.releases.shift()?.();
      await stopping;
      expect(told, 'attempt: its end, then its stopped').toEqual([
        'up',
        'down',
        `report: ${cancelled}`,
        'stopped',
      ]);
    }

    // * once its reconnection ran out: a stop as a start is under way awaits none, stopped once
    {
      const { adapter, participant, starts, told } = participantOf({
        delay: 0,
        maximumAttempts: 1,
      });

      await participant.start();
      starts.isRefusing = true;
      adapter.lose();
      await until(() => {
        return told.length === 3;
      }, 'ran out: its end reported');
      starts.isRefusing = false;
      starts.isHolding = true;

      const starting = outcomeOf(participant.start());

      await until(() => {
        return starts.releases.length === 1;
      }, 'ran out: its start held');

      const stopping = participant.stop();

      starts.releases.shift()?.();
      await stopping;
      await idle();
      expect(starting, 'ran out: its start failed, stopped').toMatchObject({
        error: { message: 'the participant ada stopped as it started' },
        isSettled: true,
      });
      expect(told, 'ran out: stopped once').toEqual([
        'up',
        'down',
        'report: the link of ada went down, and 1 attempts did not bring it back',
        'stopped',
      ]);
    }
  });

  test("counts a peer's departure once its broker holds that subscription, never while it is asked nor once it is refused (debugging 13.8)", async () => {
    const broker = createMemoryBroker();
    const inner = broker.adapter({ id: 'server' });
    const grants: (() => void)[] = [];
    const seam = Object.assign(Object.create(inner) as IBrokerAdapter, {
      subscribe: (topic: BrokerTopic, options?: Parameters<IBrokerAdapter['subscribe']>[1]) => {
        if (topic[1] !== 'd') {
          return inner.subscribe(topic, options);
        }

        // * `peer`'s withheld until the test grants it; `other`'s refused
        if (topic[2] === 'other') {
          return Promise.reject(
            new GenericError('the broker of server refused the subscription to bead/d/other: 0x87')
          );
        }

        return new Promise<void>((resolve, reject) => {
          grants.push(() => {
            inner.subscribe(topic, options).then(resolve, reject);
          });
        });
      },
    });
    const participant = createBrokerParticipant({ adapter: seam, heartbeat: Infinity });
    const server = participant.server({ names: ['interop'] });
    const [peer, other] = ['peer', 'other'].map((id) => {
      return createBrokerParticipant({ adapter: broker.adapter({ id }), heartbeat: Infinity });
    }) as [ReturnType<typeof createBrokerParticipant>, ReturnType<typeof createBrokerParticipant>];
    const departures = (): number | undefined => {
      return participant.gauges().counts['departures'];
    };

    try {
      await server.start();
      await peer.client().connect({ server: 'interop' });
      await until(() => {
        return grants.length === 1;
      }, 'its departure asked');
      await idle();
      expect(departures(), 'asked: none').toBe(0);
      grants.shift()?.();
      await idle();
      expect(departures(), 'held: one').toBe(1);
      await other.client().connect({ server: 'interop' });
      await idle();
      expect(
        [departures(), participant.gauges().counts['connections']],
        'refused: still one, beside two connections'
      ).toEqual([1, 2]);
    } finally {
      await Promise.all([participant.stop(), peer.stop(), other.stop()]);
    }
  });
});
