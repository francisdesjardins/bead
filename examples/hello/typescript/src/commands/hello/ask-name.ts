// ── askName ──────────────────────────────────────────────────────────────────

// dependencies

import { helloDefiners } from '../../../generated/hello/v1/hello_bead.ts';
import type { ICommandDependencies } from '../../dependencies.ts';

// definition

/** Answers the next name it was given, an empty one once none is left. */
export const askName = helloDefiners<ICommandDependencies>().askName(({ names }) => {
  return (_request, response) => {
    return response({ name: names.shift() ?? '' });
  };
});
