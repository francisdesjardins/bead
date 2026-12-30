import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const ROOT = new URL('../../docs/decisions/', import.meta.url);
const read = (file) => {
  return readFileSync(new URL(file, ROOT), 'utf8').replaceAll('\r\n', '\n');
};

const bulletsOf = (text) => {
  return text
    .trim()
    .split(/\n- /)
    .map((bullet) => {
      return bullet.replace(/^- /, '').replace(/\s+/g, ' ');
    });
};

test('the decisions index lists the items from every Ahead section', () => {
  const index = read('README.md').split('\n## Where Bead goes\n')[1].split('\n## ')[0];
  const records = readdirSync(ROOT).filter((file) => {
    return /^\d{4}-.*\.md$/.test(file);
  });
  const indexed = new Map(
    [...index.matchAll(/^- \[(\d{4})\]\((\S+\.md)#ahead\)\n((?:^  [^\n]+\n?)+)/gm)].map(
      ([, id, file, bullets]) => {
        assert.equal(id, file.slice(0, 4), file);
        return [file, bulletsOf(bullets.replace(/^  /gm, ''))];
      }
    )
  );
  const ahead = new Map();

  for (const file of records) {
    const section = /^## Ahead\n\n(- [\s\S]*?)(?=^## |(?![\s\S]))/m.exec(read(file));
    if (section !== null) {
      ahead.set(file, bulletsOf(section[1]));
    }
  }

  assert.ok(ahead.size > 0);
  assert.deepEqual(indexed, ahead);
});
