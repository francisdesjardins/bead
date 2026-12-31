// ── Transcoding service ───────────────────────────────────────────────────────

// The `Transcoding` service of `spec/transcoding.proto`, served as `spec/transcoding.json`'s
// `service` states each procedure, on a server whose in-memory transport is joined, and a gateway of
// its route table in front of it: what the conformance's exchanges and the gateway's tests call.

// dependencies

import { createServer as createNodeServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { EnvelopeKind, FailureScope } from '../../envelope/constants';
import { createServer } from '../../server';
import { joinTransports } from '../../transport/joined-transport-server';
import { createMemoryTransportServer } from '../../memory/memory-transport-server';
import { createHTTPGateway, type IHTTPGateway, type IHTTPGatewayOptions } from '../http-gateway';
import { HTTP_PROBLEM_TYPES, HTTP_ROUTES, OPENAPI_DOCUMENT } from './generated/bead_http';
import { TranscodingFailures, TranscodingServer } from './generated/transcoding_bead';

// interfaces

/** A gateway in front of a server of the service, and the counts its exchanges wait on. */
export interface ITranscodingFixture extends AsyncDisposable {
  /**
   * The calls of `hang` its resolver took, and those that ended cancelled; the calls of `require`
   * its resolver took, and the errors its server reported.
   */
  readonly counts: { cancelled: number; hanging: number; reported: number; requires: number };
  readonly gateway: IHTTPGateway;
  /** The in-memory transport its gateway's connections cross. */
  readonly memory: ReturnType<typeof createMemoryTransportServer>;
  /** The gateway's own listener's port, on 127.0.0.1. */
  readonly port: number;
  /** The detail of each command of `ask` that failed, in their order. */
  readonly refused: string[];
  readonly server: ReturnType<typeof createServer>;
  /** Notifies each subscriber of `watch` with `remaining`, as its server's service does. */
  readonly watched: (remaining: number) => Promise<void>;
}

// constants

/** The value of `authorization` the server's `ELSEWHERE` verifier takes, and the session it names. */
export const GOOD_CREDENTIAL = 'Bearer good';
export const SESSION = 'ada';

// how long `cancels` waits for the cancels it is asked for at most
const CANCELS_PATIENCE = 1_000;

// how long `ticks` waits for its notifications to leave before it ends its subscription, at most
const TICKS_PATIENCE = 5_000;

// definition

/**
 * A server of the `Transcoding` service, its in-memory transport joined, and a gateway of its route
 * table listening on 127.0.0.1 in front of it, of `options` beside the transport, the document, the
 * problem types and the table beadc wrote, unless `options` gives one.
 */
export const startTranscoding = async (
  options: Omit<IHTTPGatewayOptions, 'routes' | 'transport'> &
    Partial<Pick<IHTTPGatewayOptions, 'routes'>> = {}
): Promise<ITranscodingFixture> => {
  const memory = createMemoryTransportServer();
  const server = createServer(
    { transport: joinTransports([memory]) },
    {
      credentials: {
        verify: (carried) => {
          if (carried === 'Bearer reader') {
            return { id: 'reader' };
          }

          return carried === GOOD_CREDENTIAL ? { id: SESSION } : undefined;
        },
      },
    }
  );
  const counts = { cancelled: 0, hanging: 0, reported: 0, requires: 0 };
  const refused: string[] = [];
  const service = new TranscodingServer({
    admissions: {
      writer: {
        admits: ({ session }) => {
          const identifier = session?.identifier;

          return identifier !== undefined && 'id' in identifier && identifier.id === SESSION;
        },
        detail: 'writers alone',
      },
    },
  });
  // * the notifications the server sent, by connection, and the cancels it received, heard on its
  // router's trace: a subscription ended by its service's failure drops what its queue still holds
  // (spec 11.7), so `ticks` ends its own once its notifications left, or its client cancelled it
  const sent = new Map<string, { cancelled: boolean; notifications: number }>();
  const changed = new Set<() => void>();

  server.router.on('debug', ({ connectionHandle, direction, header }) => {
    const isSent = direction === 'tx' && header.kind === EnvelopeKind.NOTIFICATION;

    if (!isSent && (direction !== 'rx' || header.kind !== EnvelopeKind.CANCEL)) {
      return;
    }

    const outgoing = sent.get(connectionHandle) ?? { cancelled: false, notifications: 0 };

    if (isSent) {
      outgoing.notifications += 1;
    } else {
      outgoing.cancelled = true;
    }

    sent.set(connectionHandle, outgoing);

    for (const wake of changed) {
      wake();
    }
  });

  // until `count` notifications left on a connection, its client cancelled, or its patience ran:
  // past it, it ends the subscription as it would have
  const untilSent = async (connectionHandle: string, count: number): Promise<void> => {
    const deadline = Date.now() + TICKS_PATIENCE;

    for (;;) {
      const outgoing = sent.get(connectionHandle);

      if (
        outgoing?.cancelled === true ||
        (outgoing?.notifications ?? 0) >= count ||
        Date.now() >= deadline
      ) {
        return;
      }

      const woken = Promise.withResolvers<void>();
      const timer = setTimeout(woken.resolve, deadline - Date.now());

      changed.add(woken.resolve);
      await woken.promise;
      changed.delete(woken.resolve);
      clearTimeout(timer);
    }
  };

  service.on('echo', (request, response) => {
    return response(request.payload);
  });
  service.on('echoEdges', (request, response) => {
    return response(request.payload);
  });
  service.on('getBook', (request, response) => {
    const { name, revision } = request.payload;

    return response({ name, pages: revision, title: 'A tale' });
  });
  service.on('listBooks', (request, response) => {
    const { parent } = request.payload;

    return response({
      books: [
        { name: `${parent}/books/a`, title: 'A' },
        { name: `${parent}/books/b`, title: 'B' },
      ],
    });
  });
  service.on('updateBook', (request, response) => {
    return response(request.payload);
  });
  service.on('archiveBook', (_request, response) => {
    return response({});
  });
  service.on('listOperations', (request, response) => {
    return response({ operations: [{ done: false, name: `${request.payload.name}/a` }] });
  });
  service.on('getOperation', (request, response) => {
    return response({ done: true, name: request.payload.name });
  });
  service.on('judge', (_request, response) => {
    return response({});
  });
  service.on('ticks', async (request, response) => {
    const { connectionHandle, payload } = request;
    const caller = service.to(connectionHandle);
    const before = sent.get(connectionHandle)?.notifications ?? 0;

    await response({ ticks: payload.from });

    for (let remaining = payload.from - 1; remaining >= 0; remaining -= 1) {
      await caller.notify.ticks({ remaining });
    }

    // * the subscription ends with the service's own failure, on its call id, once its
    // notifications left its queue
    await untilSent(connectionHandle, before + payload.from);
    await server.router.dropSubscriptions(connectionHandle, {
      code: 2,
      detail: '',
      scope: FailureScope.APPLICATION,
    });
  });
  service.on('watch', (_request, response) => {
    return response({});
  });
  service.on('raw', (request, response) => {
    return response(request.payload);
  });
  service.on('text', (request, response) => {
    return response(request.payload);
  });
  service.on('json', (request, response) => {
    return response(request.payload);
  });
  service.on('fail', (request, response) => {
    const { detail } = request.payload;

    // * a detail of `unlisted` asks a failure of the catalogue that `fail` does not list, which a cast
    // alone reaches
    const name = (detail === 'unlisted' ? 'COUNTED' : 'REFUSED') as 'REFUSED';

    return response(null, TranscodingFailures.of(name, detail));
  });
  service.on('whoAmI', (request, response) => {
    const identifier = request.session?.identifier;

    return response({
      session: identifier !== undefined && 'id' in identifier ? identifier.id : '',
    });
  });
  service.on('ask', async (request, response) => {
    let code = 0;

    try {
      await service.to(request.connectionHandle).command.answer({});
    } catch (error) {
      const failed = error as { code?: number; detail?: string };

      code = failed.code ?? 0;
      refused.push(failed.detail ?? '');
    }

    await response({ code });
  });
  service.on('hang', (request) => {
    counts.hanging += 1;
    request.signal.addEventListener('abort', () => {
      counts.cancelled += 1;
    });

    return new Promise(() => {});
  });
  service.on('cancels', async (request, response) => {
    const until = performance.now() + CANCELS_PATIENCE;

    while (counts.cancelled < request.payload.atLeast && performance.now() < until) {
      await sleep(5);
    }

    return response({ count: counts.cancelled });
  });
  service.on('require', (request, response) => {
    counts.requires += 1;

    // * a Needs of no field where none is set, which its codec refuses to write (spec 17.9.7)
    return response(request.payload.needs ?? {});
  });
  service.on('getNeeds', (request, response) => {
    return response(request.payload);
  });
  service.on('updateNeeds', (request, response) => {
    return response(request.payload.needs ?? {});
  });
  server.router.on('error', () => {
    counts.reported += 1;
  });
  service.offer(server);
  await memory.start();

  const gateway = createHTTPGateway({
    createServer: (listener) => {
      return createNodeServer(listener);
    },
    document: OPENAPI_DOCUMENT,
    problemTypes: HTTP_PROBLEM_TYPES,
    routes: HTTP_ROUTES,
    ...options,
    transport: memory,
  });
  const { port } = await gateway.start({ address: '127.0.0.1' });

  return {
    counts,
    gateway,
    memory,
    port,
    refused,
    server,
    watched: async (remaining) => {
      await service.notify.watch({ remaining });
    },
    [Symbol.asyncDispose]: async () => {
      await gateway.stop();
      await server[Symbol.asyncDispose]();
    },
  };
};
