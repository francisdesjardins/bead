import {
  DurationSchema,
  FieldDescriptorProto_Label,
  FieldDescriptorProto_Type,
  FieldDescriptorProtoSchema,
  FileDescriptorProtoSchema,
  type Timestamp,
  TimestampSchema,
  UninterpretedOption_NamePartSchema,
  file_google_protobuf_timestamp,
  type Struct,
  StructSchema,
  ValueSchema,
} from '@bufbuild/protobuf/wkt';
import {
  create,
  createFileRegistry,
  type DescField,
  type DescMessage,
  fromBinary,
  isFieldSet,
  isMessage,
  toBinary,
} from '@bufbuild/protobuf';
import { ProbeSchema } from '../../envelope/__tests__/codecs_pb';
import { expect, test } from '@playwright/test';
import { judgeRules } from '../../proto/validate';
import { protoCodecOf } from '../../proto/codec';
import { notificationsOf } from '../../router/__tests__/server-fixtures';
import { FailureScope, ProtocolCode } from '../../envelope/constants';
import { DifferentRequestError, FailureError } from '../../failures/errors';
import { createMetricsRegistry } from '../../debug/metrics-registry';
import { type IPayloadCodec, PAYLOAD_CODECS } from '../../envelope/payloads';
import type { IDebugEvent, IProcedure } from '../../router/types';
import { violationsOf } from '../../failures/violations';
import { CancelError, ProgrammerError } from '../../transport/errors';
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
  REFUSED_LISTS,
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

/** The one procedure of a service that notifies `schema`, as code generated of it describes it. */
const notifyingOf = (schema: DescMessage, validate?: typeof notEmpty) => {
  const codec = protoCodecOf(schema) as unknown as IPayloadCodec<Timestamp>;

  return Object.freeze({
    news: requestOf({
      admission: 'none',
      failures: {},
      notification: codec,
      procedure: { procedureId: 2, procedureName: 'news', serviceId: 8, serviceRevision: 1 },
      request: codec,
      result: codec,
      ...(validate === undefined ? {} : { validate }),
    }),
  });
};

/**
 * `Timestamp` once more, of a schema of its own: a message generated in two packages, the second from
 * another version when given a field `zone`, its label the one given.
 */
const timestampAgain = (zone?: FieldDescriptorProto_Label): DescMessage => {
  const file = fromBinary(
    FileDescriptorProtoSchema,
    toBinary(FileDescriptorProtoSchema, file_google_protobuf_timestamp.proto)
  );

  if (zone !== undefined) {
    file.syntax = 'proto2';
    file.messageType[0]?.field.push(
      create(FieldDescriptorProtoSchema, {
        jsonName: 'zone',
        label: zone,
        name: 'zone',
        number: 3,
        type: FieldDescriptorProto_Type.STRING,
      })
    );
  }

  return createFileRegistry(file, () => {
    return undefined;
  }).getMessage('google.protobuf.Timestamp') as DescMessage;
};

/** A message of `schema`, its fields those given. */
const messageOf = (schema: DescMessage, fields: Record<string, unknown>): Timestamp => {
  return create(schema, fields) as unknown as Timestamp;
};

/** A text codec as an application writes one, `form` in front, which refuses another's: `read` hears each reading. */
const formedText = (form: string, read?: () => void): IPayloadCodec<string> => {
  return {
    decode: (bytes) => {
      const written = PAYLOAD_CODECS.text.decode(bytes);

      read?.();

      if (!written.startsWith(form)) {
        throw new SyntaxError(`not ${form}`);
      }

      return written.slice(form.length);
    },
    encode: (value) => {
      return PAYLOAD_CODECS.text.encode(form + value);
    },
  };
};

/** What is reported of a notification not in the form a {@link formedText} reads. */
const unreadIn = (form: string) => {
  return `${String(ProtocolCode.PAYLOAD_UNDECODABLE)} not ${form}`;
};

const FORMED_NEWS = { procedureId: 1, procedureName: 'news', serviceId: 2, serviceRevision: 1 };

