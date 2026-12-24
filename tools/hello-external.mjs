#!/usr/bin/env node
// hello's three halves with the messages each project's own build writes, `messages: external`, held
// to hello itself (decision 0022). examples/hello shows one output a language, its messages beadc's;
// this proves the other mode end to end, over hello's own `.proto`, resolvers, server and client.
//
//   node tools/hello-external.mjs build                             the three halves
//   node tools/hello-external.mjs build typescript|csharp|rust …    those named
//   node tools/hello-external.mjs pairs                             each client against each server
//
// Each half is a project under its side's tools/, whose committed files are what a project writes
// for the mode: its beadc.yaml, and its build of the messages. `build` copies hello's `.proto` and
// its sources of that language into the half's `.work/`, which git ignores, what beadc wrote left
// out, runs `beadc generate` there, then:
//
// - TypeScript, `implementations/typescript/tools/hello-external/`: the messages by `buf generate`
//   and protoc-gen-es; the types, under the side's rules then under hello's
//   `tsconfig.consumer.json`; the bundle, which must hold the messages buf wrote;
// - C#, `implementations/dotnet/tools/Hello.External/`: the messages by Grpc.Tools as `dotnet build`
//   runs it, under the side's rules;
// - Rust, `implementations/rust/tools/hello-external/`: the messages by its build script, over the
//   set the buf that `BUF` names builds, the builder's where it is not set; clippy, under the lints of
//   hello's Cargo.toml; the binary, into hello's target folder, so what both take is built once.
//
// `pairs` plays hello's three halves and these three through examples/hello/pairs.mjs: thirty-six
// pairs, each server's gateway asked after its client. HELLO_RUST, set to anything but `built`,
// leaves both Rust halves out: sixteen pairs.
//
// From anywhere, once builder/, implementations/typescript and hello's halves are installed and
// built, BEADC_PROTOC and BEADC_PROTOC_GEN_BUFFA unread: no half has beadc write messages. Exit 1 on
// a failure, exit 2 on other arguments.

