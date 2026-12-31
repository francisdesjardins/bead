import { lineOf } from './core-fixtures';
import { setTimeout as sleep } from 'node:timers/promises';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { expect, test } from '@playwright/test';
import { createWebSocketTransportClient } from '../../websocket/websocket-transport-client';
import { createEmitter } from '../../runtime/emitter';
import { notOpenOf } from '../../transport/errors';
import { createHold } from '../../transport/hold';
import { nextTask } from '../../runtime/later-task';
import { noop } from '../../runtime/noop';
import { ReadyState } from '../../transport/ready-state';
import type { ITransportMessage } from '../../transport/types';
import { bytesOf, readEnvelope } from '../../envelope/envelope';
import { toSessionToken } from '../../envelope/identifiers';
import { fromHexadecimal, VECTORS } from '../../envelope/__tests__/vectors';
import { createServiceManager, DifferentRequestError } from '../../service/service-manager';
import { PAYLOAD_CODECS } from '../../envelope/payloads';
import type {
  Announcement,
  CallId,
  DefaultCredential,
  Envelope,
  INotificationLike,
  IProcedure,
  IRequestHeader,
  IRequestResolverProps,
  OutgoingEnvelope,
  RequestCredential,
} from '../types';
import {
  testProcess,
  createTestClock,
  delaysOn,
  timersUntil,
  trapUncaught,
} from '../../transport/__tests__/fixtures';
import {
  callOf,
  createActingClient,
  ECHO,
  heardBy,
  ITS_OWN,
  outcomeOf,
  requestOf,
  resultOf as answerOf,
  thrownBy,
  UNANSWERED,
  UNCLEARED,
} from './acting';
import { countedOf, createPipedTransports, envelopeOf } from './fixtures';
import { createRouterServer } from '../router-server';
import {
  CancelError,
  CLIENT_FAILURES,
  createMetricsRegistry,
  createRouterClient,
  CredentialScheme,
  DisconnectError,
  EnvelopeKind,
  FailureError,
  FailureScope,
  filterEnvelopeDebug,
  LIMIT_DEFAULTS,
  PLATFORM_CLOCK,
  ProgrammerError,
  ProtocolCode,
  SERVER_FAILURES,
  TimeoutError,
  type IClock,
  type IRouterClient,
  type IRouterClientTransportLike,
} from '../router-client';

// helpers

const service: IProcedure = {
  procedureId: 1,
  procedureName: 'echo',
  serviceId: 2,
  serviceRevision: 3,
};
const options = { timeout: 1_000 };

test('collects a router never disposed and the resolver its service manager registers', async () => {
  setFlagsFromString('--expose_gc');
  const collect = runInNewContext('gc') as () => void;
  setFlagsFromString('--no-expose_gc');
  const references = (() => {
    const { transport } = createScriptedTransport();
    const router = createRouterClient(transport);
    const manager = createServiceManager(router);
    const resolver = () => {
      return Promise.resolve();
    };
    manager.getCommandResolver(service, { serializer: text })(resolver);
    return {
      manager: new WeakRef(manager),
      resolver: new WeakRef(resolver),
      router: new WeakRef(router),
    };
  })();
  await expect
    .poll(async () => {
      collect();
      await sleep(0);
      return Object.values(references).every((reference) => {
        return reference.deref() === undefined;
      });
    })
    .toBe(true);
});

test('reports an application error without sending anything', () => {
  const { sent, transport } = createScriptedTransport();
  using router = createRouterClient(transport);
  const reason = new Error('application error');
  const heard: Error[] = [];
  router.on('error', (error) => {
    heard.push(error);
  });

  router.report(reason);

  expect(heard).toHaveLength(1);
  expect(heard[0]).toBe(reason);
  expect(sent).toEqual([]);
});

test('refuses an empty JWT default credential as a client router is built', () => {
  const { sent, transport } = createScriptedTransport();
  expect(() => {
    return createRouterClient(transport, {
      credential: { scheme: CredentialScheme.JWT, token: '' },
    });
  }).toThrow(new ProgrammerError('a call that presents a JWT gives its token, a string'));
  expect(sent).toEqual([]);
});

test('refuses a client router notification before sending anything', async () => {
  const { sent, transport } = createScriptedTransport();
  using router = createRouterClient(transport);
  for (const payload of [new Uint8Array(0), new Error('unwritten')]) {
    await expect(router.notify(payload, { procedure: service })).rejects.toThrow(
      new ProgrammerError('only a server notifies; a client hears notifications')
    );
  }
  expect(sent).toEqual([]);
});

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Text both ways, a notification's too, for a service manager over the router. */
const text = {
  decode: (bytes: Uint8Array) => {
    return decoder.decode(bytes);
  },
  decodeNotification: (bytes: Uint8Array) => {
    return decoder.decode(bytes);
  },
  encode: (value: string) => {
    return encoder.encode(value);
  },
};

/** The words of what {@link heardBy} heard. */
const messagesOf = (heard: ReturnType<typeof heardBy>): string[] => {
  return heard.map(([message]) => {
    return message;
  });
};

const TOKEN = toSessionToken(new Uint8Array(16).fill(1));
const OTHER_TOKEN = toSessionToken(new Uint8Array(16).fill(2));

test('refuses a router that presents a JWT by default within limits too small for it', () => {
  const { transport } = createScriptedTransport();
  const limits = { chunkBytes: 512, maximumEnvelopeBytes: 512, windowBytes: 1_024 };

  expect(() => {
    return createRouterClient(transport, {
      credential: { scheme: CredentialScheme.JWT, token: 'a.b.c' },
      limits,
    });
  }).toThrow(/1,024 bytes at least/u);

  using router = createRouterClient(transport, { credentials: {}, limits });

  expect(router.credential).toBeUndefined();
});

// spec 12.2
test('judges its limits, the JWT floor included, before its credentials and its intake', () => {
  const { transport } = createScriptedTransport();
  // keys held to no audience, which its credentials refuse once its limits hold
  const credentials = {
    keys: [
      {
        algorithm: 'HS256',
        issuer: 'https://issuer.example',
        jwk: { k: 'A'.repeat(43), kty: 'oct' },
      } as const,
    ],
  };
  const answering = 'maximumAnsweringCalls is a whole number from 1 to 2147483647, not 0';

  for (const [options, refusal] of [
    [{ credentials, limits: { maximumAnsweringCalls: 0 } }, answering],
    [
      {
        credentials,
        limits: { chunkBytes: 1_023, maximumEnvelopeBytes: 1_024, windowBytes: 2_046 },
      },
      "the router's limits do not hold together: a side that takes or presents a JWT holds a chunk's envelope and an envelope of 1,024 bytes at least",
    ],
    [{ intake: { maximumUntakenEnvelopes: 0 }, limits: { maximumAnsweringCalls: 0 } }, answering],
  ] as const) {
    expect(() => {
      return createRouterClient(transport, options);
    }, refusal).toThrow(new ProgrammerError(refusal));
  }

  // each of the two refused alone
  for (const options of [{ credentials }, { intake: { maximumUntakenEnvelopes: 0 } }]) {
    expect(() => {
      return createRouterClient(transport, options);
    }).toThrow(ProgrammerError);
  }
});

// what an answer announces: the session, by its token; another; its end
const OPAQUE = Object.freeze({ scheme: CredentialScheme.OPAQUE, token: TOKEN });
const OTHER_OPAQUE = Object.freeze({ scheme: CredentialScheme.OPAQUE, token: OTHER_TOKEN });
const ENDED = Object.freeze({ scheme: CredentialScheme.NONE });

// chunks of 64 bytes, in envelopes as large as by default, for a refusal's detail to go whole
const SMALL_CHUNKS = Object.freeze({ chunkBytes: 64, windowBytes: 128 });

/** A request header of the server's, for procedure 1 of service 2. */
const requestHeaderOf = (callId: number): IRequestHeader => {
  return { callId, kind: EnvelopeKind.REQUEST, procedureId: 1, serviceId: 2 };
};

const resultOf = (
  callId: number,
  {
    credential,
    payload = new Uint8Array(0),
  }: { credential?: Announcement; payload?: Uint8Array } = {}
): OutgoingEnvelope => {
  return {
    header: {
      callId,
      kind: EnvelopeKind.RESULT,
      ...(credential === undefined ? {} : { credential }),
    },
    kind: EnvelopeKind.RESULT,
    payload,
  };
};

const notificationEnvelopeOf = (callId: number, payload = Uint8Array.of(5)): OutgoingEnvelope => {
  return {
    header: { callId, kind: EnvelopeKind.NOTIFICATION },
    kind: EnvelopeKind.NOTIFICATION,
    payload,
  };
};

/**
 * A transport that records what is sent, read as the server reads it, and the credential carried
 * beside it, delivers what a test gives, and carries a credential, securely, unless told otherwise.
 * It runs on the clock it is given, the platform's by default. Paused by its router, it holds what the test delivers, in order, until resumed; `pauses` holds
 * each pause, `true`, and resume. Its `control.readyState` other than open refuses a send as every
 * client transport refuses one while not open.
 */
const createScriptedTransport = ({
  carries = () => {
    return true;
  },
  clock = PLATFORM_CLOCK,
  isSecure = true,
}: {
  carries?: (credential: string) => boolean;
  clock?: IClock | undefined;
  isSecure?: boolean;
} = {}) => {
  const emitter = createEmitter<{
    close: [wasClean: boolean, wasQuick: boolean];
    message: [message: ITransportMessage];
    reconnect: [];
  }>();
  const sent: (Envelope | undefined)[] = [];
  // each envelope sent, as its bytes went
  const raw: Uint8Array[] = [];
  const carried: (string | undefined)[] = [];
  const control = {
    readyState: ReadyState.OPEN as ReadyState,
    sendError: undefined as Error | undefined,
  };
  const pauses: boolean[] = [];
  const hold = createHold((message: ITransportMessage) => {
    emitter.emit('message', message);
  });

  const transport: IRouterClientTransportLike = {
    carries,
    clock,
    isSecure,
    off: emitter.off,
    on: emitter.on,
    pause: () => {
      pauses.push(true);
      hold.pause();
    },
    resume: () => {
      pauses.push(false);
      hold.resume();
    },
    send: ({ credential, data }) => {
      if (control.readyState !== ReadyState.OPEN) {
        return Promise.reject(notOpenOf(control.readyState));
      }

      carried.push(credential);
      raw.push(bytesOf(data).slice());
      sent.push(
        readEnvelope(bytesOf(data), {
          failures: SERVER_FAILURES,
          maximumEnvelopeBytes: Number.MAX_SAFE_INTEGER,
        })
      );

      return control.sendError === undefined
        ? Promise.resolve()
        : Promise.reject(control.sendError);
    },
  };

  const deliver = (envelope: OutgoingEnvelope, credential?: string) => {
    hold.offer({ credential, data: envelopeOf(envelope) });
  };

  const close = () => {
    emitter.emit('close', false, false);
  };

  return { carried, close, control, deliver, emitter, hold, pauses, raw, sent, transport };
};

// a JWT, which a client presents as it is given, and an ELSEWHERE, with what its transport carries
const JWT = Object.freeze({ scheme: CredentialScheme.JWT, token: 'a.b.c' });
const RENEWED_JWT = Object.freeze({ scheme: CredentialScheme.JWT, token: 'd.e.f' });
// what a transport carries that carries no credential beside an envelope
const CARRIES_NONE = (): boolean => {
  return false;
};

const ELSEWHERE = Object.freeze({
  carried: 'Bearer mF_9.B5f-4.1JqM',
  scheme: CredentialScheme.ELSEWHERE,
});
const RENEWED_ELSEWHERE = Object.freeze({
  carried: 'Bearer renewed',
  scheme: CredentialScheme.ELSEWHERE,
});

/** The failure the server answers a call with: SESSION_REQUIRED, crossing `relays` relays. */
const sessionRequiredOf = (callId: number, relays = 0): OutgoingEnvelope => {
  return {
    failure: { ...SERVER_FAILURES.sessionRequired, relays },
    header: { callId, kind: EnvelopeKind.FAILURE },
    kind: EnvelopeKind.FAILURE,
  };
};

/** What each request sent presented: its call id, its header's credential, what its transport carried. */
const presentedOf = ({
  carried,
  sent,
}: {
  carried: (string | undefined)[];
  sent: (Envelope | undefined)[];
}) => {
  return sent.map((envelope, index) => {
    return envelope?.kind === EnvelopeKind.REQUEST
      ? [envelope.header.callId, envelope.header.credential, carried[index]]
      : envelope?.kind;
  });
};

/** Once the request `callId` went: its call is bound by then, and what is told of it finds it. */
const requestSent = async (sent: (Envelope | undefined)[], callId: number) => {
  while (
    !sent.some((envelope) => {
      return envelope?.kind === EnvelopeKind.REQUEST && envelope.header.callId === callId;
    })
  ) {
    await sleep(0);
  }
};

const recordErrors = (router: IRouterClient) => {
  const errors: Error[] = [];

  router.on('error', (error) => {
    errors.push(error);
  });

  return errors;
};

const codesOf = (errors: Error[]) => {
  return errors.map((error) => {
    return error instanceof FailureError ? error.code : error.message;
  });
};

const notificationOf = (
  triggered: Uint8Array[],
  procedure: IProcedure = service
): INotificationLike => {
  return {
    ...procedure,
    trigger: (payload) => {
      triggered.push(payload);

      return Promise.resolve([]);
    },
  };
};

// definition

test("holds for its manager the failure it answered in a resolver's place, and none its resolver answered", async () => {
  const { deliver, sent, transport } = createScriptedTransport();
  using router = createRouterClient(transport);
  const targets: IRequestResolverProps<'server'>[] = [];
  const own = { code: 21, detail: 'nothing to echo', scope: FailureScope.APPLICATION };

  recordErrors(router);
  router.registerResolver(
    Object.assign(async (props: IRequestResolverProps<'server'>) => {
      targets.push(props);
      expect(router.answeredOf(props)).toBeUndefined();
      if (props.payload[0] === 1) {
        throw new Error('the resolver failed');
      }

      await router.respond(
        props.payload[0] === 2 ? { failure: own } : { payload: Uint8Array.of(1) },
        props
      );
    }, service)
  );

  for (const value of [1, 2, 3]) {
    deliver({
      header: requestHeaderOf(value * 2),
      kind: EnvelopeKind.REQUEST,
      payload: Uint8Array.of(value),
    });
    await sleep(0);
  }
  await sleep(0);
  expect(targets).toHaveLength(3);
  expect(
    targets.map((target) => {
      return router.answeredOf(target);
    })
  ).toEqual([CLIENT_FAILURES.procedureFailed, undefined, undefined]);
  expect(
    sent.map((envelope) => {
      return envelope?.kind === EnvelopeKind.FAILURE ? envelope.failure : undefined;
    })
  ).toMatchObject([
    { code: ProtocolCode.PROCEDURE_FAILED, scope: FailureScope.PROTOCOL, detail: '' },
    own,
    undefined,
  ]);
  expect(sent[2]?.kind === EnvelopeKind.RESULT && sent[2].payload).toEqual(Uint8Array.of(1));
});

test('a command its transport tells once its router is disposed reaches no resolver', async () => {
  const { deliver, sent, transport } = createScriptedTransport();
  using router = createRouterClient(transport);
  const errors = recordErrors(router);
  let resolved = 0;

  router.registerResolver(
    Object.assign(
      () => {
        resolved += 1;

        return Promise.resolve();
      },
      { ...service, procedureId: 9, procedureName: 'clock' }
    )
  );
  router[Symbol.dispose]();
  deliver({
    header: { ...requestHeaderOf(2), procedureId: 9 },
    kind: EnvelopeKind.REQUEST,
    payload: new Uint8Array(0),
  });
  await sleep(0);

  expect([resolved, sent, errors]).toEqual([0, [], []]);
});

test('keeps the replacement bound when its predecessor is cancelled before its answer', async () => {
  const { deliver, sent, transport } = createScriptedTransport();
  using router = createRouterClient(transport);
  const errors = recordErrors(router);
  const triggered: Uint8Array[] = [];
  const notification = notificationOf(triggered);

  await router.registerNotification(notification);

  const first = router.request(new Uint8Array(0), {
    options,
    procedure: service,
    subscribes: notification,
  });
  const cancelled = expect(first).rejects.toBeInstanceOf(CancelError);
  const second = router.request(new Uint8Array(0), {
    options,
    procedure: service,
    subscribes: notification,
  });

  await cancelled;
  deliver(resultOf(3));
  await second;
  deliver(notificationEnvelopeOf(3, new Uint8Array([7])));

  expect(triggered).toEqual([new Uint8Array([7])]);
  expect(errors).toEqual([]);
  expect(
    sent.map((envelope) => {
      return [envelope?.kind, envelope?.header.callId];
    })
  ).toEqual([
    [EnvelopeKind.REQUEST, 1],
    [EnvelopeKind.CANCEL, 1],
    [EnvelopeKind.REQUEST, 3],
  ]);
});

test('keeps the subscription when its replacement is refused before drawing a call id', async () => {
  const { deliver, sent, transport } = createScriptedTransport();
  using router = createRouterClient(transport);
  const errors = recordErrors(router);
  const triggered: Uint8Array[] = [];
  const notification = notificationOf(triggered);

  await router.registerNotification(notification);

  const first = router.request(new Uint8Array(0), {
    options,
    procedure: service,
    subscribes: notification,
  });

  deliver(resultOf(1));
  await first;
  await expect(
    router.request(new Uint8Array(0x100_0001), {
      options,
      procedure: service,
      subscribes: notification,
    })
  ).rejects.toMatchObject({ code: ProtocolCode.PAYLOAD_TOO_LARGE });
  deliver(notificationEnvelopeOf(1, new Uint8Array([7])));

  expect(triggered).toEqual([new Uint8Array([7])]);
  expect(errors).toEqual([]);
  expect(
    sent.map((envelope) => {
      return [envelope?.kind, envelope?.header.callId];
    })
  ).toEqual([[EnvelopeKind.REQUEST, 1]]);
});

