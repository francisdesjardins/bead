// dependencies

import { setTimeout as sleep } from 'node:timers/promises';
import { expect, test } from '@playwright/test';
import { hexadecimalOf } from '../../router/__tests__/expected-envelope';
import { type IParcel, ParcelFlag, ParcelKind, readParcel, writeParcel } from '../parcel';
import { createBrokerParticipant } from '../broker-participant';
import {
  CancelError,
  ConnectError,
  DisconnectError,
  GenericError,
  ProgrammerError,
  ReadyStateError,
  TimeoutError,
} from '../../transport/errors';
import {
  createMemoryBroker,
  type IMemoryBroker,
  type IMemoryBrokerAdapter,
} from '../memory-broker';
import type { IClock } from '../../runtime/clock';
import { noop } from '../../runtime/noop';
import { ReadyState } from '../../transport/ready-state';
import type {
  BrokerPublished,
  BrokerTopic,
  IBrokerAdapter,
  IBrokerDown,
  IBrokerMessage,
  IBrokerPeer,
} from '../../transport/types';
import { createTestClock, sendRefusalOf } from '../../transport/__tests__/fixtures';
import { heldStartOf } from './held-adapter';
import {
  BrokerRefusedError,
  CONNECT_DEFAULTS,
  createBrokerTransportClient,
  type IBrokerTransportClientConnectOptions,
} from '../broker-transport-client';
import {
  countsOf,
  type IPlayed,
  playFirstEnd,
  playReconnectDisposed,
  playReconnectionEnded,
  playReconnectTold,
  playUnarmedConnect,
  twoTurns,
} from '../../transport/__tests__/client-plays';

// constants

const INBOX: BrokerTopic = ['bead', 'i', 'ada'];
const HALF = Uint8Array.of(0xa1, 0, 0, 0, 0, 0, 0, 1);

// helpers

/** A turn of the event loop, past what the broker handed on in a later one. */
const turn = (): Promise<void> => {
  return new Promise(setImmediate);
};

/** A server of the test's own, `acceptor`, serving `interop`: what it read, in its order. */
const peerOf = async (
  broker: IMemoryBroker
): Promise<{ adapter: IMemoryBrokerAdapter; heard: IParcel[] }> => {
  const adapter = broker.adapter({ id: 'acceptor' });
  const heard: IParcel[] = [];

  adapter.on('message', ({ payload, settle }) => {
    const read = readParcel(payload);

    if ('parcel' in read) {
      heard.push(read.parcel);
    }

    settle();
  });
  await adapter.start();
  await adapter.subscribe(['bead', 'i', 'acceptor']);
  await adapter.subscribe(['bead', 's', 'interop']);

  return { adapter, heard };
};

/** The ACCEPT its server answers the OPEN of `opener` with, its own half {@link HALF}. */
const acceptOf = (opener: Uint8Array): Uint8Array => {
  return writeParcel({
    acceptor: HALF,
    bound: 65_536,
    flags: ParcelFlag.SECURE,
    id: 'acceptor',
    incarnation: new Uint8Array(16),
    kind: ParcelKind.ACCEPT,
    opener,
    sequence: 1,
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

/** A participant `server` over `broker` whose server transport serves `interop`, started. */
const servingOf = async (broker: IMemoryBroker) => {
  const participant = createBrokerParticipant({ adapter: broker.adapter({ id: 'server' }) });
  const server = participant.server({ names: ['interop'] });

  await server.start();

  return { participant, server };
};

/**
 * A server of `interop` and a client of it, its participant linked, on `clock`, for what every
 * transport's client does.
 */
const startPlayed = async (clock?: IClock): Promise<IPlayed> => {
  const broker = createMemoryBroker();
  const { participant, server } = await servingOf(broker);
  const ada = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }), clock });
  const client = ada.client();
  const counts = countsOf(server);

  await ada.start();

  return {
    client,
    connect: (options) => {
      return client.connect({ ...options, server: 'interop' });
    },
    counts,
    pass: twoTurns,
    [Symbol.asyncDispose]: async () => {
      await client[Symbol.asyncDispose]();
      await Promise.all([participant.stop(), ada.stop()]);
    },
  };
};

/** The waits a reconnection told, each as it told it, at a delay of 60 seconds. */
const tapping = () => {
  const tapped: number[] = [];
  const options = {
    delay: 60_000,
    tap: (delay: number) => {
      tapped.push(delay);
    },
  };

  return { options, tapped };
};

/**
 * An adapter whose every start, once `holding.isHolding`, waits for the test to release it, its
 * signal unheard, as a CONNACK that comes after its participant's stop went.
 */
