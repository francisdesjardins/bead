#!/usr/bin/env node
// Runs a command that finds a release's files at the release's own address on GitHub, taken from a
// folder of this machine: what `insteadOf` is to git, for npm. A project beadc init writes names
// Bead by that address (decision 0058), which answers with the last release's archive on the version
// a branch still holds, and with a 404 on the one a release branch makes. npm asks the very address
// through a proxy of the run's own, by npm's https-proxy setting: github.com is answered here, under
// a certificate made for the run, and every other host is tunnelled to. So nothing the project holds
// is edited, npm's own rules on a remote archive apply, and its lockfile holds the file's sha512.
//
//   node tools/release-address.mjs <folder> <version> -- <command> [<argument>…]
//
// It needs openssl, on the path or beside Git for Windows' own. It exits as the command does, or 2 on
// arguments it does not take.

import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

const HOST = 'github.com';

// * the certificate stands for github.com alone, and is trusted by the command's process alone
const CERTIFICATE = [
  '[req]',
  'distinguished_name = name',
  'x509_extensions = extensions',
  'prompt = no',
  '[name]',
  `CN = ${HOST}`,
  '[extensions]',
  'basicConstraints = critical, CA:TRUE',
  `subjectAltName = DNS:${HOST}`,
  '',
].join('\n');

// openssl, or the one Git for Windows brings, which only Git Bash has on its path
const opensslOf = () => {
  if (process.platform !== 'win32' || spawnSync('openssl', ['version']).status === 0) {
    return 'openssl';
  }

  const found = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout ?? '';

  return join(found.trim(), '..', '..', 'bin', 'openssl.exe');
};

const certificateOf = (folder) => {
  const config = join(folder, 'openssl.cnf');
  const key = join(folder, 'key.pem');
  const cert = join(folder, 'cert.pem');

  writeFileSync(config, CERTIFICATE);

  const made = spawnSync(
    opensslOf(),
    [
      ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2'],
      ...['-config', config, '-keyout', key, '-out', cert],
    ],
    { encoding: 'utf8' }
  );

  if (made.status !== 0) {
    throw new Error(`openssl made no certificate: ${made.error?.message ?? made.stderr}`);
  }

  return { key: readFileSync(key), cert: readFileSync(cert), path: cert };
};

/**
 * Serves the files of `folder` as the release of `version`'s, at their addresses. `env` is what npm
 * takes to find them there, and `close` ends it.
 */
export const serveRelease = async (folder, version) => {
  const own = mkdtempSync(join(tmpdir(), 'bead-release-address-'));

  try {
    const { key, cert, path } = certificateOf(own);
    const prefix = `/francisdesjardins/bead/releases/download/v${version}/`;
    const sockets = new Set();
    const release = createHttpsServer({ key, cert }, (request, response) => {
      const file = join(folder, basename(request.url));

      if (request.url !== `${prefix}${basename(request.url)}` || !existsSync(file)) {
        response.writeHead(404).end();

        return;
      }

      const bytes = readFileSync(file);

      response.writeHead(200, { 'content-length': bytes.length }).end(bytes);
    });
    const proxy = createHttpServer();

    release.listen(0, '127.0.0.1');
    await once(release, 'listening');
    proxy.on('connect', (request, socket, head) => {
      const { hostname, port } = new URL(`https://${request.url}`);
      const target =
        hostname === HOST
          ? connect(release.address().port, '127.0.0.1')
          : connect(Number(port || 443), hostname);

      target.once('connect', () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        target.write(head);
        target.pipe(socket).pipe(target);
      });
      for (const end of [target, socket]) {
        sockets.add(end);
        end.on('error', () => {
          target.destroy();
          socket.destroy();
        });
        end.on('close', () => {
          sockets.delete(end);
        });
      }
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');

    return {
      env: {
        npm_config_https_proxy: `http://127.0.0.1:${String(proxy.address().port)}`,
        // ! the machine's NO_PROXY, or a user's .npmrc, may send github.com around the proxy. npm reads
        // the variable itself, and takes an empty setting for none, so a name no host has is given
        NO_PROXY: '',
        no_proxy: '',
        npm_config_noproxy: 'none.invalid',
        NODE_EXTRA_CA_CERTS: path,
      },
      close: () => {
        for (const socket of sockets) {
          socket.destroy();
        }
        proxy.close();
        release.close();
        rmSync(own, { recursive: true, force: true });
      },
    };
  } catch (error) {
    rmSync(own, { recursive: true, force: true });
    throw error;
  }
};

const main = async () => {
  const [folder, version, separator, command, ...args] = process.argv.slice(2);

  if (separator !== '--' || command === undefined || !existsSync(folder)) {
    console.error(
      'node tools/release-address.mjs <folder> <version> -- <command> [<argument>…], the folder of the files'
    );

    return 2;
  }

  const served = await serveRelease(resolve(folder), version);

  try {
    const child = spawn(command, args, {
      stdio: 'inherit',
      env: { ...process.env, ...served.env },
    });
    const [code] = await once(child, 'exit');

    return code ?? 1;
  } finally {
    served.close();
  }
};

if (import.meta.main) {
  process.exitCode = await main();
}
