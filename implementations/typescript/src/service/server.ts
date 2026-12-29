// ── Service server ────────────────────────────────────────────────────────────

// The server side of one service: its resolvers registered by name, offered on one Bead server, its
// commands made and its notifications sent there. A generated server is a thin shell over it.

// dependencies

import { assertAdmission, rulesOf } from './descriptors';
import { checkDeclaration, foldedNameOf } from './identity';
import { resolversTaken } from './resolver-set';
import { hookAdmissionOf, inOrder } from '../credentials/admission';
import type { IServer } from '../server-types';
import { FailureScope, ProcedureKind } from '../envelope/constants';
import { recipientsTo, recipientsToEach, recipientsToOthers } from '../notifications/recipients';
import type {
  AdmissionFailure,
  CallId,
  IBeforeRequest,
  ICommand,
  ICommandOptions,
  ICommandRequester,
  INotificationResolver,
  INotificationResponse,
  INotifier,
  IProcedure,
  IRequestProps,
  IResponse,
  ResolverFailure,
} from '../router/types';
import { TOGETHER } from '../router/server-constants';
import type { TransportServerConnectionHandle } from '../transport/server-types';
import { ProgrammerError } from '../transport/errors';
import type {
  AnsweredName,
  CommandName,
  FailureNameOf,
  GivenOf,
  HookName,
  IAdmissionHook,
  IServiceDescriptor,
  NotifyingName,
  ServiceProcedures,
  ValueOf,
} from './descriptors';
import type { IListedFailure } from './failures';

// interfaces

/** How a side judges requests by their rules (spec 18), beside what else its options give. */
export interface IJudgingOptions {
  /** Stops each judging at its first violation, protovalidate's `failFast`; not when none. */
  readonly failFast?: boolean | undefined;
  /** Whether each requester judges its value by its descriptor's `validate` before it writes it. */
  readonly validates?: boolean | undefined;
}

/** What a service's server sends to one connection: its commands and its notifications. */
export interface IServiceConnection<S extends ServiceProcedures> {
  /** Each command, by its name; one called before the service is offered is a {@link ProgrammerError}. */
  readonly command: ServiceCommands<S>;
  readonly notify: ServiceNotifiers<S>;
}

/**
 * What a service sends: to every subscriber, or to the connections a helper names. A handle that is
 * no string is a {@link ProgrammerError}, and one no connection has reaches nobody.
 */
export interface IServiceOutbound<S extends ServiceProcedures> {
  /**
   * Notifies each procedure's subscribers, as a resolver's `notify` does; before the service is
   * offered, or with no resolver registered, it sends nothing and resolves.
   */
  readonly notify: ServiceNotifiers<S>;
  /** To one connection, in every session it holds. */
  readonly to: (connectionHandle: TransportServerConnectionHandle) => IServiceConnection<S>;
  /** To each connection of a list, once each, the list read as this is called. */
  readonly toEach: (
    connectionHandles: Iterable<TransportServerConnectionHandle>
  ) => IServiceConnections<S>;
  /** To every connection but one. */
  readonly toOthers: (connectionHandle: TransportServerConnectionHandle) => IServiceConnections<S>;
}

/** The server side of a service, offered on one Bead server. */
export interface IServiceServer<S extends ServiceProcedures> extends IServiceOutbound<S> {
  /**
   * Offers every resolver, now and later, on `server`, its commands made there. An offer the server
   * refuses, for one procedure, is a {@link ProgrammerError}, and leaves none of them there nor in
   * its registry: its service is then offered nowhere, and takes no other resolver. A router an
   * application wrote takes them one at a time, and keeps those before the one it refuses. A server
   * that gives no `requireSession`, for a service that asks for a session, and a second offer are
   * each a {@link ProgrammerError}.
   */
  offer: (server: OfferedServer) => void;
  /**
   * Registers a procedure's resolver, before or after `offer`; twice for one procedure, after an
   * offer its server refused, or for a name the service does not answer, is a
   * {@link ProgrammerError}.
   */
  on<Name extends AnsweredName<S>>(
    this: void,
    name: Name,
    callback: ServiceResolverCallback<S[Name]>
  ): void;
  /** Registers every resolver of a set, an object or a class's instance, each as `on` of its name would. */
  // ! a method, as the one above: a property's overloads lose IServiceServer<ServiceProcedures>
  on(this: void, resolvers: ServiceResolvers<S> & object): void;
  /** The procedures a client calls that no `on` answers: the router answers them PROCEDURE_UNKNOWN. */
  proceduresWithoutResolver: () => readonly IProcedure[];
}

