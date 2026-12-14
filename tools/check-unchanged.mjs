#!/usr/bin/env node
// A generator run locally is held to the tree it found, not to the index. CI runs its generators on
// a clean checkout, where `git diff --exit-code` against the index shows what they wrote; a tree
// that holds uncommitted work fails that diff before any generator runs. So `ci-scope.mjs --local`
// records the tree a folder holds before its generators, and compares it after.
//
//   node tools/check-unchanged.mjs --take <path>   record the tree <path> holds
//   node tools/check-unchanged.mjs <path>          the diff, and exit 1, when <path> moved since
//
// The tree is written through an index of its own, a copy of the clone's, so what the maintainer
// staged stays as it is. Untracked files count; the files git ignores do not. The record lives in
// the clone's git folder, one per path, under `ci-scope-unchanged/`.
//
// Exit 1 when the path moved since its record, or when it has none; 2 on an argument it does not
// know.

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, posix, resolve } from 'node:path';

const USAGE = 'usage: node tools/check-unchanged.mjs [--take] <path>';

const git = (cwd, args, env = process.env) => {
  const result = spawnSync('git', args, { cwd, env, encoding: 'utf8', maxBuffer: Infinity });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')}: ${result.stderr.trim() || `exit ${result.status}`}`);
  }
  return result.stdout.trim();
};

// the folder of the records, in the clone's git folder (a worktree's own)
const recordsOf = (cwd) => {
  return resolve(cwd, git(cwd, ['rev-parse', '--git-path', 'ci-scope-unchanged']));
};

// a record's file, named after the path from the clone's root
export const recordOf = (cwd, path) => {
  const fromRoot = posix.normalize(`${git(cwd, ['rev-parse', '--show-prefix'])}${path}`);
  const name = fromRoot.replace(/\/$/u, '').replace(/[^\w.-]/gu, '_');
  return resolve(recordsOf(cwd), name === '.' ? 'root' : name);
};

// * the tree the path holds, untracked files included, through a copy of the clone's index
export const treeOf = (cwd, path) => {
  const index = resolve(recordsOf(cwd), 'index');
  mkdirSync(dirname(index), { recursive: true });
  const own = resolve(cwd, git(cwd, ['rev-parse', '--git-path', 'index']));
  if (existsSync(own)) {
    copyFileSync(own, index);
  }
  const env = { ...process.env, GIT_INDEX_FILE: index };
  git(cwd, ['add', '-A', '--', path], env);
  return git(cwd, ['write-tree'], env);
};

export const take = (cwd, path) => {
  writeFileSync(recordOf(cwd, path), `${treeOf(cwd, path)}\n`);
};

// the diff since the record, empty when the path holds what it held
export const changesOf = (cwd, path) => {
  const record = recordOf(cwd, path);
  if (!existsSync(record)) {
    throw new Error(
      `${path} has no record: run node tools/check-unchanged.mjs --take ${path} first`
    );
  }
  const before = readFileSync(record, 'utf8').trim();
  return git(cwd, ['diff', before, treeOf(cwd, path), '--', path]);
};

if (import.meta.main) {
  const args = process.argv.slice(2);
  const taking = args[0] === '--take';
  const paths = taking ? args.slice(1) : args;
  if (paths.length !== 1 || paths[0].startsWith('-')) {
    console.error(USAGE);
    process.exit(2);
  }
  try {
    if (taking) {
      take(process.cwd(), paths[0]);
    } else {
      const changes = changesOf(process.cwd(), paths[0]);
      if (changes !== '') {
        console.log(changes);
        console.error(`check-unchanged: ${paths[0]} moved since its record`);
        process.exit(1);
      }
    }
  } catch (error) {
    console.error(`check-unchanged: ${error.message}`);
    process.exit(1);
  }
}
