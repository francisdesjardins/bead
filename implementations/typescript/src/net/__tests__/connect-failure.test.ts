// ── A connect's failure ───────────────────────────────────────────────────────

// dependencies

import { expect, test } from '@playwright/test';
import { connectWordsOf } from '../connect-failure';

// tests

test.describe('connectWordsOf', () => {
  test('ends what a connect says on its innermost cause, said once', () => {
    const refused = new Error('connect ECONNREFUSED 127.0.0.1:59987');
    const unknown = new Error('getaddrinfo ENOTFOUND nowhere.invalid');
    const untrusted = new Error('unable to verify the first certificate');
    const nested = new TypeError('fetch failed', { cause: new Error('', { cause: untrusted }) });
    const both = new AggregateError([refused, new Error('connect ECONNREFUSED ::1:59987')]);
    const closed: Error = new Error('closed on itself');

    closed.cause = new Error('its cause', { cause: closed });

    expect([
      // * `ws` gives the error itself, and Node's fetch holds it as its own's cause
      connectWordsOf('1006', refused),
      connectWordsOf('fetch failed', new TypeError('fetch failed', { cause: unknown })),
      connectWordsOf('fetch failed', nested),
      // a host of several addresses: its first one's
      connectWordsOf('1006', both),
      // * said already
      connectWordsOf('fetch failed: connect ECONNREFUSED 127.0.0.1:59987', refused),
      // none given, as a page gives none, or one with no words
      connectWordsOf('Failed to fetch', new TypeError('Failed to fetch')),
      connectWordsOf('1006', undefined),
      connectWordsOf('1006', new TypeError('')),
      connectWordsOf('1006', closed),
    ]).toEqual([
      '1006: connect ECONNREFUSED 127.0.0.1:59987',
      'fetch failed: getaddrinfo ENOTFOUND nowhere.invalid',
      'fetch failed: unable to verify the first certificate',
      '1006: connect ECONNREFUSED 127.0.0.1:59987',
      'fetch failed: connect ECONNREFUSED 127.0.0.1:59987',
      'Failed to fetch',
      '1006',
      '1006',
      '1006: closed on itself',
    ]);
  });

  test('names no user nor password of a URL in what a connect says', () => {
    const refused = 'request to http://robot:planted@127.0.0.1:3128/ failed';

    expect([
      connectWordsOf('fetch failed', new TypeError('fetch failed', { cause: new Error(refused) })),
      // * a fetch whose own words name it, said once still
      connectWordsOf(refused, new TypeError(refused)),
      // * a raw @ in the password, a second URL
      connectWordsOf('1006', new Error('http://robot:p@ss@127.0.0.1:1/ and wss://robot@[::1]:2/')),
      // an @ that is no URL's user information
      connectWordsOf('1006', new Error('connect to http://proxy refused by admin@example.org')),
      connectWordsOf('1006', new Error('http://127.0.0.1:1/a@b?c@d')),
    ]).toEqual([
      'fetch failed: request to http://127.0.0.1:3128/ failed',
      'request to http://127.0.0.1:3128/ failed',
      '1006: http://127.0.0.1:1/ and wss://[::1]:2/',
      '1006: connect to http://proxy refused by admin@example.org',
      '1006: http://127.0.0.1:1/a@b?c@d',
    ]);
  });
});
