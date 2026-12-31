// The session a connection authenticated, over the in-memory transport: what its end takes with it,
// when its function is told that a kept token will not do, and what its gauges count (spec 13.6,
// 13.13, 13.14).

import { expect, test } from '@playwright/test';

import { createClient } from '../../client';
import { createMetricsRegistry, type IMetricsRegistry } from '../../debug/metrics-registry';
import { CredentialScheme, EnvelopeKind, ProtocolCode } from '../../envelope/constants';
import { createMemoryTransportClient } from '../../memory/memory-transport-client';
import { createMemoryTransportServer } from '../../memory/memory-transport-server';
import { createServer } from '../../server';
import { DisconnectError } from '../../failures/errors';
import { createTestClock } from '../../transport/__tests__/fixtures';
import type { IClock } from '../../runtime/clock';
import type { AccessTokenProvider } from '../authenticating';

// constants

const ISSUER = 'https://issuer.example';
const WHOAMI = { procedureId: 2, procedureName: 'whoami', serviceId: 1, serviceRevision: 1 };
const FEED = { procedureId: 7, procedureName: 'feed', serviceId: 1, serviceRevision: 1 };
const AUTHENTICATE = {
  maximumPayloadBytes: 65_535,
  procedureId: 1,
  procedureName: 'authenticate',
  serviceId: 0,
  serviceRevision: 1,
};
const NONE = { scheme: CredentialScheme.NONE } as const;
const text = {
  decode: (bytes: Uint8Array) => {
    return new TextDecoder().decode(bytes);
  },
  encode: (value: string) => {
    return new TextEncoder().encode(value);
  },
};

// helpers

const subOf = (session: { data?: unknown } | undefined): string => {
  const claims = session?.data as { order?: string; sub?: string } | undefined;

  return claims?.order ?? claims?.sub ?? 'nobody';
};

// a server whose verifier takes a token for its `sub`, ten minutes from its wall clock's reading
const fed = async (
  accessToken?: AccessTokenProvider,
  clock?: IClock,
  options?: {
    beforeVerified?: (token: string) => Promise<void>;
    refuseFirst?: boolean;
    maximumAnsweringCalls?: number;
    metricsRegistry?: IMetricsRegistry;
    serverMetrics?: IMetricsRegistry;
    withoutVerifier?: boolean;
    onVerify?: (token: string) => void;
    serverClock?: IClock;
  }
) => {
  const settling = Promise.withResolvers<undefined>();
  const answering = Promise.withResolvers<undefined>();
  const taken = Promise.withResolvers<undefined>();
  let shift = 0;
  const wall = () => {
    return (clock?.Date.now() ?? Date.now()) + shift;
  };
  let isHeld = false;
  let isFirst = true;
  const transport = createMemoryTransportServer({
    clock: options?.serverClock ?? {
      Date: {
        now: () => {
          return wall();
        },
      },
      clearInterval: (id) => {
        clearInterval(id as Parameters<typeof clearInterval>[0]);
      },
      clearTimeout: (id) => {
        clearTimeout(id as Parameters<typeof clearTimeout>[0]);
      },
      performance,
      setInterval: (run, every) => {
        return setInterval(run, every);
      },
      setTimeout: (run, wait) => {
        return setTimeout(run, wait);
      },
    },
  });
  const server = createServer(
    { transport },
    {
      credentials: {
        audiences: ['api'],
        verifyAccessToken:
          options?.withoutVerifier === true
            ? undefined
            : async ({ token }) => {
                options?.onVerify?.(token);

                if (isFirst) {
                  isFirst = false;
                  if (options?.refuseFirst === true) {
                    return undefined;
                  }
                }

                if (options?.beforeVerified !== undefined) {
                  await options.beforeVerified(token);
                }

                if (token === 'slow') {
                  await settling.promise;
                }

                if (token.startsWith('fault.')) {
                  throw new Error('the verifier failed');
                }

                if (token.startsWith('round-')) {
                  return {
                    aud: 'api',
                    exp: wall() / 1000 + 600,
                    iss: ISSUER,
                    order: token,
                    sub: 'ada',
                  };
                }

                if (token.startsWith('person-')) {
                  const sub = token.slice('person-'.length);

                  return {
                    aud: 'api',
                    exp: wall() / 1000 + 600,
                    iss: ISSUER,
                    sid: 'same-person',
                    ...(sub === 'without-sub' ? {} : { sub }),
                  };
                }

                return token.startsWith('refused')
                  ? undefined
                  : {
                      aud: 'api',
                      exp:
                        wall() / 1000 +
                        (token === 'long'
                          ? 3_600
                          : token === 'short'
                            ? 240
                            : token === 'brief'
                              ? 5
                              : 600),
                      iss: ISSUER,
                      sub: token === 'slow' || token.endsWith('.private') ? 'ada' : token,
                    };
              },
      },
      metricsRegistry: options?.serverMetrics,
    }
  );
  const heard: string[] = [];

  await transport.start();
  server.services.getRequestResolver(WHOAMI, { serializer: text })(({ session }, response) => {
    return response(subOf(session));
  });

  const { notify } = server.services.getNotificationResolver(FEED, {
    serializer: { ...text, encodeNotification: text.encode },
  })(async (_request, response) => {
    if (isHeld) {
      taken.resolve(undefined);
      await answering.promise;
    }

    return response('');
  });
  const client = createClient(
    { transport: createMemoryTransportClient({ clock }) },
    {
      accessToken,
      limits:
        options?.maximumAnsweringCalls === undefined
          ? undefined
          : { maximumAnsweringCalls: options.maximumAnsweringCalls },
      metricsRegistry: options?.metricsRegistry,
    }
  );

  client.router.on('error', () => {
    return undefined;
  });
  client.services.on('dropped', (_procedure, failure) => {
    heard.push(`ended ${String(failure?.code)}`);
  });
  await client.connect({ server: transport });

  return {
    answering,
    client,
    ask: async () => {
      try {
        return await client.services.getRequest(WHOAMI, { serializer: text })('');
      } catch (reason) {
        return String((reason as { code?: number }).code ?? (reason as Error).message);
      }
    },
    authenticate: async (token: string) => {
      const { payload } = await client.router.request(text.encode(`Bearer ${token}`), {
        options: { credential: NONE, timeout: 5_000 },
        procedure: AUTHENTICATE,
      });

      return new DataView(payload.buffer, payload.byteOffset).getUint32(0);
    },
    heard,
    hold: () => {
      isHeld = true;
    },
    notified: async () => {
      const read: string[] = [];

      await notify('one', {
        filter: ({ session }) => {
          read.push(subOf(session));

          return true;
        },
      });

      return read;
    },
    register: (options?: { credential?: typeof NONE }) => {
      return client.services
        .getNotification(FEED, {
          serializer: { ...text, decodeNotification: text.decode },
        })(
          '',
          () => {
            heard.push('heard');
          },
          options
        )
        .catch(() => {
          return undefined;
        });
    },
    server,
    settling,
    step: (by: number) => {
      shift += by;
    },
    taken,
  };
};

