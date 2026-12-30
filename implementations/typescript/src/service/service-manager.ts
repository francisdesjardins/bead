// ── Service manager ───────────────────────────────────────────────────────────

// dependencies

import { assertHeld, clockOf } from '../runtime/clock';
import { createEmitter, createTell } from '../runtime/emitter';
import { ProgrammerError, toError } from '../transport/errors';
import { createEventMethods } from '../transport/lifecycle';
import { isAdmissionFailure } from '../credentials/admission';
import { DEBUG_EVENT, DEPRECATED_EVENT, DROPPED_EVENT } from '../envelope/constants';
import { checkDeclaration, checkProcedureKind, type DeclarationWay } from './identity';
import {
  type CopyOf,
  createNotification,
  type NotificationSerializer,
} from '../notifications/notification';
import { createProcedureMap } from '../router/procedure-map';
import { isNamedPayload, isOtherPayload } from '../envelope/payloads';
import {
  checkHandle,
  recipientsTo,
  recipientsToEach,
  recipientsToOthers,
} from '../notifications/recipients';
import { createServiceRequester, REQUEST_DEFAULTS } from './requester';
import { createServiceResolver } from './resolver';
import { createServiceTrace } from './trace';
import type {
  ConnectionHandle,
  ICommandOptions,
  INotification,
  INotificationDependencies,
  INotificationResolver,
  INotificationResolverDependencies,
  INotifier,
  IProcedure,
  IRequestResolver,
  IRequestResolverDependencies,
  IRouterLike,
  IServiceManager,
  IServiceManagerInternal,
  IServiceManagerOptions,
  NotificationResolverCallback,
  Recipients,
  RequestResolverCallback,
  ResolverFailure,
  RouterSide,
  ServiceManagerEventMap,
} from '../router/types';

// types

/** A maker of the manager's: the side whose router it belongs to, its way there, and its refusal. */
interface IMaker {
  /** Why it is refused on the other side's router, which declares in none of its ways. */
  readonly refusal: string;
  readonly side: RouterSide;
  /** The way it declares on its side's router (spec 16.11), whose kinds it takes. */
  readonly way: DeclarationWay;
}

/** A function of a codec for each payload of a notification, the first that names it once one does. */
type PayloadNames = Record<(typeof PAYLOADS)[number], object>;

// constants

const PAYLOADS = ['encode', 'decode', 'decodeNotification'] as const;

/**
 * The six makers, each on one side's router alone: a request, a notification and the resolver of
 * commands on a client's; a command and the resolvers of requests and notifications on a server's.
 */
const MAKERS = Object.freeze({
  command: {
    refusal: "a client's router makes requests: getRequest",
    side: 'server',
    way: 'server-requester',
  },
  commandResolver: {
    refusal: "a server's router answers requests: getRequestResolver",
    side: 'client',
    way: 'client-resolver',
  },
  notification: {
    refusal: 'only a client hears notifications; a server notifies them',
    side: 'client',
    way: 'client-requester',
  },
  notificationResolver: {
    refusal: 'only a server notifies; a client hears notifications',
    side: 'server',
    way: 'server-notification-resolver',
  },
  request: {
    refusal: "a server's router makes commands: getCommand",
    side: 'client',
    way: 'client-requester',
  },
  requestResolver: {
    refusal: "a client's router answers commands: getCommandResolver",
    side: 'server',
    way: 'server-resolver',
  },
} as const satisfies Readonly<Record<string, IMaker>>);

// helpers

/** A notification's window as an error names it: `window 4`, or `no window` for an unpaced one. */
const windowOf = (window: number | undefined): string => {
  return window === undefined ? 'no window' : `window ${String(window)}`;
};

/** Whether a notification asked for again names, for one payload of its three, another than it was. */
const hasOtherPayloads = (known: PayloadNames, asked: NotificationSerializer): boolean => {
  return PAYLOADS.some((name) => {
    return isOtherPayload(known[name], asked[name]);
  });
};

/**
 * What sets `asked` apart from `known`, two asks for one procedure, as a phrase for an error;
 * `undefined` when they are the same ask.
 */
