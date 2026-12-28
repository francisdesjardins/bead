import { UninterpretedOption_NamePartSchema } from '@bufbuild/protobuf/wkt';
import { create } from '@bufbuild/protobuf';
import { ProbeSchema } from '../../envelope/__tests__/codecs_pb';
import { expect, test } from '@playwright/test';
import { protoCodecOf } from '../../proto/codec';
import { notificationsOf } from '../../router/__tests__/server-fixtures';
import { FailureScope, ProtocolCode } from '../../envelope/constants';
import { FailureError } from '../../failures/errors';
import { createMetricsRegistry } from '../../debug/metrics-registry';
import { type IPayloadCodec, PAYLOAD_CODECS } from '../../envelope/payloads';
import type { IDebugEvent, IProcedure } from '../../router/types';
import { violationsOf } from '../../failures/violations';
import { ProgrammerError } from '../../transport/errors';
import { commandOf, requestOf, type ServiceProcedures } from '../descriptors';
import { createServiceClient, type IServiceClient, type ServiceCommandResolvers } from '../client';
import { createServiceServer } from '../server';
import {
  at,
  CONNECTION,
  connectWorker,
  deprecationsIn,
  GreeterFailures,
  GreeterProcedures,
  NOT_EMPTY,
  NOT_EMPTY_DETAIL,
  notEmpty,
  SHARED_ADDRESSES,
} from './fixtures';

// helpers

const loud = {
  admits: () => {
    return true;
  },
};

/** A procedure of service 8 that echoes a text, judged by {@link notEmpty}; one that notifies too. */
const ECHO_PROCEDURES = Object.freeze({
  echo: requestOf({
    admission: 'none',
    failures: {},
    procedure: { procedureId: 1, procedureName: 'echo', serviceId: 8, serviceRevision: 1 },
    request: PAYLOAD_CODECS.text,
    result: PAYLOAD_CODECS.text,
    validate: notEmpty,
  }),
  news: requestOf({
    admission: 'none',
    failures: {},
    notification: PAYLOAD_CODECS.text,
    procedure: { procedureId: 2, procedureName: 'news', serviceId: 8, serviceRevision: 1 },
    request: PAYLOAD_CODECS.text,
    result: PAYLOAD_CODECS.text,
    validate: notEmpty,
  }),
});

/**
 * A procedure of service 8 whose request and result are a proto2 `NamePart`, which requires both
 * its fields, each side's codec `proto` or `raw` as given: a peer that reads its payload as `raw`
 * sends what a Bead writer of the message never writes.
 */
const namePartOf = ({ request, result }: { request: 'proto' | 'raw'; result: 'proto' | 'raw' }) => {
  const codecOf = (encoding: 'proto' | 'raw') => {
    return encoding === 'proto'
      ? (protoCodecOf(UninterpretedOption_NamePartSchema) as IPayloadCodec<unknown>)
      : (PAYLOAD_CODECS.raw as IPayloadCodec<unknown>);
  };

  return Object.freeze({
    part: requestOf({
      admission: 'none',
      failures: {},
      procedure: { procedureId: 1, procedureName: 'part', serviceId: 8, serviceRevision: 1 },
      request: codecOf(request),
      result: codecOf(result),
    }),
  });
};

// a NamePart that leaves is_extension unset, `name_part` "a" alone
const PARTIAL = Uint8Array.of(0x0a, 0x01, 0x61);

// what the refusal's cause says of the field it leaves unset, its reason 17.2's words
const UNSET =
  'a proto message leaves google.protobuf.UninterpretedOption.NamePart.is_extension unset';

/** What `call` fails with; a call that is taken fails the test. */
const failureOf = (call: PromiseLike<unknown>): Promise<FailureError> => {
  return Promise.resolve(call).then(
    () => {
      throw new Error('the call was taken');
    },
    (error: unknown) => {
      return error as FailureError;
    }
  );
};

// definition

