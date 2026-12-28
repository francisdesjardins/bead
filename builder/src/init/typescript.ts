// ── TypeScript ────────────────────────────────────────────────────────────────

// The files a TypeScript service init writes (decision 0058): `package.json`, its scripts Node's own
// (`start` runs the source, `check` type-checks it), Bead by its release's address and each other
// dependency at the TypeScript side's floor;
// `tsconfig.json`, Node's own TypeScript, which strips the types and runs the source; `src/main.ts`,
// written once, every decision read from the environment and given to `createWiring`;
// `src/dependencies.ts`, the application's own, what its resolvers are given; each service's
// resolvers, over those dependencies and what the service sends, in `src/resolvers.ts`, or in
// `src/resolvers/<service>.ts` and a file a procedure in a folder of its name; its commands'
// resolvers in `src/commands.ts`, or files alike; and its calls, `src/calls.ts`. A resolver not
// written yet fails its call, `TODO: answer <procedure>`, but init's own contract's `echo`; a hook
// refuses every call until it is written.

// dependencies

import type { IBinding, IProcedureEntry } from '../model/blueprint.ts';
import { indented, joined } from '../targets/lines.ts';
import { lowerFirst, typescriptIdentifierOf, typescriptServiceKeyOf } from '../targets/names.ts';
import { DEFAULT_RUNTIME } from '../targets/typescript/options.ts';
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
import { holds, leavesOf, sidesOf } from './sides.ts';
import { BEAD_RELEASES, TYPESCRIPT_VERSIONS } from './versions.ts';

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
    "types": ["node"]
  },
  "include": ["src/**/*", "generated/**/*"]
}
`;

// helpers

// a service's key, as the wiring names it: `Demo` gives `demo`
const keyOf = (service: IPlannedService): string => {
  return typescriptServiceKeyOf(service.name);
};

// what a service sends, or its client, as a function names it beside its `dependencies`
const givenOf = (service: IPlannedService): string => {
  const key = keyOf(service);

  return key === 'dependencies' ? `${key}_` : key;
};

// a procedure's constant, clear of the names its file and its index hold: `dependencies`, the
// service's definers, its own and the index's functions take a `_`, as a reserved word does
const constantOf = (service: IPlannedService, procedure: IProcedureEntry): string => {
  const key = keyOf(service);
  const name = typescriptIdentifierOf(procedure.procedureName);
  const taken = [
    `${lowerFirst(service.name)}Definers`,
    'dependencies',
    key,
    `${key}ResolversOf`,
    `${key}ServerOptionsOf`,
    `${key}CommandsOf`,
  ];

  return taken.includes(name) ? `${name}_` : name;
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
  details: { readonly own: boolean; readonly given: string; readonly indent: string }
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
    ...(procedure.procedureKind === 'notifies'
      ? [
          `${indent}  // TODO: answer ${procedure.procedureName}, then notify its subscribers by ${details.given}.notify.${procedure.procedureName},`,
          `${indent}  // or those of one connection by ${details.given}.to(connectionHandle).notify.${procedure.procedureName}`,
        ]
      : [`${indent}  // TODO: answer ${procedure.procedureName}`]),
    `${indent}  throw new Error('TODO: answer ${procedure.procedureName}');`,
    `${indent}}`,
  ];
};

// a service's server options, over the dependencies: each hook refusing every call until it is
// written
const serverOptionsOf = (service: IPlannedService): string[] => {
  return [
    `/** The options of ${service.name}'s server class: each hook refuses every call until it is written. */`,
    `export const ${keyOf(service)}ServerOptionsOf = (_dependencies: IDependencies): ${service.name}ServerOptions => {`,
    ...(service.hooks.length === 0
      ? ['  return {};']
      : [
          '  return {',
          '    admissions: {',
          ...service.hooks.flatMap((hook) => {
            return [
              `      // TODO: write the hook ${hook}: it refuses every call until it is written`,
              `      ${hook}: {`,
              '        admits: () => {',
              '          return false;',
              '        },',
              `        detail: 'the hook ${hook} is not written yet',`,
              '      },',
            ];
          }),
          '    },',
          '  };',
        ]),
    '};',
  ];
};

// definition

