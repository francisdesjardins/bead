// ── Debugging service ─────────────────────────────────────────────────────────

// The service a debugging point offers (debugging 14.7, 14.8; decision 0065), on whichever server it
// is given: what answers it.

// dependencies

import type { IClock } from '../runtime/clock';
import type { JsonValue } from '../envelope/payloads';
import { createServiceServer, type IServiceServer } from '../service/server';
import type { IDebugSourcesInternal } from './debug-sources';
import { createDebugWatches } from './debug-watches';
import { DEBUGGING_PROTOCOL, DebuggingFailures, DebuggingProcedures } from './debugging-procedures';

// interfaces

/** The debugging service of a set of sources. */
export interface IDebuggingService {
  /** Lets go of what a connection that closed was reading. */
  closed(connectionHandle: string): void;
  readonly server: IServiceServer<typeof DebuggingProcedures>;
}

// helpers

/** The text a source gives as its metrics; none for one that has none, or whose own throws. */
const expositionOf = (sources: IDebugSourcesInternal, asked: JsonValue): string | null => {
  const id = (asked as { readonly source?: JsonValue } | null)?.source;
  const found = sources.list().find((registered) => {
    return registered.id === id;
  });

  try {
    return found?.source.exposition()?.toWellFormed() ?? null;
  } catch {
    return null;
  }
};

// definition

/** The service of `sources`, its watches on `clock`; its server is offered by who made it. */
export const createDebuggingService = (
  sources: IDebugSourcesInternal,
  clock: IClock
): IDebuggingService => {
  const watches = createDebugWatches(sources, clock);
  const server = createServiceServer(DebuggingProcedures);

  server.on('pull', ({ connectionHandle }, response) => {
    const pulled = watches.pull(connectionHandle);

    if (pulled === undefined) {
      return response(null, DebuggingFailures.of('TOO_MANY_WATCHES'));
    }

    return response({
      dropped: pulled.dropped,
      protocol: DEBUGGING_PROTOCOL,
      records: pulled.records,
      sources: sources.list().map(({ id, source: { name, side } }) => {
        return { id, name: name.toWellFormed(), side };
      }),
      watch: pulled.watch,
    });
  });
  server.on('exposition', ({ payload }, response) => {
    return response({ text: expositionOf(sources, payload) });
  });

  return Object.freeze({
    closed: (connectionHandle: string) => {
      watches.end(connectionHandle);
    },
    server,
  });
};
