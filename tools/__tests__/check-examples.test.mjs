import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  descriptorDifferences,
  foldersOf,
  judgeExample,
  lintDifferences,
  missingLines,
  optionDifferences,
  parseJsonc,
  peerDifferences,
  versionDifferences,
} from '../check-examples.mjs';

// ── Fixture ───────────────────────────────────────────────────────────────────

const OXFMT = `{
  "$schema": "https://example.org/oxfmt.json",

  // the side's options, a comment among them
  "semi": true,
  "printWidth": 100,
  "ignorePatterns": [".yarn/**", "**/*_pb.ts"],
}
`;

const SIDE_PACKAGE = JSON.stringify({
  devDependencies: { esbuild: '0.28.2', oxfmt: '0.71.0', 'typescript-7': 'npm:typescript@7.0.2' },
});

const RUSTFMT = 'max_width = 100\n';
const CARGO = `[workspace.lints.rust]
unsafe_code = "forbid"
missing_docs = "deny"
[workspace.lints.clippy]
all = { level = "deny", priority = -1 }
`;
const EXAMPLE_CARGO = `[package]
name = "hello"
[lints.clippy] # the example's groups in another order
all = { priority = -1, level = 'deny' }
[lints.rust]
# the same levels, with an explicit default priority
missing_docs = { priority = 0, level = "deny" }
unsafe_code = 'forbid'
`;

const EXPECTED = {
  wrappers: new Map([
    ['beadc.sh', '#!/bin/sh\n'],
    ['beadc.ps1', '#Requires -Version 7.6\n'],
  ]),
  init: new Map([
    ['buf.yaml', 'version: v2\n'],
    ['.gitignore', '.beadc/\n'],
    ['.gitattributes', 'beadc.sh text eol=lf\ngen/** text eol=lf linguist-generated=true\n'],
  ]),
  generated: new Map([
    ['typescript', ['gen/** text eol=lf linguist-generated=true']],
    ['dotnet', ['gen/** text eol=lf linguist-generated=true']],
  ]),
  dotnet: new Map([
    ['global.json', '{ "sdk": {} }\n'],
    ['nuget.config', '<configuration />\n'],
    ['.editorconfig', 'root = true\n'],
  ]),
  oxfmt: OXFMT,
  packageJson: SIDE_PACKAGE,
  rustfmt: RUSTFMT,
  cargo: CARGO,
};

// an example's files, each held to its source unless `changes` says otherwise; a file changed to
// undefined is absent
const exampleOf = (changes = {}) => {
  const files = new Map([
    ['beadc.sh', '#!/bin/sh\n'],
    ['beadc.ps1', '#Requires -Version 7.6\n'],
    ['buf.yaml', 'version: v2\n'],
    ['.gitignore', '.beadc/\ntypescript/gen/messages/\n'],
    [
      '.gitattributes',
      [
        'beadc.sh text eol=lf',
        'gen/** text eol=lf linguist-generated=true',
        'typescript/gen/** text eol=lf linguist-generated=true',
        'dotnet/gen/** text eol=lf linguist-generated=true',
        '',
      ].join('\n'),
    ],
    ['dotnet/Hello.csproj', '<Project />\n'],
    ['dotnet/global.json', '{ "sdk": {} }\n'],
    ['dotnet/nuget.config', '<configuration />\n'],
    ['dotnet/.editorconfig', 'root = true\n'],
    [
      'typescript/.oxfmtrc.json',
      '{\n  // its own ignores\n  "semi": true,\n  "printWidth": 100,\n  "ignorePatterns": ["gen/**"]\n}\n',
    ],
    [
      'typescript/package.json',
      JSON.stringify({
        dependencies: { ws: '^8.22.0' },
        devDependencies: { esbuild: '0.28.2', typescript: '7.0.2' },
      }),
    ],
    ...Object.entries(changes),
  ]);
  const present = [...files].filter(([, text]) => {
    return text !== undefined;
  });
  return {
    folder: 'examples/hello',
    paths: present.map(([path]) => {
      return path;
    }),
    read: (path) => {
      return files.get(path);
    },
    expected: EXPECTED,
  };
};

// ── Texts ─────────────────────────────────────────────────────────────────────

