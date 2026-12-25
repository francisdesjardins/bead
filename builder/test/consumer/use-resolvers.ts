// ── A consumer of the definers ────────────────────────────────────────────────

// Each use a consumer makes of a service's definers, over the goldens: a resolver typed by its
// procedure, given the application's dependencies and what the service sends, or its client for a
// command; the function that gathers a service's resolvers, whose return type refuses one left out
// and a command among a server's; and the definers of a split output, over both of its picks. Never
// run; `yarn type-check` compiles it, each `@ts-expect-error` an error the build would report, and
// the target's test "a function that gathers resolvers refuses one left out, a command's and other
// dependencies, and a resolver is given no offer" compiles it again without them.

// dependencies

import {
  type ShopClient,
  type ShopCommandResolvers,
  type ShopOutbound,
  type ShopResolvers,
  shopResolvers,
} from '../golden/typescript/subsets/shop_bead.ts';
import {
  type StationClient,
  type StationCommandResolvers,
  type StationOutbound,
  type StationResolvers,
  stationResolvers,
  type StationServer,
} from '../golden/typescript/wiring/station_bead.ts';

// types

/** What the station's resolvers are given. */
export interface IDependencies {
  readonly heard: Set<string>;
  readonly weather: { readonly today: () => Promise<string> };
}

// definition

const resolver = stationResolvers<IDependencies>();

/** A request's resolver, no type written: its dependencies read, its answer its request's payload. */
export const report = resolver.report(({ heard, weather }) => {
  return async ({ connectionHandle, payload }, response) => {
    heard.add(`${connectionHandle} ${await weather.today()}`);
    await response(payload);
  };
});

/** A resolver that notifies, by what the service sends taken apart. */
export const watch = resolver.watch((_dependencies, { notify, to, toOthers }) => {
  return async ({ connectionHandle, payload }, response) => {
    await response(payload);
    await notify.watch(payload);
    await to(connectionHandle).notify.watch(payload);
    await toOthers(connectionHandle).notify.watch(payload);
  };
});

/** A command's resolver, given its client, and dependencies of its own. */
export const askName = stationResolvers<{ readonly name: string }>().askName(
  ({ name }, station) => {
    return async (_request, response) => {
      void station.report;
      await response(name);
    };
  }
);

/** The station's resolvers, whole. */
export const stationResolversOf = (
  dependencies: IDependencies,
  station: StationOutbound
): StationResolvers => {
  return { report: report(dependencies, station), watch: watch(dependencies, station) };
};

/** Its commands', whole. */
export const stationCommandsOf = (
  dependencies: { readonly name: string },
  station: StationClient
): StationCommandResolvers => {
  return { askName: askName(dependencies, station) };
};

/** A server class is what its service sends, so a test gives a resolver either. */
export const outboundOf = (station: StationServer): StationOutbound => {
  return station;
};

/** The station's resolvers, a procedure left out. */
export const missing = (
  dependencies: IDependencies,
  station: StationOutbound
): StationResolvers => {
  // @ts-expect-error watch's resolver is left out
  return { report: report(dependencies, station) };
};

/** The station's resolvers, its client's command among them. */
export const mixed = (
  dependencies: IDependencies,
  given: { readonly station: StationOutbound; readonly client: StationClient }
): StationResolvers => {
  return {
    ...stationResolversOf(dependencies, given.station),
    // @ts-expect-error askName is answered by a client, not by the server
    askName: askName({ name: 'station' }, given.client),
  };
};

/** A resolver given dependencies that lack what it reads. */
export const other = (heard: Set<string>, station: StationOutbound): unknown => {
  // @ts-expect-error the weather is missing
  return report({ heard }, station);
};

/** A resolver that takes the offer, which is not its own to make. */
export const offers = resolver.report((_dependencies, station) => {
  return async () => {
    // @ts-expect-error a resolver offers nothing
    station.offer();
  };
});

// ── The split output ──────────────────────────────────────────────────────────

const shop = shopResolvers<IDependencies>();
const placeOrder = shop.placeOrder((_dependencies, { to }) => {
  return async ({ connectionHandle, payload }, response) => {
    await to(connectionHandle).command.refreshCatalogue(payload);
    await response(payload);
  };
});
const cancelOrder = shop.cancelOrder(() => {
  return async ({ payload }, response) => {
    await response(payload);
  };
});
// * held by both classes: the server's definer, given what its server class sends
const watchOrders = shop.watchOrders((_dependencies, { notify }) => {
  return async ({ payload }, response) => {
    await response(payload);
    await notify.watchOrders(payload);
  };
});
const refreshCatalogue = shop.refreshCatalogue((_dependencies, client) => {
  return async ({ payload }, response) => {
    await response(await client.listOrders(payload));
  };
});

/** The shop's resolvers: the procedures it serves, given what its server class sends. */
export const shopResolversOf = (
  dependencies: IDependencies,
  given: ShopOutbound
): ShopResolvers => {
  return {
    cancelOrder: cancelOrder(dependencies, given),
    placeOrder: placeOrder(dependencies, given),
    watchOrders: watchOrders(dependencies, given),
  };
};

/** Its commands', given its client class, which holds the procedures it calls. */
export const shopCommandsOf = (
  dependencies: IDependencies,
  given: ShopClient
): ShopCommandResolvers => {
  return { refreshCatalogue: refreshCatalogue(dependencies, given) };
};
