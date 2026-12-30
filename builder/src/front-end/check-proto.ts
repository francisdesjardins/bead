// ── Check proto ───────────────────────────────────────────────────────────────

// The rules at a `.proto`'s level, over the project's files of buf's set, protovalidate's options
// among them (`rules.ts`), each at buf's `file:line:column` of the option that causes it, or of the
// rpc or the service when none does. A blueprint is read from the files only once they pass. NAME_TARGET's half that needs the set: a
// class a service gives that a message or an enum of its C# namespace holds, since C# compiles every
// file of a namespace into one, which the blueprint, knowing no enum and no unbound message, cannot
// see.

// dependencies

import type { DescFile, DescMessage } from '@bufbuild/protobuf';
import type { DescriptorProto, FieldDescriptorProto } from '@bufbuild/protobuf/wkt';

import { diagnosticOf, type IDiagnostic } from '../diagnostics.ts';
import type { Admission } from '../generated/bead/options_pb.ts';
import { type ListedAdmissionRule, rulesOf, ruleTextOf } from '../model/admission.ts';
import type { RuleName } from '../rules.ts';
import { NAMESPACE } from '../targets/csharp/options.ts';
import { C_SHARP_WIRING_PREFIX, classNamesOf, csharpNamespaceOf } from '../targets/names.ts';
import { enumNamed, messageNamed, PAYLOAD_TYPES } from './blueprint-of.ts';
import { pathOf, positionOf } from './comments.ts';
import type { IProtoFile, IProtoInput } from './input.ts';
import {
  admissionFaultsOf,
  admissionOf,
  FIELD,
  fileOptionsOf,
  httpFailureStatusOf,
  OPTIONS_FIELD,
  optionPathOf,
  procedureOptionsOf,
  serviceOptionsOf,
} from './options.ts';
import { checkHttp } from './http.ts';
import { checkRules } from './rules.ts';

// constants

// the fields of descriptor.proto a file's and a message's declarations are under, by their numbers
const FILE_MESSAGE_TYPE = 4;
const FILE_EXTENSION = 7;
const FILE_OPTIONS = 8;
// FileOptions' csharp_namespace
const OPTIONS_CSHARP_NAMESPACE = 37;
const MESSAGE_FIELD = 2;
const MESSAGE_NESTED_TYPE = 3;
const MESSAGE_EXTENSION = 6;

// a map entry's value, its second field
const MAP_VALUE = 2;

// helpers

/**
 * The rules an admission leaves out of the one it replaces, by their names, where its author may
 * have meant to add to it: it states a rule the other lacks. One that keeps some of the rules and
 * adds none takes away on purpose, as `none` does.
 */
const leftOutOf = (own: Admission, replaced: Admission): readonly ListedAdmissionRule[] => {
  const one = admissionOf(own);
  const other = admissionOf(replaced);

  if (one === 'empty' || other === 'empty') {
    return [];
  }

  const written = rulesOf(one).map(ruleTextOf);
  const inherited = rulesOf(other);
  const adds = written.some((text) => {
    return !inherited.map(ruleTextOf).includes(text);
  });

  return adds
    ? inherited.filter((rule) => {
        return !written.includes(ruleTextOf(rule));
      })
    : [];
};

// a field of the set, as a finding names it: its type, its name, its source info path
interface IField {
  readonly typeName: string;
  readonly name: string;
  readonly path: number[];
}

// `fields`, each with its source info path under `at`: a map's by its own name, its type its
// entry's value's, since the entry is protoc's, declared nowhere
const declaredOf = (
  fields: readonly FieldDescriptorProto[],
  details: {
    readonly at: readonly number[];
    readonly entries: readonly DescriptorProto[];
    readonly scope: string;
  }
): IField[] => {
  return fields.map((field, number) => {
    const entry = details.entries.find((nested) => {
      return field.typeName === `${details.scope}.${nested.name}`;
    });
    const value = entry?.field.find((each) => {
      return each.number === MAP_VALUE;
    });

    return {
      typeName: value?.typeName ?? field.typeName,
      name: field.name,
      path: [...details.at, number],
    };
  });
};

