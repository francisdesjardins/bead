// ── sayHello ─────────────────────────────────────────────────────────────────

// dependencies

import { helloDefiners, HelloFailures } from '../../../generated/hello/v1/hello_bead.ts';
import type { IDependencies } from '../../dependencies.ts';

// constants

/** What it asks a caller that gave no name. */
const QUESTION = 'What is your name?';

// definition

/** Greets a name, asking its caller's by `askName` when it is given none. */
export const sayHello = helloDefiners<IDependencies>().sayHello(({ greeted }, { to }) => {
  return async ({ connectionHandle, payload }, response) => {
    const caller = to(connectionHandle);
    const name =
      payload.name === ''
        ? (await caller.command.askName({ question: QUESTION })).name
        : payload.name;

    if (name === '') {
      return response(null, HelloFailures.of('NAMELESS', 'nobody to greet'));
    }

    greeted.add(connectionHandle);

    return response({ greeting: `Hello, ${name}!` });
  };
});
