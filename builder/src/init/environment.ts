// ── Environment ───────────────────────────────────────────────────────────────

// The variables a service's `main` reads each deployment's decision from (decision 0058), each with
// a loopback default (The Twelve-Factor App, III and VII): a server transport's listening host and
// port, a client transport's host and port. `<KEY>` is the transport's key in upper snake case,
// `webSocket` giving `WEB_SOCKET`. A service of both sides gets defaults that meet, so one process
// calls its own server after init.

// dependencies

import type { TransportKind } from '../model/selection.ts';
import { toSnakeCase } from '../targets/rust/names.ts';

// types

/** A variable `main` reads, and its default. */
export interface IVariable {
  readonly name: string;
  readonly fallback: string;
  /** What it decides, as `BEADC-TODO.md` and `.env.example` say it. */
  readonly what: string;
}

/** The variables of one transport: a server's listening ones, or a client's. */
export interface ITransportVariables {
  readonly host: IVariable;
  readonly port: IVariable;
}

// constants

/** The port a kind listens on by default; never 0, so a service of both sides meets itself. */
export const LISTENING_PORTS: Readonly<Partial<Record<TransportKind, number>>> = Object.freeze({
  websocket: 8411,
  http: 8412,
});

const LOOPBACK = '127.0.0.1';

// helpers

// a key in upper snake case: `webSocket` gives `WEB_SOCKET`
const upperOf = (key: string): string => {
  return toSnakeCase(key).toUpperCase();
};

// definition

/** What a server transport of `kind` under `key` listens by. */
export const serverVariablesOf = (key: string, kind: TransportKind): ITransportVariables => {
  const upper = upperOf(key);

  return {
    host: {
      name: `BEAD_${upper}_LISTEN_HOST`,
      fallback: LOOPBACK,
      what: `the host the ${kind} transport ${key} listens on`,
    },
    port: {
      name: `BEAD_${upper}_LISTEN_PORT`,
      fallback: String(LISTENING_PORTS[kind] ?? 0),
      what: `the port the ${kind} transport ${key} listens on`,
    },
  };
};

/** What a client transport of `kind` under `key` connects to. */
export const clientVariablesOf = (key: string, kind: TransportKind): ITransportVariables => {
  const upper = upperOf(key);

  return {
    host: {
      name: `BEAD_${upper}_HOST`,
      fallback: LOOPBACK,
      what: `the host the ${kind} client ${key} connects to`,
    },
    port: {
      name: `BEAD_${upper}_PORT`,
      fallback: String(LISTENING_PORTS[kind] ?? 0),
      what: `the port the ${kind} client ${key} connects to`,
    },
  };
};