const differenceOf = (known: IProcedure, asked: IProcedure): string | undefined => {
  if (known.procedureKind !== asked.procedureKind) {
    return `kind ${String(known.procedureKind)}, not ${String(asked.procedureKind)}`;
  }

  for (const field of ['maximumPayloadBytes', 'procedureName', 'serviceRevision'] as const) {
    if (known[field] !== asked[field]) {
      return `${field} ${String(known[field])}, not ${String(asked[field])}`;
    }
  }

  if (
    (known.deprecation === undefined) !== (asked.deprecation === undefined) ||
    known.deprecation?.message !== asked.deprecation?.message
  ) {
    return 'another deprecation';
  }

  return undefined;
};

/** `resolver`, named after its procedure and carrying it. */
const nameAfter = <Resolver extends (...params: never[]) => unknown>(
  resolver: Resolver,
  procedure: IProcedure
): Resolver & IProcedure => {
  return Object.defineProperty(Object.assign(resolver, procedureOf(procedure)), 'name', {
    value: procedure.procedureName,
  });
};

/**
 * The procedure alone, without whatever else the object carries: its kind and its limit, when it
 * has them, and a copy of its deprecation.
 */
const procedureOf = (given: IProcedure): IProcedure => {
  const {
    deprecation,
    maximumPayloadBytes,
    procedureId,
    procedureKind,
    procedureName,
    serviceId,
    serviceRevision,
  } = given;
  const procedure = {
    procedureId,
    procedureName,
    serviceId,
    serviceRevision,
    ...(procedureKind === undefined ? {} : { procedureKind }),
    ...(maximumPayloadBytes === undefined ? {} : { maximumPayloadBytes }),
  };

  return deprecation === undefined ? procedure : { ...procedure, deprecation: { ...deprecation } };
};

// definition

/**
 * The requesters and resolvers of the services on one router: what a requester calls, and what
 * answers it on the other side. The untyped manager serves either side's router — a request or a
 * notification made on a client's router, a command on a server's; a command answered on a
 * client's, a request or a notification on a server's; each refused on the other's as it is made,
 * its side first, then spec 16.10's reasons — which runs on its router's clock: one its options
 * give that differs is a {@link ProgrammerError}. A client and a server give it typed by their
 * side, `IServiceManagerClient` and `IServiceManagerServer`, without the other side's makers.
 *
 * @example
 * import { createServiceManager } from '@francisdesjardins/bead/service-manager';
 *
 * const manager = createServiceManager(router);
 *
 * manager.on('deprecated', (procedure) => {
 *   console.warn(`${procedure.procedureName} is deprecated`, procedure.deprecation?.message);
 * });
 *
 * const echo = manager.getRequestResolver(
 *   { procedureId: 1, procedureName: 'echo', serviceId: 2, serviceRevision: 1 },
 *   { serializer: textSerializer }
 * )((request, response) => {
 *   return response(request.payload);
 * });
 */
