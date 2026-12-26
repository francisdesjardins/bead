import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { bringTree, removeTree } from '../probe-tree.mjs';

const SCRIPT = fileURLToPath(new URL('../probe-tree.mjs', import.meta.url));
const roots = [];
after(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true, maxRetries: 10 });
  }
});

const git = (root, ...args) => {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim();
};

const write = (root, path, text) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};

const read = (root, path) => {
  return readFileSync(join(root, path), 'utf8');
};

const commit = (root, message) => {
  git(root, 'add', '-A');
  git(root, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message);
};

const repository = () => {
  const root = mkdtempSync(join(tmpdir(), 'bead-probe-tree-'));
  roots.push(root);
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.name', 'test');
  git(repo, 'config', 'user.email', 'test@localhost');
  git(repo, 'config', 'core.autocrlf', 'false');
  write(repo, '.gitignore', 'target/\nnode_modules\n');
  write(repo, 'kept.txt', 'one\n');
  write(repo, 'side/package.json', '{}\n');
  write(repo, 'side/node_modules/dep/index.js', 'dep\n');
  commit(repo, 'first');
  return { repo, tree: join(root, 'probe') };
};

describe('the tree a probe runs in', () => {
  test("takes the repository's files, and links its node_modules", () => {
    const { repo, tree } = repository();

    assert.equal(bringTree(repo, tree), git(repo, 'rev-parse', 'HEAD'));
    assert.equal(read(tree, 'kept.txt'), 'one\n');
    assert.equal(read(tree, 'side/node_modules/dep/index.js'), 'dep\n');
    assert.equal(git(tree, 'status', '--porcelain'), '');
  });

  test("drops a probe's files and keeps its builds, an unchanged file untouched", () => {
    const { repo, tree } = repository();
    bringTree(repo, tree);
    const written = statSync(join(tree, 'side/package.json')).mtimeMs;
    write(tree, 'kept.txt', 'probed\n');
    write(tree, 'probe.txt', 'probe\n');
    write(tree, 'target/built', 'built\n');

    bringTree(repo, tree);

    assert.equal(read(tree, 'kept.txt'), 'one\n');
    assert.equal(existsSync(join(tree, 'probe.txt')), false);
    assert.equal(read(tree, 'target/built'), 'built\n');
    assert.equal(statSync(join(tree, 'side/package.json')).mtimeMs, written);
  });

  test('follows the repository to its next commit', () => {
    const { repo, tree } = repository();
    bringTree(repo, tree);
    write(repo, 'kept.txt', 'two\n');
    commit(repo, 'second');

    assert.equal(bringTree(repo, tree), git(repo, 'rev-parse', 'HEAD'));
    assert.equal(read(tree, 'kept.txt'), 'two\n');
  });

  test('takes what the repository has not committed, and shows only the probe as changed', () => {
    const { repo, tree } = repository();
    write(repo, 'kept.txt', 'uncommitted\n');
    write(repo, 'new/file.txt', 'new\n');

    bringTree(repo, tree);
    write(tree, 'probe.txt', 'probe\n');

    assert.equal(read(tree, 'kept.txt'), 'uncommitted\n');
    assert.equal(read(tree, 'new/file.txt'), 'new\n');
    assert.equal(git(tree, 'status', '--porcelain'), '?? probe.txt');
    assert.equal(git(repo, 'log', '--format=%s'), 'first');
  });

  test('refuses a folder it did not make, and one inside the repository', () => {
    const { repo, tree } = repository();
    write(tree, 'mine.txt', 'mine\n');

    assert.throws(() => {
      bringTree(repo, tree);
    }, /is no clone of this tool/u);
    assert.throws(() => {
      removeTree(tree);
    }, /is no clone of this tool/u);
    assert.throws(() => {
      bringTree(repo, join(repo, 'probe'));
    }, /is inside the repository/u);
    assert.equal(read(tree, 'mine.txt'), 'mine\n');
  });

  test("goes whole, the repository's node_modules left in place", () => {
    const { repo, tree } = repository();
    bringTree(repo, tree);

    removeTree(tree);

    assert.equal(existsSync(tree), false);
    assert.equal(read(repo, 'side/node_modules/dep/index.js'), 'dep\n');
  });

  test('says where it stands, and exits 2 with no folder', () => {
    const { repo, tree } = repository();
    const made = spawnSync(process.execPath, [SCRIPT, tree, '--repo', repo], { encoding: 'utf8' });
    const none = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });

    assert.equal(made.status, 0, made.stderr);
    assert.match(made.stdout, /stands at [0-9a-f]{40}/u);
    assert.equal(none.status, 2);
  });
});
