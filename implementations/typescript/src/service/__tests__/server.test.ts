import { UninterpretedOption_NamePartSchema } from '@bufbuild/protobuf/wkt';
import { expect, test } from '@playwright/test';
import { protoCodecOf } from '../../proto/codec';
import {
  CLIENT_FAILURES,
  CredentialScheme,
  EnvelopeKind,
  FailureScope,
  LIMIT_DEFAULTS,
  ProtocolCode,
} from '../../envelope/constants';
import { bytesOf, readEnvelope, writeEnvelope } from '../../envelope/envelope';
import { DisconnectError, FailureError } from '../../failures/errors';
import { type IPayloadCodec, PAYLOAD_CODECS } from '../../envelope/payloads';
import type { IProcedure, IRequestResolver } from '../../router/types';
import { violationsOf } from '../../failures/violations';
import { createMetricsRegistry } from '../../debug/metrics-registry';
import { createServer } from '../../server';
import type { IServer } from '../../server-types';
import { createMemoryTransportClient } from '../../memory/memory-transport-client';
import { createMemoryTransportServer } from '../../memory/memory-transport-server';
import type {
  IJoinedTransportServer,
  TransportServerConnectionHandle,
} from '../../transport/server-types';
import { TOGETHER } from '../../router/server-constants';
import { ProgrammerError } from '../../transport/errors';
import { noop } from '../../runtime/noop';
import { commandOf, type IAdmissionHook, requestOf, type ServiceProcedures } from '../descriptors';
import { createServiceClient } from '../client';
import { createServiceManager } from '../service-manager';
import {
  createServiceServer,
  type IServiceOutbound,
  type IServiceServer,
  type ServiceResolvers,
} from '../server';
import {
  at,
  CONNECTION,
  connectWorker,
  deprecationsIn,
  GreeterFailures,
  GreeterProcedures,
  NOBODY,
  NOT_EMPTY,
  NOT_EMPTY_DETAIL,
  notEmpty,
  openRoom,
  roomOf,
  REFUSED_LISTS,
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
  return createServiceServer(GreeterProcedures, {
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

const severalAt = (procedureId: number, procedureName: string) => {
  return {
    failures: {},
    procedure: { procedureId, procedureName, serviceId: 7, serviceRevision: 1 },
    request: PAYLOAD_CODECS.text,
    result: PAYLOAD_CODECS.text,
  } as const;
};

/** Procedures of several rules, a session asked first by one and last by the other, and of one. */
const SeveralProcedures = Object.freeze({
  edit: requestOf({
    ...severalAt(2, 'edit'),
    admission: { allOf: ['session', { hook: 'staff' }, { hook: 'writer' }] },
  }),
  login: requestOf({ ...severalAt(1, 'login'), admission: 'none' }),
  publish: requestOf({
    ...severalAt(3, 'publish'),
    admission: { allOf: [{ hook: 'writer' }, 'session'] },
  }),
  write: requestOf({ ...severalAt(4, 'write'), admission: { hook: 'writer' } }),
});

/** A request of service 7 that every call is admitted to. */
const openOf = (procedureId: number, procedureName: string) => {
  return requestOf({ ...severalAt(procedureId, procedureName), admission: 'none' });
};

type OpenRequest = ReturnType<typeof openOf>;

const echo = (
  { payload }: { payload: string },
  response: (payload: string) => Promise<void>
): Promise<void> => {
  return response(payload);
};

/** The server side of `procedures`, each given its resolver, offered on no server yet. */
const serviceOf = (procedures: Readonly<Record<string, OpenRequest>>) => {
  const service = createServiceServer(procedures);

  service.on(
    Object.fromEntries(
      Object.keys(procedures).map((name) => {
        return [name, echo];
      })
    )
  );

  return service;
};

/** Whether `server` holds a resolver of a procedure, which one given by hand is refused for. */
const heldBy = (server: Pick<IServer, 'services'>) => {
  return ({ procedure }: OpenRequest): boolean => {
    try {
      server.services.getRequestResolver(procedure, { serializer: PAYLOAD_CODECS.text })(echo);

      return false;
    } catch {
      return true;
    }
  };
};

/**
 * `server` over a router written by hand, which calls each resolver as it registers it, and then
 * refuses it with `refusal` where one is given: `called` settles once those calls ended, `aborting`
 * aborts them, and `sent` holds what was notified.
 */
const callingServerOf = (server: Pick<IServer, 'requireSession' | 'router'>, refusal?: string) => {
  const aborting = new AbortController();
  const calls: Promise<unknown>[] = [];
  const sent: string[] = [];
  const router = Object.create(server.router, {
    notify: {
      value: (payload: Uint8Array): Promise<void> => {
        sent.push(PAYLOAD_CODECS.text.decode(payload));

        return Promise.resolve();
      },
    },
    registerResolver: {
      value: (resolver: IRequestResolver<TransportServerConnectionHandle>): void => {
        calls.push(
          resolver({
            connectionHandle: CONNECTION,
            header: { callId: 1 },
            payload: new Uint8Array(),
            signal: aborting.signal,
          } as unknown as Parameters<typeof resolver>[0])
        );

        if (refusal !== undefined) {
          throw new ProgrammerError(refusal);
        }
      },
    },
    respond: { value: noop },
    [TOGETHER]: { value: undefined },
  }) as IServer['router'];

  return {
    aborting,
    called: () => {
      return Promise.all(calls);
    },
    offered: {
      requireSession: server.requireSession,
      router,
      services: createServiceManager(router),
    },
    sent,
  };
};

/**
 * {@link SeveralProcedures} offered on `server`: `asked` holds each hook's name as it is asked, and
 * one refuses while `refusing` holds its name, and throws while `throwing` does.
 */
const severalOf = (server: Awaited<ReturnType<typeof connectWorker>>['server']) => {
  const asked: string[] = [];
  const refusing = new Set<string>();
  const throwing = new Set<string>();
  const hookOf = (name: string): IAdmissionHook => {
    return {
      admits: () => {
        asked.push(name);

        if (throwing.has(name)) {
          throw new Error(`${name} breaks`);
        }

        return !refusing.has(name);
      },
      detail: name === 'staff' ? 'staff alone' : 'writers alone',
    };
  };
  const service = createServiceServer(SeveralProcedures, {
    admissions: { staff: hookOf('staff'), writer: hookOf('writer') },
  });

  service.on('login', ({ connectionHandle, payload }, response) => {
    const { sessions } = server;

    sessions.set({ ...sessions.create(connectionHandle), data: payload });

    return response('in');
  });
  service.on('edit', ({ payload }, response) => {
    return response(`edited ${payload}`);
  });
  service.on('publish', ({ payload }, response) => {
    return response(`published ${payload}`);
  });
  service.on('write', ({ payload }, response) => {
    return response(`wrote ${payload}`);
  });
  service.offer(server);

  return { asked, refusing, service, throwing };
};

/** The code and the detail `call` fails with. */
const failureOf = async (
  call: Promise<unknown>
): Promise<[number | undefined, string | undefined]> => {
  try {
    await call;
  } catch (error) {
    const { code, detail } = error as FailureError;

    return [code, detail];
  }

  return [undefined, undefined];
};

// definition

/** Each resolver of the greeter, as a set. */
const SET: ServiceResolvers<typeof GreeterProcedures> = {
  login: (_request, response) => {
    return response('in');
  },
  news: (_request, response) => {
    return response('news');
  },
  sayHello: ({ payload }, response) => {
    return response(`Hello, ${payload}!`);
  },
  shout: (_request, response) => {
    return response('!');
  },
  whoami: (_request, response) => {
    return response('me');
  },
};

const namesWithout = (side: { proceduresWithoutResolver: () => readonly IProcedure[] }) => {
  return side.proceduresWithoutResolver().map(({ procedureName }) => {
    return procedureName;
  });
};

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

    await expect(client.notifications.news('subscribe', noop)).rejects.toMatchObject({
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

      await expect(client.request.sayHello('Bead')).resolves.toBe('Hello, Bead!');
    });

    test('refuses a call in no session SESSION_REQUIRED', async () => {
      await using connected = await connectWorker();
      const greeter = greeterOf();
      const client = createServiceClient(GreeterProcedures, connected.client);

      greeter.on('whoami', (request, response) => {
        return response(request.payload);
      });
      greeter.offer(connected.server);

      expect(await codeOf(client.request.whoami('who'))).toBe(ProtocolCode.SESSION_REQUIRED);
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
          await client.request.shout('hi');
        } catch (error) {
          const { code, detail } = error as FailureError;

          refusals.push([code, detail]);
        }

        await client.request.login('ada');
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

      expect(await codeOf(client.request.shout('hi'))).toBe(ProtocolCode.PROCEDURE_FAILED);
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
      // and one of a list alike, its second rule among them
      expect(() => {
        return createServiceServer(SeveralProcedures, { admissions: { staff: loud } as never });
      }).toThrow(
        new ProgrammerError('edit is admitted by the hook writer, which the options do not give')
      );
    });

    test('asks the rules of an admission in the order written, and answers with the first that refuses, its code and its detail', async () => {
      await using connected = await connectWorker();
      const { asked, refusing, service } = severalOf(connected.server);
      const client = createServiceClient(SeveralProcedures, connected.client);

      // * in no session: the session is asked first by one, last by the other
      expect(await failureOf(client.request.edit('a'))).toEqual([
        ProtocolCode.SESSION_REQUIRED,
        'the call runs in no session',
      ]);
      refusing.add('writer');
      expect(await failureOf(client.request.publish('a'))).toEqual([
        ProtocolCode.ACCESS_DENIED,
        'writers alone',
      ]);
      expect(asked).toEqual(['writer']);

      // in one: the first hook written that refuses answers, though both would
      await client.request.login('ada');
      refusing.add('staff');
      asked.length = 0;
      expect(await failureOf(client.request.edit('a'))).toEqual([
        ProtocolCode.ACCESS_DENIED,
        'staff alone',
      ]);
      refusing.delete('staff');
      expect(await failureOf(client.request.edit('a'))).toEqual([
        ProtocolCode.ACCESS_DENIED,
        'writers alone',
      ]);
      expect(asked).toEqual(['staff', 'staff', 'writer']);

      // and none of them refusing, the call reaches its resolver
      refusing.clear();
      await expect(client.request.edit('a')).resolves.toBe('edited a');
      await expect(client.request.publish('a')).resolves.toBe('published a');
      expect(service.proceduresWithoutResolver()).toEqual([]);
    });

    test('asks no rule after the one that refuses, nor after one that throws', async () => {
      await using connected = await connectWorker();
      const { asked, refusing, throwing } = severalOf(connected.server);
      const client = createServiceClient(SeveralProcedures, connected.client);
      const reported: unknown[] = [];

      connected.server.router.on('error', (error) => {
        reported.push(error.message);
      });
      await client.request.login('ada');

      // * the rules are asked in one turn, which ends before its answer goes: a rule asked wrongly
      // is in the list once the caller holds that answer
      refusing.add('staff');
      expect(await failureOf(client.request.edit('a'))).toEqual([
        ProtocolCode.ACCESS_DENIED,
        'staff alone',
      ]);
      expect(asked).toEqual(['staff']);

      refusing.clear();
      throwing.add('staff');
      expect(await failureOf(client.request.edit('a'))).toEqual([
        ProtocolCode.PROCEDURE_FAILED,
        '',
      ]);
      expect(asked).toEqual(['staff', 'staff']);
      expect(reported).toEqual(['staff breaks']);
    });

    test('hands every rule of an admission the session its call resolved to, though one of them ended it', async () => {
      await using connected = await connectWorker();
      const { sessions } = connected.server;
      const seen: unknown[] = [];
      const service = createServiceServer(SeveralProcedures, {
        admissions: {
          staff: {
            admits: ({ connectionHandle, session }) => {
              seen.push(session?.data);
              sessions.delete(connectionHandle);

              return true;
            },
          },
          writer: {
            admits: ({ session }) => {
              seen.push(session?.data);

              return true;
            },
          },
        },
      });
      const client = createServiceClient(SeveralProcedures, connected.client);

      service.on('login', ({ connectionHandle, payload }, response) => {
        sessions.set({ ...sessions.create(connectionHandle), data: payload });

        return response('in');
      });
      service.on('edit', ({ session }, response) => {
        return response(String(session?.data));
      });
      service.offer(connected.server);

      await client.request.login('ada');
      await expect(client.request.edit('a')).resolves.toBe('ada');
      expect(seen).toEqual(['ada', 'ada']);
      expect(sessions.get(CONNECTION)).toBeUndefined();
    });

    test('tells the hook that refused a call by the name its contract gives it, and no reason, and tells none that throws', async () => {
      await using connected = await connectWorker();
      const { refusing, throwing } = severalOf(connected.server);
      const client = createServiceClient(SeveralProcedures, connected.client);
      const told: unknown[] = [];

      connected.server.router.on('accessRefused', ({ code, hook, procedureId, reason, stage }) => {
        told.push({ code, hook, procedureId, reason, stage });
      });

      // * the call whose hook throws first, then one refused: each is told in its call's own turn, so
      // the first, told wrongly, would stand before the second
      throwing.add('writer');
      expect(await failureOf(client.request.publish('a'))).toEqual([
        ProtocolCode.PROCEDURE_FAILED,
        '',
      ]);
      throwing.clear();
      refusing.add('writer');
      await failureOf(client.request.publish('a'));
      await failureOf(client.request.edit('a'));
      await failureOf(client.request.write('a'));

      await expect
        .poll(() => {
          return told.length;
        })
        .toBeGreaterThanOrEqual(3);
      expect(told).toEqual([
        {
          code: ProtocolCode.ACCESS_DENIED,
          hook: 'writer',
          procedureId: 3,
          reason: undefined,
          stage: 'admission',
        },
        {
          code: ProtocolCode.SESSION_REQUIRED,
          hook: undefined,
          procedureId: 2,
          reason: 'requireSession',
          stage: 'admission',
        },
        // a hook alone is told as one of several is
        {
          code: ProtocolCode.ACCESS_DENIED,
          hook: 'writer',
          procedureId: 4,
          reason: undefined,
          stage: 'admission',
        },
      ]);
    });

    test('runs no resolver for a call whose admission disposed of its server', async () => {
      await using connected = await connectWorker();
      const disposed = Promise.withResolvers<void>();
      const ran: string[] = [];
      const service = createServiceServer(SeveralProcedures, {
        admissions: {
          staff: loud,
          writer: {
            admits: () => {
              connected.server[Symbol.asyncDispose]().then(disposed.resolve, disposed.reject);

              return true;
            },
          },
        },
      });

      service.on('write', (_, response) => {
        ran.push('write');

        return response('wrote');
      });
      service.offer(connected.server);

      // * docs/support.md, Differences: the C# side runs it
      await expect(
        createServiceClient(SeveralProcedures, connected.client).request.write('a')
      ).rejects.toThrow(DisconnectError);
      await disposed.promise;
      expect(ran).toEqual([]);
    });

    test('requires the hooks of an admission of several rules by its types, each by its name', () => {
      const staff = loud;

      for (const make of [
        () => {
          // @ts-expect-error: a list names a hook, so the options and their admissions are required
          return createServiceServer(SeveralProcedures);
        },
        () => {
          // @ts-expect-error: writer, the second hook of a list, is left out
          return createServiceServer(SeveralProcedures, { admissions: { staff } });
        },
        () => {
          return createServiceServer(SeveralProcedures, {
            // @ts-expect-error: no procedure names the hook other
            admissions: { other: loud, staff, writer: loud },
          });
        },
      ]) {
        expect(make).toThrow(ProgrammerError);
      }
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

    const failure = await client.request.sayHello('').catch((error: unknown) => {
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

    const failure = await client.request.sayHello('Bead').catch((error: unknown) => {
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

    await expect(client.request.sayHello('Bead')).resolves.toBe('Hello, Bead!');
    await expect(client.request.login('ada')).resolves.toBe('in');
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

  test('registers every resolver of a set, before its offer and after it', async () => {
    await using connected = await connectWorker();
    const client = createServiceClient(GreeterProcedures, connected.client);
    const { news, sayHello, shout, whoami } = SET;
    const greeter = greeterOf();
    const later = greeterOf();

    greeter.on({ ...SET, sayHello });
    greeter.offer(connected.server);

    await expect(client.request.sayHello('Bead')).resolves.toBe('Hello, Bead!');
    await expect(client.request.login('ada')).resolves.toBe('in');
    expect(greeter.proceduresWithoutResolver()).toEqual([]);

    await using other = await connectWorker();

    later.offer(other.server);
    later.on(SET);
    await expect(
      createServiceClient(GreeterProcedures, other.client).request.sayHello('Bead')
    ).resolves.toBe('Hello, Bead!');

    const typed = (): void => {
      // @ts-expect-error a set gives every procedure its resolver
      greeter.on({ news, sayHello, shout, whoami });
      // @ts-expect-error a set names no command
      greeter.on({ ...SET, clock: sayHello });
      // @ts-expect-error a name goes with its resolver
      greeter.on('sayHello');
    };

    expect(typed).toBeInstanceOf(Function);
  });

  test("refuses a set that holds a procedure registered already, those before it in the contract's order kept", () => {
    const greeter = greeterOf();

    greeter.on('sayHello', SET.sayHello);
    expect(() => {
      // * written in the reverse of the contract's order, which the walk does not follow
      greeter.on(Object.fromEntries(Object.entries(SET).toReversed()) as typeof SET);
    }).toThrow(new ProgrammerError('sayHello is already a registered resolver'));
    expect(namesWithout(greeter)).toEqual(['shout', 'whoami']);
  });

  test("registers a class's resolvers, each called on its instance", async () => {
    await using connected = await connectWorker();
    const greeter = greeterOf();

    class Greeter implements ServiceResolvers<typeof GreeterProcedures> {
      public readonly login = SET.login;
      public readonly news = SET.news;
      public readonly shout = SET.shout;
      public readonly whoami = SET.whoami;
      private readonly greeting = 'Good day';

      public async sayHello(
        { payload }: Parameters<(typeof SET)['sayHello']>[0],
        response: Parameters<(typeof SET)['sayHello']>[1]
      ): Promise<void> {
        await response(`${this.greeting}, ${payload}!`);
      }
    }

    greeter.on(new Greeter());
    greeter.offer(connected.server);
    await expect(
      createServiceClient(GreeterProcedures, connected.client).request.sayHello('Bead')
    ).resolves.toBe('Good day, Bead!');
    expect(greeter.proceduresWithoutResolver()).toEqual([]);
  });

  test('leaves a procedure a set gives no resolver to proceduresWithoutResolver', () => {
    const greeter = greeterOf();
    const { login: _left, ...others } = SET;

    greeter.on({ ...others, sayHello: undefined } as never);
    expect(namesWithout(greeter)).toEqual(['login', 'sayHello']);

    // * a name every object inherits is no resolver, given by neither a literal nor an instance
    const inherited = { ...GreeterProcedures.login.procedure, procedureName: 'toString' };

    for (const set of [{}, Object.create({}) as object]) {
      const named = createServiceServer({
        toString: { ...GreeterProcedures.login, procedure: inherited },
      });

      named.on(set as never);
      expect(namesWithout(named)).toEqual(['toString']);
    }
  });

  test('refuses a set that names a procedure the service does not answer, before any is registered', () => {
    const greeter = greeterOf();

    expect(() => {
      greeter.on({ ...SET, farewell: SET.login } as never);
    }).toThrow(new ProgrammerError("farewell is no procedure this service's server answers"));
    expect(namesWithout(greeter)).toEqual(['login', 'news', 'sayHello', 'shout', 'whoami']);
  });

  test("refuses a resolver that is no function by its procedure's name, before any is registered", () => {
    const greeter = greeterOf();

    for (const given of [null, 42]) {
      expect(() => {
        greeter.on({ ...SET, whoami: given } as never);
      }).toThrow(new ProgrammerError("whoami's resolver is no function"));
      expect(() => {
        greeter.on('whoami', given as never);
      }).toThrow(new ProgrammerError("whoami's resolver is no function"));
      expect(() => {
        greeter.on(given as never);
      }).toThrow(new ProgrammerError("a service's resolvers are given by an object"));
    }

    expect(namesWithout(greeter)).toEqual(['login', 'news', 'sayHello', 'shout', 'whoami']);
  });

  test('takes a set in code generic over a service, and stays a server of any service', () => {
    const registered = <S extends ServiceProcedures>(
      side: IServiceServer<S>,
      set: ServiceResolvers<S>
    ): IServiceServer<ServiceProcedures> => {
      side.on(set);

      return side;
    };

    expect(registered(greeterOf(), SET).proceduresWithoutResolver()).toEqual([]);
  });

  test('refuses a second offer', async () => {
    await using connected = await connectWorker();
    const greeter = greeterOf();

    greeter.offer(connected.server);

    expect(() => {
      greeter.offer(connected.server);
    }).toThrow(ProgrammerError);
  });

  test.describe('an offer refused', () => {
    test('an offer its server refuses registers nothing of its service, and leaves its registry as it was', async () => {
      const metricsRegistry = createMetricsRegistry();
      await using server = createServer(
        { transport: createMemoryTransportServer() },
        { metricsRegistry }
      );
      const All = Object.freeze({
        ask: commandOf({ ...severalAt(9, 'ask'), admission: 'none' }),
        first: openOf(1, 'first'),
        second: openOf(2, 'second'),
        third: openOf(3, 'third'),
      });
      const service = createServiceServer(All);

      service.on({ first: echo, second: echo, third: echo });
      serviceOf({ second: All.second }).offer(server);

      const before = metricsRegistry.exposition().text;

      expect(() => {
        service.offer(server);
      }).toThrow(new ProgrammerError('second is already a registered resolver'));
      expect(metricsRegistry.exposition().text).toBe(before);

      // * its command is none that was made
      expect(() => {
        return service.to(CONNECTION).command.ask('now');
      }).toThrow(
        new ProgrammerError('ask is a command made as its service is offered, not before')
      );
      expect([All.first, All.second, All.third].map(heldBy(server))).toEqual([false, true, false]);
    });

    test('an offer its registry refuses keeps none of its names nor its places under the ceiling', async () => {
      const metricsRegistry = createMetricsRegistry({ maximumProcedures: 3 });
      await using server = createServer(
        { transport: createMemoryTransportServer() },
        { metricsRegistry }
      );
      await using other = createServer(
        { transport: createMemoryTransportServer() },
        { metricsRegistry }
      );

      serviceOf({ held: openOf(6, 'getHTTPStatus') }).offer(server);

      const before = metricsRegistry.exposition().text;

      // the name another service holds, after one of the offer's own
      expect(() => {
        serviceOf({ first: openOf(1, 'first'), second: openOf(2, 'getHttpStatus') }).offer(server);
      }).toThrow(
        'the metrics registry holds "getHTTPStatus" at 7/6, and is given "getHttpStatus" at 7/2: its name at another address'
      );
      expect(metricsRegistry.exposition().text).toBe(before);

      expect(() => {
        serviceOf({
          first: openOf(1, 'first'),
          second: openOf(2, 'second'),
          third: openOf(3, 'third'),
        }).offer(server);
      }).toThrow(
        "the metrics registry's server families name 3 procedures at most, and 7/3 is one more: past the ceiling"
      );
      expect(metricsRegistry.exposition().text).toBe(before);

      // the names and the places both refused offers asked for are there to take
      serviceOf({ first: openOf(4, 'first'), second: openOf(5, 'third') }).offer(other);
    });

    test('a service whose offer was refused takes no other resolver, and is offered no more', async () => {
      await using server = createServer({ transport: createMemoryTransportServer() });
      await using other = createServer({ transport: createMemoryTransportServer() });
      const All = Object.freeze({ first: openOf(1, 'first'), late: openOf(2, 'late') });
      const service = createServiceServer(All);

      service.on('first', echo);
      serviceOf({ first: All.first }).offer(server);

      expect(() => {
        service.offer(server);
      }).toThrow(new ProgrammerError('first is already a registered resolver'));

      for (const name of ['late', 'first'] as const) {
        expect(() => {
          service.on(name, echo);
        }, name).toThrow(
          new ProgrammerError(`${name} is given to a service whose offer was refused`)
        );
      }

      for (const offeredOn of [server, other]) {
        expect(() => {
          service.offer(offeredOn);
        }).toThrow(new ProgrammerError('a service is offered on one server, once'));
      }

      expect(heldBy(server)(All.late)).toBe(false);
      expect(heldBy(other)(All.first)).toBe(false);
    });

    test('a resolver given as its service is being offered joins the offer', async () => {
      for (const isRefused of [false, true]) {
        await using server = createServer({ transport: createMemoryTransportServer() });
        const All = Object.freeze({
          first: requestOf({ ...severalAt(1, 'first'), admission: 'session' }),
          late: openOf(2, 'late'),
          taken: openOf(3, 'taken'),
        });
        const service = createServiceServer(All);
        let given = 0;

        service.on('first', echo);

        if (isRefused) {
          serviceOf({ taken: All.taken }).offer(server);
          service.on('taken', echo);
        }

        const offer = () => {
          // * the application's code, which the offer runs: a server of its own, read for its
          // session's admission
          service.offer({
            get requireSession() {
              given += 1;
              service.on('late', echo);

              return server.requireSession;
            },
            router: server.router,
            services: server.services,
          });
        };

        if (isRefused) {
          expect(offer).toThrow(new ProgrammerError('taken is already a registered resolver'));
        } else {
          offer();
        }

        expect(given).toBe(1);
        expect(heldBy(server)(All.late)).toBe(!isRefused);
      }
    });

    test("a server is asked for its sessions' admission by a service that asks for a session alone", async () => {
      await using server = createServer({ transport: createMemoryTransportServer() });
      let asked = 0;
      const askedServer = {
        get requireSession() {
          asked += 1;

          return server.requireSession;
        },
        router: server.router,
        services: server.services,
      };

      serviceOf({ open: openOf(1, 'open') }).offer(askedServer);
      expect(asked).toBe(0);

      const guarded = createServiceServer({
        guarded: requestOf({ ...severalAt(2, 'guarded'), admission: 'session' }),
      });

      guarded.on({ guarded: echo });
      guarded.offer(askedServer);
      expect(asked).toBe(1);
    });

    test('a server that gives no admission of a session is refused a service that asks for one', async () => {
      await using server = createServer({ transport: createMemoryTransportServer() });
      // * as one written without types may be
      const without = { router: server.router, services: server.services } as typeof server;
      const service = createServiceServer({
        guarded: requestOf({ ...severalAt(1, 'guarded'), admission: 'session' }),
      });

      service.on({ guarded: echo });
      expect(() => {
        service.offer(without);
      }).toThrow(
        new ProgrammerError(
          'the server gives no admission of a session, which a procedure of the service asks for'
        )
      );
      expect(heldBy(server)(openOf(1, 'guarded'))).toBe(false);

      serviceOf({ open: openOf(2, 'open') }).offer(without);
      expect(heldBy(server)(openOf(2, 'open'))).toBe(true);
    });

    test("an offer whose application's code fails spends its service", async () => {
      await using server = createServer({ transport: createMemoryTransportServer() });
      const failing = {
        get requireSession(): typeof server.requireSession {
          throw new RangeError('it fails');
        },
        router: server.router,
        services: server.services,
      };
      const late = openOf(2, 'late');
      const service = createServiceServer({
        first: requestOf({ ...severalAt(1, 'first'), admission: 'session' }),
        late,
      });

      service.on('first', echo);
      expect(() => {
        service.offer(failing);
      }).toThrow(new RangeError('it fails'));
      expect(() => {
        service.on('late', echo);
      }).toThrow(new ProgrammerError('late is given to a service whose offer was refused'));
      expect(heldBy(server)(late)).toBe(false);
    });

    test('a resolver a router written by hand calls as it registers it runs before its registration returns', async () => {
      for (const isOffered of [false, true]) {
        await using server = createServer({ transport: createMemoryTransportServer() });
        const { aborting, called, offered, sent } = callingServerOf(server);
        const service = createServiceServer({ news: at(9, 1).notifying('news') });
        const heard: string[] = [];
        const give = () => {
          service.on('news', async ({ signal }, response) => {
            signal.addEventListener('abort', () => {
              heard.push('aborted');
            });
            heard.push('called');
            await service.notify.news('within its registration');
            await response('subscribed');
          });
        };

        if (isOffered) {
          service.offer(offered);
          give();
        } else {
          give();
          service.offer(offered);
        }

        // * in the turn it was registered: it was called already, so it hears its call end, and what is
        // notified from here on is sent
        heard.push('registered');
        aborting.abort();
        await service.notify.news('once registered');
        await called();
        expect(heard).toEqual(['called', 'registered', 'aborted']);
        expect(sent).toEqual(['once registered']);
      }
    });

    test('a resolver a router written by hand calls then refuses notifies nobody once refused', async () => {
      for (const isOffered of [false, true]) {
        await using server = createServer({ transport: createMemoryTransportServer() });
        const { called, offered, sent } = callingServerOf(server, 'no room');
        const service = createServiceServer({ news: at(9, 1).notifying('news') });
        const give = () => {
          service.on('news', async (_request, response) => {
            await service.notify.news('of the one refused');
            await response('subscribed');
          });
        };

        if (isOffered) {
          service.offer(offered);
          expect(give).toThrow(new ProgrammerError('no room'));
        } else {
          give();
          expect(() => {
            service.offer(offered);
          }).toThrow(new ProgrammerError('no room'));
        }

        await called();
        await service.notify.news('of the one refused');
        expect(sent).toEqual([]);
      }
    });

    test("an offer made as another is under way stands, whatever the other's end", async () => {
      for (const isRefused of [false, true]) {
        const metricsRegistry = createMetricsRegistry();
        await using server = createServer(
          { transport: createMemoryTransportServer() },
          { metricsRegistry }
        );
        await using elsewhere = createServer(
          { transport: createMemoryTransportServer() },
          { metricsRegistry }
        );
        const All = Object.freeze({
          after: openOf(2, 'after'),
          first: requestOf({ ...severalAt(1, 'first'), admission: 'session' }),
        });
        const mine = openOf(3, 'mine');
        const other = openOf(4, 'other');
        const service = createServiceServer(All);

        service.on({ after: echo, first: echo });

        if (isRefused) {
          serviceOf({ after: All.after }).offer(server);
        }

        const offer = () => {
          service.offer({
            get requireSession() {
              serviceOf({ mine }).offer(server);
              serviceOf({ other }).offer(elsewhere);

              return server.requireSession;
            },
            router: server.router,
            services: server.services,
          });
        };

        if (isRefused) {
          expect(offer).toThrow(new ProgrammerError('after is already a registered resolver'));
        } else {
          offer();
        }

        expect(heldBy(server)(mine)).toBe(true);
        expect(heldBy(elsewhere)(other)).toBe(true);
        expect(heldBy(server)(openOf(1, 'first'))).toBe(!isRefused);

        // counted, on either server
        for (const name of ['7/mine', '7/other']) {
          expect(metricsRegistry.exposition().text).toContain(
            `bead_server_call_started_total{rpc_method="${name}"} 0`
          );
        }
      }
    });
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
      return greeter.to(CONNECTION).command.clock('now');
    }).toThrow(ProgrammerError);
    expect(declared).toEqual([]);

    greeter.offer(connected.server);

    for (const asked of ['now', 'again']) {
      await expect(greeter.to(CONNECTION).command.clock(asked, { timeout: 1_000 })).resolves.toBe(
        `noon, ${asked}`
      );
    }

    expect(declared.toSorted()).toEqual(['clock', 'guarded']);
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
    });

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
    expect(await codeOf(client.request.login('ada'))).toBe(ProtocolCode.PROCEDURE_UNKNOWN);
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

    await greeter
      .to(CONNECTION)
      .command.clock('now', { timeout: 50 })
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

    await expect(client.request.echo('hi')).resolves.toBe('hi');

    const refused = await client.request.echo('').catch((error: unknown) => {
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

    await expect(client.request.echo('hi')).resolves.toBe('hi');
    expect(await codeOf(client.request.echo(''))).toBe(ProtocolCode.PROCEDURE_FAILED);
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
      validating.to(CONNECTION).command.shout('', { timeout: 1_000 })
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
    await expect(validating.to(CONNECTION).command.shout('hi', { timeout: 1_000 })).resolves.toBe(
      'HI'
    );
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

    await expect(validating.to(CONNECTION).command.shout('hi', { timeout: 1_000 })).rejects.toBe(
      broken
    );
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
    await expect(validating.to(CONNECTION).command.shout('', { timeout: 1_000 })).rejects.toBe(
      broken
    );
    expect(heard).toEqual([]);
    await expect(validating.to(CONNECTION).command.shout('hi', { timeout: 1_000 })).resolves.toBe(
      'HI'
    );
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

    const refused = await client.request.part(PARTIAL).catch((error: unknown) => {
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

    expect(await codeOf(client.request.part(new Uint8Array()))).toBe(ProtocolCode.PROCEDURE_FAILED);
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

  test('refuses a second service id, and one name at two addresses, before its hooks', () => {
    for (const { procedures, refusal } of REFUSED_LISTS) {
      // * a hook no procedure names, which a sound list is refused for
      for (const options of [{}, { admissions: { loud } }]) {
        expect(() => {
          return createServiceServer(procedures, options as never);
        }, refusal).toThrow(new ProgrammerError(refusal));
      }
    }
  });

  test('refuses an admission of several rules that holds fewer than two, whoever made its descriptor', async () => {
    await using connected = await connectWorker();
    const { sayHello } = GreeterProcedures;
    const refusal = new ProgrammerError(
      "sayHello's admission is none, session, a hook by name, or an allOf of two or more of the last two, each once"
    );

    // * a descriptor no function made, or a copy of one: passed over, its admission would admit
    // every call
    for (const admission of [{ allOf: [] }, { allOf: ['session'] }, 'everyone', undefined]) {
      const procedures = { sayHello: { ...sayHello, admission } } as never;

      expect(() => {
        return createServiceServer(procedures);
      }, JSON.stringify(admission)).toThrow(refusal);
      expect(() => {
        return createServiceClient(procedures, connected.client);
      }, JSON.stringify(admission)).toThrow(refusal);
    }
  });

  test('serves and calls each of two procedures of one name, at its own address', async () => {
    await using connected = await connectWorker();
    const heard: string[] = [];
    const wanted: string[] = [];
    // * a list holds a name once: two services of one id, each with its own three procedures
    const sides = [
      { first: 1, place: 'here', window: 3 },
      { first: 2, place: 'too', window: 5 },
    ].map(({ first, place, window }) => {
      const procedures = {
        ask: at(9, first).request('ask'),
        news: at(9, first + 2).notifying('news'),
        tick: at(9, first + 4).command('tick'),
      };
      const service = createServiceServer(procedures);
      const client = createServiceClient(procedures, connected.client, {
        windows: { news: window },
      });

      service.on('ask', (_request, response) => {
        return response(place);
      });
      service.on('news', (_request, response) => {
        response.registerNotification();

        return response(place);
      });
      client.on('tick', (_request, response) => {
        return response(place);
      });
      service.offer(connected.server);

      return { client, place, service, window };
    });

    for (const { client, place, service, window } of sides) {
      await expect(client.request.ask('')).resolves.toBe(place);
      await expect(service.to(CONNECTION).command.tick('', { timeout: 1_000 })).resolves.toBe(
        place
      );
      expect(client.notifications.news.window).toBe(window);
      await client.notifications.news('', (said) => {
        heard.push(`${place}: ${said}`);
      });
    }

    // * a second round: one of the first, heard by the other too, would be told before it
    for (const round of ['first', 'second']) {
      for (const { place, service } of sides) {
        wanted.push(`${place}: ${place} ${round}`);
        await service.notify.news(`${place} ${round}`);
      }
    }

    await expect
      .poll(() => {
        return heard.at(-1);
      })
      .toBe(wanted.at(-1));
    expect(heard).toEqual(wanted);
  });

  test('serves a request and a command at one address through two service servers and two client sides', async () => {
    await using connected = await connectWorker();
    const asked = { ping: at(9, 1).request('ping') };
    const commanded = { ping: at(9, 1).command('ping') };
    const answering = createServiceServer(asked);
    const commanding = createServiceServer(commanded);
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

    await expect(requesting.request.ping('')).resolves.toBe('the server');
    await expect(commanding.to(CONNECTION).command.ping('', { timeout: 1_000 })).resolves.toBe(
      'the client'
    );
  });

  test('offers a service on a server of any session type', async () => {
    const transport = createMemoryTransportServer();
    await using server = createServer<typeof transport, { id: number }>({ transport });
    await using connected = await connectWorker();

    // a server of string sessions, and one of records, taken by one parameter with no type argument
    for (const offered of [connected.server, server]) {
      const greeter = greeterOf();

      greeter.on('sayHello', (request, response) => {
        return response(`Hello, ${request.payload}!`);
      });
      greeter.offer(offered);
      expect(() => {
        greeter.offer(offered);
      }).toThrow(ProgrammerError);
    }

    const client = createServiceClient(GreeterProcedures, connected.client);

    await expect(client.request.sayHello('Bead')).resolves.toBe('Hello, Bead!');

    // over transports joined too; never run
    const offerJoined = (joined: IServer<IJoinedTransportServer, string>) => {
      greeterOf().offer(joined);
      // @ts-expect-error a service is offered on a server, never on its transport
      greeterOf().offer(transport);
    };

    expect(offerJoined).toBeInstanceOf(Function);
  });

  test('refuses a command called before its service is offered, at the call', async () => {
    await using connected = await connectWorker();
    const greeter = greeterOf();
    const client = createServiceClient(GreeterProcedures, connected.client);

    client.on('clock', (_request, response) => {
      return response('noon');
    });

    // * thrown at the call, never by its promise
    const { command } = greeter.to(CONNECTION);

    expect(() => {
      return command.clock('now');
    }).toThrow(
      new ProgrammerError('clock is a command made as its service is offered, not before')
    );

    greeter.offer(connected.server);

    // what `to` gave before the offer works after it
    await expect(command.clock('now')).resolves.toBe('noon');
  });

  test('sends one connection a command and a notification by to', async () => {
    await using opened = await openRoom();
    const { bob, reached, room } = opened;
    const { command, notify } = room.to(bob);

    await expect(command.askName('who?', { timeout: 1_000 })).resolves.toBe('bob');
    expect(
      await reached(() => {
        return notify.join('hi');
      })
    ).toEqual(['bob']);
  });

  test('notifies by to every session the connection holds, and no other connection', async () => {
    const procedures = roomOf();
    const { procedureId, serviceId } = procedures.join.procedure;
    const transport = createMemoryTransportServer();
    await using server = createServer(
      { transport },
      {
        credentials: {
          verify: ({ carried }) => {
            return Promise.resolve({ data: carried, id: carried });
          },
        },
      }
    );
    const room = createServiceServer(procedures);
    const handles: TransportServerConnectionHandle[] = [];
    // each as its peer, its call and what it said
    const heard: string[] = [];
    const answered: number[] = [];

    room.on('join', ({ connectionHandle }, response) => {
      handles.push(connectionHandle);

      return response('joined');
    });
    room.offer(server);
    await transport.start();

    // two peers, each subscribed in its connection's session and in ada's, whom it presents: a Bead
    // client subscribes in its connection's alone
    const peers = [0, 1].map((peer) => {
      const client = createMemoryTransportClient();

      client.on('message', ({ data }) => {
        const envelope = readEnvelope(bytesOf(data), {
          ...LIMIT_DEFAULTS,
          failures: CLIENT_FAILURES,
        });

        if (envelope?.kind === EnvelopeKind.NOTIFICATION) {
          heard.push(
            `${String(peer)} ${String(envelope.header.callId)} ${new TextDecoder().decode(envelope.payload)}`
          );
        } else if (envelope?.kind === EnvelopeKind.RESULT) {
          answered.push(envelope.header.callId);
        }
      });

      return client;
    });

    for (const client of peers) {
      await client.connect({ server: transport });

      for (const [callId, credential] of [
        [1, undefined],
        [3, 'ada'],
      ] as const) {
        await client.send({
          ...(credential === undefined ? {} : { credential }),
          data: writeEnvelope({
            header: {
              callId,
              credential:
                credential === undefined ? undefined : { scheme: CredentialScheme.ELSEWHERE },
              kind: EnvelopeKind.REQUEST,
              opensSubscription: true,
              procedureId,
              serviceId,
            },
            kind: EnvelopeKind.REQUEST,
            payload: new Uint8Array(0),
          }),
        });
      }
    }

    await expect
      .poll(() => {
        return answered.length;
      })
      .toBe(4);

    await room.to(handles[0]!).notify.join('one');
    await room.notify.join('last');
    await expect
      .poll(() => {
        return heard.length;
      })
      .toBe(6);

    expect(heard.toSorted()).toEqual([
      '0 1 last',
      '0 1 one',
      '0 3 last',
      '0 3 one',
      '1 1 last',
      '1 3 last',
    ]);

    for (const client of peers) {
      await client.disconnect();
    }
  });

  test('notifies each connection of a list once, one given twice among them, and nobody for an empty list', async () => {
    await using opened = await openRoom();
    const { ada, eve, reached, room } = opened;

    expect(
      await reached(() => {
        return room.toEach([eve, ada, eve]).notify.join('hi');
      })
    ).toEqual(['ada', 'eve']);
    // * whatever iterates
    expect(
      await reached(() => {
        return room.toEach(new Set([ada])).notify.join('hi');
      })
    ).toEqual(['ada']);
    expect(
      await reached(() => {
        return room.toEach([]).notify.join('hi');
      })
    ).toEqual([]);
  });

  test('reads a list of connections as it is given, never as it grows after', async () => {
    await using opened = await openRoom();
    const { ada, bob, reached, room } = opened;
    const joined = [ada];
    const { notify } = room.toEach(joined);

    joined.push(bob);

    expect(
      await reached(() => {
        return notify.join('hi');
      })
    ).toEqual(['ada']);
  });

  test('notifies every connection but the one toOthers names', async () => {
    await using opened = await openRoom();
    const { bob, reached, room } = opened;

    expect(
      await reached(() => {
        return room.toOthers(bob).notify.join('hi');
      })
    ).toEqual(['ada', 'eve']);
  });

  test('passes over a handle no connection has, and fails a command to it', async () => {
    await using opened = await openRoom();
    const { ada, reached, room } = opened;

    expect(
      await reached(() => {
        return room.to(NOBODY).notify.join('hi');
      })
    ).toEqual([]);
    expect(
      await reached(() => {
        return room.toEach([NOBODY, ada]).notify.join('hi');
      })
    ).toEqual(['ada']);
    expect(
      await reached(() => {
        return room.toOthers(NOBODY).notify.join('hi');
      })
    ).toEqual(['ada', 'bob', 'eve']);

    const failed = room.to(NOBODY).command.askName('who?');

    await expect(failed).rejects.toBeInstanceOf(DisconnectError);
    await expect(failed).rejects.toThrow('is not an open connection');
  });

  test('keeps by the filter among the connections each helper names', async () => {
    await using opened = await openRoom();
    const { ada, bob, reached, room } = opened;
    const options = {
      filter: ({ connectionHandle }: { connectionHandle: TransportServerConnectionHandle }) => {
        return connectionHandle !== ada;
      },
    };

    expect(
      await reached(() => {
        return room.notify.join('hi', options);
      })
    ).toEqual(['bob', 'eve']);
    expect(
      await reached(() => {
        return room.to(ada).notify.join('hi', options);
      })
    ).toEqual([]);
    expect(
      await reached(() => {
        return room.toEach([ada, bob]).notify.join('hi', options);
      })
    ).toEqual(['bob']);
    expect(
      await reached(() => {
        return room.toOthers(bob).notify.join('hi', options);
      })
    ).toEqual(['eve']);
  });

  test('encodes a notification once for the connections of a list', async () => {
    await using opened = await openRoom();
    const { ada, bob, encoded, eve, reached, room } = opened;

    expect(
      await reached(() => {
        return room.toEach([ada, bob, eve]).notify.join('hi');
      })
    ).toEqual(['ada', 'bob', 'eve']);
    expect(encoded).toEqual(['hi', 'last']);
  });

  test('reaches nobody through what to gave once its connection closed, and fails its command', async () => {
    await using opened = await openRoom();
    const { bob, leave, reached, room } = opened;
    const { command, notify } = room.to(bob);

    await leave('bob');

    expect(
      await reached(() => {
        return notify.join('hi');
      })
    ).toEqual([]);

    const failed = command.askName('who?');

    await expect(failed).rejects.toBeInstanceOf(DisconnectError);
    await expect(failed).rejects.toThrow('is not an open connection');
  });

  test("refuses a handle that is no string, given to to, to toOthers or in toEach's list", () => {
    const room = createServiceServer(roomOf());
    const missing = undefined as never;

    // * refused as the helper is called, its service offered or not
    expect(() => {
      return room.to(missing);
    }).toThrow(new ProgrammerError("to takes a connection's handle, a string, not undefined"));
    expect(() => {
      return room.toOthers(missing);
    }).toThrow(
      new ProgrammerError("toOthers takes a connection's handle, a string, not undefined")
    );
    expect(() => {
      return room.toEach([NOBODY, missing]);
    }).toThrow(new ProgrammerError("toEach takes a connection's handle, a string, not undefined"));

    // what the types refuse of it; never run
    const refused = (byName: ReadonlyMap<string, TransportServerConnectionHandle>) => {
      const handle = byName.get('ada');

      return [
        // @ts-expect-error a handle that may be missing
        room.to(handle),
        // @ts-expect-error the same, left out
        room.toOthers(handle),
        // @ts-expect-error the same, in a list
        room.toEach([handle]),
      ];
    };

    expect(refused).toBeInstanceOf(Function);
  });

  test("refuses a string and what does not iterate for toEach's list", () => {
    const room = createServiceServer(roomOf());

    // * a string iterates, and would name a connection a character
    for (const [given, written] of [
      [NOBODY, `"${NOBODY}"`],
      [undefined, 'undefined'],
      [null, 'null'],
      [7, '7'],
      [{ handle: NOBODY }, 'an object'],
    ] as const) {
      expect(() => {
        return room.toEach(given as never);
      }, written).toThrow(
        new ProgrammerError(`toEach takes a list of connections' handles, not ${written}`)
      );
    }

    // what the types refuse of a helper and of what it gives; never run
    const refused = (): unknown[] => {
      return [
        // @ts-expect-error one handle is no list of them
        room.toEach(NOBODY),
        // @ts-expect-error a command waits for one connection's answer
        room.toEach([NOBODY]).command,
        // @ts-expect-error a command goes through `to`
        room.command,
        // @ts-expect-error the one left out is `toOthers`'s to name
        room.notify.join('hi', { exclude: NOBODY }),
      ];
    };

    expect(refused).toBeInstanceOf(Function);
  });

  test('a resolver its server refuses once its service is offered is not kept', async () => {
    await using connected = await connectWorker();
    const taker = greeterOf();
    const greeter = greeterOf();

    taker.on('login', (_request, response) => {
      return response('the first service');
    });
    taker.offer(connected.server);
    greeter.offer(connected.server);

    const without = greeter.proceduresWithoutResolver();

    // its address is another's on that server: refused each time for that, and still without one
    for (const time of ['first', 'second']) {
      expect(() => {
        greeter.on('login', (_request, response) => {
          return response('late');
        });
      }, time).toThrow(/already a registered resolver/);
      expect(greeter.proceduresWithoutResolver(), time).toEqual(without);
    }
  });

  test('fakes what a service sends by plain functions', async () => {
    type RoomOutbound = IServiceOutbound<ReturnType<typeof roomOf>>;

    // what a resolver would do with what it is given
    const greet = async ({ notify, to, toEach, toOthers }: RoomOutbound): Promise<string> => {
      const name = await to(NOBODY).command.askName('who?');

      await notify.join(`${name} is here`);
      await toEach([NOBODY]).notify.join('welcome');
      await toOthers(NOBODY).notify.join('say hello');

      return name;
    };
    const sent: string[] = [];
    const notifyOf = (whom: string): RoomOutbound['notify'] => {
      return {
        join: (said) => {
          sent.push(`${whom}: ${said}`);

          return Promise.resolve();
        },
      };
    };
    const fake: RoomOutbound = {
      notify: notifyOf('all'),
      to: (connectionHandle) => {
        return {
          command: {
            askName: () => {
              return Promise.resolve('Ada');
            },
          },
          notify: notifyOf(connectionHandle),
        };
      },
      toEach: (connectionHandles) => {
        return { notify: notifyOf([...connectionHandles].join(' ')) };
      },
      toOthers: (connectionHandle) => {
        return { notify: notifyOf(`not ${connectionHandle}`) };
      },
    };

    await expect(greet(fake)).resolves.toBe('Ada');
    expect(sent).toEqual(['all: Ada is here', `${NOBODY}: welcome`, `not ${NOBODY}: say hello`]);
    // * a service's server goes where the fake goes, by its shape; this one is not offered
    await expect(greet(createServiceServer(roomOf()))).rejects.toThrow(ProgrammerError);
  });

  test("a mapped member keeps its descriptor's @deprecated", async () => {
    // * each command's requester, notifier, resolver and definer of a deprecated descriptor is flagged at each use, and none of another
    expect(await deprecationsIn('deprecated-server-uses.ts')).toEqual({
      directives: 9,
      files: 1,
      reports: [],
    });
  });
});