test.describe('createRouterClient', () => {
  test('sends each call in the order it is made, whatever order it is awaited in', async () => {
    const { deliver, sent, transport } = createScriptedTransport();
    using router = createRouterClient(transport);
    const calls = [1, 2, 3].map((value) => {
      return router.request(Uint8Array.of(value), { options, procedure: service });
    });

    await nextTask();

    for (const [callId, text] of [
      [1, 'a'],
      [3, 'b'],
      [5, 'c'],
    ] as const) {
      deliver(resultOf(callId, { payload: encoder.encode(text) }));
    }

    const answers: string[] = [];

    for (const call of calls.reverse()) {
      answers.push(decoder.decode((await call).payload));
    }

    expect(
      sent.flatMap((envelope) => {
        return envelope?.kind === EnvelopeKind.REQUEST ? [[...envelope.payload]] : [];
      })
    ).toEqual([[1], [2], [3]]);
    expect(answers).toEqual(['c', 'b', 'a']);
  });

  test('an envelope a listener hands its router within a turn is taken behind what came before it', async () => {
    const { deliver, transport } = createScriptedTransport();
    using router = createRouterClient(transport);
    const heard: number[] = [];

    router.on('debug', ({ direction, header }) => {
      if (direction !== 'rx' || header.kind !== EnvelopeKind.RESULT) {
        return;
      }

      heard.push(header.callId);

      if (header.callId === 1) {
        deliver(resultOf(5, { payload: encoder.encode('c') }));
      }
    });

    const calls = [1, 2, 3].map((value) => {
      return router.request(Uint8Array.of(value), { options, procedure: service });
    });

    await nextTask();
    deliver(resultOf(1, { payload: encoder.encode('a') }));
    deliver(resultOf(3, { payload: encoder.encode('b') }));
    await Promise.all(calls);

    expect(heard).toEqual([1, 3, 5]);
  });

  test('takes any transport of this package', () => {
    const transport = createWebSocketTransportClient();
    using router = createRouterClient(transport);

    expect(router.transport).toBe(transport);
    expect(router.sessionToken).toBeUndefined();
    expect(router.failures.side).toBe('client');
  });

  test("runs on its transport's clock and refuses another", () => {
    const clock = createTestClock();
    using onItsTransport = createRouterClient(createWebSocketTransportClient({ clock }));
    using same = createRouterClient(createWebSocketTransportClient({ clock }), { clock });
    // a transport given no clock runs on the platform's
    using alone = createRouterClient(createScriptedTransport().transport);

    expect([onItsTransport.clock, same.clock, alone.clock]).toEqual([clock, clock, PLATFORM_CLOCK]);
    expect(() => {
      createRouterClient(createWebSocketTransportClient({ clock }), { clock: PLATFORM_CLOCK });
    }).toThrow(
      new ProgrammerError(
        "a client's router runs on the clock of its transport, one of its own, and was given another, the platform's"
      )
    );
  });

  test('refuses a transport that names no clock, which only a caller past its types can give', () => {
    const { transport } = createScriptedTransport();
    const clockless = { ...transport, clock: undefined } as unknown as IRouterClientTransportLike;
    const refusal = new ProgrammerError(
      "a client's router runs on the clock of its transport, which names none"
    );

    expect(() => {
      createRouterClient(clockless);
    }).toThrow(refusal);
    expect(() => {
      createRouterClient(clockless, { clock: PLATFORM_CLOCK });
    }).toThrow(refusal);
  });

  test.describe('requests', () => {
    test('sends a request on an odd call id and resolves with its result', async () => {
      const { deliver, sent, transport } = createScriptedTransport();
      using router = createRouterClient(transport);
      const activity: string[] = [];

      router.on('activity', (what) => {
        activity.push(what);
      });

      const answering = router.request(Uint8Array.of(1, 2), { options, procedure: service });

      // the request has been handed over once its send settles
      await sleep(0);

      expect(sent).toEqual([
        { header: requestHeaderOf(1), kind: EnvelopeKind.REQUEST, payload: Uint8Array.of(1, 2) },
      ]);

      deliver(resultOf(1, { payload: Uint8Array.of(9) }));

      const answer = await answering;

      expect(answer).toEqual({
        header: { callId: 1, kind: EnvelopeKind.RESULT },
        payload: Uint8Array.of(9),
      });
      expect(activity).toEqual(['request', 'response']);
    });

    test('numbers its requests 1, 3, …, and pairs each result with its own', async () => {
      const { deliver, sent, transport } = createScriptedTransport();
      using router = createRouterClient(transport);

      const first = router.request(Uint8Array.of(1), { options, procedure: service });
      const second = router.request(Uint8Array.of(2), { options, procedure: service });

      await Promise.resolve();

      expect(
        sent.map((envelope) => {
          return envelope?.header.callId;
        })
      ).toEqual([1, 3]);

      deliver(resultOf(3, { payload: Uint8Array.of(20) }));
      deliver(resultOf(1, { payload: Uint8Array.of(10) }));

      expect((await first).payload).toEqual(Uint8Array.of(10));
      expect((await second).payload).toEqual(Uint8Array.of(20));
    });

    test("rejects with the failure the server answers, as the server's", async () => {
      const { deliver, transport } = createScriptedTransport();
      using router = createRouterClient(transport);
      const refused = router.request(new Uint8Array(0), { options, procedure: service });
      const failed = router.request(new Uint8Array(0), { options, procedure: service });

      deliver({
        failure: { ...SERVER_FAILURES.procedureUnknown, detail: 'no procedure 1 in service 2' },
        header: { callId: 1, kind: EnvelopeKind.FAILURE },
        kind: EnvelopeKind.FAILURE,
      });
      deliver({
        failure: { code: 21, detail: 'out of range', scope: FailureScope.APPLICATION },
        header: { callId: 3, kind: EnvelopeKind.FAILURE },
        kind: EnvelopeKind.FAILURE,
      });

      await expect(refused).rejects.toBeInstanceOf(FailureError);
      await expect(refused).rejects.toMatchObject({
        code: ProtocolCode.PROCEDURE_UNKNOWN,
        detail: 'no procedure 1 in service 2',
        origin: 'peer',
        side: 'server',
      });
      await expect(failed).rejects.toMatchObject({
        code: 21,
        procedureAddress: { procedureId: 1, serviceId: 2 },
        scope: FailureScope.APPLICATION,
      });
    });

    test('times out and cancels its call; a result too late says nothing while its call id is reserved', async () => {
      const clock = createTestClock();
      const { deliver, sent, transport } = createScriptedTransport({ clock });
      using router = createRouterClient(transport, { clock });
      const errors = recordErrors(router);
      const failing = router
        .request(new Uint8Array(0), { options: { timeout: 10 }, procedure: service })
        .catch((reason: unknown) => {
          return reason;
        });

      await sleep(0);

      // the call's own, past which it times out
      expect(delaysOn(clock)).toEqual([10]);

      clock.runToLast();

      expect(await failing).toBeInstanceOf(TimeoutError);
      expect(
        sent.map((envelope) => {
          return [envelope?.kind, envelope?.header.callId];
        })
      ).toEqual([
        [EnvelopeKind.REQUEST, 1],
        [EnvelopeKind.CANCEL, 1],
      ]);

      deliver(resultOf(1));

      expect(errors).toEqual([]);

      // reserved as long as the call was given, then free
      expect(delaysOn(clock)).toEqual([10]);

      clock.runToLast();
      deliver(resultOf(1));

      expect(codesOf(errors)).toEqual([ProtocolCode.CALL_UNKNOWN]);
    });

    test("learns the session from a result's opening, before the rest of its transfer comes", async () => {
      const { deliver, transport } = createScriptedTransport();
      // chunks of 64 bytes: a result's opening carries 28, and a chunk 48
      using router = createRouterClient(transport, { limits: SMALL_CHUNKS });
      const asking = router.request(new Uint8Array(0), { options, procedure: service });

      deliver({
        header: { callId: 1, credential: OPAQUE, kind: EnvelopeKind.RESULT, total: 76 },
        kind: EnvelopeKind.RESULT,
        payload: new Uint8Array(28),
      });

      expect(router.sessionToken).toBe(TOKEN);

      deliver({
        header: { callId: 1, isLast: true, kind: EnvelopeKind.CHUNK, offset: 28 },
        kind: EnvelopeKind.CHUNK,
        payload: new Uint8Array(48),
      });

      await expect(asking).resolves.toMatchObject({ payload: new Uint8Array(76) });
    });

    test("take a result's opening that carries an announcement, OPAQUE or NONE, counted as its sender placed it", async () => {
      const { deliver, sent, transport } = createScriptedTransport();
      using router = createRouterClient(transport, { limits: SMALL_CHUNKS });
      const payload = new Uint8Array(76).map((_, index) => {
        return index;
      });

      // its sender places 28 bytes in it, and attaches what it announces as it goes: an OPAQUE
      // fills its 64 bytes, a NONE falls short by 16, and none by 20
      for (const [callId, credential] of [
        [1, OPAQUE],
        [3, ENDED],
        [5, undefined],
      ] as const) {
        const asking = router.request(new Uint8Array(0), { options, procedure: service });

        deliver({
          header: { callId, credential, kind: EnvelopeKind.RESULT, total: 76 },
          kind: EnvelopeKind.RESULT,
          payload: payload.subarray(0, 28),
        });
        deliver({
          header: { callId, isLast: true, kind: EnvelopeKind.CHUNK, offset: 28 },
          kind: EnvelopeKind.CHUNK,
          payload: payload.subarray(28),
        });

        await expect(asking, String(callId)).resolves.toMatchObject({ payload });
      }

      // one that fills its envelope without an announcement carries 20 bytes more than its sender
      // places
      const filled = router.request(new Uint8Array(0), { options, procedure: service });

      deliver({
        header: { callId: 7, kind: EnvelopeKind.RESULT, total: 76 },
        kind: EnvelopeKind.RESULT,
        payload: payload.subarray(0, 48),
      });

      await expect(filled).rejects.toMatchObject({
        code: ProtocolCode.CHUNK_INVALID,
        detail: 'an opening carries 28 bytes of its payload, not 48',
        header: { kind: EnvelopeKind.RESULT },
        origin: 'local',
      });
      expect(
        sent
          .filter((envelope) => {
            return envelope?.kind === EnvelopeKind.CREDIT;
          })
          .map((envelope) => {
            return envelope.header.callId;
          })
      ).toEqual([1, 3, 5]);
    });

    test('learns the session from every answer, paired or not, keeps it, loses it, and presents it on no call that does not ask for it', async () => {
      const { close, deliver, emitter, sent, transport } = createScriptedTransport();
      using router = createRouterClient(transport);
      const errors = recordErrors(router);

      // an answer to nothing still announces
      deliver(resultOf(99, { credential: OPAQUE }));

      expect(router.sessionToken).toBe(TOKEN);
      expect(codesOf(errors)).toEqual([ProtocolCode.CALL_UNKNOWN]);

      const first = router.request(new Uint8Array(0), { options, procedure: service });

      // an answer that says nothing keeps it
      deliver(resultOf(1));
      await first;

      expect(router.sessionToken).toBe(TOKEN);
      expect(sent[0]?.header).toEqual(requestHeaderOf(1));

      const second = router.request(new Uint8Array(0), { options, procedure: service });

      // the end announced loses it
      deliver({
        failure: SERVER_FAILURES.sessionRequired,
        header: { callId: 3, credential: ENDED, kind: EnvelopeKind.FAILURE },
        kind: EnvelopeKind.FAILURE,
      });
      await expect(second).rejects.toMatchObject({ code: ProtocolCode.SESSION_REQUIRED });

      expect(router.sessionToken).toBeUndefined();

      deliver(resultOf(98, { credential: OPAQUE }));
      close();

      expect(router.sessionToken).toBeUndefined();

      deliver(resultOf(97, { credential: OPAQUE }));
      emitter.emit('reconnect');

      expect(router.sessionToken).toBeUndefined();
      expect(
        sent.every((envelope) => {
          return envelope !== undefined && !('credential' in envelope.header);
        })
      ).toBe(true);
    });

    test('presents OPAQUE, the session it learned, on a call that asks and on no other; one that asks before any session fails before it goes, SESSION_REQUIRED', async () => {
      const { deliver, sent, transport } = createScriptedTransport();
      using router = createRouterClient(transport);
      const asking = { ...options, credential: { scheme: CredentialScheme.OPAQUE } } as const;

      await expect(
        router.request(new Uint8Array(0), { options: asking, procedure: service })
      ).rejects.toMatchObject({
        code: ProtocolCode.SESSION_REQUIRED,
        origin: 'local',
        side: 'client',
      });

      expect(sent).toEqual([]);

      deliver(resultOf(99, { credential: OPAQUE }));

      const calls = [
        router.request(new Uint8Array(0), { options: asking, procedure: service }),
        router.request(new Uint8Array(0), { options, procedure: service }),
        router.request(new Uint8Array(0), {
          options: { ...options, credential: { scheme: CredentialScheme.NONE } },
          procedure: service,
        }),
      ];

      // a session opened anew is the one presented next
      deliver(resultOf(97, { credential: OTHER_OPAQUE }));
      calls.push(router.request(new Uint8Array(0), { options: asking, procedure: service }));

      for (const callId of [1, 3, 5, 7]) {
        deliver(resultOf(callId));
      }

      await Promise.all(calls);

      expect(
        sent.map((envelope) => {
          return envelope?.kind === EnvelopeKind.REQUEST
            ? [envelope.header.callId, envelope.header.credential]
            : envelope;
        })
      ).toEqual([
        [1, OPAQUE],
        [3, undefined],
        [5, undefined],
        [7, OTHER_OPAQUE],
      ]);

      // once it ended, a call that asks fails before it goes again
      deliver(resultOf(95, { credential: ENDED }));

      await expect(
        router.request(new Uint8Array(0), { options: asking, procedure: service })
      ).rejects.toMatchObject({
        code: ProtocolCode.SESSION_REQUIRED,
        origin: 'local',
        side: 'client',
      });
      expect(sent).toHaveLength(4);
    });

    test('writes the destination a request names, refuses a destination of 0, and writes none left undefined', async () => {
      const { sent, transport } = createScriptedTransport();
      using router = createRouterClient(transport);

      void router
        .request(new Uint8Array(0), {
          options: { ...options, destinationId: 7 },
          procedure: service,
        })
        .catch(() => {
          return undefined;
        });
      void router
        .request(new Uint8Array(0), {
          options: { ...options, destinationId: undefined },
          procedure: service,
        })
        .catch(() => {
          return undefined;
        });
      await expect(
        router.request(new Uint8Array(0), {
          options: { ...options, destinationId: 0 },
          procedure: service,
        })
      ).rejects.toBeInstanceOf(ProgrammerError);

      expect(
        sent.map((envelope) => {
          return envelope?.header;
        })
      ).toEqual([{ ...requestHeaderOf(1), destinationId: 7 }, requestHeaderOf(3)]);
    });

    test('rejects every request still waiting, and forgets the session, when a reconnection starts', async () => {
      const { deliver, emitter, transport } = createScriptedTransport();
      using router = createRouterClient(transport);

      const first = router.request(new Uint8Array(0), { options, procedure: service });

      deliver(resultOf(1, { credential: OPAQUE }));
      await first;

      const waiting = router.request(new Uint8Array(0), { options, procedure: service });

      emitter.emit('reconnect');

      await expect(waiting).rejects.toThrow('the connection was replaced before the answer');
      expect(router.sessionToken).toBeUndefined();
    });

    test('rejects what waits once its connection closed, and forgets its session', async () => {
      for (const usesServices of [false, true]) {
        const { close, deliver, sent, transport } = createScriptedTransport();
        using router = createRouterClient(transport);
        const reported = recordErrors(router);

        deliver(resultOf(9, { credential: OPAQUE }));

        const waiting = usesServices
          ? createServiceManager(router).getRequest(
              {
                serviceId: 1,
                procedureId: 3,
                procedureName: 'slow',
                serviceRevision: 2,
              },
              { serializer: PAYLOAD_CODECS.json }
            )({ milliseconds: 3_600_000 }, options)
          : router.request(new Uint8Array(0), { options, procedure: service });

        await Promise.resolve();
        expect(router.sessionToken).toBe(TOKEN);
        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({ kind: EnvelopeKind.REQUEST, header: { callId: 1 } });
        expect(sent[0]?.kind === EnvelopeKind.REQUEST && sent[0].payload).toEqual(
          usesServices ? encoder.encode('{"milliseconds":3600000}') : new Uint8Array(0)
        );
        close();
        await expect(waiting).rejects.toBeInstanceOf(DisconnectError);
        expect(router.sessionToken).toBeUndefined();
        expect(reported).toHaveLength(1);
        expect(reported[0]).toMatchObject({ code: ProtocolCode.CALL_UNKNOWN });
      }
    });

    test('rejects when the transport cannot send, and when the payload is too large', async () => {
      const { control, sent, transport } = createScriptedTransport();
      using router = createRouterClient(transport);
      const refused = new Error('not open');

      control.sendError = refused;

      await expect(router.request(new Uint8Array(0), { options, procedure: service })).rejects.toBe(
        refused
      );

      control.sendError = undefined;

      const tooLarge = router.request(new Uint8Array(0x1000001), { options, procedure: service });

      await expect(tooLarge).rejects.toBeInstanceOf(FailureError);
      await expect(tooLarge).rejects.toMatchObject({
        code: ProtocolCode.PAYLOAD_TOO_LARGE,
        origin: 'local',
        side: 'client',
      });
      expect(sent).toHaveLength(1);
    });

    test('refuses a payload that would go as a transfer where it sends none, before anything goes out', async () => {
      const { sent, transport } = createScriptedTransport();
      using router = createRouterClient(transport, { limits: { maximumTransfers: 0 } });

      // * through its service manager, as an application calls: refused here, nothing sent
      await expect(
        createServiceManager(router).getRequest(service, { serializer: text })(
          'x'.repeat(2 * 1_048_576),
          options
        )
      ).rejects.toMatchObject({
        code: ProtocolCode.PAYLOAD_TOO_LARGE,
        detail: expect.stringContaining('which this side sends none of'),
        origin: 'local',
        side: 'client',
      });
      expect(sent).toEqual([]);
    });

    test('are held to the limits the router is built with, which must hold together, and show them', async () => {
      const { deliver, emitter, sent, transport } = createScriptedTransport();
      using router = createRouterClient(transport, { limits: { maximumPayloadBytes: 8 } });
      const heard: string[] = [];

      expect(router.limits).toEqual({ ...LIMIT_DEFAULTS, maximumPayloadBytes: 8 });
      await expect(
        router.request(new Uint8Array(9), {
          onSent: (isHanded) => {
            heard.push(`9 ${String(isHanded)}`);
          },
          options,
          procedure: service,
        })
      ).rejects.toMatchObject({
        code: ProtocolCode.PAYLOAD_TOO_LARGE,
        detail: 'a payload is 8 bytes at most, not 9',
      });
      expect(sent).toEqual([]);

      // what hears the request handed to the transport hears it as it goes, before any answer
      const asking = router.request(new Uint8Array(1), {
        onSent: (isHanded) => {
          heard.push(`1 ${String(isHanded)}`);
        },
        options,
        procedure: service,
      });

      expect(heard).toEqual(['1 true']);
      deliver(resultOf(sent[0]?.header.callId ?? 0));
      await asking;

      // limits that do not hold together build no router, and leave the transport as it was
      const listenersOf = () => {
        return (['close', 'message', 'reconnect'] as const).map((event) => {
          return emitter.listenerCount(event);
        });
      };
      const listeners = listenersOf();

      expect(() => {
        return createRouterClient(transport, { limits: { chunkBytes: 63 } });
      }).toThrow(ProgrammerError);
      expect(listenersOf()).toEqual(listeners);
    });
  });

  test.describe('credentials', () => {
    test("presents a default JWT on every call that gives none of its own, and hands a default ELSEWHERE's carried value to its transport with scheme 3 in the block", async () => {
      const scripted = createScriptedTransport();
      using router = createRouterClient(scripted.transport, { credential: JWT });
      const calls = [
        router.request(new Uint8Array(0), { options, procedure: service }),
        router.request(new Uint8Array(0), { options, procedure: service }),
      ];

      router.credential = ELSEWHERE;
      calls.push(router.request(new Uint8Array(0), { options, procedure: service }));

      for (const callId of [1, 3, 5]) {
        scripted.deliver(resultOf(callId));
      }

      await Promise.all(calls);

      expect(presentedOf(scripted)).toEqual([
        [1, JWT, undefined],
        [3, JWT, undefined],
        [5, { scheme: CredentialScheme.ELSEWHERE }, ELSEWHERE.carried],
      ]);
      expect(router.credential).toEqual(ELSEWHERE);
      // * each request's flags, the third byte: CREDENTIAL alone
      expect(
        scripted.raw.map((bytes) => {
          return bytes[2];
        })
      ).toEqual([0x08, 0x08, 0x08]);
    });

    test("a call's own credential wins over the default, NONE presents none whatever the default, and OPAQUE presents the session learned", async () => {
      const scripted = createScriptedTransport();
      using router = createRouterClient(scripted.transport, { credential: JWT });

      scripted.deliver(resultOf(99, { credential: OPAQUE }));

      const calls = [
        { scheme: CredentialScheme.NONE },
        { scheme: CredentialScheme.OPAQUE },
        RENEWED_JWT,
        ELSEWHERE,
      ].map((credential) => {
        return router.request(new Uint8Array(0), {
          options: { ...options, credential },
          procedure: service,
        });
      });

      for (const callId of [1, 3, 5, 7]) {
        scripted.deliver(resultOf(callId));
      }

      await Promise.all(calls);

      expect(presentedOf(scripted)).toEqual([
        [1, undefined, undefined],
        [3, OPAQUE, undefined],
        [5, RENEWED_JWT, undefined],
        [7, { scheme: CredentialScheme.ELSEWHERE }, ELSEWHERE.carried],
      ]);
      // a call's own changes no default
      expect(router.credential).toEqual(JWT);
    });

    test('refuses OPAQUE as its default credential, and a JWT under limits that hold no header of 1020 bytes', () => {
      const { transport } = createScriptedTransport();
      const opaque = { scheme: CredentialScheme.OPAQUE } as unknown as typeof JWT;

      for (const refused of [opaque, OPAQUE as unknown as typeof JWT]) {
        expect(() => {
          return createRouterClient(transport, { credential: refused });
        }).toThrow(ProgrammerError);
      }

      using router = createRouterClient(transport, { credential: JWT });

      for (const refused of [opaque, { scheme: CredentialScheme.NONE }, { scheme: 4 }]) {
        expect(() => {
          router.credential = refused as unknown as typeof JWT;
        }).toThrow(ProgrammerError);
      }

      expect(router.credential).toEqual(JWT);

      // a JWT, presented or verified, needs limits that hold its header
      const limits = { chunkBytes: 1_000, maximumEnvelopeBytes: 1_000, windowBytes: 2_000 };
      const key = {
        algorithm: 'HS256',
        issuer: 'https://issuer.example',
        jwk: { k: 'A'.repeat(43), kty: 'oct' },
      } as const;

      expect(() => {
        return createRouterClient(transport, { credential: JWT, limits });
      }).toThrow(/limits do not hold together/);
      expect(() => {
        return createRouterClient(transport, {
          credentials: { audiences: ['https://bead.example'], keys: [key] },
          limits,
        });
      }).toThrow(/limits do not hold together/);

      using small = createRouterClient(transport, { credential: ELSEWHERE, limits });

      expect(() => {
        small.credential = JWT;
      }).toThrow(ProgrammerError);
      expect(small.credential).toEqual(ELSEWHERE);
    });

    test('refuses as it is built keys or a key set without an audience', () => {
      const { transport } = createScriptedTransport();
      const key = {
        algorithm: 'HS256',
        issuer: 'https://issuer.example',
        jwk: { k: 'A'.repeat(43), kty: 'oct' },
      } as const;
      const keySet = {
        ask: () => {
          return Promise.resolve([]);
        },
        issuers: ['https://keys.example'],
      };

      for (const credentials of [{ keys: [key] }, { keySet }]) {
        expect(() => {
          return createRouterClient(transport, { credentials });
        }).toThrow(ProgrammerError);

        using router = createRouterClient(transport, {
          credentials: { ...credentials, audiences: ['https://bead.example'] },
        });

        expect(router.credential).toBeUndefined();
      }
    });

    // spec 13.4
    test('withdraws its default once a call that presented it is refused SESSION_REQUIRED: the next call that would present it fails before it goes, SESSION_REQUIRED, nothing sent, and credentialWithdrawn fires once, its scheme alone', async () => {
      const scripted = createScriptedTransport();
      using router = createRouterClient(scripted.transport, { credential: JWT });
      const withdrawn: unknown[][] = [];

      router.on('credentialWithdrawn', (...told) => {
        withdrawn.push(told);
      });

      const refused = router.request(new Uint8Array(0), { options, procedure: service });
      const alike = router.request(new Uint8Array(0), { options, procedure: service });

      scripted.deliver(sessionRequiredOf(1));
      scripted.deliver(sessionRequiredOf(3));
      await expect(refused).rejects.toMatchObject({
        code: ProtocolCode.SESSION_REQUIRED,
        mayOvertake: false,
      });
      await expect(alike).rejects.toMatchObject({ code: ProtocolCode.SESSION_REQUIRED });

      // never to its connection's session, nor to none, in silence: it fails, and withdraws nothing
      await expect(
        router.request(new Uint8Array(0), { options, procedure: service })
      ).rejects.toMatchObject({
        code: ProtocolCode.SESSION_REQUIRED,
        detail: 'the default credential was withdrawn',
        origin: 'local',
        scope: FailureScope.PROTOCOL,
        side: 'client',
      });

      expect(withdrawn).toEqual([[CredentialScheme.JWT]]);
      expect([router.credential, router.isCredentialWithdrawn]).toEqual([undefined, true]);
      expect(presentedOf(scripted)).toEqual([
        [1, JWT, undefined],
        [3, JWT, undefined],
      ]);
    });

    // spec 9.0 and 13.4
    test('a credentialWithdrawn listener that throws is reported, the listeners after it told, and the call fails as its server refused it', async () => {
      const { deliver, transport } = createScriptedTransport();
      using router = createRouterClient(transport, { credential: JWT });
      const errors = recordErrors(router);
      const failure = new Error('listener bug');
      const heard: CredentialScheme[] = [];

      router.on('credentialWithdrawn', () => {
        throw failure;
      });
      router.on('credentialWithdrawn', (scheme) => {
        heard.push(scheme);
      });

      const refused = router.request(new Uint8Array(0), { options, procedure: service });

      deliver(sessionRequiredOf(1));

      await expect(refused).rejects.toMatchObject({
        code: ProtocolCode.SESSION_REQUIRED,
        origin: 'peer',
      });
      expect(router.isCredentialWithdrawn).toBe(true);
      expect(heard).toEqual([CredentialScheme.JWT]);
      expect(errors).toEqual([failure]);
    });

    // spec 13.4
    test('after a withdrawal, a call that gives its own credential or NONE goes, and a default given again, or none given, ends the withdrawal', async () => {
      const scripted = createScriptedTransport();
      using router = createRouterClient(scripted.transport, { credential: JWT });
      const withdrawn: unknown[][] = [];

      router.on('credentialWithdrawn', (...told) => {
        withdrawn.push(told);
      });

      expect(router.isCredentialWithdrawn).toBe(false);

      const refused = router.request(new Uint8Array(0), { options, procedure: service });

      scripted.deliver(sessionRequiredOf(1));
      await expect(refused).rejects.toMatchObject({ code: ProtocolCode.SESSION_REQUIRED });
      expect(router.isCredentialWithdrawn).toBe(true);

      // its own credential, or none, given: the renewal goes, and the withdrawal stays
      const calls = [RENEWED_JWT, { scheme: CredentialScheme.NONE }].map((credential) => {
        return router.request(new Uint8Array(0), {
          options: { ...options, credential },
          procedure: service,
        });
      });

      scripted.deliver(resultOf(3));
      scripted.deliver(resultOf(5));
      await Promise.all(calls);
      expect(router.isCredentialWithdrawn).toBe(true);

      // a default given again ends it
      router.credential = RENEWED_JWT;
      expect(router.isCredentialWithdrawn).toBe(false);

      const renewed = router.request(new Uint8Array(0), { options, procedure: service });

      scripted.deliver(resultOf(7));
      await renewed;

      // withdrawn again, then none given, in writing: calls present none, and go
      const refusedAgain = router.request(new Uint8Array(0), { options, procedure: service });

      scripted.deliver(sessionRequiredOf(9));
      await expect(refusedAgain).rejects.toMatchObject({ code: ProtocolCode.SESSION_REQUIRED });
      expect(router.isCredentialWithdrawn).toBe(true);
      router.credential = undefined;
      expect(router.isCredentialWithdrawn).toBe(false);

      const anonymous = router.request(new Uint8Array(0), { options, procedure: service });

      scripted.deliver(resultOf(11));
      await anonymous;

      expect(withdrawn).toEqual([[CredentialScheme.JWT], [CredentialScheme.JWT]]);
      expect(presentedOf(scripted)).toEqual([
        [1, JWT, undefined],
        [3, RENEWED_JWT, undefined],
        [5, undefined, undefined],
        [7, RENEWED_JWT, undefined],
        [9, RENEWED_JWT, undefined],
        [11, undefined, undefined],
      ]);
    });

    test('withdraws its default alike when the refusal crossed a relay', async () => {
      const scripted = createScriptedTransport();
      using router = createRouterClient(scripted.transport, { credential: ELSEWHERE });
      const withdrawn: unknown[][] = [];

      router.on('credentialWithdrawn', (...told) => {
        withdrawn.push(told);
      });

      const refused = router.request(new Uint8Array(0), {
        options: { ...options, destinationId: 7 },
        procedure: service,
      });

      scripted.deliver(sessionRequiredOf(1, 1));
      await expect(refused).rejects.toMatchObject({
        code: ProtocolCode.SESSION_REQUIRED,
        origin: 'relayed',
      });

      expect(withdrawn).toEqual([[CredentialScheme.ELSEWHERE]]);
      expect(router.credential).toBeUndefined();
      // the next call that would present it fails alike, before it goes
      await expect(
        router.request(new Uint8Array(0), {
          options: { ...options, destinationId: 7 },
          procedure: service,
        })
      ).rejects.toMatchObject({
        code: ProtocolCode.SESSION_REQUIRED,
        destinationId: 7,
        origin: 'local',
      });
      expect(scripted.sent).toHaveLength(1);
    });

    test('withdraws nothing, and fires nothing, on the refusal of a call that presented a default since given anew', async () => {
      const scripted = createScriptedTransport();
      using router = createRouterClient(scripted.transport, { credential: JWT });
      const withdrawn: unknown[][] = [];

      router.on('credentialWithdrawn', (...told) => {
        withdrawn.push(told);
      });

      const refused = router.request(new Uint8Array(0), { options, procedure: service });

      // renewed while the call was on its way
      router.credential = RENEWED_JWT;
      scripted.deliver(sessionRequiredOf(1));
      await expect(refused).rejects.toMatchObject({ code: ProtocolCode.SESSION_REQUIRED });

      expect(withdrawn).toEqual([]);
      expect(router.credential).toEqual(RENEWED_JWT);
    });

    test('withdraws a default set again to the same bytes by a late refusal, and keeps one given other bytes', async () => {
      const cases: [given: DefaultCredential, isKept: boolean][] = [
        [{ scheme: CredentialScheme.JWT, token: JWT.token }, false],
        [RENEWED_JWT, true],
        [{ carried: ELSEWHERE.carried, scheme: CredentialScheme.ELSEWHERE }, false],
        [{ carried: `${ELSEWHERE.carried}, renewed`, scheme: CredentialScheme.ELSEWHERE }, true],
      ];

      for (const [given, isKept] of cases) {
        const scripted = createScriptedTransport();
        const presented = given.scheme === CredentialScheme.JWT ? JWT : ELSEWHERE;
        using router = createRouterClient(scripted.transport, { credential: presented });
        const withdrawn: unknown[][] = [];

        router.on('credentialWithdrawn', (...told) => {
          withdrawn.push(told);
        });

        const refused = router.request(new Uint8Array(0), { options, procedure: service });

        // set again while the call was on its way: a copy, never the object the call presented
        router.credential = given;
        scripted.deliver(sessionRequiredOf(1));
        await expect(refused).rejects.toMatchObject({ code: ProtocolCode.SESSION_REQUIRED });

        expect(router.credential).toEqual(isKept ? given : undefined);
        expect(withdrawn).toEqual(isKept ? [] : [[given.scheme]]);
      }
    });

    test('withdraws nothing when a call that presented its own credential is refused SESSION_REQUIRED', async () => {
      const scripted = createScriptedTransport();
      using router = createRouterClient(scripted.transport, { credential: JWT });
      const withdrawn: unknown[][] = [];

      router.on('credentialWithdrawn', (...told) => {
        withdrawn.push(told);
      });

      const calls = [RENEWED_JWT, { scheme: CredentialScheme.NONE }].map((credential) => {
        return router.request(new Uint8Array(0), {
          options: { ...options, credential },
          procedure: service,
        });
      });

      scripted.deliver(sessionRequiredOf(1));
      scripted.deliver(sessionRequiredOf(3));

      for (const call of calls) {
        await expect(call).rejects.toMatchObject({ code: ProtocolCode.SESSION_REQUIRED });
      }

      expect(withdrawn).toEqual([]);
      expect(router.credential).toEqual(JWT);
    });

    test('withdraws nothing when SESSION_REQUIRED ends an answered subscription', async () => {
      const scripted = createScriptedTransport();
      using router = createRouterClient(scripted.transport, { credential: JWT });
      const withdrawn: unknown[][] = [];
      const dropped: unknown[] = [];
      const notification: INotificationLike = {
        ...notificationOf([]),
        drop: (failure) => {
          dropped.push(failure?.code);
        },
      };

      router.on('credentialWithdrawn', (...told) => {
        withdrawn.push(told);
      });
      await router.registerNotification(notification);

      const subscribing = router.request(new Uint8Array(0), {
        options,
        procedure: service,
        subscribes: notification,
      });

      scripted.deliver(resultOf(1));
      await subscribing;
      // the server ended the credential's session, which the application may have ended
      scripted.deliver(sessionRequiredOf(1));

      expect(withdrawn).toEqual([]);
      expect(router.credential).toEqual(JWT);
      // * dropped by the failure that ended it, alone
      expect(dropped).toEqual([ProtocolCode.SESSION_REQUIRED]);
      expect(router.hasNotification(notification)).toBe(false);
    });

    test('withdraws nothing when SESSION_REQUIRED that ends a subscription overtakes its result, the call failing with it marked', async () => {
      const scripted = createScriptedTransport();
      using router = createRouterClient(scripted.transport, { credential: JWT });
      const errors = recordErrors(router);
      const withdrawn: unknown[][] = [];
      const notification = notificationOf([]);

      router.on('credentialWithdrawn', (...told) => {
        withdrawn.push(told);
      });
      await router.registerNotification(notification);

      const subscribing = router.request(new Uint8Array(0), {
        options,
        procedure: service,
        subscribes: notification,
      });

      // the server answered, then ended the subscription; a listen's batch brought the end first
      scripted.emitter.emit('message', {
        data: envelopeOf(sessionRequiredOf(1)),
        mayOvertake: true,
      });
      await expect(subscribing).rejects.toMatchObject({
        code: ProtocolCode.SESSION_REQUIRED,
        mayOvertake: true,
      });
      scripted.deliver(resultOf(1));

      expect(withdrawn).toEqual([]);
      expect(router.credential).toEqual(JWT);
      expect(codesOf(errors)).toEqual([ProtocolCode.CALL_UNKNOWN]);
    });

    test('fails an ELSEWHERE over a transport that carries none before it goes, or over a WebSocket whose upgrade carried other bytes, DESTINATION_UNREACHABLE: nothing sent, the default kept, no event', async () => {
      const scripted = createScriptedTransport({ carries: CARRIES_NONE });
      using router = createRouterClient(scripted.transport, { credential: ELSEWHERE });
      const withdrawn: unknown[][] = [];
      const errors = recordErrors(router);

      router.on('credentialWithdrawn', (...told) => {
        withdrawn.push(told);
      });

      // its default, or a call's own
      for (const credential of [undefined, RENEWED_ELSEWHERE]) {
        await expect(
          router.request(new Uint8Array(0), {
            options: { ...options, credential },
            procedure: service,
          })
        ).rejects.toMatchObject({
          code: ProtocolCode.DESTINATION_UNREACHABLE,
          origin: 'local',
          side: 'client',
        });
      }

      // a JWT is carried in its block, whatever the transport carries beside it
      const jwt = router.request(new Uint8Array(0), {
        options: { ...options, credential: JWT },
        procedure: service,
      });

      scripted.deliver(resultOf(1));
      await jwt;

      expect(presentedOf(scripted)).toEqual([[1, JWT, undefined]]);
      expect(router.credential).toEqual(ELSEWHERE);
      expect(withdrawn).toEqual([]);
      expect(errors).toEqual([]);

      // a WebSocket's upgrade carried one credential: an ELSEWHERE with other bytes fails, its
      // detail naming no credential, and one with the same bytes goes
      const upgraded = createScriptedTransport({
        carries: (credential) => {
          return credential === 'Interop sub=bob';
        },
      });
      using overUpgrade = createRouterClient(upgraded.transport, { credential: ELSEWHERE });
      const upgradedErrors = recordErrors(overUpgrade);
      const refused = await overUpgrade
        .request(new Uint8Array(0), { options, procedure: service })
        .catch((reason: unknown) => {
          return reason as FailureError;
        });

      expect(refused).toMatchObject({
        code: ProtocolCode.DESTINATION_UNREACHABLE,
        detail:
          'its transport does not carry the credential ELSEWHERE stands for beside an envelope: none, or another',
        origin: 'local',
      });
      expect(JSON.stringify(refused)).not.toContain(ELSEWHERE.carried);

      const carried = overUpgrade.request(new Uint8Array(0), {
        options: {
          ...options,
          credential: { carried: 'Interop sub=bob', scheme: CredentialScheme.ELSEWHERE },
        },
        procedure: service,
      });

      upgraded.deliver(resultOf(1));
      await carried;

      expect(presentedOf(upgraded)).toEqual([
        [1, { scheme: CredentialScheme.ELSEWHERE }, 'Interop sub=bob'],
      ]);
      expect(upgradedErrors).toEqual([]);
    });

    test('fails a JWT or an ELSEWHERE over a transport not secure before it goes, DESTINATION_UNREACHABLE, where a call presenting none or OPAQUE goes', async () => {
      const scripted = createScriptedTransport({ isSecure: false });
      using router = createRouterClient(scripted.transport, { credential: JWT });

      for (const credential of [undefined, ELSEWHERE]) {
        await expect(
          router.request(new Uint8Array(0), {
            options: { ...options, credential },
            procedure: service,
          })
        ).rejects.toMatchObject({ code: ProtocolCode.DESTINATION_UNREACHABLE, origin: 'local' });
      }

      scripted.deliver(resultOf(99, { credential: OPAQUE }));

      const calls = [{ scheme: CredentialScheme.NONE }, { scheme: CredentialScheme.OPAQUE }].map(
        (credential) => {
          return router.request(new Uint8Array(0), {
            options: { ...options, credential },
            procedure: service,
          });
        }
      );

      scripted.deliver(resultOf(1));
      scripted.deliver(resultOf(3));
      await Promise.all(calls);

      expect(presentedOf(scripted)).toEqual([
        [1, undefined, undefined],
        [3, OPAQUE, undefined],
      ]);
      expect(router.credential).toEqual(JWT);
    });

    // debugging 9.3, 9.6: the call started, so what refuses it ends it
    test('fails a call with what its transport throws as it is asked what the call needs, nothing sent, and asks nothing of one that presents none', async () => {
      const broken = (): never => {
        throw new Error('the transport broke');
      };
      const none = { scheme: CredentialScheme.NONE } as const;

      for (const { carries = true, credential, member, outcome } of [
        { credential: none, member: 'carries' },
        { credential: none, member: 'isSecure' },
        { credential: JWT, member: 'carries' },
        { credential: JWT, member: 'isSecure', outcome: { message: 'the transport broke' } },
        { credential: ELSEWHERE, member: 'carries', outcome: { message: 'the transport broke' } },
        { credential: ELSEWHERE, member: 'isSecure', outcome: { message: 'the transport broke' } },
        // refused already, so asked no more
        {
          carries: false,
          credential: ELSEWHERE,
          member: 'isSecure',
          outcome: { code: ProtocolCode.DESTINATION_UNREACHABLE },
        },
      ] as readonly {
        carries?: boolean;
        credential: RequestCredential;
        member: 'carries' | 'isSecure';
        outcome?: Record<string, unknown>;
      }[]) {
        const scripted = createScriptedTransport({
          carries: () => {
            return carries;
          },
        });
        using router = createRouterClient(
          // * isSecure throws as it is read, carries as it is called
          Object.create(scripted.transport, {
            [member]: member === 'isSecure' ? { get: broken } : { value: broken },
          }) as typeof scripted.transport
        );
        const errors = recordErrors(router);
        const call = router.request(new Uint8Array(0), {
          options: { ...options, credential },
          procedure: service,
        });
        const label = `${member}, scheme ${String(credential.scheme)}`;

        if (outcome === undefined) {
          scripted.deliver(resultOf(1));
          await call;
        } else {
          await expect(call, label).rejects.toMatchObject(outcome);
        }

        expect(scripted.sent, label).toHaveLength(outcome === undefined ? 1 : 0);
        expect(errors, label).toEqual([]);
      }
    });
  });

  test.describe('notifications', () => {
    test('triggers the notification whose subscription opened their call, one ahead of its result included', async () => {
      const { deliver, transport } = createScriptedTransport();
      using router = createRouterClient(transport);
      const triggered: Uint8Array[] = [];
      const activity: string[] = [];
      const notification = notificationOf(triggered);

      router.on('activity', (what) => {
        activity.push(what);
      });

      await router.registerNotification(notification);

      expect(router.hasNotification(notification)).toBe(true);
      // another of the same procedure is not it
      expect(router.hasNotification(notificationOf([]))).toBe(false);

      const subscribing = router.request(new Uint8Array(0), {
        options,
        procedure: service,
        subscribes: notification,
      });

      await sleep(0);
      // the notification that doubles its result, in the same read: the call is bound already
      deliver(notificationEnvelopeOf(1, Uint8Array.of(5)));
      deliver(resultOf(1));
      await subscribing;
      deliver(notificationEnvelopeOf(1, Uint8Array.of(6)));

      expect(triggered).toEqual([Uint8Array.of(5), Uint8Array.of(6)]);
      expect(activity).toEqual(['request', 'notification', 'response', 'notification']);

      await router.unregisterNotification(notification);

      expect(router.hasNotification(notification)).toBe(false);
    });

    test('a notification that came before its subscription ended is heard by its callbacks alone', async () => {
      for (const { first, way } of [
        { first: ['a'], way: 'ended' },
        { first: ['a'], way: 'replaced' },
        { first: [], way: 'left' },
      ]) {
        const { deliver, emitter, transport } = createScriptedTransport();
        using router = createRouterClient(transport);
        const errors = recordErrors(router);
        const { decode, encode } = PAYLOAD_CODECS.text;
        const notification = createServiceManager(router).getNotification(service, {
          serializer: { decode, decodeNotification: decode, encode },
        });
        const register = async (callId: number, heard: string[]) => {
          const registering = notification('', (payload) => {
            heard.push(payload);
          });

          await sleep(0);
          deliver(resultOf(callId));

          return registering;
        };
        const before: string[] = [];
        const after: string[] = [];
        const last = await register(1, before);
        const leaving = way === 'left' ? last.unregister() : undefined;

        deliver(notificationEnvelopeOf(1, new Uint8Array(encode('a'))));

        if (way === 'ended') {
          deliver(sessionRequiredOf(1));
        } else if (way === 'replaced') {
          emitter.emit('reconnect');
        }

        await leaving;
        await register(3, after);
        deliver(notificationEnvelopeOf(3, new Uint8Array(encode('b'))));

        expect(before, way).toEqual(first);
        expect(after, way).toEqual(['b']);
        expect(errors, way).toEqual([]);
      }
    });

    test('a callback that joins a subscription made by hand hears it, though the one before was left or refused', async () => {
      for (const way of ['left', 'refused']) {
        const { deliver, sent, transport } = createScriptedTransport();
        using router = createRouterClient(transport);
        const { decode, encode } = PAYLOAD_CODECS.text;
        const notification = createServiceManager(router).getNotification(service, {
          serializer: { decode, decodeNotification: decode, encode },
        });
        const heard: string[] = [];
        const registering = notification('', noop);

        await requestSent(sent, 1);

        if (way === 'left') {
          deliver(resultOf(1));
          await (await registering).unregister();
        } else {
          deliver(sessionRequiredOf(1));
          await expect(registering).rejects.toBeInstanceOf(FailureError);
        }

        await router.registerNotification(notification);

        const asking = router.request(new Uint8Array(), {
          options,
          procedure: service,
          subscribes: notification,
        });

        await requestSent(sent, 3);
        deliver(resultOf(3));
        await asking;
        // what was asked for by hand is not known to the notification
        await expect(notification('', noop)).rejects.toThrow(DifferentRequestError);
        await notification(
          '',
          (payload) => {
            heard.push(payload);
          },
          { joinExisting: true }
        );
        deliver(notificationEnvelopeOf(3, new Uint8Array(encode('a'))));

        expect(heard, way).toEqual(['a']);
      }
    });

    test('a notification that came between an answer and an end is heard though its registration fails', async () => {
      for (const way of ['ended', 'replaced', 'unread']) {
        const { deliver, emitter, sent, transport } = createScriptedTransport();
        using router = createRouterClient(transport);
        const { decode, encode } = PAYLOAD_CODECS.text;
        const heard: string[] = [];
        const registering = createServiceManager(router).getNotification(service, {
          serializer: { decode, decodeNotification: decode, encode },
        })('', (payload) => {
          heard.push(payload);
        });

        await requestSent(sent, 1);
        // in one turn, so its registration learns of its answer once its subscription ended. No UTF-8,
        // which its copy does not read, its registration ends it
        deliver(resultOf(1, way === 'unread' ? { payload: Uint8Array.of(0xff) } : {}));
        deliver(notificationEnvelopeOf(1, new Uint8Array(encode('a'))));

        if (way === 'ended') {
          deliver(sessionRequiredOf(1));
        } else if (way === 'replaced') {
          emitter.emit('reconnect');
        }

        await expect(registering, way).rejects.toBeInstanceOf(
          way === 'unread' ? FailureError : DisconnectError
        );
        expect(heard, way).toEqual(['a']);
      }
    });

    test('a subscribing request queued as its connection is replaced fails as disconnected', async () => {
      const { emitter, sent, transport } = createScriptedTransport();
      using router = createRouterClient(transport);
      const notification = notificationOf([]);

      await router.registerNotification(notification);

      const asking = router.request(new Uint8Array(), {
        options,
        procedure: service,
        subscribes: notification,
      });
      // sent as it is made, on the connection it was made on
      const before = sent.length;

      emitter.emit('reconnect');

      await expect(asking).rejects.toBeInstanceOf(DisconnectError);
      expect(before).toBe(1);
      expect(sent).toHaveLength(before);
      expect(router.hasNotification(notification)).toBe(false);
    });

    // what the side does today, an open row of docs/support.md: made within a telling, its turn comes later
    test("a subscribing call whose connection closes before its turn is refused as a programmer's error and not counted", async () => {
      const metricsRegistry = createMetricsRegistry();
      const { emitter, sent, transport } = createScriptedTransport();
      using router = createRouterClient(transport, { metricsRegistry });
      const notification = notificationOf([]);
      let asking: Promise<unknown> | undefined;

      await router.registerNotification(notification);
      router.on('error', () => {
        asking = router.request(new Uint8Array(), {
          options,
          procedure: service,
          subscribes: notification,
        });
        // heard as it ends, behind the turn it waits for
        asking.catch(noop);
        emitter.emit('close', false, false);
      });
      router.report(new Error('what its application hears'));

      await expect(asking).rejects.toBeInstanceOf(ProgrammerError);
      expect(sent).toEqual([]);
      expect(countedOf(metricsRegistry)).toEqual([]);
    });

    // debugging 9.3: its router does not hold it as the call is taken, and no connection closed
    test("a subscribing call made once its notification was let go of by hand is refused as a programmer's error and counts nothing", async () => {
      const metricsRegistry = createMetricsRegistry();
      const { sent, transport } = createScriptedTransport();
      using router = createRouterClient(transport, { metricsRegistry });
      const notification = notificationOf([]);
      let asking: Promise<unknown> | undefined;

      await router.registerNotification(notification);
      router.on('error', () => {
        void router.unregisterNotification(notification);
        asking = router.request(new Uint8Array(), {
          options,
          procedure: service,
          subscribes: notification,
        });
        // heard as it ends, behind the turn it waits for
        asking.catch(noop);
      });
      router.report(new Error('what its application hears'));

      await expect(asking).rejects.toBeInstanceOf(ProgrammerError);
      expect(sent).toEqual([]);
      expect(countedOf(metricsRegistry)).toEqual([]);
    });

    // an open row of docs/support.md: the Rust side sends nothing
    test('a subscribing call whose notification is let go of by hand right behind it goes and is cancelled', async () => {
      const metricsRegistry = createMetricsRegistry();
      const { sent, transport } = createScriptedTransport();
      using router = createRouterClient(transport, { metricsRegistry });
      const notification = notificationOf([]);

      await router.registerNotification(notification);

      const asking = router.request(new Uint8Array(), {
        options,
        procedure: service,
        subscribes: notification,
      });

      void router.unregisterNotification(notification);

      await expect(asking).rejects.toBeInstanceOf(CancelError);
      expect(
        sent.map((envelope) => {
          return envelope?.kind;
        })
      ).toEqual([EnvelopeKind.REQUEST, EnvelopeKind.CANCEL]);
      expect(
        countedOf(metricsRegistry).filter((line) => {
          return line.startsWith('bead_client_call_handled_total');
        })
      ).toEqual([
        'bead_client_call_handled_total{rpc_method="_OTHER",error_type="cancelled",rpc_status_code="cancelled"} 1',
      ]);
    });

    test('a registration whose connection is replaced as it asks opens no subscription on the next', async () => {
      const { emitter, sent, transport } = createScriptedTransport();
      using router = createRouterClient(transport);
      const { decode, encode } = PAYLOAD_CODECS.text;
      const registering = createServiceManager(router).getNotification(service, {
        serializer: {
          decode,
          decodeNotification: decode,
          encode,
        },
      })('', noop, {
        // read as the call is made, past the last look at whether its notification was dropped
        get timeout() {
          emitter.emit('reconnect');

          return undefined;
        },
      });

      await expect(registering).rejects.toBeInstanceOf(DisconnectError);
      expect(sent).toEqual([]);
    });

    test('a request that subscribes says it opens a subscription, and an ordinary one does not', async () => {
      const { deliver, sent, transport } = createScriptedTransport();
      using router = createRouterClient(transport);
      const notification = notificationOf([]);

      await router.registerNotification(notification);

      const subscribing = router.request(new Uint8Array(0), {
        options,
        procedure: service,
        subscribes: notification,
      });
      const ordinary = router.request(new Uint8Array(0), { options, procedure: service });

      await sleep(0);
      deliver(resultOf(1));
      deliver(resultOf(3));
      await Promise.all([subscribing, ordinary]);

      expect(
        sent.map((envelope) => {
          return envelope?.kind === EnvelopeKind.REQUEST
            ? envelope.header.opensSubscription
            : envelope?.kind;
        })
      ).toEqual([true, undefined]);
    });

    test('an ordinary request to the procedure never moves the subscription', async () => {
      const { deliver, transport } = createScriptedTransport();
      using router = createRouterClient(transport);
      const triggered: Uint8Array[] = [];
      const notification = notificationOf(triggered);

      await router.registerNotification(notification);

      const subscribing = router.request(new Uint8Array(0), {
        options,
        procedure: service,
        subscribes: notification,
      });

      deliver(resultOf(1));
      await subscribing;

      const ordinary = router.request(new Uint8Array(0), { options, procedure: service });

      deliver(resultOf(3));
      await ordinary;
      deliver(notificationEnvelopeOf(1));

      expect(triggered).toEqual([Uint8Array.of(5)]);
    });

    test('a subscription refused lets go of its call id; one that times out is cancelled, its call id reserved a while', async () => {
      const clock = createTestClock();
      const { deliver, sent, transport } = createScriptedTransport({ clock });
      using router = createRouterClient(transport, { clock });
      const errors = recordErrors(router);
      const triggered: Uint8Array[] = [];
      const notification = notificationOf(triggered);

      await router.registerNotification(notification);

      const refused = router.request(new Uint8Array(0), {
        options,
        procedure: service,
        subscribes: notification,
      });

      deliver({
        failure: SERVER_FAILURES.accessDenied,
        header: { callId: 1, kind: EnvelopeKind.FAILURE },
        kind: EnvelopeKind.FAILURE,
      });
      await expect(refused).rejects.toMatchObject({ code: ProtocolCode.ACCESS_DENIED });

      const failing = router
        .request(new Uint8Array(0), {
          options: { timeout: 10 },
          procedure: service,
          subscribes: notification,
        })
        .catch((reason: unknown) => {
          return reason;
        });

      await sleep(0);

      // the call's own, past which it times out
      expect(delaysOn(clock)).toEqual([10]);

      clock.runToLast();

      expect(await failing).toBeInstanceOf(TimeoutError);

      deliver(notificationEnvelopeOf(1));
      deliver(notificationEnvelopeOf(3));

      expect(triggered).toEqual([]);
      expect(codesOf(errors)).toEqual([ProtocolCode.SUBSCRIPTION_UNKNOWN]);
      expect(
        sent.map((envelope) => {
          return [envelope?.kind, envelope?.header.callId];
        })
      ).toEqual([
        [EnvelopeKind.REQUEST, 1],
        [EnvelopeKind.REQUEST, 3],
        [EnvelopeKind.CANCEL, 3],
      ]);
      // reserved as long as the call was given, then free
      expect(delaysOn(clock)).toEqual([10]);

      clock.runToLast();
      deliver(notificationEnvelopeOf(3));

      expect(codesOf(errors)).toEqual([
        ProtocolCode.SUBSCRIPTION_UNKNOWN,
        ProtocolCode.SUBSCRIPTION_UNKNOWN,
      ]);
    });

    test('binds no notification the router does not hold for the procedure', async () => {
      const { sent, transport } = createScriptedTransport();
      using router = createRouterClient(transport);
      const held = notificationOf([]);

      await expect(
        router.request(new Uint8Array(0), { options, procedure: service, subscribes: held })
      ).rejects.toBeInstanceOf(ProgrammerError);

      await router.registerNotification(held);

      await expect(
        router.request(new Uint8Array(0), {
          options,
          procedure: service,
          subscribes: notificationOf([]),
        })
      ).rejects.toBeInstanceOf(ProgrammerError);
      await expect(
        router.request(new Uint8Array(0), {
          options,
          procedure: { ...service, procedureId: 9 },
          subscribes: held,
        })
      ).rejects.toBeInstanceOf(ProgrammerError);
      expect(sent).toEqual([]);
    });

    // spec 11.7, 12.9.2 and 12.9.3
    test('keeps the call id of a subscription let go of a while, silent on what comes under it, then reports it', async () => {
      const clock = createTestClock();
      const { deliver, transport } = createScriptedTransport({ clock });
      using router = createRouterClient(transport, { clock });
      const errors = recordErrors(router);
      const notification = notificationOf([]);
      const ending: OutgoingEnvelope = {
        failure: SERVER_FAILURES.sessionRequired,
        header: { callId: 1, credential: ENDED, kind: EnvelopeKind.FAILURE },
        kind: EnvelopeKind.FAILURE,
      };

      await router.registerNotification(notification);

      const subscribing = router.request(new Uint8Array(0), {
        options: { timeout: 20 },
        procedure: service,
        subscribes: notification,
      });

      deliver(resultOf(1, { credential: OPAQUE }));
      await subscribing;
      await router.unregisterNotification(notification);

      // on its way when it was let go of: dropped in silence, and so is the failure that ends it,
      // whose end of session is learned all the same
      deliver(notificationEnvelopeOf(1));
      deliver(ending);

      expect(errors).toEqual([]);
      expect(router.sessionToken).toBeUndefined();
      // kept as long as the subscription's call was given
      expect(delaysOn(clock)).toEqual([20]);

      clock.runToLast();
      deliver(notificationEnvelopeOf(1));
      deliver(ending);

      expect(codesOf(errors)).toEqual([
        ProtocolCode.SUBSCRIPTION_UNKNOWN,
        ProtocolCode.CALL_UNKNOWN,
      ]);
    });

    test('a subscription that waits without end, let go of, is cancelled and its call id reserved 5 s, or until the connection closes', async () => {
      const clock = createTestClock();
      const { close, deliver, sent, transport } = createScriptedTransport({ clock });
      using router = createRouterClient(transport, { clock });
      const errors = recordErrors(router);
      const notification = notificationOf([]);

      await router.registerNotification(notification);

      const subscribing = router.request(new Uint8Array(0), {
        options: { timeout: Infinity },
        procedure: service,
        subscribes: notification,
      });

      deliver(resultOf(1));
      await subscribing;

      const { armed } = await timersUntil(clock, () => {
        return router.unregisterNotification(notification);
      });

      deliver(notificationEnvelopeOf(1));

      expect(
        armed.map(({ delay }) => {
          return delay;
        })
      ).toEqual([5_000]);
      expect(errors).toEqual([]);

      close();
      deliver(notificationEnvelopeOf(1));

      expect(codesOf(errors)).toEqual([ProtocolCode.SUBSCRIPTION_UNKNOWN]);
      expect(
        sent.map((envelope) => {
          return [envelope?.kind, envelope?.header.callId];
        })
      ).toEqual([
        [EnvelopeKind.REQUEST, 1],
        [EnvelopeKind.CANCEL, 1],
      ]);
    });

    test('a notification let go of is cancelled, unless its subscription was taken away already, and only when bound', async () => {
      const { deliver, sent, transport } = createScriptedTransport();
      using router = createRouterClient(transport);
      const errors = recordErrors(router);
      const notification = notificationOf([]);
      const subscribe = async (callId: number) => {
        await router.registerNotification(notification);

        const subscribing = router.request(new Uint8Array(0), {
          options,
          procedure: service,
          subscribes: notification,
        });

        deliver(resultOf(callId));
        await subscribing;
      };

      await subscribe(1);
      await router.unregisterNotification(notification);
      await subscribe(3);
      await router.unregisterNotification(notification, { cancel: false });
      // registered but bound to no call, and another's of the same procedure
      await router.registerNotification(notification);
      await router.unregisterNotification(notification);
      await router.unregisterNotification(notificationOf([]));
      // what was on its way to either call id says nothing
      deliver(notificationEnvelopeOf(1));
      deliver(notificationEnvelopeOf(3));

      expect(
        sent.map((envelope) => {
          return [envelope?.kind, envelope?.header.callId];
        })
      ).toEqual([
        [EnvelopeKind.REQUEST, 1],
        [EnvelopeKind.CANCEL, 1],
        [EnvelopeKind.REQUEST, 3],
      ]);
      expect(errors).toEqual([]);
    });

    test('a second subscription of the same notification cancels the call of the first', async () => {
      const { deliver, sent, transport } = createScriptedTransport();
      using router = createRouterClient(transport);
      const errors = recordErrors(router);
      const triggered: Uint8Array[] = [];
      const notification = notificationOf(triggered);

      await router.registerNotification(notification);

      for (const callId of [1, 3]) {
        const subscribing = router.request(new Uint8Array(0), {
          options,
          procedure: service,
          subscribes: notification,
        });

        deliver(resultOf(callId));
        await subscribing;
      }

      deliver(notificationEnvelopeOf(1));
      deliver(notificationEnvelopeOf(3));

      expect(triggered).toEqual([Uint8Array.of(5)]);
      expect(errors).toEqual([]);
      // the server is told before the second goes out, so the second is the one it keeps
      expect(
        sent.map((envelope) => {
          return [envelope?.kind, envelope?.header.callId];
        })
      ).toEqual([
        [EnvelopeKind.REQUEST, 1],
        [EnvelopeKind.CANCEL, 1],
        [EnvelopeKind.REQUEST, 3],
      ]);
    });

    test('takes away only the notification that asks, not another of its procedure', async () => {
      const { deliver, transport } = createScriptedTransport();
      using router = createRouterClient(transport);
      const triggered: Uint8Array[] = [];
      const held = notificationOf(triggered);

      await router.registerNotification(held);

      const subscribing = router.request(new Uint8Array(0), {
        options,
        procedure: service,
        subscribes: held,
      });

      deliver(resultOf(1));
      await subscribing;
      await router.unregisterNotification(notificationOf([]));
      deliver(notificationEnvelopeOf(1));

      expect(router.hasNotification(held)).toBe(true);
      expect(triggered).toEqual([Uint8Array.of(5)]);
    });

    // spec 11.7 and 12.9.3
    test('reports a notification under no subscription, and one whose callback throws', async () => {
      const { deliver, transport } = createScriptedTransport();
      using router = createRouterClient(transport);
      const errors = recordErrors(router);
      const activity: string[] = [];
      const failure = new Error('callback failed');
      const throwing: INotificationLike = {
        ...service,
        trigger: () => {
          throw failure;
        },
      };

      router.on('activity', (what) => {
        activity.push(what);
      });
      deliver(notificationEnvelopeOf(1));
      await router.registerNotification(throwing);

      const subscribing = router.request(new Uint8Array(0), {
        options,
        procedure: service,
        subscribes: throwing,
      });

      deliver(resultOf(1));
      await subscribing;
      deliver(notificationEnvelopeOf(1));

      expect(codesOf(errors)).toEqual([ProtocolCode.SUBSCRIPTION_UNKNOWN, 'callback failed']);
      expect((errors[0] as FailureError).detail).toBe('no subscription under call 1');
      // the first has no subscription; the second reached its own, whatever its trigger threw
      expect(
        activity.filter((what) => {
          return what === 'notification';
        })
      ).toEqual(['notification']);
    });

    // spec 10.3, 12.9.2
    test('a failure after its result ends the subscription: no call unknown, the notification told, the next registration asks anew', async () => {
      const { deliver, sent, transport } = createScriptedTransport();
      using router = createRouterClient(transport);
      const errors = recordErrors(router);
      const triggered: Uint8Array[] = [];
      const dropped: (number | undefined)[] = [];
      const notification: INotificationLike = {
        ...notificationOf(triggered),
        drop: (failure) => {
          dropped.push(failure?.code);
        },
      };

      await router.registerNotification(notification);

      const subscribing = router.request(new Uint8Array(0), {
        options,
        procedure: service,
        subscribes: notification,
      });

      deliver(resultOf(1, { credential: OPAQUE }));
      await subscribing;
      // the session ended: the server ends the subscription, and announces the end
      deliver({
        failure: SERVER_FAILURES.sessionRequired,
        header: { callId: 1, credential: ENDED, kind: EnvelopeKind.FAILURE },
        kind: EnvelopeKind.FAILURE,
      });
      // one on its way behind it is dropped in silence
      deliver(notificationEnvelopeOf(1));

      expect(errors).toEqual([]);
      // told what ended it
      expect(dropped).toEqual([ProtocolCode.SESSION_REQUIRED]);
      expect(triggered).toEqual([]);
      expect(router.sessionToken).toBeUndefined();
      expect(router.hasNotification(notification)).toBe(false);

      // registered again, it subscribes with a request of its own
      await router.registerNotification(notification);

      const again = router.request(new Uint8Array(0), {
        options,
        procedure: service,
        subscribes: notification,
      });

      deliver(resultOf(3));
      await again;
      deliver(notificationEnvelopeOf(3));

      expect(triggered).toEqual([Uint8Array.of(5)]);
      expect(
        sent.map((envelope) => {
          return [envelope?.kind, envelope?.header.callId];
        })
      ).toEqual([
        [EnvelopeKind.REQUEST, 1],
        [EnvelopeKind.REQUEST, 3],
      ]);

      // a failure on no subscription answers nothing
      deliver({
        failure: SERVER_FAILURES.sessionRequired,
        header: { callId: 9, kind: EnvelopeKind.FAILURE },
        kind: EnvelopeKind.FAILURE,
      });

      expect(codesOf(errors)).toEqual([ProtocolCode.CALL_UNKNOWN]);
    });

    test('a drop that throws when a failure ends its subscription is reported', async () => {
      const { deliver, transport } = createScriptedTransport();
      using router = createRouterClient(transport);
      const errors = recordErrors(router);
      const failure = new Error('drop bug');
      const notification: INotificationLike = {
        ...notificationOf([]),
        drop: () => {
          throw failure;
        },
      };

      await router.registerNotification(notification);

      const subscribing = router.request(new Uint8Array(0), {
        options,
        procedure: service,
        subscribes: notification,
      });

      deliver(resultOf(1));
      await subscribing;
      deliver({
        failure: SERVER_FAILURES.sessionRequired,
        header: { callId: 1, kind: EnvelopeKind.FAILURE },
        kind: EnvelopeKind.FAILURE,
      });

      expect(errors).toEqual([failure]);
    });

    test('refuses a second notification for one procedure', async () => {
      using router = createRouterClient(createScriptedTransport().transport);

      await router.registerNotification(notificationOf([]));

      await expect(router.registerNotification(notificationOf([]))).rejects.toBeInstanceOf(
        ProgrammerError
      );
    });

    test('cannot notify, nor subscribe a connection: only a server does', async () => {
      using router = createRouterClient(createScriptedTransport().transport);

      await expect(router.notify(new Uint8Array(0), { procedure: service })).rejects.toBeInstanceOf(
        ProgrammerError
      );
      expect(() => {
        return router.subscribe({ connectionHandle: 'server', header: requestHeaderOf(2) });
      }).toThrow(ProgrammerError);
    });

    // spec 11.7.3
    test('forgets each notification when its connection closes, is replaced, or it is disposed, and tells it', async () => {
      const { close, deliver, emitter, transport } = createScriptedTransport();
      const router = createRouterClient(transport);
      const errors = recordErrors(router);
      const dropped: unknown[][] = [];
      const named = (procedureName: string): INotificationLike => {
        return {
          ...service,
          // * with no failure: its connection, not the server, ended it
          drop: (failure) => {
            dropped.push([procedureName, failure]);
          },
          procedureName,
          trigger: () => {
            return Promise.resolve([]);
          },
        };
      };

      const closed = named('closed');
      const disposed = named('disposed');

      await router.registerNotification(closed);

      const subscribing = router.request(new Uint8Array(0), {
        options,
        procedure: service,
        subscribes: closed,
      });

      deliver(resultOf(1));
      await subscribing;
      close();

      expect(dropped).toEqual([['closed', undefined]]);
      expect(router.hasNotification(closed)).toBe(false);

      // nothing is bound any more: what comes under the old call id is reported
      deliver(notificationEnvelopeOf(1));

      expect(codesOf(errors)).toEqual([ProtocolCode.SUBSCRIPTION_UNKNOWN]);

      const replaced = named('replaced');

      await router.registerNotification(replaced);
      emitter.emit('reconnect');
      expect(router.hasNotification(replaced)).toBe(false);
      await router.registerNotification(disposed);
      router[Symbol.dispose]();

      expect(dropped).toEqual([
        ['closed', undefined],
        ['replaced', undefined],
        ['disposed', undefined],
      ]);
      expect(router.hasNotification(disposed)).toBe(false);
    });

    test('clears the timers of its reservations with the connection', async () => {
      const clock = createTestClock();
      const { close, deliver, transport } = createScriptedTransport({ clock });
      using router = createRouterClient(transport, { clock });
      const notification = notificationOf([]);

      await router.registerNotification(notification);

      const subscribing = router.request(new Uint8Array(0), {
        options: { timeout: 20 },
        procedure: service,
        subscribes: notification,
      });

      deliver(resultOf(1));
      await subscribing;

      const { armed, cleared } = await timersUntil(clock, async () => {
        await router.unregisterNotification(notification);
        close();
      });

      expect(armed).toHaveLength(1);
      expect(cleared).toContain(armed[0]?.handle);
      expect(clock.countTimers()).toBe(0);
    });

    test('drops every notification though one of them throws, and keeps what a drop registers again', async () => {
      const { close, transport } = createScriptedTransport();
      using router = createRouterClient(transport);
      const errors = recordErrors(router);
      const failure = new Error('drop bug');
      const again: INotificationLike = notificationOf([]);

      await router.registerNotification({
        ...service,
        drop: () => {
          throw failure;
        },
        trigger: () => {
          return Promise.resolve([]);
        },
      });
      const reregistering: INotificationLike = {
        ...service,
        drop: () => {
          void router.registerNotification(again);
        },
        procedureId: 7,
        trigger: () => {
          return Promise.resolve([]);
        },
      };

      await router.registerNotification(reregistering);

      close();
      // what a drop registers again is taken in a later turn (spec 9.0)
      expect(router.hasNotification(again)).toBe(false);
      await sleep(0);

      expect(errors).toEqual([failure]);
      expect(router.hasNotification(again)).toBe(true);
      expect(router.hasNotification(reregistering)).toBe(false);
    });
  });

  test.describe('paced subscriptions', () => {
    /**
     * A notification with `window`, whose callbacks settle when the test says: each trigger waits
     * on the next entry of `settle`, and settles as what it is given.
     */
    const createPaced = (window: number | undefined) => {
      const scripted = createScriptedTransport();
      const router = createRouterClient(scripted.transport);
      const errors = recordErrors(router);
      const triggered: number[] = [];
      const settle: ((settled: PromiseSettledResult<unknown>[]) => void)[] = [];
      const notification: INotificationLike = {
        ...service,
        trigger: (payload) => {
          const { promise, resolve } = Promise.withResolvers<PromiseSettledResult<unknown>[]>();

          triggered.push(payload[0] ?? 0);
          settle.push(resolve);

          return promise;
        },
        window,
      };

      const subscribe = async () => {
        await router.registerNotification(notification);

        const subscribing = router.request(new Uint8Array(0), {
          options,
          procedure: service,
          subscribes: notification,
        });

        await sleep(0);

        // wrapped, so awaiting the request waits for its result
        return { subscribing };
      };

      /** The credits sent, as their ends, each saying it counts notifications. */
      const creditsOf = () => {
        return scripted.sent.flatMap((envelope) => {
          if (envelope?.kind !== EnvelopeKind.CREDIT) {
            return [];
          }

          return [envelope.header.paced === true ? envelope.header.creditEnd : undefined];
        });
      };

      /** Settles the callbacks of the notification triggered `index`th, as fulfilled. */
      const done = async (index: number) => {
        settle[index]?.([{ status: 'fulfilled', value: undefined }]);
        await sleep(0);
      };

      return {
        ...scripted,
        creditsOf,
        done,
        errors,
        notification,
        router,
        settle,
        subscribe,
        triggered,
      };
    };

    // spec 11.11
    test('asks for its subscription paced, and credits each notification once its callbacks settled', async () => {
      const { creditsOf, deliver, done, errors, router, sent, subscribe, triggered } =
        createPaced(1);

      using _router = router;

      const { subscribing } = await subscribe();

      deliver(resultOf(1));
      await subscribing;

      expect(sent[0]?.header).toMatchObject({ opensSubscription: true, paced: true });
      // the first is credited by asking
      expect(creditsOf()).toEqual([]);

      deliver(notificationEnvelopeOf(1, Uint8Array.of(1)));
      await sleep(0);

      expect(creditsOf()).toEqual([]);

      await done(0);

      expect(creditsOf()).toEqual([2]);

      deliver(notificationEnvelopeOf(1, Uint8Array.of(2)));
      await done(1);

      expect(triggered).toEqual([1, 2]);
      expect(creditsOf()).toEqual([2, 3]);
      expect(errors).toEqual([]);
    });

    // spec 11.11
    test('opens its window once subscribed, and renews it once half a window settled', async () => {
      const { creditsOf, deliver, done, router, subscribe } = createPaced(4);

      using _router = router;

      const { subscribing } = await subscribe();

      deliver(resultOf(1));
      await subscribing;

      expect(creditsOf()).toEqual([4]);

      for (const index of [1, 2, 3, 4]) {
        deliver(notificationEnvelopeOf(1, Uint8Array.of(index)));
      }

      await done(0);

      expect(creditsOf()).toEqual([4]);

      await done(1);

      expect(creditsOf()).toEqual([4, 6]);

      // settled out of order, counted all the same
      await done(3);
      await done(2);

      expect(creditsOf()).toEqual([4, 6, 8]);
    });

    // spec 11.11
    test('credits a notification ahead of its result, and its window after, no further than it reaches', async () => {
      const { creditsOf, deliver, done, router, subscribe } = createPaced(2);

      using _router = router;

      const { subscribing } = await subscribe();

      deliver(notificationEnvelopeOf(1));
      await done(0);

      expect(creditsOf()).toEqual([3]);

      deliver(resultOf(1));
      await subscribing;

      expect(creditsOf()).toEqual([3]);
    });

    test('counts done a notification whose callback threw or rejected, and reports why', async () => {
      const { creditsOf, deliver, errors, notification, router, settle, subscribe } =
        createPaced(1);

      using _router = router;

      const { subscribing } = await subscribe();

      deliver(resultOf(1));
      await subscribing;
      deliver(notificationEnvelopeOf(1));
      settle[0]?.([
        { status: 'rejected', reason: new Error('callback failed') },
        { status: 'fulfilled', value: undefined },
        { status: 'rejected', reason: 'no error' },
      ]);
      await sleep(0);

      expect(codesOf(errors)).toEqual(['callback failed', 'no error']);
      expect(creditsOf()).toEqual([2]);

      notification.trigger = () => {
        throw new Error('decoded nothing');
      };
      deliver(notificationEnvelopeOf(1));
      await sleep(0);

      expect(codesOf(errors)).toEqual(['callback failed', 'no error', 'decoded nothing']);
      expect(creditsOf()).toEqual([2, 3]);
    });

    test('credits nothing for a subscription let go of while its callbacks ran', async () => {
      const { creditsOf, deliver, done, notification, router, sent, subscribe } = createPaced(1);

      using _router = router;

      const { subscribing } = await subscribe();

      deliver(resultOf(1));
      await subscribing;
      deliver(notificationEnvelopeOf(1));
      await router.unregisterNotification(notification);
      await done(0);

      expect(creditsOf()).toEqual([]);
      expect(sent.at(-1)?.kind).toBe(EnvelopeKind.CANCEL);
    });

    test('opens no window for a subscription the server ended in the read of its result', async () => {
      const { creditsOf, deliver, errors, router, subscribe } = createPaced(4);

      using _router = router;

      const { subscribing } = await subscribe();

      deliver(resultOf(1));
      deliver({
        failure: SERVER_FAILURES.capacityExceeded,
        header: { callId: 1, kind: EnvelopeKind.FAILURE },
        kind: EnvelopeKind.FAILURE,
      });
      await subscribing;

      expect(creditsOf()).toEqual([]);
      expect(errors).toEqual([]);
    });

    test('reports a credit that cannot go out', async () => {
      const { control, creditsOf, deliver, done, errors, router, subscribe } = createPaced(1);

      using _router = router;

      const { subscribing } = await subscribe();

      deliver(resultOf(1));
      await subscribing;
      deliver(notificationEnvelopeOf(1));
      control.sendError = new Error('gone');
      await done(0);

      expect(creditsOf()).toEqual([2]);
      expect(codesOf(errors)).toEqual(['gone']);
    });

    test("credits nothing for a subscription that did not ask, and reports its callbacks' rejections all the same", async () => {
      const { creditsOf, deliver, errors, router, sent, settle, subscribe } =
        createPaced(undefined);

      using _router = router;

      const { subscribing } = await subscribe();

      deliver(resultOf(1));
      await subscribing;
      deliver(notificationEnvelopeOf(1));
      settle[0]?.([{ status: 'rejected', reason: new Error('callback failed') }]);
      await sleep(0);

      expect(sent[0]?.header).not.toHaveProperty('paced');
      expect(creditsOf()).toEqual([]);
      expect(codesOf(errors)).toEqual(['callback failed']);
    });
  });

  test.describe("the server's requests", () => {
    test('go to the resolver registered for their procedure, on even call ids, which answers', async () => {
      const { deliver, sent, transport } = createScriptedTransport();
      using router = createRouterClient(transport);
      const seen: unknown[] = [];

      router.registerResolver(
        Object.assign(async (props: IRequestResolverProps<'server'>) => {
          seen.push({ connectionHandle: props.connectionHandle, payload: props.payload });

          await router.respond({ payload: Uint8Array.of(7) }, props);
        }, service)
      );

      deliver({
        header: requestHeaderOf(30),
        kind: EnvelopeKind.REQUEST,
        payload: Uint8Array.of(3),
      });
      await sleep(0);

      expect(seen).toEqual([{ connectionHandle: 'server', payload: Uint8Array.of(3) }]);
      expect(sent).toEqual([
        {
          header: { callId: 30, kind: EnvelopeKind.RESULT },
          kind: EnvelopeKind.RESULT,
          payload: Uint8Array.of(7),
        },
      ]);

      // * through a server's router: asked back by a command, as it answers a request of its own,
      // its client answers it on the even call id the server drew
      const pipe = createPipedTransports({ connectionHandle: 'type=WS;ip=127.0.0.1;ordinal=1' });
      using server = createRouterServer(pipe.server);
      using client = createRouterClient(pipe.client);
      const clockOf: IProcedure = { ...service, procedureId: 3, procedureName: 'clock' };
      const ask: IProcedure = { ...service, procedureId: 2, procedureName: 'ask' };
      const received: unknown[] = [];
      const serverServices = createServiceManager(server);
      const asked = serverServices.getCommand(clockOf, { serializer: text });

      serverServices.getRequestResolver(ask, { serializer: text })(
        async ({ connectionHandle }, response) => {
          return response(await asked.to(connectionHandle)('now', { timeout: 1_000 }));
        }
      );
      createServiceManager(client).getCommandResolver(clockOf, { serializer: text })(
        (_request, response) => {
          return response('noon');
        }
      );
      client.on('debug', ({ direction, header }) => {
        if (direction === 'rx' && header.kind === EnvelopeKind.REQUEST) {
          received.push(header.callId);
        }
      });
      pipe.open();

      await expect(
        createServiceManager(client).getRequest(ask, { serializer: text })('', options)
      ).resolves.toBe('noon');
      expect(received).toEqual([2]);
    });

    test('fails a command to a connection not open', async () => {
      const pipe = createPipedTransports({
        connectionHandle: 'type=WS;ip=127.0.0.1;port=50001;ordinal=1',
      });
      using server = createRouterServer(pipe.server);
      using _client = createRouterClient(pipe.client);
      const clockOf: IProcedure = { ...service, procedureId: 3, procedureName: 'clock' };
      const command = createServiceManager(server).getCommand(clockOf, { serializer: text });

      pipe.open();

      // * through its server's service manager: a connection it does not hold
      await expect(
        command.to('type=WS;ip=127.0.0.1;port=1;ordinal=1')('now', { timeout: 1_000 })
      ).rejects.toBeInstanceOf(DisconnectError);
    });

    test("cancelled by the server, abort their resolver's signal, and are answered by nothing", async () => {
      const { deliver, sent, transport } = createScriptedTransport();
      using router = createRouterClient(transport);
      const errors = recordErrors(router);
      const reasons: unknown[] = [];

      router.registerResolver(
        Object.assign((props: IRequestResolverProps<'server'>) => {
          return new Promise<void>((_resolve, reject) => {
            props.signal.addEventListener('abort', () => {
              reasons.push(props.signal.reason);
              // an answer from what hears the signal finds no call to answer
              void router.respond({ payload: Uint8Array.of(1) }, props);
              reject(new Error('stopped'));
            });
          });
        }, service)
      );

      deliver({
        header: requestHeaderOf(30),
        kind: EnvelopeKind.REQUEST,
        payload: Uint8Array.of(3),
      });
      // its resolver handed it in a later turn, before the cancel comes
      await sleep(0);
      deliver({ header: { callId: 30, kind: EnvelopeKind.CANCEL }, kind: EnvelopeKind.CANCEL });
      await sleep(0);

      expect(reasons).toEqual([expect.any(CancelError)]);
      expect(sent).toEqual([]);
      expect(errors).toEqual([]);
    });

    test('answers CAPACITY_EXCEEDED a command past the calls its server has it answer', async () => {
      const { deliver, sent, transport } = createScriptedTransport();
      using router = createRouterClient(transport, { limits: { maximumAnsweringCalls: 2 } });
      const errors = recordErrors(router);
      const held: IRequestResolverProps<'server'>[] = [];

      router.registerResolver(
        Object.assign((props: IRequestResolverProps<'server'>) => {
          held.push(props);

          return Promise.resolve();
        }, service)
      );

      for (const callId of [30, 32, 34]) {
        deliver({
          header: requestHeaderOf(callId),
          kind: EnvelopeKind.REQUEST,
          payload: new Uint8Array(0),
        });
      }

      await sleep(0);

      expect(held).toHaveLength(2);
      expect(sent).toMatchObject([
        {
          failure: { code: ProtocolCode.CAPACITY_EXCEEDED },
          header: { callId: 34, kind: EnvelopeKind.FAILURE },
        },
      ]);

      // one answered, the next is taken
      await router.respond(
        { payload: Uint8Array.of(1) },
        held[0] as IRequestResolverProps<'server'>
      );
      deliver({
        header: requestHeaderOf(36),
        kind: EnvelopeKind.REQUEST,
        payload: new Uint8Array(0),
      });
      await sleep(0);

      expect(held).toHaveLength(3);
      expect(errors).toEqual([]);
    });

    test('closes a connection that it refused twice maximumAnsweringCalls requests in a row past the resolvers that outlive its calls, nothing settling between, and reports it', async () => {
      const scripted = createScriptedTransport();
      const { deliver, sent } = scripted;
      let disconnects = 0;
      const transport: IRouterClientTransportLike = {
        ...scripted.transport,
        // what its disconnect throws is reported
        disconnect: () => {
          disconnects += 1;

          throw new Error('the transport would not disconnect');
        },
      };
      using router = createRouterClient(transport, { limits: { maximumAnsweringCalls: 1 } });
      const errors = recordErrors(router);
      const commandOn = (callId: number) => {
        deliver({
          header: requestHeaderOf(callId),
          kind: EnvelopeKind.REQUEST,
          payload: new Uint8Array(0),
        });
      };

      router.registerResolver(
        Object.assign(() => {
          // deaf to its signal, it never settles
          return new Promise<void>(() => {
            return undefined;
          });
        }, service)
      );

      // one whose resolver outlives its cancel, one open beside it: twice the bound
      commandOn(30);
      await sleep(0);
      deliver({ header: { callId: 30, kind: EnvelopeKind.CANCEL }, kind: EnvelopeKind.CANCEL });
      commandOn(32);
      await sleep(0);
      commandOn(34);
      await sleep(0);

      expect(disconnects).toBe(0);
      expect(errors).toEqual([]);

      // * the second refusal in a row: reported, then its transport disconnected in a later turn
      commandOn(36);

      expect(disconnects).toBe(0);

      await sleep(0);

      expect(sent).toMatchObject([
        { failure: { code: ProtocolCode.CAPACITY_EXCEEDED }, header: { callId: 34 } },
        {
          failure: {
            code: ProtocolCode.CAPACITY_EXCEEDED,
            detail: 'the calls a connection answers and those its resolvers outlive are 2 at most',
          },
          header: { callId: 36 },
        },
      ]);
      expect(codesOf(errors)).toEqual([
        ProtocolCode.CAPACITY_EXCEEDED,
        'the transport would not disconnect',
      ]);
      expect(errors[0]).toMatchObject({
        detail:
          'the calls a connection answers and those its resolvers outlive stayed at 2 for 2 requests: the connection is closed',
      });
      expect(disconnects).toBe(1);
    });

    test("of the client's own parity are reported, and never answered", async () => {
      const { deliver, sent, transport } = createScriptedTransport();
      using router = createRouterClient(transport);
      const errors = recordErrors(router);

      router.registerResolver(
        Object.assign(() => {
          return Promise.resolve();
        }, service)
      );
      deliver({
        header: requestHeaderOf(31),
        kind: EnvelopeKind.REQUEST,
        payload: new Uint8Array(0),
      });
      await sleep(0);

      expect(sent).toEqual([]);
      expect(codesOf(errors)).toEqual([ProtocolCode.ENVELOPE_MALFORMED]);
    });

    test("for a service, a procedure or a destination it does not know are refused with the client's failures", async () => {
      const { deliver, sent, transport } = createScriptedTransport();
      using router = createRouterClient(transport);

      deliver({
        header: requestHeaderOf(2),
        kind: EnvelopeKind.REQUEST,
        payload: new Uint8Array(0),
      });
      router.registerResolver(
        Object.assign(
          () => {
            return Promise.resolve();
          },
          { ...service, procedureId: 9 }
        )
      );
      deliver({
        header: requestHeaderOf(4),
        kind: EnvelopeKind.REQUEST,
        payload: new Uint8Array(0),
      });
      deliver({
        header: { ...requestHeaderOf(6), destinationId: 5 },
        kind: EnvelopeKind.REQUEST,
        payload: new Uint8Array(0),
      });
      await sleep(0);

      expect(
        sent.map((envelope) => {
          return envelope?.kind === EnvelopeKind.FAILURE
            ? [envelope.header.callId, envelope.failure.code]
            : envelope;
        })
      ).toEqual([
        [2, ProtocolCode.SERVICE_UNKNOWN],
        [4, ProtocolCode.PROCEDURE_UNKNOWN],
        [6, ProtocolCode.DESTINATION_UNKNOWN],
      ]);
    });

    test('resolve their credential as a server does: none and the session it learned run in it, another token is refused SESSION_REQUIRED, a JWT CREDENTIAL_UNSUPPORTED', async () => {
      const { deliver, sent, transport } = createScriptedTransport();
      using router = createRouterClient(transport);
      const sessions: unknown[] = [];
      const command = (callId: number, credential?: IRequestHeader['credential']) => {
        deliver({
          header: {
            ...requestHeaderOf(callId),
            ...(credential === undefined ? {} : { credential }),
          },
          kind: EnvelopeKind.REQUEST,
          payload: new Uint8Array(0),
        });
      };

      router.registerResolver(
        Object.assign(async (props: IRequestResolverProps<'server'>) => {
          sessions.push([props.header.callId, props.session]);

          await router.respond({ payload: new Uint8Array(0) }, props);
        }, service)
      );
      // no session learned: none runs in none, and OPAQUE holds nothing
      command(2);
      command(4, OPAQUE);
      deliver(resultOf(99, { credential: OPAQUE }));
      command(6);
      command(8, OPAQUE);
      command(10, OTHER_OPAQUE);
      command(12, { scheme: CredentialScheme.JWT, token: 'a.b.c' });
      await sleep(0);

      expect(sessions).toEqual([
        [2, undefined],
        [6, { data: undefined }],
        [8, { data: undefined }],
      ]);
      expect(
        sent.flatMap((envelope) => {
          return envelope?.kind === EnvelopeKind.FAILURE
            ? [[envelope.header.callId, envelope.failure.code, envelope.failure.detail]]
            : [];
        })
      ).toEqual([
        [4, ProtocolCode.SESSION_REQUIRED, 'the credential does not hold'],
        [10, ProtocolCode.SESSION_REQUIRED, 'the credential does not hold'],
        [12, ProtocolCode.CREDENTIAL_UNSUPPORTED, 'OPAQUE'],
      ]);
      // * a client announces nothing, in a result or a failure
      expect(sent).toHaveLength(6);
      expect(
        sent.filter((envelope) => {
          return envelope !== undefined && 'credential' in envelope.header;
        })
      ).toEqual([]);
    });

    test('answers a command presenting ELSEWHERE whose transport carried nothing SESSION_REQUIRED, no credential came, and resolves one that carried a value by its verifier', async () => {
      const { deliver, sent, transport } = createScriptedTransport();
      using router = createRouterClient(transport, {
        credentials: {
          verify: (carried) => {
            return Promise.resolve({ data: { sub: carried }, id: carried });
          },
        },
      });
      const sessions: unknown[] = [];

      router.registerResolver(
        Object.assign(async (props: IRequestResolverProps<'server'>) => {
          sessions.push([props.header.callId, props.session]);

          await router.respond({ payload: new Uint8Array(0) }, props);
        }, service)
      );

      const elsewhere = {
        ...requestHeaderOf(2),
        credential: { scheme: CredentialScheme.ELSEWHERE },
      };

      deliver({ header: elsewhere, kind: EnvelopeKind.REQUEST, payload: new Uint8Array(0) });
      deliver(
        {
          header: { ...elsewhere, callId: 4 },
          kind: EnvelopeKind.REQUEST,
          payload: new Uint8Array(0),
        },
        'ada'
      );
      await sleep(0);

      expect(sessions).toEqual([
        [
          4,
          {
            data: { sub: 'ada' },
            end: undefined,
            identifier: { id: 'ada' },
          },
        ],
      ]);
      expect(
        sent.flatMap((envelope) => {
          return envelope?.kind === EnvelopeKind.FAILURE
            ? [[envelope.header.callId, envelope.failure.code, envelope.failure.detail]]
            : [];
        })
      ).toEqual([[2, ProtocolCode.SESSION_REQUIRED, 'no credential came']]);
    });

    test('answers a command that presented a credential, whose admission refuses SESSION_REQUIRED, ACCESS_DENIED, as a server does', async () => {
      const { deliver, sent, transport } = createScriptedTransport();
      using router = createRouterClient(transport, {
        credentials: {
          verify: (carried) => {
            return Promise.resolve({ data: { sub: carried }, id: carried });
          },
        },
      });
      const errors = recordErrors(router);

      // registered raw, its admission refusing every command, the credential held or none
      router.registerResolver(
        Object.assign(
          () => {
            return Promise.resolve();
          },
          service,
          {
            admit: () => {
              return { ...CLIENT_FAILURES.sessionRequired, detail: 'sign in first' };
            },
          }
        )
      );
      deliver(
        {
          header: { ...requestHeaderOf(2), credential: { scheme: CredentialScheme.ELSEWHERE } },
          kind: EnvelopeKind.REQUEST,
          payload: new Uint8Array(0),
        },
        'ada'
      );
      deliver({
        header: requestHeaderOf(4),
        kind: EnvelopeKind.REQUEST,
        payload: new Uint8Array(0),
      });
      await expect
        .poll(() => {
          return sent.length;
        })
        .toBe(2);

      expect(
        sent
          .flatMap((envelope) => {
            return envelope?.kind === EnvelopeKind.FAILURE
              ? [[envelope.header.callId, envelope.failure.code, envelope.failure.detail]]
              : [];
          })
          .toSorted(([a], [b]) => {
            return Number(a) - Number(b);
          })
      ).toEqual([
        [2, ProtocolCode.ACCESS_DENIED, 'sign in first'],
        [4, ProtocolCode.SESSION_REQUIRED, 'sign in first'],
      ]);
      expect(errors).toEqual([]);
    });

    test('reports a resolver that rejects, and an answer the transport cannot send', async () => {
      const { control, deliver, sent, transport } = createScriptedTransport();
      using router = createRouterClient(transport);
      const errors = recordErrors(router);
      const failure = new Error('resolver failed');

      router.registerResolver(
        Object.assign(() => {
          return Promise.reject(failure);
        }, service)
      );
      deliver({
        header: requestHeaderOf(2),
        kind: EnvelopeKind.REQUEST,
        payload: new Uint8Array(0),
      });
      await sleep(0);

      control.sendError = new Error('not open');
      deliver({
        header: requestHeaderOf(4),
        kind: EnvelopeKind.REQUEST,
        payload: new Uint8Array(0),
      });
      await sleep(0);
      deliver({
        header: { ...requestHeaderOf(6), serviceId: 99 },
        kind: EnvelopeKind.REQUEST,
        payload: new Uint8Array(0),
      });
      await sleep(0);

      // call 2 reported and answered; call 4 reported, its answer refused by the transport and
      // reported; call 6's refusal refused and reported
      expect(errors).toEqual([failure, failure, control.sendError, control.sendError]);
      expect(
        sent.map((envelope) => {
          return envelope?.kind === EnvelopeKind.FAILURE
            ? [envelope.header.callId, envelope.failure.code]
            : envelope?.kind;
        })
      ).toEqual([
        [2, ProtocolCode.PROCEDURE_FAILED],
        [4, ProtocolCode.PROCEDURE_FAILED],
        [6, ProtocolCode.SERVICE_UNKNOWN],
      ]);
    });

    test('reports a resolver that throws before it returns, and keeps taking envelopes', async () => {
      const { deliver, emitter, transport } = createScriptedTransport();
      using router = createRouterClient(transport);
      const errors = recordErrors(router);
      const failure = new Error('thrown at once');

      router.registerResolver(
        Object.assign(() => {
          throw failure;
        }, service)
      );

      expect(() => {
        deliver({
          header: requestHeaderOf(2),
          kind: EnvelopeKind.REQUEST,
          payload: new Uint8Array(0),
        });
      }).not.toThrow();
      // its resolver handed it in a later turn
      await sleep(0);
      emitter.emit('message', { data: Uint8Array.of(0xa1, 0x17, 0, 2, 0, 0, 0, 2) });

      expect(errors[0]).toBe(failure);
      expect(codesOf(errors)).toEqual(['thrown at once', ProtocolCode.KIND_UNSUPPORTED]);
    });

    test('refuses a second resolver for one procedure', () => {
      using router = createRouterClient(createScriptedTransport().transport);

      router.registerResolver(
        Object.assign(() => {
          return Promise.resolve();
        }, service)
      );

      expect(() => {
        router.registerResolver(
          Object.assign(() => {
            return Promise.resolve();
          }, service)
        );
      }).toThrow(ProgrammerError);
    });
  });

  test.describe('what it cannot handle', () => {
    test('reports bytes that are not an envelope, and an envelope of a kind it does not take', () => {
      const { emitter, transport } = createScriptedTransport();
      using router = createRouterClient(transport);
      const errors = recordErrors(router);

      emitter.emit('message', { data: 'text' });
      emitter.emit('message', { data: Uint8Array.of(0x0a, 0x14) });
      emitter.emit('message', { data: Uint8Array.of(0xa1, 0x17, 0, 2, 0, 0, 0, 2) });

      expect(codesOf(errors)).toEqual([
        ProtocolCode.ENVELOPE_MALFORMED,
        ProtocolCode.ENVELOPE_MALFORMED,
        ProtocolCode.KIND_UNSUPPORTED,
      ]);
      expect((errors[0] as FailureError).detail).toContain('not a string');
    });
  });

  test.describe('debug', () => {
    // debugging 1.1 and 5.1
    test('tells each envelope out and in, with its connection, server, a copy of its header, and never its session token', async () => {
      const { deliver, transport } = createScriptedTransport();
      using router = createRouterClient(transport);
      const seen: unknown[] = [];

      router.on('debug', ({ connectionHandle, direction, header }) => {
        seen.push([connectionHandle, direction, { ...header }]);
        header.callId = 99;
      });

      const answering = router.request(new Uint8Array(0), { options, procedure: service });

      deliver(resultOf(1, { credential: OPAQUE }));

      expect((await answering).header.callId).toBe(1);
      expect(seen).toEqual([
        ['server', 'tx', requestHeaderOf(1)],
        [
          'server',
          'rx',
          { callId: 1, credentialScheme: CredentialScheme.OPAQUE, kind: EnvelopeKind.RESULT },
        ],
      ]);
      expect(JSON.stringify(seen)).not.toContain(TOKEN);
    });

    // debugging 2.1
    test('sends the same bytes for a call whether it is traced, filtered and counted or nobody listens', async () => {
      // the bytes a router hands its transport for a request and its result, traced, filtered
      // and counted or not
      const play = async (isWatched: boolean) => {
        const { deliver, raw, transport } = createScriptedTransport();
        const metricsRegistry = createMetricsRegistry();
        using router = createRouterClient(transport, isWatched ? { metricsRegistry } : undefined);
        const heard: string[] = [];

        if (isWatched) {
          // * an empty filter keeps every envelope
          router.on(
            'debug',
            filterEnvelopeDebug(({ direction }) => {
              heard.push(direction);
            }, '')
          );
        }

        const series = isWatched ? router.declareRequester(service) : undefined;
        const answering = router.request(Uint8Array.of(1, 2, 3), {
          options,
          procedure: service,
          series,
        });

        deliver(resultOf(1, { payload: Uint8Array.of(4) }));
        await expect(answering).resolves.toMatchObject({ header: { callId: 1 } });

        return { counted: countedOf(metricsRegistry), heard, raw };
      };

      const plain = await play(false);
      const watched = await play(true);

      expect(watched.heard).toEqual(['tx', 'rx']);
      expect(watched.counted).toContain('bead_client_call_started_total{rpc_method="2/echo"} 1');
      expect(plain.raw).toHaveLength(1);
      expect(watched.raw).toEqual(plain.raw);
    });

    // spec 9.0
    test('an activity listener that throws is reported, the listeners after it told, and the call goes on', async () => {
      for (const thrownOn of ['request', 'response'] as const) {
        const { deliver, sent, transport } = createScriptedTransport();
        using router = createRouterClient(transport);
        const errors = recordErrors(router);
        const failure = new Error('listener bug');
        const heard: string[] = [];

        router.on('activity', (activity) => {
          if (activity === thrownOn) {
            throw failure;
          }
        });
        router.on('activity', (activity) => {
          heard.push(activity);
        });

        const answering = router.request(new Uint8Array(0), { options, procedure: service });

        // the request is told as it went, in a later turn than the call
        await expect
          .poll(() => {
            return heard;
          }, thrownOn)
          .toEqual(['request']);
        deliver(resultOf(1));

        await expect(answering, thrownOn).resolves.toMatchObject({ header: { callId: 1 } });
        expect(sent, thrownOn).toHaveLength(1);
        expect(heard, thrownOn).toEqual(['request', 'response']);
        expect(errors, thrownOn).toEqual([failure]);
      }
    });

    // debugging 2.2 and 2.3
    test('a debug listener that throws on an envelope is reported, and the envelope and its call go on, every listener told', async () => {
      const { deliver, sent, transport } = createScriptedTransport();
      using router = createRouterClient(transport);
      const errors = recordErrors(router);
      const failure = new Error('listener bug');
      const heard: string[] = [];

      router.on('debug', () => {
        throw failure;
      });
      router.on('debug', ({ direction }) => {
        heard.push(direction);
      });

      const answering = router.request(new Uint8Array(0), { options, procedure: service });

      deliver(resultOf(1));

      await expect(answering).resolves.toMatchObject({ header: { callId: 1 } });
      expect(sent).toHaveLength(1);
      expect(heard).toEqual(['tx', 'rx']);
      expect(errors).toEqual([failure, failure]);
    });

    // spec 15.1; debugging 2.2
    test('drops what an error listener throws, the next error listener told, and the call goes on', async () => {
      using uncaught = trapUncaught();
      const { deliver, sent, transport } = createScriptedTransport();
      using router = createRouterClient(transport);
      const failure = new Error('listener bug');
      const heard: Error[] = [];

      router.once('debug', () => {
        throw failure;
      });
      router.on('error', () => {
        throw new Error('an error listener that throws');
      });
      router.on('error', (error) => {
        heard.push(error);
      });

      const answering = router.request(new Uint8Array(0), { options, procedure: service });

      deliver(resultOf(1));

      // * the debug listener's throw told the next error listener, and the throw of the first
      // dropped: the call answered with its result
      await expect(answering).resolves.toMatchObject({ header: { callId: 1 } });
      expect(sent).toHaveLength(1);
      expect(heard).toEqual([failure]);
      expect(uncaught.thrown).toEqual([]);
    });

    // debugging 4.4
    test("tells a call's steps with the call id its REQUEST carries", async () => {
      const { deliver, transport } = createScriptedTransport();
      // a payload past 1,000 bytes goes as a transfer
      using router = createRouterClient(transport, {
        limits: { chunkBytes: 1_000, maximumEnvelopeBytes: 1_000, windowBytes: 2_000 },
      });
      const services = createServiceManager(router);
      const asking = services.getRequest(service, { serializer: text });
      const envelopes: unknown[] = [];
      const steps: unknown[] = [];

      router.on('debug', ({ direction, header }) => {
        envelopes.push([direction, header.kind, header.callId, 'total' in header]);
      });
      services.on('debug', (_error, { callId, direction }) => {
        steps.push([direction, callId]);
      });

      const whole = asking('a', options);

      deliver(resultOf(1, { payload: text.encode('b') }));
      await expect(whole).resolves.toBe('b');

      // its opening carries its call id as a whole request does; the server refuses it there
      const opening = asking('x'.repeat(3_000), options);

      deliver(sessionRequiredOf(3));
      await expect(opening).rejects.toMatchObject({ code: ProtocolCode.SESSION_REQUIRED });

      // * each trace in its own order: no order between a step and its envelope
      expect(envelopes).toEqual([
        ['tx', EnvelopeKind.REQUEST, 1, false],
        ['rx', EnvelopeKind.RESULT, 1, false],
        ['tx', EnvelopeKind.REQUEST, 3, true],
        ['rx', EnvelopeKind.FAILURE, 3, false],
      ]);
      expect(steps).toEqual([
        ['tx', 1],
        ['rx', 1],
        ['tx', 3],
        ['rx', 3],
      ]);
    });

    // debugging 4.4
    test('two calls to one procedure started in one millisecond and answered in one batch name each its own call id', async () => {
      const start = Date.UTC(2026, 0, 1);
      const clock = createTestClock(start);
      const { deliver, transport } = createScriptedTransport({ clock });
      using router = createRouterClient(transport, { clock });
      const services = createServiceManager(router);
      const asking = services.getRequest(service, { serializer: text });
      const steps: [
        direction: string,
        callId: CallId | undefined,
        startedAt: number,
        seen: unknown,
      ][] = [];

      services.on('debug', (_error, { callId, direction, rx, startedAt, tx }) => {
        steps.push([direction, callId, startedAt, direction === 'tx' ? tx : rx]);
      });

      const first = asking('a', options);
      const second = asking('b', options);

      // one batch, in one turn, the second call's answer first
      deliver(resultOf(3, { payload: text.encode('answers b') }));
      deliver(resultOf(1, { payload: text.encode('answers a') }));

      await expect(Promise.all([first, second])).resolves.toEqual(['answers a', 'answers b']);
      expect(
        steps.filter(([direction]) => {
          return direction === 'tx';
        })
      ).toEqual([
        ['tx', 1, start, 'a'],
        ['tx', 3, start, 'b'],
      ]);
      expect(
        steps
          .filter(([direction]) => {
            return direction === 'rx';
          })
          .toSorted(([, one = 0], [, other = 0]) => {
            return one - other;
          })
      ).toEqual([
        ['rx', 1, start, 'answers a'],
        ['rx', 3, start, 'answers b'],
      ]);
    });

    // debugging 4.4
    test('a subscribing call binds its subscription before debug hears its tx step', async () => {
      const { deliver, transport } = createScriptedTransport();
      using router = createRouterClient(transport);
      const errors = recordErrors(router);
      const services = createServiceManager(router);
      const notification = services.getNotification(service, { serializer: text });
      const heard: string[] = [];

      // a notification right behind its result, delivered as the tx step is told
      services.on('debug', (_error, { callId, direction, type }) => {
        if (direction === 'tx' && type === 'request' && callId !== undefined) {
          deliver(notificationEnvelopeOf(callId, text.encode('first news')));
        }
      });

      const registering = notification(
        'subscribe',
        (news) => {
          heard.push(news);
        },
        options
      );

      await sleep(0);
      deliver(resultOf(1));
      await registering;

      expect(heard).toEqual(['first news']);
      expect(errors).toEqual([]);
    });

    // debugging 4.4; spec 9.0
    test('a request made inside a notification callback names its call id on its tx step', async () => {
      const { deliver, transport } = createScriptedTransport();
      using router = createRouterClient(transport);
      const errors = recordErrors(router);
      const services = createServiceManager(router);
      const notification = services.getNotification(service, { serializer: text });
      const asking = services.getRequest(service, { serializer: text });
      const steps: [direction: string, callId: CallId | undefined][] = [];
      const requests: CallId[] = [];
      let reading: Promise<string> | undefined;

      services.on('debug', (_error, { callId, direction, rx, tx, type }) => {
        if (type === 'request' && (tx === 'read' || rx === 'counter at 1')) {
          steps.push([direction, callId]);
        }
      });
      router.on('debug', ({ direction, header }) => {
        if (direction === 'tx' && header.kind === EnvelopeKind.REQUEST) {
          requests.push(header.callId);
        }
      });

      const registering = notification(
        'subscribe',
        () => {
          // * made within the router's telling: its router takes it, and draws its id, a turn later
          reading = asking('read', options);
        },
        options
      );

      await sleep(0);
      deliver(resultOf(1));
      await registering;
      deliver(notificationEnvelopeOf(1, text.encode('changed')));
      await sleep(0);
      deliver(resultOf(3, { payload: text.encode('counter at 1') }));

      await expect(reading).resolves.toBe('counter at 1');
      expect(requests).toEqual([1, 3]);
      expect(steps).toEqual([
        ['tx', 3],
        ['rx', 3],
      ]);
      expect(errors).toEqual([]);
    });
  });

  test.describe('metrics', () => {
    test('keeps a notification refused by its registry unregistered and accepts the declared procedure afterward', async () => {
      for (const [procedure, detail] of [
        [
          { ...service, procedureName: 'other' },
          'the metrics registry holds 2/1 as "echo", and is given "other": another name at its address',
        ],
        [
          { ...service, procedureId: 2 },
          'the metrics registry holds "echo" at 2/1, and is given "echo" at 2/2: its name at another address',
        ],
        [
          { ...service, procedureId: 2, procedureName: 'other' },
          "the metrics registry's notification families name 1 procedures at most, and 2/2 is one more: past the ceiling",
        ],
      ] as const) {
        const metricsRegistry = createMetricsRegistry({ maximumProcedures: 1 });
        const source = createScriptedTransport();
        using declaring = createRouterClient(source.transport, { metricsRegistry });
        const held = notificationOf([]);

        await declaring.registerNotification(held);

        const { deliver, sent, transport } = createScriptedTransport();
        using router = createRouterClient(transport, { metricsRegistry });
        const errors = recordErrors(router);
        const before = metricsRegistry.exposition();
        const rejected = notificationOf([], procedure);
        const registering = router.registerNotification(rejected);

        await expect(registering).rejects.toBeInstanceOf(ProgrammerError);
        await expect(registering).rejects.toThrow(detail);
        expect(router.hasNotification(rejected)).toBe(false);
        expect(declaring.hasNotification(held)).toBe(true);
        expect(metricsRegistry.exposition()).toEqual(before);
        expect(sent).toEqual([]);

        const triggered: Uint8Array[] = [];
        const accepted = notificationOf(triggered);

        await router.registerNotification(accepted);

        expect(router.hasNotification(accepted)).toBe(true);

        const subscribing = router.request(new Uint8Array(0), {
          options,
          procedure: service,
          subscribes: accepted,
        });

        deliver(resultOf(1));
        await subscribing;
        deliver(notificationEnvelopeOf(1));

        expect(triggered).toEqual([new Uint8Array([5])]);
        expect(countedOf(metricsRegistry)).toContain(
          'bead_notifications_heard_total{rpc_method="2/echo"} 1'
        );

        await router.unregisterNotification(accepted);

        expect(router.hasNotification(accepted)).toBe(false);
        expect(declaring.hasNotification(held)).toBe(true);
        expect(errors).toEqual([]);
        expect(source.sent).toEqual([]);
      }
    });

    const made = lineOf('client', '2/echo');

    // debugging 9.3, 9.6.1 and 9.6.2
    test("counts a call refused before it goes, SESSION_REQUIRED or DESTINATION_UNREACHABLE, as started and ended in the turn it started, and a programmer's error or an aborted signal as nothing", async () => {
      const metricsRegistry = createMetricsRegistry();
      const clock = createTestClock();
      const { transport } = createScriptedTransport({ carries: CARRIES_NONE, clock });
      using router = createRouterClient(transport, { clock, metricsRegistry });
      const series = router.declareRequester(service);
      const ask = (
        asked: {
          options?: Parameters<typeof router.request>[1]['options'];
          subscribes?: INotificationLike;
        } = {}
      ) => {
        return router
          .request(new Uint8Array(0), { options, procedure: service, series, ...asked })
          .catch((reason: unknown) => {
            return reason;
          });
      };

      // OPAQUE with no session known, and an ELSEWHERE its transport cannot carry
      const noSession = ask({
        options: { ...options, credential: { scheme: CredentialScheme.OPAQUE } },
      });
      const uncarried = ask({ options: { ...options, credential: ELSEWHERE } });

      expect(countedOf(metricsRegistry)).toEqual([
        made(
          'handled_total{error_type="DESTINATION_UNREACHABLE",rpc_status_code="DESTINATION_UNREACHABLE"} 1'
        ),
        made('handled_total{error_type="SESSION_REQUIRED",rpc_status_code="SESSION_REQUIRED"} 1'),
        made('started_total{} 2'),
        made(
          'duration_seconds_count{error_type="DESTINATION_UNREACHABLE",rpc_status_code="DESTINATION_UNREACHABLE"} 1'
        ),
        made(
          'duration_seconds_count{error_type="SESSION_REQUIRED",rpc_status_code="SESSION_REQUIRED"} 1'
        ),
      ]);

      // a programmer's error, and a signal aborted already: neither is a call
      const refused = await Promise.all([
        ask({ subscribes: notificationOf([]) }),
        ask({ options: { ...options, credential: { scheme: CredentialScheme.JWT, token: '' } } }),
        ask({
          options: {
            ...options,
            credential: { scheme: CredentialScheme.ELSEWHERE } as unknown as RequestCredential,
          },
        }),
        ask({ options: { ...options, credential: { scheme: 4 } as unknown as RequestCredential } }),
        ask({ options: { ...options, timeout: 0 } }),
        ask({ options: { ...options, signal: AbortSignal.abort() } }),
      ]);

      expect(
        refused.map((reason) => {
          return (reason as Error).name;
        })
      ).toEqual([
        'ProgrammerError',
        'ProgrammerError',
        'ProgrammerError',
        'ProgrammerError',
        'ProgrammerError',
        'CancelError',
      ]);
      expect(countedOf(metricsRegistry)).toContain(made('started_total{} 2'));
      expect(
        (await Promise.all([noSession, uncarried])).map((reason) => {
          return (reason as FailureError).code;
        })
      ).toEqual([ProtocolCode.SESSION_REQUIRED, ProtocolCode.DESTINATION_UNREACHABLE]);
    });

    // debugging 9.6, 9.7
    test('counts a call to a client not open by its transport state, error before the open and closed after it', async () => {
      const metricsRegistry = createMetricsRegistry();
      const clock = createTestClock();
      const { control, sent, transport } = createScriptedTransport({ clock });
      using router = createRouterClient(transport, { clock, metricsRegistry });
      const series = router.declareRequester(service);
      const failures: [string, number | undefined][] = [];

      for (const readyState of [
        ReadyState.UNINITIALIZED,
        ReadyState.CONNECTING,
        ReadyState.CLOSING,
        ReadyState.CLOSED,
        ReadyState.RECONNECTING,
        ReadyState.OPEN,
      ]) {
        control.readyState = readyState;
        // * open, its connection already let go: a close's refusal too
        control.sendError = readyState === ReadyState.OPEN ? notOpenOf(ReadyState.OPEN) : undefined;

        const reason: unknown = await router
          .request(new Uint8Array(0), { options, procedure: service, series })
          .then(
            () => {
              return new Error('answered');
            },
            (caught: unknown) => {
              return caught;
            }
          );
        const { got, name } = reason as Error & { got?: number };

        failures.push([name, got]);
      }

      // * before its open, its ready state's refusal; once its state is a close's, a disconnection
      expect(failures).toEqual([
        ['ReadyStateError', ReadyState.UNINITIALIZED],
        ['ReadyStateError', ReadyState.CONNECTING],
        ['DisconnectError', undefined],
        ['DisconnectError', undefined],
        ['DisconnectError', undefined],
        ['DisconnectError', undefined],
      ]);
      expect(countedOf(metricsRegistry)).toEqual([
        made('handled_total{error_type="closed",rpc_status_code="closed"} 4'),
        made('handled_total{error_type="error",rpc_status_code="error"} 2'),
        made('started_total{} 6'),
        made('duration_seconds_count{error_type="closed",rpc_status_code="closed"} 4'),
        made('duration_seconds_count{error_type="error",rpc_status_code="error"} 2'),
      ]);
      // the one refused open alone reached its transport
      expect(sent).toHaveLength(1);
    });

    // debugging 9.3, spec 13.4
    test('counts a call that would present a withdrawn default as started and ended in the turn it started, SESSION_REQUIRED', async () => {
      const metricsRegistry = createMetricsRegistry();
      const clock = createTestClock();
      const scripted = createScriptedTransport({ clock });
      using router = createRouterClient(scripted.transport, {
        clock,
        credential: JWT,
        metricsRegistry,
      });
      const series = router.declareRequester(service);
      const call = () => {
        return router.request(new Uint8Array(0), { options, procedure: service, series });
      };
      const refused = call();

      scripted.deliver(sessionRequiredOf(1));
      await expect(refused).rejects.toMatchObject({ code: ProtocolCode.SESSION_REQUIRED });
      await expect(call()).rejects.toMatchObject({
        code: ProtocolCode.SESSION_REQUIRED,
        detail: 'the default credential was withdrawn',
      });

      expect(countedOf(metricsRegistry)).toEqual([
        made('handled_total{error_type="SESSION_REQUIRED",rpc_status_code="SESSION_REQUIRED"} 2'),
        made('started_total{} 2'),
        made(
          'duration_seconds_count{error_type="SESSION_REQUIRED",rpc_status_code="SESSION_REQUIRED"} 2'
        ),
      ]);
      expect(scripted.sent).toHaveLength(1);
    });

    // debugging 9.6.12
    test('counts a call its caller cancels as cancelled, and one its transport refuses as an error', async () => {
      const metricsRegistry = createMetricsRegistry();
      const clock = createTestClock();
      const { control, transport } = createScriptedTransport({ clock });
      using router = createRouterClient(transport, { clock, metricsRegistry });
      const series = router.declareRequester(service);
      const controller = new AbortController();
      const cancelled = router.request(new Uint8Array(0), {
        options: { ...options, signal: controller.signal },
        procedure: service,
        series,
      });

      controller.abort();

      await expect(cancelled).rejects.toBeInstanceOf(CancelError);

      control.sendError = new Error('this transport refuses');

      await expect(
        router.request(new Uint8Array(0), { options, procedure: service, series })
      ).rejects.toThrow('this transport refuses');
      expect(countedOf(metricsRegistry)).toEqual([
        made('handled_total{error_type="cancelled",rpc_status_code="cancelled"} 1'),
        made('handled_total{error_type="error",rpc_status_code="error"} 1'),
        made('started_total{} 2'),
        made('duration_seconds_count{error_type="cancelled",rpc_status_code="cancelled"} 1'),
        made('duration_seconds_count{error_type="error",rpc_status_code="error"} 1'),
      ]);
    });

    // spec 9.1; debugging 9.6: what comes first ends the call, though the dispose lets go of it in
    // a later turn
    test('counts a call whose signal ends after the dispose as closed, failed as disposed, and one whose signal ended before it as cancelled', async () => {
      // * within a telling, the dispose's own turn is behind both
      for (const [isSignalFirst, isTold] of [
        [true, false],
        [true, true],
        [false, false],
        [false, true],
      ] as const) {
        const metricsRegistry = createMetricsRegistry();
        const clock = createTestClock();
        const { emitter, sent, transport } = createScriptedTransport({ clock });
        const router = createRouterClient(transport, { clock, metricsRegistry });
        const controller = new AbortController();
        const waiting = router.request(new Uint8Array(0), {
          options: { ...options, signal: controller.signal },
          procedure: service,
          series: router.declareRequester(service),
        });

        const end = (): void => {
          if (isSignalFirst) {
            controller.abort();
            router[Symbol.dispose]();
          } else {
            router[Symbol.dispose]();
            controller.abort();
          }
        };

        if (isTold) {
          router.on('error', end);
          emitter.emit('message', { data: Uint8Array.of(0x0a, 0x02) });
        } else {
          end();
        }

        if (isSignalFirst) {
          await expect(waiting).rejects.toBeInstanceOf(CancelError);
        } else {
          await expect(waiting).rejects.toThrow(
            new DisconnectError('the router was disposed before the answer')
          );
        }

        const status = isSignalFirst ? 'cancelled' : 'closed';

        expect(countedOf(metricsRegistry)).toEqual([
          made(`handled_total{error_type="${status}",rpc_status_code="${status}"} 1`),
          made('started_total{} 1'),
          made(`duration_seconds_count{error_type="${status}",rpc_status_code="${status}"} 1`),
        ]);
        // its peer told, as of any call cancelled (spec 10.1)
        expect(
          sent.map((envelope) => {
            return envelope?.header.kind;
          })
        ).toEqual(
          isSignalFirst ? [EnvelopeKind.REQUEST, EnvelopeKind.CANCEL] : [EnvelopeKind.REQUEST]
        );
      }
    });

    // spec 9.1; debugging 9.1 and 9.3: made within a telling, so each step comes before the call's turn
    test("a call whose signal ends after its router's dispose and before its turn fails as disposed, and one whose signal ended before that dispose as cancelled", async () => {
      for (const [steps, isDisposed] of [
        ['dispose abort', true],
        ['dispose abort dispose', true],
        ['abort dispose', false],
        ['abort dispose dispose', false],
      ] as const) {
        const metricsRegistry = createMetricsRegistry();
        const clock = createTestClock();
        const { emitter, sent, transport } = createScriptedTransport({ clock });
        const router = createRouterClient(transport, { clock, metricsRegistry });
        const controller = new AbortController();
        let waiting: Promise<unknown> | undefined;

        router.on('error', () => {
          waiting = router.request(new Uint8Array(0), {
            options: { ...options, signal: controller.signal },
            procedure: service,
            series: router.declareRequester(service),
          });
          // heard as it ends, behind the turn it waits for
          waiting.catch(noop);

          for (const step of steps.split(' ')) {
            if (step === 'abort') {
              controller.abort();
            } else {
              router[Symbol.dispose]();
            }
          }
        });
        emitter.emit('message', { data: Uint8Array.of(0x0a, 0x02) });
        await nextTask();

        if (isDisposed) {
          await expect(waiting, steps).rejects.toThrow(
            new DisconnectError('the router was disposed before the answer')
          );
          expect(countedOf(metricsRegistry), steps).toContain(
            made('handled_total{error_type="closed",rpc_status_code="closed"} 1')
          );
        } else {
          await expect(waiting, steps).rejects.toBeInstanceOf(CancelError);
          expect(countedOf(metricsRegistry), steps).toEqual([]);
        }

        // * past every bound a side gives a send (spec 15.12): one cancelled never goes
        await clock.tickAsync(5_000);
        expect(sent, steps).toHaveLength(isDisposed ? 1 : 0);
      }
    });

    // spec 9.1; debugging 9.1 and 9.3: made within a telling, so its signal ends before its turn
    test('a call whose signal ends before its turn goes nowhere and counts nothing', async () => {
      const metricsRegistry = createMetricsRegistry();
      const clock = createTestClock();
      const { emitter, sent, transport } = createScriptedTransport({ clock });
      using router = createRouterClient(transport, { clock, metricsRegistry });
      const controller = new AbortController();
      let waiting: Promise<unknown> | undefined;

      router.on('error', () => {
        waiting = router.request(new Uint8Array(0), {
          options: { ...options, signal: controller.signal },
          procedure: service,
          series: router.declareRequester(service),
        });
        // heard as it ends, behind the turn it waits for
        waiting.catch(noop);
        controller.abort();
      });
      emitter.emit('message', { data: Uint8Array.of(0x0a, 0x02) });
      await nextTask();

      await expect(waiting).rejects.toBeInstanceOf(CancelError);
      // * past every bound a side gives a send (spec 15.12)
      await clock.tickAsync(5_000);
      expect(sent).toEqual([]);
      expect(countedOf(metricsRegistry)).toEqual([]);
    });

    // spec 9.1: its signal ended first, though the dispose is heard first
    test("a call under way whose signal's own listener disposes of its router ends as cancelled", async () => {
      const metricsRegistry = createMetricsRegistry();
      const clock = createTestClock();
      const { sent, transport } = createScriptedTransport({ clock });
      const router = createRouterClient(transport, { clock, metricsRegistry });
      const controller = new AbortController();

      controller.signal.addEventListener('abort', () => {
        router[Symbol.dispose]();
      });

      const waiting = router.request(new Uint8Array(0), {
        options: { ...options, signal: controller.signal },
        procedure: service,
        series: router.declareRequester(service),
      });

      expect(sent).toHaveLength(1);
      controller.abort();

      await expect(waiting).rejects.toBeInstanceOf(CancelError);
      expect(countedOf(metricsRegistry)).toContain(
        made('handled_total{error_type="cancelled",rpc_status_code="cancelled"} 1')
      );
      expect(
        sent.map((envelope) => {
          return envelope?.header.kind;
        })
      ).toEqual([EnvelopeKind.REQUEST, EnvelopeKind.CANCEL]);
    });

    // spec 9.1, 13.14; debugging 9.6: a call that waits has started, its request not gone
    test('a call that waits for authentication fails as disposed when its signal or its timeout ends after the dispose, and as cancelled when its signal ended before', async () => {
      for (const [steps, status] of [
        ['dispose abort', 'closed'],
        ['dispose timeout', 'closed'],
        ['abort dispose', 'cancelled'],
        // ! ended in the very turn its timer fires, as a clock its application steps has it
        ['timeout dispose', 'timeout'],
        ['timeout abort close', 'timeout'],
      ] as const) {
        const metricsRegistry = createMetricsRegistry();
        const clock = createTestClock();
        const { emitter, sent, transport } = createScriptedTransport({ clock });
        const router = createRouterClient(transport, {
          // one that never settles
          accessToken: () => {
            return Promise.withResolvers<string>().promise;
          },
          clock,
          metricsRegistry,
        });
        const controller = new AbortController();
        const waiting = router.request(new Uint8Array(0), {
          options: { ...options, signal: controller.signal },
          procedure: service,
          series: router.declareRequester(service),
        });
        waiting.catch(noop);

        for (const step of steps.split(' ')) {
          if (step === 'abort') {
            controller.abort();
          } else if (step === 'close') {
            emitter.emit('close', false, false);
          } else if (step === 'dispose') {
            router[Symbol.dispose]();
          } else {
            clock.tick(options.timeout);
          }
        }

        if (status === 'closed') {
          await expect(waiting, steps).rejects.toThrow(
            new DisconnectError('the router was disposed')
          );
        } else {
          await expect(waiting, steps).rejects.toBeInstanceOf(
            status === 'timeout' ? TimeoutError : CancelError
          );
        }

        expect(countedOf(metricsRegistry), steps).toContain(
          made(`handled_total{error_type="${status}",rpc_status_code="${status}"} 1`)
        );
        expect(countedOf(metricsRegistry), steps).toContain(made('started_total{} 1'));
        expect(sent, steps).toEqual([]);
      }
    });

    // debugging 9.6: one that waits for authentication and one that went
    test('a call whose signal and timeout end with no turn between ends by the first of them', async () => {
      // the ten seconds of the authentication it waits for
      const bound = 10_000;

      for (const [steps, status, waited] of [
        ['abort timeout', 'cancelled', [false, true]],
        ['timeout abort', 'timeout', [false, true]],
        ['abort bound', 'cancelled', [true]],
      ] as const) {
        const timeout = steps === 'abort bound' ? 6 * bound : options.timeout;

        for (const waits of waited) {
          const metricsRegistry = createMetricsRegistry();
          const clock = createTestClock();
          using router = createRouterClient(createScriptedTransport({ clock }).transport, {
            accessToken: waits
              ? () => {
                  // one that never settles
                  return Promise.withResolvers<string>().promise;
                }
              : undefined,
            clock,
            metricsRegistry,
          });
          const controller = new AbortController();
          const waiting = router.request(new Uint8Array(0), {
            options: { signal: controller.signal, timeout },
            procedure: service,
            series: router.declareRequester(service),
          });
          waiting.catch(noop);

          for (const step of steps.split(' ')) {
            if (step === 'abort') {
              controller.abort();
            } else {
              clock.tick(step === 'bound' ? bound : timeout);
            }
          }

          await expect(waiting, steps).rejects.toBeInstanceOf(
            status === 'timeout' ? TimeoutError : CancelError
          );
          expect(countedOf(metricsRegistry), steps).toContain(
            made(`handled_total{error_type="${status}",rpc_status_code="${status}"} 1`)
          );
        }
      }
    });

    // docs/support.md, Differences; spec 9.1, 13.14: the call hears its signal at once, and the refusal
    // some microtasks later
    test('a call whose authentication is refused and whose signal ends with no turn between ends as cancelled, whichever came first', async () => {
      for (const steps of ['abort refuse', 'refuse abort'] as const) {
        const metricsRegistry = createMetricsRegistry();
        const clock = createTestClock();
        const { deliver, sent, transport } = createScriptedTransport({ clock });
        using router = createRouterClient(transport, {
          accessToken: () => {
            return 'e30.e30.e30';
          },
          clock,
          metricsRegistry,
        });
        const controller = new AbortController();
        const asked = Promise.withResolvers<void>();

        router.on('debug', ({ direction, header }) => {
          if (direction === 'tx' && header.kind === EnvelopeKind.REQUEST) {
            asked.resolve();
          }
        });

        const waiting = router.request(new Uint8Array(0), {
          options: { ...options, signal: controller.signal },
          procedure: service,
          series: router.declareRequester(service),
        });
        waiting.catch(noop);

        await asked.promise;

        for (const step of steps.split(' ')) {
          if (step === 'abort') {
            controller.abort();
          } else {
            deliver(sessionRequiredOf(1));
          }
        }

        await expect(waiting, steps).rejects.toBeInstanceOf(CancelError);
        expect(countedOf(metricsRegistry), steps).toContain(
          made('handled_total{error_type="cancelled",rpc_status_code="cancelled"} 1')
        );
        expect(sent, steps).toHaveLength(1);
      }
    });

    // spec 9.1; debugging 9.7: what comes first ends the call, though the close lets go of it in a
    // later turn; one that waits for authentication and one that went
    test('a call whose signal ends after its connection closed fails as closed, and one whose signal ended before as cancelled', async () => {
      for (const [steps, isClosed] of [
        ['close abort', true],
        ['close abort dispose', true],
        // told twice, as an application that reconnects from its close has it
        ['close abort replace', true],
        ['close abort replace dispose', true],
        ['abort close', false],
        ['abort close dispose', false],
        // its signal's own listener, heard ahead of the call's
        ['abort, which closes', false],
      ] as const) {
        for (const waits of [false, true]) {
          // * within a telling, the close's own turn is behind each
          for (const isTold of [false, true]) {
            const at = `${steps}, ${waits ? 'waits' : 'went'}, ${isTold ? 'told' : 'outside'}`;
            const metricsRegistry = createMetricsRegistry();
            const clock = createTestClock();
            const { emitter, sent, transport } = createScriptedTransport({ clock });
            using router = createRouterClient(transport, {
              ...(waits
                ? {
                    // one that never settles
                    accessToken: () => {
                      return Promise.withResolvers<string>().promise;
                    },
                  }
                : {}),
              clock,
              metricsRegistry,
            });
            const controller = new AbortController();

            if (steps === 'abort, which closes') {
              controller.signal.addEventListener('abort', () => {
                emitter.emit('close', false, false);
              });
            }

            const waiting = router.request(new Uint8Array(0), {
              options: { ...options, signal: controller.signal },
              procedure: service,
              series: router.declareRequester(service),
            });
            waiting.catch(noop);

            const end = (): void => {
              for (const step of steps.split(' ')) {
                if (step.startsWith('abort')) {
                  controller.abort();
                } else if (step === 'close') {
                  emitter.emit('close', false, false);
                } else if (step === 'replace') {
                  emitter.emit('reconnect');
                } else if (step === 'dispose') {
                  router[Symbol.dispose]();
                }
              }
            };

            if (isTold) {
              router.on('error', end);
              emitter.emit('message', { data: Uint8Array.of(0x0a, 0x02) });
            } else {
              end();
            }

            if (isClosed) {
              await expect(waiting, at).rejects.toThrow(
                new DisconnectError('the connection closed before the answer')
              );
            } else {
              await expect(waiting, at).rejects.toBeInstanceOf(CancelError);
            }

            const status = isClosed ? 'closed' : 'cancelled';

            expect(countedOf(metricsRegistry), at).toContain(
              made(`handled_total{error_type="${status}",rpc_status_code="${status}"} 1`)
            );
            expect(
              sent.filter((envelope) => {
                return envelope?.header.kind === EnvelopeKind.REQUEST;
              }),
              at
            ).toHaveLength(waits ? 0 : 1);
          }
        }
      }
    });

    // spec 9.1, 9.10: made behind a close, it goes on the next connection, which its signal's own
    // listener closes
    test('a call that an earlier close did not end fails as cancelled when its signal ends ahead of the next one', async () => {
      for (const waits of [false, true]) {
        const { emitter, transport } = createScriptedTransport();
        using router = createRouterClient(transport, {
          accessToken: waits
            ? () => {
                // one that never settles
                return Promise.withResolvers<string>().promise;
              }
            : undefined,
        });
        const controller = new AbortController();

        controller.signal.addEventListener('abort', () => {
          emitter.emit('close', false, false);
        });
        emitter.emit('close', false, false);

        const waiting = router.request(new Uint8Array(0), {
          options: { ...options, signal: controller.signal },
          procedure: service,
        });
        waiting.catch(noop);

        controller.abort();
        await expect(waiting, `waits ${waits}`).rejects.toBeInstanceOf(CancelError);
      }
    });

    // spec 9.1, 13.14: the authentication's answer, then its signal's end, both ahead of its turn
    test('a call whose signal ends once its connection authenticated, and before its request goes, goes nowhere', async () => {
      const metricsRegistry = createMetricsRegistry();
      const clock = createTestClock();
      const { deliver, sent, transport } = createScriptedTransport({ clock });
      using router = createRouterClient(transport, {
        accessToken: () => {
          return 'e30.e30.e30';
        },
        clock,
        metricsRegistry,
      });
      const controller = new AbortController();
      const asked = Promise.withResolvers<void>();

      router.on('debug', ({ direction, header }) => {
        if (direction === 'tx' && header.kind === EnvelopeKind.REQUEST) {
          asked.resolve();
        }
      });

      const waiting = router.request(new Uint8Array(0), {
        options: { ...options, signal: controller.signal },
        procedure: service,
        series: router.declareRequester(service),
      });
      waiting.catch(noop);

      await asked.promise;
      expect(sent).toHaveLength(1);
      deliver({
        header: {
          callId: 1,
          credential: OPAQUE,
          kind: EnvelopeKind.RESULT,
        },
        kind: EnvelopeKind.RESULT,
        payload: Uint8Array.of(0, 9, 39, 192),
      });
      controller.abort();

      await expect(waiting).rejects.toBeInstanceOf(CancelError);
      // * past every bound a side gives a send (spec 15.12)
      await clock.tickAsync(5_000);
      expect(sent).toHaveLength(1);
      expect(countedOf(metricsRegistry)).toContain(
        made('handled_total{error_type="cancelled",rpc_status_code="cancelled"} 1')
      );
    });

    // spec 9.1, 13.14: its function gives no token any more, or its server refuses the one it gives as
    // another's, so its client lets its connection go
    test('a call whose signal had ended as its client lets its connection go fails as cancelled, and one whose signal ends as that is told as closed', async () => {
      for (const [call, message] of [
        // its signal ended ahead of the turn that lets go
        ['waits', undefined],
        ['waits, refused', undefined],
        // its signal ended by a listener of the error that says why: one that waits, and one that went
        ['waits, told', 'accessToken gives no token any more: its connection was let go'],
        ['went, told', 'the connection closed before the answer'],
      ] as const) {
        const isWaiting = call.startsWith('waits');
        const isRefused = call.endsWith('refused');
        const given = Promise.withResolvers<string>();
        const askedAgain = Promise.withResolvers<void>();
        const gone = Array.from({ length: 4 }, () => {
          return Promise.withResolvers<void>();
        });
        let asks = 0;
        const { deliver, transport } = createScriptedTransport({ clock: createTestClock() });
        using router = createRouterClient(transport, {
          accessToken: () => {
            asks += 1;

            if (asks === 1) {
              return 'e30.e30.e30';
            }

            askedAgain.resolve();

            return isRefused ? 'e31.e31.e31' : given.promise;
          },
        });
        const controller = new AbortController();
        const make = (credential: RequestCredential | undefined, isEnded: boolean) => {
          const call = router.request(new Uint8Array(0), {
            options: { ...options, credential, signal: isEnded ? controller.signal : undefined },
            procedure: service,
          });

          call.catch(noop);

          return call;
        };

        router.on('debug', ({ direction, header }) => {
          if (direction === 'tx' && header.kind === EnvelopeKind.REQUEST) {
            gone[(header.callId - 1) / 2]?.resolve();
          }
        });

        // a session held, then ended by its server: the next call waits for another authentication
        const first = make(undefined, false);

        await gone[0]?.promise;
        deliver({
          header: { callId: 1, credential: OPAQUE, kind: EnvelopeKind.RESULT },
          kind: EnvelopeKind.RESULT,
          payload: Uint8Array.of(0, 9, 39, 192),
        });
        await gone[1]?.promise;
        deliver(sessionRequiredOf(3));
        await expect(first).rejects.toBeInstanceOf(FailureError);

        const went = make({ scheme: CredentialScheme.NONE }, !isWaiting);
        const waits = make(undefined, isWaiting);

        await askedAgain.promise;

        if (call.endsWith('told')) {
          router.on('error', () => {
            controller.abort();
          });
        }

        // the authentication it answers is behind two calls and the one before it
        if (isRefused) {
          await gone[3]?.promise;
          deliver({
            failure: SERVER_FAILURES.accessDenied,
            header: { callId: 7, kind: EnvelopeKind.FAILURE },
            kind: EnvelopeKind.FAILURE,
          });
        } else {
          given.resolve('');
        }

        if (!call.endsWith('told')) {
          controller.abort();
        }

        const ended = expect(isWaiting ? waits : went, call).rejects;

        await (message === undefined
          ? ended.toBeInstanceOf(CancelError)
          : ended.toThrow(new DisconnectError(message)));
        await expect(isWaiting ? went : waits).rejects.toBeInstanceOf(DisconnectError);
      }
    });

    // debugging 9.6: it was not its caller that cancelled it
    test('counts an authentication under way as its connection closes, or as its router is disposed of, as closed', async () => {
      for (const isDisposed of [false, true]) {
        const metricsRegistry = createMetricsRegistry();
        const { emitter, transport } = createScriptedTransport();
        using router = createRouterClient(transport, {
          accessToken: () => {
            return 'e30.e30.e30';
          },
          metricsRegistry,
        });
        const asked = Promise.withResolvers<void>();

        router.on('debug', ({ direction, header }) => {
          if (direction === 'tx' && header.kind === EnvelopeKind.REQUEST) {
            asked.resolve();
          }
        });

        const waiting = router.request(new Uint8Array(0), { options, procedure: service });
        waiting.catch(noop);

        await asked.promise;

        if (isDisposed) {
          router[Symbol.dispose]();
        } else {
          emitter.emit('close', false, false);
        }

        await expect(waiting).rejects.toBeInstanceOf(DisconnectError);
        expect(countedOf(metricsRegistry)).toContain(
          lineOf(
            'client',
            '0/authenticate'
          )('handled_total{error_type="closed",rpc_status_code="closed"} 1')
        );
      }
    });

    // ! Node ends its process on a rejection nobody hears, and the runner fails the test it comes in
    test('an access token that arrives as its connection closes, or as its router is disposed of, leaves no rejection unheard and counts no cancellation', async () => {
      for (const ends of ['a close', 'a dispose', 'a dispose within a telling']) {
        // each step of the way from the token to its request
        for (let steps = 0; steps < 8; steps += 1) {
          const at = `${ends}, ${String(steps)} steps behind the token`;
          const metricsRegistry = createMetricsRegistry();
          const { emitter, transport } = createScriptedTransport();
          const asked = Promise.withResolvers<void>();
          const given = Promise.withResolvers<string>();
          using router = createRouterClient(transport, {
            accessToken: () => {
              asked.resolve();

              return given.promise;
            },
            metricsRegistry,
          });
          const waiting = router.request(new Uint8Array(0), { options, procedure: service });
          waiting.catch(noop);

          await asked.promise;
          router.on('error', () => {
            router[Symbol.dispose]();
          });
          given.resolve('e30.e30.e30');

          for (let step = 0; step < steps; step += 1) {
            await Promise.resolve();
          }

          if (ends === 'a close') {
            emitter.emit('close', false, false);
          } else if (ends === 'a dispose') {
            router[Symbol.dispose]();
          } else {
            emitter.emit('message', { data: Uint8Array.of(0x0a, 0x02) });
          }

          await expect(waiting, at).rejects.toBeInstanceOf(DisconnectError);
          // where an unheard rejection is told, behind the microtasks
          await nextTask();
          expect(countedOf(metricsRegistry).join('\n'), at).not.toContain('cancelled');
        }
      }
    });

    // DOM Standard 3.2: a signal derived from another ends with it, before any listener runs
    test('a call given a signal derived from one whose own listener disposes of its router ends as cancelled', async () => {
      const { transport } = createScriptedTransport();
      const router = createRouterClient(transport);
      const controller = new AbortController();
      const derived = AbortSignal.any([controller.signal]);

      controller.signal.addEventListener('abort', () => {
        router[Symbol.dispose]();
      });

      const waiting = router.request(new Uint8Array(0), {
        options: { ...options, signal: derived },
        procedure: service,
      });

      controller.abort();
      await expect(waiting).rejects.toBeInstanceOf(CancelError);
    });

    // decision 0045, "From outside": it goes as it is made, so its signal can only end behind it
    test('a call made outside a telling has gone as its signal ends right behind it, and is cancelled at its peer', async () => {
      const metricsRegistry = createMetricsRegistry();
      const { sent, transport } = createScriptedTransport();
      using router = createRouterClient(transport, { metricsRegistry });
      const controller = new AbortController();
      const waiting = router.request(new Uint8Array(0), {
        options: { ...options, signal: controller.signal },
        procedure: service,
        series: router.declareRequester(service),
      });

      controller.abort();

      await expect(waiting).rejects.toBeInstanceOf(CancelError);
      expect(
        sent.map((envelope) => {
          return envelope?.header.kind;
        })
      ).toEqual([EnvelopeKind.REQUEST, EnvelopeKind.CANCEL]);
      expect(countedOf(metricsRegistry)).toContain(made('started_total{} 1'));
      expect(countedOf(metricsRegistry)).toContain(
        made('handled_total{error_type="cancelled",rpc_status_code="cancelled"} 1')
      );
    });

    // spec 9.1; debugging 9.3
    test("a call whose signal had ended as it was made is refused behind a programmer's error, and counts nothing", async () => {
      const metricsRegistry = createMetricsRegistry();
      const clock = createTestClock();
      const { sent, transport } = createScriptedTransport({ clock });
      using router = createRouterClient(transport, { clock, metricsRegistry });
      const series = router.declareRequester(service);
      const ended = { ...options, signal: AbortSignal.abort() };

      // a credential no header of its request holds, whatever its payload
      await expect(
        router.request(new Uint8Array(0), {
          options: {
            ...ended,
            credential: { scheme: CredentialScheme.JWT, token: 'a'.repeat(1_005) },
          },
          procedure: service,
          series,
        })
      ).rejects.toBeInstanceOf(ProgrammerError);
      await expect(
        router.request(new Uint8Array(0), { options: ended, procedure: service, series })
      ).rejects.toBeInstanceOf(CancelError);
      await clock.tickAsync(5_000);
      expect(sent).toEqual([]);
      expect(countedOf(metricsRegistry)).toEqual([]);
    });

    // spec 9.1
    test('keeps no listener on the signal of a call made within a telling', async () => {
      const { emitter, transport } = createScriptedTransport();
      const router = createRouterClient(transport);
      const controller = new AbortController();
      const kept: string[] = [];
      const made: Promise<unknown>[] = [];
      const { signal } = controller;

      signal.addEventListener = (type: string, listener: EventListener) => {
        kept.push('added');
        AbortSignal.prototype.addEventListener.call(signal, type, listener);
      };
      signal.removeEventListener = (type: string, listener: EventListener) => {
        kept.push('removed');
        AbortSignal.prototype.removeEventListener.call(signal, type, listener);
      };
      router.on('error', () => {
        made.push(
          router.request(new Uint8Array(0), {
            options: { ...options, signal: signal },
            procedure: service,
          })
        );
        router[Symbol.dispose]();
      });
      emitter.emit('message', { data: Uint8Array.of(0x0a, 0x02) });
      await expect(Promise.all(made)).rejects.toBeInstanceOf(DisconnectError);
      expect(made).toHaveLength(1);
      expect(
        kept.filter((what) => {
          return what === 'added';
        }).length
      ).toBe(
        kept.filter((what) => {
          return what === 'removed';
        }).length
      );
    });

    // spec 9.1
    test("a client's call that names a notification its router does not hold fails as disposed once its router was", async () => {
      const { sent, transport } = createScriptedTransport();
      const router = createRouterClient(transport);
      const subscribe = { options, procedure: service, subscribes: notificationOf([]) };

      await expect(router.request(new Uint8Array(0), subscribe)).rejects.toThrow(
        'is not the notification this router holds'
      );
      router[Symbol.dispose]();
      await expect(router.request(new Uint8Array(0), subscribe)).rejects.toThrow(
        new DisconnectError('the router was disposed')
      );
      expect(sent).toEqual([]);
    });

    // debugging 9.1.6, 10.2 and 10.3.3
    test('counts a notification heard under a subscription it holds, and a subscription dropped at this end by the failure that ends it or with its connection, never by its own cancel', async () => {
      const metricsRegistry = createMetricsRegistry();
      const clock = createTestClock();
      const { close, deliver, sent, transport } = createScriptedTransport({ clock });
      using router = createRouterClient(transport, { clock, metricsRegistry });
      const errors = recordErrors(router);
      const news = notificationOf([]);
      // subscribed under `callId`, once its answer came
      const subscribe = async (callId: number): Promise<void> => {
        await router.registerNotification(news);

        const subscribing = router.request(new Uint8Array(0), {
          options,
          procedure: service,
          subscribes: news,
        });

        deliver(resultOf(callId));
        await subscribing;
      };

      await subscribe(1);
      deliver(notificationEnvelopeOf(1));
      // under no subscription: reported, and not heard
      deliver(notificationEnvelopeOf(9));
      deliver({
        failure: { code: ProtocolCode.SESSION_REQUIRED, scope: FailureScope.PROTOCOL },
        header: { callId: 1, kind: EnvelopeKind.FAILURE },
        kind: EnvelopeKind.FAILURE,
      });
      await subscribe(3);
      await router.unregisterNotification(news);
      await subscribe(5);

      // a subscription not yet answered as its connection closes: none
      const other = notificationOf([], { ...service, procedureId: 2, procedureName: 'other' });

      await router.registerNotification(other);
      void router
        .request(new Uint8Array(0), {
          options,
          procedure: { ...service, procedureId: 2, procedureName: 'other' },
          subscribes: other,
        })
        .catch(() => {
          return undefined;
        });
      await sleep(0);
      expect(sent.at(-1)?.header).toMatchObject({ kind: EnvelopeKind.REQUEST, procedureId: 2 });
      close();

      expect(codesOf(errors)).toEqual([ProtocolCode.SUBSCRIPTION_UNKNOWN]);
      expect(
        countedOf(metricsRegistry).filter((line) => {
          return (
            line.startsWith('bead_notifications') || line.startsWith('bead_client_subscriptions')
          );
        })
      ).toEqual([
        'bead_client_subscriptions_dropped_total{rpc_method="2/echo",error_type="SESSION_REQUIRED",rpc_status_code="SESSION_REQUIRED"} 1',
        'bead_client_subscriptions_dropped_total{rpc_method="2/echo",error_type="closed",rpc_status_code="closed"} 1',
        'bead_notifications_heard_total{rpc_method="2/echo"} 1',
      ]);
    });

    // debugging 11.4
    test("observes a call on a clock whose monotonic reading moves by 100 µs, as a browser's does, as 0 or 100 µs", async () => {
      const metricsRegistry = createMetricsRegistry();
      const clock = createTestClock();
      const read: Pick<IClock, 'performance'> = clock;
      const fine = read.performance.now.bind(read.performance);
      const { deliver, transport } = createScriptedTransport({ clock });

      // coarsened as W3C High Resolution Time coarsens a browser's reading
      read.performance.now = () => {
        return Math.floor(fine() * 10) / 10;
      };

      using router = createRouterClient(transport, { clock, metricsRegistry });
      const series = router.declareRequester(service);
      // a call of 30 µs, from where the clock is now
      const callOf30 = async (callId: number): Promise<void> => {
        const answering = router.request(new Uint8Array(0), {
          options,
          procedure: service,
          series,
        });

        await clock.tickAsync(0.03);
        deliver(resultOf(callId));
        await answering;
      };

      // within one step of the reading, then across one
      await callOf30(1);
      await clock.tickAsync(0.05);
      await callOf30(3);

      expect(countedOf(metricsRegistry)).toEqual([
        made('handled_total{rpc_status_code="OK"} 2'),
        made('started_total{} 2'),
        made('duration_seconds_sum{rpc_status_code="OK"} 0.0001'),
        made('duration_seconds_count{rpc_status_code="OK"} 2'),
      ]);
      // Both calls fall in the 100 µs bucket.
      const bucketOf = (le: string, count: number): string => {
        return made(`duration_seconds_bucket{rpc_status_code="OK",le="${le}"} ${String(count)}`);
      };

      expect(
        metricsRegistry
          .exposition()
          .text.split('\n')
          .filter((line) => {
            return line.startsWith(
              'rpc_client_call_duration_seconds_bucket{rpc_system_name="bead",rpc_method="2/echo",'
            );
          })
          .slice(0, 5)
      ).toEqual([
        bucketOf('0.0001', 2),
        bucketOf('0.00025', 2),
        bucketOf('0.0005', 2),
        bucketOf('0.001', 2),
        bucketOf('0.0025', 2),
      ]);
    });
  });

  test('disposing a client router resumes its paused transport and never pauses it again', async () => {
    const { deliver, hold, pauses, transport } = createScriptedTransport();
    using router = createRouterClient(transport, { intake: { maximumUntakenEnvelopes: 2 } });

    for (const callId of [2, 4]) {
      deliver({ header: { callId, kind: EnvelopeKind.CANCEL }, kind: EnvelopeKind.CANCEL });
    }

    expect(hold.isPaused).toBe(true);
    router[Symbol.dispose]();
    deliver({ header: { callId: 6, kind: EnvelopeKind.CANCEL }, kind: EnvelopeKind.CANCEL });
    await nextTask();
    expect(hold.isPaused).toBe(false);
    expect(pauses).toEqual([true, false]);
    expect(hold.size).toBe(0);
  });

  test('a client disposed as its router pauses its transport opens no call for the message taken behind', async () => {
    for (const what of ['request', 'text'] as const) {
      const { control, deliver, transport } = createActingClient();
      const router = createRouterClient(transport, { intake: { maximumUntakenEnvelopes: 1 } });
      const errors = heardBy(router);
      let disposed: Promise<void> | undefined;
      let ran = 0;

      router.registerResolver(
        Object.assign(() => {
          ran += 1;

          return new Promise<void>(noop);
        }, ECHO)
      );
      control.pausing = () => {
        disposed ??= router[Symbol.asyncDispose]();
      };
      deliver(what === 'text' ? 'text' : requestOf(2));

      expect(disposed, what).toBeDefined();
      expect(await outcomeOf(disposed), what).toBe('settled');
      // the message's turn, queued by now, has run
      await nextTask();
      expect([ran, control.sent, errors], what).toEqual([0, 0, []]);
    }
  });

  test("what a transport throws as a client's dispose resumes it is told on error, the dispose settling", async () => {
    const { control, deliver, transport } = createActingClient();
    const router = createRouterClient(transport, { intake: { maximumUntakenEnvelopes: 1 } });
    const errors = heardBy(router);
    let disposed: Promise<void> | undefined;

    control.pausing = () => {
      disposed ??= router[Symbol.asyncDispose]();
    };
    control.resuming = () => {
      throw new Error('no resume');
    };
    deliver(
      envelopeOf({ header: { callId: 2, kind: EnvelopeKind.CANCEL }, kind: EnvelopeKind.CANCEL })
    );

    expect(disposed).toBeDefined();
    expect(await outcomeOf(disposed)).toBe('settled');
    await nextTask();
    expect(messagesOf(errors)).toEqual(['no resume']);
  });

  test('what a transport throws as it is paused is told on error though its client is disposed meanwhile', async () => {
    const { control, deliver, transport } = createActingClient();
    const router = createRouterClient(transport, { intake: { maximumUntakenEnvelopes: 1 } });
    const errors = heardBy(router);
    let disposed: Promise<void> | undefined;

    control.pausing = () => {
      disposed ??= router[Symbol.asyncDispose]();

      throw new Error('no pause');
    };
    deliver(requestOf(2));

    expect(disposed).toBeDefined();
    expect(await outcomeOf(disposed)).toBe('settled');
    await nextTask();
    expect(messagesOf(errors)).toEqual(['no pause']);
  });

  test('a client whose clock throws as a timer is cleared has each call settle, the throw told on error', async () => {
    for (const ending of ['answers', 'close', 'dispose', 'timeouts'] as const) {
      const { clock, close, control, deliver, transport } = createActingClient();
      const router = createRouterClient(transport);
      const errors = heardBy(router);
      const ids: CallId[] = [];
      const calls = [1, 2, 3].map(() => {
        return callOf(router, { ids, ...(ending === 'timeouts' ? { timeout: 200 } : {}) });
      });
      let disposed: Promise<void> | undefined;

      await nextTask();
      expect(ids, ending).toHaveLength(3);
      control.uncleared = Infinity;

      if (ending === 'answers') {
        for (const id of ids) {
          deliver(answerOf(id));
        }
      } else if (ending === 'close') {
        close();
      } else if (ending === 'dispose') {
        disposed = router[Symbol.asyncDispose]();
      } else {
        await clock.tickAsync(200);
      }

      const outcomes = await Promise.all(calls);

      await nextTask();
      expect(outcomes, ending).toEqual(
        Array<unknown>(3).fill(
          {
            answers: 'settled',
            close: 'the connection closed before the answer',
            dispose: UNANSWERED,
            timeouts: expect.stringContaining('200 milliseconds'),
          }[ending]
        )
      );
      expect(new Set(messagesOf(errors)), ending).toEqual(new Set([UNCLEARED]));
      expect(await outcomeOf(disposed), ending).toBe('settled');
    }

    // * an answer in pieces under its silence's bound, one clear refused, then each
    const total = 412;
    const payload = new Uint8Array(total).fill(7);
    const limits = {
      bufferedBytesBudget: 1_024,
      chunkBytes: 64,
      maximumEnvelopeBytes: 64,
      maximumPayloadBytes: 1_024,
      transferInactivityTimeout: 250,
      windowBytes: 1_024,
    };

    for (const uncleared of [1, Infinity]) {
      const { clock, control, deliver, transport } = createActingClient();
      const router = createRouterClient(transport, { limits });
      const errors = heardBy(router);
      const ids: CallId[] = [];
      const answered = callOf(router, { ids });

      await nextTask();

      const [callId = 0] = ids;

      deliver(
        envelopeOf({
          header: { callId, kind: EnvelopeKind.RESULT, total },
          kind: EnvelopeKind.RESULT,
          payload: payload.subarray(0, 28),
        })
      );
      await clock.tickAsync(100);
      control.uncleared = uncleared;

      for (let offset = 28; offset < total; offset += 48) {
        const piece = payload.subarray(offset, offset + 48);

        deliver(
          envelopeOf({
            header: {
              callId,
              isLast: offset + piece.length === total,
              kind: EnvelopeKind.CHUNK,
              offset,
            },
            kind: EnvelopeKind.CHUNK,
            payload: piece,
          })
        );
        await clock.tickAsync(100);
      }

      expect(await answered, String(uncleared)).toBe('settled');
      expect(new Set(messagesOf(errors)), String(uncleared)).toEqual(new Set([UNCLEARED]));
    }
  });

  test("a client's router lets go of all it holds though its transport throws as it is let go of, and gives the throw", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };

    testProcess.on('unhandledRejection', onUnhandled);

    try {
      for (const forms of [
        ['synchronous', 'asynchronous'],
        ['asynchronous', 'synchronous'],
        ['synchronous', 'synchronous'],
      ]) {
        const what = forms.join(', ');
        const { refuse, transport } = createActingClient();
        const router = createRouterClient(transport);
        const errors = heardBy(router);
        const waiting = callOf(router);

        await nextTask();
        refuse();

        for (const [index, form] of forms.entries()) {
          const given =
            form === 'synchronous'
              ? thrownBy(() => {
                  router[Symbol.dispose]();
                })
              : await outcomeOf(router[Symbol.asyncDispose]());

          // * a later synchronous one returns: the first told the throw
          expect(given, what).toBe(index > 0 && form === 'synchronous' ? 'returned' : ITS_OWN);
        }

        expect(await waiting, what).toBe(UNANSWERED);
        expect(errors, what).toEqual([]);
      }

      // Node tells a rejection nobody waits on once the microtasks behind it ran
      await nextTask();
      expect(unhandled).toEqual([]);
    } finally {
      testProcess.off('unhandledRejection', onUnhandled);
    }
  });

  test("a dispose made while a client's router's first one runs gives what that one threw", async () => {
    const { control, refuse, transport } = createActingClient();
    const router = createRouterClient(transport);
    const within: (Promise<string> | string)[] = [];

    refuse(1);

    const { removing } = control;

    control.removing = () => {
      removing?.();

      if (within.length === 0) {
        within.push(
          thrownBy(() => {
            router[Symbol.dispose]();
          }),
          outcomeOf(router[Symbol.asyncDispose]())
        );
      }
    };

    expect(
      thrownBy(() => {
        router[Symbol.dispose]();
      })
    ).toBe(ITS_OWN);
    expect([within[0], await within[1]]).toEqual(['returned', ITS_OWN]);
  });

  // decision 0003
  test("a later synchronous dispose of a client's router returns in silence, its awaited one giving the throw each time", async () => {
    const { control, refuse, transport } = createActingClient();
    const router = createRouterClient(transport);
    const dispose = (): string => {
      return thrownBy(() => {
        router[Symbol.dispose]();
      });
    };
    let asked = 0;

    refuse();
    expect(dispose()).toBe(ITS_OWN);
    control.removing = () => {
      asked += 1;
    };
    expect([dispose(), dispose()]).toEqual(['returned', 'returned']);
    expect(await outcomeOf(router[Symbol.asyncDispose]())).toBe(ITS_OWN);
    expect(await outcomeOf(router[Symbol.asyncDispose]())).toBe(ITS_OWN);
    expect(dispose()).toBe('returned');
    // * its one dispose is kept, and its transport asked no more
    expect(asked).toBe(0);
  });

  // spec 15.12.17
  test('a client pauses its transport while what its server sent is untaken past a bound', async () => {
    const { deliver, hold, pauses, transport } = createScriptedTransport();
    using router = createRouterClient(transport, { intake: { maximumUntakenEnvelopes: 2 } });
    const taken: string[] = [];

    router.on('debug', ({ direction, header }) => {
      if (direction === 'rx') {
        taken.push(`${String(header.callId)}${hold.isPaused ? ' paused' : ''}`);
      }
    });

    for (const callId of [2, 4, 6]) {
      deliver({ header: { callId, kind: EnvelopeKind.CANCEL }, kind: EnvelopeKind.CANCEL });
    }

    // paused at the second, the third held
    expect([hold.isPaused, hold.size, taken]).toEqual([true, 1, ['2', '4 paused']]);

    await nextTask();
    await sleep(0);

    expect(taken).toEqual(['2', '4 paused', '6']);
    expect([pauses, hold.isPaused]).toEqual([[true, false], false]);
  });

  test('dispose lets go of the transport, rejects what still waits, and sends nothing more', async () => {
    const { deliver, emitter, sent, transport } = createScriptedTransport();
    const router = createRouterClient(transport);
    const errors = recordErrors(router);
    const handed: IRequestResolverProps<'server'>[] = [];

    // a request of the server's, held unanswered
    router.registerResolver(
      Object.assign((props: IRequestResolverProps<'server'>) => {
        handed.push(props);

        return Promise.resolve();
      }, service)
    );
    deliver({ header: requestHeaderOf(2), kind: EnvelopeKind.REQUEST, payload: new Uint8Array(0) });

    const waiting = router.request(new Uint8Array(0), { options, procedure: service });

    await sleep(0);
    expect(handed).toHaveLength(1);
    router[Symbol.dispose]();
    sent.length = 0;
    deliver(resultOf(1));

    await expect(waiting).rejects.toBeInstanceOf(DisconnectError);
    await expect(
      router.request(new Uint8Array(0), { options, procedure: service })
    ).rejects.toBeInstanceOf(DisconnectError);
    await expect(
      router.respond(
        { payload: new Uint8Array(0) },
        handed[0] ?? { connectionHandle: 'server', header: requestHeaderOf(2) }
      )
    ).rejects.toBeInstanceOf(DisconnectError);
    expect(sent).toEqual([]);
    expect(errors).toEqual([]);
    expect(
      (['close', 'message', 'reconnect'] as const).map((event) => {
        return emitter.listenerCount(event);
      })
    ).toEqual([0, 0, 0]);
  });
});

