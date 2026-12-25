// ── counter ──────────────────────────────────────────────────────────────────

// dependencies

import { resolver } from '../demo.resolver';

// definition

/** Subscribes to the counter's values, and answers the one it has. */
export const counter = resolver.counter((dependencies) => {
  return (_request, response) => {
    response.registerNotification();

    return response(dependencies.counter.read());
  };
});