describe('parseJsonc', () => {
  test('reads comments and trailing commas, and keeps the slashes a string holds', () => {
    assert.deepEqual(parseJsonc(OXFMT), {
      $schema: 'https://example.org/oxfmt.json',
      semi: true,
      printWidth: 100,
      ignorePatterns: ['.yarn/**', '**/*_pb.ts'],
    });
    assert.deepEqual(parseJsonc('{ "a": "/* kept */", /* gone */ "b": [1, 2,], }'), {
      a: '/* kept */',
      b: [1, 2],
    });
  });
});

describe('foldersOf', () => {
  test('takes each folder under examples once, sorted, and no file directly under it', () => {
    assert.deepEqual(
      foldersOf([
        'examples/hello/beadc.yaml',
        'examples/README.md',
        'examples/hello/dotnet/Program.cs',
        'examples/chat/beadc.yaml',
      ]),
      ['examples/chat', 'examples/hello']
    );
  });
});

// ── Comparisons ───────────────────────────────────────────────────────────────

describe('missingLines', () => {
  test('gives the lines a file lacks, its own lines and their spaces aside, and all of them where it is absent', () => {
    assert.deepEqual(missingLines('a\nb\n', 'b  \nc\n'), ['a']);
    assert.deepEqual(missingLines('a\nb\n', undefined), ['a', 'b']);
  });
});

describe('optionDifferences', () => {
  test("names an option at another value, one missing and one added, the example's ignores and schema its own", () => {
    assert.deepEqual(
      optionDifferences(
        { semi: false, tabWidth: 4, ignorePatterns: ['gen/**'], $schema: 'x' },
        { semi: true, printWidth: 100, ignorePatterns: ['.yarn/**'] }
      ),
      [
        '"semi" false, the side\'s true',
        '"printWidth" missing, the side\'s 100',
        '"tabWidth" 4, an option the side does not set',
      ]
    );
  });
});

describe('descriptorDifferences', () => {
  test("holds each descriptor both packages name to the side's, typescript to the side's alias, and leaves the example's own", () => {
    const side = JSON.parse(SIDE_PACKAGE);
    assert.deepEqual(
      descriptorDifferences(
        { devDependencies: { esbuild: '0.28.2', typescript: '7.0.2', ws: '^8.22.0' } },
        side
      ),
      []
    );
    assert.deepEqual(
      descriptorDifferences(
        { dependencies: { oxfmt: '0.70.0' }, devDependencies: { typescript: '7.0.1' } },
        side
      ),
      ["oxfmt 0.70.0, the side's 0.71.0", "typescript 7.0.1, the side's 7.0.2"]
    );
  });
});