test.describe('createRouterClient, within a telling', () => {
  // spec 9.0, 15.1; decision 0045: the client's side of the conversation of a call made as a
  // request is read, its turn deferring the refusal of an ELSEWHERE its transport carried nothing
  // beside
  test('a call a listener makes goes among what its turn defers, in the order deferred', async () => {
    const { deliver, sent, transport } = createScriptedTransport();
    using router = createRouterClient(transport, {
      credentials: {
        verify: () => {
          return Promise.resolve(undefined);
        },
      },
    });
    const made: Promise<unknown>[] = [];

    router.registerResolver(
      Object.assign(() => {
        return Promise.resolve();
      }, service)
    );
    router.on('debug', ({ direction, header }) => {
      if (direction !== 'rx' || header.kind !== EnvelopeKind.REQUEST) {
        return;
      }

      // within the turn that reads its server's command, before the refusal it defers
      made.push(
        router.request(text.encode('made'), { options, procedure: service }).catch(() => {
          return undefined;
        })
      );
    });

    // its server's command, an ELSEWHERE its transport carried nothing beside
    deliver({
      header: { ...requestHeaderOf(2), credential: { scheme: CredentialScheme.ELSEWHERE } },
      kind: EnvelopeKind.REQUEST,
      payload: new Uint8Array(0),
    });
    await sleep(0);

    expect(
      sent.map((envelope) => {
        return envelope?.kind === EnvelopeKind.FAILURE
          ? ['failure', envelope.header.callId, envelope.failure.code, envelope.failure.detail]
          : envelope?.kind === EnvelopeKind.REQUEST
            ? ['request', envelope.header.callId, text.decode(envelope.payload)]
            : envelope?.kind;
      })
    ).toEqual([
      ['request', 1, 'made'],
      ['failure', 2, ProtocolCode.SESSION_REQUIRED, 'no credential came'],
    ]);
    expect(made).toHaveLength(1);
  });

  // decision 0045: one queue of turns, the job queue, a listener's call at its tail
  test('a call a listener makes within a turn goes behind every call made before it', async () => {
    const { deliver, sent, transport } = createScriptedTransport();
    using router = createRouterClient(transport);
    const seen: string[] = [];
    const payloadsOf = () => {
      return sent.flatMap((envelope) => {
        return envelope?.kind === EnvelopeKind.REQUEST ? [[...envelope.payload]] : [];
      });
    };

    router.on('debug', ({ direction, header }) => {
      if (direction !== 'rx' || header.callId !== 1) {
        return;
      }

      // within its router's turn: a call, then a job queued after it
      const before = payloadsOf().length;

      void router.request(Uint8Array.of(3), { options, procedure: service }).catch(() => {
        return undefined;
      });
      seen.push(`sent within the listener ${String(payloadsOf().length - before)}`);
      queueMicrotask(() => {
        seen.push(`sent before the job queued after it ${String(payloadsOf().length - before)}`);
      });
    });

    const first = router.request(Uint8Array.of(1), { options, procedure: service });

    // * the first answer handed to its router in a later turn, then a call made before that turn:
    // outside any turn, it goes at once
    queueMicrotask(() => {
      deliver(resultOf(1));
    });
    void router.request(Uint8Array.of(2), { options, procedure: service }).catch(() => {
      return undefined;
    });

    await first;
    await sleep(0);

    // nothing sent within its turn; its call alone before the job queued after it
    expect(seen).toEqual(['sent within the listener 0', 'sent before the job queued after it 1']);
    // the listener's call behind the one made before its turn
    expect(payloadsOf()).toEqual([[1], [2], [3]]);
  });

  // spec 11.7; decision 0045: a step on its router's state, never deferred, as the facade calls
  // its core within the turn
  test("a subscription's call cancels the one bound before it ahead of its own request", async () => {
    const { deliver, sent, transport } = createScriptedTransport();
    using router = createRouterClient(transport);
    const notification = notificationOf([]);

    await router.registerNotification(notification);

    const first = router.request(new Uint8Array(0), {
      options,
      procedure: service,
      subscribes: notification,
    });

    deliver(resultOf(1));
    await first;

    const second = router.request(new Uint8Array(0), {
      options,
      procedure: service,
      subscribes: notification,
    });

    expect(
      sent.map((envelope) => {
        return [envelope?.kind, envelope?.header.callId];
      })
    ).toEqual([
      [EnvelopeKind.REQUEST, 1],
      [EnvelopeKind.CANCEL, 1],
      [EnvelopeKind.REQUEST, 3],
    ]);
    void second.catch(() => {
      return undefined;
    });
  });

  // spec 9.1; decision 0045, rule 4: its handle's mark at the call, its awaited dispose settled
  // once its own job ran, behind a call made before it
  test('an awaited dispose settles once a call made before it went', async () => {
    const outcomeOf = (settling: Promise<unknown>): Promise<unknown> => {
      return settling.then(
        () => {
          return 'resolved';
        },
        (reason: unknown) => {
          return reason;
        }
      );
    };
    const payloadsOf = (sent: (Envelope | undefined)[]) => {
      return sent.flatMap((envelope) => {
        return envelope?.kind === EnvelopeKind.REQUEST ? [[...envelope.payload]] : [];
      });
    };

    // outside a telling: the call goes at once
    {
      const { sent, transport } = createScriptedTransport();
      const router = createRouterClient(transport);
      const calling = outcomeOf(router.request(Uint8Array.of(1), { options, procedure: service }));

      await router[Symbol.asyncDispose]();

      expect(payloadsOf(sent)).toEqual([[1]]);
      expect(await calling).toEqual(
        new DisconnectError('the router was disposed before the answer')
      );
    }

    // * within a telling: the call and the dispose its listener makes both deferred, the call first
    {
      const { deliver, sent, transport } = createScriptedTransport();
      const router = createRouterClient(transport);
      const made: { calling: Promise<unknown>; disposing: Promise<void>; within: number }[] = [];

      router.on('debug', ({ direction, header }) => {
        if (direction !== 'rx' || header.callId !== 1 || made.length > 0) {
          return;
        }

        made.push({
          calling: outcomeOf(router.request(Uint8Array.of(2), { options, procedure: service })),
          disposing: router[Symbol.asyncDispose](),
          within: payloadsOf(sent).length,
        });
      });

      const first = router.request(Uint8Array.of(1), { options, procedure: service });

      deliver(resultOf(1));
      await first;

      const [{ calling, disposing, within } = { calling: undefined, disposing: undefined }] = made;

      await disposing;

      // sent by the time its dispose settled, none of it within the listener
      expect([within, payloadsOf(sent)]).toEqual([1, [[1], [2]]]);
      // a second settles with the first
      expect(router[Symbol.asyncDispose]()).toBe(disposing);
      expect(await calling).toEqual(
        new DisconnectError('the router was disposed before the answer')
      );
    }
  });
});