const ada = () => {
  return 'ada';
};

// tests

test.describe('the session a connection authenticated', () => {
  test('ends behind its answer what a call subscribed in a session ended since, another opened or not', async () => {
    for (const isOpenedAnew of [false, true]) {
      const { answering, ask, heard, hold, notified, register, server, taken } = await fed(ada);

      expect(await ask()).toBe('ada');
      hold();

      const registering = register();

      await taken.promise;
      await server.router.endSession({ issuer: ISSUER, sub: 'ada' });

      if (isOpenedAnew) {
        expect([await ask(), await ask()]).toEqual(['32', 'ada']);
      }

      answering.resolve(undefined);
      await registering;
      await expect
        .poll(() => {
          return heard;
        })
        .toEqual(['ended 32']);
      expect(await notified()).toEqual([]);
    }
  });

  // spec 13.14.6
  test('tells its function again that a kept token will not do after an ask that gave nothing', async () => {
    let kept = 'refused';
    let isAway = true;
    const { ask } = await fed(({ refresh }) => {
      if (refresh && isAway) {
        isAway = false;

        throw new Error('the network blinked');
      }

      kept = refresh ? 'ada' : kept;

      return kept;
    });

    expect([await ask(), await ask(), await ask()]).toEqual(['32', 'the network blinked', 'ada']);
  });

  test('tells its function again that a kept token will not do after an ask that outlasted its time', async () => {
    const clock = createTestClock();
    const asked = Promise.withResolvers<undefined>();
    const settling = Promise.withResolvers<string>();
    const told: boolean[] = [];
    // ! it reads no signal, and settles long after its ten seconds
    const { ask } = await fed(({ refresh }) => {
      told.push(refresh);

      if (told.length === 2) {
        asked.resolve(undefined);

        return settling.promise;
      }

      return refresh ? 'ada' : 'refused';
    }, clock);

    expect(await ask()).toBe('32');

    const under = ask();

    await asked.promise;
    await clock.tickAsync(10_000);
    expect(await under).toBe('no answer came in 5000 milliseconds');
    settling.resolve('refused');

    expect([await ask(), told]).toEqual(['ada', [false, true, true]]);
  });

  test('tells no ask so within the minute for one not told so that throws', async () => {
    const told: boolean[] = [];
    const { ask } = await fed(({ refresh }) => {
      told.push(refresh);

      if (told.length === 3) {
        throw new Error('the network blinked');
      }

      return 'refused';
    });

    for (let call = 0; call < 5; call += 1) {
      await ask();
    }

    expect(told).toEqual([false, true, false, false, false]);
  });

  test('tells no ask so within the minute of one its connection closed under', async () => {
    const asked = Promise.withResolvers<undefined>();
    const settling = Promise.withResolvers<string>();
    const told: boolean[] = [];
    const { ask, client } = await fed(({ refresh }) => {
      told.push(refresh);

      if (told.length === 2) {
        asked.resolve(undefined);

        return settling.promise;
      }

      return 'refused';
    });

    await ask();

    const under = ask();

    await asked.promise;
    await client.reconnect();
    await under;
    settling.resolve('refused');
    await ask();
    await ask();

    expect(told).toEqual([false, true, false, false]);
  });

  test("counts the timer of a credential's session alone as timed", async () => {
    const { ask, server } = await fed(ada);

    expect(await ask()).toBe('ada');
    expect(server.gauges().router.counts).toMatchObject({
      authenticatedSessions: 1,
      credentialSessions: 0,
      timedCredentialSessions: 0,
    });
  });

  test('ends what a session past its end held before another opens, its timer not come', async () => {
    const { ask, heard, notified, register, step } = await fed(ada);

    await register();
    step(700_000);

    expect([await ask(), await ask()]).toEqual(['32', 'ada']);
    expect(await notified()).toEqual([]);
    expect(heard).toEqual(['ended 32']);
  });

  test("opens no session for an authentication overtaken whose connection's session ended since", async () => {
    const { authenticate, notified, register, server, settling } = await fed();
    const slow = authenticate('slow');

    expect(await authenticate('ada')).toBeGreaterThan(0);
    await server.router.endSession({ issuer: ISSUER, sub: 'ada' });
    settling.resolve(undefined);

    expect(await slow).toBe(0);
    expect(server.gauges().router.counts['authenticatedSessions']).toBe(0);
    await register({ credential: NONE });
    expect(await notified()).toEqual(['nobody']);
  });
});

