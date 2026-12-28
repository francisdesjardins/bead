// ── Reports ───────────────────────────────────────────────────────────────────

// What a program's parts report, given to one function, a record each (decision 0058): the wiring
// beadc writes gives its own parts, and a program made by hand gives those it made.

// dependencies

import { errorLineOf } from './error-line';
import type { IServer } from '../server-types';
import type {
  ITransportServerRefusal,
  TransportServerConnectionHandle,
} from '../transport/server-types';

// types

/**
 * What a part of a program reports. `line` is the whole of it, for a console; the other members are
 * what a structured log takes apart.
 */
export interface IPartReport {
  /**
   * The report on one line, as `errorLineOf` writes one: after the connection's handle or
   * `no connection` for a server's, after its part's name for any other's; `refused`, the status
   * and the mark for a refusal.
   */
  readonly line: string;
  /** The part that reports: `server`, or the name `reporterOf` was given. */
  readonly part: string;
  /** What went wrong, absent for a refusal. */
  readonly error?: Error | undefined;
  /** The connection a server's error names, where it names one. */
  readonly connectionHandle?: TransportServerConnectionHandle | undefined;
  /** The request a server's transport refused, for a refusal alone. */
  readonly refusal?: ITransportServerRefusal | undefined;
}

// definition

/**
 * A listener of `error` that gives `report` each error of `part`: a client's router's and its
 * transport's, a gateway's, a broker participant's.
 *
 * `report` is a listener as any other: called, never waited for, and what it throws is dropped, as
 * what any `error` listener throws is (spec 9.0, 15.1).
 *
 * @example
 * client.router.on('error', reporterOf('client', report));
 * client.transport.on('error', reporterOf('client', report));
 */
export const reporterOf = (
  part: string,
  report: (report: IPartReport) => void
): ((error: Error) => void) => {
  return (error) => {
    report({ line: `${part}: ${errorLineOf(error)}`, part, error });
  };
};

/**
 * Gives `report` what `server` reports, from now on: its router's errors, its transport's, and each
 * request its transport refused. What `report` throws on a refusal comes back to it once, as an
 * error of no connection, as what any `refusal` listener throws does (spec 15.1).
 *
 * @example
 * attachReporter(server, ({ line }) => {
 *   process.stderr.write(`${line}\n`);
 * });
 */
export const attachReporter = (
  server: Pick<IServer, 'router' | 'transport'>,
  report: (report: IPartReport) => void
): void => {
  const onError = (error: Error, connectionHandle?: TransportServerConnectionHandle): void => {
    const line = `${connectionHandle ?? 'no connection'}: ${errorLineOf(error)}`;

    report({ line, part: 'server', error, connectionHandle });
  };

  server.router.on('error', onError);
  server.transport.on('error', onError);
  server.transport.on('refusal', (refusal) => {
    const line = `refused ${String(refusal.status)} ${refusal.reason}`;

    report({ line, part: 'server', refusal });
  });
};