test('calls a procedure with a payload then options, and gives its result decoded', async () => {
  const { deliver, sent, transport } = createScriptedTransport();
  using router = createRouterClient(transport);
  const reported = recordErrors(router);
  const request = createServiceManager(router).getRequest(service, {
    serializer: PAYLOAD_CODECS.json,
  });
  const calling = request({ a: [1, 'two'] }, options);

  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({
    kind: EnvelopeKind.REQUEST,
    header: { callId: 1, serviceId: 2, procedureId: 1 },
  });
  expect(sent[0]?.kind === EnvelopeKind.REQUEST && sent[0].payload).toEqual(
    encoder.encode('{"a":[1,"two"]}')
  );
  deliver(resultOf(1, { payload: encoder.encode('{"a":[1,"two"]}') }));
  await expect(calling).resolves.toEqual({ a: [1, 'two'] });
  expect(reported).toEqual([]);
});

test('fails a result that does not decode here as undecodable', async () => {
  const { deliver, transport } = createScriptedTransport();
  using router = createRouterClient(transport);
  const reported = recordErrors(router);
  const calling = createServiceManager(router).getRequest(service, {
    serializer: {
      encode: PAYLOAD_CODECS.json.encode,
      decode: () => {
        throw new SyntaxError('this result does not decode here');
      },
    },
  })(1, options);

  deliver(resultOf(1, { payload: encoder.encode('1') }));
  await expect(calling).rejects.toMatchObject({
    code: ProtocolCode.PAYLOAD_UNDECODABLE,
    origin: 'local',
    side: 'client',
    procedureAddress: { serviceId: 2, procedureId: 1 },
  });
  expect(reported).toEqual([]);
});