test('keeps the last of five authentications sent in one turn (spec 13.13.3)', async () => {
  let releaseFirst = Promise.withResolvers<void>();
  const pair = await fed(undefined, undefined, {
    beforeVerified: async (token) => {
      if (token.endsWith('-0')) {
        await releaseFirst.promise;
      }
    },
  });
  await using _client = pair.client;
  await using _server = pair.server;

  for (let round = 0; round < 200; round += 1) {
    releaseFirst = Promise.withResolvers<void>();
    const calls = Array.from({ length: 5 }, (_, index) => {
      return pair.authenticate(`round-${round}-${index}`);
    });
    const answered = Promise.all(calls);

    try {
      expect(await calls[4]).toBeGreaterThan(0);
    } finally {
      releaseFirst.resolve();
      await answered;
    }

    for (const left of await answered) {
      expect(left).toBeGreaterThan(0);
    }
    expect(await pair.ask()).toBe(`round-${round}-4`);
  }
});

test('keeps the first sub its connection learned, whatever tokens come after (spec 13.13.2)', async () => {
  const pair = await fed();
  await using _client = pair.client;
  await using server = pair.server;

  expect(await pair.authenticate('person-ada')).toBeGreaterThan(0);
  await expect(pair.register({ credential: NONE })).resolves.toBeDefined();
  expect(await pair.authenticate('person-without-sub')).toBeGreaterThan(0);
  await expect(pair.authenticate('person-bob')).rejects.toMatchObject({
    code: ProtocolCode.ACCESS_DENIED,
  });

  await server.router.endSession({ issuer: ISSUER, sub: 'ada' });
  expect(await pair.notified()).toEqual([]);
  await expect
    .poll(() => {
      return pair.heard;
    })
    .toEqual(['ended 32']);
});

test('sets and deletes no session on a connection that authenticated (spec 13.13.5)', async () => {
  const pair = await fed();
  await using _client = pair.client;
  await using server = pair.server;
  const handle = 'type=MEMORY;ip=local;ordinal=1';
  const { sessions } = server;
  const local = sessions.set(sessions.create(handle));

  expect(sessions.getOrElseSet(handle)).toEqual(local);
  expect(sessions.delete(handle)).toBe(true);
  expect(await pair.authenticate('ada')).toBeGreaterThan(0);

  const assertRefused = () => {
    for (const mutate of [
      () => {
        return sessions.set(sessions.create(handle));
      },
      () => {
        return sessions.getOrElseSet(handle);
      },
      () => {
        return sessions.delete(handle);
      },
    ]) {
      expect(mutate).toThrow('the connection authenticated by an access token keeps the session');
    }
    expect(sessions.get(handle)).toBeUndefined();
  };

  assertRefused();
  pair.step(700_000);
  assertRefused();
});

test('carries its token in no event, no trace and no report (spec 13.14)', async () => {
  const observed: unknown[] = [];
  const tokens = ['refused.private', 'fault.private', 'accepted.private'];
  const pair = await fed(() => {
    return tokens.shift();
  });
  await using client = pair.client;
  await using server = pair.server;

  client.router.on('debug', (envelope) => {
    observed.push(envelope);
  });
  client.router.on('error', (error) => {
    observed.push(String(error));
  });
  server.router.on('debug', (envelope) => {
    observed.push(envelope);
  });
  server.router.on('error', (error) => {
    observed.push(String(error));
  });
  server.router.on('accessRefused', (refusal) => {
    observed.push(refusal);
  });

  expect(await pair.ask()).toBe('32');
  expect(await pair.ask()).toBe(String(ProtocolCode.PROCEDURE_FAILED));
  expect(await pair.ask()).toBe('ada');
  expect(observed.length).toBeGreaterThan(1);
  expect(JSON.stringify(observed)).not.toContain('.private');
});

test("presents its connection's session for a call that gives no credential, and what it gives for any other (spec 13.14.1)", async () => {
  const asked = Promise.withResolvers<undefined>();
  const supplied = Promise.withResolvers<string>();
  const pair = await fed(() => {
    asked.resolve(undefined);

    return supplied.promise;
  });
  await using client = pair.client;
  await using _server = pair.server;

  const waiting = pair.ask();
  await asked.promise;

  const askPublicly = async () => {
    const { payload } = await client.router.request(new Uint8Array(), {
      options: { credential: NONE, timeout: 5_000 },
      procedure: WHOAMI,
    });

    return text.decode(payload);
  };

  expect(await askPublicly()).toBe('nobody');
  supplied.resolve('ada');
  expect(await waiting).toBe('ada');
  expect(await askPublicly()).toBe('ada');
});

