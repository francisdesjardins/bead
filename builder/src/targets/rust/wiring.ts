// ── Wiring ────────────────────────────────────────────────────────────────────

// What the Rust target prints for an output with `wiring` (decision 0058): one `bead_wiring.rs`, at
// the output's root, under its module `bead_wiring`, `Wiring`. It makes each server transport that
// listens, WebSocket or HTTP, by its kind's constructor, the caller's options given with the
// procedures `SERVED_PROCEDURES` gives its key; each broker kind's links, one participant a side,
// and one server transport a kind, each of its keys one of its names; joins them, with the
// in-memory transport a gateway takes (spec 15.14); makes the server, with the options `server`
// gives or the defaults, asks each service what it offers by its function of that server, makes its
// server of the options given, registers each resolver of the record made over what it sends, one
// line a procedure, and offers it; makes the gateway over the in-memory transport; then makes one
// client a client key, each service's client over it, its command resolvers
// registered from its record. `start` starts each part in that order; `stop` disposes each part,
// whatever an earlier one did, then gives the first error of each client's dispose, the gateway's
// stop and the server's, in that order. A shaping function a broker kind's transport or the
// gateway takes is applied first, the wiring's own fields assigned again over what it gives. Every
// decision is an option. Its `report`, where main gives one, hears each part that reports; without
// it, nothing listens. Its services and transports are records whose every field is public and
// required, built by a struct literal, so a transport or a resolver added to the contract stops
// `main` compiling until it is given (E0063). `WiringOptions` alone is `#[non_exhaustive]` and made
// by `new`. Its `server` is optional, and `main` sets it by assignment over what `new` gives.
// AMQP 1.0 is no Rust binding's (docs/support.md, Rust's AMQP 1.0 binding): generate refuses an
// `amqp` key first (WIRING_UNGENERATED).

// dependencies

import type { IServiceEntry } from '../../model/blueprint.ts';
import { type BrokerKind, isBrokerKind, type SocketKind } from '../../model/selection.ts';
import type { IServiceModel } from '../../model/service.ts';
import type { IWiringModel } from '../../model/wiring.ts';
import { INDENT } from '../lines.ts';
import { localsOf, upperFirst } from '../names.ts';
import { clientPartOf, participantPartOf, reportDocOf } from '../wiring-reports.ts';
import { HTTP_MODULE } from './http.ts';
import { serviceFieldOf, snakeIdentifierOf, toSnakeCase } from './names.ts';
import { SERVED_MODULE } from './served.ts';
import { ERROR } from './templates.ts';

// types

/** What the wiring is printed with. */
export interface IRustWiringOptions {
  /** What it makes. */
  readonly model: IWiringModel;
  /** The path of a service's module from the wiring's, ending in `::`. */
  readonly moduleOf: (service: IServiceEntry) => string;
}

// a service as the wiring holds it: its name, its field, and what each side of it holds
interface IWired extends IServiceModel {
  readonly name: string;
  readonly field: string;
  readonly part: string;
  readonly clientField: string;
  readonly path: (suffix: string) => string;
}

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

const SOCKETS: Readonly<Record<SocketKind, ISocketKind>> = Object.freeze({
  websocket: {
    name: 'WebSocket',
    server: '::bead::WebSocketTransportServer',
    client: '::bead::WebSocketClient',
  },
  http: { name: 'Http', server: '::bead::HttpTransportServer', client: '::bead::HttpClient' },
});

// each broker kind: its records' name and its adapter
const BROKERS: Readonly<Record<BrokerKind, { readonly type: string; readonly adapter: string }>> =
  Object.freeze({
    mqtt: { type: 'Mqtt', adapter: '::bead::MqttBrokerAdapter' },
    amqp: { type: 'Amqp', adapter: '::bead::AmqpBrokerAdapter' },
  });

// helpers

