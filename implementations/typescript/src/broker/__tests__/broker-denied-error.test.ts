/** What a participant does with a name its broker refused by its own word (spec 15.21). */

import { expect, test } from '@playwright/test';

import type { BrokerPublished, BrokerTopic, IBrokerAdapter } from '../../transport/types';
import { BROKER_PUBLISHED } from '../../transport/constants';
import { noop } from '../../runtime/noop';
import { createMemoryBroker } from '../memory-broker';
import { createBrokerParticipant } from '../broker-participant';
import { createTestClock } from '../../transport/__tests__/fixtures';
import { GenericError } from '../../transport/errors';
import type { IClock } from '../../runtime/clock';
import { ParcelKind, readParcel, writeParcel } from '../parcel';
import { BrokerDeniedError } from '../broker-denied-error';

// constants

const REFUSED = 'its broker refused the subscription to bead/s/admin: 0x87';
const NOT_SERVED = `the name admin is not served: ${REFUSED}`;

/** Longer than a loss takes to be heard, so that what follows it is judged before the next link. */
const RECONNECTION_DELAY = 500;

// helpers

/** Waits, a few milliseconds at a time, until `condition` holds; past ten seconds, fails naming `what`. */
const until = async (condition: () => boolean, what: string): Promise<void> => {
  const deadline = performance.now() + 10_000;

  while (!condition() && performance.now() < deadline) {
    await new Promise((resolve) => {
      setTimeout(resolve, 2);
    });
  }

  expect(condition(), what).toBe(true);
};

/** Parcels' kinds, as a peer tells them. */
const kindsOf = (kinds: readonly number[]): string[] => {
  return kinds.map(String);
};

/**
 * A server's participant over the in-memory broker, each subscription of a name held until the test
 * grants or refuses it, whatever its link became, and each parcel of the kind `refusing` refused.
 */
const scriptedOf = (given: { clock?: IClock } = {}) => {
  const broker = createMemoryBroker();
  const inner = broker.adapter({ id: 'server' });
  const asked: { grant: () => void; name: string; refuse: (reason: Error) => void }[] = [];
  const script: { refusing: number | undefined } = { refusing: undefined };
  const adapter = Object.assign(Object.create(inner) as IBrokerAdapter, {
    publish: (publication: Parameters<IBrokerAdapter['publish']>[0]) => {
      return script.refusing !== undefined && publication.payload[1] === script.refusing
        ? Promise.reject(new GenericError('its broker took none'))
        : inner.publish(publication);
    },
    subscribe: (topic: BrokerTopic, options?: Parameters<IBrokerAdapter['subscribe']>[1]) => {
      if (topic[1] !== 's') {
        return inner.subscribe(topic, options);
      }

      const { promise, reject, resolve } = Promise.withResolvers<void>();

      asked.push({
        grant: () => {
          inner.subscribe(topic, options).then(resolve, reject);
        },
        name: String(topic[2]),
        refuse: reject,
      });

      // * its broker's word through asynchronous calls of its own, as an application's adapter
      // carries it (spec 15.24)
      const read = async (): Promise<void> => {
        await promise;
      };
      const carried = async (): Promise<void> => {
        await read();
      };

      return (async (): Promise<void> => {
        await carried();
      })();
    },
  });
  const participant = createBrokerParticipant({
    adapter,
    ...given,
    heartbeat: Infinity,
    reconnect: { delay: RECONNECTION_DELAY },
  });
  const told: string[] = [];

  participant.on('debug', (event) => {
    if (event.event === 'link') {
      told.push(`link ${String(event.state)}`);
    } else if (event.event === 'report') {
      told.push(`report ${String(event.report)}`);
    }
  });

  return {
    /** Grants or refuses each of `names`, once those alone are asked. */
    answers: async (names: readonly string[], refusal?: Error): Promise<void> => {
      await until(
        () => {
          return asked.length >= names.length;
        },
        `${names.join(' and ')} asked`
      );

      const answered = asked.splice(0);

      expect(
        answered.map(({ name }) => {
          return name;
        }),
        'asked'
      ).toEqual(names);

      for (const { grant, name, refuse } of answered) {
        if (name === 'admin' && refusal !== undefined) {
          refuse(refusal);
        } else {
          grant();
        }
      }
    },
    asked,
    broker,
    inner,
    participant,
    script,
    told,
  };
};

