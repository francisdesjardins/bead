// dependencies

import { expect, test } from '@playwright/test';
import { GenericError, ProgrammerError } from '../../transport/errors';
import {
  BROKER_DELIVERIES,
  BROKER_PUBLISHED,
  createMemoryBroker,
  type IMemoryBrokerAdapter,
  MEMORY_BROKER_FAULTS,
  TRANSPORT_BROKER,
} from '../memory-broker';
import type { BrokerTopic } from '../../transport/types';
import { createTestClock } from '../../transport/__tests__/fixtures';

// constants

const NAME: BrokerTopic = ['bead', 's', 'interop'];
const INBOX: BrokerTopic = ['bead', 'i', 'ada'];

// helpers

/** What `adapter` is handed, as text, each acknowledged as it comes unless `isSettling` is false. */
const heardBy = (
  adapter: IMemoryBrokerAdapter,
  options?: { isSettling?: boolean }
): { isRetained: boolean; text: string; topic: string }[] => {
  const heard: { isRetained: boolean; text: string; topic: string }[] = [];

  adapter.on('message', ({ isRetained, payload, settle, topic }) => {
    heard.push({
      isRetained: isRetained === true,
      text: new TextDecoder().decode(payload),
      topic: topic.join('/'),
    });

    if (options?.isSettling !== false) {
      settle();
    }
  });

  return heard;
};

const bytesOf = (text: string): Uint8Array => {
  return new TextEncoder().encode(text);
};

/** Lets every turn the broker queued run. */
const settled = async (): Promise<void> => {
  for (let turn = 0; turn < 8; turn += 1) {
    await Promise.resolve();
  }
};

// definition

