import { setTimeout as sleep } from 'node:timers/promises';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { expect, test } from '@playwright/test';
import { ProgrammerError } from '../../transport/errors';
import { createRouterClient } from '../../router/router-client';
import { createRouterServer } from '../../router/router-server';
import {
  CLIENT_FAILURES,
  EnvelopeKind,
  LIMIT_DEFAULTS,
  ProtocolCode,
} from '../../envelope/constants';
import { DifferentRequestError, DisconnectError, FailureError } from '../../failures/errors';
import { createNotification, type INotificationContext } from '../notification';
import { createServiceManager } from '../../service/service-manager';
import type { IValidateOptions } from '../../failures/violations';
import type { INotificationLike, IProcedure } from '../../router/types';
import { createPipedTransports } from '../../router/__tests__/fixtures';

// helpers

const text = new TextEncoder();
const news: IProcedure = {
  procedureId: 5,
  procedureName: 'news',
  serviceId: 2,
  serviceRevision: 1,
};

const ping: IProcedure = { ...news, procedureId: 6, procedureName: 'ping' };

const decode = (bytes: Uint8Array): string => {
  return new TextDecoder().decode(bytes);
};
const encode = (value: string): Uint8Array => {
  return text.encode(value);
};

/** Text both ways, a notification's too. */
const words = { decode, decodeNotification: decode, encode, encodeNotification: encode };

/**
 * A notification over a router that holds what it registers, and a requester that answers each
 * call at once, under the next odd call id, after the rules it was given; what each was asked is
 * recorded.
 */
const createNotified = (
  more: Partial<INotificationContext<string, string, string>['dependencies']> = {}
) => {
  const held = new Set<INotificationLike>();
  const asked = {
    dropped: [] as unknown[],
    reported: [] as Error[],
    requests: [] as string[],
    traced: [] as unknown[],
    unregistered: [] as unknown[],
  };
  let callId = -1;

  const { copyOf, notification } = createNotification<string, string, string>(news, {
    dependencies: {
      serializer: {
        decode: (response) => {
          return new TextDecoder().decode(response);
        },
        encode: (request) => {
          return text.encode(request);
        },
        decodeNotification: (payload) => {
          if (payload.length === 0) {
            throw new Error('empty');
          }

          return new TextDecoder().decode(payload);
        },
      },
      ...more,
    },
    named: (callable) => {
      return Object.assign(callable, news);
    },
    onDropped: (failure) => {
      asked.dropped.push(failure);
    },
    requesterOf: ({ serializer }, subscribes) => {
      return (requestPayload) => {
        asked.requests.push(`${String(requestPayload)} for ${subscribes().procedureName}`);
        callId += 2;

        return Promise.resolve({ callId, payload: serializer.decode(encode('subscribed')) });
      };
    },
    router: {
      failures: CLIENT_FAILURES,
      limits: LIMIT_DEFAULTS,
      hasNotification: (notification) => {
        return held.has(notification);
      },
      registerNotification: (notification) => {
        held.add(notification);

        return Promise.resolve();
      },
      report: (error) => {
        asked.reported.push(error);
      },
      unregisterNotification: (notification, options) => {
        held.delete(notification);
        asked.unregistered.push(options);

        return Promise.resolve();
      },
    },
    trace: (error, rx) => {
      asked.traced.push({ error, rx });
    },
  });

  return { asked, copyOf, held, notification };
};

/** A serializer of its own, which counts what it reads and refuses once given a reason. */
const countedWords = () => {
  const counted = {
    answers: 0,
    reads: 0,
    refuses: '',
    serializer: {
      decode: (payload: Uint8Array): string => {
        counted.answers += 1;

        return decode(payload);
      },
      decodeNotification: (payload: Uint8Array): string => {
        counted.reads += 1;

        if (counted.refuses !== '') {
          throw new SyntaxError(counted.refuses);
        }

        return decode(payload);
      },
      encode,
    },
  };

  return counted;
};

