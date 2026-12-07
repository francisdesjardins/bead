// ── Environment ───────────────────────────────────────────────────────────────

// The variables a service's `main` reads each deployment's decision from (decision 0058), each with
// a loopback default (The Twelve-Factor App, III and VII): a server transport's listening host and
// port, a client transport's host and port, the gateway's, a broker key's name, and a broker kind's
// URL and each side's user; a broker's password alone has no default, main refusing to start
// without it. `<KEY>` is the transport's key in upper snake case,
// `webSocket` giving `WEB_SOCKET`. A service of both sides gets defaults that meet, so one process
// calls its own server after init.

// dependencies

import type { BrokerKind, TransportKind } from '../model/selection.ts';
import { toSnakeCase } from '../targets/rust/names.ts';

// types

/** A variable `main` reads, and its default; none, a secret main refuses to start without. */
export interface IVariable {
  readonly name: string;
  readonly fallback?: string;
  /** What it decides, as `BEADC-TODO.md` and `.env.example` say it. */
  readonly what: string;
}

/** The variables of one transport: a server's listening ones, or a client's. */
export interface ITransportVariables {
  readonly host: IVariable;
  readonly port: IVariable;
}

/** What a broker kind's links read: its broker's URL, and each side's user and password. */
export interface IBrokerVariables {
  readonly broker: IVariable;
  readonly server: { readonly user: IVariable; readonly password: IVariable };
  readonly client: { readonly user: IVariable; readonly password: IVariable };
}

// constants

/** The port a kind listens on by default; never 0, so a service of both sides meets itself. */
export const LISTENING_PORTS: Readonly<Partial<Record<TransportKind, number>>> = Object.freeze({
  websocket: 8411,
  http: 8412,
});

/** The port the gateway listens on by default. */
export const GATEWAY_PORT = 8413;

/** Each broker kind's URL by default: its broker on the loopback, at its kind's port. */
export const BROKER_URLS: Readonly<Record<BrokerKind, string>> = Object.freeze({
  mqtt: 'mqtt://127.0.0.1:1883',
  amqp: 'amqp://127.0.0.1:5672',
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

/** What the gateway listens by: `BEAD_GATEWAY_LISTEN_HOST` and `_PORT`. */
export const gatewayVariablesOf = (): ITransportVariables => {
  return {
    host: {
      name: 'BEAD_GATEWAY_LISTEN_HOST',
      fallback: LOOPBACK,
      what: 'the host the gateway listens on',
    },
    port: {
      name: 'BEAD_GATEWAY_LISTEN_PORT',
      fallback: String(GATEWAY_PORT),
      what: 'the port the gateway listens on',
    },
  };
};

/** The name a broker key under `key` serves or calls, `init.name` by default. */
export const nameVariableOf = (key: string, name: string): IVariable => {
  return {
    name: `BEAD_${upperOf(key)}_NAME`,
    fallback: name,
    what: `the name the ${key} key serves, or calls`,
  };
};

/** What a broker kind's links read: its broker's URL, and each side's user and password. */
export const brokerVariablesOf = (kind: BrokerKind, name: string): IBrokerVariables => {
  const upper = kind.toUpperCase();
  const sideOf = (side: 'server' | 'client'): { user: IVariable; password: IVariable } => {
    const SIDE = side.toUpperCase();

    return {
      user: {
        name: `BEAD_${upper}_${SIDE}_USER`,
        fallback: `${name}-${side}`,
        what: `the ${side}'s user on the ${kind} broker, its link's id (spec 15.16)`,
      },
      password: {
        name: `BEAD_${upper}_${SIDE}_PASSWORD`,
        what: `the ${side}'s password on the ${kind} broker`,
      },
    };
  };

  return {
    broker: {
      name: `BEAD_${upper}_BROKER`,
      fallback: BROKER_URLS[kind],
      what: `the ${kind} broker's URL`,
    },
    server: sideOf('server'),
    client: sideOf('client'),
  };
};
