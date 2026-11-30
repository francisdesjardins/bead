// ── Wiring ────────────────────────────────────────────────────────────────────

// What the Rust target prints for an output with `wiring` (decision 0058): one `bead_wiring.rs`, at
// the output's root, under its module `bead_wiring`, `Wiring`. It makes each server transport by
// its kind's factory, the caller's options given with the procedures `SERVED_PROCEDURES` gives its
// key; joins them (spec 15.14); makes the server and each service's server, registers each
// resolver of the service's record, one line a procedure, and offers it; then makes one client a
// client transport, each service's client over it, its command resolvers registered from its
// record. `start` starts each server transport in their order, then connects each client; `stop`
// runs in reverse. Every decision is an option. Its options are records whose every field is
// public and required, built by a struct literal, so a transport or a resolver added to the
// contract stops `main` compiling until it is given (E0063); `WiringOptions` alone is
// `#[non_exhaustive]`, made by `new`. The wiring is written over WebSocket; `config.ts` refuses
// another kind first (WIRING_KIND_AHEAD).

// dependencies

import type { IServiceEntry } from '../../model/blueprint.ts';
import type { IWiredTransport, IWiringCut } from '../../model/selection.ts';
import { INDENT } from '../lines.ts';
import { upperFirst } from '../names.ts';
import { snakeIdentifierOf, toSnakeCase } from './names.ts';
import { SERVED_MODULE } from './served.ts';
import { ERROR } from './templates.ts';

// types

/** What the wiring is printed with. */
export interface IRustWiringOptions {
  /** The services the output holds, in the blueprint's order. */
  readonly services: readonly IServiceEntry[];
  /** The procedures each service's server holds, by its name; none, no server. */
  readonly served: ReadonlyMap<string, ReadonlySet<string>> | undefined;
  /** The procedures each service's client holds, by its name; none, no client. */
  readonly called: ReadonlyMap<string, ReadonlySet<string>> | undefined;
  /** The transports it makes. */
  readonly wiring: IWiringCut;
  /** The path of a service's module from the wiring's, ending in `::`. */
  readonly moduleOf: (service: IServiceEntry) => string;
}

// a service as the wiring holds it: its name, its field, and what each side of it holds
interface IWired {
  readonly name: string;
  readonly field: string;
  readonly path: (suffix: string) => string;
  readonly served: boolean;
  readonly resolved: readonly string[];
  readonly called: boolean;
  readonly commands: readonly string[];
}

// a field of a record: its summary, and its declaration
interface IField {
  readonly summary: string;
  readonly declaration: string;
}

// constants

/** The file an output with `wiring` writes it in. */
export const WIRING_FILE = 'bead_wiring.rs';

/** The module of the output's root that holds it. */
export const WIRING_MODULE = 'bead_wiring';

const ARC = '::std::sync::Arc';
const ROUTER_ERROR = '::bead::RouterError';
const TRANSPORT_ERROR = '::bead::TransportError';

// helpers

// the services the output holds, each with what its sides hold
const wiredOf = (options: IRustWiringOptions): readonly IWired[] => {
  return options.services.map((service) => {
    const served = options.served?.get(service.serviceName);
    const called = options.called?.get(service.serviceName);
    const module = options.moduleOf(service);
    const of = (names: ReadonlySet<string> | undefined, command: boolean): string[] => {
      return service.procedures
        .filter((procedure) => {
          return (
            names?.has(procedure.procedureName) === true &&
            (procedure.procedureKind === 'command') === command
          );
        })
        .map((procedure) => {
          return procedure.procedureName;
        });
    };

    return {
      name: service.serviceName,
      field: snakeIdentifierOf(service.serviceName),
      path: (suffix) => {
        return `${module}${service.serviceName}${suffix}`;
      },
      served: served !== undefined && served.size > 0,
      resolved: of(served, false),
      called: called !== undefined && called.size > 0,
      commands: of(called, true),
    };
  });
};

// a struct of `fields`, after its summary and its derives
const structOf = (
  head: { readonly name: string; readonly summary: string; readonly derives: string },
  fields: readonly IField[]
): string[] => {
  return [
    '',
    `/// ${head.summary}`,
    head.derives,
    `pub struct ${head.name} {`,
    ...fields.flatMap((field) => {
      return [`${INDENT}/// ${field.summary}`, `${INDENT}${field.declaration}`];
    }),
    '}',
  ];
};

