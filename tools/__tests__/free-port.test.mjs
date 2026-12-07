import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { describe, test } from 'node:test';

import { freePortOf, HIGHEST, isFree, LOWEST } from '../free-port.mjs';

// a server listening on `port` of the loopback, until its close
const listening = (port) => {
  return new Promise((settle, fail) => {
    const server = createServer();

    server.once('error', fail);
    server.listen({ host: '127.0.0.1', port }, () => {
      settle(server);
    });
  });
};

// another test process can bind after the draw, so only that collision draws again
const freeListener = async () => {
  const taken = new Set();

  for (let attempt = 1; ; attempt += 1) {
    const port = await freePortOf(taken);

    try {
      return await listening(port);
    } catch (error) {
      if (error.code !== 'EADDRINUSE' || attempt === 3) {
        throw error;
      }
    }
  }
};

describe('freePortOf', () => {
  test('draws below every ephemeral range', async () => {
    const taken = new Set();

    for (let draw = 0; draw < 20; draw += 1) {
      const port = await freePortOf(taken);

      assert.ok(port >= LOWEST && port <= HIGHEST, `${String(port)} is outside the range`);
    }
    // * Linux's ephemeral range starts at 32768, Windows' and macOS's at 49152
    assert.ok(HIGHEST < 32_768);
  });

  test('never gives a port twice to one set, which it joins', async () => {
    const taken = new Set();
    const ports = [];

    for (let draw = 0; draw < 50; draw += 1) {
      ports.push(await freePortOf(taken));
    }

    assert.equal(new Set(ports).size, ports.length);
    assert.deepEqual([...taken].sort(), [...ports].sort());
  });

  test('gives a port a process can bind, with a fresh draw on a competing bind', async () => {
    const server = await freeListener();
    const { port } = server.address();

    assert.ok(port >= LOWEST && port <= HIGHEST);
    await new Promise((settle) => {
      server.close(settle);
    });
  });
});

describe('isFree', () => {
  test('tells a port in use from a free one', async () => {
    const server = await listening(0);
    const { port } = server.address();

    try {
      assert.equal(await isFree(port), false);
    } finally {
      await new Promise((settle) => {
        server.close(settle);
      });
    }
    assert.equal(await isFree(port), true);
  });
});
