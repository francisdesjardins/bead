// dependencies

import { expect, test } from '@playwright/test';
import {
  encodeParcel,
  type IParcel,
  ParcelFlag,
  ParcelKind,
  readParcel,
  writeParcel,
} from '../../broker/parcel';
import { createBrokerParticipant } from '../../broker/broker-participant';
import { createMemoryBroker } from '../../broker/memory-broker';
import { noop } from '../../runtime/noop';
import type { IBrokerAdapter } from '../../transport/types';
import { createTestClock } from '../../transport/__tests__/fixtures';
import {
  askedOf,
  createNameControl,
  passAll,
  REFUSED,
  untilHolds,
} from '../../broker/__tests__/name-control';
import { type IParticipantDebugEvent, participantHexOf, participantParcelOf } from '../participant';

// helpers

const settled = (): Promise<void> => {
  return new Promise(setImmediate);
};

/** How a pair is built: its server's adapter letting a name go at once, its server's transport in a group. */
interface IPairOptions {
  /** The server participant's adapter settles an unsubscription at once, asking the one beneath. */
  isLettingGoAtOnce?: boolean;
  /** The server's participant links anew at once once its link is lost. */
  isRelinkingAtOnce?: boolean;
  /** The server's transport serves its name in a group, let go while it holds this many connections. */
  maximumConnections?: number;
  /** The adapter seam the scenario controls while each other operation passes through. */
  wrapAdapter?: (adapter: IBrokerAdapter) => IBrokerAdapter;
}

/** An adapter that settles each unsubscription at once, as it asks `adapter` for it. */
const lettingGoAtOnceOf = (adapter: IBrokerAdapter): IBrokerAdapter => {
  return Object.assign(Object.create(adapter) as IBrokerAdapter, {
    unsubscribe: (topic: Parameters<IBrokerAdapter['unsubscribe']>[0]) => {
      adapter.unsubscribe(topic).catch(() => {});

      return Promise.resolve();
    },
  });
};

const pairOf = async ({
  isLettingGoAtOnce = false,
  isRelinkingAtOnce = false,
  maximumConnections,
  wrapAdapter,
}: IPairOptions = {}) => {
  const broker = createMemoryBroker();
  const clock = createTestClock();
  const clientAdapter = broker.adapter({ id: 'client' });
  const serverAdapter = broker.adapter({ id: 'server' });
  const selected = isLettingGoAtOnce ? lettingGoAtOnceOf(serverAdapter) : serverAdapter;
  const clientParticipant = createBrokerParticipant({
    adapter: clientAdapter,
    clock,
    heartbeat: Infinity,
    reconnect: { delay: 0 },
  });
  const serverParticipant = createBrokerParticipant({
    adapter: wrapAdapter?.(selected) ?? selected,
    heartbeat: Infinity,
    ...(isRelinkingAtOnce ? { reconnect: { delay: 0 } } : {}),
  });
  const events: IParticipantDebugEvent[] = [];
  const serverEvents: IParticipantDebugEvent[] = [];
  let accept: IParcel | undefined;
  clientAdapter.on('message', ({ payload }) => {
    const read = readParcel(payload);
    if ('parcel' in read && read.parcel.kind === ParcelKind.ACCEPT) {
      accept = read.parcel;
    }
  });
  const hear = (event: IParticipantDebugEvent) => {
    events.push(event);
  };
  clientParticipant.on('debug', hear);
  serverParticipant.on('debug', (event) => {
    serverEvents.push(event);
  });
  const server = serverParticipant.server(
    maximumConnections === undefined
      ? { names: ['interop'] }
      : { isInGroup: true, maximumConnections, names: ['interop'] }
  );
  const client = clientParticipant.client();
  await server.start();
  await client.connect({ server: 'interop' });
  await settled();
  if (accept === undefined) {
    throw new Error('the ACCEPT reaches the client');
  }
  const send = async (payload: Uint8Array) => {
    await serverAdapter.publish({ payload, topic: ['bead', 'i', 'client'] });
    await settled();
  };
  const stop = async () => {
    await clientParticipant.stop();
    await serverParticipant.stop();
  };
  return {
    accept,
    broker,
    clock,
    hear,
    client,
    clientAdapter,
    clientParticipant,
    events,
    send,
    server,
    serverAdapter,
    serverEvents,
    serverParticipant,
    stop,
  };
};

const transitionStepsOf = (events: readonly IParticipantDebugEvent[]): string[] => {
  return events.flatMap((event) => {
    if (event.event === 'names') {
      return [event.isHeld ? 'held' : 'let-go'];
    }
    if (event.event === 'link') {
      return [event.state ?? 'unknown'];
    }
    if (event.event === 'report') {
      return ['report'];
    }
    return event.direction === 'tx' && event.kind === 'CLOSE' ? ['close'] : [];
  });
};

test('orders a served name against link up on a server start and a participant restart', async () => {
  const pair = await pairOf();
  try {
    expect(transitionStepsOf(pair.serverEvents)).toEqual(['up', 'held']);
    await pair.server.stop();
    await pair.serverParticipant.stop();
    let from = pair.serverEvents.length;
    await pair.server.start();
    expect(transitionStepsOf(pair.serverEvents.slice(from))).toEqual(['up', 'held']);
    await pair.serverParticipant.stop();
    from = pair.serverEvents.length;
    await pair.serverParticipant.start();
    expect(transitionStepsOf(pair.serverEvents.slice(from))).toEqual(['held', 'up']);
    expect([...pair.serverParticipant.names]).toEqual(['interop']);
  } finally {
    await pair.stop();
  }
});

test('orders a server let-go against a participant link lost at stop and at capacity', async () => {
  for (const isAtOnce of [false, true]) {
    for (const atCapacity of [false, true]) {
      let armed = false;
      let loseLink = () => {};
      const pair = await pairOf({
        ...(atCapacity ? { maximumConnections: 1 } : {}),
        wrapAdapter: (adapter) => {
          return Object.assign(Object.create(adapter) as IBrokerAdapter, {
            unsubscribe: (topic: Parameters<IBrokerAdapter['unsubscribe']>[0]) => {
              const leaving = adapter.unsubscribe(topic);
              if (armed && topic[1] === 's') {
                armed = false;
                loseLink();
              }
              if (isAtOnce) {
                void leaving.catch(() => {});
                return Promise.resolve();
              }
              return leaving;
            },
          });
        },
      });
      loseLink = () => {
        pair.serverAdapter.lose();
      };
      try {
        if (atCapacity) {
          await pair.client.disconnect();
          await expect
            .poll(() => {
              return [...pair.serverParticipant.names];
            })
            .toEqual(['interop']);
        }
        const from = pair.serverEvents.length;
        armed = true;
        if (atCapacity) {
          await expect(pair.client.connect({ server: 'interop' })).rejects.toThrow(
            'the server closed the connection as it opened'
          );
        } else {
          await pair.server.stop();
        }
        await expect
          .poll(() => {
            return transitionStepsOf(pair.serverEvents.slice(from));
          })
          .toEqual(atCapacity ? ['down', 'held', 'up'] : ['close', 'down', 'up']);
        expect([...pair.serverParticipant.names]).toEqual(atCapacity ? ['interop'] : []);
        expect(pair.server.gauges().counts['names']).toBe(atCapacity ? 1 : 0);
      } finally {
        armed = false;
        await pair.stop();
      }
    }
  }
});

test('counts a name let go by a server stop and a participant stop called together', async () => {
  for (const isLettingGoAtOnce of [false, true]) {
    const pair = await pairOf({ isLettingGoAtOnce });
    try {
      const from = pair.serverEvents.length;
      const serverStopping = pair.server.stop();
      const participantStopping = pair.serverParticipant.stop();
      await Promise.all([serverStopping, participantStopping]);
      await settled();
      expect(transitionStepsOf(pair.serverEvents.slice(from))).toEqual([
        'close',
        'let-go',
        'stopped',
      ]);
      expect([...pair.serverParticipant.names]).toEqual([]);
      expect(pair.server.gauges().counts['names']).toBe(0);
    } finally {
      await pair.stop();
    }
  }
});