// a transport's record, by its kind and its side
const kindOf = (transport: IWiredTransport, side: 'Server' | 'Client'): string => {
  return `Wiring${transport.kind === 'websocket' ? 'WebSocket' : upperFirst(transport.kind)}${side}`;
};

// a key's field, and the name its record of services takes
const fieldOf = (key: string): string => {
  return snakeIdentifierOf(key);
};

const servicesOf = (key: string): string => {
  return `Wiring${upperFirst(key)}Services`;
};

// definition

/** Prints `bead_wiring.rs` as lines of Rust, after its header: its records, the wiring and the contract. */
export const printRustWiring = (options: IRustWiringOptions): string[] => {
  const { wiring } = options;
  const wired = wiredOf(options);
  const servers = wiring.server ?? [];
  const clients = wiring.client ?? [];
  const serving = wiring.server !== undefined;
  const calling = wiring.client !== undefined;
  const names = wired
    .map(({ name }) => {
      return `\`${name}\``;
    })
    .join(', ');
  const lines: string[] = [];

  // * the options: a record of services and a record of transports, every field required
  lines.push(
    `/// What the wiring of ${names} is given: each service's options and resolvers, and each`,
    "/// transport's options, every field required (decision 0058).",
    '#[derive(Debug, Clone)]',
    '#[non_exhaustive]',
    'pub struct WiringOptions {',
    `${INDENT}/// Each service, by its name.`,
    `${INDENT}pub services: WiringServices,`,
    `${INDENT}/// Each transport, by the key \`beadc.yaml\` gives it.`,
    `${INDENT}pub transports: WiringTransports,`,
    '}',
    '',
    'impl WiringOptions {',
    `${INDENT}/// The options of a wiring of \`services\` over \`transports\`.`,
    `${INDENT}#[must_use]`,
    `${INDENT}pub const fn new(services: WiringServices, transports: WiringTransports) -> Self {`,
    `${INDENT}${INDENT}Self { services, transports }`,
    `${INDENT}}`,
    '}',
    ...structOf(
      {
        name: 'WiringServices',
        summary: 'Each service the wiring holds.',
        derives: '#[derive(Debug, Clone)]',
      },
      wired.map(({ name, field }) => {
        return {
          summary: `The service \`${name}\`.`,
          declaration: `pub ${field}: Wiring${name}Service,`,
        };
      })
    )
  );

  for (const { name, path, served, resolved, called, commands } of wired) {
    const fields: IField[] = [
      ...(served && serving
        ? [
            {
              summary: "Its server's options, its hooks among them.",
              declaration: `pub server: ${path('ServerOptions')},`,
            },
            ...(resolved.length === 0
              ? []
              : [
                  {
                    summary: 'Its resolvers, made over its server.',
                    declaration: `pub resolvers: ${ARC}<dyn Fn(&${path('Server')}) -> ${path('Resolvers')} + Send + Sync>,`,
                  },
                ]),
          ]
        : []),
      ...(called && calling
        ? [
            ...(commands.length === 0
              ? []
              : [
                  {
                    summary: "Its commands' resolvers, made over each client.",
                    declaration: `pub commands: ${ARC}<dyn Fn(&${path('Client')}) -> ${path('CommandResolvers')} + Send + Sync>,`,
                  },
                ]),
            {
              summary: "Its client's options: the windows of its notifications.",
              declaration: `pub client: ${path('ClientOptions')},`,
            },
          ]
        : []),
    ];
    const factories = fields.filter((field) => {
      return field.declaration.includes(ARC);
    });

    lines.push(
      ...structOf(
        {
          name: `Wiring${name}Service`,
          summary: `What the wiring takes of \`${name}\`: its options and its resolvers.`,
          derives: factories.length === 0 ? '#[derive(Debug, Clone)]' : '#[derive(Clone)]',
        },
        fields
      )
    );

    // * a record of factories: its `Debug` names no callback
    if (factories.length > 0) {
      const shown = fields.filter((field) => {
        return !field.declaration.includes(ARC);
      });

      lines.push(
        '',
        `impl ::core::fmt::Debug for Wiring${name}Service {`,
        `${INDENT}fn fmt(&self, formatter: &mut ::core::fmt::Formatter<'_>) -> ::core::fmt::Result {`,
        `${INDENT}${INDENT}formatter`,
        `${INDENT}${INDENT}${INDENT}.debug_struct("Wiring${name}Service")`,
        ...shown.map((field) => {
          const member = field.declaration.slice('pub '.length, field.declaration.indexOf(':'));

          return `${INDENT}${INDENT}${INDENT}.field("${member}", &self.${member})`;
        }),
        `${INDENT}${INDENT}${INDENT}.finish_non_exhaustive()`,
        `${INDENT}}`,
        '}'
      );
    }
  }

  lines.push(
    ...structOf(
      {
        name: 'WiringTransports',
        summary: 'Each transport the wiring makes.',
        derives: '#[derive(Debug, Clone)]',
      },
      [
        ...(serving
          ? [
              {
                summary: "The server's transports.",
                declaration: 'pub server: WiringServerTransports,',
              },
            ]
          : []),
        ...(calling
          ? [
              {
                summary: "The client's transports, a client each.",
                declaration: 'pub client: WiringClientTransports,',
              },
            ]
          : []),
      ]
    )
  );

  if (serving) {
    lines.push(
      ...structOf(
        {
          name: 'WiringServerTransports',
          summary: "The server's transports, by their keys.",
          derives: '#[derive(Debug, Clone)]',
        },
        servers.map((transport) => {
          return {
            summary: `The ${transport.kind} transport \`${transport.key}\`.`,
            declaration: `pub ${fieldOf(transport.key)}: ${kindOf(transport, 'Server')},`,
          };
        })
      ),
      ...structOf(
        {
          name: 'WiringWebSocketServer',
          summary: 'A WebSocket server transport: its options, and where it listens.',
          derives: '#[derive(Debug, Clone)]',
        },
        [
          {
            summary: 'Its options; its procedures are the ones `beadc.yaml` gives.',
            declaration: 'pub transport: ::bead::WebSocketTransportServerOptions,',
          },
          {
            summary: 'Where it listens.',
            declaration: 'pub start: ::bead::TransportServerStartOptions,',
          },
        ]
      ),
      ...structOf(
        {
          name: 'WiringAddresses',
          summary: 'The address each listener listens at: each server transport by its key.',
          derives: '#[derive(Debug, Clone)]',
        },
        [
          {
            summary: "The server's transports', by their keys.",
            declaration: 'pub server: WiringServerAddresses,',
          },
        ]
      ),
      ...structOf(
        {
          name: 'WiringServerAddresses',
          summary: 'The address each server transport listens at, by its key.',
          derives: '#[derive(Debug, Clone)]',
        },
        servers.map((transport) => {
          return {
            summary: `Where \`${transport.key}\` listens.`,
            declaration: `pub ${fieldOf(transport.key)}: ::bead::TransportServerAddress,`,
          };
        })
      ),
      ...structOf(
        {
          name: 'WiringServers',
          summary: 'Each service offered on the server, by its name.',
          derives: '#[derive(Debug, Clone)]',
        },
        wired
          .filter(({ served }) => {
            return served;
          })
          .map(({ name, field, path }) => {
            return {
              summary: `The server side of \`${name}\`.`,
              declaration: `pub ${field}: ${path('Server')},`,
            };
          })
      )
    );
  }

  if (calling) {
    lines.push(
      ...structOf(
        {
          name: 'WiringClientTransports',
          summary: "The client's transports, by their keys.",
          derives: '#[derive(Debug, Clone)]',
        },
        clients.map((transport) => {
          return {
            summary: `The ${transport.kind} client \`${transport.key}\`.`,
            declaration: `pub ${fieldOf(transport.key)}: ${kindOf(transport, 'Client')},`,
          };
        })
      ),
      ...structOf(
        {
          name: 'WiringWebSocketClient',
          summary: 'A WebSocket client: its options, and where it connects.',
          derives: '#[derive(Debug, Clone)]',
        },
        [
          {
            summary: 'Its options: its transport, its limits and its credential.',
            declaration: 'pub client: ::bead::WebSocketClientOptions,',
          },
          {
            summary: 'Where it connects.',
            declaration: 'pub connect: ::bead::WebSocketTransportClientConnectOptions,',
          },
        ]
      ),
      ...structOf(
        {
          name: 'WiringClients',
          summary: 'Each client, by its transport.',
          derives: '#[derive(Debug, Clone)]',
        },
        clients.map((transport) => {
          return {
            summary: `The client \`${transport.key}\`, and each service over it.`,
            declaration: `pub ${fieldOf(transport.key)}: ${servicesOf(transport.key)},`,
          };
        })
      ),
      ...clients.flatMap((transport) => {
        return structOf(
          {
            name: servicesOf(transport.key),
            summary: `The client \`${transport.key}\`, and each service over it.`,
            derives: '#[derive(Debug, Clone)]',
          },
          [
            { summary: 'The client.', declaration: 'pub client: ::bead::WebSocketClient,' },
            ...wired
              .filter(({ called }) => {
                return called;
              })
              .map(({ name, field, path }) => {
                return {
                  summary: `The client side of \`${name}\`, over it.`,
                  declaration: `pub ${field}: ${path('Client')},`,
                };
              }),
          ]
        );
      })
    );
  }

  // * what a start fails by
  lines.push(
    '',
    "/// What a start fails by: a server transport's start, or a client's connect.",
    '#[derive(Debug)]',
    '#[non_exhaustive]',
    'pub enum WiringStartError {',
    `${INDENT}/// A server transport did not start.`,
    `${INDENT}Start(${ROUTER_ERROR}),`,
    `${INDENT}/// A client did not connect.`,
    `${INDENT}Connect(${TRANSPORT_ERROR}),`,
    '}',
    '',
    'impl ::core::fmt::Display for WiringStartError {',
    `${INDENT}fn fmt(&self, formatter: &mut ::core::fmt::Formatter<'_>) -> ::core::fmt::Result {`,
    `${INDENT}${INDENT}match self {`,
    `${INDENT}${INDENT}${INDENT}Self::Start(error) => write!(formatter, "a server transport did not start: {error}"),`,
    `${INDENT}${INDENT}${INDENT}Self::Connect(error) => write!(formatter, "a client did not connect: {error}"),`,
    `${INDENT}${INDENT}}`,
    `${INDENT}}`,
    '}',
    '',
    'impl ::std::error::Error for WiringStartError {',
    `${INDENT}fn source(&self) -> ::core::option::Option<&(dyn ::std::error::Error + 'static)> {`,
    `${INDENT}${INDENT}match self {`,
    `${INDENT}${INDENT}${INDENT}Self::Start(error) => Some(error),`,
    `${INDENT}${INDENT}${INDENT}Self::Connect(error) => Some(error),`,
    `${INDENT}${INDENT}}`,
    `${INDENT}}`,
    '}'
  );

  // * the wiring: each factory called as it is, in order
  const made: string[] = [];

  for (const transport of servers) {
    const key = fieldOf(transport.key);

    made.push(
      `${INDENT}${INDENT}let mut ${key}_options = options.transports.server.${key}.transport.clone();`,
      '',
      `${INDENT}${INDENT}${key}_options.procedures = Some(super::${SERVED_MODULE}::SERVED_PROCEDURES.${key}.to_vec());`,
      '',
      `${INDENT}${INDENT}let ${key}_transport = ::bead::WebSocketTransportServer::new(&${key}_options)?;`
    );
  }

  if (serving) {
    made.push(
      `${INDENT}${INDENT}let transports: ::std::vec::Vec<${ARC}<dyn ::bead::ServerTransport>> = ::std::vec![${servers
        .map((transport) => {
          return `${ARC}::new(${fieldOf(transport.key)}_transport.clone())`;
        })
        .join(', ')}];`,
      `${INDENT}${INDENT}let server = ::bead::Server::new(${ARC}::new(::bead::JoinedServerTransport::new(transports)?), &::bead::ServerOptions::default())?;`
    );

    for (const { field, path, served, resolved } of wired) {
      if (!served) {
        continue;
      }

      made.push(
        `${INDENT}${INDENT}let ${field} = ${path('Server')}::new(&options.services.${field}.server)?;`
      );

      if (resolved.length > 0) {
        made.push(
          `${INDENT}${INDENT}let ${field}_resolvers = (options.services.${field}.resolvers)(&${field});`,
          '',
          `${INDENT}${INDENT}// * one line a procedure: the compiler holds the record whole`,
          ...resolved.map((procedure) => {
            return `${INDENT}${INDENT}let ${field}_${toSnakeCase(procedure)} = ${field}_resolvers.${snakeIdentifierOf(procedure)};`;
          }),
          '',
          ...resolved.map((procedure) => {
            const resolver = `${field}_${toSnakeCase(procedure)}`;

            return `${INDENT}${INDENT}${field}.on_${toSnakeCase(procedure)}(move |request, response| ${resolver}(request, response))?;`;
          })
        );
      }

      made.push(`${INDENT}${INDENT}${field}.offer(&server)?;`);
    }
  }

  for (const transport of clients) {
    const key = fieldOf(transport.key);

    made.push(
      '',
      `${INDENT}${INDENT}let ${key}_client = ::bead::WebSocketClient::new(&options.transports.client.${key}.client)?;`
    );

    for (const { field, path, called, commands } of wired) {
      if (!called) {
        continue;
      }

      const held = `${key}_${field}`;

      made.push(
        `${INDENT}${INDENT}let ${held} = ${path('Client')}::new(${key}_client.client(), &options.services.${field}.client)?;`
      );

      if (commands.length > 0) {
        made.push(
          `${INDENT}${INDENT}let ${held}_commands = (options.services.${field}.commands)(&${held});`,
          ...commands.map((procedure) => {
            return `${INDENT}${INDENT}let ${held}_${toSnakeCase(procedure)} = ${held}_commands.${snakeIdentifierOf(procedure)};`;
          }),
          '',
          ...commands.map((procedure) => {
            const resolver = `${held}_${toSnakeCase(procedure)}`;

            return `${INDENT}${INDENT}${held}.on_${toSnakeCase(procedure)}(move |request, response| ${resolver}(request, response))?;`;
          })
        );
      }
    }
  }

  const built = [
    ...(serving
      ? [
          'server,',
          'services: WiringServers {',
          ...wired
            .filter(({ served }) => {
              return served;
            })
            .map(({ field }) => {
              return `${INDENT}${field},`;
            }),
          '},',
        ]
      : []),
    ...(calling
      ? [
          'clients: WiringClients {',
          ...clients.flatMap((transport) => {
            const key = fieldOf(transport.key);

            return [
              `${INDENT}${key}: ${servicesOf(transport.key)} {`,
              `${INDENT}${INDENT}client: ${key}_client,`,
              ...wired
                .filter(({ called }) => {
                  return called;
                })
                .map(({ field }) => {
                  return `${INDENT}${INDENT}${field}: ${key}_${field},`;
                }),
              `${INDENT}},`,
            ];
          }),
          '},',
        ]
      : []),
    ...servers.map((transport) => {
      return `${fieldOf(transport.key)}_transport,`;
    }),
    ...servers.map((transport) => {
      const key = fieldOf(transport.key);

      return `${key}_start: options.transports.server.${key}.start.clone(),`;
    }),
    ...clients.map((transport) => {
      const key = fieldOf(transport.key);

      return `${key}_connect: options.transports.client.${key}.connect.clone(),`;
    }),
  ];
  const starting = [
    ...servers.map((transport) => {
      const key = fieldOf(transport.key);

      return [
        `${INDENT}${INDENT}let ${key} = self`,
        `${INDENT}${INDENT}${INDENT}.${key}_transport`,
        `${INDENT}${INDENT}${INDENT}.start(&self.${key}_start)`,
        `${INDENT}${INDENT}${INDENT}.await`,
        `${INDENT}${INDENT}${INDENT}.map_err(WiringStartError::Start)?;`,
      ];
    }),
    ...clients.map((transport) => {
      const key = fieldOf(transport.key);

      return [
        `${INDENT}${INDENT}self.clients`,
        `${INDENT}${INDENT}${INDENT}.${key}`,
        `${INDENT}${INDENT}${INDENT}.client`,
        `${INDENT}${INDENT}${INDENT}.connect(&self.${key}_connect)`,
        `${INDENT}${INDENT}${INDENT}.await`,
        `${INDENT}${INDENT}${INDENT}.map_err(WiringStartError::Connect)?;`,
      ];
    }),
  ];

  lines.push(
    '',
    `/// The wiring of ${names}: its server and each service offered on it, and each client with`,
    '/// its services; `start` starts each server transport then connects each client, `stop` the',
    '/// reverse.',
    '#[derive(Debug, Clone)]',
    'pub struct Wiring {',
    ...(serving ? [`${INDENT}server: ::bead::Server,`, `${INDENT}services: WiringServers,`] : []),
    ...(calling ? [`${INDENT}clients: WiringClients,`] : []),
    ...servers.flatMap((transport) => {
      const key = fieldOf(transport.key);

      return [
        `${INDENT}${key}_transport: ::bead::WebSocketTransportServer,`,
        `${INDENT}${key}_start: ::bead::TransportServerStartOptions,`,
      ];
    }),
    ...clients.map((transport) => {
      return `${INDENT}${fieldOf(transport.key)}_connect: ::bead::WebSocketTransportClientConnectOptions,`;
    }),
    '}',
    '',
    'impl Wiring {',
    `${INDENT}/// Makes each transport by its kind's factory, the server and each service offered with its`,
    `${INDENT}/// resolvers, and each client with its services.`,
    `${INDENT}///`,
    `${INDENT}/// # Errors`,
    `${INDENT}///`,
    `${INDENT}/// A [\`ProgrammerError\`](${ERROR}) where the runtime refuses a transport's, the server's,`,
    `${INDENT}/// a service's or a client's options, or a registration.`,
    `${INDENT}pub fn new(options: &WiringOptions) -> Result<Self, ${ERROR}> {`,
    ...made,
    '',
    `${INDENT}${INDENT}Ok(Self {`,
    ...built.map((line) => {
      return `${INDENT}${INDENT}${INDENT}${line}`;
    }),
    `${INDENT}${INDENT}})`,
    `${INDENT}}`,
    ...(serving
      ? [
          '',
          `${INDENT}/// The server, over its transports joined.`,
          `${INDENT}#[must_use]`,
          `${INDENT}pub const fn server(&self) -> &::bead::Server {`,
          `${INDENT}${INDENT}&self.server`,
          `${INDENT}}`,
          '',
          `${INDENT}/// Each service offered on it, by its name.`,
          `${INDENT}#[must_use]`,
          `${INDENT}pub const fn services(&self) -> &WiringServers {`,
          `${INDENT}${INDENT}&self.services`,
          `${INDENT}}`,
        ]
      : []),
    ...(calling
      ? [
          '',
          `${INDENT}/// Each client, by its transport, and each service over it.`,
          `${INDENT}#[must_use]`,
          `${INDENT}pub const fn clients(&self) -> &WiringClients {`,
          `${INDENT}${INDENT}&self.clients`,
          `${INDENT}}`,
        ]
      : []),
    '',
    serving
      ? `${INDENT}/// Starts each server transport, then connects each client; gives each address.`
      : `${INDENT}/// Connects each client.`,
    `${INDENT}///`,
    `${INDENT}/// # Errors`,
    `${INDENT}///`,
    `${INDENT}/// A [\`WiringStartError\`]: a server transport's start, or a client's connect.`,
    serving
      ? `${INDENT}pub async fn start(&self) -> Result<WiringAddresses, WiringStartError> {`
      : `${INDENT}pub async fn start(&self) -> Result<(), WiringStartError> {`,
    ...starting.flatMap((statement, at) => {
      return [...(at === 0 ? [] : ['']), ...statement];
    }),
    '',
    serving
      ? `${INDENT}${INDENT}Ok(WiringAddresses { server: WiringServerAddresses { ${servers
          .map((transport) => {
            return fieldOf(transport.key);
          })
          .join(', ')} } })`
      : `${INDENT}${INDENT}Ok(())`,
    `${INDENT}}`,
    '',
    `${INDENT}/// Disposes each client, then the server, which stops its transports: every part asked,`,
    `${INDENT}/// whatever an earlier one did.`,
    `${INDENT}///`,
    `${INDENT}/// # Errors`,
    `${INDENT}///`,
    `${INDENT}/// A [\`RouterError\`](${ROUTER_ERROR}) where the server's stop fails, once every part was asked.`,
    `${INDENT}pub async fn stop(&self) -> Result<(), ${ROUTER_ERROR}> {`,
    ...[...clients].reverse().map((transport) => {
      return `${INDENT}${INDENT}self.clients.${fieldOf(transport.key)}.client.dispose().await;`;
    }),
    ...(serving
      ? [...(clients.length === 0 ? [] : ['']), `${INDENT}${INDENT}self.server.dispose().await`]
      : [...(clients.length === 0 ? [] : ['']), `${INDENT}${INDENT}Ok(())`]),
    `${INDENT}}`,
    '}',
    '',
    '// the contract with the runtime this file needs: an older runtime lacks the constant, and fails here',
    'const _: bool = ::bead::GENERATED_CODE_SUPPORTS_VERSION_9;',
    ''
  );

  return lines;
};