/** A peer that holds a connection its server's participant, stopped since, could not close. */
const uncloseOf = async (scripted: ReturnType<typeof scriptedOf>) => {
  const { broker, participant, script } = scripted;
  const server = participant.server({ names: ['interop'] });
  const peer = broker.adapter({ id: 'peer' });
  const heard: string[] = [];
  const starting = server.start();

  await scripted.answers(['interop']);
  await starting;
  peer.on('message', ({ payload, settle }) => {
    const read = readParcel(payload);

    if ('parcel' in read) {
      heard.push(String(read.parcel.kind));
    }
    settle();
  });
  await peer.start();
  await peer.subscribe(['bead', 'i', 'peer']);
  await peer.publish({
    payload: writeParcel({
      acceptor: new Uint8Array(8),
      bound: 65_536,
      id: 'peer',
      incarnation: new Uint8Array(16),
      kind: ParcelKind.OPEN,
      opener: Uint8Array.of(0xb0, 0, 0, 0, 0, 0, 0, 1),
      sequence: 1,
    }),
    topic: ['bead', 's', 'interop'],
  });
  await until(() => {
    return heard.length === 1;
  }, 'its ACCEPT');
  script.refusing = ParcelKind.CLOSE;
  await participant.stop();
  script.refusing = undefined;

  return { heard, peer, server };
};

/**
 * A participant started over the in-memory broker on a test clock, its reconnection as `reconnect`
 * says, each wait it was told kept. Its broker takes no link while `isAway`, nor the next `refusals`;
 * it ends the next `cuts` links before their `up`, and each at its inbox while `isInboxRefused`.
 */
const flappingOf = async (
  reconnect: Pick<
    NonNullable<Parameters<typeof createBrokerParticipant>[0]['reconnect']>,
    'delay' | 'maximumAttempts'
  >
) => {
  const clock = createTestClock();
  const inner = createMemoryBroker().adapter({ id: 'server' });
  const script = { cuts: 0, isAway: false, isInboxRefused: false, refusals: 0 };
  const adapter = Object.assign(Object.create(inner) as typeof inner, {
    start: (options?: Parameters<IBrokerAdapter['start']>[0]) => {
      if (script.isAway || script.refusals > 0) {
        script.refusals -= 1;

        return Promise.reject(new GenericError('its broker is away'));
      }

      return inner.start(options);
    },
    subscribe: async (topic: BrokerTopic, options?: Parameters<IBrokerAdapter['subscribe']>[1]) => {
      if (!script.isInboxRefused && script.cuts <= 0) {
        await inner.subscribe(topic, options);

        return;
      }

      const { promise, resolve } = Promise.withResolvers<void>();

      inner.on('down', () => {
        resolve();
      });
      inner.lose();

      if (script.isInboxRefused) {
        throw new BrokerDeniedError(REFUSED);
      }

      script.cuts -= 1;
      await promise;

      throw new GenericError('its link was lost');
    },
  });
  const waits: [delay: number, attempt: number][] = [];
  const participant = createBrokerParticipant({
    adapter,
    clock,
    heartbeat: Infinity,
    reconnect: {
      ...reconnect,
      tap: (delay, attempt) => {
        waits.push([delay, attempt]);
      },
    },
  });
  const reported = reportedOf(participant);
  let ups = 0;
  let seen = 1;

  participant.on('debug', (event) => {
    ups += event.event === 'link' && event.state === 'up' ? 1 : 0;
  });
  await participant.start();

  return {
    adapter: inner,
    clock,
    /** Settles once another link than those it told already is up. */
    linked: async (what: string): Promise<void> => {
      await until(() => {
        return ups > seen;
      }, what);
      seen = ups;
    },
    participant,
    reported,
    script,
    waits,
  };
};

/**
 * A participant linked over the in-memory broker, whose publication of a parcel of the kind `kind`
 * settles as the test says, some turns behind its word, as an adapter's own promises carry it.
 */
const answeringOf = async (kind: number) => {
  const broker = createMemoryBroker();
  const inner = broker.adapter({ id: 'ada' });
  const asked: PromiseWithResolvers<BrokerPublished>[] = [];
  const adapter = Object.assign(Object.create(inner) as IBrokerAdapter, {
    publish: async (publication: Parameters<IBrokerAdapter['publish']>[0]) => {
      if (publication.payload[1] !== kind) {
        return inner.publish(publication);
      }

      const word = Promise.withResolvers<BrokerPublished>();

      asked.push(word);

      return word.promise.finally(noop);
    },
  });
  const participant = createBrokerParticipant({
    adapter,
    heartbeat: Infinity,
    reconnect: { delay: RECONNECTION_DELAY },
  });

  await participant.start();

  return { asked, broker, inner, participant };
};

