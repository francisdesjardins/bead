// A port of the loopback that is free when asked, for a process started after the ask to listen on.
// It is drawn from the registered ports below every system's ephemeral range (RFC 6335 §6): Linux's
// starts at 32768, Windows' and macOS's at 49152.
// The probe closes before it gives the port. A set keeps one run's draws apart; separate sets or
// processes can draw the same port. A consumer that binds later handles EADDRINUSE at its start.
// ! never a port the system gives on listen(0): that one comes from the ephemeral range, where
// another process's outgoing connection may take it before the process it was drawn for listens

import { createServer } from 'node:net';

// the range a port is drawn from
export const LOWEST = 20_000;
export const HIGHEST = 32_767;

// the draws before giving up: a range of 12,768 ports this full is a machine to look at
export const DRAWS = 100;

// whether `port` listens on the loopback, closed at once
export const isFree = (port) => {
  return new Promise((settle) => {
    const server = createServer();

    server.once('error', () => {
      settle(false);
    });
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
      server.close(() => {
        settle(true);
      });
    });
  });
};

// a free port of the range, never one of `taken`, which it then joins: a run that keeps one set
// never gives a port twice, even one a process it stopped may still hold
export const freePortOf = async (taken) => {
  for (let draw = 0; draw < DRAWS; draw += 1) {
    const port = LOWEST + Math.floor(Math.random() * (HIGHEST - LOWEST + 1));

    if (!taken.has(port) && (await isFree(port))) {
      taken.add(port);
      return port;
    }
  }

  throw new Error(
    `no free port of the loopback between ${String(LOWEST)} and ${String(HIGHEST)} in ${String(DRAWS)} draws`
  );
};

// whether what a process wrote says that a port it was given was taken meanwhile, on any platform and
// in any of the three languages: its harness draws others and starts it again
export const isPortTaken = (text) => {
  return /\bEADDRINUSE\b|\bSocketException \((?:98|48|10048)\)|\bAddress already in use\b|\bos error (?:98|48|10048)\b/iu.test(
    text
  );
};
