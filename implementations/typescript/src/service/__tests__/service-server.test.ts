import { UninterpretedOption_NamePartSchema } from '@bufbuild/protobuf/wkt';
import { expect, test } from '@playwright/test';
import { protoCodecOf } from '../../proto/codec';
import { FailureScope, ProtocolCode } from '../../router/shared/constants';
import { FailureError } from '../../router/shared/errors';
import { type IPayloadCodec, PAYLOAD_CODECS } from '../../router/shared/payloads';
import type { IProcedure, IRequestResolver } from '../../router/shared/types';
import { violationsOf } from '../../router/shared/violations';
import { ProgrammerError } from '../../transport/shared/errors';
import { noop } from '../../transport/shared/noop';
import { commandOf, type IAdmissionHook, requestOf } from '../descriptors';
import { createServiceClient } from '../service-client';
import { createServiceServer } from '../service-server';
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

/** The greeter's server side, its hook admitting every call unless one is given. */
const greeterOf = (hook: IAdmissionHook = loud) => {
  return createServiceServer<typeof GreeterProcedures, string>(GreeterProcedures, {
    admissions: { loud: hook },
  });
};

/** What `call` rejects with: a {@link FailureError}, by its code. */
const codeOf = async (call: Promise<unknown>): Promise<number | undefined> => {
  try {
    await call;
  } catch (error) {
    expect(error).toBeInstanceOf(FailureError);

    return (error as FailureError).code;
  }

  return undefined;
};

// definition

