#!/usr/bin/env node
// The projects `beadc init` writes, as a consumer gets them (decision 0058), over the rows of
// `tools/init-rows.json` that have landed. Each row is written from an empty folder through beadc on
// Node, held by `generate --check`, resolved once, and held by its language's gates under its lock.
// Then each row's client runs against each row's server on its contract, over each transport both
// hold, a row of both sides against itself among them. Each run checks what the client answers and
// what the server reports. On Linux each server is stopped by SIGTERM and exits 0 within 15 s.
// Windows gives a child no SIGTERM, so there the harness ends a server's process.
//
// Bead's libraries come from the working tree, the release's way:
//
// - the TypeScript tarball, packed by `yarn pack`, in each project's `bead-release/`;
// - the C# side's packages, each project of `implementations/dotnet/src` packed, in each project's
//   `bead-release/`, restored into a NuGet folder of the run's own, so a released package of the
//   same version never shadows them;
// - the Rust crates by the release's git tag, from a bare repository of the run's own that holds one
//   commit of the working tree under that tag. Git's `insteadOf` sends the tag's URL there for the
//   run alone, so Bead is never fetched from the network.
//
// The first resolution is unlocked and dated:
//
// - npm takes no version published past the commit's date less Yarn's npmMinimalAgeGate, 3 days;
// - Cargo's lock is seeded from the Rust side's, and `cargo fetch` keeps each locked version the
//   manifest allows;
// - NuGet's references are exact.
//
// Row 1, inited again with the same flags, writes nothing, and git sees no change.
//
//   node tools/check-init.mjs [<row>…] [--work <folder>]   the rows named, or every row landed
//   node tools/check-init.mjs --rows                       the rows themselves, a 2-way covering set
//
// From the repository's root, once `builder/` and `implementations/typescript` are installed, with
// BEADC_PROTOC, and BEADC_PROTOC_GEN_BUFFA for a Rust row, in the environment, as builder/README.md's
// tools fetch them; the C# SDK and the Rust toolchain on the path for their rows. The projects go
// under `--work`, or a new folder of the system's temporary one, taken out once every row passed.
// Exit 1 on a failure, each named with the log it left; 2 on an argument it does not take.

import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  brokenOf,
  draw,
  isServed,
  readInput,
  ROWS_FILE,
  runsOf,
  uncoveredOf,
} from './init-rows.mjs';

export const ROOT = resolve(import.meta.dirname, '..');

const WINDOWS = process.platform === 'win32';

// ── Rows ───────────────────────────────────────────────────────────────────────

// the name each contract's rows init: A's is init's own, B's hello's
export const NAMES = Object.freeze({ A: 'demo', B: 'hello' });

// what `some` selects on each contract, by 0048's selectors
export const SOME = Object.freeze({ A: ['Demo/echo'], B: ['Hello/sayHello', 'Hello/askName'] });

// the version contract B's own beadc.yaml states, which a service's source.contract takes
export const B_VERSION = '1.0.0';

// the row inited again with the same flags, which then writes nothing
export const AGAIN = 1;

// ! init's own keys, builder/src/init/init.ts's KEYS: the key a transport of a kind takes in
// beadc.yaml, which names its variables and the line its address is printed on
export const KEYS = Object.freeze({
  websocket: 'webSocket',
  http: 'http',
  mqtt: 'mqtt',
  amqp: 'amqp',
});

const LANGUAGES = Object.freeze({ typescript: 'TypeScript', csharp: 'C#', rust: 'Rust' });

// a row in words, for its lines
export const titleOf = (row, number) => {
  return `row ${String(number)}, ${LANGUAGES[row.language]} ${row.side} over ${row.transports.join(', ')}, ${row.layout}, contract ${row.contract}`;
};

// the flags init takes for a row, after its name
export const flagsOf = (row) => {
  const kinds = row.transports.join(',');
  const flags = ['--language', row.language];

  if (row.side !== 'client') {
    flags.push('--server', kinds);
  }
  if (row.side !== 'server') {
    flags.push('--client', kinds);
  }
  if (row.gateway === 'yes') {
    flags.push('--gateway');
  }
  flags.push('--layout', row.layout);
  if (row.contract === 'B') {
    flags.push('--contract', 'contract');
  }
  if (row.subset === 'some') {
    for (const selector of SOME[row.contract]) {
      flags.push('--procedure', selector);
    }
  }

  return flags;
};

