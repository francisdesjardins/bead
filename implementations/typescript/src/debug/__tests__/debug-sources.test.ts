import { expect, test } from '@playwright/test';
import { createEmitter } from '../../runtime/emitter';
import { createClient } from '../../client';
import { PAYLOAD_CODECS } from '../../envelope/payloads';
import { createMemoryTransportClient } from '../../memory/memory-transport-client';
import { createMemoryTransportServer } from '../../memory/memory-transport-server';
import { createServer } from '../../server';
import { createServiceClient } from '../../service/client';
import { requestOf } from '../../service/descriptors';
import { createServiceServer } from '../../service/server';
import { createTestClock } from '../../transport/__tests__/fixtures';
import { CancelError } from '../../transport/errors';
import type { IClient } from '../../client-types';
import type { IBrokerParticipant } from '../../broker/broker-participant';
import type { IServer } from '../../server-types';
import { type DebugRecord, debugRecordOf, type DebugTold } from '../debug-records';
import {
  clientDebugSourceOf,
  createDebugSources,
  type IDebugSourceInternal,
  type IDebugSourcesInternal,
  participantDebugSourceOf,
  serverDebugSourceOf,
} from '../debug-sources';

// helpers

const createSource = (name: string): IDebugSourceInternal => {
  return {
    exposition: () => {
      return undefined;
    },
    name,
    side: 'server',
    watch: () => {
      return () => {};
    },
  } as unknown as IDebugSourceInternal;
};

/** The layers of one side: an emitter each, which count who listens. */
const createLayers = () => {
  const services = createEmitter<Record<string, unknown[]>>();
  const router = createEmitter<Record<string, unknown[]>>();
  const transport = createEmitter<Record<string, unknown[]>>();
  const layers = {
    router: { clock: createTestClock(1_000), off: router.off, on: router.on },
    services: { off: services.off, on: services.on },
    transport: { off: transport.off, on: transport.on },
  };

  return {
    layers,
    listening: () => {
      return [
        services.listenerCount('debug'),
        router.listenerCount('debug'),
        transport.listenerCount('connection'),
        transport.listenerCount('close'),
        transport.listenerCount('reconnect'),
      ];
    },
    router,
    services,
    transport,
  };
};

// tests

// debugging 14.2
test('a source takes the next number from 1, never given again, and one withdrawn is told once', () => {
  const sources = createDebugSources() as IDebugSourcesInternal;
  const told: string[] = [];
  const withdrawFirst = sources.register(createSource('first'));
  const stop = sources.follow({
    registered: ({ id, source: { name } }) => {
      told.push(`${String(id)} ${name}`);
    },
    withdrawn: (id) => {
      told.push(`${String(id)} withdrawn`);
    },
  });

  sources.register(createSource('second'));
  withdrawFirst();
  withdrawFirst();
  sources.register(createSource('third'));
  stop();
  sources.register(createSource('fourth'));

  expect(told).toEqual(['1 first', '2 second', '1 withdrawn', '3 third']);
  expect(
    sources.list().map(({ id }) => {
      return id;
    })
  ).toEqual([2, 3, 4]);
});

// debugging 14.1 and 14.6
test('a source of a server listens while it is watched alone, and tells its connections opened and closed', () => {
  const { layers, listening, router, services, transport } = createLayers();
  const source = serverDebugSourceOf(layers as unknown as IServer, {
    exposition: () => {
      return 'its families';
    },
    name: 'gateway',
  }) as IDebugSourceInternal;
  const told: DebugTold[] = [];

  expect(listening()).toEqual([0, 0, 0, 0, 0]);

  const stop = source.watch((each) => {
    told.push(each);
  });

  expect(listening()).toEqual([1, 1, 1, 1, 0]);
  services.emit('debug', 'an error', 'a step');
  router.emit('debug', 'an envelope');
  transport.emit('connection', {}, 'type=WS;ordinal=1');
  transport.emit('close', true, 'type=WS;ordinal=1');
  stop();

  expect(listening()).toEqual([0, 0, 0, 0, 0]);
  expect(told).toEqual([
    { error: 'an error', event: 'a step', kind: 'call' },
    { at: 1_000, info: 'an envelope', kind: 'envelope' },
    { at: 1_000, connectionHandle: 'type=WS;ordinal=1', isOpen: true, kind: 'connection' },
    { at: 1_000, connectionHandle: 'type=WS;ordinal=1', isOpen: false, kind: 'connection' },
  ]);
  expect([source.side, source.name, source.exposition()]).toEqual([
    'server',
    'gateway',
    'its families',
  ]);
});