test('holds a call until its connection authenticated, within its own timeout and its own signal, then sends it once (spec 13.14.2)', async () => {
  const clock = createTestClock();
  const asked = Promise.withResolvers<undefined>();
  const supplied = Promise.withResolvers<string>();
  let asks = 0;
  const pair = await fed(() => {
    asks += 1;
    asked.resolve(undefined);

    return supplied.promise;
  }, clock);
  await using client = pair.client;
  await using _server = pair.server;
  let expired = false;
  let sent = 0;
  client.router.on('debug', ({ direction, header }) => {
    if (
      direction === 'tx' &&
      header.kind === EnvelopeKind.REQUEST &&
      header.serviceId === WHOAMI.serviceId
    ) {
      sent += 1;
    }
  });
  const signal = new AbortController();
  const waiting = pair.ask();
  const timingOut = client.router.request(new Uint8Array(), {
    options: { timeout: 200 },
    procedure: WHOAMI,
  });
  const cancelled = client.router.request(new Uint8Array(), {
    options: { signal: signal.signal, timeout: 5_000 },
    procedure: WHOAMI,
  });
  const timeout = expect(timingOut)
    .rejects.toThrow(/200 milliseconds/u)
    .then(() => {
      expired = true;
    });
  const cancellation = expect(cancelled).rejects.toThrow();

  await asked.promise;
  await clock.tickAsync(199);
  expect(expired).toBe(false);
  signal.abort();
  await cancellation;
  await clock.tickAsync(1);
  await timeout;
  supplied.resolve('ada');

  expect(await waiting).toBe('ada');
  expect(asks).toBe(1);
  await clock.tickAsync(14_000);
  expect(sent).toBe(1);
});

test('fails a call disposed while it waits for authentication without sending it (spec 13.14.2)', async () => {
  const clock = createTestClock();
  const asked = Promise.withResolvers<void>();
  const supplied = Promise.withResolvers<string>();
  const pair = await fed(() => {
    asked.resolve();

    return supplied.promise;
  }, clock);
  await using client = pair.client;
  await using _server = pair.server;
  let sent = 0;
  client.router.on('debug', ({ direction, header }) => {
    if (
      direction === 'tx' &&
      header.kind === EnvelopeKind.REQUEST &&
      header.serviceId === WHOAMI.serviceId
    ) {
      sent += 1;
    }
  });

  const waiting = client.router.request(new Uint8Array(), {
    options: { timeout: 5_000 },
    procedure: WHOAMI,
  });
  try {
    await asked.promise;
    client.router[Symbol.dispose]();

    await expect(waiting).rejects.toThrow(new DisconnectError('the router was disposed'));
  } finally {
    supplied.resolve('ada');
  }
  await clock.tickAsync(14_000);
  expect(sent).toBe(0);
});

test('subscribes with none in writing while its function fails, and refuses any other credential on a registration (spec 13.14.1)', async () => {
  const clock = createTestClock();
  let asks = 0;
  const pair = await fed(() => {
    asks += 1;
    throw new Error('the issuer is away');
  }, clock);
  await using client = pair.client;
  await using _server = pair.server;

  const register = client.services.getNotification(FEED, {
    serializer: { ...text, decodeNotification: text.decode },
  });
  await expect(
    register(
      '',
      () => {
        return undefined;
      },
      // @ts-expect-error: NONE is the only credential a registration may give.
      { credential: { scheme: CredentialScheme.OPAQUE } }
    )
  ).rejects.toThrow('a registration gives no credential, or none in writing');

  await expect(pair.register({ credential: NONE })).resolves.toBeDefined();
  expect(await pair.notified()).toEqual(['nobody']);
  await clock.tickAsync(14_000);
  expect(asks).toBe(0);

  expect(await pair.ask()).toBe('the issuer is away');
  expect(asks).toBe(1);
});

test('fails the calls that wait for an authentication that fails, and the next call starts another (spec 13.14.2)', async () => {
  for (const [token, expected] of [
    [undefined, 'the issuer is away'],
    ['refused', String(ProtocolCode.SESSION_REQUIRED)],
    ['fault.private', String(ProtocolCode.PROCEDURE_FAILED)],
  ] as const) {
    const first = Promise.withResolvers<string>();
    const entered = Promise.withResolvers<undefined>();
    let asks = 0;
    const pair = await fed(() => {
      asks += 1;
      if (asks === 1) {
        entered.resolve(undefined);

        return first.promise;
      }

      return 'ada';
    });
    await using client = pair.client;
    await using _server = pair.server;

    const waiting = [pair.ask(), pair.ask(), pair.ask()];
    await entered.promise;
    if (token === undefined) {
      first.reject(new Error(expected));
    } else {
      first.resolve(token);
    }

    expect(await Promise.all(waiting)).toEqual([expected, expected, expected]);
    expect(asks).toBe(1);
    expect(client.transport.isOpen()).toBe(true);

    expect(await pair.ask()).toBe('ada');
    expect(asks).toBe(2);
  }
});