// every field and every extension of `messages` and of the messages nested in them, a map entry's
// read through its map, with its source info path
const fieldsOf = (
  messages: readonly DescriptorProto[],
  at: { readonly path: readonly number[]; readonly scope: string }
): IField[] => {
  const { path, scope } = at;

  return messages.flatMap((message, index) => {
    // a map's entry, read through its map
    if (message.options?.mapEntry === true) {
      return [];
    }

    const place = [...path, index];
    const name = `${scope}.${message.name}`;
    const entries = message.nestedType.filter((nested) => {
      return nested.options?.mapEntry === true;
    });

    return [
      ...declaredOf(message.field, { at: [...place, MESSAGE_FIELD], entries, scope: name }),
      ...declaredOf(message.extension, {
        at: [...place, MESSAGE_EXTENSION],
        entries: [],
        scope: name,
      }),
      ...fieldsOf(message.nestedType, { path: [...place, MESSAGE_NESTED_TYPE], scope: name }),
    ];
  });
};

// the names of the top-level messages and enums of every file of the set, by the C# namespace
// protoc's C# generator writes the file in
const typesByNamespaceOf = (input: IProtoInput): Map<string, Set<string>> => {
  const types = new Map<string, Set<string>>();

  for (const file of input.registry.files) {
    const namespace = csharpNamespaceOf(file.proto.package, file.proto.options?.csharpNamespace);
    const held = types.get(namespace) ?? new Set<string>();

    for (const declared of [...file.messages, ...file.enums]) {
      held.add(declared.name);
    }

    types.set(namespace, held);
  }

  return types;
};

// definition

/**
 * The findings of the `.proto`-level rules over `input`'s files; protovalidate's options among them
 * unless `rules` is false, where buf's PROTOVALIDATE refused them first.
 */