/** A server that answers its news as it was asked, and sends them as written, with what asks for them in a form. */
const formedNewsOf = ({ client, server }: Awaited<ReturnType<typeof connectWorker>>) => {
  const { raw, text } = PAYLOAD_CODECS;
  const told: string[] = [];
  const news = server.services.getNotificationResolver(FORMED_NEWS, {
    serializer: { decode: raw.decode, encode: raw.encode, encodeNotification: raw.encode },
  })((request, response) => {
    told.push(text.decode(request.payload));
    response.registerNotification();

    return response(request.payload);
  });

  client.router.on('error', (error) => {
    const { code, detail } = error as FailureError;

    told.push(`${String(code)} ${detail}`);
  });

  return {
    asking: (form: string) => {
      const { decode, encode } = formedText(form);

      return client.services.getNotification(FORMED_NEWS, {
        serializer: { decode, decodeNotification: decode, encode },
      });
    },
    hears: (name: string) => {
      return (value: string) => {
        told.push(`${name} ${value}`);
      };
    },
    notify: (written: string) => {
      return news.notify(text.encode(written));
    },
    // what the server was asked, what was heard and what was reported, in one order
    told,
  };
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
          windows: { gone: 1 },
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

  test('refuses a second service id, and one name at two addresses, before its windows', async () => {
    await using connected = await connectWorker();

    for (const { procedures, refusal } of REFUSED_LISTS) {
      // * a window for no procedure that notifies, which a sound list is refused for
      for (const options of [{}, { windows: { gone: 1 } }]) {
        expect(() => {
          return createServiceClient(procedures, connected.client, options as never);
        }, refusal).toThrow(new ProgrammerError(refusal));
      }
    }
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

  test('two client sides generated from one proto share a subscription, and each hears it', async () => {
    await using connected = await connectWorker();
    const procedures = notifyingOf(TimestampSchema);
    const again = timestampAgain();
    const news = createServiceServer(procedures);
    const heard: string[] = [];
    const asked: bigint[] = [];

    news.on('news', (request, response) => {
      asked.push(request.payload.seconds);
      response.registerNotification();

      return response(request.payload);
    });
    news.offer(connected.server);

    const first = createServiceClient(procedures, connected.client);
    const second = createServiceClient(notifyingOf(again), connected.client);
    const hearing = (name: string, schema: DescMessage) => {
      return (value: Timestamp) => {
        heard.push(`${name} ${value.seconds} ${isMessage(value, schema)}`);
      };
    };

    await first.notifications.news(
      messageOf(TimestampSchema, { seconds: 1n }),
      hearing('first', TimestampSchema)
    );
    await expect(
      second.notifications.news(messageOf(again, { seconds: 2n }), hearing('refused', again))
    ).rejects.toThrow(DifferentRequestError);
    await second.notifications.news(messageOf(again, { seconds: 1n }), hearing('second', again));
    await news.notify.news(create(TimestampSchema, { seconds: 7n }));
    await expect
      .poll(() => {
        return heard;
      })
      .toEqual(['first 7 true', 'second 7 true']);
    expect(asked).toEqual([1n]);
    expect(() => {
      createServiceClient(notifyingOf(DurationSchema), connected.client);
    }).toThrow(new ProgrammerError('8/2 is already a notification of other payloads'));
  });

  test('two client sides of a request with a map join when it is filled in two orders', async () => {
    await using connected = await connectWorker();
    const news = createServiceServer(notifyingOf(StructSchema));
    const asked: string[][] = [];

    news.on('news', (request, response) => {
      asked.push(Object.keys((request.payload as object as Struct).fields));
      response.registerNotification();

      return response(request.payload);
    });
    news.offer(connected.server);

    const structOf = (names: string[]) => {
      return create(StructSchema, {
        fields: Object.fromEntries(
          names.map((name) => {
            return [name, create(ValueSchema, { kind: { case: 'stringValue', value: name } })];
          })
        ),
      }) as object as Timestamp;
    };
    const sides = [1, 2].map(() => {
      return createServiceClient(notifyingOf(StructSchema), connected.client);
    });

    await sides[0]?.notifications.news(structOf(['a', 'b', 'c']), () => {});
    await sides[1]?.notifications.news(structOf(['c', 'b', 'a']), () => {});
    await expect(sides[1]?.notifications.news(structOf(['a']), () => {})).rejects.toThrow(
      DifferentRequestError
    );
    expect(asked).toHaveLength(1);
  });

  test('callbacks of two copies are called in the order they registered', async () => {
    await using connected = await connectWorker();
    const news = createServiceServer(notifyingOf(TimestampSchema));
    const heard: string[] = [];

    news.on('news', (request, response) => {
      response.registerNotification();

      return response(request.payload);
    });
    news.offer(connected.server);

    const first = createServiceClient(notifyingOf(TimestampSchema), connected.client);
    const second = createServiceClient(notifyingOf(timestampAgain()), connected.client);

    for (const [name, copy] of [
      ['b', second],
      ['a', first],
      ['c', second],
      ['d', first],
    ] as const) {
      await copy.notifications.news(create(TimestampSchema), () => {
        heard.push(name);
      });
    }

    await news.notify.news(create(TimestampSchema));
    await expect
      .poll(() => {
        return heard;
      })
      .toEqual(['b', 'a', 'c', 'd']);
  });

  test('the first callback of a copy registered while another reads hears the next notification', async () => {
    await using connected = await connectWorker();
    const news = createServiceServer(notifyingOf(TimestampSchema));
    const heard: string[] = [];
    const joining: Promise<unknown>[] = [];

    news.on('news', (request, response) => {
      response.registerNotification();

      return response(request.payload);
    });
    news.offer(connected.server);

    const first = createServiceClient(notifyingOf(TimestampSchema), connected.client);
    const second = createServiceClient(notifyingOf(timestampAgain()), connected.client);
    const hearing = (name: string) => {
      return (value: Timestamp) => {
        heard.push(`${name} ${value.seconds}`);
      };
    };

    await first.notifications.news(create(TimestampSchema), hearing('a'));
    // told once the notification is read, before the callbacks are called
    connected.client.services.on('debug', (_error, { type }) => {
      if (type === 'notification' && joining.length === 0) {
        joining.push(second.notifications.news(create(TimestampSchema), hearing('b')));
      }
    });
    await news.notify.news(create(TimestampSchema, { seconds: 1n }));
    await expect
      .poll(() => {
        return joining.length;
      })
      .toBe(1);
    await Promise.all(joining);
    await news.notify.news(create(TimestampSchema, { seconds: 2n }));
    await expect
      .poll(() => {
        return heard;
      })
      .toEqual(['a 1', 'a 2', 'b 2']);
  });

  test('a second copy waiting on the first to register fails as the first is cancelled, and asks anew the next time', async () => {
    await using connected = await connectWorker();
    const procedures = notifyingOf(TimestampSchema);
    const again = timestampAgain();
    const news = createServiceServer(procedures);
    const asked: bigint[] = [];
    const cancelled = Promise.withResolvers<void>();

    // the first is not answered before it is cancelled
    news.on('news', async (request, response) => {
      asked.push(request.payload.seconds);

      if (asked.length === 1) {
        await cancelled.promise;
      }

      response.registerNotification();

      return response(request.payload);
    });
    news.offer(connected.server);

    const first = createServiceClient(procedures, connected.client);
    const second = createServiceClient(notifyingOf(again), connected.client);
    const givingUp = new AbortController();
    const ignores = () => {};
    const both = Promise.allSettled([
      first.notifications.news(messageOf(TimestampSchema, { seconds: 1n }), ignores, {
        signal: givingUp.signal,
      }),
      second.notifications.news(messageOf(again, { seconds: 1n }), ignores),
    ]);

    await expect
      .poll(() => {
        return asked;
      })
      .toEqual([1n]);

    givingUp.abort();
    expect(
      (await both).map((settled) => {
        return settled.status === 'rejected' && settled.reason instanceof CancelError;
      })
    ).toEqual([true, true]);
    cancelled.resolve();
    await second.notifications.news(messageOf(again, { seconds: 3n }), ignores);
    expect(asked).toEqual([1n, 3n]);
  });

  test('a second client side of a later version asks and hears by its own codec', async () => {
    await using connected = await connectWorker();
    const later = timestampAgain(FieldDescriptorProto_Label.OPTIONAL);
    const news = createServiceServer(notifyingOf(later));
    const told: unknown[] = [];
    const judging = (name: string) => {
      return () => {
        told.push(`judged by the ${name}'s rules`);

        return judgeRules(() => {
          return false;
        }, undefined);
      };
    };
    const hears = (name: string) => {
      return (value: Timestamp) => {
        told.push([name, value.seconds, 'zone' in value, value.$unknown?.length]);
      };
    };

    news.on('news', (request, response) => {
      told.push(['asked', request.payload.seconds, isFieldSet(request.payload as never, zone)]);
      response.registerNotification();

      return response(request.payload);
    });
    news.offer(connected.server);

    const zone = later.field['zone'] as DescField;
    const options = { validates: true };
    const first = createServiceClient(
      notifyingOf(TimestampSchema, judging('first')),
      connected.client,
      options
    );
    const second = createServiceClient(
      notifyingOf(later, judging('second')),
      connected.client,
      options
    );

    // the later registers first, a field of its version set
    await second.notifications.news(
      messageOf(later, { seconds: 1n, zone: 'utc' }),
      hears('second')
    );
    // the older cannot write that field, so its request is another
    await expect(
      first.notifications.news(create(TimestampSchema, { seconds: 1n }), hears('refused'))
    ).rejects.toThrow(DifferentRequestError);
    await first.notifications.news(create(TimestampSchema), hears('first'), { joinExisting: true });
    await news.notify.news(messageOf(later, { seconds: 7n, zone: 'utc' }));
    await expect
      .poll(() => {
        return told;
      })
      .toEqual([
        "judged by the second's rules",
        ['asked', 1n, true],
        ['second', 7n, true, undefined],
        ['first', 7n, false, 1],
      ]);
  });

  // the codecs of each are made anew, and are one: what they do not read is told once
  test('two client sides of one generated descriptor read a notification once', async () => {
    await using connected = await connectWorker();
    const { raw } = PAYLOAD_CODECS;
    const news = createServiceServer({
      news: requestOf({
        admission: 'none',
        failures: {},
        notification: raw,
        procedure: ECHO_PROCEDURES.news.procedure,
        request: raw,
        result: raw,
      }),
    });
    const told: string[] = [];

    connected.client.router.on('error', (error) => {
      told.push(String((error as FailureError).code));
    });
    news.on('news', (request, response) => {
      response.registerNotification();

      return response(request.payload);
    });
    news.offer(connected.server);

    for (const name of ['first', 'second']) {
      const client = createServiceClient(notifyingOf(TimestampSchema), connected.client);

      await client.notifications.news(create(TimestampSchema), (value) => {
        told.push(`${name} ${String(value.seconds)}`);
      });
    }

    await news.notify.news(Uint8Array.of(0xff));
    // read by both: a second report of the one before would be in front of it
    await news.notify.news(toBinary(TimestampSchema, create(TimestampSchema, { seconds: 7n })));
    await expect
      .poll(() => {
        return told;
      })
      .toEqual([String(ProtocolCode.PAYLOAD_UNDECODABLE), 'first 7', 'second 7']);
  });

  // spec 17.2.3
  test('each of two codecs an application wrote asks and hears by itself, and one that does not read the form asked for is reported', async () => {
    await using connected = await connectWorker();
    const { asking, hears, notify, told } = formedNewsOf(connected);
    const [first, second] = [asking('v1 '), asking('v2 ')];

    await second('news', hears('second'));
    // written in another form, its request is another
    await expect(first('news', hears('refused'))).rejects.toThrow(DifferentRequestError);
    await first('news', hears('first'), { joinExisting: true });
    await notify('v2 flash');
    await expect
      .poll(() => {
        return told;
      })
      .toEqual(['v2 news', unreadIn('v1 '), 'second flash']);
  });

  // spec 17.2.3
  test('a copy whose codec does not read the form asked for hears nothing until the subscription ends, also once the one that asked has left', async () => {
    await using connected = await connectWorker();
    const { asking, hears, notify, told } = formedNewsOf(connected);
    const second = asking('v2 ');
    const asked = await asking('v1 ')('news', hears('first'));
    const joined = await second('news', hears('second'), { joinExisting: true });

    await notify('v1 one');
    await expect
      .poll(() => {
        return told;
      })
      .toEqual(['v1 news', unreadIn('v2 '), 'first one']);
    await asked.unregister();
    await notify('v1 two');

    // reported each time, and no request goes for the one that stays
    await expect
      .poll(() => {
        return told;
      })
      .toEqual(['v1 news', unreadIn('v2 '), 'first one', unreadIn('v2 ')]);

    // left too, it asks in its own form as it registers again
    await joined.unregister();
    await second('news', hears('second'));
    await notify('v2 three');
    await expect
      .poll(() => {
        return told.slice(4);
      })
      .toEqual(['v2 news', 'second three']);
  });

  test('two client sides of one descriptor written by hand read a notification once', async () => {
    await using connected = await connectWorker();
    const heard: string[] = [];
    let read = 0;
    const codec = formedText('', () => {
      read += 1;
    });
    const procedures = {
      news: requestOf({
        admission: 'none',
        failures: {},
        notification: codec,
        procedure: ECHO_PROCEDURES.news.procedure,
        request: codec,
        result: codec,
      }),
    };
    const server = createServiceServer(procedures);

    server.on('news', (request, response) => {
      response.registerNotification();

      return response(request.payload);
    });
    server.offer(connected.server);

    for (const name of ['first', 'second']) {
      await createServiceClient(procedures, connected.client).notifications.news(
        'news',
        (value) => {
          heard.push(`${name} ${value}`);
        }
      );
    }

    const before = read;

    await server.notify.news('flash');
    await expect
      .poll(() => {
        return heard;
      })
      .toEqual(['first flash', 'second flash']);
    expect(read - before).toBe(1);
  });

  // spec 18.2
  test('a second client side of one contract is judged by its rules when its options say so, whatever the first was given', async () => {
    await using connected = await connectWorker();
    const ignores = () => {
      return undefined;
    };
    const first = createServiceClient(ECHO_PROCEDURES, connected.client);
    const second = createServiceClient(ECHO_PROCEDURES, connected.client, { validates: true });
    const server = createServiceServer(ECHO_PROCEDURES);

    server.on('news', (request, response) => {
      return response(request.payload);
    });
    server.offer(connected.server);

    // refused before it goes, where the first's reaches the server
    expect(await failureOf(second.notifications.news('', ignores))).toMatchObject({
      code: ProtocolCode.PAYLOAD_INVALID,
      origin: 'local',
    });
    expect(await failureOf(first.notifications.news('', ignores))).toMatchObject({
      origin: 'peer',
    });
    // asked for alike, one notification
    expect(createServiceClient(ECHO_PROCEDURES, connected.client).notifications.news).toBe(
      first.notifications.news
    );

    // joining a subscription sends no request, so nothing is judged
    await first.notifications.news('flash', ignores);
    await second.notifications.news('', ignores, { joinExisting: true });
  });

  // spec 17.2.3
  test('a notification one client side requires more of reaches the other, whichever was built first', async () => {
    const lax = timestampAgain(FieldDescriptorProto_Label.OPTIONAL);
    const strict = timestampAgain(FieldDescriptorProto_Label.REQUIRED);

    for (const [schemas, expected] of [
      [
        [strict, lax],
        ['a required field unset', 'heard by 1'],
      ],
      [
        [lax, strict],
        ['a required field unset', 'heard by 0'],
      ],
    ] as const) {
      await using connected = await connectWorker();
      const news = createServiceServer(notifyingOf(lax));
      const told: string[] = [];

      connected.client.router.on('error', (error) => {
        told.push((error as FailureError).detail);
      });
      news.on('news', (request, response) => {
        response.registerNotification();

        return response(request.payload);
      });
      news.offer(connected.server);

      const copies = schemas.map((schema) => {
        return createServiceClient(notifyingOf(schema), connected.client);
      });

      for (const [at, copy] of copies.entries()) {
        await copy.notifications.news(messageOf(strict, { zone: 'utc' }), (value) => {
          told.push(value.seconds === 7n ? 'the last' : `heard by ${String(at)}`);
        });
      }

      await news.notify.news(create(TimestampSchema));
      // ! read by both: it comes after the one a side may refuse, so nothing of that one is still due
      await news.notify.news(messageOf(lax, { seconds: 7n, zone: 'utc' }));
      await expect
        .poll(() => {
          return told;
        })
        .toEqual([...expected, 'the last', 'the last']);
    }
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
