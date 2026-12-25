// ── Demo procedures ───────────────────────────────────────────────────────────

// dependencies

import type { IProcedure } from '../src/router/shared/types';
import { commandOf, failuresOf, PAYLOAD_CODECS, requestOf } from '../src/service/service';

// interfaces

/**
 * What an access token says of whoever holds it, as the demo's identity provider issues it: the
 * claims RFC 9068 §2.2 requires, the role's scope and its sign-in. A server that verified it holds
 * them as the data of the call's session.
 */
export interface IClaims {
  /** Who the token is for: the demo's Bead servers. */
  aud: string;
  /** The client it was handed to: the demo's page. */
  client_id: string;
  /** When the token stops holding, in seconds since the epoch. */
  exp: number;
  /** When it was issued, in seconds since the epoch. */
  iat: number;
  /** Who issued it: the demo's identity provider. */
  iss: string;
  /** The token's own identifier. */
  jti: string;
  /** A label for people (RFC 9068 §2.2.3.1): a writer's scope holds `write`. */
  roles: Role[];
  /**
   * What the holder may do, separated by spaces (RFC 8693 §4.2): the server's checks read it, never
   * the roles.
   */
  scope: string;
  /** The sign-in it was issued for, which names its session at a server, under its issuer. */
  sid: string;
  sub: string;
}

// types

/** What a scope may hold. */
export type Permission = 'read' | 'write';

export type Role = 'reader' | 'writer';

// constants

/** The id of the demo's one service. */
const SERVICE_ID = 1;

/** Who may write: a call the hook `writer` admits. */
const WRITER = Object.freeze({ hook: 'writer' });

/** The codecs of a procedure that takes text and answers text. */
const TEXT = Object.freeze({ request: PAYLOAD_CODECS.text, result: PAYLOAD_CODECS.text });

// helpers

const procedureOf = (procedureId: number, procedureName: string): IProcedure => {
  return { procedureId, procedureName, serviceId: SERVICE_ID, serviceRevision: 1 };
};

export const isRole = (value: string | null): value is Role => {
  return value === 'reader' || value === 'writer';
};

// definition

/** What the demo's procedures answer a failure of their own with. */
export const DemoFailures = failuresOf(SERVICE_ID, { ON_PURPOSE: 7, ROLE_UNKNOWN: 1 });

/**
 * The demo's one service. Each call presents the client's token, a `JWT`, and runs in the session
 * the server makes of it: a read needs a session, a write one whose scope holds `write`; `ask` makes
 * the server ask the client back, by a command.
 */
export const DemoProcedures = Object.freeze({
  /** The server asks the client its time, and answers with what the client said. */
  ask: requestOf({
    admission: 'session',
    failures: {},
    procedure: procedureOf(10, 'ask'),
    ...TEXT,
  }),
  /** Adds five to the counter at once, each change told as it is made; `write` only. */
  burst: requestOf({
    admission: WRITER,
    failures: {},
    procedure: procedureOf(14, 'burst'),
    ...TEXT,
  }),
  /**
   * That the counter changed, and nothing more, to whoever subscribed: a signal, which its
   * subscriber follows with a read.
   */
  changed: requestOf({
    admission: 'session',
    failures: {},
    notification: PAYLOAD_CODECS.text,
    procedure: procedureOf(13, 'changed'),
    ...TEXT,
  }),
  /** The command the server sends: the client's own clock, as its user reads it. */
  clock: commandOf({
    admission: 'none',
    failures: {},
    procedure: procedureOf(11, 'clock'),
    ...TEXT,
  }),
  /**
   * The counter's value, each time it changes, to whoever subscribed; its notifications carry the
   * key `counter`, so a paced subscriber hears the latest.
   */
  counter: requestOf({
    admission: 'session',
    failures: {},
    notification: PAYLOAD_CODECS.text,
    procedure: procedureOf(5, 'counter'),
    ...TEXT,
  }),
  /** A glyph the server draws at random, its pixels as a transfer; a session is enough. */
  download: requestOf({
    admission: 'session',
    failures: {},
    procedure: procedureOf(7, 'download'),
    request: PAYLOAD_CODECS.text,
    result: PAYLOAD_CODECS.raw,
  }),
  /** A failure of the procedure's own, on purpose. */
  fail: requestOf({
    admission: 'session',
    failures: { ON_PURPOSE: DemoFailures.codes.ON_PURPOSE },
    procedure: procedureOf(9, 'fail'),
    ...TEXT,
  }),
  /** Adds one to the counter, and tells the subscribers; `write` only. */
  increment: requestOf({
    admission: WRITER,
    failures: {},
    procedure: procedureOf(4, 'increment'),
    ...TEXT,
  }),
  /**
   * Ends the call's session, and the subscriptions it holds, on every connection: its token still
   * holds, so its client forgets it.
   */
  logout: requestOf({
    admission: 'session',
    failures: {},
    procedure: procedureOf(2, 'logout'),
    ...TEXT,
  }),
  /**
   * What the server's metrics registry holds, as a scrape reads it: the Prometheus text format
   * 0.0.4, what `/metrics` serves beside a Node server, over Bead itself. No session needed: nothing
   * in it names a connection.
   */
  metrics: requestOf({
    admission: 'none',
    failures: {},
    procedure: procedureOf(16, 'metrics'),
    ...TEXT,
  }),
  /** The counter's value; a session is enough. */
  read: requestOf({
    admission: 'session',
    failures: {},
    procedure: procedureOf(3, 'read'),
    ...TEXT,
  }),
  /** An answer that takes its time, unless its call is cancelled first. */
  slow: requestOf({
    admission: 'session',
    failures: {},
    procedure: procedureOf(8, 'slow'),
    ...TEXT,
  }),
  /**
   * What the server holds, as JSON: its health, and its gauges. No session needed: nothing in it
   * names a connection.
   */
  stats: requestOf({
    admission: 'none',
    failures: {},
    procedure: procedureOf(15, 'stats'),
    ...TEXT,
  }),
  /** A glyph's pixels to the server, as a transfer, and the digest it computed; `write` only. */
  upload: requestOf({
    admission: WRITER,
    failures: {},
    procedure: procedureOf(6, 'upload'),
    request: PAYLOAD_CODECS.raw,
    result: PAYLOAD_CODECS.text,
  }),
  /**
   * Who the call's session says its caller is: the claims of the token it presented, as the server
   * verified them, and when that session ends.
   */
  whoami: requestOf({
    admission: 'session',
    failures: {},
    procedure: procedureOf(1, 'whoami'),
    ...TEXT,
  }),
});

/**
 * The identity provider, of the same service, offered apart: only a server with no HTTP beside it
 * offers it.
 */
export const IdentityProcedures = Object.freeze({
  /**
   * A role in, a token out: the identity provider, where no HTTP server stands beside it. Called
   * with no credential: one that no longer holds would have it refused.
   */
  token: requestOf({
    admission: 'none',
    failures: { ROLE_UNKNOWN: DemoFailures.codes.ROLE_UNKNOWN },
    procedure: procedureOf(12, 'token'),
    ...TEXT,
  }),
});

/** The changes a burst makes at once. */
export const BURST_CHANGES = 5;
