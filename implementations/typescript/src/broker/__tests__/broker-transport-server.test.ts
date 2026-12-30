// dependencies

import { setTimeout as sleep } from 'node:timers/promises';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { expect, test } from '@playwright/test';
import { createRouterClient } from '../../router/router-client';
import { FailureError } from '../../router/router-server';
import { createRouterServer } from '../../router/router-server';
import { outcomeOf } from '../../router/__tests__/acting';
import { CredentialScheme, ProtocolCode } from '../../envelope/constants';
import { PAYLOAD_CODECS } from '../../envelope/payloads';
import { createClient } from '../../client';
import { createServer } from '../../server';
import { createServiceManager } from '../../service/service-manager';
import type { IProcedure, IProcedureAddress } from '../../router/types';
import {
  encodeParcel,
  type IParcel,
  PARCEL_LAYOUT,
  ParcelKind,
  readParcel,
  writeParcel,
} from '../parcel';
import { BROKER_PUBLISHED, createBrokerParticipant } from '../broker-participant';
import { CancelError, ProgrammerError } from '../../transport/errors';
import { createMemoryBroker } from '../memory-broker';
import type { BrokerTopic, IBrokerAdapter, IBrokerPeer } from '../../transport/types';
import { createTestClock } from '../../transport/__tests__/fixtures';
import { heldStartOf } from './held-adapter';
import { askedOf, createNameControl, REFUSED, untilHolds } from './name-control';
import {
  ACCEPT_TIMEOUT,
  createBrokerTransportServer,
  MAXIMUM_UNSENT_BYTES,
} from '../broker-transport-server';
import type { TransportServerConnectionHandle } from '../../transport/server-types';

// constants

const echo: IProcedure = {
  procedureId: 1,
  procedureName: 'echo',
  serviceId: 2,
  serviceRevision: 1,
};

/** What a start its server's stop met fails with. */
const OVERTAKEN = 'the transport server stopped as it started';

// helpers

/** A turn of the event loop, past what the broker handed on in a later one. */
const turn = (): Promise<void> => {
  return new Promise(setImmediate);
};

/**
 * A broker's server transport over the in-memory broker, built with `options`, and a client that
 * connects to one of its names, giving the handle its server drew.
 */
const createServed = async (
  options: Parameters<typeof createBrokerTransportServer>[1]
): Promise<{
  connect: (name: string) => Promise<TransportServerConnectionHandle | undefined>;
  server: ReturnType<typeof createBrokerTransportServer>;
  stop: () => Promise<void>;
}> => {
  const clock = createTestClock(Date.UTC(2026, 10, 9));
  const broker = createMemoryBroker({ clock });
  const participant = createBrokerParticipant({ adapter: broker.adapter({ id: 'server' }), clock });
  const ada = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }), clock });
  const server = participant.server(options);
  const opened: TransportServerConnectionHandle[] = [];

  server.on('connection', (...[, connectionHandle]) => {
    opened.push(connectionHandle);
  });
  await server.start();

  return {
    connect: async (name) => {
      await ada.client().connect({ server: name });
      await turn();

      return opened.at(-1);
    },
    server,
    stop: async () => {
      await Promise.all([participant.stop(), ada.stop()]);
    },
  };
};

/** Whether `handle` takes echo, then another procedure of its service, as `server` says. */
const takenOn = (
  server: ReturnType<typeof createBrokerTransportServer>,
  handle: TransportServerConnectionHandle | undefined
): (boolean | undefined)[] => {
  return [
    server.takesProcedure?.(handle ?? 'type=BROKER;participant=ada;ordinal=0', echo),
    server.takesProcedure?.(handle ?? 'type=BROKER;participant=ada;ordinal=0', {
      procedureId: 2,
      serviceId: 2,
    }),
  ];
};

/** Turns until `isDone` holds, a hundred at most. */
const until = async (isDone: () => boolean): Promise<void> => {
  for (let count = 0; count < 100 && !isDone(); count += 1) {
    await turn();
  }
};

/**
 * `adapter`, each SUBSCRIBE and UNSUBSCRIBE of a server's name held until the test answers it,
 * settled or refused, and every other call passed on.
 */
const holdingOf = (adapter: IBrokerAdapter) => {
  const answers: { refuse: (error: Error) => void; settle: () => void; what: string }[] = [];
  const asked = (what: string, passed: () => Promise<void>): Promise<void> => {
    return new Promise<void>((resolve, reject) => {
      answers.push({
        refuse: reject,
        settle: () => {
          void passed().then(resolve, reject);
        },
        what,
      });
    });
  };
  const held = Object.assign(Object.create(adapter) as IBrokerAdapter, {
    subscribe: (topic: BrokerTopic, options?: Parameters<IBrokerAdapter['subscribe']>[1]) => {
      return topic[1] === 's'
        ? asked(`subscribe ${topic.join('/')}`, () => {
            return adapter.subscribe(topic, options);
          })
        : adapter.subscribe(topic, options);
    },
    unsubscribe: (topic: BrokerTopic) => {
      return topic[1] === 's'
        ? asked(`unsubscribe ${topic.join('/')}`, () => {
            return adapter.unsubscribe(topic);
          })
        : adapter.unsubscribe(topic);
    },
  });

  return { answers, held };
};

/** How `starting` settled, read as it stands: `undefined` while it is under way. */
const startOf = (starting: Promise<unknown>) => {
  const outcome: { said: string | undefined } = { said: undefined };

  starting.then(
    () => {
      outcome.said = 'started';
    },
    (reason: unknown) => {
      outcome.said = (reason as Error).message;
    }
  );

  return outcome;
};

const kindsOf = (parcels: readonly IParcel[]): number[] => {
  return parcels.map(({ kind }) => {
    return kind;
  });
};

/** An opener's half, 8 bytes, its last `index`. */
const halfOf = (index: number): Uint8Array => {
  return Uint8Array.of(0xb0, 0, 0, 0, 0, 0, 0, index);
};

/**
 * A peer of the test's own over `broker`, its inbox subscribed: the parcels it reads, in their
 * order; an OPEN of its half to the name `interop`; the ACCEPT that answers one; and a PING naming
 * both halves, its third leg or a later one.
 */
const rawPeerOf = async (broker: ReturnType<typeof createMemoryBroker>, id: string) => {
  const adapter = broker.adapter({ id });
  const heard: IParcel[] = [];

  adapter.on('message', ({ payload, settle }) => {
    const read = readParcel(payload);

    if ('parcel' in read) {
      heard.push(read.parcel);
    }
    settle();
  });
  await adapter.start();
  await adapter.subscribe(['bead', 'i', id]);

  const open = (opener: Uint8Array): ReturnType<IBrokerAdapter['publish']> => {
    return adapter.publish({
      payload: writeParcel({
        acceptor: new Uint8Array(8),
        bound: 65_536,
        id,
        incarnation: new Uint8Array(16),
        kind: ParcelKind.OPEN,
        opener,
        sequence: 1,
      }),
      topic: ['bead', 's', 'interop'],
    });
  };

  return {
    adapter,
    heard,
    open,
    // the ACCEPT that answers an OPEN of `opener`, read after `after` parcels of its own
    openedAt: async (opener: Uint8Array, options?: { after?: number }): Promise<IParcel> => {
      const isAcceptOf = (parcel: IParcel): boolean => {
        return parcel.kind === ParcelKind.ACCEPT && parcel.opener.join() === opener.join();
      };

      await open(opener);
      await until(() => {
        return heard.slice(options?.after ?? 0).some((parcel) => {
          return isAcceptOf(parcel);
        });
      });

      const accept = heard.find((parcel) => {
        return isAcceptOf(parcel);
      });

      expect(accept, 'its ACCEPT').toBeDefined();

      return accept as IParcel;
    },
    leg: async (
      opener: Uint8Array,
      { acceptor, sequence }: { acceptor: Uint8Array; sequence: number }
    ): Promise<void> => {
      await adapter.publish({
        payload: writeParcel({ acceptor, kind: ParcelKind.PING, opener, sequence }),
        topic: ['bead', 'i', 'server'],
      });
    },
  };
};

// definition

