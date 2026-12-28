import { expect, test } from '@playwright/test';
import { WebSocketServer } from 'ws';
import type { IServerOptions, ServerSessionsGiven } from '../server-types';
import { createHTTPServer } from '../http/http-server';
import { createSessionManager } from '../credentials/session-manager';
import { createWebSocketServer } from '../websocket/websocket-server';
import { createWorkerServer } from '../worker/worker-server';
import { noop } from '../runtime/noop';

// helpers

/** Each facade, given its one `sessions`. */
const FACADES = [
  [
    'http',
    (sessions: ServerSessionsGiven) => {
      return createHTTPServer({ sessions });
    },
  ],
  [
    'webSocket',
    (sessions: ServerSessionsGiven) => {
      return createWebSocketServer({ sessions, transport: { WebSocketServer } });
    },
  ],
  [
    'worker',
    (sessions: ServerSessionsGiven) => {
      return createWorkerServer({
        sessions,
        transport: { scope: { addEventListener: noop, removeEventListener: noop } },
      });
    },
  ],
] as const;

const DEFAULTS = {
  connectionInactivityTimeout: 33,
  sessionInactivityTimeout: 47,
} as const satisfies IServerOptions['sessions'];

// definition

test("takes a facade's sessions as their defaults, or as what builds them", async () => {
  for (const [name, serve] of FACADES) {
    await using defaulted = serve(DEFAULTS);
    const stored = defaulted.sessions.set({
      ...defaulted.sessions.create('type=MEMORY;ip=local;ordinal=1'),
      connectionInactivityTimeout: undefined,
      sessionInactivityTimeout: undefined,
    });

    expect(stored, name).toMatchObject(DEFAULTS);

    const built: unknown[] = [];
    await using given = serve(({ clock }) => {
      const sessions = createSessionManager({ clock });

      built.push(sessions);

      return sessions;
    });

    expect(built, name).toEqual([given.sessions]);
  }
});
