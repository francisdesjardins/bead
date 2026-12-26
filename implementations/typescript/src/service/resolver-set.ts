// ── A set of resolvers ────────────────────────────────────────────────────────

// dependencies

import { ProgrammerError } from '../transport/errors';

// types

/** A side's `on`, as its two forms call it: a name and its resolver, or a set. */
type TakesResolvers<Callback> = (
  given: string | Readonly<Record<string, Callback | undefined>>,
  callback?: Callback
) => void;

// helpers

/** Whether `set` is an object literal, whose every name is a resolver's; a class holds its state too. */
const isLiteral = (set: object): boolean => {
  const prototype: unknown = Object.getPrototypeOf(set);

  return prototype === null || prototype === Object.prototype;
};

/** `resolver`, given for the procedure `name`, refused where it is no function. */
const requireResolver = (name: string, resolver: unknown): void => {
  if (typeof resolver !== 'function') {
    throw new ProgrammerError(`${name}'s resolver is no function`);
  }
};

// definition

/**
 * A side's `on`: one resolver by its name, through `register`, or a whole set, each of `names`, what
 * the side answers in its contract's order, through it. A name a literal holds that the side does not
 * answer is refused before any resolver is registered, and so is a set that is no object and a
 * resolver that is no function. Each resolver is bound to its set, so a class's method keeps its
 * `this`; one left out is registered by none.
 */
export const resolversTaken = <Callback extends (request: never, response: never) => unknown>(
  names: readonly string[],
  register: (name: string, callback: Callback) => void
): TakesResolvers<Callback> => {
  return (given, callback) => {
    if (typeof given === 'string') {
      requireResolver(given, callback);
      register(given, callback as Callback);

      return;
    }

    if (typeof given !== 'object' || (given as unknown) === null) {
      throw new ProgrammerError("a service's resolvers are given by an object");
    }

    if (isLiteral(given)) {
      for (const [name, resolver] of Object.entries(given)) {
        if (!names.includes(name)) {
          register(name, resolver as Callback);
        }
      }
    }

    const resolvers = names.flatMap((name) => {
      const resolver = given[name];

      // * a name every object inherits, `toString` say, is a resolver only where the set gives its own
      return resolver === undefined || resolver === Reflect.get(Object.prototype, name)
        ? []
        : [{ name, resolver }];
    });

    for (const { name, resolver } of resolvers) {
      requireResolver(name, resolver);
    }

    for (const { name, resolver } of resolvers) {
      register(name, resolver.bind(given) as Callback);
    }
  };
};
