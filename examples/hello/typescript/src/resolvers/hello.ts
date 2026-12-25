// ── Hello's resolvers ────────────────────────────────────────────────────────

// dependencies

import type {
  HelloOutbound,
  HelloResolvers,
  HelloServerOptions,
} from '../../generated/hello/v1/hello_bead.ts';
import type { IDependencies } from '../dependencies.ts';
import { countDown } from './hello/count-down.ts';
import { sayHello } from './hello/say-hello.ts';

// definition

/** The options of Hello's server: its hook admits to `countDown` a connection `sayHello` greeted. */
export const helloServerOptionsOf = ({ greeted }: IDependencies): HelloServerOptions => {
  return {
    admissions: {
      greeted: {
        admits: ({ connectionHandle }) => {
          return greeted.has(connectionHandle);
        },
        detail: 'say hello first',
      },
    },
  };
};

/** The resolvers of Hello, a file a procedure. */
export const helloResolversOf = (
  dependencies: IDependencies,
  hello: HelloOutbound
): HelloResolvers => {
  return {
    sayHello: sayHello(dependencies, hello),
    countDown: countDown(dependencies, hello),
  };
};
