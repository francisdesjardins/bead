// ── Templates ─────────────────────────────────────────────────────────────────

// What the TypeScript target prints for one service, through protoplugin's symbols (decision 0022):
// its descriptors, its catalogue, its resolvers' and its options' types, a server class where only
// resolvers are written, a client class holding a requester of each procedure by its name, and a
// definer a procedure, which types the resolver it is given; the file's contract with the runtime
// follows its services. Each class and its types are printed over
// the procedures its side holds, an unexported frozen pick of the descriptors where it holds less
// than the service, and a side that holds none is not printed (decision 0048). A `proto` codec has
// the runtime check a payload's records by its message's descriptor before protobuf-es reads it
// (decision 0028), and a request whose message holds rules is judged by the validator of its rules
// (decision 0035). Every
// import is a symbol, so protoplugin writes each once and aliases a clash; every doc comment is
// `f.jsDoc`'s, which writes `*/` as `*\/`. A deprecation is marked `@deprecated` on each
// declaration the file writes for it, as protoc-gen-es marks a deprecated rpc, and a name `on`, `of`
// or `is` takes is marked by an overload of its own, written only where something is deprecated.

// dependencies

import type { DescMessage } from '@bufbuild/protobuf';
import type { GeneratedFile, Printable } from '@bufbuild/protoplugin';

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
import { lowerFirst } from '../names.ts';
import { deprecationTextOf } from '../target.ts';

// types

/** What a service's file is printed with. */
export interface ITemplateOptions {
  /** The module the file imports the runtime from, as `f.import` takes it. */
  readonly runtime: string;
  /** The module the file imports the check of a `proto` payload's records from, alike. */
  readonly protoRuntime: string;
  /** The descriptor of a message a `proto` binding names, by its full name. */
  readonly messageOf: (fullName: string) => DescMessage;
  /** The function of rules of each message a request's rules reach, by its full name. */
  readonly validators: ReadonlyMap<string, string>;
}

// constants

// the layer's codec of each encoding that is no message's
const PAYLOAD_CODEC = Object.freeze({ raw: 'raw', text: 'text', json: 'json' } as const);

// the server's members, each the layer's, in their order
const SERVER_MEMBERS: readonly (readonly [string, string])[] = [
  ['notify', "Notifies each procedure's subscribers."],
  ['to', 'Its commands and its notifications to the one connection a handle names.'],
  ['toEach', 'Its notifications to each connection of a list of handles, once each.'],
  ['toOthers', 'Its notifications to every connection but the one a handle names.'],
  ['offer', 'Offers every resolver, now and later, on one Bead server, once.'],
  [
    'on',
    "Registers one resolver by its procedure's name, or a service's whole set, before or after the offer.",
  ],
  ['proceduresWithoutResolver', 'The procedures a client calls that no resolver answers yet.'],
];

// helpers

/**
 * A string as a TypeScript literal in single quotes, the TypeScript side's own, whatever it holds:
 * JSON's escapes, a `"` left as it is and a `'` escaped.
 */
export const literalOf = (text: string): string => {
  const escaped = JSON.stringify(text).slice(1, -1).replaceAll('\\"', '"').replaceAll("'", "\\'");

  return `'${escaped}'`;
};

/**
 * The line before each runtime contract's `void`: tsgolint's `no-meaningless-void-operator` takes
 * a `void` for a call's alone, and this one keeps the constant's import used.
 */
export const CONTRACT_DIRECTIVE =
  '// oxlint-disable-next-line typescript/no-meaningless-void-operator';

/** A doc comment's tail for `deprecation`: none, or `@deprecated` and its text, after a blank line. */
export const deprecatedOf = (deprecation: IDeprecation | undefined): string => {
  return deprecation === undefined ? '' : `\n\n@deprecated ${deprecationTextOf(deprecation)}`;
};