// the rows to run, by number: those asked, or every row landed; a row unknown or ahead refused
export const selectedOf = (input, asked) => {
  const numbers =
    asked.length > 0
      ? asked
      : input.rows.flatMap((row, index) => {
          return row.step <= input.landed ? [index + 1] : [];
        });

  for (const number of numbers) {
    const row = input.rows[number - 1];

    if (row === undefined) {
      throw new UsageError(`${ROWS_FILE} holds no row ${String(number)}`);
    }
    if (row.step > input.landed) {
      throw new UsageError(
        `row ${String(number)} lands at step ${String(row.step)}; the rows landed are step ${String(input.landed)}'s and those before`
      );
    }
  }

  return [...new Set(numbers)].sort((first, second) => {
    return first - second;
  });
};

// ── The rows themselves ────────────────────────────────────────────────────────

// what the committed rows lack: a constraint a row breaks, the seeds not first, a pair of two
// factors' levels no row covers, a client alone no row serves, or rows other than those drawn
export const rowProblemsOf = (input) => {
  const problems = [];

  input.rows.forEach((row, index) => {
    for (const broken of brokenOf(row, input)) {
      problems.push(`row ${String(index + 1)} breaks: ${broken}`);
    }
    if (!isServed(row, input.rows)) {
      problems.push(`row ${String(index + 1)}, a client alone, is served by no row`);
    }
  });
  input.seeds.forEach((seed, index) => {
    const row = input.rows[index];

    if (
      row === undefined ||
      Object.keys(input.factors).some((factor) => {
        return JSON.stringify(row[factor]) !== JSON.stringify(seed[factor]);
      })
    ) {
      problems.push(`row ${String(index + 1)} is not seed ${String(index + 1)}`);
    }
  });
  for (const pair of uncoveredOf(input.rows, input)) {
    problems.push(`no row covers ${pair}`);
  }
  if (problems.length === 0) {
    const drawn = draw(input);

    if (JSON.stringify(drawn) !== JSON.stringify(input.rows)) {
      problems.push('the rows are not the ones the input draws: node tools/init-rows.mjs');
    }
  }

  return problems;
};

// ── What a run shows ───────────────────────────────────────────────────────────

// the lines a client writes, each matched whole: on A, Echo answering the text bead its client
// sends it, so the text crossed both ways; on B, sayHello failing as a resolver not written yet does, and countDown
// refused by the hook not written yet, where the client calls it
// TODO: what a server of a subset answers for a procedure outside it (spec 9.11), with the rows of
// steps 5 and 6
export const answersOf = (client) => {
  if (client.contract === 'A') {
    return [/^echo: bead$/u];
  }

  return [
    /^sayHello: .*PROCEDURE_FAILED$/u,
    ...(client.subset === 'all'
      ? [/^countDown: .*ACCESS_DENIED: the hook greeted is not written yet$/u]
      : []),
  ];
};

// what a server reports of a run, on its standard error: on B, sayHello's resolver not written yet
export const reportsOf = (server) => {
  return server.contract === 'B' ? [/TODO: answer sayHello/u] : [];
};

// how many lines of `text` a report matches
export const reportsIn = (text, reports) => {
  return text.split(/\r?\n/u).filter((line) => {
    return reports.some((pattern) => {
      return pattern.test(line);
    });
  }).length;
};

// the line a server prints once a transport of a kind listens
export const listeningOf = (kind) => {
  return new RegExp(`^${KEYS[kind]} listens at `, 'u');
};

// whether every pattern matches a line of `text`
export const showsAll = (text, patterns) => {
  const lines = text.split(/\r?\n/u);

  return patterns.every((pattern) => {
    return lines.some((line) => {
      return pattern.test(line);
    });
  });
};

// a key in upper snake case, as init names its variables: `webSocket` gives `WEB_SOCKET`
const upperOf = (key) => {
  return key.replace(/([a-z0-9])([A-Z])/gu, '$1_$2').toUpperCase();
};