describe('lintDifferences', () => {
  test('matches groups and lints regardless of comments, order and the form of a default priority', () => {
    assert.deepEqual(lintDifferences(EXAMPLE_CARGO, CARGO), []);
  });

  test('accepts an own lint at its exact setting for its example', () => {
    const cargo = EXAMPLE_CARGO.replace(
      '[lints.clippy]',
      '[lints.clippy]\nmultiple_crate_versions = { priority = 1, level = "allow" }\n'
    );
    assert.deepEqual(lintDifferences(cargo, CARGO, { folder: 'examples/hello' }), []);
  });

  test('refuses an own lint at another level or priority', () => {
    for (const setting of ['{ level = "deny", priority = 1 }', '"allow"']) {
      const cargo = EXAMPLE_CARGO.replace(
        '[lints.clippy]',
        `[lints.clippy]\nmultiple_crate_versions = ${setting}\n`
      );
      assert.deepEqual(lintDifferences(cargo, CARGO, { folder: 'examples/hello' }), [
        `[lints.clippy] lint multiple_crate_versions: ${setting === '"allow"' ? 'allow, priority 0' : 'deny, priority 1'}, the example's allow, priority 1`,
      ]);
    }
  });

  test('refuses an own lint in another example or group', () => {
    const cargo = EXAMPLE_CARGO.replace(
      '[lints.clippy]',
      '[lints.clippy]\nmultiple_crate_versions = { level = "allow", priority = 1 }\n'
    );
    assert.deepEqual(lintDifferences(cargo, CARGO, { folder: 'examples/chat' }), [
      "[lints.clippy] lint multiple_crate_versions: allow, priority 1, the side's absent",
    ]);
    assert.deepEqual(
      lintDifferences(
        `${EXAMPLE_CARGO}multiple_crate_versions = { level = "allow", priority = 1 }\n`,
        CARGO,
        { folder: 'examples/hello' }
      ),
      ["[lints.rust] lint multiple_crate_versions: allow, priority 1, the side's absent"]
    );
  });

  test('requires every lint of the side at its setting even when it names an own lint', () => {
    const side = `${CARGO}multiple_crate_versions = "deny"\n`;
    assert.deepEqual(lintDifferences(EXAMPLE_CARGO, side, { folder: 'examples/hello' }), [
      "[lints.clippy] lint multiple_crate_versions: missing, the side's deny, priority 0",
    ]);
    const cargo = EXAMPLE_CARGO.replace(
      '[lints.clippy]',
      '[lints.clippy]\nmultiple_crate_versions = { level = "allow", priority = 1 }\n'
    );
    assert.deepEqual(lintDifferences(cargo, side, { folder: 'examples/hello' }), [
      "[lints.clippy] lint multiple_crate_versions: allow, priority 1, the side's deny, priority 0",
    ]);
  });

  test('names a lint at another level', () => {
    assert.deepEqual(lintDifferences(EXAMPLE_CARGO.replace("'forbid'", "'deny'"), CARGO), [
      "[lints.rust] lint unsafe_code: deny, priority 0, the side's forbid, priority 0",
    ]);
  });

  test('names a lint at another priority', () => {
    assert.deepEqual(
      lintDifferences(EXAMPLE_CARGO.replace('priority = -1', 'priority = 0'), CARGO),
      ["[lints.clippy] lint all: deny, priority 0, the side's deny, priority -1"]
    );
  });

  test('names a missing lint', () => {
    assert.deepEqual(lintDifferences(EXAMPLE_CARGO.replace("unsafe_code = 'forbid'", ''), CARGO), [
      "[lints.rust] lint unsafe_code: missing, the side's forbid, priority 0",
    ]);
  });

  test('names an extra lint', () => {
    assert.deepEqual(lintDifferences(`${EXAMPLE_CARGO}unused = "deny"\n`, CARGO), [
      "[lints.rust] lint unused: deny, priority 0, the side's absent",
    ]);
  });

  test('names a missing table, including an empty one', () => {
    assert.deepEqual(lintDifferences(EXAMPLE_CARGO, `${CARGO}[workspace.lints.rustdoc]\n`), [
      '[lints.rustdoc] lint *: missing table',
    ]);
    assert.deepEqual(lintDifferences(undefined, CARGO), [
      '[lints.rust] lint *: missing table',
      '[lints.clippy] lint *: missing table',
    ]);
  });

  test('names an extra table, including an empty one', () => {
    assert.deepEqual(lintDifferences(`${EXAMPLE_CARGO}[lints.rustdoc]\n`, CARGO), [
      '[lints.rustdoc] lint *: extra table',
    ]);
  });

  test('refuses an unreadable setting rather than treating it as a match', () => {
    for (const value of [
      'true',
      '{ level = "deny", priority = "-1" }',
      '{ level = "deny", typo = 1 }',
    ]) {
      const problems = lintDifferences(EXAMPLE_CARGO.replace("'forbid'", value), CARGO);
      assert.equal(problems.length, 1);
      assert.match(problems[0], /\[lints.rust\] lint unsafe_code: invalid/);
    }
  });

  test('refuses duplicate lint settings and tables', () => {
    assert.match(
      lintDifferences(`${EXAMPLE_CARGO}unsafe_code = "forbid"\n`, CARGO)[0],
      /duplicate lint/
    );
    assert.match(lintDifferences(`${EXAMPLE_CARGO}[lints.rust]\n`, CARGO)[0], /duplicate table/);
  });
});

// ── Judge ─────────────────────────────────────────────────────────────────────

