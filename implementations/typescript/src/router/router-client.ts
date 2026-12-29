// ── Router client ─────────────────────────────────────────────────────────────

// dependencies

import { clockOf, createLettingGo, guardedClock } from '../runtime/clock';
import { createEmitter, createTell, tellError } from '../runtime/emitter';
import { ProgrammerError, toError } from '../transport/errors';
import { createEventMethods } from '../transport/lifecycle';
import { noop } from '../runtime/noop';
import { CLOSE_EVENT, MESSAGE_EVENT, RECONNECT_EVENT } from '../transport/constants';
import type { ITransportMessage } from '../transport/types';
import {
  connectionSessionOf,
  presentedCredentialOf,
  uncarriedOf,
} from '../credentials/call-session';
import {
  CLIENT_FAILURES,
  CredentialScheme,
  EnvelopeKind,
  SERVER_CONNECTION_HANDLE,
} from '../envelope/constants';
import {
  assertLimitsHoldJwt,
  createCredentialResolver,
  presentsJwtOf,
  takesJwtOf,
} from '../credentials/credentials';
import { DisconnectError, FailureError } from '../failures/errors';
import { checkDeclaration, checkProcedureKind } from '../service/identity';
import { attachedTo, type IHearingSeries } from '../debug/metrics-registry';
import { createProcedureMap } from './procedure-map';
import { createRouterCore } from './core';
import { limitsOf } from './limits';
import { DISPOSED } from './writer';
import { createCallSignals } from './call-signals';
import { createTelling, toldOf } from './telling';
import { AUTHENTICATE } from '../envelope/authenticate';
import { createAuthenticating } from '../credentials/authenticating';
import type {
  CallId,
  DefaultCredential,
  INotificationLike,
  IRouterLimits,
  RouterActivity,
  SessionToken,
} from './types';
import type {
  IRouterClient,
  IRouterClientInternal,
  IRouterClientOptions,
  IRouterClientTransportLike,
  RouterClientConnectionHandle,
  RouterClientEventMap,
} from './client-types';

export {
  CLIENT_FAILURES,
  CredentialScheme,
  EnvelopeKind,
  FailureScope,
  INTAKE_DEFAULTS,
  LIMIT_DEFAULTS,
  ProtocolCode,
  SERVER_CONNECTION_HANDLE,
  SERVER_FAILURES,
} from '../envelope/constants';
export type { AccessTokenProvider, IAccessTokenAsk } from '../credentials/authenticating';
export { filterEnvelopeDebug, parseDebugFilter } from '../debug/filter';
export {
  createMetricsRegistry,
  METRICS_CONTENT_TYPE,
  METRICS_REGISTRY_DEFAULTS,
} from '../debug/metrics-registry';
export type {
  IMetricsExposition,
  IMetricsRegistry,
  IMetricsRegistryOptions,
  IProcedureSeries,
} from '../debug/metrics-registry';
export { DisconnectError, FailureError } from '../failures/errors';
export { errorLineOf } from '../failures/error-line';
export { escapedOf } from '../failures/escaped';
export { LONGEST_TIMER, PLATFORM_CLOCK } from '../runtime/clock';
export type { IClock, TimeoutId } from '../runtime/clock';
export { CancelError, GenericError, ProgrammerError, TimeoutError } from '../transport/errors';
export type {
  Announcement,
  CallId,
  Credential,
  DebugFilterSource,
  DefaultCredential,
  DestinationId,
  EnvelopeHeader,
  FailureOrigin,
  HandedCredential,
  ICancelHeader,
  IChunkHeader,
  ICreditHeader,
  ICredentials,
  IDebugFilter,
  IElsewhereSession,
  IFailure,
  IFailureHeader,
  INotificationHeader,
  IProtocolFailure,
  IHandedRequestHeader,
  IIntakeLimits,
  IntakeLimitsOptions,
  IRequestHeader,
  IResultHeader,
  ICallSession,
  IRouterResult,
  IRouterFailures,
  IRouterLimits,
  RedactedHeader,
  RequestCredential,
  RouterLimitsOptions,
  RouterSide,
  SessionIdentifier,
  SessionToken,
} from './types';
export type { IJwtKey, Jwk, JwtAlgorithm } from '../credentials/jwt-verifier';
export type {
  IRouterClient,
  IRouterClientOptions,
  IRouterClientTransportLike,
  IRouterDebugInfo,
  ROUTER_CLIENT_EVENTS,
  RouterClientActivity,
  RouterClientConnectionHandle,
  RouterClientEventMap,
} from './client-types';

