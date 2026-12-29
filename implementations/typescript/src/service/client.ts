// ── Service client ────────────────────────────────────────────────────────────

// The client side of one service, over one Bead client: a requester of each procedure its server
// answers and a notification of each that notifies, made as it is built, and the resolvers of the
// commands it answers. A generated client is a thin shell over it.

// dependencies

import { rulesOf } from './descriptors';
import { resolversTaken } from './resolver-set';
import { CALL_IN_NO_SESSION } from '../credentials/admission';
import type { IClient } from '../client-types';
import type { RouterClientConnectionHandle } from '../router/client-types';
import { ProcedureKind } from '../envelope/constants';
import type {
  IBeforeRequest,
  IAdmissionRequest,
  INotification,
  INotificationResponse,
  IRequest,
  IRequestProps,
  ResolverFailure,
} from '../router/types';
import { ProgrammerError } from '../transport/errors';
import type {
  AnsweredName,
  CommandName,
  GivenOf,
  NotifyingName,
  ServiceProcedures,
  ValueOf,
} from './descriptors';
import {
  checkProcedures,
  type IJudgingOptions,
  judgingOf,
  listedResponseOf,
  type ServiceResolverCallback,
} from './server';

// interfaces

/** The client side of a service, over one Bead client. */
export interface IServiceClient<S extends ServiceProcedures> {
  /** The notification of each procedure that notifies, at the window its caller gave, or none. */
  readonly notifications: {
    // ! keyof S, filtered: a computed key drops the link to the descriptor, and its
    // @deprecated with it
    readonly [Name in keyof S as Name extends NotifyingName<S> ? Name : never]: INotification<
      GivenOf<S[Name]['request']>,
      ValueOf<NonNullable<S[Name]['notification']>>
    >;
  };
  /**
   * A requester of each procedure its server answers, made as the client side is built: one of a
   * procedure that notifies opens no subscription (spec 11.2).
   */
  readonly request: {
    // ! keyof S, filtered: a computed key drops the link to the descriptor, and its
    // @deprecated with it
    readonly [Name in keyof S as Name extends AnsweredName<S> ? Name : never]: IRequest<
      GivenOf<S[Name]['request']>,
      ValueOf<S[Name]['result']>
    >;
  };

  /**
   * Registers the resolver of a command it answers; twice for one command, a name that is no
   * command, or a command admitted by a hook, which a client side is given none of, is a
   * {@link ProgrammerError}.
   */
  on<Name extends CommandName<S>>(
    this: void,
    name: Name,
    callback: ServiceResolverCallback<S[Name], RouterClientConnectionHandle>
  ): void;
  /** Registers every command's resolver of a set, an object or a class's instance, each as `on` of its name would. */
  // ! a method, as the one above: a property's overloads lose IServiceClient<ServiceProcedures>
  on(this: void, resolvers: ServiceCommandResolvers<S> & object): void;
}

/**
 * What a client side of a service is given besides its Bead client: the window of each procedure
 * that notifies, by its key in the service's procedures; whether each requester judges its value by
 * its rules, and whether a judging stops at its first violation, a command's it answers among them.
 */
export interface IServiceClientOptions<S extends ServiceProcedures> extends IJudgingOptions {
  /** The window of each procedure that notifies, a whole number above 0; one not given, unpaced. */
  readonly windows?:
    | {
        // ! keyof S, filtered: a computed key drops the link to the descriptor, and its
        // @deprecated with it
        readonly [Name in keyof S as Name extends NotifyingName<S> ? Name : never]?:
          | number
          | undefined;
      }
    | undefined;
}

// types

/**
 * Each command's resolver a client side answers, by name, the callback its `on` takes, for
 * resolvers written in a module apart.
 */
export type ServiceCommandResolvers<S extends ServiceProcedures> = {
  // ! keyof S, filtered: a computed key drops the link to the descriptor, and its
  // @deprecated with it
  readonly [Name in keyof S as Name extends CommandName<S> ? Name : never]: ServiceResolverCallback<
    S[Name],
    RouterClientConnectionHandle
  >;
};

/** A command's resolver registered. */
type AnyCallback = (
  request: IRequestProps<unknown, RouterClientConnectionHandle>,
  response: INotificationResponse<unknown, ResolverFailure>
) => Promise<void>;

// definition

