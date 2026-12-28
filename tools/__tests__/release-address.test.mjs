import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';

import { integrityOf, lockedIntegrityOf, npmCommandOf } from '../check-init.mjs';

const TOOL = resolve(import.meta.dirname, '..', 'release-address.mjs');
const VERSION = '9.9.9';
const FILE = `francisdesjardins-bead-${VERSION}.tgz`;

// npm in `cwd`, its cache the test's own, and no registry asked: the package has no dependency
const npm = (args, { cwd, cache, wrapped = [], env = {} }) => {
  const [node, all] = npmCommandOf([...args, '--cache', cache, '--no-audit', '--no-fund']);
  const [command, ...rest] = [...wrapped, node, ...all];

  return spawnSync(command, rest, {
    cwd,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, ...env },
  });
};

describe("a release's files at its address", () => {
  let work;
  let project;
  let release;

  before(() => {
    work = mkdtempSync(join(tmpdir(), 'bead-release-address-test-'));
    project = join(work, 'project');
    release = join(work, 'release');

    const source = join(work, 'package');

    for (const folder of [project, release, source]) {
      mkdirSync(folder);
    }
    writeFileSync(
      join(source, 'package.json'),
      JSON.stringify({ name: '@francisdesjardins/bead', version: VERSION })
    );

    const packed = npm(['pack', '--pack-destination', release], {
      cwd: source,
      cache: join(work, 'cache'),
    });

    assert.equal(packed.status, 0, packed.stderr);
    writeFileSync(join(project, '.npmrc'), 'allow-remote=root\n');
  });

  after(() => {
    rmSync(work, { recursive: true, force: true });
  });

  const install = (version, cache, env = {}) => {
    // ! npm asks no address where the lock and node_modules already hold what package.json names
    for (const kept of ['node_modules', 'package-lock.json']) {
      rmSync(join(project, kept), { recursive: true, force: true });
    }
    writeFileSync(
      join(project, 'package.json'),
      JSON.stringify({
        private: true,
        dependencies: {
          '@francisdesjardins/bead': `https://github.com/francisdesjardins/bead/releases/download/v${version}/francisdesjardins-bead-${version}.tgz`,
        },
      })
    );
    rmSync(join(project, 'package-lock.json'), { force: true });

    return npm(['install', '--fetch-retries=0'], {
      cwd: project,
      cache: join(work, cache),
      env,
      wrapped: [process.execPath, TOOL, release, VERSION, '--'],
    });
  };

  test("npm installs a folder's file by the address package.json names, and its lockfile holds that file's sha512", () => {
    const installed = install(VERSION, 'first');

    assert.equal(installed.status, 0, installed.stderr);
    assert.equal(
      lockedIntegrityOf(readFileSync(join(project, 'package-lock.json'), 'utf8')),
      integrityOf(readFileSync(join(release, FILE)))
    );
  });

  test('the machine sends no address of GitHub around the proxy', () => {
    const userconfig = join(work, 'user.npmrc');

    writeFileSync(userconfig, 'noproxy=github.com\n');

    for (const [cache, env] of [
      ['variable', { NO_PROXY: 'github.com', no_proxy: 'github.com' }],
      ['user', { npm_config_userconfig: userconfig }],
    ]) {
      const installed = install(VERSION, cache, env);

      assert.equal(installed.status, 0, `${cache}: ${installed.stderr}`);
    }
  });

  // * 0.21.0 is released: the network would answer its address with its archive
  test("another release's address is answered 404, never by the network", () => {
    const refused = install('0.21.0', 'second');

    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /404/u);
  });

  test('refuses arguments it does not take, and exits as its command does', () => {
    const run = (...args) => {
      return spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8' }).status;
    };

    assert.equal(run(release, VERSION), 2);
    assert.equal(run(join(work, 'absent'), VERSION, '--', process.execPath), 2);
    assert.equal(run(release, VERSION, '--', process.execPath, '-e', 'process.exit(7)'), 7);
  });
});