/** Settles once `peer` heard what was published to it before this call: its own last, told in order. */
const heardLast = async (peer: ReturnType<ReturnType<typeof createMemoryBroker>['adapter']>) => {
  const { promise, resolve } = Promise.withResolvers<void>();
  const topic = ['bead', 'i', 'peer'] as const;
  const listener = ({ payload }: { payload: Uint8Array }): void => {
    if (payload.length === 1) {
      resolve();
    }
  };

  peer.on('message', listener);
  await peer.publish({ payload: Uint8Array.of(0), topic });
  await promise;
};

/** Ends `adapter`'s link, and settles once its participant, which listens first, heard it. */
const lostOf = async (
  adapter: ReturnType<ReturnType<typeof createMemoryBroker>['adapter']>
): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();

  adapter.on('down', () => {
    resolve();
  });
  adapter.lose();
  await promise;
};

/** What `pending` failed with, none where it settled. */
const settledOf = (pending: Promise<unknown>): Promise<Error | undefined> => {
  return pending.then(
    () => {
      return undefined;
    },
    (reason: unknown) => {
      return reason as Error;
    }
  );
};

/** What `server` reports, in its words. */
const reportedOf = (server: {
  on(event: 'error', listener: (error: Error) => void): unknown;
}): string[] => {
  const reported: string[] = [];

  server.on('error', ({ message }) => {
    reported.push(message);
  });

  return reported;
};

// definition

