// ── Rust ──────────────────────────────────────────────────────────────────────

// The files a Rust service init writes (decision 0058): `Cargo.toml`, edition 2024 and the side's
// `rust-version`, Bead's crates by their release's git tag, tokio's runtime and its signals, and no
// `[lints]` table, no `rust-toolchain.toml`: the project states its floor and pins no toolchain;
// `src/main.rs`, written once, every decision read from the environment and given to `Wiring`;
// `src/dependencies.rs`, the application's own, what its resolvers are given; each service's
// resolvers, over those dependencies and what the service sends: a record of callbacks in
// `src/resolvers.rs`, or an `async fn answer` a procedure under `src/resolvers/<service>/`, each
// handed the `Given` of `src/resolvers/<service>.rs`, a folder's module beside it, never `mod.rs`;
// its commands' resolvers in `src/commands.rs`, or a folder alike; and its calls, `src/calls.rs`. A
// resolver not written yet fails its call, `ResolverError::other("TODO: answer <procedure>")`,
// never `todo!()`, but init's own contract's `echo`; a hook refuses every call until it is written.

// dependencies

import type { IBinding, IProcedureEntry } from '../model/blueprint.ts';
import { joined } from '../targets/lines.ts';
import {
  identifierOf,
  serviceFieldOf,
  snakeIdentifierOf,
  toSnakeCase,
} from '../targets/rust/names.ts';
import { type BrokerKind, isBrokerKind } from '../model/selection.ts';
import { brokerKindsOf } from './broker.ts';
import {
  brokerVariablesOf,
  clientVariablesOf,
  gatewayVariablesOf,
  nameVariableOf,
  serverVariablesOf,
} from './environment.ts';
import type { IPlannedService, IProject } from './init.ts';
import { holds, sidesOf } from './sides.ts';
import { BEAD_GIT, RUST_VERSIONS } from './versions.ts';

// constants

// the codec of each encoding that is no message's
const NATIVE: Readonly<Record<string, string>> = Object.freeze({
  raw: 'bead::RawCodec',
  text: 'bead::TextCodec',
  json: 'bead::JsonCodec',
});

// helpers