import { spawnSync } from 'node:child_process';
import { cpSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { play, RUST, RUST_TARGET, rustOf, SIDES } from '../examples/hello/pairs.mjs';
import { lintTables } from './check-examples.mjs';

// ── Places ────────────────────────────────────────────────────────────────────

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const HELLO = join(ROOT, 'examples', 'hello');
const BUILDER = join(ROOT, 'builder');
const TYPESCRIPT_SIDE = join(ROOT, 'implementations', 'typescript');
const TYPESCRIPT = join(TYPESCRIPT_SIDE, 'tools', 'hello-external');
const CSHARP = join(ROOT, 'implementations', 'dotnet', 'tools', 'Hello.External');
const RUST_HALF = join(ROOT, 'implementations', 'rust', 'tools', 'hello-external');

// the folders of hello's halves that hold no source of its own: beadc's output and the builds'
const LEFT_OUT = new Set(['generated', 'bin', 'obj']);

// ── Processes ─────────────────────────────────────────────────────────────────

const run = (command, args, { cwd, env = {} }) => {
  const done = spawnSync(command, args, { cwd, env: { ...process.env, ...env }, stdio: 'inherit' });

  if (done.error !== undefined) {
    throw done.error;
  }

  if (done.status !== 0) {
    throw new Error(`${command} ${args[0]}: exit ${String(done.status ?? done.signal)}`);
  }
};

const node = (script, args, { cwd }) => {
  run(process.execPath, [script, ...args], { cwd });
};

// ── Halves ────────────────────────────────────────────────────────────────────

// hello's `.proto` and its sources under `from`, those of `extension`, copied into the half's
// `.work/`, laid out as hello's are; then what beadc writes for the half
const prepare = (half, { from, extension }) => {
  const work = join(half, '.work');

  rmSync(work, { recursive: true, force: true });
  cpSync(join(HELLO, 'proto'), join(work, 'proto'), { recursive: true });
  cpSync(from, join(work, 'src'), {
    recursive: true,
    filter: (path) => {
      return !LEFT_OUT.has(basename(path)) && ['', extension].includes(extname(path));
    },
  });
  node(join(BUILDER, 'src', 'cli.ts'), ['generate'], { cwd: half });
};

const buildTypeScript = async () => {
  const installed = join(TYPESCRIPT_SIDE, 'node_modules');

  prepare(TYPESCRIPT, { from: join(HELLO, 'typescript', 'src'), extension: '.ts' });
  cpSync(
    join(HELLO, 'typescript', 'tsconfig.consumer.json'),
    join(TYPESCRIPT, '.work', 'tsconfig.consumer.json')
  );
  node(join(installed, '@bufbuild', 'buf', 'bin', 'buf'), ['generate'], { cwd: TYPESCRIPT });

  for (const project of ['tsconfig.json', '.work/tsconfig.consumer.json']) {
    node(join(installed, 'typescript-7', 'bin', 'tsc'), ['--noEmit', '-p', project], {
      cwd: TYPESCRIPT,
    });
  }

  const { build } = createRequire(join(TYPESCRIPT_SIDE, 'package.json'))('esbuild');
  const { metafile } = await build({
    absWorkingDir: TYPESCRIPT,
    entryPoints: ['.work/src/main.ts'],
    outfile: '.work/dist/hello.mjs',
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    external: ['ws'],
    metafile: true,
  });
  const messages = Object.keys(metafile.inputs).filter((path) => {
    return path.endsWith('hello_pb.ts');
  });

  // ! a bundle over hello's own generated code passes every pair: its messages say which half it is
  if (messages.join() !== '.work/messages/hello/v1/hello_pb.ts') {
    throw new Error(`the external TypeScript half bundles ${messages.join(', ') || 'no messages'}`);
  }
};

const buildCSharp = () => {
  prepare(CSHARP, { from: join(HELLO, 'dotnet'), extension: '.cs' });
  run('dotnet', ['build'], { cwd: CSHARP });
};

// the lints of a Cargo.toml's `[lints]` as clippy's flags, a group's before its exceptions'
export const lintFlagsOf = (cargo) => {
  return [...lintTables(cargo, 'lints')]
    .filter(([group]) => {
      return group !== 'rustdoc';
    })
    .flatMap(([group, table]) => {
      return [...table].map(([lint, setting]) => {
        const [level, priority] = setting.split(', priority ');

        return {
          flag: `--${level}=${group === 'rust' ? '' : `${group}::`}${lint}`,
          priority: Number(priority),
        };
      });
    })
    .sort((left, right) => {
      return left.priority - right.priority;
    })
    .map(({ flag }) => {
      return flag;
    });
};

const buildRust = () => {
  const buf = process.platform === 'win32' ? 'buf.cmd' : 'buf';
  const options = {
    cwd: RUST_HALF,
    env: {
      BUF: process.env.BUF || join(BUILDER, 'node_modules', '.bin', buf),
      CARGO_TARGET_DIR: RUST_TARGET,
      // ! clippy's configuration is hello's, none: the side's clippy.toml, found upward, refuses the
      // clock a program outside the library takes from tokio
      CLIPPY_CONF_DIR: join(HELLO, 'rust'),
    },
  };
  const lints = lintFlagsOf(readFileSync(join(HELLO, 'rust', 'Cargo.toml'), 'utf8'));

  prepare(RUST_HALF, { from: join(HELLO, 'rust', 'src'), extension: '.rs' });
  run('cargo', ['fmt', '--check'], options);
  run('cargo', ['clippy', '--all-targets', '--locked', '--', ...lints], options);
  run('cargo', ['build', '--locked'], options);
};

const BUILDS = new Map([
  ['typescript', buildTypeScript],
  ['csharp', buildCSharp],
  ...(RUST ? [['rust', buildRust]] : []),
]);

// each half, as its build leaves it, beside hello's own
const EXTERNAL = [
  [
    'external TypeScript',
    { command: 'node', path: [join(TYPESCRIPT, '.work', 'dist', 'hello.mjs')], gateway: true },
  ],
  [
    'external C#',
    {
      command: 'dotnet',
      path: [join(CSHARP, 'bin', 'Debug', 'net10.0', 'Hello.External.dll')],
      gateway: true,
    },
  ],
  ...(RUST
    ? [['external Rust', { command: rustOf('hello-external'), path: [], gateway: true }]]
    : []),
];

// ── Main ──────────────────────────────────────────────────────────────────────

if (import.meta.main) {
  const [verb, ...named] = process.argv.slice(2);
  const isKnown = named.every((side) => {
    return BUILDS.has(side);
  });

  if (verb === 'build' && isKnown) {
    for (const side of named.length === 0 ? BUILDS.keys() : named) {
      await BUILDS.get(side)();
    }
  } else if (verb === 'pairs' && named.length === 0) {
    process.exit((await play(new Map([...SIDES, ...EXTERNAL]))) === 0 ? 0 : 1);
  } else {
    console.error('usage: node tools/hello-external.mjs build [typescript|csharp|rust]… | pairs');
    process.exit(2);
  }
}
