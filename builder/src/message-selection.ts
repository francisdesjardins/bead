// ── Message selection ─────────────────────────────────────────────────────────

// The descriptor image of an output whose sides all name their procedures. Buf's type filter
// follows fields, extensions and options, and moves source locations with their declarations. The
// well-known types and beadc's own imports keep their canonical files.

// dependencies

import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import {
  create,
  createFileRegistry,
  fromBinary,
  maximumEdition,
  minimumEdition,
  toBinary,
} from '@bufbuild/protobuf';
import {
  CodeGeneratorRequestSchema,
  CodeGeneratorResponse_Feature,
  CodeGeneratorResponseSchema,
  type DescriptorProto,
  type FileDescriptorProto,
  FileDescriptorSetSchema,
} from '@bufbuild/protobuf/wkt';

import { InputError } from './diagnostics.ts';
import { messageRootsOf, WELL_KNOWN } from './file-descriptors.ts';
import { enumNamed } from './front-end/blueprint-of.ts';
import { serviceOptionsOf } from './front-end/options.ts';
import type { IBlueprint } from './model/blueprint.ts';
import { bindingsOf } from './model/service.ts';
import { BEADC_FILES } from './roots.ts';
import { lowerFirst } from './targets/names.ts';
import { temporaryFolderOf } from './work-area.ts';

// types

/** What an output writes its messages from. */
export interface ISelectedMessages {
  readonly set: Uint8Array;
  readonly files: ReadonlySet<string>;
}

// helpers

const require = createRequire(import.meta.url);

// the file whose message names its payload's type at run time
const ANY_FILE = 'google/protobuf/any.proto';

// the plugin that keeps the request Buf sends it: the file to write, then its answer in base64
const CAPTURE = [
  'const fs = require("node:fs");',
  'fs.writeFileSync(process.argv[1], fs.readFileSync(0));',
  'process.stdout.write(Buffer.from(process.argv[2], "base64"));',
].join(' ');

// ! Buf refuses a file in an edition to a plugin whose answer does not say it reads editions: this
// one says what protoc-gen-es says, the editions protobuf-es reads
const ANSWER = Buffer.from(
  toBinary(
    CodeGeneratorResponseSchema,
    create(CodeGeneratorResponseSchema, {
      supportedFeatures: BigInt(
        CodeGeneratorResponse_Feature.PROTO3_OPTIONAL |
          CodeGeneratorResponse_Feature.SUPPORTS_EDITIONS
      ),
      minimumEdition,
      maximumEdition,
    })
  )
).toString('base64');

