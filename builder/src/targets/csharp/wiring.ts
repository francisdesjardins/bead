// ── Wiring ────────────────────────────────────────────────────────────────────

// What the C# target prints for an output with `wiring` (decision 0058): one `BeadWiring.cs`,
// beside `BeadServed.cs`, in the first service's namespace, `BeadWiring<TData>`. It makes each
// server transport that listens, WebSocket or HTTP, by its kind's constructor, the caller's options
// given with the procedures `ServedProcedures` gives its key; each broker kind's links, one
// participant a side, and one server transport a kind, each of its keys one of its names; joins
// them, with the in-memory transport a gateway takes (spec 15.14); makes the server, asks each
// service what it offers by its function of that server, makes its server class of the options
// given, registers each resolver of the record made over what the class sends, one line a procedure,
// and offers it; makes the gateway over the in-memory transport; then makes one client a client
// key, each service's client class over it, its command resolvers registered from its record.
// `Start` starts each part in that order; `Stop` disposes each part, whatever an earlier one did,
// then throws the first exception, and `DisposeAsync` is the stop. A shaping function a broker
// kind's transport or the gateway takes is applied first, the wiring's own members set again over
// what it gives. Every decision is an option. Its `Report`, where main gives one, hears each part
// that reports; without it, nothing listens. Its services and transports are sealed classes of
// `required` members, so a transport or a resolver added to the contract stops `Program.cs`
// compiling until it is given (CS9035).

// dependencies

import type { IServiceEntry } from '../../model/blueprint.ts';
import { type BrokerKind, isBrokerKind, type SocketKind } from '../../model/selection.ts';
import type { IServiceModel } from '../../model/service.ts';
import type { IWiringModel } from '../../model/wiring.ts';
import { INDENT } from '../lines.ts';
import {
  csharpClientMemberOf,
  csharpHidingOf,
  csharpIdentifierOf,
  C_SHARP_WIRING_PREFIX,
  localsOf,
  lowerFirst,
  upperFirst,
} from '../names.ts';
import { DEPRECATION_ID } from '../target.ts';
import { clientPartOf, participantPartOf, reportDocOf } from '../wiring-reports.ts';

// types

/** What the wiring is printed with. */
export interface ICSharpWiringOptions {
  /** What it makes. */
  readonly model: IWiringModel;
  /** The namespace it is written in, the first service's. */
  readonly namespace: string;
  /** The namespace of each service's classes. */
  readonly namespaceOf: (service: IServiceEntry) => string;
}

// a service as the wiring holds it: its name, and what each side of it holds
interface IWired extends IServiceModel {
  readonly name: string;
  readonly qualified: (suffix: string) => string;
}

// a member of a sealed class: its summary, and its declaration
interface IMember {
  readonly summary: string;
  readonly declaration: string;
}

// what a kind of transport that listens, or of a client over a socket, is made by
interface ISocketKind {
  readonly name: string;
  readonly server: string;
  readonly client: string;
  readonly clientOptions: string;
  readonly connect: string;
}

// constants

/** The file an output with `wiring` writes it in, beside the first service's file. */
export const WIRING_FILE = 'BeadWiring.cs';

const WEB_SOCKETS = 'global::Bead.Transport.WebSockets';
const HTTP = 'global::Bead.Transport.Http';
const GATEWAY = 'global::Bead.Transcoding.Http';
const TASK = 'global::System.Threading.Tasks.Task';
const VALUE_TASK = 'global::System.Threading.Tasks.ValueTask';
const DISPATCH = 'global::System.Runtime.ExceptionServices.ExceptionDispatchInfo';
const SHAPE = (options: string): string => {
  return `global::System.Func<${options}, ${options}>`;
};
// what a session keeps, as a type parameter: its name, and its doc comment
const DATA = 'TData';
const DATA_DOC = (name: string): string => {
  return `/// <typeparam name="${name}">What a session of its server keeps.</typeparam>`;
};

// ! the server member's doc comment, every side's same text (decision 0058): what its limits reach,
// and what they leave to each part's own options
const SERVER_OPTIONS =
  "The server's options: its credentials, its limits, its registry and its timeouts among them. Its limits bound its router alone. Each socket transport's message, body, outbox and unsent bounds, the exchanges an HTTP connection may hold waiting, and the gateway's limits, body bound and unsent bound are that part's own options, which main sets beside them.";
// what it adds where a server key is HTTP: the router's chunk bounds what HTTP carries whole
const SERVER_OPTIONS_OVER_HTTP =
  "HTTP carries no transfer, so over HTTP the router takes a request and sends an answer whole up to its chunk alone, 1 MiB by default. To carry more over HTTP, main raises the chunk to the envelope's bound and the window to twice the chunk, as the HTTP facade does, and sets every client of the wiring's other transports alike (spec 12.2).";
// what C# adds, its options holding a clock it cannot leave out
const SERVER_OPTIONS_CLOCK = "A clock given must be its transports'.";