// the variables a row's process takes: each server transport listening on its port of `listen`,
// each client transport connecting to its port of `connect`, both on the loopback
export const variablesOf = (row, ports) => {
  const variables = {};

  if (row.side !== 'client') {
    for (const kind of row.transports) {
      const upper = upperOf(KEYS[kind]);

      variables[`BEAD_${upper}_LISTEN_HOST`] = '127.0.0.1';
      variables[`BEAD_${upper}_LISTEN_PORT`] = String(ports.listen[kind]);
    }
  }
  if (row.side !== 'server') {
    for (const kind of row.transports) {
      const upper = upperOf(KEYS[kind]);

      // TODO: a client of a transport its server lacks, with the rows of steps 5 and 6
      if (ports.connect[kind] === undefined) {
        throw new Error(`no server port for the ${kind} client`);
      }
      variables[`BEAD_${upper}_HOST`] = '127.0.0.1';
      variables[`BEAD_${upper}_PORT`] = String(ports.connect[kind]);
    }
  }

  return variables;
};

// ── Resolution ─────────────────────────────────────────────────────────────────

// ! the days npm's --before goes back: Yarn's npmMinimalAgeGate, which each side's .yarnrc.yml sets,
// so every floor init writes, each a side's own, has passed it; a test holds the two equal
export const COOLED_DAYS = 3;

// a date less COOLED_DAYS days, as npm's --before reads one
export const cooledOf = (date) => {
  return new Date(Date.parse(date) - COOLED_DAYS * 24 * 60 * 60 * 1000).toISOString();
};

// the `#<commit>` the lock's Bead crate is resolved at, or undefined where the lock holds none
export const lockedCommitOf = (lock) => {
  const block = lock.split(/\r?\n\[\[package\]\]\r?\n/u).find((each) => {
    return /^name = "francisdesjardins-bead"\r?$/mu.test(each);
  });
  const source = block && /^source = "git\+[^"#]*#([0-9a-f]+)"\r?$/mu.exec(block);

  return source ? source[1] : undefined;
};

// the version each part states: beadc's, which init writes, then each side's
export const versionsOf = (root) => {
  const json = (path) => {
    return JSON.parse(readFileSync(join(root, path), 'utf8')).version;
  };
  const props = readFileSync(join(root, 'implementations/dotnet/Directory.Build.props'), 'utf8');
  const cargo = readFileSync(join(root, 'implementations/rust/Cargo.toml'), 'utf8');

  return {
    beadc: json('builder/package.json'),
    typescript: json('implementations/typescript/package.json'),
    csharp: /<Version>([^<]+)<\/Version>/u.exec(props)?.[1],
    rust: /^\[workspace\.package\][^[]*?^version = "([^"]+)"/mu.exec(cargo)?.[1],
  };
};

// ── Commands ───────────────────────────────────────────────────────────────────

class UsageError extends Error {}

// a step that failed, with the log it left
class StepError extends Error {
  constructor(message, log) {
    super(message);
    this.log = log;
  }
}

const git = (cwd, args, env = process.env) => {
  const result = spawnSync('git', args, { cwd, env, encoding: 'utf8' });

  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')}: ${result.stderr.trim()}`);
  }

  return result.stdout;
};

// npm's own script, run by this Node: npm.cmd on Windows takes a shell
const npmOf = () => {
  const prefix = WINDOWS ? dirname(process.execPath) : join(dirname(process.execPath), '..', 'lib');
  const cli = join(prefix, 'node_modules', 'npm', 'bin', 'npm-cli.js');

  if (!existsSync(cli)) {
    throw new Error(`no npm beside this Node, at ${cli}`);
  }

  return [process.execPath, cli];
};

// a command run to its end, its output in `log`; it fails as a StepError
const runTo = (log, command, args, options) => {
  mkdirSync(dirname(log), { recursive: true });

  const descriptor = openSync(log, 'w');
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ['ignore', descriptor, descriptor],
  });

  closeSync(descriptor);
  if (result.error !== undefined) {
    throw new StepError(`${command} could not start: ${result.error.message}`, log);
  }
  if (result.status !== 0) {
    throw new StepError(`${[command, ...args].join(' ')} exited ${String(result.status)}`, log);
  }

  return readFileSync(log, 'utf8');
};

// the last lines of a log, indented
const tailOf = (log, count = 40) => {
  if (!existsSync(log)) {
    return '';
  }

  return readFileSync(log, 'utf8')
    .split(/\r?\n/u)
    .slice(-count)
    .map((line) => {
      return `    ${line}`;
    })
    .join('\n');
};

// ── Release ────────────────────────────────────────────────────────────────────

// the C# SDK's environment: no MSBuild node, MSBuild server or compiler server left running after a
// command, MSBuild reading the environment as its properties
const DOTNET_ENV = {
  ...process.env,
  MSBUILDDISABLENODEREUSE: '1',
  DOTNET_CLI_USE_MSBUILD_SERVER: '0',
  UseSharedCompilation: 'false',
};

