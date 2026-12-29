import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CLASS_SUFFIXES, RUNTIME_TYPES } from '../../builder/src/targets/names.ts';
import { listsOf } from '../surface-lists.mjs';

// A type's own line: no member, signature or return type after its name.
const TYPE = /^Bead\.(?:Transport\.\w+\.)?([A-Z]\w*)(?:<[^>]+>)?$/;

test('beadc reserves the C# public types that a service can give to a generated class', () => {
  const names = listsOf().csharp.flatMap((line) => {
    return TYPE.exec(line)?.[1] ?? [];
  });
  const generated = names.filter((name) => {
    return CLASS_SUFFIXES.some((suffix) => {
      return name.length > suffix.length && name.endsWith(suffix);
    });
  });

  assert.ok(generated.length > 0, 'the C# lists hold no such type');
  assert.deepEqual(
    generated.filter((name) => {
      return !RUNTIME_TYPES.has(name);
    }),
    []
  );
});
