import { expect, test } from '@playwright/test';
import { VECTORS } from '../../envelope/__tests__/vectors';
import { brokerTargetOf, pathnameOf, pathnameRefusalOf } from '../url-path';

// definition

// spec 15.40
test('the pathnames', () => {
  for (const { name, path, pathname } of VECTORS.pathnames) {
    expect(pathnameOf(pathname), name).toBe(path);
  }
});

test('the pathname refusals', () => {
  for (const { name, pathname } of VECTORS.pathnameRefusals) {
    expect(pathnameOf(pathname), name).toBeUndefined();
  }

  expect(pathnameRefusalOf('bead\u0000path')).toBe(
    'the pathname "bead\\u0000path" writes a path that holds %00, which no Bead server takes'
  );
});

// spec 15.26
test('the broker targets', () => {
  for (const { name, target, url } of VECTORS.brokerTargets) {
    expect(brokerTargetOf(url), name).toBe(target);
    expect(brokerTargetOf(`ws://broker.test${target}`), name).toBe(target);
  }
});

test("writes a lone surrogate in a pathname as U+FFFD's octets", () => {
  expect(pathnameOf('bead\uD800')).toBe('/bead%EF%BF%BD');
  expect(brokerTargetOf('ws://broker.test/\uD800?\uDC00')).toBe('/%EF%BF%BD?%EF%BF%BD');
});