/** Two copies of one notification, what each reads counted, and what their callbacks heard. */
const createCopies = (more: Parameters<typeof createNotified>[0] = {}) => {
  const [one, two] = [countedWords(), countedWords()];
  const { copyOf, ...notified } = createNotified({ serializer: one.serializer, ...more });
  const heard: string[] = [];

  return {
    ...notified,
    copyOf,
    first: notified.notification,
    heard,
    hearing: (name: string) => {
      return (payload: string) => {
        heard.push(`${name} ${payload}`);
      };
    },
    one,
    second: copyOf({ serializer: two.serializer }),
    two,
  };
};

// definition

test.describe('createNotification', () => {
  test('is held by the router before its one request goes out, however many register at once', async () => {
    const { asked, held, notification } = createNotified();
    const heard: string[] = [];

    await Promise.all([
      notification('first', (payload) => {
        heard.push(`a ${payload}`);
      }),
      notification('first', (payload) => {
        heard.push(`b ${payload}`);
      }),
    ]);
    void notification.trigger(text.encode('flash'));

    expect(held.has(notification)).toBe(true);
    expect(asked.requests).toEqual(['first for news']);
    expect(heard).toEqual(['a flash', 'b flash']);
    expect(asked.traced).toEqual([{ error: undefined, rx: 'flash' }]);
  });

  test('the last callback out unsubscribes, then unregisters the notification, with no cancel once acknowledged', async () => {
    const unsubscribed: unknown[] = [];
    const { asked, held, notification } = createNotified({
      unsubscribe: (callId, response) => {
        unsubscribed.push([callId, response]);

        return Promise.resolve();
      },
    });
    const first = await notification('s', () => {
      return undefined;
    });
    const second = await notification('s', () => {
      return undefined;
    });

    await first.unregister();

    expect(held.has(notification)).toBe(true);

    await second.unregister();
    await second.unregister();

    expect(unsubscribed).toEqual([[1, 'subscribed']]);
    expect(asked.unregistered).toEqual([{ cancel: false }]);
    expect(held.has(notification)).toBe(false);
  });

  test('an unsubscribe that throws, as it is called or later, fails the leave alone, and the next registration asks anew', async () => {
    const failing = {
      'at once': () => {
        throw new Error('at once');
      },
      later: async () => {
        await Promise.resolve();

        throw new Error('later');
      },
    };

    for (const [told, unsubscribe] of Object.entries(failing)) {
      const { asked, copyOf, first, hearing, held, one } = createCopies();
      const registered = await copyOf({ serializer: one.serializer, unsubscribe })(
        's',
        hearing('own')
      );
      const joined = await first('s', hearing('first'));

      await registered.unregister();

      // the last out is another ask's: it is told what the one that subscribed met
      await expect(joined.unregister()).rejects.toThrow(told);
      expect(held.has(first)).toBe(false);
      expect(asked.unregistered).toEqual([{ cancel: true }]);

      await first('again', hearing('again'));
      expect(asked.requests).toEqual(['s for news', 'again for news']);
    }
  });

  test('a registration without a callback is a programmer error, and asks for nothing', async () => {
    const { asked, held, notification } = createNotified();
    const untyped = notification as unknown as (payload: string) => Promise<unknown>;

    await expect(untyped('s')).rejects.toBeInstanceOf(ProgrammerError);

    expect(held.has(notification)).toBe(false);
    expect(asked.requests).toEqual([]);
  });

  test('without an unsubscribe, the router is told to cancel', async () => {
    const { asked, notification } = createNotified();
    const registration = await notification('s', () => {
      return undefined;
    });

    await registration[Symbol.asyncDispose]();

    expect(asked.unregistered).toEqual([{ cancel: true }]);
  });

  test('a drop silences the callbacks, tells the manager, and fails a registration under way', async () => {
    const { asked, held, notification } = createNotified();
    const heard: string[] = [];
    const registration = await notification('s', (payload) => {
      heard.push(payload);
    });
    const registering = notification('s', () => {
      return undefined;
    });

    notification.drop?.();
    held.delete(notification);

    await expect(registering).rejects.toBeInstanceOf(DisconnectError);

    // taken away already, with its connection: nothing is asked of the router
    await registration.unregister();

    expect(asked.dropped).toEqual([undefined]);
    expect(asked.unregistered).toEqual([]);
    expect(heard).toEqual([]);
  });

  test('a drop tells the manager the failure the other end ended its subscription with', () => {
    const { asked, notification } = createNotified();
    const failure = { ...CLIENT_FAILURES.capacityExceeded, detail: 'too many', relays: 0 };

    notification.drop?.(failure);

    expect(asked.dropped).toEqual([failure]);
  });

  test('a trigger settles as every callback did, the promises they returned too', async () => {
    const { notification } = createNotified();
    const { promise: fetched, resolve: fetch } = Promise.withResolvers<string>();
    let isSettled = false;

    await notification('s', () => {
      return 'sync';
    });
    await notification('s', () => {
      return fetched;
    });
    await notification('s', () => {
      return Promise.reject(new Error('fetch failed'));
    });

    const settling = notification.trigger(text.encode('flash')).then((settled) => {
      isSettled = true;

      return settled;
    });

    await Promise.resolve();

    expect(isSettled).toBe(false);

    fetch('fetched');

    expect(await settling).toEqual([
      { status: 'fulfilled', value: 'sync' },
      { status: 'fulfilled', value: 'fetched' },
      { reason: new Error('fetch failed'), status: 'rejected' },
    ]);
  });

  // spec 9.0 and 11.11
  test('calls each callback of a notification though one throws, waits for them all, and reports each fault once', async () => {
    const pipe = createPipedTransports({ connectionHandle: 'type=MEMORY;ip=local;ordinal=1' });
    using server = createRouterServer(pipe.server);
    using client = createRouterClient(pipe.client);
    const serverServices = createServiceManager(server);
    const clientServices = createServiceManager(client);
    const errors: Error[] = [];
    const credits: number[] = [];
    const worked: string[] = [];
    const late = Promise.withResolvers<undefined>();
    const thrown = new Error('thrown at once');
    const rejected = new Error('rejected later');

    client.on('error', (error) => {
      errors.push(error);
    });
    client.on('debug', ({ direction, header }) => {
      if (direction === 'tx' && header.kind === EnvelopeKind.CREDIT) {
        credits.push(header.creditEnd);
      }
    });

    const resolver = serverServices.getNotificationResolver(news, { serializer: words })((
      _request,
      response
    ) => {
      return response('');
    });

    serverServices.getRequestResolver(ping, { serializer: words })((_request, response) => {
      return response('pong');
    });
    pipe.open();

    const notification = clientServices.getNotification(news, { serializer: words, window: 1 });
    const pinged = clientServices.getRequest(ping, { serializer: words });

    await notification('s', () => {
      return late.promise;
    });
    await notification('s', () => {
      throw thrown;
    });
    await notification('s', async (value) => {
      await Promise.resolve();
      worked.push(value);
    });
    await resolver.notify('flash');

    // a later call answered over the same connection: what the notification queued has run
    await expect(pinged('')).resolves.toBe('pong');
    expect(worked).toEqual(['flash']);
    expect(errors).toEqual([thrown]);
    expect(credits).toEqual([]);

    late.reject(rejected);
    await expect
      .poll(() => {
        return credits;
      })
      .toEqual([2]);
    await expect(pinged('')).resolves.toBe('pong');
    expect(errors).toEqual([thrown, rejected]);
    expect(credits).toEqual([2]);
  });

  test('carries its window, and refuses one that is not a whole number above 0', () => {
    expect(createNotified({ window: 3 }).notification.window).toBe(3);
    expect(createNotified().notification.window).toBeUndefined();

    for (const window of [0, -1, 1.5, Number.NaN, Infinity]) {
      expect(() => {
        return createNotified({ window });
      }, String(window)).toThrow(`a window is a whole number above 0, not ${String(window)}`);
    }
  });

  test('the same callback registered twice is heard twice, and its registrations taken away one by one', async () => {
    const { notification } = createNotified();
    const heard: string[] = [];
    const callback = (payload: string) => {
      heard.push(payload);
    };

    await notification('s', callback);
    await notification('s', (payload) => {
      heard.push(`between ${payload}`);
    });

    const last = await notification('s', callback);

    await notification.trigger(text.encode('both'));
    await last.unregister();
    await last.unregister();
    await notification.trigger(text.encode('one'));

    // the one taken away is the registration's own: the earliest keeps its turn
    expect(heard).toEqual(['both', 'between both', 'both', 'one', 'between one']);
  });

  test('a callback taken away before a notification is handed on does not hear it, and one registered by then does', async () => {
    const heard: string[] = [];
    let reading = (): void => {};
    const { notification } = createNotified({
      serializer: {
        ...words,
        decodeNotification: (payload) => {
          reading();

          return decode(payload);
        },
      },
    });

    await notification('s', (payload) => {
      heard.push(`stays ${payload}`);
    });

    const taken = await notification('s', (payload) => {
      heard.push(`taken away ${payload}`);
    });
    const changes: Promise<unknown>[] = [];

    reading = () => {
      changes.push(
        taken.unregister(),
        notification('s', (payload) => {
          heard.push(`registered ${payload}`);
        })
      );
    };
    await notification.trigger(text.encode('n'));
    await Promise.all(changes);

    expect(heard).toEqual(['stays n', 'registered n']);
  });

  test('a trigger never registered is a programmer error; a payload that does not decode, a failure traced', async () => {
    const { asked, notification } = createNotified();

    expect(() => {
      void notification.trigger(text.encode('early'));
    }).toThrow(ProgrammerError);

    await notification('s', () => {
      return undefined;
    });

    expect(() => {
      void notification.trigger(new Uint8Array(0));
    }).toThrow(FailureError);
    expect(asked.traced).toEqual([
      {
        error: expect.objectContaining({ code: ProtocolCode.PAYLOAD_UNDECODABLE }),
        rx: undefined,
      },
    ]);
  });

  test('two copies of a notification share a subscription, each reads by its own codec once, and the last of both leaves', async () => {
    const { asked, first, held, heard, hearing, one, second, two } = createCopies();
    const registered = await first('first', hearing('a'));

    // a copy nobody listens on reads nothing
    await first.trigger(encode('1'));
    expect([one.reads, two.reads]).toEqual([1, 0]);

    const also = await second('first', hearing('b'));

    const last = await second('first', hearing('c'));

    await first.trigger(encode('2'));
    expect([one.reads, two.reads]).toEqual([2, 1]);

    await registered.unregister();
    await first.trigger(encode('3'));
    expect([one.reads, two.reads]).toEqual([2, 2]);
    expect(heard).toEqual(['a 1', 'a 2', 'b 2', 'c 2', 'b 3', 'c 3']);

    // of a copy that is out, it takes nothing away
    await registered.unregister();
    await also.unregister();
    expect(held.size).toBe(1);
    await last.unregister();
    expect(held.size).toBe(0);
    expect(asked.requests).toEqual(['first for news']);
    expect(asked.unregistered).toEqual([{ cancel: true }]);
  });

  test('a notification that comes as the last callback leaves is read by the copy that subscribed', async () => {
    const { copyOf, first, heard, hearing, one } = createCopies();
    const three = countedWords();
    const left = Promise.withResolvers<undefined>();
    const third = copyOf({
      serializer: three.serializer,
      unsubscribe: () => {
        return left.promise;
      },
    });
    const registered = await third('third', hearing('c'));
    const leaving = registered.unregister();

    await first.trigger(encode('1'));
    expect([one.reads, three.reads]).toEqual([0, 1]);

    // also once another registered: its request has not gone
    const joining = first('first', hearing('a'));

    await first.trigger(encode('2'));
    expect([one.reads, three.reads]).toEqual([0, 2]);
    left.resolve(undefined);
    await leaving;
    await joining;
    await first.trigger(encode('3'));
    expect([one.reads, three.reads]).toEqual([1, 2]);
    expect(heard).toEqual(['a 3']);
  });

  test('two copies registered at once send one request, and the answer is read by the copy that asked', async () => {
    const left: string[] = [];
    const unsubscribeOf = (name: string) => {
      return (callId: number, answer: string) => {
        left.push(`${name} ${String(callId)} ${answer}`);

        return Promise.resolve();
      };
    };
    const { asked, copyOf, first, hearing, one } = createCopies({
      unsubscribe: unsubscribeOf('a'),
    });
    const three = countedWords();
    const third = copyOf({ serializer: three.serializer, unsubscribe: unsubscribeOf('c') });
    const [subscribed, joined] = await Promise.all([
      third('third', hearing('c')),
      first('third', hearing('a')),
    ]);

    expect([one.answers, three.answers]).toEqual([0, 1]);
    expect(asked.requests).toEqual(['third for news']);
    await subscribed.unregister();
    expect(left).toEqual([]);
    await joined.unregister();
    expect(left).toEqual(['c 1 subscribed']);
    expect(asked.unregistered).toEqual([{ cancel: false }]);
  });

  test('two copies dropped with their connection are told once, and subscribe anew once', async () => {
    const { asked, first, held, heard, hearing, one, second, two } = createCopies();
    const before = await first('first', hearing('before'));

    await second('first', hearing('before'));
    held.clear();
    first.drop?.();
    expect(asked.dropped).toEqual([undefined]);

    await second('second again', hearing('b'));
    await first('second again', hearing('a'));
    // of the connection before, it takes nothing away
    await before.unregister();
    await first.trigger(encode('1'));

    expect(asked.requests).toEqual(['first for news', 'second again for news']);
    // the answer of each subscription is read by the copy that asked
    expect([one.answers, two.answers]).toEqual([1, 1]);
    expect(heard).toEqual(['b 1', 'a 1']);
  });

  // spec 11.11
  test('a paced subscription two copies hear credits a notification once both settled it', async () => {
    const pipe = createPipedTransports({ connectionHandle: 'type=MEMORY;ip=local;ordinal=1' });
    using server = createRouterServer(pipe.server);
    using client = createRouterClient(pipe.client);
    const serverServices = createServiceManager(server);
    const clientServices = createServiceManager(client);
    const credits: number[] = [];
    const heard: string[] = [];
    const settled = Promise.withResolvers<undefined>();

    client.on('debug', ({ direction, header }) => {
      if (direction === 'tx' && header.kind === EnvelopeKind.CREDIT) {
        credits.push(header.creditEnd);
      }
    });

    const resolver = serverServices.getNotificationResolver(news, { serializer: words })((
      _request,
      response
    ) => {
      return response('');
    });

    pipe.open();

    const asking = () => {
      return clientServices.getNotification(news, {
        serializer: countedWords().serializer,
        window: 1,
      });
    };
    const [first, second] = [asking(), asking()];

    expect(second).not.toBe(first);
    await first('s', (payload) => {
      heard.push(payload);
    });
    await second('s', () => {
      return settled.promise;
    });
    await resolver.notify('flash');
    expect(heard).toEqual(['flash']);
    expect(credits).toEqual([]);

    settled.resolve(undefined);
    await expect
      .poll(() => {
        return credits;
      })
      .toEqual([2]);
  });

  // spec 17.2.3 and debugging 4.2
  test('a copy that does not read a notification leaves the other hearing it, and its failure is reported once', async () => {
    const { asked, copyOf, first, heard, hearing, one, second, two } = createCopies();
    const three = countedWords();
    const refused = { code: ProtocolCode.PAYLOAD_UNDECODABLE, detail: 'a required field unset' };

    await second('first', hearing('b'));
    await second('first', hearing('b again'));
    await first('first', hearing('a'));
    two.refuses = refused.detail;
    await first.trigger(encode('1'));

    expect(heard).toEqual(['a 1']);
    expect(asked.reported).toEqual([expect.objectContaining(refused)]);
    expect(asked.traced).toEqual([{ error: undefined, rx: '1' }]);

    // of two that refuse, each says why, in the order they registered
    three.refuses = 'nested past 100';

    const third = await copyOf({ serializer: three.serializer })('first', hearing('c'));

    await first.trigger(encode('2'));
    expect(heard).toEqual(['a 1', 'a 2']);
    expect(asked.reported.slice(1)).toEqual([
      expect.objectContaining(refused),
      expect.objectContaining({ detail: 'nested past 100' }),
    ]);
    await third.unregister();

    // none reads it: the router reports what it throws, the first's, and one step tells it
    one.refuses = 'not its message';
    expect(() => {
      void first.trigger(encode('3'));
    }).toThrow(expect.objectContaining(refused));
    expect(heard).toEqual(['a 1', 'a 2']);
    expect(asked.reported.slice(3)).toEqual([
      expect.objectContaining({ detail: 'not its message' }),
    ]);
    expect(asked.traced).toEqual([
      { error: undefined, rx: '1' },
      { error: undefined, rx: '2' },
      { error: expect.objectContaining(refused), rx: undefined },
    ]);
  });

  test('the first callback of a copy that a codec registers as it reads hears the next notification', async () => {
    const { copyOf, first, heard, hearing, second } = createCopies();
    const joining = Promise.withResolvers<unknown>();
    let isJoined = false;
    const third = copyOf({
      serializer: {
        ...words,
        decodeNotification: (payload) => {
          if (!isJoined) {
            isJoined = true;
            joining.resolve(second('third', hearing('b')));
          }

          return decode(payload);
        },
      },
    });

    await third('third', hearing('c'));
    await first.trigger(encode('1'));
    await joining.promise;
    await first.trigger(encode('2'));
    expect(heard).toEqual(['c 1', 'c 2', 'b 2']);
  });

  test('each of several copies reads bytes of its own, one codec transferring what it is given and another writing in it', async () => {
    const { copyOf, first, heard, hearing } = createCopies();
    const transfers = copyOf({
      serializer: {
        ...words,
        decodeNotification: (payload) => {
          return decode(structuredClone(payload, { transfer: [payload.buffer as ArrayBuffer] }));
        },
      },
    });
    const reverses = copyOf({
      serializer: {
        ...words,
        decodeNotification: (payload) => {
          return decode(payload.reverse());
        },
      },
    });

    await transfers('s', hearing('transferred'));
    await reverses('s', hearing('reversed'));
    await first('s', hearing('plain'));
    await first.trigger(encode('abc'));
    expect(heard).toEqual(['transferred abc', 'reversed cba', 'plain abc']);

    // a Buffer too, as a router written by hand may give, whose `slice` copies nothing
    await first.trigger(Buffer.from('abc'));
    expect(heard.slice(3)).toEqual(['transferred abc', 'reversed cba', 'plain abc']);
  });

  test('a notification asked for again by the same codecs goes by the rules and the unsubscribe of its own ask, and is read once', async () => {
    const judgings: unknown[] = [];
    const left: string[] = [];
    const unsubscribeOf = (name: string) => {
      return (callId: number, answer: string) => {
        left.push(`${name} ${callId} ${answer}`);

        return Promise.resolve();
      };
    };
    const rules = (_request: string, options?: IValidateOptions) => {
      judgings.push(options?.failFast);

      return { more: 0, stopped: false, violations: [] };
    };
    const { copyOf, first, heard, hearing, one, second, two } = createCopies({
      unsubscribe: unsubscribeOf('the first'),
    });
    const { serializer } = one;
    const unsubscribe = unsubscribeOf('its own');
    const again = copyOf({ serializer, unsubscribe });
    const judged = copyOf({ failFast: false, serializer, unsubscribe, validate: rules });
    const failingFast = copyOf({ failFast: true, serializer, unsubscribe, validate: rules });

    // four asks that differ, and each again
    expect(new Set([first, again, judged, failingFast]).size).toBe(4);
    expect(copyOf({ serializer, unsubscribe })).toBe(again);
    expect(copyOf({ serializer, unsubscribe, validate: rules })).toBe(judged);
    expect(copyOf({ failFast: true, serializer, unsubscribe, validate: rules })).toBe(failingFast);

    const registered = await failingFast('asked', hearing('failing fast'));
    const joined = await first('asked', hearing('first'));
    const alike = await judged('asked', hearing('judged'));

    // of the second's codecs too
    const alongside = await second('asked', hearing('second'));
    const other = await copyOf({ serializer: two.serializer, unsubscribe })(
      'asked',
      hearing('other')
    );

    // the one that asks is judged, by its own rules, and none that joins it
    expect(judgings).toEqual([true]);

    await first.trigger(encode('1'));
    expect([one.reads, two.reads]).toEqual([1, 1]);
    expect(heard).toEqual(['failing fast 1', 'first 1', 'judged 1', 'second 1', 'other 1']);

    // the one that asked is out first: what it was given leaves all the same, by its call and its answer
    for (const { unregister } of [registered, joined, alike, alongside, other]) {
      expect(left).toEqual([]);
      await unregister();
    }

    expect(left).toEqual(['its own 1 subscribed']);

    // the next subscription goes by the ask of the one that makes it
    for (const next of [first, judged]) {
      const { unregister } = await next('next', hearing('next'));

      await unregister();
    }

    expect(judgings).toEqual([true, false]);
    expect(left).toEqual([
      'its own 1 subscribed',
      'the first 3 subscribed',
      'its own 5 subscribed',
    ]);
  });

  test('a copy nothing holds any more is let go of by the collector, and leaves the list as another is asked for', async () => {
    setFlagsFromString('--expose_gc');
    const collect = runInNewContext('gc') as () => void;
    setFlagsFromString('--no-expose_gc');
    const { copyOf, first, heard, hearing, second, two } = createCopies();

    await first('first', hearing('a'));

    // one whose handle goes and whose callback stays, and one nothing holds
    const [listening, spent] = await (async () => {
      const [kept, gone] = [countedWords().serializer, countedWords().serializer];

      await copyOf({ serializer: kept })('first', hearing('b'));
      copyOf({ serializer: gone });

      return [new WeakRef(kept), new WeakRef(gone)];
    })();

    // how many of its copies, but the first, an ask for the second looks at
    const looksAt = (): number => {
      const { deref } = WeakRef.prototype;
      let looked = 0;

      WeakRef.prototype.deref = function counted(this: WeakRef<WeakKey>) {
        looked += 1;

        return deref.call(this) as WeakKey | undefined;
      };

      try {
        expect(copyOf({ serializer: two.serializer })).toBe(second);
      } finally {
        WeakRef.prototype.deref = deref;
      }

      return looked;
    };

    await expect
      .poll(async () => {
        collect();
        await sleep(0);

        return spent.deref();
      })
      .toBeUndefined();
    expect(listening.deref()).toBeDefined();
    // the second, the one listened to and the one gone, which the ask takes off the list
    expect([looksAt(), looksAt()]).toEqual([3, 2]);
    await second('first', hearing('c'));
    await first.trigger(encode('1'));
    expect(heard).toEqual(['a 1', 'b 1', 'c 1']);
  });

  test("an application's serializer is a copy of its own, but the same object or a plain one of the same members", async () => {
    class Marked {
      readonly #mark: string;

      constructor(mark: string) {
        this.#mark = mark;
      }

      decode(payload: Uint8Array): string {
        return this.#mark + decode(payload);
      }

      decodeNotification(payload: Uint8Array): string {
        return this.#mark + decode(payload);
      }

      encode(value: string): Uint8Array {
        return encode(this.#mark + value);
      }
    }

    const { copyOf, first, heard, hearing, one } = createCopies();
    const marked = new Marked('x');
    const byMark = copyOf({ serializer: marked });

    expect(copyOf({ serializer: { ...one.serializer } })).toBe(first);
    expect(copyOf({ serializer: marked })).toBe(byMark);

    // plain ones that hold a member more, under a name or a symbol, which their functions may read
    const { serializer } = countedWords();
    const under = Symbol('schema');
    const holding = (name: string | symbol, value?: string) => {
      return copyOf({ serializer: { ...serializer, [name]: value } });
    };
    const hidden = holding(under, 'x');

    expect(
      new Set([
        holding('schema', 'x'),
        hidden,
        copyOf({ serializer }),
        holding('schema', 'y'),
        holding(under, 'y'),
      ]).size
    ).toBe(5);
    expect(holding(under, 'x')).toBe(hidden);
    // one more each, of two names, that of the later ask left undefined
    const named = holding('schema', 'x');

    expect([hidden, named]).not.toContain(holding('note'));

    // ! of one class, its methods the same two functions
    const byOther = copyOf({ serializer: new Marked('y') });

    expect(byOther).not.toBe(byMark);
    await byMark('s', hearing('one'));
    // each writes its mark, so the second's request is another
    await expect(byOther('s', hearing('refused'))).rejects.toThrow(DifferentRequestError);
    await byOther('s', hearing('other'), { joinExisting: true });
    await first.trigger(encode('1'));
    expect(heard).toEqual(['one x1', 'other y1']);
  });
});