const SOCKETS: Readonly<Record<SocketKind, ISocketKind>> = Object.freeze({
  websocket: {
    name: 'WebSocket',
    server: `${WEB_SOCKETS}.WebSocketTransportServer`,
    client: `${WEB_SOCKETS}.WebSocketClient`,
    clientOptions: `${WEB_SOCKETS}.WebSocketClientOptions`,
    connect: `${WEB_SOCKETS}.WebSocketTransportClientConnectOptions`,
  },
  http: {
    name: 'Http',
    server: `${HTTP}.HttpTransportServer`,
    client: `${HTTP}.BeadHttpClient`,
    clientOptions: `${HTTP}.BeadHttpClientOptions`,
    connect: `${HTTP}.HttpTransportClientConnectOptions`,
  },
});

// each broker kind: its records' name and its adapter
const BROKERS: Readonly<Record<BrokerKind, { readonly type: string; readonly adapter: string }>> =
  Object.freeze({
    mqtt: { type: 'Mqtt', adapter: 'global::Bead.Transport.Mqtt.MqttBrokerAdapter' },
    amqp: {
      type: 'Amqp',
      adapter: 'global::Bead.Transport.Amqp.AmqpBrokerAdapter',
    },
  });

// helpers

// a type of the wiring's, by its name after the prefix
const typeOf = (name: string): string => {
  return `${C_SHARP_WIRING_PREFIX}${name}`;
};

// the services the wiring holds, each with what its sides hold
const wiredOf = (options: ICSharpWiringOptions): readonly IWired[] => {
  return options.model.services.map((each) => {
    const { service } = each;
    const namespace = options.namespaceOf(service);

    return {
      ...each,
      name: service.serviceName,
      qualified: (suffix) => {
        return `global::${namespace === '' ? '' : `${namespace}.`}${service.serviceName}${suffix}`;
      },
    };
  });
};

// a sealed class of `members`, each a property, after its summary
const classOf = (
  head: { readonly type: string; readonly summary: string; readonly data?: string | undefined },
  members: readonly IMember[]
): string[] => {
  return [
    '',
    `/// <summary>${head.summary}</summary>`,
    ...(head.data === undefined ? [] : [DATA_DOC(head.data)]),
    `public sealed class ${head.type}${head.data === undefined ? '' : `<${head.data}>`}`,
    '{',
    ...members.flatMap((member, at) => {
      return [
        ...(at === 0 ? [] : ['']),
        `${INDENT}/// <summary>${member.summary}</summary>`,
        `${INDENT}${member.declaration}`,
      ];
    }),
    '}',
  ];
};

// a required property whose name a key or a service gives, which may be one of `object`'s
const requiredOf = (type: string, name: string): string => {
  return `public ${csharpHidingOf(name)}required ${type} ${name} { get; init; }`;
};

// definition