// types

/** What a service's server sends to several connections: its notifications. */
export type IServiceConnections<S extends ServiceProcedures> = Pick<
  IServiceConnection<S>,
  'notify'
>;

/**
 * How a resolver of the service layer answers: a result, a failure its procedure lists, or a
 * refusal of admission — the runtime's response, narrowed; one that notifies may subscribe first.
 */
export type IServiceResponse<Descriptor extends IServiceDescriptor> = Descriptor extends {
  readonly procedure: { readonly procedureKind: typeof ProcedureKind.NOTIFIES };
}
  ? INotificationResponse<GivenOf<Descriptor['result']>, ServiceFailureOf<Descriptor>>
  : IResponse<GivenOf<Descriptor['result']>, ServiceFailureOf<Descriptor>>;

/** A resolver of the service layer: its request decoded, and its narrowed response. */
export type ServiceResolverCallback<
  Descriptor extends IServiceDescriptor,
  Handle extends string = TransportServerConnectionHandle,
> = (
  request: IRequestProps<ValueOf<Descriptor['request']>, Handle>,
  response: IServiceResponse<Descriptor>
) => Promise<void>;

/** Each command of a service, by its name, to one connection. */
export type ServiceCommands<S extends ServiceProcedures> = {
  // ! keyof S, filtered: a computed key drops the link to the descriptor, and its
  // @deprecated with it
  readonly [Name in keyof S as Name extends CommandName<S> ? Name : never]: ICommand<
    GivenOf<S[Name]['request']>,
    ValueOf<S[Name]['result']>
  >;
};

/** What notifies the subscribers of each procedure that notifies, by its name. */
export type ServiceNotifiers<S extends ServiceProcedures> = {
  // ! keyof S, filtered: a computed key drops the link to the descriptor, and its
  // @deprecated with it
  readonly [Name in keyof S as Name extends NotifyingName<S> ? Name : never]: INotifier<
    GivenOf<NonNullable<S[Name]['notification']>>,
    TransportServerConnectionHandle
  >;
};

/** Each procedure's resolver a server answers, by name, for resolvers written in a module apart. */
export type ServiceResolvers<S extends ServiceProcedures> = {
  // ! keyof S, filtered: a computed key drops the link to the descriptor, and its
  // @deprecated with it
  readonly [
    Name in keyof S as Name extends AnsweredName<S> ? Name : never
  ]: ServiceResolverCallback<S[Name]>;
};

/**
 * What a server side is given after its procedures: the hooks they name, by name, required when one
 * names any; and how it judges requests, its own by `failFast`, its commands' also by `validates`.
 */
export type ServiceServerOptions<S extends ServiceProcedures> = [HookName<S>] extends [never]
  ? [
      options?: IJudgingOptions & {
        readonly admissions?: Readonly<Record<string, never>> | undefined;
      },
    ]
  : [
      options: IJudgingOptions & {
        readonly admissions: Readonly<
          Record<HookName<S>, IAdmissionHook<TransportServerConnectionHandle>>
        >;
      },
    ];

/** What a resolver of `Descriptor` answers a failure with. */
type ServiceFailureOf<Descriptor extends IServiceDescriptor> =
  | AdmissionFailure
  | IListedFailure<FailureNameOf<Descriptor>>;

/** What a service reads of the server it is offered on, whatever its sessions hold. */
type OfferedServer = Pick<IServer, 'requireSession' | 'router' | 'services'>;

/** What a service registers by, read of its server once: no `requireSession` where it asks for none. */
type OfferedOn = Omit<OfferedServer, 'requireSession'> & Partial<OfferedServer>;

/** A server side's resolver registered, by its procedure's name. */
type AnyCallback = (
  request: IRequestProps<unknown, TransportServerConnectionHandle>,
  response: INotificationResponse<unknown, ResolverFailure>
) => Promise<void>;

/** A resolver given, and its procedure's name. */
interface IGivenResolver {
  readonly callback: AnyCallback;
  readonly name: string;
}

// helpers

/** Runs `register` on `server`'s router, whole or not at all where the router knows how. */
const registerTogether = ({ router }: OfferedOn, register: () => void): void => {
  if (router[TOGETHER] === undefined) {
    register();
  } else {
    router[TOGETHER](register);
  }
};

