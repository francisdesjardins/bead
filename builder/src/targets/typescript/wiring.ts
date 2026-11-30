// ── Wiring ────────────────────────────────────────────────────────────────────

// What the TypeScript target prints for an output with `wiring` (decision 0058): one
// `bead_wiring.ts` at the output's root, `createWiring`. It makes each server transport by its
// kind's factory, the caller's options given with the procedures `bead_served.ts` gives its key;
// joins them (spec 15.14); makes the server and each service's server class, registers each
// resolver of the service's record, one line a procedure, and offers it; then makes one client a
// client transport, each service's client class over it, its command resolvers registered from
// its record. `start` starts each server transport in their order, then connects each client;
// `stop` runs in reverse. Every decision is an option: no port, host, TLS, credential or limit is
// the wiring's. Its options are records whose every member is required, so a transport or a
// resolver added to the contract stops `main` compiling until it is given (TS2741). The wiring is
// written over WebSocket; `config.ts` refuses another kind first (WIRING_KIND_AHEAD).

// dependencies

import type { GeneratedFile, Printable } from '@bufbuild/protoplugin';

import { InputError } from '../../diagnostics.ts';
import type { IServiceEntry } from '../../model/blueprint.ts';
import type { IWiredTransport, IWiringCut } from '../../model/selection.ts';
import { lowerFirst, upperFirst } from '../names.ts';
import { CONTRACT_DIRECTIVE } from './templates.ts';

// types

/** What the wiring is printed with. */
export interface IWiringTemplateOptions {
  /** The services the output holds, in the blueprint's order. */
  readonly services: readonly IServiceEntry[];
  /** The procedures each service's server class holds, by its name; none, no server. */
  readonly served: ReadonlyMap<string, ReadonlySet<string>> | undefined;
  /** The procedures each service's client class holds, by its name; none, no client. */
  readonly called: ReadonlyMap<string, ReadonlySet<string>> | undefined;
  /** The transports it makes. */
  readonly wiring: IWiringCut;
  /** The module the output imports the service layer from, as `f.import` takes it. */
  readonly runtime: string;
  /** The module each service's classes are imported from, as `f.import` takes it. */
  readonly serviceModuleOf: (service: IServiceEntry) => string;
  /** The module of the procedures each transport takes, as `f.import` takes it. */
  readonly servedModule: string;
}

// a service as the wiring holds it: its key, and what each side of it holds
interface IWired {
  readonly service: IServiceEntry;
  readonly key: string;
  readonly served: boolean;
  readonly resolved: readonly string[];
  readonly called: boolean;
  readonly commands: readonly string[];
}

// constants

/** The file an output with `wiring` writes it in, at its root. */
export const WIRING_FILE = 'bead_wiring.ts';

// the service layer's subpath, which a package's runtime ends in
const SERVICE_SUBPATH = '/service';

// helpers

// the package's module `name`, beside its service layer
const packageModuleOf = (runtime: string, name: string): string => {
  if (!runtime.endsWith(SERVICE_SUBPATH) || runtime.startsWith('.')) {
    throw new InputError(
      `wiring imports the package's transports and server beside its service layer: runtime names the package's ${SERVICE_SUBPATH}, as it does by default, not ${runtime}`
    );
  }

  return `${runtime.slice(0, -SERVICE_SUBPATH.length)}/${name}`;
};

// the services the output holds, each with what its sides hold
const wiredOf = (options: IWiringTemplateOptions): readonly IWired[] => {
  return options.services.map((service) => {
    const served = options.served?.get(service.serviceName);
    const called = options.called?.get(service.serviceName);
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
      service,
      key: lowerFirst(service.serviceName),
      served: served !== undefined && served.size > 0,
      resolved: of(served, false),
      called: called !== undefined && called.size > 0,
      commands: of(called, true),
    };
  });
};

// definition

