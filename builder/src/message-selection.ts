// ── Message selection ─────────────────────────────────────────────────────────

// The descriptor image of an output whose procedure selection is smaller than the contract.
// Buf's type filter follows fields, extensions and options, and moves source locations with
// their declarations. The well-known types and beadc's own imports keep their canonical files.

// dependencies

import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { create, createFileRegistry, fromBinary, toBinary } from '@bufbuild/protobuf';
import { CodeGeneratorRequestSchema, FileDescriptorSetSchema } from '@bufbuild/protobuf/wkt';

import { InputError } from './diagnostics.ts';
import { WELL_KNOWN } from './file-descriptors.ts';
import { enumNamed } from './front-end/blueprint-of.ts';
import { serviceOptionsOf } from './front-end/options.ts';
import type { IBlueprint } from './model/blueprint.ts';
import { messagesOf, messageTypeOf } from './model/routes.ts';
import { bindingsOf } from './model/service.ts';
import { BEADC_FILES } from './roots.ts';
import { lowerFirst } from './targets/names.ts';
import { temporaryFolderOf } from './work-area.ts';

// helpers

const require = createRequire(import.meta.url);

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
            local: [
              process.execPath,
              '-e',
              'const fs = require("node:fs"); fs.writeFileSync(process.argv[1], fs.readFileSync(0));',
              request,
            ],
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
 * Whether a selected gateway binding reaches Any. Its payload names its type at run time, so the
 * gateway resolves it against the message files of the contract.
 */
export const gatewayReadsAny = (gateway: IBlueprint): boolean => {
  const messages = messagesOf(gateway);
  const seen = new Set<string>();
  const reads = (name: string | undefined): boolean => {
    if (name === undefined || seen.has(name)) {
      return false;
    }

    if (name === 'google.protobuf.Any') {
      return true;
    }

    seen.add(name);
    return (
      messages.get(name)?.fields?.some(({ type }) => {
        return reads(messageTypeOf(type));
      }) ?? false
    );
  };

  return gateway.services.some(({ procedures }) => {
    return procedures.some((procedure) => {
      return bindingsOf(procedure).some((binding) => {
        return reads(binding.message);
      });
    });
  });
};

/** The descriptor set and message files of the procedures this output writes. */
export const selectedMessagesOf = (
  set: Uint8Array,
  blueprint: IBlueprint
): { readonly set: Uint8Array; readonly files: ReadonlySet<string> } => {
  const original = fromBinary(FileDescriptorSetSchema, set);
  const registry = createFileRegistry(original);
  const types = rootsOf(blueprint, registry);
  const filtered = types.size === 0 ? [] : filteredOf(set, [...types]);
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
  const bindings = new Set(
    [...types].flatMap((name) => {
      const message = registry.getMessage(name);
      return message === undefined ? [] : [message.file.name];
    })
  );
  const generated = filtered.filter((file) => {
    return (
      (!BEADC_FILES.has(file.name) || bindings.has(file.name)) &&
      !file.name.startsWith(WELL_KNOWN) &&
      (file.messageType.length > 0 || file.enumType.length > 0 || file.extension.length > 0)
    );
  });

  return {
    set: toBinary(FileDescriptorSetSchema, descriptors),
    files: new Set(
      generated.map(({ name }) => {
        return name;
      })
    ),
  };
};
