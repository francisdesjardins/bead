// ── A consumer of the wired output ────────────────────────────────────────────

// Each use a consumer makes of the goldens' wired output (decision 0058): a service is one function
// of the server, which makes its dependencies, of the server's sessions here, then gives its options
// and its resolvers over them; its options are records whose members are required, so a record of
// resolvers missing one, and options missing a transport, do not compile (TS2741); a server
// transport's own options are not, `ws` and `node:http` found by it; the server's options take no clock, its transports', and no
// sessions, which its layers make on this side (TS2353); and a broker kind's transport takes no
// names or procedures of its own, which its keys give. Never run; `yarn type-check` compiles it,
// each `@ts-expect-error` an error the build would report, and the target's test "a wiring refuses
// a record missing a resolver, options missing a transport, and a server given a clock or
// sessions" compiles it again without them. The C# side refuses a missing member by CS9035, in
// `Bead.Goldens.Tests`; the Rust side by E0063, in `bead-goldens`.

// dependencies

import {
  createWiring,
  type IWiring,
  type IWiringMqttServer,
  type IWiringOptions,
} from '../golden/typescript/wiring/bead_wiring.ts';
import type {
  StationOutbound,
  StationResolvers,
} from '../golden/typescript/wiring/station_bead.ts';

// types

// what the wiring's function of a service is given, a connection's handle, and one transport's own
// options
type Server = Parameters<IWiringOptions<string>['services']['station']['server']>[0];
type Handle = Parameters<StationOutbound['to']>[0];
declare const transport: NonNullable<
  IWiringOptions['transports']['server']['webSocket']['transport']
>;

// definition

/** A record of resolvers whole, and one missing a resolver. */
export const resolvers = (): readonly unknown[] => {
  const report: StationResolvers['report'] = async (request, response) => {
    await response(request.payload);
  };
  const watch: StationResolvers['watch'] = async (request, response) => {
    await response(request.payload);
  };

  return [
    { report, watch } satisfies StationResolvers,
    // @ts-expect-error watch's resolver is missing
    { report } satisfies StationResolvers,
  ];
};

/** The resolvers over dependencies that hold the server's sessions, and what the service sends. */
export const stationResolversOf = (
  { sessions }: Pick<Server, 'sessions'>,
  { notify }: StationOutbound
): StationResolvers => {
  return {
    report: async ({ connectionHandle, payload }, response) => {
      sessions.set({ ...sessions.create(connectionHandle), data: 'operator' });
      await response(payload);
    },
    watch: async ({ payload }, response) => {
      await response(payload);
      await notify.watch(payload);
    },
  };
};

/** The wiring with every transport, and without its client's. */
export const wirings = (): readonly IWiring<string>[] => {
  const services = {
    station: {
      // * the dependencies made once and whole, the server's sessions among them
      server: ({ sessions }: Server) => {
        const dependencies = { sessions };

        return {
          options: {
            admissions: {
              operator: {
                admits: ({ connectionHandle }: { connectionHandle: Handle }): boolean => {
                  return dependencies.sessions.has(connectionHandle);
                },
                detail: 'the hook operator is not written yet',
              },
            },
          },
          resolvers: (station: StationOutbound): StationResolvers => {
            return stationResolversOf(dependencies, station);
          },
        };
      },
      commands: () => {
        return {
          askName: async (_request: unknown, response: (result: string) => Promise<void>) => {
            await response('station');
          },
        };
      },
    },
  };
  const server = {
    webSocket: { transport, start: { address: '127.0.0.1', port: 8411 } },
    http: { start: { address: '127.0.0.1', port: 8412 } },
    mqtt: { name: 'station' },
    mqttReport: { name: 'station_report' },
    amqp: { name: 'station' },
  };
  const client = {
    webSocket: { client: {}, connect: { host: '127.0.0.1', port: 8411 } },
    http: { connect: { host: '127.0.0.1', port: 8412 } },
    mqtt: { connect: { server: 'station' } },
    mqttReport: { connect: { server: 'station_report' } },
    amqp: { connect: { server: 'station' } },
  };
  const brokers = {
    mqtt: {
      server: {
        adapter: { url: 'mqtt://127.0.0.1:1883', id: 'station-server' },
      },
      client: { adapter: { url: 'mqtt://127.0.0.1:1883', id: 'station-client' } },
    },
    amqp: {
      server: { adapter: { url: 'amqp://127.0.0.1:5672', id: 'station-server' } },
      client: { adapter: { url: 'amqp://127.0.0.1:5672', id: 'station-client' } },
    },
  };
  const gateway = { gateway: {}, start: { address: '127.0.0.1', port: 8413 } };

  return [
    createWiring({ services, transports: { server, client, brokers, gateway } }),
    // @ts-expect-error the client's transports are missing
    createWiring({ services, transports: { server, brokers, gateway } }),
    createWiring({
      server: {
        // @ts-expect-error the server's clock is its transports'
        clock: undefined,
      },
      services,
      transports: { server, client, brokers, gateway },
    }),
    createWiring({
      server: {
        // @ts-expect-error the server's sessions are its layers' on this side
        sessions: undefined,
      },
      services,
      transports: { server, client, brokers, gateway },
    }),
  ];
};

/** A broker kind's server link whose transport is given names of its own, which its keys give. */
export const shaped = (): IWiringMqttServer => {
  return {
    adapter: { url: 'mqtt://127.0.0.1:1883', id: 'station-server' },
    transport: {
      // @ts-expect-error a broker kind's names are its keys', which the wiring gives
      names: ['other'],
    },
  };
};
