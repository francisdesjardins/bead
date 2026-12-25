// ── Demo procedures, offered ──────────────────────────────────────────────────

// What the demo's servers answer, the same in Node and in a Web Worker: nothing here, nor in the
// resolvers, reads a file, a socket or `node:crypto`, so the worker's server offers what Node's does.

// dependencies

import type { IMetricsRegistry } from '../src/router/shared/metrics-registry';
import type { IServer, IServerTransportLike } from '../src/server/types';
import { createServiceServer } from '../src/service/service';
import { createCounter } from './counter';
import type { IDemoDependencies, IIdentityDependencies } from './dependencies';
import { SignUpServer } from './generated/demo/v1/sign_up_bead';
import { DemoProcedures, IdentityProcedures } from './procedures';
import { demoResolversOf, demoServerOptionsOf } from './resolvers/demo';
import { identityResolversOf } from './resolvers/identity';
import { signUpResolversOf } from './resolvers/sign-up';

// constants

/**
 * How long a connection may stay silent before it is closed, whatever its calls present: a page that
 * stays reads the server's statistics, so only a page gone without a word, a tab closed before it
 * could say so, falls silent this long.
 */
export const SILENCE_MILLISECONDS = 120_000;

/** One for every server of the process, whichever transport a change comes by. */
const COUNTER = createCounter();

// definition

/**
 * The demo's procedures, and its sign-up service, on one server: each transport's server has its
 * own router, which verifies the token each call presents with the credentials it was given, so the
 * procedures are offered on each. `metricsRegistry` is the registry the server counts into, which
 * `metrics` reads.
 */
export const offer = <Transport extends IServerTransportLike>(
  server: IServer<Transport>,
  metricsRegistry: IMetricsRegistry
): void => {
  const dependencies: IDemoDependencies = { counter: COUNTER, metricsRegistry, server };
  const demo = createServiceServer(DemoProcedures, demoServerOptionsOf(dependencies));
  const demoResolvers = demoResolversOf(dependencies, demo);

  demo.on('ask', demoResolvers.ask);
  demo.on('burst', demoResolvers.burst);
  demo.on('changed', demoResolvers.changed);
  demo.on('counter', demoResolvers.counter);
  demo.on('download', demoResolvers.download);
  demo.on('fail', demoResolvers.fail);
  demo.on('increment', demoResolvers.increment);
  demo.on('logout', demoResolvers.logout);
  demo.on('metrics', demoResolvers.metrics);
  demo.on('read', demoResolvers.read);
  demo.on('slow', demoResolvers.slow);
  demo.on('stats', demoResolvers.stats);
  demo.on('upload', demoResolvers.upload);
  demo.on('whoami', demoResolvers.whoami);
  demo.offer(server);

  COUNTER.follow(async (value) => {
    await Promise.all([
      // one key for the counter: queued for a paced subscriber, the latest replaces the others
      demo.notify.counter(value, { key: 'counter' }),
      demo.notify.changed(''),
    ]);
  });

  const signUp = new SignUpServer({});

  signUp.on('signUp', signUpResolversOf(dependencies, signUp).signUp);
  signUp.offer(server);
};

/**
 * The identity provider, as a procedure of its own for a server with no HTTP beside it, the one in
 * a worker: a role in, a token out, no session needed.
 */
export const offerIdentity = <Transport extends IServerTransportLike>(
  server: IServer<Transport>,
  key: Promise<CryptoKey>
): void => {
  const dependencies: IIdentityDependencies = { key };
  const identity = createServiceServer(IdentityProcedures);

  identity.on('token', identityResolversOf(dependencies, identity).token);
  identity.offer(server);
};
