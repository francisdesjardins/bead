// ── C# ────────────────────────────────────────────────────────────────────────

// The files a C# service init writes (decision 0058): `<Name>.csproj`, `net10.0` with `Nullable`,
// `ImplicitUsings` and `TreatWarningsAsErrors`, each Bead package at the running beadc's version;
// `nuget.config`, `bead-release/` the source of `FrancisDesjardins.Bead.*` alone
// (`packageSourceMapping`); `Program.cs`, written once, every decision read from the environment
// and given to `BeadWiring`; `Dependencies.cs`, the application's own, what its resolvers are given;
// each service's resolvers, a record of `required` delegates over those dependencies and what the
// service sends, in `Resolvers.cs`, or in `Resolvers/<Service>ResolversOf.cs` and a static class a
// procedure in the folder `<Service>/` beside it; its commands' resolvers in `Commands.cs`, or
// files alike; and its calls, `Calls.cs`, with what they print of an answer, `Lines.cs`. A resolver
// not written yet fails its call, `TODO: answer <procedure>`, but init's own contract's `echo`; a
// hook refuses every call until it is written. No `global.json`: the project states its floor, its
// target framework, and pins no SDK.

// dependencies

import type { IBinding, IProcedureEntry } from '../model/blueprint.ts';
import {
  csharpClientMemberOf,
  csharpIdentifierOf,
  pascalOfSnake,
  upperFirst,
} from '../targets/names.ts';
import { INDENT, indented, joined } from '../targets/lines.ts';
import { isBrokerKind } from '../model/selection.ts';
import { brokerKindsOf } from './broker.ts';
import {
  brokerVariablesOf,
  clientVariablesOf,
  gatewayVariablesOf,
  nameVariableOf,
  serverVariablesOf,
} from './environment.ts';
import type { IPlannedService, IProject } from './init.ts';
import { holds, isWritten, leavesOf, sidesOf } from './sides.ts';
import { CSHARP_VERSIONS } from './versions.ts';

// constants

const NUGET_CONFIG = `<?xml version="1.0" encoding="utf-8"?>
<configuration>
  <!-- Bead's packages from bead-release/, where this project keeps its release's; every other from
       nuget.org -->
  <packageSources>
    <clear />
    <add key="bead-release" value="bead-release" />
    <add key="nuget.org" value="https://api.nuget.org/v3/index.json" />
  </packageSources>
  <packageSourceMapping>
    <packageSource key="bead-release">
      <package pattern="FrancisDesjardins.Bead.*" />
    </packageSource>
    <packageSource key="nuget.org">
      <package pattern="*" />
    </packageSource>
  </packageSourceMapping>
</configuration>
`;

// the type of each encoding that is no message's
const NATIVE: Readonly<Record<string, string>> = Object.freeze({
  raw: 'ReadOnlyMemory<byte>',
  text: 'string',
  json: 'System.Text.Json.JsonElement',
});

// * what a call answered, as a line shows it, escaped (spec 7.7): a text as it is, any other as its
// ToString writes it
const LINES = [
  '/// <summary>What a line shows of an answer.</summary>',
  'internal static class Lines',
  '{',
  "    /// <summary>A value's line, escaped: a text as it is, any other as its ToString writes it.</summary>",
  '    public static string Shown(object? value)',
  '    {',
  '        if (value is string text)',
  '        {',
  '            return Escaped.Of(text);',
  '        }',
  '',
  '        if (value is System.Text.Json.JsonElement { ValueKind: System.Text.Json.JsonValueKind.String } element)',
  '        {',
  '            return Escaped.Of(element.GetString()!);',
  '        }',
  '',
  '        return Escaped.Of(value?.ToString() ?? "");',
  '    }',
  '}',
  '',
];

// helpers

const lowerFirst = (name: string): string => {
  return csharpIdentifierOf(`${name.slice(0, 1).toLowerCase()}${name.slice(1)}`);
};

