import { expect, test } from '@playwright/test';
import { resolversOf } from '../definers';
import {
  createServiceClient,
  type IServiceClient,
  type ServiceCommandResolvers,
} from '../service-client';
import {
  createServiceServer,
  type IServiceOutbound,
  type ServiceResolvers,
} from '../service-server';
import { connectWorker, GreeterFailures, GreeterProcedures } from './fixtures';

// constants

/** A request, one that notifies and a command, of the greeter's. */
const DESK_PROCEDURES = Object.freeze({
  clock: GreeterProcedures.clock,
  news: GreeterProcedures.news,
  sayHello: GreeterProcedures.sayHello,
});

// types

type DeskProcedures = typeof DESK_PROCEDURES;
type DeskOutbound = IServiceOutbound<DeskProcedures>;

/** What the desk's resolvers are given. */
interface IDependencies {
  readonly greeted: Set<string>;
  readonly weather: { readonly today: () => Promise<string> };
}

// helpers

const resolver = resolversOf<IDependencies>()(DESK_PROCEDURES);

// * no type written in any of them: each is inferred from its procedure
const sayHello = resolver.sayHello(({ greeted, weather }, { to }) => {
  return async ({ connectionHandle, payload }, response) => {
    if (payload === '') {
      return response(null, GreeterFailures.of('NOBODY_TO_GREET', 'a name is needed'));
    }

    const time = await to(connectionHandle).command.clock('what time is it?');

    greeted.add(payload);

    return response(`Hello, ${payload}! It is ${time}, ${await weather.today()}.`);
  };
});
const news = resolver.news((_dependencies, { notify }) => {
  return async ({ payload }, response) => {
    await response(payload);
    await notify.news(`more of ${payload}`);
  };
});
const clock = resolversOf<{ readonly zone: string }>()(DESK_PROCEDURES).clock(({ zone }) => {
  return ({ payload }, response) => {
    return response(`noon in ${zone}, you who ask ${payload}`);
  };
});

const deskResolversOf = (
  dependencies: IDependencies,
  desk: DeskOutbound
): ServiceResolvers<DeskProcedures> => {
  return { news: news(dependencies, desk), sayHello: sayHello(dependencies, desk) };
};

// definition

test.describe('resolversOf', () => {
  test('resolversOf gives a definer to each procedure, a command among them', () => {
    const definers = resolversOf()(GreeterProcedures);

    expect(Object.keys(definers).toSorted()).toEqual(Object.keys(GreeterProcedures).toSorted());

    for (const definer of Object.values(definers)) {
      expect(definer).toBeInstanceOf(Function);
    }

    expect(Object.isFrozen(definers)).toBe(true);
  });

  test('a definer gives back the resolver it was given', async () => {
    const written = () => {
      return () => {
        return Promise.resolve();
      };
    };

    for (const definer of Object.values(resolversOf()(DESK_PROCEDURES))) {
      expect((definer as (resolver: unknown) => unknown)(written)).toBe(written);
    }

    // * those above, made of their dependencies, answer over a server and its client
    await using connected = await connectWorker();
    const server = createServiceServer(DESK_PROCEDURES);
    const client = createServiceClient(DESK_PROCEDURES, connected.client);
    const greeted = new Set<string>();
    const resolvers = deskResolversOf(
      {
        greeted,
        weather: {
          today: () => {
            return Promise.resolve('sunny');
          },
        },
      },
      server
    );
    const heard = Promise.withResolvers<string>();

    server.on('sayHello', resolvers.sayHello);
    server.on('news', resolvers.news);
    server.offer(connected.server);
    client.on('clock', clock({ zone: 'Montreal' }, client));

    await expect(client.request.sayHello('Ada')).resolves.toBe(
      'Hello, Ada! It is noon in Montreal, you who ask what time is it?, sunny.'
    );
    await expect(client.request.sayHello('')).rejects.toMatchObject({ detail: 'a name is needed' });
    expect([...greeted]).toEqual(['Ada']);

    await client.notifications.news('today', heard.resolve);
    await expect(heard.promise).resolves.toBe('more of today');
  });

  test('refuses by type a resolver left out, one of the wrong side, other dependencies and an offer', () => {
    // each error is the compiler's; never run
    const refused = (
      dependencies: IDependencies,
      { client, desk }: { client: IServiceClient<DeskProcedures>; desk: DeskOutbound }
    ) => {
      // @ts-expect-error news is left out
      const missing: ServiceResolvers<DeskProcedures> = { sayHello: sayHello(dependencies, desk) };
      const mixed: ServiceResolvers<DeskProcedures> = {
        ...deskResolversOf(dependencies, desk),
        // @ts-expect-error a command is none of the server's
        clock: clock({ zone: 'Montreal' }, client),
      };
      const commands: ServiceCommandResolvers<DeskProcedures> = {
        clock: clock({ zone: 'Montreal' }, client),
        // @ts-expect-error a request is none of the client's
        sayHello: sayHello(dependencies, desk),
      };

      return [
        missing,
        mixed,
        commands,
        // @ts-expect-error the weather is missing
        sayHello({ greeted: new Set() }, desk),
        // @ts-expect-error a command's resolver is given a client side, not what a server sends
        clock({ zone: 'Montreal' }, desk),
        // @ts-expect-error a resolver offers nothing
        resolver.sayHello((_dependencies, { offer }) => {
          return () => {
            return Promise.resolve(offer);
          };
        }),
        resolver.news(() => {
          return (_request, response) => {
            // @ts-expect-error a failure the procedure does not list
            return response(null, GreeterFailures.of('TOO_LOUD', 'hush'));
          };
        }),
      ];
    };

    // * a command's resolver is given the class named, a generated client say
    const named = resolversOf<object, { readonly desk: 'named' }>()(DESK_PROCEDURES).clock(
      (_dependencies, { desk }) => {
        return (_request, response) => {
          return response(desk);
        };
      }
    );

    expect([refused, named]).toEqual([expect.any(Function), expect.any(Function)]);
  });
});