/**
 * `server`'s admission of a session, for a service that asks for one; a server that gives none is a
 * {@link ProgrammerError}.
 */
const sessionOf = (server: OfferedServer): IServer['requireSession'] => {
  // ! judged here: a server an application wrote may give none, and a rule left without its admission
  // admits every call
  const requireSession = server.requireSession as IServer['requireSession'] | undefined;

  if (typeof requireSession !== 'function') {
    throw new ProgrammerError(
      'the server gives no admission of a session, which a procedure of the service asks for'
    );
  }

  return requireSession;
};

// * past the types a name may be left out, which is told as off its form
const nameOf = ({ procedureName }: Partial<IProcedure>): string => {
  return procedureName ?? '';
};

const addressOf = ({ procedureId, serviceId }: IProcedure): string => {
  return `${String(serviceId)}/${String(procedureId)}`;
};

/**
 * Refuses, with a {@link ProgrammerError}, one of `procedures` whose admission is no rule, whoever
 * made its descriptor; the second of two at one address, a service id and a procedure id, whatever
 * their names and their kinds, and one descriptor given twice; one of another service id than the
 * first's; and one of a name another holds (spec 16.6, 16.7). The first at fault is told, in the
 * order the record gives them.
 */
export const checkProcedures = (procedures: ServiceProcedures): void => {
  const held = new Map<string, IProcedure>();
  const byName = new Map<string, IProcedure>();
  let first: IProcedure | undefined;

  for (const descriptor of Object.values(procedures) as readonly (
    | IServiceDescriptor
    | undefined
  )[]) {
    // * a member left undefined, which only a cast reaches, is at no address
    if (descriptor === undefined) {
      continue;
    }

    assertAdmission(descriptor);

    const { procedure } = descriptor;
    const { procedureName, serviceId } = procedure;
    const address = addressOf(procedure);
    const name = foldedNameOf(nameOf(procedure));
    const holder = held.get(address);

    if (holder !== undefined) {
      throw new ProgrammerError(
        `${procedureName} is at ${address}, where the service holds ${holder.procedureName} already`
      );
    }

    first ??= procedure;

    // * those held are all of the first's service id
    const other = first.serviceId === serviceId ? byName.get(name) : first;

    if (other !== undefined) {
      const rule =
        other.serviceId === serviceId ? 'a name has one address' : 'a service has one id';

      // ! an identity at fault is told by its own reason (spec 16.10): service 0 is no second service
      for (const declared of [...held.values(), procedure]) {
        checkDeclaration(declared);
      }

      throw new ProgrammerError(
        `${procedureName} is at ${address}, where the service holds ${other.procedureName} at ${addressOf(other)}: ${rule}`
      );
    }

    held.set(address, procedure);
    byName.set(name, procedure);
  }
};

/**
 * The hooks `procedures` name, each checked against `admissions`: one named that is not given, one
 * given that none names, or one that is no hook, is a {@link ProgrammerError}.
 */
export const hooksOf = <Handle extends string>(
  procedures: ServiceProcedures,
  admissions: Readonly<Record<string, IAdmissionHook<Handle>>> | undefined
): ReadonlyMap<string, IAdmissionHook<Handle>> => {
  const given = new Map(Object.entries(admissions ?? {}));
  const named = new Set<string>();

  for (const { admission, procedure } of Object.values(procedures)) {
    for (const rule of rulesOf(admission)) {
      if (rule === 'session') {
        continue;
      }

      if (!given.has(rule.hook)) {
        throw new ProgrammerError(
          `${procedure.procedureName} is admitted by the hook ${rule.hook}, which the options do not give`
        );
      }

      named.add(rule.hook);
    }
  }

  for (const [name, hook] of given) {
    if (!named.has(name)) {
      throw new ProgrammerError(`the hook ${name} is given, and no procedure names it`);
    }

    if (typeof (hook as Partial<IAdmissionHook<Handle>> | undefined)?.admits !== 'function') {
      throw new ProgrammerError(`the hook ${name} admits by a function, admits`);
    }
  }

  return given;
};

/**
 * The `beforeRequest` `hook` makes, built once: only its `true` admits, and its refusal is
 * `accessDenied`, the router's own, with the hook's detail.
 */
