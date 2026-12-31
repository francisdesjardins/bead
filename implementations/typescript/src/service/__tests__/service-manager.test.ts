import { createFileRegistry, type DescMessage, fromBinary, toBinary } from '@bufbuild/protobuf';
import {
  DurationSchema,
  file_google_protobuf_timestamp,
  FileDescriptorProtoSchema,
  TimestampSchema,
} from '@bufbuild/protobuf/wkt';
import { expect, test } from '@playwright/test';
import { createClient } from '../../client';
import type { IClient } from '../../client-types';
import { createServer } from '../../server';
import type { IServer } from '../../server-types';
import { createMemoryTransportClient } from '../../memory/memory-transport-client';
import { createMemoryTransportServer } from '../../memory/memory-transport-server';
import type { TransportServerConnectionHandle } from '../../transport/server-types';
import { createTestClock } from '../../transport/__tests__/fixtures';
import { PLATFORM_CLOCK } from '../../runtime/clock';
import { createSessionManager } from '../../credentials/session-manager';
import { type IPayloadCodec, PAYLOAD_CODECS } from '../../envelope/payloads';
import { protoCodecOf } from '../../proto/codec';
import { judgeRules } from '../../proto/validate';
import { CredentialScheme, EnvelopeKind } from '../../envelope/constants';
import {
  createServiceManager,
  DisconnectError,
  FailureError,
  FailureScope,
  ProgrammerError,
  ProtocolCode,
  SERVER_FAILURES,
  type IProcedure,
  type IRequestResolver,
  type IRouterResult,
  type IRouterLike,
  type IServiceManager,
  type IServiceManagerClient,
  type IServiceManagerServer,
  type ProcedureKind,
} from '../service-manager';
import type { IValidateOptions } from '../../failures/violations';
import {
  type IText,
  answerOf,
  connectionHandle,
  createFakeRouter,
  echo,
  encode,
  encoder,
  header,
  propsOf,
  recordDebug,
  serializer,
  serverSerializer,
} from './service-manager-fixtures';

// types

/** The makers a type of manager declares, by name. */
type MakersOf<Manager> = Extract<keyof Manager, `get${string}`>;

// constants

/** A text's rule: one character at least, its violation at `text`. */
const NOT_EMPTY = Object.freeze({
  bounds: Object.freeze({ min_len: '1' }),
  message: 'must be at least 1 characters',
  ruleId: 'string.min_len',
});

/** The detail PAYLOAD_INVALID carries of a text that breaks {@link NOT_EMPTY}. */
const NOT_EMPTY_DETAIL =
  '{"bounds":{"min_len":"1"},"fieldPath":"text","message":"must be at least 1 characters","ruleId":"string.min_len"}\n{"more":0}';

/** The echo on its way out, a procedure of its own. */
const OLD: IProcedure = Object.freeze({
  ...echo,
  deprecation: Object.freeze({ message: 'use echo' }),
  procedureId: 70,
  procedureName: 'old',
});

// helpers

/**
 * A client connected in memory to a server that echoes {@link OLD} and `echo`, and the procedure id
 * of each request the server's router read, in order.
 */
const createLinked = async () => {
  const server = createServer({ transport: createMemoryTransportServer() });
  const client = createClient({ transport: createMemoryTransportClient() });
  const read: number[] = [];

  for (const procedure of [OLD, echo]) {
    server.services.getRequestResolver(procedure, { serializer: serverSerializer })(
      (request, response) => {
        return response(request.payload);
      }
    );
  }

  server.router.on('debug', ({ direction, header: traced }) => {
    if (direction === 'rx' && traced.kind === EnvelopeKind.REQUEST) {
      read.push(traced.procedureId);
    }
  });
  await server.transport.start();
  await client.connect({ server: server.transport });

  return {
    client,
    read,
    server,
    [Symbol.asyncDispose]: async () => {
      await client[Symbol.asyncDispose]();
      await server[Symbol.asyncDispose]();
    },
  };
};

/** A text's rules, judged as generated code judges a message's, the options each is given kept. */
const textRulesOf = () => {
  const given: IValidateOptions[] = [];
  const validate = (request: IText, options: IValidateOptions) => {
    given.push(options);

    return judgeRules((sink) => {
      sink.enter('text');

      return request.text === '' && sink.add(NOT_EMPTY, request.text);
    }, options);
  };

  return { given, validate };
};

// definition

