// ── Demo worker ───────────────────────────────────────────────────────────────

// The demo's server, in a Web Worker: the page's own, with no backend — its procedures, and the
// identity provider as one of them, its key drawn here and gone with the worker. It listens first,
// as its script runs, so the connect the page posted as it built the worker is not lost.
//
// Shared, it is one server for every tab of the site, each tab a client of its own: a shared worker
// hears each tab on a port, and each connect a tab posts on it reaches the server as a dedicated
// worker's would. The counter, the key and the subscriptions are then the tabs' together.

// dependencies

import { createMetricsRegistry } from '../src/debug/metrics-registry';
import { createWorkerServer } from '../src/worker/worker-server';
import type {
  IWorkerMessageEventLike,
  IWorkerScopeLike,
} from '../src/worker/worker-transport-server';
import { offer, offerIdentity, SILENCE_MILLISECONDS } from './offer';
import { credentialsOf, drawSecret, keyOf } from './token';

// interfaces

// the part of a shared worker's scope read here, which the page's own types leave out
interface ISharedScopeLike {
  addEventListener(type: 'connect', listener: (event: Event) => void): void;
}

// helpers

/** The scope a shared worker's tabs make together: what any of them posts, heard as one. */
const sharedScopeOf = (worker: ISharedScopeLike): IWorkerScopeLike => {
  const listeners = new Set<(event: IWorkerMessageEventLike) => void>();

  worker.addEventListener('connect', (event) => {
    const [tab] = (event as MessageEvent).ports;

    tab?.addEventListener('message', (message) => {
      for (const listener of listeners) {
        listener(message);
      }
    });
    tab?.start();
  });

  return {
    addEventListener: (_type, listener) => {
      listeners.add(listener);
    },
    removeEventListener: (_type, listener) => {
      listeners.delete(listener);
    },
  };
};

// definition

// a shared worker hears its tabs by `connect`, a dedicated one on its own scope
const scope = 'onconnect' in self ? sharedScopeOf(self) : self;
// drawn at random, as nothing gives the worker a key
const secret = drawSecret();
// what the worker's server counts, which its `stats` reads
const metricsRegistry = createMetricsRegistry();
// a tab closed before it said so leaves a port that never tells: its silence closes it
const server = createWorkerServer({
  connectionInactivityTimeout: SILENCE_MILLISECONDS,
  credentials: credentialsOf(secret),
  metricsRegistry,
  transport: { scope },
});

void server.transport.start();
offer(server, metricsRegistry);
offerIdentity(server, keyOf(secret));
