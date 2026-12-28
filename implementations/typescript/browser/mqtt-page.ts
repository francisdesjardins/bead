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
import { BROKER_DELIVERIES, BROKER_PUBLISHED } from '../src/transport/constants';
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
 * Links `target.id` to a broker that reads nothing past its CONNECT and publishes at most once 64
 * times 1 MiB, all in one turn: how many it is told taken.
 */
const holdOverMqtt = async (target: Omit<IMqttPageTarget, 'server'>): Promise<number> => {
  const adapter = createMqttBrokerAdapter({ delivery: BROKER_DELIVERIES.AT_MOST_ONCE, ...target });
  let taken = 0;

  await adapter.start();

  const publishing = Array.from({ length: 64 }, async () => {
    await adapter.publish({ payload: new Uint8Array(1_048_576), topic: ['bead', 'i', 'bob'] });
    taken += 1;
  });

  await Promise.race([
    Promise.all(publishing),
    new Promise((resolve) => {
      setTimeout(resolve, 5_000);
    }),
  ]);

  return taken;
};

/**
 * Links `target.id` to a broker that reads nothing past its CONNECT, publishes at most once 1 MiB,
 * then 100 times 32 bytes, each in a turn of its own: how many of those it is told taken, and the
 * bytes its WebSocket was given of them.
 */
const holdSmallOverMqtt = async (
  target: Omit<IMqttPageTarget, 'server'>
): Promise<{ given: number; taken: number }> => {
  // oxlint-disable-next-line typescript/unbound-method -- called on its own WebSocket below
  const { send } = WebSocket.prototype;
  let given = 0;
  let taken = 0;

  WebSocket.prototype.send = function (this: WebSocket, data) {
    given += (data as Uint8Array).byteLength;
    send.call(this, data);
  };

  const adapter = createMqttBrokerAdapter({ delivery: BROKER_DELIVERIES.AT_MOST_ONCE, ...target });
  const topic = ['bead', 'i', 'bob'];

  await adapter.start();
  await adapter.publish({ payload: new Uint8Array(1_048_576), topic });
  given = 0;

  for (let index = 0; index < 100; index += 1) {
    adapter.publish({ payload: new Uint8Array(32), topic }).then(
      () => {
        taken += 1;
      },
      () => {}
    );
    await new Promise((resolve) => {
      setTimeout(resolve, 2);
    });
  }

  return { given, taken };
};

/**
 * Links `target.id` to its broker over its WebSocket, settles nothing it hands on, waits until its
 * browser says its broker's close came, then publishes at most once in each of 20 turns until its
 * link is down: how many messages it handed on, how many publications it asked while its WebSocket
 * was closing, and how many of those it is told failed and taken.
 */
const closeOverMqtt = async (
  target: Omit<IMqttPageTarget, 'server'>
): Promise<{ asked: number; failed: number; heard: number; taken: number }> => {
  const { WebSocket: original } = globalThis;
  const sockets: WebSocket[] = [];

  globalThis.WebSocket = class extends original {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      sockets.push(this);
    }
  };

  const adapter = createMqttBrokerAdapter({ delivery: BROKER_DELIVERIES.AT_MOST_ONCE, ...target });
  const downs: unknown[] = [];
  const told: boolean[] = [];
  let heard = 0;
  let asked = 0;

  adapter.on('message', () => {
    heard += 1;
  });
  adapter.on('down', (down) => {
    downs.push(down);
  });

  try {
    await adapter.start();

    while (downs.length === 0) {
      if (sockets[0]?.readyState === original.CLOSING && asked < 20) {
        asked += 1;
        adapter.publish({ payload: Uint8Array.of(asked), topic: ['bead', 'i', 'bob'] }).then(
          () => {
            told.push(true);
          },
          () => {
            told.push(false);
          }
        );
      }

      await new Promise((resolve) => {
        setTimeout(resolve, 1);
      });
    }

    const taken = told.filter(Boolean).length;

    return { asked, failed: told.length - taken, heard, taken };
  } finally {
    globalThis.WebSocket = original;
    await adapter.stop();
  }
};

/**
 * Links `target.id` to its broker over its WebSocket, publishes at most once 256 times 64 KiB, all
 * in one turn, and stops, each timer of the page a second at least, as a browser holds those of a
 * hidden page: how many were taken, and how long its stop took.
 */
const stopOverMqtt = async (
  target: Omit<IMqttPageTarget, 'server'>
): Promise<{ taken: number; took: number }> => {
  const adapter = createMqttBrokerAdapter({ delivery: BROKER_DELIVERIES.AT_MOST_ONCE, ...target });
  const { setTimeout: original } = globalThis;

  await adapter.start();
  // oxlint-disable-next-line max-params, bead/options-last -- the platform's own function
  globalThis.setTimeout = ((callback: () => void, delay = 0, ...given: []) => {
    return original(callback, Math.max(delay, 1_000), ...given);
  }) as typeof setTimeout;

  try {
    const publishing = Array.from({ length: 256 }, () => {
      return adapter.publish({ payload: new Uint8Array(65_536), topic: ['bead', 'i', 'bob'] });
    });
    const settling = Promise.allSettled(publishing);
    const began = performance.now();

    await adapter.stop();

    const took = performance.now() - began;
    const taken = (await settling).filter(({ status }) => {
      return status === 'fulfilled';
    }).length;

    return { taken, took };
  } finally {
    globalThis.setTimeout = original;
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
  closeOverMqtt,
  endOverMqtt,
  holdOverMqtt,
  holdSmallOverMqtt,
  linkOverMqtt,
  refuseCertificate,
  refuseTcp,
  refuseTls,
  stopOverMqtt,
});
