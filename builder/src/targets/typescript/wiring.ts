// ── Wiring ────────────────────────────────────────────────────────────────────

// What the TypeScript target prints for an output with `wiring` (decision 0058): one
// `bead_wiring.ts` at the output's root, `createWiring`. It makes each server transport that
// listens, WebSocket or HTTP, by its kind's factory, the caller's options given with the procedures
// `bead_served.ts` gives its key; each broker kind's links, one participant a side, and one server
// transport a kind, each of its keys one of its names; joins them, with the in-memory transport a
// gateway takes (spec 15.14); makes the server, asks each service what it offers by its function of
// that server, makes its server class of the options given, registers each resolver of the record
// made over what the class sends, one line a procedure, and offers it; makes the gateway over the
// in-memory transport; then makes one client a client key, each service's client class over it,
// its command resolvers registered from its record. `start` starts each part in that order; `stop`
// disposes each part, whatever an earlier one did, then rejects with the first error. Every
// decision is an option: no port, host, TLS, credential, name or limit is the wiring's. Its
// `report`, where main gives one, hears each part that reports; without it, nothing listens. Its
// services and transports are records whose every member is required, so a transport or a resolver
// added to the contract stops `main` compiling until it is given (TS2741).

// dependencies

import type { GeneratedFile, Printable } from '@bufbuild/protoplugin';

import { InputError } from '../../diagnostics.ts';
import type { IServiceEntry } from '../../model/blueprint.ts';
import { type BrokerKind, isBrokerKind, type SocketKind } from '../../model/selection.ts';
import type { IWiringModel } from '../../model/wiring.ts';
import { localsOf, typescriptServiceKeyOf, upperFirst } from '../names.ts';
import { clientPartOf, participantPartOf, reportDocOf } from '../wiring-reports.ts';
import { CONTRACT_DIRECTIVE } from './templates.ts';

// types

/** What the wiring is printed with. */
export interface IWiringTemplateOptions {
  /** What it makes. */
  readonly model: IWiringModel;
  /** The module the output imports the service layer from, as `f.import` takes it. */
  readonly runtime: string;
  /** The module each service's classes are imported from, as `f.import` takes it. */
  readonly serviceModuleOf: (service: IServiceEntry) => string;
  /** The module of the procedures each transport takes, as `f.import` takes it. */
  readonly servedModule: string;
  /** The module of the gateway's routes, its document and its problem types, as `f.import` takes it. */
  readonly httpModule: string;
}

// what a kind of transport that listens, or of a client over a socket, is made by
interface ISocketKind {
  readonly name: string;
  readonly server: { readonly options: string; readonly factory: string; readonly module: string };
  readonly client: {
    readonly options: string;
    readonly type: string;
    readonly factory: string;
    readonly module: string;
    readonly summary: string;
  };
  readonly connect: { readonly options: string; readonly module: string };
}

// constants

/** The file an output with `wiring` writes it in, at its root. */
export const WIRING_FILE = 'bead_wiring.ts';

// the service layer's subpath, which a package's runtime ends in
const SERVICE_SUBPATH = '/service';

const SOCKETS: Readonly<Record<SocketKind, ISocketKind>> = Object.freeze({
  websocket: {
    name: 'WebSocket',
    server: {
      options: 'IWebSocketTransportServerOptions',
      factory: 'createWebSocketTransportServer',
      module: 'websocket-transport-server',
    },
    client: {
      options: 'IWebSocketClientOptions',
      type: 'WebSocketClient',
      factory: 'createWebSocketClient',
      module: 'websocket-client',
      summary:
        "Its options, its transport's `WebSocket` among them: `ws`'s, which takes TLS and a credential.",
    },
    connect: {
      options: 'IWebSocketTransportClientConnectOptions',
      module: 'websocket-transport-client',
    },
  },
  http: {
    name: 'HTTP',
    server: {
      options: 'IHTTPTransportServerOptions',
      factory: 'createHTTPTransportServer',
      module: 'http-transport-server',
    },
    client: {
      options: 'IHTTPClientOptions',
      type: 'HTTPClient',
      factory: 'createHTTPClient',
      module: 'http-client',
      summary: 'Its options: its transport, its limits and its credential.',
    },
    connect: { options: 'IHTTPTransportClientConnectOptions', module: 'http-transport-client' },
  },
});

