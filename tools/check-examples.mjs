#!/usr/bin/env node
// What each example under examples/ copies or takes from beadc, held to its source (decision
// 0022): an example is written as a consumer writes one, so what it cannot reference it copies, and
// every copy has this gate. For every folder git lists under examples/:
//
// - its name is one `beadc init` takes, a proto package's part;
// - `beadc.sh` and `beadc.ps1` are what `beadc wrapper` prints, byte for byte;
// - its `buf.yaml` is the one `beadc init` writes, byte for byte, and each line the contract's init
//   writes to `.gitignore` and `.gitattributes` is among the example's; for each language half, the
//   line a service's init in that language writes for its generated code is among the example's
//   `.gitattributes`, under the half's folder;
// - where it has a `dotnet/`, its `global.json`, `nuget.config` and `.editorconfig` are the C#
//   side's, byte for byte: none has an include, and the tools that read them walk up from the
//   project;
// - where it has a `rust/`, its `rustfmt.toml` is the Rust side's, byte for byte, and its
//   Cargo.toml's lints are the workspace's, at the same levels and priorities, in every group,
//   with its own lints held to RUST_OWN_LINTS;
// - where it has a `typescript/`, its `.oxfmtrc.json`'s options are the TypeScript side's, its
//   `ignorePatterns` and `$schema` aside, oxfmt having no `extends`; and each descriptor its
//   `package.json` shares by name with the side's is the side's, `typescript` read against the
//   side's `typescript-7` alias.
//
// It also holds the dependencies a service's init writes, `builder/src/init/versions.ts`, to the
// floors the sides state: the TypeScript side's `peerDependencies`, devDependency ranges and
// `engines.node`, `protoc.json`'s Google.Protobuf, `protoc-gen-buffa.json`'s Buffa, the C# side's
// target framework, and the Rust workspace's edition, `rust-version` and tokio's major.
//
// And it holds each of the TypeScript side's `peerDependencies` to `^` the version its own tests
// run, its devDependency's in `yarn.lock`, and each range the side's README names to that peer's.
// Dependabot moves the devDependency and its lock, never a peer: its pull request fails here until
// the peer follows.
//
//   node tools/check-examples.mjs
//
// From the repository's root, once builder/ is installed: beadc runs on Node from builder/src.
// Exit 1 on a problem, one a line, naming its file and what differs.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// ── Rules ─────────────────────────────────────────────────────────────────────

// the name `beadc init` takes: a proto package's part, buf's lower snake case
const NAME = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;

export const WRAPPERS = ['beadc.sh', 'beadc.ps1'];

// what an example's C# half copies from implementations/dotnet, byte for byte
export const DOTNET_COPIES = ['global.json', 'nuget.config', '.editorconfig'];

// each example's own Rust lint, its exact setting and the reason it belongs beside the copy
const RUST_OWN_LINTS = [
  {
    example: 'examples/hello',
    group: 'clippy',
    lint: 'multiple_crate_versions',
    level: 'allow',
    priority: 1,
    reason:
      'cargo-deny holds the built graph to one version of each crate; Clippy reads metadata that counts crates no build of the project compiles.',
  },
];

// the lines init writes to a project's git files, each among the example's
export const GIT_FILES = ['.gitignore', '.gitattributes'];

// oxfmt's keys an example's copy keeps its own
const OWN_OPTIONS = new Set(['$schema', 'ignorePatterns']);

// the side's descriptor of `typescript`, under the alias it keeps beside its own
const ALIASES = new Map([['typescript', 'typescript-7']]);

// each language half an example may hold, by its folder, and the language its service's init takes
export const HALVES = new Map([
  ['typescript', 'typescript'],
  ['dotnet', 'csharp'],
  ['rust', 'rust'],
]);

// the dependencies' table a service's init writes
const VERSIONS = 'builder/src/init/versions.ts';

// ── Texts ─────────────────────────────────────────────────────────────────────

