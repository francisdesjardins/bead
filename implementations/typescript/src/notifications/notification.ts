// ── Notification ──────────────────────────────────────────────────────────────

// dependencies

import { ProgrammerError, toError } from '../transport/errors';
import { noop } from '../runtime/noop';
import { writtenOf } from '../runtime/written-of';
import { CredentialScheme } from '../envelope/constants';
import { isPlain, isSamePayload, isSameWritten, type IWrittenPayload } from '../envelope/payloads';
import { DifferentRequestError, DisconnectError, FailureError } from '../failures/errors';
import { detailBoundOf } from '../failures/violations';
import { snapshot } from '../service/trace';
import { markCopy } from './copies';
import type { IGivenPayload } from '../service/requester';
import type {
  CallId,
  INotification,
  INotificationDependencies,
  INotificationLike,
  INotificationRegistration,
  INotificationSerializerClient,
  IProcedure,
  IReceivedFailure,
  IRegistrationOptions,
  IRequestDependencies,
  IRouterLike,
} from '../router/types';

// interfaces

/** What a notification takes from the manager that makes it. */
export interface INotificationContext<RequestPayload, ResponsePayload, NotificationPayload> {
  dependencies: INotificationDependencies<RequestPayload, ResponsePayload, NotificationPayload>;
  /** `callable`, named after the procedure and carrying it, as everything the manager makes is. */
  named: <Callable extends (...params: never[]) => unknown>(
    callable: Callable
  ) => Callable & IProcedure;
  /** Tells the manager the notification was dropped, and the failure that ended it, if any. */
  onDropped: (failure: IReceivedFailure | undefined) => void;
  /** The requester, by a copy's dependencies, of the call that subscribes what `subscribes` gives. */
  requesterOf: <Request, Response>(
    dependencies: IRequestDependencies<Request, Response>,
    subscribes: () => INotificationLike
  ) => (
    requestPayload: Request,
    options: Omit<IRegistrationOptions, 'joinExisting'> & { given: IGivenPayload }
  ) => Promise<{ callId: CallId; payload: Response }>;
  router: Pick<
    IRouterLike,
    | 'failures'
    | 'hasNotification'
    | 'limits'
    | 'registerNotification'
    | 'report'
    | 'unregisterNotification'
  >;
  /**
   * Tells `debug` of a notification that came in: the failure it met, or none, and its payload, or
   * none; nothing is built while nobody listens.
   */
  trace: (error: unknown, rx: unknown) => void;
}

/** One procedure's notification, and what gives a copy of it. */
export interface ICopiedNotification<RequestPayload, NotificationPayload> {
  readonly copyOf: CopyOf;
  /** The first of its copies, which its router holds for them all. */
  readonly notification: INotification<RequestPayload, NotificationPayload>;
}

/** A copy as what it shares sees it, its types set aside. */
interface ICopy {
  readonly serializer: NotificationSerializer;
}

/** What one ask is given: its copy, with the rules and the `unsubscribe` of that ask. */
interface IHandle extends Asked {
  readonly copy: ICopy;
  readonly notification: unknown;
}

/** A callback registered, and the copy that reads for it. */
interface IListening {
  readonly callback: (notification: never) => unknown;
  readonly copy: ICopy;
  /** Held as long as its callback, so that the same ask is given it again, and its copy. */
  readonly handle: IHandle;
}

// types

/** What a notification reads and writes its payloads with, whatever they carry. */
export type NotificationSerializer = INotificationSerializerClient<never, unknown, unknown>;

/** What tells apart two handles of one copy: their rules, and what leaves their subscription. */
type Asked = Readonly<Partial<Record<'failFast' | 'unsubscribe' | 'validate', unknown>>>;

/** The copy of a notification made for these codecs: the one it has, or another. */
export type CopyOf = <RequestPayload, ResponsePayload, NotificationPayload>(
  dependencies: INotificationDependencies<RequestPayload, ResponsePayload, NotificationPayload>
) => INotification<RequestPayload, NotificationPayload>;

/** What a copy read of a notification, or why it did not. */
type Reading =
  | { readonly error: FailureError; readonly value?: undefined }
  | { readonly error?: undefined; readonly value: unknown };

