// ── Broker link ───────────────────────────────────────────────────────────────

// What the links of the broker adapters share, over AMQP 1.0 and over MQTT 5 alike: the password a
// link authenticates by, its starts and its stops, one start at a time, and what it awaits, failed
// as it ends.

// dependencies

import { type IClock, LONGEST_TIMER } from '../runtime/clock';
import { GenericError, ProgrammerError, toCancelError, toError } from '../transport/errors';
import type { ITlsOptions } from '../transport/types';

// interfaces

/** What hands a link its password at each of its starts. */
type PasswordProvider = (options: { signal: AbortSignal }) => string | Promise<string>;

/** What a link authenticates by: a password, its provider, or its TLS's client certificate. */
interface ILinkAuthentication {
  readonly password: string | undefined;
  readonly passwordProvider: PasswordProvider | undefined;
  readonly tls: ITlsOptions | undefined;
}

interface IPasswordAskOptions {
  /** The start's ask, its provider's signal, which its stop aborts. */
  readonly ask: AbortController;
  readonly clock: IClock;
  readonly connectTimeout: number;
  readonly id: string;
  /** The start's own signal. */
  readonly signal: AbortSignal | undefined;
}

/** An adapter's starts, one at a time, each ended by a stop that meets it. */
export interface ILinkStarts {
  /** Its stops so far: a start that reads another count than it began with was stopped. */
  readonly count: number;
  /** The start of `ask` over, before it settles or as it does: the next one may begin. */
  end(ask: AbortController): void;
  /**
   * One start, `link` handed its ask, whose signal its stop aborts: refused with a
   * {@link ProgrammerError} where its link `isUp` or another start is under way.
   */
  run(link: (ask: AbortController) => Promise<void>, options: { isUp: boolean }): Promise<void>;
  /** A stop: a start under way, waiting on its password among it, ends at once. */
  stop(): void;
}

export interface IAwaitedOptions<T> {
  readonly begin: (settle: { reject: (error: Error) => void; resolve: (value: T) => void }) => void;
  /** What undoes what it began, once its signal gave it up. */
  readonly onAbort?: ((error: Error) => void) | undefined;
  readonly signal?: AbortSignal | undefined;
}

// constants

// ! no refusal names the password it refuses: a word never carries the secret
const NOT_A_PASSWORD = 'a password is a non-empty string holding no NUL';

// ! nor what its URL holds: its user information may be a secret
export const USER_INFORMATION =
  "a broker's URL holds no user information: its id is its user, and its password its own";

// helpers

/** Whether `password` is one: UTF-8 text, never empty and holding no NUL (spec 15.26, RFC 4616 §2). */
const isPassword = (password: unknown): password is string => {
  return typeof password === 'string' && password.length > 0 && !password.includes('\0');
};

// definition

/**
 * What a link authenticates by, held as its adapter is built: a password, its provider, or a client
 * certificate alone, the authorities its broker is judged by beside any of them.
 */
export const assertAuthentication = ({
  password,
  passwordProvider,
  tls,
}: ILinkAuthentication): void => {
  if (password !== undefined && passwordProvider !== undefined) {
    throw new ProgrammerError('a link takes a password or a password provider, not both');
  }

  if (
    (password !== undefined || passwordProvider !== undefined) &&
    tls?.certificate !== undefined
  ) {
    throw new ProgrammerError(
      'a link authenticates by its client certificate or by a password, not both'
    );
  }

  if (password !== undefined && !isPassword(password)) {
    throw new ProgrammerError(NOT_A_PASSWORD);
  }
};

/**
 * A link's password asked of its provider, raced against its start's own signal, its stop and its
 * connectTimeout: whichever ends the ask aborts its provider's signal with that start's outcome,
 * and a later answer serves nothing (spec 15.26, 15.33).
 */
