// ── The WebSocket transport server, stood in for ──────────────────────────────

// A transport that holds its port while it listens, which its server's dispose stops.

// dependencies

import { type ILabelled, type IListener, listenerOf } from './record.ts';

// definition

export const createWebSocketTransportServer = (_options: ILabelled): IListener => {
  return listenerOf();
};
