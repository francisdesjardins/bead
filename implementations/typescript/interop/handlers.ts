// ── Interop service, its handlers ─────────────────────────────────────────────

// The resolvers of Bead's interop service, its API `spec/interop-blueprint.json`, generated into
// `generated/interop_bead.ts`, and its behaviour `spec/interop-service.json`, as Bead's TypeScript
// implementation answers them: what a client of any implementation calls, and what
// `spec/conversations.json` plays against. Only the resolvers, the hook and the rules of `checked`
// are written here.

// dependencies

import { codePointLength, type IViolationRule, judgeRules } from '../src/proto/validate';
import type { IDestinationRegistration } from '../src/router/server-types';
import { sessionKeyOf } from '../src/credentials/call-session';
import type { ICallSession, SessionIdentifier } from '../src/router/types';
import type { IJudged, IValidateOptions } from '../src/failures/violations';
import type { IServer, IServerTransportLike } from '../src/server-types';
import { createServiceServer, type IServiceServer, requestOf } from '../src/service/service';
import type { TransportServerConnectionHandle } from '../src/transport/server-types';
import { assertHeldFinite } from '../src/runtime/clock';
import { type InteropClient, InteropFailures, InteropProcedures } from './generated/interop_bead';

// interfaces

/** A `ticks` answer held: the ticks it waits for still, and what lets it answer, then says it did. */
interface IHold {
  release: () => Promise<void>;
  remaining: number;
}

// constants

/** The question `ask` puts to its client's `clock`, and how long it waits for the answer. */
export const QUESTION = 'What time is it where you are?';
const CLOCK_MILLISECONDS = 10_000;

// the most letters `bytes` answers: the longest string whose JSON answer, its length and two
// quotation marks, a server's `maximumPayloadBytes` takes by default, 16,777,216
const MOST_LETTERS = 16_777_214;

// the rules of `checked`, as spec/interop-service.json states them: 50 names at most, each of 1 to 3
// characters, counted as code points
const MAXIMUM_NAMES = 50;
const MINIMUM_CHARACTERS = 1;
const MAXIMUM_CHARACTERS = 3;
const NAMES_REQUIRED = Object.freeze<IViolationRule>({
  message: 'value is required',
  ruleId: 'required',
});
const TOO_MANY_NAMES = Object.freeze<IViolationRule>({
  bounds: Object.freeze({ max_items: String(MAXIMUM_NAMES) }),
  message: `must contain no more than ${String(MAXIMUM_NAMES)} item(s)`,
  ruleId: 'repeated.max_items',
});
const NAME_TOO_SHORT = Object.freeze<IViolationRule>({
  bounds: Object.freeze({ min_len: String(MINIMUM_CHARACTERS) }),
  message: `must be at least ${String(MINIMUM_CHARACTERS)} characters`,
  ruleId: 'string.min_len',
});
const NAME_TOO_LONG = Object.freeze<IViolationRule>({
  bounds: Object.freeze({ max_len: String(MAXIMUM_CHARACTERS) }),
  message: `must be at most ${String(MAXIMUM_CHARACTERS)} characters`,
  ruleId: 'string.max_len',
});

// helpers

/**
 * A duration a payload gives, in milliseconds, held as spec 1.4 holds one given: rounded, and
 * refused under a millisecond or past 2³¹ − 1, as given, by a throw its server answers with
 * PROCEDURE_FAILED. `undefined` when not given; JSON writes no never.
 */
const durationOf = (name: string, given: unknown): number | undefined => {
  return given === undefined ? undefined : assertHeldFinite(name, given);
};

/**
 * The destination `register` names: an integer from 1 to 2³² − 1, however its JSON writes it. A throw
 * otherwise, which its server answers with PROCEDURE_FAILED.
 */
const destinationOf = (given: unknown): number => {
  if (typeof given !== 'number' || !Number.isInteger(given) || given < 1 || given > 0xff_ff_ff_ff) {
    throw new TypeError(
      `destination is an integer from 1 to 4294967295, not ${JSON.stringify(given)}`
    );
  }

  return given;
};