// interfaces

/**
 * A notification bound to the call that subscribed it, how long that call was given, its pacing
 * when it asked for one, whether its answer came, and the series it counts into, when counted.
 */
interface IBoundNotification {
  callId: CallId;
  hearing: IHearingSeries | undefined;
  isAnswered: boolean;
  notification: INotificationLike;
  pacing: IClientPacing | undefined;
  timeout: number;
}

/**
 * A paced subscription, as its client counts it: the notifications credited, those whose callbacks
 * settled, and how many may be under way.
 */
interface IClientPacing {
  creditEnd: number;
  settled: number;
  readonly window: number;
}

// helpers

/**
 * `credential` as a default a client presents: a `JWT` or an `ELSEWHERE`, frozen, or none; `OPAQUE`,
 * which a call asks for alone, or any other, is a {@link ProgrammerError}, and so is a `JWT` past
 * what `limits` hold (spec 12.2).
 */
const defaultCredentialOf = (
  credential: DefaultCredential | undefined,
  limits: IRouterLimits
): DefaultCredential | undefined => {
  if (credential === undefined) {
    return undefined;
  }

  const { scheme } = credential as { scheme: unknown };

  if (scheme !== CredentialScheme.JWT && scheme !== CredentialScheme.ELSEWHERE) {
    throw new ProgrammerError(
      `a client presents a JWT or an ELSEWHERE by default, never scheme ${String(scheme)}: OPAQUE goes on a call that asks for it`
    );
  }

  // what it presents is checked as a call presents it, before anything is kept
  presentedCredentialOf(credential, { failures: CLIENT_FAILURES, token: undefined });

  // a default given as the router is built was judged with its limits already; one set later is
  // judged here
  if (presentsJwtOf(credential)) {
    assertLimitsHoldJwt(limits);
  }

  return Object.freeze({ ...credential });
};

/** Whether two defaults are one credential: the same scheme, and the same token or value carried. */
const isSameCredential = (first: DefaultCredential, second: DefaultCredential): boolean => {
  return first.scheme === CredentialScheme.JWT
    ? second.scheme === CredentialScheme.JWT && first.token === second.token
    : second.scheme === CredentialScheme.ELSEWHERE && first.carried === second.carried;
};

const isTimeoutOf = (timeout: number): boolean => {
  return timeout > 0 && timeout !== Infinity;
};

const OPAQUE = Object.freeze({ scheme: CredentialScheme.OPAQUE });
const INSECURE =
  'its transport leaves the machine in the clear, which a bearer credential never crosses';

// definition

/**
 * The client side of a router, over any transport that meets {@link IRouterClientTransportLike};
 * the transport must deliver binary as `'arraybuffer'` or `'nodebuffer'`. The request itself — its
 * call id, its pairing, its timeout and its cancel — is the core's: this router binds the
 * notifications, and learns the session.
 *
 * Requests are paired with their results and failures by call id; the server's own requests go to
 * the resolvers registered, by service and procedure, and its notifications to the notification
 * whose subscription opened their call. What no call waits on is reported as `error`.
 *
 * It runs on its transport's clock: one given that differs, or a transport that names none, is a
 * {@link ProgrammerError}.
 *
 * @example
 * import { createRouterClient } from '@francisdesjardins/bead/router-client';
 * import { createWebSocketTransportClient } from '@francisdesjardins/bead/websocket-transport-client';
 *
 * const router = createRouterClient(createWebSocketTransportClient());
 *
 * router.on('error', (error) => {
 *   console.error(error);
 * });
 * await router.transport.connect({ host, port });
 */
