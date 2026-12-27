import { expect, test } from '@playwright/test';
import { accessTokenOf, authenticationOf, timeLeftBytesOf, timeLeftOf } from '../authenticate';
import { LONGEST_TIMER } from '../../runtime/clock';
import { fromHexadecimal, VECTORS } from './vectors';

test('reads and writes each authentication of spec/vectors.json, and each of its answers', () => {
  for (const { bytes, name, token, written } of VECTORS.authentications) {
    const payload = fromHexadecimal(bytes);

    expect(accessTokenOf(payload), name).toBe(token ?? undefined);

    if (token !== null && written !== false) {
      expect(authenticationOf(token), name).toEqual(payload);
    }
  }

  for (const { bytes, endsIn, name, refused } of VECTORS.authenticationAnswers) {
    const payload = fromHexadecimal(bytes);

    if (refused || endsIn === undefined) {
      expect(timeLeftOf(payload), name).toBeUndefined();
    } else {
      expect(timeLeftBytesOf(endsIn, 0), name).toEqual(payload);
      expect(timeLeftOf(payload), name).toBe(Math.min(Math.max(endsIn, 0), LONGEST_TIMER));
    }
  }
});