test('reports a refused server let-go after its participant loses and regains its link', async () => {
  let armed = false;
  let loseLink = () => {};
  const refusal = Promise.withResolvers<void>();
  const pair = await pairOf({
    wrapAdapter: (adapter) => {
      return Object.assign(Object.create(adapter) as IBrokerAdapter, {
        unsubscribe: (topic: Parameters<IBrokerAdapter['unsubscribe']>[0]) => {
          const leaving = adapter.unsubscribe(topic);
          if (!armed || topic[1] !== 's') {
            return leaving;
          }
          armed = false;
          void leaving.catch(() => {});
          loseLink();
          return refusal.promise;
        },
      });
    },
  });
  loseLink = () => {
    pair.serverAdapter.lose();
  };
  pair.serverParticipant.on('error', () => {});
  try {
    const from = pair.serverEvents.length;
    armed = true;
    const stopping = pair.server.stop();
    // * its next link up before its lost link's refusal comes: nothing of that link holds it back
    await expect
      .poll(() => {
        return {
          linked: pair.serverParticipant.isLinked,
          steps: transitionStepsOf(pair.serverEvents.slice(from)),
        };
      })
      .toEqual({ linked: true, steps: ['close', 'down', 'up'] });
    refusal.reject(new Error('the broker refuses to let the name go'));
    await stopping;
    await settled();
    expect(transitionStepsOf(pair.serverEvents.slice(from))).toEqual(['close', 'down', 'up']);
    expect([...pair.serverParticipant.names]).toEqual([]);
    expect(pair.server.gauges().counts['names']).toBe(0);
  } finally {
    refusal.resolve();
    await pair.stop();
  }
});

test('counts a refused server let-go and its names with and without an open connection', async () => {
  for (const isConnected of [false, true]) {
    let armed = false;
    let calls = 0;
    const refusal = Promise.withResolvers<void>();
    const pair = await pairOf({
      wrapAdapter: (adapter) => {
        return Object.assign(Object.create(adapter) as IBrokerAdapter, {
          unsubscribe: (topic: Parameters<IBrokerAdapter['unsubscribe']>[0]) => {
            const leaving = adapter.unsubscribe(topic);
            if (topic[1] !== 's') {
              return leaving;
            }
            calls += 1;
            if (!armed) {
              return leaving;
            }
            armed = false;
            void leaving.catch(() => {});
            return refusal.promise;
          },
        });
      },
    });
    pair.serverParticipant.on('error', () => {});
    try {
      if (!isConnected) {
        await pair.client.disconnect();
        await settled();
      }
      const from = pair.serverEvents.length;
      const before = calls;
      armed = true;
      const stopping = pair.server.stop();
      await expect
        .poll(() => {
          return calls;
        })
        .toBe(before + 1);
      refusal.reject(new Error('the broker refuses to let the name go'));
      await stopping;
      await settled();
      // * reported once and held still: its connection's end asks nothing of it
      expect(transitionStepsOf(pair.serverEvents.slice(from))).toEqual(
        isConnected ? ['close', 'report'] : ['report']
      );
      expect(calls - before).toBe(1);
      expect([...pair.serverParticipant.names]).toEqual(['interop']);
      expect(pair.server.gauges().counts['names']).toBe(1);
    } finally {
      refusal.resolve();
      await pair.stop();
    }
  }
});

test('orders a pending capacity rejoin against a server stop', async () => {
  for (const isInOrder of [false, true]) {
    let gate: Promise<void> | undefined;
    let answered: Promise<void> | undefined;
    let asked = false;
    let unsubscriptions = 0;
    const held = Promise.withResolvers<void>();
    const pair = await pairOf({
      maximumConnections: 1,
      wrapAdapter: (adapter) => {
        return Object.assign(Object.create(adapter) as IBrokerAdapter, {
          subscribe: (
            topic: Parameters<IBrokerAdapter['subscribe']>[0],
            options: Parameters<IBrokerAdapter['subscribe']>[1]
          ) => {
            const subscribing = adapter.subscribe(topic, options);
            if (topic[1] !== 's' || gate === undefined) {
              return subscribing;
            }
            const waiting = gate;
            gate = undefined;
            asked = true;
            answered = waiting.then(() => {
              return subscribing;
            });
            return answered;
          },
          unsubscribe: (topic: Parameters<IBrokerAdapter['unsubscribe']>[0]) => {
            const leaving = adapter.unsubscribe(topic);
            if (topic[1] !== 's') {
              return leaving;
            }
            unsubscriptions += 1;
            if (!isInOrder || answered === undefined) {
              return leaving;
            }
            return answered.then(() => {
              return leaving;
            });
          },
        });
      },
    });
    try {
      expect([...pair.serverParticipant.names]).toEqual([]);
      gate = held.promise;
      await pair.clientParticipant.stop();
      await expect
        .poll(() => {
          return asked;
        })
        .toBe(true);
      const from = pair.serverEvents.length;
      const before = unsubscriptions;
      // * its unsubscription handed at once, never behind its subscription's answer, which then
      // holds nothing
      const stopping = pair.server.stop();
      await settled();
      expect(unsubscriptions).toBe(before + 1);
      held.resolve();
      await stopping;
      await settled();
      expect(unsubscriptions).toBe(before + 1);
      expect(transitionStepsOf(pair.serverEvents.slice(from))).toEqual([]);
      expect([...pair.serverParticipant.names]).toEqual([]);
      expect(pair.server.gauges().counts['names']).toBe(0);
    } finally {
      held.resolve();
      await pair.stop();
    }
  }
});

/** What an adapter published: its topic, and its payload's bytes. */
interface IPublished {
  bytes: Uint8Array;
  topic: string;
}

/** An adapter that records what its participant publishes, in its order, as `adapter` does it. */
const recordedOf = (adapter: IBrokerAdapter, published: IPublished[]): IBrokerAdapter => {
  const recorded = Object.create(adapter) as IBrokerAdapter;

  return Object.assign(recorded, {
    publish: (publication: Parameters<IBrokerAdapter['publish']>[0]) => {
      published.push({ bytes: publication.payload.slice(), topic: publication.topic.join('/') });

      return adapter.publish(publication);
    },
  });
};

/**
 * A publication with the values its participant draws zeroed at their places in a parcel's layout
 * (spec 15.17): the opener's and the acceptor's halves, and an OPEN's or an ACCEPT's incarnation,
 * after its id. No other byte is left out.
 */
const drawnZeroedOf = ({ bytes, topic }: IPublished) => {
  const zeroed = bytes.slice();

  zeroed.fill(0, 4, 20);

  if (zeroed[1] === ParcelKind.OPEN || zeroed[1] === ParcelKind.ACCEPT) {
    const incarnation = 29 + (zeroed[28] ?? 0);

    zeroed.fill(0, incarnation, incarnation + 16);
  }

  return { length: bytes.length, topic, zeroed };
};

/**
 * What a client and a server participant publish, each in its order, as the client opens a
 * connection to the server's name, sends a DATA parcel on it and closes it: with a `debug` listener
 * on both, or with none.
 */
const publishedOf = async (isTraced: boolean) => {
  const broker = createMemoryBroker();
  const clientPublished: IPublished[] = [];
  const serverPublished: IPublished[] = [];
  const clientParticipant = createBrokerParticipant({
    adapter: recordedOf(broker.adapter({ id: 'client' }), clientPublished),
    clock: createTestClock(),
    heartbeat: Infinity,
    reconnect: { delay: 0 },
  });
  const serverParticipant = createBrokerParticipant({
    adapter: recordedOf(broker.adapter({ id: 'server' }), serverPublished),
    heartbeat: Infinity,
  });
  const events: IParticipantDebugEvent[] = [];

  if (isTraced) {
    for (const participant of [clientParticipant, serverParticipant]) {
      participant.on('debug', (event) => {
        events.push(event);
      });
    }
  }

  const server = serverParticipant.server({ names: ['interop'] });
  const client = clientParticipant.client();

  try {
    await server.start();
    await client.connect({ server: 'interop' });
    await settled();
    await client.send({ data: Uint8Array.of(0xde, 0xad, 0xbe, 0xef) });
    await settled();
    await client.disconnect();
    await settled();
  } finally {
    await clientParticipant.stop();
    await serverParticipant.stop();
  }

  return { clientPublished, events, serverPublished };
};

// definition

// debugging 13.2, 13.4
test('traces each incoming verdict once after judgment and names a loss by its awaited and received sequences', async () => {
  const pair = await pairOf();
  try {
    const { accept, events } = pair;
    events.length = 0;
    const parcel = {
      acceptor: accept.acceptor,
      opener: accept.opener,
      kind: ParcelKind.PONG,
      answers: 2,
      sequence: 3,
    };
    await pair.send(writeParcel(parcel));
    await pair.send(writeParcel(parcel));
    await pair.send(encodeParcel({ ...parcel, kind: 0x80, flags: 0xff, sequence: 4 }));
    await pair.send(writeParcel({ ...parcel, sequence: 6 }));
    expect(
      events
        .filter(({ direction }) => {
          return direction === 'rx';
        })
        .map(({ verdict }) => {
          return verdict;
        })
    ).toEqual(['taken', 'copy', 'advisory', 'loss']);
    expect(
      events.find(({ verdict }) => {
        return verdict === 'advisory';
      })?.flags
    ).toBe(0xff);
    expect(
      events.find(({ verdict }) => {
        return verdict === 'loss';
      })
    ).toMatchObject({ awaited: 5, came: 6, connection: 1, connectionHandle: 'server' });
    expect(
      events.find(({ event }) => {
        return event === 'report';
      })?.report
    ).toContain('a parcel lost: 5 was awaited, and 6 came');
    await pair.send(writeParcel({ ...parcel, sequence: 6 }));
    await pair.send(Uint8Array.of(0));
    await pair.send(encodeParcel({ ...parcel, kind: 0x0a, sequence: 7 }));
    await pair.serverAdapter.publishRetained({
      payload: writeParcel(parcel),
      topic: ['bead', 'i', 'client'],
    });
    await pair.clientAdapter.subscribe(['other', 'i', 'client']);
    await pair.serverAdapter.publish({
      payload: writeParcel(parcel),
      topic: ['other', 'i', 'client'],
    });
    await settled();
    const received = events.filter(({ direction }) => {
      return direction === 'rx';
    });
    expect(
      received.map(({ verdict }) => {
        return verdict;
      })
    ).toEqual([
      'taken',
      'copy',
      'advisory',
      'loss',
      'pair-not-held',
      'no-parcel',
      'does-not-read',
      'retained',
      'off-topic',
    ]);
    for (const event of received.filter(({ verdict }) => {
      return verdict === 'retained' || verdict === 'off-topic' || verdict === 'no-parcel';
    })) {
      expect(event.layout).toBeUndefined();
      expect(event.opener).toBeUndefined();
    }
  } finally {
    await pair.stop();
  }
});

