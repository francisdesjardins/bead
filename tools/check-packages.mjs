#!/usr/bin/env node
// ── The C# packages ───────────────────────────────────────────────────────────
// Holds each `.nupkg` of a folder to its release, by the `.nuspec` inside: its ID under its owner's
// name (decision 0008), its version, and each package of Bead's it depends on at that version alone,
// `[X.Y.Z]`, by which NuGet names a mix of two releases (decision 0018). The pin is a target of the
// pack's own, `src/Directory.Build.targets`, that an SDK may stop running: only a packed file tells.
//
// Usage: node tools/check-packages.mjs <folder> <version>
// Exit 0 when each package holds; exit 1 with what does not; exit 2 on a usage error.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { entriesOf } from './zip.mjs';

const OWN = 'FrancisDesjardins.Bead.';
// the one package that stands on no other of Bead's
const CORE = `${OWN}Core`;

/** What a `.nuspec` says of its package: its ID, its version and what it depends on. */
export const packageOf = (nuspec) => {
  return {
    id: /<id>([^<]*)<\/id>/u.exec(nuspec)?.[1],
    version: /<version>([^<]*)<\/version>/u.exec(nuspec)?.[1],
    dependencies: [...nuspec.matchAll(/<dependency\s+id="([^"]*)"\s+version="([^"]*)"/gu)].map(
      ([, id, version]) => {
        return { id, version };
      }
    ),
  };
};

/** What keeps a package from being one of the release `version`. */
export const packageProblemsOf = (nuspec, version) => {
  const { dependencies, id, version: own } = packageOf(nuspec);

  if (id === undefined || !id.startsWith(OWN)) {
    return [`${id ?? 'a package of no ID'}: an ID under ${OWN} is due`];
  }

  const siblings = dependencies.filter((dependency) => {
    return dependency.id.startsWith(OWN);
  });

  return [
    ...(own === version ? [] : [`${id}: version ${own}, where ${version} is due`]),
    ...(siblings.length > 0 || id === CORE
      ? []
      : [`${id}: depends on no package of Bead's, where ${CORE} alone does`]),
    ...siblings.flatMap((sibling) => {
      return sibling.version === `[${version}]`
        ? []
        : [`${id}: takes ${sibling.id} at ${sibling.version}, where [${version}] is due`];
    }),
  ];
};

/** Holds each package of `folder` to the release `version`, and gives their files' names. */
export const holdPackages = (folder, version) => {
  const names = readdirSync(folder).filter((name) => {
    return name.endsWith('.nupkg');
  });
  const problems = names.flatMap((name) => {
    const [nuspec, ...others] = entriesOf(readFileSync(join(folder, name))).filter((entry) => {
      return entry.name.endsWith('.nuspec');
    });

    return nuspec === undefined || others.length > 0
      ? [`${name}: one .nuspec is due`]
      : packageProblemsOf(nuspec.data.toString('utf8'), version);
  });

  if (names.length === 0) {
    throw new Error(`${folder} holds no C# package`);
  }
  if (problems.length > 0) {
    throw new Error(problems.join('\n'));
  }

  return names;
};

if (import.meta.main) {
  const [folder, version, ...others] = process.argv.slice(2);

  if (folder === undefined || version === undefined || others.length > 0) {
    console.error('usage: node tools/check-packages.mjs <folder> <version>');
    process.exit(2);
  }

  try {
    const names = holdPackages(folder, version);

    console.log(`packages: ${names.length} at ${version}, each at its siblings' exact version.`);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