/** Prints `bead_wiring.ts`: its options, what it gives, `createWiring` and the contract. */
export const printWiring = (f: GeneratedFile, options: IWiringTemplateOptions): void => {
  const { runtime, wiring } = options;
  const wired = wiredOf(options);
  const servers = wiring.server ?? [];
  const clients = wiring.client ?? [];
  const serving = wiring.server !== undefined;
  const calling = wiring.client !== undefined;
  // a symbol of the package's module `name`, or of `service`'s module; a type where `typeOnly`
  const fromPackage = (
    symbol: string,
    name: string,
    details: { readonly typeOnly?: boolean } = {}
  ): Printable => {
    return f.import(symbol, packageModuleOf(runtime, name), details.typeOnly === true);
  };
  const fromService = (
    symbol: string,
    service: IServiceEntry,
    details: { readonly typeOnly?: boolean } = {}
  ): Printable => {
    return f.import(symbol, options.serviceModuleOf(service), details.typeOnly === true);
  };
  const names = wired
    .map(({ service }) => {
      return service.serviceName;
    })
    .join(', ');
  const kindOf = (transport: IWiredTransport): string => {
    return transport.kind;
  };

  // * the options: a record of services and a record of transports, every member required
  f.print(
    f.jsDoc(
      `What the wiring of ${names} is given: each service's options and resolvers, and each transport's options, every member required (decision 0058).`
    )
  );
  // the data a session keeps, a server's alone
  const data = serving ? '<Data>' : '';

  f.print(f.export('interface', 'IWiringOptions'), `${data} {`);
  f.print(f.jsDoc('Each service, by its name.', '  '));
  f.print('  readonly services: {');

  for (const { service, key, served, resolved, called, commands } of wired) {
    const name = service.serviceName;

    f.print(f.jsDoc(`The service ${name}.`, '    '));
    f.print(`    readonly ${key}: {`);

    if (served && serving) {
      f.print(f.jsDoc("Its server class's options, its hooks among them.", '      '));
      f.print(
        '      readonly server: ',
        fromService(`${name}ServerOptions`, service, { typeOnly: true }),
        ';'
      );

      if (resolved.length > 0) {
        f.print(f.jsDoc('Its resolvers, made over its server class.', '      '));
        f.print(
          `      readonly resolvers: (${key}: `,
          fromService(`${name}Server`, service),
          '<Data>) => ',
          fromService(`${name}Resolvers`, service, { typeOnly: true }),
          ';'
        );
      }
    }

    if (called && calling) {
      if (commands.length > 0) {
        f.print(f.jsDoc("Its commands' resolvers, made over each client class.", '      '));
        f.print(
          `      readonly commands: (${key}: `,
          fromService(`${name}Client`, service),
          ') => ',
          fromService(`${name}CommandResolvers`, service, { typeOnly: true }),
          ';'
        );
      }

      f.print(f.jsDoc("Its client class's options: the windows of its notifications.", '      '));
      f.print(
        '      readonly client?: ',
        fromService(`${name}ClientOptions`, service, { typeOnly: true }),
        ';'
      );
    }

    f.print('    };');
  }

  f.print('  };');
  f.print(f.jsDoc('Each transport, by the key beadc.yaml gives it.', '  '));
  f.print('  readonly transports: {');

  if (serving) {
    f.print(f.jsDoc("The server's transports.", '    '));
    f.print('    readonly server: {');

    for (const transport of servers) {
      f.print(f.jsDoc(`The ${kindOf(transport)} transport ${transport.key}.`, '      '));
      f.print(`      readonly ${transport.key}: {`);
      f.print(f.jsDoc('Its options, but its procedures, which beadc.yaml gives.', '        '));
      f.print(
        '        readonly transport: Omit<',
        fromPackage('IWebSocketTransportServerOptions', 'websocket-transport-server', {
          typeOnly: true,
        }),
        ", 'procedures'>;"
      );
      f.print(f.jsDoc('Where it listens.', '        '));
      f.print(
        '        readonly start: ',
        fromPackage('ITransportServerStartOptions', 'transport-server', { typeOnly: true }),
        ';'
      );
      f.print('      };');
    }

    f.print('    };');
  }

  if (calling) {
    f.print(f.jsDoc("The client's transports, a client each.", '    '));
    f.print('    readonly client: {');

    for (const transport of clients) {
      f.print(f.jsDoc(`The ${kindOf(transport)} client ${transport.key}.`, '      '));
      f.print(`      readonly ${transport.key}: {`);
      f.print(
        f.jsDoc(
          "Its options, its transport's `WebSocket` among them: `ws`'s, which takes TLS and a credential.",
          '        '
        )
      );
      f.print(
        '        readonly client: ',
        fromPackage('IWebSocketClientOptions', 'websocket-client', { typeOnly: true }),
        ';'
      );
      f.print(f.jsDoc('Where it connects.', '        '));
      f.print(
        '        readonly connect: ',
        fromPackage('IWebSocketTransportClientConnectOptions', 'websocket-transport-client', {
          typeOnly: true,
        }),
        ';'
      );
      f.print('      };');
    }

    f.print('    };');
  }

  f.print('  };');
  f.print('}');

  // * what it gives: the addresses, nested as its options are, and the wiring itself
  if (serving) {
    f.print();
    f.print(f.jsDoc('The address each listener listens at: each server transport by its key.'));
    f.print(f.export('interface', 'IWiringAddresses'), ' {');
    f.print(f.jsDoc("The server's transports', by their keys.", '  '));
    f.print('  readonly server: {');

    for (const transport of servers) {
      f.print(
        `    readonly ${transport.key}: `,
        fromPackage('ITransportServerAddress', 'transport-server', { typeOnly: true }),
        ';'
      );
    }

    f.print('  };');
    f.print('}');
  }

  f.print();
  f.print(
    f.jsDoc(
      'The wiring: its server and each service offered on it, and each client with its services; `start` starts each server transport then connects each client, `stop` the reverse.'
    )
  );
  f.print(f.export('interface', 'IWiring'), `${data} extends AsyncDisposable {`);

  if (serving) {
    f.print(f.jsDoc('The server, over its transports joined.', '  '));
    f.print(
      '  readonly server: ',
      fromPackage('IServer', 'server', { typeOnly: true }),
      '<',
      fromPackage('IJoinedTransportServer', 'joined-transport-server', { typeOnly: true }),
      ', Data>;'
    );
    f.print(f.jsDoc('Each service offered on it, by its name.', '  '));
    f.print('  readonly services: {');

    for (const { service, key, served } of wired) {
      if (served) {
        f.print(
          `    readonly ${key}: `,
          fromService(`${service.serviceName}Server`, service),
          '<Data>;'
        );
      }
    }

    f.print('  };');
  }

  if (calling) {
    f.print(f.jsDoc('Each client, by its transport, and each service over it.', '  '));
    f.print('  readonly clients: {');

    for (const transport of clients) {
      f.print(`    readonly ${transport.key}: {`);
      f.print(
        '      readonly client: ',
        fromPackage('WebSocketClient', 'websocket-client', { typeOnly: true }),
        ';'
      );

      for (const { service, key, called } of wired) {
        if (called) {
          f.print(
            `      readonly ${key}: `,
            fromService(`${service.serviceName}Client`, service),
            ';'
          );
        }
      }

      f.print('    };');
    }

    f.print('  };');
  }

  f.print(
    f.jsDoc(
      serving
        ? 'Starts each server transport, then connects each client; gives each address.'
        : 'Connects each client.',
      '  '
    )
  );
  f.print(`  readonly start: () => Promise<${serving ? 'IWiringAddresses' : 'void'}>;`);
  f.print(
    f.jsDoc(
      'Disposes each client, then the server, which stops its transports: every part asked, whatever an earlier one did; then rejects with the first error any part gave.',
      '  '
    )
  );
  f.print('  readonly stop: () => Promise<void>;');
  f.print('}');

  // * the wiring: each factory called as it is, in order
  f.print();
  f.print(
    f.jsDoc(
      `Makes the wiring of ${names}: each transport by its kind's factory, the server and each service offered with its resolvers, and each client with its services.`
    )
  );
  f.print(
    f.export('const', 'createWiring'),
    serving
      ? ' = <Data = unknown>(options: IWiringOptions<Data>): IWiring<Data> => {'
      : ' = (options: IWiringOptions): IWiring => {'
  );
  f.print('  const { services, transports } = options;');

  if (serving) {
    for (const transport of servers) {
      f.print(
        `  const ${transport.key}Transport = `,
        fromPackage('createWebSocketTransportServer', 'websocket-transport-server'),
        '({'
      );
      f.print(`    ...transports.server.${transport.key}.transport,`);
      f.print(
        '    procedures: ',
        f.import('SERVED_PROCEDURES', options.servedModule),
        `.${transport.key},`
      );
      f.print('  });');
    }

    f.print(
      '  const server = ',
      fromPackage('createServer', 'server'),
      '<',
      fromPackage('IJoinedTransportServer', 'joined-transport-server', { typeOnly: true }),
      ', Data>({'
    );
    f.print(
      '    transport: ',
      fromPackage('joinTransports', 'joined-transport-server'),
      `([${servers
        .map((transport) => {
          return `${transport.key}Transport`;
        })
        .join(', ')}]),`
    );
    f.print('  });');

    for (const { service, key, served, resolved } of wired) {
      if (!served) {
        continue;
      }

      f.print();
      f.print(
        `  const ${key}Service = new `,
        fromService(`${service.serviceName}Server`, service),
        `<Data>(services.${key}.server);`
      );

      if (resolved.length > 0) {
        f.print(`  const ${key}Resolvers = services.${key}.resolvers(${key}Service);`);
        f.print();
        f.print('  // * one line a procedure: the compiler holds the record whole');

        for (const procedure of resolved) {
          f.print(`  ${key}Service.on('${procedure}', ${key}Resolvers.${procedure});`);
        }
      }

      f.print(`  ${key}Service.offer(server);`);
    }
  }

  for (const transport of clients) {
    f.print();
    f.print(
      `  const ${transport.key}Client = `,
      fromPackage('createWebSocketClient', 'websocket-client'),
      `(transports.client.${transport.key}.client);`
    );

    for (const { service, key, called, commands } of wired) {
      if (!called) {
        continue;
      }

      const held = `${transport.key}${upperFirst(key)}`;

      f.print(
        `  const ${held} = new `,
        fromService(`${service.serviceName}Client`, service),
        `(${transport.key}Client, services.${key}.client);`
      );

      if (commands.length > 0) {
        f.print(`  const ${held}Commands = services.${key}.commands(${held});`);
        f.print();

        for (const procedure of commands) {
          f.print(`  ${held}.on('${procedure}', ${held}Commands.${procedure});`);
        }
      }
    }
  }

  f.print();
  f.print(`  const start = async (): Promise<${serving ? 'IWiringAddresses' : 'void'}> => {`);

  for (const transport of servers) {
    f.print(
      `    const ${transport.key}Address = await ${transport.key}Transport.start(transports.server.${transport.key}.start);`
    );
  }

  for (const transport of clients) {
    f.print(
      `    await ${transport.key}Client.connect(transports.client.${transport.key}.connect);`
    );
  }

  if (serving) {
    f.print();
    f.print(
      `    return { server: { ${servers
        .map((transport) => {
          return `${transport.key}: ${transport.key}Address`;
        })
        .join(', ')} } };`
    );
  }

  f.print('  };');
  f.print(
    '  // ! every part is asked, whatever an earlier one did: a part that refuses leaves none running'
  );
  f.print('  const stop = async (): Promise<void> => {');
  f.print('    const parts: readonly AsyncDisposable[] = [');

  for (const transport of [...clients].reverse()) {
    f.print(`      ${transport.key}Client,`);
  }

  if (serving) {
    f.print('      server,');
  }

  f.print('    ];');
  f.print('    const errors: unknown[] = [];');
  f.print();
  f.print('    for (const part of parts) {');
  f.print('      try {');
  f.print('        await part[Symbol.asyncDispose]();');
  f.print('      } catch (error) {');
  f.print('        errors.push(error);');
  f.print('      }');
  f.print('    }');
  f.print();
  f.print('    if (errors.length > 0) {');
  f.print('      throw errors[0];');
  f.print('    }');
  f.print('  };');
  f.print();
  f.print('  return {');

  if (serving) {
    f.print('    server,');
    f.print(
      `    services: { ${wired
        .filter(({ served }) => {
          return served;
        })
        .map(({ key }) => {
          return `${key}: ${key}Service`;
        })
        .join(', ')} },`
    );
  }

  if (calling) {
    f.print('    clients: {');

    for (const transport of clients) {
      f.print(
        `      ${transport.key}: { client: ${transport.key}Client${wired
          .filter(({ called }) => {
            return called;
          })
          .map(({ key }) => {
            return `, ${key}: ${transport.key}${upperFirst(key)}`;
          })
          .join('')} },`
      );
    }

    f.print('    },');
  }

  f.print('    start,');
  f.print('    stop,');
  f.print('    [Symbol.asyncDispose]: stop,');
  f.print('  };');
  f.print('};');
  f.print();
  f.print(
    '// the contract with the runtime this file needs: an older runtime lacks the constant, and fails here'
  );
  f.print(CONTRACT_DIRECTIVE);
  f.print('void ', f.import('GENERATED_CODE_SUPPORTS_VERSION_9', runtime), ';');
};
