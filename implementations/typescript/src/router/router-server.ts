// ── Router server ─────────────────────────────────────────────────────────────

// dependencies

import type {
  TransportServerConnectionHandle,
  TransportServerEventMap,
} from '../transport/server-types';
import { clockOf, createLettingGo, guardedClock } from '../runtime/clock';
import { createEmitter, createTell, tellError } from '../runtime/emitter';
import { CancelError, ProgrammerError, toError } from '../transport/errors';
import { CLOSE_EVENT, CONNECTION_EVENT, MESSAGE_EVENT } from '../transport/constants';
import { gaugesOf, mergeGauges } from '../transport/gauges';
import { createEventMethods } from '../transport/lifecycle';
import type { ITransportMessage } from '../transport/types';
import {
  connectionSessionOf,
  presentedCredentialOf,
  isNamedBy,
  uncarriedOf,
} from '../credentials/call-session';
import { CredentialScheme, EnvelopeKind, SERVER_FAILURES } from '../envelope/constants';
import {
  assertLimitsHoldJwt,
  createCredentialResolver,
  takesJwtOf,
} from '../credentials/credentials';
import { DisconnectError, FailureError } from '../failures/errors';
import { checkDeclaration, checkProcedureKind } from '../service/identity';
import { namesAudience } from '../credentials/jwt-verifier';
import { attachedTo, type INotifyingSeries } from '../debug/metrics-registry';
import { createProcedureMap } from './procedure-map';
import { createRouterCore } from './core';
import { limitsOf } from './limits';
import { DISPOSED } from './writer';
import { createCallSignals } from './call-signals';
import { createTelling, toldOf } from './telling';
import {
  accessTokenOf,
  AUTHENTICATE,
  PROTOCOL_SERVICE,
  timeLeftBytesOf,
} from '../envelope/authenticate';
import type {
  ICallAddress,
  ICallSession,
  ICredentialSession,
  IFailure,
  IHandedRequestHeader,
  IRequestResolverProps,
  ISessionRequest,
  ITransportCarried,
  RouterActivity,
  SessionOf,
} from './types';
import {
  CONNECTION_SESSION_ENDED,
  CONNECTION_SESSION_OF,
  DISPOSE_FAILURE,
  HAS_AUTHENTICATED,
  TOGETHER,
  HAS_SESSION_ENDED,
  SESSION_CAME_IN,
  TELLING,
} from './server-constants';
import { createCredentialSessions } from '../credentials/credential-sessions';
import { createNotificationManager } from '../notifications/manager';
import { createRelay } from './relay';
import { createSubscriptionPlaces, type ISubscribed } from '../notifications/subscription-places';
import { createAuthentications } from '../credentials/authentications';
import type {
  IPacing,
  IPresented,
  IRouterServer,
  IRouterServerInternal,
  IRouterServerOptions,
  IRouterServerTransportLike,
  ISubscriptionPlace,
  RouterServerEventMap,
} from './server-types';

export {
  CLIENT_FAILURES,
  CredentialScheme,
  EnvelopeKind,
  FailureScope,
  INTAKE_DEFAULTS,
  LIMIT_DEFAULTS,
  ProtocolCode,
  SERVER_FAILURES,
} from '../envelope/constants';
export { PACING_DEFAULTS } from '../notifications/pacing';
export { requireCredential, requireSession, shareLegBSession } from '../credentials/admissions';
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
  ITransportServerConnection,
  TransportServerConnectionHandle,
} from '../transport/server-types';
export type { ClientAddress, IGauges } from '../transport/types';
export type {
  AccessRefusalStage,
  AdmissionFailure,
  Announcement,
  CallId,
  Credential,
  DebugFilterSource,
  DefaultCredential,
  DestinationId,
  EnvelopeHeader,
  FailureOrigin,
  HandedCredential,
  IAccessRefusal,
  IAdmissionRequest,
  IBeforeRequest,
  ICallSession,
  ICancelHeader,
  ICredentialRefused,
  IAccessTokenVerificationRequest,
  ICredentials,
  IElsewhereVerificationRequest,
  IElsewhereSession,
  IJwtKeySet,
  IJwtSetKey,
  IChunkHeader,
  ICreditHeader,
  IDebugFilter,
  IFailure,
  IFailureHeader,
  INotificationHeader,
  IProtocolFailure,
  IHandedRequestHeader,
  IIntakeLimits,
  IntakeLimitsOptions,
  IRequestHeader,
  IResultHeader,
  IRouterResult,
  IRouterFailures,
  IRouterLimits,
  NotificationKey,
  ISessionRequest,
  RedactedHeader,
  RequestCredential,
  RouterLimitsOptions,
  RouterSide,
  SessionIdentifier,
  SessionOf,
  SessionToken,
} from './types';
export type { IJwtKey, Jwk, JwtAlgorithm } from '../credentials/jwt-verifier';
export type {
  IConnectionTarget,
  IDestination,
  IDestinationOptions,
  IDestinationRegistration,
  IPacingLimits,
  IRelayOptions,
  IRouterServer,
  IRouterServerDebugInfo,
  IRouterServerOptions,
  IRouterServerTransportLike,
  PacingLimitsOptions,
  RelayTarget,
  ROUTER_SERVER_EVENTS,
  RouterServerActivity,
  RouterServerEventMap,
} from './server-types';

