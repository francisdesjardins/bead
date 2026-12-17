// ── The limits behind a facade ────────────────────────────────────────────────

// `spec/limits.json`'s facade cases, played against the TypeScript side: each server and client
// that takes its router's limits beside its transport's options, and the HTTP gateway, built with
// what a case gives and nothing listening. The router's own cases are `router-limits.test.ts`'s.

// dependencies

import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { expect, test } from '@playwright/test';
import { WebSocketServer } from 'ws';
import { createHTTPClient } from '../../client/http-client';
import { createWebSocketClient } from '../../client/websocket-client';
import type { IJwtKey } from '../../router/server/router-server';
import { CredentialScheme } from '../../router/shared/constants';
import {
  type ILimitCase,
  type ILimits,
  isExcused,
  limitRefusalOf,
  limitsGivenOf,
  valueOf,
} from '../../router/shared/__tests__/limit-cases';
import { createHTTPGateway } from '../../transcoding/http-gateway';
import { createMemoryTransportServer } from '../../transport/server/memory-transport-server';
import { ProgrammerError } from '../../transport/shared/errors';
import { createHTTPServer } from '../http-server';
import { createWebSocketServer } from '../websocket-server';

// interfaces

/** A facade or a gateway once built: its transport's ceilings, where it has one, and its end. */
interface IBuilt extends AsyncDisposable {
  ceilings: Readonly<Record<string, number>> | undefined;
}

// constants

// the audience and the key of a server that takes a JWT, and the JWT a client presents
const AUDIENCE = 'https://bead.example';
const KEY: IJwtKey = Object.freeze({
  algorithm: 'HS256',
  issuer: 'https://issuer.example',
  jwk: { k: 'A'.repeat(43), kty: 'oct' },
});
const JWT = Object.freeze({ scheme: CredentialScheme.JWT, token: 'a.b.c' });

// the builders this file plays
const FACADES: ReadonlySet<string> = new Set([
  'httpClient',
  'httpGateway',
  'httpServer',
  'webSocketClient',
  'webSocketServer',
]);

// helpers

// the facade or the gateway `entry` builds, its limits, its message bound and the option beside
// them as the case gives them
const builtOf = (entry: ILimitCase): IBuilt => {
  const limits = limitsGivenOf(entry);
  const beside = Object.fromEntries(
    Object.entries(entry.beside ?? {}).map(([name, value]) => {
      return [name, valueOf(value)];
    })
  ) as object;
  const message =
    entry.messageBytes === undefined
      ? {}
      : { maximumMessageBytes: valueOf(entry.messageBytes) as number };
  const credentials = entry.takesJwt === true ? { audience: AUDIENCE, keys: [KEY] } : undefined;
  const credential = entry.takesJwt === true ? JWT : undefined;

  switch (entry.builder) {
    case 'httpServer': {
      const server = createHTTPServer({
        credentials,
        limits,
        transport: {
          createServer: (listener) => {
            return createServer(listener);
          },
          ...beside,
        },
      });

      return {
        [Symbol.asyncDispose]: () => {
          return server[Symbol.asyncDispose]();
        },
        ceilings: server.transport.gauges().ceilings,
      };
    }
    case 'httpClient': {
      const client = createHTTPClient({ credential, limits, transport: { ...beside } });

      return {
        [Symbol.asyncDispose]: () => {
          return client[Symbol.asyncDispose]();
        },
        ceilings: undefined,
      };
    }
    case 'webSocketServer': {
      const server = createWebSocketServer({
        credentials,
        limits,
        transport: { WebSocketServer, ...message, ...beside },
      });

      return {
        [Symbol.asyncDispose]: () => {
          return server[Symbol.asyncDispose]();
        },
        ceilings: server.transport.gauges().ceilings,
      };
    }
    case 'webSocketClient': {
      const client = createWebSocketClient({
        credential,
        limits,
        transport: { ...message, ...beside },
      });

      return {
        [Symbol.asyncDispose]: () => {
          return client[Symbol.asyncDispose]();
        },
        ceilings: undefined,
      };
    }
    case 'httpGateway': {
      const memory = createMemoryTransportServer();

      try {
        const gateway = createHTTPGateway({
          authorization: entry.takesJwt === true ? 'bearer-jwt' : 'elsewhere',
          limits,
          routes: [],
          transport: memory,
          ...beside,
        });

        return {
          [Symbol.asyncDispose]: async () => {
            await gateway[Symbol.asyncDispose]();
            await memory[Symbol.asyncDispose]();
          },
          ceilings: undefined,
        };
      } catch (error) {
        void memory[Symbol.asyncDispose]();
        throw error;
      }
    }
    case 'router':
    case 'wholeEnvelope':
      throw new Error(`${entry.name}: ${entry.builder} is no facade`);
  }
};

// definition

// spec 12.2, 15.3, 15.11, 15.12; transcoding 10.2
test('plays every facade case of the limits but those a row of the support matrix excuses this side from', async () => {
  const file = JSON.parse(
    readFileSync(new URL('../../../../../spec/limits.json', import.meta.url), 'utf8')
  ) as ILimits;
  const facades = file.cases.filter(({ builder }) => {
    return FACADES.has(builder);
  });
  let played = 0;

  for (const entry of facades) {
    if (isExcused(entry)) {
      continue;
    }

    played += 1;

    if (entry.outcome === 'taken') {
      await using built = builtOf(entry);

      expect(built.ceilings ?? {}, entry.name).toMatchObject(entry.ceilings ?? {});
    } else {
      let reason: unknown;

      try {
        await using _built = builtOf(entry);
      } catch (error) {
        reason = error;
      }

      expect(reason, entry.name).toBeInstanceOf(ProgrammerError);
      expect((reason as Error).message, entry.name).toBe(limitRefusalOf(file, entry));
    }
  }

  // every builder played, none left out by a name the file does not use
  expect(
    new Set(
      facades.map(({ builder }) => {
        return builder;
      })
    )
  ).toEqual(FACADES);
  expect(played).toBeGreaterThan(0);
});
