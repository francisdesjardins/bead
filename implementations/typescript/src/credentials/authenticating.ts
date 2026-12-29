// ── Authenticating ────────────────────────────────────────────────────────────

// dependencies

import type { IClock, TimeoutId } from '../runtime/clock';
import { noop } from '../runtime/noop';
import { DisconnectError, ProgrammerError, TimeoutError, toError } from '../transport/errors';
import { authenticationOf, isAccessToken, timeLeftOf } from '../envelope/authenticate';

// interfaces

/** What a client's `accessToken` is given. */
export interface IAccessTokenAsk {
  /** Whether a token kept will not do: a renewal, or one its server refused. */
  refresh: boolean;
  signal: AbortSignal;
}

/** Gives the access token a client authenticates with; none, and its connection stays anonymous. */
export type AccessTokenProvider = (
  ask: IAccessTokenAsk
) => string | null | undefined | Promise<string | null | undefined>;

export interface IAuthenticating {
  /**
   * What a call that gives no credential presents now: its connection's session, or none; and
   * `undefined` while its connection has to authenticate first.
   */
  presents(): 'none' | 'session' | undefined;
  /** Waits for the authentication under way, or starts one, for `timeout` milliseconds at most. */
  ready(timeout: number): Promise<void>;
  /** Its server refused, or ended, the session its calls present. */
  ended(): void;
  /** Its connection is gone, or replaced: the next starts from nothing. */
  closed(reason: string): void;
}

// constants

const ASK_TIMEOUT = 10_000;
const BEFORE_END = 300_000;
const BETWEEN_ASKS = 60_000;
const SHORTEST_WAIT = 1_000;

// helpers

const until = <T>(promise: Promise<T>, signal: AbortSignal): Promise<T> => {
  return new Promise((resolve, reject) => {
    const end = (): void => {
      reject(signal.reason as Error);
    };

    if (signal.aborted) {
      // ! heard all the same: a rejection nobody hears ends Node's process
      promise.catch(noop);
      end();

      return;
    }

    signal.addEventListener('abort', end, { once: true });
    promise.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', end);
    });
  });
};

// definition