// the TypeScript tarball, as a release packs it, under `release`
const packTypeScript = (root, release, version, logs) => {
  const folder = join(root, 'implementations/typescript');
  const manager = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')).packageManager;
  const yarn = join(folder, '.yarn', 'releases', `yarn-${manager.split('@')[1]}.cjs`);
  const tarball = join(release, `francisdesjardins-bead-${version}.tgz`);

  if (!existsSync(join(folder, 'node_modules'))) {
    throw new Error('implementations/typescript is not installed: yarn install --immutable there');
  }
  runTo(join(logs, 'pack-typescript.log'), process.execPath, [yarn, 'pack', '--out', tarball], {
    cwd: folder,
    env: process.env,
  });

  return tarball;
};

// each C# package, as a release packs it, under `release`
const packCSharp = (root, release, logs) => {
  const folder = join(root, 'implementations/dotnet');
  const out = join(release, 'nupkg');
  const projects = readdirSync(join(folder, 'src'), { withFileTypes: true }).flatMap((entry) => {
    const project = join('src', entry.name, `${entry.name}.csproj`);

    return entry.isDirectory() && existsSync(join(folder, project)) ? [project] : [];
  });

  for (const project of projects) {
    runTo(
      join(logs, `pack-${project.split(/[\\/]/u)[1]}.log`),
      'dotnet',
      ['pack', project, '-c', 'Release', '-o', out, '-p:RestoreLockedMode=true', '-nologo'],
      { cwd: folder, env: DOTNET_ENV }
    );
  }

  return out;
};

// a bare repository of the run's own holding one commit of the working tree, every file git does
// not ignore, under the release's tag. Its objects are written into it alone, the repository's own
// read through git's alternates, and the commit is made through an index of its own: the
// repository's index, refs and objects stay as they were
const mirrorRust = (root, work, version) => {
  const mirror = join(work, 'bead.git');
  const objects = git(root, [
    'rev-parse',
    '--path-format=absolute',
    '--git-path',
    'objects',
  ]).trim();

  git(work, ['init', '--bare', '--quiet', mirror]);
  writeFileSync(join(mirror, 'objects', 'info', 'alternates'), `${objects}\n`);

  const env = {
    ...process.env,
    GIT_INDEX_FILE: join(work, 'bead.index'),
    GIT_OBJECT_DIRECTORY: join(mirror, 'objects'),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: objects,
    GIT_AUTHOR_NAME: 'check-init',
    GIT_AUTHOR_EMAIL: 'check-init@localhost',
    GIT_COMMITTER_NAME: 'check-init',
    GIT_COMMITTER_EMAIL: 'check-init@localhost',
  };

  git(root, ['read-tree', 'HEAD'], env);
  git(root, ['add', '--all'], env);

  const tree = git(root, ['write-tree'], env).trim();
  const commit = git(
    root,
    ['commit-tree', tree, '-m', `the working tree, as Bead v${version}'s tag`],
    env
  ).trim();

  git(work, ['--git-dir', mirror, 'update-ref', `refs/tags/v${version}`, commit]);

  return { url: pathToFileURL(mirror).href, commit };
};

// where init's Rust manifests take Bead from, builder/src/init/versions.ts's BEAD_GIT
const beadGitOf = (root) => {
  const text = readFileSync(join(root, 'builder/src/init/versions.ts'), 'utf8');
  const found = /export const BEAD_GIT = '([^']+)'/u.exec(text);

  if (!found) {
    throw new Error('builder/src/init/versions.ts states no BEAD_GIT');
  }

  return found[1];
};

// the Rust toolchain the side pins, unless the caller names one
const toolchainOf = (root) => {
  const text = readFileSync(join(root, 'implementations/rust/rust-toolchain.toml'), 'utf8');

  return /^channel = "([^"]+)"$/mu.exec(text)?.[1];
};

// ── Projects ───────────────────────────────────────────────────────────────────