export const beforeRequestOf = <Handle extends string>(
  hook: IAdmissionHook<Handle>,
  accessDenied: AdmissionFailure
): IBeforeRequest<Handle> => {
  const { admits, detail } = hook;

  return Object.assign(
    (request: Parameters<IBeforeRequest<Handle>>[0]) => {
      return admits(request);
    },
    { refusal: detail === undefined ? accessDenied : { ...accessDenied, detail } }
  );
};

/**
 * `response`, as a resolver of `descriptor` answers through it: an application failure whose code
 * its procedure does not list, which only a cast reaches, goes as written, and `report` hears of it.
 */
export const listedResponseOf = (
  response: INotificationResponse<unknown, ResolverFailure>,
  {
    descriptor,
    report,
  }: { descriptor: IServiceDescriptor; report: (error: ProgrammerError) => void }
): INotificationResponse<unknown, ResolverFailure> => {
  const listed = new Set(Object.values(descriptor.failures));
  const { procedureName } = descriptor.procedure;

  const answer = (result: unknown, failure?: ResolverFailure): Promise<void> => {
    if (failure === undefined) {
      return response(result);
    }

    if (failure.scope !== FailureScope.PROTOCOL && !listed.has(failure.code)) {
      report(
        new ProgrammerError(
          `${procedureName} answers failure ${String(failure.code)}, which it does not list`
        )
      );
    }

    return response(null, failure);
  };

  return Object.assign(answer as INotificationResponse<unknown, ResolverFailure>, {
    registerNotification: (): CallId => {
      return response.registerNotification();
    },
  });
};

/**
 * What a requester or a resolver of `descriptor` is given to judge its requests by (spec 18): its
 * `validate`, and whether it stops at its first violation; nothing when it judges none.
 */
export const judgingOf = (
  descriptor: IServiceDescriptor,
  { failFast = false, judges }: { failFast?: boolean | undefined; judges: boolean }
): { failFast?: boolean; validate?: NonNullable<IServiceDescriptor['validate']> } => {
  const { validate } = descriptor;

  return judges && validate !== undefined ? { failFast, validate } : {};
};

// definition

/**
 * The server side of a service, over its procedures' descriptors: `on` registers a resolver, before
 * or after `offer`; `offer` binds every resolver, now and later, to one Bead server, and makes each
 * command's requester there; `notify` notifies a procedure's subscribers, and `to`, `toEach` and
 * `toOthers` name the connections it goes to, `to` giving the commands too. Each requester and
 * resolver is declared once, as it is made, and the router checks each against its kind (spec
 * 16.10). An admission that is no rule, two procedures at one address, of two service ids or of one
 * name (spec 16.6), a hook a procedure names that the options lack, or one they give that no
 * procedure names, is a {@link ProgrammerError}.
 *
 * @example
 * import {
 *   createServiceServer,
 *   failuresOf,
 *   PAYLOAD_CODECS,
 *   requestOf,
 * } from '@francisdesjardins/bead/service';
 *
 * const GreeterFailures = failuresOf(1, { NOBODY_TO_GREET: 1 });
 * const GreeterProcedures = Object.freeze({
 *   sayHello: requestOf({
 *     admission: 'none',
 *     failures: { NOBODY_TO_GREET: 1 },
 *     procedure: { procedureId: 1, procedureName: 'sayHello', serviceId: 1, serviceRevision: 1 },
 *     request: PAYLOAD_CODECS.text,
 *     result: PAYLOAD_CODECS.text,
 *   }),
 * });
 * const greeter = createServiceServer(GreeterProcedures);
 *
 * greeter.on('sayHello', (request, response) => {
 *   return request.payload === ''
 *     ? response(null, GreeterFailures.of('NOBODY_TO_GREET', 'a name is needed'))
 *     : response(`Hello, ${request.payload}!`);
 * });
 * greeter.offer(server);
 */