/** The audience `register` gives, a string, `undefined` when not given; a throw as `destinationOf`'s. */
const audienceOf = (given: unknown): string | undefined => {
  if (given !== undefined && typeof given !== 'string') {
    throw new TypeError(`audience is a string, not ${JSON.stringify(given)}`);
  }

  return given;
};

/** The name a call's session holds: the one `login` gave, or the `sub` of a credential's data. */
const nameOf = (session: ICallSession | undefined): unknown => {
  if (session?.identifier === undefined) {
    return session?.data ?? null;
  }

  return (session.data as { sub?: unknown } | undefined)?.sub ?? null;
};

/** Whether a session names `role`: the name `login` gave, or one of its claims' `roles`. */
const namesRole = (session: ICallSession | undefined, role: string): boolean => {
  const { roles } = (session?.data ?? {}) as { roles?: unknown };

  return session?.data === role || (Array.isArray(roles) && roles.includes(role));
};

/**
 * The identifier `endSession` names: `{"issuer":i,"sub":s}` or `{"issuer":i,"sid":s}`, a `JWT`'s;
 * `{"id":d}`, an `ELSEWHERE`'s; of these members alone, each a string. Anything else throws, which
 * its server answers with PROCEDURE_FAILED and reports.
 */
const identifierOf = (request: unknown): SessionIdentifier => {
  const named = (
    typeof request === 'object' && request !== null && !Array.isArray(request) ? request : {}
  ) as Record<string, unknown>;
  const names = Object.keys(named).toSorted().join(',');
  const { id, issuer, sid, sub } = named;

  if (names === 'issuer,sub' && typeof issuer === 'string' && typeof sub === 'string') {
    return { issuer, sub };
  }

  if (names === 'issuer,sid' && typeof issuer === 'string' && typeof sid === 'string') {
    return { issuer, sid };
  }

  if (names === 'id' && typeof id === 'string') {
    return { id };
  }

  throw new Error(
    'endSession names a session by {"issuer","sub"}, {"issuer","sid"} or {"id"} alone'
  );
};

/**
 * The issuer `endSessionsOf` names: `{"issuer":i}`, of this member alone, a string. Anything else
 * throws, which its server answers with PROCEDURE_FAILED and reports.
 */
export const issuerOf = (request: unknown): string => {
  const named = (
    typeof request === 'object' && request !== null && !Array.isArray(request) ? request : {}
  ) as Record<string, unknown>;
  const { issuer } = named;

  if (Object.keys(named).join(',') !== 'issuer' || typeof issuer !== 'string') {
    throw new Error('endSessionsOf names an issuer by {"issuer"} alone, a string');
  }

  return issuer;
};

/** The names a `checked` request holds: an array of strings under `names`; none otherwise. */
const namesOf = (request: unknown): readonly string[] | undefined => {
  const named = (
    typeof request === 'object' && request !== null && !Array.isArray(request) ? request : {}
  ) as { names?: unknown };
  const { names } = named;

  return Array.isArray(names) &&
    names.every((name) => {
      return typeof name === 'string';
    })
    ? names
    : undefined;
};

/**
 * The rules of `checked`, written by hand, as a `json` binding's are (spec 18.1), in 18.5's order:
 * `names`' own, then each name's; a request that holds no names breaks `required` at `names` alone.
 */
const judgeChecked = (request: unknown, options?: IValidateOptions): IJudged => {
  const names = namesOf(request);

  return judgeRules((sink) => {
    sink.enter('names');

    if (names === undefined) {
      return sink.add(NAMES_REQUIRED, request);
    }

    if (names.length > MAXIMUM_NAMES && sink.add(TOO_MANY_NAMES, names)) {
      return true;
    }

    sink.leave();

    for (const [index, name] of names.entries()) {
      const length = codePointLength(name);

      sink.enterIndex('names', index);

      if (length < MINIMUM_CHARACTERS && sink.add(NAME_TOO_SHORT, name)) {
        return true;
      }

      if (length > MAXIMUM_CHARACTERS && sink.add(NAME_TOO_LONG, name)) {
        return true;
      }

      sink.leave();
    }

    return false;
  }, options);
};

