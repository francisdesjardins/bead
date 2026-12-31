#!/usr/bin/env node
// ── protoc, by its pin ────────────────────────────────────────────────────────
// beadc writes a project's C# messages with protoc, the one `protoc.json` pins: its version, and
// each release archive's sha256. This downloads this platform's archive from protobuf's GitHub
// release into `.protoc/`, which git ignores, checks its sha256 before it reads a byte of it,
// extracts it into `.protoc/<version>/`, its `bin/` and the well-known types' `include/`, checks
// that the executable says the pinned version, and prints its path, for `BEADC_PROTOC`. A protoc
// already there at the pin's version is printed as it is.
//
// Usage, from anywhere:
//   node builder/tools/fetch-protoc.mjs              # prints the executable's path
//   export BEADC_PROTOC="$(node builder/tools/fetch-protoc.mjs)"

import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { fetchPinned } from '../../tools/fetch-pinned.mjs';
import { entriesOf } from '../../tools/zip.mjs';

const BUILDER = fileURLToPath(new URL('../', import.meta.url));
const PIN = JSON.parse(readFileSync(join(BUILDER, 'protoc.json'), 'utf8'));
const FOLDER = join(BUILDER, '.protoc');

/** The archive's platform, in its name's words, for the running system. */
function platformOf() {
  const { platform, arch } = process;

  if (platform === 'win32') return 'win64';
  if (platform === 'linux' && arch === 'x64') return 'linux-x86_64';
  if (platform === 'linux' && arch === 'arm64') return 'linux-aarch_64';
  if (platform === 'darwin' && arch === 'arm64') return 'osx-aarch_64';
  if (platform === 'darwin' && arch === 'x64') return 'osx-x86_64';

  throw new Error(`no protoc ${PIN.version} pinned for ${platform} ${arch}: builder/protoc.json`);
}

/** The version `executable` says it is, `libprotoc` taken off, or none when it does not run. */
function versionOf(executable) {
  try {
    return execFileSync(executable, ['--version'], { encoding: 'utf8' })
      .trim()
      .replace(/^libprotoc /u, '');
  } catch {
    return undefined;
  }
}

async function main() {
  const platform = platformOf();
  const sha256 = PIN.sha256[platform];
  const target = join(FOLDER, PIN.version);
  const executable = join(target, 'bin', process.platform === 'win32' ? 'protoc.exe' : 'protoc');

  if (sha256 === undefined) throw new Error(`no sha256 for ${platform} in builder/protoc.json`);

  if (versionOf(executable) !== PIN.version) {
    const archive = `protoc-${PIN.version}-${platform}.zip`;
    const url = `https://github.com/protocolbuffers/protobuf/releases/download/v${PIN.version}/${archive}`;
    // ! nothing of the archive is read before its sha256 is the pin's, which fetchPinned holds
    const bytes = await fetchPinned(url, sha256);

    rmSync(target, { force: true, recursive: true });

    for (const entry of entriesOf(bytes)) {
      const path = resolve(target, ...entry.name.split('/'));

      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, entry.data);

      if (process.platform !== 'win32')
        chmodSync(path, entry.mode === 0 ? 0o644 : entry.mode & 0o777);
    }

    if (process.platform !== 'win32') chmodSync(executable, 0o755);
  }

  const said = versionOf(executable);

  if (said !== PIN.version)
    throw new Error(`${executable} says ${said ?? 'nothing'}, where the pin says ${PIN.version}`);
  if (!existsSync(executable)) throw new Error(`${executable}: not extracted`);

  process.stdout.write(`${executable}\n`);
}

try {
  await main();
} catch (error) {
  process.stderr.write(`fetch-protoc: ${error.message}\n`);
  process.exit(1);
}
