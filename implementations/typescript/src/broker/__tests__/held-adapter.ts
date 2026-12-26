import { createPromise } from '../../runtime/create-promise';
import type { IBrokerAdapter } from '../../transport/types';

/**
 * `adapter`, whose start waits for the test's release and ends by its signal, as every adapter's
 * does, and which notes in `asked` its start and each topic its participant subscribes and publishes
 * to.
 */
export const heldStartOf = (adapter: IBrokerAdapter) => {
  const asked: string[] = [];
  const gate = Promise.withResolvers<void>();
  const held = Object.assign(Object.create(adapter) as IBrokerAdapter, {
    publish: (publication: Parameters<IBrokerAdapter['publish']>[0]) => {
      asked.push(`publish ${publication.topic.join('/')}`);

      return adapter.publish(publication);
    },
    start: async (options?: Parameters<IBrokerAdapter['start']>[0]) => {
      asked.push('start');
      await createPromise(
        (resolve) => {
          void gate.promise.then(resolve);
        },
        { signal: options?.signal }
      );
      await adapter.start(options);
    },
    subscribe: (
      topic: Parameters<IBrokerAdapter['subscribe']>[0],
      options?: Parameters<IBrokerAdapter['subscribe']>[1]
    ) => {
      asked.push(`subscribe ${topic.join('/')}`);

      return adapter.subscribe(topic, options);
    },
  });

  return { asked, held, release: gate.resolve };
};