// what a procedure admits, in the words its doc comment ends with
const admitsOf = (admission: AdmissionRule): string => {
  if (admission === 'none') {
    return 'Admits every call.';
  }

  return `Admits ${rulesOf(admission)
    .map((rule, index) => {
      const call = index === 0 ? 'a call' : 'one';

      return rule === 'session'
        ? `${call} in a session`
        : `${call} its hook \`${rule.hook}\` admits`;
    })
    .join(', then ')}.`;
};

const listedOf = (rule: ListedAdmissionRule): string => {
  return typeof rule === 'string' ? literalOf(rule) : `{ hook: ${literalOf(rule.hook)} }`;
};

const admissionOf = (admission: AdmissionRule): string => {
  if (admission === 'none') {
    return literalOf(admission);
  }

  const rules = rulesOf(admission).map(listedOf).join(', ');

  return holdsSeveral(admission) ? `{ allOf: [${rules}] }` : rules;
};

// the procedure as the runtime takes it, its members in their names' order
const procedureOf = (procedure: IProcedureEntry, service: IServiceEntry): string => {
  const members = [
    ...(procedure.deprecation === undefined
      ? []
      : [
          procedure.deprecation.message === undefined
            ? 'deprecation: {}'
            : `deprecation: { message: ${literalOf(procedure.deprecation.message)} }`,
        ]),
    ...(procedure.maximumPayloadBytes === undefined
      ? []
      : [`maximumPayloadBytes: ${String(procedure.maximumPayloadBytes)}`]),
    `procedureId: ${String(procedure.procedureId)}`,
    `procedureName: ${literalOf(procedure.procedureName)}`,
    `serviceId: ${String(service.serviceId)}`,
    `serviceRevision: ${String(service.serviceRevision)}`,
  ];

  return `{ ${members.join(', ')} }`;
};

// the definers of a service's procedures, over the constants its classes are made over. A side whose
// pick holds nothing the other's lacks adds none; where both do, a procedure both hold takes the
// server's definer, whose outbound is what its server class sends
const printDefiners = (
  f: GeneratedFile,
  details: {
    readonly model: IServiceModel;
    readonly served: string;
    readonly called: string;
    readonly fromRuntime: (symbol: string, typeOnly?: boolean) => Printable;
    readonly doc: string;
  }
): void => {
  const { model, served, called, fromRuntime, doc } = details;
  const { service, server, client } = model;
  const own = client === undefined ? '' : `, ${service.serviceName}Client`;
  const typeOf = (constant: string): Printable => {
    return [fromRuntime('ServiceDefiners', true), `<typeof ${constant}, Dependencies${own}>`];
  };
  const definers: Printable = [fromRuntime('definersOf'), `<Dependencies${own}>()`];
  const held = new Set(server?.held);
  const alone = (client?.held ?? []).some((procedure) => {
    return !held.has(procedure);
  });

  if (server === undefined && client === undefined) {
    return;
  }

  f.print();
  f.print(f.jsDoc(doc));
  f.print(
    f.export('const', `${lowerFirst(service.serviceName)}Definers`),
    ' = <Dependencies extends object = object>(): ',
    ...(server === undefined
      ? [typeOf(called)]
      : alone
        ? [typeOf(served), ' & Omit<', typeOf(called), `, keyof typeof ${served}>`]
        : [typeOf(served)]),
    ' => {'
  );

  if (server !== undefined && alone) {
    f.print('  const typed = ', definers, ';');
    f.print();
    f.print(`  return Object.freeze({ ...typed(${called}), ...typed(${served}) });`);
  } else {
    f.print('  return ', definers, `(${server === undefined ? called : served});`);
  }

  f.print('};');
};

// definition

/**
 * Prints `model`'s service into `f`: its server class and its types over the procedures its server
 * holds, its client class and its types over those its client holds, each side left out where it
 * holds none (decision 0048), then its definers over both.
 */
export const printService = (
  f: GeneratedFile,
  details: ITemplateOptions & {
    readonly model: IServiceModel;
  }
): void => {
  const { model, runtime, protoRuntime, messageOf, validators } = details;
  const { service, server: servedSide, client: calledSide } = model;
  const name = service.serviceName;
  const shown = service.proto?.fullName ?? name;
  const procedures = `${name}Procedures`;
  const codes = new Map(
    service.failures.map((failure) => {
      return [failure.failureName, failure.code];
    })
  );
  // * the constant each side's class is made over: the service's own where it holds it whole, an
  // unexported frozen pick of it otherwise
  const served = servedSide?.whole === false ? `${name}Served` : procedures;
  const called = calledSide?.whole === false ? `${name}Called` : procedures;
  const answered = calledSide?.answered ?? [];
  const answering = calledSide !== undefined && calledSide.commands.length > 0;
  const hooks = servedSide?.hooks ?? [];
  const hookNames = hooks
    .map((hook) => {
      return hook.name;
    })
    .join(', ');
  const isMarked = (procedure: IProcedureEntry): boolean => {
    return deprecationOf(service, procedure) !== undefined;
  };
  const deprecatedAnswered = (servedSide?.answered ?? []).filter(isMarked);
  const deprecatedCommands = (calledSide?.commands ?? []).filter(isMarked);
  const deprecatedFailures = service.failures.filter((failure) => {
    return failure.deprecation !== undefined;
  });
  // every type the file declares for a deprecated service is marked, protoplugin's reading of a
  // deprecated parent
  const serviceDeprecated = deprecatedOf(service.deprecation);
  const fromRuntime = (symbol: string, typeOnly = false): Printable => {
    return f.import(symbol, runtime, typeOnly);
  };
  const codecOf = (binding: IBinding): Printable => {
    if (!isMessage(binding)) {
      return [
        fromRuntime('PAYLOAD_CODECS'),
        `.${PAYLOAD_CODEC[binding.encoding as keyof typeof PAYLOAD_CODEC]}`,
      ];
    }

    const schema = f.importSchema(messageOf(binding.message));

    // * the runtime's codec of the schema: spec 17.9 whole, the records checked before protobuf-es
    // reads, the bound, and a required field unset refused both ways (decisions 0028 and 0042)
    return [f.import('protoCodecOf', protoRuntime), '(', schema, ')'];
  };
  const server = [fromRuntime('IServiceServer', true), `<typeof ${served}>`];
  const client = [fromRuntime('IServiceClient', true), `<typeof ${called}>`];
  // the catalogue's type: the runtime's, behind an overload of `of` and of `is` a deprecated failure
  const failuresTypeOf = (): Printable => {
    if (deprecatedFailures.length === 0) {
      return [];
    }

    const names = service.failures
      .map((failure) => {
        return literalOf(failure.failureName);
      })
      .join(' | ');
    const overloads: Printable[] = [];

    for (const failure of deprecatedFailures) {
      const named = literalOf(failure.failureName);
      const deprecated = deprecatedOf(failure.deprecation);

      overloads.push(
        f.jsDoc(
          `${failure.description ?? `The failure ${failure.failureName}.`}${deprecated}`,
          '  '
        ),
        '\n',
        `  of(name: ${named}, detail?: string): `,
        fromRuntime('IListedFailure', true),
        `<${named}>;\n`,
        f.jsDoc(`Whether a failure received is ${failure.failureName}.${deprecated}`, '  '),
        '\n',
        `  is(error: unknown, name: ${named}): error is `,
        fromRuntime('IListedFailureError', true),
        `<${named}>;\n`
      );
    }

    return [': {\n', ...overloads, '} & ', fromRuntime('IFailureCatalogue', true), `<${names}>`];
  };

  // * the descriptors, the catalogue and the types: what a module of resolvers imports
  f.print();
  f.print(
    f.jsDoc(
      `The procedures of \`${shown}\`: service ${String(service.serviceId)}, revision ${String(service.serviceRevision)}.${
        service.description === undefined ? '' : `\n\n${service.description}`
      }${serviceDeprecated}`
    )
  );
  f.print(f.export('const', procedures), ' = Object.freeze({');

  for (const procedure of service.procedures) {
    const failures = procedure.failures
      .map((failure) => {
        return `${failure}: ${String(codes.get(failure))}`;
      })
      .join(', ');

    f.print(
      f.jsDoc(
        `${procedure.description === undefined ? '' : `${procedure.description} `}${admitsOf(procedure.admission)}${deprecatedOf(deprecationOf(service, procedure))}`,
        '  '
      )
    );
    f.print(
      '  ',
      procedure.procedureName,
      ': ',
      fromRuntime(procedure.procedureKind === 'command' ? 'commandOf' : 'requestOf'),
      '({'
    );
    f.print('    admission: ', admissionOf(procedure.admission), ',');
    f.print('    failures: {', failures === '' ? '' : ` ${failures} `, '},');

    if (procedure.notification !== undefined) {
      f.print('    notification: ', codecOf(procedure.notification), ',');
    }

    f.print('    procedure: ', procedureOf(procedure, service), ',');
    f.print('    request: ', codecOf(procedure.request), ',');
    f.print('    result: ', codecOf(procedure.result), ',');

    // * a request's rules, where its message has some: judged by the runtime's validator
    const rules =
      procedure.request.message === undefined
        ? undefined
        : validators.get(procedure.request.message);

    if (rules !== undefined && procedure.request.message !== undefined) {
      f.print(
        '    validate: ',
        f.import('validatorOf', protoRuntime),
        '(',
        f.importSchema(messageOf(procedure.request.message)),
        `, ${rules}),`
      );
    }

    f.print('  }),');
  }

  f.print('});');

  // * a side's pick of the constant, where it holds less than the whole, which its class and its
  // types are made over: a procedure it does not hold is no name of theirs
  for (const [side, pick, doc] of [
    [servedSide, served, 'the procedures its server class holds'],
    [calledSide, called, 'the procedures its client class holds'],
  ] as const) {
    if (side?.whole === false) {
      f.print();
      f.print(`// ${doc}, of ${procedures}`);
      f.print(
        `const ${pick} = Object.freeze({ `,
        side.held
          .map((procedure) => {
            return `${procedure.procedureName}: ${procedures}.${procedure.procedureName}`;
          })
          .join(', '),
        ' });'
      );
    }
  }

  f.print();
  f.print(
    f.jsDoc(
      `The failures of \`${shown}\`, by name: service ${String(service.serviceId)}'s catalogue.${serviceDeprecated}`
    )
  );
  f.print(
    f.export('const', `${name}Failures`),
    failuresTypeOf(),
    ' = ',
    fromRuntime('failuresOf'),
    `(${String(service.serviceId)}, { `,
    service.failures
      .map((failure) => {
        return `${failure.failureName}: ${String(failure.code)}`;
      })
      .join(', '),
    ' });'
  );

  if (servedSide !== undefined) {
    f.print();
    f.print(
      f.jsDoc(
        `Each procedure's resolver, by its name: for resolvers written in a module of their own.${serviceDeprecated}`
      )
    );
    f.print(
      f.export('type', `${name}Resolvers`),
      ' = ',
      fromRuntime('ServiceResolvers', true),
      `<typeof ${served}>;`
    );
    f.print();
    f.print(
      f.jsDoc(
        `What the server side of \`${shown}\` is given: its hooks, by the names its procedures give them.${serviceDeprecated}`
      )
    );
    f.print(
      f.export('type', `${name}ServerOptions`),
      ' = Exclude<',
      fromRuntime('ServiceServerOptions', true),
      `<typeof ${served}>[0], undefined>;`
    );
    f.print();
    f.print(
      f.jsDoc(
        `The hooks of \`${shown}\`, by the names its procedures give them.${serviceDeprecated}`
      )
    );
    f.print(
      f.export('type', `${name}Admissions`),
      ` = NonNullable<${name}ServerOptions['admissions']>;`
    );
  }

  if (calledSide !== undefined) {
    f.print();
    f.print(
      f.jsDoc(
        `What a client side of \`${shown}\` is given besides its Bead client: the windows of its notifications, and whether it validates.${serviceDeprecated}`
      )
    );
    f.print(
      f.export('type', `${name}ClientOptions`),
      ' = ',
      fromRuntime('IServiceClientOptions', true),
      `<typeof ${called}>;`
    );
    f.print();
    f.print(
      f.jsDoc(
        `The window each procedure of \`${shown}\` that notifies is asked for; none, unpaced.${serviceDeprecated}`
      )
    );
    f.print(f.export('type', `${name}Windows`), ` = NonNullable<${name}ClientOptions['windows']>;`);

    // * the record of the commands its client answers, which the wiring registers one by one
    if (answering) {
      f.print();
      f.print(
        f.jsDoc(
          `Each command's resolver a client side of \`${shown}\` answers, by its name: for resolvers written in a module of their own.${serviceDeprecated}`
        )
      );
      f.print(
        f.export('type', `${name}CommandResolvers`),
        ' = ',
        fromRuntime('ServiceCommandResolvers', true),
        `<typeof ${called}>;`
      );
    }
  }

  if (servedSide !== undefined) {
    // * what its server class sends, which a resolver takes apart: the class has the same members
    f.print();
    f.print(
      f.jsDoc(
        `What the server side of \`${shown}\` sends: to every subscriber, or to the connections a helper names.${serviceDeprecated}`
      )
    );
    f.print(
      f.export('type', `${name}Outbound`),
      ' = ',
      fromRuntime('IServiceOutbound', true),
      `<typeof ${served}>;`
    );

    // * the server: the layer's members, taken in the constructor, its options one parameter
    f.print();
    f.print(
      f.jsDoc(
        `The server side of \`${shown}\`, offered on one Bead server: only its resolvers are written.${serviceDeprecated}`
      )
    );
    f.print(f.export('class', `${name}Server`), ' {');

    for (const [member, doc] of SERVER_MEMBERS) {
      f.print(f.jsDoc(doc, '  '));

      // * a deprecated procedure's name, registered by an overload of its own ahead of the layer's
      // signature, which a name of a wider type resolves to
      if (member === 'on' && deprecatedAnswered.length > 0) {
        f.print('  public readonly on: {');

        for (const procedure of deprecatedAnswered) {
          const named = literalOf(procedure.procedureName);

          f.print(
            f.jsDoc(
              `Registers the resolver of ${procedure.procedureName}.${deprecatedOf(deprecationOf(service, procedure))}`,
              '    '
            )
          );
          // ! generic, its name held to the one: the layer's generic `on`, assigned to a signature
          // of fixed types, is inferred apart from its name and refused for a raw or a JSON payload
          f.print(
            `    <Name extends ${named}>(name: Name, callback: ${name}Resolvers[Name]): void;`
          );
        }

        f.print('  } & ', server, "['on'];");
      } else {
        f.print(`  public readonly ${member}: `, server, `['${member}'];`);
      }
    }

    f.print();

    if (hooks.length > 0) {
      f.print(
        f.jsDoc(
          `Its options, its hooks among them, required since a procedure names one: ${hookNames}.`,
          '  '
        )
      );
      f.print(`  public constructor(options: ${name}ServerOptions) {`);
    } else {
      f.print(f.jsDoc('Its options, which name no hook.', '  '));
      f.print(`  public constructor(options?: ${name}ServerOptions) {`);
    }

    f.print(
      '    const service = ',
      fromRuntime('createServiceServer'),
      `<typeof ${served}>(${served}, options);`
    );
    f.print();

    for (const [member] of SERVER_MEMBERS) {
      f.print(`    this.${member} = service.${member};`);
    }

    f.print('  }');
    f.print('}');
  }

  if (calledSide !== undefined) {
    // * the client: a requester of each procedure its server answers, by its name
    f.print();
    f.print(
      f.jsDoc(
        `The client side of \`${shown}\`, over one Bead client: a requester of each procedure its server answers, by its name.${serviceDeprecated}`
      )
    );
    f.print(f.export('class', `${name}Client`), ' {');

    for (const procedure of answered) {
      f.print(
        f.jsDoc(
          `${procedure.description ?? `The requester of \`${procedure.procedureName}\`.`}${deprecatedOf(deprecationOf(service, procedure))}`,
          '  '
        )
      );
      f.print(
        `  public readonly ${procedure.procedureName}: `,
        client,
        `['request']['${procedure.procedureName}'];`
      );
    }

    f.print(
      f.jsDoc(
        'The notification of each procedure that notifies, at the window its options gave, or unpaced.',
        '  '
      )
    );
    f.print('  public readonly notifications: ', client, "['notifications'];");
    f.print(f.jsDoc('Registers the resolver of a command it answers, by its name.', '  '));

    // * a deprecated command's name, registered by an overload of its own, as the server's
    if (deprecatedCommands.length > 0) {
      f.print('  public readonly on: {');

      for (const procedure of deprecatedCommands) {
        const named = literalOf(procedure.procedureName);

        f.print(
          f.jsDoc(
            `Registers the resolver of ${procedure.procedureName}.${deprecatedOf(deprecationOf(service, procedure))}`,
            '    '
          )
        );
        // ! generic, as the server's; its callback is the layer's, its connection's handle read off
        // the layer's `on`, which the runtime names under no export of its own
        f.print(
          `    <Name extends ${named}>(name: Name, callback: `,
          fromRuntime('ServiceCommandResolvers', true),
          `<typeof ${called}>[Name]): void;`
        );
      }

      f.print('  } & ', client, "['on'];");
    } else {
      f.print('  public readonly on: ', client, "['on'];");
    }

    f.print();
    f.print(
      f.jsDoc(
        'Its Bead client, and its options: the windows of its notifications, and whether it validates.',
        '  '
      )
    );
    f.print(
      '  public constructor(client: Parameters<typeof ',
      fromRuntime('createServiceClient'),
      `>[1], options: ${name}ClientOptions = {}) {`
    );
    f.print(
      '    const service = ',
      fromRuntime('createServiceClient'),
      `(${called}, client, options);`
    );
    f.print();

    for (const procedure of answered) {
      f.print(`    this.${procedure.procedureName} = service.request.${procedure.procedureName};`);
    }

    f.print('    this.notifications = service.notifications;');
    f.print('    this.on = service.on;');
    f.print('  }');
    f.print('}');
  }

  printDefiners(f, {
    model,
    served,
    called,
    fromRuntime,
    doc: `A definer per procedure of \`${shown}\`, each giving back the resolver it is given, typed: by the application's dependencies, then what the service sends, or its client for a command.${serviceDeprecated}`,
  });
};