export const createServiceServer = <const S extends ServiceProcedures>(
  procedures: S,
  ...options: ServiceServerOptions<S>
): IServiceServer<S> => {
  checkProcedures(procedures);

  const [given] = options;
  const hooks = hooksOf(procedures, given?.admissions);
  const { failFast, validates = false } = given ?? {};
  const callbacks = new Map<string, AnyCallback>();
  const answered = Object.keys(procedures).filter((name) => {
    return procedures[name]?.procedure.procedureKind !== ProcedureKind.COMMAND;
  });
  // what the offer made: the requester of each command, and the resolver of each procedure that
  // notifies, once registered
  const commands = new Map<
    string,
    ICommandRequester<unknown, unknown, TransportServerConnectionHandle>
  >();
  const notifiers = new Map<
    string,
    INotificationResolver<unknown, TransportServerConnectionHandle>
  >();
  // the server that took its one offer, none while it is awaited, under way or refused
  let offered: OfferedOn | undefined;
  let offering: 'awaited' | 'made' | 'refused' = 'awaited';

  // whether a procedure it answers asks for a session: its server is not asked for that admission
  // otherwise, since one an application wrote may have none to give
  const asksForSession = answered.some((name) => {
    return rulesOf((procedures[name] as IServiceDescriptor).admission).includes('session');
  });

  const descriptorOf = (name: string): IServiceDescriptor | undefined => {
    return Object.hasOwn(procedures, name) ? procedures[name] : undefined;
  };

  // a resolver registered on `server`: its admission built once, its failures held to
  // its list, its request judged by its rules before it (spec 18.2)
  const bind = (server: OfferedOn, { callback, name }: IGivenResolver): void => {
    const descriptor = procedures[name] as IServiceDescriptor;
    const { admission, procedure, request, result } = descriptor;
    const rules = rulesOf(admission).map(
      (rule): IBeforeRequest<TransportServerConnectionHandle> => {
        return rule === 'session'
          ? // * read as the service was offered, since one of its procedures asks for it
            (server.requireSession as IBeforeRequest<TransportServerConnectionHandle>)
          : hookAdmissionOf(
              rule.hook,
              beforeRequestOf(
                // * given, and a hook: checked as the service was made
                hooks.get(rule.hook) as IAdmissionHook<TransportServerConnectionHandle>,
                server.router.failures.accessDenied
              )
            );
      }
    );
    const beforeRequest = rules.length > 1 ? inOrder(rules) : rules[0];
    const serializer = {
      decode: request.decode,
      encode: result.encode as (value: unknown) => Uint8Array,
    };
    const resolved = async (
      props: IRequestProps<unknown, TransportServerConnectionHandle>,
      response: INotificationResponse<unknown, ResolverFailure>
    ): Promise<void> => {
      await callback(
        props,
        listedResponseOf(response, {
          descriptor,
          report: (error) => {
            server.router.report(error, props.connectionHandle);
          },
        })
      );
    };
    const dependencies = {
      ...(beforeRequest === undefined ? {} : { beforeRequest }),
      ...judgingOf(descriptor, { failFast, judges: true }),
    };

    if (procedure.procedureKind === ProcedureKind.NOTIFIES) {
      const { notification } = descriptor;

      notifiers.set(
        name,
        server.services.getNotificationResolver(procedure, {
          ...dependencies,
          serializer: {
            ...serializer,
            encodeNotification: notification?.encode as (value: unknown) => Uint8Array,
          },
        })(resolved)
      );

      return;
    }

    server.services.getRequestResolver(procedure, { ...dependencies, serializer })(
      resolved as Parameters<ReturnType<typeof server.services.getRequestResolver>>[0]
    );
  };

  // every command's requester made on `server`, and every resolver given registered there
  const registerAll = (server: OfferedOn): void => {
    for (const [name, descriptor] of Object.entries(procedures)) {
      const { procedure, request, result } = descriptor;

      if (procedure.procedureKind === ProcedureKind.COMMAND) {
        commands.set(
          name,
          server.services.getCommand(procedure, {
            ...judgingOf(descriptor, { failFast, judges: validates }),
            serializer: {
              decode: result.decode,
              encode: request.encode as (value: unknown) => Uint8Array,
            },
          })
        );
      }
    }

    // * a map gives what is set as it is read: a resolver given meanwhile, by what the offer calls,
    // joins the others
    for (const [name, callback] of callbacks) {
      bind(server, { callback, name });
    }
  };

  // the names of each kind, read once: a helper builds its records of them at each call
  const namesOf = (kind: ProcedureKind): readonly string[] => {
    return Object.entries(procedures)
      .filter(([, { procedure }]) => {
        return procedure.procedureKind === kind;
      })
      .map(([name]) => {
        return name;
      });
  };
  const commandNames = namesOf(ProcedureKind.COMMAND);
  const notifyingNames = namesOf(ProcedureKind.NOTIFIES);

  // each command stands from the start, and calls through the requester the offer made
  const commandsTo = (
    connectionHandle: TransportServerConnectionHandle
  ): Readonly<Record<string, ICommand<unknown, unknown>>> => {
    return Object.freeze(
      Object.fromEntries(
        commandNames.map((name) => {
          return [
            name,
            // * not async: one called before the offer throws at the call
            (payload: unknown, commandOptions?: ICommandOptions) => {
              const requester = commands.get(name);

              if (requester === undefined) {
                throw new ProgrammerError(
                  `${String(descriptorOf(name)?.procedure.procedureName)} is a command made as its service is offered, not before`
                );
              }

              return requester.to(connectionHandle)(payload, commandOptions);
            },
          ];
        })
      )
    );
  };

  // what notifies each procedure's subscribers, through what `notifierOf` takes of its resolver
  const notifiersBy = (
    notifierOf: (
      resolver: INotificationResolver<unknown, TransportServerConnectionHandle>
    ) => INotifier<unknown, TransportServerConnectionHandle>
  ): Readonly<Record<string, INotifier<unknown, TransportServerConnectionHandle>>> => {
    return Object.freeze(
      Object.fromEntries(
        notifyingNames.map((name) => {
          const notifier: INotifier<unknown, TransportServerConnectionHandle> = (
            notification,
            notifyOptions
          ) => {
            const resolver = notifiers.get(name);

            // * nothing offered, or nothing registered, holds no subscription to send to
            return resolver === undefined
              ? Promise.resolve()
              : notifierOf(resolver)(notification, notifyOptions);
          };

          return [name, notifier];
        })
      )
    );
  };

  return Object.freeze({
    notify: notifiersBy((resolver) => {
      return resolver.notify;
    }),
    to: (connectionHandle: TransportServerConnectionHandle) => {
      recipientsTo(connectionHandle);

      return Object.freeze({
        command: commandsTo(connectionHandle),
        notify: notifiersBy((resolver) => {
          return resolver.to(connectionHandle);
        }),
      });
    },
    toEach: (connectionHandles: Iterable<TransportServerConnectionHandle>) => {
      const { only } = recipientsToEach(connectionHandles);

      return Object.freeze({
        notify: notifiersBy((resolver) => {
          return resolver.toEach(only);
        }),
      });
    },
    toOthers: (connectionHandle: TransportServerConnectionHandle) => {
      recipientsToOthers(connectionHandle);

      return Object.freeze({
        notify: notifiersBy((resolver) => {
          return resolver.toOthers(connectionHandle);
        }),
      });
    },

    offer: (server: OfferedServer) => {
      if (offering !== 'awaited') {
        throw new ProgrammerError('a service is offered on one server, once');
      }

      offering = 'made';

      let on: OfferedOn;

      try {
        // ! read once, before anything is registered: a server an application wrote runs its code
        // here, which may give a resolver or offer another service
        on = {
          router: server.router,
          services: server.services,
          ...(asksForSession ? { requireSession: sessionOf(server) } : {}),
        };
        registerTogether(on, () => {
          registerAll(on);
        });
      } catch (error) {
        offering = 'refused';
        commands.clear();
        notifiers.clear();

        throw error;
      }

      offered = on;
    },
    on: resolversTaken(answered, (name: string, callback: AnyCallback) => {
      const procedureKind = descriptorOf(name)?.procedure.procedureKind;

      if (procedureKind !== ProcedureKind.REQUEST && procedureKind !== ProcedureKind.NOTIFIES) {
        throw new ProgrammerError(`${name} is no procedure this service's server answers`);
      }

      if (offering === 'refused') {
        throw new ProgrammerError(`${name} is given to a service whose offer was refused`);
      }

      if (callbacks.has(name)) {
        throw new ProgrammerError(`${name} is already a registered resolver`);
      }

      // ! registered first: one its server refuses is kept by neither
      if (offered !== undefined) {
        bind(offered, { callback, name });
      }

      callbacks.set(name, callback);
    }),
    proceduresWithoutResolver: () => {
      return Object.freeze(
        Object.entries(procedures)
          .filter(([name, { procedure }]) => {
            return procedure.procedureKind !== ProcedureKind.COMMAND && !callbacks.has(name);
          })
          .map(([, { procedure }]) => {
            return procedure;
          })
      );
    },
  }) as unknown as IServiceServer<S>;
};