test('answers the command its server asks it on an even call id', async () => {
  const { deliver, sent, transport } = createScriptedTransport();
  using router = createRouterClient(transport);
  const seen: unknown[] = [];

  router.registerResolver(
    Object.assign(async (props: IRequestResolverProps<'server'>) => {
      seen.push({ connectionHandle: props.connectionHandle, payload: props.payload });

      await router.respond({ payload: Uint8Array.of(7) }, props);
    }, service)
  );

  deliver({
    header: requestHeaderOf(30),
    kind: EnvelopeKind.REQUEST,
    payload: Uint8Array.of(3),
  });
  await sleep(0);

  expect(seen).toEqual([{ connectionHandle: 'server', payload: Uint8Array.of(3) }]);
  expect(sent).toEqual([
    {
      header: { callId: 30, kind: EnvelopeKind.RESULT },
      kind: EnvelopeKind.RESULT,
      payload: Uint8Array.of(7),
    },
  ]);

  const pipe = createPipedTransports({ connectionHandle: 'type=MEMORY;ip=local;ordinal=1' });
  using server = createRouterServer(pipe.server);
  using client = createRouterClient(pipe.client);
  const json = PAYLOAD_CODECS.json;
  const ask: IProcedure = {
    serviceId: 1,
    procedureId: 8,
    procedureName: 'ask',
    serviceRevision: 1,
  };
  const clockOf: IProcedure = {
    serviceId: 1,
    procedureId: 9,
    procedureName: 'clock',
    serviceRevision: 1,
  };
  const serverServices = createServiceManager(server);
  const clientServices = createServiceManager(client);
  const command = serverServices.getCommand(clockOf, { serializer: json });
  const received: number[] = [];
  const reports: unknown[] = [];

  server.on('error', (error) => {
    reports.push(error);
  });
  client.on('error', (error) => {
    reports.push(error);
  });
  serverServices.getRequestResolver(ask, { serializer: json })(
    async ({ connectionHandle }, response) => {
      return response(
        await command.to(connectionHandle)('What time is it where you are?', { timeout: 1_000 })
      );
    }
  );
  clientServices.getCommandResolver(clockOf, { serializer: json })((request, response) => {
    expect(request.payload).toBe('What time is it where you are?');
    return response('noon');
  });
  client.on('debug', ({ direction, header }) => {
    if (direction === 'rx' && header.kind === EnvelopeKind.REQUEST) {
      received.push(header.callId);
    }
  });
  pipe.open();
  await expect(clientServices.getRequest(ask, { serializer: json })(null, options)).resolves.toBe(
    'noon'
  );
  expect(received).toEqual([2]);
  expect(reports).toEqual([]);
});

