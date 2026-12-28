// ── Demo relay ────────────────────────────────────────────────────────────────

// dependencies

import { expect, test } from '@playwright/test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { type AddressInfo, connect, createServer as createTcpServer } from 'node:net';
import { relayUpgrades } from '../relay';

// helpers

const portOf = (address: AddressInfo | string | null): number => {
  return typeof address === 'object' ? (address?.port ?? 0) : 0;
};

// definition

test.describe('the demo relay', () => {
  test("passes each octet of an upgrade's fields on as it came, those past ASCII among them", async () => {
    let received = Buffer.alloc(0);
    const target = createTcpServer((socket) => {
      socket.on('error', () => {});
      socket.on('data', (chunk) => {
        received = Buffer.concat([received, chunk]);
      });
    });
    const front = createServer();

    target.listen(0, '127.0.0.1');
    await once(target, 'listening');
    front.on(
      'upgrade',
      relayUpgrades({
        pathname: '/bead',
        target: { address: '127.0.0.1', port: portOf(target.address()) },
      })
    );
    front.listen(0, '127.0.0.1');
    await once(front, 'listening');

    const page = connect(portOf(front.address()), '127.0.0.1');

    page.on('error', () => {});

    try {
      // an octet that is no UTF-8, the UTF-8 of one character, and a C1 control of Latin-1
      const head =
        'GET /bead HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
        'X-Lone: \u00e9\r\nCookie: city=Montr\u00c3\u00a9al\r\nX-Control: a\u009bb\r\n\r\n';

      page.write(head, 'latin1');
      await expect
        .poll(() => {
          return received.toString('latin1');
        })
        .toBe(head);
    } finally {
      page.destroy();
      front.close();
      target.close();
    }
  });
});
