import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { MODES, checkVersions, documentOf, gatherReleases } from '../check-versions.mjs';
import {
  breakingWaivers,
  gatesOwedAt,
  localDay,
  prepare,
  resolveMove,
  tag,
  versionOf,
  withApiShipped,
  withCargoLockMembers,
  withCargoVersion,
  withChangelogRelease,
  withGeneratedHeader,
  withLockRanges,
  withPackageVersion,
  withPropsVersion,
  withRepeatedVersion,
  withStatedVersion,
  withoutWaivers,
} from '../release.mjs';

const SCRIPT = fileURLToPath(new URL('../release.mjs', import.meta.url));
const REPOSITORY = 'https://github.com/o/r';

const json = (value) => {
  return `${JSON.stringify(value, null, 2)}\n`;
};

const changelog = (unreleased) => {
  return [
    '# Changelog\n\n## [Unreleased]\n\n',
    unreleased.length > 0
      ? `### Added\n\n${unreleased.map((entry) => `- ${entry}\n`).join('')}\n`
      : '',
    '## [0.1.0] - 2026-10-02\n\n### Added\n\n- The first.\n\n',
    `[Unreleased]: ${REPOSITORY}/compare/v0.1.0...develop\n`,
    `[0.1.0]: ${REPOSITORY}/releases/tag/v0.1.0\n`,
  ].join('');
};

// CI's breaking step with two waivers, one on a line a backslash continues, beside a comment and
// another command's --except, which waive nothing of breaking's
const CI_STEP = [
  '      # beadc breaking, against the last release: --except NOT_A_WAIVER',
  '      - run: |',
  '          node builder/src/cli.ts check --except SPEC_VERSION_NEWER spec/interop-blueprint.json',
  '          git archive --format=tar "$tag" | node builder/src/cli.ts breaking --against - \\',
  "            --except 'PROCEDURE_SAME_NAME@service:1/procedure:3' --error-format github",
  '          git archive --format=tar "$tag" | ./beadc.sh breaking --against - --except=buf:FIELD_SAME_TYPE@hello/v1',
  '',
].join('\n');

// 0006's gates owed, one of them owed until 0.2.0
const GATES_OWED = [
  '## Consequences',
  '',
  "**Gates owed**, the one list a gate's landing edits, moving its rule to the table above:",
  '',
  "- a check of the C# side's parameters",
  '  ([0007](0007-csharp.md));',
  "- `beadc breaking`, which holds a blueprint to the last release's",
  '  ([0017](0017-ids.md)): its step stands in the `builder` job, owed until 0.2.0, the first',
  '  release that carries a blueprint;',
  '- a gate owed until 10.2.0.',
  '',
  '**The hooks copy two gates.** Nothing owed until 0.2.0 here.',
  '',
].join('\n');

// ── Texts ─────────────────────────────────────────────────────────────────────

