// ── Named front ───────────────────────────────────────────────────────────────

// The server a page dials by `localhost.` under TLS (spec 13.4): its leaf names `localhost` alone,
// under the test root no browser trusts, so each page's context ignores its certificate. It notes
// the server name of each ClientHello and the `Host` of each request and upgrade, and answers as
// far as a client's connect needs: an HTTP connection drawn, a WebSocket opened, an MQTT 5 CONNACK.

// dependencies

import { once } from 'node:events';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import { PKI } from '../../src/net/__tests__/tls-front';

// constants

/**
 * The server name each engine sends for `localhost.`: Chromium and Firefox keep the dot, WebKit
 * drops it. The suite runs Chromium alone; Firefox's and WebKit's come from a probe in CI's image.
 */
export const PAGE_SERVER_NAMES: Readonly<Record<string, string>> = Object.freeze({
  chromium: 'localhost.',
  firefox: 'localhost.',
  webkit: 'localhost',
});

// an MQTT 5 CONNACK that takes the link, no session present and no property
const CONNACK = Uint8Array.of(0x20, 0x03, 0x00, 0x00, 0x00);

// the header an HTTP connection's token goes in
const TOKEN_HEADER = 'bead-connection-token';

// definition

/** A front on 127.0.0.1 under the leaf that names `localhost` alone; its close ends it. */
export const createNamedFront = async () => {
  const serverNames: string[] = [];
  const hosts: string[] = [];
  const sockets = new Set<Duplex>();
  const server = createServer(
    {
      cert: PKI.namedServer,
      key: PKI.namedServerKey,
      SNICallback: (serverName, done) => {
        serverNames.push(serverName);
        done(null, undefined);
      },
    },
    (request, reply) => {
      hosts.push(request.headers.host ?? '');
      request.resume();

      const isDrawn = request.method === 'POST' && request.headers[TOKEN_HEADER] === undefined;

      // * CORS for a page of any origin, which sends no credentials, its preflight answered whatever
      // it asks
      reply.writeHead(request.method === 'OPTIONS' ? 204 : isDrawn ? 201 : 204, {
        'access-control-allow-headers': request.headers['access-control-request-headers'] ?? '',
        'access-control-allow-methods': 'DELETE, GET, POST',
        'access-control-allow-origin': '*',
        'access-control-expose-headers': TOKEN_HEADER,
        ...(isDrawn ? { [TOKEN_HEADER]: 'T'.repeat(22) } : {}),
      });
      reply.end();
    }
  );
  // * a broker's subprotocol taken where it is offered, none otherwise
  const upgrades = new WebSocketServer({
    handleProtocols: (offered) => {
      return offered.has('mqtt') ? 'mqtt' : false;
    },
    noServer: true,
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
  });
  // oxlint-disable-next-line bead/options-last -- the 'upgrade' event's own shape, which Node calls
  server.on('upgrade', (request, socket, head) => {
    hosts.push(request.headers.host ?? '');
    upgrades.handleUpgrade(request, socket, head, (opened) => {
      if (opened.protocol === 'mqtt') {
        opened.once('message', () => {
          opened.send(CONNACK);
        });
      }
    });
  });
  // a handshake a browser gave up is the test's outcome, never the front's failure
  server.on('tlsClientError', () => {});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  return {
    close: () => {
      for (const socket of sockets) {
        socket.destroy();
      }

      upgrades.close();
      server.close();
    },
    /** The `Host` of each request and upgrade, as it came. */
    hosts,
    port: (server.address() as AddressInfo).port,
    /** The server name of each ClientHello that sent one, as it came. */
    serverNames,
  };
};