// contract B brought in as a team brings one: hello's .proto under contract/proto, and the
// beadc.yaml the contract's init writes, at B_VERSION
const contractOf = (root, folder, version) => {
  cpSync(join(root, 'examples/hello/proto'), join(folder, 'contract', 'proto'), {
    recursive: true,
  });
  writeFileSync(
    join(folder, 'contract', 'beadc.yaml'),
    [
      'version: 1',
      'init:',
      `  beadc: ${version}`,
      `  name: ${NAMES.B}`,
      'contract:',
      `  version: ${B_VERSION}`,
      'source:',
      '  proto: [proto]',
      `blueprint: gen/${NAMES.B}.blueprint.json`,
      'clean: true',
      '',
    ].join('\n')
  );
};

// the command that runs a row's built project
const commandOf = (row, folder) => {
  if (row.language === 'typescript') {
    return [process.execPath, ['--env-file-if-exists=.env', 'src/main.ts']];
  }
  if (row.language === 'csharp') {
    const project = readdirSync(folder).find((name) => {
      return name.endsWith('.csproj');
    });
    const debug = join(folder, 'bin', 'Debug');
    const framework = readdirSync(debug)[0];

    return ['dotnet', [join(debug, framework, `${project.slice(0, -'.csproj'.length)}.dll`)]];
  }

  return [join(folder, 'target', 'debug', `${NAMES[row.contract]}${WINDOWS ? '.exe' : ''}`), []];
};

// a row from an empty folder to a project its gates passed: init, generate --check, Bead's
// libraries, the first resolution, the gates; row AGAIN inited a second time
const prepare = (context, row, number) => {
  const { root, work, version, logs } = context;
  const folder = join(work, `row-${String(number)}`);
  const cli = join(root, 'builder', 'src', 'cli.ts');
  const name = NAMES[row.contract];
  const log = (step) => {
    return join(logs, `row-${String(number)}-${step}.log`);
  };
  const say = (step, started) => {
    console.log(
      `init: row ${String(number)}: ${step}, ${((Date.now() - started) / 1000).toFixed(1)} s`
    );
  };
  const timed = (step, action) => {
    const started = Date.now();
    const result = action();

    say(step, started);

    return result;
  };
  const env = context.envOf(row);

  mkdirSync(folder, { recursive: true });
  if (row.contract === 'B') {
    contractOf(root, folder, version);
  }
  timed('init', () => {
    return runTo(log('init'), process.execPath, [cli, 'init', name, ...flagsOf(row)], {
      cwd: folder,
      env,
    });
  });
  timed('generate --check', () => {
    return runTo(log('generate'), process.execPath, [cli, 'generate', '--check'], {
      cwd: folder,
      env,
    });
  });
  if (row.language === 'typescript') {
    mkdirSync(join(folder, 'bead-release'));
    cpSync(
      context.tarball(),
      join(folder, 'bead-release', `francisdesjardins-bead-${version}.tgz`)
    );

    const npm = npmOf();

    timed('npm install, dated', () => {
      return runTo(
        log('resolve'),
        npm[0],
        [npm[1], 'install', `--before=${context.before}`, '--no-audit', '--no-fund'],
        { cwd: folder, env }
      );
    });
    timed('tsc --noEmit', () => {
      return runTo(log('gates'), npm[0], [npm[1], 'run', 'check'], { cwd: folder, env });
    });
  } else if (row.language === 'csharp') {
    mkdirSync(join(folder, 'bead-release'));
    for (const each of readdirSync(context.nupkg())) {
      cpSync(join(context.nupkg(), each), join(folder, 'bead-release', each));
    }
    timed('dotnet build', () => {
      return runTo(log('gates'), 'dotnet', ['build', '-nologo'], { cwd: folder, env });
    });
  } else {
    const mirror = context.mirror();

    cpSync(join(root, 'implementations/rust/Cargo.lock'), join(folder, 'Cargo.lock'));
    timed('cargo fetch, seeded', () => {
      return runTo(log('resolve'), 'cargo', ['fetch'], { cwd: folder, env });
    });

    const locked = lockedCommitOf(readFileSync(join(folder, 'Cargo.lock'), 'utf8'));

    if (locked !== mirror.commit) {
      throw new StepError(
        `Cargo.lock takes Bead at ${locked ?? 'no commit'}, not the working tree's ${mirror.commit}`,
        log('resolve')
      );
    }
    timed('cargo clippy, locked', () => {
      return runTo(
        log('gates'),
        'cargo',
        ['clippy', '--all-targets', '--locked', '--', '-D', 'warnings'],
        { cwd: folder, env }
      );
    });
    timed('cargo build, locked', () => {
      return runTo(log('build'), 'cargo', ['build', '--locked'], { cwd: folder, env });
    });
  }
  if (number === AGAIN) {
    timed('init again, nothing to add', () => {
      const identity = [
        '-c',
        'user.name=check-init',
        '-c',
        'user.email=check-init@localhost',
        '-c',
        'commit.gpgsign=false',
      ];

      git(folder, ['-c', 'init.defaultBranch=main', 'init', '--quiet']);
      git(folder, ['add', '--all']);
      git(folder, [...identity, 'commit', '--quiet', '--message', 'init']);

      const again = runTo(log('again'), process.execPath, [cli, 'init', name, ...flagsOf(row)], {
        cwd: folder,
        env,
      });
      const status = git(folder, ['status', '--porcelain']);

      if (!/^nothing to add$/mu.test(again)) {
        throw new StepError(
          'a second init with the same flags did not say nothing to add',
          log('again')
        );
      }
      if (status !== '') {
        throw new StepError(`a second init with the same flags changed:\n${status}`, log('again'));
      }
    });
  }

  return { row, number, folder, env, command: commandOf(row, folder) };
};