// a module's file: a raw identifier's stem, a path keyword's suffixed spelling
const moduleFileOf = (name: string): string => {
  return snakeIdentifierOf(name).replace(/^r#/u, '');
};

// what a service sends, or its client, as a field and a parameter name it beside `dependencies`
const givenOf = (service: IPlannedService): string => {
  const name = snakeIdentifierOf(service.name);

  return name === 'dependencies' ? `${name}_` : name;
};

// that parameter where no body reads it yet
const unreadOf = (service: IPlannedService): string => {
  return `_${givenOf(service).replace(/^r#/u, '')}`;
};

// the module path of a service's classes, from the crate's root
const moduleOf = (service: IPlannedService): string => {
  return ['crate::generated::services', ...service.module.map(identifierOf)].join('::');
};

// definition

/** The files of a Rust service, by their paths from its folder. */
export const rustProject = (project: IProject): ReadonlyMap<string, string> => {
  const files = new Map<string, string>();
  const { served, calling, answering, server, client, every } = sidesOf(project);
  const tag = `v${project.version}`;
  // * each feature of bead the choices need: a transport's kind, and the gateway's
  const features = [
    ...(project.gateway ? ['gateway'] : []),
    ...(holds(every, 'http') ? ['http'] : []),
    ...(holds(every, 'mqtt') ? ['mqtt'] : []),
    ...(holds(every, 'websocket') ? ['websocket'] : []),
  ];
  const codecOf = (binding: IBinding): string => {
    return binding.encoding === 'proto' && binding.message !== undefined
      ? `bead_protobuf::ProtoCodec<${project.rustPathOf(binding.message)}>`
      : (NATIVE[binding.encoding] ?? 'bead::JsonCodec');
  };
  // what a resolver not written yet is to do, as its body's comment
  const todoOf = (procedure: IProcedureEntry, sent: string): string[] => {
    return procedure.procedureKind === 'notifies'
      ? [
          `// TODO: answer ${procedure.procedureName}, then notify its subscribers by ${sent}.notify().${toSnakeCase(procedure.procedureName)},`,
          `// or those of one connection by ${sent}.to(&connection_handle).notify().${toSnakeCase(procedure.procedureName)}`,
        ]
      : [`// TODO: answer ${procedure.procedureName}`];
  };
  const isOwnEcho = (procedure: IProcedureEntry): boolean => {
    return project.own && procedure.procedureName === 'echo';
  };
  // a resolver's closure in the record of a file, its first line its own: init's own echo answered,
  // every other failing its call
  const closureOf = (procedure: IProcedureEntry, sent: string): string[] => {
    const indent = '        ';

    if (isOwnEcho(procedure)) {
      return [
        'Arc::new(|request, response| {',
        `${indent}    // * init's own contract: it answers its request's text`,
        `${indent}    Box::pin(async move { response.answer(request.payload).await })`,
        `${indent}})`,
      ];
    }

    return [
      'Arc::new(|_request, _response| {',
      ...todoOf(procedure, sent).map((line) => {
        return `${indent}    ${line}`;
      }),
      `${indent}    Box::pin(async move { Err(ResolverError::other("TODO: answer ${procedure.procedureName}")) })`,
      `${indent}})`,
    ];
  };
  // a resolver's file, one function: init's own echo answered, every other failing its call
  const answerOf = (
    service: IPlannedService,
    details: { readonly procedure: IProcedureEntry; readonly command: boolean }
  ): string => {
    const { procedure, command } = details;
    const own = isOwnEcho(procedure);

    return [
      `//! The resolver of ${service.name}'s ${command ? 'command ' : ''}\`${procedure.procedureName}\`.`,
      '',
      'use bead::{ResolverCall, ResolverError};',
      '',
      'use super::Given;',
      '',
      `/// Answers ${command ? 'the command ' : ''}\`${procedure.procedureName}\`.`,
      ...(own
        ? []
        : [`#[expect(unused_variables, reason = "TODO: answer ${procedure.procedureName}")]`]),
      'pub async fn answer(',
      `    ${own ? '_given' : 'given'}: Given,`,
      `    call: ResolverCall<${codecOf(procedure.request)}, ${codecOf(procedure.result)}>,`,
      ') -> Result<(), ResolverError> {',
      ...(own
        ? [
            '    let ResolverCall { request, response, .. } = call;',
            '',
            "    // * init's own contract: it answers its request's text",
            '    response.answer(request.payload).await',
          ]
        : [
            ...todoOf(procedure, `given.${givenOf(service)}`).map((line) => {
              return `    ${line}`;
            }),
            `    Err(ResolverError::other("TODO: answer ${procedure.procedureName}"))`,
          ]),
      '}',
      '',
    ].join('\n');
  };
  // a service's server options, its function `name`'s
  const optionsOf = (service: IPlannedService, name: string): string[] => {
    return [
      `/// The options of ${service.name}'s server: each hook refuses every call until it is written.`,
      `pub fn ${name}(_dependencies: &Arc<Dependencies>) -> ${service.name}ServerOptions {`,
      ...(service.hooks.length === 0
        ? [`    ${service.name}ServerOptions::default()`]
        : [
            `    ${service.name}ServerOptions::new(${service.name}Admissions {`,
            ...service.hooks.flatMap((hook) => {
              return [
                `        // TODO: write the hook ${hook}: it refuses every call until it is written`,
                `        ${snakeIdentifierOf(hook)}: AdmissionHook {`,
                '            admits: Arc::new(|_request| false),',
                `            detail: Some("the hook ${hook} is not written yet".to_owned()),`,
                '        },',
              ];
            }),
            '    })',
          ]),
      '}',
    ];
  };

  files.set(
    'Cargo.toml',
    [
      '[package]',
      `name = "${project.name.replaceAll('_', '-')}"`,
      'version = "0.1.0"',
      `edition = "${RUST_VERSIONS.edition}"`,
      `rust-version = "${RUST_VERSIONS.rustVersion}"`,
      'publish = false',
      '',
      '[dependencies]',
      "# Bead's crates, by the git tag of the release beadc init wrote this project from",
      `bead = { package = "francisdesjardins-bead", git = "${BEAD_GIT}", tag = "${tag}", features = [${features
        .map((feature) => {
          return `"${feature}"`;
        })
        .join(', ')}] }`,
      ...(project.proto
        ? [
            project.gateway
              ? `bead-protobuf = { package = "francisdesjardins-bead-protobuf", git = "${BEAD_GIT}", tag = "${tag}", features = ["transcoding"] }`
              : `bead-protobuf = { package = "francisdesjardins-bead-protobuf", git = "${BEAD_GIT}", tag = "${tag}" }`,
            `buffa = { version = "${RUST_VERSIONS.buffa}", default-features = false, features = ["std"] }`,
            `buffa-descriptor = { version = "${RUST_VERSIONS.buffa}", default-features = false, features = ["std", "reflect"] }`,
          ]
        : []),
      `tokio = { version = "${RUST_VERSIONS.tokio}", features = ["macros", "rt-multi-thread", "signal"] }`,
      '',
    ].join('\n')
  );

  const servicesUse = (service: IPlannedService, names: readonly string[]): string => {
    return names.length === 1
      ? `use ${moduleOf(service)}::${String(names[0])};`
      : `use ${moduleOf(service)}::{${names.join(', ')}};`;
  };

  // * what the resolvers are given, the application's own
  if (served.length > 0 || answering.length > 0) {
    files.set(
      'src/dependencies.rs',
      [
        "//! The application's own: what every resolver is given, made in main.",
        '',
        '/// What the resolvers are given. Add a client, a database, a store.',
        '#[derive(Debug)]',
        'pub struct Dependencies {}',
        '',
      ].join('\n')
    );
  }

  // * each side's resolvers: a record of callbacks over the dependencies and what the service sends,
  // or its client for the commands
  for (const { name, services, record, given, about, modules } of [
    {
      name: 'resolvers',
      services: served,
      record: 'Resolvers',
      given: 'Outbound',
      about: [
        "//! The resolvers of each service this server answers, over the application's dependencies and what",
        '//! the service sends: `notify()`, and `to()`, `to_each()` and `to_others()`, which name the',
        '//! connections it sends to. Each fails its call until it is written.',
      ],
      modules: [
        '//! The resolvers of each service this server answers, a module a service and a file a',
        '//! procedure: the record whose every field the compiler requires.',
      ],
    },
    {
      name: 'commands',
      services: answering,
      record: 'CommandResolvers',
      given: 'Client',
      about: [
        "//! The resolvers of each command a server asks of this client, over the application's",
        "//! dependencies and the service's client. Each fails its call until it is written.",
      ],
      modules: [
        '//! The resolvers of each command a server asks of this client, a module a service and a file a',
        '//! command.',
      ],
    },
  ] as const) {
    if (services.length === 0) {
      continue;
    }

    const commands = given === 'Client';
    const proceduresOf = (service: IPlannedService): readonly IProcedureEntry[] => {
      return commands ? service.commands : service.resolved;
    };
    const uses = (service: IPlannedService): string => {
      return servicesUse(service, [
        ...(commands || service.hooks.length === 0 ? [] : [`${service.name}Admissions`]),
        ...(commands
          ? [`${service.name}Client`, `${service.name}CommandResolvers`]
          : [
              `${service.name}Outbound`,
              `${service.name}Resolvers`,
              `${service.name}ServerOptions`,
            ]),
      ]);
    };
    const what = (service: IPlannedService): string => {
      return commands ? `${service.name}'s commands` : service.name;
    };

    if (project.layout === 'file') {
      const hooked =
        !commands &&
        services.some((service) => {
          return service.hooks.length > 0;
        });
      const failing = services.some((service) => {
        return proceduresOf(service).some((procedure) => {
          return !isOwnEcho(procedure);
        });
      });

      files.set(
        `src/${name}.rs`,
        [
          ...about,
          '',
          'use std::sync::Arc;',
          '',
          ...(hooked || failing
            ? [
                hooked && failing
                  ? 'use bead::{AdmissionHook, ResolverError};'
                  : `use bead::${hooked ? 'AdmissionHook' : 'ResolverError'};`,
                '',
              ]
            : []),
          'use crate::dependencies::Dependencies;',
          ...services.map(uses),
          ...services.flatMap((service) => {
            return [
              '',
              ...(commands
                ? []
                : [...optionsOf(service, `${toSnakeCase(service.name)}_server_options`), '']),
              `/// The resolvers of ${what(service)}, over ${commands ? 'its client' : 'what it sends'}.`,
              `pub fn ${snakeIdentifierOf(service.name)}(_dependencies: &Arc<Dependencies>, ${unreadOf(service)}: &${service.name}${given}) -> ${service.name}${record} {`,
              `    ${service.name}${record} {`,
              ...proceduresOf(service).flatMap((procedure) => {
                return joined(`        ${snakeIdentifierOf(procedure.procedureName)}: `, {
                  lines: closureOf(procedure, givenOf(service)),
                  tail: ',',
                });
              }),
              '    }',
              '}',
            ];
          }),
          '',
        ].join('\n')
      );

      continue;
    }

    files.set(
      `src/${name}.rs`,
      [
        ...modules,
        '',
        ...services.map((service) => {
          return `pub mod ${snakeIdentifierOf(service.name)};`;
        }),
        '',
      ].join('\n')
    );

    for (const service of services) {
      const field = givenOf(service);
      const folder = `src/${name}/${moduleFileOf(service.name)}`;
      const procedures = proceduresOf(service);
      const answers = procedures.length > 0;
      const hooked = !commands && service.hooks.length > 0;
      // ! a procedure's module named as a crate takes its name: the crate's path is then absolute
      const crateOf = (crate: string): string => {
        return procedures.some((procedure) => {
          return snakeIdentifierOf(procedure.procedureName) === crate;
        })
          ? `::${crate}`
          : crate;
      };
      const taken = [...(hooked ? ['AdmissionHook'] : []), ...(answers ? ['resolver_of'] : [])];

      files.set(
        `${folder}.rs`,
        [
          `//! ${what(service)}${commands ? "'" : "'s"} resolvers, a file a ${commands ? 'command' : 'procedure'}.`,
          '',
          ...procedures.flatMap((procedure) => {
            const module = snakeIdentifierOf(procedure.procedureName);

            return [
              ...(module === snakeIdentifierOf(service.name)
                ? [
                    `#[expect(clippy::module_inception, reason = "${procedure.procedureName} is a procedure of ${service.name}")]`,
                  ]
                : []),
              `mod ${module};`,
            ];
          }),
          ...(answers ? [''] : []),
          `use ${crateOf('std')}::sync::Arc;`,
          '',
          ...(taken.length === 0
            ? []
            : [
                taken.length === 1
                  ? `use ${crateOf('bead')}::${String(taken[0])};`
                  : `use ${crateOf('bead')}::{${taken.join(', ')}};`,
                '',
              ]),
          'use crate::dependencies::Dependencies;',
          uses(service),
          '',
          ...(answers
            ? [
                '/// What each resolver of this service is given.',
                '#[expect(dead_code, reason = "TODO: no resolver reads both yet")]',
                '#[derive(Debug, Clone)]',
                'pub struct Given {',
                "    /// The application's.",
                '    pub dependencies: Arc<Dependencies>,',
                commands ? '    /// The client that answers.' : '    /// What the service sends.',
                `    pub ${field}: ${service.name}${given},`,
                '}',
                '',
              ]
            : []),
          ...(commands ? [] : [...optionsOf(service, 'server_options'), '']),
          `/// The resolvers of ${what(service)}, over ${commands ? 'its client' : 'what it sends'}.`,
          ...(answers
            ? [
                `pub fn ${name}(dependencies: &Arc<Dependencies>, ${field}: &${service.name}${given}) -> ${service.name}${record} {`,
                `    let given = Given { dependencies: Arc::clone(dependencies), ${field}: ${field}.clone() };`,
                '',
              ]
            : [
                `pub fn ${name}(_dependencies: &Arc<Dependencies>, ${unreadOf(service)}: &${service.name}${given}) -> ${service.name}${record} {`,
              ]),
          `    ${service.name}${record} {`,
          ...procedures.map((procedure) => {
            const procedureName = snakeIdentifierOf(procedure.procedureName);

            return `        ${procedureName}: resolver_of(&given, ${procedureName}::answer),`;
          }),
          '    }',
          '}',
          '',
        ].join('\n')
      );

      for (const procedure of procedures) {
        files.set(
          `${folder}/${moduleFileOf(procedure.procedureName)}.rs`,
          answerOf(service, { procedure, command: commands })
        );
      }
    }
  }

  // * the calls
  if (calling.length > 0) {
    const notifying = calling.some((service) => {
      return service.calls.some((procedure) => {
        return procedure.procedureKind === 'notifies';
      });
    });
    // a value's line, the arguments of its `println!`, escaped (spec 7.7): a text through
    // `escaped_of`, any other as Debug writes it, which escapes it already
    const shownOf = (
      binding: IBinding,
      { line, value }: { readonly line: string; readonly value: string }
    ): string => {
      return binding.encoding === 'text'
        ? `"${line}: {}", bead::escaped_of(&${value})`
        : `"${line}: {${value}:?}"`;
    };

    files.set(
      'src/calls.rs',
      [
        "//! The calls: each request, and each procedure that notifies, called once with its request's",
        '//! default, what each answered printed, a failure among them; then each notification printed as',
        '//! it comes, until the client stops.',
        '',
        ...(notifying ? ['use std::sync::Arc;', ''] : []),
        notifying
          ? 'use bead::{PayloadCodec, RegistrationOptions, RequestOptions};'
          : 'use bead::RequestOptions;',
        '',
        ...calling.map((service) => {
          return servicesUse(service, [`${service.name}Client`]);
        }),
        ...calling.flatMap((service) => {
          const field = snakeIdentifierOf(service.name);

          return [
            '',
            `/// Calls each procedure of ${service.name} once, and prints what it answered.`,
            `pub async fn ${field}(client: &${service.name}Client) {`,
            '    let options = RequestOptions::default();',
            ...service.calls.flatMap((procedure) => {
              const name = snakeIdentifierOf(procedure.procedureName);
              // * init's own contract's Echo is sent the text `bead`, so its answer shows the text
              // crossed both ways; every other its request's default
              const request =
                project.own && procedure.procedureName === 'echo'
                  ? 'String::from("bead")'
                  : 'Default::default()';

              return [
                '',
                `    match client.request().${name}.call(${request}, &options) {`,
                '        Ok(answer) => match answer.await {',
                `            Ok(value) => println!(${shownOf(procedure.result, { line: procedure.procedureName, value: 'value' })}),`,
                `            Err(error) => println!("${procedure.procedureName}: {}", bead::error_line_of(&error)),`,
                '        },',
                `        Err(error) => println!("${procedure.procedureName}: {}", bead::error_line_of(&error)),`,
                '    }',
              ];
            }),
            ...service.calls
              .filter((procedure) => {
                return procedure.procedureKind === 'notifies';
              })
              .flatMap((procedure) => {
                const name = snakeIdentifierOf(procedure.procedureName);
                const notification = procedure.notification ?? procedure.result;

                return [
                  '',
                  `    let ${toSnakeCase(procedure.procedureName)}_heard = |notification: <${codecOf(notification)} as PayloadCodec>::Value| -> bead::BoxFuture<Result<(), Arc<dyn std::error::Error + Send + Sync>>> {`,
                  `        println!(${shownOf(notification, { line: `${procedure.procedureName} notifies`, value: 'notification' })});`,
                  '',
                  '        Box::pin(async { Ok(()) })',
                  '    };',
                  '',
                  '    if let Err(error) = client',
                  '        .notifications()',
                  `        .${name}`,
                  `        .register(Default::default(), Arc::new(${toSnakeCase(procedure.procedureName)}_heard), &RegistrationOptions::default())`,
                  '        .await',
                  '    {',
                  `        println!("${procedure.procedureName} notifies: {}", bead::error_line_of(&error));`,
                  '    }',
                ];
              }),
            '}',
          ];
        }),
        '',
      ].join('\n')
    );
  }

  // * main: every decision read from the environment, a loopback default for each
  const first = project.services[0];
  const sockets = server.filter((transport) => {
    return !isBrokerKind(transport.kind);
  });
  const brokers = brokerKindsOf(project);
  const listening = sockets.length > 0 || project.gateway;
  const wiringUses = [
    'Wiring',
    'WiringOptions',
    'WiringServices',
    'WiringTransports',
    ...project.services.flatMap((service) => {
      return [
        `Wiring${service.name}Service`,
        ...(service.serving ? [`Wiring${service.name}Offer`] : []),
      ];
    }),
    ...(server.length > 0 ? ['WiringServerTransports'] : []),
    ...(holds(server, 'websocket') ? ['WiringWebSocketServer'] : []),
    ...(holds(server, 'http') ? ['WiringHttpServer'] : []),
    ...(server.some((transport) => {
      return isBrokerKind(transport.kind);
    })
      ? ['WiringBrokerName']
      : []),
    ...(client.length > 0 ? ['WiringClientTransports'] : []),
    ...(holds(client, 'websocket') ? ['WiringWebSocketClient'] : []),
    ...(holds(client, 'http') ? ['WiringHttpClient'] : []),
    ...(client.some((transport) => {
      return isBrokerKind(transport.kind);
    })
      ? ['WiringBrokerClient']
      : []),
    ...(brokers.length > 0 ? ['WiringBrokers'] : []),
    ...brokers.flatMap((kind) => {
      const type = kind === 'mqtt' ? 'Mqtt' : 'Amqp';

      return [
        `Wiring${type}`,
        ...(holds(server, kind) ? [`Wiring${type}Server`] : []),
        ...(holds(client, kind) ? [`Wiring${type}Client`] : []),
      ];
    }),
    ...(project.gateway ? ['WiringGateway'] : []),
  ].sort();
  const clientOptions = project.services.filter((service) => {
    return service.calling;
  });
  // whether main makes what the resolvers are given
  const depending = served.length > 0 || answering.length > 0;
  // * what main names: the routers' and the transports' reports and their types, Arc where a
  // callback or a listener is handed, and each transport's options
  const usesArc = server.length > 0 || client.length > 0 || depending;
  const beadUses = [
    ...(server.length > 0 ? ['ConnectionHandle', 'ServerListener', 'TransportServerRefusal'] : []),
    ...(client.length > 0 ? ['ClientListener'] : []),
    ...(holds(client, 'websocket') || holds(client, 'http') ? ['RouterClientTransport'] : []),
    ...(every.length > 0 ? ['RouterError'] : []),
    ...(sockets.length > 0 ? ['TransportServerStartOptions'] : []),
    ...(holds(server, 'websocket') ? ['WebSocketTransportServerOptions'] : []),
    ...(holds(server, 'http') ? ['HttpTransportServerOptions'] : []),
    ...(holds(client, 'websocket')
      ? ['WebSocketClientOptions', 'WebSocketTransportClientConnectOptions']
      : []),
    ...(holds(client, 'http') ? ['HttpClientOptions', 'HttpTransportClientConnectOptions'] : []),
    ...(brokers.length > 0 ? ['BrokerParticipantOptions'] : []),
    ...(client.some((transport) => {
      return isBrokerKind(transport.kind);
    })
      ? ['BrokerTransportClientConnectOptions', 'BrokerTransportClientOptions', 'ClientOptions']
      : []),
    ...(holds(every, 'mqtt') ? ['MqttBrokerAdapterOptions'] : []),
    ...(project.gateway ? ['HttpGatewayStartOptions'] : []),
  ].sort();
  // a broker kind's side, its adapter's options made by main's `adapter_of`
  const adapterOf = (kind: BrokerKind, side: 'server' | 'client'): string => {
    const variables = brokerVariablesOf(kind, project.name);
    const { user, password } = variables[side];

    return `adapter_of("${variables.broker.name}", "${String(variables.broker.fallback)}", Link { user: ("${user.name}", "${String(user.fallback)}"), password: "${password.name}" })?`;
  };

  files.set(
    'src/main.rs',
    [
      '//! main, written once by beadc init: every decision read from the environment, a loopback default',
      '//! for each, given to the wiring; the reports printed; the calls made; then served until SIGINT or',
      '//! SIGTERM.',
      '',
      ...(calling.length > 0 ? ['mod calls;'] : []),
      ...(answering.length > 0 ? ['mod commands;'] : []),
      ...(depending ? ['mod dependencies;'] : []),
      'mod generated;',
      ...(served.length > 0 ? ['mod resolvers;'] : []),
      '',
      'use std::process::ExitCode;',
      ...(usesArc ? ['use std::sync::Arc;'] : []),
      '',
      ...(beadUses.length === 0 ? [] : [`use bead::{${beadUses.join(', ')}};`, '']),
      ...(depending ? ['use dependencies::Dependencies;'] : []),
      `use generated::bead_wiring::{${wiringUses.join(', ')}};`,
      ...(clientOptions.length === 0 || first === undefined
        ? []
        : clientOptions.map((service) => {
            return `use ${moduleOf(service).replace('crate::', '')}::${service.name}ClientOptions;`;
          })),
      '',
      ...(server.length > 0
        ? [
            '// every report of the router, a line each',
            'fn report(error: &RouterError, connection_handle: Option<&ConnectionHandle>) {',
            '    let handle = connection_handle.map_or("no connection", |handle| &**handle);',
            '',
            '    eprintln!("{handle}: {}", bead::error_line_of(error));',
            '}',
            '',
          ]
        : []),
      ...(client.length > 0
        ? [
            "// a client transport's reports, a line each, under its key",
            "struct ClientReports(&'static str);",
            '',
            'impl ClientListener for ClientReports {',
            '    fn on_error(&self, error: &RouterError) {',
            '        eprintln!("{}: {}", self.0, bead::error_line_of(error));',
            '    }',
            '}',
            '',
          ]
        : []),
      ...(server.length > 0
        ? [
            "// the server transport's reports: its refusals, and its errors as the router's",
            'struct ServerReports;',
            '',
            'impl ServerListener for ServerReports {',
            '    fn on_refusal(&self, refusal: &TransportServerRefusal) {',
            '        eprintln!("refused {} {}", refusal.status, refusal.reason);',
            '    }',
            '',
            '    fn on_error(&self, error: &RouterError, connection_handle: Option<&ConnectionHandle>) {',
            '        report(error, connection_handle);',
            '    }',
            '}',
            '',
          ]
        : []),
      '// a decision of the environment, or its default',
      'fn text_of(name: &str, fallback: &str) -> String {',
      '    // ! a value that is no Unicode text is read as Node and .NET read it, never taken for absent',
      '    std::env::var_os(name).map_or_else(|| fallback.to_owned(), |given| given.to_string_lossy().into_owned())',
      '}',
      '',
      ...(sockets.length > 0 ||
      project.gateway ||
      holds(client, 'websocket') ||
      holds(client, 'http')
        ? [
            '// a port of the environment, or its default',
            'fn port_of(name: &str, fallback: u16) -> Result<u16, String> {',
            '    let given = text_of(name, &fallback.to_string());',
            '',
            '    // digits alone: `parse` would take `+80`',
            '    match given.parse() {',
            "        Ok(port) if port > 0 && !given.starts_with('+') => Ok(port),",
            '        _ => Err(format!("{name} is a port, from 1 to 65535")),',
            '    }',
            '}',
            '',
          ]
        : []),
      ...(sockets.length > 0
        ? [
            '// where a server transport listens, of the environment',
            'fn start_of(host: &str, port: (&str, u16)) -> Result<TransportServerStartOptions, String> {',
            '    let mut start = TransportServerStartOptions::default();',
            '',
            '    start.address = Some(text_of(host, "127.0.0.1"));',
            '    start.port = Some(port_of(port.0, port.1)?);',
            '',
            '    Ok(start)',
            '}',
            '',
          ]
        : []),
      ...(brokers.length > 0
        ? [
            '// a password has no default: main refuses to start without it, naming the variable',
            'fn secret_of(name: &str) -> Result<String, String> {',
            '    let given = text_of(name, "");',
            '',
            '    if given.is_empty() {',
            '        return Err(format!("{name} is not set: the broker\'s password, which .env holds"));',
            '    }',
            '',
            '    Ok(given)',
            '}',
            '',
            "// a broker link's user and its password, by the variables that name them",
            'struct Link {',
            "    user: (&'static str, &'static str),",
            "    password: &'static str,",
            '}',
            '',
          ]
        : []),
      ...brokers.flatMap((kind) => {
        const type = kind === 'mqtt' ? 'Mqtt' : 'Amqp';

        return [
          `// a link's adapter to its ${kind} broker, of the environment`,
          `fn adapter_of(broker: &str, fallback: &str, link: Link) -> Result<${type}BrokerAdapterOptions, String> {`,
          `    let mut adapter = ${type}BrokerAdapterOptions::new(text_of(broker, fallback), text_of(link.user.0, link.user.1));`,
          '',
          '    adapter.password = Some(secret_of(link.password)?);',
          '',
          '    Ok(adapter)',
          '}',
          '',
        ];
      }),
      ...(server.length > 0
        ? [
            '// until SIGINT, or SIGTERM where the platform sends one, each heard from the call on',
            '#[cfg(unix)]',
            'fn stopping() -> std::io::Result<impl Future<Output = ()>> {',
            '    use tokio::signal::unix::{SignalKind, signal};',
            '',
            '    let mut terminate = signal(SignalKind::terminate())?;',
            '    let mut interrupt = signal(SignalKind::interrupt())?;',
            '',
            '    Ok(async move {',
            '        tokio::select! {',
            '            _ = interrupt.recv() => {}',
            '            _ = terminate.recv() => {}',
            '        }',
            '    })',
            '}',
            '',
            "// until SIGINT, which the platform sends as its console's interrupt, heard from the call on",
            '#[cfg(not(unix))]',
            'fn stopping() -> std::io::Result<impl Future<Output = ()>> {',
            '    let mut interrupt = tokio::signal::windows::ctrl_c()?;',
            '',
            '    Ok(async move {',
            '        interrupt.recv().await;',
            '    })',
            '}',
            '',
          ]
        : []),
      'async fn run() -> Result<(), Box<dyn std::error::Error>> {',
      ...(project.gateway
        ? [
            '    let mut gateway_start = HttpGatewayStartOptions::default();',
            '',
            `    gateway_start.address = Some(text_of("${gatewayVariablesOf().host.name}", "${String(gatewayVariablesOf().host.fallback)}"));`,
            `    gateway_start.port = Some(port_of("${gatewayVariablesOf().port.name}", ${String(gatewayVariablesOf().port.fallback)})?);`,
            '',
          ]
        : []),
      ...(answering.length > 0
        ? [
            "    // what the commands' resolvers are given, made once for every client",
            '    let command_dependencies = Arc::new(Dependencies {});',
          ]
        : []),
      '    let services = WiringServices {',
      ...project.services.flatMap((service) => {
        const field = snakeIdentifierOf(service.name);
        const given = givenOf(service);

        return [
          `        ${field}: Wiring${service.name}Service {`,
          ...(service.serving
            ? [
                '            // given the server once it is made: its `sessions()` are for a resolver that signs a caller in',
                '            server: Arc::new(|_server| {',
                '                let dependencies = Arc::new(Dependencies {});',
                '',
                `                Wiring${service.name}Offer {`,
                `                    options: resolvers::${project.layout === 'file' ? `${toSnakeCase(service.name)}_server_options` : `${field}::server_options`}(&dependencies),`,
                ...(service.resolved.length > 0
                  ? [
                      `                    resolvers: Box::new(move |${given}| resolvers::${field}${project.layout === 'file' ? '' : '::resolvers'}(&dependencies, ${given})),`,
                    ]
                  : []),
                '                }',
                '            }),',
              ]
            : []),
          ...(service.calling && service.commands.length > 0
            ? [
                '            commands: {',
                '                let dependencies = Arc::clone(&command_dependencies);',
                '',
                `                Arc::new(move |${given}| commands::${field}${project.layout === 'file' ? '' : '::commands'}(&dependencies, ${given}))`,
                '            },',
              ]
            : []),
          ...(service.calling
            ? [`            client: ${service.name}ClientOptions::default(),`]
            : []),
          '        },',
        ];
      }),
      '    };',
      '    let transports = WiringTransports {',
      ...(server.length > 0
        ? [
            '        server: WiringServerTransports {',
            ...server.flatMap((transport) => {
              const field = snakeIdentifierOf(transport.key);

              if (isBrokerKind(transport.kind)) {
                const named = nameVariableOf(transport.key, project.name);

                return [
                  `            ${field}: WiringBrokerName { name: text_of("${named.name}", "${String(named.fallback)}") },`,
                ];
              }

              const { host, port } = serverVariablesOf(transport.key, transport.kind);
              const http = transport.kind === 'http';

              return [
                `            ${field}: Wiring${http ? 'Http' : 'WebSocket'}Server {`,
                http
                  ? '                transport: HttpTransportServerOptions::default(),'
                  : '                transport: WebSocketTransportServerOptions::default(),',
                `                start: start_of("${host.name}", ("${port.name}", ${String(port.fallback)}))?,`,
                '            },',
              ];
            }),
            '        },',
          ]
        : []),
      ...(client.length > 0
        ? [
            '        client: WiringClientTransports {',
            ...client.flatMap((transport) => {
              const field = snakeIdentifierOf(transport.key);

              if (isBrokerKind(transport.kind)) {
                const named = nameVariableOf(transport.key, project.name);

                return [
                  `            ${field}: WiringBrokerClient {`,
                  '                client: ClientOptions::default(),',
                  '                transport: BrokerTransportClientOptions::default(),',
                  `                connect: BrokerTransportClientConnectOptions::new(text_of("${named.name}", "${String(named.fallback)}")),`,
                  '            },',
                ];
              }

              const { host, port } = clientVariablesOf(transport.key, transport.kind);
              const http = transport.kind === 'http';

              return [
                `            ${field}: Wiring${http ? 'Http' : 'WebSocket'}Client {`,
                http
                  ? '                client: HttpClientOptions::default(),'
                  : '                client: WebSocketClientOptions::default(),',
                `                connect: ${http ? 'Http' : 'WebSocket'}TransportClientConnectOptions::new(text_of("${host.name}", "${String(host.fallback)}"), port_of("${port.name}", ${String(port.fallback)})?),`,
                '            },',
              ];
            }),
            '        },',
          ]
        : []),
      ...(brokers.length > 0
        ? [
            '        brokers: WiringBrokers {',
            ...brokers.flatMap((kind) => {
              const type = kind === 'mqtt' ? 'Mqtt' : 'Amqp';

              return [
                `            ${kind}: Wiring${type} {`,
                ...(holds(server, kind)
                  ? [
                      `                server: Wiring${type}Server {`,
                      `                    adapter: ${adapterOf(kind, 'server')},`,
                      '                    participant: BrokerParticipantOptions::default(),',
                      '                    transport: None,',
                      '                },',
                    ]
                  : []),
                ...(holds(client, kind)
                  ? [
                      `                client: Wiring${type}Client {`,
                      `                    adapter: ${adapterOf(kind, 'client')},`,
                      '                    participant: BrokerParticipantOptions::default(),',
                      '                },',
                    ]
                  : []),
                '            },',
              ];
            }),
            '        },',
          ]
        : []),
      ...(project.gateway
        ? ['        gateway: WiringGateway { gateway: None, start: gateway_start },']
        : []),
      '    };',
      '    let wiring = Wiring::new(&WiringOptions::new(services, transports))?;',
      '',
      ...client.flatMap((transport) => {
        return [
          `    wiring.clients().${snakeIdentifierOf(transport.key)}.client.router().on_error(Arc::new(|error: &RouterError| {`,
          `        eprintln!("${transport.key}: {}", bead::error_line_of(error));`,
          '    }));',
          '',
        ];
      }),
      ...client.flatMap((transport) => {
        return [
          `    wiring.clients().${snakeIdentifierOf(transport.key)}.client.transport().listen(Arc::new(ClientReports("${transport.key}")));`,
        ];
      }),
      ...brokers
        .filter((kind) => {
          return holds(client, kind);
        })
        .map((kind) => {
          return `    wiring.participants().${kind}.client.on_error(Arc::new(|error: &RouterError| eprintln!("${kind} client participant: {}", bead::error_line_of(error))));`;
        }),
      ...(client.length > 0 ? [''] : []),
      ...(server.length > 0
        ? [
            '    wiring.server().router().on_error(Arc::new(report));',
            '    wiring.server().transport().listen(Arc::new(ServerReports));',
            ...(project.gateway
              ? [
                  '    wiring.gateway().on_error(Arc::new(|error: &RouterError| eprintln!("gateway: {}", bead::error_line_of(error))));',
                ]
              : []),
            '',
          ]
        : []),
      ...(server.length > 0
        ? [
            '    // * served until SIGINT or SIGTERM, each heard from here on, the start and the calls among it',
            '    let stopped = stopping()?;',
            '',
            '    // ! the first of the two: a call its peer never answers keeps no signal waiting',
            '    let ended = tokio::select! {',
            '        () = stopped => Ok(()),',
            '        served = serving(&wiring) => served,',
            '    };',
          ]
        : ['    let ended = serving(&wiring).await;']),
      '',
      "    // * stopped after a start that failed too, whose reason comes before the stop's",
      '    let closed = wiring.stop().await;',
      '',
      '    ended?;',
      '    closed?;',
      '',
      '    Ok(())',
      '}',
      '',
      server.length > 0
        ? '// the start, its addresses printed, the calls, then what it serves, until it is dropped'
        : '// the start, then the calls',
      'async fn serving(wiring: &Wiring) -> Result<(), Box<dyn std::error::Error>> {',
      ...(listening
        ? [
            '    let addresses = wiring.start().await?;',
            '',
            ...sockets.map((transport) => {
              const key = snakeIdentifierOf(transport.key);

              return `    println!("${transport.key} listens at {}:{}", addresses.server.${key}.address, addresses.server.${key}.port);`;
            }),
            ...(project.gateway
              ? [
                  '    println!("gateway listens at {}:{}", addresses.gateway.address, addresses.gateway.port);',
                ]
              : []),
          ]
        : ['    wiring.start().await?;']),
      ...client.flatMap((transport) => {
        return calling.map((service) => {
          return `    calls::${snakeIdentifierOf(service.name)}(&wiring.clients().${snakeIdentifierOf(transport.key)}.${serviceFieldOf(service.name)}).await;`;
        });
      }),
      '',
      ...(server.length > 0 ? ['    std::future::pending().await'] : ['    Ok(())']),
      '}',
      '',
      'fn main() -> ExitCode {',
      '    // a typed proto read recurses on its worker\'s stack, up to 100 levels: see "The runtime" in',
      "    // Bead's Rust README",
      '    let runtime = match tokio::runtime::Builder::new_multi_thread()',
      '        .thread_stack_size(16 * 1024 * 1024)',
      '        .enable_all()',
      '        .build()',
      '    {',
      '        Ok(runtime) => runtime,',
      '        Err(error) => {',
      `            eprintln!("${project.name}: {}", bead::error_line_of(&error));`,
      '',
      '            return ExitCode::FAILURE;',
      '        }',
      '    };',
      '',
      '    let ran = runtime.block_on(run());',
      '',
      '    // ! a name being looked up holds a thread that nothing ends: it is never waited for',
      '    runtime.shutdown_background();',
      '',
      '    match ran {',
      '        Ok(()) => ExitCode::SUCCESS,',
      '        Err(reason) => {',
      `            eprintln!("${project.name}: {}", bead::error_line_of(reason.as_ref()));`,
      '',
      '            ExitCode::FAILURE',
      '        }',
      '    }',
      '}',
      '',
    ].join('\n')
  );

  return files;
};
