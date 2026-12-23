import { readFileSync } from 'node:fs';

import { expect, test } from '@playwright/test';

import type { IBlueprint, IProcedureEntry, IServiceEntry } from '../blueprint.ts';
import { cutOf, type ISides } from '../selection.ts';
import {
  bindingsOf,
  bindsMessages,
  deprecationOf,
  isMessage,
  type IServiceModel,
  serviceModelOf,
} from '../service.ts';

const SUBSETS = new URL('../../../test/golden/subsets.blueprint.json', import.meta.url);

// the service `Shop` of the subsets fixture: requests, a procedure that notifies, a command
const shop = (): IServiceEntry => {
  const { services } = JSON.parse(readFileSync(SUBSETS, 'utf8')) as IBlueprint;
  const found = services.find((service) => {
    return service.serviceName === 'Shop';
  });

  if (found === undefined) {
    throw new Error('the subsets fixture holds Shop');
  }

  return found;
};

const modelOf = (service: IServiceEntry, sides: ISides): IServiceModel => {
  const blueprint = JSON.parse(readFileSync(SUBSETS, 'utf8')) as IBlueprint;

  return serviceModelOf(service, cutOf({ ...blueprint, services: [service] }, sides));
};

const namesOf = (procedures: readonly IProcedureEntry[] | undefined): string[] | undefined => {
  return procedures?.map((procedure) => {
    return procedure.procedureName;
  });
};

const hooked = (service: IServiceEntry, hooks: readonly (string | undefined)[]): IServiceEntry => {
  return {
    ...service,
    procedures: service.procedures.map((procedure, at) => {
      const hook = hooks[at];

      return { ...procedure, admission: hook === undefined ? 'none' : { hook } };
    }),
  };
};

test('a side holds the procedures the cut names, in the order of the service, each kind apart, whole where it holds every one', () => {
  const { server, client } = modelOf(shop(), {});

  expect(namesOf(server?.held)).toEqual([
    'placeOrder',
    'cancelOrder',
    'listOrders',
    'watchOrders',
    'refreshCatalogue',
    'audit',
  ]);
  expect(server?.whole).toBe(true);
  expect(namesOf(server?.answered)).toEqual([
    'placeOrder',
    'cancelOrder',
    'listOrders',
    'watchOrders',
    'audit',
  ]);
  expect(namesOf(server?.notifying)).toEqual(['watchOrders']);
  expect(namesOf(server?.commands)).toEqual(['refreshCatalogue']);
  expect(client?.held).toEqual(server?.held);

  const part = modelOf(shop(), {
    server: { procedures: [{ include: ['Shop/watchOrders', 'Shop/cancelOrder'] }] },
    client: {},
  });

  expect(namesOf(part.server?.held)).toEqual(['cancelOrder', 'watchOrders']);
  expect(part.server?.whole).toBe(false);
  expect(part.server?.commands).toEqual([]);
  expect(part.client?.whole).toBe(true);
});

test('a side the output does not write, or gives no procedure, is not there', () => {
  expect(modelOf(shop(), { server: {} }).client).toBeUndefined();
  expect(modelOf(shop(), { server: { procedures: [] }, client: {} }).server).toBeUndefined();
});

test('the hooks of a server are sorted by name, each once, with the procedures it holds that name it', () => {
  const service = hooked(shop(), ['staff', 'member', undefined, 'staff', undefined, 'staff']);
  const hooksOf = (sides: ISides) => {
    return modelOf(service, sides).server?.hooks.map((hook) => {
      return { name: hook.name, admitted: namesOf(hook.admitted) };
    });
  };

  expect(hooksOf({})).toEqual([
    { name: 'member', admitted: ['cancelOrder'] },
    { name: 'staff', admitted: ['placeOrder', 'watchOrders', 'audit'] },
  ]);
  expect(
    hooksOf({ server: { procedures: [{ include: ['Shop/listOrders', 'Shop/audit'] }] } })
  ).toEqual([{ name: 'staff', admitted: ['audit'] }]);
  expect(hooksOf({ server: { procedures: [{ include: ['Shop/listOrders'] }] } })).toEqual([]);
});

test('a procedure is deprecated by its own deprecation, else by the one of its service', () => {
  const service = shop();
  const [first] = service.procedures;

  if (first === undefined) {
    throw new Error('Shop holds a procedure');
  }

  const of = { ...service, deprecation: { message: 'the service' } };

  expect(deprecationOf(service, first)).toBeUndefined();
  expect(deprecationOf(of, first)).toEqual({ message: 'the service' });
  expect(deprecationOf(of, { ...first, deprecation: {} })).toEqual({});
});

test('a service binds a message where a request, a result or a notification does', () => {
  const service = shop();
  const message = { encoding: 'proto', message: 'shop.v1.Order' } as const;
  const [first] = service.procedures;

  if (first === undefined) {
    throw new Error('Shop holds a procedure');
  }

  expect(isMessage(message)).toBe(true);
  expect(isMessage({ encoding: 'json' })).toBe(false);
  expect(bindingsOf(first)).toEqual([first.request, first.result]);
  expect(bindingsOf({ ...first, notification: message })).toEqual([
    first.request,
    first.result,
    message,
  ]);
  expect(bindsMessages({ ...service, procedures: [first] })).toBe(false);

  for (const member of ['request', 'result', 'notification']) {
    expect(bindsMessages({ ...service, procedures: [{ ...first, [member]: message }] })).toBe(true);
  }
});
