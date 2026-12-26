// ── Sides ─────────────────────────────────────────────────────────────────────

// What each language's printer of `init` reads of a project alike: the services each side holds, and
// the transports each is given.

// dependencies

import type { IWiredTransport, TransportKind } from '../model/selection.ts';
import type { IPlannedService, IProject } from './init.ts';

// types

/** A project's services and transports, by its sides. */
export interface ISides {
  /** The services whose server class is written. */
  readonly served: readonly IPlannedService[];
  /** The services whose client class is written. */
  readonly calling: readonly IPlannedService[];
  /** Those of them whose client answers a command. */
  readonly answering: readonly IPlannedService[];
  readonly server: readonly IWiredTransport[];
  readonly client: readonly IWiredTransport[];
  /** The server's transports, then the client's. */
  readonly every: readonly IWiredTransport[];
}

// definition

/** The services and the transports of `project`, by its sides. */
export const sidesOf = (project: IProject): ISides => {
  const calling = project.services.filter((service) => {
    return service.calling;
  });
  const server = project.server ?? [];
  const client = project.client ?? [];

  return {
    served: project.services.filter((service) => {
      return service.serving;
    }),
    calling,
    answering: calling.filter((service) => {
      return service.commands.length > 0;
    }),
    server,
    client,
    every: [...server, ...client],
  };
};

/** Whether a transport of `side` is of `kind`. */
export const holds = (side: readonly IWiredTransport[], kind: TransportKind): boolean => {
  return side.some((transport) => {
    return transport.kind === kind;
  });
};