// JSON with comments and trailing commas, as oxfmt's and TypeScript's configurations are written,
// read as JSON: each comment and each comma before a closing bracket left out, strings kept whole
export const parseJsonc = (text) => {
  let json = '';
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (char === '"') {
      let end = index + 1;
      while (end < text.length && text[end] !== '"') {
        end += text[end] === '\\' ? 2 : 1;
      }
      json += text.slice(index, end + 1);
      index = end + 1;
    } else if (text.startsWith('//', index)) {
      const end = text.indexOf('\n', index);
      index = end === -1 ? text.length : end;
    } else if (text.startsWith('/*', index)) {
      const end = text.indexOf('*/', index + 2);
      index = end === -1 ? text.length : end + 2;
    } else if (
      char === ',' &&
      /^\s*(?:\/\/[^\n]*\n\s*|\/\*[\s\S]*?\*\/\s*)*[}\]]/.test(text.slice(index + 1))
    ) {
      index += 1;
    } else {
      json += char;
      index += 1;
    }
  }
  return JSON.parse(json);
};

// the lines of `text`, each trimmed, the empty ones left out
const linesOf = (text) => {
  return text
    .split('\n')
    .map((line) => {
      return line.trim();
    })
    .filter((line) => {
      return line !== '';
    });
};

// ── Comparisons ───────────────────────────────────────────────────────────────

// the lines of `wanted` that `text` does not hold, a missing file holding none
export const missingLines = (wanted, text) => {
  const held = new Set(linesOf(text ?? ''));
  return linesOf(wanted).filter((line) => {
    return !held.has(line);
  });
};

// how an example's oxfmt options differ from the side's, its own keys aside: a key at another
// value, a key the side has and the example lacks, and one the example adds
export const optionDifferences = (example, side) => {
  const keys = new Set([...Object.keys(side), ...Object.keys(example)]);
  return [...keys]
    .filter((key) => {
      return !OWN_OPTIONS.has(key);
    })
    .flatMap((key) => {
      const [mine, theirs] = [example[key], side[key]];
      if (JSON.stringify(mine) === JSON.stringify(theirs)) {
        return [];
      }
      if (mine === undefined) {
        return [`"${key}" missing, the side's ${JSON.stringify(theirs)}`];
      }
      if (theirs === undefined) {
        return [`"${key}" ${JSON.stringify(mine)}, an option the side does not set`];
      }
      return [`"${key}" ${JSON.stringify(mine)}, the side's ${JSON.stringify(theirs)}`];
    });
};

// every descriptor of a package.json, its dependencies and its devDependencies alike
const descriptorsOf = (manifest) => {
  return new Map(Object.entries({ ...manifest.dependencies, ...manifest.devDependencies }));
};

// how an example's descriptors differ from the side's, for each name both hold; the side's alias
// `npm:<name>@<range>` read as `<range>`
export const descriptorDifferences = (example, side) => {
  const sides = descriptorsOf(side);
  return [...descriptorsOf(example)].flatMap(([name, range]) => {
    const alias = ALIASES.get(name);
    const theirs = sides.get(name) ?? (alias === undefined ? undefined : sides.get(alias));
    if (theirs === undefined) {
      return [];
    }
    const stated = theirs.startsWith(`npm:${name}@`) ? theirs.slice(`npm:${name}@`.length) : theirs;
    return stated === range ? [] : [`${name} ${range}, the side's ${stated}`];
  });
};

