import { expect, test } from '@playwright/test';
import { SERVER_FAILURES } from '../../envelope/constants';
import { VECTORS } from '../../envelope/__tests__/vectors';
import { pathnameRefusalOf } from '../../net/url-path';
import { errorLineOf } from '../error-line';
import { FailureError } from '../errors';

// definition

test.describe('errorLineOf', () => {
  test("gives an error's line, a text escaped already as it is, and any other with its quotes and backslashes left", () => {
    const refused = new FailureError({
      ...SERVER_FAILURES.payloadInvalid,
      detail:
        '{"bounds":{"lte":10},"fieldPath":"from","message":"must be less than or equal to 10","ruleId":"int32.lte"}\n{"more":0}',
    });
    const pathname = pathnameRefusalOf('/a"b\0');

    expect(errorLineOf(refused)).toBe(
      'local server protocol failure 52 PAYLOAD_INVALID: from: must be less than or equal to 10 (int32.lte)'
    );
    expect(errorLineOf(new Error(pathname))).toBe(pathname);
    expect(errorLineOf(new Error('one\ntwo \u001b[31m \u202e "three" \\ four'))).toBe(
      'one\\ntwo \\u001b[31m \\u202e "three" \\ four'
    );

    for (const { escaped, name } of VECTORS.escapedDetails) {
      expect(errorLineOf(new Error(escaped)), name).toBe(escaped);
    }
  });

  test('gives a line for whatever was thrown, and never throws', () => {
    expect(errorLineOf('one\ntwo')).toBe('one\\ntwo');
    expect(errorLineOf(undefined)).toBe('undefined');

    const { proxy, revoke } = Proxy.revocable({}, {});

    revoke();

    for (const thrown of [
      Object.create(null),
      proxy,
      Object.defineProperty(new Error('x'), 'message', {
        get: () => {
          throw new Error('unreadable');
        },
      }),
      { code: 7 },
      Object.assign(new Error('x'), { message: { code: 7 } }),
    ]) {
      expect(errorLineOf(thrown)).toBe('Non-error thrown');
    }
  });
});
