import { expect, test } from '@playwright/test';
import { VECTORS } from '../../envelope/__tests__/vectors';
import { isOfferedList } from '../subprotocols';

// definition

test('the subprotocol lists', () => {
  for (const { name, protocols, taken } of VECTORS.subprotocolLists) {
    expect(isOfferedList(protocols), name).toBe(taken);
  }

  expect(isOfferedList(undefined)).toBe(true);
  expect(isOfferedList(null)).toBe(false);
  expect(isOfferedList('echo')).toBe(false);
  expect(isOfferedList([null])).toBe(false);
  expect(isOfferedList(Array.from({ length: 1 }))).toBe(false);
});
