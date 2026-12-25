// ── Demo dependencies ────────────────────────────────────────────────────────

// dependencies

import type { IMetricsRegistry } from '../src/router/shared/metrics-registry';
import type { IServer } from '../src/server/types';
import type { ICounter } from './counter';

// interfaces

/** What the demo's resolvers are given, made in `offer.ts` for each server. */
export interface IDemoDependencies {
  readonly counter: ICounter;
  /** The registry the server counts into. */
  readonly metricsRegistry: IMetricsRegistry;
  /** The server the resolvers answer on. */
  readonly server: Pick<IServer, 'gauges' | 'health' | 'router'>;
}

/** What the identity provider's resolver is given. */
export interface IIdentityDependencies {
  /** What it signs its tokens with. */
  readonly key: Promise<CryptoKey>;
}