test.describe('createServiceServer', () => {
  test('a notifying resolver answers an admission failure with its code and detail', async () => {
    await using connected = await connectWorker();
    const greeter = greeterOf();
    const client = createServiceClient(GreeterProcedures, connected.client);

    greeter.on('news', (_request, response) => {
      return response(null, {
        ...connected.server.router.failures.accessDenied,
        detail: 'news refused',
      });
    });
    greeter.offer(connected.server);

    await expect(client.notifications.news('subscribe', noop)()).rejects.toMatchObject({
      code: ProtocolCode.ACCESS_DENIED,
      detail: 'news refused',
    });
  });

  test.describe('admission', () => {
    test('admits every call with none', async () => {
      await using connected = await connectWorker();
      const greeter = greeterOf();
      const client = createServiceClient(GreeterProcedures, connected.client);

      greeter.on('sayHello', (request, response) => {
        return response(`Hello, ${request.payload}!`);
      });
      greeter.offer(connected.server);

      await expect(client.request.sayHello('Bead')()).resolves.toBe('Hello, Bead!');
    });

    test('refuses a call in no session SESSION_REQUIRED', async () => {
      await using connected = await connectWorker();
      const greeter = greeterOf();
      const client = createServiceClient(GreeterProcedures, connected.client);

      greeter.on('whoami', (request, response) => {
        return response(request.payload);
      });
      greeter.offer(connected.server);

      expect(await codeOf(client.request.whoami('who')())).toBe(ProtocolCode.SESSION_REQUIRED);
    });

    test("refuses with a hook's detail ACCESS_DENIED, in a session or in none", async () => {
      await using connected = await connectWorker();
      const greeter = greeterOf({
        admits: () => {
          return false;
        },
        detail: 'too quiet',
      });
      const client = createServiceClient(GreeterProcedures, connected.client);
      const refusals: unknown[] = [];

      greeter.on('login', (request, response) => {
        const { sessions } = connected.server;

        sessions.set(sessions.create(request.connectionHandle));

        return response('in');
      });
      greeter.on('shout', (request, response) => {
        return response(request.payload.toUpperCase());
      });
      greeter.offer(connected.server);

      for (const _session of ['none', 'in one']) {
        try {
          await client.request.shout('hi')();
        } catch (error) {
          const { code, detail } = error as FailureError;

          refusals.push([code, detail]);
        }

        await client.request.login('ada')();
      }

      expect(refusals).toEqual([
        [ProtocolCode.ACCESS_DENIED, 'too quiet'],
        [ProtocolCode.ACCESS_DENIED, 'too quiet'],
      ]);
    });

    test('answers PROCEDURE_FAILED to a hook that throws, and reports it', async () => {
      await using connected = await connectWorker();
      const thrown = new Error('the hook broke');
      const greeter = greeterOf({
        admits: () => {
          throw thrown;
        },
      });
      const client = createServiceClient(GreeterProcedures, connected.client);
      const reported: unknown[] = [];

      connected.server.router.on('error', (error, connectionHandle) => {
        reported.push([error, connectionHandle]);
      });
      greeter.on('shout', (request, response) => {
        return response(request.payload);
      });
      greeter.offer(connected.server);

      expect(await codeOf(client.request.shout('hi')())).toBe(ProtocolCode.PROCEDURE_FAILED);
      expect(reported).toEqual([[thrown, CONNECTION]]);
    });

    test('refuses a hook the options lack, one no procedure names, and one that is no hook', () => {
      expect(() => {
        return createServiceServer(GreeterProcedures, { admissions: { loud: undefined as never } });
      }).toThrow(ProgrammerError);
      expect(() => {
        return createServiceServer(GreeterProcedures, {
          admissions: { loud: { admits: undefined as never } },
        });
      }).toThrow(ProgrammerError);
      expect(() => {
        return createServiceServer(GreeterProcedures, { admissions: {} as never });
      }).toThrow(ProgrammerError);
      expect(() => {
        return createServiceServer(GreeterProcedures, {
          admissions: { loud, quiet: loud } as never,
        });
      }).toThrow(ProgrammerError);
      // each hook given is checked in turn, as the C# side checks it
      expect(() => {
        return createServiceServer(GreeterProcedures, {
          admissions: { loud: null, quiet: loud } as never,
        });
      }).toThrow(/^the hook loud admits by a function/u);
    });

    // decision 0047: the hooks are required exactly when a procedure names one, which the types hold
    test('refuses options without admissions where a procedure names a hook', () => {
      const refusal = new ProgrammerError(
        'shout is admitted by the hook loud, which the options do not give'
      );

      expect(() => {
        // @ts-expect-error: a procedure names a hook, so the options and their admissions are required
        return createServiceServer(GreeterProcedures);
      }).toThrow(refusal);
      expect(() => {
        // @ts-expect-error: a procedure names a hook, so the admissions are required
        return createServiceServer(GreeterProcedures, {});
      }).toThrow(refusal);
      expect(() => {
        // @ts-expect-error: a procedure names a hook, so the admissions are required
        return createServiceServer(GreeterProcedures, { failFast: true });
      }).toThrow(refusal);
    });
  });

  test('answers a failure its procedure lists', async () => {
    await using connected = await connectWorker();
    const greeter = greeterOf();
    const client = createServiceClient(GreeterProcedures, connected.client);

    greeter.on('sayHello', (request, response) => {
      return request.payload === ''
        ? response(null, GreeterFailures.of('NOBODY_TO_GREET', 'a name is needed'))
        : response(`Hello, ${request.payload}!`);
    });
    greeter.offer(connected.server);

    const failure = await client.request
      .sayHello('')()
      .catch((error: unknown) => {
        return error;
      });

    expect(GreeterFailures.is(failure, 'NOBODY_TO_GREET')).toBe(true);
    expect(failure).toMatchObject({ code: 1, detail: 'a name is needed' });
  });

  test('sends an unlisted code as written, and reports it', async () => {
    await using connected = await connectWorker();
    const greeter = greeterOf();
    const client = createServiceClient(GreeterProcedures, connected.client);
    const reported: unknown[] = [];

    connected.server.router.on('error', (error, connectionHandle) => {
      reported.push([error, connectionHandle]);
    });
    greeter.on('sayHello', (_request, response) => {
      // ! a cast alone reaches a failure its procedure does not list
      return response(null, GreeterFailures.of('TOO_LOUD') as never);
    });
    greeter.offer(connected.server);

    const failure = await client.request
      .sayHello('Bead')()
      .catch((error: unknown) => {
        return error;
      });

    expect(GreeterFailures.is(failure, 'TOO_LOUD')).toBe(true);
    expect(reported).toEqual([[expect.any(ProgrammerError), CONNECTION]]);
    expect((reported[0] as [Error])[0].message).toContain('sayHello answers failure 2');
  });

  test('registers before and after offer', async () => {
    await using connected = await connectWorker();
    const greeter = greeterOf();
    const client = createServiceClient(GreeterProcedures, connected.client);

    greeter.on('sayHello', (request, response) => {
      return response(`Hello, ${request.payload}!`);
    });
    greeter.offer(connected.server);
    greeter.on('login', (_request, response) => {
      return response('in');
    });

    await expect(client.request.sayHello('Bead')()).resolves.toBe('Hello, Bead!');
    await expect(client.request.login('ada')()).resolves.toBe('in');
  });

  test('refuses on twice, offered or not', async () => {
    await using connected = await connectWorker();
    const greeter = greeterOf();
    const answer = (_request: unknown, response: (result: string) => Promise<void>) => {
      return response('x');
    };

    greeter.on('sayHello', answer);
    expect(() => {
      greeter.on('sayHello', answer);
    }).toThrow(ProgrammerError);

    greeter.offer(connected.server);
    greeter.on('login', answer);
    expect(() => {
      greeter.on('login', answer);
    }).toThrow(ProgrammerError);
    // * a command, or a name the service lacks, is no procedure this side answers, past the types
    expect(() => {
      greeter.on('clock' as never, answer);
    }).toThrow(ProgrammerError);
    expect(() => {
      greeter.on('farewell' as never, answer);
    }).toThrow(ProgrammerError);
  });

  test('refuses a second offer', async () => {
    await using connected = await connectWorker();
    const greeter = greeterOf();

    greeter.offer(connected.server);

    expect(() => {
      greeter.offer(connected.server);
    }).toThrow(ProgrammerError);
  });

  test("makes each command's requester once, as it is offered, and refuses one called before", async () => {
    await using connected = await connectWorker();
    const greeter = greeterOf();
    const client = createServiceClient(GreeterProcedures, connected.client);
    const declared: string[] = [];
    const { router } = connected.server;
    const declareRequester = router.declareRequester;

    router.declareRequester = (procedure: IProcedure) => {
      declared.push(procedure.procedureName);

      return declareRequester(procedure);
    };
    client.on('clock', (request, response) => {
      return response(`noon, ${request.payload}`);
    });

    expect(() => {
      return greeter.command.clock('now');
    }).toThrow(ProgrammerError);
    expect(declared).toEqual([]);

    greeter.offer(connected.server);

    for (const asked of ['now', 'again']) {
      await expect(
        greeter.command.clock(asked)({ connectionHandle: CONNECTION, timeout: 1_000 })
      ).resolves.toBe(`noon, ${asked}`);
    }

    expect(declared.toSorted()).toEqual(['clock', 'guarded']);
    expect({ ...greeter.command.clock }).toMatchObject({ procedureName: 'clock', serviceId: 7 });
  });

  test('notifies nothing before it is offered, and resolves', async () => {
    await using connected = await connectWorker();
    const greeter = greeterOf();
    const client = createServiceClient(GreeterProcedures, connected.client);
    const heard: string[] = [];

    await expect(greeter.notify.news('before')).resolves.toBeUndefined();

    greeter.on('news', (_request, response) => {
      response.registerNotification();

      return response('subscribed');
    });
    greeter.offer(connected.server);

    await using _registration = await client.notifications.news('subscribe', (notification) => {
      heard.push(notification);
    })();

    await greeter.notify.news('after');
    await expect
      .poll(() => {
        return heard;
      })
      .toEqual(['after']);
  });

  test('gives one notifier for each procedure that notifies, and refuses a procedure its service lacks', () => {
    const greeter = greeterOf();
    const notify: Readonly<Record<string, unknown>> = greeter.notify;

    // * one for news, the one procedure that notifies, given before the offer and frozen
    expect([Object.keys(notify), Object.isFrozen(notify), typeof greeter.notify.news]).toEqual([
      ['news'],
      true,
      'function',
    ]);

    for (const name of ['sayHello', 'clock', 'missing']) {
      expect(Object.hasOwn(notify, name), name).toBe(false);
    }

    expect(() => {
      Object.assign(notify, { missing: noop });
    }).toThrow(TypeError);

    // @ts-expect-error a procedure that does not notify has no notifier
    const _sayHelloNotifier: unknown = greeter.notify.sayHello;
  });

  test('lists the procedures without a resolver, which the router answers PROCEDURE_UNKNOWN', async () => {
    await using connected = await connectWorker();
    const greeter = greeterOf();
    const client = createServiceClient(GreeterProcedures, connected.client);

    greeter.on('sayHello', (_request, response) => {
      return response('hi');
    });
    greeter.offer(connected.server);

    expect(
      greeter.proceduresWithoutResolver().map(({ procedureName }) => {
        return procedureName;
      })
    ).toEqual(['login', 'news', 'shout', 'whoami']);
    expect(await codeOf(client.request.login('ada')())).toBe(ProtocolCode.PROCEDURE_UNKNOWN);
  });

  test('declares each resolver and requester once to a registry', async () => {
    await using connected = await connectWorker();
    const greeter = greeterOf();
    const { router } = connected.server;
    const declared: string[] = [];
    const declareRequester = router.declareRequester;
    const registerResolver = router.registerResolver;

    router.declareRequester = (procedure: IProcedure) => {
      declared.push(`requester ${procedure.procedureName}`);

      return declareRequester(procedure);
    };
    router.registerResolver = (resolver: IRequestResolver) => {
      declared.push(`resolver ${resolver.procedureName}`);
      registerResolver(resolver);
    };
    greeter.on('sayHello', (_request, response) => {
      return response('hi');
    });
    greeter.on('news', (_request, response) => {
      return response('subscribed');
    });
    greeter.offer(connected.server);
    greeter.on('login', (_request, response) => {
      return response('in');
    });

    await greeter.command
      .clock('now')({ connectionHandle: CONNECTION, timeout: 50 })
      .catch(() => {
        return undefined;
      });

    expect(declared.toSorted()).toEqual([
      'requester clock',
      'requester guarded',
      'resolver login',
      'resolver news',
      'resolver sayHello',
    ]);
  });

  test('answers PAYLOAD_INVALID with its violations to a request its rules refuse, before its resolver', async () => {
    await using connected = await connectWorker();
    const reported: unknown[] = [];
    const seen: unknown[] = [];
    const procedures = Object.freeze({
      echo: requestOf({
        admission: 'none',
        failures: {},
        procedure: { procedureId: 1, procedureName: 'echo', serviceId: 8, serviceRevision: 1 },
        request: PAYLOAD_CODECS.text,
        result: PAYLOAD_CODECS.text,
        validate: notEmpty,
      }),
    });
    const echo = createServiceServer(procedures);
    const client = createServiceClient(procedures, connected.client);

    connected.server.router.on('error', (error) => {
      reported.push(error);
    });
    echo.on('echo', (request, response) => {
      seen.push(request.payload);

      return response(request.payload);
    });
    echo.offer(connected.server);

    await expect(client.request.echo('hi')()).resolves.toBe('hi');

    const refused = await client.request
      .echo('')()
      .catch((error: unknown) => {
        return error as FailureError;
      });

    expect(refused).toBeInstanceOf(FailureError);
    expect(refused).toMatchObject({
      code: ProtocolCode.PAYLOAD_INVALID,
      detail: NOT_EMPTY_DETAIL,
      origin: 'peer',
      scope: FailureScope.PROTOCOL,
    });
    expect(violationsOf(refused as FailureError)).toEqual({ more: 0, violations: [NOT_EMPTY] });
    // * the protocol's answer, never its resolver's: nothing ran, nothing to report
    expect(seen).toEqual(['hi']);
    expect(reported).toEqual([]);
  });

  test('answers PROCEDURE_FAILED to a validate that throws, and reports it', async () => {
    await using connected = await connectWorker();
    const reported: unknown[] = [];
    const seen: unknown[] = [];
    const procedures = Object.freeze({
      echo: requestOf({
        admission: 'none',
        failures: {},
        procedure: { procedureId: 1, procedureName: 'echo', serviceId: 8, serviceRevision: 1 },
        request: PAYLOAD_CODECS.text,
        result: PAYLOAD_CODECS.text,
        validate: (request: unknown) => {
          if (request === '') {
            throw new RangeError('a rule that fails to judge');
          }

          return notEmpty(request);
        },
      }),
    });
    const echo = createServiceServer(procedures);
    const client = createServiceClient(procedures, connected.client);

    connected.server.router.on('error', (error) => {
      reported.push(error);
    });
    echo.on('echo', (request, response) => {
      seen.push(request.payload);

      return response(request.payload);
    });
    echo.offer(connected.server);

    await expect(client.request.echo('hi')()).resolves.toBe('hi');
    expect(await codeOf(client.request.echo('')())).toBe(ProtocolCode.PROCEDURE_FAILED);
    expect(seen).toEqual(['hi']);
    expect(reported).toEqual([expect.any(RangeError)]);
  });

  test('validates a command before it goes, when its options say so', async () => {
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
    const validating = createServiceServer(procedures, { validates: true });
    const heard: unknown[] = [];
    const client = createServiceClient(procedures, connected.client);
    const failureOf = (call: Promise<unknown>): Promise<FailureError> => {
      return call.then(
        () => {
          throw new Error('the command was taken');
        },
        (error: unknown) => {
          return error as FailureError;
        }
      );
    };

    client.on('shout', (request, response) => {
      heard.push(request.payload);

      return response(request.payload.toUpperCase());
    });
    validating.offer(connected.server);

    const refused = await failureOf(
      validating.command.shout('')({ connectionHandle: CONNECTION, timeout: 1_000 })
    );

    expect(refused).toBeInstanceOf(FailureError);
    // * refused on this side, before it went: its client heard nothing
    expect(refused).toMatchObject({
      code: ProtocolCode.PAYLOAD_INVALID,
      detail: NOT_EMPTY_DETAIL,
      origin: 'local',
      side: 'server',
    });
    expect(heard).toEqual([]);
    await expect(
      validating.command.shout('hi')({ connectionHandle: CONNECTION, timeout: 1_000 })
    ).resolves.toBe('HI');
    expect(heard).toEqual(['hi']);
  });

  // spec 18.2
  test('fails a command whose rule throws as it judges, with that throw, before anything goes', async () => {
    await using connected = await connectWorker();
    const broken = new Error('this rule fails to judge, on purpose');
    const procedures = Object.freeze({
      shout: commandOf({
        admission: 'none',
        failures: {},
        procedure: { procedureId: 3, procedureName: 'shout', serviceId: 8, serviceRevision: 1 },
        request: PAYLOAD_CODECS.text,
        result: PAYLOAD_CODECS.text,
        validate: () => {
          throw broken;
        },
      }),
    });
    const validating = createServiceServer(procedures, { validates: true });
    const client = createServiceClient(procedures, connected.client);
    const heard: unknown[] = [];
    const serverReports: unknown[] = [];
    const clientReports: unknown[] = [];

    connected.server.router.on('error', (error) => {
      serverReports.push(error);
    });
    connected.client.router.on('error', (error) => {
      clientReports.push(error);
    });
    client.on('shout', (request, response) => {
      heard.push(request.payload);

      return response(request.payload);
    });
    validating.offer(connected.server);

    await expect(
      validating.command.shout('hi')({ connectionHandle: CONNECTION, timeout: 1_000 })
    ).rejects.toBe(broken);
    expect(heard).toEqual([]);
    expect(serverReports).toEqual([]);
    expect(clientReports).toEqual([]);
  });

  // spec 18.2
  test('fails a command whose rule panics as it judges, with that panic, before anything goes', async () => {
    await using connected = await connectWorker();
    const broken = new Error('this rule fails to judge, on purpose first');
    const procedures = Object.freeze({
      shout: commandOf({
        admission: 'none',
        failures: {},
        procedure: { procedureId: 3, procedureName: 'shout', serviceId: 8, serviceRevision: 1 },
        request: PAYLOAD_CODECS.text,
        result: PAYLOAD_CODECS.text,
        validate: (request: unknown, options) => {
          if (request === '') {
            throw broken;
          }

          return notEmpty(request, options);
        },
      }),
    });
    const validating = createServiceServer(procedures, { validates: true });
    const heard: unknown[] = [];
    const client = createServiceClient(procedures, connected.client);

    client.on('shout', (request, response) => {
      heard.push(request.payload);

      return response(request.payload.toUpperCase());
    });
    validating.offer(connected.server);

    // * the rule's own throw, passed on as it is: no Bead failure, and its client heard nothing
    await expect(
      validating.command.shout('')({ connectionHandle: CONNECTION, timeout: 1_000 })
    ).rejects.toBe(broken);
    expect(heard).toEqual([]);
    await expect(
      validating.command.shout('hi')({ connectionHandle: CONNECTION, timeout: 1_000 })
    ).resolves.toBe('HI');
    expect(heard).toEqual(['hi']);
  });

  // spec 17.2.5, 17.9.7
  test('answers PAYLOAD_UNDECODABLE to a request that leaves a required field unset, before its resolver', async () => {
    await using connected = await connectWorker();
    const server = createServiceServer(namePartOf({ request: 'proto', result: 'raw' }));
    const client = createServiceClient(
      namePartOf({ request: 'raw', result: 'raw' }),
      connected.client
    );
    const reported: unknown[] = [];
    const seen: unknown[] = [];

    connected.server.router.on('error', (error) => {
      reported.push(error);
    });
    server.on('part', (request, response) => {
      seen.push(request.payload);

      return response(new Uint8Array());
    });
    server.offer(connected.server);

    const refused = await client.request
      .part(PARTIAL)()
      .catch((error: unknown) => {
        return error as FailureError;
      });

    expect(refused).toBeInstanceOf(FailureError);
    expect(refused).toMatchObject({
      code: ProtocolCode.PAYLOAD_UNDECODABLE,
      origin: 'peer',
      scope: FailureScope.PROTOCOL,
    });
    // * the protocol's answer, never its resolver's: nothing ran, nothing to report
    expect(seen).toEqual([]);
    expect(reported).toEqual([]);
  });

  test('answers PROCEDURE_FAILED to a result that leaves a required field unset, and reports it', async () => {
    await using connected = await connectWorker();
    const server = createServiceServer(namePartOf({ request: 'raw', result: 'proto' }));
    const client = createServiceClient(
      namePartOf({ request: 'raw', result: 'raw' }),
      connected.client
    );
    const reported: unknown[] = [];

    connected.server.router.on('error', (error) => {
      reported.push(error);
    });
    server.on('part', (_request, response) => {
      return response({ namePart: 'a' });
    });
    server.offer(connected.server);

    expect(await codeOf(client.request.part(new Uint8Array())())).toBe(
      ProtocolCode.PROCEDURE_FAILED
    );
    expect(
      reported.map((error) => {
        return [(error as Error).message, ((error as Error).cause as Error).message];
      })
    ).toEqual([['a required field unset', UNSET]]);
    expect(reported[0]).toBeInstanceOf(TypeError);
  });

  test('refuses two procedures at one address, under two names or one, before its hooks', () => {
    for (const { procedures, refusal } of SHARED_ADDRESSES) {
      expect(() => {
        return createServiceServer(procedures);
      }).toThrow(new ProgrammerError(refusal));
      // * a hook no procedure names, which a service of distinct addresses is refused for
      expect(() => {
        return createServiceServer(procedures, { admissions: { loud } as never });
      }).toThrow(new ProgrammerError(refusal));
    }
  });

  test('serves and calls each of two procedures of one name, at its own address', async () => {
    await using connected = await connectWorker();
    const procedures = {
      ask: at(9, 1).request('ask'),
      askToo: at(9, 2).request('ask'),
      news: at(9, 3).notifying('news'),
      newsToo: at(9, 4).notifying('news'),
      tick: at(9, 5).command('tick'),
      tickToo: at(9, 6).command('tick'),
    };
    const service = createServiceServer<typeof procedures, string>(procedures);
    const client = createServiceClient(procedures, connected.client);
    const heard: string[] = [];

    service.on('ask', (_request, response) => {
      return response('ask');
    });

    // * the resolver of one is no resolver of the other of its name
    expect(
      service.proceduresWithoutResolver().map(({ procedureId, serviceId }) => {
        return `${String(serviceId)}/${String(procedureId)}`;
      })
    ).toEqual(['9/2', '9/3', '9/4']);

    service.on('askToo', (_request, response) => {
      return response('askToo');
    });

    for (const name of ['news', 'newsToo'] as const) {
      service.on(name, (_request, response) => {
        response.registerNotification();

        return response(name);
      });
    }

    for (const name of ['tick', 'tickToo'] as const) {
      client.on(name, (_request, response) => {
        return response(name);
      });
    }

    service.offer(connected.server);

    for (const name of ['ask', 'askToo'] as const) {
      await expect(client.request[name]('')()).resolves.toBe(name);
    }

    for (const name of ['tick', 'tickToo'] as const) {
      await expect(
        service.command[name]('')({ connectionHandle: CONNECTION, timeout: 1_000 })
      ).resolves.toBe(name);
    }

    for (const name of ['news', 'newsToo'] as const) {
      await using _registration = await client.notifications[name]('', (notification) => {
        heard.push(`${name}: ${notification}`);
      })();

      await service.notify[name](name);
      await expect
        .poll(() => {
          return heard.at(-1);
        })
        .toBe(`${name}: ${name}`);
    }

    expect(heard).toHaveLength(2);
  });

  test('serves a request and a command at one address through two service servers and two client sides', async () => {
    await using connected = await connectWorker();
    const asked = { ping: at(9, 1).request('ping') };
    const commanded = { ping: at(9, 1).command('ping') };
    const answering = createServiceServer<typeof asked, string>(asked);
    const commanding = createServiceServer<typeof commanded, string>(commanded);
    const requesting = createServiceClient(asked, connected.client);
    const obeying = createServiceClient(commanded, connected.client);

    answering.on('ping', (_request, response) => {
      return response('the server');
    });
    obeying.on('ping', (_request, response) => {
      return response('the client');
    });
    answering.offer(connected.server);
    commanding.offer(connected.server);

    await expect(requesting.request.ping('')()).resolves.toBe('the server');
    await expect(
      commanding.command.ping('')({ connectionHandle: CONNECTION, timeout: 1_000 })
    ).resolves.toBe('the client');
  });

  test("a mapped member keeps its descriptor's @deprecated", async () => {
    // * each command's requester, notifier and resolver of a deprecated descriptor is flagged at each use, and none of another
    expect(await deprecationsIn('deprecated-server-uses.ts')).toEqual({
      directives: 4,
      files: 1,
      reports: [],
    });
  });
});
