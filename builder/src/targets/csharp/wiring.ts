// ── Wiring ────────────────────────────────────────────────────────────────────

// What the C# target prints for an output with `wiring` (decision 0058): one `BeadWiring.cs`,
// beside `BeadServed.cs`, in the first service's namespace, `BeadWiring<TData>`. It makes each
// server transport by its kind's factory, the caller's options given with the procedures
// `ServedProcedures` gives its key; joins them (spec 15.14); makes the server and each service's
// server class, registers each resolver of the service's record, one line a procedure, and offers
// it; then makes one client a client transport, each service's client class over it, its command
// resolvers registered from its record. `Start` starts each server transport in their order, then
// connects each client; `Stop` and `DisposeAsync` run in reverse. Every decision is an option. Its
// options are sealed classes of `required` members, so a transport or a resolver added to the
// contract stops `Program.cs` compiling until it is given (CS9035). The wiring is written over
// WebSocket; `config.ts` refuses another kind first (WIRING_KIND_AHEAD).

// dependencies

import type { IServiceEntry } from '../../model/blueprint.ts';
import type { IWiredTransport, IWiringCut } from '../../model/selection.ts';
import { INDENT } from '../lines.ts';
import { C_SHARP_WIRING_PREFIX, upperFirst } from '../names.ts';
import { DEPRECATION_ID } from '../target.ts';

// types

/** What the wiring is printed with. */
export interface ICSharpWiringOptions {
  /** The services the output holds, in the blueprint's order. */
  readonly services: readonly IServiceEntry[];
  /** The procedures each service's server class holds, by its name; none, no server. */
  readonly served: ReadonlyMap<string, ReadonlySet<string>> | undefined;
  /** The procedures each service's client class holds, by its name; none, no client. */
  readonly called: ReadonlyMap<string, ReadonlySet<string>> | undefined;
  /** The transports it makes. */
  readonly wiring: IWiringCut;
  /** The namespace it is written in, the first service's. */
  readonly namespace: string;
  /** The namespace of each service's classes. */
  readonly namespaceOf: (service: IServiceEntry) => string;
}

// a service as the wiring holds it: its name, and what each side of it holds
interface IWired {
  readonly service: IServiceEntry;
  readonly name: string;
  readonly qualified: (suffix: string) => string;
  readonly served: boolean;
  readonly resolved: readonly string[];
  readonly called: boolean;
  readonly commands: readonly string[];
}

// a member of a sealed class: its summary, and its declaration
interface IMember {
  readonly summary: string;
  readonly declaration: string;
}

// constants

/** The file an output with `wiring` writes it in, beside the first service's file. */
export const WIRING_FILE = 'BeadWiring.cs';

const WEB_SOCKETS = 'global::Bead.Transport.WebSockets';
const TASK = 'global::System.Threading.Tasks.Task';
const VALUE_TASK = 'global::System.Threading.Tasks.ValueTask';
const DISPATCH = 'global::System.Runtime.ExceptionServices.ExceptionDispatchInfo';
const DATA = '/// <typeparam name="TData">What a session of its server keeps.</typeparam>';

// helpers

// a type of the wiring's, by its name after the prefix
const typeOf = (name: string): string => {
  return `${C_SHARP_WIRING_PREFIX}${name}`;
};

// the services the output holds, each with what its sides hold
const wiredOf = (options: ICSharpWiringOptions): readonly IWired[] => {
  return options.services.map((service) => {
    const served = options.served?.get(service.serviceName);
    const called = options.called?.get(service.serviceName);
    const namespace = options.namespaceOf(service);
    const of = (names: ReadonlySet<string> | undefined, command: boolean): string[] => {
      return service.procedures
        .filter((procedure) => {
          return (
            names?.has(procedure.procedureName) === true &&
            (procedure.procedureKind === 'command') === command
          );
        })
        .map((procedure) => {
          return upperFirst(procedure.procedureName);
        });
    };

    return {
      service,
      name: service.serviceName,
      qualified: (suffix) => {
        return `global::${namespace === '' ? '' : `${namespace}.`}${service.serviceName}${suffix}`;
      },
      served: served !== undefined && served.size > 0,
      resolved: of(served, false),
      called: called !== undefined && called.size > 0,
      commands: of(called, true),
    };
  });
};