// Cargo's lint tables, with a string level or an inline level and priority record. Comments and
// order carry no setting; an omitted priority is 0. A form outside these tables' grammar fails
// the gate rather than disappearing from the comparison.
export const lintTables = (text, prefix) => {
  const tables = new Map();
  let table;
  for (const raw of (text ?? '').split('\n')) {
    const line = raw
      .replace(/"(?:\\.|[^"\\])*"|'[^']*'|#.*/g, (part) => {
        return part.startsWith('#') ? '' : part;
      })
      .trim();
    if (line === '') {
      continue;
    }
    if (line.startsWith('[')) {
      const header = /^\[([^\]]+)\]$/.exec(line)?.[1];
      table = header?.startsWith(`${prefix}.`) ? header.slice(prefix.length + 1) : undefined;
      if (table !== undefined) {
        if (tables.has(table)) {
          throw new Error(`[${prefix}.${table}] lint *: duplicate table`);
        }
        tables.set(table, new Map());
      }
      continue;
    }
    if (table === undefined) {
      continue;
    }
    const entry = /^([\w-]+|"[\w-]+"|'[\w-]+')\s*=\s*(.*)$/.exec(line);
    const lint = entry?.[1].replace(/^["']|["']$/g, '') ?? '*';
    const value = entry?.[2];
    const short = /^["'](allow|warn|deny|forbid|expect)["']$/.exec(value ?? '');
    let level = short?.[1];
    let priority = 0;
    if (level === undefined && value?.startsWith('{') && value.endsWith('}')) {
      const fields = value
        .slice(1, -1)
        .split(',')
        .map((field) => {
          return field.trim();
        });
      const seen = new Set();
      for (const field of fields) {
        const setting = /^(level|priority)\s*=\s*(.*)$/.exec(field);
        if (setting === null || seen.has(setting[1])) {
          throw new Error(`[${prefix}.${table}] lint ${lint}: invalid lint setting`);
        }
        seen.add(setting[1]);
        if (setting[1] === 'level') {
          level = /^["'](allow|warn|deny|forbid|expect)["']$/.exec(setting[2])?.[1];
        } else {
          priority = /^[+-]?\d(?:_?\d)*$/.test(setting[2])
            ? Number(setting[2].replaceAll('_', ''))
            : NaN;
        }
      }
    }
    if (level === undefined || !Number.isSafeInteger(priority) || tables.get(table).has(lint)) {
      throw new Error(`[${prefix}.${table}] lint ${lint}: invalid or duplicate lint setting`);
    }
    tables.get(table).set(lint, `${level}, priority ${priority}`);
  }
  return tables;
};

// each missing or added table and lint, and each lint whose level or priority differs; an
// example's own lint is accepted only at the setting RUST_OWN_LINTS gives its folder
export const lintDifferences = (example, side, { folder } = {}) => {
  let mine;
  let theirs;
  try {
    mine = lintTables(example, 'lints');
    theirs = lintTables(side, 'workspace.lints');
  } catch (error) {
    return [error.message];
  }
  const problems = [];
  for (const group of new Set([...theirs.keys(), ...mine.keys()])) {
    const held = mine.get(group);
    const wanted = theirs.get(group);
    if (held === undefined || wanted === undefined) {
      problems.push(
        `[lints.${group}] lint *: ${held === undefined ? 'missing table' : 'extra table'}`
      );
      continue;
    }
    for (const lint of new Set([...wanted.keys(), ...held.keys()])) {
      const own = RUST_OWN_LINTS.find((entry) => {
        return entry.example === folder && entry.group === group && entry.lint === lint;
      });
      const setting = wanted.get(lint) ?? (own && `${own.level}, priority ${own.priority}`);
      if (held.get(lint) !== setting) {
        problems.push(
          `[lints.${group}] lint ${lint}: ${held.get(lint) ?? 'missing'}, ${wanted.has(lint) || !own ? "the side's" : "the example's"} ${setting ?? 'absent'}`
        );
      }
    }
  }
  return problems;
};

// ── Judge ─────────────────────────────────────────────────────────────────────

// the problems of one example, `folder` its path from the root and `paths` its files' paths from
// it: `read(path)` gives the text of one of its files, by its path from the folder, or undefined;
// `expected` holds what beadc prints and writes (`wrappers`, `init`: maps of a file's name to its
// text; `generated`: a map of a half's folder to the lines its service's init writes for its
// generated code) and what the sides hold (`dotnet`: a map of a copy's name to its text; `oxfmt` and
// `packageJson`, the TypeScript side's texts; `rustfmt` and `cargo`, the Rust side's texts)
export const judgeExample = ({ folder, paths, read, expected }) => {
  const problems = [];
  const name = folder.split('/').at(-1);
  const problem = (path, what) => {
    problems.push(`${folder}/${path}: ${what}`);
  };
  const has = (half) => {
    return paths.some((path) => {
      return path.startsWith(`${half}/`);
    });
  };
  if (!NAME.test(name)) {
    problems.push(
      `${folder}: ${name} is no name beadc init takes, a lower-case letter, then lower-case letters, digits and _`
    );
  }
  for (const wrapper of WRAPPERS) {
    if (read(wrapper) !== expected.wrappers.get(wrapper)) {
      problem(wrapper, `not what beadc wrapper ${wrapper} prints`);
    }
  }
  if (read('buf.yaml') !== expected.init.get('buf.yaml')) {
    problem('buf.yaml', 'not the buf.yaml beadc init writes');
  }
  for (const file of GIT_FILES) {
    for (const line of missingLines(expected.init.get(file) ?? '', read(file))) {
      problem(file, `no line ${line}, which beadc init writes`);
    }
  }
  for (const [half, language] of HALVES) {
    if (!has(half)) {
      continue;
    }
    const wanted = (expected.generated.get(half) ?? []).map((line) => {
      return `${half}/${line}`;
    });
    for (const line of missingLines(wanted.join('\n'), read('.gitattributes'))) {
      problem('.gitattributes', `no line ${line}, which a ${language} service's init writes`);
    }
  }
  if (has('dotnet')) {
    for (const copy of DOTNET_COPIES) {
      if (read(`dotnet/${copy}`) !== expected.dotnet.get(copy)) {
        problem(`dotnet/${copy}`, `not implementations/dotnet/${copy}, byte for byte`);
      }
    }
  }
  if (has('rust')) {
    if (read('rust/rustfmt.toml') !== expected.rustfmt) {
      problem('rust/rustfmt.toml', 'not implementations/rust/rustfmt.toml, byte for byte');
    }
    for (const difference of lintDifferences(read('rust/Cargo.toml'), expected.cargo, { folder })) {
      problem('rust/Cargo.toml', difference);
    }
  }
  if (has('typescript')) {
    const oxfmt = read('typescript/.oxfmtrc.json');
    const manifest = read('typescript/package.json');
    if (oxfmt === undefined) {
      problem('typescript/.oxfmtrc.json', 'missing: oxfmt would format the half by its defaults');
    } else {
      for (const difference of optionDifferences(parseJsonc(oxfmt), parseJsonc(expected.oxfmt))) {
        problem(
          'typescript/.oxfmtrc.json',
          `${difference} (implementations/typescript/.oxfmtrc.json)`
        );
      }
    }
    if (manifest !== undefined) {
      for (const difference of descriptorDifferences(
        JSON.parse(manifest),
        JSON.parse(expected.packageJson)
      )) {
        problem(
          'typescript/package.json',
          `${difference} (implementations/typescript/package.json)`
        );
      }
    }
  }
  return problems;
};

// ── Versions ──────────────────────────────────────────────────────────────────

// the problems of the dependencies' table a service's init writes, held to the sides' floors:
// `versions` the table's three records, `sources` the texts of the TypeScript side's
// `package.json` (`packageJson`), `protoc.json` (`protoc`), `protoc-gen-buffa.json` (`buffa`), the
// C# side's `Directory.Build.props` (`dotnetProps`) and the Rust workspace's `Cargo.toml` (`cargo`)
export const versionDifferences = (versions, sources) => {
  const side = JSON.parse(sources.packageJson);
  const protoc = JSON.parse(sources.protoc);
  const buffa = JSON.parse(sources.buffa);
  const framework = /<TargetFramework>([^<]+)<\/TargetFramework>/.exec(sources.dotnetProps)?.[1];
  const workspace = (key) => {
    return new RegExp(`^${key} = "([^"]+)"`, 'm').exec(sources.cargo)?.[1];
  };
  const tokio = /^tokio = \{ version = "(\d+)\./m.exec(sources.cargo)?.[1];
  const alias = side.devDependencies?.['typescript-7'];
  const typescript = alias?.startsWith('npm:typescript@')
    ? `^${alias.slice('npm:typescript@'.length)}`
    : alias;
  const { TYPESCRIPT_VERSIONS: ts, CSHARP_VERSIONS: cs, RUST_VERSIONS: rs } = versions;
  const manifest = 'implementations/typescript/package.json';
  const held = [
    ['typescript', ts.typescript, typescript, `${manifest}'s typescript-7, as a caret range`],
    ['nodeTypes', ts.nodeTypes, side.devDependencies?.['@types/node'], `${manifest}'s @types/node`],
    [
      'protobuf',
      ts.protobuf,
      side.peerDependencies?.['@bufbuild/protobuf'],
      `${manifest}'s peer @bufbuild/protobuf`,
    ],
    ['ws', ts.ws, side.peerDependencies?.ws, `${manifest}'s peer ws`],
    ['wsTypes', ts.wsTypes, side.devDependencies?.['@types/ws'], `${manifest}'s @types/ws`],
    ['undici', ts.undici, side.peerDependencies?.undici, `${manifest}'s peer undici`],
    ['mqtt', ts.mqtt, side.peerDependencies?.mqtt, `${manifest}'s peer mqtt`],
    ['rhea', ts.rhea, side.peerDependencies?.rhea, `${manifest}'s peer rhea`],
    ['node', ts.node, side.engines?.node, `${manifest}'s engines.node`],
    [
      'framework',
      cs.framework,
      framework,
      "implementations/dotnet/Directory.Build.props's TargetFramework",
    ],
    [
      'googleProtobuf',
      cs.googleProtobuf,
      protoc.googleProtobuf,
      "builder/protoc.json's googleProtobuf",
    ],
    [
      'rustVersion',
      rs.rustVersion,
      workspace('rust-version'),
      "implementations/rust/Cargo.toml's rust-version",
    ],
    ['edition', rs.edition, workspace('edition'), "implementations/rust/Cargo.toml's edition"],
    ['tokio', rs.tokio, tokio, "implementations/rust/Cargo.toml's tokio, its major"],
    ['buffa', rs.buffa, buffa.buffa, "builder/protoc-gen-buffa.json's buffa"],
  ];
  return held.flatMap(([key, mine, theirs, source]) => {
    return mine === theirs ? [] : [`${VERSIONS}: ${key} ${mine}, ${source} ${theirs}`];
  });
};

// the version `lock`, a yarn.lock, resolves `name` to under `descriptor`
const resolvedIn = (lock, name, descriptor) => {
  const key = `${name}@${descriptor.startsWith('npm:') ? '' : 'npm:'}${descriptor}`;
  let isEntry = false;
  for (const line of lock.split(/\r?\n/)) {
    if (line.startsWith('"')) {
      isEntry = line.slice(1, line.lastIndexOf('"')).split(', ').includes(key);
    } else if (isEntry && line.startsWith('  version: ')) {
      return line.slice('  version: '.length);
    }
  }
  return undefined;
};

// the problems of the TypeScript side's peers: `packageJson`, `lock` and `readme` the texts of its
// `package.json`, its `yarn.lock` and its README
export const peerDifferences = ({ packageJson, lock, readme }) => {
  const folder = 'implementations/typescript';
  const side = JSON.parse(packageJson);
  return Object.entries(side.peerDependencies ?? {}).flatMap(([name, range]) => {
    const descriptor = side.devDependencies?.[name];
    const tested = descriptor === undefined ? undefined : resolvedIn(lock, name, descriptor);
    if (tested === undefined) {
      return [
        `${folder}/package.json: the peer ${name} is no devDependency its yarn.lock resolves`,
      ];
    }
    const problems =
      range === `^${tested}`
        ? []
        : [
            `${folder}/package.json: the peer ${name} ${range}, its tests run ${tested}: ^${tested}`,
          ];
    for (const [, named] of readme.matchAll(new RegExp(`\`${name}@(\\^[^\`]*)\``, 'g'))) {
      if (named !== range) {
        problems.push(`${folder}/README.md: ${name}@${named}, its peer ${range}`);
      }
    }
    return problems;
  });
};

// ── Main ──────────────────────────────────────────────────────────────────────

const CLI = 'builder/src/cli.ts';

// what beadc prints for `args`, run on Node from builder/src in `cwd`
const beadc = (root, args, cwd = root) => {
  const run = spawnSync(process.execPath, [join(root, CLI), ...args], { cwd, encoding: 'utf8' });
  if (run.status !== 0) {
    throw new Error(`beadc ${args.join(' ')}: exit ${run.status}\n${run.stderr}`);
  }
  return run.stdout;
};

// the examples' folders, from what git lists under examples/, tracked or not yet, ignored left out
export const foldersOf = (paths) => {
  return [
    ...new Set(
      paths
        .map((path) => {
          return path.split('/');
        })
        .filter((parts) => {
          return parts[0] === 'examples' && parts.length > 2;
        })
        .map((parts) => {
          return `examples/${parts[1]}`;
        })
    ),
  ].sort();
};

// the problems of every example of the tree at `root`
export const checkExamples = (root) => {
  const listed = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'examples'],
    {
      cwd: root,
      encoding: 'utf8',
    }
  )
    .split('\0')
    .filter((path) => {
      return path !== '';
    });
  const readAt = (path) => {
    const absolute = join(root, path);
    return existsSync(absolute) ? readFileSync(absolute, 'utf8') : undefined;
  };
  const folders = foldersOf(listed);
  const wrappers = new Map(
    WRAPPERS.map((wrapper) => {
      return [wrapper, beadc(root, ['wrapper', wrapper])];
    })
  );
  const dotnet = new Map(
    DOTNET_COPIES.map((copy) => {
      return [copy, readAt(`implementations/dotnet/${copy}`)];
    })
  );
  const problems = folders.flatMap((folder) => {
    const name = folder.split('/').at(-1);
    // init writes into the folder it runs in: a fresh one, removed after
    const scratch = mkdtempSync(join(tmpdir(), 'bead-examples-'));
    let init;
    const generated = new Map();
    try {
      if (NAME.test(name)) {
        beadc(root, ['init', name], scratch);
      }
      init = new Map(
        ['buf.yaml', ...GIT_FILES].map((file) => {
          const path = join(scratch, file);
          return [file, existsSync(path) ? readFileSync(path, 'utf8') : undefined];
        })
      );
      // * each half's service, its init in a folder of its own: the line of its generated code
      for (const [half, language] of HALVES) {
        const held = listed.some((path) => {
          return path.startsWith(`${folder}/${half}/`);
        });
        if (!NAME.test(name) || !held) {
          continue;
        }
        const service = join(scratch, half);
        mkdirSync(service);
        beadc(root, ['init', name, '--language', language, '--server', 'websocket'], service);
        const config = readFileSync(join(service, 'beadc.yaml'), 'utf8');
        const out = /^\s+out: (\S+)$/m.exec(config)?.[1];
        generated.set(
          half,
          linesOf(readFileSync(join(service, '.gitattributes'), 'utf8')).filter((line) => {
            return out !== undefined && line.startsWith(`${out}/`);
          })
        );
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    return judgeExample({
      folder,
      paths: listed
        .filter((path) => {
          return path.startsWith(`${folder}/`);
        })
        .map((path) => {
          return path.slice(folder.length + 1);
        }),
      read: (path) => {
        return readAt(`${folder}/${path}`);
      },
      expected: {
        wrappers,
        init,
        generated,
        dotnet,
        rustfmt: readAt('implementations/rust/rustfmt.toml'),
        cargo: readAt('implementations/rust/Cargo.toml'),
        oxfmt: readAt('implementations/typescript/.oxfmtrc.json'),
        packageJson: readAt('implementations/typescript/package.json'),
      },
    });
  });
  return { folders, problems };
};

// the problems of the dependencies' table, read as Node strips its types, and of the TypeScript
// side's peers, of the tree at `root`
export const checkVersions = async (root) => {
  const versions = await import(pathToFileURL(join(root, VERSIONS)).href);
  const text = (path) => {
    return readFileSync(join(root, path), 'utf8');
  };
  const packageJson = text('implementations/typescript/package.json');
  return [
    ...versionDifferences(versions, {
      packageJson,
      protoc: text('builder/protoc.json'),
      buffa: text('builder/protoc-gen-buffa.json'),
      dotnetProps: text('implementations/dotnet/Directory.Build.props'),
      cargo: text('implementations/rust/Cargo.toml'),
    }),
    ...peerDifferences({
      packageJson,
      lock: text('implementations/typescript/yarn.lock'),
      readme: text('implementations/typescript/README.md'),
    }),
  ];
};

if (import.meta.main) {
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const examples = checkExamples(root);
  const { folders } = examples;
  const problems = [...examples.problems, ...(await checkVersions(root))];
  for (const problem of problems) {
    console.error(`examples: ${problem}`);
  }
  if (problems.length > 0) {
    console.error(`examples: ${problems.length} problem(s) in ${folders.join(', ')}`);
    process.exit(1);
  }
  console.log(
    `examples: ${folders.length === 0 ? 'none' : folders.join(', ')}, each held to its source`
  );
}
