import type { DescMessage } from '@bufbuild/protobuf';
import { DoubleValueSchema, ValueSchema } from '@bufbuild/protobuf/wkt';
import { expect, test } from '@playwright/test';
import { ProbeSchema } from '../../envelope/__tests__/codecs_pb';
import { ProtocolCode } from '../../envelope/constants';
import { DifferentRequestError, FailureError } from '../../failures/errors';
import { protoCodecOf } from '../../proto/codec';
import { createPipedTransports } from '../../router/__tests__/fixtures';
import { createRouterClient } from '../../router/router-client';
import { createRouterServer } from '../../router/router-server';
import { CancelError } from '../../transport/errors';
import { createServiceManager } from '../service-manager';
import type { IRouterResult } from '../../router/types';
import {
  answerOf,
  createFakeRouter,
  echo,
  encode,
  type IText,
  serializer,
  serverSerializer,
} from './service-manager-fixtures';

// a registration whose request differs from the one that subscribed: refused, or joined when it asks

// helpers

const ignores = (): void => {};

/** The bytes of `hex`, two digits each, a space between. */
const bytesOf = (hex: string): Uint8Array => {
  return Uint8Array.from(hex.split(' ').filter(Boolean), (pair) => {
    return Number.parseInt(pair, 16);
  });
};

/** A notification over a fake router, what was sent for it, and what each callback heard. */
const createAsked = () => {
  const fake = createFakeRouter('client');
  const notification = createServiceManager(fake.router).getNotification(echo, { serializer });
  const heard: string[] = [];
  const hearing = (name: string) => {
    return ({ text }: IText) => {
      heard.push(`${name} ${text}`);
    };
  };
  const sent = () => {
    return fake.calls.request.map(({ payload }) => {
      return payload.text;
    });
  };

  return { ...fake, heard, hearing, notification, sent };
};

/** Whether a registration of the message `other` holds joins the one of the message `one` holds. */
const isJoined = async (
  schema: DescMessage,
  [one, other]: readonly [string, string]
): Promise<boolean> => {
  const { router } = createFakeRouter('client');
  const codec = protoCodecOf(schema);

  router.request = () => {
    return Promise.resolve(answerOf(encode({ text: 'ok' })));
  };

  const notification = createServiceManager(router).getNotification(echo, {
    serializer: { ...serializer, encode: codec.encode },
  });
  const registering = (hex: string) => {
    return notification(codec.decode(bytesOf(hex)), ignores);
  };

  await registering(one);

  return registering(other).then(
    () => {
      return true;
    },
    (reason: unknown) => {
      expect(reason).toBeInstanceOf(DifferentRequestError);

      return false;
    }
  );
};

// definition

