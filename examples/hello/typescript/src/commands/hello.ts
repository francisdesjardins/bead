// ── Hello's commands ─────────────────────────────────────────────────────────

// dependencies

import type { HelloClient, HelloCommandResolvers } from '../../generated/hello/v1/hello_bead.ts';
import type { ICommandDependencies } from '../dependencies.ts';
import { askName } from './hello/ask-name.ts';

// definition

/** The resolvers of Hello's commands, a file a command. */
export const helloCommandsOf = (
  dependencies: ICommandDependencies,
  hello: HelloClient
): HelloCommandResolvers => {
  return {
    askName: askName(dependencies, hello),
  };
};