describe('texts', () => {
  test("the package's own version moves, and a nested one as well is refused", () => {
    const plain =
      '{\n  "name": "x",\n  "version": "0.1.0",\n  "devDependencies": {\n    "y": "0.1.0"\n  }\n}\n';
    assert.equal(
      withPackageVersion(plain, '0.2.0'),
      plain.replace('"version": "0.1.0"', '"version": "0.2.0"')
    );
    const nested = '{\n  "version": "0.1.0",\n  "y": {\n  "version": "0.1.0" }\n}\n';
    assert.throws(() => withPackageVersion(nested, '0.2.0'), /2 matches/);
  });

  test("the props, a document's line and interop-service.json's key each move alone", () => {
    assert.equal(
      withPropsVersion('<LangVersion>latest</LangVersion><Version>0.1.0</Version>', '0.2.0'),
      '<LangVersion>latest</LangVersion><Version>0.2.0</Version>'
    );
    assert.equal(
      withStatedVersion('x\n**Version: 0.1.0**, of layout\nsee **Version: 0.1.0**\n', '0.2.0'),
      'x\n**Version: 0.2.0**, of layout\nsee **Version: 0.1.0**\n'
    );
    assert.equal(
      withRepeatedVersion('{ "specVersion": "0.1.0", "id": "0.1.0" }', {
        key: 'specVersion',
        version: '0.2.0',
      }),
      '{ "specVersion": "0.2.0", "id": "0.1.0" }'
    );
    assert.throws(() => withStatedVersion('no line\n', '0.2.0'), /0 matches/);
  });

  test("the lock files' project ranges move, all of them: 13 in 6 files", () => {
    const lock = (count) => {
      const ranges = Array.from({ length: count }, (_, index) => {
        return `    "FrancisDesjardins.Bead.P${index}": "[0.1.0, )"`;
      });
      return `{\n${ranges.join(',\n')},\n    "Other": "[0.1.0, )"\n}\n`;
    };
    // the side's five that take its projects, then the example's
    const moved = [3, 1, 3, 3, 2, 1].map((count) => withLockRanges(lock(count), '0.2.0'));
    assert.equal(
      moved.reduce((sum, { count }) => sum + count, 0),
      13
    );
    assert.equal(
      moved[0].text,
      lock(3)
        .replaceAll('"[0.1.0, )"', '"[0.2.0, )"')
        .replace('"Other": "[0.2.0, )"', '"Other": "[0.1.0, )"')
    );
  });

  test("a C# project's Unshipped moves into its Shipped: added, removed, and Shipped in ordinal order", () => {
    const moved = withApiShipped({
      shipped: '#nullable enable\nBead.A\nBead.C\nBead.Gone() -> void\n',
      unshipped: '#nullable enable\nBead.b\n*REMOVED*Bead.Gone() -> void\nBead.B\n\n',
    });
    assert.deepEqual(moved, {
      shipped: '#nullable enable\nBead.A\nBead.B\nBead.C\nBead.b\n',
      unshipped: '#nullable enable\n',
      count: 3,
    });
    // run again, nothing moves
    assert.deepEqual(withApiShipped(moved), { ...moved, count: 0 });
    // a symbol taken away and given again in one release ships once
    assert.equal(
      withApiShipped({
        shipped: '#nullable enable\nBead.A\n',
        unshipped: '#nullable enable\n*REMOVED*Bead.A\nBead.A\n',
      }).shipped,
      '#nullable enable\nBead.A\n'
    );
  });

  test('a symbol removed that never shipped, one shipped twice, or a header on one file alone is refused', () => {
    const shipped = '#nullable enable\nBead.A\n';
    assert.throws(
      () => withApiShipped({ shipped, unshipped: '#nullable enable\n*REMOVED*Bead.B\n' }),
      /\*REMOVED\*Bead\.B: PublicAPI\.Shipped\.txt holds no such symbol/
    );
    assert.throws(
      () => withApiShipped({ shipped, unshipped: '#nullable enable\nBead.A\n' }),
      /Bead\.A: PublicAPI\.Shipped\.txt holds it already/
    );
    assert.throws(
      () => withApiShipped({ shipped: `${shipped}Bead.A\n`, unshipped: '#nullable enable\n' }),
      /PublicAPI\.Shipped\.txt lists a symbol twice/
    );
    assert.throws(
      () => withApiShipped({ shipped, unshipped: 'Bead.B\n' }),
      /#nullable enable heads one of PublicAPI\.Shipped\.txt and PublicAPI\.Unshipped\.txt alone/
    );
  });

  test("moves the Rust workspace's version and its lock's members with the product's", () => {
    const manifest = [
      '[workspace]',
      'resolver = "3"',
      '',
      '[workspace.package]',
      'version = "0.1.0"',
      'edition = "2024"',
      '',
      '[workspace.dependencies.tokio]',
      'version = "1.54.1"',
      '',
    ].join('\n');
    assert.equal(
      withCargoVersion(manifest, '0.2.0'),
      manifest.replace('version = "0.1.0"', 'version = "0.2.0"')
    );
    assert.throws(() => withCargoVersion('[workspace]\n', '0.2.0'), /no \[workspace\.package\]/);
    const lock = [
      'version = 4',
      '',
      '[[package]]',
      'name = "bytes"',
      'version = "0.1.0"',
      'source = "registry+https://github.com/rust-lang/crates.io-index"',
      '',
      '[[package]]',
      'name = "francisdesjardins-bead"',
      'version = "0.1.0"',
      'dependencies = [',
      ' "bytes",',
      ']',
      '',
      '[[package]]',
      'name = "francisdesjardins-bead-interop"',
      'version = "0.1.0"',
      '',
    ].join('\n');
    const moved = withCargoLockMembers(lock, '0.2.0');
    assert.equal(moved.count, 2);
    assert.equal(
      moved.text,
      lock
        .replace(
          'name = "francisdesjardins-bead"\nversion = "0.1.0"',
          'name = "francisdesjardins-bead"\nversion = "0.2.0"'
        )
        .replace(
          'name = "francisdesjardins-bead-interop"\nversion = "0.1.0"',
          'name = "francisdesjardins-bead-interop"\nversion = "0.2.0"'
        )
    );
  });

  test("beadc's header moves its two versions alone, and a first line of another's is no header", () => {
    const header = (beadc, spec) => {
      return `// @generated by beadc ${beadc} from spec/interop-blueprint.json: bead-blueprint/1, spec ${spec}.\n`;
    };
    const body = '// Do not edit: regenerate with beadc.\n\nexport const v = "0.1.0";\n';
    assert.equal(
      withGeneratedHeader(`${header('0.1.0', '0.1.0')}${body}`, { beadc: '0.2.0', spec: '0.2.0' }),
      `${header('0.2.0', '0.2.0')}${body}`
    );
    assert.equal(
      withGeneratedHeader(header('0.1.0', '0.1.0').trimEnd(), { beadc: '0.2.0' }),
      header('0.2.0', '0.1.0').trimEnd()
    );
    for (const text of [
      `${body}${header('0.1.0', '0.1.0')}`,
      '// @generated by protoc-gen-es v2.16.0 with parameter "target=ts"\n',
      '// @generated by beadc 0.1.0 from x.json: bead-manifest/1, spec 0.1.0.\n',
    ]) {
      assert.equal(withGeneratedHeader(text, { beadc: '0.2.0', spec: '0.2.0' }), null);
    }
  });

  test('[Unreleased] is dated under a new empty one, its links moved and [0.1.0] kept', () => {
    const { text, first } = withChangelogRelease(changelog(['A rule.']), {
      version: '0.2.0',
      last: '0.1.0',
      date: '2026-10-07',
      branch: 'release/0.2.0',
    });
    assert.equal(first, true);
    assert.equal(
      text,
      [
        '# Changelog\n\n## [Unreleased]\n\n## [0.2.0] - 2026-10-07\n\n### Added\n\n- A rule.\n\n',
        '## [0.1.0] - 2026-10-02\n\n### Added\n\n- The first.\n\n',
        `[Unreleased]: ${REPOSITORY}/compare/v0.2.0...develop\n`,
        `[0.2.0]: ${REPOSITORY}/compare/v0.1.0...v0.2.0\n`,
        `[0.1.0]: ${REPOSITORY}/releases/tag/v0.1.0\n`,
      ].join('')
    );
    // run again, its own section is re-dated and nothing else moves
    const again = withChangelogRelease(text, {
      version: '0.2.0',
      last: '0.1.0',
      date: '2026-10-09',
      branch: 'release/0.2.0',
    });
    assert.deepEqual(again, { text: text.replace('2026-10-07', '2026-10-09'), first: false });
    assert.throws(() => {
      withChangelogRelease(text, {
        version: '0.1.0',
        last: null,
        date: '2026-10-07',
        branch: 'hotfix/0.1.0',
      });
    }, /\[0\.1\.0\] stands elsewhere than right below \[Unreleased\]/);
  });

  test("the breaking step's waivers, and 0006's gates owed that name a version", () => {
    assert.deepEqual(breakingWaivers(CI_STEP), [
      'PROCEDURE_SAME_NAME@service:1/procedure:3',
      'buf:FIELD_SAME_TYPE@hello/v1',
    ]);
    assert.deepEqual(breakingWaivers('run: node builder/src/cli.ts breaking --against -\n'), []);
    assert.deepEqual(gatesOwedAt(GATES_OWED, '0.2.0'), [
      "`beadc breaking`, which holds a blueprint to the last release's",
    ]);
    assert.deepEqual(gatesOwedAt(GATES_OWED, '10.2.0'), ['a gate owed until 10.2.0']);
    assert.deepEqual(gatesOwedAt(GATES_OWED, '0.3.0'), []);
    assert.deepEqual(gatesOwedAt('# 0006\n', '0.2.0'), []);
  });

  test("a waiver taken out of the breaking step, as written, and nothing of another line's", () => {
    const without = withoutWaivers(CI_STEP, breakingWaivers(CI_STEP));
    assert.deepEqual(breakingWaivers(without), []);
    assert.equal(
      without,
      CI_STEP.replace(
        " \\\n            --except 'PROCEDURE_SAME_NAME@service:1/procedure:3'",
        ' \\\n'
      ).replace(' --except=buf:FIELD_SAME_TYPE@hello/v1', '')
    );
    assert.match(without, /--except NOT_A_WAIVER/);
    assert.match(without, /check --except SPEC_VERSION_NEWER/);
    assert.equal(withoutWaivers(CI_STEP, ['buf:FIELD_SAME_TYPE@hello']), CI_STEP);
  });

  test('a waiver alone on its line goes with its line, and the command ends where its arguments do', () => {
    const step = [
      '          git archive --format=tar "$tag" | node ../../builder/src/cli.ts breaking --against - --fail-on-warning \\',
      '            --except PROCEDURE_RULES_TIGHTENED@service:1/procedure:2 \\',
      '            --except buf:ENUM_VALUE_NO_DELETE@hello/v1/hello.proto',
      '',
      '  # the next job',
    ].join('\n');
    assert.equal(
      withoutWaivers(step, breakingWaivers(step)),
      [
        '          git archive --format=tar "$tag" | node ../../builder/src/cli.ts breaking --against - --fail-on-warning',
        '',
        '  # the next job',
      ].join('\n')
    );
  });
});

// ── Moves ─────────────────────────────────────────────────────────────────────