/** The files of a TypeScript service, by their paths from its folder. */
export const typescriptProject = (project: IProject): ReadonlyMap<string, string> => {
  const files = new Map<string, string>();
  const { served, calling, answering, server, client, every } = sidesOf(project);
  const webSocket = holds(server, 'websocket') || holds(client, 'websocket');
  const dependencies: Record<string, string> = {
    '@bufbuild/protobuf': TYPESCRIPT_VERSIONS.protobuf,
    '@francisdesjardins/bead': `${BEAD_RELEASES}/v${project.version}/francisdesjardins-bead-${project.version}.tgz`,
    ...(holds(every, 'mqtt') ? { mqtt: TYPESCRIPT_VERSIONS.mqtt } : {}),
    ...(holds(every, 'amqp') ? { rhea: TYPESCRIPT_VERSIONS.rhea } : {}),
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

  // * what the resolvers are given, the application's own
  if (served.length > 0 || answering.length > 0) {
    files.set(
      'src/dependencies.ts',
      [
        "// The application's own: what every resolver is given, made in main.",
        '',
        '/** What the resolvers are given. Add a client, a database, a store. */',
        'export interface IDependencies {}',
        '',
      ].join('\n')
    );
  }

  // * the resolvers, over the dependencies and what the service sends
  if (project.layout === 'file' && served.length > 0) {
    files.set(
      'src/resolvers.ts',
      [
        "// The resolvers of each service this server answers, over the application's dependencies and what",
        '// the service sends: `notify`, and `to`, `toEach` and `toOthers`, which name the connections it',
        `// sends to.${
          served.some((service) => {
            return leavesOf(project, service.resolved);
          })
            ? ' Each fails its call until it is written.'
            : ''
        }`,
        '',
        ...served.map((service) => {
          return `import type { ${service.name}Outbound, ${service.name}Resolvers, ${service.name}ServerOptions } from '${moduleOf(service, { out: project.out, depth: 0 })}';`;
        }),
        "import type { IDependencies } from './dependencies.ts';",
        ...served.flatMap((service) => {
          return [
            '',
            ...serverOptionsOf(service),
            '',
            `/** The resolvers of ${service.name}. */`,
            `export const ${keyOf(service)}ResolversOf = (_dependencies: IDependencies, _${givenOf(service)}: ${service.name}Outbound): ${service.name}Resolvers => {`,
            '  return {',
            ...service.resolved.flatMap((procedure) => {
              return joined(`    ${procedure.procedureName}: `, {
                lines: resolverOf(procedure, {
                  own: project.own,
                  given: givenOf(service),
                  indent: '    ',
                }),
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

  // * the commands' resolvers, over the dependencies and the service's client class
  if (project.layout === 'file' && answering.length > 0) {
    files.set(
      'src/commands.ts',
      [
        "// The resolvers of each command a server asks of this client, over the application's dependencies",
        `// and the service's client class.${
          answering.some((service) => {
            return leavesOf(project, service.commands);
          })
            ? ' Each fails its call until it is written.'
            : ''
        }`,
        '',
        ...answering.map((service) => {
          return `import type { ${service.name}Client, ${service.name}CommandResolvers } from '${moduleOf(service, { out: project.out, depth: 0 })}';`;
        }),
        "import type { IDependencies } from './dependencies.ts';",
        ...answering.flatMap((service) => {
          return [
            '',
            `/** The resolvers of ${service.name}'s commands. */`,
            `export const ${keyOf(service)}CommandsOf = (_dependencies: IDependencies, _${givenOf(service)}: ${service.name}Client): ${service.name}CommandResolvers => {`,
            '  return {',
            ...service.commands.flatMap((procedure) => {
              return joined(`    ${procedure.procedureName}: `, {
                lines: resolverOf(procedure, {
                  own: project.own,
                  given: givenOf(service),
                  indent: '    ',
                }),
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

  // * a file a procedure, in a folder of the service's name; its index beside the folder, so no
  // procedure takes its file
  if (project.layout === 'procedure') {
    for (const { folder, services, record, given, ofRecord } of [
      {
        folder: 'src/resolvers',
        services: served,
        record: 'Resolvers',
        given: 'Outbound',
        ofRecord: 'ResolversOf',
      },
      {
        folder: 'src/commands',
        services: answering,
        record: 'CommandResolvers',
        given: 'Client',
        ofRecord: 'CommandsOf',
      },
    ] as const) {
      const commands = given === 'Client';

      for (const service of services) {
        const key = keyOf(service);
        const definers = `${lowerFirst(service.name)}Definers`;
        const procedures = commands ? service.commands : service.resolved;
        const module = moduleOf(service, { out: project.out, depth: 1 });
        const what = commands ? `${service.name}'s commands` : service.name;

        for (const procedure of procedures) {
          const { procedureName } = procedure;

          files.set(
            `${folder}/${key}/${kebabOf(procedureName)}.ts`,
            [
              `// The resolver of ${service.name}'s ${commands ? 'command ' : ''}${procedureName}.`,
              '',
              `import { ${definers} } from '${moduleOf(service, { out: project.out, depth: 2 })}';`,
              "import type { IDependencies } from '../../dependencies.ts';",
              '',
              `export const ${constantOf(service, procedure)} = ${definers}<IDependencies>().${procedureName}((_dependencies, _${givenOf(service)}) => {`,
              ...joined('  return ', {
                lines: resolverOf(procedure, {
                  own: project.own,
                  given: givenOf(service),
                  indent: '  ',
                }),
                tail: ';',
              }),
              '});',
              '',
            ].join('\n')
          );
        }

        files.set(
          `${folder}/${key}.ts`,
          [
            `// The resolvers of ${what}, a file a procedure: the return type refuses one left out.`,
            '',
            `import type { ${[
              `${service.name}${given}`,
              `${service.name}${record}`,
              ...(commands ? [] : [`${service.name}ServerOptions`]),
            ].join(', ')} } from '${module}';`,
            "import type { IDependencies } from '../dependencies.ts';",
            ...procedures.map((procedure) => {
              return `import { ${constantOf(service, procedure)} } from './${key}/${kebabOf(procedure.procedureName)}.ts';`;
            }),
            '',
            ...(commands ? [] : [...serverOptionsOf(service), '']),
            `/** The resolvers of ${what}. */`,
            `export const ${key}${ofRecord} = (${procedures.length === 0 ? '_' : ''}dependencies: IDependencies, ${procedures.length === 0 ? '_' : ''}${givenOf(service)}: ${service.name}${given}): ${service.name}${record} => {`,
            ...(procedures.length === 0
              ? ['  return {};']
              : [
                  '  return {',
                  ...procedures.map((procedure) => {
                    return `    ${procedure.procedureName}: ${constantOf(service, procedure)}(dependencies, ${givenOf(service)}),`;
                  }),
                  '  };',
                ]),
            '};',
            '',
          ].join('\n')
        );
      }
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
        `import { errorLineOf, escapedOf } from '${DEFAULT_RUNTIME}';`,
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
        ...calling.flatMap((service) => {
          const key = keyOf(service);

          return [
            '',
            `/** Calls each procedure of ${service.name} once, and prints what it answered. */`,
            `export const call${service.name} = async (${key}: ${service.name}Client): Promise<void> => {`,
            ...service.calls.flatMap((procedure) => {
              return [
                '  try {',
                `    say(\`${procedure.procedureName}: \${shown(await ${key}.${procedure.procedureName}(${requestOf(procedure, project.own)}))}\`);`,
                '  } catch (error) {',
                `    say(\`${procedure.procedureName}: \${errorLineOf(error)}\`);`,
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
                  '    });',
                  '  } catch (error) {',
                  `    say(\`${procedure.procedureName} notifies: \${errorLineOf(error)}\`);`,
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
    const key = keyOf(service);
    const given = givenOf(service);

    return [
      `    ${key}: {`,
      ...(service.serving
        ? [
            '      // given the server once it is made: its `sessions` are for a resolver that signs a caller in',
            '      server: (_server) => {',
            '        const dependencies: IDependencies = {};',
            '',
            '        return {',
            `          options: ${key}ServerOptionsOf(dependencies),`,
            ...(service.resolved.length > 0
              ? [
                  `          resolvers: (${given}) => {`,
                  `            return ${key}ResolversOf(dependencies, ${given});`,
                  '          },',
                ]
              : []),
            '        };',
            '      },',
          ]
        : []),
      ...(service.calling && service.commands.length > 0
        ? [
            `      commands: (${given}) => {`,
            `        return ${key}CommandsOf(commandDependencies, ${given});`,
            '      },',
          ]
        : []),
      '    },',
    ];
  });
  const sockets = server.filter((transport) => {
    return !isBrokerKind(transport.kind);
  });
  const brokers = brokerKindsOf(project);
  const listening = sockets.length > 0 || project.gateway;
  // the functions main takes of each side's resolvers, from one file or from each service's index
  const sideImports = (
    services: readonly IPlannedService[],
    details: { readonly file: string; readonly namesOf: (service: IPlannedService) => string[] }
  ): string[] => {
    const { file, namesOf } = details;

    if (services.length === 0) {
      return [];
    }

    return project.layout === 'file'
      ? [`import { ${services.flatMap(namesOf).join(', ')} } from './${file}.ts';`]
      : services.map((service) => {
          return `import { ${namesOf(service).join(', ')} } from './${file}/${keyOf(service)}.ts';`;
        });
  };
  const imports = [
    ...(holds(client, 'websocket') ? ["import { WebSocket } from 'ws';"] : []),
    `import { errorLineOf } from '${DEFAULT_RUNTIME}';`,
    `import { createWiring } from '../${project.out}/bead_wiring.ts';`,
    ...(calling.length > 0
      ? [
          `import { ${calling
            .map((service) => {
              return `call${service.name}`;
            })
            .join(', ')} } from './calls.ts';`,
        ]
      : []),
    ...sideImports(answering, {
      file: 'commands',
      namesOf: (service) => {
        return [`${keyOf(service)}CommandsOf`];
      },
    }),
    ...(served.length > 0 || answering.length > 0
      ? ["import type { IDependencies } from './dependencies.ts';"]
      : []),
    ...sideImports(served, {
      file: 'resolvers',
      namesOf: (service) => {
        return [
          ...(service.resolved.length > 0 ? [`${keyOf(service)}ResolversOf`] : []),
          `${keyOf(service)}ServerOptionsOf`,
        ];
      },
    }),
  ];

  // what main does once each report is heard: the start, its addresses printed, then the calls
  const started = [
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
        return `await call${service.name}(wiring.clients.${transport.key}.${keyOf(service)});`;
      });
    }),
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
      '  const given = env[name] ?? String(fallback);',
      '  const port = Number(given);',
      '',
      "  // digits alone: Number would take '0x50', '8e3' and ' 80 '",
      '  if (!/^\\d+$/u.test(given) || port < 1 || port > 65_535) {',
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
      "// * the run: its last error a line, under the project's name, then exit 1 once it is out",
      'try {',
      ...indented('  ', [
        ...(answering.length > 0
          ? [
              "// what the commands' resolvers are given, made once for every client",
              'const commandDependencies: IDependencies = {};',
            ]
          : []),
        `await using wiring = createWiring${server.length > 0 ? '<unknown>' : ''}({`,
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
              '      gateway: {},',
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
            `  process.stderr.write(\`${transport.key}: \${errorLineOf(error)}\\n\`);`,
            '});',
          ];
        }),
        ...client.flatMap((transport) => {
          return [
            `wiring.clients.${transport.key}.client.transport.on('error', (error) => {`,
            `  process.stderr.write(\`${transport.key}: \${errorLineOf(error)}\\n\`);`,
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
              `  process.stderr.write(\`${kind} client participant: \${errorLineOf(error)}\\n\`);`,
              '});',
            ];
          }),
        ...(client.length > 0 ? [''] : []),
        ...(server.length > 0
          ? [
              "// * the server's router reports, its transport's errors and refusals, and the gateway's",
              "wiring.server.router.on('error', (error, connectionHandle) => {",
              "  process.stderr.write(`${String(connectionHandle ?? 'no connection')}: ${errorLineOf(error)}\\n`);",
              '});',
              "wiring.server.transport.on('error', (error, connectionHandle) => {",
              "  process.stderr.write(`${connectionHandle ?? 'no connection'}: ${errorLineOf(error)}\\n`);",
              '});',
              "wiring.server.transport.on('refusal', ({ reason, status }) => {",
              '  process.stderr.write(`refused ${String(status)} ${reason}\\n`);',
              '});',
              ...(project.gateway
                ? [
                    "wiring.gateway.on('error', (error) => {",
                    '  process.stderr.write(`gateway: ${errorLineOf(error)}\\n`);',
                    '});',
                  ]
                : []),
              '',
            ]
          : []),
        ...(server.length > 0
          ? [
              '// * served until SIGINT or SIGTERM, each heard from here on, the start and the calls among it',
              'const stopping = new Promise<void>((resolve) => {',
              "  process.on('SIGINT', () => {",
              '    resolve();',
              '  });',
              "  process.on('SIGTERM', () => {",
              '    resolve();',
              '  });',
              '});',
              '',
            ]
          : []),
        // * the start and the calls, raced against the signal where a server serves
        ...(server.length > 0
          ? [
              'const serving = async (): Promise<void> => {',
              ...indented('  ', [...started, 'await stopping;']),
              '};',
              '',
              '// ! the first of the two: a call its peer never answers keeps no signal waiting',
              'await Promise.race([serving(), stopping]);',
            ]
          : started),
        '// * stopped as it goes out of scope, after a start that failed among them',
      ]),
      '} catch (error) {',
      '  // where the stop failed too, why the run did',
      '  const reason: unknown = error instanceof SuppressedError ? error.suppressed : error;',
      '',
      `  process.stderr.write(\`${project.name}: \${errorLineOf(reason)}\\n\`, () => {`,
      '    process.exit(1);',
      '  });',
      '}',
      '',
      ...(server.length > 0
        ? [
            '// ! a name being looked up holds the process until its resolver answers, and nothing here can end',
            '// it: once the wiring has stopped, a second signal does, by its default action',
            "process.removeAllListeners('SIGINT');",
            "process.removeAllListeners('SIGTERM');",
            '',
          ]
        : []),
    ].join('\n')
  );

  return files;
};