test('asks for no token over a transport that leaves the machine in the clear (spec 13.14.9)', async () => {
  const clock = createTestClock();
  const { sent, transport } = createScriptedTransport({ clock, isSecure: false });
  let asks = 0;
  const metricsRegistry = createMetricsRegistry();
  using client = createRouterClient(transport, {
    metricsRegistry,
    accessToken: () => {
      asks += 1;

      return 'ada';
    },
  });

  const series = client.declareRequester(ECHO);
  await expect(
    client.request(new Uint8Array(), { options: { timeout: 5_000 }, procedure: ECHO, series })
  ).rejects.toMatchObject({
    code: ProtocolCode.DESTINATION_UNREACHABLE,
  });
  await clock.tickAsync(14_000);
  expect(asks).toBe(0);
  expect(sent).toEqual([]);
  expect(metricsRegistry.exposition().text).toContain(
    'bead_client_call_handled_total{rpc_method="1/echo",error_type="DESTINATION_UNREACHABLE",rpc_status_code="DESTINATION_UNREACHABLE"} 1\n'
  );
});

test('fails an authentication answered what is no time left (spec 13.13.4)', async () => {
  for (const { bytes, name, refused } of VECTORS.authenticationAnswers) {
    if (!refused) {
      continue;
    }

    const { deliver, sent, transport } = createScriptedTransport();
    using client = createRouterClient(transport, {
      accessToken: () => {
        return 'ada';
      },
    });
    const outcome = expect(
      client.request(new Uint8Array(), { options: { timeout: 5_000 }, procedure: ECHO })
    ).rejects.toThrow('an authentication was answered what is no time left');

    await expect
      .poll(() => {
        return sent[0]?.header;
      })
      .toMatchObject({ serviceId: 0, procedureId: 1 });
    deliver(resultOf(sent[0]?.header.callId ?? 0, { payload: fromHexadecimal(bytes) }));
    await outcome;
    expect(sent, name).toHaveLength(1);
  }
});

