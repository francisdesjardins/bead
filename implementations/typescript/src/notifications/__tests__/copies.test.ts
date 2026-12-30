import { expect, test } from '@playwright/test';
import { createRouterClient } from '../../router/router-client';
import { createPipedTransports } from '../../router/__tests__/fixtures';
import { createServiceManager } from '../../service/service-manager';
import type { IProcedure } from '../../router/types';
import { PAYLOAD_CODECS } from '../../envelope/payloads';

// helpers

const news: IProcedure = {
  procedureId: 5,
  procedureName: 'news',
  serviceId: 2,
  serviceRevision: 1,
};

/** A serializer of its own at each call. */
const words = () => {
  const { decode, encode } = PAYLOAD_CODECS.text;

  return {
    decode,
    decodeNotification: (payload: Uint8Array): string => {
      return decode(payload);
    },
    encode,
  };
};

// definition

test('a router takes any copy of a notification for the one it holds', async () => {
  const pipe = createPipedTransports({ connectionHandle: 'type=MEMORY;ip=local;ordinal=1' });
  using router = createRouterClient(pipe.client);
  const services = createServiceManager(router);
  const first = services.getNotification(news, { serializer: words() });
  const second = services.getNotification(news, { serializer: words() });

  expect(second).not.toBe(first);
  expect(router.hasNotification(second)).toBe(false);
  await router.registerNotification(second);
  expect([router.hasNotification(first), router.hasNotification(second)]).toEqual([true, true]);
  await expect(router.registerNotification(first)).rejects.toThrow(
    'news is already a registered notification'
  );
  // a request that subscribes a copy binds what the router holds: cancelled, never refused
  await expect(
    router.request(new Uint8Array(0), {
      options: { signal: AbortSignal.abort(new Error('left')), timeout: 1_000 },
      procedure: news,
      subscribes: second,
    })
  ).rejects.not.toThrow('is not the notification this router holds');
  // another manager's, of the same procedure, is another
  expect(
    router.hasNotification(
      createServiceManager(router).getNotification(news, { serializer: words() })
    )
  ).toBe(false);
  await router.unregisterNotification(second);
  expect(router.hasNotification(first)).toBe(false);
});