// types

/** A call of a connection's. */
type ServerCall = ICallAddress<TransportServerConnectionHandle>;

// constants

// the failure of a subscription its credential's session ends
const CREDENTIAL_SESSION_ENDED = "its credential's session ended";

// what a subscription carries of its series while its router counts nothing
const UNCOUNTED = Object.freeze({});

// what an OPAQUE no session holds resolves to: refused, for its session
const OPAQUE_REFUSED = Object.freeze({ refused: 'session' });

// definition

/**
 * The server side of a router, over any transport server that meets
 * {@link IRouterServerTransportLike}; build it before the transport starts, so it sees every
 * connection.
 *
 * A connection's requests go to the resolvers registered, by service and procedure; a request of
 * the router's own goes to the connection its options name, on an even call id. A notification goes
 * to each connection subscribed, under the call id of the request that subscribed it: a connection
 * subscribes by getting a successful answer from the notification's resolver to a request that
 * opens a subscription, and its first subscription to a procedure is the one it keeps; an ordinary
 * request to that procedure gets its answer, and subscribes nothing. A subscription whose request
 * asked to be paced gets a notification while its client credited one, and queues the others, as
 * `options.pacing` bounds them; past those bounds, it ends with `CAPACITY_EXCEEDED`. A request that
 * names a destination goes on through the relay to the destination registered, as `options.relay`
 * admits it; while none is registered, it is refused: this router relays nothing.
 *
 * It runs on its transport's clock: one given that differs, or a transport that names none, is a
 * {@link ProgrammerError}.
 *
 * @example
 * import { createRouterServer } from '@francisdesjardins/bead/router-server';
 * import { createWebSocketTransportServer } from '@francisdesjardins/bead/websocket-transport-server';
 *
 * const router = createRouterServer(createWebSocketTransportServer({ WebSocketServer }));
 *
 * router.on('error', (error, connectionHandle) => {
 *   console.error(connectionHandle, error);
 * });
 * await router.transport.start({ port });
 */
