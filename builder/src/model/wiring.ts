// ── Wiring ────────────────────────────────────────────────────────────────────

// What an output's wiring makes (decision 0058), worked out once for every target: its services,
// each side of them where the wiring makes one, its transports, the kinds of its sockets and its
// brokers, in the order a start takes them. A target writes the classes and the calls of its
// language over it.

// dependencies

import {
  type BrokerKind,
  type ICut,
  type ISocketTransport,
  type IWiredBroker,
  type IWiredTransport,
  type IWiringCut,
  SOCKET_KINDS,
  type SocketKind,
  wiringPlanOf,
} from './selection.ts';
import { type IServiceModel, serviceModelOf } from './service.ts';

// types

/** A broker kind the wiring links to: its name in prose, and the sides that hold a key of it. */
export interface ILinkedBroker {
  readonly kind: BrokerKind;
  readonly name: string;
  readonly server: boolean;
  readonly client: boolean;
}

/** What a wiring makes, each list in the order a start takes it. */
export interface IWiringModel {
  /** Each service the wiring makes a side of, with that side; none its gateway holds alone. */
  readonly services: readonly IServiceModel[];
  /** Whether it makes a server, over `serverTransports`. */
  readonly serving: boolean;
  /** Whether it makes clients, one over each of `clientTransports`. */
  readonly calling: boolean;
  /** Whether anything of it listens at an address: a socket transport, or the gateway. */
  readonly listening: boolean;
  /** The server's transports, by their keys. */
  readonly serverTransports: readonly IWiredTransport[];
  /** The client's transports, by their keys. */
  readonly clientTransports: readonly IWiredTransport[];
  /** The server's transports that listen, in key order. */
  readonly sockets: readonly ISocketTransport[];
  /** The kinds of those, each once, `websocket` then `http`. */
  readonly serverSocketKinds: readonly SocketKind[];
  /** The kinds of the client's transports over a socket, alike. */
  readonly clientSocketKinds: readonly SocketKind[];
  /** Each broker kind of the server, with its keys. */
  readonly brokerServers: readonly IWiredBroker[];
  /** Each broker kind of the client, with its keys. */
  readonly brokerClients: readonly IWiredBroker[];
  /** Each broker kind of either side. */
  readonly brokers: readonly ILinkedBroker[];
  /** Whether it holds a gateway, over the in-memory transport. */
  readonly gateway: boolean;
}

// constants

const BROKER_NAMES: Readonly<Record<BrokerKind, string>> = Object.freeze({
  mqtt: 'MQTT 5',
  amqp: 'AMQP 1.0',
});

// helpers

const socketKindsOf = (transports: readonly IWiredTransport[]): SocketKind[] => {
  return SOCKET_KINDS.filter((kind) => {
    return transports.some((transport) => {
      return transport.kind === kind;
    });
  });
};

const holds = (brokers: readonly IWiredBroker[], kind: BrokerKind): boolean => {
  return brokers.some((broker) => {
    return broker.kind === kind;
  });
};

// definition

/** What `wiring` makes of `cut`, the output's. */
export const wiringModelOf = (cut: ICut, wiring: IWiringCut): IWiringModel => {
  const plan = wiringPlanOf(wiring);
  const serving = wiring.server !== undefined;
  const calling = wiring.client !== undefined;
  const serverTransports = wiring.server ?? [];
  const clientTransports = wiring.client ?? [];
  // * an output that names neither side holds both, and its wiring makes neither
  const sides = {
    ...(serving && cut.served !== undefined ? { served: cut.served } : {}),
    ...(calling && cut.called !== undefined ? { called: cut.called } : {}),
  };

  return {
    ...plan,
    // * the services of its sides alone: the application makes the client of any other
    services: cut.blueprint.services
      .map((service) => {
        return serviceModelOf(service, sides);
      })
      .filter(({ server, client }) => {
        return server !== undefined || client !== undefined;
      }),
    serving,
    calling,
    listening: plan.sockets.length > 0 || plan.gateway,
    serverTransports,
    clientTransports,
    serverSocketKinds: socketKindsOf(serverTransports),
    clientSocketKinds: socketKindsOf(clientTransports),
    brokers: plan.brokers.map((kind) => {
      return {
        kind,
        name: BROKER_NAMES[kind],
        server: holds(plan.brokerServers, kind),
        client: holds(plan.brokerClients, kind),
      };
    }),
  };
};