test.describe('createServiceClient', () => {
  test('a command registration refused by the router leaves the service registration free', async () => {
    await using connected = await connectWorker();
    const procedures = { clock: GreeterProcedures.clock };
    const client = createServiceClient(procedures, connected.client);
    const other = createServiceClient(procedures, connected.client);
    other.on('clock', (_request, response) => {
      return response('noon');
    });
    const register = () => {
      client.on('clock', (_request, response) => {
        return response('midnight');
      });
    };

    const errors: unknown[] = [];
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        register();
      } catch (error) {
        errors.push(error);
      }
    }
    expect(errors).toHaveLength(2);
    expect(errors[0]).toBeInstanceOf(ProgrammerError);
    expect((errors[1] as Error).message).toBe((errors[0] as Error).message);

    const greeter = createServiceServer(procedures);
    greeter.offer(connected.server);
    await expect(greeter.to(CONNECTION).command.clock('now')).resolves.toBe('noon');
  });

  test('reads a typed proto message nested 100 deep over a Bead transport', async () => {
    await using connected = await connectWorker();
    const codec = protoCodecOf(ProbeSchema);
    const procedures = Object.freeze({
      deep: requestOf({
        admission: 'none',
        failures: {},
        procedure: { serviceId: 8, serviceRevision: 1, procedureId: 41, procedureName: 'deep' },
        request: codec,
        result: codec,
      }),
    });
    const server = createServiceServer(procedures);
    server.on('deep', (request, response) => {
      return response(request.payload);
    });
    server.offer(connected.server);
    const client = createServiceClient(procedures, connected.client);
    let payload = create(ProbeSchema, { text: 'leaf' });
    for (let depth = 0; depth < 100; depth += 1) {
      payload = create(ProbeSchema, { child: payload });
    }

    let leaf = await client.request.deep(payload);
    for (let depth = 0; depth < 100; depth += 1) {
      expect(leaf.child).toBeDefined();
      leaf = leaf.child!;
    }
    expect(leaf.text).toBe('leaf');
  });

  test('admits a command by its rule', async () => {
    await using connected = await connectWorker();
    const greeter = createServiceServer(GreeterProcedures, {
      admissions: { loud },
    });
    const client = createServiceClient(GreeterProcedures, connected.client);
    const refused = await (async () => {
      try {
        await greeter.to(CONNECTION).command.guarded('who', { timeout: 1_000 });
      } catch (error) {
        return error;
      }

      return undefined;
    })();

    greeter.on('login', (request, response) => {
      const { sessions } = connected.server;

      sessions.set(sessions.create(request.connectionHandle));

      return response('in');
    });
    client.on('clock', (_request, response) => {
      return response('noon');
    });
    client.on('guarded', (request, response) => {
      return response(`guarded ${request.payload}`);
    });

    // * before the offer, no command is made: the refusal is the layer's, not the router's
    expect(refused).toBeInstanceOf(ProgrammerError);

    greeter.offer(connected.server);

    const call = { timeout: 1_000 };
    const { command } = greeter.to(CONNECTION);

    await expect(command.clock('now', call)).resolves.toBe('noon');
    await expect(command.guarded('who', call)).rejects.toMatchObject({
      code: ProtocolCode.SESSION_REQUIRED,
      detail: 'the call runs in no session',
    });

    // a session learned by the client: the server's command runs in it
    await client.request.login('ada');

    await expect(command.guarded('who', call)).resolves.toBe('guarded who');
  });

  test('refuses a command admitted by a hook, which a client side is given none of', async () => {
    await using connected = await connectWorker();
    const refusal = new ProgrammerError(
      'clock is admitted by the hook loud, which a client side is given none of'
    );

    for (const admission of [{ hook: 'loud' }, { allOf: ['session', { hook: 'loud' }] }] as const) {
      const procedures = Object.freeze({
        clock: commandOf({
          admission,
          failures: {},
          procedure: { procedureId: 9, procedureName: 'clock', serviceId: 8, serviceRevision: 1 },
          request: PAYLOAD_CODECS.text,
          result: PAYLOAD_CODECS.text,
        }),
      });
      const client = createServiceClient(procedures, connected.client);

      expect(() => {
        client.on('clock', (_request, response) => {
          return response('noon');
        });
      }).toThrow(refusal);
    }
  });

  test('makes each requester and notification once, at its window', async () => {
    await using connected = await connectWorker();
    const declared: string[] = [];
    const { router } = connected.client;
    const declareRequester = router.declareRequester;

    router.declareRequester = (procedure: IProcedure) => {
      declared.push(procedure.procedureName);

      return declareRequester(procedure);
    };

    const client = createServiceClient(GreeterProcedures, connected.client, {
      windows: { news: 4 },
    });

    expect(client.notifications.news.window).toBe(4);
    expect(Object.keys(client.request).toSorted()).toEqual([
      'login',
      'news',
      'sayHello',
      'shout',
      'whoami',
    ]);
    // * the notification's subscribing call is a requester of its own procedure, declared with it
    expect(declared.toSorted()).toEqual(['login', 'news', 'news', 'sayHello', 'shout', 'whoami']);
    // the same procedure at the same window gives the same notification; at another, a refusal
    expect(
      createServiceClient(GreeterProcedures, connected.client, { windows: { news: 4 } })
        .notifications.news
    ).toBe(client.notifications.news);
    expect(() => {
      return createServiceClient(GreeterProcedures, connected.client);
    }).toThrow(ProgrammerError);
  });

  test('a request to a procedure that notifies opens no subscription', async () => {
    await using connected = await connectWorker();
    const greeter = createServiceServer(GreeterProcedures, {
      admissions: { loud },
    });
    const client = createServiceClient(GreeterProcedures, connected.client);
    const opened: boolean[] = [];

    greeter.on('news', (request, response) => {
      opened.push(request.header.opensSubscription === true);

      return response('headlines');
    });
    greeter.offer(connected.server);

    await expect(client.request.news('today')).resolves.toBe('headlines');
    expect(opened).toEqual([false]);
    expect(notificationsOf(connected.server.router).subscriptions()).toEqual([]);
  });

  test('refuses a window for a procedure that does not notify', async () => {
    await using connected = await connectWorker();

    expect(() => {
      return createServiceClient(GreeterProcedures, connected.client, {
        windows: { sayHello: 1 } as never,
      });
    }).toThrow(ProgrammerError);
    expect(() => {
      return createServiceClient(GreeterProcedures, connected.client, {
        windows: { news: 0 },
      });
    }).toThrow(ProgrammerError);
  });

  test('refuses two procedures at one address, under two names or one, before its windows', async () => {
    await using connected = await connectWorker();
    const news = at(9, 2).notifying('news');

    for (const { procedures, refusal } of SHARED_ADDRESSES) {
      expect(() => {
        return createServiceClient(procedures, connected.client);
      }).toThrow(new ProgrammerError(refusal));
      // * a window for no procedure that notifies, which a service of distinct addresses is refused for
      expect(() => {
        return createServiceClient(procedures, connected.client, {
          windows: { gone: 1 } as never,
        });
      }).toThrow(new ProgrammerError(refusal));
    }

    // * a client side refused makes nothing: its client takes the notification at another window
    expect(() => {
      return createServiceClient({ news, other: at(9, 2).notifying('other') }, connected.client, {
        windows: { news: 1 },
      });
    }).toThrow(new ProgrammerError('other is at 9/2, where the service holds news already'));
    expect(
      createServiceClient({ news }, connected.client, { windows: { news: 2 } }).notifications.news
        .window
    ).toBe(2);
  });

  test('makes the requester and the notification of each of two procedures of one name', async () => {
    await using connected = await connectWorker();
    const client = createServiceClient(
      { news: at(9, 1).notifying('news'), newsToo: at(9, 2).notifying('news') },
      connected.client,
      { windows: { news: 3 } }
    );
    const { news, newsToo } = client.notifications;

    expect([news.procedureId, newsToo.procedureId]).toEqual([1, 2]);
    expect([client.request.news.procedureId, client.request.newsToo.procedureId]).toEqual([1, 2]);
    // * a window is given by its member's key, so the one left out goes unpaced
    expect([news.window, newsToo.window]).toEqual([3, undefined]);
  });

  test('fails a call before it goes with PAYLOAD_INVALID, when its options say so, and sends nothing', async () => {
    await using connected = await connectWorker();
    const echo = createServiceServer(ECHO_PROCEDURES);
    const sent: string[] = [];
    const steps: IDebugEvent[] = [];

    echo.on('echo', (request, response) => {
      sent.push(request.payload);

      return response(request.payload);
    });
    echo.on('news', (_request, response) => {
      return response('');
    });
    echo.offer(connected.server);

    const validating = createServiceClient(ECHO_PROCEDURES, connected.client, { validates: true });
    const trusting = createServiceClient(ECHO_PROCEDURES, connected.client);

    connected.client.services.on('debug', (_error, info) => {
      steps.push(info);
    });

    const refused = await failureOf(validating.request.echo(''));

    expect(refused).toBeInstanceOf(FailureError);
    expect(refused).toMatchObject({
      code: ProtocolCode.PAYLOAD_INVALID,
      destinationId: undefined,
      detail: NOT_EMPTY_DETAIL,
      origin: 'local',
      procedureAddress: { procedureId: 1, serviceId: 8 },
      scope: FailureScope.PROTOCOL,
      side: 'client',
    });
    expect(violationsOf(refused)).toEqual({ more: 0, violations: [NOT_EMPTY] });
    // * a call refused before it goes: its tx step names no call, then its failure
    expect(
      steps.map(({ callId, direction }) => {
        return [direction, callId];
      })
    ).toEqual([
      ['tx', undefined],
      ['rx', undefined],
    ]);
    // the server's layer holds it too: the request went, and its resolver never saw it
    expect((await failureOf(trusting.request.echo(''))).code).toBe(ProtocolCode.PAYLOAD_INVALID);
    expect(sent).toEqual([]);
    await expect(validating.request.echo('hi')).resolves.toBe('hi');
    expect(sent).toEqual(['hi']);
  });

  test('validates a subscribing request as a plain one, when its options say so', async () => {
    await using connected = await connectWorker();
    const echo = createServiceServer(ECHO_PROCEDURES);
    const subscribed: string[] = [];

    echo.on('echo', (request, response) => {
      return response(request.payload);
    });
    echo.on('news', (request, response) => {
      subscribed.push(request.payload);
      response.registerNotification();

      return response(request.payload);
    });
    echo.offer(connected.server);

    const validating = createServiceClient(ECHO_PROCEDURES, connected.client, { validates: true });
    const refused = await failureOf(
      validating.notifications.news('', () => {
        return undefined;
      })
    );

    expect(refused).toMatchObject({
      code: ProtocolCode.PAYLOAD_INVALID,
      detail: NOT_EMPTY_DETAIL,
      origin: 'local',
    });
    expect(subscribed).toEqual([]);
  });

  test('answers PAYLOAD_INVALID to a command its rules refuse, before its resolver', async () => {
    await using connected = await connectWorker();
    const procedures = Object.freeze({
      shout: commandOf({
        admission: 'none',
        failures: {},
        procedure: { procedureId: 3, procedureName: 'shout', serviceId: 8, serviceRevision: 1 },
        request: PAYLOAD_CODECS.text,
        result: PAYLOAD_CODECS.text,
        validate: notEmpty,
      }),
    });
    const server = createServiceServer(procedures);
    const client = createServiceClient(procedures, connected.client);
    const heard: string[] = [];

    client.on('shout', (request, response) => {
      heard.push(request.payload);

      return response(request.payload.toUpperCase());
    });
    server.offer(connected.server);

    const refused = await failureOf(server.to(CONNECTION).command.shout('', { timeout: 1_000 }));

    expect(refused).toMatchObject({
      code: ProtocolCode.PAYLOAD_INVALID,
      detail: NOT_EMPTY_DETAIL,
      origin: 'peer',
    });
    expect(heard).toEqual([]);
    await expect(server.to(CONNECTION).command.shout('hi', { timeout: 1_000 })).resolves.toBe('HI');
    expect(heard).toEqual(['hi']);
  });

  // debugging 9.6.5
  test('counts a call its rules refuse before it goes as PAYLOAD_INVALID, started and ended in its turn', async () => {
    const clientMetricsRegistry = createMetricsRegistry();
    await using connected = await connectWorker({ clientMetricsRegistry });
    const echo = createServiceServer(ECHO_PROCEDURES);
    const validating = createServiceClient(ECHO_PROCEDURES, connected.client, { validates: true });
    const labels = 'rpc_method="8/echo"';
    const steps: [unknown, IDebugEvent][] = [];

    echo.on('echo', (request, response) => {
      return response(request.payload);
    });
    echo.on('news', (_request, response) => {
      return response('');
    });
    echo.offer(connected.server);
    connected.client.services.on('debug', (error, info) => {
      steps.push([error, info]);
    });

    const refused = failureOf(validating.request.echo(''));
    // * read in the turn the call started: it started, and it ended there
    const { text } = clientMetricsRegistry.exposition();

    expect(text).toContain(`bead_client_call_started_total{${labels}} 1\n`);
    expect(text).toContain(
      `bead_client_call_handled_total{${labels},error_type="PAYLOAD_INVALID",rpc_status_code="PAYLOAD_INVALID"} 1\n`
    );
    expect(text).toContain(
      `rpc_client_call_duration_seconds_count{rpc_system_name="bead",${labels},error_type="PAYLOAD_INVALID",rpc_status_code="PAYLOAD_INVALID"} 1\n`
    );
    expect((await refused).code).toBe(ProtocolCode.PAYLOAD_INVALID);

    // its tx step told as it was refused, naming no call, then its failure
    const [[txError, txStep] = [], [rxError, rxStep] = []] = steps;

    expect(steps).toHaveLength(2);
    expect([txStep?.direction, txStep?.callId, txStep?.tx, txError]).toEqual([
      'tx',
      undefined,
      '',
      null,
    ]);
    expect([rxStep?.direction, rxStep?.callId]).toEqual(['rx', undefined]);
    expect(rxError).toBeInstanceOf(FailureError);
    expect((rxError as FailureError).code).toBe(ProtocolCode.PAYLOAD_INVALID);
  });

  test("a mapped member keeps its descriptor's @deprecated", async () => {
    // * each requester, notification, window and command resolver of a deprecated descriptor is flagged at each use, and none of another
    expect(await deprecationsIn('deprecated-client-uses.ts')).toEqual({
      directives: 5,
      files: 1,
      reports: [],
    });
  });

  test('refuses to answer what is no command of its service, a command twice, and a window of what it does not hold', async () => {
    await using connected = await connectWorker();
    const client = createServiceClient(GreeterProcedures, connected.client);
    const answer = (_request: unknown, response: (result: string) => Promise<void>) => {
      return response('noon');
    };

    expect(() => {
      client.on('sayHello' as 'clock', answer);
    }).toThrow(new ProgrammerError("sayHello is no command this service's client answers"));
    expect(() => {
      client.on('toString' as 'clock', answer);
    }).toThrow(new ProgrammerError("toString is no command this service's client answers"));
    client.on('clock', answer);
    expect(() => {
      client.on('clock', answer);
    }).toThrow(new ProgrammerError('clock is already a registered resolver'));
    expect(() => {
      return createServiceClient(GreeterProcedures, connected.client, {
        windows: { toString: 1 } as never,
      });
    }).toThrow(
      new ProgrammerError(
        'a window is given for toString, which is no procedure of this service that notifies'
      )
    );
    expect(() => {
      return createServiceClient(
        { ...GreeterProcedures, gone: undefined } as never,
        connected.client,
        {
          windows: { gone: 1 } as never,
        }
      );
    }).toThrow(
      new ProgrammerError(
        'a window is given for gone, which is no procedure of this service that notifies'
      )
    );
  });

  test("registers every command's resolver of a set", async () => {
    await using connected = await connectWorker();
    const greeter = createServiceServer(GreeterProcedures, { admissions: { loud } });
    const client = createServiceClient(GreeterProcedures, connected.client);
    const register = <S extends ServiceProcedures>(
      side: IServiceClient<S>,
      set: ServiceCommandResolvers<S>
    ): IServiceClient<ServiceProcedures> => {
      side.on(set);

      return side;
    };

    greeter.offer(connected.server);
    register(client, {
      clock: (_request, response) => {
        return response('noon');
      },
      guarded: (_request, response) => {
        return response('guarded');
      },
    });
    await expect(greeter.to(CONNECTION).command.clock('')).resolves.toBe('noon');
    expect(() => {
      client.on('clock', (_request, response) => {
        return response('late');
      });
    }).toThrow(new ProgrammerError('clock is already a registered resolver'));

    const typed = (): void => {
      // @ts-expect-error a set gives every command its resolver
      client.on({});
      // @ts-expect-error a name goes with its resolver
      client.on('clock');
    };

    expect(typed).toBeInstanceOf(Function);
  });

  test("sends a command's unlisted code as written, and reports it", async () => {
    await using connected = await connectWorker();
    const greeter = createServiceServer(GreeterProcedures, {
      admissions: { loud },
    });
    const client = createServiceClient(GreeterProcedures, connected.client);
    const reported: unknown[] = [];

    connected.client.router.on('error', (error) => {
      reported.push(error);
    });
    client.on('clock', (_request, response) => {
      // ! a cast alone reaches a failure its procedure does not list
      return response(null, GreeterFailures.of('TOO_LOUD') as never);
    });
    greeter.offer(connected.server);

    const failure = await failureOf(
      greeter.to(CONNECTION).command.clock('now', { timeout: 1_000 })
    );

    expect(GreeterFailures.is(failure, 'TOO_LOUD')).toBe(true);
    expect(reported).toEqual([
      new ProgrammerError('clock answers failure 2, which it does not list'),
    ]);
  });

  // spec 17.2.4, 17.9.7
  test('fails a call whose request leaves a required field unset before anything goes, and sends nothing', async () => {
    await using connected = await connectWorker();
    const procedures = namePartOf({ request: 'proto', result: 'proto' });
    const server = createServiceServer(procedures);
    const client = createServiceClient(procedures, connected.client);
    const seen: unknown[] = [];

    server.on('part', (request, response) => {
      seen.push(request.payload);

      return response(request.payload);
    });
    server.offer(connected.server);

    const refused = await Promise.resolve(client.request.part({ namePart: 'a' })).then(
      () => {
        throw new Error('the call was taken');
      },
      (error: unknown) => {
        return error;
      }
    );

    // * the codec's own refusal, its writer's, passed on: no Bead failure, nothing sent
    expect(refused).toBeInstanceOf(TypeError);
    expect((refused as Error).message).toBe('a required field unset');
    expect(((refused as Error).cause as Error).message).toBe(UNSET);
    expect(seen).toEqual([]);
    await expect(client.request.part({ isExtension: false, namePart: 'a' })).resolves.toMatchObject(
      { isExtension: false, namePart: 'a' }
    );
    expect(seen).toHaveLength(1);
  });

  test('fails a call whose result leaves a required field unset with PAYLOAD_UNDECODABLE', async () => {
    await using connected = await connectWorker();
    const server = createServiceServer(namePartOf({ request: 'raw', result: 'raw' }));
    const client = createServiceClient(
      namePartOf({ request: 'raw', result: 'proto' }),
      connected.client
    );

    server.on('part', (_request, response) => {
      return response(PARTIAL);
    });
    server.offer(connected.server);

    const refused = await failureOf(client.request.part(Uint8Array.of()));

    expect(refused).toBeInstanceOf(FailureError);
    expect(refused).toMatchObject({
      code: ProtocolCode.PAYLOAD_UNDECODABLE,
      origin: 'local',
      scope: FailureScope.PROTOCOL,
    });
  });
});