export const createRouterClient = <Transport extends IRouterClientTransportLike>(
  transport: Transport,
  options?: IRouterClientOptions
): IRouterClient<Transport> => {
  const clock = clockOf(
    { beneath: transport.clock, given: options?.clock },
    { below: 'its transport', layer: "a client's router" }
  );
  // * its limits first, the floor of a JWT it takes or presents among them, before its credentials
  // and its intake (spec 12.2)
  const limits = limitsOf(options?.limits);

  if (takesJwtOf(options?.credentials) || presentsJwtOf(options?.credential)) {
    assertLimitsHoldJwt(limits);
  }

  // * what it tells its application, the core's and its own, runs within one telling: what that
  // application does with it from within one is taken in a later turn (spec 9.0; decision 0045)
  const telling = createTelling();
  const callSignals = createCallSignals();
  const emitter = toldOf(createEmitter<RouterClientEventMap>(), telling);
  // what it counts its calls and notifications through, attached to the registry it was given
  const metrics = attachedTo(options?.metricsRegistry);
  // the notification registered for each procedure, until it is unregistered or dropped
  const notifications = createProcedureMap<INotificationLike>();
  // the series each notification registered counts into, declared as it was registered
  const hearings = new WeakMap<INotificationLike, IHearingSeries>();
  // each subscription by the call id that opened it, and each notification's call id
  const subscriptions = new Map<CallId, IBoundNotification>();
  const callIds = new Map<INotificationLike, CallId>();

  // ! each of its timers is armed and cleared on this one, never on `clock`: one armed there would
  // fire once its clear failed (decision 0011)
  const timing = guardedClock(clock, (reason) => {
    report(reason);
  });
  // what resolves a command's JWT or ELSEWHERE, on the router's clock
  const credentials = createCredentialResolver(options?.credentials, { clock: timing });

  let sessionToken: SessionToken | undefined;

  // an error nobody waits on still has somewhere to go, when someone listens; what a listener of
  // it throws is dropped (spec 15.1)
  const report = (error: Error): void => {
    tellError(emitter, [error]);
  };
  // what a listener throws is reported, and the call or the envelope goes on as if nobody listened
  const tell = createTell(emitter, report);

  // nothing is built while nobody listens: activity comes with every call and notification
  const tellActivity = (activity: RouterActivity): void => {
    if (emitter.listenerCount('activity') > 0) {
      tell('activity', [activity]);
    }
  };

  // a paced subscription credits as far as its window reaches past what settled, once that is half
  // a window past its credit, as a transfer's credit is renewed; one unbound meanwhile credits
  // nothing
  const renew = (subscription: IBoundNotification | undefined): void => {
    if (
      subscription?.pacing === undefined ||
      subscriptions.get(subscription.callId) !== subscription
    ) {
      return;
    }

    const { callId, pacing } = subscription;
    const creditEnd = pacing.settled + pacing.window;

    if (creditEnd - pacing.creditEnd < pacing.window / 2) {
      return;
    }

    pacing.creditEnd = creditEnd;
    core
      .send(
        {
          header: { callId, creditEnd, kind: EnvelopeKind.CREDIT, paced: true },
          kind: EnvelopeKind.CREDIT,
        },
        SERVER_CONNECTION_HANDLE
      )
      .catch((reason: unknown) => {
        report(toError(reason));
      });
  };

  // a notification's callbacks, settled: what each rejected with is reported, and a paced
  // subscription counts it done
  const settle = async (
    subscription: IBoundNotification,
    settling: Promise<PromiseSettledResult<unknown>[]>
  ): Promise<void> => {
    for (const settled of await settling) {
      if (settled.status === 'rejected') {
        report(toError(settled.reason));
      }
    }

    if (subscription.pacing !== undefined) {
      subscription.pacing.settled += 1;
      renew(subscription);
    }
  };

  // unbinds the call a notification is bound to, and gives it: its call id, and how long it was
  // given, for as long as the call id stays reserved
  const unbind = (
    notification: INotificationLike
  ):
    | { callId: CallId; connectionHandle: RouterClientConnectionHandle; timeout: number }
    | undefined => {
    const callId = callIds.get(notification);
    const subscription = callId === undefined ? undefined : subscriptions.get(callId);

    if (callId === undefined || subscription === undefined) {
      return undefined;
    }

    callIds.delete(notification);
    subscriptions.delete(callId);

    return { callId, connectionHandle: SERVER_CONNECTION_HANDLE, timeout: subscription.timeout };
  };

  const core = createRouterCore<RouterClientConnectionHandle>(
    {
      credentialSchemes: credentials.schemes,
      failures: CLIENT_FAILURES,

      activity: tellActivity,
      // a server that has its client refuse its commands past what their resolvers outlive is
      // left: the client disconnects its transport (spec 9.2, step 3)
      close: () => {
        return transport.disconnect?.();
      },
      isCallIdInUse: (callId) => {
        return subscriptions.has(callId);
      },
      onNotification: (header, { payload }) => {
        const subscription = subscriptions.get(header.callId);

        if (subscription === undefined) {
          const detail = `no subscription under call ${String(header.callId)}`;
          const unknown = new FailureError(
            { ...CLIENT_FAILURES.subscriptionUnknown, detail },
            { header }
          );

          return (report(unknown), undefined);
        }

        // heard as it is paired with its subscription, whether it decodes or not
        subscription.hearing?.heard();

        // a trigger that throws, its payload not decoded say, is reported and settles with no
        // callback: the notifications after it still arrive, and a paced subscription counts it done
        let settling: Promise<PromiseSettledResult<unknown>[]> = Promise.resolve([]);

        try {
          settling = subscription.notification.trigger(payload);
        } catch (reason) {
          report(toError(reason));
        }

        void settle(subscription, settling);

        return (tellActivity('notification'), undefined);
      },
      // a failure after its result ends a subscription the server ended — its session ended, say:
      // the notification is dropped here too, and told, so the next registration asks anew
      onUnpairedFailure: ({ failure, header }) => {
        const subscription = subscriptions.get(header.callId);

        if (subscription === undefined) {
          return false;
        }

        const { hearing, isAnswered, notification } = subscription;
        const call = unbind(notification);

        // * dropped at this end once answered; one refused in its own answer is its call's failure
        if (isAnswered) {
          hearing?.dropped(failure);
        }

        if (notifications.get(notification) === notification) {
          notifications.delete(notification);
        }

        // the server ended it: nothing is left there to cancel, and what was on its way is dropped in
        // silence
        if (call !== undefined) {
          core.reserve(call);
        }

        try {
          notification.drop?.(failure);
        } catch (reason) {
          report(toError(reason));
        }

        return true;
      },
      // the session is the server's to give: an answer announces it when it changes, and carries
      // none otherwise
      onAnswerReceived: ({ credential }) => {
        if (credential !== undefined) {
          sessionToken =
            credential.scheme === CredentialScheme.OPAQUE ? credential.token : undefined;

          if (sessionToken === undefined) {
            authenticating?.ended();
          }
        }
      },
      // ! its transport paused whole, its one connection's, within the turn that counted the
      // envelope: a transport's pair never tells a listener within it (decision 0046)
      pause: () => {
        transport.pause();
      },
      report,
      resume: () => {
        transport.resume();
      },
      send: (message) => {
        return transport.send(message);
      },
      // a command runs in the session this client learned, as a request runs in its connection's;
      // one presenting a JWT or an ELSEWHERE, in the credential's session it resolves to
      sessionOf: ({ header, transportCredential }, signal) => {
        const { credential } = header;

        return credential?.scheme === CredentialScheme.JWT ||
          credential?.scheme === CredentialScheme.ELSEWHERE
          ? credentials.resolve({ credential, transportCredential }, signal)
          : connectionSessionOf(credential, { token: sessionToken });
      },
      isTracing: () => {
        return emitter.listenerCount('debug') > 0;
      },
      trace: (direction, { header }) => {
        tell('debug', [{ connectionHandle: SERVER_CONNECTION_HANDLE, direction, header }]);
      },
    },
    { callSignals, clock: timing, intake: options?.intake, limits, metrics, telling }
  );

  const { accessToken } = options ?? {};

  if (accessToken !== undefined && options?.credential !== undefined) {
    throw new ProgrammerError(
      'a client is given an accessToken or a default credential, never both'
    );
  }

  // ! its server's own refusal, never a destination's behind a relay
  const isServers = (
    reason: unknown,
    {
      code,
    }: Pick<(typeof CLIENT_FAILURES)['sessionRequired' | 'accessDenied' | 'serviceUnknown'], 'code'>
  ): boolean => {
    return (
      reason instanceof FailureError &&
      reason.origin !== 'local' &&
      reason.relays === 0 &&
      reason.isProtocol(code)
    );
  };

  // the series its authentications count into, declared before any goes
  const series = accessToken === undefined ? undefined : metrics?.declareRequester(AUTHENTICATE);
  // what authenticates its connection; none without an access token
  const authenticating =
    accessToken === undefined
      ? undefined
      : createAuthenticating({
          accessToken,
          clock: timing,
          isAnother: (reason) => {
            return isServers(reason, CLIENT_FAILURES.accessDenied);
          },
          isRefusal: (reason) => {
            return isServers(reason, CLIENT_FAILURES.sessionRequired);
          },
          isUnsupported: (reason) => {
            return isServers(reason, CLIENT_FAILURES.serviceUnknown);
          },
          lose: () => {
            // ! nothing runs in the session it leaves from this turn on, whenever its close is told
            onClose();
            void transport.disconnect?.({ isClean: false }).catch(() => {
              return undefined;
            });
          },
          refusal: (detail, cause) => {
            return new FailureError({ ...CLIENT_FAILURES.serviceUnknown, detail }, { cause });
          },
          report: (reason) => {
            report(toError(reason));
          },
          reject: (reason) => {
            core.rejectWaiting(reason);
          },
          request: async (payload, signal) => {
            const result = await core.request(payload, {
              series,
              connectionHandle: SERVER_CONNECTION_HANDLE,
              options: { signal, timeout: Infinity },
              procedure: AUTHENTICATE,
            });

            return result.payload;
          },
        });

  // the handle's mark, set at once by its dispose: a call or an answer made after it fails unsent
  let isDisposeMarked = false;
  // what its dispose gives, kept for a second
  let disposed: Promise<void> | undefined;

  // the credential every call presents but one that gives its own, or none, until withdrawn
  let defaultCredential = defaultCredentialOf(options?.credential, core.limits);
  // ! withdrawn, a call that would present the default fails before it goes, until the application
  // gives it again, or none: it never falls to its connection's session in silence (spec 13.4)
  let isWithdrawn = false;

  // binds the calls of a subscription as their call ids are drawn: before the request goes out, so
  // a notification right behind its result is heard — paced, when the notification has a window, its
  // first credited by asking; `release` unbinds a call that did not take
  const bindingOf = (notification: INotificationLike, timeout: number) => {
    let bound: CallId | undefined;

    return {
      onCallId: (callId: CallId) => {
        // the call it was bound to before is cancelled, so the server holds it no longer
        const previous = unbind(notification);

        if (previous !== undefined) {
          core.cancel(previous);
        }

        subscriptions.set(callId, {
          callId,
          hearing: hearings.get(notification),
          isAnswered: false,
          notification,
          pacing:
            notification.window === undefined
              ? undefined
              : { creditEnd: 1, settled: 0, window: notification.window },
          timeout,
        });
        callIds.set(notification, callId);
        bound = callId;
      },
      // a subscription that did not take holds nothing, whatever ended it
      release: () => {
        if (bound !== undefined && callIds.get(notification) === bound) {
          unbind(notification);
        }
      },
    };
  };

  // the server forgets a connection's subscriptions with it: so does the client, and tells each,
  // counting each answered dropped as closed
  const dropNotifications = (): void => {
    const dropped = [...notifications.values()];

    for (const { hearing, isAnswered } of subscriptions.values()) {
      if (isAnswered) {
        hearing?.dropped(undefined);
      }
    }

    // emptied first, so what a drop registers again is the next connection's
    notifications.clear();
    subscriptions.clear();
    callIds.clear();

    // * each told within the telling, whatever dropped it: a transport's close, its dispose
    telling.heard(() => {
      for (const notification of dropped) {
        try {
          notification.drop?.();
        } catch (reason) {
          report(toError(reason));
        }
      }
    });
  };

  // what a transport carried beside the envelope goes with it: a command presenting ELSEWHERE
  // stands for it
  const onMessage = (message: ITransportMessage): void => {
    core.receive(message, SERVER_CONNECTION_HANDLE);
  };

  // a call that presented the default, refused SESSION_REQUIRED through relays or not, withdraws it
  // while it is still that credential by value, set again or not: a later call that would present
  // it fails before it goes, and the application hears of it by its scheme alone
  const withdraw = (reason: unknown, presented: DefaultCredential | undefined): void => {
    if (
      presented !== undefined &&
      defaultCredential !== undefined &&
      isSameCredential(presented, defaultCredential) &&
      reason instanceof FailureError &&
      reason.origin !== 'local' &&
      // ! a failure that overtook its result in a listen's batch ends a subscription the server
      // had answered: it withdraws nothing (spec 13.4, 15.9)
      !reason.mayOvertake &&
      reason.isProtocol(CLIENT_FAILURES.sessionRequired.code)
    ) {
      defaultCredential = undefined;
      isWithdrawn = true;
      tell('credentialWithdrawn', [presented.scheme]);
    }
  };

  const onClose = (): void => {
    authenticating?.closed('the connection closed before the answer');
    sessionToken = undefined;
    core.rejectPending('the connection closed before the answer');
    dropNotifications();
  };

  // a connection replaced emits no close, but nothing sent on it will be answered either
  const onReconnect = (): void => {
    authenticating?.closed('the connection was replaced before the answer');
    sessionToken = undefined;
    core.rejectPending('the connection was replaced before the answer');
    dropNotifications();
  };

  // a request of the client's, to its server, bound to the notification it subscribes, if any
  // * one that gives no credential waits for its connection to authenticate, within its own bounds,
  // and goes once (spec 13.14); any other goes in this turn, and so does it while its session holds
  const request: IRouterClient<Transport>['request'] = (
    payload,
    { onCallId, onSent, options, procedure, refusal: judged, series: counted, subscribes }
  ) => {
    const connectionHandle = SERVER_CONNECTION_HANDLE;

    // ! a programmer's error first, before the call starts, so it is never counted: only the
    // notification held for the procedure is bound, or its notifications would reach none that
    // is listening
    if (subscribes !== undefined && notifications.get(procedure) !== subscribes) {
      return Promise.reject(
        new ProgrammerError(
          `${subscribes.procedureName} is not the notification this router holds for ${procedure.procedureName}`
        )
      );
    }

    // the call's own credential, or the default, as it is now
    const presentedDefault = options.credential === undefined ? defaultCredential : undefined;
    // ! OPAQUE once it authenticated, known or not: it runs in the session it was made in, or in none
    const isAuthenticated = authenticating !== undefined && options.credential === undefined;
    const isWaiting =
      isAuthenticated &&
      judged === undefined &&
      !isDisposeMarked &&
      transport.isOpen?.() !== false &&
      authenticating.presents() === undefined;
    const authenticatedOf = () => {
      return isAuthenticated && authenticating.presents() !== 'none' ? OPAQUE : undefined;
    };
    let presented: ReturnType<typeof presentedCredentialOf> = {};
    let refusal: Error | undefined;

    // OPAQUE, the session this client learned, as its answers announced it; a JWT, or an
    // ELSEWHERE beside it. A credential asked of the wrong shape is a programmer's error; OPAQUE
    // with no session known refuses the call once it started
    try {
      presented = presentedCredentialOf(
        options.credential ??
          (authenticating?.presents() === 'session' ? OPAQUE : undefined) ??
          presentedDefault,
        {
          failures: CLIENT_FAILURES,
          token: sessionToken,
        }
      );
    } catch (reason) {
      if (!(reason instanceof FailureError)) {
        return Promise.reject(toError(reason));
      }

      refusal = reason;
    }

    if (isWaiting && transport.isSecure !== true) {
      refusal = new FailureError({
        ...CLIENT_FAILURES.destinationUnreachable,
        detail: INSECURE,
      });
    }

    const { carried, credential } = presented;
    let uncarried: ReturnType<typeof uncarriedOf>;

    // a credential its transport cannot carry fails the call before it goes: nothing was tried,
    // and the default stays. So does what the transport throws, asked only as each is read
    try {
      uncarried = uncarriedOf(credential, {
        carried,
        carries: transport.carries?.bind(transport),
        failures: CLIENT_FAILURES,
        get isSecure() {
          return transport.isSecure === true;
        },
      });
    } catch (reason) {
      refusal ??= toError(reason);
    }

    if (refusal === undefined && uncarried !== undefined) {
      const { destinationId } = options;
      const { procedureId, serviceId } = procedure;

      refusal = new FailureError(uncarried, {
        destinationId,
        procedureAddress: { procedureId, serviceId },
      });
    }

    // a call that would present a default withdrawn fails before it goes, withdrawing nothing:
    // one that gives its own credential, or none, goes
    if (refusal === undefined && isWithdrawn && options.credential === undefined) {
      const { destinationId } = options;
      const { procedureId, serviceId } = procedure;

      refusal = new FailureError(
        { ...CLIENT_FAILURES.sessionRequired, detail: 'the default credential was withdrawn' },
        { destinationId, procedureAddress: { procedureId, serviceId } }
      );
    }

    // the session it presents, should it present one
    let opaque = sessionToken;
    // * its requester's refusal before the router's own: its value was judged before it came
    const sent = {
      connectionHandle,
      credential,
      onSent,
      options,
      procedure,
      refusal: judged ?? refusal,
      series: counted,
      waits: isWaiting
        ? async (timeout: number) => {
            const from = timing.performance.now();

            await authenticating.ready(timeout);
            opaque = sessionToken;

            return {
              credential: presentedCredentialOf(authenticatedOf(), {
                failures: CLIENT_FAILURES,
                token: sessionToken,
              }).credential,
              timeout: isTimeoutOf(timeout)
                ? Math.max(1, Math.ceil(timeout - (timing.performance.now() - from)))
                : timeout,
            };
          }
        : undefined,
    };
    const withdrawing = (reason: unknown): never => {
      withdraw(reason, presentedDefault);

      // ! only the session it presented: a refusal that comes once another was announced ends nothing
      if (
        opaque === sessionToken &&
        (isAuthenticated || credential?.scheme === CredentialScheme.OPAQUE) &&
        isServers(reason, CLIENT_FAILURES.sessionRequired)
      ) {
        authenticating?.ended();
      }

      throw reason;
    };

    if (subscribes === undefined) {
      return core
        .request(payload, { ...sent, onCallId, transportCredential: carried })
        .catch(withdrawing);
    }

    const binding = bindingOf(subscribes, options.timeout);

    return core
      .request(payload, {
        ...sent,
        // ! bound first, then the id told its caller: whatever hears it finds the subscription
        // held, and a notification right behind the result reaches it
        onCallId: (callId) => {
          binding.onCallId(callId);
          onCallId?.(callId);
        },
        opensSubscription: true,
        paced: subscribes.window !== undefined,
        transportCredential: carried,
      })
      .then(
        (result) => {
          const subscription = subscriptions.get(result.header.callId);

          // answered, it is a subscription: what ends it now drops it
          if (subscription !== undefined) {
            subscription.isAnswered = true;
          }

          // the server paces nothing before its answer: the window opens once it came, unless
          // the server ended the subscription since
          renew(subscription);

          return result;
        },
        (reason: unknown) => {
          binding.release();

          return withdrawing(reason);
        }
      );
  };

  // what its transport threw as it was heard no more, which its first dispose gives, and every awaited one
  const lettingGo = createLettingGo([
    () => {
      transport.off(MESSAGE_EVENT, onMessage);
    },
    () => {
      transport.off(CLOSE_EVENT, onClose);
    },
    () => {
      transport.off(RECONNECT_EVENT, onReconnect);
    },
  ]);

  // * in two steps (decision 0045): its handle's mark at once, and its transport heard no more;
  // what it holds let go then, or — disposed within a telling — in a later turn, behind what that
  // turn sends and what was made before it
  const dispose = (): Promise<void> => {
    // settled once what it holds was let go; a second gives the first's
    if (disposed !== undefined) {
      return disposed;
    }

    const { promise, reject, resolve } = Promise.withResolvers<void>();

    disposed = promise;
    isDisposeMarked = true;
    callSignals.disposed();

    lettingGo.unfollow();
    telling.defer(() => {
      lettingGo.attempt(() => {
        authenticating?.closed(DISPOSED);
        sessionToken = undefined;
        core[Symbol.dispose]();
        dropNotifications();
      });

      if (lettingGo.failure === undefined) {
        resolve();
      } else {
        reject(lettingGo.failure);
      }
    });

    return promise;
  };

  const router: IRouterClientInternal<Transport> = {
    ...createEventMethods(emitter, () => {
      return router;
    }),

    get clock() {
      return clock;
    },
    get credential() {
      return defaultCredential;
    },
    set credential(credential) {
      defaultCredential = defaultCredentialOf(credential, core.limits);
      isWithdrawn = false;
    },
    get failures() {
      return CLIENT_FAILURES;
    },
    get isCredentialWithdrawn() {
      return isWithdrawn;
    },
    get limits() {
      return core.limits;
    },
    get sessionToken() {
      return sessionToken;
    },
    get transport() {
      return transport;
    },

    answeredOf: ({ header }) => {
      return core.answeredOf({ connectionHandle: SERVER_CONNECTION_HANDLE, header });
    },
    declareRequester: (procedure) => {
      checkDeclaration(procedure);
      checkProcedureKind(procedure, 'client-requester');

      return metrics?.declareRequester(procedure);
    },
    hasNotification: (notification) => {
      return notifications.get(notification) === notification;
    },
    notify: () => {
      return Promise.reject(
        new ProgrammerError('only a server notifies; a client hears notifications')
      );
    },
    registerNotification: (notification) => {
      // * spec 16.10: its identity first, then its kind, before the router's reasons and its
      // registry's
      try {
        checkDeclaration(notification);
        checkProcedureKind(notification, 'client-notification');
      } catch (reason) {
        return Promise.reject(toError(reason));
      }

      // ! what it holds, read in its turn: behind an unregistration made before it, within a telling
      return telling.later(() => {
        if (notifications.has(notification)) {
          return Promise.reject(
            new ProgrammerError(
              `${notification.procedureName} is already a registered notification`
            )
          );
        }

        // declared as it is registered: one the registry refuses is not registered either
        try {
          const hearing = metrics?.declareNotification(notification);

          if (hearing !== undefined) {
            hearings.set(notification, hearing);
          }
        } catch (reason) {
          return Promise.reject(toError(reason));
        }

        notifications.set(notification, notification);

        return Promise.resolve();
      });
    },
    registerResolver: (resolver) => {
      // * spec 16.10: its identity, then its kind, before the core's reasons and its registry's
      checkDeclaration(resolver);
      checkProcedureKind(resolver, 'client-resolver');
      core.registerResolver(resolver);
    },
    report,
    request: (payload, requested) => {
      // ! the handle's mark, read at once: one made after the dispose fails unsent (spec 9.1)
      if (isDisposeMarked) {
        return Promise.reject(new DisconnectError(DISPOSED));
      }

      if (!telling.isTelling()) {
        return request(payload, requested);
      }

      const signalLeft = callSignals.follow(requested.options.signal);

      return telling.later(() => {
        return request(payload, {
          ...requested,
          options: { ...requested.options, signal: signalLeft() },
        });
      });
    },
    respond: (response, { header }) => {
      if (isDisposeMarked) {
        return Promise.reject(new DisconnectError(DISPOSED));
      }

      return telling.later(() => {
        return core.respond(response, { connectionHandle: SERVER_CONNECTION_HANDLE, header });
      });
    },
    subscribe: () => {
      throw new ProgrammerError(
        'only a server subscribes a connection; a client asks with a request'
      );
    },
    unregisterNotification: (notification, options) => {
      return telling.later(() => {
        // another's of the same procedure stays: only what registered takes itself away
        if (notifications.get(notification) !== notification) {
          return Promise.resolve();
        }

        notifications.delete(notification);

        const call = unbind(notification);

        // the server is told unless it ended it already; either way, what was on its way is
        // dropped in silence
        if (call !== undefined && options?.cancel === false) {
          core.reserve(call);
        } else if (call !== undefined) {
          core.cancel(call);
        }

        return Promise.resolve();
      });
    },
    [Symbol.dispose]: () => {
      // * the first alone throws (decision 0003): a later one has nothing left to do
      if (disposed !== undefined) {
        return;
      }

      const disposing = dispose();

      // ! thrown to its caller: the promise nobody waits on would end Node's process
      if (lettingGo.failure !== undefined) {
        disposing.catch(noop);

        throw lettingGo.failure;
      }
    },
    [Symbol.asyncDispose]: () => {
      return dispose();
    },
  };

  transport.on(MESSAGE_EVENT, onMessage);
  transport.on(CLOSE_EVENT, onClose);
  transport.on(RECONNECT_EVENT, onReconnect);

  return router;
};