test.describe('createServiceManager', () => {
  // spec 9.0
  test('a deprecated listener that throws is reported through the router, the listeners after it told, and the call goes on', async () => {
    const { calls, router } = createFakeRouter('client');
    const manager = createServiceManager(router);
    const failure = new Error('listener bug');
    const heard: string[] = [];

    manager.on('deprecated', () => {
      throw failure;
    });
    manager.on('deprecated', ({ procedureName }) => {
      heard.push(procedureName);
    });

    const request = manager.getRequest(
      { ...echo, deprecation: { message: 'use echo2' } },
      { serializer }
    );

    await expect(request({ text: 'one' })).resolves.toEqual({ text: 'one' });
    await expect(request({ text: 'two' })).resolves.toEqual({ text: 'two' });
    expect(heard).toEqual(['echo', 'echo']);
    expect(calls.report).toEqual([
      { connectionHandle: undefined, error: failure },
      { connectionHandle: undefined, error: failure },
    ]);
  });

  // spec 9.0
  test('a call a deprecated listener makes goes behind the deprecated call it was told of', async () => {
    await using linked = await createLinked();
    const { client, read } = linked;
    const ask = client.services.getRequest(echo, { serializer });
    const made: Promise<IText>[] = [];

    client.services.on('deprecated', () => {
      made.push(ask({ text: 'made' }));
    });

    const old = client.services.getRequest(OLD, { serializer });

    await expect(old({ text: 'old' })).resolves.toEqual({ text: 'old' });
    await expect(Promise.all(made)).resolves.toEqual([{ text: 'made' }]);
    expect(read).toEqual([OLD.procedureId, echo.procedureId]);
  });

  // spec 9.0
  test('a call a deprecated listener makes goes behind the deprecated call it was told of, one made within a telling', async () => {
    await using linked = await createLinked();
    const { client, read, server } = linked;
    const old = client.services.getRequest(OLD, { serializer });
    const ask = client.services.getRequest(echo, { serializer });
    const made: Promise<IText>[] = [];

    client.services.on('deprecated', () => {
      made.push(ask({ text: 'made' }));
    });
    client.router.on('error', () => {
      if (made.length === 0) {
        made.push(old({ text: 'old' }));
      }
    });

    // * bytes that are no envelope, which the client's router reports within a telling
    for (const { connectionHandle: handle } of server.transport.clients) {
      await server.transport.send({ data: new Uint8Array([0xff, 0xff, 0xff]) }, handle);
    }

    await expect
      .poll(() => {
        return read;
      })
      .toEqual([OLD.procedureId, echo.procedureId]);
    expect(made).toHaveLength(2);
    expect(await Promise.all(made)).toEqual(
      expect.arrayContaining([{ text: 'old' }, { text: 'made' }])
    );
  });

  // spec 9.1
  test('a deprecated call whose listener disposes of its router goes', async () => {
    await using linked = await createLinked();
    const { client, read } = linked;

    client.services.on('deprecated', () => {
      client.router[Symbol.dispose]();
    });

    const settled = Promise.allSettled([
      client.services.getRequest(OLD, { serializer })({ text: 'old' }),
    ]);

    await expect
      .poll(() => {
        return read;
      })
      .toEqual([OLD.procedureId]);
    await settled;
  });

  // debugging 4.3
  test('a deprecated call refused as it is made is told deprecated once', async () => {
    await using linked = await createLinked();
    const { client, read } = linked;
    const told: IProcedure[] = [];

    client.services.on('deprecated', (procedure) => {
      told.push(procedure);
    });

    const asking = client.services.getRequest(OLD, { serializer })(
      { text: 'old' },
      { credential: { scheme: CredentialScheme.JWT, token: '' } }
    );

    await expect(asking).rejects.toEqual(
      new ProgrammerError('a call that presents a JWT gives its token, a string')
    );
    expect(told).toEqual([OLD]);
    expect(read).toEqual([]);
  });

  test.describe('what it makes callable', () => {
    test("a requester, a resolver and a notification carry their procedure's members as their own, and keep a function's call, apply and bind", async () => {
      const { calls, router } = createFakeRouter('client');
      const manager = createServiceManager(router);
      const stating = (procedureId: number, procedureKind: ProcedureKind) => {
        return {
          ...echo,
          deprecation: { message: 'soon' },
          maximumPayloadBytes: 64,
          procedureId,
          procedureKind,
        } satisfies Required<IProcedure>;
      };
      const asked = stating(71, 'request');
      const answered = stating(72, 'command');
      const notifying = stating(73, 'notifies');
      const request = manager.getRequest(asked, { serializer });

      manager.getCommandResolver(answered, { serializer: serverSerializer })(() => {
        return Promise.resolve();
      });

      // the one resolver registered: the one just made
      const resolver = calls.registerResolver[0] as IRequestResolver;
      const notification = manager.getNotification(notifying, { serializer });

      for (const [callable, procedure] of [
        [request, asked],
        [resolver, answered],
        [notification, notifying],
      ] as const) {
        for (const [member, value] of Object.entries(procedure)) {
          expect(Object.hasOwn(callable, member), member).toBe(true);
          expect(Reflect.get(callable, member), member).toEqual(value);
        }

        expect(callable.call).toBe(Function.prototype.call);
        expect(callable.apply).toBe(Function.prototype.apply);
        expect(callable.bind).toBe(Function.prototype.bind);
      }

      // * each one still called through them
      await expect(request.call(undefined, { text: 'call' })).resolves.toEqual({ text: 'call' });
      await expect(request.apply(undefined, [{ text: 'apply' }])).resolves.toEqual({
        text: 'apply',
      });
      await expect(request.bind(undefined, { text: 'bind' })()).resolves.toEqual({
        text: 'bind',
      });
    });

    test("no member of a procedure is one a bare function has, so the runtime's merge shadows none", () => {
      const procedure: Required<IProcedure> = {
        deprecation: { message: 'soon' },
        maximumPayloadBytes: 64,
        procedureId: 1,
        procedureKind: 'command',
        procedureName: 'echo',
        serviceId: 2,
        serviceRevision: 3,
      };
      const bare = () => {
        return undefined;
      };

      for (const member of Object.keys(procedure)) {
        expect(member in bare, member).toBe(false);
      }
    });
  });

  test.describe('debug', () => {
    test("runs on its router's clock, and refuses another", () => {
      const { router } = createFakeRouter('server', createTestClock());

      expect(createServiceManager(router, { clock: router.clock })).toBeDefined();
      expect(() => {
        createServiceManager(router, { clock: PLATFORM_CLOCK });
      }).toThrow(
        new ProgrammerError(
          "a service manager runs on the clock of its router, one of its own, and was given another, the platform's"
        )
      );
    });

    // spec 17.2.2
    test('an answer that does not decode fails the call here, with its header and its call', async () => {
      const { control, router } = createFakeRouter('client');
      const manager = createServiceManager(router);
      const seen = recordDebug(manager);
      const answer = answerOf(encoder.encode('{not json'));

      control.answer = () => {
        return Promise.resolve(answer);
      };

      const failing = manager.getRequest(echo, { serializer })({ text: 'x' }, { destinationId: 4 });

      const failure: unknown = await failing.catch((reason: unknown) => {
        return reason;
      });

      expect(failure).toBeInstanceOf(FailureError);
      expect(failure).toMatchObject({
        cause: expect.any(SyntaxError),
        code: ProtocolCode.PAYLOAD_UNDECODABLE,
        destinationId: 4,
        origin: 'local',
        procedureAddress: { procedureId: 1, serviceId: 2 },
        scope: FailureScope.PROTOCOL,
        side: 'client',
      });
      expect((failure as FailureError).header).toStrictEqual(answer.header);

      // what the decoder threw is its cause, and its detail says it
      const { cause, detail } = failure as FailureError;

      expect(detail).not.toBe('');
      expect(detail).toBe((cause as Error).message);

      // told as the call's answer: the failure, and what it carries
      expect(
        seen.map(({ error, info }) => {
          return [info.direction, error, info.rx];
        })
      ).toEqual([
        ['tx', null, undefined],
        [
          'rx',
          failure,
          {
            code: ProtocolCode.PAYLOAD_UNDECODABLE,
            detail,
            scope: FailureScope.PROTOCOL,
          },
        ],
      ]);
    });
  });

  test.describe('getNotificationResolver', () => {
    test('registers its resolver with its notify, for its router to declare it as the side that notifies', () => {
      const { calls, router } = createFakeRouter();
      const manager = createServiceManager(router);

      manager.getRequestResolver(echo, { serializer: serverSerializer })(() => {
        return Promise.resolve();
      });
      manager.getNotificationResolver(
        { ...echo, procedureId: 2, procedureName: 'news' },
        { serializer: serverSerializer }
      )(() => {
        return Promise.resolve();
      });

      // a router tells a procedure that notifies by its resolver, which notifies
      expect(
        calls.registerResolver.map((resolver) => {
          return typeof (resolver as { notify?: unknown }).notify === 'function';
        })
      ).toEqual([false, true]);
    });

    test('notifies through the router with the encoded notification', async () => {
      const { calls, router } = createFakeRouter();
      const manager = createServiceManager(router);
      const resolver = manager.getNotificationResolver(echo, { serializer: serverSerializer })(
        () => {
          return Promise.resolve();
        }
      );

      await resolver.notify({ text: 'news' });

      expect(calls.registerResolver).toEqual([resolver]);
      expect(calls.notify).toEqual([
        { filter: undefined, key: undefined, payload: { text: 'news' }, procedure: echo },
      ]);
    });

    test('its callback may subscribe the requester before answering, and is given the call id; not after', async () => {
      const { calls, router } = createFakeRouter();
      const manager = createServiceManager(router);
      const late: unknown[] = [];

      const resolver = manager.getNotificationResolver(echo, { serializer: serverSerializer })(
        async (_request, response) => {
          const callId = response.registerNotification();

          await response({ text: String(callId) });

          try {
            response.registerNotification();
          } catch (reason) {
            late.push(reason);
          }
        }
      );

      await resolver(propsOf(encode({ text: 'subscribe' })));

      expect(calls.subscribe).toEqual([{ connectionHandle, header }]);
      expect(calls.respond[0]?.response).toEqual({ payload: encode({ text: '7' }) });
      expect(late).toEqual([expect.any(ProgrammerError)]);
    });

    test("names a connection by the same helpers on a manager's command and its notifier", async () => {
      const { calls, router } = createFakeRouter();
      const manager = createServiceManager(router);
      const news = manager.getNotificationResolver(echo, { serializer: serverSerializer })(() => {
        return Promise.resolve();
      });
      const ask = manager.getCommand({ ...echo, procedureId: 2 }, { serializer });
      const filter = () => {
        return true;
      };

      await news.notify({ text: 'all' });
      await news.to('a')({ text: 'one' });
      await news.toEach(['b', 'a', 'b'])({ text: 'some' }, { filter });
      await news.toOthers('c')({ text: 'others' }, { filter, key: 1 });
      await expect(ask.to('b')({ text: 'who' }, { timeout: 9 })).resolves.toEqual({ text: 'who' });

      expect(calls.notify).toEqual([
        { payload: { text: 'all' }, procedure: echo },
        { payload: { text: 'one' }, procedure: echo, recipients: { only: new Set(['a']) } },
        {
          filter,
          payload: { text: 'some' },
          procedure: echo,
          recipients: { only: new Set(['b', 'a']) },
        },
        {
          filter,
          key: 1,
          payload: { text: 'others' },
          procedure: echo,
          recipients: { except: 'c' },
        },
      ]);
      expect(calls.request[0]?.request.options).toEqual({ connectionHandle: 'b', timeout: 9 });
      // * the requester carries its procedure, and is called by `to` alone
      expect(ask).toEqual({ ...echo, procedureId: 2, to: expect.any(Function) });
      expect(() => {
        return ask.to(undefined as never);
      }).toThrow(new ProgrammerError("to takes a connection's handle, a string, not undefined"));
    });

    test('hands the filter one subscriber, its connection and its session, its data, its end and its identifier', async () => {
      const { calls, router } = createFakeRouter();
      const manager = createServiceManager(router);
      const resolver = manager.getNotificationResolver(echo, { serializer: serverSerializer })(
        () => {
          return Promise.resolve();
        }
      );
      const session = {
        data: 'grace',
        end: 1,
        identifier: { id: 'grace', scheme: CredentialScheme.ELSEWHERE },
      } as const;
      const seen: unknown[] = [];

      await resolver.notify(
        { text: 'news' },
        {
          filter: (subscriber) => {
            seen.push(subscriber);

            return subscriber.session?.data === 'grace';
          },
        }
      );

      const [{ filter } = { filter: undefined }] = calls.notify;

      expect([
        filter?.({ connectionHandle: 'a', session }),
        filter?.({ connectionHandle: 'a' }),
      ]).toEqual([true, false]);
      expect(seen).toEqual([{ connectionHandle: 'a', session }, { connectionHandle: 'a' }]);
    });

    test('tells the router what a notification is about, for a paced subscription to keep its latest', async () => {
      const { calls, router } = createFakeRouter();
      const manager = createServiceManager(router);
      const resolver = manager.getNotificationResolver(echo, { serializer: serverSerializer })(
        () => {
          return Promise.resolve();
        }
      );

      await resolver.notify({ text: 'news' }, { key: 7 });
      await resolver.notify({ text: 'news' }, { key: 'seven' });

      expect(
        calls.notify.map(({ key }) => {
          return key;
        })
      ).toEqual([7, 'seven']);
    });

    // spec 17.2.6
    test("a notification whose value does not write goes to its router in its payload's place, its failure told at its start, and resolves", async () => {
      const { calls, router } = createFakeRouter();
      const manager = createServiceManager(router);
      const seen = recordDebug(manager);
      const refusal = new TypeError('this value does not write');
      const resolver = manager.getNotificationResolver(echo, {
        serializer: {
          ...serverSerializer,
          encodeNotification: () => {
            throw refusal;
          },
        },
      })(() => {
        return Promise.resolve();
      });

      await expect(resolver.notify({ text: 'news' })).resolves.toBeUndefined();
      expect(
        calls.notify.map(({ payload }) => {
          return payload;
        })
      ).toStrictEqual([refusal]);
      expect(
        seen.map(({ error, info: { direction, startedAt } }) => {
          return [error, direction, startedAt];
        })
      ).toEqual([
        [null, 'tx', seen[0]?.info.startedAt],
        [refusal, 'tx', seen[0]?.info.startedAt],
      ]);
    });

    test('a failed notify resolves all the same, and only debug hears of it', async () => {
      const { calls, control, router } = createFakeRouter();
      const manager = createServiceManager(router);
      const seen = recordDebug(manager);
      const failure = new Error('gone');

      control.notifyError = failure;

      const resolver = manager.getNotificationResolver(echo, { serializer: serverSerializer })(
        () => {
          return Promise.resolve();
        }
      );

      await expect(resolver.notify({ text: 'news' })).resolves.toBeUndefined();
      expect(
        seen.map(({ error }) => {
          return error;
        })
      ).toEqual([null, failure]);
      expect(calls.notify).toHaveLength(1);
      expect(
        seen.map(({ info }) => {
          return [info.direction, info.type];
        })
      ).toEqual([
        ['tx', 'notification'],
        ['tx', 'notification'],
      ]);
    });
  });

  test.describe('getNotification', () => {
    test('the first registration requests, registers, and then hears each notification', async () => {
      const { calls, deliver, router } = createFakeRouter('client');
      const manager = createServiceManager(router);
      const heard: string[] = [];
      const notification = manager.getNotification(echo, { serializer });

      await notification({ text: 'subscribe' }, ({ text }) => {
        heard.push(text);
      });
      deliver(echo, { text: 'one' });
      deliver(echo, { text: 'two' });

      expect(calls.request.length).toBe(1);
      expect(calls.request[0]?.request.subscribes).toBe(notification);
      expect(calls.registerNotification).toEqual(['echo']);
      expect(heard).toEqual(['one', 'two']);
    });

    test('its request takes the destination and the timeout it is given, and names the notification it subscribes', async () => {
      const { calls, router } = createFakeRouter('client');
      const manager = createServiceManager(router);
      const notification = manager.getNotification(echo, { serializer });

      await notification(
        { text: 's' },
        () => {
          return undefined;
        },
        { destinationId: 3, timeout: 50 }
      );

      expect(calls.request[0]?.request).toEqual({
        options: { destinationId: 3, signal: undefined, timeout: 50 },
        procedure: echo,
        subscribes: notification,
      });
    });

    test('the router holds it before its request goes out, so a notification right behind the answer is heard', async () => {
      const { control, deliver, router } = createFakeRouter('client');
      const manager = createServiceManager(router);
      const heard: string[] = [];

      // the notification comes with the answer, before anything waiting on the answer runs
      control.answer = (payload) => {
        deliver(echo, { text: 'right behind' });

        return Promise.resolve(answerOf(payload));
      };

      await manager.getNotification(echo, { serializer })({ text: 's' }, ({ text }) => {
        heard.push(text);
      });

      expect(heard).toEqual(['right behind']);
    });

    test('once registered, another callback joins without a request', async () => {
      const { calls, deliver, router } = createFakeRouter('client');
      const manager = createServiceManager(router);
      const heard: string[] = [];
      const notification = manager.getNotification(echo, { serializer });

      await notification({ text: 'subscribe' }, ({ text }) => {
        heard.push(`first ${text}`);
      });
      await notification({ text: 'subscribe' }, ({ text }) => {
        heard.push(`second ${text}`);
      });
      deliver(echo, { text: 'news' });

      expect(calls.request.length).toBe(1);
      expect(heard).toEqual(['first news', 'second news']);
    });

    test('callbacks registering at once share one request and one registration', async () => {
      const { calls, control, deliver, router } = createFakeRouter('client');
      const manager = createServiceManager(router);
      const heard: string[] = [];
      const notification = manager.getNotification(echo, { serializer });
      const answered = Promise.withResolvers<IRouterResult>();

      // the answer held, the second registers while the first one's request is in flight
      control.answer = () => {
        return answered.promise;
      };

      const first = notification({ text: 'a' }, ({ text }) => {
        heard.push(`a ${text}`);
      });
      const second = notification({ text: 'a' }, ({ text }) => {
        heard.push(`b ${text}`);
      });

      answered.resolve(answerOf(encode({ text: 'a' })));
      await Promise.all([first, second]);
      deliver(echo, { text: 'news' });

      expect(calls.request.length).toBe(1);
      expect(calls.registerNotification).toEqual(['echo']);
      expect(heard).toEqual(['a news', 'b news']);
    });

    test('a failed request rejects and keeps nothing: the next registration asks again', async () => {
      const { holds, calls, control, deliver, router } = createFakeRouter('client');
      const manager = createServiceManager(router);
      const heard: string[] = [];
      const notification = manager.getNotification(echo, { serializer });
      const failure = new Error('refused');

      control.answer = () => {
        return Promise.reject(failure);
      };

      await expect(
        notification({ text: 'a' }, ({ text }) => {
          heard.push(`a ${text}`);
        })
      ).rejects.toBe(failure);
      expect(holds(echo)).toBe(false);

      control.answer = (payload) => {
        return Promise.resolve(answerOf(payload));
      };

      await notification({ text: 'b' }, ({ text }) => {
        heard.push(`b ${text}`);
      });
      deliver(echo, { text: 'news' });

      expect(calls.request.length).toBe(2);
      expect(heard).toEqual(['b news']);
      // the router cancels, by default, whatever its call may have left at the other end
      expect(calls.unregisterOptions).toEqual([undefined]);
    });

    test('an answer to its subscription that does not decode lets go of it, the router cancelling its call', async () => {
      const { holds, calls, control, router } = createFakeRouter('client');
      const manager = createServiceManager(router);
      const notification = manager.getNotification(echo, { serializer });

      control.answer = () => {
        return Promise.resolve(answerOf(encoder.encode('{not json')));
      };

      await expect(
        notification({ text: 'a' }, () => {
          return undefined;
        })
      ).rejects.toMatchObject({ code: ProtocolCode.PAYLOAD_UNDECODABLE });
      expect(holds(echo)).toBe(false);
      expect(calls.unregisterOptions).toEqual([undefined]);
    });

    test('the last callback taken away unregisters the notification; taking one away twice does nothing', async () => {
      const { holds, calls, deliver, router } = createFakeRouter('client');
      const manager = createServiceManager(router);
      const heard: string[] = [];
      const notification = manager.getNotification(echo, { serializer });

      const first = await notification({ text: 's' }, ({ text }) => {
        heard.push(`first ${text}`);
      });
      const second = await notification({ text: 's' }, ({ text }) => {
        heard.push(`second ${text}`);
      });

      await first.unregister();
      await first.unregister();
      deliver(echo, { text: 'one' });

      expect(calls.unregisterNotification).toEqual([]);

      await second.unregister();

      expect(calls.unregisterNotification).toEqual(['echo']);
      // with no unsubscription to tell the other end, the router cancels its call
      expect(calls.unregisterOptions).toEqual([{ cancel: true }]);
      expect(holds(echo)).toBe(false);
      expect(heard).toEqual(['second one']);
    });

    test('the last callback out unsubscribes with the call id and the answer that subscribed, before the router lets go of it', async () => {
      const { holds, calls, control, router } = createFakeRouter('client');
      const manager = createServiceManager(router);
      const told: string[] = [];

      control.answer = () => {
        return Promise.resolve(answerOf(encode({ text: 'subscription 7' })));
      };

      const notification = manager.getNotification(echo, {
        serializer,
        unsubscribe: (callId, response) => {
          told.push(`${String(callId)}: ${response.text}, held ${String(holds(echo))}`);

          return Promise.resolve();
        },
      });
      const first = await notification({ text: 's' }, () => {
        return undefined;
      });
      // asked for again: its own is not called, whichever callback leaves last
      const again = manager.getNotification(echo, {
        serializer,
        unsubscribe: () => {
          told.push('the second ask');

          return Promise.resolve();
        },
      });
      const second = await again({ text: 's' }, () => {
        return undefined;
      });

      await first.unregister();

      expect(told).toEqual([]);

      await second.unregister();

      expect(told).toEqual(['7: subscription 7, held true']);
      expect(calls.unregisterNotification).toEqual(['echo']);
      // taken away at the other end, acknowledged: nothing is left there to cancel
      expect(calls.unregisterOptions).toEqual([{ cancel: false }]);
    });

    test('an unsubscription that fails rejects the last unregister, once the router let go all the same', async () => {
      const { holds, calls, router } = createFakeRouter('client');
      const manager = createServiceManager(router);
      const failure = new Error('refused');
      const notification = manager.getNotification(echo, {
        serializer,
        unsubscribe: () => {
          return Promise.reject(failure);
        },
      });
      const registration = await notification({ text: 's' }, () => {
        return undefined;
      });

      await expect(registration.unregister()).rejects.toBe(failure);
      expect(holds(echo)).toBe(false);
      // the other end may hold it still: the router cancels its call
      expect(calls.unregisterOptions).toEqual([{ cancel: true }]);

      // what comes next is not held back by it
      await notification({ text: 's' }, () => {
        return undefined;
      });

      expect(calls.request.length).toBe(2);
    });

    test('dropped with its connection, it tells "dropped", hears nothing more, has nothing to take away, and asks anew', async () => {
      const { calls, deliver, drop, router } = createFakeRouter('client');
      const manager = createServiceManager(router);
      const heard: string[] = [];
      const dropped: unknown[] = [];
      const unsubscribed: unknown[] = [];

      manager.on('dropped', (procedure, failure) => {
        dropped.push([procedure, failure]);
      });

      const notification = manager.getNotification(echo, {
        serializer,
        unsubscribe: (_callId, response) => {
          unsubscribed.push(response);

          return Promise.resolve();
        },
      });
      const registration = await notification({ text: 's' }, ({ text }) => {
        heard.push(`first ${text}`);
      });

      drop();
      await registration.unregister();

      expect(dropped).toEqual([[echo, undefined]]);
      expect(unsubscribed).toEqual([]);
      expect(calls.unregisterNotification).toEqual([]);

      await notification({ text: 's' }, ({ text }) => {
        heard.push(`second ${text}`);
      });
      deliver(echo, { text: 'news' });

      expect(heard).toEqual(['second news']);
      expect(calls.request.length).toBe(2);

      // ended by the server: "dropped" says with what
      const failure = { ...SERVER_FAILURES.capacityExceeded, detail: 'queued', relays: 0 };

      drop(failure);

      expect(dropped).toEqual([
        [echo, undefined],
        [echo, failure],
      ]);
    });

    // spec 9.0
    test('a dropped listener that throws is reported through the router, the listeners after it told', async () => {
      const { calls, drop, router } = createFakeRouter('client');
      const manager = createServiceManager(router);
      const failure = new Error('listener bug');
      const heard: string[] = [];

      manager.on('dropped', () => {
        throw failure;
      });
      manager.on('dropped', ({ procedureName }) => {
        heard.push(procedureName);
      });
      await manager.getNotification(echo, { serializer })({ text: 's' }, () => {
        return undefined;
      });
      drop();

      expect(heard).toEqual(['echo']);
      expect(calls.report).toEqual([{ connectionHandle: undefined, error: failure }]);
    });

    test('makes a notification with the window its dependencies give, paced by it', () => {
      const { router } = createFakeRouter('client');
      const manager = createServiceManager(router);

      expect(manager.getNotification(echo, { serializer, window: 2 }).window).toBe(2);
      expect(
        manager.getNotification({ ...echo, procedureId: 9 }, { serializer }).window
      ).toBeUndefined();
    });

    test('a registration under way when its notification is dropped fails with a DisconnectError', async () => {
      const { control, deliver, drop, router } = createFakeRouter('client');
      const manager = createServiceManager(router);
      const heard: string[] = [];
      const answered = Promise.withResolvers<IRouterResult>();
      const requested = Promise.withResolvers<undefined>();

      control.answer = () => {
        requested.resolve(undefined);

        return answered.promise;
      };

      const registering = manager.getNotification(echo, { serializer })(
        { text: 's' },
        ({ text }) => {
          heard.push(text);
        }
      );

      // held by the router, its request in flight
      await requested.promise;
      drop();
      answered.resolve(answerOf(encode({ text: 'ok' })));

      await expect(registering).rejects.toBeInstanceOf(DisconnectError);

      deliver(echo, { text: 'news' });

      expect(heard).toEqual([]);
    });

    test('"await using" takes the callback away', async () => {
      const { calls, router } = createFakeRouter('client');
      const manager = createServiceManager(router);
      const notification = manager.getNotification(echo, { serializer });

      {
        await using registration = await notification({ text: 's' }, () => {
          return undefined;
        });

        expect(registration).toBeDefined();
      }

      expect(calls.unregisterNotification).toEqual(['echo']);
    });

    test('a registration while the last one is leaving waits for it, then registers anew', async () => {
      const { calls, control, deliver, router } = createFakeRouter('client');
      const manager = createServiceManager(router);
      const heard: string[] = [];
      const notification = manager.getNotification(echo, { serializer });
      const gate = Promise.withResolvers<undefined>();

      const leaving = await notification({ text: 's' }, () => {
        return undefined;
      });

      control.unregisterGate = gate.promise;

      const left = leaving.unregister();
      const joining = notification({ text: 'joining' }, ({ text }) => {
        heard.push(text);
      });

      gate.resolve(undefined);
      await left;

      const after = notification({ text: 'joining' }, () => {
        return undefined;
      });

      await Promise.all([joining, after]);
      deliver(echo, { text: 'news' });

      expect(calls.registerNotification).toEqual(['echo', 'echo']);
      // the first to register asks for both, the same request, though the other came as soon as the last had left
      expect(
        calls.request.map(({ payload }) => {
          return payload.text;
        })
      ).toEqual(['s', 'joining']);
      expect(heard).toEqual(['news']);
    });

    test('a callback registered while the last one is leaving hears nothing of the subscription left', async () => {
      const { control, deliver, router } = createFakeRouter('client');
      const notification = createServiceManager(router).getNotification(echo, { serializer });
      const gate = Promise.withResolvers<undefined>();
      const heard: string[] = [];
      const last = await notification({ text: 's' }, () => {
        return undefined;
      });

      control.unregisterGate = gate.promise;

      const left = last.unregister();
      const joining = notification({ text: 'joining' }, ({ text }) => {
        heard.push(text);
      });

      deliver(echo, { text: 'of the one left' });
      gate.resolve(undefined);
      await left;
      await joining;
      deliver(echo, { text: 'news' });

      expect(heard).toEqual(['news']);
    });

    test('a registration its unsubscribe makes waits for the last one to leave, then registers anew', async () => {
      const { calls, deliver, router } = createFakeRouter('client');
      const heard: string[] = [];
      const made: Promise<unknown>[] = [];
      const notification = createServiceManager(router).getNotification(echo, {
        serializer,
        unsubscribe: () => {
          // before it gives its promise
          made.push(
            notification({ text: 'again' }, ({ text }) => {
              heard.push(text);
            })
          );

          return Promise.resolve();
        },
      });
      const last = await notification({ text: 's' }, () => {
        return undefined;
      });

      await last.unregister();
      await Promise.all(made);
      deliver(echo, { text: 'news' });

      expect(made).toHaveLength(1);
      expect(calls.registerNotification).toEqual(['echo', 'echo']);
      expect(heard).toEqual(['news']);
    });

    test('a registration dropped while the last one is leaving asks for nothing, and the next asks for itself', async () => {
      const { calls, control, deliver, drop, router } = createFakeRouter('client');
      const notification = createServiceManager(router).getNotification(echo, { serializer });
      const gate = Promise.withResolvers<undefined>();
      const heard: string[] = [];
      const unheard = () => {
        return undefined;
      };
      const last = await notification({ text: 's' }, unheard);

      control.unregisterGate = gate.promise;

      const left = last.unregister();
      const waiting = notification({ text: 'waiting' }, unheard);

      drop();
      gate.resolve(undefined);
      await left;

      // as soon as the last one left
      const next = notification({ text: 'next' }, ({ text }) => {
        heard.push(text);
      });

      await expect(waiting).rejects.toBeInstanceOf(DisconnectError);
      await next;
      deliver(echo, { text: 'news' });

      expect(
        calls.request.map(({ payload }) => {
          return payload.text;
        })
      ).toEqual(['s', 'next']);
      expect(heard).toEqual(['news']);
    });

    test('a registration made as its connection closes is kept, though the request under way fails after', async () => {
      const { control, deliver, drop, router } = createFakeRouter('client');
      const manager = createServiceManager(router);
      const notification = manager.getNotification(echo, { serializer });
      const answered = Promise.withResolvers<IRouterResult>();
      const requested = Promise.withResolvers<undefined>();
      const answer = control.answer;
      const closed = new DisconnectError('the connection closed before the answer');
      const heard: string[] = [];
      const made: Promise<unknown>[] = [];

      control.answer = () => {
        control.answer = answer;
        requested.resolve(undefined);

        return answered.promise;
      };
      manager.on('dropped', () => {
        made.push(
          notification({ text: 'again' }, ({ text }) => {
            heard.push(text);
          })
        );
      });

      const before = notification({ text: 's' }, () => {
        return undefined;
      });

      await requested.promise;
      drop();
      answered.reject(closed);

      await expect(before).rejects.toBe(closed);
      await Promise.all(made);
      deliver(echo, { text: 'news' });

      expect(heard).toEqual(['news']);
    });

    test('a registration made as its notification is dropped asks anew, whatever was under way', async () => {
      const { calls, control, deliver, drop, router } = createFakeRouter('client');
      const manager = createServiceManager(router);
      const notification = manager.getNotification(echo, { serializer });
      const answered = Promise.withResolvers<IRouterResult>();
      const requested = Promise.withResolvers<undefined>();
      const answer = control.answer;
      const heard: string[] = [];
      const made: Promise<unknown>[] = [];
      const unheard = () => {
        return undefined;
      };

      control.answer = () => {
        control.answer = answer;
        requested.resolve(undefined);

        return answered.promise;
      };
      manager.on('dropped', () => {
        made.push(
          notification({ text: 'again' }, ({ text }) => {
            heard.push(text);
          })
        );
      });

      const outcomes = Promise.allSettled([
        notification({ text: 's' }, unheard),
        notification({ text: 's' }, unheard),
      ]);

      await requested.promise;
      drop();
      answered.resolve(answerOf(encode({ text: 'ok' })));

      // those of before the drop fail with it, and the one after it asks for itself
      expect(
        (await outcomes).map((outcome) => {
          return outcome.status === 'rejected' && outcome.reason instanceof DisconnectError;
        })
      ).toEqual([true, true]);
      await Promise.all(made);
      deliver(echo, { text: 'news' });

      expect(
        calls.request.map(({ payload }) => {
          return payload.text;
        })
      ).toEqual(['s', 'again']);
      expect(heard).toEqual(['news']);
    });

    test('a drop told once its notification is registered again has the router let go, and the next register it', async () => {
      const { control, deliver, router } = createFakeRouter('client');
      const manager = createServiceManager(router);
      const notification = manager.getNotification(echo, { serializer });
      const answered = Promise.withResolvers<IRouterResult>();
      const requested = Promise.withResolvers<undefined>();
      const answer = control.answer;
      const heard: string[] = [];
      const made: Promise<unknown>[] = [];
      const unheard = () => {
        return undefined;
      };

      await notification({ text: 's' }, unheard);
      control.answer = () => {
        control.answer = answer;
        requested.resolve(undefined);

        return answered.promise;
      };
      manager.on('dropped', () => {
        made.push(
          notification({ text: 'again' }, ({ text }) => {
            heard.push(text);
          })
        );
      });

      // let go of, registered again, and only then told
      await router.unregisterNotification(notification);

      const between = notification({ text: 'between' }, unheard);

      await requested.promise;
      notification.drop?.();
      answered.resolve(answerOf(encode({ text: 'ok' })));

      await expect(between).rejects.toBeInstanceOf(DisconnectError);
      await Promise.all(made);
      deliver(echo, { text: 'news' });

      expect(heard).toEqual(['news']);
    });

    test('a registration dropped as it asks fails as disconnected, unless its server refused it', async () => {
      const { control, drop, router } = createFakeRouter('client');
      const notification = createServiceManager(router).getNotification(echo, { serializer });
      const refused = new FailureError({ code: 1, scope: FailureScope.APPLICATION });
      const registering = () => {
        return notification({ text: 's' }, () => {
          return undefined;
        });
      };
      const answeringWith = (reason: Error) => {
        control.answer = () => {
          drop();

          return Promise.reject(reason);
        };
      };

      // a router's own refusal, for a notification it holds no more
      answeringWith(new ProgrammerError('not the notification this router holds'));
      await expect(registering()).rejects.toBeInstanceOf(DisconnectError);

      answeringWith(refused);
      await expect(registering()).rejects.toBe(refused);

      // a programmer's error with nothing dropped
      control.answer = () => {
        return Promise.reject(new ProgrammerError('a call never made'));
      };
      await expect(registering()).rejects.toThrow('a call never made');
    });

    test('a second drop has the next wait for the registration it found under way, though an older one settles meanwhile', async () => {
      const { calls, control, deliver, drop, router } = createFakeRouter('client');
      const notification = createServiceManager(router).getNotification(echo, { serializer });
      const left = Promise.withResolvers<undefined>();
      const older = Promise.withResolvers<undefined>();
      const newer = Promise.withResolvers<undefined>();
      const held = [Promise.withResolvers<undefined>(), Promise.withResolvers<undefined>()];
      const gates = [older, newer];
      const heard: string[] = [];
      const unheard = () => {
        return undefined;
      };
      const last = await notification({ text: 's' }, unheard);
      const registerNotification = router.registerNotification;

      // each of the next two registrations is held by the router, then waits there
      router.registerNotification = (given) => {
        control.subscribeGate = gates.shift()?.promise ?? Promise.resolve(undefined);

        const registering = registerNotification(given);

        held.shift()?.resolve(undefined);

        return registering;
      };
      control.unregisterGate = left.promise;

      const [olderHeld, newerHeld] = held;
      const leaving = last.unregister();
      const before = notification({ text: 'before' }, unheard);

      drop();

      const between = notification({ text: 'between' }, unheard);

      left.resolve(undefined);
      await leaving;
      await olderHeld?.promise;
      drop();
      older.resolve(undefined);
      await expect(before).rejects.toBeInstanceOf(DisconnectError);
      await newerHeld?.promise;

      // the router holds the one between, about to let go of it
      const after = notification({ text: 'after' }, ({ text }) => {
        heard.push(text);
      });

      newer.resolve(undefined);
      await expect(between).rejects.toBeInstanceOf(DisconnectError);
      await after;
      deliver(echo, { text: 'news' });

      expect(
        calls.request.map(({ payload }) => {
          return payload.text;
        })
      ).toEqual(['s', 'after']);
      expect(heard).toEqual(['news']);
    });

    test('taking the same registration away twice leaves another of the same callback alone', async () => {
      const { calls, deliver, router } = createFakeRouter('client');
      const manager = createServiceManager(router);
      const heard: string[] = [];
      const notification = manager.getNotification(echo, { serializer });
      const callback = ({ text }: IText) => {
        heard.push(text);
      };

      const first = await notification({ text: 's' }, callback);
      const second = await notification({ text: 's' }, callback);

      await first.unregister();
      await first.unregister();
      deliver(echo, { text: 'one' });

      expect(calls.unregisterNotification).toEqual([]);
      expect(heard).toEqual(['one']);

      await second.unregister();
      await second.unregister();

      expect(calls.unregisterNotification).toEqual(['echo']);
    });

    test('a registration arriving while the router subscribes waits for the subscription', async () => {
      const { holds, calls, control, router } = createFakeRouter('client');
      const manager = createServiceManager(router);
      const notification = manager.getNotification(echo, { serializer });
      const gate = Promise.withResolvers<undefined>();
      const held = Promise.withResolvers<undefined>();
      const settled: string[] = [];
      const registerNotification = router.registerNotification;

      control.subscribeGate = gate.promise;
      router.registerNotification = (registering) => {
        const subscribing = registerNotification(registering);

        held.resolve(undefined);

        return subscribing;
      };

      const first = notification({ text: 'a' }, () => {
        return undefined;
      }).then(() => {
        settled.push('first');
      });

      // the router holds it now, and is still subscribing
      await held.promise;
      expect(holds(echo)).toBe(true);

      const second = notification({ text: 'a' }, () => {
        return undefined;
      }).then(() => {
        settled.push('second');
      });

      // whatever can run has run: neither settles while the router subscribes
      await new Promise(setImmediate);
      expect(settled).toEqual([]);

      gate.resolve(undefined);
      await Promise.all([first, second]);

      expect(settled).toEqual(['first', 'second']);
      expect(calls.request.length).toBe(1);
    });

    test('a subscription that fails is undone, so the next registration starts over', async () => {
      const { holds, calls, control, deliver, router } = createFakeRouter('client');
      const manager = createServiceManager(router);
      const heard: string[] = [];
      const notification = manager.getNotification(echo, { serializer });

      control.subscribeError = new Error('refused by the broker');

      await expect(
        notification({ text: 'a' }, ({ text }) => {
          heard.push(`a ${text}`);
        })
      ).rejects.toThrow('refused by the broker');
      expect(holds(echo)).toBe(false);
      expect(calls.unregisterNotification).toEqual(['echo']);
      // the router cancels, by default, whatever its call may have left at the other end
      expect(calls.unregisterOptions).toEqual([undefined]);

      control.subscribeError = undefined;

      await notification({ text: 'b' }, ({ text }) => {
        heard.push(`b ${text}`);
      });
      deliver(echo, { text: 'news' });

      // the first never asked: the router could not hold it
      expect(calls.request.length).toBe(1);
      expect(heard).toEqual(['b news']);
    });

    test('a second manager on the same router cannot take its procedure over, nor away', async () => {
      const { calls, deliver, router } = createFakeRouter('client');
      const first = createServiceManager(router);
      const second = createServiceManager(router);
      const heard: string[] = [];

      const registration = await first.getNotification(echo, { serializer })(
        { text: 's' },
        ({ text }) => {
          heard.push(text);
        }
      );

      await expect(
        second.getNotification(echo, { serializer })({ text: 's' }, () => {
          return undefined;
        })
      ).rejects.toBeInstanceOf(ProgrammerError);

      deliver(echo, { text: 'news' });

      expect(heard).toEqual(['news']);
      expect(calls.unregisterNotification).toEqual([]);

      await registration.unregister();
    });

    test('the same procedure gives the same notification, so every callback is heard', async () => {
      const { deliver, router } = createFakeRouter('client');
      const manager = createServiceManager(router);
      const heard: string[] = [];
      const first = manager.getNotification(echo, { serializer });
      const second = manager.getNotification(echo, { serializer });

      expect(second).toBe(first);

      await first({ text: 's' }, ({ text }) => {
        heard.push(`first ${text}`);
      });
      await second({ text: 's' }, ({ text }) => {
        heard.push(`second ${text}`);
      });
      deliver(echo, { text: 'news' });

      expect(heard).toEqual(['first news', 'second news']);
    });

    test('the same procedure under another kind, name, revision, deprecation or limit is a programmer error', () => {
      const manager = createServiceManager(createFakeRouter('client').router);

      manager.getNotification(echo, { serializer });

      for (const asked of [
        { ...echo, procedureKind: 'notifies' as const },
        { ...echo, procedureName: 'echo2' },
        { ...echo, serviceRevision: 4 },
        { ...echo, deprecation: {} },
        { ...echo, deprecation: { message: 'soon' } },
        { ...echo, maximumPayloadBytes: 8 },
      ]) {
        expect(() => {
          return manager.getNotification(asked, { serializer });
        }).toThrow(ProgrammerError);
      }

      // the same deprecation, asked again, is the same ask
      const deprecated = { ...echo, deprecation: { message: 'use news2' }, procedureId: 70 };

      expect(manager.getNotification(deprecated, { serializer })).toBe(
        manager.getNotification(
          { ...deprecated, deprecation: { message: 'use news2' } },
          { serializer }
        )
      );

      // a serializer of its own, for the same ask, gets the same notification
      expect(manager.getNotification(echo, { serializer: { ...serializer } })).toBe(
        manager.getNotification(echo, { serializer })
      );
    });

    test('refuses a notification asked for again at another window, none against one among them, and gives the same at the same', () => {
      for (const [pacedId, unpacedId] of [
        [71, 1],
        [1, 9],
      ] as const) {
        const manager = createServiceManager(createFakeRouter('client').router);
        const paced = { ...echo, procedureId: pacedId };
        const unpacedProcedure = { ...echo, procedureId: unpacedId };
        const notification = manager.getNotification(paced, { serializer, window: 4 });

        expect(manager.getNotification(paced, { serializer, window: 4 })).toBe(notification);
        expect(() => {
          return manager.getNotification(paced, { serializer, window: 1 });
        }).toThrow(
          new ProgrammerError(
            `2/${String(pacedId)} is already a notification with window 4, not window 1`
          )
        );
        expect(() => {
          return manager.getNotification(paced, { serializer });
        }).toThrow(ProgrammerError);

        const unpaced = manager.getNotification(unpacedProcedure, { serializer });

        expect(manager.getNotification(unpacedProcedure, { serializer })).toBe(unpaced);
        expect(() => {
          return manager.getNotification(unpacedProcedure, { serializer, window: 1 });
        }).toThrow(ProgrammerError);
        expect(() => {
          return manager.getNotification(unpacedProcedure, { serializer, window: 1 });
        }).toThrow(
          new ProgrammerError(
            `2/${String(unpacedId)} is already a notification with no window, not window 1`
          )
        );
      }
    });

    test("refuses a notification asked for again with another payload, its request's, its result's or its own, and gives the same at the same", () => {
      const manager = createServiceManager(createFakeRouter('client').router);
      const { json, text } = PAYLOAD_CODECS;
      const serializerOf = (codecs: {
        notification?: IPayloadCodec<unknown, never>;
        request?: IPayloadCodec<unknown, never>;
        result?: IPayloadCodec<unknown, never>;
      }) => {
        const { notification = json, request = json, result = json } = codecs;

        return {
          decode: result.decode,
          decodeNotification: notification.decode,
          encode: request.encode as (value: unknown) => Uint8Array,
        };
      };
      const known = manager.getNotification(echo, { serializer: serializerOf({}) });

      for (const other of [{ notification: text }, { request: text }, { result: text }]) {
        expect(() => {
          manager.getNotification(echo, { serializer: serializerOf(other) });
        }, Object.keys(other)[0]).toThrow(
          new ProgrammerError('2/1 is already a notification of other payloads')
        );
      }

      // at another window too, the window is told first
      expect(() => {
        manager.getNotification(echo, { serializer: serializerOf({ request: text }), window: 4 });
      }).toThrow(new ProgrammerError('2/1 is already a notification with no window, not window 4'));
      expect(manager.getNotification(echo, { serializer: serializerOf({}) })).toBe(known);
    });

    test("compares a message's payload by its name, and an application's own codec by nothing", () => {
      const manager = createServiceManager(createFakeRouter('client').router);
      const askWith = (procedureId: number, codec: IPayloadCodec<unknown, never>) => {
        return manager.getNotification(
          { ...echo, procedureId },
          {
            serializer: {
              decode: codec.decode,
              decodeNotification: codec.decode,
              encode: codec.encode as (value: unknown) => Uint8Array,
            },
          }
        );
      };
      const own = (): IPayloadCodec<unknown> => {
        return {
          decode: (bytes) => {
            return bytes.length;
          },
          encode: () => {
            return new Uint8Array();
          },
        };
      };

      // one message's module loaded twice, or generated in two packages: two schemas, one message
      const again = createFileRegistry(
        fromBinary(
          FileDescriptorProtoSchema,
          toBinary(FileDescriptorProtoSchema, file_google_protobuf_timestamp.proto)
        ),
        () => {
          return undefined;
        }
      ).getMessage('google.protobuf.Timestamp') as DescMessage;

      expect(again).not.toBe(TimestampSchema);

      const [first, second] = [protoCodecOf(TimestampSchema), protoCodecOf(again)];

      expect(askWith(1, first)).not.toBe(askWith(1, second));
      expect(askWith(1, first)).toBe(askWith(1, first));
      // * a codec made at each ask, of one schema
      expect(askWith(1, protoCodecOf(TimestampSchema))).toBe(askWith(1, first));
      expect(askWith(1, second)).toBe(askWith(1, second));
      expect(() => {
        askWith(1, protoCodecOf(DurationSchema));
      }).toThrow(new ProgrammerError('2/1 is already a notification of other payloads'));
      expect(() => {
        askWith(1, PAYLOAD_CODECS.raw);
      }).toThrow(new ProgrammerError('2/1 is already a notification of other payloads'));

      // * an application's own codec names no payload, so none is refused: each has its copy
      const mine = own();

      expect(askWith(9, mine)).toBe(askWith(9, mine));
      expect(askWith(9, mine)).not.toBe(askWith(9, own()));
      expect(askWith(9, mine)).not.toBe(askWith(9, PAYLOAD_CODECS.json));

      // * the first that names it does so for the asks after it, whichever came before
      askWith(10, own());
      askWith(10, protoCodecOf(TimestampSchema));
      askWith(10, own());
      expect(() => {
        askWith(10, protoCodecOf(DurationSchema));
      }).toThrow(new ProgrammerError('2/10 is already a notification of other payloads'));
    });

    test("refuses a procedure off section 16 before its own reason, a notification's asked for otherwise", () => {
      const { router } = createFakeRouter('client');
      const manager = createServiceManager(router);

      manager.getNotification(echo, { serializer });

      expect(() => {
        manager.getNotification({ ...echo, procedureName: 'Echo' }, { serializer });
      }).toThrow(/ is off its form: /);
      expect(() => {
        manager.getNotification({ ...echo, serviceRevision: 0 }, { serializer });
      }).toThrow(/ is out of its range: /);
    });

    test('a trigger the router never registered is a programmer error', () => {
      const manager = createServiceManager(createFakeRouter('client').router);
      const notification = manager.getNotification(echo, { serializer });

      expect(() => {
        void notification.trigger(encode({ text: 'stray' }));
      }).toThrow(ProgrammerError);
    });

    // debugging 4.1.10, 4.2.5 and 4.2.6
    test('tells a notification sent or heard with no call id', async () => {
      const { deliver, router } = createFakeRouter('client');
      const manager = createServiceManager(router);
      const notifying = createServiceManager(createFakeRouter('server').router);
      const notification = manager.getNotification(echo, { serializer });
      const resolver = notifying.getNotificationResolver(echo, { serializer: serverSerializer })(
        () => {
          return Promise.resolve();
        }
      );

      await notification({ text: 's' }, () => {
        return undefined;
      });

      const seen = recordDebug(manager);
      const sent = recordDebug(notifying);

      deliver(echo, { text: 'news' });
      await resolver.notify({ text: 'more news' });

      // * a notification names no call: no id, and no connection
      expect(
        [...seen, ...sent].map(({ info }) => {
          return [
            info.direction,
            info.type,
            info.rx ?? info.tx,
            info.callId,
            info.connectionHandle,
          ];
        })
      ).toEqual([
        ['rx', 'notification', { text: 'news' }, undefined, undefined],
        ['tx', 'notification', { text: 'more news' }, undefined, undefined],
      ]);
    });

    // spec 17.2.3
    test('a notification that does not decode fails here, for the router to report', async () => {
      const { router } = createFakeRouter('client');
      const manager = createServiceManager(router);
      const heard: unknown[] = [];
      const notification = manager.getNotification(echo, { serializer });

      await notification({ text: 's' }, (payload) => {
        heard.push(payload);
      });

      const seen = recordDebug(manager);
      let failure: unknown;

      try {
        void notification.trigger(encoder.encode('{not json'));
      } catch (reason) {
        failure = reason;
      }

      expect(failure).toBeInstanceOf(FailureError);
      expect(failure).toMatchObject({
        cause: expect.any(SyntaxError),
        code: ProtocolCode.PAYLOAD_UNDECODABLE,
        header: undefined,
        origin: 'local',
        procedureAddress: { procedureId: 1, serviceId: 2 },
        side: 'client',
      });
      expect(heard).toEqual([]);
      expect(
        seen.map(({ error, info }) => {
          return [info.direction, info.type, error];
        })
      ).toEqual([['rx', 'notification', failure]]);
    });
  });

  test.describe('getRequestResolver', () => {
    test('answers PAYLOAD_INVALID to a request its rules refuse, before its callback', async () => {
      const { calls, router } = createFakeRouter();
      const manager = createServiceManager({
        ...router,
        limits: { ...router.limits, maximumDetailBytes: 512 },
      });
      const { given, validate } = textRulesOf();
      const seen: IText[] = [];

      const resolver = manager.getRequestResolver(echo, {
        failFast: true,
        serializer: serverSerializer,
        validate,
      })((request, response) => {
        seen.push(request.payload);

        return response(request.payload);
      });

      await resolver(propsOf(encode({ text: '' })));
      await resolver(propsOf(encode({ text: 'hi' })));

      expect(seen).toEqual([{ text: 'hi' }]);
      expect(calls.respond).toEqual([
        {
          request: { connectionHandle, header },
          // * stopped at its first, as its failFast asks: its detail says so, never a count
          response: {
            failure: {
              ...SERVER_FAILURES.payloadInvalid,
              detail: NOT_EMPTY_DETAIL.replace('{"more":0}', '{"stopped":true}'),
            },
          },
        },
        { request: { connectionHandle, header }, response: { payload: encode({ text: 'hi' }) } },
      ]);
      // * judged under the detail's bound of its router, with its dependencies' failFast
      expect(given).toEqual([
        { failFast: true, maximumBytes: 512 },
        { failFast: true, maximumBytes: 512 },
      ]);
    });

    test('traces a request its rules refuse: its rx, then its failure', async () => {
      const { router } = createFakeRouter('server', createTestClock(1_000));
      const manager = createServiceManager(router);
      const seen = recordDebug(manager);
      const { validate } = textRulesOf();

      const resolver = manager.getRequestResolver(echo, {
        serializer: serverSerializer,
        validate,
      })((request, response) => {
        return response(request.payload);
      });

      await resolver(propsOf(encode({ text: '' })));

      const received = {
        callId: 7,
        connectionHandle,
        direction: 'rx',
        procedureId: 1,
        procedureName: 'echo',
        rx: { text: '' },
        serviceId: 2,
        serviceRevision: 3,
        startedAt: 1_000,
        type: 'request',
      };

      expect(seen).toEqual([
        { error: null, info: received },
        {
          error: null,
          info: {
            ...received,
            direction: 'tx',
            duration: 0,
            tx: { ...SERVER_FAILURES.payloadInvalid, detail: NOT_EMPTY_DETAIL },
          },
        },
      ]);
    });

    test('answers PROCEDURE_FAILED to rules that throw, and hands why on for its router to report', async () => {
      const { calls, router } = createFakeRouter();
      const manager = createServiceManager(router);
      const seen = recordDebug(manager);
      const broken = new RangeError('a rule that fails to judge');

      const resolver = manager.getRequestResolver(echo, {
        serializer: serverSerializer,
        validate: () => {
          throw broken;
        },
      })((request, response) => {
        return response(request.payload);
      });

      await expect(resolver(propsOf(encode({ text: 'hi' })))).rejects.toBe(broken);
      expect(calls.respond).toEqual([
        {
          request: { connectionHandle, header },
          response: { failure: SERVER_FAILURES.procedureFailed },
        },
      ]);
      expect(
        seen.map(({ error, info }) => {
          return [info.direction, error];
        })
      ).toEqual([
        ['rx', null],
        ['tx', broken],
      ]);
    });
  });

  test("a router's own handle type reaches the callback, for the session manager to take", async () => {
    const { calls, router } = createFakeRouter();
    const manager = createServiceManager(router as IRouterLike<TransportServerConnectionHandle>);
    using sessions = createSessionManager();

    sessions.getOrElseSet(connectionHandle);

    const resolver = manager.getRequestResolver(echo, {
      beforeRequest: (request) => {
        return sessions.has(request.connectionHandle);
      },
      serializer: serverSerializer,
    })((request, response) => {
      return response(request.payload);
    });

    await resolver(propsOf(encode({ text: 'hi' })));

    expect(calls.respond[0]?.response).toEqual({ payload: encode({ text: 'hi' }) });
  });

  // spec 16.11
  test("types a client's services and a server's by their side, each without the other's makers", () => {
    const client: IServiceManagerClient = createServiceManager(createFakeRouter('client').router);
    const server: IServiceManagerServer = createServiceManager(createFakeRouter('server').router);

    // @ts-expect-error a client's services make no command
    const _clientGetCommand: unknown = client.getCommand;
    // @ts-expect-error nor answer a request
    const _clientGetRequestResolver: unknown = client.getRequestResolver;
    // @ts-expect-error nor a notification
    const _clientGetNotificationResolver: unknown = client.getNotificationResolver;
    // @ts-expect-error a server's services make no request
    const _serverGetRequest: unknown = server.getRequest;
    // @ts-expect-error nor a notification
    const _serverGetNotification: unknown = server.getNotification;
    // @ts-expect-error nor answer a command
    const _serverGetCommandResolver: unknown = server.getCommandResolver;
    // @ts-expect-error nor hear a notification of its own dropped
    void server.on('dropped', () => {});

    // * each facade's services hold their side's makers exactly: one more, or one less, does not
    // compile
    const clientMakers = {
      getCommandResolver: true,
      getNotification: true,
      getRequest: true,
    } as const satisfies Record<MakersOf<IClient['services']>, true>;
    const serverMakers = {
      getCommand: true,
      getNotificationResolver: true,
      getRequestResolver: true,
    } as const satisfies Record<MakersOf<IServer['services']>, true>;

    // what each type carries, the one manager carries at run time
    for (const [typed, makers] of [
      [client, clientMakers],
      [server, serverMakers],
    ] as const) {
      for (const maker of Object.keys(makers)) {
        expect(typeof Reflect.get(typed, maker), maker).toBe('function');
      }
    }

    // past the types, the one manager is still refused as it is made
    expect(() => {
      return (client as IServiceManager).getCommand(echo, { serializer });
    }).toThrow(new ProgrammerError("a client's router makes requests: getRequest"));
    expect(() => {
      return (server as IServiceManager).getRequest(echo, { serializer });
    }).toThrow(new ProgrammerError("a server's router makes commands: getCommand"));
  });
});
