// ── Wiring ────────────────────────────────────────────────────────────────────

// What the Rust target prints for an output with `wiring` (decision 0058): one `bead_wiring.rs`, at
// the output's root, under its module `bead_wiring`, `Wiring`. It makes each server transport that
// listens, WebSocket or HTTP, by its kind's constructor, the caller's options given with the
// procedures `SERVED_PROCEDURES` gives its key; each broker kind's links, one participant a side,
// and one server transport a kind, each of its keys one of its names; joins them, with the
// in-memory transport a gateway takes (spec 15.14); makes the server, with the options `server`
// gives or the defaults, and each service's server, registers each resolver of the service's
// record, one line a procedure, and offers it; makes the gateway over the in-memory transport;
// then makes one client a client key, each service's client over it, its command resolvers
// registered from its record. `start` starts each part in that order; `stop` disposes each part,
// whatever an earlier one did, then gives the first error of each client's dispose, the gateway's
// stop and the server's, in that order. A shaping function a broker kind's transport or the
// gateway takes is applied first, the wiring's own fields assigned again over what it gives. Every
// decision is an option. Its services and transports are records whose every field is public and
// required, built by a struct literal, so a transport or a resolver added to the contract stops
// `main` compiling until it is given (E0063). `WiringOptions` alone is `#[non_exhaustive]` and made
// by `new`. Its `server` is optional, and `main` sets it by assignment over what `new` gives.
// AMQP 1.0 is no Rust binding's (docs/support.md, Rust's AMQP 1.0 binding): generate refuses an
// `amqp` key first (WIRING_UNGENERATED).

// dependencies

import type { IServiceEntry } from '../../model/blueprint.ts';
import {
  type BrokerKind,
  type IWiredTransport,
  type IWiringCut,
  isBrokerKind,
  wiringPlanOf,
} from '../../model/selection.ts';
import { INDENT } from '../lines.ts';
import { upperFirst } from '../names.ts';
import { HTTP_MODULE } from './http.ts';
import { serviceFieldOf, snakeIdentifierOf, toSnakeCase } from './names.ts';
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
  readonly local: string;
  readonly clientField: string;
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

// what a kind of transport that listens, or of a client over a socket, is made by
interface ISocketKind {
  readonly name: string;
  readonly server: string;
  readonly client: string;
}

// constants

/** The file an output with `wiring` writes it in. */
export const WIRING_FILE = 'bead_wiring.rs';

/** The module of the output's root that holds it. */
export const WIRING_MODULE = 'bead_wiring';

const ARC = '::std::sync::Arc';
const ROUTER_ERROR = '::bead::RouterError';
const TRANSPORT_ERROR = '::bead::TransportError';
const DEBUG = '#[derive(Debug, Clone)]';

const SOCKETS: Readonly<Record<'websocket' | 'http', ISocketKind>> = Object.freeze({
  websocket: {
    name: 'WebSocket',
    server: '::bead::WebSocketTransportServer',
    client: '::bead::WebSocketClient',
  },
  http: { name: 'Http', server: '::bead::HttpTransportServer', client: '::bead::HttpClient' },
});

// each broker kind: its name in prose, its records' name and its adapter
const BROKERS: Readonly<
  Record<BrokerKind, { readonly name: string; readonly type: string; readonly adapter: string }>
> = Object.freeze({
  mqtt: { name: 'MQTT 5', type: 'Mqtt', adapter: '::bead::MqttBrokerAdapter' },
  amqp: { name: 'AMQP 1.0', type: 'Amqp', adapter: '::bead::AmqpBrokerAdapter' },
});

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
      local: `${toSnakeCase(service.serviceName)}_service`,
      clientField: serviceFieldOf(service.serviceName),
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

// a `Debug` by hand for a record that holds a function: each other field shown, none of its
// functions
const debugOf = (name: string, shown: readonly string[]): string[] => {
  return [
    '',
    `impl ::core::fmt::Debug for ${name} {`,
    `${INDENT}fn fmt(&self, formatter: &mut ::core::fmt::Formatter<'_>) -> ::core::fmt::Result {`,
    `${INDENT}${INDENT}formatter`,
    `${INDENT}${INDENT}${INDENT}.debug_struct("${name}")`,
    ...shown.map((field) => {
      return `${INDENT}${INDENT}${INDENT}.field("${field}", &self.${field})`;
    }),
    `${INDENT}${INDENT}${INDENT}.finish_non_exhaustive()`,
    `${INDENT}}`,
    '}',
  ];
};