// ── Processes ──────────────────────────────────────────────────────────────────

// a process's start up to its addresses, or a client's up to its answers
export const START_MS = 60_000;

// each answer once its client started: past it, a call has outlived its timeout
export const ANSWER_MS = 30_000;

// a server's exit once SIGTERM reached it
export const STOP_MS = 15_000;

// a free port of the loopback, as the system gives one
const freePort = () => {
  return new Promise((resolvePort, reject) => {
    const server = createServer();

    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();

      server.close(() => {
        resolvePort(port);
      });
    });
  });
};

// a project's process, its output kept: `until` waits for a test of it, `ended` its end
const launch = (project, variables) => {
  const [command, args] = project.command;
  const child = spawn(command, args, {
    cwd: project.folder,
    env: { ...project.env, ...variables },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output = { stdout: '', stderr: '' };
  const listeners = new Set();
  const notify = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    output.stdout += chunk;
    notify();
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    output.stderr += chunk;
    notify();
  });

  const ended = new Promise((resolveEnd) => {
    child.on('error', (error) => {
      resolveEnd({ code: null, signal: null, error });
    });
    child.on('close', (code, signal) => {
      resolveEnd({ code, signal });
    });
  });
  let done = false;

  void ended.then(() => {
    done = true;
    notify();
  });

  // whether `test` holds of the output within `ms`; false once the process ended without
  const until = (test, ms) => {
    return new Promise((resolveUntil) => {
      const check = () => {
        if (test(output)) {
          finish(true);
        } else if (done) {
          finish(false);
        }
      };
      const timer = setTimeout(() => {
        finish(false);
      }, ms);
      const finish = (held) => {
        clearTimeout(timer);
        listeners.delete(check);
        resolveUntil(held);
      };

      listeners.add(check);
      check();
    });
  };

  // within `ms`, its end; undefined past it
  const endedWithin = (ms) => {
    let timer;

    return Promise.race([
      ended,
      new Promise((resolveLimit) => {
        timer = setTimeout(resolveLimit, ms, undefined);
      }),
    ]).finally(() => {
      clearTimeout(timer);
    });
  };

  return { child, output, until, endedWithin, isDone: () => done };
};

// a serving process stopped: on Linux by SIGTERM, exit 0 within STOP_MS; on Windows its process
// ended. What went wrong, or undefined
const stopped = async (process_) => {
  if (process_.isDone()) {
    return 'it had ended before its stop';
  }
  if (WINDOWS) {
    process_.child.kill();
    await process_.endedWithin(STOP_MS);

    return undefined;
  }
  process_.child.kill('SIGTERM');

  const end = await process_.endedWithin(STOP_MS);

  if (end === undefined) {
    process_.child.kill('SIGKILL');

    return `it did not exit within ${String(STOP_MS / 1000)} s of SIGTERM`;
  }

  return end.code === 0 ? undefined : `it exited ${String(end.code ?? end.signal)} after SIGTERM`;
};

// what a process wrote, indented, for a failure's line
const outputOf = (label, process_) => {
  return [
    `  ${label}'s standard output:`,
    ...process_.output.stdout.split(/\r?\n/u).map((line) => {
      return `    ${line}`;
    }),
    `  ${label}'s standard error:`,
    ...process_.output.stderr.split(/\r?\n/u).map((line) => {
      return `    ${line}`;
    }),
  ].join('\n');
};

