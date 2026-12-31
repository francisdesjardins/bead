import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { holdPackages, packageProblemsOf } from '../check-packages.mjs';

const nuspecOf = (name, dependencies = []) => {
  const groups = dependencies.map(([id, version]) => {
    return `<dependency id="${id}" version="${version}" exclude="Build,Analyzers" />`;
  });

  return `<package><metadata><id>${name}</id><version>0.24.0</version><dependencies><group targetFramework="net10.0">${groups.join('')}</group></dependencies></metadata></package>`;
};

// a zip of one stored file, as APPNOTE.TXT lays it out
const zipOf = (name, text) => {
  const data = Buffer.from(text);
  const local = Buffer.alloc(30);
  const entry = Buffer.alloc(46);
  const end = Buffer.alloc(22);

  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(name.length, 26);
  entry.writeUInt32LE(0x02014b50, 0);
  entry.writeUInt32LE(data.length, 20);
  entry.writeUInt16LE(name.length, 28);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(local.length + name.length + data.length, 16);

  return Buffer.concat([local, Buffer.from(name), data, entry, Buffer.from(name), end]);
};

test("a package takes its siblings at its own version alone, and what is not Bead's as it is", () => {
  const siblings = [
    ['FrancisDesjardins.Bead.Core', '[0.24.0]'],
    ['Google.Protobuf', '3.36.2'],
  ];

  assert.deepEqual(
    packageProblemsOf(nuspecOf('FrancisDesjardins.Bead.Protobuf', siblings), '0.24.0'),
    []
  );
  assert.deepEqual(packageProblemsOf(nuspecOf('FrancisDesjardins.Bead.Core'), '0.24.0'), []);
});

test('a sibling taken at a minimum version, at another release, or not at all is named', () => {
  const id = 'FrancisDesjardins.Bead.Protobuf';
  const taken = (version) => {
    return packageProblemsOf(nuspecOf(id, [['FrancisDesjardins.Bead.Core', version]]), '0.24.0');
  };

  assert.deepEqual(taken('0.24.0'), [
    `${id}: takes FrancisDesjardins.Bead.Core at 0.24.0, where [0.24.0] is due`,
  ]);
  assert.equal(taken('[0.23.0]').length, 1);
  assert.deepEqual(packageProblemsOf(nuspecOf(id, [['Google.Protobuf', '3.36.2']]), '0.24.0'), [
    `${id}: depends on no package of Bead's, where FrancisDesjardins.Bead.Core alone does`,
  ]);
});

test('a package of another version, or of an ID its owner does not qualify, is named', () => {
  assert.deepEqual(packageProblemsOf(nuspecOf('FrancisDesjardins.Bead.Core'), '0.25.0'), [
    'FrancisDesjardins.Bead.Core: version 0.24.0, where 0.25.0 is due',
  ]);
  assert.deepEqual(packageProblemsOf(nuspecOf('Bead.Core'), '0.24.0'), [
    'Bead.Core: an ID under FrancisDesjardins.Bead. is due',
  ]);
});

test('a folder is held by the .nuspec each of its packages carries', () => {
  const folder = mkdtempSync(join(tmpdir(), 'bead-packages-'));

  try {
    assert.throws(() => {
      holdPackages(folder, '0.24.0');
    }, /holds no C# package/);

    const file = join(folder, 'FrancisDesjardins.Bead.Core.0.24.0.nupkg');

    writeFileSync(file, zipOf('Bead.Core.nuspec', nuspecOf('FrancisDesjardins.Bead.Core')));
    assert.equal(holdPackages(folder, '0.24.0').length, 1);

    writeFileSync(file, zipOf('readme.txt', 'none'));
    assert.throws(() => {
      holdPackages(folder, '0.24.0');
    }, /one \.nuspec is due/);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
