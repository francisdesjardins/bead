// ── read ─────────────────────────────────────────────────────────────────────

// dependencies

import { resolver } from '../demo.resolver';

// definition

export const read = resolver.read(({ counter }) => {
  return (_request, response) => {
    return response(counter.read());
  };
});