export const createServiceManager = <Handle extends string = ConnectionHandle>(
  router: IRouterLike<Handle>,
  options?: IServiceManagerOptions<Handle>
): IServiceManager<Handle> => {
  const clock = clockOf(
    { beneath: router.clock, given: options?.clock },
    { below: 'its router', layer: 'a service manager' }
  );
  const closeConnection = options?.closeConnection;
  // held as the manager is built, rather than refused at each call it would time
  const defaults = Object.freeze({
    closeOnTimeout: options?.defaults?.closeOnTimeout,
    timeout: assertHeld(
      "a call's default timeout",
      options?.defaults?.timeout ?? REQUEST_DEFAULTS.timeout
    ),
  });
  const emitter = createEmitter<ServiceManagerEventMap>();
  // what a listener throws is reported through the router, and changes nothing of the call
  const tell = createTell<ServiceManagerEventMap, Handle>(emitter, (error, connectionHandle) => {
    router.report(error, connectionHandle);
  });
  // the notifications this manager made, one per procedure, kept for its life: asked for again,
  // the same one is given, or its copy of the codecs asked for
  const notifications = createProcedureMap<{
    copyOf: CopyOf;
    procedure: IProcedure;
    names: PayloadNames;
    window: number | undefined;
  }>();

  // whether anyone listens to `debug`: the one check a call makes while nobody does
  const isDebugging = (): boolean => {
    return emitter.listenerCount(DEBUG_EVENT) > 0;
  };

  const serviceTrace = createServiceTrace<Handle>(
    {
      emit: ({ connectionHandle, error, info }) => {
        tell(DEBUG_EVENT, [error, info], { connectionHandle });
      },
      isDebugging,
    },
    {
      clock,
      side: () => {
        return router.failures.side;
      },
    }
  );

  const { notifiedNow, trace } = serviceTrace;

  const { callOf, requestOf } = createServiceRequester(router, {
    closeConnection,
    defaults,
    deprecated: (procedure) => {
      tell(DEPRECATED_EVENT, [procedure]);
    },
    nameAfter,
    procedureOf,
    trace: serviceTrace,
  });

  // * the side first, since a maker outside its router's ways declares nothing (spec 16.11); then
  // 16.10's reasons for its way, before any of the maker's own, a resolver's kind among them
  const checkMaker = (procedure: IProcedure, { refusal, side, way }: IMaker): void => {
    if (router.failures.side !== side) {
      throw new ProgrammerError(refusal);
    }

    checkDeclaration(procedure);
    checkProcedureKind(procedure, way);
  };

  const getNotification = <RequestPayload, ResponsePayload, NotificationPayload>(
    procedure: IProcedure,
    dependencies: INotificationDependencies<RequestPayload, ResponsePayload, NotificationPayload>
  ): INotification<RequestPayload, NotificationPayload> => {
    // * the side and spec 16.10's reasons before the manager's own, so a notification asked for
    // otherwise is refused after them
    checkMaker(procedure, MAKERS.notification);

    const known = notifications.get(procedure);

    // the router holds one notification per procedure, so a second one would never be triggered
    if (known !== undefined) {
      // * a window is the notification's, asked for once: unpaced and paced are two windows
      const difference =
        differenceOf(known.procedure, procedure) ??
        (known.window === dependencies.window
          ? undefined
          : `${windowOf(known.window)}, not ${windowOf(dependencies.window)}`);

      if (difference !== undefined) {
        throw new ProgrammerError(
          `${String(procedure.serviceId)}/${String(procedure.procedureId)} is already a notification with ${difference}`
        );
      }

      if (hasOtherPayloads(known.names, dependencies.serializer)) {
        throw new ProgrammerError(
          `${String(procedure.serviceId)}/${String(procedure.procedureId)} is already a notification of other payloads`
        );
      }

      // an application's own codec names nothing: the first codec after it that does holds the next
      for (const name of PAYLOADS) {
        if (!isNamedPayload(known.names[name])) {
          known.names[name] = dependencies.serializer[name];
        }
      }

      return known.copyOf(dependencies);
    }

    const { copyOf, notification } = createNotification(procedure, {
      dependencies,
      named: (callable) => {
        return nameAfter(callable, procedure);
      },
      onDropped: (failure) => {
        tell(DROPPED_EVENT, [procedureOf(procedure), failure]);
      },
      requesterOf: (asked, subscribes) => {
        return callOf(procedure, { dependencies: asked, subscribes, type: 'request' });
      },
      router,
      // heard, decoded or not: one check while nobody listens, and nothing built
      trace: (error, rx) => {
        if (isDebugging()) {
          trace(procedure, {
            direction: 'rx',
            error,
            rx,
            started: notifiedNow(),
            type: 'notification',
          });
        }
      },
    });

    notifications.set(procedure, {
      copyOf,
      procedure: procedureOf(procedure),
      names: {
        decode: dependencies.serializer.decode,
        decodeNotification: dependencies.serializer.decodeNotification,
        encode: dependencies.serializer.encode,
      },
      window: dependencies.window,
    });

    return notification;
  };

  const { createResolver } = createServiceResolver(router, { nameAfter, trace: serviceTrace });

  // a refusal is checked once, as the resolver is asked for, rather than as each request is refused,
  // after `checkMaker`: the side and spec 16.10's reasons come before any reason of the manager's
  const assertRefusal = (
    procedure: IProcedure,
    { beforeRequest }: Pick<IRequestResolverDependencies<never, never, Handle>, 'beforeRequest'>
  ): void => {
    if (
      beforeRequest?.refusal !== undefined &&
      !isAdmissionFailure(beforeRequest.refusal, router.failures)
    ) {
      throw new ProgrammerError(
        `${procedure.procedureName} refuses with a failure that is not an admission's of the ${router.failures.side}'s table`
      );
    }
  };

  const getRequestResolver = <
    RequestPayload,
    ResponsePayload,
    Failure extends ResolverFailure = ResolverFailure,
  >(
    procedure: IProcedure,
    dependencies: IRequestResolverDependencies<RequestPayload, ResponsePayload, Handle>
  ) => {
    checkMaker(procedure, MAKERS.requestResolver);
    assertRefusal(procedure, dependencies);

    return (
      callback: RequestResolverCallback<RequestPayload, ResponsePayload, Failure, Handle>
    ): IRequestResolver<Handle> => {
      const resolver = createResolver(procedure, { callback, dependencies, type: 'request' });

      router.registerResolver(resolver);

      return resolver;
    };
  };

  const getCommandResolver = <
    RequestPayload,
    ResponsePayload,
    Failure extends ResolverFailure = ResolverFailure,
  >(
    procedure: IProcedure,
    dependencies: IRequestResolverDependencies<RequestPayload, ResponsePayload, Handle>
  ) => {
    checkMaker(procedure, MAKERS.commandResolver);
    assertRefusal(procedure, dependencies);

    return (
      callback: RequestResolverCallback<RequestPayload, ResponsePayload, Failure, Handle>
    ): IRequestResolver<Handle> => {
      const resolver = createResolver(procedure, { callback, dependencies, type: 'command' });

      router.registerResolver(resolver);

      return resolver;
    };
  };

  const getNotificationResolver = <
    RequestPayload,
    ResponsePayload,
    NotificationPayload,
    Failure extends ResolverFailure = ResolverFailure,
  >(
    procedure: IProcedure,
    dependencies: INotificationResolverDependencies<
      RequestPayload,
      ResponsePayload,
      NotificationPayload,
      Handle
    >
  ) => {
    checkMaker(procedure, MAKERS.notificationResolver);
    assertRefusal(procedure, dependencies);

    return (
      callback: NotificationResolverCallback<RequestPayload, ResponsePayload, Failure, Handle>
    ): INotificationResolver<NotificationPayload, Handle> => {
      const { serializer } = dependencies;
      const notifierOf = (
        recipients?: Recipients<Handle>
      ): INotifier<NotificationPayload, Handle> => {
        return async (notification, notifyOptions) => {
          // * the one check a notification makes while nobody listens
          const step = isDebugging()
            ? ({
                direction: 'tx',
                started: notifiedNow(),
                tx: notification,
                type: 'notification',
              } as const)
            : undefined;

          if (step !== undefined) {
            trace(procedure, step);
          }

          // a value that does not write goes to the router in its payload's place, for it to count
          // failed at each subscription it was for and report, as spec 17.2, item 6, has it
          let payload: Uint8Array | Error;
          let failure: unknown;

          try {
            payload = serializer.encodeNotification(notification);
          } catch (reason) {
            payload = toError(reason);
            failure = payload;
          }

          try {
            await router.notify(payload, {
              filter: notifyOptions?.filter,
              key: notifyOptions?.key,
              procedure: procedureOf(resolver),
              recipients,
            });
          } catch (reason) {
            failure = reason;
          }

          // what keeps it from going out is told at the start it was sent with
          if (failure !== undefined && step !== undefined) {
            trace(procedure, { ...step, error: failure });
          }
        };
      };
      // its `notify` given before it is registered: the router declares a resolver that notifies
      const resolver = Object.assign(
        createResolver(procedure, { callback, dependencies, type: 'request' }),
        {
          notify: notifierOf(),
          to: (connectionHandle: Handle) => {
            return notifierOf(recipientsTo(connectionHandle));
          },
          toEach: (connectionHandles: Iterable<Handle>) => {
            return notifierOf(recipientsToEach(connectionHandles));
          },
          toOthers: (connectionHandle: Handle) => {
            return notifierOf(recipientsToOthers(connectionHandle));
          },
        }
      );

      router.registerResolver(resolver);

      return resolver;
    };
  };

  const manager: IServiceManagerInternal<Handle> = {
    ...createEventMethods(emitter, () => {
      return manager;
    }),

    get isDebugging() {
      return isDebugging();
    },

    getCommand: (procedure, dependencies) => {
      checkMaker(procedure, MAKERS.command);

      const requester = requestOf(procedure, { dependencies, type: 'command' });

      return Object.freeze({
        ...procedureOf(procedure),

        to: (connectionHandle: Handle) => {
          checkHandle(connectionHandle, 'to');

          return (
            requestPayload: Parameters<typeof requester>[0],
            commandOptions?: ICommandOptions
          ) => {
            return requester(requestPayload, { ...commandOptions, connectionHandle });
          };
        },
      });
    },
    getCommandResolver,
    getNotification,
    getNotificationResolver,
    getRequest: (procedure, dependencies) => {
      checkMaker(procedure, MAKERS.request);

      return requestOf(procedure, { dependencies, type: 'request' });
    },
    getRequestResolver,
  };

  return manager;
};