// each broker kind: its records' and its adapter's names
const BROKERS: Readonly<Record<BrokerKind, { readonly type: string; readonly module: string }>> =
  Object.freeze({
    mqtt: { type: 'Mqtt', module: 'mqtt-broker-adapter' },
    amqp: { type: 'Amqp', module: 'amqp-broker-adapter' },
  });

// what `createWiring` binds or imports by itself, and a key or a service's name may spell
const BOUND: readonly string[] = Object.freeze([
  'attachReporter',
  'createClient',
  'createServer',
  'gateway',
  'joinTransports',
  'memory',
  'options',
  'report',
  'reporterOf',
  'server',
  'services',
  'start',
  'stop',
  'transports',
  ...Object.values(SOCKETS).flatMap(({ client, server }) => {
    return [client.factory, server.factory];
  }),
  ...Object.keys(BROKERS).flatMap((kind) => {
    return [`${kind}ServerParticipant`, `${kind}ClientParticipant`, `${kind}TransportForBroker`];
  }),
]);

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

// definition

/** Prints `bead_wiring.ts`: its options, what it gives, `createWiring` and the contract. */
export const printWiring = (f: GeneratedFile, options: IWiringTemplateOptions): void => {
  const { runtime, model } = options;
  const {
    serving,
    calling,
    listening,
    serverTransports: servers,
    clientTransports: clients,
  } = model;
  const wired = model.services.map((each) => {
    return { ...each, key: typescriptServiceKeyOf(each.service.serviceName) };
  });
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
  const named = wired
    .map(({ service }) => {
      return service.serviceName;
    })
    .join(', ');
  // a server of no procedure offers no service
  const names = named === '' ? 'no service' : named;
  // ! the session's data, a type parameter only where a service's function of the server reads it:
  // an unused one fails a consumer's `noUnusedParameters`
  const offering = wired.some(({ server }) => {
    return server !== undefined;
  });

  // * the records a key of a broker kind, a broker kind's links and the gateway take
  if (model.brokerServers.length > 0) {
    f.print(f.jsDoc('A key of a broker kind on the server: the name its broker serves it as.'));
    f.print(f.export('interface', 'IWiringBrokerName'), ' {');
    f.print(f.jsDoc('The name, a token (spec 15.16).', '  '));
    f.print('  readonly name: string;');
    f.print('}');
    f.print();
  }

  if (model.brokerClients.length > 0) {
    f.print(
      f.jsDoc(
        "A client over a broker kind's link: its client's options, its transport's, and the name it connects to."
      )
    );
    f.print(f.export('interface', 'IWiringBrokerClient'), ' {');
    f.print(f.jsDoc("Its client's options: its credential and its limits.", '  '));
    f.print(
      '  readonly client?: ',
      fromPackage('IClientOptions', 'client', { typeOnly: true }),
      ';'
    );
    f.print(f.jsDoc("Its transport's options.", '  '));
    f.print(
      '  readonly transport?: ',
      fromPackage('IBrokerTransportClientOptions', 'broker-transport-client', { typeOnly: true }),
      ';'
    );
    f.print(f.jsDoc('Where it connects: `server`, the name it calls.', '  '));
    f.print(
      '  readonly connect: ',
      fromPackage('IBrokerTransportClientConnectOptions', 'broker-transport-client', {
        typeOnly: true,
      }),
      ';'
    );
    f.print('}');
    f.print();
  }

  for (const { kind, name, server, client } of model.brokers) {
    const { type, module } = BROKERS[kind];
    const link = (side: 'Server' | 'Client'): void => {
      f.print(
        f.jsDoc(
          side === 'Server'
            ? `The server's link to an ${name} broker: one participant, one transport serving each ${kind} key as a name.`
            : `The client's link to an ${name} broker: one participant, a client over it for each ${kind} key.`
        )
      );
      f.print(f.export('interface', `IWiring${type}${side}`), ' {');
      f.print(
        f.jsDoc("Its adapter's options: the broker's URL, the user, its password, TLS.", '  ')
      );
      f.print(
        '  readonly adapter: ',
        fromPackage(`I${type}BrokerAdapterOptions`, module, { typeOnly: true }),
        ';'
      );
      f.print(f.jsDoc("Its participant's options, but its adapter.", '  '));
      f.print(
        '  readonly participant?: Omit<',
        fromPackage('IBrokerParticipantOptions', 'broker-participant', { typeOnly: true }),
        ", 'adapter'>;"
      );

      if (side === 'Server') {
        f.print(
          f.jsDoc(
            "Its transport's options, but its names and procedures, which the keys give.",
            '  '
          )
        );
        f.print(
          '  readonly transport?: Omit<',
          fromPackage('IBrokerTransportServerOptions', 'broker-transport-server', {
            typeOnly: true,
          }),
          ", 'names' | 'procedures' | 'proceduresByName'>;"
        );
      }

      f.print('}');
      f.print();
    };

    if (server) {
      link('Server');
    }

    if (client) {
      link('Client');
    }
  }

  if (model.gateway) {
    f.print(
      f.jsDoc('The gateway: its options, but what the wiring gives it, and where it listens.')
    );
    f.print(f.export('interface', 'IWiringGateway'), ' {');
    f.print(
      f.jsDoc(
        'Its options, but its transport, its routes, its document and its problem types.',
        '  '
      )
    );
    f.print(
      '  readonly gateway: Omit<',
      fromPackage('IHTTPGatewayOptions', 'http-gateway', { typeOnly: true }),
      ", 'document' | 'problemTypes' | 'routes' | 'transport'>;"
    );
    f.print(f.jsDoc('Where it listens.', '  '));
    f.print(
      '  readonly start: ',
      fromPackage('IHTTPGatewayStartOptions', 'http-gateway', { typeOnly: true }),
      ';'
    );
    f.print('}');
    f.print();
  }

  // * the options: required services and transports, and the server's optional native options
  f.print(
    f.jsDoc(
      `What the wiring of ${names} is given: what each service offers, and each transport's options (decision 0058).`
    )
  );
  f.print(f.export('interface', 'IWiringOptions'), offering ? '<Data = unknown> {' : ' {');
  if (serving) {
    // * what the server's options reach, and what stays each transport's own; over HTTP, the
    // whole envelope's settings
    const reach = [
      "The server's options: its credentials, its limits, its registry and its timeouts among them.",
      "Its limits bound its router alone. Each socket transport's message, body, outbox and unsent bounds,",
      "the exchanges an HTTP connection may hold waiting, and the gateway's limits, body bound and unsent",
      "bound are that part's own options, which main sets beside them.",
    ];
    const http = [
      'HTTP carries no transfer, so over HTTP the router takes a request and sends an answer whole up',
      'to its chunk alone, 1 MiB by default. To carry more over HTTP, main raises the chunk to the',
      "envelope's bound and the window to twice the chunk, as the HTTP facade does, and sets every",
      "client of the wiring's other transports alike (spec 12.2).",
    ];

    f.print(
      f.jsDoc(
        [...reach, ...(model.serverSocketKinds.includes('http') ? ['', ...http] : [])].join('\n'),
        '  '
      )
    );
    f.print(
      '  readonly server?: Omit<',
      fromPackage('IServerOptions', 'server', { typeOnly: true }),
      ", 'clock'>;"
    );
  }
  f.print(f.jsDoc(reportDocOf(model).join('\n'), '  '));
  f.print(
    '  readonly report?: (report: ',
    fromPackage('IPartReport', 'service', { typeOnly: true }),
    ') => void;'
  );
  f.print(f.jsDoc('Each service, by its name.', '  '));
  f.print('  readonly services: {');

  for (const { service, key, server, client } of wired) {
    const name = service.serviceName;

    f.print(f.jsDoc(`The service ${name}.`, '    '));
    f.print(`    readonly ${key}: {`);

    if (server !== undefined) {
      f.print(
        f.jsDoc(
          'What it offers, asked once the server is made: its dependencies are made there, of its sessions where a resolver signs a caller in.',
          '      '
        )
      );
      f.print(
        '      readonly server: (server: ',
        fromPackage('IServer', 'server', { typeOnly: true }),
        '<',
        fromPackage('IJoinedTransportServer', 'joined-transport-server', { typeOnly: true }),
        ', Data>) => {'
      );
      f.print(f.jsDoc("Its server class's options, its hooks among them.", '        '));
      f.print(
        '        readonly options: ',
        fromService(`${name}ServerOptions`, service, { typeOnly: true }),
        ';'
      );

      if (server.answered.length > 0) {
        f.print(f.jsDoc('Its resolvers, made over what it sends.', '        '));
        f.print(
          `        readonly resolvers: (${key}: `,
          fromService(`${name}Outbound`, service, { typeOnly: true }),
          ') => ',
          fromService(`${name}Resolvers`, service, { typeOnly: true }),
          ';'
        );
      }

      f.print('      };');
    }

    if (client !== undefined) {
      if (client.commands.length > 0) {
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
  f.print(
    f.jsDoc(
      "Each transport, by the key beadc.yaml gives it; each broker kind's links, and the gateway.",
      '  '
    )
  );
  f.print('  readonly transports: {');

  if (serving) {
    f.print(f.jsDoc("The server's transports, by their keys.", '    '));
    f.print('    readonly server: {');

    for (const transport of servers) {
      if (isBrokerKind(transport.kind)) {
        f.print(f.jsDoc(`The ${transport.kind} name ${transport.key}.`, '      '));
        f.print(`      readonly ${transport.key}: IWiringBrokerName;`);

        continue;
      }

      const socket = SOCKETS[transport.kind];

      f.print(f.jsDoc(`The ${transport.kind} transport ${transport.key}.`, '      '));
      f.print(`      readonly ${transport.key}: {`);
      f.print(f.jsDoc('Its options, but its procedures, which beadc.yaml gives.', '        '));
      f.print(
        '        readonly transport?: Omit<',
        fromPackage(socket.server.options, socket.server.module, { typeOnly: true }),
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
    f.print(f.jsDoc("The client's transports, a client each, by their keys.", '    '));
    f.print('    readonly client: {');

    for (const transport of clients) {
      if (isBrokerKind(transport.kind)) {
        f.print(f.jsDoc(`The ${transport.kind} client ${transport.key}.`, '      '));
        f.print(`      readonly ${transport.key}: IWiringBrokerClient;`);

        continue;
      }

      const socket = SOCKETS[transport.kind];

      f.print(f.jsDoc(`The ${transport.kind} client ${transport.key}.`, '      '));
      f.print(`      readonly ${transport.key}: {`);
      f.print(f.jsDoc(socket.client.summary, '        '));
      f.print(
        '        readonly client?: ',
        fromPackage(socket.client.options, socket.client.module, { typeOnly: true }),
        ';'
      );
      f.print(f.jsDoc('Where it connects.', '        '));
      f.print(
        '        readonly connect: ',
        fromPackage(socket.connect.options, socket.connect.module, { typeOnly: true }),
        ';'
      );
      f.print('      };');
    }

    f.print('    };');
  }

  if (model.brokers.length > 0) {
    f.print(f.jsDoc("Each broker kind's links, one a side: what its keys share.", '    '));
    f.print('    readonly brokers: {');

    for (const { kind, name, server, client } of model.brokers) {
      const { type } = BROKERS[kind];

      f.print(f.jsDoc(`${name}'s links.`, '      '));
      f.print(`      readonly ${kind}: {`);

      if (server) {
        f.print(`        readonly server: IWiring${type}Server;`);
      }

      if (client) {
        f.print(`        readonly client: IWiring${type}Client;`);
      }

      f.print('      };');
    }

    f.print('    };');
  }

  if (model.gateway) {
    f.print(
      f.jsDoc(
        'The gateway, on the in-memory transport the server takes beside the others (spec 15.14).',
        '    '
      )
    );
    f.print('    readonly gateway: IWiringGateway;');
  }

  f.print('  };');
  f.print('}');

  // * what it gives: the addresses, nested as its options are, and the wiring itself
  if (listening) {
    f.print();
    f.print(
      f.jsDoc(
        model.gateway
          ? 'The address each listener listens at: each server transport by its key, and the gateway.'
          : 'The address each listener listens at: each server transport by its key.'
      )
    );
    f.print(f.export('interface', 'IWiringAddresses'), ' {');

    if (model.sockets.length > 0) {
      f.print(f.jsDoc("The server's transports', by their keys.", '  '));
      f.print('  readonly server: {');

      for (const transport of model.sockets) {
        f.print(
          `    readonly ${transport.key}: `,
          fromPackage('ITransportServerAddress', 'transport-server', { typeOnly: true }),
          ';'
        );
      }

      f.print('  };');
    }

    if (model.gateway) {
      f.print(f.jsDoc("The gateway's.", '  '));
      f.print(
        '  readonly gateway: ',
        fromPackage('ITransportServerAddress', 'transport-server', { typeOnly: true }),
        ';'
      );
    }

    f.print('}');
  }

  const started = listening ? 'IWiringAddresses' : 'void';

  f.print();
  f.print(
    f.jsDoc(
      'The wiring: its server and each service offered on it, its gateway, and each client with its services; `start` starts each server transport, the gateway, then connects each client, `stop` the reverse.'
    )
  );
  // the data a session keeps, a server's alone
  f.print(f.export('interface', 'IWiring'), `${serving ? '<Data>' : ''} extends AsyncDisposable {`);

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

    for (const { service, key, server } of wired) {
      if (server !== undefined) {
        f.print(`    readonly ${key}: `, fromService(`${service.serviceName}Server`, service), ';');
      }
    }

    f.print('  };');
  }

  if (model.gateway) {
    f.print(f.jsDoc('The gateway, over the in-memory transport.', '  '));
    f.print(
      '  readonly gateway: ',
      fromPackage('IHTTPGateway', 'http-gateway', { typeOnly: true }),
      ';'
    );
  }

  if (model.brokers.length > 0) {
    f.print(
      f.jsDoc("Each broker kind's participants, a side each: their reports, their gauges.", '  ')
    );
    f.print('  readonly participants: {');

    for (const { kind, server, client } of model.brokers) {
      const participant = fromPackage('IBrokerParticipant', 'broker-participant', {
        typeOnly: true,
      });

      f.print(
        `    readonly ${kind}: { `,
        ...(server ? ['readonly server: ', participant, '; '] : []),
        ...(client ? ['readonly client: ', participant, '; '] : []),
        '};'
      );
    }

    f.print('  };');
  }

  if (calling) {
    f.print(f.jsDoc('Each client, by its transport, and each service over it.', '  '));
    f.print('  readonly clients: {');

    for (const transport of clients) {
      f.print(`    readonly ${transport.key}: {`);

      if (isBrokerKind(transport.kind)) {
        const client = fromPackage('BrokerTransportClient', 'broker-transport-client', {
          typeOnly: true,
        });

        f.print(
          '      readonly client: ',
          fromPackage('IClient', 'client', { typeOnly: true }),
          '<',
          client,
          '>;'
        );
      } else {
        const socket = SOCKETS[transport.kind];

        f.print(
          '      readonly client: ',
          fromPackage(socket.client.type, socket.client.module, { typeOnly: true }),
          ';'
        );
      }

      for (const { service, key, client } of wired) {
        if (client !== undefined) {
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
      listening
        ? 'Starts each server transport, the in-memory one and the gateway over it, then connects each client; gives each address.'
        : 'Starts each server transport, then connects each client.',
      '  '
    )
  );
  f.print(`  readonly start: () => Promise<${started}>;`);
  f.print(
    f.jsDoc(
      'Disposes each client, each client participant, the gateway, the server, which stops its transports, then each server participant: every part asked, whatever an earlier one did; then rejects with the first error any part gave.',
      '  '
    )
  );
  f.print('  readonly stop: () => Promise<void>;');
  f.print('}');

  // * the wiring: each factory called as it is, in order
  f.print();
  f.print(
    f.jsDoc(
      `Makes the wiring of ${names}: each transport by its kind's factory, one a broker kind, the server and each service offered with its resolvers, the gateway, and each client with its services.`
    )
  );
  f.print(
    f.export('const', 'createWiring'),
    serving
      ? ` = <Data = unknown>(options: IWiringOptions${offering ? '<Data>' : ''}): IWiring<Data> => {`
      : ' = (options: IWiringOptions): IWiring => {'
  );
  f.print('  const { report, services, transports } = options;');

  const localOf = localsOf({ separator: '', taken: BOUND });
  const transportOf = (key: string): string => {
    return localOf('server', [key, 'Transport']);
  };
  const clientOf = (key: string): string => {
    return localOf('client', [key, 'Client']);
  };

  for (const transport of model.sockets) {
    const socket = SOCKETS[transport.kind];

    f.print(
      `  const ${transportOf(transport.key)} = `,
      fromPackage(socket.server.factory, socket.server.module),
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

  // a kind's participant on a side, made over its adapter
  const participantOf = (kind: BrokerKind, side: 'server' | 'client'): void => {
    f.print(
      `  const ${kind}${upperFirst(side)}Participant = `,
      fromPackage('createBrokerParticipant', 'broker-participant'),
      '({'
    );
    f.print(`    ...transports.brokers.${kind}.${side}.participant,`);
    f.print(
      '    adapter: ',
      fromPackage(`create${BROKERS[kind].type}BrokerAdapter`, BROKERS[kind].module),
      `(transports.brokers.${kind}.${side}.adapter),`
    );
    f.print('  });');
  };

  if (model.brokerServers.length > 0) {
    f.print();
    f.print(
      '  // * one participant and one transport a broker kind, each of its keys one of its names'
    );
  }

  for (const { kind, keys } of model.brokerServers) {
    participantOf(kind, 'server');
    f.print(`  const ${kind}TransportForBroker = ${kind}ServerParticipant.server({`);
    f.print(`    ...transports.brokers.${kind}.server.transport,`);
    f.print(
      `    names: [${keys
        .map((key) => {
          return `transports.server.${key}.name`;
        })
        .join(', ')}],`
    );
    f.print('    proceduresByName: {');

    for (const key of keys) {
      f.print(
        `      [transports.server.${key}.name]: `,
        f.import('SERVED_PROCEDURES', options.servedModule),
        `.${key},`
      );
    }

    f.print('    },');
    f.print('  });');
  }

  if (model.gateway) {
    f.print(
      '  const memory = ',
      fromPackage('createMemoryTransportServer', 'memory-transport-server'),
      '();'
    );
  }

  if (serving) {
    const joined = [
      ...model.sockets.map((transport) => {
        return transportOf(transport.key);
      }),
      ...model.brokerServers.map(({ kind }) => {
        return `${kind}TransportForBroker`;
      }),
      ...(model.gateway ? ['memory'] : []),
    ];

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
      `([${joined.join(', ')}]),`
    );
    f.print('  }, options.server);');

    for (const { service, key, server } of wired) {
      if (server === undefined) {
        continue;
      }

      f.print();
      const offer = localOf('server', [key, 'Offer']);
      const local = localOf('server', [key, 'Service']);

      f.print(`  const ${offer} = services.${key}.server(server);`);
      f.print(
        `  const ${local} = new `,
        fromService(`${service.serviceName}Server`, service),
        `(${offer}.options);`
      );

      if (server.answered.length > 0) {
        const resolvers = localOf('server', [key, 'Resolvers']);

        f.print(`  const ${resolvers} = ${offer}.resolvers(${local});`);
        f.print();
        f.print(`  ${local}.on(${resolvers});`);
      }

      f.print(`  ${local}.offer(server);`);
    }
  }

  if (model.gateway) {
    f.print();
    f.print('  const gateway = ', fromPackage('createHTTPGateway', 'http-gateway'), '({');
    f.print('    ...transports.gateway.gateway,');
    f.print('    document: ', f.import('OPENAPI_DOCUMENT', options.httpModule), ',');
    f.print('    problemTypes: ', f.import('HTTP_PROBLEM_TYPES', options.httpModule), ',');
    f.print('    routes: ', f.import('HTTP_ROUTES', options.httpModule), ',');
    f.print('    transport: memory,');
    f.print('  });');
  }

  if (model.brokerClients.length > 0) {
    f.print();
  }

  for (const { kind } of model.brokerClients) {
    participantOf(kind, 'client');
  }

  for (const transport of clients) {
    f.print();

    if (isBrokerKind(transport.kind)) {
      f.print(
        `  const ${clientOf(transport.key)} = `,
        fromPackage('createClient', 'client'),
        `({ transport: ${transport.kind}ClientParticipant.client(transports.client.${transport.key}.transport) }, transports.client.${transport.key}.client);`
      );
    } else {
      const socket = SOCKETS[transport.kind];

      f.print(
        `  const ${clientOf(transport.key)} = `,
        fromPackage(socket.client.factory, socket.client.module),
        `(transports.client.${transport.key}.client);`
      );
    }

    for (const { service, key, client } of wired) {
      if (client === undefined) {
        continue;
      }

      const held = localOf('client', [transport.key, upperFirst(key)]);

      f.print(
        `  const ${held} = new `,
        fromService(`${service.serviceName}Client`, service),
        `(${clientOf(transport.key)}, services.${key}.client);`
      );

      if (client.commands.length > 0) {
        const commands = localOf('client', [transport.key, upperFirst(key), 'Commands']);

        f.print(`  const ${commands} = services.${key}.commands(${held});`);
        f.print();

        f.print(`  ${held}.on(${commands});`);
      }
    }
  }

  // * the reports, each part's listened to once, where main hears them. ! A broker's server
  // participant is no part of its own: its server's transport repeats each of its reports, those of
  // its stop once that transport is disposed among them
  const reporting = [
    ...(model.gateway ? [['gateway', 'gateway']] : []),
    ...clients.flatMap(({ key }) => {
      return [
        [`${clientOf(key)}.router`, clientPartOf(key)],
        [`${clientOf(key)}.transport`, clientPartOf(key)],
      ];
    }),
    ...model.brokerClients.map(({ kind }) => {
      return [`${kind}ClientParticipant`, participantPartOf(kind)];
    }),
  ];

  f.print();
  f.print('  if (report !== undefined) {');

  if (serving) {
    f.print('    ', f.import('attachReporter', runtime), '(server, report);');
  }

  for (const [source, part] of reporting) {
    f.print(`    ${source}.on('error', `, f.import('reporterOf', runtime), `('${part}', report));`);
  }

  f.print('  }');

  // * the start, in its order: each transport that listens in key order, each broker kind's one
  // transport, the in-memory one and the gateway over it, then each client in key order
  f.print();
  f.print(`  const start = async (): Promise<${started}> => {`);

  for (const transport of model.sockets) {
    f.print(
      `    const ${transport.key}Address = await ${transportOf(transport.key)}.start(transports.server.${transport.key}.start);`
    );
  }

  for (const { kind } of model.brokerServers) {
    f.print(`    await ${kind}TransportForBroker.start();`);
  }

  if (model.gateway) {
    f.print('    await memory.start();');
    f.print('    const gatewayAt = await gateway.start(transports.gateway.start);');
  }

  for (const transport of clients) {
    f.print(
      `    await ${clientOf(transport.key)}.connect(transports.client.${transport.key}.connect);`
    );
  }

  if (listening) {
    const given = [
      ...(model.sockets.length > 0
        ? [
            `server: { ${model.sockets
              .map((transport) => {
                return `${transport.key}: ${transport.key}Address`;
              })
              .join(', ')} }`,
          ]
        : []),
      ...(model.gateway ? ['gateway: gatewayAt'] : []),
    ];

    f.print();
    f.print(`    return { ${given.join(', ')} };`);
  }

  f.print('  };');

  // * the stop, in its order: each client in reverse key order, each client participant in reverse
  // kind order, the gateway, the server, then each server participant in reverse kind order
  const parts = [
    ...[...clients].reverse().map((transport) => {
      return clientOf(transport.key);
    }),
    ...[...model.brokerClients].reverse().map(({ kind }) => {
      return `${kind}ClientParticipant`;
    }),
    ...(model.gateway ? ['gateway'] : []),
    ...(serving ? ['server'] : []),
    ...[...model.brokerServers].reverse().map(({ kind }) => {
      return `${kind}ServerParticipant`;
    }),
  ];

  f.print(
    '  // ! every part is asked, whatever an earlier one did: a part that refuses leaves none running'
  );
  f.print('  const stop = async (): Promise<void> => {');
  f.print('    const parts: readonly AsyncDisposable[] = [');

  for (const part of parts) {
    f.print(`      ${part},`);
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
        .filter(({ server }) => {
          return server !== undefined;
        })
        .map(({ key }) => {
          return `${key}: ${localOf('server', [key, 'Service'])}`;
        })
        .join(', ')} },`
    );
  }

  if (model.gateway) {
    f.print('    gateway,');
  }

  if (model.brokers.length > 0) {
    f.print('    participants: {');

    for (const { kind, server, client } of model.brokers) {
      const sides = [
        ...(server ? [`server: ${kind}ServerParticipant`] : []),
        ...(client ? [`client: ${kind}ClientParticipant`] : []),
      ];

      f.print(`      ${kind}: { ${sides.join(', ')} },`);
    }

    f.print('    },');
  }

  if (calling) {
    f.print('    clients: {');

    for (const transport of clients) {
      const members = [
        `client: ${clientOf(transport.key)}`,
        ...wired
          .filter(({ client }) => {
            return client !== undefined;
          })
          .map(({ key }) => {
            return `${key}: ${localOf('client', [transport.key, upperFirst(key)])}`;
          }),
      ];

      f.print(`      ${transport.key}: { ${members.join(', ')} },`);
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
  f.print('void ', f.import('GENERATED_CODE_SUPPORTS_VERSION_14', runtime), ';');
};