describe('judgeExample', () => {
  test('finds no problem in an example held to its sources', () => {
    assert.deepEqual(judgeExample(exampleOf()), []);
  });

  test('holds a Rust half to its formatter and lint sources', () => {
    assert.deepEqual(
      judgeExample(
        exampleOf({
          'rust/rustfmt.toml': RUSTFMT,
          'rust/Cargo.toml': EXAMPLE_CARGO,
        })
      ),
      []
    );
  });

  test("holds the Rust lint copies alongside the example's own lint", () => {
    assert.deepEqual(
      judgeExample(
        exampleOf({
          'rust/rustfmt.toml': RUSTFMT,
          'rust/Cargo.toml': EXAMPLE_CARGO.replace(
            '[lints.clippy]',
            '[lints.clippy]\nmultiple_crate_versions = { level = "allow", priority = 1 }\n'
          ),
        })
      ),
      []
    );
  });

  test('names a Rust formatter copy that differs by a byte or is absent', () => {
    for (const text of [`${RUSTFMT}\n`, undefined]) {
      assert.deepEqual(
        judgeExample(
          exampleOf({
            'rust/rustfmt.toml': text,
            'rust/Cargo.toml': EXAMPLE_CARGO,
          })
        ),
        ['examples/hello/rust/rustfmt.toml: not implementations/rust/rustfmt.toml, byte for byte']
      );
    }
  });

  test('names the Rust manifest, table and lint of a difference', () => {
    assert.deepEqual(
      judgeExample(
        exampleOf({
          'rust/rustfmt.toml': RUSTFMT,
          'rust/Cargo.toml': EXAMPLE_CARGO.replace("'forbid'", "'deny'"),
        })
      ),
      [
        "examples/hello/rust/Cargo.toml: [lints.rust] lint unsafe_code: deny, priority 0, the side's forbid, priority 0",
      ]
    );
  });

  test('names a wrapper that is not what beadc wrapper prints, and one that is missing', () => {
    assert.deepEqual(
      judgeExample(exampleOf({ 'beadc.sh': '#!/bin/sh\n# edited\n', 'beadc.ps1': undefined })),
      [
        'examples/hello/beadc.sh: not what beadc wrapper beadc.sh prints',
        'examples/hello/beadc.ps1: not what beadc wrapper beadc.ps1 prints',
      ]
    );
  });

  test('names a buf.yaml that is not the one beadc init writes, and each git line init writes that the example lacks', () => {
    assert.deepEqual(
      judgeExample(
        exampleOf({ 'buf.yaml': 'version: v1\n', '.gitattributes': 'beadc.sh text eol=lf\n' })
      ),
      [
        'examples/hello/buf.yaml: not the buf.yaml beadc init writes',
        'examples/hello/.gitattributes: no line gen/** text eol=lf linguist-generated=true, which beadc init writes',
        "examples/hello/.gitattributes: no line typescript/gen/** text eol=lf linguist-generated=true, which a typescript service's init writes",
        "examples/hello/.gitattributes: no line dotnet/gen/** text eol=lf linguist-generated=true, which a csharp service's init writes",
      ]
    );
  });

  test("names a C# copy that is not the side's, byte for byte, and holds none where the example has no dotnet folder", () => {
    assert.deepEqual(
      judgeExample(exampleOf({ 'dotnet/global.json': '{ "sdk": { "version": "10.0.100" } }\n' })),
      ['examples/hello/dotnet/global.json: not implementations/dotnet/global.json, byte for byte']
    );
    assert.deepEqual(
      judgeExample(
        exampleOf({
          'dotnet/Hello.csproj': undefined,
          'dotnet/global.json': undefined,
          'dotnet/nuget.config': undefined,
          'dotnet/.editorconfig': undefined,
        })
      ),
      []
    );
  });

  test("names an oxfmt option and a descriptor that are not the side's, and a TypeScript half without its oxfmt options", () => {
    assert.deepEqual(
      judgeExample(
        exampleOf({
          'typescript/.oxfmtrc.json': '{ "semi": true, "printWidth": 120 }\n',
          'typescript/package.json': JSON.stringify({ devDependencies: { esbuild: '0.28.1' } }),
        })
      ),
      [
        'examples/hello/typescript/.oxfmtrc.json: "printWidth" 120, the side\'s 100 (implementations/typescript/.oxfmtrc.json)',
        "examples/hello/typescript/package.json: esbuild 0.28.1, the side's 0.28.2 (implementations/typescript/package.json)",
      ]
    );
    assert.deepEqual(judgeExample(exampleOf({ 'typescript/.oxfmtrc.json': undefined })), [
      'examples/hello/typescript/.oxfmtrc.json: missing: oxfmt would format the half by its defaults',
    ]);
  });

  test('names a folder whose name beadc init refuses', () => {
    assert.deepEqual(judgeExample({ ...exampleOf(), folder: 'examples/Hello-World' }).slice(0, 1), [
      'examples/Hello-World: Hello-World is no name beadc init takes, a lower-case letter, then lower-case letters, digits and _',
    ]);
  });
});

// ── Versions ──────────────────────────────────────────────────────────────────

