// ── TLS front ─────────────────────────────────────────────────────────────────

// The peer of a client's TLS twins (spec 15.39): TLS under the test PKI, piped to a plain server.

// dependencies

import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { connect as connectTcp, type AddressInfo, type Socket } from 'node:net';
import { createServer as createTlsServer, type Server, type TLSSocket } from 'node:tls';
import type { Listened } from '../../runtime/listened';

// interfaces

interface ITestTlsSocketEvents {
  close: [hadError: boolean];
  data: [chunk: Buffer];
  error: [error: Error];
  secureConnect: [];
}

interface ITestTlsServerEvents {
  connection: [socket: Socket];
  tlsClientError: [error: Error, socket: TLSSocket];
}

export type TestTlsSocket = Listened<TLSSocket, ITestTlsSocketEvents>;
export type TestTlsServer = Listened<Server, ITestTlsServerEvents>;

/** How a front stands: whose certificate it serves, whether it asks for one, its highest version. */
export interface ITlsFrontOptions {
  /** Its highest TLS version; TLS 1.3 by default. */
  maxVersion?: 'TLSv1.2' | 'TLSv1.3' | undefined;
  /** Whether it requires a client certificate under the root, refusing the handshake without one. */
  requiresCertificate?: boolean | undefined;
  /**
   * `stranger` serves a certificate under the stranger's root, which no test trusts; `named` and
   * `addressed` one under the root that names `localhost` alone and 127.0.0.1 alone.
   */
  serves?: 'addressed' | 'named' | 'server' | 'stranger' | undefined;
}

// helpers

/** A file of the spec's test PKI, read by path, as every side's tests read it. */
const pemOf = (file: string): string => {
  return readFileSync(new URL(`../../../../../spec/pki/${file}`, import.meta.url), 'utf8');
};

// constants

/** The test PKI's files: published test keys, which guard nothing. */
export const PKI = Object.freeze({
  addressedServer: pemOf('addressed-server.pem'),
  addressedServerKey: pemOf('addressed-server.key'),
  client: pemOf('client.pem'),
  clientChain: pemOf('client-chain.pem'),
  clientKey: pemOf('client.key'),
  namedServer: pemOf('named-server.pem'),
  namedServerKey: pemOf('named-server.key'),
  root: pemOf('root.pem'),
  server: pemOf('server.pem'),
  serverKey: pemOf('server.key'),
  strangerClient: pemOf('stranger-client.pem'),
  strangerClientKey: pemOf('stranger-client.key'),
  strangerServer: pemOf('stranger-server.pem'),
  strangerServerKey: pemOf('stranger-server.key'),
});

/** The TLS twins' versions, each a run of its own. */
export const TLS_VERSIONS = ['TLSv1.2', 'TLSv1.3'] as const;

/** What each `serves` serves: its certificate and its key. */
const SERVED = Object.freeze({
  addressed: { cert: PKI.addressedServer, key: PKI.addressedServerKey },
  named: { cert: PKI.namedServer, key: PKI.namedServerKey },
  server: { cert: PKI.server, key: PKI.serverKey },
  stranger: { cert: PKI.strangerServer, key: PKI.strangerServerKey },
});

// definition

/**
 * A front on 127.0.0.1 that takes TLS under the test PKI, asks for a client certificate under its
 * root or for none, and pipes each connection it accepted to `port`, the plain server's; its dispose
 * closes it and every connection through it.
 */
export const createTlsFront = async (port: number, options?: ITlsFrontOptions) => {
  const { maxVersion = 'TLSv1.3', requiresCertificate = false, serves = 'server' } = options ?? {};
  const sockets = new Set<Socket>();
  const serverNames: string[] = [];
  // how many of its connections it piped to the plain server, each once its handshake completed
  let piped = 0;
  // how many of its connections have ended, and who waits on a count of them
  const ends = { count: 0, waiting: [] as { count: number; resolve: () => void }[] };
  const front: TestTlsServer = createTlsServer(
    {
      ...SERVED[serves],
      maxVersion,
      ...(requiresCertificate ? { ca: PKI.root, rejectUnauthorized: true, requestCert: true } : {}),
      // * read from the ClientHello before a certificate is picked, the one it serves either way
      SNICallback: (serverName, done) => {
        serverNames.push(serverName);
        done(null, undefined);
      },
    },
    (accepted: TestTlsSocket) => {
      const plain = connectTcp(port, '127.0.0.1');

      piped += 1;

      sockets.add(accepted).add(plain);
      accepted.on('error', () => {
        plain.destroy();
      });
      plain.on('error', () => {
        accepted.destroy();
      });
      accepted.pipe(plain).pipe(accepted);
    }
  );

  // a handshake refused is the test's outcome, never the front's failure
  front.on('tlsClientError', () => {});
  // * a connection ends by its raw socket's close, whether its handshake completed or not
  front.on('connection', (raw) => {
    sockets.add(raw);
    raw.once('close', () => {
      ends.count += 1;
      ends.waiting = ends.waiting.filter(({ count, resolve }) => {
        if (count <= ends.count) {
          resolve();
        }

        return count > ends.count;
      });
    });
  });
  front.listen(0, '127.0.0.1');
  await once(front, 'listening');

  return {
    /** Settles once `count` of the connections it accepted have ended. */
    ended: (count: number): Promise<void> => {
      return count <= ends.count
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            ends.waiting.push({ count, resolve });
          });
    },
    /** How many of its connections completed their handshake and went on to the plain server. */
    get piped(): number {
      return piped;
    },
    port: (front.address() as AddressInfo).port,
    /** The server name of each ClientHello that sent one, as it came. */
    serverNames,
    [Symbol.asyncDispose]: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }

      await new Promise<void>((resolve) => {
        front.close(() => {
          resolve();
        });
      });
    },
  };
};

/**
 * The codes of Node's errors along a reason's causes and an aggregate's errors, so that a twin tells
 * a certificate refused for its name, `ERR_TLS_CERT_ALTNAME_INVALID`, from any other failure.
 */
export const codesOf = (reason: unknown): string[] => {
  if (!(reason instanceof Error)) {
    return [];
  }

  const { code } = reason as Error & { code?: unknown };

  return [
    ...(typeof code === 'string' ? [code] : []),
    ...codesOf(reason.cause),
    ...(reason instanceof AggregateError ? reason.errors.flatMap(codesOf) : []),
  ];
};