export const askPassword = (
  provider: PasswordProvider,
  { ask, clock, connectTimeout, id, signal }: IPasswordAskOptions
): Promise<string> => {
  return new Promise<string>((resolve, reject) => {
    let isSettled = false;
    const settle = (): boolean => {
      if (isSettled) {
        return false;
      }

      isSettled = true;
      clock.clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      ask.signal.removeEventListener('abort', giveUp);

      return true;
    };
    const giveUp = (): void => {
      if (settle()) {
        reject(toError(ask.signal.reason));
      }
    };
    const cancel = (): void => {
      ask.abort(toCancelError(signal as AbortSignal));
    };
    const timer = clock.setTimeout(
      () => {
        ask.abort(
          new GenericError(
            `the link of ${id} had no password within ${String(connectTimeout)} ms, its connectTimeout`
          )
        );
      },
      Math.min(connectTimeout, LONGEST_TIMER)
    );

    ask.signal.addEventListener('abort', giveUp, { once: true });

    if (signal?.aborted === true) {
      cancel();

      return;
    }

    signal?.addEventListener('abort', cancel, { once: true });
    // * a throw as it is called fails its start as a rejection does
    void Promise.resolve()
      .then(() => {
        return provider({ signal: ask.signal });
      })
      .then(
        (answer: unknown) => {
          if (!settle()) {
            return;
          }

          if (isPassword(answer)) {
            resolve(answer);
          } else {
            reject(new ProgrammerError(NOT_A_PASSWORD));
          }
        },
        (reason: unknown) => {
          if (settle()) {
            reject(new GenericError('the password provider failed', { cause: reason }));
          }
        }
      );
  });
};

/** The starts of the adapter of `id`, each asking its password of a provider where `asksPassword`. */
export const createLinkStarts = (
  id: string,
  { asksPassword }: { asksPassword: boolean }
): ILinkStarts => {
  let count = 0;
  let isStarting = false;
  // the start under way's ask, its provider's signal, which its stop aborts
  let asking: AbortController | undefined;
  const end = (ask: AbortController): void => {
    // * a start its stop ended no longer holds the next
    if (asking === ask) {
      asking = undefined;
      isStarting = false;
    }
  };

  return {
    get count() {
      return count;
    },
    end,
    run: async (link, { isUp }) => {
      if (isUp || isStarting) {
        throw new ProgrammerError(`the link of ${id} is up already`);
      }

      isStarting = true;

      const ask = new AbortController();

      asking = ask;

      try {
        await link(ask);
      } finally {
        end(ask);

        // ! its provider's signal aborted once its start ended, linked or not, in a later turn,
        // so that its listeners run outside the start's own stack
        if (asksPassword) {
          // oxlint-disable-next-line no-restricted-properties -- a deferral to the next turn, which no clock times
          globalThis.setTimeout(() => {
            ask.abort();
          }, 0);
        }
      }
    },
    stop: () => {
      count += 1;

      // * a start that asks its password ends at once, whether or not its provider hears its
      // signal, and the next start links and asks anew
      if (asking !== undefined) {
        asking.abort(new GenericError(`the link of ${id} stopped as it started`));
        asking = undefined;
        isStarting = false;
      }
    },
  };
};

/**
 * What a link awaits, `begin` settling it: failed by `failures`, the link's own, as that link ends,
 * and given up as `signal` aborts, `onAbort` then undoing what it began.
 */
export const awaitedAmong = <T>(
  failures: Set<(error: Error) => void>,
  { begin, onAbort, signal }: IAwaitedOptions<T>
): Promise<T> => {
  return new Promise<T>((resolve, reject) => {
    let isSettled = false;
    const done = (): void => {
      isSettled = true;
      failures.delete(failure);
      signal?.removeEventListener('abort', abort);
    };
    const failure = (error: Error): void => {
      if (!isSettled) {
        done();
        reject(error);
      }
    };
    const abort = (): void => {
      if (!isSettled && signal !== undefined) {
        const error = toCancelError(signal);

        done();
        reject(error);
        onAbort?.(error);
      }
    };

    if (signal?.aborted === true) {
      reject(toCancelError(signal));

      return;
    }

    failures.add(failure);
    signal?.addEventListener('abort', abort, { once: true });
    begin({
      reject: failure,
      resolve: (value) => {
        if (!isSettled) {
          done();
          resolve(value);
        }
      },
    });
  });
};