const heldOf = (adapter: IBrokerAdapter) => {
  const releases: (() => void)[] = [];
  const holding = { isHolding: false };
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

/** An adapter whose first `count` starts are refused as a misuse, a link of its id up already. */
const refusingOf = (adapter: IBrokerAdapter, count: number): IBrokerAdapter => {
  let refusals = count;

  return Object.assign(Object.create(adapter) as IBrokerAdapter, {
    start: (options?: Parameters<IBrokerAdapter['start']>[0]) => {
      if (refusals > 0) {
        refusals -= 1;

        return Promise.reject(new ProgrammerError(`the link of ${adapter.id} is up already`));
      }

      return adapter.start(options);
    },
  });
};

/** An adapter whose starts after its first `count` are refused, a link of its id up already. */
const refusingAfterOf = (adapter: IBrokerAdapter, count: number): IBrokerAdapter => {
  let starts = 0;

  return Object.assign(Object.create(adapter) as IBrokerAdapter, {
    start: (options?: Parameters<IBrokerAdapter['start']>[0]) => {
      starts += 1;

      return starts > count
        ? Promise.reject(new GenericError(`the link of ${adapter.id} is refused`))
        : adapter.start(options);
    },
  });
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

// definition

test.describe('createBrokerTransportClient', () => {
  test('says whether it is open, through its connect, its reconnection and its close', async () => {
    const broker = createMemoryBroker();
    const serving = createBrokerParticipant({ adapter: broker.adapter({ id: 'serving' }) });
    const asking = createBrokerParticipant({ adapter: broker.adapter({ id: 'asking' }) });
    await using server = serving.server({ names: ['interop'] });
    await using client = asking.client();
    await server.start();
    const reconnecting: boolean[] = [];
    client.on('reconnect', () => {
      reconnecting.push(client.isOpen());
    });

    expect(client.isOpen()).toBe(false);
    await client.connect({ server: 'interop' });
    expect(client.isOpen()).toBe(true);
    await client.reconnect();
    expect(client.isOpen()).toBe(true);
    expect(reconnecting).toEqual([false]);
    await client.disconnect();
    expect(client.isOpen()).toBe(false);
    await Promise.all([asking.stop(), serving.stop()]);
  });

  test('reconnects through the name it serves, a pair drawn anew', async () => {
    const broker = createMemoryBroker();
    const one = createBrokerParticipant({ adapter: broker.adapter({ id: 'one' }) });
    const two = createBrokerParticipant({ adapter: broker.adapter({ id: 'two' }) });
    const ada = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });
    const watcher = broker.adapter({ id: 'watcher' });
    const opens: string[] = [];
    const servers = [one, two].map((participant) => {
      return participant.server({ isInGroup: true, names: ['interop'] });
    });
    const client = ada.client();
    const heard: string[] = [];

    // * a member of the group alone sees each OPEN; the watcher, alone, sees every one
    await watcher.start();
    await watcher.subscribe(['bead', 's', 'interop']);
    watcher.on('message', ({ payload, settle }) => {
      const read = readParcel(payload);

      opens.push('parcel' in read ? hexadecimalOf(read.parcel.opener) : 'none');
      settle();
    });

    for (const server of servers) {
      server.on('connection', (...[, connectionHandle]) => {
        heard.push(`${server.address} ${connectionHandle}`);
      });
      await server.start();
    }

    await client.connect({ server: 'interop' });
    await turn();
    await client.reconnect();
    await turn();

    // each attempt its own OPEN through the name, its half drawn anew, placed on the next member
    expect(opens).toHaveLength(2);
    expect(opens[0]).not.toBe(opens[1]);
    expect(heard).toEqual([
      'one type=BROKER;participant=ada;ordinal=1',
      'two type=BROKER;participant=ada;ordinal=1',
    ]);
    // the connection it replaced is reset, its server told
    expect(
      servers.map((server) => {
        return server.clients.length;
      })
    ).toEqual([0, 1]);
    expect([client.isOpen(), client.isSecure, (client.socket as IBrokerPeer).id]).toEqual([
      true,
      true,
      'two',
    ]);

    await client.disconnect();
    await Promise.all([one.stop(), two.stop(), ada.stop()]);
  });

  test('fails a connect refused, or past its time, or cancelled, and refuses what it cannot take', async () => {
    const clock = createTestClock();
    const broker = createMemoryBroker({ clock });
    const ada = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }), clock });
    const silent = broker.adapter({ id: 'silent' });
    const client = ada.client();

    // nothing serves the name: its broker says so, and the connect fails at once, its refusal
    // the cause
    const nobody = await client.connect({ server: 'nobody' }).catch((reason: unknown) => {
      return reason;
    });

    expect(nobody).toBeInstanceOf(ConnectError);
    expect((nobody as ConnectError).cause).toBeInstanceOf(BrokerRefusedError);
    expect((nobody as ConnectError).cause).toMatchObject({
      reason: 'no-subscriber',
      status: undefined,
    });

    // one that serves it and never answers: past its time, then given up by its signal
    await silent.start();
    await silent.subscribe(['bead', 's', 'interop']);

    const timing = client
      .connect({ server: 'interop', timeout: 1_000 })
      .catch((reason: unknown) => {
        return reason;
      });

    await turn();
    await clock.tickAsync(1_000);

    expect(await timing).toBeInstanceOf(TimeoutError);
    expect(CONNECT_DEFAULTS.timeout).toBe(10_000);

    const controller = new AbortController();
    const cancelled = client
      .connect({ server: 'interop', signal: controller.signal })
      .catch((reason: unknown) => {
        return reason;
      });

    await turn();
    controller.abort();

    expect(await cancelled).toBeInstanceOf(CancelError);
    expect(client.isClosed()).toBe(true);

    // what it cannot take, refused before anything moves
    for (const server of ['', 'a.b', 'x'.repeat(65)]) {
      await expect(client.connect({ server })).rejects.toThrow(ProgrammerError);
    }

    // * closed by the connect that failed: a send fails as a disconnection, a disconnect by its state
    await expect(client.send({ data: new Uint8Array(1) })).rejects.toThrow(DisconnectError);
    await expect(client.disconnect()).rejects.toThrow(ReadyStateError);
    expect([client.carries('Bearer token'), client.carries(' padded')]).toEqual([true, false]);

    await ada.stop();
  });

  test('hands on an envelope its server sent as it accepted, once its connect opened', async () => {
    const broker = createMemoryBroker();
    const ada = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });
    const peer = await peerOf(broker);
    const client = ada.client();
    const told: [boolean, string][] = [];

    client.on('message', ({ data }) => {
      told.push([client.isOpen(), hexadecimalOf(new Uint8Array(data as Uint8Array))]);
    });

    const connecting = client.connect({ server: 'interop' });

    await turn();

    const opener = peer.heard[0]?.opener ?? new Uint8Array(8);

    // * its ACCEPT and an envelope after it, published in one turn: the envelope comes before its
    // connect returned, and is told once it opened
    void peer.adapter.publish({ payload: acceptOf(opener), topic: INBOX });
    void peer.adapter.publish({
      payload: writeParcel({
        acceptor: HALF,
        carried: Uint8Array.of(0xa1, 0x16),
        kind: ParcelKind.DATA,
        opener,
        sequence: 2,
      }),
      topic: INBOX,
    });
    await connecting;
    await turn();

    expect(told).toEqual([[true, 'A1 16']]);

    await client.disconnect();
    await ada.stop();
  });

  // spec 15.12.17
  test('paused before its connect opened, holds what its server sent, and hands it in order once resumed', async () => {
    const broker = createMemoryBroker();
    const ada = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });
    const peer = await peerOf(broker);
    const client = ada.client();
    const told: string[] = [];

    client.on('message', ({ data }) => {
      told.push(hexadecimalOf(new Uint8Array(data as Uint8Array)));
    });

    // * a pause outlasts its connection: the connection it opens is paused as it is made
    client.pause();

    const connecting = client.connect({ server: 'interop' });

    await turn();

    const opener = peer.heard[0]?.opener ?? new Uint8Array(8);

    await peer.adapter.publish({ payload: acceptOf(opener), topic: INBOX });
    await connecting;

    for (const [sequence, byte] of [
      [2, 0x01],
      [3, 0x02],
    ] as const) {
      await peer.adapter.publish({
        payload: writeParcel({
          acceptor: HALF,
          carried: Uint8Array.of(0xa1, byte),
          kind: ParcelKind.DATA,
          opener,
          sequence,
        }),
        topic: INBOX,
      });
    }

    await turn();

    expect([told, client.isOpen()]).toEqual([[], true]);

    client.resume();
    await turn();

    expect(told).toEqual(['A1 01', 'A1 02']);

    await client.disconnect();
    await ada.stop();
  });

  test('fails a connect its server refused as malformed or closed as it opened, telling no close, and tells one once it opened', async () => {
    const broker = createMemoryBroker();
    const ada = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });
    const peer = await peerOf(broker);
    const client = ada.client();
    const closes: [boolean, boolean][] = [];

    client.on('close', (wasClean, wasQuick) => {
      closes.push([wasClean, wasQuick]);
    });

    // refused 400: its refusal the cause, named as section 15.6 names it
    const refusing = client.connect({ server: 'interop' }).catch((reason: unknown) => {
      return reason;
    });

    await turn();
    await peer.adapter.publish({
      payload: writeParcel({
        acceptor: new Uint8Array(8),
        kind: ParcelKind.REFUSE,
        opener: peer.heard[0]?.opener ?? new Uint8Array(8),
        sequence: 1,
        status: 400,
      }),
      topic: INBOX,
    });

    const refused = await refusing;

    expect(refused).toBeInstanceOf(ConnectError);
    expect((refused as ConnectError).cause).toMatchObject({
      message: 'the server refused the connection: 400 malformed',
      reason: 'malformed',
      status: 400,
    });

    // * accepted, then closed in the same turn, before its connect returned: the connect fails,
    // and no close is told
    peer.heard.length = 0;

    const closing = client.connect({ server: 'interop' }).catch((reason: unknown) => {
      return reason;
    });

    await turn();

    const opener = peer.heard[0]?.opener ?? new Uint8Array(8);

    void peer.adapter.publish({ payload: acceptOf(opener), topic: INBOX });
    void peer.adapter.publish({
      payload: writeParcel({
        acceptor: HALF,
        code: 1000,
        kind: ParcelKind.CLOSE,
        opener,
        sequence: 2,
      }),
      topic: INBOX,
    });

    expect(await closing).toMatchObject({
      message: 'the server closed the connection as it opened',
      name: 'ConnectError',
    });
    expect([client.isClosed(), closes]).toEqual([true, []]);

    // once it opened, its server's close is told, unclean but for 1000
    peer.heard.length = 0;

    const opening = client.connect({ server: 'interop' });

    await turn();

    const opened = peer.heard[0]?.opener ?? new Uint8Array(8);

    await peer.adapter.publish({ payload: acceptOf(opened), topic: INBOX });
    await opening;
    await peer.adapter.publish({
      payload: writeParcel({
        acceptor: HALF,
        code: 1001,
        kind: ParcelKind.CLOSE,
        opener: opened,
        sequence: 2,
      }),
      topic: INBOX,
    });
    await turn();

    expect([client.isClosed(), closes]).toEqual([true, [[false, false]]]);

    await ada.stop();
  });

  test('refuses to send a credential no field carries or what is no envelope, keeping its connection, and closes it by a RESET where its disconnect is not clean', async () => {
    const broker = createMemoryBroker();
    const participant = createBrokerParticipant({ adapter: broker.adapter({ id: 'server' }) });
    const server = participant.server({ names: ['interop'] });
    const ada = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });
    const client = ada.client();
    const closes: [boolean, string][] = [];

    server.on('close', (wasClean, connectionHandle) => {
      closes.push([wasClean, connectionHandle]);
    });
    await server.start();
    await client.connect({ server: 'interop' });
    await turn();

    await expect(client.send({ credential: ' padded', data: Uint8Array.of(0xa1) })).rejects.toThrow(
      new ProgrammerError(
        'a credential holds visible ASCII, spaces and tabs alone, none first or last'
      )
    );
    // the text judged ahead of its credential
    await expect(client.send({ credential: ' padded', data: 'text' })).rejects.toThrow(
      new ProgrammerError('a broker connection carries envelopes, as bytes')
    );

    expect(client.isOpen()).toBe(true);

    // * not clean: a RESET, its server told unclean
    await client.disconnect({ isClean: false });
    await turn();

    expect([client.isClosed(), closes]).toEqual([
      true,
      [[false, 'type=BROKER;participant=ada;ordinal=1']],
    ]);

    // closed: a send fails as a disconnection, a disconnect by its state (debugging 9.7)
    await expect(client.send({ data: Uint8Array.of(0xa1) })).rejects.toThrow(
      new DisconnectError('the transport client is closed, not open')
    );
    await expect(client.disconnect()).rejects.toMatchObject({
      got: ReadyState.CLOSED,
      name: 'ReadyStateError',
    });

    await Promise.all([participant.stop(), ada.stop()]);
  });

  // debugging 9.7
  test('refuses a send by its ready state before the open and as a disconnection after it, in each state it holds', async () => {
    const broker = createMemoryBroker();
    const ada = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });
    // * a server of the test's own, which answers an OPEN only as the test does
    const peer = await peerOf(broker);
    const client = ada.client();
    const refusals: Awaited<ReturnType<typeof sendRefusalOf>>[] = [];

    // never connected
    refusals.push(await sendRefusalOf(client));

    // connecting, its OPEN unanswered
    const connecting = client.connect({ server: 'interop' });

    await turn();
    refusals.push(await sendRefusalOf(client));
    await peer.adapter.publish({
      payload: acceptOf(peer.heard[0]?.opener ?? new Uint8Array(8)),
      topic: INBOX,
    });
    await connecting;

    // open, the send going
    refusals.push(await sendRefusalOf(client));

    // closing left out: its disconnect, a CLOSE or a RESET, is closing and closed within one turn
    await client.disconnect();
    refusals.push(await sendRefusalOf(client));

    // reconnecting, its OPEN unanswered, then ended by its signal
    const ending = new AbortController();
    const reconnecting = client.reconnect({ signal: ending.signal });

    await turn();
    refusals.push(await sendRefusalOf(client));
    ending.abort();
    await expect(reconnecting).rejects.toBeInstanceOf(CancelError);

    // closed by a connect that started and failed: nothing serves its name, its broker says so
    await expect(client.connect({ server: 'nobody' })).rejects.toBeInstanceOf(ConnectError);
    refusals.push(await sendRefusalOf(client));

    // closed by a dispose: before any connect, as a connect is under way, during a reconnection,
    // each read as the dispose settles, then once what it interrupted ended, with no close told
    for (const phase of ['never connected', 'connecting', 'reconnecting'] as const) {
      const disposed = ada.client();
      let interrupted: Promise<unknown> | undefined;

      if (phase === 'reconnecting') {
        const opened = disposed.connect({ server: 'interop' });
        await turn();
        await peer.adapter.publish({
          payload: acceptOf(peer.heard.at(-1)?.opener ?? new Uint8Array(8)),
          topic: INBOX,
        });
        await opened;
        interrupted = disposed.reconnect().catch((reason: unknown) => {
          return reason;
        });
        await turn();
      } else if (phase === 'connecting') {
        interrupted = disposed.connect({ server: 'interop' }).catch((reason: unknown) => {
          return reason;
        });
        await turn();
      }

      const closes: unknown[] = [];

      disposed.on('close', (...given) => {
        closes.push(given);
      });
      await disposed[Symbol.asyncDispose]();
      expect.soft(disposed.isClosed(), phase).toBe(true);
      refusals.push(await sendRefusalOf(disposed));

      if (interrupted !== undefined) {
        expect(await interrupted, phase).toBeInstanceOf(
          phase === 'connecting' ? ConnectError : CancelError
        );
      }
      await turn();
      expect.soft([disposed.isClosed(), closes], phase).toEqual([true, []]);
    }

    expect(refusals).toEqual([
      [
        'ReadyStateError',
        ReadyState.UNINITIALIZED,
        'the transport client is uninitialized, not open',
      ],
      ['ReadyStateError', ReadyState.CONNECTING, 'the transport client is connecting, not open'],
      'sent',
      ['DisconnectError', undefined, 'the transport client is closed, not open'],
      ['DisconnectError', undefined, 'the transport client is reconnecting, not open'],
      ['DisconnectError', undefined, 'the transport client is closed, not open'],
      ['DisconnectError', undefined, 'the transport client is closed, not open'],
      ['DisconnectError', undefined, 'the transport client is closed, not open'],
      ['DisconnectError', undefined, 'the transport client is closed, not open'],
    ]);

    await ada.stop();
    await peer.adapter.stop();
  });

  test('fails a connect under way once disposed, its link up or not yet', async () => {
    const broker = createMemoryBroker();
    const ada = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });
    const peer = await peerOf(broker);
    const disposed = {
      message: 'the transport client was disposed as it connected',
      name: 'ConnectError',
    };

    // * disposed before its link is up: no OPEN goes
    const early = ada.client();
    const linking = early.connect({ server: 'interop' }).catch((reason: unknown) => {
      return reason;
    });

    await early[Symbol.asyncDispose]();

    expect(await linking).toMatchObject(disposed);

    await turn();

    expect(peer.heard).toEqual([]);

    // disposed as its OPEN awaits its answer
    const client = ada.client();
    const connecting = client.connect({ server: 'interop' }).catch((reason: unknown) => {
      return reason;
    });

    await turn();

    expect(peer.heard).toHaveLength(1);

    await client[Symbol.asyncDispose]();

    expect(await connecting).toMatchObject(disposed);

    await ada.stop();
  });

  // spec 15.15
  test("gives up its own wait as its connect is given up while its participant links, a sibling server's start kept (spec 15.21)", async () => {
    const { asked, held, release } = heldStartOf(createMemoryBroker().adapter({ id: 'ada' }));
    const participant = createBrokerParticipant({ adapter: held });
    const client = participant.client();
    const server = participant.server({ names: ['echo'] });
    const giving = new AbortController();
    const connecting = client.connect({ server: 'interop', signal: giving.signal });
    const cancelled = expect(connecting).rejects.toBeInstanceOf(CancelError);
    const starting = server.start();

    await until(() => {
      return asked.includes('start');
    }, 'its adapter starting');
    giving.abort();
    await cancelled;
    expect([participant.isLinked, server.isConnecting()], 'its adapter starting still').toEqual([
      false,
      true,
    ]);

    release();
    await starting;
    // * how long an OPEN that must not go is waited for
    await sleep(2_500);
    expect(server.isOpen(), 'its sibling serves').toBe(true);
    expect(
      asked.filter((what) => {
        return what === 'start';
      }),
      'its adapter started once'
    ).toHaveLength(1);
    expect(asked, 'no OPEN went').not.toContain('publish bead/s/interop');
    await participant.stop();
  });

  test('a dispose between the open and the end of connect is not undone', async () => {
    // * the ACCEPT published, then the dispose after as many microtasks: before the connect's
    // continuation, or after it opened
    const outcomes = new Set<string>();

    for (let depth = 0; depth <= 16; depth += 1) {
      const broker = createMemoryBroker();
      const ada = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });
      const peer = await peerOf(broker);
      const client = ada.client();
      const closes: [boolean, boolean][] = [];

      client.on('close', (wasClean, wasQuick) => {
        closes.push([wasClean, wasQuick]);
      });

      const connecting = client.connect({ server: 'interop' }).then(
        () => {
          return 'opened';
        },
        (reason: unknown) => {
          return reason;
        }
      );

      await until(
        () => {
          return peer.heard.length > 0;
        },
        `the OPEN at depth ${String(depth)}`
      );

      const opener = peer.heard[0]?.opener ?? new Uint8Array(8);

      void peer.adapter.publish({ payload: acceptOf(opener), topic: INBOX });

      for (let count = 0; count < depth; count += 1) {
        await Promise.resolve();
      }

      const [connected] = await Promise.all([connecting, client[Symbol.asyncDispose]()]);

      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });

      // closed either way, never open again past its dispose
      expect([depth, client.isClosed(), client.socket]).toEqual([depth, true, null]);
      expect(await sendRefusalOf(client)).toEqual([
        'DisconnectError',
        undefined,
        'the transport client is closed, not open',
      ]);

      if (connected === 'opened') {
        // opened before the dispose came, which closed it cleanly: a CLOSE sent, one close told
        outcomes.add('opened');
        await until(
          () => {
            return peer.heard.some(({ kind }) => {
              return kind === ParcelKind.CLOSE;
            });
          },
          `the CLOSE at depth ${String(depth)}`
        );
        expect([depth, closes]).toEqual([depth, [[true, false]]]);
      } else {
        // failed by the dispose's own words, its pair let go by a RESET, no close told
        expect(connected).toMatchObject({
          message: 'the transport client was disposed as it connected',
          name: 'ConnectError',
        });
        outcomes.add('disposed');
        await until(
          () => {
            return peer.heard.some(({ kind }) => {
              return kind === ParcelKind.RESET;
            });
          },
          `the RESET at depth ${String(depth)}`
        );
        expect([depth, closes]).toEqual([depth, []]);
      }

      await ada.stop();
      await peer.adapter.stop();
    }

    // the sweep crossed the window: the dispose came before the connect opened, and after it
    expect([...outcomes].toSorted()).toEqual(['disposed', 'opened']);
  });

  test('is refused as built over what is no participant of this package', () => {
    const participant = createBrokerParticipant({
      adapter: createMemoryBroker().adapter({ id: 'ada' }),
    });

    // * its face alone, without the port its transports reach it by
    expect(() => {
      return createBrokerTransportClient(
        Object.fromEntries(Object.entries(participant)) as unknown as typeof participant
      );
    }).toThrow(
      new ProgrammerError('a broker transport is built over a participant of this package')
    );
  });

  test('reports what a listener of its events threw, and tells the listeners after it', async () => {
    const broker = createMemoryBroker();
    const participant = createBrokerParticipant({ adapter: broker.adapter({ id: 'server' }) });
    const server = participant.server({ names: ['interop'] });
    const ada = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });
    const client = ada.client();
    const told: number[] = [];
    const reported: string[] = [];

    client.on('message', () => {
      throw new Error('a message listener threw');
    });
    client.on('message', ({ data }) => {
      told.push((data as Uint8Array).length);
    });
    client.on('error', ({ message }) => {
      reported.push(message);
    });
    await server.start();
    await client.connect({ server: 'interop' });
    await turn();
    await server.send(
      { data: Uint8Array.of(0xa1, 0x16, 0x00, 0x02, 0, 0, 0, 1) },
      server.clients[0]?.connectionHandle ?? 'type=BROKER;participant=ada;ordinal=1'
    );
    await turn();

    expect([reported, told, client.isOpen()]).toEqual([['a message listener threw'], [8], true]);

    await client.disconnect();
    await Promise.all([participant.stop(), ada.stop()]);
  });

  test('refuses a connect while one is under way, or one given up already', async () => {
    const broker = createMemoryBroker();
    const ada = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });
    const peer = await peerOf(broker);
    const client = ada.client();

    // none held: not secure
    expect(client.isSecure).toBe(false);

    // given up already: refused, nothing sent
    await expect(
      client.connect({ server: 'interop', signal: AbortSignal.abort() })
    ).rejects.toThrow(CancelError);
    // and its target kept nowhere: a client never connected still
    await expect(client.reconnect()).rejects.toThrow(
      new ProgrammerError('the transport client was never connected')
    );

    const connecting = client.connect({ server: 'interop' }).catch((reason: unknown) => {
      return reason;
    });

    // * one under way: a second is refused, and the first goes on
    await expect(client.connect({ server: 'interop' })).rejects.toThrow(
      new ProgrammerError('the transport client is already connecting')
    );
    await turn();

    expect(peer.heard).toHaveLength(1);

    await client[Symbol.asyncDispose]();
    await connecting;
    await ada.stop();
  });

  // spec 1.4
  test('refuses a fixed delay out of bounds as reconnect is called, nothing changed', async () => {
    const broker = createMemoryBroker();
    const participant = createBrokerParticipant({ adapter: broker.adapter({ id: 'server' }) });
    const server = participant.server({ names: ['interop'] });
    const ada = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });
    const client = ada.client();
    const aborted = AbortSignal.abort();
    const told: string[] = [];
    const closed: string[] = [];

    await server.start();
    server.on('close', (_wasClean, connectionHandle) => {
      closed.push(connectionHandle);
    });
    await client.connect({ server: 'interop' });
    client.on('reconnect', () => {
      told.push('reconnect');
    });
    client.on('close', () => {
      told.push('close');
    });

    const before = client.socket;

    // * refused as it is called: after its state's guards, before its signal
    for (const [delay, written] of [
      [0.4, '0.4'],
      [2 ** 31, '2147483648'],
      [Infinity, 'Infinity'],
    ] as const) {
      await expect(client.reconnect({ delay, signal: aborted }), written).rejects.toThrow(
        new ProgrammerError(
          `a delay is 0 for at once, or a number of milliseconds from 1 to 2147483647, not ${written}`
        )
      );
    }

    await turn();

    // nothing changed: open on its pair, no reconnect told and no close, at either end
    expect([client.isOpen(), client.socket === before, told, closed]).toEqual([true, true, [], []]);

    // its state's guards first: a client never connected says so
    await expect(ada.client().reconnect({ delay: Infinity })).rejects.toThrow(
      new ProgrammerError('the transport client was never connected')
    );

    await Promise.all([participant.stop(), ada.stop()]);
  });

  test('refuses a reconnection never connected, under way, while it connects, or given up already, and ends closed once its attempts run out', async () => {
    const broker = createMemoryBroker();
    const participant = createBrokerParticipant({ adapter: broker.adapter({ id: 'server' }) });
    const server = participant.server({ names: ['interop'] });
    const ada = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });
    const silent = broker.adapter({ id: 'silent' });
    const client = ada.client();

    await silent.start();
    await silent.subscribe(['bead', 's', 'quiet']);
    await server.start();
    await expect(client.reconnect()).rejects.toThrow(
      new ProgrammerError('the transport client was never connected')
    );

    // a connect to a name nobody answers, given up once refused its reconnection
    const controller = new AbortController();
    const connecting = client
      .connect({ server: 'quiet', signal: controller.signal })
      .catch((reason: unknown) => {
        return reason;
      });

    await expect(client.reconnect()).rejects.toThrow(
      new ProgrammerError('the transport client cannot reconnect while connecting')
    );
    controller.abort();

    expect(await connecting).toBeInstanceOf(CancelError);

    // given up already: the open connection left alone
    await client.connect({ server: 'interop' });
    await expect(client.reconnect({ signal: AbortSignal.abort() })).rejects.toThrow(CancelError);
    expect(client.isOpen()).toBe(true);

    // * nothing serves the name any more: a reconnection under way refuses another, and ends
    // closed once its attempts run out
    await server.stop();
    await turn();

    const reconnecting = client
      .reconnect({ delay: 100, maximumAttempts: 2 })
      .catch((reason: unknown) => {
        return reason;
      });

    await expect(client.reconnect()).rejects.toThrow(
      new ProgrammerError('the transport client is already reconnecting')
    );
    expect(await reconnecting).toMatchObject({
      message: 'attempt 2 reached',
      name: 'ReconnectError',
    });
    expect(client.isClosed()).toBe(true);

    await Promise.all([participant.stop(), ada.stop()]);
  });

  // spec 15.21
  test('refuses a connect or a reconnect once its participant is disposed, its state kept, no reconnect told', async () => {
    const broker = createMemoryBroker();
    const { participant, server } = await servingOf(broker);
    const ada = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });
    const never = ada.client();
    const connected = ada.client();
    const { options, tapped } = tapping();
    let reconnects = 0;

    connected.on('reconnect', () => {
      reconnects += 1;
    });
    await connected.connect({ server: 'interop' });
    await ada[Symbol.asyncDispose]();
    expect(connected.isClosed(), 'closed as its participant is disposed').toBe(true);

    // * a client never connected: its connect a misuse, its state and its target kept
    const refused = never.connect({ server: 'interop' });

    await expect(refused, 'a misuse').rejects.toBeInstanceOf(ProgrammerError);
    await expect(refused, 'its words').rejects.toThrow('the participant ada is disposed');
    expect(never.isUninitialized(), 'its state kept').toBe(true);
    await expect(never.reconnect(), 'no target kept').rejects.toThrow(
      'the transport client was never connected'
    );

    // * a client its participant's dispose closed: its reconnect a misuse, no reconnect told
    const reconnecting = connected.reconnect(options);

    await expect(reconnecting, 'a misuse').rejects.toBeInstanceOf(ProgrammerError);
    await expect(reconnecting, 'its words').rejects.toThrow('the participant ada is disposed');
    await turn();
    expect(
      [connected.isClosed(), reconnects, tapped],
      'closed still, no reconnect told, no wait told'
    ).toEqual([true, 0, []]);

    await server.stop();
    await participant.stop();
  });

  // spec 15.21, 1.4
  test('refuses a reconnect for its participant disposed, before a fixed delay out of bounds or a signal cancelled', async () => {
    const broker = createMemoryBroker();
    const { participant, server } = await servingOf(broker);
    const ada = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });
    const client = ada.client();

    await client.connect({ server: 'interop' });
    await ada[Symbol.asyncDispose]();
    await expect(
      client.reconnect({ delay: Infinity, signal: AbortSignal.abort() })
    ).rejects.toThrow(new ProgrammerError('the participant ada is disposed'));

    await server.stop();
    await participant.stop();
  });

  // spec 15.15
  test("refuses what a connect is given in 15.15's order, the first that fails", async () => {
    const broker = createMemoryBroker();
    const { participant, server } = await servingOf(broker);
    const signal = AbortSignal.abort();

    // ! a participant's dispose closes its clients: up to it, no check meets a client open
    for (const [index, [given, { isDisposed = false, isParticipantDisposed = false }, refusal]] of (
      [
        // its dispose before its timeout
        [
          { server: 'not a token', signal, timeout: 0 },
          { isDisposed: true, isParticipantDisposed: true },
          'the transport client is disposed',
        ],
        // its timeout before its server's name
        [
          { server: 'not a token', signal, timeout: 0 },
          { isParticipantDisposed: true },
          "a connect's timeout is a number of milliseconds from 1 to 2147483647, or Infinity for never, not 0",
        ],
        // its server's name before its participant's dispose
        [
          { server: 'not a token', signal },
          { isParticipantDisposed: true },
          'a server\'s name is a token of base64url\'s alphabet, 1 to 64 characters, not "not a token"',
        ],
        // its participant's dispose before its signal
        [
          { server: 'other', signal },
          { isParticipantDisposed: true },
          'the participant ada-3 is disposed',
        ],
        // its state before its signal
        [{ server: 'other', signal }, {}, 'the transport client is already open'],
      ] as readonly [
        IBrokerTransportClientConnectOptions,
        { isDisposed?: boolean; isParticipantDisposed?: boolean },
        string,
      ][]
    ).entries()) {
      const ada = createBrokerParticipant({
        adapter: broker.adapter({ id: `ada-${String(index)}` }),
      });
      const client = ada.client();

      await client.connect({ server: 'interop' });

      if (isDisposed) {
        await client[Symbol.asyncDispose]();
      }

      if (isParticipantDisposed) {
        await ada[Symbol.asyncDispose]();
      }

      await expect(client.connect(given), refusal).rejects.toThrow(new ProgrammerError(refusal));
      await ada[Symbol.asyncDispose]();
    }

    // * its signal, on a client that connected before: its state and its kept target as they were
    const ada = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });
    const client = ada.client();

    await client.connect({ server: 'interop' });
    await client.disconnect();
    await expect(client.connect({ server: 'other', signal })).rejects.toBeInstanceOf(CancelError);
    expect(client.isClosed()).toBe(true);
    await client.reconnect({ delay: 1 });
    expect(client.isOpen()).toBe(true);
    await ada[Symbol.asyncDispose]();
    await server.stop();
    await participant.stop();
  });

  test('cancels a reconnection before its first attempt when its start listener cancels', async () => {
    const broker = createMemoryBroker();
    const { participant, server } = await servingOf(broker);
    const ada = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });
    const client = ada.client();
    const cancelling = new AbortController();
    const told: string[] = [];
    let opened = 0;

    server.on('connection', () => {
      opened += 1;
    });
    client.on('close', () => {
      told.push('close');
    });
    client.on('reconnect', () => {
      told.push('reconnect');
      cancelling.abort();
    });
    await client.connect({ server: 'interop' });
    await expect(
      client.reconnect({ maximumAttempts: 1, signal: cancelling.signal })
    ).rejects.toMatchObject({ message: 'the reconnection was cancelled', name: 'CancelError' });
    // the connection it replaced let go of, which its server hears
    await until(() => {
      return server.clients.length === 0;
    }, 'its server hears the reset');

    // its start told and no close, no attempt made
    expect([client.isClosed(), told, opened]).toEqual([true, ['reconnect'], 1]);

    await Promise.all([participant.stop(), ada.stop()]);
  });

  // ! the dispose comes in the turn its wait ends: the attempt its wait wakes finds a client closed
  // (spec 15.15)
  test('a dispose made as the wait of a reconnection ends reopens no connection', async () => {
    const clock = createTestClock();
    const broker = createMemoryBroker({ clock });
    const ada = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }), clock });
    const client = ada.client();
    const { options, tapped } = tapping();

    // its first attempt refused: nothing serves the name yet
    await expect(client.connect({ server: 'interop' })).rejects.toBeInstanceOf(ConnectError);

    const reconnecting = client.reconnect(options).catch((reason: unknown) => {
      return reason;
    });

    await until(() => {
      return tapped.length === 1;
    }, 'waiting');

    const { heard } = await peerOf(broker);

    clock.tick(60_000);
    await client[Symbol.asyncDispose]();

    expect(await reconnecting).toMatchObject({
      message: 'the reconnection was cancelled',
      name: 'CancelError',
    });
    await turn();
    expect([heard, client.isClosed()], 'no OPEN went, closed').toEqual([[], true]);
    await ada.stop();
  });

  // spec 15.15, 15.21
  test('ends its reconnection as its participant stops, in a wait or in an attempt, no wait told after it', async () => {
    // in a wait: on the test's clock, its first attempt refused, nothing serving the name
    const clock = createTestClock();
    const broker = createMemoryBroker({ clock });
    const serving = await servingOf(broker);
    const ada = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }), clock });
    const client = ada.client();

    await client.connect({ server: 'interop' });
    await serving.server.stop();
    await until(() => {
      return client.isClosed();
    }, 'closed as its server stops');

    const waiting = tapping();
    const reconnecting = client.reconnect(waiting.options).catch((reason: unknown) => {
      return reason;
    });

    await until(() => {
      return waiting.tapped.length === 1;
    }, 'its first wait told');

    const before = clock.now;

    await ada.stop();

    // * ended at once, cancelled, its wait not waited out
    const ended = await reconnecting;

    expect(ended, 'cancelled').toBeInstanceOf(CancelError);
    expect(ended, 'the stop its cause').toMatchObject({
      cause: { message: 'the participant ada stopped' },
      message: 'the reconnection was cancelled',
    });
    expect(clock.now, 'the clock not moved').toBe(before);
    expect(waiting.tapped, 'no wait told after its stop').toEqual([60_000]);
    expect([client.isClosed(), ada.isLinked], 'closed, not linked').toEqual([true, false]);
    await serving.participant.stop();

    // in an attempt: its link's start held as it connects again, its participant's own
    // reconnection off
    const other = createMemoryBroker();
    const otherServing = await servingOf(other);
    const bob = other.adapter({ id: 'bob' });
    const holding = heldOf(bob);
    const participant = createBrokerParticipant({ adapter: holding.held, reconnects: false });
    const attempting = participant.client();

    participant.on('error', noop);
    await attempting.connect({ server: 'interop' });
    bob.lose();
    await until(() => {
      return attempting.isClosed();
    }, 'closed as its link goes down');

    holding.holding.isHolding = true;

    const attempt = tapping();
    const held = attempting.reconnect(attempt.options).catch((reason: unknown) => {
      return reason;
    });

    await until(() => {
      return holding.releases.length === 1;
    }, 'the link of its attempt held');

    const stopping = participant.stop();

    // * its attempt fails, and its reconnection ends, cancelled, no wait told after its stop
    const failed = await held;

    expect(failed, 'cancelled').toBeInstanceOf(CancelError);
    expect(failed, 'the stop its cause').toMatchObject({
      cause: { message: 'the participant bob stopped' },
      message: 'the reconnection was cancelled',
    });
    holding.releases.shift()?.();
    await stopping;
    await turn();
    expect(attempt.tapped, 'no wait told').toEqual([]);
    expect(
      [attempting.isClosed(), participant.isLinked, bob.isLinked],
      'closed, neither linked'
    ).toEqual([true, false, false]);
    await otherServing.server.stop();
    await otherServing.participant.stop();
  });

  // spec 15.21
  test("connects over its participant's next link where it connects again as its link's loss closes it, whether or not that participant reconnects by itself", async () => {
    for (const reconnects of [false, true]) {
      const broker = createMemoryBroker();
      const serving = await servingOf(broker);
      const adapter = broker.adapter({ id: 'ada' });
      let starts = 0;
      const counting = Object.assign(Object.create(adapter) as IBrokerAdapter, {
        start: (options?: Parameters<IBrokerAdapter['start']>[0]) => {
          starts += 1;

          return adapter.start(options);
        },
      });
      const participant = createBrokerParticipant({ adapter: counting, reconnects });
      const client = participant.client();
      const again: Promise<unknown>[] = [];

      participant.on('error', noop);
      await client.connect({ server: 'interop' });
      client.on('close', () => {
        again.push(
          client.connect({ server: 'interop' }).then(noop, (reason: unknown) => {
            return reason;
          })
        );
      });
      adapter.lose();
      await until(
        () => {
          return again.length === 1;
        },
        `closed, reconnects: ${String(reconnects)}`
      );

      expect([await again[0], client.isOpen()], 'open again').toEqual([undefined, true]);

      // * a start called now shares that link
      await participant.start();
      expect([participant.isLinked, starts], 'linked twice in all').toEqual([true, 2]);
      await participant.stop();
      await serving.server.stop();
      await serving.participant.stop();
    }
  });

  // spec 15.21
  test("retries its connect when its adapter refuses its link's start, as its participant's own reconnection does", async () => {
    const broker = createMemoryBroker();
    const { participant, server } = await servingOf(broker);
    const fli = createBrokerParticipant({
      adapter: refusingOf(broker.adapter({ id: 'fli' }), 2),
    });
    const client = fli.client();

    // * its connect fails as a connect, the adapter's misuse its cause
    const failed = await client.connect({ server: 'interop' }).catch((reason: unknown) => {
      return reason;
    });

    expect(failed, 'the failure of a connect').toBeInstanceOf(ConnectError);
    expect((failed as Error).cause, 'its cause, a misuse').toBeInstanceOf(ProgrammerError);
    expect(failed).toMatchObject({ cause: { message: 'the link of fli is up already' } });
    expect(client.isClosed(), 'closed').toBe(true);

    // * then its reconnection tries again, and connects after one wait
    const tapped: number[] = [];

    await client.reconnect({
      delay: 0,
      tap: (delay) => {
        tapped.push(delay);
      },
    });
    expect([tapped, client.isOpen()], 'open after one wait').toEqual([[0], true]);

    await client.disconnect();
    await fli.stop();
    await server.stop();
    await participant.stop();
  });

  // spec 15.21
  test("fails a connect awaiting its participant's link at once as the participant stops, at its start or as it links anew, stopped as it connected (spec 15.21)", async () => {
    // at its start: its link's first start held, on the test's clock, its connect's time never
    // passed
    const clock = createTestClock();
    const broker = createMemoryBroker({ clock });
    const holding = heldOf(broker.adapter({ id: 'ada' }));
    const participant = createBrokerParticipant({ adapter: holding.held, clock });
    const client = participant.client();

    holding.holding.isHolding = true;

    const connecting = client.connect({ server: 'interop' }).catch((reason: unknown) => {
      return reason;
    });

    await until(() => {
      return holding.releases.length === 1;
    }, "its link's start held");

    const before = clock.now;
    const stopping = participant.stop();

    // * it fails at once, its participant's start held still
    const failed = await connecting;

    expect(failed, "a connect's failure").toBeInstanceOf(ConnectError);
    expect(failed, 'its words').toMatchObject({
      message: 'the participant ada stopped as it connected',
    });
    expect(client.isClosed(), 'closed').toBe(true);
    holding.releases.shift()?.();
    await stopping;

    // as it links anew: its link lost, each attempt of its own reconnection refused, and a wait of
    // 60 s never passed on the test's clock
    const bob = broker.adapter({ id: 'bob' });
    const waits = tapping();
    const relinking = createBrokerParticipant({
      adapter: refusingAfterOf(bob, 1),
      clock,
      reconnect: waits.options,
    });
    const other = relinking.client();

    relinking.on('error', noop);
    await relinking.start();
    bob.lose();
    await until(() => {
      return waits.tapped.length === 1;
    }, "its reconnection's wait told");

    let isSettled = false;
    const awaiting = other
      .connect({ server: 'interop' })
      .catch((reason: unknown) => {
        return reason;
      })
      .finally(() => {
        isSettled = true;
      });

    await turn();
    expect(isSettled, 'its connect awaits its link').toBe(false);
    await relinking.stop();

    // * it fails at once, stopped as it connected, neither its time nor the wait passed
    expect(await awaiting, 'its words').toMatchObject({
      message: 'the participant bob stopped as it connected',
      name: 'ConnectError',
    });
    expect(clock.now, 'the clock not moved').toBe(before);
    expect([other.isClosed(), relinking.isLinked], 'closed, not linked').toEqual([true, false]);
    await participant[Symbol.asyncDispose]();
    await relinking[Symbol.asyncDispose]();
  });

  test("fails a connect by the first end to come, its participant's stop and what its server answered among them, whatever it awaits", async () => {
    type End =
      | 'cancel'
      | 'dispose'
      | 'timeout'
      | 'stop'
      | 'reset'
      | 'refuse'
      | 'no subscriber'
      | 'broker refusal';
    type Wait = 'link' | 'answer' | 'opening' | 'publication';
    const pairs: [Wait, End, End?][] = [];

    for (const wait of ['link', 'answer', 'opening'] as const) {
      // A timer cannot fire in the microtasks between the ACCEPT and the opening.
      const ends =
        wait === 'opening'
          ? (['cancel', 'dispose'] as const)
          : (['cancel', 'dispose', 'timeout'] as const);

      for (const end of ends) {
        pairs.push([wait, end, 'stop'], [wait, 'stop', end]);
      }
    }
    pairs.push(['opening', 'cancel']);
    for (const end of ['cancel', 'dispose', 'stop'] as const) {
      pairs.push(['opening', 'reset', end], ['opening', end, 'reset']);
    }
    for (const end of ['cancel', 'dispose', 'timeout', 'stop'] as const) {
      pairs.push(['answer', 'refuse', end]);
      for (const broker of ['no subscriber', 'broker refusal'] as const) {
        pairs.push(['publication', broker, end], ['publication', end, broker]);
      }
    }

    for (const [wait, first, second] of pairs) {
      const clock = createTestClock();
      const broker = createMemoryBroker({ clock });
      const peer = await peerOf(broker);
      const inner = broker.adapter({ id: 'ada' });
      const held = heldOf(inner);
      const opened = Promise.withResolvers<BrokerPublished>();
      const asked = Promise.withResolvers<void>();
      let take: ((message: IBrokerMessage) => void) | undefined;
      let atPing = (): void => {};
      const adapter = Object.assign(held.held, {
        on: (
          event: 'down' | 'message',
          listener: ((down: IBrokerDown) => void) | ((message: IBrokerMessage) => void)
        ) => {
          if (event === 'message') {
            take = listener as (message: IBrokerMessage) => void;
            return inner.on(event, take);
          }

          return inner.on(event, listener as (down: IBrokerDown) => void);
        },
        publish: (publication: Parameters<IBrokerAdapter['publish']>[0]) => {
          const read = readParcel(publication.payload);

          if ('parcel' in read) {
            if (wait === 'publication' && read.parcel.kind === ParcelKind.OPEN) {
              asked.resolve();
              return opened.promise;
            }
            if (read.parcel.kind === ParcelKind.PING) {
              atPing();
            }
          }

          return inner.publish(publication);
        },
      });
      const ada = createBrokerParticipant({ adapter, clock });
      const client = ada.client();
      const giving = new AbortController();
      const cause = new Error('let go');
      const ending: PromiseLike<unknown>[] = [];
      let closes = 0;

      held.holding.isHolding = wait === 'link';
      client.on('close', () => {
        closes += 1;
      });

      const connecting = client
        .connect({ server: 'interop', signal: giving.signal, timeout: 1000 })
        .catch((reason: unknown) => {
          return reason;
        });
      const end = (kind: End | undefined) => {
        if (kind === 'cancel') {
          giving.abort(cause);
        } else if (kind === 'dispose') {
          ending.push(client[Symbol.asyncDispose]());
        } else if (kind === 'timeout') {
          clock.tick(1000);
        } else if (kind === 'stop') {
          ending.push(ada.stop());
        } else if (kind === 'no subscriber') {
          opened.resolve('no-subscriber');
        } else if (kind === 'broker refusal') {
          opened.reject(new Error('the broker refused'));
        } else if (kind !== undefined) {
          const opener =
            peer.heard.find((parcel) => {
              return parcel.kind === ParcelKind.OPEN;
            })?.opener ?? new Uint8Array();
          const payload =
            kind === 'reset'
              ? writeParcel({ acceptor: HALF, kind: ParcelKind.RESET, opener, sequence: 0 })
              : writeParcel({
                  acceptor: new Uint8Array(8),
                  kind: ParcelKind.REFUSE,
                  opener,
                  sequence: 1,
                  status: 503,
                });

          take?.({ isRetained: false, payload, settle: noop, topic: INBOX });
        }
      };
      const finish = () => {
        end(first);
        end(second);
      };

      try {
        if (wait === 'link') {
          await until(() => {
            return held.releases.length === 1;
          }, "its link's start held");
          finish();
          held.releases.shift()?.();
        } else if (wait === 'publication') {
          await asked.promise;
          finish();
        } else {
          await until(() => {
            return peer.heard.some((parcel) => {
              return parcel.kind === ParcelKind.OPEN;
            });
          }, 'the OPEN came');

          if (wait === 'answer') {
            finish();
          } else {
            atPing = () => {
              queueMicrotask(finish);
            };
            await peer.adapter.publish({
              payload: acceptOf(peer.heard[0]?.opener ?? new Uint8Array()),
              topic: INBOX,
            });
          }
        }

        const failure = await connecting;
        const expected = first === 'no subscriber' || first === 'broker refusal' ? second : first;

        if (expected === 'cancel') {
          expect(failure).toBeInstanceOf(CancelError);
          expect(failure).toMatchObject({ cause, message: 'the connect was cancelled' });
        } else if (expected === 'timeout') {
          expect(failure).toBeInstanceOf(TimeoutError);
          expect(failure).toMatchObject({ message: 'timed out after 1000ms' });
        } else {
          expect(failure).toBeInstanceOf(ConnectError);
          if (expected === 'refuse') {
            expect((failure as Error).cause).toBeInstanceOf(BrokerRefusedError);
          } else {
            const words = {
              dispose: 'the transport client was disposed as it connected',
              reset: 'the server closed the connection as it opened',
              stop: 'the participant ada stopped as it connected',
            };

            if (expected === 'dispose' || expected === 'reset' || expected === 'stop') {
              expect(failure).toMatchObject({ message: words[expected] });
              expect((failure as Error).cause).toBeUndefined();
            }
          }
        }
        expect(client.isClosed()).toBe(true);
        await Promise.all(ending);
        await ada.stop();
        await twoTurns();
        expect(closes).toBe(0);
      } finally {
        held.releases.shift()?.();
        await ada.stop();
        await peer.adapter.stop();
      }
    }
  });

  test("ends a reconnection by the first to come of its signal and its participant's stop, the stop its cause only where it came first", async () => {
    for (const isStopFirst of [false, true]) {
      for (const isCancelled of [false, true]) {
        const clock = createTestClock();
        const broker = createMemoryBroker({ clock });
        const serving = await servingOf(broker);
        const ada = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }), clock });
        const client = ada.client();
        const giving = new AbortController();
        const cause = new Error('let go');

        await client.connect({ server: 'interop' });
        await serving.server.stop();
        await until(() => {
          return client.isClosed();
        }, 'closed as its server stops');

        const { options, tapped } = tapping();
        const reconnecting = client
          .reconnect({ ...options, signal: giving.signal })
          .catch((reason: unknown) => {
            return reason;
          });

        await until(() => {
          return tapped.length === 1;
        }, 'its wait told');

        const end = () => {
          if (isCancelled) {
            giving.abort(cause);
            return Promise.resolve();
          }

          return client[Symbol.asyncDispose]();
        };
        const ending = isStopFirst ? [ada.stop(), end()] : [end(), ada.stop()];
        const failure = await reconnecting;

        expect(failure).toBeInstanceOf(CancelError);
        expect(failure).toMatchObject({ message: 'the reconnection was cancelled' });
        if (isStopFirst) {
          expect((failure as Error).cause).toMatchObject({
            message: 'the participant ada stopped',
          });
        } else if (isCancelled) {
          expect((failure as Error).cause).toBe(cause);
        } else {
          expect((failure as Error).cause).toMatchObject({
            message: 'the transport client was disposed',
          });
        }
        await Promise.all(ending);
        await serving.participant.stop();
      }
    }
  });

  test("opens a connect made as the one before it is given up on, that one's ACCEPT waiting its turn", async () => {
    let discarded = 0;

    for (let hops = 0; hops <= 5; hops += 1) {
      const broker = createMemoryBroker();
      const peer = await peerOf(broker);
      const ada = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });
      const client = ada.client();
      const giving = new AbortController();
      let closes = 0;

      client.on('close', () => {
        closes += 1;
      });
      await ada.start();
      const first = client
        .connect({ server: 'interop', signal: giving.signal })
        .catch((reason: unknown) => {
          return reason;
        });

      try {
        await until(() => {
          return peer.heard.length === 1;
        }, 'the first OPEN came');
        const accepting = peer.adapter.publish({
          payload: acceptOf(peer.heard[0]?.opener ?? new Uint8Array()),
          topic: INBOX,
        });

        for (let hop = 0; hop < hops; hop += 1) {
          await Promise.resolve();
        }

        giving.abort();
        const failure = await first;

        if (failure === undefined) {
          await accepting;
          continue;
        }
        expect(failure).toBeInstanceOf(CancelError);
        discarded += 1;
        const second = client.connect({ server: 'interop' });

        await accepting;

        await until(() => {
          return (
            peer.heard.filter((parcel) => {
              return parcel.kind === ParcelKind.OPEN;
            }).length === 2
          );
        }, 'the second OPEN came');

        const opener =
          peer.heard.findLast((parcel) => {
            return parcel.kind === ParcelKind.OPEN;
          })?.opener ?? new Uint8Array();
        const read = readParcel(acceptOf(opener));

        if ('parcel' in read) {
          await peer.adapter.publish({
            payload: writeParcel({
              ...read.parcel,
              acceptor: Uint8Array.of(0xa2, 0, 0, 0, 0, 0, 0, 1),
            }),
            topic: INBOX,
          });
        }

        await second;
        await twoTurns();
        expect(client.isOpen()).toBe(true);
        expect(closes).toBe(0);
        expect(
          peer.heard
            .filter((parcel) => {
              return parcel.kind === ParcelKind.RESET;
            })
            .map((parcel) => {
              return parcel.opener;
            })
        ).toEqual([peer.heard[0]?.opener]);
      } finally {
        await ada.stop();
        await peer.adapter.stop();
      }
    }

    expect(discarded).toBeGreaterThan(0);
  });

  test('ends a reconnection called while its participant stops, and links its participant anew by one called once that stop settled (spec 15.21)', async () => {
    const broker = createMemoryBroker();
    const serving = await servingOf(broker);
    const holding = stopsHeldOf(broker.adapter({ id: 'ada' }));
    const participant = createBrokerParticipant({ adapter: holding.held });
    const client = participant.client();
    let reconnects = 0;

    client.on('reconnect', () => {
      reconnects += 1;
    });
    await client.connect({ server: 'interop' });

    const former = participant.incarnation;

    // * called while its participant's stop is under way: it ends at once, cancelled, the stop its
    // cause, no wait told
    const stopping = participant.stop();

    await until(() => {
      return holding.releases.length === 1;
    }, "its adapter's stop held");
    expect(client.isClosed(), 'closed as its participant stops').toBe(true);

    const { options, tapped } = tapping();
    const ended = await client.reconnect(options).catch((reason: unknown) => {
      return reason;
    });

    expect(ended, 'cancelled').toBeInstanceOf(CancelError);
    expect(ended, 'cancelled by its stop').toMatchObject({
      cause: { message: 'the participant ada stopped' },
      message: 'the reconnection was cancelled',
    });
    expect([tapped, client.isClosed()], 'no wait told, closed').toEqual([[], true]);
    holding.releases.shift()?.();
    await stopping;

    // * called once that stop settled: it links its participant anew, another incarnation
    await client.reconnect(options);
    expect(client.isOpen(), 'open').toBe(true);
    expect(participant.isLinked, 'linked anew').toBe(true);
    expect(
      hexadecimalOf(participant.incarnation ?? new Uint8Array()),
      'another incarnation'
    ).not.toBe(hexadecimalOf(former ?? new Uint8Array()));
    expect([tapped, reconnects], 'no wait told, each reconnect told').toEqual([[], 2]);

    const disposing = participant[Symbol.asyncDispose]();

    await until(() => {
      return holding.releases.length === 1;
    }, "its adapter's stop held");
    holding.releases.shift()?.();
    await disposing;
    await serving.server.stop();
    await serving.participant[Symbol.asyncDispose]();
  });
});

// spec 15.15
test('tells reconnect once its client is reconnecting: a send, a disconnect, a connect and a second reconnect its listener asks are refused, and no close is told', async () => {
  await playReconnectTold(startPlayed);
});

test('a dispose made by a listener of reconnect leaves its client closed, the reconnection cancelled', async () => {
  await playReconnectDisposed(startPlayed);
});

test('closes what the last attempt of a reconnection opened as it was ended, and nothing its client opened since', async () => {
  await playReconnectionEnded(startPlayed);
});

test('fails a connect whose timeout its clock cannot arm, its client closed, its server never reached', async () => {
  await playUnarmedConnect(startPlayed);
});

test('fails a connect by the first of its ends to come, cancelled, disposed or timed out', async () => {
  await playFirstEnd(startPlayed);
});