test.describe('a name its broker refused', () => {
  test.setTimeout(60_000);

  test('asks after its link tells up the names of each start that links its participant, whichever server was built first, a refusal failing its own start alone (spec 15.21)', async () => {
    for (const isRefusedFirst of [false, true]) {
      const scripted = scriptedOf();
      const { asked, participant, told } = scripted;
      const built = (isRefusedFirst ? ['admin', 'interop'] : ['interop', 'admin']).map((name) => {
        return participant.server({ names: [name] });
      });
      const [permitted, refused] = isRefusedFirst ? built.toReversed() : built;
      const started = permitted?.start();
      const failing = refused?.start();

      await until(() => {
        return asked.length === 2;
      }, 'each name asked');
      expect([participant.isLinked, told], 'once up is told').toEqual([true, ['link up']]);

      for (const { grant, name, refuse } of asked.splice(0)) {
        if (name === 'admin') {
          refuse(new BrokerDeniedError(REFUSED));
        } else {
          grant();
        }
      }
      await expect(failing, 'its own start fails').rejects.toThrow(REFUSED);
      await started;

      const next = participant.server({ names: ['echo'] }).start();

      await scripted.answers(['echo']);
      await next;
      expect(
        [participant.isLinked, [...participant.names].toSorted(), told],
        'its link kept, the others served'
      ).toEqual([true, ['echo', 'interop'], ['link up']]);
      await participant.stop();
    }
  });

  test('settles a start that links its participant through a loss heard as its names are asked, asks them before its next up, and reports one refused there (spec 15.21)', async () => {
    const scripted = scriptedOf();
    const { asked, inner, participant, told } = scripted;
    const server = participant.server({ names: ['interop', 'admin'] });
    const reported = reportedOf(server);
    const starting = server.start();

    await until(() => {
      return asked.length === 2;
    }, 'each name asked');
    asked.length = 0;
    inner.lose();
    await starting;
    await scripted.answers(['interop', 'admin'], new BrokerDeniedError(REFUSED));
    await until(() => {
      return participant.isLinked;
    }, 'linked anew');
    expect({ names: [...participant.names], reported, told }).toEqual({
      names: ['interop'],
      reported: [NOT_SERVED],
      told: ['link up', 'link down', `report ${NOT_SERVED}`, 'link up'],
    });
    await participant.stop();
  });

  test('fails a start whose name its broker refused before its link was lost, told in one turn or apart, and asks that name at no later link (spec 15.21)', async () => {
    for (const isApart of [false, true]) {
      for (const isRefusedFirst of [false, true]) {
        const what = `${isApart ? 'apart' : 'in one turn'}, ${isRefusedFirst ? 'asked first' : 'asked second'}`;
        const scripted = scriptedOf();
        const { asked, inner, participant } = scripted;
        const permitted = participant.server({ names: ['interop'] });
        const refused = participant.server({ names: ['admin'] });
        const reported = [participant, permitted, refused].map(reportedOf);
        const starts = isRefusedFirst
          ? [refused.start(), permitted.start()].toReversed()
          : [permitted.start(), refused.start()];

        await until(() => {
          return asked.length === 2;
        }, `${what}: each name asked`);

        const admin = asked.splice(0).find(({ name }) => {
          return name === 'admin';
        });

        admin?.refuse(new BrokerDeniedError(REFUSED));

        if (isApart) {
          await expect(starts[1], what).rejects.toThrow(REFUSED);
        }

        inner.lose();
        await expect(starts[1], what).rejects.toThrow(
          expect.objectContaining({ message: REFUSED, name: 'BrokerDeniedError' })
        );
        await starts[0];
        await scripted.answers(['interop']);
        await until(() => {
          return participant.isLinked;
        }, `${what}: linked anew`);
        expect([[...participant.names], reported], what).toEqual([['interop'], [[], [], []]]);
        await participant.stop();
      }
    }
  });

  test('settles a start whose link was lost before its broker refused its name, that late refusal telling nothing (spec 15.21)', async () => {
    const scripted = scriptedOf();
    const { asked, inner, participant } = scripted;
    const server = participant.server({ names: ['admin'] });
    const reported = [participant, server].map(reportedOf);
    const starting = server.start();

    await until(() => {
      return asked.length === 1;
    }, 'its name asked');

    const [late] = asked.splice(0);

    inner.lose();
    await starting;
    late?.refuse(new BrokerDeniedError(REFUSED));
    await scripted.answers(['admin']);
    await until(() => {
      return participant.isLinked;
    }, 'linked anew');
    expect([[...participant.names], reported]).toEqual([['admin'], [[], []]]);
    await participant.stop();
  });

  test("fails a connect by its broker's word on its OPEN, given before its link was lost or right behind it, and by that loss where none came (spec 15.21, 15.24)", async () => {
    const words = [
      {
        failure: 'its broker refused an OPEN: its broker refused a publication: 0x87',
        say: ({ reject }: PromiseWithResolvers<BrokerPublished>) => {
          reject(new BrokerDeniedError('its broker refused a publication: 0x87'));
        },
      },
      {
        failure: 'no participant serves the name: no-subscriber',
        say: ({ resolve }: PromiseWithResolvers<BrokerPublished>) => {
          resolve(BROKER_PUBLISHED.NO_SUBSCRIBER);
        },
      },
      {
        failure: 'the link of ada went down as it connected',
        say: ({ resolve }: PromiseWithResolvers<BrokerPublished>) => {
          resolve(BROKER_PUBLISHED.TAKEN);
        },
      },
      {
        // * what a loss fails is told behind it alone (spec 15.24)
        behind: [true],
        failure: 'the link of ada went down as it connected',
        say: ({ reject }: PromiseWithResolvers<BrokerPublished>) => {
          reject(new GenericError('its link was lost'));
        },
      },
    ];

    for (const { behind = [false, true], failure, say } of words) {
      for (const isBehind of behind) {
        const { asked, inner, participant } = await answeringOf(ParcelKind.OPEN);
        const connecting = settledOf(participant.client().connect({ server: 'interop' }));

        await until(() => {
          return asked.length === 1;
        }, 'its OPEN');

        if (isBehind) {
          await lostOf(inner);
        }

        const [word] = asked;

        if (word !== undefined) {
          say(word);
        }

        if (!isBehind) {
          inner.lose();
        }

        expect((await connecting)?.message, isBehind ? 'behind' : 'before').toBe(failure);
        await participant.stop();
      }
    }
  });

  test("fails by its participant's stop or its timeout a connect whose link was lost before its OPEN's word and whose word never comes (spec 15.21)", async () => {
    for (const isStopped of [true, false]) {
      const { asked, inner, participant } = await answeringOf(ParcelKind.OPEN);
      const connecting = settledOf(
        participant.client().connect({ server: 'interop', timeout: isStopped ? 10_000 : 500 })
      );

      await until(() => {
        return asked.length === 1;
      }, 'its OPEN');
      await lostOf(inner);

      if (isStopped) {
        await participant.stop();
      }

      expect((await connecting)?.message).toBe(
        isStopped ? 'the participant ada stopped as it connected' : 'timed out after 500ms'
      );
      await participant.stop();
    }
  });

  test('reports once the names its broker refused by one cause its adapter gives them (spec 15.21)', async () => {
    const scripted = scriptedOf();
    const { asked, inner, participant } = scripted;
    const server = participant.server({ names: ['interop', 'admin', 'audit'] });
    const reported = reportedOf(server);
    const starting = server.start();

    await scripted.answers(['interop', 'admin', 'audit']);
    await starting;
    inner.lose();
    await until(() => {
      return asked.length === 3;
    }, 'each name asked again');

    const cause = new GenericError('0x87 ended its link');

    for (const { grant, name, refuse } of asked.splice(0)) {
      if (name === 'interop') {
        grant();
      } else {
        refuse(new BrokerDeniedError(REFUSED, { cause }));
      }
    }

    await until(() => {
      return participant.isLinked;
    }, 'linked anew');
    expect([[...participant.names], reported]).toEqual([['interop'], [NOT_SERVED]]);
    await participant.stop();

    // * a code each refusal carries for its cause is none of theirs in common: each is reported
    const coded = scriptedOf();
    const served = coded.participant.server({ names: ['admin', 'audit'] });
    const told = reportedOf(served);
    const beginning = served.start();

    await coded.answers(['admin', 'audit']);
    await beginning;
    coded.inner.lose();
    await until(() => {
      return coded.asked.length === 2;
    }, 'each name asked again');

    for (const { refuse } of coded.asked.splice(0)) {
      refuse(new BrokerDeniedError(REFUSED, { cause: 0x87 }));
    }

    await until(() => {
      return coded.participant.isLinked;
    }, 'linked anew');
    expect(told).toEqual([NOT_SERVED, `the name audit is not served: ${REFUSED}`]);
    await coded.participant.stop();
  });

  test('reports a parcel its broker refused before its link was lost, told in one turn (spec 15.21)', async () => {
    const { asked, broker, inner, participant } = await answeringOf(ParcelKind.RESET);
    const reported = reportedOf(participant);
    const peer = broker.adapter({ id: 'peer' });

    await peer.start();
    await peer.publish({
      payload: writeParcel({
        acceptor: Uint8Array.of(0xa0, 0, 0, 0, 0, 0, 0, 1),
        bound: 65_536,
        id: 'peer',
        incarnation: new Uint8Array(16),
        kind: ParcelKind.ACCEPT,
        opener: Uint8Array.of(0xb0, 0, 0, 0, 0, 0, 0, 1),
        sequence: 1,
      }),
      topic: ['bead', 'i', 'ada'],
    });
    await until(() => {
      return asked.length === 1;
    }, 'its RESET');
    asked[0]?.reject(new BrokerDeniedError('its broker refused a publication: 0x87'));
    inner.lose();
    await until(() => {
      return reported.length === 1;
    }, 'its report');
    expect(reported).toEqual([
      'its broker refused a RESET: its broker refused a publication: 0x87',
    ]);
    await participant.stop();
  });

  test("reports no parcel its broker refuses once its participant's stop settled, started again or not (spec 15.21)", async () => {
    for (const isStartedAgain of [false, true]) {
      const { asked, broker, participant } = await answeringOf(ParcelKind.RESET);
      const reported = reportedOf(participant);
      const peer = broker.adapter({ id: 'peer' });
      // an ACCEPT of no connection it holds, which it answers by a RESET its adapter holds
      const accepted = async (held: number): Promise<void> => {
        await peer.publish({
          payload: writeParcel({
            acceptor: Uint8Array.of(0xa0, 0, 0, 0, 0, 0, 0, 1),
            bound: 65_536,
            id: 'peer',
            incarnation: new Uint8Array(16),
            kind: ParcelKind.ACCEPT,
            opener: Uint8Array.of(0xb0, 0, 0, 0, 0, 0, 0, 1),
            sequence: 1,
          }),
          topic: ['bead', 'i', 'ada'],
        });
        await until(() => {
          return asked.length === held;
        }, 'its RESET');
      };

      await peer.start();
      await accepted(1);
      await participant.stop();

      if (isStartedAgain) {
        await participant.start();
      }

      asked[0]?.reject(new BrokerDeniedError('its broker refused a publication: 0x87'));

      if (!isStartedAgain) {
        await participant.start();
      }

      // * one it refuses on the link that runs is reported behind it, and that one alone
      await accepted(2);
      asked[1]?.reject(new BrokerDeniedError('its broker refused a publication: 0x97'));
      await until(() => {
        return reported.length > 0;
      }, 'its refusal');
      expect(reported).toEqual([
        'its broker refused a RESET: its broker refused a publication: 0x97',
      ]);
      await participant.stop();
    }
  });

  test('asks again at its next link a name its broker refused a started server, though that refusal ended its link, and serves it once granted (spec 15.21)', async () => {
    const clock = createTestClock();
    const scripted = scriptedOf({ clock });
    const { inner, participant, told } = scripted;
    const server = participant.server({ names: ['interop', 'admin'] });
    const reported = reportedOf(server);
    const starting = server.start();

    await scripted.answers(['interop', 'admin']);
    await starting;
    inner.lose();
    await scripted.answers(['interop', 'admin'], new BrokerDeniedError(REFUSED));
    await until(() => {
      return participant.isLinked;
    }, 'linked without it');
    inner.lose();
    await until(() => {
      return clock.armed.length > 0;
    }, 'its reconnection waiting');
    await clock.tickAsync(1_000);
    await scripted.answers(['interop', 'admin']);
    await until(() => {
      return participant.isLinked;
    }, 'linked with it');
    expect([[...participant.names].toSorted(), reported]).toEqual([
      ['admin', 'interop'],
      [NOT_SERVED],
    ]);
    expect(told, 'each link').toEqual([
      'link up',
      'link down',
      `report ${NOT_SERVED}`,
      'link up',
      'link down',
      'link up',
    ]);
    await participant.stop();
  });

  test('waits before it links again after a link its reconnection brought was lost within a second of its up, a second or its fixed delay where longer, and begins its attempts and their delays anew (spec 15.21)', async () => {
    for (const { delay, due } of [
      { delay: 0, due: 1_000 },
      { delay: 5_000, due: 5_000 },
      {
        delay: () => {
          return 0;
        },
        due: 1_000,
      },
    ]) {
      const { adapter, clock, linked, participant, reported, waits } = await flappingOf({
        delay,
        maximumAttempts: 1,
      });

      adapter.lose();
      await linked('at once after its first link');

      // * more often than its attempts
      for (let count = 1; count <= 3; count += 1) {
        await clock.tickAsync(999);
        adapter.lose();
        await until(() => {
          return waits.length === count;
        }, 'its wait');
        await clock.tickAsync(due - 1);
        expect(participant.isLinked, 'within its wait').toBe(false);
        await clock.tickAsync(1);
        await linked('after its wait');
      }
      expect({ reported, waits }).toEqual({
        reported: [],
        waits: [
          [due, 0],
          [due, 0],
          [due, 0],
        ],
      });
      await participant.stop();
    }

    // * its function not asked, then heard from its first attempt, with no delay before it
    const { adapter, clock, linked, participant, reported, script, waits } = await flappingOf({
      delay: (previous) => {
        return previous === undefined ? 1_000 : previous * 2;
      },
      maximumAttempts: 3,
    });

    script.refusals = 2;
    adapter.lose();

    for (const wait of [1_000, 2_000]) {
      await until(() => {
        return waits.at(-1)?.[0] === wait;
      }, 'its wait after a failed attempt');
      await clock.tickAsync(wait);
    }
    await linked('by its last attempt');
    script.isAway = true;
    adapter.lose();

    for (const [index, wait] of [1_000, 1_000, 2_000].entries()) {
      await until(() => {
        return waits.length === index + 3;
      }, 'its wait behind a link lost at once, then after each failed attempt');
      await clock.tickAsync(wait);
    }
    await until(() => {
      return reported.length === 1;
    }, 'its attempts ran out');
    expect({ reported, waits }).toEqual({
      reported: ['the link of server went down, and 3 attempts did not bring it back'],
      waits: [
        [1_000, 1],
        [2_000, 2],
        [1_000, 0],
        [1_000, 1],
        [2_000, 2],
      ],
    });
    await participant.stop();
  });

  test('links again at once after a link that lasted a second, however long the delay waited before it (spec 15.21)', async () => {
    const { adapter, clock, linked, participant, script, waits } = await flappingOf({
      delay: 600_000,
    });

    script.refusals = 1;
    adapter.lose();
    await until(() => {
      return waits.length === 1;
    }, 'its wait after a failed attempt');
    await clock.tickAsync(600_000);
    await linked('by its second attempt');

    for (const lasted of [1_000, 540_000]) {
      await clock.tickAsync(lasted);
      adapter.lose();
      await linked('at once');
    }
    expect(waits, 'no other wait').toEqual([[600_000, 1]]);
    await participant.stop();
  });

  test('asks its delay function for no attempt that brought a link, lost at once or a day later, whatever its maximumAttempts (spec 15.21)', async () => {
    // * a table of the waits its attempts can ask for, three where nothing bounds them
    for (const maximumAttempts of [1, 4, undefined]) {
      const longest = maximumAttempts === undefined ? 3 : maximumAttempts - 1;
      const asked: number[] = [];
      const { adapter, clock, linked, participant, reported, script, waits } = await flappingOf({
        delay: (_previous, attempt) => {
          asked.push(attempt);

          return attempt <= longest ? 500 : Number.NaN;
        },
        maximumAttempts,
      });
      for (const { due, lasted } of [
        { due: [], lasted: 0 },
        { due: [1_000], lasted: 300 },
        { due: [], lasted: 86_400_000 },
      ]) {
        const from = waits.length;

        await clock.tickAsync(lasted);
        script.refusals = longest;
        adapter.lose();

        for (const [index, wait] of [
          ...due,
          ...Array.from({ length: longest }, () => {
            return 500;
          }),
        ].entries()) {
          await until(
            () => {
              return waits.length === from + index + 1;
            },
            `its wait ${String(index)}`
          );
          await clock.tickAsync(wait);
        }
        await linked('by its last attempt');
      }
      expect({ asked, reported }, String(maximumAttempts)).toEqual({
        asked: [0, 1, 2].flatMap(() => {
          return Array.from({ length: longest }, (_, index) => {
            return index + 1;
          });
        }),
        reported: [],
      });
      await participant.stop();
    }
  });

  test('counts no attempt whose link was lost before its up, waiting as behind one lost at once, and counts one whose inbox its broker refused (spec 15.21)', async () => {
    const { adapter, clock, linked, participant, reported, script, waits } = await flappingOf({
      delay: 0,
      maximumAttempts: 2,
    });

    script.cuts = 3;
    adapter.lose();

    for (let count = 1; count <= 3; count += 1) {
      await until(() => {
        return waits.length === count;
      }, 'its wait behind a link lost before its up');
      await clock.tickAsync(999);
      expect(participant.isLinked, 'within its wait').toBe(false);
      await clock.tickAsync(1);
    }
    await linked('once its broker keeps it');
    await clock.tickAsync(1_000);
    script.isInboxRefused = true;
    adapter.lose();
    await until(() => {
      return reported.length === 1;
    }, 'its attempts ran out');
    expect({ reported, waits }).toEqual({
      reported: ['the link of server went down, and 2 attempts did not bring it back'],
      waits: [
        [1_000, 0],
        [1_000, 0],
        [1_000, 0],
        [0, 1],
      ],
    });
    await participant.stop();
  });

  test('serves at its next link the name of a start under way as its broker refused another server its name and ended the link (spec 15.21)', async () => {
    const scripted = scriptedOf();
    const { asked, inner, participant } = scripted;
    const permitted = participant.server({ names: ['interop'] });
    const refused = participant.server({ names: ['admin'] });
    const started = permitted.start();
    const failing = refused.start();

    await until(() => {
      return asked.length === 2;
    }, 'each name asked');

    const [, admin] = asked.splice(0);

    admin?.refuse(new BrokerDeniedError(REFUSED));
    await expect(failing, 'its own start alone fails').rejects.toThrow(REFUSED);
    inner.lose();
    await started;
    await scripted.answers(['interop']);
    await until(() => {
      return participant.names.has('interop') && participant.isLinked;
    }, 'served at its next link');
    expect([asked.length, participant.isLinked], 'its link kept').toEqual([0, true]);
    await participant.stop();
  });

  test('reports by its server alone, and traces, a name refused as its group returns under maximumConnections (spec 15.21)', async () => {
    const scripted = scriptedOf();
    const { broker, participant, told } = scripted;
    const server = participant.server({
      isInGroup: true,
      maximumConnections: 1,
      names: ['interop', 'admin'],
    });
    const reported = [participant, server].map(reportedOf);
    const clients = createBrokerParticipant({ adapter: broker.adapter({ id: 'client' }) });
    const starting = server.start();

    await scripted.answers(['interop', 'admin']);
    await starting;

    const client = clients.client();

    await client.connect({ server: 'interop' });
    await until(() => {
      return participant.names.size === 0;
    }, 'its names let go as it is full');

    const from = told.length;

    await client.disconnect();
    await scripted.answers(['interop', 'admin'], new BrokerDeniedError(REFUSED));
    await until(() => {
      return participant.names.size === 1 && reported[1]?.length === 1;
    }, 'its refusal reported');
    expect(reported, 'by its server alone').toEqual([[], [NOT_SERVED]]);
    expect(told.slice(from), 'traced').toEqual([`report ${NOT_SERVED}`]);
    await participant.stop();
    await clients.stop();
  });

  test('resets each peer its last stop could not close once the name it had opened to is held, its server started again or built again (spec 15.21)', async () => {
    for (const isBuiltAgain of [false, true]) {
      const what = isBuiltAgain ? 'built again' : 'started again';
      const scripted = scriptedOf();
      const { asked, participant } = scripted;
      const { heard, peer, server } = await uncloseOf(scripted);

      await (isBuiltAgain ? server[Symbol.asyncDispose]() : server.stop());

      const next = (isBuiltAgain ? participant.server({ names: ['interop'] }) : server).start();

      await until(() => {
        return participant.isLinked && asked.length === 1;
      }, `${what}: linked, its name asked`);
      await heardLast(peer);
      expect(heard, `${what}: no RESET before its name is held`).toEqual(
        kindsOf([ParcelKind.ACCEPT])
      );
      await scripted.answers(['interop']);
      await next;
      await until(() => {
        return heard.length === 2;
      }, `${what}: its RESET`);
      expect(heard, what).toEqual(kindsOf([ParcelKind.ACCEPT, ParcelKind.RESET]));
      await participant.stop();
      await peer.stop();
    }
  });

  test('keeps for its next link each RESET its broker did not take as it stopped again, sent once there (spec 15.21)', async () => {
    const scripted = scriptedOf();
    const { asked, participant, script } = scripted;
    const { heard, peer, server } = await uncloseOf(scripted);

    await server.stop();

    const next = server.start();

    await until(() => {
      return participant.isLinked && asked.length === 1;
    }, 'linked, its name asked');
    asked.length = 0;
    script.refusing = ParcelKind.RESET;
    await participant.stop();
    script.refusing = undefined;
    await next;
    await heardLast(peer);
    expect(heard, 'none taken at that stop').toEqual(kindsOf([ParcelKind.ACCEPT]));
    await server.stop();

    for (const what of ['its next link', 'the link after']) {
      await participant.start();
      await heardLast(peer);
      expect(heard, what).toEqual(kindsOf([ParcelKind.ACCEPT, ParcelKind.RESET]));
      await participant.stop();
    }
    await peer.stop();
  });

  test('resets each peer its last stop could not close as its link tells up, whatever another server that starts awaits (spec 15.21)', async () => {
    const scripted = scriptedOf();
    const { asked, participant } = scripted;
    const { heard, peer } = await uncloseOf(scripted);
    const other = participant.server({ names: ['slow'] }).start();

    await scripted.answers(['interop']);
    await until(() => {
      return asked.length === 1 && heard.length === 2;
    }, 'its RESET, the other name unanswered');
    expect(heard).toEqual(kindsOf([ParcelKind.ACCEPT, ParcelKind.RESET]));
    await scripted.answers(['slow']);
    await other;
    await participant.stop();
    await peer.stop();
  });

  test('resets each peer its last stop could not close before its link ends, stopped or disposed as their server starts (spec 15.21)', async () => {
    for (const isDisposed of [false, true]) {
      const what = isDisposed ? 'disposed' : 'stopped';
      const scripted = scriptedOf();
      const { asked, participant } = scripted;
      const { heard, peer, server } = await uncloseOf(scripted);

      await server.stop();

      const next = server.start();

      await until(() => {
        return participant.isLinked && asked.length === 1;
      }, `${what}: linked, its name asked`);
      await (isDisposed ? participant[Symbol.asyncDispose]() : participant.stop());
      await next;
      await until(() => {
        return heard.length === 2;
      }, `${what}: its RESET`);
      expect(heard, what).toEqual(kindsOf([ParcelKind.ACCEPT, ParcelKind.RESET]));
      await peer.stop();
    }
  });
});