test('fails every call that would wait once its server said it takes no access token, and asks no more (spec 13.14.2)', async () => {
  const clock = createTestClock();
  const transport = createMemoryTransportServer({ clock });
  await using server = createServer({ transport });
  const entered = Promise.withResolvers<undefined>();
  const first = Promise.withResolvers<string>();
  let asks = 0;
  let reports = 0;
  await using client = createClient(
    { transport: createMemoryTransportClient({ clock }) },
    {
      accessToken: () => {
        asks += 1;
        if (asks === 1) {
          entered.resolve(undefined);

          return first.promise;
        }

        return 'ada';
      },
    }
  );
  client.router.on('error', () => {
    reports += 1;
  });
  server.services.getRequestResolver(WHOAMI, { serializer: text })((_, response) => {
    return response('public');
  });
  await transport.start();
  await client.connect({ server: transport });
  const request = client.services.getRequest(WHOAMI, { serializer: text });
  const refusal = {
    code: ProtocolCode.SERVICE_UNKNOWN,
    detail: 'its server takes no access token',
  };

  const waiting = Promise.all(
    Array.from({ length: 5 }, () => {
      return expect(request('')).rejects.toMatchObject(refusal);
    })
  );
  await entered.promise;
  first.resolve('ada');
  await waiting;
  await clock.tickAsync(64_000);

  await expect(request('')).rejects.toMatchObject(refusal);
  await expect(request('', { credential: NONE })).resolves.toBe('public');
  expect(asks).toBe(1);
  expect(reports).toBe(1);

  await client.reconnect();
  await expect(request('')).rejects.toMatchObject(refusal);
  expect(asks).toBe(2);
});

test('asks its function at the first call alone, at no connect, no reconnection and on no connection that is not open (spec 13.14.3)', async () => {
  const clock = createTestClock();
  let asks = 0;
  const pair = await fed(() => {
    asks += 1;

    return 'ada';
  }, clock);
  await using client = pair.client;
  await using _server = pair.server;

  await clock.tickAsync(64_000);
  await client.reconnect();
  await clock.tickAsync(64_000);
  expect(asks).toBe(0);
  expect(await pair.ask()).toBe('ada');

  await client.transport.disconnect();
  await pair.ask();
  await clock.tickAsync(64_000);
  expect(asks).toBe(1);
});

test('sends no call again that its server refused as its session ended, and authenticates before the next (spec 13.14.4)', async () => {
  const clock = createTestClock();
  let asks = 0;
  let sent = 0;
  const pair = await fed(() => {
    asks += 1;

    return 'ada';
  }, clock);
  await using client = pair.client;
  await using _server = pair.server;
  client.router.on('debug', ({ direction, header }) => {
    if (
      direction === 'tx' &&
      header.kind === EnvelopeKind.REQUEST &&
      header.serviceId === WHOAMI.serviceId
    ) {
      sent += 1;
    }
  });

  expect(await pair.ask()).toBe('ada');
  pair.step(700_000);
  expect(await pair.ask()).toBe('32');
  await clock.tickAsync(74_000);
  expect(sent).toBe(2);
  expect(asks).toBe(1);
  expect(await pair.ask()).toBe('ada');
  expect(sent).toBe(3);
  expect(asks).toBe(2);
});

test('asks again five minutes before the end, or halfway to it where that is later (spec 13.14.5)', async () => {
  for (const { renew, token } of [
    { renew: 3_300_000, token: 'long' },
    { renew: 120_000, token: 'short' },
  ]) {
    const clock = createTestClock();
    const asked = Promise.withResolvers<undefined>();
    const seen: boolean[] = [];
    const pair = await fed(({ refresh }) => {
      seen.push(refresh);
      if (refresh) {
        asked.resolve(undefined);
      }

      return token;
    }, clock);
    await using _client = pair.client;
    await using _server = pair.server;

    expect(await pair.ask()).toBe(token);
    await clock.tickAsync(renew - 1);
    expect(seen).toEqual([false]);
    await clock.tickAsync(1);
    await asked.promise;
    expect(seen).toEqual([false, true]);
  }
});

test('tells its function whether a token it kept will do, and sends again one its server refused (spec 13.14.6)', async () => {
  const clock = createTestClock();
  const renewal = Promise.withResolvers<undefined>();
  const told: boolean[] = [];
  const checked: string[] = [];
  const pair = await fed(
    ({ refresh }) => {
      told.push(refresh);
      if (told.length === 3) {
        renewal.resolve(undefined);
      }

      return 'short';
    },
    clock,
    {
      onVerify: (token) => {
        checked.push(token);
      },
      refuseFirst: true,
    }
  );
  await using _client = pair.client;
  await using _server = pair.server;

  expect(await pair.ask()).toBe('32');
  expect(await pair.ask()).toBe('short');
  expect(checked).toEqual(['short', 'short']);
  expect(told).toEqual([false, true]);

  await clock.tickAsync(120_000);
  await renewal.promise;
  expect(told).toEqual([false, true, true]);
});

test('tells its function for a call that a kept token will not do once a minute at most (spec 13.14.6)', async () => {
  const clock = createTestClock();
  const told: boolean[] = [];
  const checked: string[] = [];
  let token = 'refused';
  const pair = await fed(
    ({ refresh }) => {
      told.push(refresh);

      return token;
    },
    clock,
    {
      onVerify: (value) => {
        checked.push(value);
      },
    }
  );
  await using client = pair.client;
  await using _server = pair.server;

  expect(await pair.ask()).toBe('32');
  expect(await pair.ask()).toBe('32');
  await clock.tickAsync(500);
  expect(await pair.ask()).toBe('32');
  await clock.tickAsync(59_499);
  expect(await pair.ask()).toBe('32');
  expect(told).toEqual([false, true, false, false]);
  await clock.tickAsync(1);
  expect(await pair.ask()).toBe('32');
  expect(told).toEqual([false, true, false, false, true]);

  token = 'ada';
  expect(await pair.ask()).toBe('ada');
  pair.step(700_000);
  token = 'refused';
  expect(await pair.ask()).toBe('32');
  expect(told).toHaveLength(6);
  expect(await pair.ask()).toBe('32');
  await client.reconnect();
  expect(await pair.ask()).toBe('32');

  expect(told).toEqual([false, true, false, false, true, false, true, false]);
  expect(checked).toEqual([
    'refused',
    'refused',
    'refused',
    'refused',
    'refused',
    'ada',
    'refused',
    'refused',
  ]);
});