const scriptAuthentication = () => {
  const clock = createTestClock();
  const { deliver, sent, transport } = createScriptedTransport({ clock });
  let asks = 0;
  let read = 0;
  const client = createRouterClient(transport, {
    accessToken: () => {
      asks += 1;

      return 'person-' + String(asks);
    },
  });

  const next = async (): Promise<IRequestHeader> => {
    await expect
      .poll(() => {
        return sent[read]?.kind;
      })
      .toBe(EnvelopeKind.REQUEST);
    const envelope = sent[read];
    read += 1;
    if (envelope?.kind !== EnvelopeKind.REQUEST) {
      throw new Error('no request was sent');
    }

    return envelope.header;
  };

  return {
    authenticateWith: async (credential: Announcement, left = 60_000) => {
      const header = await next();
      expect(header).toMatchObject({ procedureId: 1, serviceId: 0 });
      const payload = new Uint8Array(4);
      new DataView(payload.buffer).setUint32(0, left);
      deliver(resultOf(header.callId, { credential, payload }));
    },
    asks: () => {
      return asks;
    },
    client,
    clock,
    deliver,
    next,
    request: (credential?: typeof ENDED) => {
      return client.request(new Uint8Array(), {
        options: { credential, timeout: 20_000 },
        procedure: ECHO,
      });
    },
  };
};

