import { expect, test } from '@playwright/test';
import { ProgrammerError } from '../../transport/errors';
import { createRouterClient } from '../../router/router-client';
import { createRouterServer } from '../../router/router-server';
import { CLIENT_FAILURES, EnvelopeKind, ProtocolCode } from '../../envelope/constants';
import { DisconnectError, FailureError } from '../../failures/errors';
import { createNotification, type INotificationContext } from '../notification';
import { createServiceManager } from '../../service/service-manager';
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
 * call at once, under the next odd call id; what each was asked is recorded.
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

  const notification = createNotification<string, string, string>(news, {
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
    requesterOf: (subscribes) => {
      return (requestPayload) => {
        asked.requests.push(`${requestPayload} for ${subscribes().procedureName}`);
        callId += 2;

        return Promise.resolve({ callId, payload: 'subscribed' });
      };
    },
    router: {
      failures: CLIENT_FAILURES,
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

  return { asked, held, notification };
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
      notification('second', (payload) => {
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
});
