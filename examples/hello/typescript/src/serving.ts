// ── Serving ──────────────────────────────────────────────────────────────────

// HelloService's TypeScript server, over WebSocket on 127.0.0.1, and its gateway beside it: one
// server, HelloService offered on it once, which takes its connections from its WebSocket transport
// and from an in-memory one, joined, the gateway's calls crossing the second (decision 0037).

// dependencies

import { once } from 'node:events';
import { createHTTPGateway } from '@francisdesjardins/bead/http-gateway';
import { joinTransports } from '@francisdesjardins/bead/joined-transport-server';
import { createMemoryTransportServer } from '@francisdesjardins/bead/memory-transport-server';
import { createServer, type IServer } from '@francisdesjardins/bead/server';
import { createWebSocketTransportServer } from '@francisdesjardins/bead/websocket-transport-server';
import { HTTP_PROBLEM_TYPES, HTTP_ROUTES, OPENAPI_DOCUMENT } from '../generated/bead_http.ts';
import { HelloServer } from '../generated/hello/v1/hello_bead.ts';
import type { IDependencies } from './dependencies.ts';
import { lineOf } from './lines.ts';
import { helloResolversOf, helloServerOptionsOf } from './resolvers/hello.ts';

// helpers

/** Offers HelloService on `server`, over dependencies made here. */
const offerHello = (server: IServer): void => {
  const dependencies: IDependencies = { greeted: new Set() };
  const hello = new HelloServer(helloServerOptionsOf(dependencies));
  const resolvers = helloResolversOf(dependencies, hello);

  server.transport.on('close', (_wasClean, connectionHandle) => {
    dependencies.greeted.delete(connectionHandle);
  });

  hello.on('sayHello', resolvers.sayHello);
  hello.on('countDown', resolvers.countDown);
  hello.offer(server);
};

// definition

/**
 * Serves HelloService on `port`, any free one when 0, and its gateway on any free port: its first
 * line on the standard output says both, as {"port":n,"gateway":m}; it serves until its standard
 * input closes.
 */
export const serve = async (port: number): Promise<number> => {
  const webSocket = createWebSocketTransportServer();
  const memory = createMemoryTransportServer();

  await using server = createServer<ReturnType<typeof joinTransports>, string>({
    transport: joinTransports([webSocket, memory]),
  });

  server.router.on('error', (error, connectionHandle) => {
    process.stderr.write(`${connectionHandle ?? 'no connection'}: ${lineOf(error)}\n`);
  });
  // what a socket or a listener of the transport's events threw, and each request it refused of
  // its own, which no router forwards
  server.transport.on('error', (error, connectionHandle) => {
    process.stderr.write(`${connectionHandle ?? 'no connection'}: ${lineOf(error)}\n`);
  });
  server.transport.on('refusal', ({ reason, status }) => {
    process.stderr.write(`refused ${String(status)} ${reason}\n`);
  });
  offerHello(server);

  // * the gateway answers each procedure's routes as one more client of this server, one
  // connection an exchange, over the in-memory transport the server takes beside WebSocket
  await using gateway = createHTTPGateway({
    document: OPENAPI_DOCUMENT,
    problemTypes: HTTP_PROBLEM_TYPES,
    routes: HTTP_ROUTES,
    transport: memory,
  });

  gateway.on('error', (error) => {
    process.stderr.write(`gateway: ${lineOf(error)}\n`);
  });

  await memory.start();

  const address = await webSocket.start({
    address: '127.0.0.1',
    findOpenPort: port === 0,
    port,
  });
  const gatewayAddress = await gateway.start({ address: '127.0.0.1' });

  process.stdout.write(`${JSON.stringify({ port: address.port, gateway: gatewayAddress.port })}\n`);

  // served until whoever started it lets go of its input
  process.stdin.resume();
  await once(process.stdin, 'end');

  return 0;
};