test('counts an authentication under its own procedure, at both ends (debugging 7.2)', async () => {
  for (const withoutVerifier of [false, true]) {
    const clientMetrics = createMetricsRegistry();
    const serverMetrics = createMetricsRegistry();
    const pair = await fed(ada, createTestClock(), {
      metricsRegistry: clientMetrics,
      serverMetrics,
      withoutVerifier,
    });
    await using _client = pair.client;
    await using _server = pair.server;

    const startedAtClient = 'bead_client_call_started_total{rpc_method="0/authenticate"}';
    const startedAtServer = 'bead_server_call_started_total{rpc_method="0/authenticate"}';
    const otherAtServer = 'bead_server_call_started_total{rpc_method="_OTHER"}';
    const serverSeries = withoutVerifier ? otherAtServer : startedAtServer;
    expect(clientMetrics.exposition().text).toContain(startedAtClient + ' 0\n');
    expect(serverMetrics.exposition().text).toContain(serverSeries + ' 0\n');
    expect(await pair.ask()).toBe(withoutVerifier ? String(ProtocolCode.SERVICE_UNKNOWN) : 'ada');
    expect(clientMetrics.exposition().text).toContain(startedAtClient + ' 1\n');
    expect(serverMetrics.exposition().text).toContain(serverSeries + ' 1\n');
    if (withoutVerifier) {
      expect(serverMetrics.exposition().text).not.toContain(startedAtServer);
    }
  }
});

test('counts a call and its duration from the turn it is made, its wait in it (spec 13.14.2)', async () => {
  const clock = createTestClock();
  const registry = createMetricsRegistry();
  let supplied = Promise.withResolvers<string>();
  const pair = await fed(
    () => {
      return supplied.promise;
    },
    clock,
    { metricsRegistry: registry }
  );
  await using client = pair.client;
  await using _server = pair.server;
  const request = client.services.getRequest(WHOAMI, { serializer: text });

  const waiting = request('');
  expect(registry.exposition().text).toContain(
    'bead_client_call_started_total{rpc_method="1/whoami"} 1\n'
  );
  await clock.tickAsync(300);
  supplied.resolve('ada');
  expect(await waiting).toBe('ada');
  expect(registry.exposition().text).toContain(
    'rpc_client_call_duration_seconds_sum{rpc_system_name="bead",rpc_method="1/whoami",rpc_status_code="OK"} 0.3\n'
  );

  await client.reconnect();
  supplied = Promise.withResolvers<string>();
  const expired = expect(request('', { timeout: 200 })).rejects.toThrow(/200 milliseconds/u);
  await clock.tickAsync(200);
  await expired;
  expect(registry.exposition().text).toContain(
    'bead_client_call_handled_total{rpc_method="1/whoami",error_type="timeout",rpc_status_code="timeout"} 1\n'
  );
  supplied.resolve('ada');
});

test('counts the calls that wait against those made after them, and never against the authentication (spec 13.14.2)', async () => {
  for (const publicCalls of [0, 1, 2]) {
    const limit = publicCalls === 0 ? 4 : 2;
    const clock = createTestClock();
    const supplied = Promise.withResolvers<string>();
    const asked = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    let asks = 0;
    let reached = 0;
    const pair = await fed(
      () => {
        asks += 1;
        asked.resolve();

        return supplied.promise;
      },
      clock,
      { maximumAnsweringCalls: limit }
    );
    await using client = pair.client;
    await using server = pair.server;
    const publicProcedure = { ...WHOAMI, procedureId: 3, procedureName: 'public' };
    server.services.getRequestResolver(publicProcedure, { serializer: text })(
      async (_request, response) => {
        reached += 1;
        if (reached === publicCalls) {
          held.resolve();
        }

        await released.promise;
        return response('public');
      }
    );
    const publicly = client.services.getRequest(publicProcedure, { serializer: text });
    const underway = Array.from({ length: publicCalls }, () => {
      return publicly('', { credential: NONE });
    });
    const publicAnswers = Promise.all(underway);
    const request = client.services.getRequest(WHOAMI, { serializer: text });
    const room = limit - publicCalls;

    try {
      if (publicCalls > 0) {
        await held.promise;
      }

      const pending = Array.from({ length: room }, () => {
        return request('');
      });
      const answers = Promise.all(pending);
      const excess = Array.from({ length: publicCalls === 0 ? 3 : 1 }, () => {
        return expect(request('')).rejects.toMatchObject({ code: ProtocolCode.CAPACITY_EXCEEDED });
      });
      await Promise.all(excess);

      if (room > 0) {
        await asked.promise;
        supplied.resolve('ada');
      }

      expect(await answers).toEqual(
        Array.from({ length: room }, () => {
          return 'ada';
        })
      );
      released.resolve();
      expect(await publicAnswers).toEqual(
        Array.from({ length: publicCalls }, () => {
          return 'public';
        })
      );
      await clock.tickAsync(14_000);
      expect(asks).toBe(room === 0 ? 0 : 1);
    } finally {
      supplied.resolve('ada');
      released.resolve();
    }
  }
});