export const checkProto = (
  input: IProtoInput,
  options: { readonly rules?: boolean } = {}
): IDiagnostic[] => {
  const diagnostics: IDiagnostic[] = [];

  const report = (
    rule: RuleName,
    details: {
      readonly file: IProtoFile;
      readonly path: readonly number[];
      readonly message: string;
    }
  ): void => {
    diagnostics.push(
      diagnosticOf(rule, {
        message: details.message,
        place: { file: details.file.path, ...positionOf(details.file.desc, details.path) },
      })
    );
  };

  const typesByNamespace = typesByNamespaceOf(input);
  const statuses = new Set([400, 403, 404, 409, 422, 429, 503]);
  const checkedCatalogues = new Set<string>();

  for (const file of input.files) {
    const desc: DescFile = file.desc;
    const fileOptions = fileOptionsOf(desc);
    const namespace = csharpNamespaceOf(desc.proto.package, desc.proto.options?.csharpNamespace);
    const csharpNamespace = desc.proto.options?.csharpNamespace;

    // ! the C# target writes it as it is, `namespace <it>;`: anything but identifiers by dots would
    // be code of the .proto's author in every consumer's build, which protoc's own C# writes alike
    if (
      csharpNamespace !== undefined &&
      csharpNamespace !== '' &&
      !NAMESPACE.test(csharpNamespace)
    ) {
      report('CSHARP_NAMESPACE', {
        file,
        path: [FILE_OPTIONS, OPTIONS_CSHARP_NAMESPACE],
        message: `csharp_namespace ${JSON.stringify(csharpNamespace)} is no C# namespace: identifiers of ASCII letters, digits and _, by dots`,
      });
    }

    // the full name a top-level declaration's type is under, as a field's type names it
    const packageScope = desc.proto.package === '' ? '' : `.${desc.proto.package}`;

    for (const field of [
      ...fieldsOf(desc.proto.messageType, { path: [FILE_MESSAGE_TYPE], scope: packageScope }),
      ...declaredOf(desc.proto.extension, {
        at: [FILE_EXTENSION],
        entries: [],
        scope: packageScope,
      }),
    ]) {
      const typeName = field.typeName.replace(/^\./u, '');

      if (PAYLOAD_TYPES[typeName] !== undefined) {
        report('PAYLOAD_TYPE_FIELD', {
          file,
          path: field.path,
          message: `the field ${field.name} is a ${typeName}, a payload type whose protobuf form is never written`,
        });
      }
    }

    const checkAdmission = (
      admission: Admission | undefined,
      written: {
        readonly path: readonly number[];
        readonly named: string;
        readonly replaced?: Admission | undefined;
        // * a client is given no hook, so where commands alone would be asked one, a hook left out is
        // what ADMISSION_HOOK_COMMAND asks for
        readonly forCommands?: boolean;
      }
    ): void => {
      if (admission === undefined) {
        return;
      }

      for (const fault of admissionFaultsOf(admission)) {
        report(fault.rule, {
          file,
          path: [...written.path, ...fault.fields],
          message: fault.message,
        });
      }

      const missing = written.replaced === undefined ? [] : leftOutOf(admission, written.replaced);

      for (const rule of missing) {
        if (rule === 'session' || written.forCommands !== true) {
          report('ADMISSION_RULE_LEFT_OUT', {
            file,
            path: written.path,
            message: `${written.named}'s admission replaces the one it inherits and leaves out ${ruleTextOf(rule)}: write it too, in an all_of, or leave this warning out by its name`,
          });
        }
      }
    };

    checkAdmission(fileOptions?.admission, {
      path: optionPathOf([], { options: OPTIONS_FIELD.FILE, fields: [FIELD.FILE_ADMISSION] }),
      named: file.path,
    });

    for (const service of desc.services) {
      const options = serviceOptionsOf(service);
      const declaration = pathOf(service);
      const serviceField = (number: number): number[] => {
        return optionPathOf(declaration, { options: OPTIONS_FIELD.SERVICE, fields: [number] });
      };

      if (options === undefined) {
        report('SERVICE_SKIPPED', {
          file,
          path: [...declaration, 1],
          message: `${service.typeName} has no (bead.service): beadc reads nothing of it`,
        });
        continue;
      }

      const taken = classNamesOf(service.name.replace(/Service$/u, '')).filter((className) => {
        return typesByNamespace.get(namespace)?.has(className) === true;
      });

      if (taken.length > 0) {
        report('NAME_TARGET', {
          file,
          path: [...declaration, 1],
          message: `${service.typeName} gives the classes ${taken.join(', ')}, which a message or an enum of its C# namespace, ${namespace}, holds already`,
        });
      }

      // * the wiring's types, which C# declares in an output's first service's namespace
      const wiring = [...(typesByNamespace.get(namespace) ?? [])]
        .filter((typeName) => {
          return typeName.startsWith(C_SHARP_WIRING_PREFIX);
        })
        .sort();

      if (wiring.length > 0) {
        report('NAME_TARGET', {
          file,
          path: [...declaration, 1],
          message: `${service.typeName}'s C# namespace, ${namespace}, holds ${wiring.join(', ')}, a name the wiring's types take in C# (${C_SHARP_WIRING_PREFIX}…): rename it`,
        });
      }

      checkAdmission(options.admission, {
        path: serviceField(FIELD.SERVICE_ADMISSION),
        named: service.name,
        replaced: fileOptions?.admission,
        forCommands: service.methods.every((method) => {
          return procedureOptionsOf(method)?.procedureKind.case === 'command';
        }),
      });

      if (options.admission === undefined && fileOptions?.admission === undefined) {
        report('ADMISSION_DEFAULT', {
          file,
          path: optionPathOf(declaration, { options: OPTIONS_FIELD.SERVICE }),
          message: `${service.typeName} states no admission, nor does its file: the runtime's default would admit every call`,
        });
      }

      if (options.deprecationMessage !== '' && service.proto.options?.deprecated !== true) {
        report('DEPRECATION_MESSAGE', {
          file,
          path: serviceField(FIELD.SERVICE_DEPRECATION_MESSAGE),
          message: `${service.typeName} states a deprecation_message without option deprecated = true, which says it`,
        });
      }

      const catalogue =
        options.failures === ''
          ? undefined
          : enumNamed(input.registry, { name: options.failures, scope: desc.proto.package });

      if (options.failures !== '' && catalogue === undefined) {
        report('FAILURES_ENUM', {
          file,
          path: serviceField(FIELD.SERVICE_FAILURES),
          message: `failures names ${options.failures}, no enum of the set`,
        });
      }

      if (catalogue !== undefined && !checkedCatalogues.has(catalogue.typeName)) {
        checkedCatalogues.add(catalogue.typeName);
        const declaring =
          input.files.find((each) => {
            return each.desc === catalogue.file;
          }) ?? file;

        for (const value of catalogue.values) {
          const status = httpFailureStatusOf(value);

          if (status === undefined || (value.number !== 0 && statuses.has(status))) {
            continue;
          }

          report('HTTP_FAILURE_STATUS', {
            file: declaring,
            path: pathOf(value),
            message:
              value.number === 0
                ? `${value.name} has code zero: remove (bead.http_failure_status) from the unspecified value`
                : `${value.name} has HTTP status ${String(status)}: choose 400, 403, 404, 409, 422, 429 or 503`,
          });
        }
      }

      if (catalogue?.proto.options?.allowAlias === true) {
        report('FAILURES_ENUM', {
          file,
          path: serviceField(FIELD.SERVICE_FAILURES),
          message: `${catalogue.typeName} allows aliases: remove allow_alias and give each failure code one name`,
        });
      }

      for (const method of service.methods) {
        const procedure = procedureOptionsOf(method);
        const at = pathOf(method);
        const procedureField = (number: number): number[] => {
          return optionPathOf(at, { options: OPTIONS_FIELD.METHOD, fields: [number] });
        };

        if (method.methodKind !== 'unary') {
          report('STREAM_RESERVED', {
            file,
            path: at,
            message: `${method.parent.typeName}.${method.proto.name} streams, which Bead keeps for its own streams`,
          });
        }

        if (procedure === undefined) {
          report('PROCEDURE_OPTIONS', {
            file,
            path: at,
            message: `${method.parent.typeName}.${method.proto.name} has no (bead.procedure): its id cannot be guessed`,
          });
          continue;
        }

        checkAdmission(procedure.admission, {
          path: procedureField(FIELD.PROCEDURE_ADMISSION),
          named: method.proto.name,
          replaced: options.admission ?? fileOptions?.admission,
          forCommands: procedure.procedureKind.case === 'command',
        });

        if (procedure.deprecationMessage !== '' && method.proto.options?.deprecated !== true) {
          report('DEPRECATION_MESSAGE', {
            file,
            path: procedureField(FIELD.PROCEDURE_DEPRECATION_MESSAGE),
            message: `${method.proto.name} states a deprecation_message without option deprecated = true, which says it`,
          });
        }

        procedure.failures.forEach((name, index) => {
          const value = catalogue?.values.find((each) => {
            return each.name === name;
          });

          if (value === undefined) {
            report('FAILURES_ENUM', {
              file,
              path: procedureField(FIELD.PROCEDURE_FAILURES).concat(index),
              message:
                catalogue === undefined
                  ? `${method.proto.name} lists the failure ${name}, and its service names no failures enum`
                  : `${name} is no value of ${catalogue.typeName}`,
            });
          }
        });

        if (procedure.procedureKind.case === 'notifies') {
          const name = procedure.procedureKind.value.message;
          const message: DescMessage | undefined =
            name === ''
              ? undefined
              : messageNamed(input.registry, { name, scope: desc.proto.package });

          if (message === undefined) {
            report('NOTIFICATION_MESSAGE', {
              file,
              path: procedureField(FIELD.PROCEDURE_NOTIFIES),
              message:
                name === ''
                  ? `${method.proto.name} notifies, and names no message`
                  : `${method.proto.name} notifies ${name}, no message of the set`,
            });
          }
        }
      }
    }
  }

  const catalogueNames = new Set<string>();

  for (const file of input.registry.files) {
    for (const service of file.services) {
      const name = serviceOptionsOf(service)?.failures;
      const catalogue = name
        ? enumNamed(input.registry, { name, scope: file.proto.package })
        : undefined;

      if (catalogue !== undefined) {
        catalogueNames.add(catalogue.typeName);
      }
    }
  }

  for (const declared of input.registry) {
    if (declared.kind !== 'enum' || catalogueNames.has(declared.typeName)) {
      continue;
    }

    const file = input.files.find((candidate) => {
      return candidate.desc === declared.file;
    });

    if (file !== undefined) {
      for (const value of declared.values) {
        if (httpFailureStatusOf(value) !== undefined) {
          report('HTTP_FAILURE_STATUS', {
            file,
            path: pathOf(value),
            message: `${value.name} is not a Bead application failure: remove (bead.http_failure_status) or name its enum in (bead.service).failures`,
          });
        }
      }
    }
  }

  // * protovalidate's options: what beadc compiles of them, and what a request reaches
  if (options.rules !== false) {
    diagnostics.push(...checkRules(input));
  }

  // * google.api.http: what the .proto's fields judge of its rules (decision 0037)
  diagnostics.push(...checkHttp(input));

  return diagnostics;
};