// a sealed class of `members`, each a property, after its summary
const classOf = (
  head: { readonly type: string; readonly summary: string; readonly data?: boolean },
  members: readonly IMember[]
): string[] => {
  return [
    '',
    `/// <summary>${head.summary}</summary>`,
    ...(head.data === true ? [DATA] : []),
    `public sealed class ${head.type}${head.data === true ? '<TData>' : ''}`,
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

// the options of a server transport, and of a client's, by their kind
const serverOptionsOf = (transport: IWiredTransport): string => {
  return typeOf(
    `${transport.kind === 'websocket' ? 'WebSocket' : upperFirst(transport.kind)}Server`
  );
};

const clientOptionsOf = (transport: IWiredTransport): string => {
  return typeOf(
    `${transport.kind === 'websocket' ? 'WebSocket' : upperFirst(transport.kind)}Client`
  );
};

// definition

/** Prints `BeadWiring.cs` as lines of C#, after its header: its records, the wiring and the contract. */
export const printCSharpWiring = (options: ICSharpWiringOptions): string[] => {
  const { wiring } = options;
  const wired = wiredOf(options);
  const servers = wiring.server ?? [];
  const clients = wiring.client ?? [];
  const serving = wiring.server !== undefined;
  const calling = wiring.client !== undefined;
  const data = serving ? '<TData>' : '';
  const names = wired
    .map(({ name }) => {
      return `<c>${name}</c>`;
    })
    .join(', ');
  const lines: string[] = [
    '#nullable enable',
    // ! as each service's file: a deprecated procedure's resolver is read off its record here
    `#pragma warning disable CS0612, CS0618, ${DEPRECATION_ID} // a deprecated member, protobuf's or Bead's, is named by its own file`,
    ...(options.namespace === '' ? [] : ['', `namespace ${options.namespace};`]),
  ];

  // * the options: a record of services and a record of transports, every member required
  lines.push(
    ...classOf(
      {
        type: typeOf('Options'),
        summary: `What the wiring of ${names} is given: each service's options and resolvers, and each transport's options, every member required (decision 0058).`,
        data: serving,
      },
      [
        {
          summary: 'Each service, by its name.',
          declaration: `public required ${typeOf('Services')}${data} Services { get; init; }`,
        },
        {
          summary: 'Each transport, by the key <c>beadc.yaml</c> gives it.',
          declaration: `public required ${typeOf('Transports')} Transports { get; init; }`,
        },
      ]
    ),
    ...classOf(
      { type: typeOf('Services'), summary: 'Each service the wiring holds.', data: serving },
      wired.map(({ name }) => {
        return {
          summary: `The service <c>${name}</c>.`,
          declaration: `public required ${typeOf(`${name}Service`)}${data} ${name} { get; init; }`,
        };
      })
    )
  );

  for (const { name, qualified, served, resolved, called, commands } of wired) {
    lines.push(
      ...classOf(
        {
          type: typeOf(`${name}Service`),
          summary: `What the wiring takes of <c>${name}</c>: its options and its resolvers.`,
          data: serving,
        },
        [
          ...(served && serving
            ? [
                {
                  summary: "Its server class's options, its hooks among them.",
                  declaration: `public required global::Bead.ServiceServerOptions<${qualified('Procedures')}> Server { get; init; }`,
                },
                ...(resolved.length === 0
                  ? []
                  : [
                      {
                        summary: 'Its resolvers, made over its server class.',
                        declaration: `public required global::System.Func<${qualified('Server')}<TData>, ${qualified('Resolvers')}> Resolvers { get; init; }`,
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
  }

  lines.push(
    ...classOf({ type: typeOf('Transports'), summary: 'Each transport the wiring makes.' }, [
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
    ])
  );

  if (serving) {
    lines.push(
      ...classOf(
        { type: typeOf('ServerTransports'), summary: "The server's transports, by their keys." },
        servers.map((transport) => {
          return {
            summary: `The ${transport.kind} transport <c>${transport.key}</c>.`,
            declaration: `public required ${serverOptionsOf(transport)} ${upperFirst(transport.key)} { get; init; }`,
          };
        })
      ),
      ...classOf(
        {
          type: typeOf('WebSocketServer'),
          summary: 'A WebSocket server transport: its options, and where it listens.',
        },
        [
          {
            summary: 'Its options, but its procedures, which <c>beadc.yaml</c> gives.',
            declaration: `public required ${WEB_SOCKETS}.WebSocketTransportServerOptions Transport { get; init; }`,
          },
          {
            summary: 'Where it listens.',
            declaration:
              'public required global::Bead.TransportServerStartOptions Start { get; init; }',
          },
        ]
      ),
      ...classOf(
        {
          type: typeOf('Addresses'),
          summary: 'The address each listener listens at: each server transport by its key.',
        },
        [
          {
            summary: "The server's transports', by their keys.",
            declaration: `public required ${typeOf('ServerAddresses')} Server { get; init; }`,
          },
        ]
      ),
      ...classOf(
        {
          type: typeOf('ServerAddresses'),
          summary: 'The address each server transport listens at, by its key.',
        },
        servers.map((transport) => {
          return {
            summary: `Where <c>${transport.key}</c> listens.`,
            declaration: `public required global::Bead.TransportServerAddress ${upperFirst(transport.key)} { get; init; }`,
          };
        })
      ),
      ...classOf(
        {
          type: typeOf('Servers'),
          summary: 'Each service offered on the server, by its name.',
          data: true,
        },
        wired
          .filter(({ served }) => {
            return served;
          })
          .map(({ name, qualified }) => {
            return {
              summary: `The server side of <c>${name}</c>.`,
              declaration: `public required ${qualified('Server')}<TData> ${name} { get; init; }`,
            };
          })
      )
    );
  }

  if (calling) {
    lines.push(
      ...classOf(
        { type: typeOf('ClientTransports'), summary: "The client's transports, by their keys." },
        clients.map((transport) => {
          return {
            summary: `The ${transport.kind} client <c>${transport.key}</c>.`,
            declaration: `public required ${clientOptionsOf(transport)} ${upperFirst(transport.key)} { get; init; }`,
          };
        })
      ),
      ...classOf(
        {
          type: typeOf('WebSocketClient'),
          summary: 'A WebSocket client: its options, and where it connects.',
        },
        [
          {
            summary: 'Its options: its transport, its limits and its credential.',
            declaration: `public ${WEB_SOCKETS}.WebSocketClientOptions? Client { get; init; }`,
          },
          {
            summary: 'Where it connects.',
            declaration: `public required ${WEB_SOCKETS}.WebSocketTransportClientConnectOptions Connect { get; init; }`,
          },
        ]
      ),
      ...classOf(
        { type: typeOf('Clients'), summary: 'Each client, by its transport.' },
        clients.map((transport) => {
          return {
            summary: `The client <c>${transport.key}</c>, and each service over it.`,
            declaration: `public required ${typeOf(`${upperFirst(transport.key)}Services`)} ${upperFirst(transport.key)} { get; init; }`,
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
            {
              summary: 'The client.',
              declaration: `public required ${WEB_SOCKETS}.WebSocketClient Client { get; init; }`,
            },
            ...wired
              .filter(({ called }) => {
                return called;
              })
              .map(({ name, qualified }) => {
                return {
                  summary: `The client side of <c>${name}</c>, over it.`,
                  declaration: `public required ${qualified('Client')} ${name} { get; init; }`,
                };
              }),
          ]
        );
      })
    );
  }

  // * the wiring: each factory called as it is, in order
  const wiringType = `${C_SHARP_WIRING_PREFIX}${data}`;
  const constructor: string[] = [
    `${INDENT}${INDENT}global::System.ArgumentNullException.ThrowIfNull(options);`,
    '',
    `${INDENT}${INDENT}_options = options;`,
  ];

  for (const transport of servers) {
    const key = upperFirst(transport.key);

    constructor.push(
      `${INDENT}${INDENT}_${transport.key}Transport = new ${WEB_SOCKETS}.WebSocketTransportServer(options.Transports.Server.${key}.Transport with { Procedures = ServedProcedures.${key} });`
    );
  }

  if (serving) {
    constructor.push(
      `${INDENT}${INDENT}Server = new global::Bead.Server<TData>(new global::Bead.JoinedServerTransport([${servers
        .map((transport) => {
          return `_${transport.key}Transport`;
        })
        .join(', ')}]));`
    );

    for (const { name, qualified, served, resolved } of wired) {
      if (!served) {
        continue;
      }

      const local = `${name.slice(0, 1).toLowerCase()}${name.slice(1)}`;

      constructor.push(
        '',
        `${INDENT}${INDENT}var ${local} = new ${qualified('Server')}<TData>(options.Services.${name}.Server);`
      );

      if (resolved.length > 0) {
        constructor.push(
          `${INDENT}${INDENT}var ${local}Resolvers = options.Services.${name}.Resolvers(${local});`,
          '',
          `${INDENT}${INDENT}// * one line a procedure: the compiler holds the record whole`,
          ...resolved.map((procedure) => {
            return `${INDENT}${INDENT}${local}.On(${qualified('Procedures')}.${procedure}, ${local}Resolvers.${procedure});`;
          })
        );
      }

      constructor.push(`${INDENT}${INDENT}${local}.Offer(Server);`);
    }

    constructor.push(
      ...[
        '',
        `Services = new ${typeOf('Servers')}<TData>`,
        '{',
        ...wired
          .filter(({ served }) => {
            return served;
          })
          .map(({ name }) => {
            return `${INDENT}${name} = ${name.slice(0, 1).toLowerCase()}${name.slice(1)},`;
          }),
        '};',
      ].map((line) => {
        return line === '' ? '' : `${INDENT}${INDENT}${line}`;
      })
    );
  }

  for (const transport of clients) {
    const key = upperFirst(transport.key);

    constructor.push(
      '',
      `${INDENT}${INDENT}var ${transport.key}Client = new ${WEB_SOCKETS}.WebSocketClient(options.Transports.Client.${key}.Client);`
    );

    for (const { name, qualified, called, commands } of wired) {
      if (!called) {
        continue;
      }

      const held = `${transport.key}${name}`;

      constructor.push(
        `${INDENT}${INDENT}var ${held} = new ${qualified('Client')}(${transport.key}Client, options.Services.${name}.Client);`
      );

      if (commands.length > 0) {
        constructor.push(
          `${INDENT}${INDENT}var ${held}Commands = options.Services.${name}.Commands(${held});`,
          '',
          ...commands.map((procedure) => {
            return `${INDENT}${INDENT}${held}.On(${qualified('Procedures')}.${procedure}, ${held}Commands.${procedure});`;
          })
        );
      }
    }
  }

  if (calling) {
    constructor.push(
      ...[
        '',
        `Clients = new ${typeOf('Clients')}`,
        '{',
        ...clients.flatMap((transport) => {
          return [
            `${INDENT}${upperFirst(transport.key)} = new ${typeOf(`${upperFirst(transport.key)}Services`)}`,
            `${INDENT}{`,
            `${INDENT}${INDENT}Client = ${transport.key}Client,`,
            ...wired
              .filter(({ called }) => {
                return called;
              })
              .map(({ name }) => {
                return `${INDENT}${INDENT}${name} = ${transport.key}${name},`;
              }),
            `${INDENT}},`,
          ];
        }),
        '};',
      ].map((line) => {
        return line === '' ? '' : `${INDENT}${INDENT}${line}`;
      })
    );
  }

  const start: string[] = [
    ...servers.map((transport) => {
      return `${INDENT}${INDENT}var ${transport.key} = await _${transport.key}Transport.Start(_options.Transports.Server.${upperFirst(transport.key)}.Start);`;
    }),
    ...clients.map((transport) => {
      return `${INDENT}${INDENT}await Clients.${upperFirst(transport.key)}.Client.Connect(_options.Transports.Client.${upperFirst(transport.key)}.Connect);`;
    }),
    ...(serving
      ? [
          '',
          `${INDENT}${INDENT}return new ${typeOf('Addresses')}`,
          `${INDENT}${INDENT}{`,
          `${INDENT}${INDENT}${INDENT}Server = new ${typeOf('ServerAddresses')} { ${servers
            .map((transport) => {
              return `${upperFirst(transport.key)} = ${transport.key}`;
            })
            .join(', ')} },`,
          `${INDENT}${INDENT}};`,
        ]
      : []),
  ];

  // * the stop's parts, in its order: each client in reverse key order, then the server
  const stopped = [
    ...[...clients].reverse().map((transport) => {
      return `Clients.${upperFirst(transport.key)}.Client`;
    }),
    ...(serving ? ['Server'] : []),
  ];

  lines.push(
    '',
    `/// <summary>The wiring of ${names}: its server and each service offered on it, and each client with its services; <see cref="Start"/> starts each server transport then connects each client, <see cref="Stop"/> the reverse.</summary>`,
    ...(serving ? [DATA] : []),
    `public sealed class ${wiringType} : global::System.IAsyncDisposable`,
    '{',
    `${INDENT}private readonly ${typeOf('Options')}${data} _options;`,
    ...servers.map((transport) => {
      return `${INDENT}private readonly ${WEB_SOCKETS}.WebSocketTransportServer _${transport.key}Transport;`;
    }),
    '',
    `${INDENT}/// <summary>Makes each transport by its kind's factory, the server and each service offered with its resolvers, and each client with its services.</summary>`,
    `${INDENT}public ${C_SHARP_WIRING_PREFIX}(${typeOf('Options')}${data} options)`,
    `${INDENT}{`,
    ...constructor,
    `${INDENT}}`,
    ...(serving
      ? [
          '',
          `${INDENT}/// <summary>The server, over its transports joined.</summary>`,
          `${INDENT}public global::Bead.Server<TData> Server { get; }`,
          '',
          `${INDENT}/// <summary>Each service offered on it, by its name.</summary>`,
          `${INDENT}public ${typeOf('Servers')}<TData> Services { get; }`,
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
    serving
      ? `${INDENT}/// <summary>Starts each server transport, then connects each client; gives each address.</summary>`
      : `${INDENT}/// <summary>Connects each client.</summary>`,
    serving
      ? `${INDENT}public async ${TASK}<${typeOf('Addresses')}> Start()`
      : `${INDENT}public async ${TASK} Start()`,
    `${INDENT}{`,
    ...start,
    `${INDENT}}`,
    '',
    `${INDENT}/// <summary>Disposes each client, then the server, which stops its transports: every part asked, whatever an earlier one did; then throws the first exception any part threw.</summary>`,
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
    '    private const bool Supported = global::Bead.GeneratedCode.SupportsVersion9;',
    '}',
    ''
  );

  return lines;
};