// what the entry point gives with the manager

export {
  CLIENT_FAILURES,
  CredentialScheme,
  DEBUG_EVENT,
  DEPRECATED_EVENT,
  DROPPED_EVENT,
  FailureScope,
  ProcedureKind,
  ProtocolCode,
  SERVER_FAILURES,
} from '../envelope/constants';
export { filterDebug, parseDebugFilter } from '../debug/filter';
export {
  createMetricsRegistry,
  METRICS_CONTENT_TYPE,
  METRICS_REGISTRY_DEFAULTS,
} from '../debug/metrics-registry';
export type {
  IMetricFamily,
  IMetricFamilyOptions,
  IMetricReading,
  IMetricSample,
  IMetricsExposition,
  IMetricsRegistry,
  IMetricsRegistryOptions,
  IProcedureSeries,
} from '../debug/metrics-registry';
export { errorLineOf } from '../failures/error-line';
export { DisconnectError, FailureError } from '../failures/errors';
export { escapedOf } from '../failures/escaped';
export { ProgrammerError } from '../transport/errors';
export type { IEventIteratorOptions } from '../transport/types';
export type {
  AdmissionFailure,
  Announcement,
  CallId,
  ConnectionHandle,
  Credential,
  DebugDirection,
  DebugFilterSource,
  DebugType,
  DestinationId,
  EnvelopeHeader,
  FailureOrigin,
  HandedCredential,
  IAdmissionRequest,
  IApplicationFailure,
  IBeforeRequest,
  ICommand,
  ICommandOptions,
  ICommandRequester,
  IDebugEvent,
  IDebugFilter,
  IFailure,
  IFailureHeader,
  INotification,
  INotificationDependencies,
  INotificationHeader,
  INotificationLike,
  INotificationRegistration,
  INotificationResolver,
  INotificationResolverDependencies,
  INotificationResponse,
  INotificationSerializerClient,
  INotificationSerializerServer,
  INotifier,
  INotifyOptions,
  INotifyRequest,
  IProcedure,
  IProcedureAddress,
  IProtocolFailure,
  IReceivedFailure,
  IRequest,
  IRequestDependencies,
  IHandedRequestHeader,
  IRequestHeader,
  IRequestOptions,
  IRequestProps,
  IRequestResolver,
  IRequestResolverDependencies,
  IRequestResolverProps,
  IRequestSerializerClient,
  IRegistrationOptions,
  IRequestSerializerServer,
  IResolvedRequestOptions,
  IResponse,
  IResultHeader,
  IRouterResult,
  IRouterFailures,
  IRouterLike,
  IRouterRequest,
  IServiceManager,
  IServiceManagerClient,
  IServiceManagerOptions,
  IServiceManagerServer,
  ISubscriber,
  IUnregisterNotificationOptions,
  NotificationKey,
  NotificationResolverCallback,
  ProcedureId,
  Recipients,
  RedactedHeader,
  RequestResolverCallback,
  ResolverFailure,
  RouterAnswer,
  RouterSide,
  SERVICE_MANAGER_EVENTS,
  ServerConnectionHandle,
  ServiceId,
  ServiceManagerEventMap,
  ServiceManagerOnDebugCallback,
  ServiceManagerOnDeprecatedCallback,
  ServiceManagerOnDroppedCallback,
  ServiceRevision,
  SessionIdentifier,
  SessionToken,
} from '../router/types';

export { REQUEST_DEFAULTS } from './requester';
export type { RequestDefaults } from './requester';
