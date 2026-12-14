// ── Rust ──────────────────────────────────────────────────────────────────────

// The files a Rust service init writes (decision 0058): `Cargo.toml`, edition 2024 and the side's
// `rust-version`, Bead's crates by their release's git tag, tokio's runtime and its signals, and no
// `[lints]` table, no `rust-toolchain.toml`: the project states its floor and pins no toolchain;
// `src/main.rs`, written once, every decision read from the environment and given to `Wiring`;
// each service's resolvers, a record of callbacks, in `src/resolvers.rs`, or a free function a
// procedure under `src/resolvers/`, `src/resolvers.rs` beside its folder, never `mod.rs`; its
// commands' resolvers in `src/commands.rs`, or a folder alike; and its calls, `src/calls.rs`. A
// resolver not written yet fails its call, `ResolverError::other("TODO: answer <procedure>")`,
// never `todo!()`, but init's own contract's `echo`; a hook refuses every call until it is written.

// dependencies

import type { IBinding, IProcedureEntry } from '../model/blueprint.ts';
import {
  identifierOf,
  serviceFieldOf,
  snakeIdentifierOf,
  toSnakeCase,
} from '../targets/rust/names.ts';
import {
  type BrokerKind,
  isBrokerKind,
  type IWiredTransport,
  type TransportKind,
} from '../model/selection.ts';
import { brokerKindsOf } from './broker.ts';
import {
  brokerVariablesOf,
  clientVariablesOf,
  gatewayVariablesOf,
  nameVariableOf,
  serverVariablesOf,
} from './environment.ts';
import type { IPlannedService, IProject } from './init.ts';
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

// the module path of a service's classes, from the crate's root
const moduleOf = (service: IPlannedService): string => {
  return ['crate::generated::services', ...service.module.map(identifierOf)].join('::');
};

// definition

