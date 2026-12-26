// ── Connect target ────────────────────────────────────────────────────────────

// dependencies

import { ConnectError, ProgrammerError } from '../transport/errors';
import { bracketedOf, isAroundAHost, isHostName, isLoopback } from './security';
import { writtenOf } from '../runtime/written-of';

// interfaces

/**
 * The host and the port a transport client over HTTP or over a WebSocket connects to, read once
 * (spec 13.4, 15.15): what it judges, dials, names and hands on.
 */
export interface IConnectTarget {
  /** The host as {@link IConnectTarget.host} writes it, an IPv6 address out of its brackets. */
  readonly bare: string;
  /** The host as its URL writes it, an IPv6 address in brackets: `127.1` as `127.0.0.1`. */
  readonly host: string;
  /** Whether the host is on the loopback, judged as without TLS (spec 13.4). */
  readonly isLoopback: boolean;
  /** Whether the host is a localhost name, which its dialer connects to the loopback itself. */
  readonly isLocalhostName: boolean;
  /** The port, a whole number from 0 to 65,535. */
  readonly port: number;
}

// constants

// the words of every host's refusal, which name nothing of it: one that holds `@` may carry a
// password
const NO_HOST = 'the host given is no host name a client dials';

// the highest port, TCP's 16-bit field (RFC 9293 §3.1)
const HIGHEST_PORT = 65_535;

// definition

/**
 * The target a connect reaches, read once: first its port, a whole number from 0 to 65,535, then its
 * host, read as the WHATWG URL Standard's host parser reads a special scheme's host (spec 13.4). A
 * host that holds `:` and does not open with `[` is an IPv6 address, read in brackets (RFC 3986
 * §3.2.2). A port out of that range or not whole is a {@link ProgrammerError}, as a connect's
 * timeout is. A host the parser fails on is a {@link ConnectError} that names nothing of it and
 * carries no cause, and so is a host read outside a host name (spec 13.4), the `%` or space a page's
 * browser may write among them.
 */
export const connectTargetOf = (host: string, port: number): IConnectTarget => {
  if (!Number.isInteger(port) || port < 0 || port > HIGHEST_PORT) {
    throw new ProgrammerError(
      `a connect's port is a whole number from 0 to ${String(HIGHEST_PORT)}, not ${writtenOf(port)}`
    );
  }

  if (isAroundAHost(host)) {
    throw new ConnectError(NO_HOST);
  }

  let read: string;

  // ! the global `URL`, looked up at each call, so a page reads by its browser's; and a path after
  // the host, so that the URL parser trims nothing off its end
  try {
    read = new URL(`http://${bracketedOf(host)}/`).hostname;
  } catch {
    // ! the parser's error dropped: Node's keeps its whole input, a password among it
    throw new ConnectError(NO_HOST);
  }

  // a page's browser may write `%` or a space in a domain, which no host name holds: Chromium 159
  // writes `x y` as `x%20y` and `a*b.localhost` as `a%2Ab.localhost`
  if (!isHostName(read)) {
    throw new ConnectError(NO_HOST);
  }

  return Object.freeze({
    bare: read.startsWith('[') ? read.slice(1, -1) : read,
    host: read,
    isLoopback: isLoopback(read),
    isLocalhostName: read === 'localhost' || read.endsWith('.localhost'),
    port,
  });
};