test('takes its session again from an authentication answered after an older NONE (spec 13.3)', async () => {
  const scripted = scriptAuthentication();
  using _client = scripted.client;
  const older = scripted.request(ENDED);
  const earlier = await scripted.next();
  const first = scripted.request();
  await scripted.authenticateWith(OPAQUE);
  const firstCall = await scripted.next();
  expect(firstCall.credential).toEqual(OPAQUE);
  scripted.deliver(resultOf(firstCall.callId));
  await first;
  scripted.deliver(resultOf(earlier.callId, { credential: ENDED }));
  await older;

  const renewed = scripted.request();
  await scripted.authenticateWith(OPAQUE);
  for (const index of [0, 1, 2]) {
    const call = index === 0 ? renewed : scripted.request();
    const header = await scripted.next();
    expect(header.credential).toEqual(OPAQUE);
    scripted.deliver(resultOf(header.callId));
    await call;
  }
  expect(scripted.asks()).toBe(2);
});

test('ends its session at the refusal of a call that presented it, and at none of an older one (spec 13.14.4)', async () => {
  const scripted = scriptAuthentication();
  using _client = scripted.client;
  const old = expect(scripted.request()).rejects.toMatchObject({
    code: ProtocolCode.SESSION_REQUIRED,
  });
  await scripted.authenticateWith(OPAQUE, 10_000);
  const earlier = await scripted.next();
  expect(earlier.credential).toEqual(OPAQUE);
  await scripted.clock.tickAsync(5_000);
  await scripted.authenticateWith(OTHER_OPAQUE);
  scripted.deliver(sessionRequiredOf(earlier.callId));
  await old;

  const next = scripted.request();
  const header = await scripted.next();
  expect(header.credential).toEqual(OTHER_OPAQUE);
  scripted.deliver(resultOf(header.callId));
  await next;
  await scripted.clock.tickAsync(14_000);
  expect(scripted.asks()).toBe(2);

  const current = expect(scripted.request()).rejects.toMatchObject({
    code: ProtocolCode.SESSION_REQUIRED,
  });
  const currentHeader = await scripted.next();
  expect(currentHeader.credential).toEqual(OTHER_OPAQUE);
  scripted.deliver(sessionRequiredOf(currentHeader.callId));
  await current;
  const resumed = scripted.request();
  await scripted.authenticateWith(OTHER_OPAQUE);
  const resumedHeader = await scripted.next();
  expect(resumedHeader.credential).toEqual(OTHER_OPAQUE);
  scripted.deliver(resultOf(resumedHeader.callId));
  await resumed;
  expect(scripted.asks()).toBe(3);
});

test("refuses an access token's function beside a default credential", () => {
  expect(() => {
    return createRouterClient(createScriptedTransport().transport, {
      accessToken: () => {
        return 'ada';
      },
      credential: JWT,
    });
  }).toThrow('a client is given an accessToken or a default credential, never both');
});