export const createRouterServer = <Transport extends IRouterServerTransportLike>(
  transport: Transport,
  options?: IRouterServerOptions
): IRouterServer<Transport> => {
  const clock = clockOf(
    { beneath: transport.clock, given: options?.clock },
    { below: 'its transport', layer: "a server's router" }
  );
  // * its limits first, the floor of a JWT it takes among them, before its credentials, its pacing
  // and its intake (spec 12.2)
  const limits = limitsOf(options?.limits);

  if (takesJwtOf(options?.credentials)) {
    assertLimitsHoldJwt(limits);
  }

  // * what it tells its application, the core's and its own, runs within one telling, the one its
  // server gives it or its own: what that application does with it from within one is taken in a
  // later turn (spec 9.0; decision 0045)
  const telling = options?.[TELLING] ?? createTelling();
  const callSignals = createCallSignals();
  // what a server's sessions give their router, absent from a router alone
  const hasSessionEnded = options?.[HAS_SESSION_ENDED];
  const cameIn = options?.[SESSION_CAME_IN];
  const heldSessionOf = options?.[CONNECTION_SESSION_OF];
  const emitter = toldOf(createEmitter<RouterServerEventMap>(), telling);
  // what it counts its calls and notifications through, attached to the registry it was given
  const metrics = attachedTo(options?.metricsRegistry);
  // the series of each notification's resolver, which its subscriptions count into
  const notifyings = createProcedureMap<INotifyingSeries>();
  // ! each of its timers is armed and cleared on this one, never on `clock`: one armed there would
  // fire once its clear failed (decision 0011)
  const timing = guardedClock(clock, (reason) => {
    report(reason);
  });
  // what resolves a JWT and an ELSEWHERE, on the router's clock: a key not shaped, a key set without
  // an issuer, and keys without an audience, whatever its relay does, are refused here
  const credentials = createCredentialResolver(options?.credentials, { clock: timing });
  // the credentials' sessions its connections keep, each while it holds a subscription
  const credentialSessions = createCredentialSessions({
    clock: timing,
    notifications: createNotificationManager({ pacing: options?.pacing }),
    onEnd: (subscriber) => {
      if (subscriber.identifier === undefined) {
        authentications.ended(subscriber.connectionHandle);
      }

      return endSession(subscriber, {
        ...SERVER_FAILURES.sessionRequired,
        detail: CREDENTIAL_SESSION_ENDED,
      });
    },
    onUnarmed: (reason, connectionHandle) => {
      report(toError(reason), connectionHandle);
    },
  });
  const { notifications } = credentialSessions;
  // the session each connection authenticated (spec 13.13)
  const authentications = createAuthentications({ clock: timing });
  // the audience a JWT names to move a session kept here (spec 13.10)
  const ownAudiences = options?.credentials?.audiences ?? [];
  // what each call presented, by the session it runs in: ! the very object its resolver and its answer
  // are handed
  const presentedBy = new WeakMap<ICallSession, IPresented>();
  // how many requests that present a credential were taken
  let taken = 0;
  // ! each authentication's number, drawn as its request opened, by the header its resolver is handed
  const openings = new WeakMap<IHandedRequestHeader, number>();
  // the request of each paced subscription its resolver subscribed in flight, so one whose queue
  // goes past its bounds before the answer is answered with that failure; gone with the pacing
  const requests = new WeakMap<IPacing, IHandedRequestHeader>();
  // the connections this router sends on, by the handle as a string, so a request's option finds
  // the connection it names; a server keeps its own, which hears of each connection first
  const connections = new Map<string, TransportServerConnectionHandle>();
  const places = createSubscriptionPlaces({
    isConnected: (connectionHandle) => {
      return connections.has(connectionHandle);
    },
    notifications,
  });

  // what a listener of `error` throws is dropped (spec 15.1)
  const report = (error: Error, connectionHandle?: TransportServerConnectionHandle): void => {
    tellError(emitter, [error, connectionHandle]);
  };
  // what a listener throws is reported with the event's connection, and what was told stands
  const tell = createTell(emitter, report);

  // nothing is built while nobody listens: activity comes with every call and notification
  const tellActivity = (
    activity: RouterActivity,
    connectionHandle: TransportServerConnectionHandle
  ): void => {
    if (emitter.listenerCount('activity') > 0) {
      tell('activity', [activity, connectionHandle], { connectionHandle });
    }
  };

  // the series a subscription of `procedure` counts into, as it subscribes; none uncounted, which
  // builds nothing
  const seriesOfProcedure = (procedure: {
    procedureId: number;
    serviceId: number;
  }): { series?: INotifyingSeries } => {
    const series = metrics === undefined ? undefined : notifyings.get(procedure);

    return series === undefined ? UNCOUNTED : { series };
  };

  // the `sub` of what a credential Bead resolved claims: its session's data, for one that names its
  // issuer (spec 13.8, 13.11)
  const subOf = ({ data, identifier }: ICredentialSession): string | undefined => {
    const sub = 'issuer' in identifier ? (data as { sub?: unknown }).sub : undefined;

    return typeof sub === 'string' ? sub : undefined;
  };

  // what a subscribing call presented, in a credential's session; nothing in its connection's, the one
  // it authenticated among them. A
  // session given to `subscribe` that this router did not resolve counts as taken before any other
  const subscribingOf = (
    session: ICallSession | undefined
  ): { presented?: IPresented | undefined } => {
    if (session?.identifier === undefined) {
      return {};
    }

    const { end, identifier } = session;
    const known = presentedBy.get(session);

    if (known?.by === 'authentication') {
      return {};
    }

    return {
      presented: known ?? {
        by: 'elsewhere',
        number: 0,
        ownEnd: end,
        session: { ...session, identifier },
        sub: 'sub' in identifier ? identifier.sub : undefined,
      },
    };
  };

  // what a connection's transport carries beside an envelope the router sends: a credential, and off
  // the machine in the clear, neither when it does not say. ! Asked only as it is read: what it throws
  // fails the calls that need it alone (spec 9.0)
  const carriageOf = (connectionHandle: TransportServerConnectionHandle) => {
    return {
      carries: () => {
        return transport.carriesCredential?.(connectionHandle) ?? false;
      },
      get isSecure() {
        return transport.isSecure?.(connectionHandle) ?? false;
      },
    };
  };

  // the session a connection authenticated, for a call that presents none or its token
  const authenticatedOf = (
    connectionHandle: TransportServerConnectionHandle,
    credential: Parameters<typeof connectionSessionOf>[0]
  ): ICallSession | undefined => {
    const presented = authentications.held(connectionHandle);

    return presented !== undefined &&
      connectionSessionOf(credential, { token: authentications.tokenOf(connectionHandle) }) !==
        undefined
      ? presented.session
      : undefined;
  };

  // the call's session: none and OPAQUE as the options say, handed nothing its transport carried;
  // a JWT or an ELSEWHERE by the router's credentials, to a destination against its relay's
  // audiences, a session kept taking the later end
  const sessionOf = (
    request: ISessionRequest<TransportServerConnectionHandle> & ITransportCarried,
    signal: AbortSignal
  ): ReturnType<SessionOf<TransportServerConnectionHandle>> => {
    const { clientAddress, connectionHandle, header, sessionCameIn, transportCredential } = request;
    const { credential, destinationId } = header;

    if (
      credential?.scheme !== CredentialScheme.JWT &&
      credential?.scheme !== CredentialScheme.ELSEWHERE
    ) {
      // ! the protocol's own calls run in no session: a sign-in opens one, whatever ended before it
      if (header.serviceId === PROTOCOL_SERVICE) {
        return undefined;
      }

      // * once its connection authenticated, that session is the connection's, and none once it
      // ended: one its application sets beside is its own store (spec 13.13)
      const session = authentications.has(connectionHandle)
        ? authenticatedOf(connectionHandle, credential)
        : sessionCameIn === undefined
          ? options?.sessionOf?.(
              {
                ...(clientAddress === undefined ? {} : { clientAddress }),
                connectionHandle,
                header,
              },
              signal
            )
          : sessionCameIn(credential);

      // an OPAQUE no session holds on its connection is refused for its session (spec 13.12)
      return session === undefined && credential?.scheme === CredentialScheme.OPAQUE
        ? OPAQUE_REFUSED
        : session;
    }

    // ! drawn as the request is taken, before any resolution: resolutions settle in any order
    taken += 1;

    const number = taken;
    // why it was refused, as its resolution says
    let refused: string | undefined;

    return credentials
      .resolve(
        {
          ...(destinationId === undefined ? {} : { audience: relay.audiences() }),
          clientAddress,
          credential,
          onRefused: (reason) => {
            refused = reason;
          },
          transportCredential,
        },
        signal
      )
      .then((session) => {
        if (session === undefined) {
          return refused === undefined ? undefined : Object.freeze({ refused });
        }

        // ! one that settles once its call ended moves no session: it is dropped
        if (signal.aborted) {
          return undefined;
        }

        // ! a relay holds a JWT to its destination's audience: one that does not name this side's
        // moves nothing of a session kept here (spec 13.10)
        if (
          credential.scheme === CredentialScheme.JWT &&
          !namesAudience((session.data as { aud?: unknown }).aud, ownAudiences)
        ) {
          return session;
        }

        const presented = credentialSessions.resolved(session, {
          by: credential.scheme === CredentialScheme.JWT ? 'jwt' : 'elsewhere',
          connectionHandle,
          number,
          sub: subOf(session),
        });

        presentedBy.set(presented.session, presented);

        return presented.session;
      });
  };

  // read once, as the router is built: a transport that names no procedures is never asked
  const takesProcedure = transport.takesProcedure?.bind(transport);
  const core = createRouterCore<TransportServerConnectionHandle>(
    {
      credentialSchemes: credentials.schemes,
      failures: SERVER_FAILURES,

      activity: tellActivity,
      // a connection its client has refused past what its resolvers outlive is closed by its
      // transport, as `closeOnTimeout` closes one (spec 9.2, step 3)
      close: (connectionHandle) => {
        return transport.close?.(connectionHandle);
      },
      // a request of the peer's on a subscription's call id would answer that subscription
      isCallIdInUse: (callId, connectionHandle) => {
        return notifications.has(callId, connectionHandle);
      },
      // a request that names a destination goes on through the relay
      handlerOfDestination: (destinationId) => {
        return relay.handlerOf(destinationId);
      },
      isTwoWay: (connectionHandle) => {
        return transport.isTwoWay?.(connectionHandle) ?? true;
      },
      // * only when its transport names procedures: over one that names none, nothing is asked
      // (spec 9.11)
      ...(takesProcedure === undefined ? {} : { takesProcedure }),
      beforeAnswer: ({ connectionHandle, header, isFailure, isPastSession, resolver, session }) => {
        const { callId, procedureId, serviceId } = header;
        const { presented } = subscribingOf(session);

        // a call in flight whose credential's session ended meanwhile keeps it anew as its answer
        // subscribes it, once that answer went: it ends behind it, its end reached
        if (!isFailure && presented !== undefined) {
          queueMicrotask(() => {
            credentialSessions.held({ callId, connectionHandle, presented });
          });
        }

        return places.settle(
          {
            ...seriesOfProcedure({ procedureId, serviceId }),
            callId,
            connectionHandle,
            paced: header.paced === true,
            presented,
          },
          {
            isFailure,
            isPastSession,
            // a notification's resolver, answering a request that opens a subscription, on a
            // connection still open
            notifies:
              header.opensSubscription === true &&
              resolver !== undefined &&
              'notify' in resolver &&
              connections.has(connectionHandle),
            procedure: { procedureId, serviceId },
          }
        );
      },
      hasSessionEnded: (session) => {
        return authentications.hasEnded(session) || hasSessionEnded?.(session) === true;
      },
      // an answer of a session that ended leaves no subscription: its failure goes right behind
      onAnsweredPastSession: ({ callId, connectionHandle }) => {
        const ended = places.end({ callId, connectionHandle });

        if (ended !== undefined) {
          void endSubscription(
            { ...ended, connectionHandle },
            {
              ...SERVER_FAILURES.sessionRequired,
              detail: authentications.has(connectionHandle)
                ? CREDENTIAL_SESSION_ENDED
                : CONNECTION_SESSION_ENDED,
            }
          );
        }
      },
      // a cancel takes away what its call subscribed, established or still in flight, on that
      // connection alone
      onCancel: (callId, connectionHandle) => {
        places.cancel({ callId, connectionHandle });
      },
      // a credit lets go what the subscription queued; one for a subscription gone may have crossed
      // its end, and is dropped in silence
      onSubscriptionCredit: ({ callId, creditEnd }, connectionHandle) => {
        const released = notifications.pacingOf(callId, connectionHandle)?.credit(creditEnd) ?? [];

        for (const payload of released) {
          void sendNotification(payload, { callId, connectionHandle });
        }
      },
      // ! called within the turn that counted the envelope: a transport's pair never tells a
      // listener within it (decision 0046)
      pause: (connectionHandle) => {
        transport.pause(connectionHandle);
      },
      report,
      resume: (connectionHandle) => {
        transport.resume(connectionHandle);
      },
      send: (message, connectionHandle) => {
        return transport.send(message, connectionHandle);
      },
      sessionOf,
      ...(options?.sessionTokenOf === undefined && !credentials.takesAccessTokens
        ? {}
        : {
            sessionTokenOf: (connectionHandle) => {
              return authentications.has(connectionHandle)
                ? authentications.tokenOf(connectionHandle)
                : options?.sessionTokenOf?.(connectionHandle);
            },
          }),
      isTellingRefusals: () => {
        return emitter.listenerCount('accessRefused') > 0;
      },
      isTracing: () => {
        return emitter.listenerCount('debug') > 0;
      },
      tellRefusal: (refusal) => {
        const { connectionHandle } = refusal;

        tell('accessRefused', [refusal], { connectionHandle });
      },
      trace: (direction, { connectionHandle, header }) => {
        tell('debug', [{ connectionHandle, direction, header }], { connectionHandle });
      },
    },
    { callSignals, clock: timing, intake: options?.intake, limits, metrics, telling }
  );

  // * an authentication: its payload's token verified, its session its connection's from then on
  // (spec 13.13)
  if (credentials.takesAccessTokens) {
    core.registerProtocolResolver(
      Object.assign(
        async ({
          clientAddress,
          connectionHandle,
          header,
          payload,
          signal,
        }: IRequestResolverProps<TransportServerConnectionHandle>) => {
          const number = openings.get(header) ?? 0;
          const call = { connectionHandle, header };
          const token = accessTokenOf(payload);
          let refused = 'verifier';

          if (token === undefined) {
            return core.answerInPlace(
              { ...SERVER_FAILURES.payloadUndecodable, detail: 'not a bearer token' },
              call
            );
          }

          const session = await credentials.resolveAccessToken(
            { token, ...(clientAddress === undefined ? {} : { clientAddress }) },
            {
              onRefused: (reason) => {
                refused = reason;
              },
              signal,
            }
          );

          if (signal.aborted) {
            return undefined;
          }

          if (session === undefined) {
            return core.refuseAccess(call, {
              failure: {
                ...SERVER_FAILURES.sessionRequired,
                detail: 'the credential does not hold',
              },
              reason: refused,
            });
          }

          const presented = {
            by: 'authentication',
            number,
            ownEnd: session.end,
            session,
            sub: subOf(session),
          } as const;

          // ! one connection, one person, for as long as it lasts (spec 13.13)
          if (!authentications.isOf(connectionHandle, presented)) {
            return core.refuseAccess(call, {
              failure: {
                ...SERVER_FAILURES.accessDenied,
                detail: 'the connection is authenticated as another',
              },
              reason: 'identifier',
            });
          }

          // ! a connection its application gave a session keeps it: never two sessions for one connection
          if (
            !authentications.has(connectionHandle) &&
            options?.sessionTokenOf?.(connectionHandle) !== undefined
          ) {
            return core.refuseAccess(call, {
              failure: {
                ...SERVER_FAILURES.accessDenied,
                detail: 'the connection has a session its application gave it',
              },
              reason: 'session',
            });
          }

          presentedBy.set(session, presented);
          // ! a session past its end, its timer not come yet, ends first with what it holds (spec 13.13)
          credentialSessions.endPast(connectionHandle);

          const { sub } = authentications.take(presented, connectionHandle);

          // ! one overtaken, whose connection's session ended since, opens none (spec 13.13)
          if (authentications.held(connectionHandle) !== undefined) {
            credentialSessions.resolved(session, { ...presented, connectionHandle, sub });
          }

          const end = authentications.held(connectionHandle)?.ownEnd ?? 0;

          return core.respond(
            { payload: timeLeftBytesOf(end, Math.floor(timing.Date.now())) },
            call
          );
        },
        {
          ...AUTHENTICATE,
          admit: ({ header }: { header: IHandedRequestHeader }) => {
            taken += 1;
            openings.set(header, taken);

            return undefined;
          },
        }
      )
    );
  }

  // what its disposes threw first, kept for its server, and its listeners still to take off
  const lettingGo = createLettingGo([
    () => {
      transport.off(CONNECTION_EVENT, onConnection);
    },
    () => {
      transport.off(MESSAGE_EVENT, onMessage);
    },
    () => {
      transport.off(CLOSE_EVENT, onClose);
    },
  ]);

  // the handle's mark, set at once by its dispose: a call or an answer made after it fails unsent
  let isDisposeMarked = false;
  let isFirstEnded = false;

  // one notification to one subscription, counted into its subscription's series; a connection
  // that cannot take it keeps none of the others from getting theirs
  const sendNotification = async (
    payload: Uint8Array,
    { callId, connectionHandle }: ServerCall
  ): Promise<void> => {
    try {
      await core.sendNotification(payload, {
        callId,
        connectionHandle,
        series:
          metrics === undefined ? undefined : notifications.seriesOf(callId, connectionHandle),
      });

      tellActivity('notification', connectionHandle);
    } catch (reason) {
      report(toError(reason), connectionHandle);
    }
  };

  // ends an established subscription with `failure` on its call id, forgotten as the failure goes,
  // so no notification follows it, and counted dropped at this end
  const endSubscription = async (
    { callId, connectionHandle, series }: ServerCall & Partial<ISubscribed>,
    failure: IFailure
  ): Promise<void> => {
    series?.dropped(failure);

    const sending = core.send(
      {
        failure,
        header: { callId, kind: EnvelopeKind.FAILURE },
        kind: EnvelopeKind.FAILURE,
      },
      connectionHandle
    );

    notifications.unregister(callId, connectionHandle);

    try {
      await sending;
    } catch (reason) {
      report(toError(reason), connectionHandle);
    }
  };

  // a subscription that queued past its bounds ends: in flight, its call is answered with the
  // failure, which takes away what it subscribed; established, the failure follows its answer
  const exceed = async (call: ServerCall, pacing: IPacing): Promise<void> => {
    const { callId, connectionHandle } = call;
    const failure = {
      ...SERVER_FAILURES.capacityExceeded,
      detail: `the notifications queued for call ${String(callId)} went past their bounds`,
    };
    const request = requests.get(pacing);

    if (request === undefined || !core.isAnswering({ connectionHandle, header: request })) {
      return endSubscription(
        { ...call, series: notifications.seriesOf(callId, connectionHandle) },
        failure
      );
    }

    try {
      await core.answerInPlace(failure, { connectionHandle, header: request });
    } catch (reason) {
      report(toError(reason), connectionHandle);
    }
  };

  // ends what a session bounds on its connection — its connection's, or a credential's by its
  // identifier: each established subscription, and each call waiting, with a failure on its call id;
  // a call still in flight is left to its own answer, so no call is answered twice (spec 13.6)
  const endSession = async (
    { connectionHandle, ...session }: ISubscriptionPlace,
    failure: IFailure
  ): Promise<void> => {
    const ending = places.drop({ connectionHandle, ...session }).map(({ callId, series }) => {
      return endSubscription({ callId, connectionHandle, series }, failure);
    });

    await Promise.all(ending);
  };

  // what a transport carried beside the envelope goes with it: a request presenting ELSEWHERE
  // stands for it
  const onMessage = (
    message: ITransportMessage,
    connectionHandle: TransportServerConnectionHandle
  ): void => {
    if (isDisposeMarked) {
      return;
    }

    // a connection that speaks is open, even one opened before the router was built
    connections.set(connectionHandle, connectionHandle);
    core.receive(message, connectionHandle, { sessionCameIn: cameIn?.() });
  };

  const onConnection = (
    ...[, connectionHandle]: TransportServerEventMap[CONNECTION_EVENT]
  ): void => {
    if (isDisposeMarked) {
      return;
    }

    connections.set(connectionHandle, connectionHandle);
  };

  // the subscriptions a connection held, answered, dropped with it at this end, as closed
  const dropWith = (connectionHandle: TransportServerConnectionHandle): void => {
    if (metrics !== undefined) {
      for (const { series } of places.subscribedOf(connectionHandle)) {
        series?.dropped(undefined);
      }
    }
  };

  const onClose = (_: boolean, connectionHandle: TransportServerConnectionHandle): void => {
    dropWith(connectionHandle);
    connections.delete(connectionHandle);
    // its destinations stay unreachable until each is registered anew, on another connection
    relay.closeConnection(connectionHandle);
    places.clear(connectionHandle);
    authentications.clear(connectionHandle);
    notifications.clean(connectionHandle);
    core.rejectPending('the connection closed before the answer', connectionHandle);
  };

  // what a request of the router's own asks that no server does: a programmer's error
  const misuseOf = ({
    options: requestOptions,
    subscribes,
  }: Parameters<IRouterServer<Transport>['request']>[1]): ProgrammerError | undefined => {
    if (subscribes !== undefined) {
      return new ProgrammerError('a server does not subscribe to notifications; it sends them');
    }

    if (requestOptions.connectionHandle === undefined) {
      return new ProgrammerError('a server request names the connection it goes to');
    }

    return undefined;
  };

  // a request of the router's own, to the connection its options name — the relay's leg B, too
  const request: IRouterServer<Transport>['request'] = (payload, requested) => {
    const {
      onCallId,
      onSent,
      options: requestOptions,
      procedure,
      refusal: judged,
      series,
    } = requested;
    // ! a programmer's error first, before the call starts, so it is never counted
    const misuse = misuseOf(requested);

    if (misuse !== undefined) {
      return Promise.reject(misuse);
    }

    const named = requestOptions.connectionHandle as TransportServerConnectionHandle;
    const connectionHandle = connections.get(named);
    let presented: ReturnType<typeof presentedCredentialOf> = {};
    let refusal: Error | undefined;

    // OPAQUE, the connection's session, as its answers announce it; a JWT, or an ELSEWHERE beside
    // it. A credential asked of the wrong shape is a programmer's error; OPAQUE with no session
    // refuses the call once it started
    try {
      presented =
        requestOptions.credential === undefined
          ? {}
          : presentedCredentialOf(requestOptions.credential, {
              failures: SERVER_FAILURES,
              token: telling.heard(() => {
                return options?.sessionTokenOf?.(named);
              }),
            });
    } catch (reason) {
      if (!(reason instanceof FailureError)) {
        return Promise.reject(toError(reason));
      }

      refusal = reason;
    }

    const { carried, credential } = presented;
    let uncarried: IFailure | undefined;

    // a credential its transport cannot carry fails the call before it goes: nothing was tried. So
    // does what the transport throws as it is asked
    try {
      uncarried =
        connectionHandle === undefined
          ? undefined
          : uncarriedOf(
              credential,
              Object.assign(carriageOf(connectionHandle), { carried, failures: SERVER_FAILURES })
            );
    } catch (reason) {
      refusal ??= toError(reason);
    }

    // a connection not open fails the call as one that closes does, once it started
    if (connectionHandle === undefined) {
      refusal = new DisconnectError(`${named} is not an open connection`);
    } else if (refusal === undefined && uncarried !== undefined) {
      const { destinationId } = requestOptions;
      const { procedureId, serviceId } = procedure;

      refusal = new FailureError(uncarried, {
        destinationId,
        procedureAddress: { procedureId, serviceId },
      });
    }

    return core.request(payload, {
      connectionHandle: connectionHandle ?? named,
      credential,
      onCallId,
      onSent,
      options: requestOptions,
      procedure,
      // * its requester's refusal before the router's own: its value was judged before it came
      refusal: judged ?? refusal,
      series,
      transportCredential: carried,
    });
  };

  // the requests that name a destination go on through it; none does until one is registered
  const relay = createRelay({
    carriageOf,
    failures: SERVER_FAILURES,
    // a connection the router follows: one it heard close, or never heard of, is not
    isOpen: (connectionHandle) => {
      return connections.has(connectionHandle);
    },
    isTwoWay: (connectionHandle) => {
      return transport.isTwoWay?.(connectionHandle) ?? true;
    },
    limits: core.limits,
    options: options?.relay,
    report,
    request,
    respond: (answer, target) => {
      return core.respond(answer, target);
    },
  });

  // a notification to each subscription its options keep
  const notify: IRouterServer<Transport>['notify'] = async (
    payload,
    { filter, key, procedure: { procedureId, serviceId }, recipients }
  ) => {
    // who gets it is settled before any is sent: a filter that throws sends it to none. ! Each
    // connection's session is found before the first filter runs, which may end one (spec 9.0)
    const targets = notifications
      .candidates({ procedureId, serviceId }, recipients)
      .map((subscription) => {
        return {
          sessionOf:
            filter === undefined || subscription.identifier !== undefined
              ? undefined
              : heldSessionOf?.(subscription.connectionHandle),
          subscription,
        };
      })
      .filter(({ sessionOf: sessionFound, subscription }) => {
        const { connectionHandle, identifier } = subscription;

        // * its subscriber alone, as the filter's type has it: the subscription's call stays here
        return (
          filter === undefined ||
          // ! within the telling: a session it ends here ends behind the notification (spec 9.0)
          telling.heard(() => {
            return filter({
              connectionHandle,
              // read as the filter asks it: one that never does copies nothing
              get session() {
                return identifier === undefined && !authentications.has(connectionHandle)
                  ? sessionFound?.()
                  : credentialSessions.readBy(subscription);
              },
            });
          })
        );
      })
      .map(({ subscription }) => {
        return subscription;
      });

    // a value that does not write goes to none, never queued: each subscription it was for counts
    // it failed, and why is reported once (spec 17.2, item 6)
    if (payload instanceof Error) {
      for (const { callId, connectionHandle } of targets) {
        notifications.seriesOf(callId, connectionHandle)?.failed();
      }

      report(payload);

      return;
    }

    // offered in order, each before the next: a paced subscription sends it, queues it, or ends
    const sending = targets.map(({ callId, connectionHandle }) => {
      const call = { callId, connectionHandle };
      const pacing = notifications.pacingOf(callId, connectionHandle);

      if (pacing === undefined) {
        return sendNotification(payload, call);
      }

      switch (pacing.offer({ key, payload })) {
        case 'exceeded':
          return exceed(call, pacing);
        case 'queued':
          return Promise.resolve();
        case 'send':
          return sendNotification(payload, call);
      }
    });

    await Promise.all(sending);
  };

  const router: IRouterServerInternal<Transport> = {
    ...createEventMethods(emitter, () => {
      return router;
    }),

    get clock() {
      return clock;
    },
    get failures() {
      return SERVER_FAILURES;
    },
    get limits() {
      return core.limits;
    },
    get notifications() {
      return notifications;
    },
    get transport() {
      return transport;
    },

    answeredOf: (request) => {
      return core.answeredOf(request);
    },
    declareRequester: (procedure) => {
      checkDeclaration(procedure);
      checkProcedureKind(procedure, 'server-requester');

      return metrics?.declareRequester(procedure);
    },
    destinations: () => {
      return relay.destinations();
    },
    dropSubscriptions: (connectionHandle, failure) => {
      if (typeof connectionHandle !== 'string') {
        return Promise.reject(
          new ProgrammerError(
            `dropSubscriptions takes a connection's handle, a string, not ${String(connectionHandle)}`
          )
        );
      }

      return telling.later(() => {
        return endSession({ connectionHandle }, failure);
      });
    },
    [HAS_AUTHENTICATED]: (connectionHandle) => {
      return authentications.has(connectionHandle);
    },
    endSession: (identifier) => {
      return telling.later(() => {
        authentications.end((held) => {
          return isNamedBy(held, identifier);
        });

        return credentialSessions.end(identifier);
      });
    },
    endSessionsOf: (issuer) => {
      if (typeof issuer !== 'string') {
        return Promise.reject(
          new ProgrammerError(`endSessionsOf takes an issuer, a string, not ${String(issuer)}`)
        );
      }

      return telling.later(() => {
        authentications.end(({ session: { identifier } }) => {
          return 'issuer' in identifier && identifier.issuer === issuer;
        });

        return credentialSessions.endSessionsOf(issuer);
      });
    },
    gauges: () => {
      return mergeGauges([
        gaugesOf({
          connectionHandles: connections.values(),
          counts: { connections: connections.size },
        }),
        core.gauges(),
        places.gauges(),
        notifications.gauges(),
        credentialSessions.gauges(),
        relay.gauges(),
      ]);
    },
    hasNotification: () => {
      return false;
    },
    notify: (payload, notified) => {
      return telling.later(() => {
        return notify(payload, notified);
      });
    },
    registerNotification: () => {
      return Promise.reject(
        new ProgrammerError('a server does not subscribe to notifications; it sends them')
      );
    },
    registerDestination: (target, destinationOptions) => {
      return relay.register(target, destinationOptions);
    },
    registerResolver: (resolver) => {
      // * spec 16.10: its identity, then its kind — a resolver that notifies, as the core tells
      // one, answers a request that notifies — before the core's reasons and its registry's
      checkDeclaration(resolver);
      checkProcedureKind(
        resolver,
        typeof (resolver as { notify?: unknown }).notify === 'function'
          ? 'server-notification-resolver'
          : 'server-resolver'
      );

      const notifying = core.registerResolver(resolver)?.notifying;

      if (notifying !== undefined) {
        notifyings.set(resolver, notifying);
        core.journal.added(() => {
          notifyings.delete(resolver);
        });
      }
    },
    report,
    request: (payload, requested) => {
      const misuse = misuseOf(requested);

      // ! a programmer's error first, then the handle's mark, both read at once: one made after
      // the dispose fails unsent (spec 9.1)
      if (misuse !== undefined) {
        return Promise.reject(misuse);
      }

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
    respond: (response, answered) => {
      if (isDisposeMarked) {
        return Promise.reject(new DisconnectError(DISPOSED));
      }

      return telling.later(() => {
        return core.respond(response, answered);
      });
    },
    subscribe: ({ connectionHandle, header, session }) => {
      const { callId, procedureId, serviceId } = header;

      // its requester asked for an answer alone, and would take the notifications for nothing
      if (header.opensSubscription !== true) {
        throw new ProgrammerError(
          `call ${String(callId)} opens no subscription: an ordinary request to ${String(serviceId)}/${String(procedureId)} subscribes nothing`
        );
      }

      // one that closed would never be cleaned, nor would a call its requester cancelled
      if (!connections.has(connectionHandle)) {
        throw new DisconnectError(`${connectionHandle} is not an open connection`);
      }

      // ! the very header its request was dispatched with: a copy is tied to no call (spec 9.3)
      if (!core.isDispatched(header)) {
        throw new ProgrammerError(
          `a subscription goes only to a request this router dispatched, not to call ${String(callId)}`
        );
      }

      if (!core.isAnswering({ connectionHandle, header })) {
        throw new CancelError(`call ${String(callId)} was cancelled, or answered already`);
      }

      const subscribed = places.subscribe(
        {
          ...subscribingOf(session),
          ...seriesOfProcedure({ procedureId, serviceId }),
          callId,
          connectionHandle,
          paced: header.paced === true,
        },
        { procedureId, serviceId }
      );
      const pacing = notifications.pacingOf(subscribed, connectionHandle);

      // the call took the place, in flight: its request answers it, should its queue go past its
      // bounds before its answer
      if (subscribed === callId && pacing !== undefined) {
        requests.set(pacing, header);
      }

      return subscribed;
    },
    unregisterNotification: () => {
      return Promise.reject(
        new ProgrammerError('a server does not subscribe to notifications; it sends them')
      );
    },
    unsubscribe: (call) => {
      return places.unsubscribe(call);
    },
    // ! a function its server calls, never a value: a wrapper made by a spread would copy the value
    // as it was then
    [TOGETHER]: (register) => {
      core.journal.together(() => {
        if (metrics === undefined) {
          register();
        } else {
          metrics.together(register);
        }
      });
    },
    [DISPOSE_FAILURE]: () => {
      return lettingGo.failure;
    },
    [Symbol.dispose]: () => {
      const isFirst = !isDisposeMarked;

      // * in two steps (decision 0045): its handle's mark at once, and its transport heard no more;
      // what it holds let go then, or — disposed within a telling — in a later turn, behind what
      // that turn sends and what was made before it
      isDisposeMarked = true;
      callSignals.disposed();

      // ! while the first one runs, each removal is its own to ask for; once it ended, a later one
      // takes off a listener whose removal threw
      if (isFirst || isFirstEnded) {
        lettingGo.unfollow();
      }

      lettingGo.attempt(() => {
        telling.defer(() => {
          const followed = [...connections.values()];

          // what each connection held, answered, is dropped with the router
          for (const connectionHandle of followed) {
            dropWith(connectionHandle);
          }

          // no connection is followed any more, before any call hears of it: none is asked,
          // subscribed or notified again
          connections.clear();
          places.clear();
          credentialSessions[Symbol.dispose]();
          core[Symbol.dispose]();

          for (const connectionHandle of followed) {
            notifications.clean(connectionHandle);
          }
        });
      });

      isFirstEnded ||= isFirst;

      // * the first alone (decision 0003): its server reads the port
      if (isFirst && lettingGo.failure !== undefined) {
        throw lettingGo.failure;
      }
    },
  };

  transport.on(CONNECTION_EVENT, onConnection);
  transport.on(MESSAGE_EVENT, onMessage);
  transport.on(CLOSE_EVENT, onClose);

  return router;
};