test("ends its function's signal past ten seconds and as its connection closes, and lets it run to its end (spec 13.14.6)", async () => {
  for (const closes of [false, true]) {
    const clock = createTestClock();
    const started = Promise.withResolvers<AbortSignal>();
    const release = Promise.withResolvers<void>();
    const checked: string[] = [];
    const finished: boolean[] = [];
    let asks = 0;
    let firstSettled = false;
    const pair = await fed(
      async ({ signal }) => {
        asks += 1;
        if (asks === 1) {
          started.resolve(signal);
          await release.promise;
          firstSettled = true;

          return 'refused-late';
        }

        finished.push(firstSettled);

        return 'ada';
      },
      clock,
      {
        onVerify: (token) => {
          checked.push(token);
        },
      }
    );
    await using client = pair.client;
    await using _server = pair.server;
    const request = client.services.getRequest(WHOAMI, { serializer: text });
    const first = request('', { timeout: 20_000 });
    const failed = expect(first).rejects.toThrow();

    try {
      const signal = await started.promise;
      if (closes) {
        await client.reconnect();
      } else {
        await clock.tickAsync(9_999);
        expect(signal.aborted).toBe(false);
        await clock.tickAsync(1);
      }

      await failed;
      expect(signal.aborted).toBe(true);
      expect(firstSettled).toBe(false);

      const next = request('', { timeout: 20_000 });
      await clock.tickAsync(5_000);
      expect(asks).toBe(1);
      expect(checked).toEqual([]);
      release.resolve();

      expect(await next).toBe('ada');
      expect(finished).toEqual([true]);
      expect(checked).toEqual(['ada']);
    } finally {
      release.resolve();
    }
  }
});

test('drops what its verifier settles to once its connection closed', async () => {
  const clock = createTestClock();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const pair = await fed(undefined, clock, {
    beforeVerified: async () => {
      entered.resolve();
      await release.promise;
    },
    serverClock: clock,
  });
  await using client = pair.client;
  await using server = pair.server;
  const heard: string[] = [];
  server.router.on('debug', ({ direction }) => {
    heard.push(direction);
  });

  const answered = expect(pair.authenticate('ada')).rejects.toThrow();
  try {
    await entered.promise;
    await client.transport.disconnect();
    await answered;
    const before = heard.length;
    await clock.tickAsync(1_000);
    release.resolve();
    await clock.tickAsync(4_000);
    expect(heard).toHaveLength(before);
    expect(server.gauges().router.counts['authenticatedSessions']).toBe(0);
  } finally {
    release.resolve();
  }
});

test('asks again after an ask that failed or gave the token in force, and times none past the end (spec 13.14.5)', async () => {
  const clock = createTestClock();
  const told: boolean[] = [];
  const checked: string[] = [];
  const pair = await fed(
    ({ refresh }) => {
      told.push(refresh);
      if (told.length === 2) {
        throw new Error('the issuer did not answer');
      }

      return 'brief';
    },
    clock,
    {
      onVerify: (token) => {
        checked.push(token);
      },
    }
  );
  await using client = pair.client;
  await using _server = pair.server;

  expect(await pair.ask()).toBe('brief');
  await clock.tickAsync(2_499);
  expect(told).toEqual([false]);
  await clock.tickAsync(1);
  expect(told).toEqual([false, true]);
  await clock.tickAsync(1_249);
  expect(told).toEqual([false, true]);
  await clock.tickAsync(1);
  expect(told).toEqual([false, true, true]);
  await clock.tickAsync(999);
  expect(told).toEqual([false, true, true]);
  await clock.tickAsync(1);
  expect(told).toEqual([false, true, true, true]);
  expect(client.transport.isOpen()).toBe(true);
  expect(checked).toEqual(['brief']);

  await clock.tickAsync(74_250);
  expect(told).toEqual([false, true, true, true]);
  expect(checked).toEqual(['brief']);
  expect(client.transport.isOpen()).toBe(true);
});

const callAfterRefusedRenewal = async (answerDelay: number): Promise<void> => {
  const clock = createTestClock(0);
  const verifying = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const set = clock.setTimeout;
  const reason = new Error('the clock refuses this renewal');
  const reported: unknown[] = [];
  let asks = 0;
  let checked = 0;
  clock.setTimeout = (callback, delay) => {
    if (delay === 300_000) {
      throw reason;
    }

    return set(callback, delay);
  };
  const pair = await fed(
    () => {
      asks += 1;

      return 'ada';
    },
    clock,
    {
      beforeVerified: async () => {
        if (checked === 1 && answerDelay > 0) {
          verifying.resolve();
          await release.promise;
        }
      },
      onVerify: () => {
        checked += 1;
      },
      serverClock: clock,
    }
  );
  await using client = pair.client;
  await using _server = pair.server;
  client.router.on('error', (error) => {
    reported.push(error);
  });

  const first = pair.ask();
  if (answerDelay > 0) {
    await verifying.promise;
    await clock.tickAsync(answerDelay);
    release.resolve();
  }
  expect(await first).toBe('ada');
  expect(reported).toEqual([reason]);
  await clock.tickAsync(599_999 - answerDelay);
  expect(await pair.ask()).toBe('ada');
  expect(asks).toBe(1);
  expect(checked).toBe(1);
  await clock.tickAsync(2);
  if (answerDelay > 0) {
    expect(pair.server.gauges().router.counts['authenticatedSessions']).toBe(1);
  }
  expect(await pair.ask()).toBe('ada');
  expect(asks).toBe(2);
  expect(checked).toBe(2);
  expect(client.transport.isOpen()).toBe(true);
};

