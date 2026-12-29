// ── Templates ─────────────────────────────────────────────────────────────────

// What the Rust target prints for one service (decision 0051): its descriptors, made once a process
// behind a `LazyLock`, since the service layer matches a descriptor by its identity; its catalogue,
// a constant a failure; the records of its hooks and of its windows, and the options its server and
// its client side take; the records of the handles its sides hold, a field a requester, a command, a
// notifier or a notification; a server where only resolvers are written, one `on_<procedure>` a
// procedure it serves; and a client holding a requester of each procedure its server answers. Each
// side and the records it holds are printed over the procedures it holds, a side that holds none
// left out (decision 0048). A `proto` binding's codec is `bead_protobuf`'s of its message, which
// Buffa writes under the output's `messages` root, and a request whose message holds rules is judged
// by its generated rules (decision 0035). Every runtime item is named from its crate's root,
// `::bead::…`, `::bead_protobuf::…`, `::std::…`, `::core::…`, so no item of the module takes its
// place. Every description goes through `docOf`, the one writer of a documentation comment, and
// every deprecation through `deprecatedOf`, the one writer of the mark, on each item the file
// writes for it, as `#[deprecated]` marks a deprecated item in Rust.

// dependencies

import {
  type AdmissionRule,
  holdsSeveral,
  type ListedAdmissionRule,
  rulesOf,
} from '../../model/admission.ts';
import type { IBinding, IDeprecation, IProcedureEntry } from '../../model/blueprint.ts';
import { deprecationOf, type IServiceModel, isMessage } from '../../model/service.ts';
import { INDENT, joined, statementOf } from '../lines.ts';
import { deprecationTextOf } from '../target.ts';
import { identifierOf, snakeIdentifierOf, toSnakeCase } from './names.ts';

// types

/** What a service is printed with. */
export interface IRustTemplateOptions {
  /** A message's path from the service's module, by its full name: `super::super::messages::…`. */
  readonly messageOf: (fullName: string) => string;
  /** The rules of each message a request's rules reach, by its full name: their function's name. */
  readonly validators: ReadonlyMap<string, string>;
}

/** What a binding's codec is, as the service's file and the route table write it. */
export interface IRustCodecTypes {
  /** Its codec's type: `bead_protobuf`'s of its message, or a native one. */
  readonly codecTypeOf: (binding: IBinding) => string;
  /** The value its codec reads and writes: its message's own type, a native codec's by its trait. */
  readonly codecValueOf: (binding: IBinding) => string;
}

// a field of a record: its documentation's and its marks' lines, then its declaration
interface IField {
  readonly doc: readonly string[];
  readonly declaration: string;
}

// constants

// the codec of each encoding that is no message's, a value of its own type
const NATIVE = Object.freeze({
  raw: '::bead::RawCodec',
  text: '::bead::TextCodec',
  json: '::bead::JsonCodec',
} as const);

/** The runtime's `ProgrammerError`, by its path from the crate's root. */
export const ERROR = '::bead::ProgrammerError';

const ERROR_LINK = `[\`ProgrammerError\`](${ERROR})`;

// what a server side sends with no helper
const NOTIFY_DOC = "Notifies each procedure's subscribers.";

// the helpers that name the connections a notification or a command goes to, in their order: what
// each takes, its argument's name, and the recipients it makes of it
const HELPERS = Object.freeze([
  {
    name: 'to',
    takes: 'connection_handle: &::bead::ConnectionHandle',
    argument: 'connection_handle',
    recipients: '::bead::Recipients::To(::std::sync::Arc::clone(connection_handle))',
    doc: 'Its commands and its notifications to the one connection a handle names.',
  },
  {
    name: 'to_each',
    takes: 'connection_handles: Handles',
    argument: 'connection_handles',
    recipients: '::bead::Recipients::to_each(connection_handles)',
    doc: 'Its notifications to each connection of a list of handles, once each.',
  },
  {
    name: 'to_others',
    takes: 'connection_handle: &::bead::ConnectionHandle',
    argument: 'connection_handle',
    recipients: '::bead::Recipients::ToOthers(::std::sync::Arc::clone(connection_handle))',
    doc: 'Its notifications to every connection but the one a handle names.',
  },
] as const);

// ! the characters rustc refuses in a comment or a literal: a lone CR, which ends no line of Rust's,
// and the bidirectional controls of CVE-2021-42574 (`text_direction_codepoint_in_comment` and
// `_in_literal`)
const REFUSED = /[\r\u{202A}-\u{202E}\u{2066}-\u{2069}]/gu;

// helpers

const hexOf = (character: string): string => {
  return (character.codePointAt(0) ?? 0).toString(16).toUpperCase();
};

// text as an HTML block holds it: `&`, `<` and `>` by their entities, and each character rustc
// refuses in a comment by its numeric reference
const htmlOf = (text: string): string => {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replace(REFUSED, (character) => {
      return `&#x${hexOf(character)};`;
    });
};

/**
 * A string as a Rust literal, whatever it holds: `\` and `"` escaped, a line's end, a tab and every
 * other control character, and each character rustc refuses in a literal, as `\u{…}` or its own
 * escape.
 */
export const literalOf = (text: string): string => {
  const escaped = Array.from(text)
    .map((character) => {
      if (character === '\\' || character === '"') {
        return `\\${character}`;
      }

      if (character === '\n') {
        return '\\n';
      }

      if (character === '\r') {
        return '\\r';
      }

      if (character === '\t') {
        return '\\t';
      }

      // oxlint-disable-next-line no-control-regex -- the controls are the characters it escapes
      return /[\u{0}-\u{1F}\u{7F}\u{202A}-\u{202E}\u{2066}-\u{2069}]/u.test(character)
        ? `\\u{${hexOf(character)}}`
        : character;
    })
    .join('');

  return `"${escaped}"`;
};

/**
 * `text` as `///` lines at `indent`: `summary`, beadc's own line, in Markdown, then the
 * description, an HTML block of one `<p>` a paragraph, its text escaped as HTML's (CommonMark
 * 0.31.2, §4.6), so that rustdoc reads no Markdown of it; then `sections`, the template's own, each
 * a heading and its lines.
 */
