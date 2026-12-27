// ── MQTT page ─────────────────────────────────────────────────────────────────

// The script of a page a browser loads: a broker's client transport over MQTT.js's browser build,
// its link a WebSocket of subprotocol `mqtt` to a Mosquitto (spec 15.25), calling the interop
// service through a server's name; its adapter alone, through a burst of publications that a
// Chromium would fragment as one message; and what the adapter and the WebSocket and HTTP clients
// refuse there, a TLS client certificate, which no page chooses (spec 15.26, 15.39).

// dependencies

import { InteropClient } from '../interop/generated/interop_bead';
import { createClient } from '../src/client';
import { CredentialScheme } from '../src/envelope/constants';
import { createBrokerParticipant } from '../src/broker/broker-participant';
import { BROKER_PUBLISHED } from '../src/transport/constants';
import { createMqttBrokerAdapter } from '../src/mqtt/mqtt-broker-adapter';
import { createHTTPTransportClient } from '../src/http/http-transport-client';
import { createWebSocketTransportClient } from '../src/websocket/websocket-transport-client';

// interfaces

/** What the page came to over MQTT 5: what `echo` and `whoami` answered, or why it failed. */
export interface IMqttPageReport {
  echoed?: unknown;
  failure?: string;
  /** Whether its connection said it was secure, its broker on the loopback. */
  isSecure?: boolean;
  whoami?: unknown;
}

/** Where the page links and what it calls: its broker, its id, the run's password and a name. */
export interface IMqttPageTarget {
  id: string;
  password: string;
  server: string;
  url: string;
}

// definition

/**
 * Links `target.id` to its broker over its WebSocket, connects through `target.server`, calls `echo`
 * and `whoami` presenting an `ELSEWHERE` its DATA carries, and stops; a failure ends it, saying why.
 */
const callOverMqtt = async (target: IMqttPageTarget): Promise<IMqttPageReport> => {
  const participant = createBrokerParticipant({
    adapter: createMqttBrokerAdapter({ id: target.id, password: target.password, url: target.url }),
  });
  const client = createClient({ transport: participant.client() });

  try {
    await client.connect({ server: target.server });

    const interop = new InteropClient(client);
    const echoed = await interop.echo({ over: 'MQTT 5' });
    const whoami = await interop.whoami(null, {
      credential: { carried: 'Interop sub=ada', scheme: CredentialScheme.ELSEWHERE },
    });

    return { echoed, isSecure: client.router.transport.isSecure, whoami };
  } catch (error) {
    return { failure: String(error) };
  } finally {
    await client[Symbol.asyncDispose]();
    await participant[Symbol.asyncDispose]();
  }
};

/**
 * Links `target.id` to its broker over its WebSocket and publishes to its own inbox, all at once,
 * publications of the largest payload its broker takes, together past 64 KiB, each of the byte of
 * its index; what came of them, and whether its link held.
 */
const burstOverMqtt = async (
  target: Omit<IMqttPageTarget, 'server'>
): Promise<{ failure?: string; heard?: number[]; isLinked?: boolean; taken?: number }> => {
  const adapter = createMqttBrokerAdapter(target);
  const inbox = ['bead', 'i', target.id];
  const heard: number[] = [];

  adapter.on('message', (message) => {
    heard.push(message.payload[0] ?? -1);
    message.settle();
  });

  try {
    await adapter.start();
    await adapter.subscribe(inbox);

    const size = adapter.maximumPayloadBytes(inbox);
    const published = await Promise.all(
      Array.from({ length: Math.ceil(196_608 / size) }, (_, index) => {
        return adapter.publish({ payload: new Uint8Array(size).fill(index), topic: inbox });
      })
    );

    while (heard.length < published.length && adapter.isLinked) {
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
    }

    return {
      heard,
      isLinked: adapter.isLinked,
      taken: published.filter((outcome) => {
        return outcome === BROKER_PUBLISHED.TAKEN;
      }).length,
    };
  } catch (error) {
    return { failure: String(error) };
  } finally {
    await adapter.stop();
  }
};

/**
 * Links `target.id` to its broker over its WebSocket, publishes once and waits for its link's end:
 * what its start or its publication failed with, and whether its down says it was taken over. Where
 * `isUnnamed`, its WebSocket says it chose no subprotocol, as WebKit opens one.
 */
const endOverMqtt = async (
  target: Omit<IMqttPageTarget, 'server'> & { isUnnamed: boolean }
): Promise<{ downs: boolean[]; failure: string }> => {
  const { WebSocket: original } = globalThis;

  if (target.isUnnamed) {
    globalThis.WebSocket = class extends original {
      override get protocol(): string {
        return '';
      }
    };
  }

  const adapter = createMqttBrokerAdapter({
    id: target.id,
    password: target.password,
    url: target.url,
  });
  const downs: boolean[] = [];

  adapter.on('down', ({ isTakenOver }) => {
    downs.push(isTakenOver);
  });

  try {
    await adapter.start();
    await adapter.publish({ payload: Uint8Array.of(1), topic: ['bead', 'i', 'bob'] });

    return { downs, failure: 'none' };
  } catch (error) {
    return { downs, failure: String(error) };
  } finally {
    globalThis.WebSocket = original;
    await adapter.stop();
  }
};

/** Links `target.id` to its broker over its WebSocket and stops: whether it linked, or why not. */
const linkOverMqtt = async (target: Omit<IMqttPageTarget, 'server'>): Promise<IMqttPageReport> => {
  const adapter = createMqttBrokerAdapter({
    id: target.id,
    password: target.password,
    url: target.url,
  });

  try {
    await adapter.start();

    return { isSecure: adapter.isSecure };
  } catch (error) {
    return { failure: String(error) };
  } finally {
    await adapter.stop();
  }
};

/** The refusal the adapter meets in a page given a TLS client certificate, its message. */
const refuseCertificate = (): string => {
  try {
    createMqttBrokerAdapter({
      id: 'page',
      tls: { certificate: 'certificate', key: 'key' },
      url: 'wss://broker.example/mqtt',
    });
  } catch (error) {
    return (error as Error).message;
  }

  return 'taken';
};

/** The refusals the WebSocket and HTTP clients meet in a page given `tls`, their messages. */
const refuseTls = (): string[] => {
  const tls = { certificate: 'certificate', key: 'key' };

  return [
    () => {
      return createWebSocketTransportClient({ tls });
    },
    () => {
      return createHTTPTransportClient({ tls });
    },
  ].map((build) => {
    try {
      build();
    } catch (error) {
      return (error as Error).message;
    }

    return 'taken';
  });
};

/** The refusal of a broker URL whose scheme needs TCP, which a page does not open. */
const refuseTcp = (): string[] => {
  return ['mqtt://broker.example', 'mqtts://broker.example'].map((url) => {
    try {
      createMqttBrokerAdapter({ id: 'page', url });
    } catch (error) {
      return (error as Error).message;
    }

    return 'taken';
  });
};

Object.assign(globalThis, {
  burstOverMqtt,
  callOverMqtt,
  endOverMqtt,
  linkOverMqtt,
  refuseCertificate,
  refuseTcp,
  refuseTls,
});