test.describe('a registration of another request', () => {
  test('a registration whose request differs is refused, under way or held, and the subscription goes on', async () => {
    const { control, deliver, heard, hearing, notification, sent } = createAsked();
    const answered = Promise.withResolvers<IRouterResult>();

    control.answer = () => {
      return answered.promise;
    };

    const first = notification({ text: '1' }, hearing('first'));

    await expect(notification({ text: '2' }, hearing('second'))).rejects.toMatchObject({
      message:
        'echo is subscribed, or being subscribed, and not by this request: leave that subscription first, or join it as it is',
      name: 'DifferentRequestError',
      procedure: echo,
    });
    answered.resolve(answerOf(encode({ text: 'ok' })));
    await first;
    await expect(notification({ text: '2' }, hearing('second'))).rejects.toThrow(
      DifferentRequestError
    );
    await notification({ text: '1' }, hearing('third'), { timeout: 7 });
    deliver(echo, { text: 'news' });
    expect(heard).toEqual(['first news', 'third news']);
    expect(sent()).toEqual(['1']);
  });

  test('a registration that joins the existing one hears what another request asked for, and asks for itself with none', async () => {
    const { deliver, heard, hearing, notification, sent } = createAsked();
    const one = await notification({ text: '1' }, hearing('one'), { joinExisting: true });

    await notification({ text: '2' }, hearing('two'), { joinExisting: true });
    deliver(echo, { text: 'news' });
    expect(heard).toEqual(['one news', 'two news']);

    // the subscription is the first request's still, whoever stays on it
    await one.unregister();
    await expect(notification({ text: '2' }, ignores)).rejects.toThrow(DifferentRequestError);
    await notification({ text: '1' }, ignores);
    expect(sent()).toEqual(['1']);
  });

  test('a different request opens its own as the last callback leaves, after a drop and once the first failed', async () => {
    const { control, drop, notification, sent } = createAsked();
    const { answer } = control;
    const gate = Promise.withResolvers<undefined>();
    const one = await notification({ text: '1' }, ignores);

    control.unregisterGate = gate.promise;

    const left = one.unregister();
    const two = notification({ text: '2' }, ignores);

    await expect(notification({ text: '1' }, ignores)).rejects.toThrow(DifferentRequestError);
    gate.resolve(undefined);
    await Promise.all([left, two]);
    drop();

    // dropped while its request is in flight: what fails late takes nothing from the one after it
    const answered = Promise.withResolvers<IRouterResult>();
    const asked = Promise.withResolvers<undefined>();

    control.answer = () => {
      asked.resolve(undefined);

      return answered.promise;
    };

    const three = expect(notification({ text: '3' }, ignores)).rejects.toThrow('gone');

    await asked.promise;
    drop();
    control.answer = answer;

    const four = notification({ text: '4' }, ignores);

    answered.reject(new Error('gone'));
    await Promise.all([three, four]);
    await notification({ text: '4' }, ignores);
    await expect(notification({ text: '3' }, ignores)).rejects.toThrow(DifferentRequestError);
    drop();

    control.answer = () => {
      return Promise.reject(new Error('refused'));
    };

    // an equal one fails as the one it joined
    await Promise.all(
      ['5', '5'].map((text) => {
        return expect(notification({ text }, ignores)).rejects.toThrow('refused');
      })
    );
    control.answer = answer;
    await notification({ text: '6' }, ignores);
    expect(sent()).toEqual(['1', '2', '3', '4', '5', '6']);
  });

  test('a different request made as the first is cancelled is refused until that one has settled', async () => {
    const { control, notification, sent } = createAsked();
    const { answer } = control;
    const cancelling = new AbortController();

    control.answer = () => {
      return new Promise((_resolve, reject) => {
        cancelling.signal.addEventListener('abort', () => {
          reject(new CancelError('cancelled'));
        });
      });
    };

    const first = expect(
      notification({ text: '1' }, ignores, { signal: cancelling.signal })
    ).rejects.toThrow(CancelError);

    await expect.poll(sent).toEqual(['1']);
    cancelling.abort();
    await expect(notification({ text: '2' }, ignores)).rejects.toThrow(DifferentRequestError);
    await first;
    control.answer = answer;
    await notification({ text: '2' }, ignores);
    expect(sent()).toEqual(['1', '2']);
  });

  test('callbacks of a notification let go of by hand hear nothing of what a different request asks for', async () => {
    const { deliver, heard, hearing, notification, router, sent } = createAsked();
    const first = await notification({ text: '1' }, hearing('first'));

    await router.unregisterNotification(notification);
    await notification({ text: '2' }, hearing('second'));
    // the callbacks are called in the order they registered: the second's says the first's would have been
    deliver(echo, { text: 'news' });
    expect(heard).toEqual(['second news']);
    await first.unregister();
    deliver(echo, { text: 'more' });
    expect(heard).toEqual(['second news', 'second more']);
    expect(sent()).toEqual(['1', '2']);
  });

  test('one that does not write is refused by its own error, and one held by hand is joined when asked', async () => {
    const { drop, notification, router, sent } = createAsked();
    const loop: IText & { self?: unknown } = { text: '1' };

    loop.self = loop;
    await notification({ text: '1' }, ignores);
    await expect(notification(loop, ignores)).rejects.toThrow(TypeError);
    await notification(loop, ignores, { joinExisting: true });

    // held by hand, its request is not known, whatever subscribed before
    drop();
    await router.registerNotification(notification);
    await expect(notification({ text: '1' }, ignores)).rejects.toThrow(DifferentRequestError);
    await notification({ text: '1' }, ignores, { joinExisting: true });
    expect(sent()).toEqual(['1']);
  });

  test('a request is judged, compared, sent and traced as it was given, whatever its caller does with it after', async () => {
    const changed = async (given: string, after: string) => {
      const pipe = createPipedTransports({ connectionHandle: 'type=MEMORY;ip=local;ordinal=1' });
      using server = createRouterServer(pipe.server);
      using client = createRouterClient(pipe.client);
      const services = createServiceManager(client);
      const asked: string[] = [];
      const told: unknown[] = [];

      createServiceManager(server).getNotificationResolver(echo, { serializer: serverSerializer })(
        ({ payload }, response) => {
          asked.push(payload.text);

          return response(payload);
        }
      );
      services.on('debug', (_error, { direction, tx }) => {
        told.push([direction, tx]);
      });

      pipe.open();

      const notification = services.getNotification(echo, {
        serializer,
        validate: ({ text }) => {
          const violations = text === 'unfit' ? [{ message: 'unfit', ruleId: 'fit' }] : [];

          return { more: 0, stopped: false, violations };
        },
      });
      const request = { text: given };
      const registering = notification(request, ignores);

      request.text = after;
      // the changed one is another request
      await expect(notification(request, ignores)).rejects.toThrow(DifferentRequestError);

      const outcome = await registering.then(
        () => {
          return 'subscribed';
        },
        (reason: unknown) => {
          return reason instanceof FailureError ? reason.code : reason;
        }
      );

      return { asked, outcome, told };
    };

    expect(await changed('fit', 'unfit')).toEqual({
      asked: ['fit'],
      outcome: 'subscribed',
      told: [
        ['tx', { text: 'fit' }],
        ['rx', { text: 'fit' }],
      ],
    });
    expect(await changed('unfit', 'fit')).toEqual({
      asked: [],
      outcome: ProtocolCode.PAYLOAD_INVALID,
      told: [
        ['tx', { text: 'unfit' }],
        ['rx', { text: 'unfit' }],
      ],
    });
  });

  test('two protobuf requests are the same when what they write differs by the order of their maps alone', async () => {
    // each request read from its bytes, so its maps are filled in their order
    for (const [one, other, isSame] of [
      // a map, then one in a message, in a map's message and in a group
      [
        '82 01 05 0A 01 61 10 01 82 01 05 0A 01 62 10 02',
        '82 01 05 0A 01 62 10 02 82 01 05 0A 01 61 10 01',
        true,
      ],
      [
        '1A 10 82 01 05 0A 01 61 10 01 82 01 05 0A 01 62 10 02',
        '1A 10 82 01 05 0A 01 62 10 02 82 01 05 0A 01 61 10 01',
        true,
      ],
      [
        '62 15 0A 01 78 12 10 82 01 05 0A 01 61 10 01 82 01 05 0A 01 62 10 02',
        '62 15 0A 01 78 12 10 82 01 05 0A 01 62 10 02 82 01 05 0A 01 61 10 01',
        true,
      ],
      [
        '6B 82 01 05 0A 01 61 10 01 82 01 05 0A 01 62 10 02 6C',
        '6B 82 01 05 0A 01 62 10 02 82 01 05 0A 01 61 10 01 6C',
        true,
      ],
      // each key's value the other's
      [
        '82 01 05 0A 01 61 10 01 82 01 05 0A 01 62 10 02',
        '82 01 05 0A 01 61 10 02 82 01 05 0A 01 62 10 01',
        false,
      ],
      // a field of its own presence, and a message, left unset or set to what they are by default
      ['', '70 00', false],
      ['', '1A 00', false],
      // a field its message does not declare
      ['10 01', '10 01 F8 07 01', false],
      ['10 01 F8 07 01', '10 01 F8 07 01', true],
    ] as const) {
      expect(await isJoined(ProbeSchema, [one, other]), `${one} and ${other}`).toBe(isSame);
    }
  });

  test('two doubles of two requests are the same when their bits are', async () => {
    for (const [one, other, isSame] of [
      ['11 00 00 00 00 00 00 F8 7F', '11 00 00 00 00 00 00 F8 7F', true],
      ['11 00 00 00 00 00 00 00 80', '11 00 00 00 00 00 00 00 00', false],
    ] as const) {
      expect(await isJoined(ValueSchema, [one, other]), `${one} and ${other}`).toBe(isSame);
    }
  });

  test('a double of minus zero and one of zero with no presence are two requests, the first alone written', async () => {
    expect(await isJoined(DoubleValueSchema, ['09 00 00 00 00 00 00 00 80', ''])).toBe(false);
  });
});
