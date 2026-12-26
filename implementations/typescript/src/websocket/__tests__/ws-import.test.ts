import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { build } from 'esbuild';
import { WebSocketServer } from 'ws';
import { ProgrammerError } from '../../transport/errors';
import { importWebSocketServer } from '../ws-import';

const SOURCE = fileURLToPath(new URL('../ws-import.ts', import.meta.url));

test('gives the WebSocketServer of ws, or of what it is given to load', async () => {
  await expect(importWebSocketServer()).resolves.toBe(WebSocketServer);
  await expect(
    importWebSocketServer(() => {
      return Promise.resolve({ WebSocketServer: 'given' });
    })
  ).resolves.toBe('given');
});

test('refuses by a ProgrammerError an import that fails, its cause the reason', async () => {
  const cause = new Error('no such package');
  const refused = importWebSocketServer(() => {
    return Promise.reject(cause);
  });

  await expect(refused).rejects.toBeInstanceOf(ProgrammerError);
  await expect(refused).rejects.toMatchObject({
    cause,
    message:
      'a WebSocket server needs the package ws: install it, or give the option WebSocketServer',
  });
});

test('builds by esbuild where ws is missing, its import left to run', async () => {
  // * ws under a name nobody installs: esbuild resolves it nowhere, and leaves the import to run
  const built = await build({
    alias: { ws: 'a-package-nobody-installs' },
    bundle: true,
    entryPoints: [SOURCE],
    format: 'esm',
    logLevel: 'silent',
    platform: 'node',
    write: false,
  });

  expect(built.outputFiles[0]?.text).toContain('await import("ws")');
});