describe('moves', () => {
  const SPEC = { id: 'spec', path: 'spec/spec.md' };
  const facts = (options = {}) => {
    return {
      last: { name: 'v0.4.0', version: '0.1.3' },
      changed: ['spec/spec.md'],
      added: [],
      ...options,
    };
  };

  test('a level from the last release, same, or a version whole', () => {
    const label = 'spec/spec.md';
    assert.equal(resolveMove('patch', { last: '0.1.3', label }), '0.1.4');
    assert.equal(resolveMove('minor', { last: '0.1.3', label }), '0.2.0');
    assert.equal(resolveMove('major', { last: '0.1.3', label }), '1.0.0');
    assert.equal(resolveMove('same', { last: '0.1.3', label }), '0.1.3');
    assert.equal(resolveMove('0.4.0', { last: '0.1.3', label }), '0.4.0');
  });

  test('a level for a document never released is refused, and so is a word that is no move', () => {
    assert.throws(() => {
      versionOf(SPEC, { stated: '0.1.0', move: 'minor', facts: facts({ last: null }) });
    }, /never released, so minor has nothing to move from: give x\.y\.z/);
    assert.equal(
      versionOf(SPEC, { stated: '0.1.0', move: undefined, facts: facts({ last: null }) }),
      '0.1.0'
    );
    assert.throws(
      () => resolveMove('sideways', { last: '0.1.3', label: 's' }),
      /sideways is no move/
    );
  });

  test('a changed document with no move is refused, and a patch under the floor too', () => {
    assert.throws(() => {
      versionOf(SPEC, { stated: '0.1.3', move: undefined, facts: facts() });
    }, /changed since v0\.4\.0 \(spec\/spec\.md\): give --spec minor when an implementation must change/);
    const added = facts({ added: [{ path: 'spec/vectors.json', what: 'key "jwt"' }] });
    assert.throws(() => {
      versionOf(SPEC, { stated: '0.1.3', move: 'patch', facts: added });
    }, /0\.1\.4, a patch, where spec\/vectors\.json's key "jwt" was added since v0\.4\.0: --spec minor at least/);
    assert.equal(versionOf(SPEC, { stated: '0.1.3', move: 'minor', facts: added }), '0.2.0');
  });

  test('a successor already stated is kept with no flag; an unchanged document keeps its version', () => {
    assert.equal(versionOf(SPEC, { stated: '0.2.0', move: undefined, facts: facts() }), '0.2.0');
    const unchanged = facts({ changed: [] });
    assert.equal(versionOf(SPEC, { stated: '0.1.3', move: undefined, facts: unchanged }), '0.1.3');
    assert.throws(() => {
      versionOf(SPEC, { stated: '0.1.3', move: 'patch', facts: unchanged });
    }, /none of its files changed since v0\.4\.0, so it keeps 0\.1\.3, and --spec patch is refused/);
  });
});

// ── Fixture ───────────────────────────────────────────────────────────────────

const roots = [];
after(() => {
  for (const root of roots) {
    // Windows holds a folder a process just let go a moment longer: its removal is retried
    rmSync(root, { recursive: true, force: true, maxRetries: 10 });
  }
});

const PROPS =
  '<Project>\n  <PropertyGroup>\n    <Version>0.1.0</Version>\n  </PropertyGroup>\n</Project>\n';

// a lock file whose two projects take a third
const LOCK = json({
  version: 2,
  dependencies: {
    'net10.0': {
      'francisdesjardins.bead.core': { type: 'Project' },
      'bead.http': {
        type: 'Project',
        dependencies: { 'FrancisDesjardins.Bead.Core': '[0.1.0, )' },
      },
      'bead.sockets': {
        type: 'Project',
        dependencies: { 'FrancisDesjardins.Bead.Core': '[0.1.0, )' },
      },
    },
  },
});

// an example's lock file, as NuGet writes it beside its project: one project of the side's that
// takes another
const EXAMPLE_LOCK = json({
  version: 1,
  dependencies: {
    'net10.0': {
      'francisdesjardins.bead.core': { type: 'Project' },
      'bead.transport.websockets': {
        type: 'Project',
        dependencies: { 'FrancisDesjardins.Bead.Core': '[0.1.0, )' },
      },
    },
  },
});

const TREE = {
  'implementations/typescript/package.json': json({ name: 'x', version: '0.1.0', private: true }),
  'builder/package.json': json({ name: 'beadc', version: '0.1.0', private: true }),
  'implementations/dotnet/Directory.Build.props': PROPS,
  'implementations/dotnet/src/Http/packages.lock.json': LOCK,
  'implementations/dotnet/src/Core/packages.lock.json': json({ version: 2, dependencies: {} }),
  'examples/hello/dotnet/packages.lock.json': EXAMPLE_LOCK,
  'spec/spec.md': '# Spec\n\n**Version: 0.1.0**, of layout 0xA1.\n',
  'spec/vectors.json': json({ specVersion: '0.1.0', headers: [] }),
  'spec/interop-service.json': json({ specVersion: '0.1.0', id: 'interop' }),
  'spec/interop-blueprint.json':
    '{\n  "format": "bead-blueprint/1",\n  "requires": [],\n  "specVersion": "0.1.0"\n}\n',
  'spec/debugging.md': '# Companion\n\n**Version: 0.1.0**.\n',
  'spec/metrics.json': json({ debuggingVersion: '0.1.0', expositions: [] }),
  'spec/generators/make_vectors.py': '',
  'spec/generators/make_metrics.py': '',
  'spec/generators/spec_version.py': '',
  'CHANGELOG.md': changelog([]),
  '.gitignore': 'node_modules/\n',
};

const git = (root, ...args) => {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim();
};

const write = (root, tree) => {
  for (const [path, text] of Object.entries(tree)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
};

const read = (root, path) => {
  return readFileSync(join(root, path), 'utf8');
};

// v0.1.0 released and its documents tagged; on develop, a rule the spec gains; then the branch
// release/0.2.0, checked out
let template;
const releasing = () => {
  if (template === undefined) {
    template = mkdtempSync(join(tmpdir(), 'bead-release-'));
    roots.push(template);
    git(template, 'init', '-q', '-b', 'main');
    for (const [key, value] of Object.entries({
      'user.name': 'Test',
      'user.email': 'test@example.com',
      'commit.gpgsign': 'false',
      'tag.gpgsign': 'false',
      'core.autocrlf': 'false',
      // ! no maintenance after a commit: git detaches it, and it keeps .git/objects/maintenance.lock
      // after the commit returns, so a copy of the template finds the lock listed, then gone
      'maintenance.auto': 'false',
    })) {
      git(template, 'config', key, value);
    }
    write(template, TREE);
    git(template, 'add', '-A');
    git(template, 'commit', '-qm', 'feat: one');
    for (const name of ['v0.1.0', 'spec-v0.1.0', 'debugging-v0.1.0']) {
      git(template, 'tag', '-a', name, '-m', name);
    }
    git(template, 'checkout', '-q', '-b', 'develop');
    write(template, {
      'spec/spec.md': `${TREE['spec/spec.md']}A rule.\n`,
      'CHANGELOG.md': changelog(['A rule.']),
    });
    git(template, 'commit', '-qam', 'feat: two');
    git(template, 'checkout', '-q', '-b', 'release/0.2.0');
  }
  const root = mkdtempSync(join(tmpdir(), 'bead-release-'));
  roots.push(root);
  cpSync(template, root, { recursive: true });
  return root;
};

// the commands prepare runs, recorded; each generator writes its file's version from its
// document's line, as spec/generators' do; a command whose line holds one of `absent` fails
const standIn = (root, { absent = [] } = {}) => {
  const ran = [];
  const run = (command, args) => {
    const line = [command === process.execPath ? 'node' : command, ...args].join(' ');
    ran.push(line);
    if (absent.some((what) => line.includes(what))) {
      throw new Error(`${line}: exit 1`);
    }
    const generator = /^spec\/generators\/make_(\w+)\.py$/.exec(args[0] ?? '');
    if (generator !== null) {
      const path = `spec/${generator[1]}.json`;
      const file = JSON.parse(read(root, path));
      for (const [key, document] of [
        ['specVersion', 'spec/spec.md'],
        ['debuggingVersion', 'spec/debugging.md'],
      ]) {
        if (key in file) {
          file[key] = /^\*\*Version: (\S+)\*\*/m.exec(read(root, document))[1];
        }
      }
      writeFileSync(join(root, path), json(file));
    }
  };
  return { ran, run };
};

// prepare, with a stand-in for its commands and its lines recorded, and a judge of the last
// release's schemas that refuses nothing, unless the case gives its own: none spawns a real py
const prepared = (root, options = {}) => {
  const { ran, run } = standIn(root, options);
  const logged = [];
  const plan = prepare(root, {
    date: '2026-10-07',
    python: 'py',
    refusedBy: () => {
      return [];
    },
    run,
    log: (line) => {
      logged.push(line);
    },
    ...options,
  });
  return { plan, ran, logged };
};

// git flow's finish, as AVH does it: the branch into main, its tag, the tag back into develop
const finish = (root) => {
  git(root, 'checkout', '-q', 'main');
  git(root, 'merge', '-q', '--no-ff', '-m', "Merge branch 'release/0.2.0'", 'release/0.2.0');
  git(root, 'tag', '-a', 'v0.2.0', '-m', 'v0.2.0');
  git(root, 'checkout', '-q', 'develop');
  git(root, 'merge', '-q', '--no-ff', '-m', "Merge tag 'v0.2.0' into develop", 'v0.2.0');
};

// ── Prepare ───────────────────────────────────────────────────────────────────

describe('prepare', () => {
  const guidePins = [
    ['sh assignment', '```sh\nv=0.1.0\n```'],
    ['PowerShell assignment', "```powershell\n$v = '0.1.0'\n```"],
    ['image tag', '`ghcr.io/francisdesjardins/beadc:0.1.0`'],
    ['beadc.yaml init', "  beadc: 0.1.0 # the beadc whose templates wrote this folder's files"],
    ['beadc version output', '```text\nbeadc 0.1.0\n```'],
    ['generated header', '// @generated by beadc 0.1.0 from proto/a.proto'],
    ['release folder', 'cd bead-release-0.1.0'],
    ['TypeScript archive', 'npm install ./francisdesjardins-bead-0.1.0.tgz'],
    ['C# archive', 'FrancisDesjardins.Bead.Transport.WebSockets.0.1.0.nupkg'],
    ['clone branch', 'git clone --branch v0.1.0 https://github.com/o/r'],
    ['Cargo tag', 'bead = { tag = "v0.1.0" }'],
    ['release download tag', 'gh release download v0.1.0 --repo o/r'],
    ['attestation source ref', '--source-ref refs/tags/v0.1.0'],
    ['archive URL tag', 'https://github.com/o/r/releases/download/v0.1.0/archive.tgz'],
    ['NuGet package version', 'dotnet add package FrancisDesjardins.Bead.Core --version 0.1.0'],
    [
      'C# project reference',
      '<PackageReference Include="FrancisDesjardins.Bead.Core" Version="0.1.0" />',
    ],
    ['release named in prose', 'It uses Bead 0.1.0.'],
    ['packages named in prose', 'This compiles against the 0.1.0 packages.'],
    ['packages named at the end of a line', 'This compiles against the 0.1.0\npackages.'],
  ];
  for (const [form, pin] of guidePins) {
    for (const path of ['docs/guides/start.md', 'README.md']) {
      test(`refuses a stale ${form} in ${path}, naming its line and the release`, () => {
        const root = releasing();
        const text = `# Guide\n\n## Install\n\n${pin}\n`;
        write(root, { [path]: text });
        git(root, 'add', path);
        const line = text.split('\n').findIndex((entry) => entry.includes('0.1.0')) + 1;
        assert.throws(
          () => prepared(root, { moves: { spec: 'minor' } }),
          (error) => {
            assert.match(error.message, /the gate, as a release:/);
            assert.ok(error.message.includes(`${path}:${line}:`), error.message);
            assert.match(error.message, /version 0\.2\.0 is due/);
            return true;
          }
        );
      });
    }
  }

  test('a guide pinned to the release passes, with every runnable form checked', () => {
    const root = releasing();
    const text = guidePins.map(([, pin]) => pin.replaceAll('0.1.0', '0.2.0')).join('\n\n');
    write(root, { 'docs/guides/start.md': text });
    git(root, 'add', 'docs/guides/start.md');
    assert.doesNotThrow(() => prepared(root, { moves: { spec: 'minor' } }));
  });

  test("the README checks Install alone and allows placeholders and other tools' versions", () => {
    const root = releasing();
    write(root, {
      'README.md':
        '# Readme\nbeadc:0.1.0\n\n## Install\nbeadc:X.Y.Z\n```sh\nnode=24.9.0\n```\n\n## Development\nbeadc:0.1.0\n',
      'docs/guides/start.md': '```text\nv=0.1.0\n```\n```json\n{"version":"7.0.2"}\n```\n',
    });
    git(root, 'add', 'README.md', 'docs/guides/start.md');
    assert.doesNotThrow(() => prepared(root, { moves: { spec: 'minor' } }));
  });

  test('a marker exempts no stale pin and every mismatch is reported', () => {
    const root = releasing();
    write(root, {
      'docs/guides/start.md': '<!-- version-check: ignore -->\nbeadc:0.1.0 and beadc:0.3.0\n',
      'docs/guides/other.md': 'beadc:0.1.0\n',
    });
    git(root, 'add', 'docs/guides');
    assert.throws(
      () => prepared(root, { moves: { spec: 'minor' } }),
      (error) => {
        assert.equal((error.message.match(/version 0\.2\.0 is due/g) ?? []).length, 3);
        assert.ok(error.message.includes('docs/guides/start.md:2:'));
        assert.ok(error.message.includes('docs/guides/other.md:1:'));
        return true;
      }
    );
  });

  test('the release gate reads untracked guides and a hotfix checks them too', () => {
    const root = releasing();
    prepared(root, { moves: { spec: 'minor' } });
    write(root, { 'docs/guides/start.md': 'beadc:0.1.0\n' });
    for (const ref of ['release/0.2.0', 'hotfix/0.2.0']) {
      assert.deepEqual(checkVersions(root, { ref }).problems, [
        "docs/guides/start.md:1: beadc:0.1.0 names 0.1.0, where the product's version 0.2.0 is due",
      ]);
    }
  });

  test("the release gate checks the requested commit's guide rather than the working copy", () => {
    const root = releasing();
    prepared(root, { moves: { spec: 'minor' } });
    write(root, { 'docs/guides/start.md': 'beadc:0.1.0\n' });
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'chore(release): 0.2.0');
    write(root, { 'docs/guides/start.md': 'beadc:0.2.0\n' });
    assert.deepEqual(checkVersions(root, { ref: 'release/0.2.0' }).problems, []);
    assert.deepEqual(checkVersions(root, { ref: 'release/0.2.0', commit: 'HEAD' }).problems, [
      "docs/guides/start.md:1: beadc:0.1.0 names 0.1.0, where the product's version 0.2.0 is due",
    ]);
  });

  test('it owes the onboarding guides after the documents, before the finish', () => {
    const root = releasing();
    write(root, {
      'docs/decisions/README.md': '# Decisions\n',
      'docs/guides/start.md': 'beadc:0.2.0\n',
    });
    git(root, 'add', 'docs');
    const { logged } = prepared(root, { moves: { spec: 'minor' } });
    const documents = logged.findIndex((line) => line.includes('bead-release-documents'));
    assert.equal(
      logged[documents + 1],
      'owed by hand: the guides under docs/guides/ brought to 0.2.0, by the bead-onboarding-docs workflow, before the finish (.claude/workflows/README.md)'
    );
  });

  for (const [lock, own] of [
    ['implementations/rust/fuzz/Cargo.lock', 'bead-fuzz'],
    ['implementations/rust/tools/protobuf-conformance/Cargo.lock', 'bead-protobuf-conformance'],
    ['implementations/rust/tools/protovalidate-differential/Cargo.lock', 'bead-differential'],
    ['implementations/rust/tools/hello-external/Cargo.lock', 'hello-external'],
    ['examples/hello/rust/Cargo.lock', 'hello'],
  ]) {
    test(`moves the Rust workspace members in ${lock} and keeps its own package and registry versions`, () => {
      const root = releasing();
      const workspace = '[workspace.package]\nversion = "0.1.0"\n';
      const member = '[[package]]\nname = "bead-core"\nversion = "0.1.0"\n';
      const registry =
        '[[package]]\nname = "bead-core"\nversion = "1.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n';
      const fuzz = `[[package]]\nname = "${own}"\nversion = "0.0.0"\n`;
      write(root, {
        'implementations/rust/Cargo.toml': workspace,
        'implementations/rust/Cargo.lock': member,
        [lock]: `${fuzz}\n${member}\n${registry}`,
      });
      git(root, 'add', 'implementations/rust', lock);

      const dry = prepared(root, { moves: { spec: 'minor' }, dryRun: true });
      assert.deepEqual(dry.plan.written, []);
      assert.equal(read(root, lock), `${fuzz}\n${member}\n${registry}`);

      const { plan } = prepared(root, { moves: { spec: 'minor' } });
      const moved = member.replace('"0.1.0"', '"0.2.0"');
      assert.equal(
        read(root, 'implementations/rust/Cargo.toml'),
        workspace.replace('0.1.0', '0.2.0')
      );
      assert.equal(read(root, 'implementations/rust/Cargo.lock'), moved);
      assert.equal(read(root, lock), `${fuzz}\n${moved}\n${registry}`);
      assert.ok(plan.written.includes(lock));

      const again = prepared(root);
      assert.deepEqual(again.plan.written, []);
      assert.equal(read(root, lock), `${fuzz}\n${moved}\n${registry}`);
    });
  }

  test('prepares a Rust workspace with no fuzz lock', () => {
    const root = releasing();
    write(root, {
      'implementations/rust/Cargo.toml': '[workspace.package]\nversion = "0.1.0"\n',
      'implementations/rust/Cargo.lock': '[[package]]\nname = "bead-core"\nversion = "0.1.0"\n',
    });
    git(root, 'add', 'implementations/rust');
    const { plan } = prepared(root, { moves: { spec: 'minor' } });
    assert.ok(!plan.written.includes('implementations/rust/fuzz/Cargo.lock'));
    assert.match(read(root, 'implementations/rust/Cargo.lock'), /version = "0.2.0"/);
  });

  test('refused off a release branch, and for a changed document with no move', () => {
    const root = releasing();
    assert.throws(
      () => prepared(root),
      /spec\/spec\.md changed since v0\.1\.0 \(spec\/spec\.md\): give --spec minor/
    );
    assert.throws(
      () => prepared(root, { version: '0.3.0' }),
      /0\.3\.0: the branch release\/0\.2\.0 names 0\.2\.0/
    );
    git(root, 'checkout', '-q', 'develop');
    assert.throws(
      () => prepared(root),
      /develop: a release is prepared on a release\/\* or hotfix\/\* branch/
    );
  });

  test('it writes every version, runs each generator, the gate, then the checks it has tools for', () => {
    const root = releasing();
    // ! a Windows tool writes CRLF in the working tree: the texts are read with LF
    write(root, {
      'CHANGELOG.md': read(root, 'CHANGELOG.md').replaceAll('\n', '\r\n'),
      'implementations/dotnet/src/Http/packages.lock.json': LOCK.replaceAll('\n', '\r\n'),
      'implementations/typescript/node_modules/oxfmt/bin/oxfmt': '',
    });
    const { plan, ran, logged } = prepared(root, { moves: { spec: 'minor' } });
    assert.deepEqual(plan.documents, { spec: '0.2.0', debugging: '0.1.0' });
    assert.deepEqual(plan.written, [
      'implementations/typescript/package.json',
      'builder/package.json',
      'implementations/dotnet/Directory.Build.props',
      'spec/spec.md',
      'spec/interop-blueprint.json',
      'spec/interop-service.json',
      'spec/vectors.json',
      'examples/hello/dotnet/packages.lock.json',
      'implementations/dotnet/src/Http/packages.lock.json',
      'CHANGELOG.md',
    ]);
    assert.deepEqual(ran, [
      'py --version',
      'py spec/generators/make_metrics.py',
      'py spec/generators/make_vectors.py',
      'py -c import jsonschema',
      'py spec/check.py',
      'node tools/check-format.mjs',
    ]);
    assert.equal(
      read(root, 'implementations/dotnet/src/Http/packages.lock.json'),
      LOCK.replaceAll('[0.1.0, )', '[0.2.0, )')
    );
    assert.equal(
      read(root, 'examples/hello/dotnet/packages.lock.json'),
      EXAMPLE_LOCK.replace('[0.1.0, )', '[0.2.0, )')
    );
    assert.match(
      read(root, 'CHANGELOG.md'),
      /^## \[Unreleased\]\n\n## \[0\.2\.0\] - 2026-10-07\n\n### Added\n\n- A rule\.\n/m
    );
    assert.match(read(root, 'spec/vectors.json'), /"specVersion": "0\.2\.0"/);
    assert.match(read(root, 'builder/package.json'), /"version": "0\.2\.0"/);
    // a tree that holds no Bead page builds none
    assert.ok(!ran.includes('node site/build.mjs'));
    // the blueprint's form is its own, which the move keeps: its key alone changes
    assert.equal(
      read(root, 'spec/interop-blueprint.json'),
      TREE['spec/interop-blueprint.json'].replace('"0.1.0"', '"0.2.0"')
    );
    assert.deepEqual(logged, [
      'release 0.2.0: spec 0.2.0, debugging 0.1.0 (3 project ranges in 2 lock files)',
      "owed by hand: the [0.2.0] line on the spec's 0.2.0 (spec-v0.2.0)",
      'next: git add -A && git commit -m "chore(release): 0.2.0"',
      '      git flow release publish 0.2.0, and wait for ci-ok',
      '      node tools/release.mjs prepare, again right before the finish',
    ]);
  });

  test('a check whose tool is absent is named, with the CI job that holds it', () => {
    const root = releasing();
    const { ran, logged } = prepared(root, {
      moves: { spec: 'minor' },
      absent: ['import jsonschema'],
    });
    assert.ok(!ran.includes('py spec/check.py'));
    assert.deepEqual(logged.slice(0, 2), [
      "skipped: spec/check.py (no jsonschema for py); CI's spec job holds it",
      "skipped: the root's format check (no implementations/typescript/node_modules/oxfmt/bin/oxfmt); CI's commits job holds it",
    ]);
    assert.throws(
      () => prepared(releasing(), { moves: { spec: 'minor' }, absent: ['--version'] }),
      /py: no Python to run the generators/
    );
  });

  test('a tree that holds the Bead page builds it after its generators, the versions it states moved', () => {
    const root = releasing();
    write(root, { 'site/build.mjs': '' });
    const { ran } = prepared(root, { moves: { spec: 'minor' } });
    const built = ran.indexOf('node site/build.mjs');
    assert.ok(built > ran.lastIndexOf('py spec/generators/make_vectors.py'));
    assert.ok(built < ran.indexOf('py -c import jsonschema'));
  });

  test('run again, it writes nothing but the date, and refuses a line under [Unreleased]', () => {
    const root = releasing();
    prepared(root, { moves: { spec: 'minor' } });
    git(root, 'commit', '-qam', 'chore(release): 0.2.0');
    assert.deepEqual(prepared(root).plan.written, []);
    const again = prepared(root, { date: '2026-10-09' });
    assert.deepEqual(again.plan.written, ['CHANGELOG.md']);
    assert.match(again.logged.at(-2), /wait for ci-ok on release\/0\.2\.0/);
    write(root, {
      'CHANGELOG.md': read(root, 'CHANGELOG.md').replace(
        '## [Unreleased]\n',
        '## [Unreleased]\n\n- A fix.\n'
      ),
    });
    assert.throws(
      () => prepared(root),
      /CHANGELOG\.md: \[Unreleased\] holds 1 entry: on release\/0\.2\.0, a line goes under \[0\.2\.0\]/
    );
  });

  test('no project range in any lock file is refused, before anything is written', () => {
    const root = releasing();
    write(root, {
      'implementations/dotnet/src/Http/packages.lock.json': json({ version: 2 }),
      'examples/hello/dotnet/packages.lock.json': json({ version: 1 }),
    });
    assert.throws(
      () => prepared(root, { moves: { spec: 'minor' } }),
      /no project range, "FrancisDesjardins\.Bead\.<Name>": "\[x\.y\.z, \)", in the 3 lock files of implementations\/dotnet and examples/
    );
    assert.match(read(root, 'implementations/typescript/package.json'), /"version": "0\.1\.0"/);
  });

  test("each C# project's PublicAPI.Unshipped.txt moves into its Shipped, then nothing a second time", () => {
    const root = releasing();
    const core = 'implementations/dotnet/src/Core';
    const http = 'implementations/dotnet/src/Http';
    write(root, {
      [`${core}/PublicAPI.Shipped.txt`]: '#nullable enable\nBead.Codec\nBead.Router\n',
      [`${core}/PublicAPI.Unshipped.txt`]:
        '#nullable enable\nBead.Pause() -> void\n*REMOVED*Bead.Codec\n',
      [`${http}/PublicAPI.Shipped.txt`]: '#nullable enable\nBead.Http\n',
      [`${http}/PublicAPI.Unshipped.txt`]: '#nullable enable\n',
    });
    git(root, 'add', 'implementations/dotnet');
    git(root, 'commit', '-qm', 'feat: a surface');

    const { plan, logged } = prepared(root, { moves: { spec: 'minor' } });
    assert.equal(
      read(root, `${core}/PublicAPI.Shipped.txt`),
      '#nullable enable\nBead.Pause() -> void\nBead.Router\n'
    );
    assert.equal(read(root, `${core}/PublicAPI.Unshipped.txt`), '#nullable enable\n');
    assert.equal(read(root, `${http}/PublicAPI.Shipped.txt`), '#nullable enable\nBead.Http\n');
    assert.ok(plan.written.includes(`${core}/PublicAPI.Shipped.txt`));
    assert.ok(plan.written.includes(`${core}/PublicAPI.Unshipped.txt`));
    assert.ok(
      !plan.written.some((path) => {
        return path.startsWith(`${http}/PublicAPI.`);
      })
    );
    assert.ok(
      logged.includes(
        'shipped: 2 lines of PublicAPI.Unshipped.txt in 1 C# projects, each into its PublicAPI.Shipped.txt'
      )
    );

    git(root, 'commit', '-qam', 'chore(release): 0.2.0');
    const again = prepared(root);
    assert.deepEqual(again.plan.written, []);
    assert.ok(
      !again.logged.some((line) => {
        return line.startsWith('shipped:');
      })
    );
  });

  test('an Unshipped line that does not fit, or no Shipped beside it, is refused before anything is written', () => {
    const root = releasing();
    const core = 'implementations/dotnet/src/Core';
    const unshipped = '#nullable enable\n*REMOVED*Bead.Codec\n';
    write(root, {
      [`${core}/PublicAPI.Shipped.txt`]: '#nullable enable\nBead.Router\n',
      [`${core}/PublicAPI.Unshipped.txt`]: unshipped,
    });
    git(root, 'add', 'implementations/dotnet');
    assert.throws(
      () => prepared(root, { moves: { spec: 'minor' } }),
      /implementations\/dotnet\/src\/Core\/PublicAPI\.Unshipped\.txt: \*REMOVED\*Bead\.Codec: PublicAPI\.Shipped\.txt holds no such symbol/
    );
    assert.match(read(root, 'implementations/typescript/package.json'), /"version": "0\.1\.0"/);

    git(root, 'rm', '-q', '--cached', `${core}/PublicAPI.Shipped.txt`);
    rmSync(join(root, `${core}/PublicAPI.Shipped.txt`));
    assert.throws(
      () => prepared(root, { moves: { spec: 'minor' } }),
      /implementations\/dotnet\/src\/Core\/PublicAPI\.Shipped\.txt: no such file, beside implementations\/dotnet\/src\/Core\/PublicAPI\.Unshipped\.txt/
    );
    assert.equal(read(root, `${core}/PublicAPI.Unshipped.txt`), unshipped);
  });

  test("a generated file's header moves, one outside the pattern stays, and the builder's goldens too", () => {
    const root = releasing();
    const header = (path, version) => {
      return `// @generated by beadc ${version} from ${path}: bead-blueprint/1, spec ${version}.\n// Do not edit: regenerate with beadc.\n\nexport {};\n`;
    };
    // the C# file's header is the TypeScript file's first line, then its own marker
    const csharp = (path, version) => {
      return `// @generated by beadc ${version} from ${path}: bead-blueprint/1, spec ${version}.\n// Do not edit: regenerate with beadc.\n// <auto-generated/>\n\n#nullable enable\n\nnamespace Bead.Interop;\n`;
    };
    const GENERATED_FILE = 'implementations/typescript/interop/generated/interop_bead.ts';
    const GENERATED_CSHARP = 'implementations/dotnet/interop/Bead.Interop/Generated/InteropBead.cs';
    const OTHER = 'implementations/typescript/src/generated/options_pb.ts';
    const GOLDEN = 'builder/test/golden/typescript/bead/x_bead.ts';
    const GOLDEN_CSHARP = 'builder/test/golden/csharp/XBead.cs';
    const tree = {
      [GENERATED_FILE]: header('../../../../spec/interop-blueprint.json', '0.1.0'),
      [GENERATED_CSHARP]: csharp('spec/interop-blueprint.json', '0.1.0'),
      [OTHER]: '// @generated by protoc-gen-es v2.16.0 with parameter "target=ts"\nexport {};\n',
      [GOLDEN]: header('x.json', '0.1.0'),
      [GOLDEN_CSHARP]: csharp('x.json', '0.1.0'),
    };
    write(root, tree);
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'feat: generated');
    // ! a Windows tool writes CRLF in the working tree: the header is read with LF
    write(root, { [GENERATED_FILE]: tree[GENERATED_FILE].replaceAll('\n', '\r\n') });
    const { plan } = prepared(root, { moves: { spec: 'minor' } });
    assert.ok(plan.written.includes(GENERATED_FILE));
    assert.equal(
      read(root, GENERATED_FILE),
      header('../../../../spec/interop-blueprint.json', '0.2.0')
    );
    assert.ok(plan.written.includes(GENERATED_CSHARP));
    assert.equal(read(root, GENERATED_CSHARP), csharp('spec/interop-blueprint.json', '0.2.0'));
    for (const path of [OTHER, GOLDEN, GOLDEN_CSHARP]) {
      assert.ok(!plan.written.includes(path), path);
      assert.equal(read(root, path), tree[path]);
    }
  });

  test("a committed wrapper's image moves to the product's version, once", () => {
    const root = releasing();
    // the lines that name the image, as `beadc wrapper` writes them, and the builder's templates
    const sh = (tag) => {
      return `#!/usr/bin/env bash\nimage="\${BEADC_IMAGE:-ghcr.io/francisdesjardins/beadc:${tag}}"\n`;
    };
    const ps1 = (tag) => {
      return `#Requires -Version 7.6\n$image = 'ghcr.io/francisdesjardins/beadc:${tag}'\n`;
    };
    const tree = {
      'examples/hello/beadc.sh': sh('0.1.0'),
      'examples/hello/beadc.ps1': ps1('0.1.0'),
      'builder/wrappers/beadc.sh': sh('@BEADC_VERSION@'),
      'builder/wrappers/beadc.ps1': ps1('@BEADC_VERSION@'),
    };
    write(root, tree);
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'feat: wrappers');
    const { plan } = prepared(root, { moves: { spec: 'minor' } });
    assert.equal(read(root, 'examples/hello/beadc.sh'), sh('0.2.0'));
    assert.equal(read(root, 'examples/hello/beadc.ps1'), ps1('0.2.0'));
    for (const path of ['builder/wrappers/beadc.sh', 'builder/wrappers/beadc.ps1']) {
      assert.ok(!plan.written.includes(path), path);
      assert.equal(read(root, path), tree[path]);
    }
    // a wrapper that names the image twice is refused, before anything is written
    const twice = releasing();
    write(twice, {
      'examples/hello/beadc.sh': `${sh('0.1.0')}# ghcr.io/francisdesjardins/beadc:0.1.0\n`,
    });
    git(twice, 'add', '-A');
    git(twice, 'commit', '-qm', 'feat: wrapper');
    assert.throws(
      () => prepared(twice, { moves: { spec: 'minor' } }),
      /examples\/hello\/beadc\.sh: 2 matches/
    );
    assert.match(read(twice, 'implementations/typescript/package.json'), /"version": "0\.1\.0"/);
  });

  test("a generated blueprint's specVersion moves with the spec, and counts as none of its files", () => {
    const root = releasing();
    const BLUEPRINT = 'examples/hello/generated/hello.blueprint.json';
    const OTHER = 'examples/hello/generated/other.blueprint.json';
    const GOLDEN = 'builder/test/golden/x.blueprint.json';
    // its specVersion last, as beadc writes it, after the services
    const blueprint = (format, version) => {
      return `{\n  "format": "${format}",\n  "proto": { "files": [] },\n  "services": [],\n  "specVersion": "${version}"\n}\n`;
    };
    const tree = {
      [BLUEPRINT]: blueprint('bead-blueprint/1', '0.1.0'),
      [OTHER]: blueprint('bead-manifest/1', '0.1.0'),
      [GOLDEN]: blueprint('bead-blueprint/1', '0.1.0'),
    };
    write(root, tree);
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'feat: blueprints');
    const { plan } = prepared(root, { moves: { spec: 'minor' } });
    assert.ok(plan.written.includes(BLUEPRINT));
    assert.equal(read(root, BLUEPRINT), blueprint('bead-blueprint/1', '0.2.0'));
    for (const path of [OTHER, GOLDEN]) {
      assert.ok(!plan.written.includes(path), path);
      assert.equal(read(root, path), tree[path]);
    }
    // the spec's changes since v0.1.0 are its own line and rule alone, though the blueprint was
    // added and moved since
    assert.deepEqual(
      documentOf(BLUEPRINT, () => tree[BLUEPRINT]),
      []
    );
    assert.deepEqual(gatherReleases(root, { mode: MODES.release }).documents.spec.changed, [
      'spec/spec.md',
    ]);
  });

  test("a tree without the builder's package owes none, and prepare writes none", () => {
    const root = releasing();
    git(root, 'rm', '-q', 'builder/package.json');
    git(root, 'commit', '-qm', 'chore: no builder');
    const { plan } = prepared(root, { moves: { spec: 'minor' } });
    assert.ok(!plan.written.includes('builder/package.json'));
    assert.match(read(root, 'implementations/typescript/package.json'), /"version": "0\.2\.0"/);
  });

  test("its default date is the local day, not UTC's", () => {
    const day = (timeZone) => {
      const script = `import { localDay } from ${JSON.stringify(new URL('../release.mjs', import.meta.url).href)};
console.log(localDay(new Date('2026-10-08T01:30:00Z')));`;
      return execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        encoding: 'utf8',
        env: { ...process.env, TZ: timeZone },
      }).trim();
    };
    // 21:30 in Toronto on the 7th is 01:30 UTC on the 8th
    assert.equal(day('America/Toronto'), '2026-10-07');
    assert.equal(day('UTC'), '2026-10-08');
    assert.match(localDay(new Date()), /^\d{4}-\d{2}-\d{2}$/);
  });

  test("it lists each of 0006's gates owed that names it", () => {
    const root = releasing();
    write(root, {
      '.github/workflows/ci.yml': CI_STEP,
      // ! a Windows tool writes CRLF in the working tree: the record is read with LF
      'docs/decisions/0006-a-rule-has-its-gate.md': GATES_OWED.replaceAll('\n', '\r\n'),
    });
    const { logged } = prepared(root, { moves: { spec: 'minor' } });
    const owed = logged.filter((line) => {
      return line.startsWith('owed by hand: ');
    });
    assert.deepEqual(owed, [
      "owed by hand: the [0.2.0] line on the spec's 0.2.0 (spec-v0.2.0)",
      "owed by hand: decision 0006's gate owed until 0.2.0 moves to its table: `beadc breaking`, which holds a blueprint to the last release's",
    ]);
  });

  test('prepare on a hotfix writes ci.yml without every waiver; on a release, it leaves them', () => {
    // * a release branch from develop: its waivers are live, its changes not yet released
    const release = releasing();
    write(release, { '.github/workflows/ci.yml': CI_STEP });
    const released = prepared(release, { moves: { spec: 'minor' } });
    assert.equal(read(release, '.github/workflows/ci.yml'), CI_STEP);
    assert.ok(!released.plan.written.includes('.github/workflows/ci.yml'));

    // a hotfix from main, whose CI keeps the waivers of the release it tags, all moot
    const hotfix = releasing();
    git(hotfix, 'checkout', '-q', 'main');
    write(hotfix, { '.github/workflows/ci.yml': CI_STEP });
    git(hotfix, 'add', '-A');
    git(hotfix, 'commit', '-qm', 'ci: the waivers of 0.1.0');
    write(hotfix, { 'CHANGELOG.md': changelog(['A fix.']) });
    git(hotfix, 'commit', '-qam', 'fix: one');
    git(hotfix, 'checkout', '-q', '-b', 'hotfix/0.1.1');
    const { plan, logged } = prepared(hotfix);
    assert.ok(plan.written.includes('.github/workflows/ci.yml'));
    assert.deepEqual(breakingWaivers(read(hotfix, '.github/workflows/ci.yml')), []);
    assert.deepEqual(
      logged.filter((line) => {
        return line.startsWith('taken out of ');
      }),
      [
        'taken out of .github/workflows/ci.yml: --except PROCEDURE_SAME_NAME@service:1/procedure:3, moot since the release main holds',
        'taken out of .github/workflows/ci.yml: --except buf:FIELD_SAME_TYPE@hello/v1, moot since the release main holds',
      ]
    );
  });

  test("it owes the documents brought to the release where the tree keeps the records' index, and none where it does not", () => {
    const kept = releasing();
    write(kept, { 'docs/decisions/README.md': '# Decisions\n' });
    const owing = (root) => {
      return prepared(root, { moves: { spec: 'minor' } }).logged.filter((line) => {
        return line.includes('bead-release-documents');
      });
    };
    assert.deepEqual(owing(kept), [
      'owed by hand: the documents brought to 0.2.0, by the bead-release-documents workflow (.claude/workflows/README.md)',
    ]);
    assert.deepEqual(owing(releasing()), []);
  });

  test("it owes the run of the benches on the release's branch its reading where the tree keeps the workflow, and none where it does not", () => {
    const kept = releasing();
    write(kept, { '.github/workflows/bench.yml': 'name: Bench\n' });
    const owing = (root) => {
      return prepared(root, { moves: { spec: 'minor' } }).logged.filter((line) => {
        return line.includes('bench.yml');
      });
    };
    assert.deepEqual(owing(kept), [
      "owed by hand: the run of .github/workflows/bench.yml on release/0.2.0's commit, each side's comparison with the last release read and a regression judged from its report, never a gate, as `gh run list --workflow bench.yml --branch release/0.2.0 --limit 1` lists it",
    ]);
    assert.deepEqual(owing(releasing()), []);
  });

  test("it owes the last fuzzing campaign's run its reading where the tree keeps the campaign, and none where it does not", () => {
    const kept = releasing();
    write(kept, { '.github/workflows/fuzz.yml': 'name: Fuzz\n' });
    const owing = (root) => {
      return prepared(root, { moves: { spec: 'minor' } }).logged.filter((line) => {
        return line.includes('fuzz.yml');
      });
    };
    assert.deepEqual(owing(kept), [
      "owed by hand: the last run of .github/workflows/fuzz.yml, its findings read, each a case of its side's tests, as `gh run list --workflow fuzz.yml --limit 1` lists it",
    ]);
    assert.deepEqual(owing(releasing()), []);
  });

  // a release whose spec/vectors.json gains an entry, and a judge for whom v0.1.0's schemas refuse it
  const refusing = () => {
    const root = releasing();
    write(root, { 'spec/vectors.json': json({ specVersion: '0.1.0', headers: ['x'] }) });
    const refusedBy = () => {
      return [{ path: 'spec/vectors.json', places: ['/headers/0'] }];
    };
    return { root, refusedBy };
  };

  test("prepare refuses a patch where its judge finds what the last release's schemas refuse", () => {
    const { root, refusedBy } = refusing();
    assert.throws(
      () => prepared(root, { moves: { spec: 'patch' }, refusedBy }),
      (error) => {
        assert.equal(
          error.message,
          "spec/spec.md: 0.1.1, a patch, where spec/vectors.json holds what v0.1.0's schemas refuse, at /headers/0: --spec minor at least (decision 0008)"
        );
        return true;
      }
    );
    assert.doesNotThrow(() => prepared(root, { moves: { spec: 'minor' }, refusedBy }));
  });

  test('prepare without jsonschema names the floor it skipped, with the job that holds it', () => {
    const { root } = refusing();
    const { ran, logged } = prepared(root, {
      moves: { spec: 'minor' },
      refusedBy: undefined,
      absent: ['import jsonschema'],
    });
    assert.deepEqual(ran.slice(0, 2), ['py -c import jsonschema', 'py --version']);
    assert.equal(ran.filter((line) => line === 'py -c import jsonschema').length, 2);
    assert.equal(
      logged[0],
      "skipped: the floor of v0.1.0's schemas over spec/vectors.json (no jsonschema for py); CI's commits job holds it"
    );
    assert.equal(logged.filter((line) => line.startsWith('skipped: the floor')).length, 1);
  });

  test('a dry run judges the floor before it prints the plan', () => {
    const { root, refusedBy } = refusing();
    const recorded = standIn(root);
    assert.throws(
      () => prepare(root, { moves: { spec: 'patch' }, dryRun: true, refusedBy, run: recorded.run }),
      /a patch, where spec\/vectors\.json holds what v0\.1\.0's schemas refuse, at \/headers\/0: --spec minor at least/
    );
    assert.deepEqual(recorded.ran, []);
  });

  test('--dry-run prints the plan and writes nothing', () => {
    const root = releasing();
    const { plan, ran, logged } = prepared(root, { moves: { spec: 'minor' }, dryRun: true });
    assert.deepEqual(plan.written, []);
    assert.deepEqual(ran, []);
    assert.deepEqual(logged, ['release 0.2.0: spec 0.2.0, debugging 0.1.0']);
    assert.equal(git(root, 'status', '--porcelain'), '');
  });

  test("prepare owes the tag's packages run and its proofs where the tree keeps the workflow", () => {
    const kept = releasing();
    write(kept, { '.github/workflows/packages.yml': 'name: Packages\n' });
    const owing = (root) => {
      return prepared(root, { moves: { spec: 'minor' } }).logged.filter((line) => {
        return line.includes('packages.yml');
      });
    };
    assert.deepEqual(owing(kept), [
      "owed after the push: the run of .github/workflows/packages.yml on v0.2.0, its TypeScript tarball, every packable C# project's nupkg, SHA256SUMS and each attestation checked; gh run list --workflow packages.yml --branch v0.2.0 --limit 1; if no run starts, gh workflow run packages.yml --ref v0.2.0 -f tag=v0.2.0",
    ]);
    assert.deepEqual(owing(releasing()), []);
  });
});

