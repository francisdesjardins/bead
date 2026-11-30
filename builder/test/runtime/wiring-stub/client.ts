// ── The client over any transport, stood in for ───────────────────────────────

// A client over a broker's transport that never opens, its dispose recorded.

// dependencies

import { clientOf, type ILabelled } from './record.ts';

// definition

export const createClient = <Transport>(
  layers: { readonly transport: Transport },
  options?: ILabelled
): ReturnType<typeof clientOf> & { readonly transport: Transport } => {
  return { ...clientOf(options?.label ?? 'client'), transport: layers.transport };
};
