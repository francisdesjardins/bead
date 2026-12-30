import { expect, test } from '@playwright/test';
import { clientAddressTextOf } from '../client-address';

test("tells a client's address in one text: its IP, or its participant's id", () => {
  expect(clientAddressTextOf({ address: '2001:db8::5', kind: 'ip' })).toBe('2001:db8::5');
  expect(clientAddressTextOf({ kind: 'broker', participantId: 'ada', transportType: 'MQTT' })).toBe(
    'ada'
  );
});