// debugging 13.3, 13.7
test("traces parcel attempts and third-leg handles without carried bytes, credentials or an acceptor's half", async () => {
  const pair = await pairOf();
  try {
    await pair.client.send({
      credential: 'trace-secret',
      data: Uint8Array.of(0xde, 0xad, 0xbe, 0xef),
    });
    await settled();
    const tx = pair.events.find(({ direction, kind }) => {
      return direction === 'tx' && kind === 'DATA';
    });
    expect(tx).toMatchObject({
      carriedBytes: 4,
      connection: 1,
      connectionHandle: 'server',
      hasCredential: true,
      more: false,
    });
    const rx = pair.serverEvents.find(({ direction, kind }) => {
      return direction === 'rx' && kind === 'DATA';
    });
    expect(rx).toMatchObject({
      carriedBytes: 4,
      connection: 1,
      connectionHandle: pair.server.clients[0]?.connectionHandle,
      hasCredential: true,
      verdict: 'taken',
    });
    expect(
      pair.serverEvents.find(({ direction, kind }) => {
        return direction === 'tx' && kind === 'ACCEPT';
      })?.connectionHandle
    ).toBeUndefined();
    expect(
      pair.serverEvents.find(({ direction, kind }) => {
        return direction === 'rx' && kind === 'PING';
      })?.connectionHandle
    ).toBe(pair.server.clients[0]?.connectionHandle);
    const json = JSON.stringify([...pair.events, ...pair.serverEvents]);
    expect(json).not.toContain(participantHexOf(pair.accept.acceptor));
    expect(json).not.toContain('trace-secret');
    expect(json).not.toContain('deadbeef');
    expect(json).not.toContain('acceptor');
    const fields = participantParcelOf({
      ...pair.accept,
      kind: ParcelKind.DATA,
      flags: ParcelFlag.CREDENTIAL | ParcelFlag.MORE,
      carried: new Uint8Array(4),
      credential: 'trace-secret',
    } as IParcel);
    expect(fields).toMatchObject({ carriedBytes: 4, hasCredential: true, more: true });
  } finally {
    await pair.stop();
  }
});

// debugging 13.1, 13.5, 13.8
test('tells completed link transitions and held names by push and keeps levels available by pull', async () => {
  const pair = await pairOf();
  try {
    expect(pair.serverParticipant.names).toEqual(new Set(['interop']));
    expect(pair.serverEvents).toContainEqual({
      event: 'names',
      name: 'interop',
      isHeld: true,
      group: undefined,
    });
    const before = pair.clientParticipant.incarnation;
    pair.clientAdapter.lose();
    await expect
      .poll(() => {
        return pair.events.filter(({ state }) => {
          return state === 'up';
        }).length;
      })
      .toBe(2);
    const links = pair.events.filter(({ event }) => {
      return event === 'link';
    });
    expect(
      links.map(({ state }) => {
        return state;
      })
    ).toEqual(['up', 'down', 'up']);
    expect(links[1]?.ended).toEqual([1]);
    expect(pair.clientParticipant.incarnation).not.toEqual(before);
    expect(pair.clientParticipant.gauges().counts['connections']).toBe(0);
    await pair.client.connect({ server: 'interop' });
    await settled();
    expect(
      pair.events
        .filter(({ kind, direction }) => {
          return kind === 'PING' && direction === 'tx';
        })
        .at(-1)?.connection
    ).toBe(2);
    await pair.clientParticipant.stop();
    await pair.server.stop();
    expect(pair.serverParticipant.names.size).toBe(0);
    expect(
      pair.serverEvents
        .filter(({ event }) => {
          return event === 'names';
        })
        .at(-1)?.isHeld
    ).toBe(false);
    expect(
      pair.events
        .filter(({ event }) => {
          return event === 'link';
        })
        .at(-1)
    ).toMatchObject({ state: 'stopped', ended: [2] });
  } finally {
    await pair.stop();
  }
});

test('tells a takeover once after clearing names and connections and tells no later link transition', async () => {
  const pair = await pairOf();
  try {
    pair.serverParticipant.on('debug', (event) => {
      if (event.state === 'taken-over') {
        expect(pair.serverParticipant.names.size).toBe(0);
        expect(pair.serverParticipant.gauges().counts['connections']).toBe(0);
      }
    });
    pair.serverAdapter.takeOver();
    await settled();
    await pair.serverParticipant.stop();
    expect(
      pair.serverEvents
        .filter(({ event }) => {
          return event === 'link';
        })
        .map(({ state }) => {
          return state;
        })
    ).toEqual(['up', 'taken-over']);
  } finally {
    await pair.stop();
  }
});

// debugging 13.5
test("tells a stop once, then its next link's up as another incarnation, and nothing after a dispose", async () => {
  const pair = await pairOf();
  const participant = pair.clientParticipant;

  try {
    // * a stop, then another with no link between, which tells nothing
    await participant.stop();
    await participant.stop();
    await settled();

    // * its next link, then its dispose, then nothing more: a stop, a dispose, a start refused
    await participant.start();
    await settled();
    await participant[Symbol.asyncDispose]();
    await participant.stop();
    await participant[Symbol.asyncDispose]();
    await expect(participant.start(), 'a start refused').rejects.toThrow(
      'the participant client is disposed'
    );
    await settled();

    const links = pair.events.filter(({ event }) => {
      return event === 'link';
    });

    expect(
      links.map(({ state }) => {
        return state;
      }),
      "each stop told once, its next link's up between them, and nothing after its dispose"
    ).toEqual(['up', 'stopped', 'up', 'stopped']);
    expect(links[1]?.ended, 'the connection its stop ended').toEqual([1]);
    expect(links[1]?.incarnation, 'its stop names the link it ended').toBe(links[0]?.incarnation);
    expect(links[2]?.incarnation, 'its next link another incarnation').not.toBe(
      links[1]?.incarnation
    );
    expect(links[3]?.incarnation, 'its dispose stops that link').toBe(links[2]?.incarnation);
  } finally {
    await pair.stop();
  }
});

// debugging 13.5
test('tells each name its stop lets go, once its broker let it go, after its CLOSEs and before its stopped', async () => {
  const pair = await pairOf();

  try {
    const from = pair.serverEvents.length;

    await pair.serverParticipant.stop();

    const told = pair.serverEvents.slice(from);
    const close = told.findIndex(({ direction, kind }) => {
      return kind === 'CLOSE' && direction === 'tx';
    });
    const names = told.findIndex(({ event }) => {
      return event === 'names';
    });
    const stopped = told.findIndex(({ event, state }) => {
      return event === 'link' && state === 'stopped';
    });

    expect([close, names, stopped].includes(-1), 'each told').toBe(false);
    expect(
      close < names && names < stopped,
      'its CLOSE, then its name let go, then its stopped'
    ).toBe(true);
    expect(
      told.filter(({ event }) => {
        return event === 'names';
      }),
      'its name let go, once'
    ).toEqual([{ event: 'names', name: 'interop', isHeld: false, group: undefined }]);
    expect(pair.serverParticipant.names.size, 'none held once stopped').toBe(0);
  } finally {
    await pair.stop();
  }
});