// a socket kind's own: websocket's or http's
const socketOf = (transport: IWiredTransport): ISocketKind => {
  return SOCKETS[transport.kind === 'http' ? 'http' : 'websocket'];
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
  const plan = wiringPlanOf(wiring);
  const servers = wiring.server ?? [];
  const clients = wiring.client ?? [];
  const serving = wiring.server !== undefined;
  const calling = wiring.client !== undefined;
  const listening = plan.sockets.length > 0 || plan.gateway;
  const servesHttp = plan.sockets.some((transport) => {
    return transport.kind === 'http';
  });
  const shaping = plan.brokerServers.length > 0 || plan.gateway;
  const names = wired
    .map(({ name }) => {
      return `\`${name}\``;
    })
    .join(', ');
  const brokerServerOf = (kind: BrokerKind): boolean => {
    return plan.brokerServers.some((broker) => {
      return broker.kind === kind;
    });
  };
  const brokerClientOf = (kind: BrokerKind): boolean => {
    return plan.brokerClients.some((broker) => {
      return broker.kind === kind;
    });
  };
  const lines: string[] = [];

  // * the options: required services and transports, and the server's optional native options
  lines.push(
    `/// What the wiring of ${names} is given: each service's options and resolvers, and each`,
    "/// transport's options (decision 0058).",
    DEBUG,
    '#[non_exhaustive]',
    'pub struct WiringOptions {',
    ...(serving
      ? [
          `${INDENT}/// The server's options: its credentials, its limits, its registry and its timeouts among them.`,
          `${INDENT}/// Its limits bound its router alone. Each socket transport's message, body, outbox and unsent bounds,`,
          `${INDENT}/// the exchanges an HTTP connection may hold waiting, and the gateway's limits, body bound and unsent`,
          `${INDENT}/// bound are that part's own options, which main sets beside them.`,
          ...(servesHttp
            ? [
                `${INDENT}///`,
                `${INDENT}/// HTTP carries no transfer, so over HTTP the router takes a request and sends an answer whole up`,
                `${INDENT}/// to its chunk alone, 1 MiB by default. To carry more over HTTP, main raises the chunk to the`,
                `${INDENT}/// envelope's bound and the window to twice the chunk, as the HTTP facade does, and sets every`,
                `${INDENT}/// client of the wiring's other transports alike (spec 12.2).`,
              ]
            : []),
          `${INDENT}///`,
          `${INDENT}/// A clock given must be its transports'. A runtime given must be the one its transports run on.`,
          `${INDENT}/// Where a gateway is wired, that is the runtime \`Wiring::new\` runs on, since its in-memory`,
          `${INDENT}/// transport takes that one.`,
          `${INDENT}pub server: ::core::option::Option<::bead::ServerOptions>,`,
        ]
      : []),
    `${INDENT}/// Each service, by its name.`,
    `${INDENT}pub services: WiringServices,`,
    `${INDENT}/// Each transport, by the key \`beadc.yaml\` gives it; each broker kind's links, and the gateway.`,
    `${INDENT}pub transports: WiringTransports,`,
    '}',
    '',
    'impl WiringOptions {',
    `${INDENT}/// The options of a wiring of \`services\` over \`transports\`.`,
    `${INDENT}#[must_use]`,
    `${INDENT}pub const fn new(services: WiringServices, transports: WiringTransports) -> Self {`,
    ...(serving
      ? [`${INDENT}${INDENT}Self { server: None, services, transports }`]
      : [`${INDENT}${INDENT}Self { services, transports }`]),
    `${INDENT}}`,
    '}',
    ...structOf(
      { name: 'WiringServices', summary: 'Each service the wiring holds.', derives: DEBUG },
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
          derives: factories.length === 0 ? DEBUG : '#[derive(Clone)]',
        },
        fields
      )
    );

    // * a record of factories: its `Debug` names no callback
    if (factories.length > 0) {
      lines.push(
        ...debugOf(
          `Wiring${name}Service`,
          fields
            .filter((field) => {
              return !field.declaration.includes(ARC);
            })
            .map((field) => {
              return field.declaration.slice('pub '.length, field.declaration.indexOf(':'));
            })
        )
      );
    }
  }

  lines.push(
    ...structOf(
      {
        name: 'WiringTransports',
        summary: "Each transport the wiring makes, each broker kind's links, and the gateway.",
        derives: DEBUG,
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
        ...(plan.brokers.length > 0
          ? [
              {
                summary: "Each broker kind's links, one a side: what its keys share.",
                declaration: 'pub brokers: WiringBrokers,',
              },
            ]
          : []),
        ...(plan.gateway
          ? [
              {
                summary:
                  'The gateway, on the in-memory transport the server takes beside the others (spec 15.14).',
                declaration: 'pub gateway: WiringGateway,',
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
          derives: DEBUG,
        },
        servers.map((transport) => {
          return isBrokerKind(transport.kind)
            ? {
                summary: `The ${transport.kind} name \`${transport.key}\`.`,
                declaration: `pub ${fieldOf(transport.key)}: WiringBrokerName,`,
              }
            : {
                summary: `The ${transport.kind} transport \`${transport.key}\`.`,
                declaration: `pub ${fieldOf(transport.key)}: Wiring${socketOf(transport).name}Server,`,
              };
        })
      )
    );

    for (const kind of ['websocket', 'http'] as const) {
      if (
        !plan.sockets.some((transport) => {
          return transport.kind === kind;
        })
      ) {
        continue;
      }

      const socket = SOCKETS[kind];

      lines.push(
        ...structOf(
          {
            name: `Wiring${socket.name}Server`,
            summary: `${kind === 'http' ? 'An HTTP' : 'A WebSocket'} server transport: its options, and where it listens.`,
            derives: DEBUG,
          },
          [
            {
              summary: 'Its options; its procedures are the ones `beadc.yaml` gives.',
              declaration: `pub transport: ${socket.server}Options,`,
            },
            {
              summary: 'Where it listens.',
              declaration: 'pub start: ::bead::TransportServerStartOptions,',
            },
          ]
        )
      );
    }

    if (plan.brokerServers.length > 0) {
      lines.push(
        ...structOf(
          {
            name: 'WiringBrokerName',
            summary: 'A key of a broker kind on the server: the name its broker serves it as.',
            derives: DEBUG,
          },
          [
            {
              summary: 'The name, a token (spec 15.16).',
              declaration: 'pub name: ::std::string::String,',
            },
          ]
        )
      );
    }
  }

  if (calling) {
    lines.push(
      ...structOf(
        {
          name: 'WiringClientTransports',
          summary: "The client's transports, by their keys.",
          derives: DEBUG,
        },
        clients.map((transport) => {
          return {
            summary: `The ${transport.kind} client \`${transport.key}\`.`,
            declaration: `pub ${fieldOf(transport.key)}: ${isBrokerKind(transport.kind) ? 'WiringBrokerClient' : `Wiring${socketOf(transport).name}Client`},`,
          };
        })
      )
    );

    for (const kind of ['websocket', 'http'] as const) {
      if (
        !clients.some((transport) => {
          return transport.kind === kind;
        })
      ) {
        continue;
      }

      const socket = SOCKETS[kind];

      lines.push(
        ...structOf(
          {
            name: `Wiring${socket.name}Client`,
            summary: `${kind === 'http' ? 'An HTTP' : 'A WebSocket'} client: its options, and where it connects.`,
            derives: DEBUG,
          },
          [
            {
              summary: 'Its options: its transport, its limits and its credential.',
              declaration: `pub client: ${socket.client}Options,`,
            },
            {
              summary: 'Where it connects.',
              declaration: `pub connect: ::bead::${kind === 'http' ? 'Http' : 'WebSocket'}TransportClientConnectOptions,`,
            },
          ]
        )
      );
    }

    if (plan.brokerClients.length > 0) {
      lines.push(
        ...structOf(
          {
            name: 'WiringBrokerClient',
            summary:
              "A client over a broker kind's link: its client's options, its transport's, and the name it connects to.",
            derives: DEBUG,
          },
          [
            {
              summary: "Its client's options: its credential and its limits.",
              declaration: 'pub client: ::bead::ClientOptions,',
            },
            {
              summary: "Its transport's options.",
              declaration: 'pub transport: ::bead::BrokerTransportClientOptions,',
            },
            {
              summary: 'Where it connects: `server`, the name it calls.',
              declaration: 'pub connect: ::bead::BrokerTransportClientConnectOptions,',
            },
          ]
        )
      );
    }
  }

  if (shaping) {
    lines.push(
      '',
      "/// How a broker kind's transport's options, or the gateway's, are shaped from the ones the",
      '/// wiring makes, which then assigns its own fields again over what it gives.',
      'pub type WiringShape<Options> = ::std::sync::Arc<dyn Fn(&Options) -> Options + Send + Sync>;'
    );
  }

  if (plan.brokers.length > 0) {
    lines.push(
      ...structOf(
        { name: 'WiringBrokers', summary: "Each broker kind's links.", derives: DEBUG },
        plan.brokers.map((kind) => {
          return {
            summary: `${BROKERS[kind].name}'s links.`,
            declaration: `pub ${kind}: Wiring${BROKERS[kind].type},`,
          };
        })
      )
    );

    for (const kind of plan.brokers) {
      const { name, type, adapter } = BROKERS[kind];

      lines.push(
        ...structOf(
          {
            name: `Wiring${type}`,
            summary: `${name}'s links, one a side, each one participant.`,
            derives: DEBUG,
          },
          [
            ...(brokerServerOf(kind)
              ? [
                  {
                    summary: `The server's link: one transport, each ${kind} key one of its names.`,
                    declaration: `pub server: Wiring${type}Server,`,
                  },
                ]
              : []),
            ...(brokerClientOf(kind)
              ? [
                  {
                    summary: `The client's link: a client over it for each ${kind} key.`,
                    declaration: `pub client: Wiring${type}Client,`,
                  },
                ]
              : []),
          ]
        )
      );

      const link = [
        {
          summary: "Its adapter's options: the broker's URL, the user, its password, TLS.",
          declaration: `pub adapter: ${adapter}Options,`,
        },
        {
          summary: "Its participant's options.",
          declaration: 'pub participant: ::bead::BrokerParticipantOptions,',
        },
      ];

      if (brokerServerOf(kind)) {
        lines.push(
          ...structOf(
            {
              name: `Wiring${type}Server`,
              summary: `The server's link to an ${name} broker.`,
              derives: '#[derive(Clone)]',
            },
            [
              ...link,
              {
                summary:
                  "Its transport's options, shaped from the ones the wiring makes of its keys: its names and their procedures.",
                declaration:
                  'pub transport: ::core::option::Option<WiringShape<::bead::BrokerTransportServerOptions>>,',
              },
            ]
          ),
          ...debugOf(`Wiring${type}Server`, ['adapter', 'participant'])
        );
      }

      if (brokerClientOf(kind)) {
        lines.push(
          ...structOf(
            {
              name: `Wiring${type}Client`,
              summary: `The client's link to an ${name} broker.`,
              derives: DEBUG,
            },
            link
          )
        );
      }
    }
  }

  if (plan.gateway) {
    lines.push(
      ...structOf(
        {
          name: 'WiringGateway',
          summary: 'The gateway: its options, and where it listens.',
          derives: '#[derive(Clone)]',
        },
        [
          {
            summary:
              'Its options, shaped from the ones the wiring makes: its transport, its routes, its document and its problem types.',
            declaration:
              'pub gateway: ::core::option::Option<WiringShape<::bead::HttpGatewayOptions>>,',
          },
          {
            summary: 'Where it listens.',
            declaration: 'pub start: ::bead::HttpGatewayStartOptions,',
          },
        ]
      ),
      ...debugOf('WiringGateway', ['start'])
    );
  }

  // * what it gives: the addresses, nested as its options are, and the records of what it made
  if (listening) {
    lines.push(
      ...structOf(
        {
          name: 'WiringAddresses',
          summary: plan.gateway
            ? 'The address each listener listens at: each server transport by its key, and the gateway.'
            : 'The address each listener listens at: each server transport by its key.',
          derives: DEBUG,
        },
        [
          ...(plan.sockets.length > 0
            ? [
                {
                  summary: "The server's transports', by their keys.",
                  declaration: 'pub server: WiringServerAddresses,',
                },
              ]
            : []),
          ...(plan.gateway
            ? [
                {
                  summary: "The gateway's.",
                  declaration: 'pub gateway: ::bead::TransportServerAddress,',
                },
              ]
            : []),
        ]
      )
    );

    if (plan.sockets.length > 0) {
      lines.push(
        ...structOf(
          {
            name: 'WiringServerAddresses',
            summary: 'The address each server transport listens at, by its key.',
            derives: DEBUG,
          },
          plan.sockets.map((transport) => {
            return {
              summary: `Where \`${transport.key}\` listens.`,
              declaration: `pub ${fieldOf(transport.key)}: ::bead::TransportServerAddress,`,
            };
          })
        )
      );
    }
  }

  if (serving) {
    lines.push(
      ...structOf(
        {
          name: 'WiringServers',
          summary: 'Each service offered on the server, by its name.',
          derives: DEBUG,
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

  if (plan.brokers.length > 0) {
    lines.push(
      ...structOf(
        {
          name: 'WiringParticipants',
          summary: "Each broker kind's participants, a side each: their reports.",
          derives: DEBUG,
        },
        plan.brokers.map((kind) => {
          return {
            summary: `${BROKERS[kind].name}'s.`,
            declaration: `pub ${kind}: Wiring${BROKERS[kind].type}Participants,`,
          };
        })
      ),
      ...plan.brokers.flatMap((kind) => {
        return structOf(
          {
            name: `Wiring${BROKERS[kind].type}Participants`,
            summary: `${BROKERS[kind].name}'s participants, one a side it holds.`,
            derives: DEBUG,
          },
          [
            ...(brokerServerOf(kind)
              ? [
                  {
                    summary: "The server's.",
                    declaration: 'pub server: ::bead::BrokerParticipant,',
                  },
                ]
              : []),
            ...(brokerClientOf(kind)
              ? [
                  {
                    summary: "The client's.",
                    declaration: 'pub client: ::bead::BrokerParticipant,',
                  },
                ]
              : []),
          ]
        );
      })
    );
  }

  if (calling) {
    lines.push(
      ...structOf(
        { name: 'WiringClients', summary: 'Each client, by its transport.', derives: DEBUG },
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
            derives: DEBUG,
          },
          [
            ...(isBrokerKind(transport.kind)
              ? [
                  {
                    summary:
                      "Its transport, over its kind's client participant, which connects it.",
                    declaration: 'pub transport: ::bead::BrokerTransportClient,',
                  },
                  { summary: 'The client.', declaration: 'pub client: ::bead::Client,' },
                ]
              : [
                  {
                    summary: 'The client.',
                    declaration: `pub client: ${socketOf(transport).client},`,
                  },
                ]),
            ...wired
              .filter(({ called }) => {
                return called;
              })
              .map(({ name, clientField, path }) => {
                return {
                  summary: `The client side of \`${name}\`, over it.`,
                  declaration: `pub ${clientField}: ${path('Client')},`,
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
    "/// What a start fails by: a server transport's start, the gateway's, or a client's connect.",
    '#[derive(Debug)]',
    '#[non_exhaustive]',
    'pub enum WiringStartError {',
    `${INDENT}/// A server transport, the in-memory one or the gateway did not start.`,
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

  // * the wiring: each constructor called as it is, in order
  const at = (line: string): string => {
    return line === '' ? '' : `${INDENT}${INDENT}${line}`;
  };
  const made: string[] = ['let transports = &options.transports;'];

  for (const transport of plan.sockets) {
    const key = fieldOf(transport.key);

    made.push(
      `let mut ${key}_options = transports.server.${key}.transport.clone();`,
      '',
      `${key}_options.procedures = Some(super::${SERVED_MODULE}::SERVED_PROCEDURES.${key}.to_vec());`,
      '',
      `let ${key}_transport = ${socketOf(transport).server}::new(&${key}_options)?;`
    );
  }

  // a kind's participant on a side, made over its adapter
  const participantOf = (kind: BrokerKind, side: 'server' | 'client'): string => {
    const links = `transports.brokers.${kind}.${side}`;

    return `let ${kind}_${side}_participant = ::bead::BrokerParticipant::new(${ARC}::new(${BROKERS[kind].adapter}::new(&${links}.adapter)?), &${links}.participant)?;`;
  };

  for (const { kind, keys } of plan.brokerServers) {
    made.push(
      '',
      ...(kind === plan.brokerServers[0]?.kind
        ? [
            '// * one participant and one transport a broker kind, each of its keys one of its names',
          ]
        : []),
      participantOf(kind, 'server'),
      `let mut ${kind}_broker_options = ::bead::BrokerTransportServerOptions::new([${keys
        .map((key) => {
          return `transports.server.${fieldOf(key)}.name.clone()`;
        })
        .join(', ')}]);`,
      '',
      `${kind}_broker_options.procedures_by_name = Some(::std::collections::BTreeMap::from([`,
      ...keys.map((key) => {
        return `${INDENT}(transports.server.${fieldOf(key)}.name.clone(), super::${SERVED_MODULE}::SERVED_PROCEDURES.${fieldOf(key)}.to_vec()),`;
      }),
      ']));',
      '',
      "// ! what a shaping function gives, the wiring's own fields assigned again over it",
      `let mut ${kind}_broker_shaped = transports.brokers.${kind}.server.transport.as_ref().map_or_else(|| ${kind}_broker_options.clone(), |shape| shape(&${kind}_broker_options));`,
      '',
      `${kind}_broker_shaped.names = ${kind}_broker_options.names;`,
      `${kind}_broker_shaped.procedures = None;`,
      `${kind}_broker_shaped.procedures_by_name = ${kind}_broker_options.procedures_by_name;`,
      '',
      `let ${kind}_broker_transport = ${kind}_server_participant.server(&${kind}_broker_shaped)?;`
    );
  }

  if (plan.gateway) {
    made.push(
      'let memory = ::bead::MemoryTransportServer::new(&::bead::MemoryTransportServerOptions::default())?;'
    );
  }

  if (serving) {
    const joined = [
      ...plan.sockets.map((transport) => {
        return `${fieldOf(transport.key)}_transport`;
      }),
      ...plan.brokerServers.map(({ kind }) => {
        return `${kind}_broker_transport`;
      }),
      ...(plan.gateway ? ['memory'] : []),
    ];

    made.push(
      `let joined: ::std::vec::Vec<${ARC}<dyn ::bead::ServerTransport>> = ::std::vec![${joined
        .map((part) => {
          return `${ARC}::new(${part}.clone())`;
        })
        .join(', ')}];`,
      'let server_defaults = ::bead::ServerOptions::default();',
      `let server = ::bead::Server::new(${ARC}::new(::bead::JoinedServerTransport::new(joined)?), options.server.as_ref().unwrap_or(&server_defaults))?;`
    );

    for (const { field, local, path, served, resolved } of wired) {
      if (!served) {
        continue;
      }

      made.push(`let ${local} = ${path('Server')}::new(&options.services.${field}.server)?;`);

      if (resolved.length > 0) {
        made.push(
          `let ${local}_resolvers = (options.services.${field}.resolvers)(&${local});`,
          '',
          '// * one line a procedure: the compiler holds the record whole',
          ...resolved.map((procedure) => {
            return `let ${local}_${toSnakeCase(procedure)} = ${local}_resolvers.${snakeIdentifierOf(procedure)};`;
          }),
          '',
          ...resolved.map((procedure) => {
            const resolver = `${local}_${toSnakeCase(procedure)}`;

            return `${local}.on_${toSnakeCase(procedure)}(move |request, response| ${resolver}(request, response))?;`;
          })
        );
      }

      made.push(`${local}.offer(&server)?;`);
    }
  }

  if (plan.gateway) {
    made.push(
      '',
      `let routes = super::${HTTP_MODULE}::HttpRoutes::get()?;`,
      'let mut gateway_options = ::bead::HttpGatewayOptions::new(memory.clone(), routes.all.clone());',
      '',
      `gateway_options.document = Some(super::${HTTP_MODULE}::OPENAPI_DOCUMENT.as_bytes().to_vec().into());`,
      `gateway_options.problem_types = super::${HTTP_MODULE}::HTTP_PROBLEM_TYPES.map(str::to_owned);`,
      '',
      "// ! what a shaping function gives, the wiring's own fields assigned again over it",
      'let mut gateway_shaped = transports.gateway.gateway.as_ref().map_or_else(|| gateway_options.clone(), |shape| shape(&gateway_options));',
      '',
      'gateway_shaped.transport = gateway_options.transport;',
      'gateway_shaped.routes = gateway_options.routes;',
      'gateway_shaped.document = gateway_options.document;',
      'gateway_shaped.problem_types = gateway_options.problem_types;',
      '',
      'let gateway = ::bead::HttpGateway::new(&gateway_shaped)?;'
    );
  }

  if (plan.brokerClients.length > 0) {
    made.push(
      '',
      ...plan.brokerClients.map(({ kind }) => {
        return participantOf(kind, 'client');
      })
    );
  }

  for (const transport of clients) {
    const key = fieldOf(transport.key);

    made.push(
      '',
      ...(isBrokerKind(transport.kind)
        ? [
            `let ${key}_transport_client = ${transport.kind}_client_participant.client(&transports.client.${key}.transport)?;`,
            `let ${key}_client = ::bead::Client::new(${ARC}::new(${key}_transport_client.clone()), &transports.client.${key}.client)?;`,
          ]
        : [
            `let ${key}_client = ${socketOf(transport).client}::new(&transports.client.${key}.client)?;`,
          ])
    );

    for (const { field, local, path, called, commands } of wired) {
      if (!called) {
        continue;
      }

      const held = `${key}_${local}`;
      const client = isBrokerKind(transport.kind) ? `&${key}_client` : `${key}_client.client()`;

      made.push(
        `let ${held} = ${path('Client')}::new(${client}, &options.services.${field}.client)?;`
      );

      if (commands.length > 0) {
        made.push(
          `let ${held}_commands = (options.services.${field}.commands)(&${held});`,
          ...commands.map((procedure) => {
            return `let ${held}_${toSnakeCase(procedure)} = ${held}_commands.${snakeIdentifierOf(procedure)};`;
          }),
          '',
          ...commands.map((procedure) => {
            const resolver = `${held}_${toSnakeCase(procedure)}`;

            return `${held}.on_${toSnakeCase(procedure)}(move |request, response| ${resolver}(request, response))?;`;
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
            .map(({ field, local }) => {
              return `${INDENT}${field}: ${local},`;
            }),
          '},',
        ]
      : []),
    ...(plan.gateway ? ['gateway,'] : []),
    ...(plan.brokers.length > 0
      ? [
          'participants: WiringParticipants {',
          ...plan.brokers.map((kind) => {
            const sides = [
              ...(brokerServerOf(kind) ? [`server: ${kind}_server_participant`] : []),
              ...(brokerClientOf(kind) ? [`client: ${kind}_client_participant`] : []),
            ];

            return `${INDENT}${kind}: Wiring${BROKERS[kind].type}Participants { ${sides.join(', ')} },`;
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
              ...(isBrokerKind(transport.kind)
                ? [`${INDENT}${INDENT}transport: ${key}_transport_client,`]
                : []),
              `${INDENT}${INDENT}client: ${key}_client,`,
              ...wired
                .filter(({ called }) => {
                  return called;
                })
                .map(({ local, clientField }) => {
                  return `${INDENT}${INDENT}${clientField}: ${key}_${local},`;
                }),
              `${INDENT}},`,
            ];
          }),
          '},',
        ]
      : []),
    ...plan.sockets.map((transport) => {
      return `${fieldOf(transport.key)}_transport,`;
    }),
    ...plan.brokerServers.map(({ kind }) => {
      return `${kind}_broker_transport,`;
    }),
    ...(plan.gateway ? ['memory,'] : []),
    'options: transports.clone(),',
  ];

  // * the start, in its order: each transport that listens in key order, each broker kind's one
  // transport, the in-memory one and the gateway over it, then each client in key order
  const starting = [
    ...plan.sockets.map((transport) => {
      const key = fieldOf(transport.key);

      return [
        `let ${key} = self`,
        `${INDENT}.${key}_transport`,
        `${INDENT}.start(&options.server.${key}.start)`,
        `${INDENT}.await`,
        `${INDENT}.map_err(WiringStartError::Start)?;`,
      ];
    }),
    ...plan.brokerServers.map(({ kind }) => {
      return [`self.${kind}_broker_transport.start().await.map_err(WiringStartError::Start)?;`];
    }),
    ...(plan.gateway
      ? [
          ['self.memory.start().await.map_err(WiringStartError::Start)?;'],
          [
            'let gateway_at = self',
            `${INDENT}.gateway`,
            `${INDENT}.start(&options.gateway.start)`,
            `${INDENT}.await`,
            `${INDENT}.map_err(WiringStartError::Start)?;`,
          ],
        ]
      : []),
    ...clients.map((transport) => {
      const key = fieldOf(transport.key);

      return [
        'self.clients',
        `${INDENT}.${key}`,
        `${INDENT}.${isBrokerKind(transport.kind) ? 'transport' : 'client'}`,
        `${INDENT}.connect(&options.client.${key}.connect)`,
        `${INDENT}.await`,
        `${INDENT}.map_err(WiringStartError::Connect)?;`,
      ];
    }),
  ];
  const given = [
    ...(plan.sockets.length > 0
      ? [
          `server: WiringServerAddresses { ${plan.sockets
            .map((transport) => {
              return fieldOf(transport.key);
            })
            .join(', ')} }`,
        ]
      : []),
    ...(plan.gateway ? ['gateway: gateway_at'] : []),
  ];

  // * the stop, in its order: each client in reverse key order, each client participant in reverse
  // kind order, the gateway, the server, then each server participant in reverse kind order. A
  // client's dispose disposes its transport after its router (contract 10); the stop gives the
  // first error of each client's, the gateway's and the server's, in that order
  const disposed = [...clients].reverse().map((transport) => {
    const key = fieldOf(transport.key);

    return { name: `${key}_disposed`, call: `self.clients.${key}.client.dispose().await` };
  });
  const participants = [...plan.brokerClients].reverse().map(({ kind }) => {
    return `self.participants.${kind}.client.dispose().await;`;
  });
  const served = serving
    ? [
        ...(plan.gateway ? [{ name: 'gateway', call: 'self.gateway.dispose().await' }] : []),
        { name: 'server', call: 'self.server.dispose().await' },
      ]
    : [];
  const finals = [...[...plan.brokerServers].reverse()].map(({ kind }) => {
    return `self.participants.${kind}.server.dispose().await;`;
  });
  const parts = [...disposed, ...served];
  // ! a part that can fail, alone and asked last, is the stop's value itself: bound by a `let` and
  // given by its name, it trips clippy's let_and_return
  const alone =
    parts.length === 1 && finals.length === 0 && (served.length === 1 || participants.length === 0)
      ? parts[0]
      : undefined;
  const statementOf = (part: (typeof parts)[number]): string => {
    return part === alone ? part.call : `let ${part.name} = ${part.call};`;
  };
  const first =
    parts.length === 0
      ? 'Ok(())'
      : parts
          .map(({ name }, index) => {
            return index === 0 ? name : `.and(${name})`;
          })
          .join('');
  const failures = [
    ...(disposed.length > 0 ? ["a client's dispose"] : []),
    ...(plan.gateway ? ["the gateway's stop"] : []),
    ...(serving ? [plan.gateway ? "the server's" : "the server's stop"] : []),
  ];
  const failing =
    failures.length < 2
      ? failures.join('')
      : `${failures.slice(0, -1).join(', ')} or ${failures.at(-1)}`;
  const stop = [
    [...disposed.map(statementOf), ...participants],
    served.map(statementOf),
    finals,
    alone === undefined ? [first] : [],
  ]
    .filter((block) => {
      return block.length > 0;
    })
    .flatMap((block, index) => {
      return [...(index === 0 ? [] : ['']), ...block];
    });

  lines.push(
    '',
    `/// The wiring of ${names}: its server and each service offered on it, its gateway, and each`,
    '/// client with its services.',
    '///',
    '/// `start` starts each server transport, the gateway, then connects each client; `stop` the',
    '/// reverse.',
    DEBUG,
    'pub struct Wiring {',
    ...(serving ? [`${INDENT}server: ::bead::Server,`, `${INDENT}services: WiringServers,`] : []),
    ...(plan.gateway ? [`${INDENT}gateway: ::bead::HttpGateway,`] : []),
    ...(plan.brokers.length > 0 ? [`${INDENT}participants: WiringParticipants,`] : []),
    ...(calling ? [`${INDENT}clients: WiringClients,`] : []),
    ...plan.sockets.map((transport) => {
      return `${INDENT}${fieldOf(transport.key)}_transport: ${socketOf(transport).server},`;
    }),
    ...plan.brokerServers.map(({ kind }) => {
      return `${INDENT}${kind}_broker_transport: ::bead::BrokerTransportServer,`;
    }),
    ...(plan.gateway ? [`${INDENT}memory: ::bead::MemoryTransportServer,`] : []),
    `${INDENT}options: WiringTransports,`,
    '}',
    '',
    'impl Wiring {',
    `${INDENT}/// Makes each transport by its kind's constructor, one a broker kind, the server and each`,
    `${INDENT}/// service offered with its resolvers, the gateway, and each client with its services.`,
    `${INDENT}///`,
    `${INDENT}/// # Errors`,
    `${INDENT}///`,
    `${INDENT}/// A [\`ProgrammerError\`](${ERROR}) where the runtime refuses a transport's, an adapter's, a`,
    `${INDENT}/// participant's, the server's, a service's, the gateway's or a client's options, or a`,
    `${INDENT}/// registration.`,
    `${INDENT}pub fn new(options: &WiringOptions) -> Result<Self, ${ERROR}> {`,
    ...made.map(at),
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
    ...(plan.gateway
      ? [
          '',
          `${INDENT}/// The gateway, over the in-memory transport.`,
          `${INDENT}#[must_use]`,
          `${INDENT}pub const fn gateway(&self) -> &::bead::HttpGateway {`,
          `${INDENT}${INDENT}&self.gateway`,
          `${INDENT}}`,
        ]
      : []),
    ...(plan.brokers.length > 0
      ? [
          '',
          `${INDENT}/// Each broker kind's participants.`,
          `${INDENT}#[must_use]`,
          `${INDENT}pub const fn participants(&self) -> &WiringParticipants {`,
          `${INDENT}${INDENT}&self.participants`,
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
    listening
      ? `${INDENT}/// Starts each server transport in key order, each broker kind's, the in-memory one and the`
      : `${INDENT}/// Starts each server transport, then connects each client in key order.`,
    ...(listening
      ? [
          `${INDENT}/// gateway over it, then connects each client in key order; gives each address.`,
        ]
      : []),
    `${INDENT}///`,
    `${INDENT}/// # Errors`,
    `${INDENT}///`,
    `${INDENT}/// A [\`WiringStartError\`]: a server transport's start or the gateway's, or a client's connect.`,
    listening
      ? `${INDENT}pub async fn start(&self) -> Result<WiringAddresses, WiringStartError> {`
      : `${INDENT}pub async fn start(&self) -> Result<(), WiringStartError> {`,
    `${INDENT}${INDENT}let options = &self.options;`,
    '',
    ...starting.flatMap((statement, index) => {
      return [...(index === 0 ? [] : ['']), ...statement.map(at)];
    }),
    '',
    listening
      ? `${INDENT}${INDENT}Ok(WiringAddresses { ${given.join(', ')} })`
      : `${INDENT}${INDENT}Ok(())`,
    `${INDENT}}`,
    '',
    `${INDENT}/// Disposes each client, each client participant, the gateway, the server, which stops its`,
    `${INDENT}/// transports, then each server participant: every part asked, whatever an earlier one did.`,
    `${INDENT}///`,
    `${INDENT}/// # Errors`,
    `${INDENT}///`,
    parts.length === 0
      ? `${INDENT}/// None: every part is asked, and none fails.`
      : `${INDENT}/// A [\`RouterError\`](${ROUTER_ERROR}) where ${failing} fails${parts.length === 1 ? ',' : ': the first,'} once every part was asked.`,
    `${INDENT}pub async fn stop(&self) -> Result<(), ${ROUTER_ERROR}> {`,
    `${INDENT}${INDENT}// ! every part is asked, whatever an earlier one did: a part that fails leaves none running`,
    ...stop.map(at),
    `${INDENT}}`,
    '}',
    '',
    '// the contract with the runtime this file needs: an older runtime lacks the constant, and fails here',
    'const _: bool = ::bead::GENERATED_CODE_SUPPORTS_VERSION_10;',
    ''
  );

  return lines;
};
