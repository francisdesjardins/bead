// ── The broker participant, stood in for ──────────────────────────────────────

// A participant whose link never comes up: its server transport's start refuses, as a broker that
// is not there makes it, and its dispose is recorded.

// dependencies

import { disposeOf, type ILabelled } from './record.ts';

// definition

export const createBrokerParticipant = (
  options: ILabelled
): {
  readonly transportServer: () => {
    readonly start: () => Promise<void>;
    readonly stop: () => Promise<void>;
  };
  readonly transportClient: () => object;
  readonly [Symbol.asyncDispose]: () => Promise<void>;
} => {
  return {
    transportServer: () => {
      return {
        start: () => {
          return Promise.reject(new Error('the link ended before its CONNACK'));
        },
        stop: () => {
          // nothing listens
          return Promise.resolve();
        },
      };
    },
    transportClient: () => {
      return {};
    },
    [Symbol.asyncDispose]: disposeOf(options.label ?? 'participant'),
  };
};
