// ── A consumer of the wired output ────────────────────────────────────────────

// Each use a consumer makes of the goldens' wired output (decision 0058): its options are records
// whose every member is required, so a record of resolvers missing one, and options missing a
// transport, do not compile (TS2741). Never run; `yarn type-check` compiles it, each
// `@ts-expect-error` an error the build would report, and the target's test "a wiring refuses a
// record missing a resolver and options missing a transport" compiles it again without them. The
// C# side refuses the same by CS9035, in `Bead.Goldens.Tests`; the Rust side by E0063, in
// `bead-goldens`.

// dependencies

import { createWiring, type IWiring } from '../golden/typescript/wiring/bead_wiring.ts';
import type { StationResolvers } from '../golden/typescript/wiring/station_bead.ts';

// types

// the server transport's options, `ws`'s server among them, which main hands it
declare const transport: Parameters<
  typeof createWiring
>[0]['transports']['server']['webSocket']['transport'];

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

/** The wiring with every transport, and without its client's. */
export const wirings = (): readonly IWiring<unknown>[] => {
  const services = {
    station: {
      server: {
        admissions: {
          operator: {
            admits: (): boolean => {
              return false;
            },
            detail: 'the hook operator is not written yet',
          },
        },
      },
      resolvers: (): StationResolvers => {
        return resolvers()[0] as StationResolvers;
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
  };
  const client = {
    webSocket: { client: {}, connect: { host: '127.0.0.1', port: 8411 } },
  };

  return [
    createWiring({ services, transports: { server, client } }),
    // @ts-expect-error the client's transports are missing
    createWiring({ services, transports: { server } }),
  ];
};