export const docOf = (
  text: {
    readonly summary: string;
    readonly description?: string | undefined;
    readonly sections?: readonly string[];
  },
  indent: string
): string[] => {
  const paragraphs =
    text.description === undefined
      ? []
      : text.description.split(/\n[ \t]*\n/u).map((paragraph) => {
          const lines = paragraph.split('\n').map(htmlOf);

          return lines.map((line, at) => {
            return `${at === 0 ? '<p>' : ''}${line}${at === lines.length - 1 ? '</p>' : ''}`;
          });
        });
  const blocks = [
    [text.summary],
    ...paragraphs,
    ...(text.sections ?? []).map((section) => {
      return section.split('\n');
    }),
  ];

  return blocks.flatMap((block, at) => {
    return [
      ...(at === 0 ? [] : [`${indent}///`]),
      ...block.map((line) => {
        return line === '' ? `${indent}///` : `${indent}/// ${line}`;
      }),
    ];
  });
};

/** The mark of `deprecation` at `indent`: none, or one `#[deprecated]` line with its text. */
export const deprecatedOf = (deprecation: IDeprecation | undefined, indent: string): string[] => {
  return deprecation === undefined
    ? []
    : [`${indent}#[deprecated(note = ${literalOf(deprecationTextOf(deprecation))})]`];
};

// what a procedure admits, in the words its documentation ends with
const admitsOf = (admission: AdmissionRule): string => {
  if (admission === 'none') {
    return 'every call';
  }

  return rulesOf(admission)
    .map((rule, index) => {
      const call = index === 0 ? 'a call' : 'one';

      return rule === 'session'
        ? `${call} in a session`
        : `${call} its hook \`${rule.hook}\` admits`;
    })
    .join(', then ');
};

// a rule of `type`, `AdmissionRule` or `ListedAdmissionRule`, whose variants bear the same names
const ruleOf = (rule: ListedAdmissionRule, type: string): string => {
  return rule === 'session'
    ? `::bead::${type}::Session`
    : `::bead::${type}::Hook(${literalOf(rule.hook)})`;
};

const admissionOf = (admission: AdmissionRule): string => {
  if (admission === 'none') {
    return '::bead::AdmissionRule::None';
  }

  const several = holdsSeveral(admission);
  const rules = rulesOf(admission)
    .map((rule) => {
      return ruleOf(rule, several ? 'ListedAdmissionRule' : 'AdmissionRule');
    })
    .join(', ');

  return several ? `::bead::AdmissionRule::AllOf(&[${rules}])` : rules;
};

/** The `# Errors` section of a function that answers a `ProgrammerError`, `cause` its case. */
export const errorsOf = (cause: string): string => {
  return `# Errors\n\nA ${ERROR_LINK} ${cause}.`;
};

/** What a binding's codec is, each message by the path `messageOf` gives it. */
export const codecTypesOf = (messageOf: (fullName: string) => string): IRustCodecTypes => {
  const codecTypeOf = (binding: IBinding): string => {
    return isMessage(binding)
      ? `::bead_protobuf::ProtoCodec<${messageOf(binding.message)}>`
      : NATIVE[binding.encoding as keyof typeof NATIVE];
  };

  return {
    codecTypeOf,
    codecValueOf: (binding) => {
      return isMessage(binding)
        ? messageOf(binding.message)
        : `<${codecTypeOf(binding)} as ::bead::PayloadCodec>::Value`;
    },
  };
};

// a struct of `fields` at the file's root, after its documentation and marks; a unit struct where
// it holds none
const structOf = (
  head: { readonly doc: readonly string[]; readonly derives: string; readonly name: string },
  fields: readonly IField[]
): string[] => {
  if (fields.length === 0) {
    return [...head.doc, head.derives, `pub struct ${head.name};`];
  }

  return [
    ...head.doc,
    head.derives,
    `pub struct ${head.name} {`,
    ...fields.flatMap((field) => {
      return [...field.doc, `${INDENT}${field.declaration}`];
    }),
    '}',
  ];
};

// a value of a record of `fields`, each `name: value` on a line of its own at `indent`; its name
// alone for a unit struct
const recordValueOf = (
  name: string,
  details: { readonly fields: readonly (readonly [string, string])[]; readonly indent: string }
): string[] => {
  if (details.fields.length === 0) {
    return [name];
  }

  return [
    `${name} {`,
    ...details.fields.map(([field, value]) => {
      return `${details.indent}${INDENT}${field}: ${value},`;
    }),
    `${details.indent}}`,
  ];
};

// definition

/**
 * Prints `model`'s service as lines of Rust, in its package's module: its server and its records
 * over the procedures its server holds, its client and its own over those its client holds, each
 * side left out where it holds none (decision 0048).
 */
