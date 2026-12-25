import { expect, test } from '@playwright/test';
import { createClient } from '../../src/client/client';
import {
  CredentialScheme,
  FailureError,
  FailureScope,
  ProtocolCode,
} from '../../src/client/websocket-client';
import { createMetricsRegistry } from '../../src/router/shared/metrics-registry';
import { createServer } from '../../src/server/server';
import { violationsOf } from '../../src/service/service';
import { createMemoryTransportClient } from '../../src/transport/client/memory-transport-client';
import { createMemoryTransportServer } from '../../src/transport/server/memory-transport-server';
import { SignUpClient } from '../generated/demo/v1/sign_up_bead';
import { GLYPH_BYTES } from '../glyph';
import { offer, offerIdentity } from '../offer';
import type { Role } from '../procedures';
import { credentialsOf, drawSecret, keyOf } from '../token';

// constants

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** The demo's procedures as the wire has them: each at its id, of service 1 at its revision 1. */
const IDS = Object.freeze({
  ask: 10,
  burst: 14,
  changed: 13,
  clock: 11,
  counter: 5,
  download: 7,
  fail: 9,
  increment: 4,
  logout: 2,
  metrics: 16,
  read: 3,
  slow: 8,
  stats: 15,
  token: 12,
  upload: 6,
  whoami: 1,
});

/** What any call says of a write whose session's scope lacks it. */
const WRITE_REFUSED = 'a write needs a token whose scope holds write';

/** Every field of it breaks a rule, and the message's own rule too: an email and a phone both. */
const BROKEN = Object.freeze({
  email: 'ada@example',
  name: '9 Lives!',
  phone: '555-0100',
  seats: 12,
});

/** What a refusal of {@link BROKEN} carries, in the order spec 18.5 gives. */
const BROKEN_VIOLATIONS = Object.freeze([
  {
    fieldPath: 'name',
    message: 'does not match regex pattern `^[a-z][a-z0-9-]*$`',
    ruleId: 'string.pattern',
  },
  {
    fieldPath: 'seats',
    message: 'must be greater than or equal to 1 and less than or equal to 10',
    ruleId: 'int32.gte_lte',
  },
  { fieldPath: 'email', ruleId: 'string.pattern' },
  { fieldPath: 'phone', ruleId: 'string.pattern' },
  { message: 'only one of email, phone can be set', ruleId: 'message.oneof' },
]);

// helpers

/**
 * The demo's procedures offered on a server joined in memory to a client, connected; what the
 * server's transport heard, a message each; and the sign-up's client sides, the one that judges
 * before it sends among them.
 */
const connected = async () => {
  const transport = createMemoryTransportServer();
  const server = createServer({ transport });
  const client = createClient({ transport: createMemoryTransportClient() });
  const heard: unknown[] = [];

  offer(server, createMetricsRegistry());
  transport.on('message', (message) => {
    heard.push(message);
  });
  await transport.start();
  await client.connect({ server: transport });

  return {
    heard,
    judged: new SignUpClient(client, { validates: true }),
    sent: new SignUpClient(client),
    [Symbol.asyncDispose]: async () => {
      await client.disconnect();
      await transport.stop();
    },
  };
};

const procedureOf = (procedureName: keyof typeof IDS) => {
  return { procedureId: IDS[procedureName], procedureName, serviceId: 1, serviceRevision: 1 };
};

/**
 * The demo's procedures and its identity provider offered on a server that verifies its tokens,
 * joined in memory to a client, connected: a call by a procedure's name, its payloads as text or as
 * bytes, a token's login, what a subscription brings, and what the server's router reported.
 */