/** The files of a Rust service, by their paths from its folder. */
export const rustProject = (project: IProject): ReadonlyMap<string, string> => {
  const files = new Map<string, string>();
  const served = project.services.filter((service) => {
    return service.serving;
  });
  const calling = project.services.filter((service) => {
    return service.calling;
  });
  const answering = calling.filter((service) => {
    return service.commands.length > 0;
  });
  const server = project.server ?? [];
  const client = project.client ?? [];
  const tag = `v${project.version}`;
  const holds = (side: readonly IWiredTransport[], kind: TransportKind): boolean => {
    return side.some((transport) => {
      return transport.kind === kind;
    });
  };
  // * each feature of bead the choices need: a transport's kind, and the gateway's
  const features = [
    ...(project.gateway ? ['gateway'] : []),
    ...(holds([...server, ...client], 'http') ? ['http'] : []),
    ...(holds([...server, ...client], 'mqtt') ? ['mqtt'] : []),
    ...(holds([...server, ...client], 'websocket') ? ['websocket'] : []),
  ];
  const codecOf = (binding: IBinding): string => {
    return binding.encoding === 'proto' && binding.message !== undefined
      ? `bead_protobuf::ProtoCodec<${project.rustPathOf(binding.message)}>`
      : (NATIVE[binding.encoding] ?? 'bead::JsonCodec');
  };
  const callbackOf = (procedure: IProcedureEntry): string => {
    return `ResolverCallback<${codecOf(procedure.request)}, ${codecOf(procedure.result)}>`;
  };
  // a resolver's closure at `indent`: init's own echo answered, every other failing its call
  const closureOf = (
    procedure: IProcedureEntry,
    details: { readonly service: string; readonly indent: string }
  ): string[] => {
    const { indent } = details;

    if (project.own && procedure.procedureName === 'echo') {
      return [
        `${indent}Arc::new(|request, response| {`,
        `${indent}    // * init's own contract: it answers its request's text`,
        `${indent}    Box::pin(async move { response.result(request.payload).await })`,
        `${indent}})`,
      ];
    }

    return [
      `${indent}Arc::new(|_request, _response| {`,
      procedure.procedureKind === 'notifies'
        ? `${indent}    // TODO: answer ${procedure.procedureName}, then notify its subscribers by ${details.service}.notify().${toSnakeCase(procedure.procedureName)}`
        : `${indent}    // TODO: answer ${procedure.procedureName}`,
      `${indent}    Box::pin(async move { Err(ResolverError::other("TODO: answer ${procedure.procedureName}")) })`,
      `${indent}})`,
    ];
  };
  const commandOf = (procedure: IProcedureEntry, indent: string): string[] => {
    return [
      `${indent}Arc::new(|_request, _response| {`,
      `${indent}    // TODO: answer ${procedure.procedureName}`,
      `${indent}    Box::pin(async move { Err(ResolverError::other("TODO: answer ${procedure.procedureName}")) })`,
      `${indent}})`,
    ];
  };
  // a service's server options, its function `name`'s
  const optionsOf = (service: IPlannedService, name: string): string[] => {
    return [
      `/// The options of ${service.name}'s server: each hook refuses every call until it is written.`,
      `pub fn ${name}() -> ${service.name}ServerOptions {`,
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
      `tokio = { version = "${RUST_VERSIONS.tokio}", features = ["rt-multi-thread", "signal"] }`,
      '',
    ].join('\n')
  );

  const servicesUse = (service: IPlannedService, names: readonly string[]): string => {
    return names.length === 1
      ? `use ${moduleOf(service)}::${String(names[0])};`
      : `use ${moduleOf(service)}::{${names.join(', ')}};`;
  };

  // * the resolvers: a record of callbacks, one file or a free function a procedure
  if (served.length > 0) {
    const uses = (service: IPlannedService): string[] => {
      return [
        servicesUse(service, [
          ...(service.hooks.length === 0 ? [] : [`${service.name}Admissions`]),
          `${service.name}Resolvers`,
          `${service.name}Server`,
          `${service.name}ServerOptions`,
        ]),
      ];
    };
    const hooked = served.some((service) => {
      return service.hooks.length > 0;
    });
    const failing = served.some((service) => {
      return service.resolved.some((procedure) => {
        return !(project.own && procedure.procedureName === 'echo');
      });
    });

    if (project.layout === 'file') {
      files.set(
        'src/resolvers.rs',
        [
          "//! The resolvers of each service this server answers, each made over the service's server, so it",
          '//! reaches `command()` and `notify()`. Each fails its call until it is written.',
          '',
          'use std::sync::Arc;',
          '',
          ...(hooked || failing
            ? [
                `use bead::{${[...(hooked ? ['AdmissionHook'] : []), ...(failing ? ['ResolverError'] : [])].join(', ')}};`,
                '',
              ]
            : []),
          ...served.flatMap(uses),
          ...served.flatMap((service) => {
            const field = snakeIdentifierOf(service.name);

            return [
              '',
              ...optionsOf(service, `${toSnakeCase(service.name)}_server`),
              '',
              `/// The resolvers of ${service.name}, over its server.`,
              `pub fn ${field}(_${toSnakeCase(service.name)}: &${service.name}Server) -> ${service.name}Resolvers {`,
              `    ${service.name}Resolvers {`,
              ...service.resolved.flatMap((procedure) => {
                const lines = closureOf(procedure, { service: field, indent: '        ' });

                return [
                  `        ${snakeIdentifierOf(procedure.procedureName)}: ${String(lines[0]).trim()}`,
                  ...lines.slice(1, -1),
                  `${String(lines.at(-1))},`,
                ];
              }),
              '    }',
              '}',
            ];
          }),
          '',
        ].join('\n')
      );
    } else {
      files.set(
        'src/resolvers.rs',
        [
          '//! The resolvers of each service this server answers, a module a service and a file a',
          '//! procedure: the record whose every field the compiler requires.',
          '',
          ...served.map((service) => {
            return `pub mod ${snakeIdentifierOf(service.name)};`;
          }),
          '',
        ].join('\n')
      );

      for (const service of served) {
        const field = snakeIdentifierOf(service.name);
        const folder = `src/resolvers/${moduleFileOf(service.name)}`;

        files.set(
          `${folder}.rs`,
          [
            `//! ${service.name}'s resolvers, a file a procedure.`,
            '',
            ...service.resolved.map((procedure) => {
              return `mod ${snakeIdentifierOf(procedure.procedureName)};`;
            }),
            '',
            ...(service.hooks.length === 0
              ? []
              : ['use std::sync::Arc;', '', 'use bead::AdmissionHook;', '']),
            ...uses(service),
            '',
            ...optionsOf(service, 'server'),
            '',
            `/// The resolvers of ${service.name}, over its server.`,
            `pub fn resolvers(${field}: &${service.name}Server) -> ${service.name}Resolvers {`,
            `    ${service.name}Resolvers {`,
            ...service.resolved.map((procedure) => {
              const name = snakeIdentifierOf(procedure.procedureName);

              return `        ${name}: ${name}::of(${field}),`;
            }),
            '    }',
            '}',
            '',
          ].join('\n')
        );

        for (const procedure of service.resolved) {
          const lines = closureOf(procedure, { service: field, indent: '    ' });
          const answers = project.own && procedure.procedureName === 'echo';

          files.set(
            `${folder}/${moduleFileOf(procedure.procedureName)}.rs`,
            [
              `//! The resolver of ${service.name}'s \`${procedure.procedureName}\`, a free function over its server.`,
              '',
              'use std::sync::Arc;',
              '',
              answers
                ? 'use bead::ResolverCallback;'
                : 'use bead::{ResolverCallback, ResolverError};',
              '',
              servicesUse(service, [`${service.name}Server`]),
              '',
              `/// The resolver of \`${procedure.procedureName}\`.`,
              `pub fn of(_${toSnakeCase(service.name)}: &${service.name}Server) -> ${callbackOf(procedure)} {`,
              ...lines,
              '}',
              '',
            ].join('\n')
          );
        }
      }
    }
  }

  // * the commands' resolvers, over each client
  if (answering.length > 0) {
    if (project.layout === 'file') {
      files.set(
        'src/commands.rs',
        [
          "//! The resolvers of each command a server asks of this client, each made over the service's",
          '//! client. Each fails its call until it is written.',
          '',
          'use std::sync::Arc;',
          '',
          'use bead::ResolverError;',
          '',
          ...answering.map((service) => {
            return servicesUse(service, [
              `${service.name}Client`,
              `${service.name}CommandResolvers`,
            ]);
          }),
          ...answering.flatMap((service) => {
            return [
              '',
              `/// The resolvers of ${service.name}'s commands, over its client.`,
              `pub fn ${snakeIdentifierOf(service.name)}(_${toSnakeCase(service.name)}: &${service.name}Client) -> ${service.name}CommandResolvers {`,
              `    ${service.name}CommandResolvers {`,
              ...service.commands.flatMap((procedure) => {
                const lines = commandOf(procedure, '        ');

                return [
                  `        ${snakeIdentifierOf(procedure.procedureName)}: ${String(lines[0]).trim()}`,
                  ...lines.slice(1, -1),
                  `${String(lines.at(-1))},`,
                ];
              }),
              '    }',
              '}',
            ];
          }),
          '',
        ].join('\n')
      );
    } else {
      files.set(
        'src/commands.rs',
        [
          '//! The resolvers of each command a server asks of this client, a module a service and a file a',
          '//! command.',
          '',
          ...answering.map((service) => {
            return `pub mod ${snakeIdentifierOf(service.name)};`;
          }),
          '',
        ].join('\n')
      );

      for (const service of answering) {
        const folder = `src/commands/${moduleFileOf(service.name)}`;

        files.set(
          `${folder}.rs`,
          [
            `//! ${service.name}'s commands' resolvers, a file a command.`,
            '',
            ...service.commands.map((procedure) => {
              return `mod ${snakeIdentifierOf(procedure.procedureName)};`;
            }),
            '',
            servicesUse(service, [`${service.name}Client`, `${service.name}CommandResolvers`]),
            '',
            `/// The resolvers of ${service.name}'s commands, over its client.`,
            `pub fn commands(${snakeIdentifierOf(service.name)}: &${service.name}Client) -> ${service.name}CommandResolvers {`,
            `    ${service.name}CommandResolvers {`,
            ...service.commands.map((procedure) => {
              const name = snakeIdentifierOf(procedure.procedureName);

              return `        ${name}: ${name}::of(${snakeIdentifierOf(service.name)}),`;
            }),
            '    }',
            '}',
            '',
          ].join('\n')
        );

        for (const procedure of service.commands) {
          files.set(
            `${folder}/${moduleFileOf(procedure.procedureName)}.rs`,
            [
              `//! The resolver of ${service.name}'s command \`${procedure.procedureName}\`, a free function over its client.`,
              '',
              'use std::sync::Arc;',
              '',
              'use bead::{ResolverCallback, ResolverError};',
              '',
              servicesUse(service, [`${service.name}Client`]),
              '',
              `/// The resolver of the command \`${procedure.procedureName}\`.`,
              `pub fn of(_${toSnakeCase(service.name)}: &${service.name}Client) -> ${callbackOf(procedure)} {`,
              ...commandOf(procedure, '    '),
              '}',
              '',
            ].join('\n')
          );
        }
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
                `            Err(error) => println!("${procedure.procedureName}: {}", crate::line_of(&error)),`,
                '        },',
                `        Err(error) => println!("${procedure.procedureName}: {}", crate::line_of(&error)),`,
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
                  `        println!("${procedure.procedureName} notifies: {}", crate::line_of(&error));`,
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
  const every = [...server, ...client];
  const wiringUses = [
    'Wiring',
    'WiringOptions',
    'WiringServices',
    'WiringTransports',
    ...project.services.map((service) => {
      return `Wiring${service.name}Service`;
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
  // * what main names: the routers' and the transports' reports and their types, Arc where a
  // callback or a listener is handed, and each transport's options
  const usesArc =
    server.length > 0 ||
    client.length > 0 ||
    project.services.some((service) => {
      return (
        (service.serving && service.resolved.length > 0) ||
        (service.calling && service.commands.length > 0)
      );
    });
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
      'mod generated;',
      ...(served.length > 0 ? ['mod resolvers;'] : []),
      '',
      'use std::process::ExitCode;',
      ...(usesArc ? ['use std::sync::Arc;'] : []),
      '',
      ...(beadUses.length === 0 ? [] : [`use bead::{${beadUses.join(', ')}};`, '']),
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
            '    eprintln!("{handle}: {}", line_of(error));',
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
            '        eprintln!("{}: {}", self.0, line_of(error));',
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
      "// * an error as a line shows it (spec 7.7): a failure's message as the library wrote it, escaped",
      '// already, any other escaped once',
      "fn line_of(error: &(dyn std::error::Error + 'static)) -> String {",
      '    let failure = error.downcast_ref::<bead::Failure>().is_some()',
      '        || matches!(error.downcast_ref::<bead::RouterError>(), Some(bead::RouterError::Failure(_)))',
      '        || matches!(error.downcast_ref::<bead::CallError>(), Some(bead::CallError::Failure(_)));',
      '',
      '    if failure {',
      '        error.to_string()',
      '    } else {',
      '        bead::escaped_of(&error.to_string()).into_owned()',
      '    }',
      '}',
      '',
      '// a decision of the environment, or its default',
      'fn text_of(name: &str, fallback: &str) -> String {',
      '    std::env::var(name).unwrap_or_else(|_| fallback.to_owned())',
      '}',
      '',
      ...(sockets.length > 0 ||
      project.gateway ||
      holds(client, 'websocket') ||
      holds(client, 'http')
        ? [
            '// a port of the environment, or its default',
            'fn port_of(name: &str, fallback: u16) -> Result<u16, String> {',
            '    match std::env::var(name) {',
            '        Ok(given) => match given.parse::<u16>() {',
            '            Ok(port) if port > 0 => Ok(port),',
            '            _ => Err(format!("{name} is a port, from 1 to 65535")),',
            '        },',
            '        Err(_) => Ok(fallback),',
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
            '    match std::env::var(name) {',
            '        Ok(given) if !given.is_empty() => Ok(given),',
            '        _ => Err(format!("{name} is not set: the broker\'s password, which .env holds")),',
            '    }',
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
            '// until SIGINT, or SIGTERM where the platform sends one; each heard from the call on, so',
            '// one during the calls still stops the process',
            '#[cfg(unix)]',
            'fn stopping() -> Result<impl Future<Output = ()>, String> {',
            '    use tokio::signal::unix::{SignalKind, signal};',
            '',
            '    let mut terminate = signal(SignalKind::terminate()).map_err(|error| line_of(&error))?;',
            '    let mut interrupt = signal(SignalKind::interrupt()).map_err(|error| line_of(&error))?;',
            '',
            '    Ok(std::future::poll_fn(move |context| {',
            '        if interrupt.poll_recv(context).is_ready() || terminate.poll_recv(context).is_ready() {',
            '            return std::task::Poll::Ready(());',
            '        }',
            '',
            '        std::task::Poll::Pending',
            '    }))',
            '}',
            '',
            "// until SIGINT, which the platform sends as its console's interrupt, heard from the call on",
            '#[cfg(not(unix))]',
            'fn stopping() -> Result<impl Future<Output = ()>, String> {',
            '    let mut interrupt = tokio::signal::windows::ctrl_c().map_err(|error| line_of(&error))?;',
            '',
            '    Ok(async move {',
            '        interrupt.recv().await;',
            '    })',
            '}',
            '',
          ]
        : []),
      'async fn run() -> Result<(), String> {',
      ...(project.gateway
        ? [
            '    let mut gateway_start = HttpGatewayStartOptions::default();',
            '',
            `    gateway_start.address = Some(text_of("${gatewayVariablesOf().host.name}", "${String(gatewayVariablesOf().host.fallback)}"));`,
            `    gateway_start.port = Some(port_of("${gatewayVariablesOf().port.name}", ${String(gatewayVariablesOf().port.fallback)})?);`,
            '',
          ]
        : []),
      '    let services = WiringServices {',
      ...project.services.flatMap((service) => {
        const field = snakeIdentifierOf(service.name);

        return [
          `        ${field}: Wiring${service.name}Service {`,
          ...(service.serving
            ? [
                project.layout === 'file'
                  ? `            server: resolvers::${toSnakeCase(service.name)}_server(),`
                  : `            server: resolvers::${field}::server(),`,
              ]
            : []),
          ...(service.serving && service.resolved.length > 0
            ? [
                project.layout === 'file'
                  ? `            resolvers: Arc::new(resolvers::${field}),`
                  : `            resolvers: Arc::new(resolvers::${field}::resolvers),`,
              ]
            : []),
          ...(service.calling && service.commands.length > 0
            ? [
                project.layout === 'file'
                  ? `            commands: Arc::new(commands::${field}),`
                  : `            commands: Arc::new(commands::${field}::commands),`,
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
      '    let wiring = Wiring::new(&WiringOptions::new(services, transports)).map_err(|error| line_of(&error))?;',
      '',
      ...client.flatMap((transport) => {
        return [
          `    wiring.clients().${snakeIdentifierOf(transport.key)}.client.router().on_error(Arc::new(|error: &RouterError| {`,
          `        eprintln!("${transport.key}: {}", line_of(error));`,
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
          return `    wiring.participants().${kind}.client.on_error(Arc::new(|error: &RouterError| eprintln!("${kind} client participant: {}", line_of(error))));`;
        }),
      ...(client.length > 0 ? [''] : []),
      ...(server.length > 0
        ? [
            '    wiring.server().router().on_error(Arc::new(report));',
            '    wiring.server().transport().listen(Arc::new(ServerReports));',
            ...(project.gateway
              ? [
                  '    wiring.gateway().on_error(Arc::new(|error: &RouterError| eprintln!("gateway: {}", line_of(error))));',
                ]
              : []),
            '',
          ]
        : []),
      ...(server.length > 0 ? ['    let stopped = stopping()?;', ''] : []),
      ...(listening
        ? [
            '    let addresses = wiring.start().await.map_err(|error| line_of(&error))?;',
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
        : ['    wiring.start().await.map_err(|error| line_of(&error))?;']),
      ...client.flatMap((transport) => {
        return calling.map((service) => {
          return `    calls::${snakeIdentifierOf(service.name)}(&wiring.clients().${snakeIdentifierOf(transport.key)}.${serviceFieldOf(service.name)}).await;`;
        });
      }),
      ...(server.length > 0 ? ['', '    stopped.await;'] : []),
      '',
      '    wiring.stop().await.map_err(|error| line_of(&error))',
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
      `            eprintln!("${project.name}: {}", line_of(&error));`,
      '',
      '            return ExitCode::FAILURE;',
      '        }',
      '    };',
      '',
      '    match runtime.block_on(run()) {',
      '        Ok(()) => ExitCode::SUCCESS,',
      '        Err(reason) => {',
      `            eprintln!("${project.name}: {reason}");`,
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
