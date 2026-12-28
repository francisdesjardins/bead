// ── A wiring's reports ────────────────────────────────────────────────────────

// What each target's wiring says of its `report` (decision 0058): the parts it hears, by the names
// their lines begin with, and the option's doc comment. The library gives the reports themselves.

// dependencies

import type { IWiringModel } from '../model/wiring.ts';

// definition

/**
 * The part a client reports as: its key, then the word, so that a client keyed `gateway` is told
 * from the gateway, a key holding no space.
 */
export const clientPartOf = (key: string): string => {
  return `${key} client`;
};

/** The part a broker kind's client participant reports as. */
export const participantPartOf = (kind: string): string => {
  return `${kind} client participant`;
};

/** The doc comment of a wiring's `report`, a sentence an item, over the parts `model` makes. */
export const reportDocOf = (model: IWiringModel): readonly string[] => {
  const parts = [
    ...(model.serving ? ['server'] : []),
    ...(model.gateway ? ['gateway'] : []),
    ...model.clientTransports.map(({ key }) => {
      return clientPartOf(key);
    }),
    ...model.brokerClients.map(({ kind }) => {
      return participantPartOf(kind);
    }),
  ].map((part) => {
    return `\`${part}\``;
  });

  return [
    `Hears each report of ${parts.length === 1 ? 'one part' : 'these parts'} once: ${parts.join(', ')}.`,
    "Without it, a report no listener of its part's own hears is lost.",
    'It is called, never waited for, so an async one catches its own errors.',
  ];
};