test.describe('createBrokerTransportServer', () => {
  // spec 9.11, 15.18
  test("a broker's server transport takes the procedures it is given on every name it serves", async () => {
    const served = await createServed({ names: ['orders', 'admin'], procedures: [echo] });
    const unnamed = await createServed({ names: ['orders'], proceduresByName: {} });

    try {
      expect([
        takenOn(served.server, await served.connect('orders')),
        takenOn(served.server, await served.connect('admin')),
        // * a handle it does not hold takes none
        takenOn(served.server, 'type=BROKER;participant=nobody;ordinal=1'),
      ]).toEqual([
        [true, false],
        [true, false],
        [false, false],
      ]);
      // given none, by name or not, it names none: its router never asks
      expect(unnamed.server.takesProcedure).toBeUndefined();
    } finally {
      await Promise.all([served.stop(), unnamed.stop()]);
    }
  });

  test("a broker's server transport takes a name's own procedures on a connection its OPEN reached by that name", async () => {
    const served = await createServed({
      names: ['orders', 'admin', 'audit'],
      proceduresByName: { admin: [{ procedureId: 2, serviceId: 2 }], audit: [] },
    });
    const fallen = await createServed({
      names: ['orders', 'admin'],
      procedures: [echo],
      proceduresByName: { admin: [{ procedureId: 2, serviceId: 2 }] },
    });

    try {
      expect([
        // a name given none takes `procedures`, every one when none is given
        takenOn(served.server, await served.connect('orders')),
        takenOn(served.server, await served.connect('admin')),
        takenOn(served.server, await served.connect('audit')),
        takenOn(fallen.server, await fallen.connect('orders')),
        takenOn(fallen.server, await fallen.connect('admin')),
      ]).toEqual([
        [true, true],
        [false, true],
        [false, false],
        [true, false],
        [false, true],
      ]);
    } finally {
      await Promise.all([served.stop(), fallen.stop()]);
    }
  });

  test('refuses procedures given for a name it does not serve, as the transport is built (spec 9.12)', () => {
    const clock = createTestClock(Date.UTC(2026, 10, 9));
    const broker = createMemoryBroker({ clock });
    const participant = createBrokerParticipant({
      adapter: broker.adapter({ id: 'server' }),
      clock,
    });

    expect(() => {
      return participant.server({
        names: ['orders'],
        proceduresByName: { admin: [echo] },
      });
    }).toThrow(
      new ProgrammerError(
        "a broker's server transport takes procedures for admin, a name it does not serve (spec 9.12)"
      )
    );

    for (const options of [
      { names: ['orders'], procedures: [{ procedureId: 1, serviceId: 0 }] },
      { names: ['orders'], proceduresByName: { orders: [{ procedureId: 0, serviceId: 2 }] } },
    ]) {
      expect(() => {
        return participant.server(options);
      }, JSON.stringify(options)).toThrow(ProgrammerError);
    }

    // * refused before its names were reserved: they are free to serve
    expect(participant.server({ names: ['orders'] }).takesProcedure).toBeUndefined();
  });

  test('refuses procedures by name that are no record of lists, as a caller without types gives them', () => {
    const clock = createTestClock(Date.UTC(2026, 10, 9));
    const broker = createMemoryBroker({ clock });
    const participant = createBrokerParticipant({
      adapter: broker.adapter({ id: 'server' }),
      clock,
    });

    for (const proceduresByName of [null, [echo], 'orders']) {
      expect(() => {
        return participant.server({
          names: ['orders'],
          proceduresByName: proceduresByName as unknown as Record<string, IProcedureAddress[]>,
        });
      }, JSON.stringify(proceduresByName)).toThrow(
        new ProgrammerError(
          "a broker's server transport takes its procedures by name as a record of lists"
        )
      );
    }
  });

  test('draws a handle of its adapter type for each connection at its third leg, and gives none twice', async () => {
    const clock = createTestClock(Date.UTC(2026, 9, 26));
    const broker = createMemoryBroker({ clock });
    const participant = createBrokerParticipant({
      adapter: broker.adapter({ id: 'server' }),
      clock,
    });
    const server = participant.server({ names: ['interop'] });
    const ada = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }), clock });
    const opened: TransportServerConnectionHandle[] = [];
    const halfOpen: number[] = [];

    server.on('connection', (...[{ request, socket: peer }, connectionHandle]) => {
      expect([(peer as IBrokerPeer).id, request]).toEqual(['ada', undefined]);
      opened.push(connectionHandle);
    });

    expect(await server.start()).toEqual({ address: 'server', port: 0 });

    const first = ada.client();
    const second = ada.client();

    // * none told before its client's first parcel naming both halves came
    const connecting = first.connect({ server: 'interop' });

    await Promise.resolve();
    halfOpen.push(server.gauges().counts['halfOpen'] ?? -1);
    await connecting;
    await turn();
    await second.connect({ server: 'interop' });
    await turn();

    expect(opened).toEqual([
      'type=BROKER;participant=ada;ordinal=1',
      'type=BROKER;participant=ada;ordinal=2',
    ]);
    expect(server.clients).toEqual([
      {
        address: 'ada',
        connectionHandle: 'type=BROKER;participant=ada;ordinal=1',
        lastActivity: undefined,
        port: 0,
        type: 'BROKER',
      },
      {
        address: 'ada',
        connectionHandle: 'type=BROKER;participant=ada;ordinal=2',
        lastActivity: undefined,
        port: 0,
        type: 'BROKER',
      },
    ]);

    // a connection closed and another drawn: its handle is a new one
    await first.disconnect();
    await turn();
    await first.connect({ server: 'interop' });
    await turn();

    expect(opened.at(-1)).toBe('type=BROKER;participant=ada;ordinal=3');
    expect(server.isSecure(opened.at(-1) ?? 'type=BROKER;participant=ada;ordinal=3')).toBe(true);
    expect(server.isSecure('type=BROKER;participant=nobody;ordinal=1')).toBe(false);
    expect(server.gauges().counts).toMatchObject({ connections: 2, halfOpen: 0, names: 1 });

    // one closed of its own, clean, and one it holds no more closed of nothing
    expect(await server.close('type=BROKER;participant=ada;ordinal=2')).toBe(true);
    await turn();
    expect([
      second.isClosed(),
      await server.close('type=BROKER;participant=ada;ordinal=2'),
    ]).toEqual([true, false]);

    // its stop closes each with 1001, its participant's link kept
    await server.stop();
    await turn();

    expect([first.isClosed(), participant.isLinked]).toEqual([true, true]);

    await Promise.all([participant.stop(), ada.stop()]);

    // its bounds held as it is built
    expect([ACCEPT_TIMEOUT, MAXIMUM_UNSENT_BYTES]).toEqual([30_000, 184_551_424]);

    for (const options of [
      { names: [] },
      { names: ['a.b'] },
      { acceptTimeout: Infinity, names: ['interop'] },
      { maximumConnections: 0, names: ['interop'] },
    ]) {
      expect(() => {
        return createBrokerTransportServer(participant, options);
      }, JSON.stringify(options)).toThrow(ProgrammerError);
    }

    const plain = createBrokerParticipant({
      adapter: broker.adapter({ capabilities: { will: true }, id: 'plain' }),
    });

    expect(() => {
      return plain.server({ isInGroup: true, names: ['interop'] });
    }).toThrow(
      'a name served in a group needs an adapter that offers groups, and the adapter of plain does not'
    );
  });

  test('carries no credential toward its client, and its command presenting ELSEWHERE fails before it goes', async () => {
    const broker = createMemoryBroker();
    const participant = createBrokerParticipant({ adapter: broker.adapter({ id: 'server' }) });
    const server = participant.server({ names: ['interop'] });
    const ada = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });
    const client = ada.client();

    using router = createRouterServer(server);
    using routerClient = createRouterClient(client);

    createServiceManager(routerClient).getCommandResolver(echo, {
      serializer: PAYLOAD_CODECS.text,
    })((request, response) => {
      return response(request.payload);
    });

    await server.start();
    await client.connect({ server: 'interop' });
    await turn();

    const [{ connectionHandle } = { connectionHandle: undefined }] = server.clients;

    expect(
      connectionHandle === undefined ? undefined : server.carriesCredential(connectionHandle)
    ).toBe(false);

    // * refused before it goes: no transport carries one toward its client
    const commanded = await router
      .request(new TextEncoder().encode('hi'), {
        options: {
          connectionHandle: connectionHandle ?? 'type=BROKER;participant=ada;ordinal=1',
          credential: { carried: 'Bearer token', scheme: CredentialScheme.ELSEWHERE },
          timeout: 1_000,
        },
        procedure: echo,
      })
      .then(
        () => {
          return 'answered';
        },
        (reason: unknown) => {
          return reason instanceof FailureError ? reason.code : reason;
        }
      );

    expect(commanded).toBe(ProtocolCode.DESTINATION_UNREACHABLE);

    // one presenting none goes, and its client answers it
    const answered = await router.request(new TextEncoder().encode('hi'), {
      options: {
        connectionHandle: connectionHandle ?? 'type=BROKER;participant=ada;ordinal=1',
        timeout: 1_000,
      },
      procedure: echo,
    });

    expect(new TextDecoder().decode(answered.payload)).toBe('hi');

    await client.disconnect();
    await Promise.all([participant.stop(), ada.stop()]);
  });

  test('drops and reports an OPEN to its name whose id is no token, at its layout and at one to come, naming nothing of its id and answering nothing', async () => {
    const broker = createMemoryBroker();
    const participant = createBrokerParticipant({ adapter: broker.adapter({ id: 'server' }) });
    const server = participant.server({ names: ['interop'] });
    const peer = await rawPeerOf(broker, 'peer');
    const reported: [string, string | undefined][] = [];
    const refusals: number[] = [];
    const longest = 'A'.repeat(65);

    server.on('error', ({ message }, connectionHandle) => {
      reported.push([message, connectionHandle]);
    });
    server.on('refusal', ({ status }) => {
      refusals.push(status);
    });
    await server.start();

    // * each at its layout, then one of a layout to come: none names a connection
    const opens = [
      ...['', 'a.b', 'a/b', '+', '#', 'a b', longest, '\u00e9', '\u0000'].map((id, index) => {
        return { id, index, layout: PARCEL_LAYOUT };
      }),
      { id: '+', index: 9, layout: PARCEL_LAYOUT + 1 },
    ];

    for (const { id, index, layout } of opens) {
      await peer.adapter.publish({
        payload: encodeParcel({
          acceptor: new Uint8Array(8),
          bound: 65_536,
          id,
          incarnation: new Uint8Array(16),
          kind: ParcelKind.OPEN,
          layout,
          opener: halfOf(index + 1),
          sequence: 1,
        }),
        topic: ['bead', 's', 'interop'],
      });
    }

    // * then an OPEN of the same peer: its ACCEPT is the first parcel it reads, and a REFUSE tried
    // for an id that is no token would have been refused and reported before it
    await peer.open(halfOf(11));
    await until(() => {
      return peer.heard.length > 0;
    });

    expect(kindsOf(peer.heard)).toEqual([ParcelKind.ACCEPT]);
    expect(reported).toEqual(
      opens.map(() => {
        return [
          'an OPEN to the name interop does not read, dropped: an id that is no token',
          undefined,
        ];
      })
    );
    expect(refusals).toEqual([]);
    expect(server.gauges().counts).toMatchObject({ connections: 0, halfOpen: 1 });

    await Promise.all([participant.stop(), peer.adapter.stop()]);
  });

  test('past maximumConnections, an OPEN takes the place of the oldest half-open connection, forgotten with a RESET to its inbox, and is refused 503 once every place holds an open connection', async () => {
    const broker = createMemoryBroker();
    const participant = createBrokerParticipant({ adapter: broker.adapter({ id: 'server' }) });
    const server = participant.server({ maximumConnections: 2, names: ['interop'] });
    const peer = await rawPeerOf(broker, 'peer');
    const told: string[] = [];

    server.on('connection', () => {
      told.push('connection');
    });
    server.on('close', () => {
      told.push('close');
    });
    server.on('error', ({ message }) => {
      told.push(message);
    });
    server.on('refusal', ({ address, reason, status }) => {
      told.push(`${String(status)} ${reason} ${address ?? ''}`);
    });
    await server.start();

    // * two half-open, the second's third leg come
    const first = halfOf(1);
    const second = halfOf(2);
    const third = halfOf(3);
    const fourth = halfOf(4);
    const firstAccept = await peer.openedAt(first);
    const secondAccept = await peer.openedAt(second);

    await peer.leg(second, { acceptor: secondAccept.acceptor, sequence: 2 });
    await until(() => {
      return peer.heard.length === 3;
    });

    // * every place held: the third takes the first's, a RESET of its pair before its ACCEPT
    const thirdAccept = await peer.openedAt(third, { after: 2 });

    expect(kindsOf(peer.heard.slice(3))).toEqual([ParcelKind.RESET, ParcelKind.ACCEPT]);
    expect(peer.heard[3]).toMatchObject({ acceptor: firstAccept.acceptor, opener: first });
    expect(server.gauges().counts).toMatchObject({ connections: 1, halfOpen: 1 });

    // ! forgotten: the first's late PING draws nothing, so the second's PONG comes next
    await peer.leg(first, { acceptor: firstAccept.acceptor, sequence: 2 });
    await peer.leg(second, { acceptor: secondAccept.acceptor, sequence: 3 });
    await until(() => {
      return peer.heard.length === 6;
    });
    expect(peer.heard[5]).toMatchObject({
      acceptor: secondAccept.acceptor,
      answers: 3,
      kind: ParcelKind.PONG,
    });

    // * every place open: the fourth refused 503, told
    await peer.leg(third, { acceptor: thirdAccept.acceptor, sequence: 2 });
    await peer.open(fourth);
    await until(() => {
      return peer.heard.length === 8;
    });

    expect(kindsOf(peer.heard.slice(6))).toEqual([ParcelKind.PONG, ParcelKind.REFUSE]);
    expect(peer.heard[7]?.status).toBe(503);
    expect(told).toEqual(['connection', 'connection', '503 busy peer']);
    expect(server.gauges().counts).toMatchObject({ connections: 2, halfOpen: 0 });

    await Promise.all([participant.stop(), peer.adapter.stop()]);
  });

  test("past maximumConnectionsPerAddress, an OPEN takes the place of its id's oldest half-open connection, never another id's", async () => {
    const broker = createMemoryBroker();
    const participant = createBrokerParticipant({ adapter: broker.adapter({ id: 'server' }) });
    // * every place held as well at its id's bound: the place its id's bound takes leaves the other
    const server = participant.server({
      maximumConnections: 3,
      maximumConnectionsPerAddress: 2,
      names: ['interop'],
    });
    const peer = await rawPeerOf(broker, 'peer');
    const other = await rawPeerOf(broker, 'other');
    const told: string[] = [];

    server.on('close', () => {
      told.push('close');
    });
    server.on('error', ({ message }) => {
      told.push(message);
    });
    server.on('refusal', ({ status }) => {
      told.push(String(status));
    });
    await server.start();

    // * the oldest half-open connection is another id's
    const own = halfOf(1);
    const first = halfOf(2);
    const second = halfOf(3);
    const third = halfOf(4);
    const ownAccept = await other.openedAt(own);
    const firstAccept = await peer.openedAt(first);
    const secondAccept = await peer.openedAt(second);

    // * its id's two places held: the third takes its first's, never the other id's
    await peer.openedAt(third, { after: 2 });
    expect(kindsOf(peer.heard)).toEqual([
      ParcelKind.ACCEPT,
      ParcelKind.ACCEPT,
      ParcelKind.RESET,
      ParcelKind.ACCEPT,
    ]);
    expect(peer.heard[2]).toMatchObject({ acceptor: firstAccept.acceptor, opener: first });

    // ! its first forgotten: its late PING draws nothing, so its second's PONG comes next; the
    // other id's connection answers its own
    await peer.leg(first, { acceptor: firstAccept.acceptor, sequence: 2 });
    await peer.leg(second, { acceptor: secondAccept.acceptor, sequence: 2 });
    await other.leg(own, { acceptor: ownAccept.acceptor, sequence: 2 });
    await until(() => {
      return peer.heard.length === 5 && other.heard.length === 2;
    });

    expect(peer.heard[4]).toMatchObject({ acceptor: secondAccept.acceptor, kind: ParcelKind.PONG });
    expect(kindsOf(other.heard)).toEqual([ParcelKind.ACCEPT, ParcelKind.PONG]);
    expect(told).toEqual([]);
    expect(server.gauges().counts).toMatchObject({ connections: 2, halfOpen: 1 });

    await Promise.all([participant.stop(), peer.adapter.stop(), other.adapter.stop()]);
  });

  test('in a group, lets its name go once it holds maximumConnections open connections, never counting a half-open one', async () => {
    const broker = createMemoryBroker();
    const participant = createBrokerParticipant({ adapter: broker.adapter({ id: 'server' }) });
    const server = participant.server({
      isInGroup: true,
      maximumConnections: 1,
      names: ['interop'],
    });
    const peer = await rawPeerOf(broker, 'peer');

    await server.start();

    // * a half-open connection lets nothing go: the next OPEN reaches its server, takes its place
    const first = halfOf(1);
    const second = halfOf(2);
    const third = halfOf(3);

    await peer.openedAt(first);
    expect(server.gauges().counts['names']).toBe(1);

    const secondAccept = await peer.openedAt(second, { after: 1 });

    expect(kindsOf(peer.heard)).toEqual([ParcelKind.ACCEPT, ParcelKind.RESET, ParcelKind.ACCEPT]);

    // * its third leg fills it: its name let go, so an OPEN after it finds no subscriber
    await peer.leg(second, { acceptor: secondAccept.acceptor, sequence: 2 });
    await until(() => {
      return server.gauges().counts['names'] === 0;
    });

    expect(await peer.open(third)).toBe(BROKER_PUBLISHED.NO_SUBSCRIBER);
    expect(server.gauges().counts).toMatchObject({ connections: 1, halfOpen: 0, names: 0 });

    await Promise.all([participant.stop(), peer.adapter.stop()]);
  });

  test("reports a half-open connection it lost of its own by its opener's id, with no handle, telling no connection", async () => {
    const broker = createMemoryBroker();
    const participant = createBrokerParticipant({ adapter: broker.adapter({ id: 'server' }) });
    const server = participant.server({ maximumUnsentBytes: 1, names: ['interop'] });
    const peer = broker.adapter({ id: 'peer' });
    const heard: [number | undefined, number | undefined, number | undefined][] = [];
    const told: [string, string | undefined][] = [];

    server.on('error', ({ message }, connectionHandle) => {
      told.push([message, connectionHandle]);
    });
    server.on('connection', () => {
      told.push(['connection', undefined]);
    });
    peer.on('message', ({ payload, settle }) => {
      const read = readParcel(payload);

      heard.push(
        'parcel' in read
          ? [read.parcel.kind, read.parcel.sequence, read.parcel.code]
          : [undefined, undefined, undefined]
      );
      settle();
    });
    await peer.start();
    await peer.subscribe(['bead', 'i', 'peer']);
    await server.start();

    // * its ACCEPT would pass maximumUnsentBytes: the CLOSE that loses it goes alone
    await peer.publish({
      payload: writeParcel({
        acceptor: new Uint8Array(8),
        bound: 65_536,
        id: 'peer',
        incarnation: new Uint8Array(16),
        kind: ParcelKind.OPEN,
        opener: Uint8Array.of(1, 0, 0, 0, 0, 0, 0, 1),
        sequence: 1,
      }),
      topic: ['bead', 's', 'interop'],
    });
    await turn();

    expect(heard).toEqual([[ParcelKind.CLOSE, 1, 4000]]);
    expect(told).toEqual([
      [
        'a half-open connection of peer is closed with 4000: what waits for its broker would pass maximumUnsentBytes, 1 byte',
        undefined,
      ],
    ]);
    expect(server.gauges().counts).toMatchObject({ connections: 0, halfOpen: 0 });

    await participant.stop();
  });

  test("reports what a listener of its events threw, with its connection's handle, or none for a refusal", async () => {
    const broker = createMemoryBroker();
    const participant = createBrokerParticipant({ adapter: broker.adapter({ id: 'server' }) });
    const server = participant.server({ maximumConnections: 1, names: ['interop'] });
    const ada = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });
    const first = ada.client();
    const second = ada.client();
    const told: [string, string | undefined][] = [];

    server.on('connection', () => {
      throw new Error('a connection listener threw');
    });
    server.on('refusal', () => {
      throw new Error('a refusal listener threw');
    });
    server.on('error', ({ message }, connectionHandle) => {
      told.push([message, connectionHandle]);
    });
    await server.start();
    await first.connect({ server: 'interop' });
    await turn();

    // * past maximumConnections: refused 503, its listener's throw reported with no handle
    const refused = await second.connect({ server: 'interop' }).catch((reason: unknown) => {
      return reason;
    });

    expect((refused as Error).cause).toMatchObject({ reason: 'busy', status: 503 });
    expect(told).toEqual([
      ['a connection listener threw', 'type=BROKER;participant=ada;ordinal=1'],
      ['a refusal listener threw', undefined],
    ]);
    expect(first.isOpen()).toBe(true);

    await first.disconnect();
    await Promise.all([participant.stop(), ada.stop()]);
  });

  test('refuses to send what is no envelope, keeping the connection, and holds a connection secure as its application says where it says', async () => {
    const broker = createMemoryBroker();
    const participant = createBrokerParticipant({ adapter: broker.adapter({ id: 'server' }) });
    const server = participant.server({ names: ['interop'], secure: false });
    const ada = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });
    const client = ada.client();

    await server.start();
    await client.connect({ server: 'interop' });
    await turn();

    const handle = server.clients[0]?.connectionHandle ?? 'type=BROKER;participant=ada;ordinal=1';

    await expect(server.send({ data: 'text' }, handle)).rejects.toThrow(
      new ProgrammerError('a broker connection carries envelopes, as bytes')
    );

    // * both its legs in memory, secure; its application says its own is not, and its ACCEPT so
    expect([client.isOpen(), server.isSecure(handle), client.isSecure]).toEqual([
      true,
      false,
      false,
    ]);

    await client.disconnect();
    await Promise.all([participant.stop(), ada.stop()]);
  });

  // spec 15.12.17: a router whose release is its next task's resumes a connection that may be gone
  test('lets be a pause and a resume its router asks of a connection gone, its participant holding a paused one in order', async () => {
    const broker = createMemoryBroker();
    const participant = createBrokerParticipant({ adapter: broker.adapter({ id: 'server' }) });
    const server = participant.server({ names: ['interop'] });
    const ada = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });
    const client = ada.client();
    const told: number[] = [];

    server.on('message', ({ data }) => {
      told.push(...(data as Uint8Array));
    });
    await server.start();
    await client.connect({ server: 'interop' });
    await turn();

    const handle = server.clients[0]?.connectionHandle ?? 'type=BROKER;participant=ada;ordinal=1';

    server.pause(handle);

    for (const byte of [1, 2]) {
      await client.send({ data: Uint8Array.of(byte) });
    }

    await until(() => {
      return told.length > 0;
    });

    expect(told).toEqual([]);

    server.resume(handle);
    await until(() => {
      return told.length === 2;
    });

    expect(told).toEqual([1, 2]);

    // * a router's late resume of a connection gone: let be
    await client.disconnect();
    await turn();
    server.pause(handle);
    server.resume(handle);

    expect(server.clients).toEqual([]);

    await Promise.all([participant.stop(), ada.stop()]);
  });

  test('starts once its broker holds each name it serves, fails its start on a name refused, and stops once it let each go', async () => {
    const broker = createMemoryBroker();
    const adapter = broker.adapter({ id: 'server' });
    // each SUBSCRIBE and UNSUBSCRIBE of a name answered when the test says, or refused
    const answers: { refuse: (error: Error) => void; settle: () => void; what: string }[] = [];
    const held = Object.assign(Object.create(adapter) as IBrokerAdapter, {
      subscribe: (topic: BrokerTopic, options?: Parameters<IBrokerAdapter['subscribe']>[1]) => {
        if (topic[1] !== 's') {
          return adapter.subscribe(topic, options);
        }

        return new Promise<void>((resolve, reject) => {
          answers.push({
            refuse: reject,
            settle: () => {
              void adapter.subscribe(topic, options).then(resolve);
            },
            what: `subscribe ${topic.join('/')}`,
          });
        });
      },
      unsubscribe: (topic: BrokerTopic) => {
        return new Promise<void>((resolve, reject) => {
          answers.push({
            refuse: reject,
            settle: () => {
              void adapter.unsubscribe(topic).then(resolve);
            },
            what: `unsubscribe ${topic.join('/')}`,
          });
        });
      },
    });
    const participant = createBrokerParticipant({ adapter: held });
    const server = participant.server({ names: ['ada', 'bob'] });
    const reported: string[] = [];

    server.on('error', ({ message }) => {
      reported.push(message);
    });

    let isStarted = false;
    const starting = server.start().then(() => {
      isStarted = true;
    });

    await turn();
    expect(
      answers.map(({ what }) => {
        return what;
      })
    ).toEqual(['subscribe bead/s/ada', 'subscribe bead/s/bob']);
    answers[0]?.settle();
    await turn();

    // * the gauge counts a name from its SUBACK: one held, one asked
    expect([isStarted, server.gauges().counts['names']]).toEqual([false, 1]);
    answers[1]?.settle();
    await starting;
    expect(server.gauges().counts['names']).toBe(2);

    let isStopped = false;
    const stopping = server.stop().then(() => {
      isStopped = true;
    });

    await turn();

    // * to its UNSUBACK, each name let go at once
    const unsubscribing = answers.splice(0).filter(({ what }) => {
      return what.startsWith('unsubscribe');
    });

    expect(
      unsubscribing.map(({ what }) => {
        return what;
      })
    ).toEqual(['unsubscribe bead/s/ada', 'unsubscribe bead/s/bob']);
    expect([isStopped, server.gauges().counts['names']]).toEqual([false, 2]);
    unsubscribing[0]?.settle();
    await turn();
    expect([isStopped, server.gauges().counts['names']]).toEqual([false, 1]);

    // * one its broker refuses to let go is reported, and counted still, and its stop settles all
    // the same
    unsubscribing[1]?.refuse(new Error('its broker refused to let bead/s/bob go: 0x80'));
    await stopping;
    expect([server.gauges().counts['names'], reported]).toEqual([
      1,
      ['its broker refused to let bead/s/bob go: 0x80'],
    ]);

    // * its participant's stop lets it go again, and its stopped clears it
    const ending = participant.stop();

    expect(
      answers.map(({ what }) => {
        return what;
      })
    ).toEqual(['unsubscribe bead/s/bob']);
    answers.shift()?.settle();
    await ending;
    expect(server.gauges().counts['names']).toBe(0);

    // a name its broker refuses fails the start, and is not held
    const other = createBrokerParticipant({
      adapter: Object.assign(Object.create(broker.adapter({ id: 'other' })) as IBrokerAdapter, {
        subscribe: (topic: BrokerTopic) => {
          return topic[1] === 's'
            ? Promise.reject(new Error('its broker refused the subscription to bead/s/carol: 0x87'))
            : Promise.resolve();
        },
      }),
    });
    const refused = other.server({ names: ['carol'] });

    await expect(refused.start()).rejects.toThrow('0x87');
    expect(refused.gauges().counts['names']).toBe(0);
    await other.stop();
  });

  test("fails its start at the first name refused, another's answer still awaited, and lets go of each name granted it before or after (spec 15.21)", async () => {
    test.setTimeout(20_000);

    for (const isGrantedBefore of [false, true]) {
      const what = isGrantedBefore ? 'granted before the refusal' : 'granted after it';
      const control = createNameControl();
      const broker = createMemoryBroker();
      const participant = createBrokerParticipant({
        adapter: control.wrap(broker.adapter({ id: 'server' })),
      });
      const server = participant.server({ names: ['orders', 'admin'] });
      const told: string[] = [];

      participant.on('debug', (event) => {
        if (event.event === 'names') {
          told.push(`${String(event.name)} ${event.isHeld === true ? 'held' : 'let go'}`);
        }
      });

      try {
        control.isHoldingSubscribes = true;

        const starting = startOf(server.start());

        await untilHolds(() => {
          return control.subscribes.length === 2;
        });

        if (isGrantedBefore) {
          control.subscribes[0]?.grant();
          await turn();
          expect(server.gauges().counts['names'], what).toBe(1);
        }

        control.subscribes[1]?.refuse();
        await turn();
        expect(starting.said, what).toContain(REFUSED.message);
        expect(askedOf(control, 'unsubscribe'), `${what}: its let-go asked`).toBe(1);

        if (!isGrantedBefore) {
          control.subscribes[0]?.grant();
        }

        // * three seconds of real time: past spec 15.12's two, a word of it told late would show
        await new Promise((resolve) => {
          setTimeout(resolve, 3_000);
        });
        expect(told, what).toEqual(isGrantedBefore ? ['orders held', 'orders let go'] : []);
        expect(server.gauges().counts['names'], what).toBe(0);

        // * its broker holds nothing for it: an OPEN to that name finds no subscriber
        const peer = await rawPeerOf(broker, 'peer');

        expect(
          await peer.adapter.publish({
            payload: Uint8Array.of(0),
            topic: ['bead', 's', 'orders'],
          }),
          what
        ).toBe(BROKER_PUBLISHED.NO_SUBSCRIBER);
        await peer.adapter.stop();
      } finally {
        await participant.stop();
      }
    }
  });

  test("fails a server's start at its name's refusal as another server's name awaits its answer, both asked at once (spec 15.21)", async () => {
    for (const isLinkedBefore of [false, true]) {
      const what = isLinkedBefore ? 'over a participant linked' : 'as they link their participant';
      const control = createNameControl();
      const participant = createBrokerParticipant({
        adapter: control.wrap(createMemoryBroker().adapter({ id: 'server' })),
      });
      const orders = participant.server({ names: ['orders'] });
      const admin = participant.server({ names: ['admin'] });

      try {
        if (isLinkedBefore) {
          await participant.start();
        }

        control.isHoldingSubscribes = true;

        const first = startOf(orders.start());
        const second = startOf(admin.start());

        await untilHolds(() => {
          return control.subscribes.length === 2;
        });
        control.subscribes[1]?.refuse();
        await turn();
        expect(second.said, what).toContain(REFUSED.message);
        expect(first.said, `${what}: the other awaits its own`).toBeUndefined();

        // * its own name granted, it starts (docs/support.md, "Differences")
        control.subscribes[0]?.grant();
        await turn();
        expect(first.said, what).toBe('started');
        expect([...participant.names], what).toEqual(['orders']);
      } finally {
        await participant.stop();
      }
    }
  });

  test("refuses 503 an OPEN to a name its broker granted while its server's start awaits another (spec 15.18)", async () => {
    const control = createNameControl();
    const broker = createMemoryBroker();
    const participant = createBrokerParticipant({
      adapter: control.wrap(broker.adapter({ id: 'server' })),
    });
    const server = participant.server({ names: ['interop', 'admin'] });
    const refusals: number[] = [];
    const peer = await rawPeerOf(broker, 'peer');

    server.on('refusal', ({ status }) => {
      refusals.push(status);
    });

    try {
      control.isHoldingSubscribes = true;

      const starting = startOf(server.start());

      await untilHolds(() => {
        return control.subscribes.length === 2;
      });
      control.subscribes[0]?.grant();
      await turn();
      expect([participant.isLinked, starting.said]).toEqual([true, undefined]);

      await peer.open(halfOf(1));
      await until(() => {
        return peer.heard.length === 1;
      });
      expect(
        peer.heard.map(({ kind, status }) => {
          return [kind, status];
        })
      ).toEqual([[ParcelKind.REFUSE, 503]]);
      expect([refusals, starting.said]).toEqual([[503], undefined]);

      // * once its start settled, the next OPEN is taken
      control.subscribes[1]?.grant();
      await turn();
      expect(starting.said).toBe('started');
      await peer.openedAt(halfOf(2));
    } finally {
      await peer.adapter.stop();
      await participant.stop();
    }
  });

  test("a server's transport that stops hands each name's unsubscription before each CLOSE of 1001, and settles once its broker let each go (spec 15.21)", async () => {
    const broker = createMemoryBroker();
    const adapter = broker.adapter({ id: 'server' });
    // what its participant asks of its adapter, in its order, but its peers' departures, each
    // name's unsubscription held until the test answers it
    const log: string[] = [];
    const letting: (() => void)[] = [];
    const held = Object.assign(Object.create(adapter) as IBrokerAdapter, {
      publish: (publication: Parameters<IBrokerAdapter['publish']>[0]) => {
        log.push(`publish ${publication.topic.join('/')}`);

        return adapter.publish(publication);
      },
      unsubscribe: (topic: BrokerTopic) => {
        if (topic[1] !== 's') {
          return adapter.unsubscribe(topic);
        }

        log.push(`unsubscribe ${topic.join('/')}`);

        return new Promise<void>((resolve, reject) => {
          letting.push(() => {
            adapter.unsubscribe(topic).then(resolve, reject);
          });
        });
      },
    });
    const participant = createBrokerParticipant({ adapter: held });
    const server = participant.server({ names: ['ada', 'bob'] });
    const clients = createBrokerParticipant({ adapter: broker.adapter({ id: 'client' }) });
    const closes: boolean[] = [];
    const client = clients.client();

    client.on('close', (wasClean) => {
      closes.push(wasClean);
    });
    await server.start();
    await client.connect({ server: 'ada' });
    await until(() => {
      return server.clients.length === 1;
    });

    const from = log.length;
    let isStopped = false;
    const stopping = server.stop().then(() => {
      isStopped = true;
    });

    // * in its turn, each name's unsubscription, then each CLOSE: nothing waits for its broker
    await until(() => {
      return log.length - from === 3;
    });
    expect(log.slice(from), "each name's unsubscription, then its CLOSE").toEqual([
      'unsubscribe bead/s/ada',
      'unsubscribe bead/s/bob',
      'publish bead/i/client',
    ]);
    await until(() => {
      return closes.length === 1;
    });
    expect(closes, 'closed with 1001').toEqual([false]);
    await turn();
    expect([isStopped, server.gauges().counts['names']], 'counted to its UNSUBACK').toEqual([
      false,
      2,
    ]);

    // * settled once its broker let each go, its participant's link kept
    letting.shift()?.();
    await turn();
    expect([isStopped, server.gauges().counts['names']], 'one let go').toEqual([false, 1]);
    letting.shift()?.();
    await stopping;
    expect(server.gauges().counts['names'], 'none held').toBe(0);
    expect(participant.isLinked, "its participant's link kept").toBe(true);
    await Promise.all([participant.stop(), clients.stop()]);
  });

  test('serves its name again in its group once a connection closes as its broker lets it go, and reports a name its broker refuses to let go or to serve again', async () => {
    const broker = createMemoryBroker();
    const { answers, held } = holdingOf(broker.adapter({ id: 'server' }));
    const participant = createBrokerParticipant({ adapter: held });
    const server = participant.server({
      isInGroup: true,
      maximumConnections: 1,
      names: ['interop'],
    });
    const clients = createBrokerParticipant({ adapter: broker.adapter({ id: 'client' }) });
    const reported: string[] = [];
    const closes: boolean[] = [];
    const asked = (what: string): number => {
      return answers.filter((answer) => {
        return answer.what === what;
      }).length;
    };

    server.on('error', ({ message }) => {
      reported.push(message);
    });
    server.on('close', (wasClean) => {
      closes.push(wasClean);
    });

    const starting = server.start();

    await until(() => {
      return answers.length === 1;
    });
    answers.shift()?.settle();
    await starting;
    await clients.start();

    // * full at its first connection: its name let go of, counted until its UNSUBACK came
    const first = clients.client();

    await first.connect({ server: 'interop' });
    await until(() => {
      return asked('unsubscribe bead/s/interop') === 1;
    });

    // a connection that closes meanwhile asks nothing of a name its broker still holds, and asks
    // it anew once its broker let it go
    await first.disconnect();
    await until(() => {
      return closes.length > 0;
    });
    await turn();
    expect(asked('subscribe bead/s/interop')).toBe(0);
    answers.shift()?.settle();
    await until(() => {
      return asked('subscribe bead/s/interop') === 1;
    });
    answers.shift()?.settle();
    await until(() => {
      return server.gauges().counts['names'] === 1;
    });
    expect(server.gauges().counts['names']).toBe(1);

    // * one its broker refuses to let go is reported, and held still: served again, its
    // subscription asked anew, its grant telling nothing, counted all along (spec 15.21)
    const second = clients.client();

    await second.connect({ server: 'interop' });
    await until(() => {
      return asked('unsubscribe bead/s/interop') === 1;
    });
    answers.shift()?.refuse(new Error('its broker refused to let bead/s/interop go: 0x80'));
    await until(() => {
      return reported.length > 0;
    });
    await second.disconnect();
    await until(() => {
      return closes.length > 1 && asked('subscribe bead/s/interop') === 1;
    });
    expect(server.gauges().counts['names']).toBe(1);
    answers.shift()?.settle();
    await turn();
    expect([answers.length, server.gauges().counts['names']]).toEqual([0, 1]);

    // and one its broker refuses to serve again, once it let it go, is reported, and left unheld
    const third = clients.client();

    await third.connect({ server: 'interop' });
    await until(() => {
      return asked('unsubscribe bead/s/interop') === 1;
    });
    answers.shift()?.settle();
    await until(() => {
      return server.gauges().counts['names'] === 0;
    });
    await third.disconnect();
    await until(() => {
      return asked('subscribe bead/s/interop') === 1;
    });
    answers
      .shift()
      ?.refuse(
        new Error('its broker refused the subscription to $share/interop/bead/s/interop: 0x87')
      );
    await until(() => {
      return reported.length > 1;
    });
    expect(reported).toEqual([
      'its broker refused to let bead/s/interop go: 0x80',
      'the name interop is not served: its broker refused the subscription to $share/interop/bead/s/interop: 0x87',
    ]);
    expect(server.gauges().counts['names']).toBe(0);
    await Promise.all([clients.stop(), participant.stop()]);
  });

  test("refuses 503 each OPEN it holds when its stop is called as its participant's link tells up (spec 15.21)", async () => {
    const broker = createMemoryBroker();
    const inner = broker.adapter({ id: 'server' });
    const control = createNameControl();
    const participant = createBrokerParticipant({
      adapter: control.wrap(inner),
      heartbeat: Infinity,
      reconnect: { delay: 0 },
    });
    const server = participant.server({ names: ['interop'] });
    const peer = await rawPeerOf(broker, 'peer');
    const refusals: number[] = [];
    let stopping: Promise<void> | undefined;

    server.on('refusal', ({ status }) => {
      refusals.push(status);
    });
    await server.start();

    try {
      // * an OPEN held as its participant links anew
      control.isHoldingSubscribes = true;
      inner.lose();
      await until(() => {
        return control.subscribes.length === 1;
      });
      await peer.open(halfOf(1));
      await until(() => {
        return server.gauges().counts['halfOpen'] === 1;
      });
      expect(peer.heard, 'held: unanswered').toEqual([]);

      // * its stop called as its participant's link tells up
      participant.on('debug', (event) => {
        if (event.event === 'link' && event.state === 'up') {
          stopping ??= server.stop();
        }
      });
      control.subscribes[0]?.grant();
      await until(() => {
        return stopping !== undefined;
      });
      await stopping;
      await until(() => {
        return peer.heard.length > 0;
      });
      expect(kindsOf(peer.heard), 'refused').toEqual([ParcelKind.REFUSE]);
      expect([peer.heard[0]?.status, refusals], '503, told').toEqual([503, [503]]);
    } finally {
      control.isHoldingSubscribes = false;
      await Promise.all([participant.stop(), peer.adapter.stop()]);
    }
  });

  test("gives up its own wait as it stops while its participant links, its participant's link and its sibling's start kept (spec 15.21)", async () => {
    const { asked, held, release } = heldStartOf(createMemoryBroker().adapter({ id: 'server' }));
    const participant = createBrokerParticipant({ adapter: held });
    const server = participant.server({ names: ['interop'] });
    const sibling = participant.server({ names: ['echo'] });
    const starting = startOf(server.start());
    const opening = sibling.start();

    await until(() => {
      return asked.includes('start');
    });
    expect(await outcomeOf(server.stop()), 'its stop').toBe('settled');
    await turn();
    expect([starting.said, server.isClosed()], 'its start ended').toEqual([OVERTAKEN, true]);
    expect([participant.isLinked, sibling.isConnecting()], 'its adapter starting still').toEqual([
      false,
      true,
    ]);

    release();
    expect(await outcomeOf(opening), "its sibling's start").toBe('settled');
    // * how long a name that must not be asked is waited for
    await sleep(2_500);
    expect([sibling.isOpen(), server.isClosed()]).toEqual([true, true]);
    expect(
      asked.filter((what) => {
        return what === 'start';
      }),
      'its adapter started once'
    ).toHaveLength(1);
    expect(asked, 'its name never asked').not.toContain('subscribe bead/s/interop');
    await participant.stop();
  });

  // a server's start takes a signal on this side alone, over a broker
  test("gives up its own wait as its start's signal aborts, its sibling's start going on", async () => {
    const { asked, held, release } = heldStartOf(createMemoryBroker().adapter({ id: 'server' }));
    const participant = createBrokerParticipant({ adapter: held });
    const server = participant.server({ names: ['interop'] });
    const sibling = participant.server({ names: ['echo'] });
    const giving = new AbortController();
    const starting = server.start({ signal: giving.signal });
    const cancelled = expect(starting).rejects.toBeInstanceOf(CancelError);
    const opening = sibling.start();

    await until(() => {
      return asked.includes('start');
    });
    giving.abort();
    expect(await outcomeOf(cancelled), 'its start').toBe('settled');
    expect(server.isClosed()).toBe(true);

    release();
    expect(await outcomeOf(opening), "its sibling's start").toBe('settled');
    await sleep(2_500);
    expect([sibling.isOpen(), server.isClosed()]).toEqual([true, true]);
    expect(
      asked.filter((what) => {
        return what === 'start';
      }),
      'its adapter started once'
    ).toHaveLength(1);
    expect(asked, 'its name never asked').not.toContain('subscribe bead/s/interop');
    await participant.stop();
  });

  test('lets go of its names as it stops while its broker has them to grant, and settles once each let-go is answered (spec 15.21)', async () => {
    const { answers, held } = holdingOf(createMemoryBroker().adapter({ id: 'server' }));
    const participant = createBrokerParticipant({ adapter: held });
    const sibling = participant.server({ names: ['echo'] });
    const server = participant.server({ names: ['interop'] });
    const names: unknown[] = [];

    participant.on('debug', ({ event, isHeld, name }) => {
      if (event === 'names') {
        names.push([name, isHeld]);
      }
    });

    const opening = sibling.start();

    await until(() => {
      return answers.length === 1;
    });
    answers.shift()?.settle();
    await opening;

    const starting = startOf(server.start());

    await until(() => {
      return answers.length === 1;
    });

    const stopping = startOf(server.stop());

    await until(() => {
      return answers.length === 2;
    });
    await turn();
    expect(
      answers.map(({ what }) => {
        return what;
      })
    ).toEqual(['subscribe bead/s/interop', 'unsubscribe bead/s/interop']);
    expect(stopping.said, "awaiting its broker's word").toBeUndefined();

    const [granting, leaving] = answers.splice(0);

    leaving?.settle();
    await until(() => {
      return starting.said !== undefined;
    });
    expect([stopping.said, starting.said], 'its subscription unanswered still').toEqual([
      'started',
      OVERTAKEN,
    ]);

    // * answered once its server stopped: held by none
    granting?.settle();
    await sleep(2_500);
    expect(names, 'its name never told held').toEqual([['echo', true]]);
    expect([server.isClosed(), server.gauges().counts['names'], sibling.isOpen()]).toEqual([
      true,
      0,
      true,
    ]);
    expect(answers, 'nothing asked again').toEqual([]);

    const ending = participant.stop();

    await until(() => {
      return answers.length === 1;
    });
    answers.shift()?.settle();
    await ending;

    // * a let-go answered at once is asked once too, by the stop alone
    const control = createNameControl();

    control.isHoldingSubscribes = true;
    control.isLettingGoAtOnce = true;

    const quick = createBrokerParticipant({
      adapter: control.wrap(createMemoryBroker().adapter({ id: 'server' })),
    });
    const quickly = quick.server({ names: ['interop'] });
    const overtaken = startOf(quickly.start());

    await untilHolds(() => {
      return control.subscribes.length === 1;
    });
    await quickly.stop();
    await turn();
    expect(overtaken.said).toBe(OVERTAKEN);
    expect(askedOf(control, 'unsubscribe')).toBe(1);
    control.subscribes[0]?.grant();
    await quick.stop();
  });

  test("settles a dispose its participant's start awaits", async () => {
    const adapter = createMemoryBroker().adapter({ id: 'server' });
    const disposing = Promise.withResolvers<void>();
    // * its adapter's start, its application's code, disposes of the server and awaits it
    const held = Object.assign(Object.create(adapter) as IBrokerAdapter, {
      start: async (options?: Parameters<IBrokerAdapter['start']>[0]) => {
        const disposed = server[Symbol.asyncDispose]();

        disposed.then(disposing.resolve, disposing.reject);
        await disposed;
        await adapter.start(options);
      },
    });
    const participant = createBrokerParticipant({ adapter: held });
    const server = participant.server({ names: ['interop'] });
    const starting = startOf(server.start());

    expect(await outcomeOf(disposing.promise), 'its dispose').toBe('settled');
    await until(() => {
      return participant.isLinked;
    });
    expect([starting.said, server.isClosed(), participant.isLinked]).toEqual([
      OVERTAKEN,
      true,
      true,
    ]);
    await participant.stop();
  });

  test('gives its names back as its dispose settles, and none at its stop (spec 15.16)', async () => {
    const control = createNameControl();
    const broker = createMemoryBroker();
    const participant = createBrokerParticipant({
      adapter: control.wrap(broker.adapter({ id: 'server' })),
    });
    const peer = createBrokerParticipant({ adapter: broker.adapter({ id: 'client' }) });
    const make = () => {
      return participant.server({ names: ['a'] });
    };
    const duplicate = new ProgrammerError(
      'the name a is served already by a server transport of this participant'
    );
    const unused = make();

    await unused[Symbol.asyncDispose]();
    const stopped = make();

    try {
      await stopped.start();
      await stopped.stop();
      expect(make).toThrow(duplicate);

      control.isHoldingSubscribes = true;
      const failing = stopped.start();
      const failed = expect(failing).rejects.toThrow(REFUSED.message);

      await untilHolds(() => {
        return control.subscribes.length === 1;
      });
      control.subscribes[0]?.refuse();
      await failed;
      expect(make).toThrow(duplicate);

      control.isHoldingSubscribes = false;
      await stopped.start();
      control.isHoldingUnsubscribes = true;
      const disposing = stopped[Symbol.asyncDispose]();

      await untilHolds(() => {
        return control.unsubscribes.length === 1;
      });
      expect(make).toThrow(duplicate);
      control.unsubscribes[0]?.grant();
      await disposing;

      const replacement = make();

      control.isHoldingUnsubscribes = false;
      await replacement.start();
      const client = peer.client();

      await client.connect({ server: 'a' });
      expect(client.isOpen()).toBe(true);
      await stopped[Symbol.asyncDispose]();
      expect(make).toThrow(duplicate);

      const before = askedOf(control, 'unsubscribe');

      await peer.stop();
      await participant[Symbol.asyncDispose]();
      await replacement[Symbol.asyncDispose]();
      expect(askedOf(control, 'unsubscribe') - before).toBe(1);
      await expect(make().start()).rejects.toThrow('the participant server is disposed');
    } finally {
      control.isHoldingUnsubscribes = false;
      control.unsubscribes.forEach((answer) => {
        answer.grant();
      });
      await peer.stop();
      await participant[Symbol.asyncDispose]();
    }
  });

  test('asks a name again once what a disposed transport left under way on it was answered, the let-go of a failed start or a subscription its dispose met (spec 15.21)', async () => {
    for (const isFailedStart of [true, false]) {
      const control = createNameControl();
      const broker = createMemoryBroker();
      const participant = createBrokerParticipant({
        adapter: control.wrap(broker.adapter({ id: 'server' })),
      });
      const peer = createBrokerParticipant({ adapter: broker.adapter({ id: 'client' }) });
      const server = participant.server({ names: isFailedStart ? ['a', 'b'] : ['a'] });

      control.isHoldingSubscribes = true;
      control.isHoldingUnsubscribes = isFailedStart;
      const opening = server.start();
      const ended = expect(opening).rejects.toThrow(isFailedStart ? REFUSED.message : OVERTAKEN);

      try {
        await untilHolds(() => {
          return control.subscribes.length === (isFailedStart ? 2 : 1);
        });
        if (isFailedStart) {
          control.subscribes[0]?.grant();
          control.subscribes[1]?.refuse();

          await ended;
          await untilHolds(() => {
            return control.unsubscribes.length > 0;
          });
        }
        await server[Symbol.asyncDispose]();
        await ended;

        control.isHoldingSubscribes = false;
        const before = askedOf(control, 'subscribe');
        const replacement = participant.server({ names: ['a'] });
        const starting = replacement.start();

        await sleep(2500);
        expect(replacement.isConnecting()).toBe(true);
        expect(askedOf(control, 'subscribe')).toBe(before);
        if (isFailedStart) {
          for (const answer of control.unsubscribes) {
            answer.grant();
          }
        } else {
          control.subscribes[0]?.answer();
        }

        await starting;
        expect(replacement.isOpen()).toBe(true);
        expect(askedOf(control, 'subscribe')).toBe(before + 1);
        const client = peer.client();

        await client.connect({ server: 'a' });
        expect(client.isOpen()).toBe(true);
      } finally {
        control.isHoldingUnsubscribes = false;
        control.isHoldingSubscribes = false;
        for (const answer of [...control.unsubscribes, ...control.subscribes]) {
          answer.answer();
        }
        await peer.stop();
        await participant[Symbol.asyncDispose]();
      }
    }
  });

  test("tells its participant's reports once it is disposed too, while no other server transport of that participant stands", async () => {
    const broker = createMemoryBroker();
    const participant = createBrokerParticipant({ adapter: broker.adapter({ id: 'server' }) });
    const sender = broker.adapter({ id: 'sender' });
    const heard: string[] = [];
    const serverOf = (name: string): ReturnType<typeof participant.server> => {
      const server = participant.server({ names: [name] });

      server.on('error', () => {
        heard.push(name);
      });

      return server;
    };
    // a message that is no parcel, which its participant reports
    const reported = async (count: number): Promise<void> => {
      await sender.publish({ topic: ['bead', 'i', 'server'], payload: Uint8Array.of(0) });
      await untilHolds(() => {
        return heard.length >= count;
      });
    };

    await sender.start();

    const first = serverOf('a');

    await first.start();
    await first[Symbol.asyncDispose]();
    await reported(1);

    const second = serverOf('b');

    await reported(2);
    await second[Symbol.asyncDispose]();
    // * a later dispose gives nothing back
    await first[Symbol.asyncDispose]();
    await reported(3);
    await participant[Symbol.asyncDispose]();
    await sender.stop();

    expect(heard).toEqual(['a', 'b', 'b']);
  });

  test("holds no server transport disposed while another stands, nor once its participant's dispose settled", async () => {
    setFlagsFromString('--expose_gc');
    const collect = runInNewContext('gc') as () => void;
    setFlagsFromString('--no-expose_gc');

    for (const ends of ['another stands', 'another is built', "its participant's dispose"]) {
      const participant = createBrokerParticipant({
        adapter: createMemoryBroker().adapter({ id: 'server' }),
      });

      if (ends === 'another stands') {
        await participant.server({ names: ['b'] }).start();
      }

      // * what its listener holds, reached through that transport alone
      const held = await (async (): Promise<WeakRef<object>> => {
        const pool = { reports: 0 };
        const server = participant.server({ names: ['a'] });

        server.on('error', () => {
          pool.reports += 1;
        });
        await server.start();
        await server[Symbol.asyncDispose]();

        return new WeakRef(pool);
      })();

      if (ends === 'another is built') {
        await participant.server({ names: ['a'] }).start();
      } else if (ends === "its participant's dispose") {
        await participant[Symbol.asyncDispose]();
      }

      await expect
        .poll(
          async () => {
            collect();
            await sleep(0);

            return held.deref();
          },
          { message: ends }
        )
        .toBeUndefined();
      // * the participant referenced to here, a later dispose of it settling with the first
      await participant[Symbol.asyncDispose]();
    }
  });

  test('serves a name taken again as its new transport says, alone or in its group, and leaves the disposed one nothing of it (spec 15.16)', async () => {
    for (const startsInGroup of [false, true]) {
      const broker = createMemoryBroker();
      const adapter = broker.adapter({ id: 'server' });
      const calls: string[] = [];
      const recorded = Object.assign(Object.create(adapter) as IBrokerAdapter, {
        subscribe: (topic: BrokerTopic, options?: Parameters<IBrokerAdapter['subscribe']>[1]) => {
          if (topic[1] === 's') {
            calls.push(options?.group === undefined ? 'subscribe a' : 'subscribe a in group a');
          }

          return adapter.subscribe(topic, options);
        },
        unsubscribe: (topic: BrokerTopic) => {
          if (topic[1] === 's') {
            calls.push('unsubscribe a');
          }

          return adapter.unsubscribe(topic);
        },
      });
      const participant = createBrokerParticipant({ adapter: recorded });
      const errors: number[] = Array.from({ length: 6 }, () => {
        return 0;
      });
      const sender = broker.adapter({ id: 'sender' });

      try {
        for (let round = 0; round < errors.length; round += 1) {
          const server = participant.server({
            names: ['a'],
            isInGroup: round % 2 === 0 ? startsInGroup : !startsInGroup,
          });

          server.on('error', () => {
            errors[round] = (errors[round] ?? 0) + 1;
          });
          await server.start();
          expect(server.gauges().counts['names']).toBe(1);
          if (round < errors.length - 1) {
            await server[Symbol.asyncDispose]();
            expect(server.gauges().counts['names']).toBe(0);
          }
        }

        expect(calls.slice(0, 3)).toEqual(
          startsInGroup
            ? ['subscribe a in group a', 'unsubscribe a', 'subscribe a']
            : ['subscribe a', 'unsubscribe a', 'subscribe a in group a']
        );
        await sender.start();
        await sender.publish({ topic: ['bead', 's', 'a'], payload: Uint8Array.of(0) });
        await untilHolds(() => {
          return errors.at(-1) === 1;
        });
        expect(errors).toEqual([0, 0, 0, 0, 0, 1]);
      } finally {
        await sender.stop();
        await participant[Symbol.asyncDispose]();
      }
    }
  });

  test('drops an OPEN to a name its broker did not let go once its transport is disposed or stopped, or another was built and never started, and asks that let-go again (spec 15.21)', async () => {
    for (const state of ['disposed', 'stopped', 'unstarted'] as const) {
      const control = createNameControl();
      const broker = createMemoryBroker();
      const participant = createBrokerParticipant({
        adapter: control.wrap(broker.adapter({ id: 'server' })),
      });
      const receiving = broker.adapter({ id: 'other' });
      const publishing = Promise.withResolvers<void>();
      const holding = Object.assign(Object.create(receiving) as IBrokerAdapter, {
        publish: async (publication: Parameters<IBrokerAdapter['publish']>[0]) => {
          const read = readParcel(publication.payload);

          if ('parcel' in read && read.parcel.kind === ParcelKind.ACCEPT) {
            await publishing.promise;
          }

          return receiving.publish(publication);
        },
      });
      const other = createBrokerParticipant({ adapter: holding });
      const peer = createBrokerParticipant({ adapter: broker.adapter({ id: 'client' }) });
      const first = participant.server({ names: ['a'] });
      const second = other.server({ names: ['a'] });
      const reports: string[] = [];
      const refusals: number[] = [];
      const offTopic: string[] = [];

      participant.on('error', (error) => {
        reports.push(error.message);
      });
      participant.on('debug', (event) => {
        if (event.verdict === 'off-topic') {
          offTopic.push(event.topic?.join('/') ?? '');
        }
      });
      first.on('refusal', ({ status }) => {
        refusals.push(status);
      });
      try {
        await first.start();
        control.refusing = REFUSED;
        if (state === 'stopped') {
          await first.stop();
        } else {
          await first[Symbol.asyncDispose]();
        }
        if (state === 'unstarted') {
          const unstarted = participant.server({ names: ['a'] });

          unstarted.on('refusal', ({ status }) => {
            refusals.push(status);
          });
        }

        await second.start();
        const client = peer.client();
        const opening = client.connect({ server: 'a', timeout: 2500 });

        await untilHolds(() => {
          return askedOf(control, 'unsubscribe') === 2;
        });
        publishing.resolve();
        await opening;
        expect(client.isOpen()).toBe(true);
        await other[Symbol.asyncDispose]();
        await expect(peer.client().connect({ server: 'a', timeout: 2500 })).rejects.toThrow(
          'timed out after 2500ms'
        );

        expect(askedOf(control, 'unsubscribe')).toBe(3);
        expect(reports).toEqual([REFUSED.message]);
        expect(refusals).toEqual([]);
        expect(offTopic).toEqual(state === 'disposed' ? ['bead/s/a', 'bead/s/a'] : []);
        await participant.stop();
        expect(askedOf(control, 'unsubscribe')).toBe(4);
      } finally {
        publishing.resolve();
        await peer.stop();
        await other[Symbol.asyncDispose]();
        await participant[Symbol.asyncDispose]();
      }
    }
  });

  test('lets go again of a name its broker holds otherwise before it asks it alone or in its group, and fails its start where its broker does not (spec 15.21)', async () => {
    for (const isInGroup of [true, false]) {
      for (const isAgainRefused of [false, true]) {
        const control = createNameControl();
        const participant = createBrokerParticipant({
          adapter: control.wrap(createMemoryBroker().adapter({ id: 'server' })),
        });
        const first = participant.server({ isInGroup, names: ['a'] });

        try {
          await first.start();
          control.refusing = REFUSED;
          await first[Symbol.asyncDispose]();
          const replacement = participant.server({ isInGroup: !isInGroup, names: ['a'] });

          if (isAgainRefused) {
            const how = isInGroup ? 'in its group' : 'alone';

            await expect(replacement.start()).rejects.toThrow(
              'the name a is still held ' + how + ', its let-go having failed'
            );
            expect(control.asked).toEqual([
              'subscribe',
              'unsubscribe',
              'unsubscribe',
              'unsubscribe',
            ]);
            await participant.stop();
            await participant.start();
          } else {
            control.refusing = undefined;
          }

          await replacement.start();
          expect(replacement.isOpen()).toBe(true);
          expect(control.asked.slice(-2)).toEqual(['unsubscribe', 'subscribe']);
        } finally {
          control.refusing = undefined;
          await participant[Symbol.asyncDispose]();
        }
      }
    }
  });

  // spec 15.21
  test('refuses its start once its participant is disposed, its state kept', async () => {
    const broker = createMemoryBroker();
    const participant = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });
    const server = participant.server({ names: ['interop'] });

    await participant.start();
    await participant[Symbol.asyncDispose]();

    // * a misuse, refused before anything moves: its state kept
    const refused = server.start();

    await expect(refused, 'a misuse').rejects.toBeInstanceOf(ProgrammerError);
    await expect(refused, 'its words').rejects.toThrow('the participant ada is disposed');
    expect(server.isUninitialized(), 'its state kept').toBe(true);
  });
});