export const createAuthenticating = ({
  accessToken,
  clock,
  isAnother,
  isRefusal,
  isUnsupported,
  lose,
  refusal,
  reject,
  report,
  request,
}: {
  accessToken: AccessTokenProvider;
  clock: IClock;
  /** Whether a failure is its server's of a token that names another. */
  isAnother: (reason: unknown) => boolean;
  /** Whether a failure is its server's of a token that does not hold. */
  isRefusal: (reason: unknown) => boolean;
  /** Whether a failure is its server's, which takes no access token. */
  isUnsupported: (reason: unknown) => boolean;
  /** Lets the connection go as one lost. */
  lose: () => void;
  /** A failure this client gives before anything goes. */
  refusal: (detail: string, cause: unknown) => Error;
  /** Fails the calls that wait. */
  reject: (reason: Error) => void;
  report: (reason: unknown) => void;
  request: (payload: Uint8Array, signal: AbortSignal) => Promise<Uint8Array>;
}): IAuthenticating => {
  // this connection's
  let connection = new AbortController();
  let isAnonymous = false;
  let hasAuthenticated = false;
  let endsAt = -Infinity;
  let inForce: string | undefined;
  // what every call that would wait fails with, once its server said it takes no access token
  let unsupported: Error | undefined;
  let timer: TimeoutId | undefined;
  let running: Promise<void> | undefined;
  // whether the function's kept token will not do, which outlives a connection
  let isStale = false;
  // when a call's ask was last told so, since an authentication was taken
  let toldAt = -Infinity;
  // ! the function's last ask, settled or not: one at a time, a connection's end among them (15.2)
  let asking: Promise<unknown> = Promise.resolve();

  const isHeld = (): boolean => {
    return clock.performance.now() < endsAt;
  };

  const ask = async (refresh: boolean, signal: AbortSignal): Promise<string | null | undefined> => {
    for (let earlier; earlier !== asking;) {
      earlier = asking;
      await until(
        earlier.catch(() => {
          return undefined;
        }),
        signal
      );
    }

    // ! outside the call that asks, never within it (spec 15.2)
    const given = Promise.resolve().then(() => {
      signal.throwIfAborted();

      return accessToken({ refresh, signal });
    });

    asking = given;

    return until(given, signal);
  };

  const arm = (wait: number): void => {
    clock.clearTimeout(timer);
    timer = undefined;
    const delay = Math.ceil(Math.max(SHORTEST_WAIT, wait));

    if (clock.performance.now() + delay >= endsAt) {
      return;
    }

    try {
      timer = clock.setTimeout(() => {
        timer = undefined;
        if (isHeld()) {
          void start(true);
        }
      }, delay);
    } catch (reason) {
      report(reason);
    }
  };

  // lets the connection go, told here: past it, its end is told by its transport alone
  const left = <T>(reason: T): T => {
    reject(toError(reason));
    report(reason);
    lose();

    return reason;
  };

  const once = async (refresh: boolean, bound: AbortSignal): Promise<void> => {
    const { signal: gone } = connection;
    const signal = AbortSignal.any([gone, bound]);
    let token: string;

    try {
      token = (await ask(refresh, signal)) ?? '';
    } catch (reason) {
      // ! an ask told so that gave nothing is not counted, its connection's close no failure of its own
      // (spec 13.14, item 6)
      if (refresh && !gone.aborted) {
        toldAt = -Infinity;
      }

      throw reason;
    }

    if (token === '') {
      if (hasAuthenticated) {
        throw left(
          new DisconnectError('accessToken gives no token any more: its connection was let go')
        );
      }

      isAnonymous = true;

      return;
    }

    if (!isAccessToken(token)) {
      throw new ProgrammerError('accessToken gave what is no bearer token (RFC 6750 section 2.1)');
    }

    // * the token in force: its server holds it already, and a fresher one is asked for later
    if (isHeld() && token === inForce) {
      arm(Math.min(BETWEEN_ASKS, (endsAt - clock.performance.now()) / 2));

      return;
    }

    // ! the end is counted from here: from the answer's arrival, a call would believe the session
    // alive for the time the answer took back
    const askedAt = clock.performance.now();
    let answer: Uint8Array;

    // its connection may have gone since the token came
    signal.throwIfAborted();

    try {
      // ! its bound alone: its connection's end closes the call, as any other's, and cancels nothing
      answer = await until(request(authenticationOf(token), bound), signal);
    } catch (reason) {
      if (isUnsupported(reason)) {
        unsupported = refusal('its server takes no access token', reason);

        throw unsupported;
      }

      if (isRefusal(reason)) {
        isStale = true;
      }

      throw isAnother(reason) && hasAuthenticated ? left(reason) : reason;
    }

    const remaining = timeLeftOf(answer);

    if (remaining === undefined) {
      throw new ProgrammerError('an authentication was answered what is no time left');
    }

    hasAuthenticated = true;
    isStale = false;
    toldAt = -Infinity;
    inForce = token;
    endsAt = askedAt + remaining;
    arm(Math.max(remaining - BEFORE_END, remaining / 2));
  };

  // whether a call's ask is told that a kept token will not do: ! once a minute at most, or each call
  // would have the issuer give a token its server refuses again (spec 13.14, item 6)
  const refreshes = (): boolean => {
    const now = clock.performance.now();

    if (!(isStale || hasAuthenticated) || now < toldAt + BETWEEN_ASKS) {
      return false;
    }

    toldAt = now;

    return true;
  };

  // one at a time: what asks meanwhile takes this one's outcome
  const start = (refresh: boolean): Promise<void> => {
    if (unsupported !== undefined) {
      return Promise.reject(unsupported);
    }

    if (running !== undefined) {
      return running;
    }

    const { signal: gone } = connection;
    const bound = new AbortController();
    const bounding = clock.setTimeout(() => {
      bound.abort(new TimeoutError(ASK_TIMEOUT, 'the authentication timed out'));
    }, ASK_TIMEOUT);

    const run = once(refresh, bound.signal)
      .catch((reason: unknown) => {
        if (!gone.aborted) {
          report(reason);

          // while a session holds, its connection stays, and the ask is made again
          if (isHeld()) {
            arm(Math.min(BETWEEN_ASKS, (endsAt - clock.performance.now()) / 2));
          }
        }

        throw reason;
      })
      .finally(() => {
        clock.clearTimeout(bounding);

        if (running === run) {
          running = undefined;
        }
      });

    running = run;
    run.catch(() => {
      return undefined;
    });

    return run;
  };

  return {
    closed: (reason) => {
      const gone = connection;

      connection = new AbortController();
      isAnonymous = false;
      hasAuthenticated = false;
      endsAt = -Infinity;
      inForce = undefined;
      unsupported = undefined;
      running = undefined;
      clock.clearTimeout(timer);
      timer = undefined;
      const disconnection = new DisconnectError(reason);

      // ! the calls that wait fail in this turn: a signal that ends behind it is heard at once
      reject(disconnection);
      gone.abort(disconnection);
    },
    ended: () => {
      endsAt = -Infinity;
    },
    presents: () => {
      if (isAnonymous) {
        return 'none';
      }

      return isHeld() ? 'session' : undefined;
    },
    ready: async (timeout) => {
      const bound = new AbortController();
      const timing =
        timeout > 0 && timeout !== Infinity
          ? clock.setTimeout(() => {
              bound.abort(
                new TimeoutError(timeout, `no answer came in ${String(timeout)} milliseconds`)
              );
            }, timeout)
          : undefined;

      try {
        await until(running ?? start(unsupported === undefined && refreshes()), bound.signal);
      } finally {
        clock.clearTimeout(timing);
      }
    },
  };
};
