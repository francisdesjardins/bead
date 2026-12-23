// ── C# ────────────────────────────────────────────────────────────────────────

// The files a C# service init writes (decision 0058): `<Name>.csproj`, `net10.0` with `Nullable`,
// `ImplicitUsings` and `TreatWarningsAsErrors`, each Bead package at the running beadc's version;
// `nuget.config`, `bead-release/` the source of `FrancisDesjardins.Bead.*` alone
// (`packageSourceMapping`); `Program.cs`, written once, every decision read from the environment
// and given to `BeadWiring`; each service's resolvers, a record of `required` delegates, in
// `Resolvers.cs` or a static class a procedure under `Resolvers/<Service>/`; its commands'
// resolvers in `Commands.cs`, or a folder alike; and its calls, `Calls.cs`. A resolver not written
// yet fails its call, `TODO: answer <procedure>`, but init's own contract's `echo`; a hook refuses
// every call until it is written. No `global.json`: the project states its floor, its target
// framework, and pins no SDK.

// dependencies

import type { IBinding, IProcedureEntry } from '../model/blueprint.ts';
import {
  csharpClientMemberOf,
  csharpIdentifierOf,
  pascalOfSnake,
  upperFirst,
} from '../targets/names.ts';
import { isBrokerKind, type IWiredTransport, type TransportKind } from '../model/selection.ts';
import { brokerKindsOf } from './broker.ts';
import {
  brokerVariablesOf,
  clientVariablesOf,
  gatewayVariablesOf,
  nameVariableOf,
  serverVariablesOf,
} from './environment.ts';
import type { IPlannedService, IProject } from './init.ts';
import { CSHARP_VERSIONS } from './versions.ts';

// constants

