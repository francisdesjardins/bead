// ── TypeScript ────────────────────────────────────────────────────────────────

// The files a TypeScript service init writes (decision 0058): `package.json`, its scripts Node's own
// (`start` runs the source, `check` type-checks it), each dependency at the TypeScript side's floor;
// `tsconfig.json`, Node's own TypeScript, which strips the types and runs the source; `src/main.ts`,
// written once, every decision read from the environment and given to `createWiring`; each
// service's resolvers, a factory over its server class, in `src/resolvers.ts` or a file a procedure
// under `src/resolvers/`; its commands' resolvers in `src/commands.ts`, or a folder alike; and its
// calls, `src/calls.ts`. A resolver not written yet fails its call, `TODO: answer <procedure>`, but
// init's own contract's `echo`; a hook refuses every call until it is written.

// dependencies

import type { IBinding, IProcedureEntry } from '../model/blueprint.ts';
import { typescriptIdentifierOf, typescriptServiceKeyOf } from '../targets/names.ts';
import { DEFAULT_RUNTIME } from '../targets/typescript/options.ts';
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
import { TYPESCRIPT_VERSIONS } from './versions.ts';

// constants

const TSCONFIG = `{
  // Node's own TypeScript: it strips the types and runs the source, so the compiler only checks.
  "compilerOptions": {
    "strict": true,
    "target": "esnext",
    "module": "nodenext",
    "moduleResolution": "nodenext",
    "allowImportingTsExtensions": true,
    "erasableSyntaxOnly": true,
    "verbatimModuleSyntax": true,
    "noEmit": true,
    "lib": ["ES2024", "ESNext.Disposable", "ESNext.Iterator"],
    "types": ["node"],
    "skipLibCheck": true
  },
  "include": ["src/**/*", "gen/**/*"]
}
`;

// what a line of main's or the calls' takes from the generated code's runtime
const RUNTIME_IMPORT = `import { escapedOf, FailureError } from '${DEFAULT_RUNTIME}';`;

// * an error as a line shows it (spec 7.7): a failure's message as the library wrote it, escaped
// already, any other escaped once
const LINE_OF = [
  'const lineOf = (error: unknown): string => {',
  '  return error instanceof FailureError',
  '    ? error.message',
  '    : escapedOf(error instanceof Error ? error.message : String(error));',
  '};',
];

// helpers

// lines indented one level, each line of a joined piece among them, an empty line kept empty
const indented = (lines: readonly string[]): string[] => {
  return lines.flatMap((line) => {
    return line.split('\n').map((each) => {
      return each === '' ? '' : `  ${each}`;
    });
  });
};

// a name with its first character lowered: `Demo` gives `demo`
const lowerFirst = (name: string): string => {
  return typescriptServiceKeyOf(name);
};

// a procedure's name, as a file's: `sayHello` gives `say-hello`
const kebabOf = (name: string): string => {
  return name.replaceAll(/[A-Z]/gu, (letter) => {
    return `-${letter.toLowerCase()}`;
  });
};

// a request's default, of its encoding
const defaultOf = (binding: IBinding): string => {
  switch (binding.encoding) {
    case 'text': {
      return "''";
    }
    case 'raw': {
      return 'new Uint8Array()';
    }
    case 'json':
    case 'proto': {
      return '{}';
    }
  }
};

// what the calls send a procedure: init's own contract's Echo the text `bead`, so its answer shows
// the text crossed both ways; every other its request's default
const requestOf = (procedure: IProcedureEntry, own: boolean): string => {
  return own && procedure.procedureName === 'echo' ? "'bead'" : defaultOf(procedure.request);
};

// the generated module of `service`, from a file `depth` folders under `src/`
const moduleOf = (
  service: IPlannedService,
  details: { readonly out: string; readonly depth: number }
): string => {
  return `${'../'.repeat(details.depth + 1)}${details.out}/${service.file}`;
};

