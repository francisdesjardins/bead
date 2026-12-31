import { expect, test } from '@playwright/test';
import * as transcoding from '../../transcoding/transcoding';
import {
  GENERATED_CODE_SUPPORTS_VERSION_8,
  GENERATED_CODE_SUPPORTS_VERSION_11,
  GENERATED_CODE_SUPPORTS_VERSION_12,
  GENERATED_CODE_SUPPORTS_VERSION_13,
  GENERATED_CODE_SUPPORTS_VERSION_14,
} from '../generated-code';
import * as service from '../service';

// helpers

/** The contract constants an entry exports, by name. */
const contractsOf = (entry: Record<string, unknown>): string[] => {
  return Object.keys(entry)
    .filter((name) => {
      return name.startsWith('GENERATED_CODE_SUPPORTS_VERSION_');
    })
    .toSorted();
};

// definition

test.describe('the contract with generated code', () => {
  test('holds the constants of the contracts this runtime supports, 5, 8, 11, 12, 13, 14 and 15, and no other', () => {
    expect([
      GENERATED_CODE_SUPPORTS_VERSION_8,
      GENERATED_CODE_SUPPORTS_VERSION_11,
      GENERATED_CODE_SUPPORTS_VERSION_12,
      GENERATED_CODE_SUPPORTS_VERSION_13,
      GENERATED_CODE_SUPPORTS_VERSION_14,
    ]).toEqual([true, true, true, true, true]);
    expect(transcoding.GENERATED_CODE_SUPPORTS_VERSION_5).toBe(true);
    expect(transcoding.GENERATED_CODE_SUPPORTS_VERSION_15).toBe(true);
    // * 4, 6, 7, 9 and 10 go: code that names one needs a form this runtime no longer has
    expect(contractsOf(service)).toEqual([
      'GENERATED_CODE_SUPPORTS_VERSION_11',
      'GENERATED_CODE_SUPPORTS_VERSION_12',
      'GENERATED_CODE_SUPPORTS_VERSION_13',
      'GENERATED_CODE_SUPPORTS_VERSION_14',
      'GENERATED_CODE_SUPPORTS_VERSION_8',
    ]);
    expect(contractsOf(transcoding)).toEqual([
      'GENERATED_CODE_SUPPORTS_VERSION_15',
      'GENERATED_CODE_SUPPORTS_VERSION_5',
    ]);
  });
});