// ── Tag ───────────────────────────────────────────────────────────────────────

describe('tag', () => {
  // the release 0.2.0 prepared, committed and finished: develop checked out
  const finished = () => {
    const root = releasing();
    prepared(root, { moves: { spec: 'minor' } });
    git(root, 'commit', '-qam', 'chore(release): 0.2.0');
    finish(root);
    return root;
  };

  test('tag owes the packages and their proofs from the tagged workflow, apart from the checked-out branch', () => {
    const root = releasing();
    write(root, { '.github/workflows/packages.yml': 'name: Packages\n' });
    prepared(root, { moves: { spec: 'minor' } });
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'chore(release): 0.2.0');
    finish(root);
    rmSync(join(root, '.github/workflows/packages.yml'));
    const logged = [];
    tag(root, {
      log: (line) => {
        logged.push(line);
      },
    });
    assert.match(logged.at(-1), /packages\.yml on v0\.2\.0/);
    assert.match(logged.at(-1), /--ref v0\.2\.0 -f tag=v0\.2\.0/);
    assert.deepEqual(
      tag(finished(), {
        log: (line) => {
          logged.push(line);
        },
      }).made,
      ['spec-v0.2.0']
    );
    assert.match(logged.at(-1), /^push:/);
  });

  test('its push deletes the release branch origin still holds, kept through the finish', () => {
    const root = finished();
    const logged = [];
    git(root, 'update-ref', 'refs/remotes/origin/release/0.2.0', 'v0.2.0^{commit}');
    tag(root, {
      log: (line) => {
        logged.push(line);
      },
    });
    assert.equal(
      logged.at(-1),
      'push: git push --atomic origin main develop v0.2.0 spec-v0.2.0 :release/0.2.0'
    );
  });

  test("it sets spec-v0.2.0 at v0.2.0's commit, peeled, then nothing a second time", () => {
    const root = finished();
    const logged = [];
    const log = (line) => {
      logged.push(line);
    };
    assert.deepEqual(tag(root, { log }).made, ['spec-v0.2.0']);
    assert.equal(
      git(root, 'for-each-ref', '--format=%(*objecttype) %(*objectname)', 'refs/tags/spec-v0.2.0'),
      `commit ${git(root, 'rev-parse', 'v0.2.0^{commit}')}`
    );
    assert.deepEqual(tag(root, { version: '0.2.0', log }).made, []);
    assert.deepEqual(logged, [
      'tagged spec-v0.2.0 at v0.2.0',
      'push: git push --atomic origin main develop v0.2.0 spec-v0.2.0',
      "no document's tag to set at v0.2.0",
      'push: git push --atomic origin main develop v0.2.0 spec-v0.2.0',
    ]);
  });

  test('it takes the newest v*, refused when main does not reach it, or its tree states another product', () => {
    const root = finished();
    git(root, 'tag', '-a', 'v0.3.0', '-m', 'v0.3.0', 'develop');
    assert.throws(
      () => tag(root, { log: () => {} }),
      /v0\.3\.0 is not on main: finish the release first/
    );
    git(root, 'tag', '-d', 'v0.3.0');
    git(root, 'tag', '-a', 'v0.2.5', '-m', 'v0.2.5', 'main');
    assert.throws(
      () => tag(root, { log: () => {} }),
      /v0\.2\.5: its tree states the product 0\.2\.0, where 0\.2\.5 is due/
    );
    assert.equal(git(root, 'tag', '--list', 'spec-v*'), 'spec-v0.1.0');
  });

  test('tag writes ci.yml without the waivers it makes moot, and says to commit it before the push', () => {
    // * the release carried two waivers; develop, after the cut, one more for its next release
    const root = releasing();
    write(root, { '.github/workflows/ci.yml': CI_STEP });
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'ci: the waivers of 0.2.0');
    prepared(root, { moves: { spec: 'minor' } });
    git(root, 'commit', '-qam', 'chore(release): 0.2.0');
    finish(root);
    const next = CI_STEP.replace(
      '--except=buf:FIELD_SAME_TYPE@hello/v1',
      '--except=buf:FIELD_SAME_TYPE@hello/v1 --except NAME_NO_DELETE@service:1/procedure:9'
    );
    write(root, { '.github/workflows/ci.yml': next });
    git(root, 'commit', '-qam', 'ci: a waiver of the next release');
    const logged = [];
    tag(root, {
      log: (line) => {
        logged.push(line);
      },
    });
    assert.deepEqual(breakingWaivers(read(root, '.github/workflows/ci.yml')), [
      'NAME_NO_DELETE@service:1/procedure:9',
    ]);
    assert.deepEqual(logged.slice(-4), [
      'taken out of .github/workflows/ci.yml: --except PROCEDURE_SAME_NAME@service:1/procedure:3, which v0.2.0 makes moot',
      'taken out of .github/workflows/ci.yml: --except buf:FIELD_SAME_TYPE@hello/v1, which v0.2.0 makes moot',
      'next: git commit -m "ci: take out the waivers v0.2.0 makes moot" -- .github/workflows/ci.yml',
      'push: git push --atomic origin main develop v0.2.0 spec-v0.2.0',
    ]);
  });

  test('its gate on develop reports a line filed under the released version', () => {
    const root = finished();
    write(root, {
      'CHANGELOG.md': read(root, 'CHANGELOG.md').replace(
        '- A rule.\n',
        '- A rule.\n- A feature 0.2.0 does not ship.\n'
      ),
    });
    git(root, 'commit', '-qam', 'feat: three');
    assert.throws(
      () => tag(root, { log: () => {} }),
      /develop: CHANGELOG\.md: \[0\.2\.0\] is not the section v0\.2\.0 shipped, from "- A feature 0\.2\.0 does not ship\."/
    );
  });
});

// ── The command line ──────────────────────────────────────────────────────────

describe('the command line', () => {
  test('it exits 0, 1 on a refusal, and 2 on a usage error', () => {
    const root = releasing();
    const run = (...args) => {
      return spawnSync(process.execPath, [SCRIPT, ...args], { cwd: root, encoding: 'utf8' });
    };
    const planned = run('prepare', '--spec', 'minor', '--dry-run');
    assert.equal(planned.status, 0, planned.stderr);
    assert.equal(planned.stdout, 'release 0.2.0: spec 0.2.0, debugging 0.1.0\n');
    const refused = run('prepare', '--dry-run');
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /^release: spec\/spec\.md changed since v0\.1\.0/);
    for (const args of [
      [],
      ['publish'],
      ['prepare', '--bogus'],
      ['tag', '--spec', 'minor'],
      ['tag', '0.2.0', 'x'],
    ]) {
      assert.equal(run(...args).status, 2, args.join(' '));
    }
  });
});