const connectedToProcedures = async () => {
  const secret = drawSecret();
  const transport = createMemoryTransportServer();
  const metricsRegistry = createMetricsRegistry();
  const server = createServer(
    { transport },
    { credentials: credentialsOf(secret), metricsRegistry }
  );
  const client = createClient({ transport: createMemoryTransportClient() });
  const reported: unknown[] = [];

  server.router.on('error', (error) => {
    reported.push(error);
  });
  offer(server, metricsRegistry);
  offerIdentity(server, keyOf(secret));
  await transport.start();
  await client.connect({ server: transport });

  const callBytes = (name: keyof typeof IDS, payload: Uint8Array): Promise<Uint8Array> => {
    return client.services.getRequest(procedureOf(name), {
      serializer: {
        decode: (bytes: Uint8Array) => {
          return bytes;
        },
        encode: (bytes: Uint8Array) => {
          return bytes;
        },
      },
    })(payload);
  };
  const call = async (name: keyof typeof IDS, payload = ''): Promise<string> => {
    return decoder.decode(await callBytes(name, encoder.encode(payload)));
  };
  const text = {
    decode: (bytes: Uint8Array) => {
      return decoder.decode(bytes);
    },
    encode: (value: string) => {
      return encoder.encode(value);
    },
  };

  return {
    call,
    callBytes,
    client,
    logIn: async (role: Role): Promise<void> => {
      client.router.credential = { scheme: CredentialScheme.JWT, token: await call('token', role) };
    },
    reported,
    subscribe: (name: 'changed' | 'counter', tell: (value: string) => void) => {
      return client.services.getNotification(procedureOf(name), {
        serializer: { ...text, decodeNotification: text.decode },
      })('', tell);
    },
    text,
    [Symbol.asyncDispose]: async () => {
      await client.disconnect();
      await transport.stop();
    },
  };
};

/** What a call that must fail threw. */
const thrownBy = async (call: Promise<unknown>): Promise<unknown> => {
  return call.then(
    () => {
      throw new Error('the call was answered');
    },
    (reason: unknown) => {
      return reason;
    }
  );
};

// definition