// debugging 13.5
test('tells each name its stop lets go, once its adapter let it go at once, after its CLOSEs and before its stopped', async () => {
  const pair = await pairOf({ isLettingGoAtOnce: true });

  try {
    const from = pair.serverEvents.length;

    await pair.serverParticipant.stop();

    const told = pair.serverEvents.slice(from);
    const close = told.findIndex(({ code, direction, kind }) => {
      return kind === 'CLOSE' && direction === 'tx' && code === 1001;
    });
    const names = told.findIndex(({ event }) => {
      return event === 'names';
    });
    const stopped = told.findIndex(({ event, state }) => {
      return event === 'link' && state === 'stopped';
    });

    expect([close, names, stopped].includes(-1), 'each told').toBe(false);
    expect(
      close < names && names < stopped,
      'its CLOSE, then its name let go, then its stopped'
    ).toBe(true);
    expect(
      told.filter(({ event }) => {
        return event === 'names';
      }),
      'its name let go, once'
    ).toEqual([{ event: 'names', name: 'interop', isHeld: false, group: undefined }]);
    expect(pair.serverParticipant.names.size, 'none held once stopped').toBe(0);
  } finally {
    await pair.stop();
  }
});

// debugging 13.5
test("tells each name its server's transport lets go as it stops, once its adapter let it go at once, after its CLOSEs and tells no link event", async () => {
  const pair = await pairOf({ isLettingGoAtOnce: true });

  try {
    const from = pair.serverEvents.length;

    // * a link event of the stop's own would be told in its turns or the jobs they post: one
    // macrotask after it settled, with no timer of the pair's running, reaches them all
    await pair.server.stop();
    await settled();

    const told = pair.serverEvents.slice(from);
    const close = told.findIndex(({ code, direction, kind }) => {
      return kind === 'CLOSE' && direction === 'tx' && code === 1001;
    });
    const names = told.findIndex(({ event }) => {
      return event === 'names';
    });

    expect([close, names].includes(-1), 'each told').toBe(false);
    expect(close < names, 'its CLOSE, then its name let go').toBe(true);
    expect(
      told.filter(({ event }) => {
        return event === 'names';
      }),
      'its name let go, once'
    ).toEqual([{ event: 'names', name: 'interop', isHeld: false, group: undefined }]);
    expect(
      told.filter(({ event }) => {
        return event === 'link';
      }),
      'no link event of its own'
    ).toEqual([]);
    expect(pair.serverParticipant.isLinked, 'its participant still linked').toBe(true);
    expect(pair.serverParticipant.names.size, 'none held once stopped').toBe(0);
  } finally {
    await pair.stop();
  }
});

// debugging 13.5
test("tells each name its server's transport lets go as it stops, once its broker let it go, after its CLOSEs and tells no link event", async () => {
  const pair = await pairOf();

  try {
    const from = pair.serverEvents.length;

    // * the in-memory broker settles an unsubscription at once when nothing is queued, so its word
    // comes within two microtasks on this side; its reaction still runs after the synchronous run
    // that handed the CLOSEs (ECMA-262 §9.5)
    await pair.server.stop();
    await settled();

    const told = pair.serverEvents.slice(from);
    const close = told.findIndex(({ code, direction, kind }) => {
      return kind === 'CLOSE' && direction === 'tx' && code === 1001;
    });
    const names = told.findIndex(({ event }) => {
      return event === 'names';
    });

    expect([close, names].includes(-1), 'each told').toBe(false);
    expect(close < names, 'its CLOSE, then its name let go').toBe(true);
    expect(
      told.filter(({ event }) => {
        return event === 'names';
      }),
      'its name let go, once'
    ).toEqual([{ event: 'names', name: 'interop', isHeld: false, group: undefined }]);
    expect(
      told.filter(({ event }) => {
        return event === 'link';
      }),
      'no link event of its own'
    ).toEqual([]);
    expect(pair.serverParticipant.isLinked, 'its participant still linked').toBe(true);
    expect(pair.serverParticipant.names.size, 'none held once stopped').toBe(0);
  } finally {
    await pair.stop();
  }
});

// debugging 13.5
test("tells a name its server's transport lets go at maximumConnections while its participant stays linked, then tells it held again below it", async () => {
  const pair = await pairOf({ maximumConnections: 1 });
  const namesOf = () => {
    return pair.serverEvents.filter(({ event }) => {
      return event === 'names';
    });
  };

  try {
    // * the pair's build connects its client, so its name is let go before the pair is returned;
    // the pair's own macrotask reaches that read, and one more reaches the read after the stop
    expect(namesOf(), 'its name held, then let go as its one connection opened').toEqual([
      { event: 'names', name: 'interop', isHeld: true, group: 'interop' },
      { event: 'names', name: 'interop', isHeld: false, group: 'interop' },
    ]);
    expect(pair.serverParticipant.isLinked, 'its participant linked').toBe(true);
    expect(pair.serverParticipant.names.size, 'none held at maximumConnections').toBe(0);

    await pair.clientParticipant.stop();
    await settled();

    expect(namesOf().at(-1), 'its name held again below maximumConnections').toEqual({
      event: 'names',
      name: 'interop',
      isHeld: true,
      group: 'interop',
    });
    expect(pair.serverParticipant.isLinked, 'its participant still linked').toBe(true);
    expect([...pair.serverParticipant.names], 'its name held again').toEqual(['interop']);
  } finally {
    await pair.stop();
  }
});

/** What `pair`'s server participant reports, and what its server's transport reports, apart. */
const reportsOf = (pair: Awaited<ReturnType<typeof pairOf>>) => {
  const reported = { participant: [] as string[], server: [] as string[] };

  pair.serverParticipant.on('error', ({ message }) => {
    reported.participant.push(message);
  });
  pair.server.on('error', ({ message }) => {
    reported.server.push(message);
  });

  return reported;
};

/** The steps `pair`'s server participant told from `from` on. */
const stepsFrom = (pair: Awaited<ReturnType<typeof pairOf>>, from: number): string[] => {
  return transitionStepsOf(pair.serverEvents.slice(from));
};

/** The names `pair`'s server participant lists, and the count its server's transport gauges. */
const heldOf = (pair: Awaited<ReturnType<typeof pairOf>>) => {
  return {
    gauge: pair.server.gauges().counts['names'],
    names: [...pair.serverParticipant.names],
  };
};

/** Resolves once `pair`'s server participant told its link up from `from` on. */
const upFrom = (pair: Awaited<ReturnType<typeof pairOf>>, from: number): Promise<void> => {
  return untilHolds(() => {
    return stepsFrom(pair, from).includes('up');
  });
};

/** A client of a participant `id`'s over `pair`'s broker, connected to its name. */
const clientOf = async (pair: Awaited<ReturnType<typeof pairOf>>, id: string) => {
  const participant = createBrokerParticipant({
    adapter: pair.broker.adapter({ id }),
    heartbeat: Infinity,
  });
  const client = participant.client();

  await client.connect({ server: 'interop' });

  return { client, participant };
};

/** The connections `pair`'s server's transport told open from now on. */
const openedOf = (pair: Awaited<ReturnType<typeof pairOf>>) => {
  const opened = { count: 0 };

  pair.server.on('connection', () => {
    opened.count += 1;
  });

  return opened;
};

// debugging 13.5
test("tells nothing of a name its server's transport lets go as it stops once its link was lost", async () => {
  for (const leg of ['by its broker', 'at once', 'told before its loss'] as const) {
    const control = createNameControl();
    const pair = await pairOf({ isRelinkingAtOnce: true, wrapAdapter: control.wrap });
    const reported = reportsOf(pair);
    const lose = () => {
      pair.serverAdapter.lose();
    };

    try {
      const from = pair.serverEvents.length;

      control.isHoldingUnsubscribes = leg === 'by its broker';
      control.isLettingGoAtOnce = leg !== 'by its broker';
      control.inCall = leg === 'at once' ? lose : undefined;

      const stopping = pair.server.stop();

      if (leg === 'by its broker') {
        await untilHolds(() => {
          return control.unsubscribes.length === 1;
        });
        lose();
        // * its lost link's word comes once the next link is up
        await upFrom(pair, from);
        control.unsubscribes[0]?.answer();
      }

      await stopping;

      if (leg === 'told before its loss') {
        lose();
      }

      await upFrom(pair, from);
      await settled();
      expect(stepsFrom(pair, from), leg).toEqual(
        leg === 'told before its loss' ? ['close', 'let-go', 'down', 'up'] : ['close', 'down', 'up']
      );
      expect(heldOf(pair), leg).toEqual({ gauge: 0, names: [] });
      expect(reported, leg).toEqual({ participant: [], server: [] });
    } finally {
      passAll(control);
      await pair.stop();
    }
  }
});

