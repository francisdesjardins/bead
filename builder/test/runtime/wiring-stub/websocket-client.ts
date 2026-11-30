// ── The WebSocket client, stood in for ────────────────────────────────────────

// A client that never opens, its dispose recorded.

// dependencies

import { clientOf, type ILabelled } from './record.ts';

// definition

export const createWebSocketClient = (options?: ILabelled): ReturnType<typeof clientOf> => {
  return clientOf(options?.label ?? 'webSocket client');
};
