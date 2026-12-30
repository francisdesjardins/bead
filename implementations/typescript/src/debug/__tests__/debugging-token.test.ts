import { expect, test } from '@playwright/test';
import { createTestClock } from '../../transport/__tests__/fixtures';
import { debuggingCredentialsOf } from '../debugging-token';

// constants

const TOKEN = 'a-token-that-only-this-test-knows';

// tests

// debugging 14.11
test('a token opens a session of a day by the clock it is given, and any other opens none', async () => {
  const { verifyAccessToken } = debuggingCredentialsOf(TOKEN, createTestClock(5_000));
  const { signal } = new AbortController();
  const opened = await verifyAccessToken?.(TOKEN, signal);

  expect(opened).toEqual({
    aud: 'bead-debugging',
    exp: 86_405,
    iss: 'bead-debugging',
    sub: 'tool',
  });

  for (const other of ['', TOKEN.slice(1), `${TOKEN}=`, TOKEN.toUpperCase()]) {
    expect(await verifyAccessToken?.(other, signal)).toBeUndefined();
  }
});
