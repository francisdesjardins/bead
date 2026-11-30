// ── Wired ─────────────────────────────────────────────────────────────────────

// The goldens' wired output, which each target writes from test/golden/wiring.blueprint.json, in a
// folder of its own under a namespace of its own (decision 0058): Station served whole over one
// WebSocket transport, its request, its procedure that notifies behind a hook and its command, and
// called by one WebSocket client, its command answered.

// dependencies

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import type { IBlueprint } from '../../model/blueprint.ts';
import { cutOf, type ICut, type ISides } from '../../model/selection.ts';
import type { ITargetInput } from '../target.ts';

// constants

/** The wired output's blueprint, under the goldens. */
export const WIRING_BLUEPRINT = fileURLToPath(
  new URL('../../../test/golden/wiring.blueprint.json', import.meta.url)
);

/** The goldens' folder of the wired output, under each target's. */
export const WIRING_GOLDEN = 'wiring/';

/** The C# namespace of the wired output's services. */
export const WIRING_NAMESPACE = 'Bead.Stations.V1';

/** What the wired output's beadc.yaml names. */
export const WIRING_SIDES: ISides = {
  server: { transports: [{ key: 'webSocket', kind: 'websocket' }] },
  client: { transports: [{ key: 'webSocket', kind: 'websocket' }] },
  wiring: true,
};

// definition

/** The wired output's input, and its cut. */
export const wiredOf = (): { readonly input: ITargetInput; readonly cut: ICut } => {
  const blueprint = JSON.parse(readFileSync(WIRING_BLUEPRINT, 'utf8')) as IBlueprint;
  const cut = cutOf(blueprint, WIRING_SIDES);

  return {
    input: { blueprint, sources: { blueprint: 'test/golden/wiring.blueprint.json' }, cut },
    cut,
  };
};
