import { readFileSync } from 'node:fs';

import { expect, test } from '@playwright/test';

import type { IBlueprint } from '../blueprint.ts';
import { cutOf, type ISides, leadOf } from '../selection.ts';
import { type IWiringModel, wiringModelOf } from '../wiring.ts';

const SUBSETS = new URL('../../../test/golden/subsets.blueprint.json', import.meta.url);

// what the wiring of an output of `sides` makes of the subsets fixture: Shop and Auth
const modelOf = (sides: Omit<ISides, 'wiring'>): IWiringModel => {
  const blueprint = JSON.parse(readFileSync(SUBSETS, 'utf8')) as IBlueprint;
  const cut = cutOf(blueprint, { ...sides, wiring: true });

  if (cut.wiring === undefined) {
    throw new Error('an output with wiring holds its cut');
  }

  return wiringModelOf(cut, cut.wiring);
};

// each service, with the sides the wiring makes of it
const sidesOf = (model: IWiringModel): string[] => {
  return model.services.map(({ service, server, client }) => {
    return [
      service.serviceName,
      ...(server === undefined ? [] : ['server']),
      ...(client === undefined ? [] : ['client']),
    ].join(' ');
  });
};

test('a wiring holds each service of a side it makes, that side alone', () => {
  const both = modelOf({
    server: { procedures: [{ include: ['Shop/*'] }], transports: [] },
    client: { transports: [{ key: 'webSocket', kind: 'websocket' }] },
  });

  expect(sidesOf(both)).toEqual(['Shop server client', 'Auth client']);
  expect([both.serving, both.calling]).toEqual([true, true]);

  // * a client of no transport is the application's to make: neither it nor a service of its own is held
  const outside = modelOf({
    server: { procedures: [{ include: ['Shop/*'] }], transports: [] },
    client: { transports: [] },
  });

  expect(sidesOf(outside)).toEqual(['Shop server']);
  expect([outside.serving, outside.calling]).toEqual([true, false]);

  const server = modelOf({ server: { transports: [] } });

  expect(sidesOf(server)).toEqual(['Shop server', 'Auth server']);
  expect([server.serving, server.calling]).toEqual([true, false]);

  // * an output that names neither side holds both classes, which its wiring makes none of
  const neither = modelOf({});

  expect(sidesOf(neither)).toEqual([]);
  expect([neither.serving, neither.calling]).toEqual([false, false]);
});

test("an output's own files stand beside its first service, never one a client outside its wiring holds alone", () => {
  const blueprint = JSON.parse(readFileSync(SUBSETS, 'utf8')) as IBlueprint;
  const leadsOf = (sides: Omit<ISides, 'wiring'>): (string | undefined)[] => {
    return [{ wiring: true }, {}].map((wired) => {
      return leadOf(cutOf(blueprint, { ...sides, ...wired }))?.serviceName;
    });
  };
  // * Shop is the fixture's first service, and Auth its second
  const server = { procedures: [{ include: ['Auth/*'] }], transports: [] };
  const procedures = [{ include: ['Shop/*'] }];
  const transports = [{ key: 'webSocket', kind: 'websocket' }] as const;

  expect(leadsOf({ server })).toEqual(['Auth', 'Auth']);
  expect(leadsOf({ server, client: { procedures, transports: [] } })).toEqual(['Auth', 'Shop']);
  expect(leadsOf({ server, client: { procedures, transports } })).toEqual(['Shop', 'Shop']);
  expect(leadsOf({ server, client: { procedures, transports: [] }, gateway: {} })).toEqual([
    'Shop',
    'Shop',
  ]);
});

test("a wiring names each kind of its sockets once, in the kinds' order, a side apart", () => {
  const model = modelOf({
    server: {
      transports: [
        { key: 'second', kind: 'http' },
        { key: 'first', kind: 'websocket' },
        { key: 'broker', kind: 'mqtt' },
        { key: 'third', kind: 'http' },
      ],
    },
    client: { transports: [{ key: 'caller', kind: 'http' }] },
  });

  expect(model.serverSocketKinds).toEqual(['websocket', 'http']);
  expect(model.clientSocketKinds).toEqual(['http']);
  expect(
    model.sockets.map((transport) => {
      return transport.key;
    })
  ).toEqual(['second', 'first', 'third']);
  expect(model.serverTransports).toHaveLength(4);
  expect(model.clientTransports).toEqual([{ key: 'caller', kind: 'http' }]);
});

test('a wiring listens where it makes a transport over a socket on its server, or a gateway', () => {
  const broker = { key: 'broker', kind: 'mqtt' } as const;
  const socket = { key: 'socket', kind: 'websocket' } as const;

  expect(modelOf({ server: { transports: [socket] } }).listening).toBe(true);
  expect(modelOf({ server: { transports: [broker] }, gateway: {} }).listening).toBe(true);
  expect(modelOf({ server: { transports: [broker] } }).listening).toBe(false);
  expect(modelOf({ client: { transports: [socket] } }).listening).toBe(false);
});

test('a broker is named in prose, with the sides that hold a key of its kind', () => {
  const model = modelOf({
    server: { transports: [{ key: 'queue', kind: 'amqp' }] },
    client: {
      transports: [
        { key: 'reports', kind: 'amqp' },
        { key: 'broker', kind: 'mqtt' },
      ],
    },
  });

  expect(model.brokers).toEqual([
    { kind: 'mqtt', name: 'MQTT 5', server: false, client: true },
    { kind: 'amqp', name: 'AMQP 1.0', server: true, client: true },
  ]);
});