// Buf applies the types in a template before it sends the request to a plugin. Taking its image
// this way keeps the list of type names off the command line, which has a size limit.
const filteredOf = (set: Uint8Array, types: readonly string[]) => {
  const folder = temporaryFolderOf('types-');
  const image = join(folder, 'input.binpb');
  const request = join(folder, 'request.binpb');
  const template = join(folder, 'buf.gen.json');

  try {
    writeFileSync(image, set);
    writeFileSync(
      template,
      JSON.stringify({
        version: 'v2',
        inputs: [{ binary_image: image, types }],
        plugins: [
          {
            local: [process.execPath, '-e', CAPTURE, request, ANSWER],
            out: folder,
            strategy: 'all',
            include_imports: true,
            include_wkt: true,
          },
        ],
      })
    );
    execFileSync(
      process.execPath,
      [require.resolve('@bufbuild/buf/bin/buf'), 'generate', '--template', template],
      { cwd: folder, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
    );

    // Source descriptors include custom options whose retention is source and their locations.
    return fromBinary(CodeGeneratorRequestSchema, readFileSync(request)).sourceFileDescriptors;
  } catch (error) {
    const { stderr } = error as { stderr?: Buffer };
    throw new InputError(
      `buf's message selection: ${stderr?.toString().trim() || (error as Error).message}`
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
};

// what Buf takes out of a message it keeps for its name alone
const contentOf = (message: DescriptorProto): number => {
  return (
    message.field.length +
    message.extensionRange.length +
    message.reservedRange.length +
    message.reservedName.length
  );
};

// the messages Buf emptied, by their full names: it keeps a message that encloses a reached one,
// and that nothing else reaches, for its name alone
const emptiedOf = (
  files: readonly FileDescriptorProto[],
  registry: ReturnType<typeof createFileRegistry>
): string[] => {
  const walk = (message: DescriptorProto, scope: string): string[] => {
    const name = scope === '' ? message.name : `${scope}.${message.name}`;
    const whole = registry.getMessage(name)?.proto;

    return [
      ...(whole !== undefined && contentOf(message) < contentOf(whole) ? [name] : []),
      ...message.nestedType.flatMap((nested) => {
        return walk(nested, name);
      }),
    ];
  };

  // * the well-known types and beadc's own imports are taken whole after
  return files
    .filter(({ name }) => {
      return !BEADC_FILES.has(name) && !name.startsWith(WELL_KNOWN);
    })
    .flatMap((file) => {
      return file.messageType.flatMap((message) => {
        return walk(message, file.package);
      });
    });
};

// the files of what `types` reach, each message whole; `types` gains the messages that enclose one
const reachedOf = (
  set: Uint8Array,
  details: {
    readonly types: Set<string>;
    readonly registry: ReturnType<typeof createFileRegistry>;
  }
): readonly FileDescriptorProto[] => {
  const { types, registry } = details;

  if (types.size === 0) {
    return [];
  }

  const files = filteredOf(set, [...types]);
  // ! an emptied message is another one under its name: a registry reads its fields as unknown.
  // Each is a root of its own, with what its fields reach
  const emptied = emptiedOf(files, registry).filter((name) => {
    return !types.has(name);
  });

  if (emptied.length === 0) {
    return files;
  }

  for (const name of emptied) {
    types.add(name);
  }

  return reachedOf(set, details);
};

const rootsOf = (
  blueprint: IBlueprint,
  registry: ReturnType<typeof createFileRegistry>
): Set<string> => {
  const types = new Set<string>();

  for (const service of blueprint.services) {
    const desc =
      service.proto === undefined ? undefined : registry.getService(service.proto.fullName);
    const procedures = new Set(
      service.procedures.map(({ procedureName }) => {
        return procedureName;
      })
    );

    if (desc !== undefined) {
      for (const method of desc.methods) {
        if (procedures.has(lowerFirst(method.name))) {
          types.add(`${desc.typeName}.${method.name}`);
        }
      }

      // The failure catalogue is named by a string in a Bead option, which Buf cannot follow.
      const name = serviceOptionsOf(desc)?.failures ?? '';
      const catalogue = enumNamed(registry, { name, scope: desc.file.proto.package });

      if (catalogue !== undefined) {
        types.add(catalogue.typeName);
      }
    }

    for (const procedure of service.procedures) {
      for (const binding of bindingsOf(procedure)) {
        if (binding.message !== undefined) {
          types.add(binding.message);
        }
      }
    }
  }

  return types;
};

// definition

/**
 * The descriptor set and message files of the procedures this output writes. Where a type they reach
 * holds an `Any`, whose payload may be any message of the contract, its whole message files join them.
 */
export const selectedMessagesOf = (set: Uint8Array, blueprint: IBlueprint): ISelectedMessages => {
  const original = fromBinary(FileDescriptorSetSchema, set);
  const registry = createFileRegistry(original);
  const types = rootsOf(blueprint, registry);
  const filtered = reachedOf(set, { types, registry });
  const bindings = new Set(
    [...types].flatMap((name) => {
      const message = registry.getMessage(name);
      return message === undefined ? [] : [message.file.name];
    })
  );
  const reached = filtered
    .filter((file) => {
      return (
        (!BEADC_FILES.has(file.name) || bindings.has(file.name)) &&
        !file.name.startsWith(WELL_KNOWN) &&
        (file.messageType.length > 0 || file.enumType.length > 0 || file.extension.length > 0)
      );
    })
    .map(({ name }) => {
      return name;
    });

  if (
    filtered.some(({ name }) => {
      return name === ANY_FILE;
    })
  ) {
    // ! the filter alone reaches an extension in a file nothing imports: without its files, a type an
    // output has would go when a procedure that reaches an Any joins its selection
    return { set, files: new Set([...messageRootsOf(blueprint), ...reached]) };
  }

  const files = new Map(
    filtered.map((file) => {
      return [file.name, file];
    })
  );

  // Buf can keep part of a well-known or internal file. Their runtime code uses the full
  // descriptors, so take each whole, along with any imports the full version adds back.
  for (const file of original.file.toReversed()) {
    if (files.has(file.name) && (BEADC_FILES.has(file.name) || file.name.startsWith(WELL_KNOWN))) {
      files.set(file.name, file);

      for (const dependency of file.dependency) {
        if (!files.has(dependency)) {
          const imported = original.file.find((each) => {
            return each.name === dependency;
          });

          if (imported !== undefined) {
            files.set(dependency, imported);
          }
        }
      }
    }
  }

  const descriptors = create(FileDescriptorSetSchema, {
    file: original.file.flatMap(({ name }) => {
      const file = files.get(name);
      return file === undefined ? [] : [file];
    }),
  });

  return {
    set: toBinary(FileDescriptorSetSchema, descriptors),
    files: new Set(reached),
  };
};