// a process started and waited for until each of its server transports listens
const started = async (project, variables) => {
  const process_ = launch(project, variables);
  const listening =
    project.row.side === 'client'
      ? []
      : project.row.transports.map((kind) => {
          return listeningOf(kind);
        });
  const held = await process_.until(({ stdout }) => {
    return showsAll(stdout, listening);
  }, START_MS);

  return { process_, held };
};

// each row's client against each row's server: each server started once, its own client making its
// run; each other client then started against it. The failures, in words
const runAll = async (projects) => {
  const failures = [];
  const servers = projects.filter(({ row }) => {
    return row.side !== 'client';
  });
  const clients = projects.filter(({ row }) => {
    return row.side !== 'server';
  });

  for (const server of servers) {
    const ports = { listen: {}, connect: {} };

    for (const kind of server.row.transports) {
      ports.listen[kind] = await freePort();
    }
    ports.connect = server.row.side === 'both' ? ports.listen : {};

    const serving = await started(server, variablesOf(server.row, ports));
    const label = `row ${String(server.number)}'s server`;

    if (!serving.held) {
      failures.push(
        `${label} did not listen within ${String(START_MS / 1000)} s\n${outputOf(label, serving.process_)}`
      );
      await stopped(serving.process_);
      continue;
    }

    let reported = 0;

    for (const client of clients) {
      const transports = client.row.transports.filter((kind) => {
        return server.row.transports.includes(kind);
      });

      if (client.row.contract !== server.row.contract || transports.length === 0) {
        continue;
      }

      const run = `row ${String(client.number)}'s client against row ${String(server.number)}'s server over ${transports.join(', ')}`;
      const self = client === server;
      let calling = serving.process_;

      if (!self) {
        const own = { listen: {}, connect: ports.listen };

        for (const kind of client.row.side === 'both' ? client.row.transports : []) {
          own.listen[kind] = await freePort();
        }
        calling = (await started(client, variablesOf(client.row, own))).process_;
      }

      const answered = await calling.until(({ stdout }) => {
        return showsAll(stdout, answersOf(client.row));
      }, ANSWER_MS);
      const reports = reportsOf(server.row);
      const seen =
        reports.length === 0 ||
        (await serving.process_.until(({ stderr }) => {
          return reportsIn(stderr, reports) > reported;
        }, ANSWER_MS));
      const problems = [];

      if (!answered) {
        problems.push(`the client's answers did not come within ${String(ANSWER_MS / 1000)} s`);
      }
      if (!seen) {
        problems.push('the server did not report the resolver not written yet');
      }
      reported = reportsIn(serving.process_.output.stderr, reports);
      if (!self) {
        if (client.row.side === 'both') {
          const stop = await stopped(calling);

          if (stop !== undefined) {
            problems.push(`the client's process: ${stop}`);
          }
        } else {
          const end = await calling.endedWithin(STOP_MS);

          if (end === undefined || end.code !== 0) {
            problems.push(`the client alone did not exit 0 after its calls`);
            calling.child.kill();
          }
        }
      }
      if (problems.length > 0) {
        failures.push(
          `${run}: ${problems.join('; ')}\n${outputOf('the client', calling)}${self ? '' : `\n${outputOf('the server', serving.process_)}`}`
        );
      } else {
        console.log(`init: ${run}: ok`);
      }
    }

    const stop = await stopped(serving.process_);

    if (stop !== undefined) {
      failures.push(`${label}'s stop: ${stop}\n${outputOf(label, serving.process_)}`);
    } else {
      console.log(`init: ${label} ${WINDOWS ? 'ended' : 'stopped by SIGTERM, exit 0'}`);
    }
  }

  return failures;
};

// ── Command line ───────────────────────────────────────────────────────────────

// a count and its noun, in the plural but for one
const countOf = (count, noun) => {
  return `${String(count)} ${noun}${count === 1 ? '' : 's'}`;
};

// the arguments: the rows asked, the work folder, or --rows
export const argumentsOf = (args) => {
  const asked = [];
  let work;
  let rows = false;

  for (let index = 0; index < args.length; index += 1) {
    const each = args[index];

    if (each === '--rows') {
      rows = true;
    } else if (each === '--work') {
      work = args[index + 1];
      index += 1;
      if (work === undefined) {
        throw new UsageError('--work names a folder');
      }
    } else if (/^[1-9][0-9]*$/u.test(each)) {
      asked.push(Number(each));
    } else {
      throw new UsageError(`check-init takes row numbers, --work <folder> or --rows, not ${each}`);
    }
  }
  if (rows && (asked.length > 0 || work !== undefined)) {
    throw new UsageError('--rows takes nothing beside it');
  }

  return { asked, work, rows };
};

