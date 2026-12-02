// ── Wired ─────────────────────────────────────────────────────────────────────

// The goldens' wired output, which each target writes from test/golden/wiring.blueprint.json, in a
// folder of its own under a namespace of its own (decision 0058): Station served whole over a
// WebSocket transport, an HTTP transport, two MQTT 5 keys folded into one broker transport, one of
// them its report alone, and, but on the Rust side, an AMQP 1.0 key, with a gateway beside them;
// its request, its procedure that notifies behind a hook and its command; and called by a client of
// each key, its command answered.

// dependencies

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { documentOf } from '../../openapi/document.ts';
import type { IBlueprint } from '../../model/blueprint.ts';
import { cutOf, type ICut, type ISides, type TransportKind } from '../../model/selection.ts';
import type { IHttpInput, ITargetInput } from '../target.ts';

// constants

/** The wired output's blueprint, under the goldens. */
export const WIRING_BLUEPRINT = fileURLToPath(
  new URL('../../../test/golden/wiring.blueprint.json', import.meta.url)
);

/** The goldens' folder of the wired output, under each target's. */
export const WIRING_GOLDEN = 'wiring/';

/** The C# namespace of the wired output's services. */
export const WIRING_NAMESPACE = 'Bead.Stations.V1';

/** The names that exercise keywords, contextual words and the wiring's own bindings. */
export const WIRING_NAMES = ['Class', 'Client', 'Options', 'Async', 'Object', 'Server'] as const;

// helpers

// the keys of each kind a target wires, in beadc.yaml's order
const keysOf = (
  kinds: ReadonlySet<TransportKind>
): readonly { key: string; kind: TransportKind }[] => {
  return [
    { key: 'webSocket', kind: 'websocket' as const },
    { key: 'http', kind: 'http' as const },
    { key: 'mqtt', kind: 'mqtt' as const },
    { key: 'mqttReport', kind: 'mqtt' as const },
    { key: 'amqp', kind: 'amqp' as const },
  ].filter(({ kind }) => {
    return kinds.has(kind);
  });
};

// definition

/** What the wired output's beadc.yaml names, of the kinds a target wires. */
export const wiringSidesOf = (kinds: ReadonlySet<TransportKind>): ISides => {
  const keys = keysOf(kinds);

  return {
    server: {
      transports: keys.map(({ key, kind }) => {
        return key === 'mqttReport'
          ? { key, kind, procedures: [{ include: ['Station/report'] }] }
          : { key, kind };
      }),
    },
    client: { transports: keys },
    gateway: {},
    wiring: true,
  };
};

/** The wired output's input, its cut, and what its gateway's route table holds, of the kinds a target wires. */
export const wiredOf = (
  kinds: ReadonlySet<TransportKind>
): { readonly input: ITargetInput; readonly cut: ICut; readonly http: IHttpInput } => {
  const blueprint = JSON.parse(readFileSync(WIRING_BLUEPRINT, 'utf8')) as IBlueprint;
  const cut = cutOf(blueprint, wiringSidesOf(kinds));

  return {
    input: { blueprint, sources: { blueprint: 'test/golden/wiring.blueprint.json' }, cut },
    cut,
    http: { prefix: '/api', document: documentOf(cut.gateway ?? cut.blueprint) },
  };
};

/** A wired contract whose service names exercise each target's identifier rules. */
export const keywordWiredOf = (): ITargetInput => {
  const fixture = JSON.parse(readFileSync(WIRING_BLUEPRINT, 'utf8')) as IBlueprint;
  const service = fixture.services[0];

  if (service === undefined) {
    throw new Error('the wiring fixture has no service');
  }

  const blueprint: IBlueprint = {
    ...fixture,
    services: WIRING_NAMES.map((name, index) => {
      return {
        ...service,
        serviceName: name,
        serviceId: index + 1,
        procedures: service.procedures.slice(0, 1),
      };
    }),
  };

  return {
    blueprint,
    sources: { blueprint: 'test/golden/wiring.blueprint.json' },
    cut: cutOf(blueprint, {
      server: { transports: [{ key: 'webSocket', kind: 'websocket' }] },
      client: { transports: [{ key: 'webSocket', kind: 'websocket' }] },
      wiring: true,
    }),
  };
};