test('gives the broker client address to its admission and resolver, its request whole or split', async () => {
  const broker = createMemoryBroker();
  const serving = createBrokerParticipant({ adapter: broker.adapter({ id: 'server' }) });
  const transport = serving.server({ names: ['interop'] });
  const server = createServer({ transport });
  const ada = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });
  const client = createClient({ transport: ada.client() });
  const procedure: IProcedure = {
    procedureId: 1,
    procedureName: 'whoAmI',
    serviceId: 1,
    serviceRevision: 1,
  };
  const serializer = PAYLOAD_CODECS.text;
  const expected = { kind: 'broker', participantId: 'ada', transportType: 'BROKER' };
  const admitted: unknown[] = [];

  server.services.getRequestResolver(procedure, {
    beforeRequest: ({ clientAddress }) => {
      admitted.push(clientAddress);

      return true;
    },
    serializer,
  })((request, response) => {
    return response(JSON.stringify([request.clientAddress, request.payload.length]));
  });
  await transport.start();
  await client.connect({ server: 'interop' });

  const request = client.services.getRequest(procedure, { serializer });

  for (const length of [1, 300_000]) {
    expect(JSON.parse(await request('x'.repeat(length)))).toEqual([expected, length]);
  }

  expect(admitted).toEqual([expected, expected]);
  await client[Symbol.asyncDispose]();
  await server[Symbol.asyncDispose]();
  await ada[Symbol.asyncDispose]();
  await serving[Symbol.asyncDispose]();
});
