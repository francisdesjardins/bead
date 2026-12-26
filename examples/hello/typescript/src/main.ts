// ── Main ─────────────────────────────────────────────────────────────────────

// HelloService's TypeScript server, its gateway and its client over the wiring beadc writes: each
// port read from the environment, a loopback default for each; the calls made; then served until
// SIGINT or SIGTERM.

// dependencies

import { errorLineOf } from '@francisdesjardins/bead/client';
import { WebSocket } from 'ws';
import { createWiring } from '../generated/bead_wiring.ts';
import { callHello } from './calls.ts';
import { helloCommandsOf } from './commands/hello.ts';
import type { IDependencies } from './dependencies.ts';
import { helloResolversOf, helloServerOptionsOf } from './resolvers/hello.ts';

// helpers

const portOf = (name: string, fallback: number): number => {
  const given = process.env[name] ?? String(fallback);
  const port = Number(given);

  // digits alone: Number would take '0x50', '8e3' and ' 80 '
  if (!/^\d+$/u.test(given) || port < 1 || port > 65_535) {
    throw new Error(`${name} is a port, from 1 to 65535`);
  }

  return port;
};

const report = (line: string): void => {
  process.stderr.write(`${line}\n`);
};

// definition

// * the run's last error, a line, out before the process ends on a pipe
try {
  await using wiring = createWiring({
    services: {
      hello: {
        server: (server) => {
          const dependencies: IDependencies = { greeted: new Set() };

          server.transport.on('close', (_wasClean, connectionHandle) => {
            dependencies.greeted.delete(connectionHandle);
          });

          return {
            options: helloServerOptionsOf(dependencies),
            resolvers: (hello) => {
              return helloResolversOf(dependencies, hello);
            },
          };
        },
        commands: (hello) => {
          return helloCommandsOf({ names: ['Ada'] }, hello);
        },
        // at a window of 1: each tick comes once the callback before it settled
        client: { windows: { countDown: 1 } },
      },
    },
    transports: {
      server: {
        webSocket: {
          start: { address: '127.0.0.1', port: portOf('BEAD_WEB_SOCKET_LISTEN_PORT', 8411) },
        },
      },
      client: {
        webSocket: {
          client: { transport: { WebSocket } },
          connect: { host: '127.0.0.1', port: portOf('BEAD_WEB_SOCKET_PORT', 8411) },
        },
      },
      gateway: {
        gateway: {},
        start: { address: '127.0.0.1', port: portOf('BEAD_GATEWAY_LISTEN_PORT', 8413) },
      },
    },
  });

  // * what each part reports, a line each: the server's router and its transport, the gateway, then
  // the client's
  wiring.server.router.on('error', (error, connectionHandle) => {
    report(`${connectionHandle ?? 'no connection'}: ${errorLineOf(error)}`);
  });
  wiring.server.transport.on('error', (error, connectionHandle) => {
    report(`${connectionHandle ?? 'no connection'}: ${errorLineOf(error)}`);
  });
  wiring.server.transport.on('refusal', ({ reason, status }) => {
    report(`refused ${String(status)} ${reason}`);
  });
  wiring.gateway.on('error', (error) => {
    report(`gateway: ${errorLineOf(error)}`);
  });
  wiring.clients.webSocket.client.router.on('error', (error) => {
    report(`client: ${errorLineOf(error)}`);
  });
  wiring.clients.webSocket.client.transport.on('error', (error) => {
    report(`client: ${errorLineOf(error)}`);
  });

  const stopping = Promise.withResolvers<void>();

  process.on('SIGINT', stopping.resolve);
  process.on('SIGTERM', stopping.resolve);

  const serve = async (): Promise<void> => {
    const { gateway, server } = await wiring.start();

    process.stdout.write(
      `webSocket listens at ${server.webSocket.address}:${String(server.webSocket.port)}\n`
    );
    process.stdout.write(`gateway listens at ${gateway.address}:${String(gateway.port)}\n`);
    await callHello(wiring.clients.webSocket.hello);
    await stopping.promise;
  };

  // ! the first of the two: a call its peer never answers keeps no signal waiting
  await Promise.race([serve(), stopping.promise]);
  // * stopped as it goes out of scope, after a start that failed among them
} catch (error) {
  // where the stop failed too, why the run did
  const reason: unknown = error instanceof SuppressedError ? error.suppressed : error;

  process.stderr.write(`hello: ${errorLineOf(reason)}\n`, () => {
    process.exit(1);
  });
}