// a resolver, as an arrow function's lines, its first line its own: init's own echo answered,
// every other failing its call; `indent` the indent of the line it opens on
const resolverOf = (
  procedure: IProcedureEntry,
  details: { readonly own: boolean; readonly service: string; readonly indent: string }
): string[] => {
  const { indent } = details;

  if (details.own && procedure.procedureName === 'echo') {
    return [
      'async (request, response) => {',
      `${indent}  // * init's own contract: it answers its request's text`,
      `${indent}  await response(request.payload);`,
      `${indent}}`,
    ];
  }

  return [
    '() => {',
    procedure.procedureKind === 'notifies'
      ? `${indent}  // TODO: answer ${procedure.procedureName}, then notify its subscribers by ${details.service}.notify.${procedure.procedureName}`
      : `${indent}  // TODO: answer ${procedure.procedureName}`,
    `${indent}  throw new Error('TODO: answer ${procedure.procedureName}');`,
    `${indent}}`,
  ];
};

// `lines`, an expression's, after `head` on its first line, then `tail` on its last
const joined = (
  head: string,
  details: { readonly lines: readonly string[]; readonly tail: string }
): string[] => {
  const [first = '', ...rest] = details.lines;

  return rest.length === 0
    ? [`${head}${first}${details.tail}`]
    : [`${head}${first}`, ...rest.slice(0, -1), `${String(rest.at(-1))}${details.tail}`];
};

// a service's server options: each hook refusing every call until it is written
const serverOptionsOf = (service: IPlannedService): string[] => {
  return service.hooks.length === 0
    ? [`export const ${lowerFirst(service.name)}Server: ${service.name}ServerOptions = {};`]
    : [
        `export const ${lowerFirst(service.name)}Server: ${service.name}ServerOptions = {`,
        '  admissions: {',
        ...service.hooks.flatMap((hook) => {
          return [
            `    // TODO: write the hook ${hook}: it refuses every call until it is written`,
            `    ${hook}: {`,
            '      admits: () => {',
            '        return false;',
            '      },',
            `      detail: 'the hook ${hook} is not written yet',`,
            '    },',
          ];
        }),
        '  },',
        '};',
      ];
};

// definition