/** A request as it was written when its registration was made, or why it did not write. */
type Written =
  | { readonly payload: IWrittenPayload; readonly reason?: undefined }
  | { readonly payload?: undefined; readonly reason: unknown };

// constants

// what the other copies read, for a program of one
const NO_OTHERS: ReadonlyMap<ICopy, Reading> = new Map();

const NOBODY: readonly IListening[] = [];

// helpers

/**
 * Whether two serializers are one copy's: the same object, or two plain ones of the same members,
 * as two client sides of one service make.
 */
// ! two of one class share its methods, which may read what each holds in private
const isSameSerializer = (
  known: NotificationSerializer,
  asked: NotificationSerializer
): boolean => {
  if (known === asked) {
    return true;
  }

  // ! before the names are listed: an ask is compared with every copy not collected yet, and a list
  // made for each has the collector keep them all the longer
  if (
    !isSamePayload(known.decodeNotification, asked.decodeNotification) ||
    !isSamePayload(known.decode, asked.decode) ||
    !isSamePayload(known.encode, asked.encode)
  ) {
    return false;
  }

  const names = Reflect.ownKeys(asked) as (keyof NotificationSerializer)[];

  return (
    isPlain(known) &&
    isPlain(asked) &&
    names.length === Reflect.ownKeys(known).length &&
    names.every((name) => {
      // held by both: a member left undefined is not one the other has not
      return Object.hasOwn(known, name) && isSamePayload(known[name], asked[name]);
    })
  );
};

// ! compares all that a handle keeps beside its copy: left out, a member would be the first ask's until
// the collector took that handle, and the next ask's from then on
const isSameAsk = (known: Asked, asked: Asked): boolean => {
  return (
    known.validate === asked.validate &&
    (known.failFast ?? false) === (asked.failFast ?? false) &&
    known.unsubscribe === asked.unsubscribe
  );
};

/** `payload` as `serializer` writes it now, or what that threw. */
const writtenBy = <Request>(
  serializer: INotificationSerializerClient<Request, unknown, unknown>,
  payload: Request
): Written => {
  try {
    // ! a copy: a codec may give the caller's own bytes, as `raw` does, which it can write in after.
    // Called on its serializer, which a class may hold its state in
    const bytes = new Uint8Array(serializer.encode(payload));

    return { payload: { bytes, encode: serializer.encode } };
  } catch (reason) {
    return { reason };
  }
};

// definition

/**
 * One procedure's notification, as a service manager makes it: a callable that registers a
 * callback, one request going out however many register at once, and what the router calls — its
 * `trigger`, with each notification, and its `drop`, when the other end ended its subscription. A
 * `window` that is not a whole number above 0 is a {@link ProgrammerError}. Its `copyOf` gives the
 * callable of another ask: a copy is its codecs, each reads by its own, and the copies share its
 * state, its subscription and its callbacks. Two asks by the same codecs are one copy, each judged by
 * the rules it gave.
 */
