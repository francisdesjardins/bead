// ── changed ──────────────────────────────────────────────────────────────────

// dependencies

import { resolver } from '../demo.resolver';

// definition

/** Subscribes to a signal, which carries nothing: its subscriber reads what changed. */
export const changed = resolver.changed(() => {
  return (_request, response) => {
    response.registerNotification();

    return response('');
  };
});