/**
 * The interop service's procedures, the generated ones, `checked` made again from its descriptor
 * with its rules, which the blueprint of a `json` binding carries none of (spec 18.1).
 */
const INTEROP_PROCEDURES = Object.freeze({
  ...InteropProcedures,
  checked: requestOf({ ...InteropProcedures.checked, validate: judgeChecked }),
});

// definition

/**
 * The interop service, served on `server`, its resolvers registered and offered there. The calls to
 * `slow` each connection cancelled are counted per connection, for `cancellations` to answer, but
 * those of a `slow` deaf to its signal, `heeds: false`, or answered first, `answersFirst: true`; a
 * connection's session holds the name its `login` gave, whatever its call presents, and `whoami`
 * answers the name its call's session holds, a credential's `sub`; `ticks` and `tick` hold per
 * connection and per session, its connection's or a credential's; the destinations it registered
 * are kept by their id, each with the connection that registered it, and one whose connection
 * closed is registered anew in its place by the next `register` that names it. Its relay and its
 * credentials are its server's, as it was built. One service a server: the counts are its
 * connections'.
 */
export const offerInterop = (
  server: IServer<IServerTransportLike, string>
): IServiceServer<typeof INTEROP_PROCEDURES> => {
  const { router, sessions } = server;
  const { failures } = router;
  // * the generated server's own body, over its procedures and `checked` with its rules
  const interop = createServiceServer<typeof INTEROP_PROCEDURES>(INTEROP_PROCEDURES, {
    admissions: {
      known: {
        admits: ({ session }) => {
          const name = nameOf(session);

          if (name === 'breaks') {
            throw new Error('this admission breaks, on purpose');
          }

          return name === 'ada' || name === 'grace';
        },
        detail: 'this procedure knows nobody of that name',
      },
      nobody: {
        admits: () => {
          return false;
        },
        detail: 'this procedure admits nobody',
      },
      writer: {
        admits: ({ session }) => {
          return nameOf(session) === 'ada';
        },
        detail: 'this procedure lets writers alone in',
      },
    },
  });
  const cancellations = new Map<TransportServerConnectionHandle, number>();
  // by destination, its registration and the connection that registered it, in the order registered
  const destinations = new Map<
    number,
    { connectionHandle: TransportServerConnectionHandle; registration: IDestinationRegistration }
  >();
  // by connection and session, the ticks answers held, in the order they came
  const holds = new Map<string, IHold[]>();

  // the key a call's ticks are held under: its connection's, in its call's session
  const holdsKeyOf = ({
    connectionHandle,
    session,
  }: {
    connectionHandle: TransportServerConnectionHandle;
    session?: ICallSession | undefined;
  }): string => {
    return JSON.stringify([connectionHandle, sessionKeyOf(session?.identifier)]);
  };

  interop.on('echo', (request, response) => {
    return response(request.payload);
  });

  interop.on('fail', (_request, response) => {
    return response(null, InteropFailures.of('ON_PURPOSE', 'this procedure fails, on purpose'));
  });

  // cancelled first, it answers all the same, an answer its router must not send; it waits on its
  // server's clock, which its router runs on. Deaf, `heeds: false`, it waits on its timer alone and
  // counts no cancellation; `answersFirst`, it answers at once, then waits before it settles, its
  // resolver outliving its call (spec 9.2, step 3); any other member is ignored. Its pause is held
  // as spec 1.4 holds a duration, 0 refused too, before it answers or arms a timer; it answers the
  // held pause, never the number as given
  interop.on('slow', async (request, response) => {
    const { answersFirst, heeds, milliseconds } = request.payload as {
      answersFirst?: unknown;
      heeds?: unknown;
      milliseconds?: unknown;
    };
    const held = assertHeldFinite('milliseconds', milliseconds);
    const { clock: serverClock } = router;
    const isHeeding = heeds !== false;
    const isAnsweringFirst = answersFirst === true;

    if (isAnsweringFirst) {
      await response(held);
    }

    await new Promise((resolve) => {
      const timer = serverClock.setTimeout(() => {
        resolve(undefined);
      }, held);

      if (!isHeeding) {
        return;
      }

      request.signal.addEventListener(
        'abort',
        () => {
          serverClock.clearTimeout(timer);

          // answered first, its call ended before: nothing was cancelled
          if (!isAnsweringFirst) {
            cancellations.set(
              request.connectionHandle,
              (cancellations.get(request.connectionHandle) ?? 0) + 1
            );
          }

          resolve(undefined);
        },
        { once: true }
      );
    });

    if (!isAnsweringFirst) {
      await response(held);
    }
  });

  interop.on('cancellations', (request, response) => {
    return response(cancellations.get(request.connectionHandle) ?? 0);
  });

  interop.on('denied', (_request, response) => {
    return response(null);
  });

  interop.on('broken', () => {
    throw new Error('this procedure breaks, on purpose');
  });

  // its length a whole number up to MOST_LETTERS, checked before its answer is built: `repeat`
  // would read "3", true or null as a number and cut 0.5 down
  interop.on('bytes', (request, response) => {
    const { length } = request.payload as { length?: unknown };

    if (
      typeof length !== 'number' ||
      !Number.isInteger(length) ||
      length < 0 ||
      length > MOST_LETTERS
    ) {
      throw new Error(
        `bytes takes a whole length from 0 to ${String(MOST_LETTERS)}, not ${String(length)}`
      );
    }

    return response('x'.repeat(length));
  });

  // held, it subscribes its requester first, in its call's session, then answers once that
  // session's ticks on its connection notified
  interop.on('ticks', async (request, response) => {
    const { fail, hold } = (request.payload as { fail?: unknown; hold?: unknown } | null) ?? {};

    if (typeof hold !== 'number' || hold < 1) {
      return response(null);
    }

    response.registerNotification();

    const released = Promise.withResolvers<void>();
    const answered = Promise.withResolvers<void>();
    const key = holdsKeyOf(request);
    const sessionHolds = holds.get(key) ?? [];

    sessionHolds.push({
      release: () => {
        released.resolve();

        return answered.promise;
      },
      remaining: hold,
    });
    holds.set(key, sessionHolds);
    await released.promise;

    try {
      await (fail === true
        ? response(null, InteropFailures.of('ON_PURPOSE', 'this procedure fails, on purpose'))
        : response(null));
    } finally {
      answered.resolve();
    }
  });

  // notifies the subscription its call's session holds on its connection, or, given a role, each one
  // there whose session names it, then lets the ticks of its call's session it was the last for
  // answer, before it does
  interop.on('tick', async (request, response) => {
    const { key, role, value } = request.payload as { key?: string; role?: string; value: unknown };
    const { connectionHandle, session } = request;
    const sessionKey = sessionKeyOf(session?.identifier);
    const held = holdsKeyOf(request);

    await interop.to(connectionHandle).notify.ticks(value, {
      filter: ({ session: subscribed }) => {
        return role === undefined
          ? sessionKeyOf(subscribed?.identifier) === sessionKey
          : namesRole(subscribed, role);
      },
      ...(key === undefined ? {} : { key }),
    });

    const due: IHold[] = [];
    const still: IHold[] = [];

    for (const hold of holds.get(held) ?? []) {
      hold.remaining -= 1;
      (hold.remaining === 0 ? due : still).push(hold);
    }

    holds.set(held, still);
    await Promise.all(
      due.map((hold) => {
        return hold.release();
      })
    );

    return response(null);
  });

  // a new session each time, as the one it replaces ends: its token is drawn anew. A timeout not
  // given is left out, for the sessions' default, without end
  interop.on('login', (request, response) => {
    const { connectionTimeout, name, sessionTimeout } = request.payload as {
      connectionTimeout?: unknown;
      name: string;
      sessionTimeout?: unknown;
    };

    sessions.set({
      ...sessions.create(request.connectionHandle),
      connectionInactivityTimeout: durationOf('connectionTimeout', connectionTimeout),
      data: name,
      sessionInactivityTimeout: durationOf('sessionTimeout', sessionTimeout),
    });

    return response(name);
  });

  // ended before it answers, so its answer — or the failure ending a subscription — announces it. A
  // call in a credential's session is denied: SESSION_REQUIRED would have its client withdraw a
  // credential that holds
  interop.on('logout', (request, response) => {
    if (request.session?.identifier !== undefined) {
      return response(null, {
        ...failures.accessDenied,
        detail: "a call in a credential's session ends no connection's session",
      });
    }

    sessions.delete(request.connectionHandle);

    return response(null);
  });

  // the name its call's session holds, whatever its connection's holds meanwhile
  interop.on('whoami', (request, response) => {
    return response(nameOf(request.session));
  });

  // the server asks its client back, by a command, before it answers
  interop.on('ask', async (request, response) => {
    const time = await interop
      .to(request.connectionHandle)
      .command.clock(QUESTION, { timeout: CLOCK_MILLISECONDS });

    return response(time);
  });

  // its caller's connection, as the destination it names, with the audience it verifies, whoever
  // calls: one registered already whose connection is open, or that is no connection's, is the
  // caller's to hear about, not a mistake of the server's; one whose connection closed is
  // registered anew, in its place at once
  interop.on('register', (request, response) => {
    const given = request.payload as Partial<
      Record<'audience' | 'destination' | 'timeout', unknown>
    >;
    const { connectionHandle } = request;
    const destination = destinationOf(given.destination);
    const audience = audienceOf(given.audience);
    const timeout = durationOf('timeout', given.timeout);
    const isRegistered = router.destinations().some(({ destinationId }) => {
      return destinationId === destination;
    });
    const replaced = destinations.get(destination)?.registration;

    if (isRegistered && replaced?.isClosed !== true) {
      return response(
        null,
        InteropFailures.of('REGISTERED_ALREADY', 'that destination is registered already')
      );
    }

    const registration = router.registerDestination(
      { connectionHandle },
      {
        audience,
        destinationId: destination,
        replaces: isRegistered ? replaced : undefined,
        timeout,
      }
    );

    // ! taken out first, so the order kept is the order registered, the last one its connection's
    destinations.delete(destination);
    destinations.set(destination, { connectionHandle, registration });

    return response(destination);
  });

  // the destination its caller's connection registered last, taken out and forgotten
  interop.on('unregister', (request, response) => {
    const [destination, held] =
      [...destinations]
        .filter(([, { connectionHandle }]) => {
          return connectionHandle === request.connectionHandle;
        })
        .at(-1) ?? [];

    if (destination === undefined || held === undefined) {
      return response(false);
    }

    destinations.delete(destination);

    return response(held.registration.unregister());
  });

  // ends a credential's session by its identifier on every connection that keeps it, and nothing
  // else, and answers once it did
  interop.on('endSession', async (request, response) => {
    await router.endSession(identifierOf(request.payload));

    return response(null);
  });

  // ends every credential's session of an issuer on every connection that keeps one, and nothing
  // else, and answers once it did
  interop.on('endSessionsOf', async (request, response) => {
    await router.endSessionsOf(issuerOf(request.payload));

    return response(null);
  });

  // its rules took it before it came: an array of names, each of 1 to 3 characters
  interop.on('checked', (request, response) => {
    return response((namesOf(request.payload) ?? []).length);
  });

  interop.on('guarded', (request, response) => {
    return response(request.payload);
  });

  // never reached: its first rule admits nobody
  interop.on('barred', (_request, response) => {
    return response(null);
  });

  interop.offer(server);

  return interop;
};

/** What a client of the interop service answers its server: the `clock` command, `"noon"`. */
export const offerInteropClient = (interop: InteropClient): void => {
  interop.on('clock', (_request, response) => {
    return response('noon');
  });
};