const main = async () => {
  const input = readInput(ROOT);
  const { asked, work: given, rows } = argumentsOf(process.argv.slice(2));

  if (rows) {
    const problems = rowProblemsOf(input);

    for (const problem of problems) {
      console.error(`init: ${problem}`);
    }
    if (problems.length > 0) {
      return 1;
    }
    const runs = runsOf(
      input.rows,
      input.rows.map((_, index) => {
        return index + 1;
      })
    );

    console.log(
      `init: ${String(input.rows.length)} rows cover every pair of two factors' levels, ${countOf(runs.length, 'run')}`
    );

    return 0;
  }

  const numbers = selectedOf(input, asked);
  const versions = versionsOf(ROOT);
  const differing = Object.entries(versions).filter(([, version]) => {
    return version !== versions.beadc;
  });

  if (differing.length > 0) {
    throw new Error(
      `beadc is ${versions.beadc}; ${differing
        .map(([part, version]) => {
          return `${part} is ${String(version)}`;
        })
        .join(', ')}`
    );
  }

  const version = versions.beadc;
  const work = given === undefined ? mkdtempSync(join(tmpdir(), 'bead-init-')) : resolve(given);
  const logs = join(work, 'logs');
  const release = join(work, 'release');

  mkdirSync(release, { recursive: true });
  console.log(`init: rows ${numbers.join(', ')} under ${work}`);

  const once = (make) => {
    let made;

    return () => {
      made ??= make();

      return made;
    };
  };
  const mirror = once(() => {
    return mirrorRust(ROOT, work, version);
  });
  const toolchain = process.env.RUSTUP_TOOLCHAIN ?? toolchainOf(ROOT);
  const context = {
    root: ROOT,
    work,
    version,
    logs,
    before: cooledOf(git(ROOT, ['log', '-1', '--format=%cI', 'HEAD']).trim()),
    tarball: once(() => {
      return packTypeScript(ROOT, release, version, logs);
    }),
    nupkg: once(() => {
      return packCSharp(ROOT, release, logs);
    }),
    mirror,
    envOf: (row) => {
      if (row.language === 'csharp') {
        return { ...DOTNET_ENV, NUGET_PACKAGES: join(work, 'nuget-packages') };
      }
      if (row.language === 'rust') {
        const { url } = mirror();

        return {
          ...process.env,
          RUSTUP_TOOLCHAIN: toolchain,
          CARGO_TARGET_DIR: join(work, `row-${String(input.rows.indexOf(row) + 1)}`, 'target'),
          CARGO_NET_GIT_FETCH_WITH_CLI: 'true',
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: `url.${url}.insteadOf`,
          GIT_CONFIG_VALUE_0: beadGitOf(ROOT),
        };
      }

      return process.env;
    },
  };
  const projects = [];
  const failures = [];

  for (const number of numbers) {
    const row = input.rows[number - 1];

    console.log(`init: ${titleOf(row, number)}`);
    try {
      projects.push(prepare(context, row, number));
    } catch (error) {
      const log = error instanceof StepError ? `, ${error.log}:\n${tailOf(error.log)}` : '';

      failures.push(`${titleOf(row, number)}: ${error.message}${log}`);
    }
  }
  failures.push(...(await runAll(projects)));
  for (const failure of failures) {
    console.error(`init: FAIL ${failure}`);
  }
  if (failures.length > 0) {
    console.error(
      `init: ${countOf(failures.length, 'failure')}; the projects and logs are under ${work}`
    );

    return 1;
  }
  const runs = runsOf(
    numbers.map((number) => {
      return input.rows[number - 1];
    }),
    numbers
  );

  console.log(
    `init: ${countOf(numbers.length, 'row')} written, held, resolved, gated and run, ${numbers.join(', ')}; ${countOf(runs.length, 'run')}`
  );
  if (given === undefined) {
    try {
      rmSync(work, { recursive: true, force: true });
    } catch (error) {
      console.error(`init: ${work} not taken out: ${error.message}`);
    }
  }

  return 0;
};

if (import.meta.main) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(`init: ${error.message}`);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  }
}
