// ── A facade's sessions ───────────────────────────────────────────────────────

// dependencies

import type { IServerLayers, IServerOptions, ServerSessionsGiven } from './server-types';

// interfaces

/** A facade's options, their sessions given to the layer that builds them, or left to the server's own. */
export interface ISplitSessions<Options, Data> {
  /** The rest, their `sessions` the defaults of the server's own, or none. */
  readonly options: Omit<Options, 'sessions'> & Pick<IServerOptions, 'sessions'>;
  /** What builds the sessions, when given. */
  readonly sessions: IServerLayers<never, Data>['sessions'];
}

// definition

/**
 * What a facade's one `sessions` is to `createServer`: a function builds them, so it is a layer's;
 * an object holds their defaults, so it is an option's. Never both, which a server refuses.
 */
export const splitSessions = <
  Data,
  Options extends { readonly sessions?: ServerSessionsGiven<Data> | undefined },
>(
  given: Options
): ISplitSessions<Options, Data> => {
  const { sessions, ...rest } = given;

  return typeof sessions === 'function'
    ? { options: rest, sessions }
    : { options: { ...rest, sessions }, sessions: undefined };
};
