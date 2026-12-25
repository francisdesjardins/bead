// ── Worker client ─────────────────────────────────────────────────────────────

// dependencies

import {
  createWorkerTransportClient,
  type IWorkerTransportClientOptions,
  type WorkerTransportClient,
} from '../transport/client/worker-transport-client';
import { createClient } from './client';
import type { IClient, IClientOptions } from './types';

export * from './client';

// interfaces

/** A worker client's options: the transport's, and the rest as a client takes them. */
export interface IWorkerClientOptions extends IClientOptions {
  /** The transport's options: the worker the server runs in, at least; its clock, every layer's. */
  transport: IWorkerTransportClientOptions;
}

// types

export type WorkerClient = IClient<WorkerTransportClient>;

// definition

/**
 * A client to a server in a Web Worker: {@link createClient} with a worker transport as its bottom
 * layer — a page's own server, with no backend, for a demo or a test.
 *
 * @example
 * import { createWorkerClient } from '@francisdesjardins/bead/worker-client';
 *
 * const client = createWorkerClient({ transport: { worker } });
 *
 * await client.connect();
 */
export const createWorkerClient = (options: IWorkerClientOptions): WorkerClient => {
  return createClient({ transport: createWorkerTransportClient(options.transport) }, options);
};