// debugging 13.5
test("tells nothing of a name its server's transport leaves at maximumConnections once its link was lost", async () => {
  for (const leg of ['by its broker', 'at once', 'with no loss'] as const) {
    const control = createNameControl();
    const pair = await pairOf({
      isRelinkingAtOnce: true,
      maximumConnections: 1,
      wrapAdapter: control.wrap,
    });
    const reported = reportsOf(pair);
    const lose = () => {
      pair.serverAdapter.lose();
    };

    try {
      await pair.client.disconnect();
      await untilHolds(() => {
        return pair.serverParticipant.names.size === 1;
      });

      const from = pair.serverEvents.length;
      const asked = askedOf(control, 'unsubscribe');

      control.isHoldingUnsubscribes = leg === 'by its broker';
      control.isLettingGoAtOnce = leg === 'at once';
      control.inCall = leg === 'at once' ? lose : undefined;

      const connecting = pair.client.connect({ server: 'interop' }).catch(noop);

      await untilHolds(() => {
        return askedOf(control, 'unsubscribe') === asked + 1;
      });

      if (leg === 'by its broker') {
        lose();
        await upFrom(pair, from);
        control.unsubscribes[0]?.answer();
      }

      await connecting;

      if (leg === 'with no loss') {
        await untilHolds(() => {
          return pair.serverParticipant.names.size === 0;
        });
        await pair.client.disconnect();
        await untilHolds(() => {
          return pair.serverParticipant.names.size === 1;
        });
      } else {
        await upFrom(pair, from);
      }

      await settled();
      expect(stepsFrom(pair, from), leg).toEqual(
        leg === 'with no loss' ? ['let-go', 'held'] : ['down', 'held', 'up']
      );
      expect(heldOf(pair), leg).toEqual({ gauge: 1, names: ['interop'] });
      expect(reported, leg).toEqual({ participant: [], server: [] });
    } finally {
      passAll(control);
      await pair.stop();
    }
  }
});

// debugging 13.5
test("tells once a name its server's transport and its participant both let go as they stop, after its CLOSEs and before its stopped, its broker asked once", async () => {
  for (const isServerFirst of [true, false]) {
    for (const leg of ['by its broker', 'at once', 'refused'] as const) {
      const control = createNameControl();
      const pair = await pairOf({ wrapAdapter: control.wrap });
      const reported = reportsOf(pair);
      const what = `${isServerFirst ? 'its server first' : 'its participant first'}, ${leg}`;

      try {
        const from = pair.serverEvents.length;
        const asked = askedOf(control, 'unsubscribe');

        control.isLettingGoAtOnce = leg === 'at once';
        control.refusing = leg === 'refused' ? REFUSED : undefined;

        // * both called before either settles, each kept
        const stopping = isServerFirst
          ? [pair.server.stop(), pair.serverParticipant.stop()]
          : [pair.serverParticipant.stop(), pair.server.stop()];

        await Promise.all(stopping);
        await settled();
        expect(askedOf(control, 'unsubscribe') - asked, what).toBe(1);
        expect(stepsFrom(pair, from), what).toEqual(
          leg === 'refused' ? ['close', 'report', 'stopped'] : ['close', 'let-go', 'stopped']
        );
        expect(
          pair.serverEvents.slice(from).filter(({ event }) => {
            return event === 'names';
          }),
          what
        ).toEqual(
          leg === 'refused'
            ? []
            : [{ event: 'names', name: 'interop', isHeld: false, group: undefined }]
        );
        expect(reported.participant, what).toEqual(leg === 'refused' ? [REFUSED.message] : []);
        expect(heldOf(pair), what).toEqual({ gauge: 0, names: [] });
      } finally {
        passAll(control);
        await pair.stop();
      }
    }
  }
});

