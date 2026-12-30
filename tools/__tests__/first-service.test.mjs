import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { protoOf } from '../../builder/src/init/proto.ts';

test('the first service guide shows the contract written by beadc init greeter', () => {
  const guide = readFileSync(
    new URL('../../docs/guides/first-service.md', import.meta.url),
    'utf8'
  );
  const setup = guide.replaceAll('\r\n', '\n').split('\n## 2. Run it')[0];
  const shown = /^```proto\n([^]*?)^```$/m.exec(setup);

  assert.ok(shown, 'the setup shows the initial contract');
  assert.equal(shown[1], protoOf('greeter'));
});