// the services the wiring holds, each with what its sides hold
const wiredOf = (options: IRustWiringOptions): readonly IWired[] => {
  return options.model.services.map((each) => {
    const { service } = each;
    const module = options.moduleOf(service);

    return {
      ...each,
      name: service.serviceName,
      field: snakeIdentifierOf(service.serviceName),
      part: toSnakeCase(service.serviceName),
      clientField: serviceFieldOf(service.serviceName),
      path: (suffix) => {
        return `${module}${service.serviceName}${suffix}`;
      },
    };
  });
};

// a struct of `fields`, after its summary and its derives
const structOf = (
  head: {
    readonly name: string;
    readonly summary: string;
    readonly derives: string | undefined;
  },
  fields: readonly IField[]
): string[] => {
  return [
    '',
    `/// ${head.summary}`,
    ...(head.derives === undefined ? [] : [head.derives]),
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
  const { model } = options;
  const {
    serving,
    calling,
    listening,
    serverTransports: servers,
    clientTransports: clients,
  } = model;
  const wired = wiredOf(options);
  const shaping = model.brokerServers.length > 0 || model.gateway;
  const named = wired
    .map(({ name }) => {
      return `\`${name}\``;
    })
    .join(', ');
  // a server of no procedure offers no service
  const names = named === '' ? 'no service' : named;
  const lines: string[] = [];

  // * the options: required services and transports, and the server's optional native options
  lines.push(
    `/// What the wiring of ${names} is given: what each service offers, and each transport's`,
    '/// options (decision 0058).',
    '#[derive(Clone)]',
    '#[non_exhaustive]',
    'pub struct WiringOptions {',
    ...(serving
      ? [
          `${INDENT}/// The server's options: its credentials, its limits, its registry and its timeouts among them.`,
          `${INDENT}/// Its limits bound its router alone. Each socket transport's message, body, outbox and unsent bounds,`,
          `${INDENT}/// the exchanges an HTTP connection may hold waiting, and the gateway's limits, body bound and unsent`,
          `${INDENT}/// bound are that part's own options, which main sets beside them.`,
          ...(model.serverSocketKinds.includes('http')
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
    ...reportDocOf(model).map((line) => {
      return `${INDENT}/// ${line}`;
    }),
    `${INDENT}pub report: ::core::option::Option<::bead::ReportListener>,`,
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
      ? [`${INDENT}${INDENT}Self { server: None, report: None, services, transports }`]
      : [`${INDENT}${INDENT}Self { report: None, services, transports }`]),
    `${INDENT}}`,
    '}',
    ...debugOf('WiringOptions', [...(serving ? ['server'] : []), 'services', 'transports']),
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

  for (const { name, path, server, client } of wired) {
    const fields: IField[] = [
      ...(server !== undefined
        ? [
            {
              summary:
                'What it offers, asked once the server is made: its dependencies are made there, of its sessions where a resolver signs a caller in.',
              declaration: `pub server: ${ARC}<dyn Fn(&::bead::Server) -> Wiring${name}Offer + Send + Sync>,`,
            },
          ]
        : []),
      ...(client !== undefined
        ? [
            ...(client.commands.length === 0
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
          summary: `What the wiring takes of \`${name}\`, by its sides.`,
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

    if (server !== undefined) {
      const offer = `Wiring${name}Offer`;
      const answers = server.answered.length > 0;

      lines.push(
        ...structOf(
          {
            name: offer,
            summary: `What \`${name}\` offers on the server: its options${answers ? ' and its resolvers' : ''}.`,
            derives: answers ? undefined : '#[derive(Debug)]',
          },
          [
            {
              summary: "Its server's options, its hooks among them.",
              declaration: `pub options: ${path('ServerOptions')},`,
            },
            ...(answers
              ? [
                  {
                    summary: 'Its resolvers, made over what it sends.',
                    declaration: `pub resolvers: ::std::boxed::Box<dyn FnOnce(&${path('Outbound')}) -> ${path('Resolvers')}>,`,
                  },
                ]
              : []),
          ]
        ),
        ...(answers ? debugOf(offer, ['options']) : [])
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
        ...(model.brokers.length > 0
          ? [
              {
                summary: "Each broker kind's links, one a side: what its keys share.",
                declaration: 'pub brokers: WiringBrokers,',
              },
            ]
          : []),
        ...(model.gateway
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
                declaration: `pub ${fieldOf(transport.key)}: Wiring${SOCKETS[transport.kind].name}Server,`,
              };
        })
      )
    );

    for (const kind of model.serverSocketKinds) {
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

    if (model.brokerServers.length > 0) {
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
            declaration: `pub ${fieldOf(transport.key)}: ${isBrokerKind(transport.kind) ? 'WiringBrokerClient' : `Wiring${SOCKETS[transport.kind].name}Client`},`,
          };
        })
      )
    );

    for (const kind of model.clientSocketKinds) {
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

    if (model.brokerClients.length > 0) {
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

  if (model.brokers.length > 0) {
    lines.push(
      ...structOf(
        { name: 'WiringBrokers', summary: "Each broker kind's links.", derives: DEBUG },
        model.brokers.map(({ kind, name }) => {
          return {
            summary: `${name}'s links.`,
            declaration: `pub ${kind}: Wiring${BROKERS[kind].type},`,
          };
        })
      )
    );

    for (const { kind, name, server, client } of model.brokers) {
      const { type, adapter } = BROKERS[kind];

      lines.push(
        ...structOf(
          {
            name: `Wiring${type}`,
            summary: `${name}'s links, one a side, each one participant.`,
            derives: DEBUG,
          },
          [
            ...(server
              ? [
                  {
                    summary: `The server's link: one transport, each ${kind} key one of its names.`,
                    declaration: `pub server: Wiring${type}Server,`,
                  },
                ]
              : []),
            ...(client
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

      if (server) {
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

      if (client) {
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

  if (model.gateway) {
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
          summary: model.gateway
            ? 'The address each listener listens at: each server transport by its key, and the gateway.'
            : 'The address each listener listens at: each server transport by its key.',
          derives: DEBUG,
        },
        [
          ...(model.sockets.length > 0
            ? [
                {
                  summary: "The server's transports', by their keys.",
                  declaration: 'pub server: WiringServerAddresses,',
                },
              ]
            : []),
          ...(model.gateway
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

    if (model.sockets.length > 0) {
      lines.push(
        ...structOf(
          {
            name: 'WiringServerAddresses',
            summary: 'The address each server transport listens at, by its key.',
            derives: DEBUG,
          },
          model.sockets.map((transport) => {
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
          .filter(({ server }) => {
            return server !== undefined;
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

  if (model.brokers.length > 0) {
    lines.push(
      ...structOf(
        {
          name: 'WiringParticipants',
          summary: "Each broker kind's participants, a side each: their reports, their gauges.",
          derives: DEBUG,
        },
        model.brokers.map(({ kind, name }) => {
          return {
            summary: `${name}'s.`,
            declaration: `pub ${kind}: Wiring${BROKERS[kind].type}Participants,`,
          };
        })
      ),
      ...model.brokers.flatMap(({ kind, name, server, client }) => {
        return structOf(
          {
            name: `Wiring${BROKERS[kind].type}Participants`,
            summary: `${name}'s participants, one a side it holds.`,
            derives: DEBUG,
          },
          [
            ...(server
              ? [
                  {
                    summary: "The server's.",
                    declaration: 'pub server: ::bead::BrokerParticipant,',
                  },
                ]
              : []),
            ...(client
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
                    summary: 'The client.',
                    declaration: 'pub client: ::bead::Client<::bead::BrokerTransportClient>,',
                  },
                ]
              : [
                  {
                    summary: 'The client.',
                    declaration: `pub client: ${SOCKETS[transport.kind].client},`,
                  },
                ]),
            ...wired
              .filter(({ client }) => {
                return client !== undefined;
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
  const localOf = localsOf({ separator: '_', taken: [] });
  const serviceLocalOf = (part: string): string => {
    return localOf('server', [part, 'service']);
  };
  const clientOf = (key: string): string => {
    return localOf('client', [toSnakeCase(key), 'client']);
  };
  // Escape a field on its own, and name a longer identifier from the unescaped key.
  const made: string[] = ['let transports = &options.transports;'];

  for (const transport of model.sockets) {
    const key = fieldOf(transport.key);
    const part = toSnakeCase(transport.key);

    made.push(
      `let mut ${part}_options = transports.server.${key}.transport.clone();`,
      '',
      `${part}_options.procedures = Some(super::${SERVED_MODULE}::SERVED_PROCEDURES.${key}.to_vec());`,
      '',
      `let ${part}_transport = ${SOCKETS[transport.kind].server}::new(&${part}_options)?;`
    );
  }

  // a kind's participant on a side, made over its adapter
  const participantOf = (kind: BrokerKind, side: 'server' | 'client'): string => {
    const links = `transports.brokers.${kind}.${side}`;

    return `let ${kind}_${side}_participant = ::bead::BrokerParticipant::new(${ARC}::new(${BROKERS[kind].adapter}::new(&${links}.adapter)?), &${links}.participant)?;`;
  };

  for (const { kind, keys } of model.brokerServers) {
    made.push(
      '',
      ...(kind === model.brokerServers[0]?.kind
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
      `let ${kind}_transport_for_broker = ${kind}_server_participant.server(&${kind}_broker_shaped)?;`
    );
  }

  if (model.gateway) {
    made.push(
      'let memory = ::bead::MemoryTransportServer::new(&::bead::MemoryTransportServerOptions::default())?;'
    );
  }

  if (serving) {
    const joined = [
      ...model.sockets.map((transport) => {
        return `${toSnakeCase(transport.key)}_transport`;
      }),
      ...model.brokerServers.map(({ kind }) => {
        return `${kind}_transport_for_broker`;
      }),
      ...(model.gateway ? ['memory'] : []),
    ];

    made.push(
      `let joined: ::std::vec::Vec<${ARC}<dyn ::bead::ServerTransport>> = ::std::vec![${joined
        .map((part) => {
          return `${ARC}::new(${part}.clone())`;
        })
        .join(', ')}];`,
      'let server_defaults = ::bead::ServerOptions::default();',
      `let server = ::bead::Server::new(${ARC}::new(::bead::JoinedTransportServer::new(joined)?), options.server.as_ref().unwrap_or(&server_defaults))?;`
    );

    for (const { field, part, path, server } of wired) {
      if (server === undefined) {
        continue;
      }

      const local = serviceLocalOf(part);
      const offer = localOf('server', [part, 'service', 'offer']);

      made.push(
        `let ${offer} = (options.services.${field}.server)(&server);`,
        `let ${local} = ${path('Server')}::new(&${offer}.options)?;`
      );

      if (server.answered.length > 0) {
        const resolvers = localOf('server', [part, 'service', 'resolvers']);

        made.push(
          `let ${resolvers} = (${offer}.resolvers)(&${local}.outbound());`,
          '',
          `${local}.on(${resolvers})?;`
        );
      }

      made.push(`${local}.offer(&server)?;`);
    }
  }

  if (model.gateway) {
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

  if (model.brokerClients.length > 0) {
    made.push(
      '',
      ...model.brokerClients.map(({ kind }) => {
        return participantOf(kind, 'client');
      })
    );
  }

  for (const transport of clients) {
    const key = fieldOf(transport.key);
    const local = clientOf(transport.key);

    if (isBrokerKind(transport.kind)) {
      const over = localOf('client', [toSnakeCase(transport.key), 'transport', 'client']);

      made.push(
        '',
        `let ${over} = ${transport.kind}_client_participant.client(&transports.client.${key}.transport)?;`,
        `let ${local} = ::bead::Client::new(${ARC}::new(${over}), &transports.client.${key}.client)?;`
      );
    } else {
      made.push(
        '',
        `let ${local} = ${SOCKETS[transport.kind].client}::new(&transports.client.${key}.client)?;`
      );
    }

    for (const { field, part, path, client } of wired) {
      if (client === undefined) {
        continue;
      }

      const held = localOf('client', [toSnakeCase(transport.key), part, 'service']);
      const over = isBrokerKind(transport.kind) ? `&${local}` : `${local}.client()`;

      made.push(
        `let ${held} = ${path('Client')}::new(${over}, &options.services.${field}.client)?;`
      );

      if (client.commands.length > 0) {
        const commands = localOf('client', [
          toSnakeCase(transport.key),
          part,
          'service',
          'commands',
        ]);

        made.push(
          `let ${commands} = (options.services.${field}.commands)(&${held});`,
          `${held}.on(${commands})?;`
        );
      }
    }
  }

  // * the reports, each part listened to once, out of `new`: with every transport's kind, its body
  // would pass the 100 lines clippy's too_many_lines allows. ! A broker's server participant is no
  // part of its own: its server's transport repeats each of its reports, those of its stop once that
  // transport is disposed among them
  const heard = (source: string, part: string): string => {
    return `${source}.on_error(of("${part}").listener());`;
  };
  const reporting = [
    ...(model.gateway ? [heard('self.gateway', 'gateway')] : []),
    ...clients.flatMap((transport) => {
      const key = fieldOf(transport.key);
      const part = clientPartOf(transport.key);

      return [
        heard(`self.clients.${key}.client.router()`, part),
        `::bead::RouterClientTransport::listen(self.clients.${key}.client.transport(), ${ARC}::new(of("${part}")));`,
      ];
    }),
    ...model.brokerClients.map(({ kind }) => {
      return heard(`self.participants.${kind}.client`, participantPartOf(kind));
    }),
  ];
  const hearing = [
    ...(reporting.length > 0 ? ['let of = |part| ::bead::reporter_of(part, report);', ''] : []),
    ...(serving ? ['::bead::attach_reporter(&self.server, report);'] : []),
    ...reporting,
  ];

  const built = [
    ...(serving
      ? [
          'server,',
          'services: WiringServers {',
          ...wired
            .filter(({ server }) => {
              return server !== undefined;
            })
            .map(({ field, part }) => {
              return `${INDENT}${field}: ${serviceLocalOf(part)},`;
            }),
          '},',
        ]
      : []),
    ...(model.gateway ? ['gateway,'] : []),
    ...(model.brokers.length > 0
      ? [
          'participants: WiringParticipants {',
          ...model.brokers.map(({ kind, server, client }) => {
            const sides = [
              ...(server ? [`server: ${kind}_server_participant`] : []),
              ...(client ? [`client: ${kind}_client_participant`] : []),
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
              `${INDENT}${INDENT}client: ${clientOf(transport.key)},`,
              ...wired
                .filter(({ client }) => {
                  return client !== undefined;
                })
                .map(({ part, clientField }) => {
                  return `${INDENT}${INDENT}${clientField}: ${localOf('client', [toSnakeCase(transport.key), part, 'service'])},`;
                }),
              `${INDENT}},`,
            ];
          }),
          '},',
        ]
      : []),
    ...model.sockets.map((transport) => {
      return `${toSnakeCase(transport.key)}_transport,`;
    }),
    ...model.brokerServers.map(({ kind }) => {
      return `${kind}_transport_for_broker,`;
    }),
    ...(model.gateway ? ['memory,'] : []),
    'options: transports.clone(),',
  ];

  // * the start, in its order: each transport that listens in key order, each broker kind's one
  // transport, the in-memory one and the gateway over it, then each client in key order
  const starting = [
    ...model.sockets.map((transport) => {
      const key = fieldOf(transport.key);
      const part = toSnakeCase(transport.key);

      return [
        `let address_of_${part} = self`,
        `${INDENT}.${part}_transport`,
        `${INDENT}.start(&options.server.${key}.start)`,
        `${INDENT}.await`,
        `${INDENT}.map_err(WiringStartError::Start)?;`,
      ];
    }),
    ...model.brokerServers.map(({ kind }) => {
      return [`self.${kind}_transport_for_broker.start().await.map_err(WiringStartError::Start)?;`];
    }),
    ...(model.gateway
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
        `${INDENT}.client`,
        `${INDENT}.connect(&options.client.${key}.connect)`,
        `${INDENT}.await`,
        `${INDENT}.map_err(WiringStartError::Connect)?;`,
      ];
    }),
  ];
  const given = [
    ...(model.sockets.length > 0
      ? [
          `server: WiringServerAddresses { ${model.sockets
            .map((transport) => {
              return `${fieldOf(transport.key)}: address_of_${toSnakeCase(transport.key)}`;
            })
            .join(', ')} }`,
        ]
      : []),
    ...(model.gateway ? ['gateway: gateway_at'] : []),
  ];

  // * the stop, in its order: each client in reverse key order, each client participant in reverse
  // kind order, the gateway, the server, then each server participant in reverse kind order. A
  // client's dispose disposes its transport after its router; the stop gives the
  // first error of each client's, the gateway's and the server's, in that order
  const disposed = [...clients].reverse().map((transport) => {
    const key = fieldOf(transport.key);

    return {
      name: `${toSnakeCase(transport.key)}_disposed`,
      call: `self.clients.${key}.client.dispose().await`,
    };
  });
  const participants = [...model.brokerClients].reverse().map(({ kind }) => {
    return `self.participants.${kind}.client.dispose().await;`;
  });
  const served = serving
    ? [
        ...(model.gateway ? [{ name: 'gateway', call: 'self.gateway.dispose().await' }] : []),
        { name: 'server', call: 'self.server.dispose().await' },
      ]
    : [];
  const finals = [...[...model.brokerServers].reverse()].map(({ kind }) => {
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
    ...(model.gateway ? ["the gateway's stop"] : []),
    ...(serving ? [model.gateway ? "the server's" : "the server's stop"] : []),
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
    ...(model.gateway ? [`${INDENT}gateway: ::bead::HttpGateway,`] : []),
    ...(model.brokers.length > 0 ? [`${INDENT}participants: WiringParticipants,`] : []),
    ...(calling ? [`${INDENT}clients: WiringClients,`] : []),
    ...model.sockets.map((transport) => {
      return `${INDENT}${toSnakeCase(transport.key)}_transport: ${SOCKETS[transport.kind].server},`;
    }),
    ...model.brokerServers.map(({ kind }) => {
      return `${INDENT}${kind}_transport_for_broker: ::bead::BrokerTransportServer,`;
    }),
    ...(model.gateway ? [`${INDENT}memory: ::bead::MemoryTransportServer,`] : []),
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
    `${INDENT}${INDENT}let wiring = Self {`,
    ...built.map((line) => {
      return `${INDENT}${INDENT}${INDENT}${line}`;
    }),
    `${INDENT}${INDENT}};`,
    '',
    `${INDENT}${INDENT}if let Some(report) = &options.report {`,
    `${INDENT}${INDENT}${INDENT}wiring.report_to(report);`,
    `${INDENT}${INDENT}}`,
    '',
    `${INDENT}${INDENT}Ok(wiring)`,
    `${INDENT}}`,
    '',
    `${INDENT}// each report of each part, told to \`report\` once`,
    `${INDENT}fn report_to(&self, report: &::bead::ReportListener) {`,
    ...hearing.map(at),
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
    ...(model.gateway
      ? [
          '',
          `${INDENT}/// The gateway, over the in-memory transport.`,
          `${INDENT}#[must_use]`,
          `${INDENT}pub const fn gateway(&self) -> &::bead::HttpGateway {`,
          `${INDENT}${INDENT}&self.gateway`,
          `${INDENT}}`,
        ]
      : []),
    ...(model.brokers.length > 0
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
    'const _: bool = ::bead::GENERATED_CODE_SUPPORTS_VERSION_14;',
    ''
  );

  return lines;
};
