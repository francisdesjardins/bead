// ── The demo's resolvers ─────────────────────────────────────────────────────

// dependencies

import type {
  IServiceOutbound,
  ServiceResolvers,
  ServiceServerOptions,
} from '../../src/service/service';
import type { IDemoDependencies } from '../dependencies';
import type { DemoProcedures } from '../procedures';
import { ask } from './demo/ask';
import { burst } from './demo/burst';
import { changed } from './demo/changed';
import { counter } from './demo/counter';
import { download } from './demo/download';
import { fail } from './demo/fail';
import { increment } from './demo/increment';
import { logout } from './demo/logout';
import { metrics } from './demo/metrics';
import { read } from './demo/read';
import { slow } from './demo/slow';
import { stats } from './demo/stats';
import { upload } from './demo/upload';
import { whoami } from './demo/whoami';

// definition

/** The options of the demo's server: its hook `writer` admits a call whose session may write. */
export const demoServerOptionsOf = (
  _dependencies: IDemoDependencies
): ServiceServerOptions<typeof DemoProcedures>[0] => {
  return {
    admissions: {
      writer: {
        // * by the token's claims as the server verified them, never by the payload; a call in no
        // session is refused alike
        admits: ({ session }) => {
          const scope = (session?.data as { scope?: unknown } | undefined)?.scope;

          return typeof scope === 'string' && scope.split(' ').includes('write');
        },
        detail: 'a write needs a token whose scope holds write',
      },
    },
  };
};

/** The resolvers of the demo, a file a procedure. */
export const demoResolversOf = (
  dependencies: IDemoDependencies,
  demo: IServiceOutbound<typeof DemoProcedures>
): ServiceResolvers<typeof DemoProcedures> => {
  return {
    ask: ask(dependencies, demo),
    burst: burst(dependencies, demo),
    changed: changed(dependencies, demo),
    counter: counter(dependencies, demo),
    download: download(dependencies, demo),
    fail: fail(dependencies, demo),
    increment: increment(dependencies, demo),
    logout: logout(dependencies, demo),
    metrics: metrics(dependencies, demo),
    read: read(dependencies, demo),
    slow: slow(dependencies, demo),
    stats: stats(dependencies, demo),
    upload: upload(dependencies, demo),
    whoami: whoami(dependencies, demo),
  };
};
