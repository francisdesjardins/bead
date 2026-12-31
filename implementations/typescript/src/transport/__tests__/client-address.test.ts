import { expect, test } from '@playwright/test';
import { clientAddressTextOf } from '../client-address';

test("tells a client's address in one text: its IP, or its participant's id", () => {
  expect(clientAddressTextOf({ address: '2001:db8::5', kind: 'ip' })).toBe('2001:db8::5');
  // an IPv4-mapped one as given
  expect(clientAddressTextOf({ address: '::ffff:192.0.2.7', kind: 'ip' })).toBe('::ffff:192.0.2.7');
  expect(clientAddressTextOf({ kind: 'broker', participantId: 'ada', transportType: 'MQTT' })).toBe(
    'ada'
  );
});
