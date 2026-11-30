// ── Config, on disk ───────────────────────────────────────────────────────────

// What reading `beadc.yaml` asks of the platform, apart from `config.ts`, which touches none: the
// nearest `beadc.yaml`, upward; and the contract a service takes from a folder under its own, read
// from that folder's `beadc.yaml`, a file read that holds in the image, which has no git (decision
// 0058).

// dependencies

import { existsSync, readFileSync } from 'node:fs';
import nodePath from 'node:path';

import { CONFIG_FILE, type IConfig, isInside, parseConfig } from './config.ts';
import { InputError } from './diagnostics.ts';

// helpers

// a path from `folder`, with slashes
const shownOf = (folder: string, path: string): string => {
  return nodePath.relative(folder, path).split(nodePath.sep).join('/') || '.';
};

// definition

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