const VERSIONS = {
  TYPESCRIPT_VERSIONS: {
    typescript: '^7.0.2',
    nodeTypes: '^24.19.2',
    protobuf: '^2.17.0',
    ws: '^8.23.0',
    wsTypes: '^8.18.2',
    undici: '^8',
    mqtt: '^5.16.1',
    rhea: '^3.0.5',
    node: '>=24.9',
  },
  CSHARP_VERSIONS: { framework: 'net10.0', googleProtobuf: '3.36.2' },
  RUST_VERSIONS: { rustVersion: '1.99.1', edition: '2024', tokio: '1', buffa: '=0.9.2' },
};

const SOURCES = {
  packageJson: JSON.stringify({
    peerDependencies: {
      '@bufbuild/protobuf': '^2.17.0',
      mqtt: '^5.16.1',
      rhea: '^3.0.5',
      undici: '^8',
      ws: '^8.23.0',
    },
    devDependencies: {
      '@types/node': '^24.19.2',
      '@types/ws': '^8.18.2',
      'typescript-7': 'npm:typescript@7.0.2',
    },
    engines: { node: '>=24.9' },
  }),
  protoc: JSON.stringify({ googleProtobuf: '3.36.2' }),
  buffa: JSON.stringify({ buffa: '=0.9.2' }),
  dotnetProps:
    '<Project><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>',
  cargo: [
    '[workspace.package]',
    'edition = "2024"',
    'rust-version = "1.99.1"',
    '',
    '[workspace.dependencies]',
    'tokio = { version = "1.54.1", default-features = false }',
    '',
  ].join('\n'),
};

describe('versionDifferences', () => {
  test("finds no difference where each dependency init writes is its side's floor", () => {
    assert.deepEqual(versionDifferences(VERSIONS, SOURCES), []);
  });

  test("names each dependency init writes off its side's floor, and the source it differs from", () => {
    assert.deepEqual(
      versionDifferences(VERSIONS, {
        ...SOURCES,
        packageJson: SOURCES.packageJson.replace('"ws":"^8.23.0"', '"ws":"^8.24.0"'),
        cargo: SOURCES.cargo.replace('1.54.1', '2.0.0').replace('1.99.1', '1.100.0'),
      }),
      [
        "builder/src/init/versions.ts: ws ^8.23.0, implementations/typescript/package.json's peer ws ^8.24.0",
        "builder/src/init/versions.ts: rustVersion 1.99.1, implementations/rust/Cargo.toml's rust-version 1.100.0",
        "builder/src/init/versions.ts: tokio 1, implementations/rust/Cargo.toml's tokio, its major 2",
      ]
    );
  });
});

// ── Peers ─────────────────────────────────────────────────────────────────────

const PEERS = {
  packageJson: JSON.stringify({
    peerDependencies: { '@bufbuild/protobuf': '^2.17.0', mqtt: '^5.17.0', ws: '^8.23.3' },
    devDependencies: { '@bufbuild/protobuf': '2.17.0', mqtt: '5.17.0', ws: '^8.23.3' },
  }),
  lock: [
    '"@bufbuild/protobuf@npm:2.17.0":',
    '  version: 2.17.0',
    '',
    '"mqtt@npm:5.17.0":',
    '  version: 5.17.0',
    '',
    '"ws@npm:^8.18.3":',
    '  version: 8.23.1',
    '',
    '"ws@npm:^8.23.2, ws@npm:^8.23.3":',
    '  version: 8.23.3',
    '',
  ].join('\n'),
  readme: 'takes an optional peer, `mqtt@^5.17.0`: over TCP\n',
};

describe('peerDifferences', () => {
  test('finds no difference where each peer is the version its tests run', () => {
    assert.deepEqual(peerDifferences(PEERS), []);
  });

  test('names a peer a bump of its devDependency left behind, and a README that names another', () => {
    assert.deepEqual(
      peerDifferences({
        ...PEERS,
        packageJson: PEERS.packageJson.replace('"mqtt":"^5.17.0"', '"mqtt":"^5.16.1"'),
      }),
      [
        'implementations/typescript/package.json: the peer mqtt ^5.16.1, its tests run 5.17.0: ^5.17.0',
        'implementations/typescript/README.md: mqtt@^5.17.0, its peer ^5.16.1',
      ]
    );
  });

  test('names a peer its tests never run', () => {
    assert.deepEqual(
      peerDifferences({ ...PEERS, lock: PEERS.lock.replace('mqtt@npm:5.17.0', 'mqtt@npm:5.16.1') }),
      [
        'implementations/typescript/package.json: the peer mqtt is no devDependency its yarn.lock resolves',
      ]
    );
  });
});