/** Prints `BeadWiring.cs` as lines of C#, after its header: its records, the wiring and the contract. */
export const printCSharpWiring = (options: ICSharpWiringOptions): string[] => {
  const { model } = options;
  const {
    serving,
    calling,
    listening,
    serverTransports: servers,
    clientTransports: clients,
  } = model;
  const wired = wiredOf(options);
  const data = serving ? `<${DATA}>` : '';
  // the parameter of the class whose members are the services: no member takes its name (CS0102)
  const dataOfServices = wired.some(({ name }) => {
    return name === DATA;
  })
    ? `${DATA}_`
    : DATA;
  const named = wired
    .map(({ name }) => {
      return `<c>${name}</c>`;
    })
    .join(', ');
  // a server of no procedure offers no service
  const names = named === '' ? 'no service' : named;
  const lines: string[] = [
    '#nullable enable',
    // ! as each service's file: a deprecated procedure's resolver is read off its record here
    `#pragma warning disable CS0612, CS0618, ${DEPRECATION_ID} // a deprecated member, protobuf's or Bead's, is named by its own file`,
    ...(options.namespace === '' ? [] : ['', `namespace ${options.namespace};`]),
  ];

  // * the options: required services and transports, and the server's own options where it serves
  lines.push(
    ...classOf(
      {
        type: typeOf('Options'),
        summary: `What the wiring of ${names} is given: what each service offers, and each transport's options (decision 0058).`,
        data: serving ? DATA : undefined,
      },
      [
        ...(serving
          ? [
              {
                summary: [
                  SERVER_OPTIONS,
                  ...(model.serverSocketKinds.includes('http') ? [SERVER_OPTIONS_OVER_HTTP] : []),
                  SERVER_OPTIONS_CLOCK,
                ].join(' '),
                declaration: 'public global::Bead.ServerOptions? Server { get; init; }',
              },
            ]
          : []),
        {
          summary: [...reportDocOf(model), 'Several threads may call it at once.']
            .join(' ')
            .replaceAll(/`([^`]+)`/gu, '<c>$1</c>'),
          declaration:
            'public global::System.Action<global::Bead.PartReport>? Report { get; init; }',
        },
        {
          summary: 'Each service, by its name.',
          declaration: `public required ${typeOf('Services')}${data} Services { get; init; }`,
        },
        {
          summary:
            "Each transport, by the key <c>beadc.yaml</c> gives it; each broker kind's links, and the gateway.",
          declaration: `public required ${typeOf('Transports')} Transports { get; init; }`,
        },
      ]
    ),
    ...classOf(
      {
        type: typeOf('Services'),
        summary: 'Each service the wiring holds.',
        data: serving ? dataOfServices : undefined,
      },
      wired.map(({ name }) => {
        return {
          summary: `The service <c>${name}</c>.`,
          declaration: requiredOf(
            `${typeOf(`${name}Service`)}${serving ? `<${dataOfServices}>` : ''}`,
            name
          ),
        };
      })
    )
  );

  for (const { name, qualified, server, client } of wired) {
    lines.push(
      ...classOf(
        {
          type: typeOf(`${name}Service`),
          summary: `What the wiring takes of <c>${name}</c>, by its sides.`,
          data: serving ? DATA : undefined,
        },
        [
          ...(server !== undefined
            ? [
                {
                  summary:
                    'What it offers, asked once the server is made: its dependencies are made there, of its sessions where a resolver signs a caller in.',
                  declaration: `public required global::System.Func<global::Bead.IBeadServer<TData>, ${typeOf(`${name}Offer`)}> Server { get; init; }`,
                },
              ]
            : []),
          ...(client !== undefined
            ? [
                ...(client.commands.length === 0
                  ? []
                  : [
                      {
                        summary: "Its commands' resolvers, made over each client class.",
                        declaration: `public required global::System.Func<${qualified('Client')}, ${qualified('CommandResolvers')}> Commands { get; init; }`,
                      },
                    ]),
                {
                  summary: "Its client class's options: the windows of its notifications.",
                  declaration: `public global::Bead.ServiceClientOptions<${qualified('Procedures')}>? Client { get; init; }`,
                },
              ]
            : []),
        ]
      )
    );

    // * no type parameter: neither of its members reads the session's data
    if (server !== undefined) {
      lines.push(
        ...classOf(
          {
            type: typeOf(`${name}Offer`),
            summary: `What <c>${name}</c> offers on the server${server.answered.length === 0 ? ': its options.' : ': its options and its resolvers.'}`,
          },
          [
            {
              summary: "Its server class's options, its hooks among them.",
              declaration: `public required global::Bead.ServiceServerOptions<${qualified('Procedures')}> Options { get; init; }`,
            },
            ...(server.answered.length === 0
              ? []
              : [
                  {
                    summary: 'Its resolvers, made over what it sends.',
                    declaration: `public required global::System.Func<${qualified('Outbound')}, ${qualified('Resolvers')}> Resolvers { get; init; }`,
                  },
                ]),
          ]
        )
      );
    }
  }

  lines.push(
    ...classOf(
      {
        type: typeOf('Transports'),
        summary: "Each transport the wiring makes, each broker kind's links, and the gateway.",
      },
      [
        ...(serving
          ? [
              {
                summary: "The server's transports.",
                declaration: `public required ${typeOf('ServerTransports')} Server { get; init; }`,
              },
            ]
          : []),
        ...(calling
          ? [
              {
                summary: "The client's transports, a client each.",
                declaration: `public required ${typeOf('ClientTransports')} Client { get; init; }`,
              },
            ]
          : []),
        ...(model.brokers.length > 0
          ? [
              {
                summary: "Each broker kind's links, one a side: what its keys share.",
                declaration: `public required ${typeOf('Brokers')} Brokers { get; init; }`,
              },
            ]
          : []),
        ...(model.gateway
          ? [
              {
                summary:
                  'The gateway, on the in-memory transport the server takes beside the others (spec 15.14).',
                declaration: `public required ${typeOf('Gateway')} Gateway { get; init; }`,
              },
            ]
          : []),
      ]
    )
  );

  if (serving) {
    lines.push(
      ...classOf(
        { type: typeOf('ServerTransports'), summary: "The server's transports, by their keys." },
        servers.map((transport) => {
          return isBrokerKind(transport.kind)
            ? {
                summary: `The ${transport.kind} name <c>${transport.key}</c>.`,
                declaration: requiredOf(typeOf('BrokerName'), upperFirst(transport.key)),
              }
            : {
                summary: `The ${transport.kind} transport <c>${transport.key}</c>.`,
                declaration: requiredOf(
                  typeOf(`${SOCKETS[transport.kind].name}Server`),
                  upperFirst(transport.key)
                ),
              };
        })
      )
    );

    for (const kind of model.serverSocketKinds) {
      const socket = SOCKETS[kind];

      lines.push(
        ...classOf(
          {
            type: typeOf(`${socket.name}Server`),
            summary: `${kind === 'http' ? 'An HTTP' : 'A WebSocket'} server transport: its options, and where it listens.`,
          },
          [
            {
              summary: 'Its options, but its procedures, which <c>beadc.yaml</c> gives.',
              declaration: `public required ${socket.server}Options Transport { get; init; }`,
            },
            {
              summary: 'Where it listens.',
              declaration:
                'public required global::Bead.TransportServerStartOptions Start { get; init; }',
            },
          ]
        )
      );
    }

    if (model.brokerServers.length > 0) {
      lines.push(
        ...classOf(
          {
            type: typeOf('BrokerName'),
            summary: 'A key of a broker kind on the server: the name its broker serves it as.',
          },
          [
            {
              summary: 'The name, a token (spec 15.16).',
              declaration: 'public required string Name { get; init; }',
            },
          ]
        )
      );
    }
  }

  if (calling) {
    lines.push(
      ...classOf(
        { type: typeOf('ClientTransports'), summary: "The client's transports, by their keys." },
        clients.map((transport) => {
          return {
            summary: `The ${transport.kind} client <c>${transport.key}</c>.`,
            declaration: requiredOf(
              typeOf(
                isBrokerKind(transport.kind)
                  ? 'BrokerClient'
                  : `${SOCKETS[transport.kind].name}Client`
              ),
              upperFirst(transport.key)
            ),
          };
        })
      )
    );

    for (const kind of model.clientSocketKinds) {
      const socket = SOCKETS[kind];

      lines.push(
        ...classOf(
          {
            type: typeOf(`${socket.name}Client`),
            summary: `${kind === 'http' ? 'An HTTP' : 'A WebSocket'} client: its options, and where it connects.`,
          },
          [
            {
              summary: 'Its options: its transport, its limits and its credential.',
              declaration: `public ${socket.clientOptions}? Client { get; init; }`,
            },
            {
              summary: 'Where it connects.',
              declaration: `public required ${socket.connect} Connect { get; init; }`,
            },
          ]
        )
      );
    }

    if (model.brokerClients.length > 0) {
      lines.push(
        ...classOf(
          {
            type: typeOf('BrokerClient'),
            summary:
              "A client over a broker kind's link: its client's options, its transport's, and the name it connects to.",
          },
          [
            {
              summary: "Its client's options: its credential and its limits.",
              declaration: 'public global::Bead.ClientOptions? Client { get; init; }',
            },
            {
              summary: "Its transport's options.",
              declaration:
                'public global::Bead.BrokerTransportClientOptions? Transport { get; init; }',
            },
            {
              summary: 'Where it connects: <c>Server</c>, the name it calls.',
              declaration:
                'public required global::Bead.BrokerTransportClientConnectOptions Connect { get; init; }',
            },
          ]
        )
      );
    }
  }

  if (model.brokers.length > 0) {
    lines.push(
      ...classOf(
        { type: typeOf('Brokers'), summary: "Each broker kind's links." },
        model.brokers.map(({ kind, name }) => {
          return {
            summary: `${name}'s links.`,
            declaration: `public required ${typeOf(BROKERS[kind].type)} ${BROKERS[kind].type} { get; init; }`,
          };
        })
      )
    );

    for (const { kind, name, server, client } of model.brokers) {
      const { type, adapter } = BROKERS[kind];

      lines.push(
        ...classOf(
          { type: typeOf(type), summary: `${name}'s links, one a side, each one participant.` },
          [
            ...(server
              ? [
                  {
                    summary: `The server's link: one transport, each ${kind} key one of its names.`,
                    declaration: `public required ${typeOf(`${type}Server`)} Server { get; init; }`,
                  },
                ]
              : []),
            ...(client
              ? [
                  {
                    summary: `The client's link: a client over it for each ${kind} key.`,
                    declaration: `public required ${typeOf(`${type}Client`)} Client { get; init; }`,
                  },
                ]
              : []),
          ]
        )
      );

      const link = [
        {
          summary: "Its adapter's options: the broker's URL, the user, its password, TLS.",
          declaration: `public required ${adapter}Options Adapter { get; init; }`,
        },
        {
          summary: "Its participant's options.",
          declaration: 'public global::Bead.BrokerParticipantOptions? Participant { get; init; }',
        },
      ];

      if (server) {
        lines.push(
          ...classOf(
            { type: typeOf(`${type}Server`), summary: `The server's link to an ${name} broker.` },
            [
              ...link,
              {
                summary:
                  "Its transport's options, shaped from the ones the wiring makes of its keys, which then sets its names and their procedures again over what it gives.",
                declaration: `public ${SHAPE('global::Bead.BrokerTransportServerOptions')}? Transport { get; init; }`,
              },
            ]
          )
        );
      }

      if (client) {
        lines.push(
          ...classOf(
            { type: typeOf(`${type}Client`), summary: `The client's link to an ${name} broker.` },
            link
          )
        );
      }
    }
  }

  if (model.gateway) {
    lines.push(
      ...classOf(
        { type: typeOf('Gateway'), summary: 'The gateway: its options, and where it listens.' },
        [
          {
            summary:
              'Its options, shaped from the ones the wiring makes, which then sets its transport, its routes, its document and its problem types again over what it gives.',
            declaration: `public ${SHAPE(`${GATEWAY}.HttpGatewayOptions`)}? Gateway { get; init; }`,
          },
          {
            summary: 'Where it listens.',
            declaration: `public required ${GATEWAY}.HttpGatewayStartOptions Start { get; init; }`,
          },
        ]
      )
    );
  }

  // * what it gives: the addresses, nested as its options are, and the records of what it made
  if (listening) {
    lines.push(
      ...classOf(
        {
          type: typeOf('Addresses'),
          summary: model.gateway
            ? 'The address each listener listens at: each server transport by its key, and the gateway.'
            : 'The address each listener listens at: each server transport by its key.',
        },
        [
          ...(model.sockets.length > 0
            ? [
                {
                  summary: "The server's transports', by their keys.",
                  declaration: `public required ${typeOf('ServerAddresses')} Server { get; init; }`,
                },
              ]
            : []),
          ...(model.gateway
            ? [
                {
                  summary: "The gateway's.",
                  declaration:
                    'public required global::Bead.TransportServerAddress Gateway { get; init; }',
                },
              ]
            : []),
        ]
      )
    );

    if (model.sockets.length > 0) {
      lines.push(
        ...classOf(
          {
            type: typeOf('ServerAddresses'),
            summary: 'The address each server transport listens at, by its key.',
          },
          model.sockets.map((transport) => {
            return {
              summary: `Where <c>${transport.key}</c> listens.`,
              declaration: requiredOf(
                'global::Bead.TransportServerAddress',
                upperFirst(transport.key)
              ),
            };
          })
        )
      );
    }
  }

  if (serving) {
    lines.push(
      ...classOf(
        {
          type: typeOf('Servers'),
          summary: 'Each service offered on the server, by its name.',
        },
        wired
          .filter(({ server }) => {
            return server !== undefined;
          })
          .map(({ name, qualified }) => {
            return {
              summary: `The server side of <c>${name}</c>.`,
              declaration: requiredOf(qualified('Server'), name),
            };
          })
      )
    );
  }

  if (model.brokers.length > 0) {
    lines.push(
      ...classOf(
        {
          type: typeOf('Participants'),
          summary: "Each broker kind's participants, a side each: their reports, their gauges.",
        },
        model.brokers.map(({ kind, name }) => {
          return {
            summary: `${name}'s.`,
            declaration: `public required ${typeOf(`${BROKERS[kind].type}Participants`)} ${BROKERS[kind].type} { get; init; }`,
          };
        })
      ),
      ...model.brokers.flatMap(({ kind, name, server, client }) => {
        return classOf(
          {
            type: typeOf(`${BROKERS[kind].type}Participants`),
            summary: `${name}'s participants, one a side it holds.`,
          },
          [
            ...(server
              ? [
                  {
                    summary: "The server's.",
                    declaration:
                      'public required global::Bead.BrokerParticipant Server { get; init; }',
                  },
                ]
              : []),
            ...(client
              ? [
                  {
                    summary: "The client's.",
                    declaration:
                      'public required global::Bead.BrokerParticipant Client { get; init; }',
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
      ...classOf(
        { type: typeOf('Clients'), summary: 'Each client, by its transport.' },
        clients.map((transport) => {
          return {
            summary: `The client <c>${transport.key}</c>, and each service over it.`,
            declaration: requiredOf(
              typeOf(`${upperFirst(transport.key)}Services`),
              upperFirst(transport.key)
            ),
          };
        })
      ),
      ...clients.flatMap((transport) => {
        return classOf(
          {
            type: typeOf(`${upperFirst(transport.key)}Services`),
            summary: `The client <c>${transport.key}</c>, and each service over it.`,
          },
          [
            ...(isBrokerKind(transport.kind)
              ? [
                  {
                    summary: 'The client.',
                    declaration:
                      'public required global::Bead.Client<global::Bead.BrokerTransportClient> Client { get; init; }',
                  },
                ]
              : [
                  {
                    summary: 'The client.',
                    declaration: `public required ${SOCKETS[transport.kind].client} Client { get; init; }`,
                  },
                ]),
            ...wired
              .filter(({ client }) => {
                return client !== undefined;
              })
              .map(({ name, qualified }) => {
                return {
                  summary: `The client side of <c>${name}</c>, over it.`,
                  declaration: requiredOf(qualified('Client'), csharpClientMemberOf(name)),
                };
              }),
          ]
        );
      })
    );
  }

  // * the wiring: each constructor called as it is, in order
  const wiringType = `${C_SHARP_WIRING_PREFIX}${data}`;
  const at = (line: string): string => {
    return line === '' ? '' : `${INDENT}${INDENT}${line}`;
  };
  const localOf = localsOf({ separator: '', taken: [] });
  const serviceLocalOf = (name: string, part = ''): string => {
    return csharpIdentifierOf(localOf('server', [lowerFirst(name), 'Service', part]));
  };
  const constructor: string[] = [
    'global::System.ArgumentNullException.ThrowIfNull(options);',
    '',
    '_options = options;',
  ];

  for (const transport of model.sockets) {
    const key = upperFirst(transport.key);

    constructor.push(
      `_${transport.key}Transport = new ${SOCKETS[transport.kind].server}(options.Transports.Server.${key}.Transport with { Procedures = ServedProcedures.${key} });`
    );
  }

  // a kind's participant on a side, made over its adapter
  const participantOf = (kind: BrokerKind, side: 'Server' | 'Client'): string => {
    const links = `options.Transports.Brokers.${BROKERS[kind].type}.${side}`;

    return `var ${kind}${side}Participant = new global::Bead.BrokerParticipant(new ${BROKERS[kind].adapter}(${links}.Adapter), ${links}.Participant);`;
  };

  for (const { kind, keys } of model.brokerServers) {
    const type = BROKERS[kind].type;

    constructor.push(
      '',
      ...(kind === model.brokerServers[0]?.kind
        ? [
            '// * one participant and one transport a broker kind, each of its keys one of its names',
          ]
        : []),
      participantOf(kind, 'Server'),
      `var ${kind}Options = new global::Bead.BrokerTransportServerOptions`,
      '{',
      `${INDENT}Names = [${keys
        .map((key) => {
          return `options.Transports.Server.${upperFirst(key)}.Name`;
        })
        .join(', ')}],`,
      `${INDENT}ProceduresByName = new global::System.Collections.Generic.Dictionary<string, global::System.Collections.Generic.IReadOnlyCollection<global::Bead.ProcedureAddress>>`,
      `${INDENT}{`,
      ...keys.map((key) => {
        return `${INDENT}${INDENT}[options.Transports.Server.${upperFirst(key)}.Name] = [.. ServedProcedures.${upperFirst(key)}],`;
      }),
      `${INDENT}},`,
      '};',
      '',
      "// ! what a shaping function gives, the wiring's own members set again over it",
      `var ${kind}Shaped = options.Transports.Brokers.${type}.Server.Transport is { } ${kind}Shape ? ${kind}Shape(${kind}Options) : ${kind}Options;`,
      '',
      `_${kind}TransportForBroker = ${kind}ServerParticipant.Server(${kind}Shaped with { Names = ${kind}Options.Names, Procedures = null, ProceduresByName = ${kind}Options.ProceduresByName });`
    );
  }

  if (model.gateway) {
    constructor.push('_memory = new global::Bead.MemoryTransportServer();');
  }

  if (serving) {
    const joined = [
      ...model.sockets.map((transport) => {
        return `_${transport.key}Transport`;
      }),
      ...model.brokerServers.map(({ kind }) => {
        return `_${kind}TransportForBroker`;
      }),
      ...(model.gateway ? ['_memory'] : []),
    ];

    constructor.push(
      `Server = new global::Bead.Server<TData>(new global::Bead.JoinedTransportServer([${joined.join(', ')}]), options.Server);`
    );

    for (const { name, qualified, server } of wired) {
      if (server === undefined) {
        continue;
      }

      const local = serviceLocalOf(name);
      const offer = serviceLocalOf(name, 'Offer');

      constructor.push(
        '',
        `var ${offer} = options.Services.${name}.Server(Server);`,
        `var ${local} = new ${qualified('Server')}(${offer}.Options);`
      );

      if (server.answered.length > 0) {
        const resolvers = serviceLocalOf(name, 'Resolvers');

        constructor.push(
          `var ${resolvers} = ${offer}.Resolvers(${local}.Outbound);`,
          '',
          `${local}.On(${resolvers});`
        );
      }

      constructor.push(`${local}.Offer(Server);`);
    }

    constructor.push(
      '',
      `Services = new ${typeOf('Servers')}`,
      '{',
      ...wired
        .filter(({ server }) => {
          return server !== undefined;
        })
        .map(({ name }) => {
          return `${INDENT}${name} = ${serviceLocalOf(name)},`;
        }),
      '};'
    );
  }

  if (model.gateway) {
    constructor.push(
      '',
      `var gatewayOptions = new ${GATEWAY}.HttpGatewayOptions`,
      '{',
      `${INDENT}Transport = _memory,`,
      `${INDENT}Routes = HttpRoutes.All,`,
      `${INDENT}Document = HttpRoutes.OpenApiDocument.ToArray(),`,
      `${INDENT}ProblemTypes = HttpRoutes.ProblemTypes,`,
      '};',
      '',
      "// ! what a shaping function gives, the wiring's own members set again over it",
      'var gatewayShaped = options.Transports.Gateway.Gateway is { } gatewayShape ? gatewayShape(gatewayOptions) : gatewayOptions;',
      '',
      `Gateway = new ${GATEWAY}.HttpGateway(gatewayShaped with { Transport = gatewayOptions.Transport, Routes = gatewayOptions.Routes, Document = gatewayOptions.Document, ProblemTypes = gatewayOptions.ProblemTypes });`
    );
  }

  if (model.brokerClients.length > 0) {
    constructor.push(
      '',
      ...model.brokerClients.map(({ kind }) => {
        return participantOf(kind, 'Client');
      })
    );
  }

  if (model.brokers.length > 0) {
    constructor.push(
      '',
      `Participants = new ${typeOf('Participants')}`,
      '{',
      ...model.brokers.map(({ kind, server, client }) => {
        const sides = [
          ...(server ? [`Server = ${kind}ServerParticipant`] : []),
          ...(client ? [`Client = ${kind}ClientParticipant`] : []),
        ];

        return `${INDENT}${BROKERS[kind].type} = new ${typeOf(`${BROKERS[kind].type}Participants`)} { ${sides.join(', ')} },`;
      }),
      '};'
    );
  }

  for (const transport of clients) {
    const key = upperFirst(transport.key);

    constructor.push(
      '',
      isBrokerKind(transport.kind)
        ? `var ${transport.key}Client = new global::Bead.Client<global::Bead.BrokerTransportClient>(${transport.kind}ClientParticipant.Client(options.Transports.Client.${key}.Transport), options.Transports.Client.${key}.Client);`
        : `var ${transport.key}Client = new ${SOCKETS[transport.kind].client}(options.Transports.Client.${key}.Client);`
    );

    for (const { name, qualified, client } of wired) {
      if (client === undefined) {
        continue;
      }

      const held = localOf('client', [transport.key, name, 'Service']);

      constructor.push(
        `var ${held} = new ${qualified('Client')}(${transport.key}Client, options.Services.${name}.Client);`
      );

      if (client.commands.length > 0) {
        const commands = localOf('client', [transport.key, name, 'ServiceCommands']);

        constructor.push(
          `var ${commands} = options.Services.${name}.Commands(${held});`,
          '',
          `${held}.On(${commands});`
        );
      }
    }
  }

  if (calling) {
    constructor.push(
      '',
      `Clients = new ${typeOf('Clients')}`,
      '{',
      ...clients.flatMap((transport) => {
        return [
          `${INDENT}${upperFirst(transport.key)} = new ${typeOf(`${upperFirst(transport.key)}Services`)}`,
          `${INDENT}{`,
          `${INDENT}${INDENT}Client = ${transport.key}Client,`,
          ...wired
            .filter(({ client }) => {
              return client !== undefined;
            })
            .map(({ name }) => {
              return `${INDENT}${INDENT}${csharpClientMemberOf(name)} = ${localOf('client', [transport.key, name, 'Service'])},`;
            }),
          `${INDENT}},`,
        ];
      }),
      '};'
    );
  }

  // * the reports, each part's listened to once, where main hears them. ! A broker's server
  // participant is no part of its own: its server's transport repeats each of its reports, those of
  // its stop once that transport is disposed among them
  const reporting = [
    ...(model.gateway ? [['Gateway', 'gateway']] : []),
    ...clients.flatMap(({ key }) => {
      return [
        [`${key}Client.Router`, clientPartOf(key)],
        [`${key}Client.Transport`, clientPartOf(key)],
      ];
    }),
    ...model.brokerClients.map(({ kind }) => {
      return [`${kind}ClientParticipant`, participantPartOf(kind)];
    }),
  ];

  constructor.push(
    '',
    'if (options.Report is { } report)',
    '{',
    ...(serving ? [`${INDENT}global::Bead.Reporter.Attach(Server, report);`] : []),
    ...reporting.map(([source, part]) => {
      return `${INDENT}${source}.Error += global::Bead.Reporter.Of("${part}", report);`;
    }),
    '}'
  );

  // * the start, in its order: each transport that listens in key order, each broker kind's one
  // transport, the in-memory one and the gateway over it, then each client in key order
  const start: string[] = [
    ...model.sockets.map((transport) => {
      const key = upperFirst(transport.key);

      return `var addressOf${key} = await _${transport.key}Transport.Start(_options.Transports.Server.${key}.Start);`;
    }),
    ...model.brokerServers.map(({ kind }) => {
      return `await _${kind}TransportForBroker.Start();`;
    }),
    ...(model.gateway
      ? [
          'await _memory.Start();',
          'var gatewayAddress = await Gateway.Start(_options.Transports.Gateway.Start);',
        ]
      : []),
    ...clients.map((transport) => {
      const key = upperFirst(transport.key);

      return isBrokerKind(transport.kind)
        ? `await global::Bead.ClientExtensions.Connect(Clients.${key}.Client, _options.Transports.Client.${key}.Connect);`
        : `await Clients.${key}.Client.Connect(_options.Transports.Client.${key}.Connect);`;
    }),
    ...(listening
      ? [
          '',
          `return new ${typeOf('Addresses')}`,
          '{',
          ...(model.sockets.length > 0
            ? [
                `${INDENT}Server = new ${typeOf('ServerAddresses')} { ${model.sockets
                  .map((transport) => {
                    const key = upperFirst(transport.key);

                    return `${key} = addressOf${key}`;
                  })
                  .join(', ')} },`,
              ]
            : []),
          ...(model.gateway ? [`${INDENT}Gateway = gatewayAddress,`] : []),
          '};',
        ]
      : []),
  ];

  // * the stop's parts, in its order: each client in reverse key order, each client participant in
  // reverse kind order, the gateway, the server, then each server participant in reverse kind order
  const stopped = [
    ...[...clients].reverse().map((transport) => {
      return `Clients.${upperFirst(transport.key)}.Client`;
    }),
    ...[...model.brokerClients].reverse().map(({ kind }) => {
      return `Participants.${BROKERS[kind].type}.Client`;
    }),
    ...(model.gateway ? ['Gateway'] : []),
    ...(serving ? ['Server'] : []),
    ...[...model.brokerServers].reverse().map(({ kind }) => {
      return `Participants.${BROKERS[kind].type}.Server`;
    }),
  ];

  lines.push(
    '',
    `/// <summary>The wiring of ${names}: its server and each service offered on it, its gateway, and each client with its services; <see cref="Start"/> starts each server transport, the gateway, then connects each client, <see cref="Stop"/> the reverse.</summary>`,
    ...(serving ? [DATA_DOC(DATA)] : []),
    `public sealed class ${wiringType} : global::System.IAsyncDisposable`,
    '{',
    `${INDENT}private readonly ${typeOf('Options')}${data} _options;`,
    ...model.sockets.map((transport) => {
      return `${INDENT}private readonly ${SOCKETS[transport.kind].server} _${transport.key}Transport;`;
    }),
    ...model.brokerServers.map(({ kind }) => {
      return `${INDENT}private readonly global::Bead.BrokerTransportServer _${kind}TransportForBroker;`;
    }),
    ...(model.gateway
      ? [`${INDENT}private readonly global::Bead.MemoryTransportServer _memory;`]
      : []),
    '',
    `${INDENT}/// <summary>Makes each transport by its kind's constructor, one a broker kind, the server and each service offered with its resolvers, the gateway, and each client with its services.</summary>`,
    `${INDENT}public ${C_SHARP_WIRING_PREFIX}(${typeOf('Options')}${data} options)`,
    `${INDENT}{`,
    ...constructor.map(at),
    `${INDENT}}`,
    ...(serving
      ? [
          '',
          `${INDENT}/// <summary>The server, over its transports joined.</summary>`,
          `${INDENT}public global::Bead.Server<TData> Server { get; }`,
          '',
          `${INDENT}/// <summary>Each service offered on it, by its name.</summary>`,
          `${INDENT}public ${typeOf('Servers')} Services { get; }`,
        ]
      : []),
    ...(model.gateway
      ? [
          '',
          `${INDENT}/// <summary>The gateway, over the in-memory transport.</summary>`,
          `${INDENT}public ${GATEWAY}.HttpGateway Gateway { get; }`,
        ]
      : []),
    ...(model.brokers.length > 0
      ? [
          '',
          `${INDENT}/// <summary>Each broker kind's participants.</summary>`,
          `${INDENT}public ${typeOf('Participants')} Participants { get; }`,
        ]
      : []),
    ...(calling
      ? [
          '',
          `${INDENT}/// <summary>Each client, by its transport, and each service over it.</summary>`,
          `${INDENT}public ${typeOf('Clients')} Clients { get; }`,
        ]
      : []),
    '',
    listening
      ? `${INDENT}/// <summary>Starts each server transport in key order, each broker kind's, the in-memory one and the gateway over it, then connects each client in key order; gives each address.</summary>`
      : `${INDENT}/// <summary>Starts each server transport, then connects each client in key order.</summary>`,
    listening
      ? `${INDENT}public async ${TASK}<${typeOf('Addresses')}> Start()`
      : `${INDENT}public async ${TASK} Start()`,
    `${INDENT}{`,
    ...start.map(at),
    `${INDENT}}`,
    '',
    `${INDENT}/// <summary>Disposes each client in reverse key order, each client participant, the gateway, the server, which stops its transports, then each server participant: every part asked, whatever an earlier one did; then throws the first exception any part threw.</summary>`,
    `${INDENT}public async ${TASK} Stop()`,
    `${INDENT}{`,
    `${INDENT}${INDENT}// ! every part is asked, whatever an earlier one did: a part that throws leaves none running`,
    `${INDENT}${INDENT}global::System.IAsyncDisposable[] parts =`,
    `${INDENT}${INDENT}[`,
    ...stopped.map((part) => {
      return `${INDENT}${INDENT}${INDENT}${part},`;
    }),
    `${INDENT}${INDENT}];`,
    `${INDENT}${INDENT}${DISPATCH}? first = null;`,
    '',
    `${INDENT}${INDENT}foreach (var part in parts)`,
    `${INDENT}${INDENT}{`,
    `${INDENT}${INDENT}${INDENT}try`,
    `${INDENT}${INDENT}${INDENT}{`,
    `${INDENT}${INDENT}${INDENT}${INDENT}await part.DisposeAsync();`,
    `${INDENT}${INDENT}${INDENT}}`,
    `${INDENT}${INDENT}${INDENT}catch (global::System.Exception exception)`,
    `${INDENT}${INDENT}${INDENT}{`,
    `${INDENT}${INDENT}${INDENT}${INDENT}first ??= ${DISPATCH}.Capture(exception);`,
    `${INDENT}${INDENT}${INDENT}}`,
    `${INDENT}${INDENT}}`,
    '',
    `${INDENT}${INDENT}first?.Throw();`,
    `${INDENT}}`,
    '',
    `${INDENT}/// <summary>The stop: <see cref="Stop"/>.</summary>`,
    `${INDENT}public async ${VALUE_TASK} DisposeAsync()`,
    `${INDENT}{`,
    `${INDENT}${INDENT}await Stop();`,
    `${INDENT}}`,
    '}',
    '',
    '// the contract with the runtime this file needs: an older runtime lacks the constant, and fails here',
    'file static class GeneratedCodeContract',
    '{',
    '    private const bool Supported = global::Bead.GeneratedCode.SupportsVersion14;',
    '}',
    ''
  );

  return lines;
};