// debugging 14.6
test('a source of a client tells its connection closed, as it closes and as a reconnection replaces it', () => {
  const { layers, listening, transport } = createLayers();
  const source = clientDebugSourceOf(layers as unknown as IClient, {
    name: 'uplink',
  }) as IDebugSourceInternal;
  const told: DebugTold[] = [];
  const stop = source.watch((each) => {
    told.push(each);
  });

  transport.emit('reconnect');
  transport.emit('close', true, false);
  stop();

  const closed = { at: 1_000, connectionHandle: 'server', isOpen: false, kind: 'connection' };

  expect(told).toEqual([closed, closed]);
  expect(listening()).toEqual([0, 0, 0, 0, 0]);
  expect([source.side, source.name, source.exposition()]).toEqual(['client', 'uplink', undefined]);
});

// debugging 14.4 and 14.6
test("a source of a client tells how a call that got no answer ended: its time passed, its cancel or its connection's close", async () => {
  const procedures = Object.freeze({
    wait: requestOf({
      admission: 'none',
      failures: {},
      procedure: { procedureId: 1, procedureName: 'wait', serviceId: 7, serviceRevision: 1 },
      request: PAYLOAD_CODECS.text,
      result: PAYLOAD_CODECS.text,
    }),
  });
  const transport = createMemoryTransportServer();
  const server = createServer({ transport });
  const waiting = createServiceServer(procedures);
  const client = createClient({ transport: createMemoryTransportClient() });
  const records: DebugRecord[] = [];
  const cancelling = new AbortController();

  waiting.on('wait', () => {
    return new Promise<never>(() => {});
  });
  waiting.offer(server);
  await transport.start();
  await client.connect({ server: transport });

  const source = clientDebugSourceOf(client, { name: 'uplink' }) as IDebugSourceInternal;
  const stop = source.watch((told) => {
    records.push(debugRecordOf(1, told));
  });
  const { request } = createServiceClient(procedures, client);
  const late = request.wait('too long', { timeout: 10 });

  await expect(late).rejects.toThrow('no answer came in 10 milliseconds');

  const cancelled = request.wait('no more', { signal: cancelling.signal });

  cancelling.abort();
  await expect(cancelled).rejects.toBeInstanceOf(CancelError);

  const closed = request.wait('gone', { timeout: Number.POSITIVE_INFINITY });

  await Promise.all([
    expect(closed).rejects.toThrow('the connection closed before the answer'),
    client.disconnect(),
  ]);
  stop();

  expect(
    records.flatMap(({ direction, error, kind }) => {
      return kind === 'call' && direction === 'rx'
        ? [(error as Record<string, unknown>)['outcome']]
        : [];
    })
  ).toEqual(['timeout', 'cancelled', 'closed']);
  expect(
    records.filter(({ kind }) => {
      return kind === 'connection';
    })
  ).toMatchObject([{ connectionHandle: 'server', isOpen: false }]);
  await client[Symbol.asyncDispose]();
  await server[Symbol.asyncDispose]();
});

// debugging 14.2
test('a source of a participant tells its own events, and has no exposition', () => {
  const events = createEmitter<Record<string, unknown[]>>();
  const participant = { clock: createTestClock(5), off: events.off, on: events.on };
  const source = participantDebugSourceOf(participant as unknown as IBrokerParticipant, {
    name: 'field',
  }) as IDebugSourceInternal;
  const told: DebugTold[] = [];
  const stop = source.watch((each) => {
    told.push(each);
  });

  events.emit('debug', { event: 'link', state: 'up' });
  stop();
  events.emit('debug', { event: 'link', state: 'down' });

  expect(told).toEqual([{ at: 5, event: { event: 'link', state: 'up' }, kind: 'participant' }]);
  expect([source.side, source.exposition()]).toEqual(['participant', undefined]);
});