export const printService = (model: IServiceModel, options: IRustTemplateOptions): string[] => {
  const { service, server: servedSide, client: calledSide } = model;
  const name = service.serviceName;
  const shown = `\`${service.proto?.fullName ?? name}\``;
  const procedures = `${name}Procedures`;
  const failures = `${name}Failures`;
  const hooks = servedSide?.hooks ?? [];
  const hookNames = hooks
    .map((hook) => {
      return hook.name;
    })
    .join(', ');
  // * every type the file declares for a deprecated service is marked
  const serviceMark = deprecatedOf(service.deprecation, '');
  const fieldOf = (procedure: IProcedureEntry): string => {
    return snakeIdentifierOf(procedure.procedureName);
  };
  // prefixed, clear of the functions that type holds beside them, `get` and `made`
  const describerNameOf = (procedure: IProcedureEntry): string => {
    return `describe_${toSnakeCase(procedure.procedureName)}`;
  };
  const { codecTypeOf, codecValueOf } = codecTypesOf(options.messageOf);
  const codecOf = (binding: IBinding): string => {
    return isMessage(binding)
      ? '::bead_protobuf::ProtoCodec::new()?'
      : NATIVE[binding.encoding as keyof typeof NATIVE];
  };
  const notificationOf = (procedure: IProcedureEntry): IBinding => {
    return procedure.notification ?? procedure.result;
  };
  const pairOf = (procedure: IProcedureEntry): string => {
    return `${codecTypeOf(procedure.request)}, ${codecTypeOf(procedure.result)}`;
  };
  const descriptorTypeOf = (procedure: IProcedureEntry): string => {
    return procedure.procedureKind === 'notifies'
      ? `::bead::NotifyingDescriptor<${pairOf(procedure)}, ${codecTypeOf(notificationOf(procedure))}>`
      : `::bead::Descriptor<${pairOf(procedure)}>`;
  };
  const lines: string[] = [];

  // * the descriptors: a field a procedure, made once a process
  lines.push(
    ...structOf(
      {
        doc: [
          ...docOf(
            {
              summary: `The procedures of ${shown}: service ${String(service.serviceId)}, revision ${String(service.serviceRevision)}.`,
              description: service.description,
            },
            ''
          ),
          ...serviceMark,
          '#[derive(Debug, Clone)]',
        ],
        derives: '#[non_exhaustive]',
        name: procedures,
      },
      service.procedures.map((procedure) => {
        const kind =
          procedure.procedureKind === 'command'
            ? `The command \`${procedure.procedureName}\`, which admits`
            : procedure.procedureKind === 'notifies'
              ? `The procedure \`${procedure.procedureName}\`, which notifies and admits`
              : `The procedure \`${procedure.procedureName}\`, which admits`;

        return {
          doc: [
            ...docOf(
              {
                summary: `${kind} ${admitsOf(procedure.admission)}.`,
                description: procedure.description,
              },
              INDENT
            ),
            ...deprecatedOf(deprecationOf(service, procedure), INDENT),
          ],
          declaration: `pub ${fieldOf(procedure)}: ${descriptorTypeOf(procedure)},`,
        };
      })
    )
  );

  // * a procedure's descriptor, made by a function of its own, so that no function grows with the
  // service
  const describerOf = (procedure: IProcedureEntry): string[] => {
    const at = `${INDENT}${INDENT}`;
    const deprecation =
      procedure.deprecation === undefined
        ? 'None'
        : procedure.deprecation.message === undefined
          ? 'Some(::bead::Deprecation { message: None })'
          : `Some(::bead::Deprecation { message: Some(${literalOf(procedure.deprecation.message)}.to_owned()) })`;
    const listed = procedure.failures.map((failure) => {
      return `${failures}::${identifierOf(failure)}`;
    });
    const message = procedure.request.message;
    const rules = message === undefined ? undefined : options.validators.get(message);
    const made = procedure.procedureKind === 'notifies' ? `${at}${INDENT}` : at;
    const init = [
      '::bead::DescriptorInit {',
      `${made}${INDENT}procedure: ::bead::Procedure {`,
      `${made}${INDENT}${INDENT}service_id: ${String(service.serviceId)},`,
      `${made}${INDENT}${INDENT}procedure_id: ${String(procedure.procedureId)},`,
      `${made}${INDENT}${INDENT}service_revision: ${String(service.serviceRevision)},`,
      `${made}${INDENT}${INDENT}procedure_name: ${literalOf(procedure.procedureName)}.to_owned(),`,
      `${made}${INDENT}${INDENT}procedure_kind: None,`,
      `${made}${INDENT}${INDENT}maximum_payload_bytes: ${procedure.maximumPayloadBytes === undefined ? 'None' : `Some(${String(procedure.maximumPayloadBytes)})`},`,
      `${made}${INDENT}${INDENT}deprecation: ${deprecation},`,
      `${made}${INDENT}},`,
      `${made}${INDENT}admission: ${admissionOf(procedure.admission)},`,
      `${made}${INDENT}failures: ${listed.length === 0 ? '::std::vec::Vec::new()' : `::std::vec![${listed.join(', ')}]`},`,
      `${made}${INDENT}request: ${codecOf(procedure.request)},`,
      `${made}${INDENT}result: ${codecOf(procedure.result)},`,
      `${made}${INDENT}validate: ${rules === undefined ? 'None' : `Some(::bead_protobuf::validator_of(${rules}))`},`,
      `${made}}`,
    ];
    const kind = procedure.procedureKind === 'command' ? 'command_of' : 'request_of';
    const [first, ...rest] = init;
    const body =
      procedure.procedureKind === 'notifies'
        ? [
            `${at}::bead::notifying_of(`,
            `${at}${INDENT}${init.join('\n')},`,
            `${at}${INDENT}${codecOf(notificationOf(procedure))},`,
            `${at})`,
          ]
        : [
            `${at}::bead::${kind}(${String(first)}`,
            ...rest.slice(0, -1),
            `${String(rest.at(-1))})`,
          ];

    return [
      '',
      `${INDENT}// the descriptor of \`${procedure.procedureName}\``,
      `${INDENT}fn ${describerNameOf(procedure)}() -> Result<${descriptorTypeOf(procedure)}, ${ERROR}> {`,
      ...body,
      `${INDENT}}`,
    ];
  };

  lines.push(
    '',
    `impl ${procedures} {`,
    ...docOf(
      {
        summary: `Each procedure of ${shown}, described once a process: the one set its server side and its client side match a descriptor against.`,
        sections: [errorsOf('where the runtime refuses a descriptor or a codec of the service')],
      },
      INDENT
    ),
    `${INDENT}pub fn get() -> Result<&'static Self, ${ERROR}> {`,
    `${INDENT}${INDENT}static PROCEDURES: ::std::sync::LazyLock<Result<${procedures}, ${ERROR}>> =`,
    `${INDENT}${INDENT}${INDENT}::std::sync::LazyLock::new(${procedures}::made);`,
    '',
    `${INDENT}${INDENT}PROCEDURES.as_ref().map_err(::core::clone::Clone::clone)`,
    `${INDENT}}`,
    '',
    `${INDENT}fn made() -> Result<Self, ${ERROR}> {`,
    `${INDENT}${INDENT}Ok(Self {`,
    ...service.procedures.map((procedure) => {
      return `${INDENT}${INDENT}${INDENT}${fieldOf(procedure)}: Self::${describerNameOf(procedure)}()?,`;
    }),
    `${INDENT}${INDENT}})`,
    `${INDENT}}`,
    ...service.procedures.flatMap(describerOf),
    '',
    `${INDENT}/// Every procedure, in their ids' order: what its server side and its client side are built over.`,
    `${INDENT}#[must_use]`,
    `${INDENT}pub fn all(&self) -> ::std::vec::Vec<::bead::ServiceProcedure> {`,
    `${INDENT}${INDENT}::std::vec![`,
    ...service.procedures.map((procedure) => {
      return `${INDENT}${INDENT}${INDENT}::bead::ServiceProcedure::from(&self.${fieldOf(procedure)}),`;
    }),
    `${INDENT}${INDENT}]`,
    `${INDENT}}`,
    '}'
  );

  // * the catalogue: a constant a failure, and whether a failure received is one of it
  lines.push(
    '',
    ...docOf(
      {
        summary: `The failures of ${shown}: service ${String(service.serviceId)}'s catalogue, and whether a failure received is one of it.`,
      },
      ''
    ),
    ...serviceMark,
    '#[derive(Debug, Clone, Copy)]',
    `pub struct ${failures};`,
    '',
    `impl ${failures} {`
  );

  for (const failure of service.failures) {
    lines.push(
      ...docOf(
        {
          summary: `The failure \`${failure.failureName}\`, code ${String(failure.code)}.`,
          description: failure.description,
        },
        INDENT
      ),
      ...deprecatedOf(failure.deprecation, INDENT),
      `${INDENT}pub const ${identifierOf(failure.failureName)}: ::bead::ListedFailure = ::bead::ListedFailure::new(`,
      `${INDENT}${INDENT}${literalOf(failure.failureName)},`,
      `${INDENT}${INDENT}::core::num::NonZeroU16::new(${String(failure.code)}).expect("a failure's code, from 1 to 65,535 (spec 9.5)"),`,
      `${INDENT});`,
      ''
    );
  }

  lines.push(
    ...docOf(
      {
        summary: `The catalogue of service ${String(service.serviceId)}, every failure of it, made once a process.`,
        sections: [errorsOf('where the runtime refuses the catalogue')],
      },
      INDENT
    ),
    `${INDENT}pub fn catalogue() -> Result<&'static ::bead::FailureCatalogue, ${ERROR}> {`,
    `${INDENT}${INDENT}static CATALOGUE: ::std::sync::LazyLock<Result<::bead::FailureCatalogue, ${ERROR}>> =`,
    `${INDENT}${INDENT}${INDENT}::std::sync::LazyLock::new(|| {`,
    `${INDENT}${INDENT}${INDENT}${INDENT}::bead::failures_of(${String(service.serviceId)}, &[${service.failures
      .map((failure) => {
        return `${failures}::${identifierOf(failure.failureName)}`;
      })
      .join(', ')}])`,
    `${INDENT}${INDENT}${INDENT}});`,
    '',
    `${INDENT}${INDENT}CATALOGUE.as_ref().map_err(::core::clone::Clone::clone)`,
    `${INDENT}}`,
    '',
    `${INDENT}/// Whether \`error\` is \`failure\`, answered by a procedure of this service.`,
    `${INDENT}#[must_use]`,
    `${INDENT}pub fn is(error: &::bead::CallError, failure: &::bead::ListedFailure) -> bool {`,
    `${INDENT}${INDENT}Self::catalogue().is_ok_and(|catalogue| catalogue.is(error, failure))`,
    `${INDENT}}`,
    '}'
  );

  // a record of handles over `held`, its field a procedure's, deprecated with it
  const handlesOf = (details: {
    readonly name: string;
    readonly summary: string;
    readonly held: readonly IProcedureEntry[];
    readonly fieldDoc: (procedure: IProcedureEntry) => string[];
    readonly type: (procedure: IProcedureEntry) => string;
  }): string[] => {
    return [
      '',
      ...structOf(
        {
          doc: [
            ...docOf({ summary: details.summary }, ''),
            ...serviceMark,
            '#[derive(Debug, Clone)]',
          ],
          derives: '#[non_exhaustive]',
          name: details.name,
        },
        details.held.map((procedure) => {
          return {
            doc: [
              ...details.fieldDoc(procedure),
              ...deprecatedOf(deprecationOf(service, procedure), INDENT),
            ],
            declaration: `pub ${fieldOf(procedure)}: ${details.type(procedure)},`,
          };
        })
      ),
    ];
  };
  const callDocOf = (procedure: IProcedureEntry): string[] => {
    const kind = procedure.procedureKind === 'command' ? 'command' : 'requester of';

    return docOf(
      {
        summary: `The ${kind} \`${procedure.procedureName}\`.`,
        description: procedure.description,
      },
      INDENT
    );
  };
  // a registration of a resolver of `procedure`, by `through`, the layer's method
  const registrationOf = (
    procedure: IProcedureEntry,
    details: { readonly summary: string; readonly through: string; readonly cause: string }
  ): string[] => {
    return [
      '',
      ...docOf({ summary: details.summary, sections: [errorsOf(details.cause)] }, INDENT),
      ...deprecatedOf(deprecationOf(service, procedure), INDENT),
      `${INDENT}pub fn on_${toSnakeCase(procedure.procedureName)}<F, Fut>(&self, resolver: F) -> Result<(), ${ERROR}>`,
      `${INDENT}where`,
      `${INDENT}${INDENT}F: Fn(`,
      `${INDENT}${INDENT}${INDENT}${INDENT}::bead::RequestProps<${codecValueOf(procedure.request)}>,`,
      `${INDENT}${INDENT}${INDENT}${INDENT}::bead::Response<${codecTypeOf(procedure.result)}>,`,
      `${INDENT}${INDENT}${INDENT}) -> Fut`,
      `${INDENT}${INDENT}${INDENT}+ Send`,
      `${INDENT}${INDENT}${INDENT}+ Sync`,
      `${INDENT}${INDENT}${INDENT}+ 'static,`,
      `${INDENT}${INDENT}Fut: ::core::future::Future<Output = Result<(), ::bead::ResolverError>> + Send + 'static,`,
      `${INDENT}{`,
      `${INDENT}${INDENT}self.service.${details.through}(`,
      `${INDENT}${INDENT}${INDENT}&self.procedures.${fieldOf(procedure)},`,
      `${INDENT}${INDENT}${INDENT}::std::sync::Arc::new(move |request, response| ::std::boxed::Box::pin(resolver(request, response))),`,
      `${INDENT}${INDENT})`,
      `${INDENT}}`,
    ];
  };

  // the registration of every resolver of a record over `held`, each through the layer
  const setOf = (held: readonly IProcedureEntry[], record: string): string[] => {
    return held.length === 0
      ? []
      : [
          '',
          ...docOf(
            {
              summary: 'Registers every resolver of a set, each as its own registration would.',
              sections: [errorsOf('for a resolver registered already, or one refused')],
            },
            INDENT
          ),
          `${INDENT}pub fn on(&self, resolvers: ${name}${record}) -> Result<(), ${ERROR}> {`,
          ...held.map((procedure) => {
            const field = fieldOf(procedure);
            const through = procedure.procedureKind === 'notifies' ? 'on_notifying' : 'on';

            return `${INDENT}${INDENT}self.service.${through}(&self.procedures.${field}, resolvers.${field})?;`;
          }),
          '',
          `${INDENT}${INDENT}Ok(())`,
          `${INDENT}}`,
        ];
  };

  // * a record of resolvers over `held`, a field a procedure, every one required: the struct literal
  // that builds it names each (E0063), and its `Debug` names no callback
  const resolversOf = (details: {
    readonly name: string;
    readonly summary: string;
    readonly held: readonly IProcedureEntry[];
  }): string[] => {
    if (details.held.length === 0) {
      return [];
    }

    return [
      '',
      ...structOf(
        {
          doc: [...docOf({ summary: details.summary }, ''), ...serviceMark],
          derives: '#[derive(Clone)]',
          name: details.name,
        },
        details.held.map((procedure) => {
          return {
            doc: [
              ...docOf(
                {
                  summary:
                    procedure.procedureKind === 'notifies'
                      ? `The resolver of \`${procedure.procedureName}\`, which notifies.`
                      : `The resolver of \`${procedure.procedureName}\`.`,
                },
                INDENT
              ),
              ...deprecatedOf(deprecationOf(service, procedure), INDENT),
            ],
            declaration: `pub ${fieldOf(procedure)}: ::bead::ResolverCallback<${pairOf(procedure)}>,`,
          };
        })
      ),
      '',
      `impl ::core::fmt::Debug for ${details.name} {`,
      `${INDENT}fn fmt(&self, formatter: &mut ::core::fmt::Formatter<'_>) -> ::core::fmt::Result {`,
      `${INDENT}${INDENT}formatter.debug_struct(${literalOf(details.name)}).finish_non_exhaustive()`,
      `${INDENT}}`,
      '}',
    ];
  };

  if (servedSide !== undefined) {
    // * the server's records: its hooks, its options, its commands and its notifiers
    lines.push(
      '',
      ...structOf(
        {
          doc: [
            ...docOf(
              {
                summary:
                  hooks.length === 0
                    ? `The hooks of ${shown}: none, since no procedure names one.`
                    : `The hooks of ${shown}, each by the name its procedures give it: every one is required.`,
              },
              ''
            ),
            ...serviceMark,
          ],
          derives: '#[derive(Debug, Clone)]',
          name: `${name}Admissions`,
        },
        hooks.map((hook) => {
          const admitted = hook.admitted
            .map((procedure) => {
              return `\`${procedure.procedureName}\``;
            })
            .join(', ');

          return {
            doc: docOf(
              { summary: `The hook \`${hook.name}\`, which admits a call to ${admitted}.` },
              INDENT
            ),
            declaration: `pub ${snakeIdentifierOf(hook.name)}: ::bead::AdmissionHook,`,
          };
        })
      )
    );

    const optionsFields: IField[] = [
      ...(hooks.length === 0
        ? []
        : [
            {
              doc: docOf({ summary: 'The hooks its procedures are admitted by.' }, INDENT),
              declaration: `pub admissions: ${name}Admissions,`,
            },
          ]),
      {
        doc: docOf(
          { summary: 'Whether its rules stop at the first violation: `false` when none.' },
          INDENT
        ),
        declaration: 'pub fail_fast: Option<bool>,',
      },
      {
        doc: docOf(
          {
            summary: 'Whether its commands judge their requests by their rules: `false` when none.',
          },
          INDENT
        ),
        declaration: 'pub validates: Option<bool>,',
      },
    ];

    lines.push(
      '',
      ...structOf(
        {
          doc: [
            ...docOf(
              {
                summary:
                  hooks.length === 0
                    ? `What the server side of ${shown} is given: how it judges requests.`
                    : `What the server side of ${shown} is given: its hooks, required since a procedure names one, and how it judges requests.`,
              },
              ''
            ),
            ...serviceMark,
            hooks.length === 0 ? '#[derive(Debug, Clone, Default)]' : '#[derive(Debug, Clone)]',
          ],
          derives: '#[non_exhaustive]',
          name: `${name}ServerOptions`,
        },
        optionsFields
      ),
      ...(hooks.length === 0
        ? []
        : [
            '',
            `impl ${name}ServerOptions {`,
            `${INDENT}/// The options of a server side admitting by \`admissions\`, every other option none.`,
            `${INDENT}#[must_use]`,
            `${INDENT}pub const fn new(admissions: ${name}Admissions) -> Self {`,
            `${INDENT}${INDENT}Self {`,
            `${INDENT}${INDENT}${INDENT}admissions,`,
            `${INDENT}${INDENT}${INDENT}fail_fast: None,`,
            `${INDENT}${INDENT}${INDENT}validates: None,`,
            `${INDENT}${INDENT}}`,
            `${INDENT}}`,
            '}',
          ]),
      ...handlesOf({
        name: `${name}Commands`,
        summary: `The commands of ${shown} to one connection, each by its name.`,
        held: servedSide.commands,
        fieldDoc: callDocOf,
        type: (procedure) => {
          return `::bead::Command<${pairOf(procedure)}>`;
        },
      }),
      ...handlesOf({
        name: `${name}Notifiers`,
        summary: `What notifies the subscribers of each procedure of ${shown} that notifies.`,
        held: servedSide.notifying,
        fieldDoc: (procedure) => {
          return docOf(
            { summary: `Notifies the subscribers of \`${procedure.procedureName}\`.` },
            INDENT
          );
        },
        type: (procedure) => {
          return `::bead::Notifier<${codecTypeOf(notificationOf(procedure))}>`;
        },
      }),
      ...resolversOf({
        name: `${name}Resolvers`,
        summary: `Each procedure's resolver the server side of ${shown} answers, by its name: every one is required.`,
        held: servedSide.answered,
      })
    );
  }

  if (calledSide !== undefined) {
    // * the client's records: its windows, its options, its requesters and its notifications
    lines.push(
      '',
      ...structOf(
        {
          doc: [
            ...docOf(
              {
                summary: `The window each procedure of ${shown} that notifies is asked for; none, unpaced.`,
              },
              ''
            ),
            ...serviceMark,
            '#[derive(Debug, Clone, Default)]',
          ],
          derives: '#[non_exhaustive]',
          name: `${name}Windows`,
        },
        calledSide.notifying.map((procedure) => {
          return {
            doc: [
              ...docOf(
                {
                  summary: `The window of \`${procedure.procedureName}\`, a whole number above 0.`,
                },
                INDENT
              ),
              ...deprecatedOf(deprecationOf(service, procedure), INDENT),
            ],
            declaration: `pub ${fieldOf(procedure)}: Option<u64>,`,
          };
        })
      ),
      '',
      ...structOf(
        {
          doc: [
            ...docOf(
              {
                summary: `What a client side of ${shown} is given besides its Bead client: whether it validates, and the windows of its notifications.`,
              },
              ''
            ),
            ...serviceMark,
            '#[derive(Debug, Clone, Default)]',
          ],
          derives: '#[non_exhaustive]',
          name: `${name}ClientOptions`,
        },
        [
          {
            doc: docOf(
              {
                summary:
                  'Whether the judging of a request stops at its first violation: `false` when none.',
              },
              INDENT
            ),
            declaration: 'pub fail_fast: Option<bool>,',
          },
          {
            doc: docOf(
              {
                summary:
                  'Whether each requester judges a request by its rules before it goes: `false` when none.',
              },
              INDENT
            ),
            declaration: 'pub validates: Option<bool>,',
          },
          {
            doc: docOf(
              { summary: 'The window of each procedure that notifies: unpaced when none.' },
              INDENT
            ),
            declaration: `pub windows: Option<${name}Windows>,`,
          },
        ]
      ),
      ...handlesOf({
        name: `${name}Requesters`,
        summary: `The requester of each procedure of ${shown} its server answers, its client's, by its name.`,
        held: calledSide.answered,
        fieldDoc: callDocOf,
        type: (procedure) => {
          return `::bead::Request<${pairOf(procedure)}>`;
        },
      }),
      ...handlesOf({
        name: `${name}Notifications`,
        summary: `The notification of each procedure of ${shown} that notifies.`,
        held: calledSide.notifying,
        fieldDoc: (procedure) => {
          return docOf({ summary: `The notification of \`${procedure.procedureName}\`.` }, INDENT);
        },
        type: (procedure) => {
          return `::bead::Notification<${pairOf(procedure)}, ${codecTypeOf(notificationOf(procedure))}>`;
        },
      }),
      ...resolversOf({
        name: `${name}CommandResolvers`,
        summary: `Each command's resolver a client side of ${shown} answers, by its name: every one is required.`,
        held: calledSide.commands,
      })
    );
  }

  // the layer's procedures a side is built over: every one, or its pick
  const builtOverOf = (held: readonly IProcedureEntry[]): string[] => {
    if (held.length === service.procedures.length) {
      return ['procedures.all()'];
    }

    return [
      '::std::vec![',
      ...held.map((procedure) => {
        return `${INDENT}${INDENT}${INDENT}::bead::ServiceProcedure::from(&procedures.${fieldOf(procedure)}),`;
      }),
      `${INDENT}${INDENT}]`,
    ];
  };

  if (servedSide !== undefined) {
    // * what the server sends: a requester a command, and the notifiers of every subscriber, each
    // helper giving the records made over the connections it names
    const outbound = `${name}Outbound`;
    // ! `ask_` keeps a command named `notify` clear of the notifiers' field
    const askOf = (procedure: IProcedureEntry): string => {
      return `ask_${toSnakeCase(procedure.procedureName)}`;
    };
    // a helper's function, `body` its one expression: the outbound's, and the server's over it
    const helperOf = (helper: (typeof HELPERS)[number], body: readonly string[]): string[] => {
      const head = `${INDENT}pub fn ${helper.name}`;
      const given =
        helper.name === 'to'
          ? `::bead::ServiceConnection<${name}Commands, ${name}Notifiers>`
          : `::bead::ServiceConnections<${name}Notifiers>`;

      return [
        '',
        ...docOf({ summary: helper.doc }, INDENT),
        `${INDENT}#[must_use]`,
        ...(helper.name === 'to_each'
          ? [
              `${head}<'handle, Handles>(&self, ${helper.takes}) -> ${given}`,
              `${INDENT}where`,
              `${INDENT}${INDENT}Handles: ::core::iter::IntoIterator<Item = &'handle ::bead::ConnectionHandle>,`,
              `${INDENT}{`,
            ]
          : [`${head}(&self, ${helper.takes}) -> ${given} {`]),
        ...body,
        `${INDENT}}`,
      ];
    };
    const at = `${INDENT}${INDENT}`;

    lines.push(
      '',
      ...docOf(
        {
          summary: `What the server side of ${shown} sends: to every subscriber, or to the connections a helper names.`,
        },
        ''
      ),
      ...serviceMark,
      '#[derive(Debug, Clone)]',
      '#[non_exhaustive]',
      `pub struct ${outbound} {`,
      ...servedSide.commands.map((procedure) => {
        return `${INDENT}${askOf(procedure)}: ::bead::CommandRequester<${pairOf(procedure)}>,`;
      }),
      `${INDENT}notify: ${name}Notifiers,`,
      '}',
      '',
      `impl ${outbound} {`,
      `${INDENT}/// ${NOTIFY_DOC}`,
      `${INDENT}#[must_use]`,
      `${INDENT}pub const fn notify(&self) -> &${name}Notifiers {`,
      `${at}&self.notify`,
      `${INDENT}}`,
      ...HELPERS.flatMap((helper) => {
        const notifiers = `self.notifiers_to(&${helper.recipients})`;

        return helperOf(
          helper,
          helper.name === 'to'
            ? [
                `${at}::bead::ServiceConnection::new(`,
                ...joined(`${at}${INDENT}`, {
                  lines: recordValueOf(`${name}Commands`, {
                    fields: servedSide.commands.map((procedure) => {
                      return [
                        fieldOf(procedure),
                        `self.${askOf(procedure)}.to(${helper.argument})`,
                      ] as const;
                    }),
                    indent: `${at}${INDENT}`,
                  }),
                  tail: ',',
                }),
                `${at}${INDENT}${notifiers},`,
                `${at})`,
              ]
            : [`${at}::bead::ServiceConnections::new(${notifiers})`]
        );
      }),
      '',
      // a service that notifies nothing has an empty record, whoever it is for
      ...(servedSide.notifying.length === 0
        ? [
            `${INDENT}fn notifiers_to(&self, _recipients: &::bead::Recipients) -> ${name}Notifiers {`,
            `${at}self.notify.clone()`,
          ]
        : [
            `${INDENT}fn notifiers_to(&self, recipients: &::bead::Recipients) -> ${name}Notifiers {`,
            ...joined(at, {
              lines: recordValueOf(`${name}Notifiers`, {
                fields: servedSide.notifying.map((procedure) => {
                  return [
                    fieldOf(procedure),
                    `self.notify.${fieldOf(procedure)}.addressed(recipients)`,
                  ] as const;
                }),
                indent: at,
              }),
              tail: '',
            }),
          ]),
      `${INDENT}}`,
      '}'
    );

    // * the server: the layer's members, what it sends built as it is
    const server = `${name}Server`;
    const built = builtOverOf(servedSide.held);

    lines.push(
      '',
      ...docOf(
        {
          summary: `The server side of ${shown}, offered on one Bead server: only its resolvers are written.`,
        },
        ''
      ),
      ...serviceMark,
      '#[derive(Debug, Clone)]',
      `pub struct ${server} {`,
      `${INDENT}procedures: &'static ${procedures},`,
      `${INDENT}service: ::bead::ServiceServer,`,
      `${INDENT}outbound: ${outbound},`,
      '}',
      '',
      `impl ${server} {`,
      ...docOf(
        {
          summary:
            hooks.length === 0
              ? `The server side of ${shown}, given its options, whose procedures name no hook.`
              : `The server side of ${shown}, given its options, its hooks among them, required since a procedure names one: ${hookNames}.`,
          sections: [
            errorsOf('where the runtime refuses the service, or the service layer its options'),
          ],
        },
        INDENT
      ),
      `${INDENT}pub fn new(options: &${name}ServerOptions) -> Result<Self, ${ERROR}> {`,
      `${INDENT}${INDENT}let procedures = ${procedures}::get()?;`,
      `${INDENT}${INDENT}let mut layer = ::bead::ServiceServerOptions::default();`,
      '',
      ...(hooks.length === 0
        ? []
        : [
            `${INDENT}${INDENT}layer.admissions = Some(::std::collections::BTreeMap::from([`,
            ...hooks.map((hook) => {
              return `${INDENT}${INDENT}${INDENT}(${literalOf(hook.name)}, options.admissions.${snakeIdentifierOf(hook.name)}.clone()),`;
            }),
            `${INDENT}${INDENT}]));`,
          ]),
      `${INDENT}${INDENT}layer.fail_fast = options.fail_fast;`,
      `${INDENT}${INDENT}layer.validates = options.validates;`,
      '',
      ...statementOf('let service = ::bead::ServiceServer::new(', {
        value: [...built.slice(0, -1), `${String(built.at(-1))}, &layer)?`],
        indent: `${INDENT}${INDENT}`,
      }),
      ...statementOf('let outbound = ', {
        value: recordValueOf(outbound, {
          fields: [
            ...servedSide.commands.map((procedure) => {
              return [
                askOf(procedure),
                `service.command_of(&procedures.${fieldOf(procedure)})?`,
              ] as const;
            }),
            [
              'notify',
              recordValueOf(`${name}Notifiers`, {
                fields: servedSide.notifying.map((procedure) => {
                  return [
                    fieldOf(procedure),
                    `service.notifier_of(&procedures.${fieldOf(procedure)})?`,
                  ] as const;
                }),
                indent: `${at}${INDENT}`,
              }).join('\n'),
            ],
          ],
          indent: at,
        }),
        indent: at,
      }),
      '',
      `${INDENT}${INDENT}Ok(Self {`,
      `${INDENT}${INDENT}${INDENT}procedures,`,
      `${INDENT}${INDENT}${INDENT}service,`,
      `${INDENT}${INDENT}${INDENT}outbound,`,
      `${INDENT}${INDENT}})`,
      `${INDENT}}`,
      '',
      `${INDENT}/// What it sends: to every subscriber, or to the connections a helper names.`,
      `${INDENT}#[must_use]`,
      `${INDENT}pub fn outbound(&self) -> ${outbound} {`,
      `${INDENT}${INDENT}self.outbound.clone()`,
      `${INDENT}}`,
      '',
      `${INDENT}/// ${NOTIFY_DOC}`,
      `${INDENT}#[must_use]`,
      `${INDENT}pub const fn notify(&self) -> &${name}Notifiers {`,
      `${INDENT}${INDENT}self.outbound.notify()`,
      `${INDENT}}`,
      ...HELPERS.flatMap((helper) => {
        return helperOf(helper, [`${at}self.outbound.${helper.name}(${helper.argument})`]);
      }),
      ...setOf(servedSide.answered, 'Resolvers'),
      ...servedSide.answered.flatMap((procedure) => {
        return registrationOf(procedure, {
          summary:
            procedure.procedureKind === 'notifies'
              ? `Registers the resolver of \`${procedure.procedureName}\`, which notifies, before or after the offer.`
              : `Registers the resolver of \`${procedure.procedureName}\`, before or after the offer.`,
          through: procedure.procedureKind === 'notifies' ? 'on_notifying' : 'on',
          cause: 'for a resolver registered already, or one its server refuses',
        });
      }),
      '',
      ...docOf(
        {
          summary: 'Offers every resolver, now and later, on `server`, once.',
          sections: [errorsOf('for a service offered already, or a resolver its server refuses')],
        },
        INDENT
      ),
      `${INDENT}pub fn offer(&self, server: &::bead::Server) -> Result<(), ${ERROR}> {`,
      `${INDENT}${INDENT}self.service.offer(server)`,
      `${INDENT}}`,
      '',
      `${INDENT}/// The procedures a client calls that no resolver answers yet.`,
      `${INDENT}#[must_use]`,
      `${INDENT}pub fn procedures_without_resolver(&self) -> ::std::vec::Vec<::bead::Procedure> {`,
      `${INDENT}${INDENT}self.service.procedures_without_resolver()`,
      `${INDENT}}`,
      '}'
    );
  }

  if (calledSide !== undefined) {
    // * the client: a requester of each procedure its server answers, by its name
    const client = `${name}Client`;
    const built = builtOverOf(calledSide.held);

    lines.push(
      '',
      ...docOf(
        {
          summary: `The client side of ${shown}, over one Bead client: a requester of each procedure its server answers, by its name.`,
        },
        ''
      ),
      ...serviceMark,
      '#[derive(Debug, Clone)]',
      `pub struct ${client} {`,
      `${INDENT}procedures: &'static ${procedures},`,
      `${INDENT}service: ::bead::ServiceClient,`,
      `${INDENT}request: ${name}Requesters,`,
      `${INDENT}notifications: ${name}Notifications,`,
      '}',
      '',
      `impl ${client} {`,
      ...docOf(
        {
          summary: `The client side of ${shown}, over \`client\`, given its options: whether it validates, and the windows of its notifications.`,
          sections: [
            errorsOf(
              'where the runtime refuses the service; for a window of 0, a second client side over one client at another window, or a procedure its router refuses to declare'
            ),
          ],
        },
        INDENT
      ),
      `${INDENT}pub fn new<T: ::bead::ClientTransport + ?Sized>(client: &::bead::Client<T>, options: &${name}ClientOptions) -> Result<Self, ${ERROR}> {`,
      `${INDENT}${INDENT}let procedures = ${procedures}::get()?;`,
      `${INDENT}${INDENT}let mut layer = ::bead::ServiceClientOptions::default();`,
      '',
      ...(calledSide.notifying.length === 0
        ? []
        : [
            `${INDENT}${INDENT}let windows = options.windows.clone().unwrap_or_default();`,
            `${INDENT}${INDENT}let mut given = ::std::collections::BTreeMap::new();`,
            '',
            ...calledSide.notifying.flatMap((procedure) => {
              return [
                `${INDENT}${INDENT}if let Some(window) = windows.${fieldOf(procedure)} {`,
                `${INDENT}${INDENT}${INDENT}given.insert(${literalOf(procedure.procedureName)}.to_owned(), window);`,
                `${INDENT}${INDENT}}`,
                '',
              ];
            }),
            `${INDENT}${INDENT}layer.windows = Some(given);`,
          ]),
      `${INDENT}${INDENT}layer.fail_fast = options.fail_fast;`,
      `${INDENT}${INDENT}layer.validates = options.validates;`,
      '',
      ...statementOf('let service = ::bead::ServiceClient::new(', {
        value: [...built.slice(0, -1), `${String(built.at(-1))}, client, &layer)?`],
        indent: `${INDENT}${INDENT}`,
      }),
      ...statementOf('let request = ', {
        value: recordValueOf(`${name}Requesters`, {
          fields: calledSide.answered.map((procedure) => {
            const descriptor =
              procedure.procedureKind === 'notifies'
                ? `procedures.${fieldOf(procedure)}.descriptor()`
                : `&procedures.${fieldOf(procedure)}`;

            return [fieldOf(procedure), `service.requester_of(${descriptor})?`] as const;
          }),
          indent: `${INDENT}${INDENT}`,
        }),
        indent: `${INDENT}${INDENT}`,
      }),
      ...statementOf('let notifications = ', {
        value: recordValueOf(`${name}Notifications`, {
          fields: calledSide.notifying.map((procedure) => {
            return [
              fieldOf(procedure),
              `service.notification_of(&procedures.${fieldOf(procedure)})?`,
            ] as const;
          }),
          indent: `${INDENT}${INDENT}`,
        }),
        indent: `${INDENT}${INDENT}`,
      }),
      '',
      `${INDENT}${INDENT}Ok(Self {`,
      `${INDENT}${INDENT}${INDENT}procedures,`,
      `${INDENT}${INDENT}${INDENT}service,`,
      `${INDENT}${INDENT}${INDENT}request,`,
      `${INDENT}${INDENT}${INDENT}notifications,`,
      `${INDENT}${INDENT}})`,
      `${INDENT}}`,
      '',
      `${INDENT}/// The requester of each procedure its server answers, by its name.`,
      `${INDENT}#[must_use]`,
      `${INDENT}pub const fn request(&self) -> &${name}Requesters {`,
      `${INDENT}${INDENT}&self.request`,
      `${INDENT}}`,
      '',
      `${INDENT}/// The notification of each procedure that notifies, at the window its options gave, or unpaced.`,
      `${INDENT}#[must_use]`,
      `${INDENT}pub const fn notifications(&self) -> &${name}Notifications {`,
      `${INDENT}${INDENT}&self.notifications`,
      `${INDENT}}`,
      ...setOf(calledSide.commands, 'CommandResolvers'),
      ...calledSide.commands.flatMap((procedure) => {
        return registrationOf(procedure, {
          summary: `Registers the resolver of the command \`${procedure.procedureName}\`, which it answers.`,
          through: 'on',
          cause: 'for a resolver registered already, or one its router refuses',
        });
      }),
      '}'
    );
  }

  return lines;
};