test.describe('offer', () => {
  test('signs up a request its rules take, its resolver answering', async () => {
    await using pair = await connected();

    const { welcome } = await pair.sent.signUp({
      email: 'ada@example.org',
      name: 'ada',
      seats: 2,
    });

    expect(welcome).toBe('welcome, ada: 2 seats held, confirmed by email to ada@example.org');
  });

  test('answers a request its rules refuse PAYLOAD_INVALID, each violation by its path', async () => {
    await using pair = await connected();

    const reason = await thrownBy(pair.sent.signUp(BROKEN));

    expect(reason).toBeInstanceOf(FailureError);
    expect((reason as FailureError).code).toBe(ProtocolCode.PAYLOAD_INVALID);
    expect((reason as FailureError).origin).toBe('peer');

    const read = violationsOf(reason as FailureError);

    expect(read.more).toBe(0);
    expect(read.violations).toMatchObject([...BROKEN_VIOLATIONS]);
    // * the message's own rule names no field
    expect(read.violations.at(-1)?.fieldPath).toBeUndefined();
  });

  test('refuses, judging first, before anything goes, with the same violations', async () => {
    await using pair = await connected();
    const before = pair.heard.length;

    const reason = await thrownBy(pair.judged.signUp(BROKEN));

    expect((reason as FailureError).code).toBe(ProtocolCode.PAYLOAD_INVALID);
    expect((reason as FailureError).origin).toBe('local');
    expect(violationsOf(reason as FailureError).violations).toMatchObject([...BROKEN_VIOLATIONS]);
    expect(pair.heard).toHaveLength(before);

    // the same request sent unjudged reaches the server, which refuses it
    await thrownBy(pair.sent.signUp(BROKEN));

    expect(pair.heard.length).toBeGreaterThan(before);
  });

  test("refuses a request of neither an email nor a phone by the message's own rule", async () => {
    await using pair = await connected();

    const reason = await thrownBy(pair.sent.signUp({ name: 'ada', seats: 1 }));

    expect(violationsOf(reason as FailureError)).toEqual({
      more: 0,
      violations: [
        {
          bounds: { fields: ['email', 'phone'], required: true },
          message: 'one of email, phone must be set',
          ruleId: 'message.oneof',
        },
      ],
    });
  });

  test('answers in the session of a token it issued, and refuses the same calls in none', async () => {
    await using demo = await connectedToProcedures();
    const refusal = { code: ProtocolCode.SESSION_REQUIRED };

    for (const name of ['read', 'whoami', 'logout', 'download', 'fail', 'ask', 'slow'] as const) {
      await expect(demo.call(name), name).rejects.toMatchObject(refusal);
    }

    await demo.logIn('reader');

    const { claims, end } = JSON.parse(await demo.call('whoami')) as {
      claims: { scope: string; sub: string };
      end: number;
    };

    expect(claims).toMatchObject({ scope: 'read', sub: 'demo-reader' });
    expect(end).toBeGreaterThan(Date.now());
    expect(await demo.call('read')).toMatch(/^\d+$/u);
    expect((await demo.callBytes('download', encoder.encode(''))).length).toBe(GLYPH_BYTES);
    expect(await demo.call('logout')).toBe('');
    expect(demo.reported).toEqual([]);
  });

  test('takes a write from a writer alone, and refuses a reader its reason', async () => {
    await using demo = await connectedToProcedures();
    const refusal = { code: ProtocolCode.ACCESS_DENIED, detail: WRITE_REFUSED };

    // * in no session, refused as a reader is
    await expect(demo.call('increment')).rejects.toMatchObject(refusal);
    await demo.logIn('reader');

    for (const name of ['increment', 'burst', 'upload'] as const) {
      await expect(demo.call(name), name).rejects.toMatchObject(refusal);
    }

    await demo.logIn('writer');

    const before = Number(await demo.call('read'));

    expect(await demo.call('increment')).toBe(String(before + 1));
    expect(await demo.call('burst')).toBe(String(before + 6));
    // the SHA-256 of "abc" (FIPS 180-4's example)
    expect(await demo.call('upload', 'abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    );
  });

  test('fails by the codes and details of its own, none reported as unlisted', async () => {
    await using demo = await connectedToProcedures();

    await expect(demo.call('token', 'admin')).rejects.toMatchObject({
      code: 1,
      detail: 'a role is reader or writer',
      scope: FailureScope.APPLICATION,
    });
    await demo.logIn('reader');
    await expect(demo.call('fail')).rejects.toMatchObject({
      code: 7,
      detail: 'this procedure fails, on purpose',
      scope: FailureScope.APPLICATION,
    });
    expect(demo.reported).toEqual([]);
  });

  test('tells the subscribers of every server each change, by its value and by a signal', async () => {
    await using writing = await connectedToProcedures();
    await using reading = await connectedToProcedures();
    const heard: string[] = [];
    const { promise: isTold, resolve: told } = Promise.withResolvers<void>();

    await writing.logIn('writer');
    await reading.logIn('reader');

    const before = Number(await reading.call('read'));
    const tell = (said: string): void => {
      heard.push(said);

      if (heard.length === 2) {
        told();
      }
    };

    await reading.subscribe('counter', (value) => {
      tell(`counter ${value}`);
    });
    await reading.subscribe('changed', (value) => {
      tell(`changed ${value}`);
    });
    await writing.call('increment');
    await isTold;

    expect(heard).toEqual([`counter ${String(before + 1)}`, 'changed ']);
  });

  test('asks its caller back by a command, whose answer is its own', async () => {
    await using demo = await connectedToProcedures();
    const asked: string[] = [];

    demo.client.services.getCommandResolver(procedureOf('clock'), { serializer: demo.text })(
      ({ payload }, response) => {
        asked.push(payload);

        return response('noon');
      }
    );
    await demo.logIn('reader');

    expect(await demo.call('ask')).toBe('noon');
    expect(asked).toEqual(['What time is it where you are?']);
  });

  test('says its health, its gauges and its metrics to a call in no session', async () => {
    await using demo = await connectedToProcedures();
    const stats = JSON.parse(await demo.call('stats')) as {
      gauges: object;
      health: { status: string };
    };

    expect(Object.keys(stats)).toEqual(['gauges', 'health']);
    expect(stats.health.status).toBe('pass');
    expect(await demo.call('metrics')).toContain('# TYPE ');
  });
});
