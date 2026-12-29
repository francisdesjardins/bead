import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (path) => {
  return readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
};

const protoBlocksOf = (guide) => {
  return [...read(`docs/guides/${guide}.md`).matchAll(/^```proto\n(.*?)^```$/gms)].map(
    ([, block]) => {
      return block;
    }
  );
};

const STATION = read('docs/guides/contracts/station/proto/station/v1/station.proto');
const OFFICE = read('docs/guides/contracts/office/proto/office/v1/office.proto');
const HELLO = read('examples/hello/proto/hello/v1/hello.proto');

test('the getting-started guide gives the contract its code blocks are compiled with', () => {
  assert.deepEqual(protoBlocksOf('getting-started'), [STATION]);
});

test("each contract block of the cookbook is an excerpt of hello's .proto or the office's", () => {
  const blocks = protoBlocksOf('cookbook-realtime');

  assert.equal(blocks.length, 2);
  for (const block of blocks) {
    assert.ok(HELLO.includes(block) || OFFICE.includes(block), `in neither .proto:\n${block}`);
  }
});