const NUGET_CONFIG = `<?xml version="1.0" encoding="utf-8"?>
<configuration>
  <!-- Bead's packages from the release's, downloaded into bead-release/ and checked by its
       SHA256SUMS; every other from nuget.org -->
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

// * what a line of Program's or the calls' shows (spec 7.7): an error, a failure's message as the
// library wrote it, escaped already, any other escaped once; a value, a text as it is, any other as
// its ToString writes it, escaped
const LINES = [
  '/// <summary>What a line shows: an error, or what a call answered.</summary>',
  'internal static class Lines',
  '{',
  "    /// <summary>An error's line: a failure's message as it is, any other escaped.</summary>",
  '    public static string Of(Exception reason)',
  '    {',
  '        return reason is FailureException ? reason.Message : Escaped.Of(reason.Message);',
  '    }',
  '',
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

// lines indented one level, each line of a joined piece among them, an empty line kept empty
const indented = (lines: readonly string[]): string[] => {
  return lines.flatMap((line) => {
    return line.split('\n').map((each) => {
      return each === '' ? '' : `    ${each}`;
    });
  });
};

const lowerFirst = (name: string): string => {
  return csharpIdentifierOf(`${name.slice(0, 1).toLowerCase()}${name.slice(1)}`);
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
  const holds = (side: readonly IWiredTransport[], kind: TransportKind): boolean => {
    return side.some((transport) => {
      return transport.kind === kind;
    });
  };
  const every = [...server, ...client];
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
    return project.own && procedure.procedureName === 'echo'
      ? '"bead"'
      : defaultOf(procedure.request);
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
  // a resolver's lambda at `indent`: init's own echo answered, every other failing its call
  const lambdaOf = (
    procedure: IProcedureEntry,
    details: { readonly service: string; readonly indent: string }
  ): string[] => {
    const { indent } = details;

    if (project.own && procedure.procedureName === 'echo') {
      return [
        `${indent}(request, response) =>`,
        `${indent}{`,
        `${indent}    // * init's own contract: it answers its request's text`,
        `${indent}    return response.Answer(request.Payload);`,
        `${indent}}`,
      ];
    }

    return [
      `${indent}(request, response) =>`,
      `${indent}{`,
      procedure.procedureKind === 'notifies'
        ? `${indent}    // TODO: answer ${procedure.procedureName}, then notify its subscribers by ${details.service}.Notify.${upperFirst(procedure.procedureName)}`
        : `${indent}    // TODO: answer ${procedure.procedureName}`,
      `${indent}    throw new NotImplementedException("TODO: answer ${procedure.procedureName}");`,
      `${indent}}`,
    ];
  };
  const optionsOf = (service: IPlannedService): string[] => {
    return [
      `    /// <summary>The options of ${service.name}'s server class: each hook refuses every call until it is written.</summary>`,
      service.hooks.length === 0
        ? `    public static ServiceServerOptions<${typeOf(service, 'Procedures')}> Server { get; } = new();`
        : `    public static ServiceServerOptions<${typeOf(service, 'Procedures')}> Server { get; } = new()`,
      ...(service.hooks.length === 0
        ? []
        : [
            '    {',
            `        Admissions = new ${typeOf(service, 'Admissions')}`,
            '        {',
            ...service.hooks.flatMap((hook) => {
              return [
                `            // TODO: write the hook ${hook}: it refuses every call until it is written`,
                `            ${upperFirst(hook)} = new AdmissionHook`,
                '            {',
                '                Admits = (request) =>',
                '                {',
                '                    return false;',
                '                },',
                `                Detail = "the hook ${hook} is not written yet",`,
                '            },',
              ];
            }),
            '        },',
            '    };',
          ]),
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
      `    <RootNamespace>${root}</RootNamespace>`,
      '  </PropertyGroup>',
      '',
      '  <ItemGroup>',
      "    <!-- FrancisDesjardins.Bead.Core through each transport's package, each at the release beadc init wrote it from -->",
      ...packages.map((name) => {
        return `    <PackageReference Include="${name}" Version="${project.version}" />`;
      }),
      ...(project.proto
        ? [
            `    <PackageReference Include="FrancisDesjardins.Bead.Protobuf" Version="${project.version}" />`,
            `    <PackageReference Include="Google.Protobuf" Version="${CSHARP_VERSIONS.googleProtobuf}" />`,
          ]
        : []),
      '  </ItemGroup>',
      '</Project>',
      '',
    ].join('\n')
  );
  files.set('nuget.config', NUGET_CONFIG);

  // * the resolvers: a record of required delegates, one file or a static class a procedure
  if (project.layout === 'file' && served.length > 0) {
    files.set(
      'Resolvers.cs',
      [
        "// The resolvers of each service this server answers, each made over the service's server class, so",
        '// it reaches Command and Notify. Each fails its call until it is written.',
        ...usings,
        `namespace ${root};`,
        ...served.flatMap((service) => {
          return [
            '',
            `/// <summary>The resolvers of ${service.name}, and its server's options.</summary>`,
            `internal static class ${service.name}ResolversOf`,
            '{',
            ...optionsOf(service),
            '',
            `    /// <summary>The resolvers of ${service.name}, over its server class.</summary>`,
            `    public static ${typeOf(service, 'Resolvers')} Of<TData>(${typeOf(service, 'Server')}<TData> ${lowerFirst(service.name)})`,
            '    {',
            `        _ = ${lowerFirst(service.name)};`,
            '',
            `        return new ${typeOf(service, 'Resolvers')}`,
            '        {',
            ...service.resolved.flatMap((procedure) => {
              const lines = lambdaOf(procedure, {
                service: lowerFirst(service.name),
                indent: '            ',
              });

              return [
                `            ${upperFirst(procedure.procedureName)} = ${String(lines[0]).trim()}`,
                ...lines.slice(1, -1),
                `${String(lines.at(-1))},`,
              ];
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
    for (const service of served) {
      const namespace = `${root}.Resolvers.${service.name}`;

      for (const procedure of service.resolved) {
        const lines = lambdaOf(procedure, {
          service: lowerFirst(service.name),
          indent: '        ',
        });

        files.set(
          `Resolvers/${service.name}/${upperFirst(procedure.procedureName)}.cs`,
          [
            `// The resolver of ${service.name}'s ${procedure.procedureName}, made over its server class.`,
            ...usings,
            `namespace ${namespace};`,
            '',
            `/// <summary>The resolver of <c>${procedure.procedureName}</c>.</summary>`,
            `internal static class ${upperFirst(procedure.procedureName)}`,
            '{',
            `    /// <summary>The resolver, over ${service.name}'s server class.</summary>`,
            `    public static ${callbackOf(service, procedure)} Of<TData>(${typeOf(service, 'Server')}<TData> ${lowerFirst(service.name)})`,
            '    {',
            `        _ = ${lowerFirst(service.name)};`,
            '',
            `        return ${String(lines[0]).trim()}`,
            ...lines.slice(1, -1),
            `${String(lines.at(-1))};`,
            '    }',
            '}',
            '',
          ].join('\n')
        );
      }

      files.set(
        `Resolvers/${service.name}/${service.name}ResolversOf.cs`,
        [
          `// ${service.name}'s resolvers, a static class a procedure: the record whose required members the`,
          '// compiler holds to every procedure its server answers.',
          ...usings,
          `namespace ${namespace};`,
          '',
          `/// <summary>The resolvers of ${service.name}, and its server's options.</summary>`,
          `internal static class ${service.name}ResolversOf`,
          '{',
          ...optionsOf(service),
          '',
          `    /// <summary>The resolvers of ${service.name}, over its server class.</summary>`,
          `    public static ${typeOf(service, 'Resolvers')} Of<TData>(${typeOf(service, 'Server')}<TData> ${lowerFirst(service.name)})`,
          '    {',
          `        return new ${typeOf(service, 'Resolvers')}`,
          '        {',
          ...service.resolved.map((procedure) => {
            return `            ${upperFirst(procedure.procedureName)} = ${upperFirst(procedure.procedureName)}.Of(${lowerFirst(service.name)}),`;
          }),
          '        };',
          '    }',
          '}',
          '',
        ].join('\n')
      );
    }
  }

  // * the commands' resolvers, over each client class
  const commandOf = (procedure: IProcedureEntry, indent: string): string[] => {
    return [
      `${indent}(request, response) =>`,
      `${indent}{`,
      `${indent}    // TODO: answer ${procedure.procedureName}`,
      `${indent}    throw new NotImplementedException("TODO: answer ${procedure.procedureName}");`,
      `${indent}}`,
    ];
  };

  if (project.layout === 'file' && answering.length > 0) {
    files.set(
      'Commands.cs',
      [
        "// The resolvers of each command a server asks of this client, each made over the service's client",
        '// class. Each fails its call until it is written.',
        ...usings,
        `namespace ${root};`,
        ...answering.flatMap((service) => {
          return [
            '',
            `/// <summary>The resolvers of ${service.name}'s commands.</summary>`,
            `internal static class ${service.name}CommandsOf`,
            '{',
            `    /// <summary>The resolvers of ${service.name}'s commands, over its client class.</summary>`,
            `    public static ${typeOf(service, 'CommandResolvers')} Of(${typeOf(service, 'Client')} ${lowerFirst(service.name)})`,
            '    {',
            `        _ = ${lowerFirst(service.name)};`,
            '',
            `        return new ${typeOf(service, 'CommandResolvers')}`,
            '        {',
            ...service.commands.flatMap((procedure) => {
              const lines = commandOf(procedure, '            ');

              return [
                `            ${upperFirst(procedure.procedureName)} = ${String(lines[0]).trim()}`,
                ...lines.slice(1, -1),
                `${String(lines.at(-1))},`,
              ];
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
    for (const service of answering) {
      const namespace = `${root}.Commands.${service.name}`;

      for (const procedure of service.commands) {
        const lines = commandOf(procedure, '        ');

        files.set(
          `Commands/${service.name}/${upperFirst(procedure.procedureName)}.cs`,
          [
            `// The resolver of ${service.name}'s command ${procedure.procedureName}, made over its client class.`,
            ...usings,
            `namespace ${namespace};`,
            '',
            `/// <summary>The resolver of the command <c>${procedure.procedureName}</c>.</summary>`,
            `internal static class ${upperFirst(procedure.procedureName)}`,
            '{',
            `    /// <summary>The resolver, over ${service.name}'s client class.</summary>`,
            `    public static ${callbackOf(service, procedure)} Of(${typeOf(service, 'Client')} ${lowerFirst(service.name)})`,
            '    {',
            `        _ = ${lowerFirst(service.name)};`,
            '',
            `        return ${String(lines[0]).trim()}`,
            ...lines.slice(1, -1),
            `${String(lines.at(-1))};`,
            '    }',
            '}',
            '',
          ].join('\n')
        );
      }

      files.set(
        `Commands/${service.name}/${service.name}CommandsOf.cs`,
        [
          `// ${service.name}'s commands' resolvers, a static class a command.`,
          ...usings,
          `namespace ${namespace};`,
          '',
          `/// <summary>The resolvers of ${service.name}'s commands.</summary>`,
          `internal static class ${service.name}CommandsOf`,
          '{',
          `    /// <summary>The resolvers of ${service.name}'s commands, over its client class.</summary>`,
          `    public static ${typeOf(service, 'CommandResolvers')} Of(${typeOf(service, 'Client')} ${lowerFirst(service.name)})`,
          '    {',
          `        return new ${typeOf(service, 'CommandResolvers')}`,
          '        {',
          ...service.commands.map((procedure) => {
            return `            ${upperFirst(procedure.procedureName)} = ${upperFirst(procedure.procedureName)}.Of(${lowerFirst(service.name)}),`;
          }),
          '        };',
          '    }',
          '}',
          '',
        ].join('\n')
      );
    }
  }

  // * the calls
  if (calling.length > 0) {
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
                `            var answer = await ${key}.${rpc}(${requestOf(procedure)})();`,
                '',
                `            Say($"${procedure.procedureName}: {Lines.Shown(answer)}");`,
                '        }',
                '        catch (Exception exception)',
                '        {',
                `            Say($"${procedure.procedureName}: {Lines.Of(exception)}");`,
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
                  '            })();',
                  '        }',
                  '        catch (Exception exception)',
                  '        {',
                  `            Say($"${procedure.procedureName} notifies: {Lines.Of(exception)}");`,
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
  const resolversClass = (service: IPlannedService): string => {
    return project.layout === 'file'
      ? `${service.name}ResolversOf`
      : `${root}.Resolvers.${service.name}.${service.name}ResolversOf`;
  };
  const commandsClass = (service: IPlannedService): string => {
    return project.layout === 'file'
      ? `${service.name}CommandsOf`
      : `${root}.Commands.${service.name}.${service.name}CommandsOf`;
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
      ...indented([
        `await using var wiring = new ${wiring}${data}(new ${wiring}Options${data}`,
        '{',
        `    Services = new ${wiring}Services${data}`,
        '    {',
        ...project.services.flatMap((service) => {
          return [
            `        ${service.name} = new ${wiring}${service.name}Service${data}`,
            '        {',
            ...(service.serving ? [`            Server = ${resolversClass(service)}.Server,`] : []),
            ...(service.serving && service.resolved.length > 0
              ? [`            Resolvers = ${resolversClass(service)}.Of,`]
              : []),
            ...(service.calling && service.commands.length > 0
              ? [`            Commands = ${commandsClass(service)}.Of,`]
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
            `    Console.Error.Write($"${transport.key}: {Lines.Of(reason)}\\n");`,
            '};',
            '',
          ];
        }),
        ...client.flatMap((transport) => {
          return [
            `wiring.Clients.${upperFirst(transport.key)}.Client.Transport.Error += (reason) =>`,
            '{',
            `    Console.Error.Write($"${transport.key}: {Lines.Of(reason)}\\n");`,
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
              `    Console.Error.Write($"${kind} client participant: {Lines.Of(reason)}\\n");`,
              '};',
              '',
            ];
          }),
        ...(server.length > 0
          ? [
              "// * the server's router reports, its transport's errors and refusals, and the gateway's",
              'wiring.Server.Router.Error += (reason, connectionHandle) =>',
              '{',
              '    Console.Error.Write($"{connectionHandle ?? "no connection"}: {Lines.Of(reason)}\\n");',
              '};',
              'wiring.Server.Transport.Error += (reason, connectionHandle) =>',
              '{',
              '    Console.Error.Write($"{(connectionHandle.Length == 0 ? "no connection" : connectionHandle)}: {Lines.Of(reason)}\\n");',
              '};',
              'wiring.Server.Transport.Refusal += (refusal) =>',
              '{',
              '    Console.Error.Write($"refused {refusal.Status} {refusal.Reason}\\n");',
              '};',
              ...(project.gateway
                ? [
                    'wiring.Gateway.Error += (reason) =>',
                    '{',
                    '    Console.Error.Write($"gateway: {Lines.Of(reason)}\\n");',
                    '};',
                  ]
                : []),
              '',
            ]
          : []),
        ...(server.length > 0
          ? [
              '// * served until SIGINT or SIGTERM, then stopped: each heard from here on, during the calls',
              '// among them',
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
        ...(server.length > 0 ? ['', 'await stopping.Task;'] : []),
        '',
        '// * stopped as it goes out of scope: its dispose is its stop, after a start that failed among them',
      ]),
      '}',
      'catch (Exception exception)',
      '{',
      `    Console.Error.Write($"${project.name}: {Lines.Of(exception)}\\n");`,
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
      '    if (!int.TryParse(given, System.Globalization.CultureInfo.InvariantCulture, out var port) || port < 1 || port > 65535)',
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
      ...LINES,
    ].join('\n')
  );

  return files;
};
