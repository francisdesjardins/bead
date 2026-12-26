#!/usr/bin/env node
// A clone to probe a change in, brought to the repository's tree while its builds stay.
//
//   node tools/probe-tree.mjs <folder> [--repo <path>]
//   node tools/probe-tree.mjs <folder> --remove
//
// The first call makes the clone. A later one puts every file back as the repository has it, what
// it has not committed included, and leaves what git ignores: `target/`, `bin/`, `obj/`. A build
// after it compiles only what changed. Each `node_modules` of the repository is linked, not copied.
// It prints the commit the clone stands at. Exit 1 on a refusal; exit 2 on a usage error.

import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const MARK = 'bead.probetree';
const BUFFER = 256 * 1024 * 1024;

const git = (root, args, input) => {
  const result = spawnSync('git', args, { cwd: root, input, maxBuffer: BUFFER });
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(result.error?.message || String(result.stderr).trim() || 'git failed');
  }
  return result.stdout;
};

const linesOf = (root, args) => {
  return git(root, args)
    .toString('utf8')
    .split('\0')
    .filter((line) => {
      return line !== '';
    });
};

const holds = (outer, inner) => {
  const path = relative(outer, inner);
  return path === '' || !(path === '..' || path.startsWith(`..${sep}`) || resolve(path) === path);
};

// ! what follows resets and cleans a folder: only one this tool made is ever touched
const isProbeTree = (tree) => {
  if (!existsSync(join(tree, '.git'))) {
    return false;
  }
  const mark = spawnSync('git', ['config', '--local', '--get', MARK], { cwd: tree });
  return mark.status === 0 && String(mark.stdout).trim() === 'true';
};

const refuseForeign = (tree) => {
  if (existsSync(tree) && !isProbeTree(tree) && readdirSync(tree).length > 0) {
    throw new Error(`${tree} is no clone of this tool, and stays as it is`);
  }
};

const isLink = (path) => {
  return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;
};

const modulesOf = (tree) => {
  return linesOf(tree, ['ls-files', '-z', '--', 'package.json', '*/package.json']).map((path) => {
    return join(dirname(path), 'node_modules');
  });
};

export const bringTree = (repo, tree) => {
  if (holds(repo, tree)) {
    throw new Error(`${tree} is inside the repository`);
  }
  refuseForeign(tree);

  const commit = git(repo, ['rev-parse', 'HEAD']).toString('utf8').trim();
  if (isProbeTree(tree)) {
    git(tree, ['fetch', '-q', '--no-tags', repo, commit]);
  } else {
    mkdirSync(dirname(tree), { recursive: true });
    git(dirname(tree), ['clone', '-q', '--shared', '--no-checkout', repo, tree]);
    git(tree, ['config', MARK, 'true']);
  }
  git(tree, ['checkout', '-q', '-f', '--detach', commit]);
  git(tree, ['clean', '-q', '-f', '-d']);

  const changes = git(repo, ['diff', '--binary', '--no-ext-diff', 'HEAD']);
  const added = linesOf(repo, ['ls-files', '-z', '--others', '--exclude-standard']);
  if (changes.length > 0) {
    git(tree, ['apply', '--whitespace=nowarn', '-'], changes);
  }
  for (const path of added) {
    cpSync(join(repo, path), join(tree, path), { recursive: true });
  }
  // * committed in the clone alone, so that a probe's own diff holds nothing but the probe's
  if (changes.length > 0 || added.length > 0) {
    git(tree, ['add', '-A']);
    git(tree, [
      '-c',
      'user.name=probe',
      '-c',
      'user.email=probe@localhost',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-q',
      '--no-verify',
      '-m',
      "the repository's working tree",
    ]);
  }

  for (const path of modulesOf(tree)) {
    const source = join(repo, path);
    if (existsSync(source) && !existsSync(join(tree, path))) {
      symlinkSync(realpathSync(source), join(tree, path), 'junction');
    }
  }
  return git(tree, ['rev-parse', 'HEAD']).toString('utf8').trim();
};

export const removeTree = (tree) => {
  if (!existsSync(tree)) {
    return;
  }
  refuseForeign(tree);
  // ! the links go first: what they lead to is the repository's
  if (isProbeTree(tree)) {
    for (const path of modulesOf(tree)) {
      if (isLink(join(tree, path))) {
        unlinkSync(join(tree, path));
      }
    }
  }
  rmSync(tree, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
};

const main = () => {
  let given;
  try {
    given = parseArgs({
      allowPositionals: true,
      options: { repo: { type: 'string' }, remove: { type: 'boolean' } },
    });
    if (given.positionals.length !== 1) {
      throw new Error('one folder is needed');
    }
  } catch (error) {
    console.error(`${error.message}\nusage: probe-tree.mjs <folder> [--repo <path>] [--remove]`);
    return 2;
  }
  const tree = resolve(given.positionals[0]);
  const repo = resolve(given.values.repo ?? join(dirname(fileURLToPath(import.meta.url)), '..'));
  try {
    if (given.values.remove) {
      removeTree(tree);
      console.log(`${tree} is gone`);
    } else {
      console.log(`${tree} stands at ${bringTree(repo, tree)}`);
    }
  } catch (error) {
    console.error(error.message);
    return 1;
  }
  return 0;
};

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
