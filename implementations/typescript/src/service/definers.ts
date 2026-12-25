// ── Service definers ──────────────────────────────────────────────────────────

// What types a resolver written in a module of its own, by its procedure: given the application's
// dependencies, then what its service sends, or its client side for a command (decision 0018).

// dependencies

import type { ServiceProcedures } from './descriptors';
import type { IServiceClient, ServiceCommandResolvers } from './service-client';
import type { IServiceOutbound, ServiceResolvers } from './service-server';

// types

/** Gives back what makes a resolver, typed: of the dependencies, then of what `Given` names. */
type Definer<Resolver, Dependencies, Given> = (
  resolver: (dependencies: Dependencies, given: Given) => Resolver
) => (dependencies: Dependencies, given: Given) => Resolver;

/**
 * A definer for each procedure of a service: it gives back the resolver it is given, typed. One of
 * a procedure the server answers is given the dependencies, then what the service sends; one of a
 * command, the dependencies, then the service's client side, `Client`.
 */
export type ServiceDefiners<
  S extends ServiceProcedures,
  Dependencies,
  Client = IServiceClient<S>,
> = {
  // ! over the resolvers' own keys, which keep the link to the descriptor, and its @deprecated
  // with it
  readonly [Name in keyof ServiceResolvers<S>]: Definer<
    ServiceResolvers<S>[Name],
    Dependencies,
    IServiceOutbound<S>
  >;
} & {
  readonly [Name in keyof ServiceCommandResolvers<S>]: Definer<
    ServiceCommandResolvers<S>[Name],
    Dependencies,
    Client
  >;
};

// helpers

const same = (resolver: unknown): unknown => {
  return resolver;
};

// definition

/**
 * A definer for each procedure of a service, a command among them, by its name: each infers its
 * resolver's types from its procedure, so `Dependencies`, what the application gives its resolvers,
 * is the one type to write. `Client` is what a command's resolver is given beside them, a generated
 * client class say, and the service layer's client side when none is named. It is called twice, since
 * a call that names one type argument infers none of the others.
 *
 * @example
 * import { PAYLOAD_CODECS, requestOf, resolversOf } from '@francisdesjardins/bead/service';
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
 * const resolver = resolversOf<{ readonly greeting: string }>()(GreeterProcedures);
 *
 * export const sayHello = resolver.sayHello(({ greeting }) => {
 *   return ({ payload }, response) => {
 *     return response(`${greeting}, ${payload}!`);
 *   };
 * });
 */
export const resolversOf = <Dependencies extends object = object, Client = never>() => {
  return <const S extends ServiceProcedures>(
    procedures: S
  ): ServiceDefiners<S, Dependencies, [Client] extends [never] ? IServiceClient<S> : Client> => {
    return Object.freeze(
      Object.fromEntries(
        Object.keys(procedures).map((name) => {
          return [name, same];
        })
      )
    ) as never;
  };
};