test.describe('memory broker', () => {
  test('hands each message on once, in a later turn, in the order its publisher published to that topic (spec 15.24)', async () => {
    const broker = createMemoryBroker();
    const ada = broker.adapter({ id: 'ada' });
    const bob = broker.adapter({ id: 'bob' });

    await ada.start();
    await bob.start();
    await ada.subscribe(INBOX);

    const heard = heardBy(ada, { isSettling: false });
    const payload = bytesOf('one');

    // published in one turn, none awaited before the next
    const published = [payload, bytesOf('two'), bytesOf('three')].map((bytes) => {
      return bob.publish({ payload: bytes, topic: INBOX });
    });

    // * copied as it is published: a publisher that reuses its buffer changes nothing on its way
    payload.fill(0x78);

    expect(heard).toEqual([]);
    await expect(Promise.all(published)).resolves.toEqual([
      BROKER_PUBLISHED.TAKEN,
      BROKER_PUBLISHED.TAKEN,
      BROKER_PUBLISHED.TAKEN,
    ]);
    await settled();

    expect(
      heard.map(({ text }) => {
        return text;
      })
    ).toEqual(['one', 'two', 'three']);
    // each handed at least once and not acknowledged yet
    expect(ada.unsettled).toBe(3);
    expect(ada.type).toBe(TRANSPORT_BROKER);
    expect(ada.isSecure).toBe(true);

    // no subscriber takes a publication to a topic nobody holds, and the broker says so
    await expect(bob.publish({ payload: bytesOf('x'), topic: NAME })).resolves.toBe(
      BROKER_PUBLISHED.NO_SUBSCRIBER
    );

    // a message past its life in the broker is deleted before it is handed on
    const clock = createTestClock();
    const timed = createMemoryBroker({ clock });
    const carol = timed.adapter({ id: 'carol' });

    await carol.start();
    await carol.subscribe(INBOX);

    const late = heardBy(carol);

    await carol.publish({ expiresAfter: 0, payload: bytesOf('gone'), topic: INBOX });
    await settled();

    expect(late).toEqual([]);

    // an at-most-once adapter is acknowledged by nothing
    const once = createMemoryBroker({ delivery: BROKER_DELIVERIES.AT_MOST_ONCE });
    const dan = once.adapter({ id: 'dan' });

    await dan.start();
    await dan.subscribe(INBOX);
    heardBy(dan, { isSettling: false });
    await dan.publish({ payload: bytesOf('x'), topic: INBOX });
    await settled();

    expect(dan.delivery).toBe(BROKER_DELIVERIES.AT_MOST_ONCE);
    expect(dan.unsettled).toBe(0);
  });

  // spec 15.24; decision 0045: one queue of turns, the job queue, a publish made within the
  // broker's turn at its tail, behind the one its publisher made before that turn
  test("a publish a listener makes within the broker's turn comes behind one its publisher made before it", async () => {
    const broker = createMemoryBroker();
    const [ada, bob, cid] = ['ada', 'bob', 'cid'].map((id) => {
      return broker.adapter({ id });
    }) as [IMemoryBrokerAdapter, IMemoryBrokerAdapter, IMemoryBrokerAdapter];

    for (const adapter of [ada, bob, cid]) {
      await adapter.start();
    }

    await ada.subscribe(INBOX);
    await bob.subscribe(NAME);

    const heard = heardBy(bob);

    // what the publisher's application does as it hears "go" within the broker's turn
    ada.on('message', ({ payload, settle }) => {
      settle();

      if (new TextDecoder().decode(payload) === 'go') {
        void ada.publish({ payload: bytesOf('two'), topic: NAME });
      }
    });

    // its "go" queued to reach the publisher within a turn of the broker's; meanwhile, before that
    // turn, the publisher publishes
    void cid.publish({ payload: bytesOf('go'), topic: INBOX });
    void ada.publish({ payload: bytesOf('one'), topic: NAME });
    await settled();

    // in the order its publisher published, the one made within the turn behind
    expect(
      heard.map(({ text }) => {
        return text;
      })
    ).toEqual(['one', 'two']);
  });

  test('hands on what it queued to a subscription before it lets it go, then routes it nothing (spec 15.24)', async () => {
    const broker = createMemoryBroker();
    const ada = broker.adapter({ id: 'ada' });
    const bob = broker.adapter({ id: 'bob' });

    await ada.start();
    await bob.start();
    await bob.subscribe(NAME);

    // each message with whether its unsubscription had settled as it came
    const heard: string[] = [];
    const letting = { isSettled: true };

    bob.on('message', ({ payload, settle }) => {
      heard.push(`${new TextDecoder().decode(payload)} ${letting.isSettled ? 'let go' : 'held'}`);
      settle();
    });

    // * each queued before the unsubscription is made, none handed on yet: it settles once each was
    const published = ['one', 'two', 'three'].map((text) => {
      return ada.publish({ payload: bytesOf(text), topic: NAME });
    });

    letting.isSettled = false;

    const leaving = bob.unsubscribe(NAME).then(() => {
      letting.isSettled = true;
    });

    expect(heard, 'nothing handed on yet').toEqual([]);
    await expect(Promise.all(published)).resolves.toEqual([
      BROKER_PUBLISHED.TAKEN,
      BROKER_PUBLISHED.TAKEN,
      BROKER_PUBLISHED.TAKEN,
    ]);
    await leaving;
    expect(heard, 'each handed on before it settled').toEqual([
      'one held',
      'two held',
      'three held',
    ]);

    // * and from then on, it is routed nothing
    await expect(ada.publish({ payload: bytesOf('four'), topic: NAME })).resolves.toBe(
      BROKER_PUBLISHED.NO_SUBSCRIBER
    );
    await settled();
    expect(heard, 'nothing more').toHaveLength(3);

    // * one let go with nothing queued settles at once
    await bob.subscribe(NAME);
    await bob.unsubscribe(NAME);
    expect(heard, 'nothing handed on').toHaveLength(3);

    // * one whose link is lost meanwhile settles once its down was told
    const downs: string[] = [];

    bob.on('down', () => {
      downs.push('down');
    });
    await bob.subscribe(NAME);
    void ada.publish({ payload: bytesOf('five'), topic: NAME });

    const lost = bob.unsubscribe(NAME).then(() => {
      return [...downs];
    });

    bob.lose();
    await expect(lost, 'settled behind its down').resolves.toEqual(['down']);
    expect(heard, 'what its lost link held dropped').toHaveLength(3);
  });

  test('hands a group message to one member in turn, and again to another when a test asks (spec 15.24)', async () => {
    const broker = createMemoryBroker();
    const [one, two, alone, client] = ['one', 'two', 'alone', 'client'].map((id) => {
      return broker.adapter({ id });
    }) as [IMemoryBrokerAdapter, IMemoryBrokerAdapter, IMemoryBrokerAdapter, IMemoryBrokerAdapter];

    for (const adapter of [one, two, alone, client]) {
      await adapter.start();
    }

    await one.subscribe(NAME, { group: 'interop' });
    await two.subscribe(NAME, { group: 'interop' });
    await alone.subscribe(NAME);

    const heardByOne = heardBy(one);
    const heardByTwo = heardBy(two);
    const heardAlone = heardBy(alone);

    for (const text of ['a', 'b', 'c']) {
      await client.publish({ payload: bytesOf(text), topic: NAME });
    }

    broker.fault(MEMORY_BROKER_FAULTS.REDELIVER, { topic: NAME });
    await client.publish({ payload: bytesOf('d'), topic: NAME });
    await settled();

    const textsOf = (heard: { text: string }[]): string[] => {
      return heard.map(({ text }) => {
        return text;
      });
    };

    // * a member each, in turn, and the last handed again to the next; one alone takes each once
    expect(textsOf(heardByOne)).toEqual(['a', 'c', 'd']);
    expect(textsOf(heardByTwo)).toEqual(['b', 'd']);
    expect(textsOf(heardAlone)).toEqual(['a', 'b', 'c', 'd']);

    // a group needs its adapter to offer one
    const plain = broker.adapter({ capabilities: {}, id: 'plain' });

    await plain.start();
    await expect(plain.subscribe(NAME, { group: 'interop' })).rejects.toThrow(ProgrammerError);
  });

  test("copies, reorders and drops a message as a test asks, drops past a subscriber's queue bound, and publishes a will as a link is lost (spec 15.24)", async () => {
    const broker = createMemoryBroker({ maximumQueuedMessages: 2 });
    const ada = broker.adapter({ id: 'ada' });
    const bob = broker.adapter({ id: 'bob' });
    const departure: BrokerTopic = ['bead', 'd', 'bob'];

    await ada.start();
    await bob.start({ will: { payload: bytesOf('gone'), topic: departure } });
    await ada.subscribe(INBOX);
    await ada.subscribe(departure);

    const heard = heardBy(ada);
    const texts = (): string[] => {
      return heard.map(({ text }) => {
        return text;
      });
    };

    broker.fault(MEMORY_BROKER_FAULTS.COPY);
    await bob.publish({ payload: bytesOf('copied'), topic: INBOX });
    await settled();
    broker.fault(MEMORY_BROKER_FAULTS.HOLD, { topic: INBOX });
    await bob.publish({ expiresAfter: 60_000, payload: bytesOf('held'), topic: INBOX });
    await bob.publish({ payload: bytesOf('ahead'), topic: INBOX });
    await settled();
    broker.fault(MEMORY_BROKER_FAULTS.DROP);
    await bob.publish({ payload: bytesOf('dropped'), topic: INBOX });
    await settled();

    expect(texts()).toEqual(['copied', 'copied', 'ahead', 'held']);

    // * two held for a subscriber, the third published in the same turn dropped
    await Promise.all(
      ['1', '2', '3'].map((text) => {
        return bob.publish({ payload: bytesOf(text), topic: INBOX });
      })
    );

    await settled();
    expect(texts().slice(4)).toEqual(['1', '2']);

    // a retained message is handed on marked so
    await bob.publishRetained({ payload: bytesOf('kept'), topic: INBOX });
    await settled();
    expect(heard.at(-1)).toEqual({ isRetained: true, text: 'kept', topic: 'bead/i/ada' });

    // a link lost publishes its will, and tells its adapter in a later turn; a stop publishes none
    let downs = 0;

    bob.on('down', () => {
      downs += 1;
    });
    bob.lose();

    expect(bob.isLinked).toBe(false);
    expect(downs).toBe(0);

    await settled();

    expect(downs).toBe(1);
    expect(heard.at(-1)).toEqual({ isRetained: false, text: 'gone', topic: 'bead/d/bob' });

    await bob.start({ will: { payload: bytesOf('again'), topic: departure } });
    await bob.stop();
    await settled();

    expect(heard.at(-1)?.text).toBe('gone');
    await expect(bob.publish({ payload: bytesOf('x'), topic: INBOX })).rejects.toThrow(
      'the link of bob is not up'
    );
  });

  test('refuses a second adapter of one id, and a will asked of an adapter that takes none', async () => {
    const broker = createMemoryBroker();
    const plain = broker.adapter({ capabilities: {}, id: 'ada' });

    expect(() => {
      return broker.adapter({ id: 'ada' });
    }).toThrow(new ProgrammerError('an adapter of this broker is ada already'));
    await expect(
      plain.start({ will: { payload: bytesOf('gone'), topic: ['bead', 'd', 'ada'] } })
    ).rejects.toThrow(new ProgrammerError('the adapter of ada takes no will'));
    expect(plain.isLinked).toBe(false);
  });

  test('refuses a publication given up on before it goes', async () => {
    const broker = createMemoryBroker();
    const ada = broker.adapter({ id: 'ada' });
    const bob = broker.adapter({ id: 'bob' });

    await ada.start();
    await bob.start();
    await ada.subscribe(INBOX);

    const heard = heardBy(ada);

    await expect(
      bob.publish({ payload: bytesOf('x'), signal: AbortSignal.abort(), topic: INBOX })
    ).rejects.toThrow('the publication was given up on');
    await settled();

    expect(heard).toEqual([]);
  });

  test("refuses a maximumMessageBytes or a maximumQueuedMessages of 0, in its bound's words", () => {
    for (const name of ['maximumMessageBytes', 'maximumQueuedMessages']) {
      expect(() => {
        return createMemoryBroker({ [name]: 0 });
      }, name).toThrow(new ProgrammerError(`${name} is a whole number above 0, not 0`));
    }
  });

  test('writes 1 byte for a maximumMessageBytes of 1', async () => {
    const bob = createMemoryBroker({ maximumMessageBytes: 1 }).adapter({ id: 'bob' });

    await bob.start();
    await expect(bob.publish({ payload: bytesOf('xy'), topic: INBOX })).rejects.toThrow(
      /^a payload of 2 bytes, past the broker's maximumMessageBytes, 1 byte$/u
    );
  });

  test('refuses a start of a link up already, and a publication past maximumMessageBytes or of a link not up; drops what a link lost held, and a loss of a link not up does nothing', async () => {
    const broker = createMemoryBroker({ maximumMessageBytes: 4 });
    const ada = broker.adapter({ id: 'ada' });
    const bob = broker.adapter({ id: 'bob' });
    let downs = 0;

    ada.on('down', () => {
      downs += 1;
    });

    // a link never up is lost of nothing: no down told
    ada.lose();
    await settled();

    expect(downs).toBe(0);

    await ada.start();
    await bob.start();
    await ada.subscribe(INBOX);

    const heard = heardBy(ada);

    await expect(ada.start()).rejects.toThrow(new ProgrammerError('the link of ada is up already'));
    await expect(bob.publish({ payload: bytesOf('fives'), topic: INBOX })).rejects.toThrow(
      "a payload of 5 bytes, past the broker's maximumMessageBytes, 4 bytes"
    );

    // * published, then its subscriber's link lost in the same turn: what it held goes with it
    const published = bob.publish({ payload: bytesOf('lost'), topic: INBOX });

    ada.lose();
    await settled();

    expect([await published, heard, downs]).toEqual([BROKER_PUBLISHED.TAKEN, [], 1]);
    await expect(ada.publish({ payload: bytesOf('x'), topic: INBOX })).rejects.toThrow(
      'the link of ada is not up'
    );

    // an adapter no listener hears: handed a message, then lost, telling no one
    const cid = broker.adapter({ id: 'cid' });

    await cid.start();
    await cid.subscribe(['bead', 'i', 'cid']);
    await bob.publish({ payload: bytesOf('x'), topic: ['bead', 'i', 'cid'] });
    await settled();
    cid.lose();
    await settled();

    expect(cid.isLinked).toBe(false);
  });

  test('takes a link over as a test asks, as a second link of its id would: its subscriptions dropped, its will published, its down told taken over (spec 15.24)', async () => {
    const broker = createMemoryBroker();
    const ada = broker.adapter({ id: 'ada' });
    const bob = broker.adapter({ id: 'bob' });
    const departure: BrokerTopic = ['bead', 'd', 'bob'];
    const heard = heardBy(ada);
    const downs: { isTakenOver: boolean }[] = [];

    bob.on('down', (down) => {
      downs.push(down);
    });
    await ada.start();
    await ada.subscribe(departure);
    await bob.start({ will: { payload: bytesOf('gone'), topic: departure } });
    await bob.subscribe(['bead', 'i', 'bob']);
    bob.takeOver();

    expect(bob.isLinked).toBe(false);
    expect(downs).toEqual([]);

    await settled();

    expect(downs).toEqual([{ isTakenOver: true }]);
    expect(heard).toEqual([{ isRetained: false, text: 'gone', topic: 'bead/d/bob' }]);
    // * no link of its id holds its inbox now
    expect(await ada.publish({ payload: bytesOf('x'), topic: ['bead', 'i', 'bob'] })).toBe(
      BROKER_PUBLISHED.NO_SUBSCRIBER
    );

    // a loss tells its down otherwise, and a takeover of a link not up does nothing
    await bob.start();
    bob.lose();
    bob.takeOver();
    await settled();
    expect(downs).toEqual([{ isTakenOver: true }, { isTakenOver: false }]);
  });

  test('tells a down in memory to each listener though one throws (spec 15.24)', async () => {
    const broker = createMemoryBroker();
    const ada = broker.adapter({ id: 'ada' });
    const downs: { isTakenOver: boolean }[] = [];

    ada.on('down', () => {
      throw new Error('a listener that throws');
    });
    ada.on('down', (down) => {
      downs.push(down);
    });
    await ada.start();
    ada.lose();
    await settled();

    expect(downs).toEqual([{ isTakenOver: false }]);
  });

  // spec 15.16, 15.24
  test('refuses as it is asked, and never hands on, a publication or a subscription to a topic that is not of tokens', async () => {
    const broker = createMemoryBroker();
    const ada = broker.adapter({ id: 'ada' });
    const bob = broker.adapter({ id: 'bob' });
    // * a topic of tokens that one segment holding a `/` would stand for, were it taken
    const split: BrokerTopic = ['bead', 'i', 'a', 'b'];
    const joined: BrokerTopic = ['bead', 'i', 'a/b'];
    const heard = heardBy(ada);

    // * refused first, its link not up: no word of its topic
    await expect(bob.publish({ payload: bytesOf('idle'), topic: joined })).rejects.toThrow(
      new GenericError('a publication to a topic that is not of tokens')
    );

    await ada.start();
    await bob.start();

    // * a subscription refused holds nothing: a publication to the topic it stands for finds none
    await expect(ada.subscribe(joined)).rejects.toThrow(
      new GenericError('a subscription to a topic that is not of tokens')
    );
    await expect(ada.subscribe(['bead', 'i', '+'])).rejects.toThrow(
      'a subscription to a topic that is not of tokens'
    );
    expect(await bob.publish({ payload: bytesOf('none'), topic: split })).toBe(
      BROKER_PUBLISHED.NO_SUBSCRIBER
    );

    // * a publication refused goes nowhere: the subscriber's first message is the one after it
    await ada.subscribe(split);
    await expect(bob.publish({ payload: bytesOf('lost'), topic: joined })).rejects.toThrow(
      'a publication to a topic that is not of tokens'
    );
    await expect(
      bob.publish({ payload: bytesOf('lost'), topic: ['bead', 'i', ''] })
    ).rejects.toThrow('a publication to a topic that is not of tokens');
    expect(await bob.publish({ payload: bytesOf('kept'), topic: split })).toBe(
      BROKER_PUBLISHED.TAKEN
    );
    await settled();

    expect(heard).toEqual([{ isRetained: false, text: 'kept', topic: 'bead/i/a/b' }]);
  });
});
