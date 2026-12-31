import { expect, test } from '@playwright/test';
import { clientAddressTextOf, heldClientAddressOf } from '../client-address';

test("tells a client's address in one text: its IP, or its participant's id", () => {
  for (const [address, expected] of [
    ['2001:db8::5', '2001:db8::5'],
    ['2001:0DB8:0:0:4:0:0:5', '2001:db8::4:0:0:5'],
    ['::192.0.2.7', '::c000:207'],
    ['::ffff:192.0.2.7', '192.0.2.7'],
    ['0:0:0:0:0:FFFF:C000:0207', '192.0.2.7'],
  ] as const) {
    const held = heldClientAddressOf({ address, kind: 'ip' });

    expect(held).toEqual({ address: expected, kind: 'ip' });
    expect(held && clientAddressTextOf(held)).toBe(expected);
    // the one a router hands on again is the same, never read anew
    expect(heldClientAddressOf(held)).toBe(held);
  }

  for (const address of ['example.test', '127.1', '[::1]', 'fe80::1%3', '::1\n']) {
    expect(heldClientAddressOf({ address, kind: 'ip' })).toBeUndefined();
  }

  expect(clientAddressTextOf({ kind: 'broker', participantId: 'ada', transportType: 'MQTT' })).toBe(
    'ada'
  );
});
