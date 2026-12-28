// ── File descriptors ──────────────────────────────────────────────────────────

// What beadc reads and changes alike in a file of buf's FileDescriptorSet before protoc-gen-es or
// protoc is handed it: its fields at any depth, whether it names a type, and an import taken out.
// And the files of a set a generator writes a project's messages from.

// dependencies

import type {
  DescriptorProto,
  FieldDescriptorProto,
  FileDescriptorProto,
  FileDescriptorSet,
} from '@bufbuild/protobuf/wkt';

import type { IBlueprint } from './model/blueprint.ts';

// constants

/** Protobuf's well-known types, which each language's runtime supplies. */
export const WELL_KNOWN = 'google/protobuf/';

// types

/** Which descriptors a message generator writes and which options it keeps. */
export interface IMessageGeneration {
  readonly blueprint: IBlueprint;
  /** The files to start at, where the output's sides all name their procedures. */
  readonly messageFiles?: ReadonlySet<string>;
  readonly keepValidateOptions?: boolean;
  readonly keepHttpOptions?: boolean;
}

// helpers

const messageFieldsOf = (message: DescriptorProto): FieldDescriptorProto[] => {
  return [
    ...message.field,
    ...message.extension,
    ...message.nestedType.flatMap((nested) => {
      return messageFieldsOf(nested);
    }),
  ];
};

// definition

/** The files declaring the messages a blueprint binds. */
export const messageRootsOf = (blueprint: IBlueprint): readonly string[] => {
  return (blueprint.proto?.messages ?? []).map(({ file }) => {
    return file;
  });
};

/** Every field and extension `file` declares, its messages' at any depth among them. */
export const fieldsOf = (file: FileDescriptorProto): FieldDescriptorProto[] => {
  return [
    ...file.extension,
    ...file.messageType.flatMap((message) => {
      return messageFieldsOf(message);
    }),
  ];
};

/** Whether a field, an extension or an rpc of `file` names a type whose full name `type` matches. */
export const namesType = (file: FileDescriptorProto, type: RegExp): boolean => {
  return (
    fieldsOf(file).some((field) => {
      return type.test(field.typeName) || type.test(field.extendee);
    }) ||
    file.service.some((service) => {
      return service.method.some((method) => {
        return type.test(method.inputType) || type.test(method.outputType);
      });
    })
  );
};

/** Takes the import at `imported` out of `file`. */
export const dropImport = (file: FileDescriptorProto, imported: number): void => {
  // ! the import's index shifts every public and weak import after it
  const shifted = (indexes: readonly number[]): number[] => {
    return indexes
      .filter((index) => {
        return index !== imported;
      })
      .map((index) => {
        return index > imported ? index - 1 : index;
      });
  };

  file.dependency.splice(imported, 1);
  file.publicDependency = shifted(file.publicDependency);
  file.weakDependency = shifted(file.weakDependency);
};

/**
 * The message files to generate and every file they import, with the well-known types left to
 * the runtime. A whole output starts at the files that declare bindings in its blueprint.
 */
export const messageFilesOf = (
  set: FileDescriptorSet,
  options: IMessageGeneration
): ReadonlySet<string> => {
  const dependencies = new Map(
    set.file.map((file) => {
      return [file.name, file.dependency];
    })
  );
  const wanted = new Set<string>();
  const want = (file: string): void => {
    if (file.startsWith(WELL_KNOWN) || wanted.has(file)) {
      return;
    }

    wanted.add(file);

    for (const dependency of dependencies.get(file) ?? []) {
      want(dependency);
    }
  };

  for (const file of options.messageFiles ?? messageRootsOf(options.blueprint)) {
    want(file);
  }

  return wanted;
};
