// ── Templates ─────────────────────────────────────────────────────────────────

// What the C# target prints for one service (decision 0022): its descriptors; its catalogue and a
// class of failures for each procedure that lists any; the records of its hooks and of its windows,
// which the service layer's options take typed by the service; the sealed classes its server and its
// client hold, a member a command, a procedure that notifies or its notification; a server class
// where only resolvers are written; and a client class holding a requester of each procedure by its
// rpc's name. Each class and the records it holds are printed over the procedures its side holds,
// an internal list beside `All` where it holds less than the service, and a side that holds none
// is not printed (decision 0048). A `proto` codec has `Bead.Protobuf` check a payload's records by its message's
// descriptor before Google.Protobuf reads it (decision 0028), and a request whose message holds rules
// is judged by the runtime's validator of its class of rules (decision 0035). The file's contract
// with the runtime follows its services. Every type is qualified from `global::`, so no type of the namespace takes
// a runtime type's place; every description goes through `docOf`, the one writer of a documentation
// comment. A deprecation is marked `[Obsolete]`, its text and Bead's diagnostic id, on each
// declaration the file writes for it, as protoc's C# generator and gRPC's mark a deprecated rpc,
// through `obsoleteOf`, the one writer of the mark.

// dependencies

import {
  type AdmissionRule,
  holdsSeveral,
  type ListedAdmissionRule,
  rulesOf,
} from '../../model/admission.ts';
import type {
  IBinding,
  IDeprecation,
  IProcedureEntry,
  IServiceEntry,
} from '../../model/blueprint.ts';
import { deprecationOf, type IServiceModel, isMessage } from '../../model/service.ts';
import { INDENT, statementOf } from '../lines.ts';
import { csharpNameOfFailure, upperFirst } from '../names.ts';
import { DEPRECATION_ID, deprecationTextOf } from '../target.ts';

// types

/** What a service is printed with. */
export interface ICSharpTemplateOptions {
  /** The C# type of a message a `proto` binding names, by its full name, qualified. */
  readonly messageOf: (fullName: string) => string;
  /** The class of rules of each message a request's rules reach, by its full name. */
  readonly validators: ReadonlyMap<string, string>;
}

// a member of a record or a holder: its documentation's lines, then its declaration
interface IMember {
  readonly doc: readonly string[];
  readonly declaration: string;
}

// constants

// the type and the codec of each encoding that is no message's
const NATIVE = Object.freeze({
  raw: ['global::System.ReadOnlyMemory<byte>', 'global::Bead.PayloadCodecs.Raw'],
  text: ['string', 'global::Bead.PayloadCodecs.Text'],
  json: ['global::System.Text.Json.JsonElement', 'global::Bead.PayloadCodecs.Json'],
} as const);

// what a server side sends with no helper
const NOTIFY_DOC = "Notifies each procedure's subscribers.";

// the helpers that name the connections a notification or a command goes to, in their order
const HELPERS = Object.freeze([
  {
    name: 'To',
    takes: 'string',
    parameter: 'connectionHandle',
    doc: 'Its commands and its notifications to the one connection a handle names.',
  },
  {
    name: 'ToEach',
    takes: 'global::System.Collections.Generic.IEnumerable<string>',
    parameter: 'connectionHandles',
    doc: 'Its notifications to each connection of a list of handles, once each.',
  },
  {
    name: 'ToOthers',
    takes: 'string',
    parameter: 'connectionHandle',
    doc: 'Its notifications to every connection but the one a handle names.',
  },
] as const);

// ! the characters C# reads as a line's end besides LF (ECMA-334, new-line-character), each of which
// would end a `///` line or a string literal: CR, NEL, LS and PS
const LINE_ENDS = /[\r\u{85}\u{2028}\u{2029}]/gu;

const DICTIONARY = 'global::System.Collections.Generic.Dictionary';
const READ_ONLY_DICTIONARY = 'global::System.Collections.Generic.IReadOnlyDictionary';

// helpers

