import { expect, test } from '@playwright/test';
import { isFieldValue } from '../field-value';

// definition

test.describe('isFieldValue', () => {
  test("takes a field's value as a credential: visible ASCII, spaces and tabs alone, none first or last", () => {
    for (const value of ['', 'Interop sub=ada', 'Bearer mF_9.B5f-4.1JqM', 'a\tb', '~!']) {
      expect(isFieldValue(value), value).toBe(true);
    }

    for (const value of [' Bearer x', 'x ', '\tx', 'Interop\nsub=ada', 'café', 'a\x7fb']) {
      expect(isFieldValue(value), value).toBe(false);
    }
  });
});