// what a service sends, or its client, as a function names it beside its `dependencies`
const givenOf = (service: IPlannedService): string => {
  const name = lowerFirst(service.name);

  return name === csharpIdentifierOf('dependencies') ? `${name}_` : name;
};

// the namespace prefix of a service's types, from its own namespace
const typeOf = (service: IPlannedService, suffix: string): string => {
  return `global::${service.namespace === '' ? '' : `${service.namespace}.`}${service.name}${suffix}`;
};

// definition

/** The files of a C# service, by their paths from its folder. */
export const csharpProject = (project: IProject): ReadonlyMap<string, string> => {
  const files = new Map<string, string>();
  const root = pascalOfSnake(project.name);
  // ! from global::, since a service or an rpc named `Dependencies` takes the short name
  const dependencies = `global::${root}.Dependencies`;
  const { served, calling, answering, server, client, every } = sidesOf(project);
  // * each Bead package the choices need, FrancisDesjardins.Bead.Core through each
  const packages = [
    ...(holds(every, 'websocket') ? ['FrancisDesjardins.Bead.Transport.WebSockets'] : []),
    ...(holds(every, 'http') ? ['FrancisDesjardins.Bead.Transport.Http'] : []),
    ...(holds(every, 'mqtt') ? ['FrancisDesjardins.Bead.Transport.Mqtt'] : []),
    ...(holds(every, 'amqp') ? ['FrancisDesjardins.Bead.Transport.Amqp'] : []),
    ...(project.gateway ? ['FrancisDesjardins.Bead.Transcoding.Http'] : []),
  ];
  const bindingOf = (binding: IBinding): string => {
    return binding.encoding === 'proto' && binding.message !== undefined
      ? project.csharpTypeOf(binding.message)
      : (NATIVE[binding.encoding] ?? 'object');
  };
  const defaultOf = (binding: IBinding): string => {
    switch (binding.encoding) {
      case 'text': {
        return '""';
      }
      case 'raw': {
        return 'ReadOnlyMemory<byte>.Empty';
      }
      case 'json': {
        return 'System.Text.Json.JsonDocument.Parse("{}").RootElement.Clone()';
      }
      case 'proto': {
        return `new ${bindingOf(binding)}()`;
      }
    }
  };
  // what the calls send a procedure: init's own contract's Echo the text `bead`, so its answer
  // shows the text crossed both ways; every other its request's default
  const requestOf = (procedure: IProcedureEntry): string => {
    return isWritten(project, procedure) ? '"bead"' : defaultOf(procedure.request);
  };
  const failureOf = (service: IPlannedService, procedure: IProcedureEntry): string => {
    return procedure.failures.length === 0
      ? 'NoFailure'
      : `${typeOf(service, 'Failures')}.${upperFirst(procedure.procedureName)}`;
  };
  const callbackOf = (service: IPlannedService, procedure: IProcedureEntry): string => {
    const callback =
      procedure.procedureKind === 'notifies'
        ? 'ServiceNotificationResolverCallback'
        : 'ServiceResolverCallback';

    return `${callback}<${bindingOf(procedure.request)}, ${bindingOf(procedure.result)}, ${failureOf(service, procedure)}>`;
  };
  // a resolver's lambda, its first line its own, at `indent` past it: init's own echo answered, every
  // other failing its call
  const lambdaOf = (
    procedure: IProcedureEntry,
    details: { readonly given: string; readonly indent: string }
  ): string[] => {
    const { indent } = details;

    if (isWritten(project, procedure)) {
      return [
        '(request, response) =>',
        `${indent}{`,
        `${indent}    // * init's own contract: it answers its request's text`,
        `${indent}    return response.Answer(request.Payload);`,
        `${indent}}`,
      ];
    }

    return [
      '(request, response) =>',
      `${indent}{`,
      ...(procedure.procedureKind === 'notifies'
        ? [
            `${indent}    // TODO: answer ${procedure.procedureName}, then notify its subscribers by ${details.given}.Notify.${upperFirst(procedure.procedureName)},`,
            `${indent}    // or those of one connection by ${details.given}.To(connectionHandle).Notify.${upperFirst(procedure.procedureName)}`,
          ]
        : [`${indent}    // TODO: answer ${procedure.procedureName}`]),
      `${indent}    throw new NotImplementedException("TODO: answer ${procedure.procedureName}");`,
      `${indent}}`,
    ];
  };
  const optionsOf = (service: IPlannedService): string[] => {
    return [
      `    /// <summary>The options of ${service.name}'s server class: each hook refuses every call until it is written.</summary>`,
      `    public static ServiceServerOptions<${typeOf(service, 'Procedures')}> ServerOptions(${dependencies} dependencies)`,
      '    {',
      '        _ = dependencies;',
      '',
      ...(service.hooks.length === 0
        ? ['        return new();']
        : [
            '        return new()',
            '        {',
            `            Admissions = new ${typeOf(service, 'Admissions')}`,
            '            {',
            ...service.hooks.flatMap((hook) => {
              return [
                `                // TODO: write the hook ${hook}: it refuses every call until it is written`,
                `                ${upperFirst(hook)} = new AdmissionHook`,
                '                {',
                '                    Admits = (request) =>',
                '                    {',
                '                        return false;',
                '                    },',
                `                    Detail = "the hook ${hook} is not written yet",`,
                '                },',
              ];
            }),
            '            },',
            '        };',
          ]),
      '    }',
    ];
  };
  const usings = ['using Bead;', ''];

  files.set(
    `${root}.csproj`,
    [
      '<Project Sdk="Microsoft.NET.Sdk">',
      '  <PropertyGroup>',
      '    <OutputType>Exe</OutputType>',
      `    <TargetFramework>${CSHARP_VERSIONS.framework}</TargetFramework>`,
      '    <Nullable>enable</Nullable>',
      '    <ImplicitUsings>enable</ImplicitUsings>',
      '    <TreatWarningsAsErrors>true</TreatWarningsAsErrors>',
      '    <!-- packages.lock.json holds the sha512 of each package taken: each later restore refuses any other -->',
      '    <RestorePackagesWithLockFile>true</RestorePackagesWithLockFile>',
      `    <RootNamespace>${root}</RootNamespace>`,
      '  </PropertyGroup>',
      '',
      '  <ItemGroup>',
      "    <!-- FrancisDesjardins.Bead.Core through each transport's package, each at the release beadc init wrote it from -->",
      ...packages.map((name) => {
        return `    <PackageReference Include="${name}" Version="${project.version}" />`;
      }),
      '    <!-- what the generated code of a message names -->',
      `    <PackageReference Include="FrancisDesjardins.Bead.Protobuf" Version="${project.version}" />`,
      `    <PackageReference Include="Google.Protobuf" Version="${CSHARP_VERSIONS.googleProtobuf}" />`,
      '  </ItemGroup>',
      '</Project>',
      '',
    ].join('\n')
  );
  files.set('nuget.config', NUGET_CONFIG);

  // * what the resolvers are given, the application's own
  if (served.length > 0 || answering.length > 0) {
    files.set(
      'Dependencies.cs',
      [
        "// The application's own: what every resolver is given, made in Program.cs.",
        `namespace ${root};`,
        '',
        '/// <summary>What the resolvers are given. Add a client, a database, a store, each by the constructor.</summary>',
        'internal sealed class Dependencies',
        '{',
        '}',
        '',
      ].join('\n')
    );
  }

  // * each side's resolvers: a record of required delegates over the dependencies and what the
  // service sends, or its client class for the commands
  for (const { name, services, record, given, about } of [
    {
      name: 'Resolvers',
      services: served,
      record: 'Resolvers',
      given: 'Outbound',
      about: [
        "// The resolvers of each service this server answers, over the application's dependencies and what",
        '// the service sends: Notify, and To, ToEach and ToOthers, which name the connections it sends to.',
      ],
    },
    {
      name: 'Commands',
      services: answering,
      record: 'CommandResolvers',
      given: 'Client',
      about: [
        "// The resolvers of each command a server asks of this client, over the application's dependencies",
        "// and the service's client class.",
      ],
    },
  ] as const) {
    const commands = given === 'Client';
    const proceduresOf = (service: IPlannedService): readonly IProcedureEntry[] => {
      return commands ? service.commands : service.resolved;
    };
    // what a service's index opens with: its summary, its class and, on the server, its options
    const openingOf = (service: IPlannedService): string[] => {
      return [
        commands
          ? `/// <summary>The resolvers of ${service.name}'s commands.</summary>`
          : `/// <summary>The resolvers of ${service.name}, and its server's options.</summary>`,
        `internal static class ${service.name}${name}Of`,
        '{',
        ...(commands ? [] : [...optionsOf(service), '']),
        `    /// <summary>The resolvers of ${service.name}${commands ? "'s commands, over its client class" : ', over what it sends'}.</summary>`,
        `    public static ${typeOf(service, record)} Of(${dependencies} dependencies, ${typeOf(service, given)} ${givenOf(service)})`,
        '    {',
      ];
    };

    if (project.layout === 'file' && services.length > 0) {
      files.set(
        `${name}.cs`,
        [
          ...about,
          ...(services.some((service) => {
            return leavesOf(project, proceduresOf(service));
          })
            ? ['// Each fails its call until it is written.']
            : []),
          ...usings,
          `namespace ${root};`,
          ...services.flatMap((service) => {
            return [
              '',
              ...openingOf(service),
              '        _ = dependencies;',
              `        _ = ${givenOf(service)};`,
              '',
              `        return new ${typeOf(service, record)}`,
              '        {',
              ...proceduresOf(service).flatMap((procedure) => {
                return joined(`            ${upperFirst(procedure.procedureName)} = `, {
                  lines: lambdaOf(procedure, { given: givenOf(service), indent: '            ' }),
                  tail: ',',
                });
              }),
              '        };',
              '    }',
              '}',
            ];
          }),
          '',
        ].join('\n')
      );
    }

    if (project.layout === 'procedure') {
      for (const service of services) {
        const procedures = proceduresOf(service);

        for (const procedure of procedures) {
          files.set(
            `${name}/${service.name}/${upperFirst(procedure.procedureName)}.cs`,
            [
              `// The resolver of ${service.name}'s ${commands ? 'command ' : ''}${procedure.procedureName}.`,
              ...usings,
              `namespace ${root}.${name}.${service.name};`,
              '',
              `/// <summary>The resolver of ${commands ? 'the command ' : ''}<c>${procedure.procedureName}</c>.</summary>`,
              `internal static class ${upperFirst(procedure.procedureName)}`,
              '{',
              `    /// <summary>The resolver, over the application's dependencies and ${commands ? `${service.name}'s client class` : `what ${service.name} sends`}.</summary>`,
              `    public static ${callbackOf(service, procedure)} Of(${dependencies} dependencies, ${typeOf(service, given)} ${givenOf(service)})`,
              '    {',
              '        _ = dependencies;',
              `        _ = ${givenOf(service)};`,
              '',
              ...joined('        return ', {
                lines: lambdaOf(procedure, { given: givenOf(service), indent: '        ' }),
                tail: ';',
              }),
              '    }',
              '}',
              '',
            ].join('\n')
          );
        }

        // ! beside the folder, in the namespace above its procedures': an rpc of the index's name
        // compiles beside it
        files.set(
          `${name}/${service.name}${name}Of.cs`,
          [
            `// ${service.name}'s ${commands ? "commands' " : ''}resolvers, a static class a ${commands ? 'command' : 'procedure'}: the compiler refuses one left out of`,
            '// the record, whose members are required.',
            ...usings,
            `namespace ${root}.${name};`,
            '',
            ...openingOf(service),
            ...(procedures.length === 0
              ? ['        _ = dependencies;', `        _ = ${givenOf(service)};`, '']
              : []),
            `        return new ${typeOf(service, record)}`,
            '        {',
            ...procedures.map((procedure) => {
              const member = upperFirst(procedure.procedureName);

              return `            ${member} = ${service.name}.${member}.Of(dependencies, ${givenOf(service)}),`;
            }),
            '        };',
            '    }',
            '}',
            '',
          ].join('\n')
        );
      }
    }
  }

  // * the calls, and what they print of an answer in its own file: a second init adds both
  if (calling.length > 0) {
    files.set(
      'Lines.cs',
      [
        '// What a call answered, as the calls print it.',
        ...usings,
        `namespace ${root};`,
        '',
        ...LINES,
      ].join('\n')
    );
    files.set(
      'Calls.cs',
      [
        "// The calls: each request, and each procedure that notifies, called once with its request's",
        '// default, what each answered printed, a failure among them; then each notification printed as',
        '// it comes, until the client stops.',
        ...usings,
        `namespace ${root};`,
        '',
        '/// <summary>The calls of each service this client calls.</summary>',
        'internal static class Calls',
        '{',
        ...calling.flatMap((service) => {
          const key = lowerFirst(service.name);

          return [
            `    /// <summary>Calls each procedure of ${service.name} once, and prints what it answered.</summary>`,
            `    public static async Task Call${service.name}(${typeOf(service, 'Client')} ${key})`,
            '    {',
            ...service.calls.flatMap((procedure) => {
              const rpc = upperFirst(procedure.procedureName);

              return [
                '        try',
                '        {',
                `            var answer = await ${key}.${rpc}(${requestOf(procedure)});`,
                '',
                `            Say($"${procedure.procedureName}: {Lines.Shown(answer)}");`,
                '        }',
                '        catch (Exception exception)',
                '        {',
                `            Say($"${procedure.procedureName}: {ErrorLine.Of(exception)}");`,
                '        }',
                '',
              ];
            }),
            ...service.calls
              .filter((procedure) => {
                return procedure.procedureKind === 'notifies';
              })
              .flatMap((procedure) => {
                const rpc = upperFirst(procedure.procedureName);

                return [
                  '        try',
                  '        {',
                  `            _ = await ${key}.Notifications.${rpc}.Register(${defaultOf(procedure.request)}, (notification) =>`,
                  '            {',
                  `                Say($"${procedure.procedureName} notifies: {Lines.Shown(notification)}");`,
                  '',
                  '                return Task.CompletedTask;',
                  '            });',
                  '        }',
                  '        catch (Exception exception)',
                  '        {',
                  `            Say($"${procedure.procedureName} notifies: {ErrorLine.Of(exception)}");`,
                  '        }',
                  '',
                ];
              }),
            '    }',
            '',
          ];
        }),
        '    private static void Say(string line)',
        '    {',
        '        Console.Out.Write($"{line}\\n");',
        '    }',
        '}',
        '',
      ].join('\n')
    );
  }

  // * Program.cs: every decision read from the environment, a loopback default for each
  const classOf = (service: IPlannedService, side: 'Resolvers' | 'Commands'): string => {
    return project.layout === 'file'
      ? `${service.name}${side}Of`
      : `${root}.${side}.${service.name}${side}Of`;
  };
  const first = project.services[0];
  const wiring =
    first === undefined
      ? 'BeadWiring'
      : `global::${first.namespace === '' ? '' : `${first.namespace}.`}BeadWiring`;
  const data = server.length > 0 ? '<object>' : '';
  const sockets = server.filter((transport) => {
    return !isBrokerKind(transport.kind);
  });
  const brokers = brokerKindsOf(project);
  const listening = sockets.length > 0 || project.gateway;

  // what main does once each report is heard: the start, its addresses printed, then the calls
  const started = [
    ...(listening
      ? [
          'var addresses = await wiring.Start();',
          '',
          ...sockets.map((transport) => {
            return `Console.Out.Write($"${transport.key} listens at {addresses.Server.${upperFirst(transport.key)}.Address}:{addresses.Server.${upperFirst(transport.key)}.Port}\\n");`;
          }),
          ...(project.gateway
            ? [
                'Console.Out.Write($"gateway listens at {addresses.Gateway.Address}:{addresses.Gateway.Port}\\n");',
              ]
            : []),
        ]
      : ['await wiring.Start();']),
    ...client.flatMap((transport) => {
      return calling.map((service) => {
        return `await Calls.Call${service.name}(wiring.Clients.${upperFirst(transport.key)}.${csharpClientMemberOf(service.name)});`;
      });
    }),
  ];

  files.set(
    'Program.cs',
    [
      '// main, written once by beadc init: every decision read from the environment, a loopback default for',
      '// each, given to BeadWiring; the reports printed; the calls made; then served until SIGINT or',
      '// SIGTERM.',
      'using System.Runtime.InteropServices;',
      'using Bead;',
      `using ${root};`,
      '',
      "// * the run: its last error a line, under the project's name, and exit 1",
      'try',
      '{',
      ...indented(INDENT, [
        ...(answering.length > 0
          ? [
              "// what the commands' resolvers are given, made once for every client",
              `var commandDependencies = new ${dependencies}();`,
            ]
          : []),
        `var wiring = new ${wiring}${data}(new ${wiring}Options${data}`,
        '{',
        `    Services = new ${wiring}Services${data}`,
        '    {',
        ...project.services.flatMap((service) => {
          return [
            `        ${service.name} = new ${wiring}${service.name}Service${data}`,
            '        {',
            ...(service.serving
              ? [
                  '            // given the server once it is made: its Sessions are for a resolver that signs a caller in',
                  '            Server = (server) =>',
                  '            {',
                  `                var dependencies = new ${dependencies}();`,
                  '',
                  '                return new()',
                  '                {',
                  `                    Options = ${classOf(service, 'Resolvers')}.ServerOptions(dependencies),`,
                  ...(service.resolved.length > 0
                    ? [
                        `                    Resolvers = (${givenOf(service)}) =>`,
                        '                    {',
                        `                        return ${classOf(service, 'Resolvers')}.Of(dependencies, ${givenOf(service)});`,
                        '                    },',
                      ]
                    : []),
                  '                };',
                  '            },',
                ]
              : []),
            ...(service.calling && service.commands.length > 0
              ? [
                  `            Commands = (${givenOf(service)}) =>`,
                  '            {',
                  `                return ${classOf(service, 'Commands')}.Of(commandDependencies, ${givenOf(service)});`,
                  '            },',
                ]
              : []),
            '        },',
          ];
        }),
        '    },',
        `    Transports = new ${wiring}Transports`,
        '    {',
        ...(server.length > 0
          ? [
              `        Server = new ${wiring}ServerTransports`,
              '        {',
              ...server.flatMap((transport) => {
                if (isBrokerKind(transport.kind)) {
                  const named = nameVariableOf(transport.key, project.name);

                  return [
                    `            ${upperFirst(transport.key)} = new ${wiring}BrokerName { Name = Environment.GetEnvironmentVariable("${named.name}") ?? "${String(named.fallback)}" },`,
                  ];
                }

                const { host, port } = serverVariablesOf(transport.key, transport.kind);
                const http = transport.kind === 'http';

                return [
                  `            ${upperFirst(transport.key)} = new ${wiring}${http ? 'Http' : 'WebSocket'}Server`,
                  '            {',
                  http
                    ? '                Transport = new Bead.Transport.Http.HttpTransportServerOptions(),'
                    : '                Transport = new Bead.Transport.WebSockets.WebSocketTransportServerOptions(),',
                  `                Start = new TransportServerStartOptions { Address = Environment.GetEnvironmentVariable("${host.name}") ?? "${String(host.fallback)}", Port = PortOf("${port.name}", ${String(port.fallback)}) },`,
                  '            },',
                ];
              }),
              '        },',
            ]
          : []),
        ...(client.length > 0
          ? [
              `        Client = new ${wiring}ClientTransports`,
              '        {',
              ...client.flatMap((transport) => {
                if (isBrokerKind(transport.kind)) {
                  const named = nameVariableOf(transport.key, project.name);

                  return [
                    `            ${upperFirst(transport.key)} = new ${wiring}BrokerClient { Connect = new BrokerTransportClientConnectOptions { Server = Environment.GetEnvironmentVariable("${named.name}") ?? "${String(named.fallback)}" } },`,
                  ];
                }

                const { host, port } = clientVariablesOf(transport.key, transport.kind);
                const http = transport.kind === 'http';

                return [
                  `            ${upperFirst(transport.key)} = new ${wiring}${http ? 'Http' : 'WebSocket'}Client`,
                  '            {',
                  `                Connect = new Bead.Transport.${http ? 'Http.HttpTransportClientConnectOptions' : 'WebSockets.WebSocketTransportClientConnectOptions'} { Host = Environment.GetEnvironmentVariable("${host.name}") ?? "${String(host.fallback)}", Port = PortOf("${port.name}", ${String(port.fallback)}) },`,
                  '            },',
                ];
              }),
              '        },',
            ]
          : []),
        ...(brokers.length > 0
          ? [
              `        Brokers = new ${wiring}Brokers`,
              '        {',
              ...brokers.flatMap((kind) => {
                const variables = brokerVariablesOf(kind, project.name);
                const type = kind === 'mqtt' ? 'Mqtt' : 'Amqp';
                const sideOf = (side: 'server' | 'client'): string[] => {
                  const { user, password } = variables[side];
                  const named = side === 'server' ? 'Server' : 'Client';

                  return [
                    `                ${named} = new ${wiring}${type}${named}`,
                    '                {',
                    `                    Adapter = new Bead.Transport.${type}.${type}BrokerAdapterOptions { Uri = new Uri(Environment.GetEnvironmentVariable("${variables.broker.name}") ?? "${String(variables.broker.fallback)}"), Id = Environment.GetEnvironmentVariable("${user.name}") ?? "${String(user.fallback)}", Password = SecretOf("${password.name}") },`,
                    '                },',
                  ];
                };

                return [
                  `            ${type} = new ${wiring}${type}`,
                  '            {',
                  ...(holds(server, kind) ? sideOf('server') : []),
                  ...(holds(client, kind) ? sideOf('client') : []),
                  '            },',
                ];
              }),
              '        },',
            ]
          : []),
        ...(project.gateway
          ? [
              `        Gateway = new ${wiring}Gateway`,
              '        {',
              `            Start = new Bead.Transcoding.Http.HttpGatewayStartOptions { Address = Environment.GetEnvironmentVariable("${gatewayVariablesOf().host.name}") ?? "${String(gatewayVariablesOf().host.fallback)}", Port = PortOf("${gatewayVariablesOf().port.name}", ${String(gatewayVariablesOf().port.fallback)}) },`,
              '        },',
            ]
          : []),
        '    },',
        '});',
        '',
        ...client.flatMap((transport) => {
          return [
            `wiring.Clients.${upperFirst(transport.key)}.Client.Router.Error += (reason) =>`,
            '{',
            `    Console.Error.Write($"${transport.key}: {ErrorLine.Of(reason)}\\n");`,
            '};',
            '',
          ];
        }),
        ...client.flatMap((transport) => {
          return [
            `wiring.Clients.${upperFirst(transport.key)}.Client.Transport.Error += (reason) =>`,
            '{',
            `    Console.Error.Write($"${transport.key}: {ErrorLine.Of(reason)}\\n");`,
            '};',
            '',
          ];
        }),
        ...brokers
          .filter((kind) => {
            return holds(client, kind);
          })
          .flatMap((kind) => {
            return [
              `wiring.Participants.${kind === 'mqtt' ? 'Mqtt' : 'Amqp'}.Client.Error += (reason) =>`,
              '{',
              `    Console.Error.Write($"${kind} client participant: {ErrorLine.Of(reason)}\\n");`,
              '};',
              '',
            ];
          }),
        ...(server.length > 0
          ? [
              "// * the server's router reports, its transport's errors and refusals, and the gateway's",
              'wiring.Server.Router.Error += (reason, connectionHandle) =>',
              '{',
              '    Console.Error.Write($"{connectionHandle ?? "no connection"}: {ErrorLine.Of(reason)}\\n");',
              '};',
              'wiring.Server.Transport.Error += (reason, connectionHandle) =>',
              '{',
              '    Console.Error.Write($"{connectionHandle ?? "no connection"}: {ErrorLine.Of(reason)}\\n");',
              '};',
              'wiring.Server.Transport.Refusal += (refusal) =>',
              '{',
              '    Console.Error.Write($"refused {refusal.Status} {refusal.Reason}\\n");',
              '};',
              ...(project.gateway
                ? [
                    'wiring.Gateway.Error += (reason) =>',
                    '{',
                    '    Console.Error.Write($"gateway: {ErrorLine.Of(reason)}\\n");',
                    '};',
                  ]
                : []),
              '',
            ]
          : []),
        ...(server.length > 0
          ? [
              '// * served until SIGINT or SIGTERM, each heard from here on, the start and the calls among it',
              'var stopping = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);',
              '',
              'using var interrupt = PosixSignalRegistration.Create(PosixSignal.SIGINT, (context) =>',
              '{',
              '    context.Cancel = true;',
              '    stopping.TrySetResult();',
              '});',
              'using var terminate = PosixSignalRegistration.Create(PosixSignal.SIGTERM, (context) =>',
              '{',
              '    context.Cancel = true;',
              '    stopping.TrySetResult();',
              '});',
              '',
            ]
          : []),
        // * the start and the calls, raced against the signal where a server serves
        'async Task Serve()',
        '{',
        ...indented('    ', server.length > 0 ? [...started, 'await stopping.Task;'] : started),
        '}',
        '',
        ...(server.length > 0
          ? [
              '// ! the first of the two: a call its peer never answers keeps no signal waiting',
              'var ended = await Task.WhenAny(Serve(), stopping.Task);',
            ]
          : ['var ended = Serve();', '', 'await Task.WhenAny(ended);']),
        '',
        "// * stopped after a start that failed too, whose reason comes before the stop's",
        'var stopped = wiring.Stop();',
        '',
        'await Task.WhenAny(stopped);',
        'await ended;',
        'await stopped;',
      ]),
      '}',
      'catch (Exception exception)',
      '{',
      `    Console.Error.Write($"${project.name}: {ErrorLine.Of(exception)}\\n");`,
      '    Environment.ExitCode = 1;',
      '}',
      '',
      'static int PortOf(string name, int fallback)',
      '{',
      '    var given = Environment.GetEnvironmentVariable(name);',
      '',
      '    if (given is null)',
      '    {',
      '        return fallback;',
      '    }',
      '',
      '    if (!int.TryParse(given, System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var port) || port < 1 || port > 65535)',
      '    {',
      '        throw new ArgumentException($"{name} is a port, from 1 to 65535");',
      '    }',
      '',
      '    return port;',
      '}',
      ...(brokers.length > 0
        ? [
            '',
            '// a password has no default: main refuses to start without it, naming the variable',
            'static string SecretOf(string name)',
            '{',
            '    var given = Environment.GetEnvironmentVariable(name);',
            '',
            '    if (string.IsNullOrEmpty(given))',
            '    {',
            '        throw new ArgumentException($"{name} is not set: the broker\'s password, which .env holds");',
            '    }',
            '',
            '    return given;',
            '}',
          ]
        : []),
      '',
    ].join('\n')
  );

  return files;
};