const hexOf = (character: string): string => {
  return (character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0');
};

// text as an XML documentation comment holds it, a line's end as its reference
const xmlOf = (text: string): string => {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replace(LINE_ENDS, (character) => {
      return `&#x${hexOf(character).replace(/^0+/u, '')};`;
    });
};

/** A string as a C# literal, whatever it holds: JSON's escapes, and C#'s other line ends besides. */
export const literalOf = (text: string): string => {
  return JSON.stringify(text).replace(LINE_ENDS, (character) => {
    return `\\u${hexOf(character)}`;
  });
};

/**
 * `text` as `///` lines at `indent`: `markup`, the template's own words, its XML written as is, then
 * the description, XML-escaped, then `suffix` after its last line; one `<summary>` line for one line
 * of one paragraph, a `<para>` a paragraph for two or more.
 */
export const docOf = (
  text: { readonly markup?: string; readonly description?: string; readonly suffix?: string },
  indent: string
): string[] => {
  const paragraphs = [
    ...(text.markup === undefined ? [] : [[text.markup]]),
    ...(text.description === undefined
      ? []
      : text.description.split(/\n[ \t]*\n/u).map((paragraph) => {
          return paragraph.split('\n').map(xmlOf);
        })),
  ];

  // the template's own words, after the description's last line, or alone
  if (text.suffix !== undefined) {
    const last = paragraphs.at(-1);

    if (last === undefined) {
      paragraphs.push([text.suffix]);
    } else {
      last[last.length - 1] = `${String(last.at(-1))} ${text.suffix}`;
    }
  }

  const [first] = paragraphs;

  if (paragraphs.length === 1 && first?.length === 1) {
    return [`${indent}/// <summary>${String(first[0])}</summary>`];
  }

  const lines =
    paragraphs.length === 1
      ? (first ?? [])
      : paragraphs.flatMap((paragraph) => {
          return paragraph.map((line, at) => {
            return `${at === 0 ? '<para>' : ''}${line}${at === paragraph.length - 1 ? '</para>' : ''}`;
          });
        });

  return [
    `${indent}/// <summary>`,
    ...lines.map((line) => {
      return `${indent}/// ${line}`;
    }),
    `${indent}/// </summary>`,
  ];
};

// the mark of a deprecation: `[Obsolete]`, its text and Bead's diagnostic id, which a consumer
// keeps a warning apart from every other library's
const attributeOf = (deprecation: IDeprecation): string => {
  return `[global::System.Obsolete(${literalOf(deprecationTextOf(deprecation))}, DiagnosticId = ${literalOf(DEPRECATION_ID)})]`;
};

/** The mark of `deprecation` at `indent`: none, or one `[Obsolete]` line. */
export const obsoleteOf = (deprecation: IDeprecation | undefined, indent: string): string[] => {
  return deprecation === undefined ? [] : [`${indent}${attributeOf(deprecation)}`];
};

/**
 * The C# type of a binding, each message's the qualified type `messageOf` gives by its full name:
 * its message's, or a native payload's.
 */
export const bindingTypeOf = (
  messageOf: (fullName: string) => string
): ((binding: IBinding) => string) => {
  return (binding) => {
    return isMessage(binding)
      ? messageOf(binding.message)
      : NATIVE[binding.encoding as keyof typeof NATIVE][0];
  };
};

// ! a required member's accessors, its getter marked: C# refuses `[Obsolete]` on a required member
// of a type that is not obsolete itself (CS9042), and every use but the file's own initializer reads
// the getter
const accessorsOf = (deprecation: IDeprecation | undefined): string => {
  return deprecation === undefined
    ? '{ get; init; }'
    : `{ ${attributeOf(deprecation)} get; init; }`;
};

// what a procedure admits, in the words its doc comment ends with, as the TypeScript target writes them
const admitsOf = (admission: AdmissionRule): string => {
  if (admission === 'none') {
    return 'Admits every call.';
  }

  return `Admits ${rulesOf(admission)
    .map((rule, index) => {
      const call = index === 0 ? 'a call' : 'one';

      return rule === 'session'
        ? `${call} in a session`
        : `${call} its hook <c>${xmlOf(rule.hook)}</c> admits`;
    })
    .join(', then ')}.`;
};

// a rule of `type`, `AdmissionRule` or `ListedAdmissionRule`, whose members bear the same names
const ruleOf = (rule: ListedAdmissionRule, type: string): string => {
  return rule === 'session'
    ? `global::Bead.${type}.Session`
    : `global::Bead.${type}.Hook(${literalOf(rule.hook)})`;
};

const admissionOf = (admission: AdmissionRule): string => {
  if (admission === 'none') {
    return 'global::Bead.AdmissionRule.None';
  }

  const several = holdsSeveral(admission);
  const rules = rulesOf(admission)
    .map((rule) => {
      return ruleOf(rule, several ? 'ListedAdmissionRule' : 'AdmissionRule');
    })
    .join(', ');

  return several ? `global::Bead.AdmissionRule.AllOf([${rules}])` : rules;
};

// the procedure as the runtime takes it, its members in the record's order
const procedureOf = (procedure: IProcedureEntry, service: IServiceEntry): string => {
  const members = [
    `ServiceId = ${String(service.serviceId)}`,
    `ProcedureId = ${String(procedure.procedureId)}`,
    `ProcedureName = ${literalOf(procedure.procedureName)}`,
    `ServiceRevision = ${String(service.serviceRevision)}`,
    ...(procedure.maximumPayloadBytes === undefined
      ? []
      : [`MaximumPayloadBytes = ${String(procedure.maximumPayloadBytes)}`]),
    ...(procedure.deprecation === undefined
      ? []
      : [
          procedure.deprecation.message === undefined
            ? 'Deprecation = new global::Bead.ProcedureDeprecation()'
            : `Deprecation = new global::Bead.ProcedureDeprecation { Message = ${literalOf(procedure.deprecation.message)} }`,
        ]),
  ];

  return `new global::Bead.Procedure { ${members.join(', ')} }`;
};

// an object initializer of `type` at `indent`, each member on a line of its own, or `new T()`
const initializerOf = (
  type: string,
  details: { readonly members: readonly (readonly [string, string])[]; readonly indent: string }
): string[] => {
  const { members, indent } = details;

  return members.length === 0
    ? [`new ${type}()`]
    : [
        `new ${type}`,
        `${indent}{`,
        ...members.map(([member, value]) => {
          return `${indent}${INDENT}${member} = ${value},`;
        }),
        `${indent}}`,
      ];
};

// definition

/**
 * Prints `model`'s service as lines of C#, in the file's namespace: its server class and its records
 * over the procedures its server holds, its client class and its own over those its client holds,
 * each side left out where it holds none (decision 0048).
 */
export const printService = (model: IServiceModel, options: ICSharpTemplateOptions): string[] => {
  const { service, server: servedSide, client: calledSide } = model;
  const name = service.serviceName;
  const shown = `<c>${service.proto?.fullName ?? name}</c>`;
  const procedures = `${name}Procedures`;
  const failures = `${name}Failures`;
  const codes = new Map(
    service.failures.map((failure) => {
      return [failure.failureName, failure] as const;
    })
  );
  // * the list each side's class is built over: `All` where it holds the service whole, an internal
  // one beside it otherwise
  const selectionMemberOf = (preferred: string): string => {
    return service.procedures.some((procedure) => {
      return upperFirst(procedure.procedureName) === preferred;
    })
      ? preferred + '_'
      : preferred;
  };
  const servedOf = servedSide?.whole === false ? selectionMemberOf('Served') : 'All';
  const calledOf = calledSide?.whole === false ? selectionMemberOf('Called') : 'All';
  const hooks = servedSide?.hooks ?? [];
  const hookNames = hooks
    .map((hook) => {
      return hook.name;
    })
    .join(', ');
  // * every type the file declares for a deprecated service is marked, as protoc's C# generator
  // marks a deprecated message's nested types through it
  const serviceMark = obsoleteOf(service.deprecation, '');
  const typeOf = bindingTypeOf(options.messageOf);
  const notifiedOf = (procedure: IProcedureEntry): string => {
    return typeOf(procedure.notification ?? procedure.result);
  };
  const failureOf = (procedure: IProcedureEntry): string => {
    return procedure.failures.length === 0
      ? 'global::Bead.NoFailure'
      : `${failures}.${upperFirst(procedure.procedureName)}`;
  };
  const typesOf = (procedure: IProcedureEntry): string => {
    return [
      typeOf(procedure.request),
      typeOf(procedure.result),
      ...(procedure.notification === undefined ? [] : [typeOf(procedure.notification)]),
    ].join(', ');
  };
  const descriptorOf = (procedure: IProcedureEntry): string => {
    const kind = procedure.procedureKind === 'command' ? 'CommandProcedure' : 'RequestProcedure';

    return `global::Bead.${kind}<${procedures}, ${typesOf(procedure)}, ${failureOf(procedure)}>`;
  };
  // the delegate a procedure is called by: a client's request, or a server's command
  const callOf = (procedure: IProcedureEntry): string => {
    const call = procedure.procedureKind === 'command' ? 'Command' : 'Request';

    return `global::Bead.${call}<${typeOf(procedure.request)}, ${typeOf(procedure.result)}>`;
  };
  const callDocOf = (procedure: IProcedureEntry, indent: string): string[] => {
    const kind = procedure.procedureKind === 'command' ? 'command' : 'requester of';

    return docOf(
      procedure.description === undefined
        ? { markup: `The ${kind} <c>${procedure.procedureName}</c>.` }
        : { description: procedure.description },
      indent
    );
  };
  // what a helper gives, its commands beside its notifiers for the one connection `To` names
  const givenOf = (helper: (typeof HELPERS)[number]['name']): string => {
    return helper === 'To'
      ? `global::Bead.ServiceConnection<${name}Commands, ${name}Notifiers>`
      : `global::Bead.ServiceConnections<${name}Notifiers>`;
  };
  // a resolver's callback, as the layer's `On` takes it
  const callbackOf = (procedure: IProcedureEntry): string => {
    const callback =
      procedure.procedureKind === 'notifies'
        ? 'ServiceNotificationResolverCallback'
        : 'ServiceResolverCallback';

    return `global::Bead.${callback}<${typeOf(procedure.request)}, ${typeOf(procedure.result)}, ${failureOf(procedure)}>`;
  };
  // * a record of resolvers over `held`, a required member a procedure: an object initializer that
  // leaves one out does not compile (CS9035)
  const resolversOf = (
    type: string,
    details: { readonly doc: string; readonly held: readonly IProcedureEntry[] }
  ): void => {
    if (details.held.length === 0) {
      return;
    }

    classOf(
      { type, doc: details.doc },
      details.held.map((procedure) => {
        return {
          doc: [
            `${INDENT}/// <summary>The resolver of <c>${procedure.procedureName}</c>${procedure.procedureKind === 'notifies' ? ', which notifies' : ''}.</summary>`,
          ],
          declaration: `public required ${callbackOf(procedure)} ${upperFirst(procedure.procedureName)} ${accessorsOf(deprecationOf(service, procedure))}`,
        };
      })
    );
  };
  // a codec: the runtime's of the message, which holds spec 17.9 whole, the records checked before
  // Google.Protobuf reads, the bound, and a required field unset refused both ways (decisions 0028
  // and 0042)
  const codecOf = (binding: IBinding): string => {
    if (binding.encoding !== 'proto' || binding.message === undefined) {
      return NATIVE[binding.encoding as keyof typeof NATIVE][1];
    }

    return `global::Bead.Protobuf.ProtoCodecs.Of<${options.messageOf(binding.message)}>()`;
  };
  const lines: string[] = [];
  // a sealed class of `members`; for a record the layer reads, the interface it implements and the
  // dictionary its `ToDictionary` gives, each member by the name its procedures give it
  const classOf = (
    details: {
      readonly type: string;
      readonly doc: string;
      readonly record?: {
        readonly entry: string;
        readonly names: readonly (readonly [string, string])[];
      };
    },
    members: readonly IMember[]
  ): void => {
    const { type, record } = details;
    const implemented =
      record === undefined
        ? undefined
        : `global::Bead.IService${type.slice(name.length)}<${procedures}>`;

    lines.push(
      '',
      `/// <summary>${details.doc}</summary>`,
      ...serviceMark,
      `public sealed class ${type}${implemented === undefined ? '' : ` : ${implemented}`}`,
      '{'
    );
    members.forEach((member, at) => {
      lines.push(...(at === 0 ? [] : ['']), ...member.doc, `${INDENT}${member.declaration}`);
    });

    if (record !== undefined && implemented !== undefined) {
      const dictionary = `${DICTIONARY}<string, ${record.entry}>`;

      lines.push(
        ...(members.length === 0 ? [] : ['']),
        `${INDENT}${READ_ONLY_DICTIONARY}<string, ${record.entry}> ${implemented}.ToDictionary()`,
        `${INDENT}{`,
        ...statementOf('return ', {
          value: initializerOf(dictionary, {
            members: record.names.map(([key, member]) => {
              return [`[${literalOf(key)}]`, member] as const;
            }),
            indent: `${INDENT}${INDENT}`,
          }),
          indent: `${INDENT}${INDENT}`,
        }),
        `${INDENT}}`
      );
    }

    lines.push('}');
  };

  // * the descriptors: the service's type tag, a descriptor a procedure, and all of them
  lines.push(
    ...docOf(
      {
        markup: `The procedures of ${shown}: service ${String(service.serviceId)}, revision ${String(service.serviceRevision)}.`,
        ...(service.description === undefined ? {} : { description: service.description }),
      },
      ''
    ),
    ...serviceMark,
    `public sealed class ${procedures}`,
    '{',
    `${INDENT}private ${procedures}()`,
    `${INDENT}{`,
    `${INDENT}}`
  );

  // * a request's rules, where its message has some: judged by the runtime's validator of them
  const validateLines = (procedure: IProcedureEntry): string[] => {
    const message = procedure.request.message;
    const rules = message === undefined ? undefined : options.validators.get(message);

    return rules === undefined || message === undefined
      ? []
      : [
          `${INDENT}${INDENT}${INDENT}Validate = global::Bead.Protobuf.Validators.Of<${options.messageOf(message)}>(${rules}.Check),`,
        ];
  };

  for (const procedure of service.procedures) {
    const bindings = `global::Bead.ProcedureBindings<${typesOf(procedure)}>`;
    const member = `${INDENT}${INDENT}${INDENT}`;
    const codecLines = (key: string, binding: IBinding): string[] => {
      return [`${member}${key} = ${codecOf(binding)},`];
    };

    lines.push(
      '',
      ...docOf(
        {
          ...(procedure.description === undefined ? {} : { description: procedure.description }),
          suffix: admitsOf(procedure.admission),
        },
        INDENT
      ),
      ...obsoleteOf(deprecationOf(service, procedure), INDENT),
      `${INDENT}public static ${descriptorOf(procedure)} ${upperFirst(procedure.procedureName)} { get; } = new(`,
      `${INDENT}${INDENT}${procedureOf(procedure, service)},`,
      `${INDENT}${INDENT}new ${bindings}`,
      `${INDENT}${INDENT}{`,
      `${member}Admission = ${admissionOf(procedure.admission)},`,
      ...codecLines('Request', procedure.request),
      ...codecLines('Result', procedure.result),
      ...(procedure.notification === undefined
        ? []
        : codecLines('Notification', procedure.notification)),
      ...validateLines(procedure),
      `${INDENT}${INDENT}});`
    );
  }

  lines.push(
    '',
    `${INDENT}/// <summary>Every procedure, in their ids' order: what its server and its client sides are built over.</summary>`,
    `${INDENT}public static global::System.Collections.Generic.IReadOnlyList<global::Bead.IServiceProcedure<${procedures}>> All { get; } =`,
    `${INDENT}[`,
    ...service.procedures.map((procedure) => {
      return `${INDENT}${INDENT}${upperFirst(procedure.procedureName)},`;
    }),
    `${INDENT}];`,
    ...(
      [
        [servedSide, servedOf, 'server'],
        [calledSide, calledOf, 'client'],
      ] as const
    ).flatMap(([side, list, shownSide]) => {
      return side?.whole !== false
        ? []
        : [
            '',
            `${INDENT}/// <summary>The procedures its ${shownSide} side holds, in their ids' order: what that side is built over.</summary>`,
            `${INDENT}internal static global::System.Collections.Generic.IReadOnlyList<global::Bead.IServiceProcedure<${procedures}>> ${list} { get; } =`,
            `${INDENT}[`,
            ...side.held.map((procedure) => {
              return `${INDENT}${INDENT}${upperFirst(procedure.procedureName)},`;
            }),
            `${INDENT}];`,
          ];
    }),
    '}'
  );

  // * the catalogue, and a class of failures a procedure that lists any, its values its own
  lines.push(
    '',
    `/// <summary>The failures of ${shown}: service ${String(service.serviceId)}'s catalogue, and whether a failure received is one of it.</summary>`,
    ...serviceMark,
    `public static class ${failures}`,
    '{'
  );

  for (const procedure of service.procedures.filter((each) => {
    return each.failures.length > 0;
  })) {
    const rpc = upperFirst(procedure.procedureName);

    lines.push(
      `${INDENT}/// <summary>The failures <c>${procedure.procedureName}</c> may answer, and no other.</summary>`,
      `${INDENT}public sealed class ${rpc} : global::Bead.IApplicationFailure`,
      `${INDENT}{`,
      `${INDENT}${INDENT}private readonly ushort _code;`,
      '',
      `${INDENT}${INDENT}private ${rpc}(ushort code)`,
      `${INDENT}${INDENT}{`,
      `${INDENT}${INDENT}${INDENT}_code = code;`,
      `${INDENT}${INDENT}}`
    );

    for (const failureName of procedure.failures) {
      const failure = codes.get(failureName);

      lines.push(
        '',
        ...docOf(
          failure?.description === undefined
            ? { markup: `The failure <c>${failureName}</c>.` }
            : { description: failure.description },
          `${INDENT}${INDENT}`
        ),
        ...obsoleteOf(failure?.deprecation, `${INDENT}${INDENT}`),
        `${INDENT}${INDENT}public static ${rpc} ${csharpNameOfFailure(failureName)} { get; } = new(${String(failure?.code)});`
      );
    }

    lines.push(
      '',
      `${INDENT}${INDENT}/// <summary>Its code, from 1 to 65,535 (spec 9.5).</summary>`,
      `${INDENT}${INDENT}public ushort Code`,
      `${INDENT}${INDENT}{`,
      `${INDENT}${INDENT}${INDENT}get`,
      `${INDENT}${INDENT}${INDENT}{`,
      `${INDENT}${INDENT}${INDENT}${INDENT}return _code;`,
      `${INDENT}${INDENT}${INDENT}}`,
      `${INDENT}${INDENT}}`,
      `${INDENT}}`,
      ''
    );
  }

  lines.push(
    `${INDENT}/// <summary>Whether <paramref name="exception"/> is <paramref name="failure"/>, answered by a procedure of this service.</summary>`,
    `${INDENT}public static bool Is(global::Bead.FailureException exception, global::Bead.IApplicationFailure failure)`,
    `${INDENT}{`,
    `${INDENT}${INDENT}return new global::Bead.FailureCatalogue(${String(service.serviceId)}).Is(exception, failure);`,
    `${INDENT}}`,
    '}'
  );

  // * the records the layer's options take, typed by the service, and the classes its sides hold
  if (servedSide !== undefined) {
    classOf(
      {
        type: `${name}Admissions`,
        doc:
          hooks.length === 0
            ? `The hooks of ${shown}: none, since no procedure names one.`
            : `The hooks of ${shown}, each by the name its procedures give it: every one is required.`,
        record: {
          entry: 'global::Bead.AdmissionHook',
          names: hooks.map((hook) => {
            return [hook.name, upperFirst(hook.name)] as const;
          }),
        },
      },
      hooks.map((hook) => {
        const admitted = hook.admitted
          .map((procedure) => {
            return `<c>${procedure.procedureName}</c>`;
          })
          .join(', ');

        return {
          doc: [
            `${INDENT}/// <summary>The hook <c>${hook.name}</c>, which admits a call to ${admitted}.</summary>`,
          ],
          declaration: `public required global::Bead.AdmissionHook ${upperFirst(hook.name)} { get; init; }`,
        };
      })
    );
    classOf(
      {
        type: `${name}Commands`,
        doc: `The commands of ${shown} to one connection, each by its rpc's name.`,
      },
      servedSide.commands.map((procedure) => {
        return {
          doc: callDocOf(procedure, INDENT),
          declaration: `public required ${callOf(procedure)} ${upperFirst(procedure.procedureName)} ${accessorsOf(deprecationOf(service, procedure))}`,
        };
      })
    );
    classOf(
      {
        type: `${name}Notifiers`,
        doc: `What notifies the subscribers of each procedure of ${shown} that notifies.`,
      },
      servedSide.notifying.map((procedure) => {
        return {
          doc: [
            `${INDENT}/// <summary>Notifies the subscribers of <c>${procedure.procedureName}</c>.</summary>`,
          ],
          declaration: `public required global::Bead.Notifier<${notifiedOf(procedure)}> ${upperFirst(procedure.procedureName)} ${accessorsOf(deprecationOf(service, procedure))}`,
        };
      })
    );
    classOf(
      {
        type: `${name}Outbound`,
        doc: `What the server side of ${shown} sends: to every subscriber, or to the connections a helper names.`,
      },
      [
        {
          doc: [`${INDENT}/// <summary>${NOTIFY_DOC}</summary>`],
          declaration: `public required ${name}Notifiers Notify { get; init; }`,
        },
        ...HELPERS.map((helper) => {
          return {
            doc: [`${INDENT}/// <summary>${helper.doc}</summary>`],
            declaration: `public required global::System.Func<${helper.takes}, ${givenOf(helper.name)}> ${helper.name} { get; init; }`,
          };
        }),
      ]
    );
    resolversOf(`${name}Resolvers`, {
      doc: `Each procedure's resolver the server side of ${shown} answers, by its rpc's name: every one is required.`,
      held: servedSide.answered,
    });
  }

  if (calledSide !== undefined) {
    classOf(
      {
        type: `${name}Windows`,
        doc: `The window each procedure of ${shown} that notifies is asked for; none, unpaced.`,
        record: {
          entry: 'int?',
          names: calledSide.notifying.map((procedure) => {
            return [procedure.procedureName, upperFirst(procedure.procedureName)] as const;
          }),
        },
      },
      calledSide.notifying.map((procedure) => {
        return {
          doc: [
            `${INDENT}/// <summary>The window of <c>${procedure.procedureName}</c>, a whole number above 0.</summary>`,
            ...obsoleteOf(deprecationOf(service, procedure), INDENT),
          ],
          declaration: `public int? ${upperFirst(procedure.procedureName)} { get; init; }`,
        };
      })
    );
    classOf(
      {
        type: `${name}Notifications`,
        doc: `The notification of each procedure of ${shown} that notifies.`,
      },
      calledSide.notifying.map((procedure) => {
        return {
          doc: [
            `${INDENT}/// <summary>The notification of <c>${procedure.procedureName}</c>.</summary>`,
          ],
          declaration: `public required global::Bead.INotification<${typeOf(procedure.request)}, ${notifiedOf(procedure)}> ${upperFirst(procedure.procedureName)} ${accessorsOf(deprecationOf(service, procedure))}`,
        };
      })
    );
    resolversOf(`${name}CommandResolvers`, {
      doc: `Each command's resolver a client side of ${shown} answers, by its rpc's name: every one is required.`,
      held: calledSide.commands,
    });
  }

  if (servedSide !== undefined) {
    // * the server: the layer's members, its options the layer's, typed by the service
    const server = `${name}Server`;
    const layer = `global::Bead.ServiceServer<${procedures}>`;
    const serverOptions = `global::Bead.ServiceServerOptions<${procedures}>`;
    // a helper's lambda, a member of the outbound's initializer: what it gives, made as it is called
    const helped = ({ name: helper, parameter }: (typeof HELPERS)[number]): string => {
      const at = INDENT.repeat(4);
      const commands = initializerOf(`${name}Commands`, {
        members: servedSide.commands.map((procedure) => {
          const rpc = upperFirst(procedure.procedureName);

          return [rpc, `_service.CommandOf(${procedures}.${rpc}, ${parameter})`] as const;
        }),
        indent: `${at}${INDENT}`,
      });

      return [
        `(${parameter}) =>`,
        `${INDENT.repeat(3)}{`,
        ...statementOf('return ', {
          value: initializerOf(givenOf(helper), {
            members: [
              ...(helper === 'To' ? [['Command', commands.join('\n')] as const] : []),
              ['Notify', `NotifiersTo(global::Bead.Recipients.${helper}(${parameter}))`] as const,
            ],
            indent: at,
          }),
          indent: at,
        }),
        `${INDENT.repeat(3)}}`,
      ].join('\n');
    };
    const holders = statementOf('Outbound = ', {
      value: initializerOf(`${name}Outbound`, {
        members: [
          ['Notify', 'NotifiersTo(global::Bead.Recipients.Every)'] as const,
          ...HELPERS.map((helper) => {
            return [helper.name, helped(helper)] as const;
          }),
        ],
        indent: `${INDENT}${INDENT}`,
      }),
      indent: `${INDENT}${INDENT}`,
    });

    lines.push(
      '',
      `/// <summary>The server side of ${shown}, offered on one Bead server: only its resolvers are written.</summary>`,
      ...serviceMark,
      `public sealed class ${server}`,
      '{',
      `${INDENT}private readonly ${layer} _service;`,
      ''
    );

    if (hooks.length > 0) {
      lines.push(
        `${INDENT}/// <summary>The server side of ${shown}, given the layer's options, its hooks among them, required since a procedure names one: ${hookNames}.</summary>`,
        `${INDENT}public ${server}(${serverOptions} options)`,
        `${INDENT}{`,
        `${INDENT}${INDENT}_service = new(${procedures}.${servedOf}, options);`,
        ...holders,
        `${INDENT}}`
      );
    } else {
      lines.push(
        `${INDENT}/// <summary>The server side of ${shown}, whose procedures name no hook.</summary>`,
        `${INDENT}public ${server}()`,
        `${INDENT}${INDENT}: this(new ${layer}(${procedures}.${servedOf}))`,
        `${INDENT}{`,
        `${INDENT}}`,
        '',
        `${INDENT}/// <summary>The server side of ${shown}, given the layer's options, which name no hook.</summary>`,
        `${INDENT}public ${server}(${serverOptions} options)`,
        `${INDENT}${INDENT}: this(new ${layer}(${procedures}.${servedOf}, options))`,
        `${INDENT}{`,
        `${INDENT}}`,
        '',
        `${INDENT}private ${server}(${layer} service)`,
        `${INDENT}{`,
        `${INDENT}${INDENT}_service = service;`,
        ...holders,
        `${INDENT}}`
      );
    }

    lines.push(
      '',
      `${INDENT}/// <summary>What it sends: to every subscriber, or to the connections a helper names.</summary>`,
      `${INDENT}public ${name}Outbound Outbound { get; }`,
      '',
      `${INDENT}/// <summary>${NOTIFY_DOC}</summary>`,
      `${INDENT}public ${name}Notifiers Notify`,
      `${INDENT}{`,
      `${INDENT}${INDENT}get`,
      `${INDENT}${INDENT}{`,
      `${INDENT}${INDENT}${INDENT}return Outbound.Notify;`,
      `${INDENT}${INDENT}}`,
      `${INDENT}}`,
      '',
      ...HELPERS.flatMap((helper) => {
        return [
          `${INDENT}/// <summary>${helper.doc}</summary>`,
          `${INDENT}public ${givenOf(helper.name)} ${helper.name}(${helper.takes} ${helper.parameter})`,
          `${INDENT}{`,
          `${INDENT}${INDENT}return Outbound.${helper.name}(${helper.parameter});`,
          `${INDENT}}`,
          '',
        ];
      }),
      `${INDENT}/// <summary>Registers a request's resolver, before or after the offer.</summary>`,
      `${INDENT}public void On<TRequest, TResult, TFailure>(`,
      `${INDENT}${INDENT}global::Bead.RequestProcedure<${procedures}, TRequest, TResult, TFailure> procedure,`,
      `${INDENT}${INDENT}global::Bead.ServiceResolverCallback<TRequest, TResult, TFailure> callback)`,
      `${INDENT}${INDENT}where TFailure : global::Bead.IApplicationFailure`,
      `${INDENT}{`,
      `${INDENT}${INDENT}_service.On(procedure, callback);`,
      `${INDENT}}`,
      '',
      `${INDENT}/// <summary>Registers the resolver of a procedure that notifies, before or after the offer.</summary>`,
      `${INDENT}public void On<TRequest, TResult, TNotification, TFailure>(`,
      `${INDENT}${INDENT}global::Bead.RequestProcedure<${procedures}, TRequest, TResult, TNotification, TFailure> procedure,`,
      `${INDENT}${INDENT}global::Bead.ServiceNotificationResolverCallback<TRequest, TResult, TFailure> callback)`,
      `${INDENT}${INDENT}where TFailure : global::Bead.IApplicationFailure`,
      `${INDENT}{`,
      `${INDENT}${INDENT}_service.On(procedure, callback);`,
      `${INDENT}}`,
      '',
      ...(servedSide.answered.length === 0
        ? []
        : [
            `${INDENT}/// <summary>Registers every resolver of a set, each as <c>On</c> of its procedure would.</summary>`,
            `${INDENT}public void On(${name}Resolvers resolvers)`,
            `${INDENT}{`,
            `${INDENT}${INDENT}global::System.ArgumentNullException.ThrowIfNull(resolvers);`,
            ...servedSide.answered.map((procedure) => {
              const rpc = upperFirst(procedure.procedureName);

              return `${INDENT}${INDENT}_service.On(${procedures}.${rpc}, resolvers.${rpc});`;
            }),
            `${INDENT}}`,
            '',
          ]),
      `${INDENT}/// <summary>Offers every resolver, now and later, on <paramref name="server"/>, once.</summary>`,
      `${INDENT}public void Offer(global::Bead.IBeadServer server)`,
      `${INDENT}{`,
      `${INDENT}${INDENT}_service.Offer(server);`,
      `${INDENT}}`,
      '',
      `${INDENT}/// <summary>The procedures a client calls that no resolver answers yet.</summary>`,
      `${INDENT}public global::System.Collections.Generic.IReadOnlyList<global::Bead.Procedure> ProceduresWithoutResolver()`,
      `${INDENT}{`,
      `${INDENT}${INDENT}return _service.ProceduresWithoutResolver();`,
      `${INDENT}}`,
      '',
      // static where it reads nothing of its instance: CA1822 asks for it at `latest-recommended`
      `${INDENT}private ${servedSide.notifying.length === 0 ? 'static ' : ''}${name}Notifiers NotifiersTo(global::Bead.Recipients recipients)`,
      `${INDENT}{`,
      ...statementOf('return ', {
        value: initializerOf(`${name}Notifiers`, {
          members: servedSide.notifying.map((procedure) => {
            const rpc = upperFirst(procedure.procedureName);

            return [rpc, `_service.NotifierOf(${procedures}.${rpc}, recipients)`] as const;
          }),
          indent: `${INDENT}${INDENT}`,
        }),
        indent: `${INDENT}${INDENT}`,
      }),
      `${INDENT}}`,
      '}'
    );
  }

  if (calledSide !== undefined) {
    // * the client: a requester of each procedure its server answers, by its rpc's name
    const client = `${name}Client`;

    lines.push(
      '',
      `/// <summary>The client side of ${shown}, over one Bead client: a requester of each procedure its server answers, by its name.</summary>`,
      ...serviceMark,
      `public sealed class ${client}`,
      '{',
      `${INDENT}private readonly global::Bead.ServiceClient<${procedures}> _service;`,
      '',
      `${INDENT}/// <summary>The client side of ${shown}, over its Bead client, given the layer's options: the windows of its notifications, and whether it validates.</summary>`,
      `${INDENT}public ${client}(global::Bead.IClient client, global::Bead.ServiceClientOptions<${procedures}>? options = null)`,
      `${INDENT}{`,
      `${INDENT}${INDENT}_service = new(${procedures}.${calledOf}, client, options);`,
      ...calledSide.answered.map((procedure) => {
        const rpc = upperFirst(procedure.procedureName);

        return `${INDENT}${INDENT}${rpc} = _service.RequesterOf(${procedures}.${rpc});`;
      }),
      ...statementOf('Notifications = ', {
        value: initializerOf(`${name}Notifications`, {
          members: calledSide.notifying.map((procedure) => {
            const rpc = upperFirst(procedure.procedureName);

            return [rpc, `_service.NotificationOf(${procedures}.${rpc})`] as const;
          }),
          indent: `${INDENT}${INDENT}`,
        }),
        indent: `${INDENT}${INDENT}`,
      }),
      `${INDENT}}`
    );

    for (const procedure of calledSide.answered) {
      lines.push(
        '',
        ...callDocOf(procedure, INDENT),
        ...obsoleteOf(deprecationOf(service, procedure), INDENT),
        `${INDENT}public ${callOf(procedure)} ${upperFirst(procedure.procedureName)} { get; }`
      );
    }

    lines.push(
      '',
      `${INDENT}/// <summary>The notification of each procedure that notifies, at the window its options gave, or unpaced.</summary>`,
      `${INDENT}public ${name}Notifications Notifications { get; }`,
      '',
      ...(calledSide.commands.length === 0
        ? []
        : [
            `${INDENT}/// <summary>Registers every resolver of a set, each as <c>On</c> of its procedure would.</summary>`,
            `${INDENT}public void On(${name}CommandResolvers resolvers)`,
            `${INDENT}{`,
            `${INDENT}${INDENT}global::System.ArgumentNullException.ThrowIfNull(resolvers);`,
            ...calledSide.commands.map((procedure) => {
              const rpc = upperFirst(procedure.procedureName);

              return `${INDENT}${INDENT}_service.On(${procedures}.${rpc}, resolvers.${rpc});`;
            }),
            `${INDENT}}`,
            '',
          ]),
      `${INDENT}/// <summary>Registers the resolver of a command it answers.</summary>`,
      `${INDENT}public void On<TRequest, TResult, TFailure>(`,
      `${INDENT}${INDENT}global::Bead.CommandProcedure<${procedures}, TRequest, TResult, TFailure> procedure,`,
      `${INDENT}${INDENT}global::Bead.ServiceResolverCallback<TRequest, TResult, TFailure> callback)`,
      `${INDENT}${INDENT}where TFailure : global::Bead.IApplicationFailure`,
      `${INDENT}{`,
      `${INDENT}${INDENT}_service.On(procedure, callback);`,
      `${INDENT}}`,
      '}'
    );
  }

  return lines;
};
