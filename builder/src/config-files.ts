// ── Config, on disk ───────────────────────────────────────────────────────────

// What reading `beadc.yaml` asks of the platform, apart from `config.ts`, which touches none: the
// nearest `beadc.yaml`, upward; and the contract a service takes from a folder under its own, read
// from that folder's `beadc.yaml`, a file read that holds in the image, which has no git (decision
// 0058).

// dependencies

import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import nodePath from 'node:path';

import { CONFIG_FILE, type IConfig, isInside, parseConfig } from './config.ts';
import { InputError } from './diagnostics.ts';

// helpers

// a path from `folder`, with slashes
const shownOf = (folder: string, path: string): string => {
  return nodePath.relative(folder, path).split(nodePath.sep).join('/') || '.';
};

// a path through the nearest ancestor on disk, including a project not created yet
const realPathOf = (given: string): string => {
  const target = nodePath.resolve(given);
  let ancestor = target;

  while (lstatSync(ancestor, { throwIfNoEntry: false }) === undefined) {
    ancestor = nodePath.dirname(ancestor);
  }

  return nodePath.resolve(realpathSync(ancestor), nodePath.relative(ancestor, target));
};

// definition

/** Holds an output's real path under the project's, including its nearest ancestor on disk. */
export const checkOutputPath = (
  folder: string,
  details: { readonly target: string; readonly key: string }
): void => {
  const target = nodePath.resolve(details.target);

  if (!isInside(realPathOf(folder), { target: realPathOf(target), path: nodePath })) {
    throw new InputError(
      `${details.key}: ${shownOf(folder, target)} resolves outside the folder that holds ${CONFIG_FILE}`
    );
  }
};

/** Refuses document destinations that overwrite a source or a project's own file. */
export const checkDocumentOutputs = (config: IConfig): void => {
  const sources = [
    ...('proto' in config.source ? config.source.proto : [config.source.blueprint]),
    ...(config.sourceContract === undefined ? [] : [config.sourceContract.path]),
  ].map(realPathOf);
  const own = ['beadc.yaml', 'package.json', 'package-lock.json', 'tsconfig.json'].map((file) => {
    return realPathOf(nodePath.join(config.folder, file)).toLowerCase();
  });

  for (const [key, target] of [
    ['blueprint', config.blueprint],
    ['openapi.out', config.openapi?.out],
  ] as const) {
    if (target === undefined) {
      continue;
    }

    const actual = realPathOf(target);

    if (
      !target.endsWith('.json') ||
      own.includes(actual.toLowerCase()) ||
      sources.some((source) => {
        return isInside(source, { target: actual, path: nodePath });
      })
    ) {
      throw new InputError(
        `${key}: ${shownOf(config.folder, target)} is due as a .json file outside the sources and the project's own files`
      );
    }
  }
};

/** The `beadc.yaml` nearest `from`, upward, or none. */
export const findConfig = (from: string): string | undefined => {
  for (let folder = nodePath.resolve(from); ;) {
    const candidate = nodePath.join(folder, CONFIG_FILE);

    if (existsSync(candidate)) {
      return candidate;
    }

    const parent = nodePath.dirname(folder);

    if (parent === folder) {
      return undefined;
    }

    folder = parent;
  }
};

/**
 * Holds `config`'s `source.contract` to its folder's `beadc.yaml`: its `contract.version` the one
 * this service takes, `CONTRACT_VERSION_DIFFERS` otherwise, and each `.proto` root under its folder,
 * `CONTRACT_ROOT_OUTSIDE` otherwise. Throws an {@link InputError}, exit 2; does nothing where
 * `config` names no `source.contract`.
 */
export const checkContract = (config: IConfig): void => {
  const contract = config.sourceContract;

  if (contract === undefined) {
    return;
  }

  const path = shownOf(config.folder, contract.path);
  const file = nodePath.join(contract.path, CONFIG_FILE);

  if (!existsSync(file)) {
    throw new InputError(
      `source.contract.path: ${path} holds no ${CONFIG_FILE}, which states the contract's version`
    );
  }

  const version = parseConfig(readFileSync(file, 'utf8'), {
    folder: contract.path,
    path: nodePath,
  }).contract?.version;

  if (version === undefined) {
    throw new InputError(
      `source.contract.path: ${path}/${CONFIG_FILE} holds no contract.version, which its owner moves at each release`
    );
  }

  if (version !== contract.version) {
    throw new InputError(
      `source.contract.version is ${contract.version}, and ${path}/${CONFIG_FILE}'s contract.version is ${version} (CONTRACT_VERSION_DIFFERS): take the contract at ${contract.version}, or name ${version}`
    );
  }

  for (const root of 'proto' in config.source ? config.source.proto : []) {
    if (!isInside(contract.path, { target: root, path: nodePath })) {
      throw new InputError(
        `source.proto: ${shownOf(config.folder, root)} is outside the contract's folder, ${path} (CONTRACT_ROOT_OUTSIDE): a service takes its .proto roots from its contract`
      );
    }
  }
};