test('reports a timer its clock refuses, and authenticates at the first call past the end (spec 13.14.5)', async () => {
  await callAfterRefusedRenewal(0);
});

test("counts its session's end from the moment its request left (spec 13.14.4)", async () => {
  await callAfterRefusedRenewal(300);
});

test('counts a call that waited by how its wait ended (debugging 9.6)', async () => {
  for (const [token, status] of [
    ['throws', 'error'],
    ['refused', 'SESSION_REQUIRED'],
    ['fault.ignored', 'PROCEDURE_FAILED'],
    ['waits', 'timeout'],
  ] as const) {
    const clock = createTestClock();
    const registry = createMetricsRegistry();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<string>();
    const pair = await fed(
      () => {
        if (token === 'throws') {
          throw new Error('the issuer did not answer');
        }

        started.resolve();

        return token === 'waits' ? release.promise : token;
      },
      clock,
      { metricsRegistry: registry }
    );
    await using client = pair.client;
    await using _server = pair.server;
    const request = client.services.getRequest(WHOAMI, { serializer: text });
    const refused = expect(request('', { timeout: 20_000 })).rejects.toThrow();

    try {
      if (token === 'waits') {
        await started.promise;
        await clock.tickAsync(10_000);
      }

      await refused;
      const labels =
        'rpc_method="1/whoami",error_type="' + status + '",rpc_status_code="' + status + '"';
      const exposition = registry.exposition().text;
      expect(exposition).toContain('bead_client_call_handled_total{' + labels + '} 1\n');
      expect(exposition).toContain(
        'rpc_client_call_duration_seconds_count{rpc_system_name="bead",' + labels + '} 1\n'
      );
      expect(client.transport.isOpen()).toBe(true);
    } finally {
      release.resolve('ada');
    }
  }
});

test("asks one at a time, outside its application's call (spec 13.14.6)", async () => {
  const clock = createTestClock();
  const started = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const seen: boolean[] = [];
  let calling = false;
  let firstSettled = false;
  const pair = await fed(async () => {
    seen.push(calling);
    if (seen.length === 1) {
      started.resolve();
      await released.promise;
      firstSettled = true;
    } else {
      expect(firstSettled).toBe(true);
    }

    return 'ada';
  }, clock);
  await using client = pair.client;
  await using _server = pair.server;
  const request = client.services.getRequest(WHOAMI, { serializer: text });

  calling = true;
  const first = request('');
  calling = false;
  const closed = expect(first).rejects.toThrow();
  try {
    await started.promise;
    expect(seen).toEqual([false]);
    await client.reconnect();
    await closed;
    const next = request('');
    await clock.tickAsync(0);
    expect(seen).toEqual([false]);
    released.resolve();
    expect(await next).toBe('ada');
    expect(seen).toEqual([false, false]);
  } finally {
    released.resolve();
  }
});

test('leaves its connection anonymous when its function gives none, and asks again on the next connection (spec 13.14.7)', async () => {
  const clock = createTestClock();
  let asks = 0;
  const pair = await fed(() => {
    asks += 1;

    return undefined;
  }, clock);
  await using client = pair.client;
  await using _server = pair.server;

  expect(await pair.ask()).toBe('nobody');
  await clock.tickAsync(64_000);
  expect(await pair.ask()).toBe('nobody');
  expect(asks).toBe(1);
  await client.reconnect();

  expect(await pair.ask()).toBe('nobody');
  expect(asks).toBe(2);
});

test("lets its connection go as lost for another's token, and for a function that gives none any more (spec 13.14.8)", async () => {
  for (const replacement of ['grace', undefined]) {
    const clock = createTestClock();
    let token: string | undefined = 'ada';
    const pair = await fed(() => {
      return token;
    }, clock);
    await using client = pair.client;
    await using server = pair.server;
    const closed: boolean[] = [];
    let sent = 0;
    client.transport.on('close', (wasClean) => {
      closed.push(wasClean);
    });
    client.router.on('debug', ({ direction, header }) => {
      if (
        direction === 'tx' &&
        header.kind === EnvelopeKind.REQUEST &&
        header.serviceId === WHOAMI.serviceId
      ) {
        sent += 1;
      }
    });

    expect(await pair.ask()).toBe('ada');
    token = replacement;
    await server.router.endSession({ issuer: ISSUER, sub: 'ada' });
    expect(await pair.ask()).toBe('32');
    await pair.ask();
    await expect
      .poll(() => {
        return closed;
      })
      .toEqual([false]);
    await clock.tickAsync(4_000);
    expect(closed).toEqual([false]);
    expect(sent).toBe(2);
    expect(client.transport.isOpen()).toBe(false);
    await client.reconnect();
    expect(await pair.ask()).toBe(replacement ?? 'nobody');
  }
});
