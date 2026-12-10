import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

import { changesOf, recordOf, take } from '../check-unchanged.mjs';

const roots = [];
after(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
  }
});

const git = (cwd, ...args) => {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
};

const write = (root, files) => {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), content);
  }
};

// a clone with spec/a.json and other/b.txt committed, then work left uncommitted in spec/: one file
// changed, one added for intent only, one untracked, and one git ignores
const cloneWithWork = () => {
  const root = mkdtempSync(join(tmpdir(), 'bead-unchanged-'));
  roots.push(root);
  git(root, 'init', '-q');
  for (const [key, value] of Object.entries({
    'user.name': 'Test',
    'user.email': 'test@example.com',
    'commit.gpgsign': 'false',
    'core.autocrlf': 'false',
    'maintenance.auto': 'false',
  })) {
    git(root, 'config', key, value);
  }
  write(root, { 'spec/a.json': '1\n', 'other/b.txt': 'b\n', '.gitignore': 'spec/ignored\n' });
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'feat: one');
  write(root, {
    'spec/a.json': '2\n',
    'spec/intent.json': 'i\n',
    'spec/untracked.json': 'u\n',
    'spec/ignored': 'x\n',
    'other/intent.txt': 'o\n',
  });
  git(root, 'add', '-N', 'spec/intent.json', 'other/intent.txt');
  return root;
};

describe('check-unchanged', () => {
  test('a tree that holds uncommitted work passes when nothing moves it', () => {
    const root = cloneWithWork();
    const staged = git(root, 'diff', '--cached', '--name-status');
    take(root, 'spec');
    assert.equal(changesOf(root, 'spec'), '');
    // the clone's index stays as the maintainer left it
    assert.equal(git(root, 'diff', '--cached', '--name-status'), staged);
  });

  test('a change to a tracked, an intended or an untracked file is shown; an ignored one is not', () => {
    for (const [path, moved] of [
      ['spec/a.json', true],
      ['spec/intent.json', true],
      ['spec/untracked.json', true],
      ['spec/new.json', true],
      ['spec/ignored', false],
      ['other/b.txt', false],
    ]) {
      const root = cloneWithWork();
      take(root, 'spec');
      write(root, { [path]: 'moved\n' });
      const changes = changesOf(root, 'spec');
      assert.equal(changes !== '', moved, path);
      if (moved) {
        assert.match(changes, new RegExp(`b/${path.replace('.', '\\.')}`, 'u'), path);
      }
    }
  });

  test('a path is read from the folder the command runs in, its record named from the root', () => {
    const root = cloneWithWork();
    const spec = join(root, 'spec');
    take(spec, '.');
    assert.equal(recordOf(spec, '.'), recordOf(root, 'spec'));
    assert.match(readFileSync(recordOf(root, 'spec'), 'utf8'), /^[0-9a-f]{40,64}\n$/u);
    write(root, { 'spec/a.json': '3\n' });
    assert.match(changesOf(spec, '.'), /b\/spec\/a\.json/u);
  });

  test('a path with no record is refused, naming the command that records it', () => {
    const root = cloneWithWork();
    assert.throws(
      () => {
        changesOf(root, 'spec');
      },
      { message: /spec has no record: run node tools\/check-unchanged\.mjs --take spec first/u }
    );
  });
});