export const createNotification = <RequestPayload, ResponsePayload, NotificationPayload>(
  procedure: IProcedure,
  context: INotificationContext<RequestPayload, ResponsePayload, NotificationPayload>
): ICopiedNotification<RequestPayload, NotificationPayload> => {
  const { named, onDropped, requesterOf, router, trace } = context;
  // named apart from a browser's global
  const notificationWindow = context.dependencies.window;

  if (
    notificationWindow !== undefined &&
    (!Number.isSafeInteger(notificationWindow) || notificationWindow < 1)
  ) {
    throw new ProgrammerError(
      `a window is a whole number above 0, not ${writtenOf(notificationWindow)}`
    );
  }

  /**
   * The notification's state, each variable answering one question. `listening`: which callbacks
   * are registered, in their order, whichever copy reads for each? `registering`: is its one
   * request in flight? Callbacks registering meanwhile wait on it, so the router sees one request
   * and one registration. `ending`: is the last callback leaving, or a request in flight as the
   * notification was dropped settling? The next request waits for it. `subscriber`: which copy's
   * request subscribed last? `held`: what the request that subscribed was written to, or the one in
   * flight; none, when it is not known? `unsubscribe`: what tells the other end it is left, by the
   * call and the answer that subscribed? `generation`: how many times the notification was dropped
   * with its connection, so a registration that began before a drop — its `own` generation — knows it
   * was dropped.
   */
  let listening: IListening[] = [];
  let registering: Promise<void> | undefined;
  let ending: Promise<unknown> | undefined;
  let subscriber: ICopy | undefined;
  let held: IWrittenPayload | undefined;
  let unsubscribe: (() => Promise<unknown>) | undefined;
  let generation = 0;
  // the handles but the first, each held by its callable and its callbacks alone: a function
  // written in place is new at each ask, and a list that held them would grow with the asks
  let handles: WeakRef<IHandle>[] = [];

  const remove = (listener: IListening): boolean => {
    const index = listening.indexOf(listener);

    if (index !== -1) {
      listening.splice(index, 1);
    }

    return index !== -1;
  };

  const dropped = (): DisconnectError => {
    return new DisconnectError(`${procedure.procedureName} was dropped with its connection`);
  };

  const assertNotDropped = (own: number): void => {
    if (own !== generation) {
      throw dropped();
    }
  };

  // `subscribe` sends a copy's own request, and gives what unsubscribes, by its own answer
  const register = async (
    own: number,
    subscribe: () => Promise<(() => Promise<unknown>) | undefined>
  ): Promise<void> => {
    // what it says is heard by who left, or by those dropped
    await ending?.catch(noop);

    // held before it is asked for: a notification sent right behind the answer can come in the
    // same read as the answer, before anything waiting on the answer runs
    try {
      await router.registerNotification(notification);
      // ! a subscription made for callbacks dropped would reach none, and nothing would leave it
      assertNotDropped(own);

      const left = await subscribe().catch((reason: unknown) => {
        // ! a router refuses as a programmer's error the call for a notification it holds no more: one
        // let go of as it was about to ask went with its connection
        throw reason instanceof ProgrammerError && !router.hasNotification(notification)
          ? dropped()
          : reason;
      });

      assertNotDropped(own);
      unsubscribe = left;
    } catch (reason) {
      // ! a router may hold it when what follows fails, as a subscription can, or tell it dropped once
      // it was registered again: let go before this settles, for the next to register it
      if (router.hasNotification(notification)) {
        await router.unregisterNotification(notification).catch(noop);
      }

      throw reason;
    }
  };

  // the last callback out stops the notification: at the other end first, when it can be told,
  // so none comes for it after, then in the router
  const leave = async (): Promise<void> => {
    const left = unsubscribe;
    // taken away at the other end, acknowledged: nothing is left there to cancel
    let isAcknowledged = false;

    unsubscribe = undefined;
    held = undefined;

    try {
      if (left !== undefined) {
        await left();
        isAcknowledged = true;
      }
    } finally {
      await router.unregisterNotification(notification, { cancel: !isAcknowledged }).catch(noop);
    }
  };

  // ! what comes as the last callback leaves is of the subscription left: those registered meanwhile asked
  // for another, and hear none of it
  const hearing = (): readonly IListening[] => {
    return ending === undefined ? listening : NOBODY;
  };

  const readBy = ({ serializer }: ICopy, payload: Uint8Array): Reading => {
    try {
      return { value: serializer.decodeNotification(payload) };
    } catch (reason) {
      return {
        error: new FailureError(
          // ! a detail of the side's own words: its codec's reason, in spec 17.2's words; the
          // rest in its cause
          { ...router.failures.payloadUndecodable, detail: toError(reason).message },
          { cause: reason, procedureAddress: procedure }
        ),
      };
    }
  };

  const reportUnread = (readings: ReadonlyMap<ICopy, Reading>): void => {
    for (const { error } of readings.values()) {
      if (error !== undefined) {
        router.report(error);
      }
    }
  };

  const drop = (failure?: IReceivedFailure): void => {
    // the other end forgot the subscription, with its connection or with a failure: the
    // callbacks hear nothing more, their registrations have nothing left to take away, and the
    // next asks anew
    generation += 1;
    unsubscribe = undefined;
    held = undefined;
    listening = [];

    // ! its request asked for those dropped: a registration that joined it would find nothing held
    if (registering !== undefined) {
      ending = registering;
      registering = undefined;
    }

    onDropped(failure);
  };

  const trigger = (payload: Uint8Array): Promise<PromiseSettledResult<unknown>[]> => {
    if (!router.hasNotification(notification)) {
      throw new ProgrammerError(`${procedure.procedureName} should not have been triggered`);
    }

    // ! as the last callback leaves none listens, and the copy that subscribed reads: no callback
    // may ever have been registered on another
    const earliest = hearing()[0]?.copy ?? subscriber ?? first;
    let rest: Set<ICopy> | undefined;

    // listed before any reads, since a codec may register a callback
    for (const { copy } of hearing()) {
      if (copy !== earliest) {
        rest = (rest ?? new Set()).add(copy);
      }
    }

    // ! each of several reads bytes of its own: a codec may write in what it is given, or transfer it.
    // Never by `slice`, which gives a Node Buffer's own bytes again
    const reading = readBy(earliest, rest === undefined ? payload : new Uint8Array(payload));
    const others =
      rest === undefined
        ? NO_OTHERS
        : new Map(
            Array.from(rest, (copy) => {
              return [copy, readBy(copy, new Uint8Array(payload))] as const;
            })
          );
    const heard =
      reading.error === undefined
        ? reading
        : others.values().find(({ error }) => {
            return error === undefined;
          });

    // a notification none reads fails here, the first's failure for the router to report
    if (reading.error !== undefined && heard === undefined) {
      reportUnread(others);
      trace(reading.error, undefined);

      throw reading.error;
    }

    trace(undefined, heard?.value);

    if (reading.error !== undefined) {
      router.report(reading.error);
    }

    reportUnread(others);

    const returned: unknown[] = [];

    // ! those registered once it is read and traced, never before: one taken away meanwhile hears
    // nothing, and the first of a copy that did not read this one hears the next
    for (const { callback, copy } of Array.from(hearing())) {
      const own = copy === earliest ? reading : others.get(copy);

      if (own === undefined || own.error !== undefined) {
        continue;
      }

      // one that throws before it returns has settled: reported in its turn, the ones after it
      // called
      try {
        returned.push(callback(own.value as never));
      } catch (reason) {
        router.report(toError(reason));
      }
    }

    return Promise.allSettled(returned);
  };

  const make = <Request, Response, Payload>(
    dependencies: INotificationDependencies<Request, Response, Payload>,
    copy: ICopy
  ) => {
    const { failFast, serializer, unsubscribe: unsubscribeOf, validate } = dependencies;
    const requester = requesterOf(dependencies, () => {
      return notification;
    });

    const subscribe = async (
      requestPayload: Request,
      { given, options }: { given: IGivenPayload; options: IRegistrationOptions | undefined }
    ) => {
      const credential: { scheme: unknown } | undefined = options?.credential;

      if (credential !== undefined && credential.scheme !== CredentialScheme.NONE) {
        throw new ProgrammerError('a registration gives no credential, or none in writing');
      }

      // a notification's own request names no connection. It presents its client's default credential,
      // unless it gives none
      const { callId, payload } = await requester(requestPayload, {
        credential: options?.credential,
        destinationId: options?.destinationId,
        signal: options?.signal,
        timeout: options?.timeout,
        given,
      });

      return unsubscribeOf === undefined
        ? undefined
        : () => {
            return unsubscribeOf(callId, payload);
          };
    };

    const callable: INotification<Request, Payload> = Object.assign(
      named(
        async (
          requestPayload: Request,
          callback: (notification: Payload) => unknown,
          options?: IRegistrationOptions
        ): Promise<INotificationRegistration> => {
          // a caller in JavaScript may leave it out, and every notification would fail
          if (typeof callback !== 'function') {
            throw new ProgrammerError(`${procedure.procedureName} is registered with a callback`);
          }

          // ! written once, as it is given, before anything is decided: its codec is the application's, and
          // what is compared is what goes, whatever its caller does with it meanwhile
          const written = writtenBy(serializer, requestPayload);
          // ! decided as it is made, before any wait: the first to register asks for all, also while the
          // last one leaves, when the router still holds what it is about to let go of. A registration
          // in flight is waited on even when the router already holds it
          const subscribes =
            registering === undefined &&
            (ending !== undefined || !router.hasNotification(notification));

          const isSame =
            held !== undefined &&
            written.payload !== undefined &&
            isSameWritten(held, written.payload);

          // ! before it listens: one refused hears nothing
          if (!subscribes && !isSame && options?.joinExisting !== true) {
            throw written.payload === undefined
              ? written.reason
              : new DifferentRequestError(procedure);
          }

          // ! held no more, with nothing under way: its application let go of it by hand. Those registered on
          // that subscription asked for it, not for what another request asks for
          if (subscribes && !isSame && ending === undefined && listening.length > 0) {
            generation += 1;
            unsubscribe = undefined;
            listening = [];
          }

          // ! in the call, as it was written: judged or copied at its turn, it could be another by then. One
          // that joins is neither
          const given: IGivenPayload | undefined = subscribes
            ? {
                judged: validate?.(requestPayload, {
                  failFast: failFast ?? false,
                  maximumBytes: detailBoundOf(router.limits),
                }),
                tx: snapshot(requestPayload),
                write: () => {
                  if (written.payload === undefined) {
                    throw written.reason;
                  }

                  // ! bytes of its own: a transport may hand them to another thread
                  return new Uint8Array(written.payload.bytes);
                },
              }
            : undefined;
          const own = generation;
          // this registration's own, so taking it away takes no other of the same callback
          const listener: IListening = { callback, copy, handle };

          // listening first, so a notification the registration lets through is not lost
          listening.push(listener);

          try {
            if (given !== undefined) {
              const settling = register(own, () => {
                subscriber = copy;

                return subscribe(requestPayload, { given, options });
              })
                .catch((reason: unknown) => {
                  // ! one that failed holds nothing, and another's may have taken its place by now
                  if (registering === settling) {
                    held = undefined;
                  }

                  throw reason;
                })
                .finally(() => {
                  // ! its own mark alone: another drop may have the next request wait for another by now
                  if (registering === settling) {
                    registering = undefined;
                  } else if (ending === settling) {
                    ending = undefined;
                  }
                });

              registering = settling;
              held = written.payload;
            }

            await registering;
            // dropped with its connection meanwhile: nothing is left to listen to
            assertNotDropped(own);
          } catch (reason) {
            remove(listener);

            throw reason;
          }

          const unregister = async (): Promise<void> => {
            // dropped with its connection, or taken away already
            if (own !== generation || !remove(listener)) {
              return;
            }

            if (listening.length === 0) {
              const left = Promise.withResolvers<undefined>();

              // ! marked before it leaves: `unsubscribe` is the application's, and may register again
              ending = left.promise;

              try {
                await leave();
              } finally {
                // not what a drop had the next request wait for meanwhile
                if (ending === left.promise) {
                  ending = undefined;
                }

                left.resolve(undefined);
              }
            }
          };

          return { unregister, [Symbol.asyncDispose]: unregister };
        }
      ),
      { drop, trigger, window: notificationWindow }
    );
    const handle = { copy, failFast, notification: callable, unsubscribe: unsubscribeOf, validate };

    return handle;
  };

  const first: ICopy = { serializer: context.dependencies.serializer };
  const made = make(context.dependencies, first);
  const { notification } = made;

  const copyOf: CopyOf = <Request, Response, Payload>(
    dependencies: INotificationDependencies<Request, Response, Payload>
  ) => {
    const { serializer } = dependencies;
    let copy = isSameSerializer(first.serializer, serializer) ? first : undefined;
    let known: IHandle | undefined =
      copy !== undefined && isSameAsk(made, dependencies) ? made : undefined;

    if (known === undefined) {
      // ! what nothing holds any more leaves the list here
      handles = handles.filter((reference) => {
        const handle = reference.deref();

        if (handle !== undefined) {
          // the same codecs by other rules: one copy, so one reading
          copy ??= isSameSerializer(handle.copy.serializer, serializer) ? handle.copy : undefined;
          known ??= handle.copy === copy && isSameAsk(handle, dependencies) ? handle : undefined;
        }

        return handle !== undefined;
      });
    }

    // the same functions, so of the types they were first asked for with
    if (known !== undefined) {
      return known.notification as INotification<Request, Payload>;
    }

    const handle = make(dependencies, copy ?? { serializer });

    markCopy(handle.notification, notification);
    handles.push(new WeakRef(handle));

    return handle.notification;
  };

  return { copyOf, notification };
};
