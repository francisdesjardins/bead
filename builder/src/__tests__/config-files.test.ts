import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import nodePath, { join } from 'node:path';

import { expect, test } from '@playwright/test';

import { CONFIG_FILE, type IConfig, parseConfig } from '../config.ts';
import { checkContract, checkOutputPath, findConfig } from '../config-files.ts';

test('holds an output under the real project through its nearest ancestor', () => {
  const project = test.info().outputPath('project');
  const outside = test.info().outputPath('outside');

  mkdirSync(join(project, 'real'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  symlinkSync(
    join(project, 'real'),
    join(project, 'inside'),
    process.platform === 'win32' ? 'junction' : 'dir'
  );
  symlinkSync(outside, join(project, 'outside'), process.platform === 'win32' ? 'junction' : 'dir');

  for (const path of ['new/deep/output.json', 'inside/new/deep/output.json']) {
    expect(() => {
      checkOutputPath(project, { target: join(project, path), key: 'blueprint' });
    }).not.toThrow();
  }

  expect(() => {
    checkOutputPath(project, {
      target: join(project, 'outside', 'new', 'output.json'),
      key: 'blueprint',
    });
  }).toThrow(/blueprint: outside\/new\/output.json resolves outside/u);
});

test('finds the beadc.yaml nearest a folder, upward', () => {
  const project = test.info().outputPath('project');
  const nested = join(project, 'proto', 'hello', 'v1');
  const inner = join(project, 'proto', CONFIG_FILE);

  mkdirSync(nested, { recursive: true });
  writeFileSync(join(project, CONFIG_FILE), 'version: 1\n');

  expect(findConfig(nested)).toBe(join(project, CONFIG_FILE));
  expect(findConfig(project)).toBe(join(project, CONFIG_FILE));

  writeFileSync(inner, 'version: 1\n');
  expect(findConfig(nested)).toBe(inner);
});

test("holds a source's contract to its folder's version and its roots to its folder", () => {
  const project = test.info().outputPath('service');
  const contract = join(project, 'contract');
  const service = (version: string, root = 'contract/proto'): IConfig => {
    return parseConfig(
      `version: 1\nsource:\n  proto: [${root}]\n  contract: { path: contract, version: ${version} }\n`,
      { folder: project, path: nodePath }
    );
  };

  mkdirSync(join(contract, 'proto'), { recursive: true });
  mkdirSync(join(project, 'proto'), { recursive: true });

  // * no beadc.yaml, then one with no contract.version: each named
  expect(() => {
    checkContract(service('1.2.0'));
  }).toThrow(/contract holds no beadc\.yaml/u);

  writeFileSync(join(contract, CONFIG_FILE), 'version: 1\nsource:\n  proto: [proto]\n');
  expect(() => {
    checkContract(service('1.2.0'));
  }).toThrow(/contract\/beadc\.yaml holds no contract\.version/u);

  writeFileSync(
    join(contract, CONFIG_FILE),
    'version: 1\ncontract: { version: 1.2.0 }\nsource:\n  proto: [proto]\n'
  );
  expect(() => {
    checkContract(service('1.2.0'));
  }).not.toThrow();
  expect(() => {
    checkContract(service('1.3.0'));
  }).toThrow(
    /source\.contract\.version is 1\.3\.0, and contract\/beadc\.yaml's contract\.version is 1\.2\.0 \(CONTRACT_VERSION_DIFFERS\)/u
  );
  expect(() => {
    checkContract(service('1.2.0', 'proto'));
  }).toThrow(
    /source\.proto: proto is outside the contract's folder, contract \(CONTRACT_ROOT_OUTSIDE\)/u
  );
});
