// ── The HTTP client, stood in for ─────────────────────────────────────────────

// A client that never opens, its dispose recorded.

// dependencies

import { clientOf, type ILabelled } from './record.ts';

// definition

export const createHTTPClient = (options?: ILabelled): ReturnType<typeof clientOf> => {
  return clientOf(options?.label ?? 'http client');
};
