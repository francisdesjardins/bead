#!/usr/bin/env node
// Every Cargo lock git lists, each crate on the newest version of a dependency the lock already
// holds, where its requirement takes it. A lock holds two versions of a dependency where one crate
// requires the older alone: ring 0.17 requires windows-sys 0.52, on Windows on ARM, and stays in
// the lock as an optional dependency of rustls that no feature turns on. Cargo writes such a lock
// anew with errno, rustix, tempfile, winapi-util and the platform verifier on windows-sys 0.61,
// but an update of any crate (`cargo update -p`, Dependabot's) moves them back onto 0.52, which
// their range `>=0.52, <0.62` takes too, and cargo-deny refuses the duplicate.
//
//   node tools/cargo-lock-align.mjs            moves them, and writes each lock it changed
//   node tools/cargo-lock-align.mjs --check    lists the moves and changes nothing; fails on one
//
// A move is tried alone: the crate's dependency named at the newest version, a version left with
// no dependent dropped, and the lock kept only if `cargo metadata --locked` takes it, which it does
// where the crate's requirement holds the newest version and refuses otherwise. The CI's Rust job
// runs the check before cargo-deny, so a duplicate a move removes fails with the command.

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('..', import.meta.url));

// ------------------------------------------------------------------------------------------------
// the lock, read and written
// ------------------------------------------------------------------------------------------------

const SEPARATOR = '\n[[package]]\n';

// a version's numbers, compared one by one; a pre-release's label is not read
const compareVersions = (left, right) => {
  const a = left.split(/[.+-]/).map(Number);
  const b = right.split(/[.+-]/).map(Number);
  for (let index = 0; index < 3; index += 1) {
    if ((a[index] ?? 0) !== (b[index] ?? 0)) {
      return (a[index] ?? 0) - (b[index] ?? 0);
    }
  }

  return 0;
};

/** The lock's packages, each by its name, its version and the dependencies it lists as written. */
export const packagesOf = (text) => {
  return text
    .split(SEPARATOR)
    .slice(1)
    .map((block) => {
      const list = /^dependencies = \[\n([\s\S]*?)\n\]/m.exec(block)?.[1] ?? '';

      return {
        name: /^name = "([^"]+)"/m.exec(block)?.[1],
        version: /^version = "([^"]+)"/m.exec(block)?.[1],
        dependencies: [...list.matchAll(/^ "([^"]+)",$/gm)].map((match) => {
          return match[1];
        }),
      };
    });
};

/**
 * The moves a lock offers: each crate whose dependency names a version older than the newest the
 * lock holds of it, by the crate's name and version, the dependency's, and both versions.
 */
export const movesOf = (text) => {
  const packages = packagesOf(text);
  const versions = new Map();
  for (const { name, version } of packages) {
    versions.set(name, [...(versions.get(name) ?? []), version]);
  }

  const moves = [];
  for (const { name, version, dependencies } of packages) {
    for (const dependency of dependencies) {
      const [crate, from, source] = dependency.split(' ');
      const held = versions.get(crate) ?? [];
      if (from === undefined || source !== undefined || held.length < 2) {
        continue;
      }

      const newest = held.toSorted(compareVersions).at(-1);
      if (compareVersions(from, newest) < 0) {
        moves.push({ name, version, crate, from, to: newest });
      }
    }
  }

  return moves;
};

/**
 * The lock with one move made: the crate's dependency named at the newest version; the older one
 * dropped once nothing depends on it, and the dependency then named without a version where the
 * lock holds one alone, as cargo writes it.
 */
export const withMove = (text, move) => {
  const [header, ...blocks] = text.split(SEPARATOR);
  const isMover = (block) => {
    return (
      new RegExp(`^name = "${move.name}"$`, 'm').test(block) &&
      new RegExp(`^version = "${move.version}"$`, 'm').test(block)
    );
  };
  const isFrom = (block) => {
    return (
      new RegExp(`^name = "${move.crate}"$`, 'm').test(block) &&
      new RegExp(`^version = "${move.from}"$`, 'm').test(block)
    );
  };
  const older = ` "${move.crate} ${move.from}",`;
  const newer = ` "${move.crate} ${move.to}",`;

  let moved = blocks.map((block) => {
    return isMover(block) ? block.replace(older, newer) : block;
  });
  const isOlderHeld = moved.some((block) => {
    return block.split('\n').includes(older);
  });
  if (!isOlderHeld) {
    moved = moved.filter((block) => {
      return !isFrom(block);
    });
    const versions = moved.filter((block) => {
      return new RegExp(`^name = "${move.crate}"$`, 'm').test(block);
    });
    if (versions.length === 1) {
      moved = moved.map((block) => {
        return block.replaceAll(newer, ` "${move.crate}",`);
      });
    }
  }

  return [header, ...moved].join(SEPARATOR);
};

// ------------------------------------------------------------------------------------------------
// the alignment
// ------------------------------------------------------------------------------------------------

/** Whether cargo takes the lock beside the manifest as it stands, nothing changed in it. */
export const isTakenByCargo = (manifest) => {
  const result = spawnSync(
    'cargo',
    ['metadata', '--locked', '--format-version', '1', '--manifest-path', manifest],
    { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' }
  );

  return result.status === 0;
};

/**
 * The moves cargo takes in a lock, each tried alone over those taken before it, and the lock with
 * them made; the lock on disk is left as it was. `isTaken` judges the lock as written to its path.
 */
export const alignedOf = (lock, options) => {
  const { isTaken } = options;
  const original = readFileSync(lock, 'utf8');
  const taken = [];
  let text = original;
  try {
    for (const move of movesOf(original)) {
      const next = withMove(text, move);
      writeFileSync(lock, next);
      if (isTaken(lock)) {
        taken.push(move);
        text = next;
      }
    }
  } finally {
    writeFileSync(lock, original);
  }

  return { moves: taken, text };
};

/** Every Cargo lock git lists, by its path from the root. */
export const locksOf = (root = ROOT) => {
  const listed = spawnSync('git', ['ls-files', '--', '*Cargo.lock'], {
    cwd: root,
    encoding: 'utf8',
  });

  return listed.stdout.split('\n').filter((path) => {
    return path !== '';
  });
};

// ------------------------------------------------------------------------------------------------
// the command
// ------------------------------------------------------------------------------------------------

if (import.meta.main) {
  const isCheck = process.argv.includes('--check');
  let found = 0;
  for (const path of locksOf()) {
    const lock = join(ROOT, path);
    const { moves, text } = alignedOf(lock, {
      isTaken: () => {
        return isTakenByCargo(join(dirname(lock), 'Cargo.toml'));
      },
    });
    for (const { name, version, crate, from, to } of moves) {
      console.log(`${path}: ${name} ${version} takes ${crate} ${from} where ${to} serves it`);
    }

    found += moves.length;
    if (!isCheck && moves.length > 0) {
      writeFileSync(lock, text);
    }
  }

  if (isCheck && found > 0) {
    console.error(
      'cargo-lock-align: a lock holds a dependency twice where one version serves; run `node tools/cargo-lock-align.mjs` and commit the locks it writes'
    );
    process.exitCode = 1;
  } else if (!isCheck) {
    console.log(`cargo-lock-align: ${found} move(s) made`);
  }
}
