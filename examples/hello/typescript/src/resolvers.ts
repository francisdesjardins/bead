// ── Resolvers ────────────────────────────────────────────────────────────────

// HelloService's resolvers and its hook, as the TypeScript side answers them: the only code its
// server writes, beside the generated `HelloServer`.

// dependencies

import type { IServer } from '@francisdesjardins/bead/server';
import { HelloFailures, helloResolvers, HelloServer } from '../generated/hello/v1/hello_bead.ts';

// interfaces

/** What each resolver is given: the connections `sayHello` greeted, each until it closes. */
interface IDependencies {
  readonly greeted: Set<string>;
}

// constants

/** What `sayHello` asks a caller that gave no name. */
const QUESTION = 'What is your name?';

// helpers

const resolver = helloResolvers<IDependencies>();

/** Greets a name, asking its caller's by `askName` when it is given none. */
const sayHello = resolver.sayHello(({ greeted }, { to }) => {
  return async ({ connectionHandle, payload }, response) => {
    const name =
      payload.name === ''
        ? (await to(connectionHandle).command.askName({ question: QUESTION })).name
        : payload.name;

    if (name === '') {
      return response(null, HelloFailures.of('NAMELESS', 'nobody to greet'));
    }

    greeted.add(connectionHandle);

    return response({ greeting: `Hello, ${name}!` });
  };
});

/** Answers the ticks it will notify, then notifies them to its caller's connection alone. */
const countDown = resolver.countDown((_dependencies, { to }) => {
  return async ({ connectionHandle, payload }, response) => {
    const caller = to(connectionHandle);

    await response({ ticks: payload.from + 1 });

    for (let remaining = payload.from; remaining >= 0; remaining -= 1) {
      await caller.notify.countDown({ remaining });
    }
  };
});

// definition

/**
 * HelloService, offered on `server`: its hook admits to `countDown` a connection that `sayHello`
 * greeted. A count past 10 never reaches its resolver: its request's rule refuses it first.
 */
export const offerHello = (server: IServer): HelloServer => {
  const dependencies: IDependencies = { greeted: new Set() };
  const { greeted } = dependencies;
  const hello = new HelloServer({
    admissions: {
      greeted: {
        admits: ({ connectionHandle }) => {
          return greeted.has(connectionHandle);
        },
        detail: 'say hello first',
      },
    },
  });

  server.transport.on('close', (_wasClean, connectionHandle) => {
    greeted.delete(connectionHandle);
  });

  hello.on('sayHello', sayHello(dependencies, hello));
  hello.on('countDown', countDown(dependencies, hello));
  hello.offer(server);

  return hello;
};