/** The files of a TypeScript service, by their paths from its folder. */
export const typescriptProject = (project: IProject): ReadonlyMap<string, string> => {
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
  const holds = (side: readonly IWiredTransport[], kind: TransportKind): boolean => {
    return side.some((transport) => {
      return transport.kind === kind;
    });
  };
  const webSocket = holds(server, 'websocket') || holds(client, 'websocket');
  const dependencies: Record<string, string> = {
    ...(project.proto || project.gateway
      ? { '@bufbuild/protobuf': TYPESCRIPT_VERSIONS.protobuf }
      : {}),
    '@francisdesjardins/bead': `file:bead-release/francisdesjardins-bead-${project.version}.tgz`,
    ...(holds([...server, ...client], 'mqtt') ? { mqtt: TYPESCRIPT_VERSIONS.mqtt } : {}),
    ...(holds([...server, ...client], 'amqp') ? { rhea: TYPESCRIPT_VERSIONS.rhea } : {}),
    ...(holds(client, 'http') ? { undici: TYPESCRIPT_VERSIONS.undici } : {}),
    ...(webSocket ? { ws: TYPESCRIPT_VERSIONS.ws } : {}),
  };

  files.set(
    'package.json',
    `${JSON.stringify(
      {
        name: project.name.replaceAll('_', '-'),
        private: true,
        type: 'module',
        scripts: {
          start: 'node --env-file-if-exists=.env src/main.ts',
          check: 'tsc --noEmit',
        },
        dependencies,
        devDependencies: {
          '@types/node': TYPESCRIPT_VERSIONS.nodeTypes,
          ...(webSocket ? { '@types/ws': TYPESCRIPT_VERSIONS.wsTypes } : {}),
          typescript: TYPESCRIPT_VERSIONS.typescript,
        },
        engines: { node: TYPESCRIPT_VERSIONS.node },
      },
      undefined,
      2
    )}\n`
  );
  files.set('tsconfig.json', TSCONFIG);

  // * the resolvers: a factory over the service's server class, one file or a file a procedure
  if (project.layout === 'file' && served.length > 0) {
    files.set(
      'src/resolvers.ts',
      [
        "// The resolvers of each service this server answers, each a factory over the service's server",
        '// class, so it reaches `command` and `notify`. Each fails its call until it is written.',
        '',
        ...served.map((service) => {
          return `import type { ${service.name}Resolvers, ${service.name}Server, ${service.name}ServerOptions } from '${moduleOf(service, { out: project.out, depth: 0 })}';`;
        }),
        ...served.flatMap((service) => {
          const key = lowerFirst(service.name);

          return [
            '',
            `/** The options of ${service.name}'s server class: each hook refuses every call until it is written. */`,
            ...serverOptionsOf(service),
            '',
            `/** The resolvers of ${service.name}, over its server class. */`,
            `export const ${key}Resolvers = <Data>(_${key}: ${service.name}Server<Data>): ${service.name}Resolvers => {`,
            '  return {',
            ...service.resolved.flatMap((procedure) => {
              return joined(`    ${procedure.procedureName}: `, {
                lines: resolverOf(procedure, { own: project.own, service: key, indent: '    ' }),
                tail: ',',
              });
            }),
            '  };',
            '};',
          ];
        }),
        '',
      ].join('\n')
    );
  }

  if (project.layout === 'procedure') {
    for (const service of served) {
      const key = lowerFirst(service.name);
      const folder = `src/resolvers/${key}`;

      for (const procedure of service.resolved) {
        files.set(
          `${folder}/${kebabOf(procedure.procedureName)}.ts`,
          [
            `// The resolver of ${service.name}'s ${procedure.procedureName}, a factory over its server class.`,
            '',
            `import type { ${service.name}Resolvers, ${service.name}Server } from '${moduleOf(service, { out: project.out, depth: 2 })}';`,
            '',
            `export const ${typescriptIdentifierOf(procedure.procedureName)} = <Data>(_${key}: ${service.name}Server<Data>): ${service.name}Resolvers['${procedure.procedureName}'] => {`,
            ...joined('  return ', {
              lines: resolverOf(procedure, { own: project.own, service: key, indent: '  ' }),
              tail: ';',
            }),
            '};',
            '',
          ].join('\n')
        );
      }

      files.set(
        `${folder}/index.ts`,
        [
          `// ${service.name}'s resolvers, a file a procedure: the record the compiler holds to every procedure its`,
          '// server answers.',
          '',
          `import type { ${service.name}Resolvers, ${service.name}Server, ${service.name}ServerOptions } from '${moduleOf(service, { out: project.out, depth: 2 })}';`,
          ...service.resolved.map((procedure) => {
            return `import { ${typescriptIdentifierOf(procedure.procedureName)} } from './${kebabOf(procedure.procedureName)}.ts';`;
          }),
          '',
          `/** The options of ${service.name}'s server class: each hook refuses every call until it is written. */`,
          ...serverOptionsOf(service),
          '',
          `/** The resolvers of ${service.name}, over its server class. */`,
          `export const ${key}Resolvers = <Data>(${key}: ${service.name}Server<Data>): ${service.name}Resolvers => {`,
          `  return { ${service.resolved
            .map((procedure) => {
              return `${procedure.procedureName}: ${typescriptIdentifierOf(procedure.procedureName)}(${key})`;
            })
            .join(', ')} } satisfies ${service.name}Resolvers;`,
          '};',
          '',
        ].join('\n')
      );
    }
  }

  // * the commands' resolvers, a factory over each client class
  const commandOf = (procedure: IProcedureEntry, indent: string): string[] => {
    return [
      '() => {',
      `${indent}  // TODO: answer ${procedure.procedureName}`,
      `${indent}  throw new Error('TODO: answer ${procedure.procedureName}');`,
      `${indent}}`,
    ];
  };

  if (project.layout === 'file' && answering.length > 0) {
    files.set(
      'src/commands.ts',
      [
        "// The resolvers of each command a server asks of this client, each a factory over the service's",
        '// client class. Each fails its call until it is written.',
        '',
        ...answering.map((service) => {
          return `import type { ${service.name}Client, ${service.name}CommandResolvers } from '${moduleOf(service, { out: project.out, depth: 0 })}';`;
        }),
        ...answering.flatMap((service) => {
          const key = lowerFirst(service.name);

          return [
            '',
            `/** The resolvers of ${service.name}'s commands, over its client class. */`,
            `export const ${key}Commands = (_${key}: ${service.name}Client): ${service.name}CommandResolvers => {`,
            '  return {',
            ...service.commands.flatMap((procedure) => {
              return joined(`    ${procedure.procedureName}: `, {
                lines: commandOf(procedure, '    '),
                tail: ',',
              });
            }),
            '  };',
            '};',
          ];
        }),
        '',
      ].join('\n')
    );
  }

  if (project.layout === 'procedure') {
    for (const service of answering) {
      const key = lowerFirst(service.name);
      const folder = `src/commands/${key}`;

      for (const procedure of service.commands) {
        files.set(
          `${folder}/${kebabOf(procedure.procedureName)}.ts`,
          [
            `// The resolver of ${service.name}'s command ${procedure.procedureName}, a factory over its client class.`,
            '',
            `import type { ${service.name}Client, ${service.name}CommandResolvers } from '${moduleOf(service, { out: project.out, depth: 2 })}';`,
            '',
            `export const ${typescriptIdentifierOf(procedure.procedureName)} = (_${key}: ${service.name}Client): ${service.name}CommandResolvers['${procedure.procedureName}'] => {`,
            ...joined('  return ', { lines: commandOf(procedure, '  '), tail: ';' }),
            '};',
            '',
          ].join('\n')
        );
      }

      files.set(
        `${folder}/index.ts`,
        [
          `// ${service.name}'s commands' resolvers, a file a command.`,
          '',
          `import type { ${service.name}Client, ${service.name}CommandResolvers } from '${moduleOf(service, { out: project.out, depth: 2 })}';`,
          ...service.commands.map((procedure) => {
            return `import { ${typescriptIdentifierOf(procedure.procedureName)} } from './${kebabOf(procedure.procedureName)}.ts';`;
          }),
          '',
          `/** The resolvers of ${service.name}'s commands, over its client class. */`,
          `export const ${key}Commands = (${key}: ${service.name}Client): ${service.name}CommandResolvers => {`,
          `  return { ${service.commands
            .map((procedure) => {
              return `${procedure.procedureName}: ${typescriptIdentifierOf(procedure.procedureName)}(${key})`;
            })
            .join(', ')} } satisfies ${service.name}CommandResolvers;`,
          '};',
          '',
        ].join('\n')
      );
    }
  }

  // * the calls: each request and each procedure that notifies called once, with its request's
  // default, what it answered printed; each notification printed as it comes
  if (calling.length > 0) {
    files.set(
      'src/calls.ts',
      [
        "// The calls: each request, and each procedure that notifies, called once with its request's",
        '// default, what each answered printed, a failure among them; then each notification printed as',
        '// it comes, until the client stops.',
        '',
        RUNTIME_IMPORT,
        ...calling.map((service) => {
          return `import type { ${service.name}Client } from '${moduleOf(service, { out: project.out, depth: 0 })}';`;
        }),
        '',
        'const say = (line: string): void => {',
        '  process.stdout.write(`${line}\\n`);',
        '};',
        '',
        '// an answer as a line shows it, escaped (spec 7.7): a text as it is, any other as JSON, a',
        '// bigint as its digits',
        'const shown = (value: unknown): string => {',
        '  return escapedOf(',
        "    typeof value === 'string'",
        '      ? value',
        '      : (JSON.stringify(value, (_key, each: unknown) => {',
        "          return typeof each === 'bigint' ? String(each) : each;",
        '        }) ?? String(value))',
        '  );',
        '};',
        '',
        ...LINE_OF,
        ...calling.flatMap((service) => {
          const key = lowerFirst(service.name);

          return [
            '',
            `/** Calls each procedure of ${service.name} once, and prints what it answered. */`,
            `export const call${service.name} = async (${key}: ${service.name}Client): Promise<void> => {`,
            ...service.calls.flatMap((procedure) => {
              return [
                '  try {',
                `    say(\`${procedure.procedureName}: \${shown(await ${key}.${procedure.procedureName}(${requestOf(procedure, project.own)})())}\`);`,
                '  } catch (error) {',
                `    say(\`${procedure.procedureName}: \${lineOf(error)}\`);`,
                '  }',
              ];
            }),
            ...service.calls
              .filter((procedure) => {
                return procedure.procedureKind === 'notifies';
              })
              .flatMap((procedure) => {
                return [
                  '  try {',
                  `    await ${key}.notifications.${procedure.procedureName}(${defaultOf(procedure.request)}, (notification) => {`,
                  `      say(\`${procedure.procedureName} notifies: \${shown(notification)}\`);`,
                  '    })();',
                  '  } catch (error) {',
                  `    say(\`${procedure.procedureName} notifies: \${lineOf(error)}\`);`,
                  '  }',
                ];
              }),
            '};',
          ];
        }),
        '',
      ].join('\n')
    );
  }

  // * main: every decision read from the environment, a loopback default for each
  const serviceEntries = project.services.flatMap((service) => {
    const key = lowerFirst(service.name);
    const members = [
      ...(service.serving ? [`server: ${key}Server`] : []),
      ...(service.serving && service.resolved.length > 0 ? [`resolvers: ${key}Resolvers`] : []),
      ...(service.calling && service.commands.length > 0 ? [`commands: ${key}Commands`] : []),
    ];

    return [`    ${key}: { ${members.join(', ')} },`];
  });
  const sockets = server.filter((transport) => {
    return !isBrokerKind(transport.kind);
  });
  const brokers = brokerKindsOf(project);
  const listening = sockets.length > 0 || project.gateway;
  const fromWs = [
    ...(holds(client, 'websocket') ? ['WebSocket'] : []),
    ...(holds(server, 'websocket') ? ['WebSocketServer'] : []),
  ];
  const imports = [
    ...(holds(server, 'http') || project.gateway
      ? ["import { createServer } from 'node:http';", '']
      : []),
    ...(fromWs.length === 0 ? [] : [`import { ${fromWs.join(', ')} } from 'ws';`]),
    RUNTIME_IMPORT,
    "import { createWiring } from '../gen/bead_wiring.ts';",
    ...(calling.length > 0
      ? [
          `import { ${calling
            .map((service) => {
              return `call${service.name}`;
            })
            .join(', ')} } from './calls.ts';`,
        ]
      : []),
    ...(answering.length === 0
      ? []
      : project.layout === 'file'
        ? [
            `import { ${answering
              .map((service) => {
                return `${lowerFirst(service.name)}Commands`;
              })
              .join(', ')} } from './commands.ts';`,
          ]
        : answering.map((service) => {
            return `import { ${lowerFirst(service.name)}Commands } from './commands/${lowerFirst(service.name)}/index.ts';`;
          })),
    ...(served.length === 0
      ? []
      : project.layout === 'file'
        ? [
            `import { ${served
              .flatMap((service) => {
                return [
                  ...(service.resolved.length > 0 ? [`${lowerFirst(service.name)}Resolvers`] : []),
                  `${lowerFirst(service.name)}Server`,
                ];
              })
              .join(', ')} } from './resolvers.ts';`,
          ]
        : served.map((service) => {
            return `import { ${[
              ...(service.resolved.length > 0 ? [`${lowerFirst(service.name)}Resolvers`] : []),
              `${lowerFirst(service.name)}Server`,
            ].join(', ')} } from './resolvers/${lowerFirst(service.name)}/index.ts';`;
          })),
  ];

  files.set(
    'src/main.ts',
    [
      '// main, written once by beadc init: every decision read from the environment, a loopback default for',
      '// each, given to createWiring; the reports printed; the calls made; then served until SIGINT or',
      '// SIGTERM.',
      '',
      ...imports,
      '',
      'const env = process.env;',
      '',
      'const portOf = (name: string, fallback: number): number => {',
      '  const port = Number(env[name] ?? fallback);',
      '',
      '  if (!Number.isInteger(port) || port < 1 || port > 65_535) {',
      '    throw new Error(`${name} is a port, from 1 to 65535`);',
      '  }',
      '',
      '  return port;',
      '};',
      ...(brokers.length > 0
        ? [
            '',
            '// a password has no default: main refuses to start without it, naming the variable',
            'const secretOf = (name: string): string => {',
            '  const value = env[name];',
            '',
            "  if (value === undefined || value === '') {",
            "    throw new Error(`${name} is not set: the broker's password, which .env holds`);",
            '  }',
            '',
            '  return value;',
            '};',
          ]
        : []),
      '',
      ...LINE_OF,
      '',
      "// * the run: its last error a line, under the project's name, then exit 1 once it is out",
      'try {',
      ...indented([
        `const wiring = createWiring${server.length > 0 ? '<unknown>' : ''}({`,
        '  services: {',
        ...serviceEntries,
        '  },',
        '  transports: {',
        ...(server.length > 0
          ? [
              '    server: {',
              ...server.flatMap((transport) => {
                if (isBrokerKind(transport.kind)) {
                  const named = nameVariableOf(transport.key, project.name);

                  return [
                    `      ${transport.key}: { name: env['${named.name}'] ?? '${String(named.fallback)}' },`,
                  ];
                }

                const { host, port } = serverVariablesOf(transport.key, transport.kind);

                return [
                  `      ${transport.key}: {`,
                  transport.kind === 'http'
                    ? [
                        '        transport: {',
                        '          createServer: (listener) => {',
                        '            return createServer(listener);',
                        '          },',
                        '        },',
                      ].join('\n')
                    : '        transport: { WebSocketServer },',
                  `        start: { address: env['${host.name}'] ?? '${String(host.fallback)}', port: portOf('${port.name}', ${String(port.fallback)}) },`,
                  '      },',
                ];
              }),
              '    },',
            ]
          : []),
        ...(client.length > 0
          ? [
              '    client: {',
              ...client.flatMap((transport) => {
                if (isBrokerKind(transport.kind)) {
                  const named = nameVariableOf(transport.key, project.name);

                  return [
                    `      ${transport.key}: { connect: { server: env['${named.name}'] ?? '${String(named.fallback)}' } },`,
                  ];
                }

                const { host, port } = clientVariablesOf(transport.key, transport.kind);

                return [
                  `      ${transport.key}: {`,
                  ...(transport.kind === 'websocket'
                    ? ['        client: { transport: { WebSocket } },']
                    : []),
                  `        connect: { host: env['${host.name}'] ?? '${String(host.fallback)}', port: portOf('${port.name}', ${String(port.fallback)}) },`,
                  '      },',
                ];
              }),
              '    },',
            ]
          : []),
        ...(brokers.length > 0
          ? [
              '    brokers: {',
              ...brokers.flatMap((kind) => {
                const variables = brokerVariablesOf(kind, project.name);
                const sideOf = (side: 'server' | 'client'): string => {
                  const { user, password } = variables[side];

                  return `        ${side}: { adapter: { url: env['${variables.broker.name}'] ?? '${String(variables.broker.fallback)}', id: env['${user.name}'] ?? '${String(user.fallback)}', password: secretOf('${password.name}') } },`;
                };

                return [
                  `      ${kind}: {`,
                  ...(holds(server, kind) ? [sideOf('server')] : []),
                  ...(holds(client, kind) ? [sideOf('client')] : []),
                  '      },',
                ];
              }),
              '    },',
            ]
          : []),
        ...(project.gateway
          ? [
              '    gateway: {',
              '      gateway: {',
              '        createServer: (listener) => {',
              '          return createServer(listener);',
              '        },',
              '      },',
              `      start: { address: env['${gatewayVariablesOf().host.name}'] ?? '${String(gatewayVariablesOf().host.fallback)}', port: portOf('${gatewayVariablesOf().port.name}', ${String(gatewayVariablesOf().port.fallback)}) },`,
              '    },',
            ]
          : []),
        '  },',
        '});',
        '',
        ...(client.length > 0
          ? [
              "// * each client's router reports and its transport's errors, under its key, and each broker",
              "// kind's client participant's reports",
            ]
          : []),
        ...client.flatMap((transport) => {
          return [
            `wiring.clients.${transport.key}.client.router.on('error', (error) => {`,
            `  process.stderr.write(\`${transport.key}: \${lineOf(error)}\\n\`);`,
            '});',
          ];
        }),
        ...client.flatMap((transport) => {
          return [
            `wiring.clients.${transport.key}.client.transport.on('error', (error) => {`,
            `  process.stderr.write(\`${transport.key}: \${lineOf(error)}\\n\`);`,
            '});',
          ];
        }),
        ...brokers
          .filter((kind) => {
            return holds(client, kind);
          })
          .flatMap((kind) => {
            return [
              `wiring.participants.${kind}.client.on('error', (error) => {`,
              `  process.stderr.write(\`${kind} client participant: \${lineOf(error)}\\n\`);`,
              '});',
            ];
          }),
        ...(client.length > 0 ? [''] : []),
        ...(server.length > 0
          ? [
              "// * the server's router reports, its transport's errors and refusals, and the gateway's",
              "wiring.server.router.on('error', (error, connectionHandle) => {",
              "  process.stderr.write(`${String(connectionHandle ?? 'no connection')}: ${lineOf(error)}\\n`);",
              '});',
              "wiring.server.transport.on('error', (error, connectionHandle) => {",
              "  process.stderr.write(`${connectionHandle === '' ? 'no connection' : connectionHandle}: ${lineOf(error)}\\n`);",
              '});',
              "wiring.server.transport.on('refusal', ({ reason, status }) => {",
              '  process.stderr.write(`refused ${String(status)} ${reason}\\n`);',
              '});',
              ...(project.gateway
                ? [
                    "wiring.gateway.on('error', (error) => {",
                    '  process.stderr.write(`gateway: ${lineOf(error)}\\n`);',
                    '});',
                  ]
                : []),
              '',
            ]
          : []),
        ...(server.length > 0
          ? [
              '// * served until SIGINT or SIGTERM, then stopped: each heard from here on, during the calls',
              '// among them',
              'const stopping = new Promise<void>((resolve) => {',
              "  process.once('SIGINT', () => {",
              '    resolve();',
              '  });',
              "  process.once('SIGTERM', () => {",
              '    resolve();',
              '  });',
              '});',
              '',
            ]
          : []),
        ...(listening
          ? [
              'const addresses = await wiring.start();',
              '',
              ...sockets.map((transport) => {
                return `process.stdout.write(\`${transport.key} listens at \${addresses.server.${transport.key}.address}:\${String(addresses.server.${transport.key}.port)}\\n\`);`;
              }),
              ...(project.gateway
                ? [
                    'process.stdout.write(`gateway listens at ${addresses.gateway.address}:${String(addresses.gateway.port)}\\n`);',
                  ]
                : []),
            ]
          : ['await wiring.start();']),
        ...client.flatMap((transport) => {
          return calling.map((service) => {
            return `await call${service.name}(wiring.clients.${transport.key}.${lowerFirst(service.name)});`;
          });
        }),
        ...(server.length > 0 ? ['', 'await stopping;'] : []),
        'await wiring.stop();',
      ]),
      '} catch (error) {',
      `  process.stderr.write(\`${project.name}: \${lineOf(error)}\\n\`, () => {`,
      '    process.exit(1);',
      '  });',
      '}',
      '',
    ].join('\n')
  );

  return files;
};
