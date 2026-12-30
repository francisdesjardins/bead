// ── The panel's port to a server ──────────────────────────────────────────────

// The panel's source for a server (decision 0065): a port as the background's is, over a Bead client
// of the server's debugging point (debugging 14). It pulls until it is closed and says each answer in the
// words a page's hook uses, so the panel reads one or the other alike.

// dependencies

import {
  DEBUGGING_PROTOCOL,
  DebuggingFailures,
  DebuggingProcedures,
} from '../src/debug/debugging-procedures';
import { createServiceClient } from '../src/service/client';
import { createWebSocketClient } from '../src/websocket/websocket-client';
import type { IHostPort, IServerTarget } from './host';
import type {
  ActivityRecord,
  BackgroundMessage,
  ICallRecord,
  IErrorRecord,
  ISourceRecord,
  PanelMessage,
} from './messages';

// interfaces

/** A record of a call as a debugging point writes it: its error without a name. */
type WrittenCall = Omit<ICallRecord, 'error'> & {
  error?: Partial<IErrorRecord> & { outcome?: string };
};

/** What a pull answers (debugging 14.7). */
interface IPullAnswer {
  dropped: number;
  protocol: number;
  records: readonly (Exclude<ActivityRecord, ICallRecord> | WrittenCall)[];
  sources: readonly Pick<ISourceRecord, 'id' | 'name' | 'side'>[];
  watch: number;
}

// constants

/** How long the panel waits between two pulls, in milliseconds, once it read all there was. */
const PULL_MILLISECONDS = 250;

/** The records of a full answer, behind which more wait (debugging 14.9). */
const FULL_ANSWER = 1_000;

/** The names a page's errors have, by the outcome a point tells of each (debugging 14.4). */
const NAMES: Readonly<Record<string, string>> = Object.freeze({
  cancelled: 'CancelError',
  closed: 'DisconnectError',
  timeout: 'TimeoutError',
});

/**
 * No end to a wait: a server held at a breakpoint answers once it goes on. One gone behind a tunnel that
 * closed nothing is waited for too, since a browser's WebSocket cannot ping.
 */
const WAITS_ON = Object.freeze({ timeout: Number.POSITIVE_INFINITY });

/** The loopback, by its address: a point started where its application says nothing listens there. */
const HOST = '127.0.0.1';

// helpers

/** A record as the panel reads one: an error named as the hook names it. */
const activityOf = (record: IPullAnswer['records'][number]): ActivityRecord => {
  if (record.kind !== 'call') {
    return record;
  }

  const { error, ...step } = record;

  return error === undefined
    ? step
    : {
        ...step,
        error: {
          ...error,
          message: error.message ?? '',
          name: error.code === undefined ? (NAMES[error.outcome ?? ''] ?? 'Error') : 'FailureError',
        },
      };
};

const reasonOf = (error: unknown): string => {
  if (DebuggingFailures.is(error, 'TOO_MANY_WATCHES')) {
    return 'the server is watched by as many tools as it takes';
  }

  return error instanceof Error ? error.message : 'the server is gone';
};

// definition

/**
 * A port to the debugging point `target` names. What closes it, a token the point refuses among it,
 * is told to its `onDisconnect`, after why to `onFailure`.
 */
export const createServerPort = (
  { port, token }: IServerTarget,
  { onFailure }: { onFailure: (reason: string) => void }
): IHostPort => {
  const client = createWebSocketClient({
    accessToken: () => {
      return token;
    },
  });
  const { request } = createServiceClient(DebuggingProcedures, client);
  const heard = new Set<(message: unknown) => void>();
  const closed = new Set<() => void>();
  let isEnded = false;
  let sourcesTold = '';
  let ids: readonly number[] = [];
  let watch: number | undefined;
  let next: ReturnType<typeof setTimeout> | undefined;
  let isReading = false;

  const tell = (message: BackgroundMessage): void => {
    heard.forEach((listener) => {
      listener(message);
    });
  };

  const end = (): boolean => {
    if (isEnded) {
      return false;
    }

    isEnded = true;
    clearTimeout(next);
    client[Symbol.asyncDispose]().catch(() => {});

    return true;
  };

  const fail = (error: unknown): void => {
    if (end()) {
      onFailure(reasonOf(error));
      closed.forEach((listener) => {
        listener();
      });
    }
  };

  const hear = (answer: IPullAnswer): void => {
    if (answer.protocol !== DEBUGGING_PROTOCOL) {
      throw new Error(`the server speaks protocol ${String(answer.protocol)} of its own`);
    }

    // * another watch: what the server told between the two is missing, as a page's reload leaves it
    if (watch !== undefined && watch !== answer.watch) {
      tell({ type: 'page-gone' });
      tell({ type: 'page-connected' });
    }

    watch = answer.watch;

    const sources = JSON.stringify(answer.sources);

    if (sources !== sourcesTold) {
      sourcesTold = sources;
      ids = answer.sources.map(({ id }) => {
        return id;
      });
      tell({
        sources: answer.sources.map(({ id, name, side }) => {
          return { id, name, protocol: 1, side };
        }),
        type: 'sources',
      });
    }

    if (answer.records.length > 0 || answer.dropped > 0) {
      tell({ dropped: answer.dropped, records: answer.records.map(activityOf), type: 'records' });
    }
  };

  const pull = async (): Promise<void> => {
    const answer = (await request.pull({}, WAITS_ON)) as unknown as IPullAnswer;

    if (isEnded) {
      return;
    }

    if (watch === undefined) {
      tell({ type: 'page-connected' });
    }

    hear(answer);
    // ! armed once the answer came, never by an interval: a server slower than the pace is asked once
    // at a time
    next = setTimeout(keepPulling, answer.records.length >= FULL_ANSWER ? 0 : PULL_MILLISECONDS);
  };

  const keepPulling = (): void => {
    pull().catch(fail);
  };

  // ! one at a time, a source after another: the panel asks each second while Metrics shows, and a server
  // held answers none, so what waits would pass the calls a connection takes and close it
  const readExpositions = async (): Promise<void> => {
    if (isReading) {
      return;
    }

    isReading = true;

    const expositions: { source: number; text: string | null }[] = [];

    for (const source of ids) {
      const { text } = (await request.exposition({ source }, WAITS_ON)) as { text: string | null };

      expositions.push({ source, text });
    }

    isReading = false;
    tell({ expositions, type: 'expositions' });
  };

  const start = async (): Promise<void> => {
    await client.connect({ host: HOST, port });
    client.transport.on('close', () => {
      fail(new Error('the server is gone'));
    });
    await pull();
  };

  return {
    disconnect: () => {
      end();
    },
    onDisconnect: (listener) => {
      closed.add(listener);
    },
    onMessage: (listener) => {
      heard.add(listener);
    },
    postMessage: (message) => {
      // the panel's greeting has no meaning for a server, and is what it says first
      const { type } = message as PanelMessage | { type: 'panel' };

      switch (type) {
        case 'panel':
          start().catch(fail);
          break;
        case 'read-expositions':
          readExpositions().catch(fail);
          break;
        case 'read-participants':
          // a participant's levels are not among what a point tells
          tell({ inspections: [], type: 'participants' });
          break;
        case 'hello':
        case 'unwatch':
        case 'watch':
          // * what the background says to a page; a server is watched while this port pulls
          break;
      }
    },
  };
};