/**
 * The client side of a service, over `client`: a requester of each procedure its server answers
 * and a notification of each that notifies, each made once as it is built, at the window
 * `options.windows` gives it — unpaced when none — and `on`, for the commands it answers. Two
 * procedures at one address, of two service ids or of one name (spec 16.6) are a
 * {@link ProgrammerError}, before any is made. A window for a procedure that does not notify, or one
 * that is not a whole number above 0, is a {@link ProgrammerError}, and so is a second client side
 * over one Bead client at another window.
 * With `validates`, each requester judges its value by its descriptor's `validate` before it writes
 * it: a value its rules refuse fails its call before anything goes, PAYLOAD_INVALID (spec 18.2). A
 * command it answers is judged by its rules before its resolver, always.
 *
 * @example
 * import { createServiceClient, PAYLOAD_CODECS, requestOf } from '@francisdesjardins/bead/service';
 *
 * const GreeterProcedures = Object.freeze({
 *   sayHello: requestOf({
 *     admission: 'none',
 *     failures: {},
 *     procedure: { procedureId: 1, procedureName: 'sayHello', serviceId: 1, serviceRevision: 1 },
 *     request: PAYLOAD_CODECS.text,
 *     result: PAYLOAD_CODECS.text,
 *   }),
 * });
 * const greeter = createServiceClient(GreeterProcedures, client);
 *
 * const greeting = greeter.request.sayHello('Bead', { timeout: 2_000 });
 */
export const createServiceClient = <const S extends ServiceProcedures>(
  procedures: S,
  client: IClient,
  options: IServiceClientOptions<S> = {}
): IServiceClient<S> => {
  checkProcedures(procedures);

  const { failFast, validates = false } = options;
  const windows: Readonly<Record<string, number | undefined>> = options.windows ?? {};
  const services = client.services;
  const callbacks = new Set<string>();
  const commands = Object.keys(procedures).filter((name) => {
    return procedures[name]?.procedure.procedureKind === ProcedureKind.COMMAND;
  });
  const notifying = (name: string): boolean => {
    return (
      Object.hasOwn(procedures, name) &&
      procedures[name]?.procedure.procedureKind === ProcedureKind.NOTIFIES
    );
  };

  for (const name of Object.keys(windows)) {
    if (!notifying(name)) {
      throw new ProgrammerError(
        `a window is given for ${name}, which is no procedure of this service that notifies`
      );
    }
  }

  const request: Record<string, unknown> = {};
  const notifications: Record<string, unknown> = {};

  for (const [name, descriptor] of Object.entries(procedures)) {
    const { notification, procedure, result } = descriptor;

    if (procedure.procedureKind === ProcedureKind.COMMAND) {
      continue;
    }

    const serializer = {
      decode: result.decode,
      encode: descriptor.request.encode as (value: unknown) => Uint8Array,
    };
    // judged before it is written, when the options say so
    const judging = judgingOf(descriptor, { failFast, judges: validates });

    request[name] = services.getRequest(procedure, { ...judging, serializer });

    if (procedure.procedureKind === ProcedureKind.NOTIFIES) {
      const window = windows[name];

      notifications[name] = services.getNotification(procedure, {
        ...judging,
        serializer: {
          ...serializer,
          decodeNotification: notification?.decode as (bytes: Uint8Array) => unknown,
        },
        ...(window === undefined ? {} : { window }),
      });
    }
  }

  return Object.freeze({
    notifications: Object.freeze(notifications),
    request: Object.freeze(request),

    on: resolversTaken(commands, (name: string, callback: AnyCallback) => {
      const descriptor = Object.hasOwn(procedures, name) ? procedures[name] : undefined;

      if (descriptor?.procedure.procedureKind !== ProcedureKind.COMMAND) {
        throw new ProgrammerError(`${name} is no command this service's client answers`);
      }

      const { admission, procedure, request: requestCodec, result } = descriptor;

      for (const rule of rulesOf(admission)) {
        if (rule !== 'session') {
          throw new ProgrammerError(
            `${procedure.procedureName} is admitted by the hook ${rule.hook}, which a client side is given none of`
          );
        }
      }

      if (callbacks.has(name)) {
        throw new ProgrammerError(`${name} is already a registered resolver`);
      }

      // * a command's session, as a server's requireSession, with the client router's own refusal
      const beforeRequest: IBeforeRequest<RouterClientConnectionHandle> | undefined =
        admission === 'session'
          ? Object.assign(
              ({ session }: IAdmissionRequest<RouterClientConnectionHandle>) => {
                return session !== undefined;
              },
              { refusal: { ...client.router.failures.sessionRequired, detail: CALL_IN_NO_SESSION } }
            )
          : undefined;

      services.getCommandResolver(procedure, {
        ...(beforeRequest === undefined ? {} : { beforeRequest }),
        ...judgingOf(descriptor, { failFast, judges: true }),
        serializer: {
          decode: requestCodec.decode,
          encode: result.encode as (value: unknown) => Uint8Array,
        },
      })(async (props, response) => {
        await callback(
          props,
          listedResponseOf(response as INotificationResponse<unknown, ResolverFailure>, {
            descriptor,
            report: (error) => {
              client.router.report(error);
            },
          })
        );
      });
      callbacks.add(name);
    }),
  }) as unknown as IServiceClient<S>;
};
