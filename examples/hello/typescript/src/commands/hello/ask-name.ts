// ── askName ──────────────────────────────────────────────────────────────────

// dependencies

import { resolver } from '../hello.resolver.ts';

// definition

/** Answers the next name it was given, an empty one once none is left. */
export const askName = resolver.askName(({ names }) => {
  return (_request, response) => {
    return response({ name: names.shift() ?? '' });
  };
});