// debugging 13.5
test('tells nothing of a name its stop lets go before its broker held it', async () => {
  for (const isGranted of [true, false]) {
    for (const isSubscriptionFirst of [true, false]) {
      const what = `${isGranted ? 'granted' : 'refused'}, ${isSubscriptionFirst ? 'before' : 'after'} its unsubscription's answer`;
      const broker = createMemoryBroker();
      const control = createNameControl();
      const participant = createBrokerParticipant({
        adapter: control.wrap(broker.adapter({ id: 'server' })),
        heartbeat: Infinity,
      });
      const server = participant.server({ names: ['interop'] });
      const events: IParticipantDebugEvent[] = [];
      const reported: string[] = [];

      participant.on('debug', (event) => {
        events.push(event);
      });
      participant.on('error', ({ message }) => {
        reported.push(message);
      });
      server.on('error', ({ message }) => {
        reported.push(message);
      });

      try {
        // * its participant linked first, then its server's start asks its name
        await participant.start();
        control.isHoldingSubscribes = true;
        control.isHoldingUnsubscribes = true;

        const starting = server.start().then(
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

        const from = events.length;
        const stopping = participant.stop();

        await untilHolds(() => {
          return control.unsubscribes.length === 1;
        });
        expect(control.asked, what).toEqual(['subscribe', 'unsubscribe']);

        const subscription = control.subscribes[0];
        const answered = () => {
          if (isGranted) {
            subscription?.grant();
          } else {
            subscription?.refuse();
          }
        };

        if (isSubscriptionFirst) {
          answered();
          await settled();
          control.unsubscribes[0]?.grant();
          await stopping;
        } else {
          control.unsubscribes[0]?.grant();
          await stopping;
          answered();
        }

        expect(await starting, what).toBe('started');
        await settled();
        expect(transitionStepsOf(events.slice(from)), what).toEqual(['stopped']);
        expect([...participant.names], what).toEqual([]);
        expect(reported, what).toEqual([]);
      } finally {
        passAll(control);
        await participant.stop();
      }
    }
  }
});

// debugging 13.5
test('tells and reports nothing of a name its server stop lets go while its rejoin awaits its broker', async () => {
  for (const isGranted of [true, false]) {
    for (const isSubscriptionFirst of [true, false]) {
      const what = `${isGranted ? 'granted' : 'refused'}, its subscription answered ${isSubscriptionFirst ? 'first' : 'last'}`;
      const control = createNameControl();
      const pair = await pairOf({ maximumConnections: 1, wrapAdapter: control.wrap });
      const reported = reportsOf(pair);

      try {
        await settled();
        control.isHoldingSubscribes = true;
        control.isHoldingUnsubscribes = true;
        await pair.client.disconnect();
        await untilHolds(() => {
          return control.subscribes.length === 1;
        });

        const from = pair.serverEvents.length;
        const stopping = pair.server.stop();

        await untilHolds(() => {
          return control.unsubscribes.length === 1;
        });

        const subscription = control.subscribes[0];
        const answered = () => {
          if (isGranted) {
            subscription?.grant();
          } else {
            subscription?.refuse();
          }
        };

        if (isSubscriptionFirst) {
          answered();
          await settled();
          control.unsubscribes[0]?.grant();
        } else {
          control.unsubscribes[0]?.grant();
          await settled();
          answered();
        }

        await stopping;
        await settled();
        expect(stepsFrom(pair, from), what).toEqual([]);
        expect(heldOf(pair), what).toEqual({ gauge: 0, names: [] });
        expect(reported, what).toEqual({ participant: [], server: [] });
      } finally {
        passAll(control);
        await pair.stop();
      }
    }
  }
});

// debugging 13.5
test("hands a pending rejoin's unsubscription before its server stop's CLOSEs (spec 15.21)", async () => {
  for (const isSubscriptionFirst of [true, false]) {
    const what = `its subscription answered ${isSubscriptionFirst ? 'first' : 'last'}`;
    const control = createNameControl();
    const order: string[] = [];
    // * what its participant hands its adapter, as it asks it, held or not
    const recordedOf = (adapter: IBrokerAdapter): IBrokerAdapter => {
      return Object.assign(Object.create(adapter) as IBrokerAdapter, {
        publish: (publication: Parameters<IBrokerAdapter['publish']>[0]) => {
          const read = readParcel(publication.payload);

          if ('parcel' in read && read.parcel.kind === ParcelKind.CLOSE) {
            order.push('CLOSE');
          }

          return adapter.publish(publication);
        },
        subscribe: (
          topic: Parameters<IBrokerAdapter['subscribe']>[0],
          options?: Parameters<IBrokerAdapter['subscribe']>[1]
        ) => {
          if (topic[1] === 's') {
            order.push('SUBSCRIBE');
          }

          return adapter.subscribe(topic, options);
        },
        unsubscribe: (topic: Parameters<IBrokerAdapter['unsubscribe']>[0]) => {
          if (topic[1] === 's') {
            order.push('UNSUBSCRIBE');
          }

          return adapter.unsubscribe(topic);
        },
      });
    };
    const pair = await pairOf({
      maximumConnections: 2,
      wrapAdapter: (adapter) => {
        return recordedOf(control.wrap(adapter));
      },
    });
    const reported = reportsOf(pair);
    const second = await clientOf(pair, 'second');

    try {
      await untilHolds(() => {
        return pair.serverParticipant.names.size === 0;
      });
      await settled();
      control.isHoldingSubscribes = true;
      control.isHoldingUnsubscribes = true;
      order.length = 0;
      await pair.client.disconnect();
      await untilHolds(() => {
        return control.subscribes.length === 1;
      });

      const from = pair.serverEvents.length;
      const stopping = pair.server.stop();

      // * read before any answer: its unsubscription handed before the CLOSE of the one left open
      await untilHolds(() => {
        return order.includes('CLOSE');
      });
      expect(order, what).toEqual(['SUBSCRIBE', 'UNSUBSCRIBE', 'CLOSE']);

      if (isSubscriptionFirst) {
        control.subscribes[0]?.grant();
        await settled();
        control.unsubscribes[0]?.grant();
      } else {
        control.unsubscribes[0]?.grant();
        await settled();
        control.subscribes[0]?.grant();
      }

      await stopping;
      await settled();
      expect(stepsFrom(pair, from), what).toEqual(['close']);
      expect(heldOf(pair), what).toEqual({ gauge: 0, names: [] });
      expect(reported, what).toEqual({ participant: [], server: [] });
    } finally {
      passAll(control);
      await second.participant.stop();
      await pair.stop();
    }
  }
});

// debugging 13.5
test("holds a name once at its next link, its lost link's let-go answered after it (spec 15.21)", async () => {
  const control = createNameControl();
  const pair = await pairOf({
    isRelinkingAtOnce: true,
    maximumConnections: 1,
    wrapAdapter: control.wrap,
  });
  const reported = reportsOf(pair);

  try {
    await pair.client.disconnect();
    await untilHolds(() => {
      return pair.serverParticipant.names.size === 1;
    });

    const from = pair.serverEvents.length;
    const asked = askedOf(control, 'unsubscribe');

    control.isHoldingUnsubscribes = true;

    const connecting = pair.client.connect({ server: 'interop' }).catch(noop);

    await untilHolds(() => {
      return control.unsubscribes.length === 1;
    });
    pair.serverAdapter.lose();
    await upFrom(pair, from);

    const at = pair.serverEvents.length;
    const subscribed = askedOf(control, 'subscribe');

    // * the lost link's let-go answered once its next link holds the name
    control.unsubscribes[0]?.answer();
    await connecting;
    await settled();
    expect(stepsFrom(pair, from), 'held once after its loss').toEqual(['down', 'held', 'up']);
    expect(stepsFrom(pair, at), 'nothing told of the old answer').toEqual([]);
    expect(askedOf(control, 'subscribe'), 'no subscription asked again').toBe(subscribed);
    expect(askedOf(control, 'unsubscribe'), 'no let-go asked again').toBe(asked + 1);
    expect(heldOf(pair)).toEqual({ gauge: 1, names: ['interop'] });
    expect(reported).toEqual({ participant: [], server: [] });
  } finally {
    passAll(control);
    await pair.stop();
  }
});

// debugging 13.5
test('tells held once and reports a name its server stop cannot let go while its rejoin awaits its broker', async () => {
  for (const [isGranted, isSubscriptionFirst] of [
    [true, true],
    [true, false],
    [false, true],
  ] as const) {
    const what = `${isGranted ? 'granted' : 'refused'}, its subscription answered ${isSubscriptionFirst ? 'first' : 'last'}`;
    const control = createNameControl();
    const pair = await pairOf({ maximumConnections: 1, wrapAdapter: control.wrap });
    const reported = reportsOf(pair);

    try {
      await settled();
      control.isHoldingSubscribes = true;
      control.isHoldingUnsubscribes = true;
      await pair.client.disconnect();
      await untilHolds(() => {
        return control.subscribes.length === 1;
      });

      const from = pair.serverEvents.length;
      const stopping = pair.server.stop();

      await untilHolds(() => {
        return control.unsubscribes.length === 1;
      });

      const subscription = control.subscribes[0];
      const answered = () => {
        if (isGranted) {
          subscription?.grant();
        } else {
          subscription?.refuse();
        }
      };

      if (isSubscriptionFirst) {
        answered();
        await settled();
        control.unsubscribes[0]?.refuse();
      } else {
        control.unsubscribes[0]?.refuse();
        await settled();
        answered();
      }

      await stopping;
      await settled();
      expect(stepsFrom(pair, from), what).toEqual(isGranted ? ['report', 'held'] : ['report']);
      expect(reported.participant, what).toEqual([REFUSED.message]);
      expect(heldOf(pair), what).toEqual(
        isGranted ? { gauge: 1, names: ['interop'] } : { gauge: 0, names: [] }
      );
    } finally {
      passAll(control);
      await pair.stop();
    }
  }
});

// debugging 13.5
test("tells nothing of a name its server's transport leaves at maximumConnections while its rejoin awaits its broker", async () => {
  for (const isSubscriptionFirst of [true, false]) {
    const what = `its subscription answered ${isSubscriptionFirst ? 'first' : 'last'}`;
    const control = createNameControl();
    const pair = await pairOf({ maximumConnections: 1, wrapAdapter: control.wrap });
    const reported = reportsOf(pair);
    const opened = openedOf(pair);
    let second: Awaited<ReturnType<typeof clientOf>> | undefined;

    try {
      await settled();
      expect(stepsFrom(pair, 0), 'held, then let go once').toEqual(['up', 'held', 'let-go']);

      const from = pair.serverEvents.length;

      control.isHoldingSubscribes = true;
      control.isHoldingUnsubscribes = true;
      await pair.client.disconnect();
      await untilHolds(() => {
        return control.subscribes.length === 1;
      });
      // * its broker hands the name the OPEN of a new client, whose first parcel fills it again
      second = await clientOf(pair, 'second');
      await untilHolds(() => {
        return opened.count === 1 && control.unsubscribes.length === 1;
      });

      if (isSubscriptionFirst) {
        control.subscribes[0]?.grant();
        await settled();
        control.unsubscribes[0]?.grant();
      } else {
        control.unsubscribes[0]?.grant();
        await settled();
        control.subscribes[0]?.grant();
      }

      await settled();
      expect(stepsFrom(pair, from), what).toEqual([]);
      expect(heldOf(pair), what).toEqual({ gauge: 0, names: [] });

      // * held once again below it
      control.isHoldingSubscribes = false;
      await second.client.disconnect();
      await untilHolds(() => {
        return pair.serverParticipant.names.size === 1;
      });
      await settled();
      expect(stepsFrom(pair, from), what).toEqual(['held']);
      expect(reported, what).toEqual({ participant: [], server: [] });
    } finally {
      passAll(control);
      await second?.participant.stop();
      await pair.stop();
    }
  }
});

// debugging 13.5
test('cancels a rejoin waiting behind its let-go once its group fills again at maximumConnections (spec 15.18)', async () => {
  const control = createNameControl();

  // * its let-go held from its first fill, its UNSUBSCRIBE not handed on: its broker still hands
  // the name an OPEN
  control.isHoldingUnsubscribes = true;

  const pair = await pairOf({ maximumConnections: 1, wrapAdapter: control.wrap });
  const reported = reportsOf(pair);
  const opened = openedOf(pair);
  let second: Awaited<ReturnType<typeof clientOf>> | undefined;

  try {
    await untilHolds(() => {
      return control.unsubscribes.length === 1;
    });

    const from = pair.serverEvents.length;
    const subscribed = askedOf(control, 'subscribe');

    // * its connection closes: the rejoin waits behind the let-go
    await pair.client.disconnect();
    await settled();
    expect(askedOf(control, 'subscribe'), 'its rejoin waits').toBe(subscribed);
    second = await clientOf(pair, 'second');
    await untilHolds(() => {
      return opened.count === 1;
    });
    control.unsubscribes[0]?.grant();
    await settled();
    expect(askedOf(control, 'unsubscribe'), 'one let-go asked').toBe(1);
    expect(askedOf(control, 'subscribe'), 'no subscription asked').toBe(subscribed);
    expect(stepsFrom(pair, from), 'one let-go told').toEqual(['let-go']);
    expect(heldOf(pair)).toEqual({ gauge: 0, names: [] });

    // * held once again below it
    await second.client.disconnect();
    await untilHolds(() => {
      return pair.serverParticipant.names.size === 1;
    });
    await settled();
    expect(askedOf(control, 'subscribe'), 'one subscription asked').toBe(subscribed + 1);
    expect(stepsFrom(pair, from)).toEqual(['let-go', 'held']);
    expect(reported).toEqual({ participant: [], server: [] });
  } finally {
    passAll(control);
    await second?.participant.stop();
    await pair.stop();
  }
});

// debugging 13.5
test("meets again at its group's next fill a rejoin's subscription a failed let-go met, and holds nothing once its broker lets it go (spec 15.18)", async () => {
  for (const isLetGoFirst of [true, false]) {
    const what = `its let-go answered ${isLetGoFirst ? 'first' : 'last'}`;
    const control = createNameControl();
    const pair = await pairOf({ maximumConnections: 1, wrapAdapter: control.wrap });
    const reported = reportsOf(pair);
    const opened = openedOf(pair);
    let second: Awaited<ReturnType<typeof clientOf>> | undefined;
    let third: Awaited<ReturnType<typeof clientOf>> | undefined;

    try {
      await settled();
      expect(stepsFrom(pair, 0), 'held, then let go once').toEqual(['up', 'held', 'let-go']);

      const from = pair.serverEvents.length;
      const subscribed = askedOf(control, 'subscribe');
      const unsubscribed = askedOf(control, 'unsubscribe');

      // * its rejoin's SUBACK held, and the let-go of its next fill, which meets it, refused
      control.isHoldingSubscribes = true;
      control.isHoldingUnsubscribes = true;
      await pair.client.disconnect();
      await untilHolds(() => {
        return control.subscribes.length === 1;
      });
      second = await clientOf(pair, 'second');
      await untilHolds(() => {
        return opened.count === 1 && control.unsubscribes.length === 1;
      });
      control.unsubscribes[0]?.refuse();
      await settled();

      // * below its bound, its rejoin waits behind that SUBACK, and its next fill meets it again
      await second.client.disconnect();
      await settled();
      expect(askedOf(control, 'subscribe') - subscribed, `${what}: its rejoin waits`).toBe(1);
      third = await clientOf(pair, 'third');
      await untilHolds(() => {
        return opened.count === 2 && control.unsubscribes.length === 2;
      });

      if (isLetGoFirst) {
        control.unsubscribes[1]?.grant();
        await settled();
        control.subscribes[0]?.grant();
      } else {
        control.subscribes[0]?.grant();
        await settled();
        control.unsubscribes[1]?.grant();
      }

      await settled();
      expect(askedOf(control, 'subscribe') - subscribed, `${what}: its rejoin's alone`).toBe(1);
      expect(askedOf(control, 'unsubscribe') - unsubscribed, `${what}: one a fill`).toBe(2);
      expect(stepsFrom(pair, from), what).toEqual(['report']);
      expect(reported.participant, what).toEqual([REFUSED.message]);
      expect(heldOf(pair), what).toEqual({ gauge: 0, names: [] });
    } finally {
      passAll(control);
      await third?.participant.stop();
      await second?.participant.stop();
      await pair.stop();
    }
  }
});

// debugging 13.6, 13.9
test('tells every name held as its link connects to a listener that came before its up, in the order its broker acknowledged them, and no let-go of a name it was not told held (debugging 13.5)', async () => {
  /** A participant serving `a` and `b`, a server each, over `control`'s seam, linking anew at once. */
  const servedOf = async () => {
    const control = createNameControl();
    const broker = createMemoryBroker();
    const adapter = broker.adapter({ id: 'server' });
    const participant = createBrokerParticipant({
      adapter: control.wrap(adapter),
      heartbeat: Infinity,
      reconnect: { delay: 0 },
    });
    const servers = {
      a: participant.server({ names: ['a'] }),
      b: participant.server({ names: ['b'] }),
    };

    await servers.a.start();
    await servers.b.start();

    return { adapter, control, participant, servers };
  };
  /** What a listener of `participant`'s, come now, hears of its names and its link. */
  const heardOf = (participant: ReturnType<typeof createBrokerParticipant>): string[] => {
    const heard: string[] = [];

    participant.on('debug', (event) => {
      if (event.event === 'names') {
        heard.push(`names ${String(event.name)} ${event.isHeld === true ? 'held' : 'let go'}`);
      } else if (event.event === 'link') {
        heard.push(String(event.state));
      }
    });

    return heard;
  };
  /** Its link lost, then `b` acknowledged before `a` as it links anew. */
  const relinkedOf = async ({
    adapter,
    control,
    participant,
  }: Awaited<ReturnType<typeof servedOf>>) => {
    control.isHoldingSubscribes = true;
    adapter.lose();
    await untilHolds(() => {
      return control.subscribes.length === 2;
    });
    control.subscribes[1]?.grant();
    await untilHolds(() => {
      return participant.names.has('b');
    });
  };

  // * both held, `b` acknowledged first, the listener come between the two acknowledgements
  {
    const served = await servedOf();
    const { control, participant } = served;

    try {
      await relinkedOf(served);
      expect([...participant.names], 'pulled: `b` held from its acknowledgement').toEqual(['b']);

      const heard = heardOf(participant);

      control.subscribes[0]?.grant();
      await untilHolds(() => {
        return heard.includes('up');
      });
      expect(heard, "in its broker's order, then up").toEqual([
        'names b held',
        'names a held',
        'up',
      ]);
    } finally {
      passAll(control);
      await participant.stop();
    }
  }

  // * `b` let go before its up: never told, neither held nor let go
  {
    const served = await servedOf();
    const { control, participant, servers } = served;

    try {
      await relinkedOf(served);

      const heard = heardOf(participant);
      const stopping = servers.b.stop();

      await untilHolds(() => {
        return !participant.names.has('b');
      });
      control.subscribes[0]?.grant();
      await stopping;
      await untilHolds(() => {
        return heard.includes('up');
      });
      expect(heard, 'its held names alone, then up').toEqual(['names a held', 'up']);
    } finally {
      passAll(control);
      await participant.stop();
    }
  }
});

test("reports a debug listener's throw and calls later listeners while the participant carries on", async () => {
  const broker = createMemoryBroker();
  const participant = createBrokerParticipant({ adapter: broker.adapter({ id: 'client' }) });
  const errors: string[] = [];
  const events: IParticipantDebugEvent[] = [];
  const throwing = () => {
    throw new Error('debug listener');
  };
  participant.on('error', ({ message }) => {
    errors.push(message);
  });
  expect(participant.isDebugging).toBe(false);
  participant.on('debug', throwing);
  participant.on('debug', (event) => {
    events.push(event);
  });
  expect(participant.isDebugging).toBe(true);
  await participant.start();
  expect(participant.isLinked).toBe(true);
  expect(
    events.map(({ event }) => {
      return event;
    })
  ).toEqual(['link']);
  expect(errors).toEqual(['debug listener']);
  participant.off('debug', throwing);
  await participant.stop();
  expect(
    events.map(({ state }) => {
      return state;
    })
  ).toEqual(['up', 'stopped']);
});

// debugging 13.10
test('reads no clock and builds no trace while nobody watches a parcel taken or sent', async () => {
  const pair = await pairOf();
  try {
    pair.clientParticipant.off('debug', pair.hear);
    expect(pair.clientParticipant.isDebugging).toBe(false);
    const before = { ...pair.clock.readings };
    const held = pair.events.length;
    await pair.send(
      writeParcel({ ...pair.accept, kind: ParcelKind.PONG, flags: 0, answers: 2, sequence: 3 })
    );
    await pair.client.send({ data: Uint8Array.of(1) });
    await settled();
    expect(pair.events.length).toBe(held);
    expect(pair.clock.readings).toEqual(before);
    pair.clientParticipant.on('debug', pair.hear);
    await pair.send(
      writeParcel({ ...pair.accept, kind: ParcelKind.PONG, flags: 0, answers: 2, sequence: 4 })
    );
    await pair.client.send({ data: Uint8Array.of(2) });
    await settled();
    expect(
      pair.events.slice(held).map(({ direction }) => {
        return direction;
      })
    ).toEqual(['rx', 'tx']);
  } finally {
    await pair.stop();
  }
});

test('traces malformed held parcels, copies and gaps of a kind to come, and a layout to come before their connection ends', async () => {
  for (const scenario of ['malformed', 'kind-zero', 'next-kind', 'gap-kind', 'next-layout']) {
    const pair = await pairOf();
    try {
      pair.events.length = 0;
      const fields = {
        acceptor: pair.accept.acceptor,
        opener: pair.accept.opener,
        kind: ParcelKind.PING,
        sequence: 3,
      };
      if (scenario === 'next-kind') {
        await pair.send(encodeParcel({ ...fields, kind: 0x0a, sequence: 1 }));
      }
      const payload = encodeParcel({
        ...fields,
        kind: scenario === 'next-kind' || scenario === 'gap-kind' ? 0x0a : ParcelKind.PING,
        sequence: scenario === 'gap-kind' ? 5 : 3,
        layout: scenario === 'next-layout' ? 0xb2 : 0xb1,
        flags: scenario === 'next-layout' ? 0xff : 0,
      });
      if (scenario === 'malformed') {
        payload[3] = 1;
      }
      if (scenario === 'kind-zero') {
        payload[1] = 0;
      }
      await pair.send(payload);
      const rx = pair.events.filter(({ direction }) => {
        return direction === 'rx';
      });
      expect(
        rx.map(({ verdict }) => {
          return verdict;
        })
      ).toEqual(
        scenario === 'next-kind'
          ? ['copy', 'does-not-read']
          : [
              scenario === 'gap-kind'
                ? 'loss'
                : scenario === 'next-layout'
                  ? 'taken'
                  : 'does-not-read',
            ]
      );
      expect(rx.at(-1)?.flags).toBe(scenario === 'next-layout' ? 0xff : 0);
      expect(rx.at(-1)?.connection).toBe(1);
      const close = pair.events.find(({ direction, kind }) => {
        return direction === 'tx' && kind === 'CLOSE';
      });
      expect(close?.code).toBe(scenario === 'gap-kind' ? 4000 : 1002);
      expect(
        pair.events.filter(({ event }) => {
          return event === 'report';
        })
      ).toHaveLength(1);
      expect(pair.client.isOpen()).toBe(false);
      if (scenario === 'kind-zero' || scenario === 'next-kind') {
        expect(rx.at(-1)?.kind).toBe(scenario === 'kind-zero' ? '0x00' : '0x0A');
      }
    } finally {
      await pair.stop();
    }
  }
});

test('traces held names and departures by their verdict without inventing a connection', async () => {
  const pair = await pairOf();
  try {
    pair.serverEvents.length = 0;
    const publish = async (payload: Uint8Array, place: string) => {
      await pair.clientAdapter.publish({
        payload,
        topic: ['bead', place, place === 's' ? 'interop' : 'client'],
      });
      await settled();
    };
    await publish(Uint8Array.of(0), 's');
    const open = {
      kind: ParcelKind.OPEN,
      opener: pair.accept.opener,
      acceptor: new Uint8Array(8),
      sequence: 1,
      id: 'client',
      incarnation: pair.clientParticipant.incarnation,
      bound: 1024,
    };
    const malformed = encodeParcel(open);
    malformed[3] = 1;
    await publish(malformed, 's');
    await publish(encodeParcel({ ...open, kind: 0x80, flags: 0xff }), 's');
    await publish(encodeParcel({ ...open, layout: 0xb2, flags: 0xff }), 's');
    await publish(Uint8Array.of(0), 'd');
    await publish(
      writeParcel({
        kind: ParcelKind.GONE,
        opener: new Uint8Array(8),
        acceptor: new Uint8Array(8),
        sequence: 0,
        id: 'client',
        incarnation: new Uint8Array(16).fill(1),
      }),
      'd'
    );
    const rx = pair.serverEvents.filter(({ direction }) => {
      return direction === 'rx';
    });
    expect(
      rx.map(({ verdict }) => {
        return verdict;
      })
    ).toEqual(['no-parcel', 'does-not-read', 'advisory', 'taken', 'no-parcel', 'taken']);
    expect(rx[2]?.flags).toBe(0xff);
    expect(rx[3]?.flags).toBe(0xff);
    expect(
      rx.every(({ connection }) => {
        return connection === undefined;
      })
    ).toBe(true);
    expect(
      pair.serverEvents.filter(({ event }) => {
        return event === 'report';
      })
    ).toHaveLength(2);
    expect(
      pair.serverEvents.find(({ kind }) => {
        return kind === 'REFUSE';
      })?.status
    ).toBe(426);
    expect(pair.server.gauges().counts['connections']).toBe(1);
  } finally {
    await pair.stop();
  }
});

test("keeps only each parcel kind's body fields and the prefix when no body reads", () => {
  const sample: IParcel = {
    layout: 0xb1,
    kind: ParcelKind.OPEN,
    flags: ParcelFlag.SECURE | ParcelFlag.MORE | ParcelFlag.CREDENTIAL,
    opener: Uint8Array.of(0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x10, 0x11),
    acceptor: Uint8Array.of(8, 7, 6, 5, 4, 3, 2, 1),
    sequence: 3,
    id: 'ada',
    incarnation: new Uint8Array(16).fill(1),
    bound: 1024,
    status: 503,
    carried: Uint8Array.of(1, 2),
    credential: 'trace-secret',
    answers: 2,
    code: 1000,
  };
  const cases: [number, Record<string, unknown>][] = [
    [ParcelKind.OPEN, { id: 'ada', bound: 1024, secure: true, incarnation: '01'.repeat(16) }],
    [ParcelKind.ACCEPT, { id: 'ada', bound: 1024, secure: true, incarnation: '01'.repeat(16) }],
    [ParcelKind.REFUSE, { status: 503 }],
    [ParcelKind.DATA, { carriedBytes: 2, more: true, hasCredential: true }],
    [ParcelKind.PONG, { answers: 2 }],
    [ParcelKind.CLOSE, { code: 1000 }],
    [ParcelKind.GONE, { id: 'ada', incarnation: '01'.repeat(16) }],
    [ParcelKind.PING, {}],
    [ParcelKind.RESET, {}],
    [0x00, {}],
    [0x0a, {}],
    [0x7f, {}],
    [0x80, {}],
    [0xff, {}],
  ];
  const unnamed: Readonly<Record<number, string>> = {
    [0x00]: '0x00',
    [0x0a]: '0x0A',
    [0x7f]: '0x7F',
    [0x80]: 'advisory 128',
    [0xff]: 'advisory 255',
  };
  for (const [kind, body] of cases) {
    const fields = participantParcelOf({ ...sample, kind });
    expect(fields).toEqual({
      flags: 7,
      kind:
        unnamed[kind] ??
        Object.keys(ParcelKind).find((key) => {
          return ParcelKind[key as keyof typeof ParcelKind] === kind;
        }),
      layout: 0xb1,
      opener: '0a0b0c0d0e0f1011',
      sequence: 3,
      ...body,
    });
  }
  const { layout, opener, sequence } = sample;
  expect(
    participantParcelOf({
      layout,
      opener,
      sequence,
      acceptor: sample.acceptor,
      kind: ParcelKind.OPEN,
    })
  ).toMatchObject({ id: undefined, incarnation: undefined, secure: undefined });
  expect(
    participantParcelOf({
      layout,
      opener,
      sequence,
      acceptor: sample.acceptor,
      kind: ParcelKind.DATA,
    })
  ).toMatchObject({ carriedBytes: undefined, hasCredential: undefined, more: undefined });
  expect(
    participantParcelOf({
      layout,
      opener,
      sequence,
      acceptor: sample.acceptor,
      kind: ParcelKind.GONE,
    })
  ).toMatchObject({ id: undefined, incarnation: undefined });
});

// debugging 13.4
test('traces a REFUSE its connect awaited as taken, and an ACCEPT no connect awaits as no pair held, the RESET it draws with its parcel', async () => {
  const pair = await pairOf();
  const peer = pair.broker.adapter({ id: 'peer' });

  try {
    const { accept, events } = pair;

    // * a peer that holds a name and refuses each OPEN to it
    peer.on('message', ({ payload, settle }) => {
      const read = readParcel(payload);

      settle();

      if ('parcel' in read && read.parcel.kind === ParcelKind.OPEN) {
        const refusal = writeParcel({
          acceptor: new Uint8Array(8),
          kind: ParcelKind.REFUSE,
          opener: read.parcel.opener,
          sequence: 1,
          status: 503,
        });

        void peer.publish({ payload: refusal, topic: ['bead', 'i', 'client'] });
      }
    });
    await peer.start();
    await peer.subscribe(['bead', 's', 'refusing']);
    events.length = 0;
    await expect(pair.clientParticipant.client().connect({ server: 'refusing' })).rejects.toThrow();
    await pair.send(writeParcel({ ...accept, opener: Uint8Array.of(0xa1, 0, 0, 0, 0, 0, 0, 9) }));
    expect(
      events
        .filter(({ direction }) => {
          return direction === 'rx';
        })
        .map(({ kind, verdict }) => {
          return [kind, verdict];
        })
    ).toEqual([
      ['REFUSE', 'taken'],
      ['ACCEPT', 'pair-not-held'],
    ]);
    expect(
      events.filter(({ direction, kind }) => {
        return direction === 'tx' && kind === 'RESET';
      })
    ).toHaveLength(1);
  } finally {
    await peer.stop();
    await pair.stop();
  }
});

// debugging 2.1
test('publishes the same parcels whether it is traced or nobody listens', async () => {
  const plain = await publishedOf(false);
  const traced = await publishedOf(true);
  const kindsOf = (published: IPublished[]) => {
    return published.map(({ bytes }) => {
      return bytes[1];
    });
  };

  expect(
    traced.events
      .filter(({ direction }) => {
        return direction === 'tx';
      })
      .map(({ kind }) => {
        return kind;
      }),
    'each parcel traced as it went'
  ).toEqual(['OPEN', 'ACCEPT', 'PING', 'PONG', 'DATA', 'CLOSE']);
  expect(kindsOf(plain.clientPublished), "the client's OPEN, PING, DATA and CLOSE").toEqual([
    ParcelKind.OPEN,
    ParcelKind.PING,
    ParcelKind.DATA,
    ParcelKind.CLOSE,
  ]);
  expect(kindsOf(plain.serverPublished), "the server's ACCEPT and PONG").toEqual([
    ParcelKind.ACCEPT,
    ParcelKind.PONG,
  ]);
  expect(traced.clientPublished.map(drawnZeroedOf)).toEqual(
    plain.clientPublished.map(drawnZeroedOf)
  );
  expect(traced.serverPublished.map(drawnZeroedOf)).toEqual(
    plain.serverPublished.map(drawnZeroedOf)
  );
});
