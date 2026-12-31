import { authenticationOf } from '../../envelope/authenticate';
import { lineOf } from './core-fixtures';
import { createHmac } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, test } from '@playwright/test';
import { WebSocketServer } from 'ws';
import { createWebSocketClient } from '../../websocket/websocket-client';
import { createServer } from '../../server';
import { allClosed, host, IMPLEMENTATIONS } from '../../transport/__tests__/fixtures';
import { untilHolds } from '../../broker/__tests__/name-control';
import { createWebSocketTransportServer } from '../../websocket/websocket-transport-server';
import { createMemoryTransportServer } from '../../memory/memory-transport-server';
import { createMemoryTransportClient } from '../../memory/memory-transport-client';
import type {
  ITransportServerConnection,
  TransportServerConnectionHandle,
} from '../../transport/server-types';
import { createEmitter } from '../../runtime/emitter';
import { createHold, type IHold } from '../../transport/hold';
import { nextTask } from '../../runtime/later-task';
import { noop } from '../../runtime/noop';
import type { ITransportMessage } from '../../transport/types';
import { bytesOf, readEnvelope } from '../../envelope/envelope';
import { headerBytesOf } from '../../envelope/header';
import { createPayloadPlacement } from '../payload-placement';
import { requestOf as describeRequest } from '../../service/descriptors';
import { createServiceServer } from '../../service/server';
import { connectionSessionOf } from '../../credentials/call-session';
import { toSessionToken } from '../../envelope/identifiers';
import { createServiceManager, filterDebug } from '../../service/service-manager';
import type {
  Credential,
  Envelope,
  IBeforeRequest,
  ICallSession,
  ICredentials,
  IElsewhereSession,
  IFailure,
  IHandedRequestHeader,
  INotificationLike,
  IProcedure,
  IRequestHeader,
  IRequestResolverDependencies,
  IRequestResolverProps,
  OutgoingEnvelope,
  RequestCredential,
  RouterLimitsOptions,
  SessionOf,
} from '../types';
import type { IRelayOptions, RelayTarget } from '../server-types';
import {
  createTestClock,
  delaysOn,
  type TestClock,
  timersUntil,
  trapUncaught,
} from '../../transport/__tests__/fixtures';
import { callOf, createActingServer, heardBy, ITS_OWN, thrownBy, UNANSWERED } from './acting';
import { callIdsOf, countedOf, createPipedTransports, envelopeOf } from './fixtures';
import { createRouterClient } from '../router-client';
import { VECTORS } from '../../envelope/__tests__/vectors';
import {
  CancelError,
  CLIENT_FAILURES,
  createMetricsRegistry,
  createRouterServer as createPublicRouterServer,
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
  requireCredential,
  requireSession,
  SERVER_FAILURES,
  shareLegBSession,
  TimeoutError,
  type IClock,
  type IJwtKey,
  type IJwtSetKey,
  type IRouterServerTransportLike,
} from '../router-server';
import type { IRouterServerInternal, IRouterServerOptions } from '../server-types';

// helpers

type Handle = TransportServerConnectionHandle;

/** `createRouterServer` with the members its public type leaves out, such as its subscriptions. */
const createRouterServer = createPublicRouterServer as <
  Transport extends IRouterServerTransportLike,
>(
  transport: Transport,
  options?: IRouterServerOptions
) => IRouterServerInternal<Transport>;

interface ISentEnvelope {
  connectionHandle: Handle;
  envelope: Envelope | undefined;
}

const first: Handle = 'type=WS;ip=127.0.0.1;port=50001;ordinal=1';
const second: Handle = 'type=WS;ip=127.0.0.1;port=50002;ordinal=1';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const text = {
  decode: (bytes: Uint8Array) => {
    return decoder.decode(bytes);
  },
  encode: (value: string) => {
    return encoder.encode(value);
  },
};

/** What a side that answers reads and writes: text. */
const answering = { ...text, encodeNotification: text.encode };
/** What a side that asks writes and reads: text. */
const asking = { ...text, decodeNotification: text.decode };

const echo: IProcedure = {
  procedureId: 1,
  procedureName: 'echo',
  serviceId: 2,
  serviceRevision: 3,
};
const news: IProcedure = {
  procedureId: 5,
  procedureName: 'news',
  serviceId: 2,
  serviceRevision: 3,
};
const unsubscribeProcedure: IProcedure = {
  procedureId: 6,
  procedureName: 'unsubscribe',
  serviceId: 2,
  serviceRevision: 3,
};
const options = { timeout: 1_000 };

const TOKEN = toSessionToken(new Uint8Array(16).fill(7));
const OTHER_TOKEN = toSessionToken(new Uint8Array(16).fill(8));

// what an answer announces: the session, by its token
const OPAQUE = Object.freeze({ scheme: CredentialScheme.OPAQUE, token: TOKEN });

// a JWT's clock, keys and tokens, the application's and its key set's
const NOW = Date.parse('2026-01-01T00:00:00Z');
const AUDIENCE = 'https://bead.example';
const ISSUER = 'https://issuer.example';
const SET_ISSUER = 'https://keys.example';
const SET_KID = 'set-1';
// keys of these tests' own, 32 bytes each: one given, one its key set answers
const SECRET = Buffer.alloc(32, 1);
const SET_SECRET = Buffer.alloc(32, 2);
const KEY: IJwtKey = Object.freeze({
  algorithm: 'HS256',
  issuer: ISSUER,
  jwk: { k: SECRET.toString('base64url'), kty: 'oct' },
});
const SET_KEY: IJwtSetKey = Object.freeze({
  algorithm: 'HS256',
  jwk: { k: SET_SECRET.toString('base64url'), kid: SET_KID, kty: 'oct' },
});

/**
 * An access token for grace, ending at `exp`, in seconds, `claims` over its own: under
 * {@link KEY}'s secret, or, naming `kid`, under the key the key set answers for {@link SET_ISSUER}.
 */
const jwtOf = (
  exp: number,
  { claims: extra = {}, kid }: { claims?: Record<string, unknown>; kid?: string } = {}
): string => {
  const part = (value: object): string => {
    return Buffer.from(JSON.stringify(value)).toString('base64url');
  };
  const header = part({ alg: 'HS256', typ: 'at+jwt', ...(kid === undefined ? {} : { kid }) });
  const claims = part({
    aud: AUDIENCE,
    exp,
    iss: kid === undefined ? ISSUER : SET_ISSUER,
    sub: 'grace',
    ...extra,
  });
  const signature = createHmac('sha256', kid === undefined ? SECRET : SET_SECRET)
    .update(`${header}.${claims}`)
    .digest('base64url');

  return `${header}.${claims}.${signature}`;
};

/** A key set for {@link SET_ISSUER} that records each ask, and answers as each is settled. */
const createKeySet = () => {
  const asks: { issuer: string; settle: PromiseWithResolvers<readonly IJwtSetKey[]> }[] = [];

  return {
    asks,
    keySet: {
      ask: (issuer: string) => {
        const settle = Promise.withResolvers<readonly IJwtSetKey[]>();

        asks.push({ issuer, settle });

        return settle.promise;
      },
      issuers: [SET_ISSUER],
    },
  };
};

/** A client's request for `procedure`, on `callId`, presenting `credential`, carrying `payload`. */
const requestOf = (
  callId: number,
  {
    credential,
    destinationId,
    opensSubscription,
    payload = new Uint8Array(0),
    procedure = echo,
  }: {
    credential?: Credential;
    destinationId?: number;
    opensSubscription?: true;
    payload?: Uint8Array;
    procedure?: IProcedure;
  } = {}
): OutgoingEnvelope => {
  return {
    header: {
      callId,
      credential,
      destinationId,
      kind: EnvelopeKind.REQUEST,
      opensSubscription,
      procedureId: procedure.procedureId,
      serviceId: procedure.serviceId,
    },
    kind: EnvelopeKind.REQUEST,
    payload,
  };
};

/**
 * A client's request `callId` that opens a subscription to `procedure`, `news` when not given,
 * presenting `credential`.
 */
const subscribingOf = (
  callId: number,
  {
    credential,
    payload,
    procedure = news,
  }: { credential?: Credential; payload?: Uint8Array; procedure?: IProcedure } = {}
): OutgoingEnvelope => {
  return requestOf(callId, {
    ...(credential === undefined ? {} : { credential }),
    opensSubscription: true,
    procedure,
    ...(payload === undefined ? {} : { payload }),
  });
};

/** A client's request `callId` that opens a subscription to `news`, paced. */
const pacedOf = (callId: number, payload = new Uint8Array(0)): OutgoingEnvelope => {
  return {
    header: {
      callId,
      kind: EnvelopeKind.REQUEST,
      opensSubscription: true,
      paced: true,
      procedureId: news.procedureId,
      serviceId: news.serviceId,
    },
    kind: EnvelopeKind.REQUEST,
    payload,
  };
};

/** A client's credit of the notifications of its subscription `callId`, up to `creditEnd`. */
const pacedCreditOf = (callId: number, creditEnd: number): OutgoingEnvelope => {
  return {
    header: { callId, creditEnd, kind: EnvelopeKind.CREDIT, paced: true },
    kind: EnvelopeKind.CREDIT,
  };
};

/** A client's cancel of its call `callId`. */
const cancelOf = (callId: number): OutgoingEnvelope => {
  return { header: { callId, kind: EnvelopeKind.CANCEL }, kind: EnvelopeKind.CANCEL };
};

const resultOf = (callId: number, payload = new Uint8Array(0)): OutgoingEnvelope => {
  return { header: { callId, kind: EnvelopeKind.RESULT }, kind: EnvelopeKind.RESULT, payload };
};

/**
 * A transport server that records what it sends, read as a client reads it, and the credential it
 * is given beside it, delivers what a test gives, with what its transport carried, and carries a
 * credential, securely, unless told otherwise. A connection its router paused holds what the test
 * delivers, in order, until resumed; `paces` holds each pause and resume, by connection. It runs
 * on the clock it is given, the platform's by default.
 */
const createScriptedTransport = ({
  carriesCredential = true,
  clock = PLATFORM_CLOCK,
  isSecure = true,
}: { carriesCredential?: boolean; clock?: IClock | undefined; isSecure?: boolean } = {}) => {
  const emitter = createEmitter<{
    close: [wasClean: boolean, connectionHandle: Handle];
    connection: [connection: ITransportServerConnection, connectionHandle: Handle];
    message: [message: ITransportMessage, connectionHandle: Handle];
  }>();
  const sent: ISentEnvelope[] = [];
  // each envelope sent, as its bytes went
  const raw: Uint8Array[] = [];
  const carried: (string | undefined)[] = [];
  const paces: string[] = [];
  const holds = new Map<Handle, IHold<ITransportMessage>>();
  const holdOf = (connectionHandle: Handle): IHold<ITransportMessage> => {
    const known = holds.get(connectionHandle);

    if (known !== undefined) {
      return known;
    }

    const hold = createHold((message: ITransportMessage) => {
      emitter.emit('message', message, connectionHandle);
    });

    holds.set(connectionHandle, hold);

    return hold;
  };
  const nameOf = (connectionHandle: Handle): string => {
    return connectionHandle === first ? 'first' : 'second';
  };
  const control = {
    /** Called with each envelope as it is handed over, before the send settles. */
    onSend: undefined as ((sentEnvelope: ISentEnvelope) => void) | undefined,
    /** What the next send waits on, when set: it settles as the test settles it. */
    pending: undefined as PromiseWithResolvers<void> | undefined,
    /** What a send to each connection rejects with, when set. */
    sendErrors: new Map<Handle, Error>(),
  };

  const transport: IRouterServerTransportLike = {
    carriesCredential: () => {
      return carriesCredential;
    },
    clock,
    isSecure: () => {
      return isSecure;
    },
    off: emitter.off,
    on: emitter.on,
    pause: (connectionHandle) => {
      paces.push(`pause ${nameOf(connectionHandle)}`);
      holdOf(connectionHandle).pause();
    },
    resume: (connectionHandle) => {
      paces.push(`resume ${nameOf(connectionHandle)}`);
      holdOf(connectionHandle).resume();
    },
    send: ({ credential, data }, connectionHandle) => {
      carried.push(credential);
      raw.push(bytesOf(data).slice());

      const sentEnvelope = {
        connectionHandle,
        envelope: readEnvelope(bytesOf(data), {
          failures: CLIENT_FAILURES,
          maximumEnvelopeBytes: Number.MAX_SAFE_INTEGER,
        }),
      };
      const sendError = control.sendErrors.get(connectionHandle);
      const { pending } = control;

      sent.push(sentEnvelope);
      control.onSend?.(sentEnvelope);

      if (pending !== undefined) {
        control.pending = undefined;

        return pending.promise;
      }

      return sendError === undefined ? Promise.resolve() : Promise.reject(sendError);
    },
  };

  const open = (connectionHandle: Handle) => {
    emitter.emit('connection', { request: {}, socket: {} }, connectionHandle);
  };

  const close = (connectionHandle: Handle) => {
    emitter.emit('close', false, connectionHandle);
  };

  const deliver = (connectionHandle: Handle, envelope: OutgoingEnvelope | Uint8Array) => {
    holdOf(connectionHandle).offer({
      data: envelope instanceof Uint8Array ? envelope : envelopeOf(envelope),
    });
  };

  // as `deliver`, with what its transport carried beside it
  const carry = (
    connectionHandle: Handle,
    { credential, envelope }: { credential: string; envelope: OutgoingEnvelope }
  ) => {
    holdOf(connectionHandle).offer({ credential, data: envelopeOf(envelope) });
  };

  // whether its router paused a connection, and what it holds of it
  const isPaused = (connectionHandle: Handle): boolean => {
    return holdOf(connectionHandle).isPaused;
  };
  const heldOf = (connectionHandle: Handle): number => {
    return holdOf(connectionHandle).size;
  };

  return {
    carried,
    carry,
    close,
    control,
    deliver,
    emitter,
    heldOf,
    isPaused,
    open,
    paces,
    raw,
    sent,
    transport,
  };
};

const recordErrors = (router: ReturnType<typeof createRouterServer>) => {
  const errors: [Error, string | undefined][] = [];

  router.on('error', (error, connectionHandle) => {
    errors.push([error, connectionHandle]);
  });

  return errors;
};

const ELSEWHERE = Object.freeze({ scheme: CredentialScheme.ELSEWHERE });

/** A resolver of `news` that answers nothing, so its answer subscribes. */
const notifying = (router: ReturnType<typeof createRouterServer>) => {
  return Object.assign(
    (request: IRequestResolverProps<Handle>) => {
      return router.respond({ payload: text.encode('') }, request);
    },
    news,
    { notify: noop }
  );
};

/** A resolver of `echo` that answers what it was sent. */
const echoing = (router: ReturnType<typeof createRouterServer>) => {
  return Object.assign((request: IRequestResolverProps<Handle>) => {
    return router.respond({ payload: request.payload }, request);
  }, echo);
};

/** A resolver of `echo` no call of a test reaches, asked its admission by `admit`, when given. */
const unreached = (admit?: () => IFailure) => {
  return Object.assign(
    () => {
      return Promise.reject<void>(new Error('its resolver runs for no call of this test'));
    },
    echo,
    admit === undefined ? {} : { admit }
  );
};

/** Each error reported, as its failure's code or its message, and the connection named. */
const reportedOf = (errors: [Error, string | undefined][]) => {
  return errors.map(([error, connectionHandle]) => {
    return [error instanceof FailureError ? error.code : error.message, connectionHandle];
  });
};

/** What was sent: the connection, the kind, the call id, and a failure's code or a payload's text. */
const answersOf = (sent: ISentEnvelope[]) => {
  return sent.map(({ connectionHandle, envelope }) => {
    if (envelope?.kind === EnvelopeKind.FAILURE) {
      return [connectionHandle, 'failure', envelope.header.callId, envelope.failure.code];
    }

    return [
      connectionHandle,
      envelope?.kind === EnvelopeKind.RESULT ? 'result' : envelope?.kind,
      envelope?.header.callId,
      envelope === undefined ||
      envelope.kind === EnvelopeKind.CANCEL ||
      envelope.kind === EnvelopeKind.CREDIT
        ? undefined
        : text.decode(envelope.payload),
    ];
  });
};

const recordActivity = (router: ReturnType<typeof createRouterServer>) => {
  const activity: string[] = [];

  router.on('activity', (what, connectionHandle) => {
    activity.push(`${what} ${connectionHandle === first ? 'first' : 'second'}`);
  });

  return activity;
};

// definition

test('a token provider that panics fails only its answer and the next answer can announce', async () => {
  const { deliver, sent, transport } = createScriptedTransport();
  let called = false;
  using router = createRouterServer(transport, {
    sessionTokenOf: () => {
      if (!called) {
        called = true;

        throw new Error('no session');
      }

      return TOKEN;
    },
  });
  const services = createServiceManager(router);
  const errors = recordErrors(router);

  services.getRequestResolver(echo, { serializer: answering })((request, response) => {
    return response(`${request.payload}!`);
  });
  deliver(first, requestOf(1, { payload: text.encode('hi') }));
  await sleep(0);

  expect(sent).toEqual([]);
  expect(errors).toHaveLength(1);
  deliver(first, requestOf(3, { payload: text.encode('ho') }));
  await sleep(0);

  expect(answersOf(sent)).toEqual([[first, 'result', 3, 'ho!']]);
  expect(sent[0]?.envelope?.header).toMatchObject({
    credential: { scheme: CredentialScheme.OPAQUE, token: TOKEN },
  });
});

test('requests that fail in their resolver or do not read are reported with their connection', async () => {
  const { control, deliver, emitter, sent, transport } = createScriptedTransport();
  using router = createRouterServer(transport);
  const errors = recordErrors(router);

  router.registerResolver(
    Object.assign(() => {
      return Promise.reject(new Error('rejected'));
    }, echo)
  );
  router.registerResolver(
    Object.assign(() => {
      throw new Error('thrown');
    }, news)
  );
  deliver(first, requestOf(1));
  await sleep(0);
  deliver(second, subscribingOf(1));
  await sleep(0);
  emitter.emit('message', { data: 'text' }, first);
  await sleep(0);

  const gone = new Error('gone');

  control.sendErrors.set(second, gone);
  deliver(second, requestOf(3, { procedure: { ...echo, serviceId: 99 } }));
  await sleep(0);

  expect(reportedOf(errors)).toEqual([
    ['rejected', first],
    ['thrown', second],
    [ProtocolCode.ENVELOPE_MALFORMED, first],
    ['gone', second],
  ]);
  expect(errors[3]?.[0]).toBe(gone);
  expect(answersOf(sent)).toEqual([
    [first, 'failure', 1, ProtocolCode.PROCEDURE_FAILED],
    [second, 'failure', 1, ProtocolCode.PROCEDURE_FAILED],
    [second, 'failure', 3, ProtocolCode.SERVICE_UNKNOWN],
  ]);
});

test('that fail in their resolver delivered before either settles are reported as their tasks settle after one that does not read', async () => {
  const { control, deliver, emitter, sent, transport } = createScriptedTransport();
  using router = createRouterServer(transport);
  const errors = recordErrors(router);

  router.registerResolver(
    Object.assign(() => {
      return Promise.reject(new Error('rejected'));
    }, echo)
  );
  router.registerResolver(
    Object.assign(() => {
      throw new Error('thrown');
    }, news)
  );
  deliver(first, requestOf(1));
  deliver(second, subscribingOf(1));
  emitter.emit('message', { data: 'text' }, first);
  await sleep(0);

  const gone = new Error('gone');

  control.sendErrors.set(second, gone);
  deliver(second, requestOf(3, { procedure: { ...echo, serviceId: 99 } }));
  await sleep(0);

  expect(reportedOf(errors)).toEqual([
    [ProtocolCode.ENVELOPE_MALFORMED, first],
    ['rejected', first],
    ['thrown', second],
    ['gone', second],
  ]);
  expect(errors[3]?.[0]).toBe(gone);
  expect(answersOf(sent)).toEqual([
    [first, 'failure', 1, ProtocolCode.PROCEDURE_FAILED],
    [second, 'failure', 1, ProtocolCode.PROCEDURE_FAILED],
    [second, 'failure', 3, ProtocolCode.SERVICE_UNKNOWN],
  ]);
});

test('a request its transport tells once its router is disposed reaches no resolver', async () => {
  const { deliver, sent, transport } = createScriptedTransport();
  using router = createRouterServer(transport);
  const errors = recordErrors(router);
  let resolved = 0;

  router.registerResolver(
    Object.assign(() => {
      resolved += 1;

      return Promise.resolve();
    }, echo)
  );
  router[Symbol.dispose]();
  deliver(first, requestOf(1, { payload: new TextEncoder().encode('hi') }));
  await sleep(0);

  expect([resolved, sent, errors]).toEqual([0, [], []]);
});

test("a session provider's error or panic is reported and refuses only its call", async () => {
  for (const throws of [false, true]) {
    const { deliver, sent, transport } = createScriptedTransport();
    using router = createRouterServer(transport, {
      sessionOf: ({ header }) => {
        if (header.callId === 1) {
          if (throws) {
            throw new Error('the session provider failed');
          }

          throw new TypeError('the session provider failed');
        }

        return undefined;
      },
    });
    const errors = recordErrors(router);
    const admitted: number[] = [];

    createServiceManager(router).getRequestResolver(echo, {
      serializer: answering,
      beforeRequest: ({ header }) => {
        admitted.push(header.callId);

        return true;
      },
    })((_request, response) => {
      return response('ok');
    });
    deliver(first, requestOf(1));
    deliver(first, requestOf(3));
    await sleep(0);

    expect(admitted).toEqual([3]);
    expect(answersOf(sent)).toEqual([
      [first, 'failure', 1, ProtocolCode.PROCEDURE_FAILED],
      [first, 'result', 3, 'ok'],
    ]);
    expect(sent[0]?.envelope).toMatchObject({ failure: { detail: '' } });
    expect(errors).toEqual([
      [expect.objectContaining({ message: 'the session provider failed' }), first],
    ]);
    expect(router.gauges().counts['answeringCalls']).toBe(0);
  }
});

test.describe('createRouterServer', () => {
  test("takes this package's transport server", () => {
    const transport = createWebSocketTransportServer({ WebSocketServer });
    using router = createRouterServer(transport);

    expect(router.transport).toBe(transport);
    expect(router.failures).toBe(SERVER_FAILURES);
    expect(router.notifications.subscriptions()).toEqual([]);
  });

  test("runs on its transport's clock and refuses another", () => {
    const clock = createTestClock();
    using onItsTransport = createRouterServer(
      createWebSocketTransportServer({ clock, WebSocketServer })
    );
    using onScripted = createRouterServer(createScriptedTransport({ clock }).transport);
    using same = createRouterServer(createWebSocketTransportServer({ clock, WebSocketServer }), {
      clock,
    });

    expect([onItsTransport.clock, onScripted.clock, same.clock]).toEqual([clock, clock, clock]);
    expect(() => {
      createRouterServer(createWebSocketTransportServer({ WebSocketServer }), { clock });
    }).toThrow(
      new ProgrammerError(
        "a server's router runs on the clock of its transport, the platform's, and was given another, one of its own"
      )
    );
  });

  test('refuses a transport that names no clock, which only a caller past its types can give', () => {
    const { transport } = createScriptedTransport();
    const clockless = { ...transport, clock: undefined } as unknown as IRouterServerTransportLike;
    const refusal = new ProgrammerError(
      "a server's router runs on the clock of its transport, which names none"
    );

    expect(() => {
      createRouterServer(clockless);
    }).toThrow(refusal);
    expect(() => {
      createRouterServer(clockless, { clock: PLATFORM_CLOCK });
    }).toThrow(refusal);
  });

  test.describe("a connection's requests", () => {
    test('go to the resolver registered, which answers on their call id, announcing the session once', async () => {
      const { deliver, sent, transport } = createScriptedTransport();
      using router = createRouterServer(transport, {
        sessionTokenOf: (connectionHandle) => {
          return connectionHandle === first ? TOKEN : undefined;
        },
      });
      const services = createServiceManager(router);

      services.getRequestResolver(echo, { serializer: answering })((request, response) => {
        return response(`${request.payload}!`);
      });

      deliver(first, requestOf(31, { payload: text.encode('hi') }));
      deliver(first, requestOf(33, { payload: text.encode('ho') }));
      deliver(second, requestOf(31, { payload: text.encode('hu') }));
      await sleep(0);

      expect(
        sent.map(({ connectionHandle, envelope }) => {
          return [connectionHandle, envelope];
        })
      ).toEqual([
        [
          first,
          {
            header: { callId: 31, credential: OPAQUE, kind: EnvelopeKind.RESULT },
            kind: EnvelopeKind.RESULT,
            payload: text.encode('hi!'),
          },
        ],
        [
          first,
          {
            header: { callId: 33, kind: EnvelopeKind.RESULT },
            kind: EnvelopeKind.RESULT,
            payload: text.encode('ho!'),
          },
        ],
        [
          second,
          {
            header: { callId: 31, kind: EnvelopeKind.RESULT },
            kind: EnvelopeKind.RESULT,
            payload: text.encode('hu!'),
          },
        ],
      ]);
    });

    test('requests are asked their admission once, on their header, before their payload is read', async () => {
      for (const sequential of [false, true]) {
        const { deliver, sent, transport } = createScriptedTransport();
        using router = createRouterServer(transport);
        const services = createServiceManager(router);
        const errors = recordErrors(router);
        const asked: unknown[] = [];
        const decoded: Uint8Array[] = [];

        services.getRequestResolver(echo, {
          beforeRequest: ({ connectionHandle, header }) => {
            asked.push([connectionHandle, header.callId]);
            return header.callId === 31;
          },
          serializer: {
            ...answering,
            decode: (bytes: Uint8Array) => {
              decoded.push(bytes);
              if (bytes.length === 0) {
                throw new TypeError('no text');
              }
              return text.decode(bytes);
            },
          },
        })((request, response) => {
          return response(`${request.payload}!`);
        });
        deliver(first, requestOf(31, { payload: text.encode('hi') }));
        if (sequential) {
          await sleep(0);
        }
        deliver(first, requestOf(33));
        await sleep(0);

        expect(asked).toEqual([
          [first, 31],
          [first, 33],
        ]);
        expect(decoded).toEqual([text.encode('hi')]);
        expect(answersOf(sent)).toEqual(
          sequential
            ? [
                [first, 'result', 31, 'hi!'],
                [first, 'failure', 33, ProtocolCode.ACCESS_DENIED],
              ]
            : [
                [first, 'failure', 33, ProtocolCode.ACCESS_DENIED],
                [first, 'result', 31, 'hi!'],
              ]
        );
        expect(errors).toEqual([]);
      }
    });

    test("a connection's requests are each asked their session of its sessionOf, once, their call id held, before their admission, which reads it, as their callback does", async () => {
      for (const sequential of [false, true]) {
        const { deliver, sent, transport } = createScriptedTransport();
        const order: unknown[] = [];
        const admissions: unknown[] = [];
        const callbacks: unknown[] = [];
        const [without, withSession, refused] = sequential
          ? ([1, 3, 5] as const)
          : ([31, 33, 35] as const);
        const other = sequential
          ? toSessionToken(
              Uint8Array.from({ length: 16 }, (_, index) => {
                return index + 1;
              })
            )
          : OTHER_TOKEN;
        using router = createRouterServer(transport, {
          sessionOf: ({ connectionHandle, header }, signal) => {
            order.push(['session', connectionHandle, header.callId, signal.aborted]);
            const { credential } = header;
            return credential !== undefined && 'token' in credential && credential.token === TOKEN
              ? Object.freeze({ data: 'ada' })
              : undefined;
          },
        });
        const errors = recordErrors(router);

        createServiceManager(router).getRequestResolver(echo, {
          beforeRequest: ({ header, session }) => {
            order.push(['admit', header.callId, session]);
            admissions.push(session);
            return true;
          },
          serializer: answering,
        })((request, response) => {
          order.push(['callback', request.header.callId, request.session]);
          callbacks.push(request.session);
          return response('ok');
        });

        for (const [id, credential] of [
          [without, undefined],
          [withSession, OPAQUE],
          [refused, { ...OPAQUE, token: other }],
        ] as const) {
          deliver(first, requestOf(id, credential === undefined ? {} : { credential }));
          if (sequential) {
            await sleep(0);
          }
        }
        await sleep(0);

        expect(order).toEqual(
          sequential
            ? [
                ['session', first, without, false],
                ['admit', without, undefined],
                ['callback', without, undefined],
                ['session', first, withSession, false],
                ['admit', withSession, { data: 'ada' }],
                ['callback', withSession, { data: 'ada' }],
                ['session', first, refused, false],
              ]
            : [
                ['session', first, without, false],
                ['admit', without, undefined],
                ['session', first, withSession, false],
                ['admit', withSession, { data: 'ada' }],
                ['session', first, refused, false],
                ['callback', without, undefined],
                ['callback', withSession, { data: 'ada' }],
              ]
        );
        expect(callbacks[1]).toBe(admissions[1]);
        expect(answersOf(sent)).toEqual(
          sequential
            ? [
                [first, 'result', without, 'ok'],
                [first, 'result', withSession, 'ok'],
                [first, 'failure', refused, ProtocolCode.SESSION_REQUIRED],
              ]
            : [
                [first, 'failure', refused, ProtocolCode.SESSION_REQUIRED],
                [first, 'result', without, 'ok'],
                [first, 'result', withSession, 'ok'],
              ]
        );
        expect(errors).toEqual([]);
      }
    });

    test('refused their admission never reach a callback, which would subscribe a plain request', async () => {
      const { deliver, sent, transport } = createScriptedTransport();
      using router = createRouterServer(transport);
      const services = createServiceManager(router);
      const errors = recordErrors(router);
      const reached: string[] = [];

      services.getNotificationResolver(news, {
        beforeRequest: () => {
          return false;
        },
        serializer: answering,
      })((request, response) => {
        reached.push(request.payload);
        response.registerNotification();

        return response('ok');
      });

      deliver(first, requestOf(31, { payload: text.encode('hi'), procedure: news }));
      await sleep(0);

      expect(reached).toEqual([]);
      expect(answersOf(sent)).toEqual([[first, 'failure', 31, ProtocolCode.ACCESS_DENIED]]);
      expect(errors).toEqual([]);
    });

    test('requests answered after their connection closed send nothing, so the handle is told its session anew', async () => {
      for (const openFirst of [false, true]) {
        const { close, deliver, open, sent, transport } = createScriptedTransport();
        using router = createRouterServer(transport, {
          sessionTokenOf: () => {
            return TOKEN;
          },
        });
        const services = createServiceManager(router);
        const errors = recordErrors(router);
        const { promise: closed, resolve: onClosed } = Promise.withResolvers<void>();

        services.getRequestResolver(echo, { serializer: answering })(async (request, response) => {
          if (request.payload === 'late') {
            await closed;
          }

          return response(`${request.payload}!`);
        });

        if (openFirst) {
          open(first);
        }
        deliver(first, requestOf(1, { payload: text.encode('late') }));
        await sleep(0);
        close(first);
        onClosed();
        await sleep(0);
        expect(sent).toEqual([]);
        deliver(first, requestOf(3, { payload: text.encode('again') }));
        await sleep(0);

        expect(
          sent.map(({ envelope }) => {
            return envelope?.header;
          })
        ).toEqual([{ callId: 3, credential: OPAQUE, kind: EnvelopeKind.RESULT }]);
        expect(sent[0]?.envelope?.kind === EnvelopeKind.RESULT && sent[0].envelope.payload).toEqual(
          text.encode('again!')
        );
        expect(errors).toEqual([]);
      }
    });

    test('are refused when nobody answers them, or they name a destination: this router relays nothing', async () => {
      const { deliver, sent, transport } = createScriptedTransport();
      using router = createRouterServer(transport);
      const nextCallId = callIdsOf('client');

      router.registerResolver(
        Object.assign(
          () => {
            return Promise.resolve();
          },
          { ...echo, procedureId: 9 }
        )
      );

      deliver(first, requestOf(nextCallId(), { procedure: { ...echo, serviceId: 99 } }));
      deliver(first, requestOf(nextCallId()));
      deliver(first, requestOf(nextCallId(), { destinationId: 4 }));
      deliver(first, Uint8Array.of(0xa2, 0x10, 0, 3, 0, 0, 0, 7, 0, 2, 0, 1));
      await sleep(0);

      expect(answersOf(sent)).toEqual([
        [first, 'failure', 1, ProtocolCode.SERVICE_UNKNOWN],
        [first, 'failure', 3, ProtocolCode.PROCEDURE_UNKNOWN],
        [first, 'failure', 5, ProtocolCode.DESTINATION_UNKNOWN],
        [first, 'failure', 7, ProtocolCode.LAYOUT_UNSUPPORTED],
      ]);
      expect(sent[2]?.envelope?.header).toEqual({ callId: 5, kind: EnvelopeKind.FAILURE });
    });

    test('are the only envelopes answered: any other is reported', async () => {
      const { deliver, sent, transport } = createScriptedTransport();
      using router = createRouterServer(transport);
      const errors = recordErrors(router);

      deliver(first, {
        header: { callId: 1, kind: EnvelopeKind.NOTIFICATION },
        kind: EnvelopeKind.NOTIFICATION,
        payload: new Uint8Array(0),
      });
      deliver(first, resultOf(2));
      deliver(second, Uint8Array.of(0xa2, 0x11, 0, 2, 0, 0, 0, 3));
      await sleep(0);

      expect(sent).toEqual([]);
      expect(reportedOf(errors)).toEqual([
        [ProtocolCode.KIND_UNSUPPORTED, first],
        [ProtocolCode.CALL_UNKNOWN, first],
        [ProtocolCode.LAYOUT_UNSUPPORTED, second],
      ]);
    });

    test("of the server's own parity, or on a subscription's call id, are reported on their connection, and taken on another", async () => {
      const { deliver, open, sent, transport } = createScriptedTransport();
      using router = createRouterServer(transport);
      const services = createServiceManager(router);
      const errors = recordErrors(router);

      open(first);
      open(second);
      services.getNotificationResolver(news, { serializer: answering })((_request, response) => {
        return response('ok');
      });
      deliver(first, subscribingOf(13));
      await sleep(0);
      sent.length = 0;

      deliver(first, subscribingOf(13));
      deliver(first, subscribingOf(14));
      deliver(second, subscribingOf(13));
      await sleep(0);

      expect(reportedOf(errors)).toEqual([
        [ProtocolCode.ENVELOPE_MALFORMED, first],
        [ProtocolCode.ENVELOPE_MALFORMED, first],
      ]);
      expect(answersOf(sent)).toEqual([[second, 'result', 13, 'ok']]);
      expect(router.notifications.subscriptions()).toEqual([
        { callId: 13, connectionHandle: first, procedureId: 5, serviceId: 2 },
        { callId: 13, connectionHandle: second, procedureId: 5, serviceId: 2 },
      ]);
    });

    test("whose answer's session cannot be told are answered by nothing, and reported", async () => {
      const { deliver, sent, transport } = createScriptedTransport();
      const failure = new Error('no session');
      using router = createRouterServer(transport, {
        sessionTokenOf: () => {
          throw failure;
        },
      });
      const services = createServiceManager(router);
      const errors = recordErrors(router);

      services.getRequestResolver(echo, { serializer: answering })((_request, response) => {
        return response('ok');
      });
      deliver(first, requestOf(1));
      await sleep(0);

      expect(sent).toEqual([]);
      expect(reportedOf(errors)).toEqual([['no session', first]]);
      expect(errors[0]?.[0]).toBe(failure);
    });

    test('refuse a second resolver for one procedure', () => {
      using router = createRouterServer(createScriptedTransport().transport);
      const resolver = Object.assign(() => {
        return Promise.resolve();
      }, echo);

      router.registerResolver(resolver);

      expect(() => {
        router.registerResolver(resolver);
      }).toThrow(ProgrammerError);
    });
  });

  test.describe('its own requests', () => {
    test('tells a command made with the call id its router drew, on its connection', async () => {
      const { deliver, open, transport } = createScriptedTransport();
      using router = createRouterServer(transport);
      const services = createServiceManager(router);
      const command = services.getCommand(echo, { serializer: text });
      const steps: unknown[] = [];

      services.on('debug', (_error, { callId, connectionHandle, direction, type }) => {
        steps.push([direction, type, callId, connectionHandle]);
      });
      open(first);
      open(second);

      const running = command.to(second)('run', { ...options });

      deliver(second, resultOf(2, text.encode('done')));

      await expect(running).resolves.toBe('done');
      expect(steps).toEqual([
        ['tx', 'command', 2, second],
        ['rx', 'command', 2, second],
      ]);
    });

    test("go to the connection their options name, on even call ids, and resolve with that connection's result alone", async () => {
      const { deliver, open, sent, transport } = createScriptedTransport();
      using router = createRouterServer(transport, {
        sessionTokenOf: () => {
          return TOKEN;
        },
      });
      const errors = recordErrors(router);
      const activity = recordActivity(router);

      open(first);
      open(second);

      const answering = router.request(text.encode('ping'), {
        options: { ...options, connectionHandle: first },
        procedure: echo,
      });

      await sleep(0);

      // a request presents no session
      expect(sent).toEqual([
        {
          connectionHandle: first,
          envelope: {
            header: { callId: 2, kind: EnvelopeKind.REQUEST, procedureId: 1, serviceId: 2 },
            kind: EnvelopeKind.REQUEST,
            payload: text.encode('ping'),
          },
        },
      ]);

      // the same call id, from another connection, answers nothing
      deliver(second, resultOf(2));
      deliver(first, resultOf(2, text.encode('pong')));

      expect(text.decode((await answering).payload)).toBe('pong');
      expect(reportedOf(errors)).toEqual([[ProtocolCode.CALL_UNKNOWN, second]]);
      expect(activity).toEqual(['request first', 'response first']);
    });

    test("present OPAQUE when they ask, their connection's session as sessionTokenOf gives it, and fail before they go, SESSION_REQUIRED, when it has none", async () => {
      const { deliver, open, sent, transport } = createScriptedTransport();
      // the first's session as its provider gives it as each request goes, the second's none
      const provider: { held?: typeof TOKEN } = {};
      using router = createRouterServer(transport, {
        sessionTokenOf: (connectionHandle) => {
          return connectionHandle === first ? provider.held : undefined;
        },
      });
      const asking = {
        ...options,
        credential: { scheme: CredentialScheme.OPAQUE },
      } as const;
      const presenting = (connectionHandle: Handle) => {
        return router.request(new Uint8Array(0), {
          options: { ...asking, connectionHandle },
          procedure: echo,
        });
      };
      const refused = {
        code: ProtocolCode.SESSION_REQUIRED,
        origin: 'local',
        side: 'server',
      };

      open(first);
      open(second);

      await expect(presenting(first)).rejects.toMatchObject(refused);

      // the first's provider gives one now, which the second's does not
      provider.held = TOKEN;

      await expect(presenting(second)).rejects.toMatchObject(refused);
      await sleep(0);
      expect(sent).toEqual([]);

      const answering = presenting(first);

      await sleep(0);
      deliver(first, resultOf(2));
      await answering;

      expect(
        sent.map(({ connectionHandle, envelope }) => {
          return [connectionHandle, envelope?.header];
        })
      ).toEqual([
        [
          first,
          {
            callId: 2,
            credential: OPAQUE,
            kind: EnvelopeKind.REQUEST,
            procedureId: 1,
            serviceId: 2,
          },
        ],
      ]);
    });

    test('name their connection, and it must be open; a server holds no subscription', async () => {
      const { close, open, transport } = createScriptedTransport();
      using router = createRouterServer(transport);

      await expect(
        router.request(new Uint8Array(0), { options, procedure: echo })
      ).rejects.toBeInstanceOf(ProgrammerError);
      await expect(
        router.request(new Uint8Array(0), {
          options: { ...options, connectionHandle: first },
          procedure: echo,
        })
      ).rejects.toBeInstanceOf(DisconnectError);

      open(first);

      await expect(
        router.request(new Uint8Array(0), {
          options: { ...options, connectionHandle: first },
          procedure: news,
          subscribes: {
            ...news,
            trigger: () => {
              return Promise.resolve([]);
            },
          },
        })
      ).rejects.toBeInstanceOf(ProgrammerError);

      close(first);

      await expect(
        router.request(new Uint8Array(0), {
          options: { ...options, connectionHandle: first },
          procedure: echo,
        })
      ).rejects.toBeInstanceOf(DisconnectError);
    });

    test('reach a connection that spoke before the router saw it open', async () => {
      const { deliver, sent, transport } = createScriptedTransport();
      using router = createRouterServer(transport);
      const errors = recordErrors(router);

      // an advisory kind, which is skipped
      deliver(first, Uint8Array.of(0xa1, 0x80, 0, 2, 0, 0, 0, 1));

      const answering = router.request(new Uint8Array(0), {
        options: { ...options, connectionHandle: first },
        procedure: echo,
      });

      await sleep(0);
      deliver(first, resultOf(sent.at(-1)?.envelope?.header.callId ?? 0));

      await expect(answering).resolves.toBeDefined();
      expect(errors).toEqual([]);
    });

    test('reject with the failure answered, time out, and are rejected when their connection closes', async () => {
      const { close, deliver, open, transport } = createScriptedTransport();
      using router = createRouterServer(transport);
      const request = (connectionHandle: Handle, timeout = 1_000) => {
        return router.request(new Uint8Array(0), {
          options: { connectionHandle, timeout },
          procedure: echo,
        });
      };

      open(first);
      open(second);

      const failed = request(first);

      deliver(first, {
        failure: { ...CLIENT_FAILURES.procedureUnknown, detail: 'why' },
        header: { callId: 2, kind: EnvelopeKind.FAILURE },
        kind: EnvelopeKind.FAILURE,
      });

      await expect(failed).rejects.toMatchObject({
        code: ProtocolCode.PROCEDURE_UNKNOWN,
        detail: 'why',
        origin: 'peer',
        side: 'client',
      });

      // its own timer's, after the delay it was given
      const timing = request(first, 10);

      await expect(timing).rejects.toBeInstanceOf(TimeoutError);
      await expect(timing).rejects.toMatchObject({
        message: 'no answer came in 10 milliseconds',
        timeout: 10,
      });

      const closing = request(first);
      const staying = request(second);

      await sleep(0);
      close(first);

      await expect(closing).rejects.toBeInstanceOf(DisconnectError);

      deliver(second, resultOf(8));

      await expect(staying).resolves.toBeDefined();
    });

    test('refuse a payload too large, here', async () => {
      const { open, sent, transport } = createScriptedTransport();
      using router = createRouterServer(transport);

      open(first);

      await expect(
        router.request(new Uint8Array(0x1000001), {
          options: { ...options, connectionHandle: first },
          procedure: echo,
        })
      ).rejects.toMatchObject({ code: ProtocolCode.PAYLOAD_TOO_LARGE, side: 'server' });
      expect(sent).toEqual([]);
    });
  });

  test.describe('notifications', () => {
    test("a notification's successful answer subscribes the connection under its call id, once, before the answer goes out; a plain request's does not", async () => {
      const { control, deliver, open, sent, transport } = createScriptedTransport();
      using router = createRouterServer(transport);
      const services = createServiceManager(router);
      const subscribedWhenSent: string[][] = [];

      control.onSend = ({ connectionHandle }) => {
        subscribedWhenSent.push(
          router.notifications.candidates(news).map((subscriber) => {
            return subscriber.connectionHandle === connectionHandle ? 'itself' : 'another';
          })
        );
      };

      open(first);
      open(second);

      services.getRequestResolver(echo, { serializer: answering })((_request, response) => {
        return response('plain');
      });
      services.getNotificationResolver(news, { serializer: answering })((request, response) => {
        return request.payload === 'refuse' ? response(null, { code: 1 }) : response('ok');
      });

      deliver(first, requestOf(1));
      deliver(first, subscribingOf(3, { payload: text.encode('in') }));
      deliver(first, subscribingOf(5, { payload: text.encode('in') }));
      deliver(second, subscribingOf(1, { payload: text.encode('refuse') }));
      await sleep(0);

      // the plain answer subscribed nobody; the first answer went out with its connection subscribed
      expect(subscribedWhenSent).toEqual([[], ['itself'], ['itself'], ['another']]);
      // the first subscription is kept: a later successful request moves nothing
      expect(router.notifications.subscriptions()).toEqual([
        { callId: 3, connectionHandle: first, procedureId: 5, serviceId: 2 },
      ]);
      expect(answersOf(sent)[3]).toEqual([second, 'failure', 1, 1]);
    });

    test('an ordinary request answered before any subscription takes no place: the subscription after it is kept', async () => {
      const { deliver, open, sent, transport } = createScriptedTransport();
      using router = createRouterServer(transport);
      const services = createServiceManager(router);

      open(first);

      const resolver = services.getNotificationResolver(news, { serializer: answering })((
        _request,
        response
      ) => {
        return response('ok');
      });

      deliver(first, requestOf(1, { procedure: news }));
      await sleep(0);
      deliver(first, subscribingOf(3));
      await sleep(0);
      sent.length = 0;
      await resolver.notify('flash');

      expect(router.notifications.subscriptions()).toEqual([
        { callId: 3, connectionHandle: first, procedureId: 5, serviceId: 2 },
      ]);
      expect(answersOf(sent)).toEqual([[first, EnvelopeKind.NOTIFICATION, 3, 'flash']]);
    });

    test('a callback that subscribes an ordinary request fails, is reported, and subscribes nothing', async () => {
      const { deliver, open, sent, transport } = createScriptedTransport();
      using router = createRouterServer(transport);
      const services = createServiceManager(router);
      const errors = recordErrors(router);

      open(first);
      services.getNotificationResolver(news, { serializer: answering })((_request, response) => {
        response.registerNotification();

        return response('ok');
      });

      deliver(first, requestOf(1, { procedure: news }));
      await sleep(0);

      expect(answersOf(sent)).toEqual([[first, 'failure', 1, ProtocolCode.PROCEDURE_FAILED]]);
      expect(
        errors.map(([error]) => {
          return error;
        })
      ).toEqual([expect.any(ProgrammerError)]);
      expect(router.notifications.subscriptions()).toEqual([]);
    });

    test('notify reaches each subscriber under the call id it subscribed with, and announces no session', async () => {
      const { deliver, open, sent, transport } = createScriptedTransport();
      using router = createRouterServer(transport, {
        sessionTokenOf: (connectionHandle) => {
          return connectionHandle === first ? TOKEN : OTHER_TOKEN;
        },
      });
      const services = createServiceManager(router);
      const activity = recordActivity(router);

      open(first);
      open(second);

      const resolver = services.getNotificationResolver(news, { serializer: answering })((
        _request,
        response
      ) => {
        return response('ok');
      });

      deliver(first, subscribingOf(13));
      deliver(second, subscribingOf(21));
      await sleep(0);
      sent.length = 0;
      await resolver.notify('flash');

      expect(
        sent.map(({ connectionHandle, envelope }) => {
          return [connectionHandle, envelope];
        })
      ).toEqual([
        [
          first,
          {
            header: { callId: 13, kind: EnvelopeKind.NOTIFICATION },
            kind: EnvelopeKind.NOTIFICATION,
            payload: text.encode('flash'),
          },
        ],
        [
          second,
          {
            header: { callId: 21, kind: EnvelopeKind.NOTIFICATION },
            kind: EnvelopeKind.NOTIFICATION,
            payload: text.encode('flash'),
          },
        ],
      ]);
      expect(activity).toEqual(['notification first', 'notification second']);
    });

    test('notify reaches only those its options keep', async () => {
      const { deliver, open, sent, transport } = createScriptedTransport();
      using router = createRouterServer(transport);
      const services = createServiceManager(router);
      const third: Handle = 'type=WS;ip=127.0.0.1;port=50003;ordinal=1';

      open(first);
      open(second);
      open(third);

      const resolver = services.getNotificationResolver(news, { serializer: answering })((
        _request,
        response
      ) => {
        return response('ok');
      });

      for (const connectionHandle of [first, second, third]) {
        deliver(connectionHandle, subscribingOf(1));
      }

      await sleep(0);

      const reached = async (
        notifier = resolver.notify,
        notifyOptions?: Parameters<typeof resolver.notify>[1]
      ) => {
        sent.length = 0;
        await notifier('flash', notifyOptions);

        return sent.map(({ connectionHandle }) => {
          return connectionHandle;
        });
      };

      expect(await reached()).toEqual([first, second, third]);
      expect(await reached(resolver.toOthers(second))).toEqual([first, third]);
      expect(await reached(resolver.toEach([third, first, third]))).toEqual([third, first]);
      expect(
        await reached(undefined, {
          filter: ({ connectionHandle }) => {
            return connectionHandle !== first;
          },
        })
      ).toEqual([second, third]);
      expect(
        await reached(resolver.toOthers(third), {
          filter: ({ connectionHandle }) => {
            return connectionHandle !== first;
          },
        })
      ).toEqual([second]);
    });

    test('notify sends to none when its filter throws on any', async () => {
      const { deliver, open, sent, transport } = createScriptedTransport();
      using router = createRouterServer(transport);
      const services = createServiceManager(router);
      const failure = new Error('no such user');
      const seen: unknown[] = [];

      open(first);
      open(second);
      services.on('debug', (error) => {
        seen.push(error);
      });

      const resolver = services.getNotificationResolver(news, { serializer: answering })((
        _request,
        response
      ) => {
        return response('ok');
      });

      const filter = ({ connectionHandle }: { connectionHandle: Handle }) => {
        if (connectionHandle === second) {
          throw failure;
        }

        return true;
      };

      deliver(first, subscribingOf(1));
      deliver(second, subscribingOf(1));
      await sleep(0);
      sent.length = 0;

      await resolver.notify('flash', { filter });

      expect(sent).toEqual([]);

      // its manager tells its debug event of the failure, which its router's notify throws
      expect(seen).toContain(failure);
      await expect(router.notify(text.encode('flash'), { filter, procedure: news })).rejects.toBe(
        failure
      );
      expect(sent).toEqual([]);
    });

    // spec 9.0
    test('an activity listener that throws is reported once with its connection, the listeners after it told, and the notification goes', async () => {
      const pipe = createPipedTransports({ connectionHandle: first });
      using server = createRouterServer(pipe.server);
      using client = createRouterClient(pipe.client);
      const errors = recordErrors(server);
      const failure = new Error('listener bug');
      const heard: string[] = [];
      const taken: string[] = [];
      const resolver = createServiceManager(server).getNotificationResolver(news, {
        serializer: answering,
      })((_request, response) => {
        return response('ok');
      });

      server.on('activity', () => {
        throw failure;
      });
      server.on('activity', (what, connectionHandle) => {
        heard.push(`${what} ${connectionHandle}`);
      });
      pipe.open();
      await createServiceManager(client).getNotification(news, { serializer: asking })(
        '',
        (value) => {
          taken.push(value);
        },
        options
      );

      await expect(resolver.notify('flash')).resolves.toBeUndefined();
      expect(taken).toEqual(['flash']);
      expect(heard).toEqual([`notification ${first}`]);
      expect(errors).toEqual([[failure, first]]);
    });

    // spec 11.7.3
    test('a connection that closes is no longer notified, and one that cannot take it keeps none from the others', async () => {
      const { close, control, deliver, open, sent, transport } = createScriptedTransport();
      using router = createRouterServer(transport);
      const services = createServiceManager(router);
      const errors = recordErrors(router);
      const activity = recordActivity(router);

      open(first);
      open(second);

      const resolver = services.getNotificationResolver(news, { serializer: answering })((
        _request,
        response
      ) => {
        return response('ok');
      });
      const full = new Error('full');

      deliver(first, subscribingOf(1));
      deliver(second, subscribingOf(1));
      await sleep(0);

      control.sendErrors.set(first, full);
      sent.length = 0;
      await resolver.notify('flash');

      expect(reportedOf(errors)).toEqual([['full', first]]);
      expect(errors[0]?.[0]).toBe(full);
      expect(answersOf(sent)).toEqual([
        [first, EnvelopeKind.NOTIFICATION, 1, 'flash'],
        [second, EnvelopeKind.NOTIFICATION, 1, 'flash'],
      ]);
      expect(activity).toEqual(['notification second']);

      close(first);
      sent.length = 0;
      await resolver.notify('flash');

      expect(answersOf(sent)).toEqual([[second, EnvelopeKind.NOTIFICATION, 1, 'flash']]);
      expect(errors).toHaveLength(1);
    });

    test('notify refuses a payload too large for each connection, and reports it with that connection', async () => {
      const { deliver, open, sent, transport } = createScriptedTransport();
      using router = createRouterServer(transport);
      const services = createServiceManager(router);
      const errors = recordErrors(router);

      open(first);
      services.getNotificationResolver(news, { serializer: answering })((_request, response) => {
        return response('ok');
      });
      deliver(first, subscribingOf(1));
      await sleep(0);
      sent.length = 0;

      await router.notify(new Uint8Array(0x1000001), { procedure: news });

      expect(sent).toEqual([]);
      expect(reportedOf(errors)).toEqual([[ProtocolCode.PAYLOAD_TOO_LARGE, first]]);
    });

    test("notify sends a notification in one envelope, of the router's limits, or refuses it for each connection", async () => {
      const { deliver, open, sent, transport } = createScriptedTransport();
      using router = createRouterServer(transport, {
        limits: { chunkBytes: 64, maximumEnvelopeBytes: 64, windowBytes: 128 },
      });
      const services = createServiceManager(router);
      const errors = recordErrors(router);

      open(first);
      open(second);
      services.getNotificationResolver(news, { serializer: answering })((_request, response) => {
        return response('ok');
      });
      deliver(first, subscribingOf(1));
      deliver(second, subscribingOf(1));
      await sleep(0);
      sent.length = 0;

      // its header takes 8 bytes of the 64
      await router.notify(new Uint8Array(57), { procedure: news });
      await router.notify(new Uint8Array(56), { procedure: news });

      expect(reportedOf(errors)).toEqual([
        [ProtocolCode.PAYLOAD_TOO_LARGE, first],
        [ProtocolCode.PAYLOAD_TOO_LARGE, second],
      ]);
      expect(answersOf(sent)).toHaveLength(2);
      expect(() => {
        return createRouterServer(transport, { limits: { windowBytes: 1 } });
      }).toThrow(ProgrammerError);
      // it shows them, and passes on what hears its own request handed to the transport
      expect(router.limits).toMatchObject({ chunkBytes: 64, maximumEnvelopeBytes: 64 });

      const heard: string[] = [];
      const asking = router
        .request(Uint8Array.of(1), {
          onSent: (isHanded) => {
            heard.push(String(isHanded));
          },
          options: { ...options, connectionHandle: first },
          procedure: news,
        })
        .catch((reason: unknown) => {
          return reason;
        });

      expect(heard).toEqual(['true']);
      router[Symbol.dispose]();
      expect(await asking).toBeInstanceOf(DisconnectError);
    });

    test('a connection that closes before its answer goes out is not subscribed', async () => {
      const { close, deliver, open, sent, transport } = createScriptedTransport();
      using router = createRouterServer(transport);
      const services = createServiceManager(router);
      const { promise: closed, resolve: onClosed } = Promise.withResolvers<void>();
      const { promise: answered, resolve: onAnswered } = Promise.withResolvers<void>();

      open(first);
      services.getNotificationResolver(news, { serializer: answering })(
        async (_request, response) => {
          await closed;
          await response('ok');
          onAnswered();
        }
      );

      deliver(first, subscribingOf(1));
      // its resolver handed it in a later turn, before its connection closes
      await sleep(0);
      close(first);
      onClosed();
      await answered;

      expect(router.notifications.subscriptions()).toEqual([]);
      expect(sent).toEqual([]);
    });

    test("a callback that subscribes before it answers gets its request's call id, and the one held each time after", async () => {
      const { deliver, open, sent, transport } = createScriptedTransport();
      using router = createRouterServer(transport);
      const services = createServiceManager(router);

      open(first);

      const resolver = services.getNotificationResolver(news, { serializer: answering })((
        _request,
        response
      ) => {
        return response(String(response.registerNotification()));
      });

      deliver(first, subscribingOf(7));
      deliver(first, subscribingOf(9));
      await sleep(0);

      expect(answersOf(sent)).toEqual([
        [first, 'result', 7, '7'],
        [first, 'result', 9, '7'],
      ]);
      expect(router.notifications.subscriptions()).toEqual([
        { callId: 7, connectionHandle: first, procedureId: 5, serviceId: 2 },
      ]);

      sent.length = 0;
      await resolver.notify('flash');

      expect(answersOf(sent)).toEqual([[first, EnvelopeKind.NOTIFICATION, 7, 'flash']]);
    });

    test('keeps apart the subscribing calls in flight on one connection, each settled by its own answer', async () => {
      const { deliver, open, transport } = createScriptedTransport();
      using router = createRouterServer(transport);
      const services = createServiceManager(router);
      const other: IProcedure = { ...news, procedureId: 7, procedureName: 'other' };
      const gates = new Map([
        [news.procedureId, Promise.withResolvers<void>()],
        [other.procedureId, Promise.withResolvers<void>()],
      ]);

      open(first);

      for (const procedure of [news, other]) {
        services.getNotificationResolver(procedure, { serializer: answering })(
          async (request, response) => {
            response.registerNotification();
            await gates.get(request.header.procedureId)?.promise;

            return request.payload === 'refuse' ? response(null, { code: 1 }) : response('ok');
          }
        );
      }

      deliver(first, subscribingOf(1, { payload: text.encode('refuse') }));
      deliver(first, subscribingOf(3, { payload: text.encode('in'), procedure: other }));
      await sleep(0);

      expect(router.notifications.subscriptions(first)).toEqual([
        { callId: 1, connectionHandle: first, procedureId: 5, serviceId: 2 },
        { callId: 3, connectionHandle: first, procedureId: 7, serviceId: 2 },
      ]);

      gates.get(news.procedureId)?.resolve();
      gates.get(other.procedureId)?.resolve();
      await sleep(0);

      expect(router.notifications.subscriptions(first)).toEqual([
        { callId: 3, connectionHandle: first, procedureId: 7, serviceId: 2 },
      ]);
    });

    test('what an answer subscribed goes with it when it is a failure, or does not go out', async () => {
      const { control, deliver, open, transport } = createScriptedTransport();
      using router = createRouterServer(transport);
      const services = createServiceManager(router);
      const errors = recordErrors(router);

      open(first);
      open(second);

      services.getNotificationResolver(news, { serializer: answering })((request, response) => {
        if (request.payload !== 'implicit') {
          response.registerNotification();
        }

        return request.payload === 'refuse' ? response(null, { code: 1 }) : response('ok');
      });

      // a failure answered, after its callback subscribed
      deliver(first, subscribingOf(1, { payload: text.encode('refuse') }));
      await sleep(0);

      expect(router.notifications.subscriptions()).toEqual([]);

      // answers that cannot go out, whoever subscribed
      control.sendErrors.set(second, new Error('gone'));
      deliver(second, subscribingOf(1, { payload: text.encode('explicit') }));
      // undone before the next answers, so that one subscribes the connection itself
      await sleep(0);
      deliver(second, subscribingOf(3, { payload: text.encode('implicit') }));
      await sleep(0);

      expect(router.notifications.subscriptions()).toEqual([]);
      expect(reportedOf(errors)).toEqual([
        ['gone', second],
        ['gone', second],
      ]);
    });

    test("a subscription's result too large for one envelope is refused, answered as failed, and subscribes nothing", async () => {
      const { deliver, open, sent, transport } = createScriptedTransport();
      using router = createRouterServer(transport);
      const services = createServiceManager(router);
      const errors = recordErrors(router);
      // one byte past what a result's envelope holds whole, its announcement counted: a chunk's
      // 1 MiB less its header's 8 bytes and an announcement's 20
      const large = 'x'.repeat(1_048_549);

      expect(
        headerBytesOf({ callId: 1, credential: OPAQUE, kind: EnvelopeKind.RESULT }) + large.length
      ).toBe(LIMIT_DEFAULTS.chunkBytes + 1);
      open(first);
      services.getNotificationResolver(news, { serializer: answering })((request, response) => {
        if (request.payload === 'explicit') {
          response.registerNotification();
        }

        return response(large);
      });

      // whether its callback subscribed, or its answer would have
      deliver(first, subscribingOf(1, { payload: text.encode('explicit') }));
      deliver(first, subscribingOf(3, { payload: text.encode('implicit') }));
      await sleep(0);

      expect(router.notifications.subscriptions()).toEqual([]);
      expect(answersOf(sent)).toEqual([
        [first, 'failure', 1, ProtocolCode.PROCEDURE_FAILED],
        [first, 'failure', 3, ProtocolCode.PROCEDURE_FAILED],
      ]);
      expect(reportedOf(errors)).toEqual([
        [ProtocolCode.PAYLOAD_TOO_LARGE, first],
        [ProtocolCode.PAYLOAD_TOO_LARGE, first],
      ]);
    });

    test('a callback subscribes only an open connection, and fails otherwise', async () => {
      const { close, deliver, open, sent, transport } = createScriptedTransport();
      using router = createRouterServer(transport);
      const services = createServiceManager(router);
      const errors = recordErrors(router);
      const { promise: closed, resolve: onClosed } = Promise.withResolvers<void>();
      const thrown: unknown[] = [];

      open(first);
      services.getNotificationResolver(news, { serializer: answering })(
        async (_request, response) => {
          await closed;

          try {
            await response(String(response.registerNotification()));
          } catch (reason) {
            thrown.push(reason);

            throw reason;
          }
        }
      );

      deliver(first, subscribingOf(1));
      // its resolver handed it in a later turn, before its connection closes
      await sleep(0);
      close(first);
      onClosed();
      await sleep(0);

      expect(router.notifications.subscriptions()).toEqual([]);
      expect(thrown).toEqual([expect.any(DisconnectError)]);
      // nor answered, nor reported: its connection took the call away, and its call id may be
      // another's now
      expect(sent).toEqual([]);
      expect(errors).toEqual([]);
    });

    test('a subscription goes only to a request this router dispatched: a copy of its header is refused, and subscribes nothing', async () => {
      const { deliver, open, sent, transport } = createScriptedTransport();
      using router = createRouterServer(transport);
      const errors = recordErrors(router);
      const handed: IRequestResolverProps<Handle>[] = [];

      open(first);
      router.registerResolver(
        Object.assign((props: IRequestResolverProps<Handle>) => {
          handed.push(props);

          return Promise.resolve();
        }, news)
      );
      deliver(first, subscribingOf(1));
      await sleep(0);

      const [request] = handed;

      if (request === undefined) {
        throw new Error('the request reaches its resolver');
      }

      // a copy of its header was never dispatched: no call is tied to it (spec 9.3)
      expect(() => {
        return router.subscribe({ ...request, header: { ...request.header } });
      }).toThrow(ProgrammerError);
      expect(router.notifications.subscriptions()).toEqual([]);

      // its own header subscribes it, the copy having marked nothing
      expect(router.subscribe(request)).toBe(1);
      expect(router.notifications.subscriptions()).toEqual([
        { callId: 1, connectionHandle: first, procedureId: 5, serviceId: 2 },
      ]);
      expect(sent).toEqual([]);
      expect(errors).toEqual([]);
    });

    test('a cancel takes away what its call subscribed in flight, and nothing answers it', async () => {
      const { deliver, open, sent, transport } = createScriptedTransport();
      using router = createRouterServer(transport);
      const services = createServiceManager(router);
      const errors = recordErrors(router);
      const { promise: held, resolve: release } = Promise.withResolvers<void>();

      open(first);
      services.getNotificationResolver(news, { serializer: answering })(
        async (_request, response) => {
          response.registerNotification();
          await held;

          return response('ok');
        }
      );

      deliver(first, subscribingOf(1));
      await sleep(0);

      expect(router.notifications.subscriptions(first)).toHaveLength(1);

      deliver(first, cancelOf(1));
      release();
      await sleep(0);

      expect(router.notifications.subscriptions()).toEqual([]);
      expect(sent).toEqual([]);
      expect(errors).toEqual([]);
    });

    test('a callback that subscribes once its call was cancelled subscribes nothing, and the next one is kept', async () => {
      const { deliver, open, sent, transport } = createScriptedTransport();
      using router = createRouterServer(transport);
      const services = createServiceManager(router);
      const thrown: unknown[] = [];
      const { promise: cancelled, resolve: onCancelled } = Promise.withResolvers<void>();
      let calls = 0;

      open(first);

      const newsResolver = services.getNotificationResolver(news, { serializer: answering })(async (
        _request,
        response
      ) => {
        calls += 1;

        // the first one is slow, and its requester gives up meanwhile
        if (calls === 1) {
          await cancelled;
        }

        try {
          await response(String(response.registerNotification()));
        } catch (reason) {
          thrown.push(reason);

          throw reason;
        }
      });

      deliver(first, subscribingOf(1));
      // its resolver handed it in a later turn, before its cancel comes
      await sleep(0);
      deliver(first, cancelOf(1));
      onCancelled();
      await sleep(0);

      expect(thrown).toEqual([expect.any(CancelError)]);
      expect(router.notifications.subscriptions()).toEqual([]);

      // subscribed again, it hears what comes
      deliver(first, subscribingOf(3));
      await sleep(0);
      await newsResolver.notify('flash');

      expect(answersOf(sent)).toEqual([
        [first, 'result', 3, '3'],
        [first, EnvelopeKind.NOTIFICATION, 3, 'flash'],
      ]);
    });

    test('a cancel takes an established subscription away, on its own connection alone', async () => {
      const { deliver, open, sent, transport } = createScriptedTransport();
      using router = createRouterServer(transport);
      const services = createServiceManager(router);

      open(first);
      open(second);

      const newsResolver = services.getNotificationResolver(news, { serializer: answering })((
        _request,
        response
      ) => {
        return response('ok');
      });

      deliver(first, subscribingOf(1));
      deliver(second, subscribingOf(1));
      await sleep(0);
      sent.length = 0;
      // another connection's cancel touches nothing of this one
      deliver(second, cancelOf(1));
      await newsResolver.notify('flash');

      expect(answersOf(sent)).toEqual([[first, EnvelopeKind.NOTIFICATION, 1, 'flash']]);
      expect(router.notifications.subscriptions()).toEqual([
        {
          callId: 1,
          connectionHandle: first,
          procedureId: news.procedureId,
          serviceId: news.serviceId,
        },
      ]);
    });

    /**
     * A server where a request of `hold` subscribes and waits, then fails or waits for its cancel
     * as `outcome` says, and any other subscribes at once and answers.
     */
    const createHolding = (outcome: 'answer' | 'cancel' | 'fail') => {
      const scripted = createScriptedTransport();
      const router = createRouterServer(scripted.transport);
      const services = createServiceManager(router);
      const { promise: released, resolve: release } = Promise.withResolvers<void>();

      scripted.open(first);

      const newsResolver = services.getNotificationResolver(news, { serializer: answering })(async (
        request,
        response
      ) => {
        response.registerNotification();

        if (request.payload !== 'hold') {
          return response('ok');
        }

        if (outcome === 'cancel') {
          await new Promise<void>((_resolve, reject) => {
            request.signal.addEventListener('abort', () => {
              reject(new Error('stopped'));
            });
          });
        }

        await released;

        return outcome === 'fail' ? response(null, { code: 1 }) : response('held');
      });

      // the call that holds the place, then the one answered meanwhile
      scripted.deliver(first, subscribingOf(1, { payload: text.encode('hold') }));
      scripted.deliver(first, subscribingOf(3, { payload: text.encode('subscribe') }));

      return { ...scripted, newsResolver, release, router, services };
    };

    /** The subscription of the call `callId` to `news`, on the first connection, alone. */
    const held = (callId = 1) => {
      return [
        {
          callId,
          connectionHandle: first,
          procedureId: news.procedureId,
          serviceId: news.serviceId,
        },
      ];
    };

    test.describe('a subscription answered while another call, still in flight, holds its place', () => {
      test('takes the place when that call fails, and hears what comes', async () => {
        const { newsResolver, release, router, sent } = createHolding('fail');

        await sleep(0);

        expect(router.notifications.subscriptions()).toEqual(held());

        release();
        await sleep(0);
        sent.length = 0;
        await newsResolver.notify('flash');

        expect(answersOf(sent)).toEqual([[first, EnvelopeKind.NOTIFICATION, 3, 'flash']]);
        router[Symbol.dispose]();
      });

      test('takes the place when that call is cancelled', async () => {
        const { deliver, router } = createHolding('cancel');

        await sleep(0);
        deliver(first, cancelOf(1));
        await sleep(0);

        expect(router.notifications.subscriptions()).toEqual(held(3));
        router[Symbol.dispose]();
      });

      test('takes the place when the answer of that call cannot go out', async () => {
        const { control, newsResolver, release, router, sent } = createHolding('answer');

        await sleep(0);
        control.sendErrors.set(first, new Error('gone'));
        release();
        await sleep(0);
        control.sendErrors.clear();

        expect(router.notifications.subscriptions()).toEqual(held(3));

        sent.length = 0;
        await newsResolver.notify('flash');

        expect(answersOf(sent)).toEqual([[first, EnvelopeKind.NOTIFICATION, 3, 'flash']]);
        router[Symbol.dispose]();
      });

      test('stays out once that call is answered, and does not take a place it leaves later', async () => {
        const { deliver, release, router } = createHolding('answer');

        await sleep(0);
        release();
        await sleep(0);

        expect(router.notifications.subscriptions()).toEqual(held());

        // the requester of the call that holds it lets go of it: the place is no one's
        deliver(first, cancelOf(1));

        expect(router.notifications.subscriptions()).toEqual([]);
        router[Symbol.dispose]();
      });

      test('takes nothing once cancelled, or unsubscribed, itself', async () => {
        for (const leave of ['cancel', 'unsubscribe'] as const) {
          const { deliver, release, router } = createHolding('fail');

          await sleep(0);

          if (leave === 'cancel') {
            deliver(first, cancelOf(3));
          } else {
            // waiting, it holds no subscription to take away
            expect(router.unsubscribe({ callId: 3, connectionHandle: first })).toBe(false);
          }

          release();
          await sleep(0);

          expect(router.notifications.subscriptions(), leave).toEqual([]);
          router[Symbol.dispose]();
        }
      });

      test('waits by procedure: two held on one connection each hand their own place over', async () => {
        const { deliver, open, transport } = createScriptedTransport();
        using router = createRouterServer(transport);
        const services = createServiceManager(router);
        const other: IProcedure = { ...news, procedureId: 7, procedureName: 'other' };
        const { promise: released, resolve: release } = Promise.withResolvers<void>();

        open(first);

        for (const procedure of [news, other]) {
          services.getNotificationResolver(procedure, { serializer: answering })(
            async (request, response) => {
              response.registerNotification();

              if (request.payload === 'hold') {
                await released;

                return response(null, { code: 1 });
              }

              return response('ok');
            }
          );
        }

        deliver(first, subscribingOf(1, { payload: text.encode('hold') }));
        deliver(first, subscribingOf(3, { payload: text.encode('hold'), procedure: other }));
        deliver(first, subscribingOf(5, { payload: text.encode('subscribe') }));
        deliver(first, subscribingOf(7, { payload: text.encode('subscribe'), procedure: other }));
        await sleep(0);
        release();
        await sleep(0);

        expect(router.notifications.subscriptions()).toEqual([
          { callId: 5, connectionHandle: first, procedureId: news.procedureId, serviceId: 2 },
          { callId: 7, connectionHandle: first, procedureId: other.procedureId, serviceId: 2 },
        ]);
      });

      test('is the first answered: one answered after it waits for nothing', async () => {
        const { deliver, newsResolver, release, router, sent } = createHolding('fail');

        deliver(first, subscribingOf(5, { payload: text.encode('subscribe') }));
        await sleep(0);
        release();
        await sleep(0);

        expect(router.notifications.subscriptions()).toEqual(held(3));

        sent.length = 0;
        await newsResolver.notify('flash');

        expect(answersOf(sent)).toEqual([[first, EnvelopeKind.NOTIFICATION, 3, 'flash']]);
        router[Symbol.dispose]();
      });

      test('takes no place on a connection that closed as the answer of that call failed to go out', async () => {
        const { close, control, release, router } = createHolding('answer');
        const errors = recordErrors(router);
        const sending = Promise.withResolvers<void>();

        await sleep(0);

        // the answer waits at the transport, which has it, until the close was heard, then fails
        control.pending = sending;
        release();
        await sleep(0);
        close(first);
        await sleep(0);
        sending.reject(new Error('gone'));
        await sleep(0);

        // * its resolver, which outlived its call, was told as its connection closed (spec 9.10):
        // what it fails with after is its connection's, reported by none
        expect(reportedOf(errors)).toEqual([]);
        expect(router.notifications.subscriptions()).toEqual([]);
        router[Symbol.dispose]();
      });

      test('is ended as an established one when the session ends, and takes nothing after', async () => {
        const { release, router, sent } = createHolding('fail');

        await sleep(0);
        sent.length = 0;
        await router.dropSubscriptions(first, SERVER_FAILURES.sessionRequired);
        release();
        await sleep(0);

        expect(answersOf(sent)).toEqual([
          [first, 'failure', 3, ProtocolCode.SESSION_REQUIRED],
          [first, 'failure', 1, 1],
        ]);
        expect(router.notifications.subscriptions()).toEqual([]);
        router[Symbol.dispose]();
      });
    });

    test('a subscription answered once another holds its place, answered already, waits for nothing', async () => {
      const { deliver, open, transport } = createScriptedTransport();
      using router = createRouterServer(transport);
      const services = createServiceManager(router);

      open(first);
      services.getNotificationResolver(news, { serializer: answering })((_request, response) => {
        return response(String(response.registerNotification()));
      });
      deliver(first, subscribingOf(1));
      await sleep(0);
      deliver(first, subscribingOf(3));
      await sleep(0);
      // the place is left, and no one takes it
      deliver(first, cancelOf(1));

      expect(router.notifications.subscriptions()).toEqual([]);
    });

    test('a callback that subscribes as the router is disposed hears a DisconnectError', async () => {
      const { deliver, open, transport } = createScriptedTransport();
      const router = createRouterServer(transport);
      const services = createServiceManager(router);
      const errors = recordErrors(router);
      const thrown: unknown[] = [];

      open(first);
      services.getNotificationResolver(news, { serializer: answering })((request, response) => {
        return new Promise((_resolve, reject) => {
          request.signal.addEventListener('abort', () => {
            try {
              response.registerNotification();
            } catch (reason) {
              thrown.push(reason);
            }

            reject(new Error('stopped'));
          });
        });
      });

      deliver(first, subscribingOf(1));
      await sleep(0);
      router[Symbol.dispose]();
      await sleep(0);

      expect(thrown).toEqual([expect.any(DisconnectError)]);
      expect(router.notifications.subscriptions()).toEqual([]);
      expect(errors).toEqual([]);
    });

    test('a command that times out is cancelled, on its even call id', async () => {
      const { open, sent, transport } = createScriptedTransport();
      using router = createRouterServer(transport);

      open(first);

      const asking = router.request(text.encode('ping'), {
        options: { connectionHandle: first, timeout: 20 },
        procedure: echo,
      });

      // its own timer's, after the delay it was given
      await expect(asking).rejects.toBeInstanceOf(TimeoutError);
      await expect(asking).rejects.toMatchObject({
        message: 'no answer came in 20 milliseconds',
        timeout: 20,
      });
      expect(answersOf(sent)).toEqual([
        [first, EnvelopeKind.REQUEST, 2, 'ping'],
        [first, EnvelopeKind.CANCEL, 2, undefined],
      ]);
    });

    test("unsubscribe takes a connection's own subscription away by its call id, and no other's", async () => {
      const { deliver, open, transport } = createScriptedTransport();
      using router = createRouterServer(transport);
      const services = createServiceManager(router);

      open(first);
      open(second);
      services.getNotificationResolver(news, { serializer: answering })((_request, response) => {
        return response('ok');
      });
      deliver(first, subscribingOf(11));
      await sleep(0);

      expect(router.unsubscribe({ callId: 11, connectionHandle: second })).toBe(false);
      expect(router.unsubscribe({ callId: 13, connectionHandle: first })).toBe(false);
      expect(router.unsubscribe({ callId: 11, connectionHandle: first })).toBe(true);
      expect(router.unsubscribe({ callId: 11, connectionHandle: first })).toBe(false);
      expect(router.notifications.subscriptions()).toEqual([]);
    });

    test('dropSubscriptions ends each established subscription with a failure, the first announcing, and skips a call in flight', async () => {
      const { control, deliver, open, sent, transport } = createScriptedTransport();
      let token: typeof TOKEN | undefined = TOKEN;
      using router = createRouterServer(transport, {
        sessionTokenOf: () => {
          return token;
        },
      });
      const services = createServiceManager(router);
      const errors = recordErrors(router);
      const other: IProcedure = { ...news, procedureId: 7, procedureName: 'other' };
      const inFlight = Promise.withResolvers<void>();

      open(first);
      open(second);
      services.getNotificationResolver(news, { serializer: answering })((_request, response) => {
        return response('ok');
      });
      services.getNotificationResolver(other, { serializer: answering })((_request, response) => {
        return response('ok');
      });
      services.getNotificationResolver(echo, { serializer: answering })(
        async (_request, response) => {
          response.registerNotification();
          await inFlight.promise;

          return response('late');
        }
      );

      deliver(first, subscribingOf(1));
      deliver(first, subscribingOf(3, { procedure: other }));
      deliver(second, subscribingOf(1));
      await sleep(0);
      deliver(first, subscribingOf(5, { procedure: echo }));
      await sleep(0);
      sent.length = 0;
      token = undefined;

      await router.dropSubscriptions(first, SERVER_FAILURES.sessionRequired);

      expect(
        sent.map(({ connectionHandle, envelope }) => {
          return [
            connectionHandle,
            envelope?.kind === EnvelopeKind.FAILURE && envelope.failure.code,
            envelope?.header,
          ];
        })
      ).toEqual([
        [
          first,
          ProtocolCode.SESSION_REQUIRED,
          { callId: 1, credential: { scheme: CredentialScheme.NONE }, kind: EnvelopeKind.FAILURE },
        ],
        [first, ProtocolCode.SESSION_REQUIRED, { callId: 3, kind: EnvelopeKind.FAILURE }],
      ]);
      // the call in flight keeps its subscription, and gets its own answer alone
      expect(router.notifications.subscriptions()).toEqual([
        { callId: 5, connectionHandle: first, procedureId: 1, serviceId: 2 },
        { callId: 1, connectionHandle: second, procedureId: 5, serviceId: 2 },
      ]);

      inFlight.resolve();
      await sleep(0);

      expect(answersOf(sent).slice(2)).toEqual([[first, 'result', 5, 'late']]);

      // a failure that cannot go out is reported, and the subscription goes all the same
      control.sendErrors.set(second, new Error('gone'));
      await router.dropSubscriptions(second, SERVER_FAILURES.sessionRequired);

      expect(reportedOf(errors)).toEqual([['gone', second]]);
      expect(router.notifications.subscriptions(second)).toEqual([]);
    });

    test('dropSubscriptions ends the established and the waiting, never one in flight, and no call waits after', async () => {
      const { deliver, release, router, sent, services } = createHolding('answer');
      const other: IProcedure = { ...news, procedureId: 7, procedureName: 'other' };

      using _router = router;

      services.getNotificationResolver(other, { serializer: answering })((_request, response) => {
        return response('ok');
      });
      deliver(first, subscribingOf(5, { procedure: other }));
      await sleep(0);
      sent.length = 0;

      await router.dropSubscriptions(first, SERVER_FAILURES.sessionRequired);

      expect(answersOf(sent.splice(0))).toEqual([
        [first, 'failure', 5, ProtocolCode.SESSION_REQUIRED],
        [first, 'failure', 3, ProtocolCode.SESSION_REQUIRED],
      ]);

      // the holder, left to its own answer, keeps its place
      release();
      await sleep(0);

      expect(answersOf(sent)).toEqual([[first, 'result', 1, 'held']]);
      expect(router.notifications.subscriptions()).toEqual(held());
    });

    test("dropSubscriptions takes a connection's handle, a string, and rejects anything else", async () => {
      const { router, sent } = createHolding('answer');

      using _router = router;

      await sleep(0);
      sent.length = 0;

      const subscriptions = router.notifications.subscriptions();

      // * the record of 0.9.0's call among them: two things are two parameters
      for (const [handle, shown] of [
        [{ connectionHandle: first }, '[object Object]'],
        [undefined, 'undefined'],
        [7, '7'],
      ] as const) {
        const dropping = router.dropSubscriptions(handle as never, SERVER_FAILURES.sessionRequired);

        await expect(dropping).rejects.toBeInstanceOf(ProgrammerError);
        await expect(dropping).rejects.toThrow(
          `dropSubscriptions takes a connection's handle, a string, not ${shown}`
        );
      }

      await sleep(0);

      expect(sent).toEqual([]);
      expect(router.notifications.subscriptions()).toEqual(subscriptions);
    });

    // a handle opened again finds no call of the connection that closed waiting
    test('a connection that closes takes its calls in flight and waiting away', async () => {
      const { close, deliver, open, release, router, sent } = createHolding('fail');

      using _router = router;

      await sleep(0);
      close(first);
      open(first);
      // a new holder, on the call id of the one that went with its connection
      deliver(first, subscribingOf(1, { payload: text.encode('hold') }));
      await sleep(0);
      release();
      await sleep(0);

      expect(
        answersOf(sent).filter(([, kind]) => {
          return kind === 'failure';
        })
      ).toEqual([[first, 'failure', 1, 1]]);
      expect(router.notifications.subscriptions()).toEqual([]);
    });

    test('a server does not subscribe: it notifies', async () => {
      using router = createRouterServer(createScriptedTransport().transport);
      const notification = {
        ...news,
        trigger: () => {
          return Promise.resolve([]);
        },
      };

      expect(router.hasNotification(notification)).toBe(false);
      await expect(router.registerNotification(notification)).rejects.toBeInstanceOf(
        ProgrammerError
      );
      await expect(router.unregisterNotification(notification)).rejects.toBeInstanceOf(
        ProgrammerError
      );
    });
  });

  test.describe('its intake', () => {
    // each envelope it takes, by its connection and its call id, and whether its transport was
    // paused on it as it took it
    const takenBy = (
      router: ReturnType<typeof createRouterServer>,
      isPaused: (connectionHandle: Handle) => boolean
    ) => {
      const taken: string[] = [];

      router.on('debug', ({ connectionHandle, direction, header }) => {
        if (direction === 'rx') {
          const name = connectionHandle === first ? 'first' : 'second';

          taken.push(
            `${name} ${String(header.callId)}${isPaused(connectionHandle) ? ' paused' : ''}`
          );
        }
      });

      return taken;
    };

    // spec 15.12.17, 15.12.18
    test('pauses a connection once its untaken envelopes reach a bound, and resumes it once they are at half', async () => {
      const { deliver, heldOf, isPaused, open, paces, transport } = createScriptedTransport();
      using router = createRouterServer(transport, { intake: { maximumUntakenEnvelopes: 4 } });
      const taken = takenBy(router, isPaused);

      open(first);

      for (const callId of [1, 3, 5]) {
        deliver(first, cancelOf(callId));
      }

      // three untaken within this task, under its bound of 4
      expect(isPaused(first)).toBe(false);

      deliver(first, cancelOf(7));

      expect(isPaused(first)).toBe(true);

      for (const callId of [9, 11]) {
        deliver(first, cancelOf(callId));
      }

      // what came after it held by its transport
      expect([heldOf(first), taken]).toEqual([
        2,
        ['first 1', 'first 3', 'first 5', 'first 7 paused'],
      ]);

      // * released in the next task, every count cleared, below half: resumed, what it held handed
      await nextTask();
      await sleep(0);

      expect(taken).toEqual([
        'first 1',
        'first 3',
        'first 5',
        'first 7 paused',
        'first 9',
        'first 11',
      ]);
      expect([paces, heldOf(first)]).toEqual([['pause first', 'resume first'], 0]);
    });

    // spec 15.12.17, 15.12.18
    test('takes the envelope that reaches a bound', async () => {
      const { deliver, heldOf, isPaused, open, paces, transport } = createScriptedTransport();
      using router = createRouterServer(transport, { intake: { maximumUntakenEnvelopes: 2 } });
      const taken = takenBy(router, isPaused);

      open(first);

      for (const callId of [1, 3, 5]) {
        deliver(first, cancelOf(callId));
      }

      // the second, which reached the bound, taken; the third alone held
      expect([taken, heldOf(first)]).toEqual([['first 1', 'first 3 paused'], 1]);

      await nextTask();
      await sleep(0);

      expect(taken).toEqual(['first 1', 'first 3 paused', 'first 5']);

      // * an envelope larger than the byte bound is taken whole, and released
      const bytes = createScriptedTransport();
      using byBytes = createRouterServer(bytes.transport, { intake: { maximumUntakenBytes: 100 } });
      const byBytesTaken = takenBy(byBytes, bytes.isPaused);

      bytes.open(first);
      bytes.deliver(first, requestOf(1, { payload: new Uint8Array(1_000) }));

      expect(bytes.isPaused(first)).toBe(true);

      bytes.deliver(first, cancelOf(9));

      expect(bytes.heldOf(first)).toBe(1);

      await nextTask();
      await sleep(0);

      expect(byBytesTaken).toEqual(['first 1 paused', 'first 9']);
      expect([paces, bytes.paces]).toEqual([
        ['pause first', 'resume first'],
        ['pause first', 'resume first'],
      ]);
    });

    // spec 15.2, 15.12.18
    test('counts a text message by its UTF-8 bytes, then reports it ENVELOPE_MALFORMED with its connection, handing nothing on', async () => {
      const { emitter, isPaused, open, paces, sent, transport } = createScriptedTransport();
      using router = createRouterServer(transport, { intake: { maximumUntakenBytes: 4 } });
      const taken = takenBy(router, isPaused);
      const reported: [string, Handle | undefined, boolean][] = [];

      router.on('error', (error, connectionHandle) => {
        reported.push([
          error instanceof FailureError ? `${String(error.code)} ${error.detail}` : error.message,
          connectionHandle,
          isPaused(first),
        ]);
      });
      open(first);

      // * four bytes in two UTF-16 code units: its bound reached, counted before it is reported
      emitter.emit('message', { data: 'éé' }, first);

      expect(reported).toEqual([
        [
          `${String(ProtocolCode.ENVELOPE_MALFORMED)} an envelope is binary, not a string`,
          first,
          true,
        ],
      ]);

      await nextTask();
      await sleep(0);

      // released in the next task, and nothing handed on or answered
      expect([paces, taken, sent]).toEqual([['pause first', 'resume first'], [], []]);
    });

    // spec 15.12.17
    test('an envelope of one connection waits behind no more than the bound of another that floods', async () => {
      const memory = createMemoryTransportServer();
      using router = createRouterServer(memory, { intake: { maximumUntakenEnvelopes: 4 } });
      await using flooding = createMemoryTransportClient();
      await using other = createMemoryTransportClient();
      const taken: string[] = [];

      router.on('debug', ({ connectionHandle, direction, header }) => {
        if (direction === 'rx') {
          const from = connectionHandle.includes('ip=192.0.2.1;') ? 'flooding' : 'other';

          taken.push(`${from} ${String(header.callId)}`);
        }
      });
      await memory.start();
      await flooding.connect({
        clientAddress: { address: '192.0.2.1', kind: 'ip' },
        server: memory,
      });
      await other.connect({
        clientAddress: { address: '192.0.2.2', kind: 'ip' },
        server: memory,
      });

      // * 40 of one connection, then one of the other, sent before any is taken
      for (let callId = 1; callId <= 79; callId += 2) {
        void flooding.send({ data: envelopeOf(cancelOf(callId)) });
      }

      void other.send({ data: envelopeOf(cancelOf(1_001)) });

      for (let task = 0; task < 100 && taken.length < 41; task += 1) {
        await nextTask();
      }

      const ahead = taken.indexOf('other 1001');

      // the other's waited behind no more than the flood's bound of 4
      expect(ahead).toBeGreaterThanOrEqual(0);
      expect(ahead).toBeLessThanOrEqual(4);
      // the flood taken whole, in order
      expect(
        taken.filter((seen) => {
          return seen.startsWith('flooding');
        })
      ).toEqual(
        Array.from({ length: 40 }, (_, index) => {
          return `flooding ${String(2 * index + 1)}`;
        })
      );
    });

    // spec 15.12.17, 15.12.18
    test('counts nothing the router does of its own: a timer, a resolution, a dispose, a deferred call', async () => {
      const { deliver, open, paces, sent, transport } = createScriptedTransport();
      const router = createRouterServer(transport, { intake: { maximumUntakenEnvelopes: 1 } });
      const services = createServiceManager(router);
      let isMade = false;

      open(first);
      // a resolution: answered in a later turn
      services.getRequestResolver(echo, { serializer: answering })(async (request, response) => {
        await sleep(0);

        return response(request.payload);
      });
      // a deferred call: one of its own, made from within the telling of the request it takes
      router.on('debug', ({ direction }) => {
        if (direction === 'rx' && !isMade) {
          isMade = true;
          router
            .request(new Uint8Array(0), {
              options: { connectionHandle: first, timeout: 20 },
              procedure: echo,
            })
            .catch(noop);
        }
      });

      // a timer: a call of its own, ended by its timeout
      const timed = router.request(new Uint8Array(0), {
        options: { connectionHandle: first, timeout: 20 },
        procedure: echo,
      });

      deliver(first, requestOf(1, { payload: text.encode('hi') }));
      await expect(timed).rejects.toBeInstanceOf(TimeoutError);
      await sleep(50);

      expect(isMade).toBe(true);
      expect(answersOf(sent)).toContainEqual([first, 'result', 1, 'hi']);

      // a dispose
      router[Symbol.dispose]();
      await nextTask();

      // * the envelope its transport handed alone counted
      expect(paces).toEqual(['pause first', 'resume first']);
    });

    // spec 15.12.17; decision 0045
    test('counts an envelope handed within a telling, and releases it by its deferred turn', async () => {
      const { deliver, isPaused, open, paces, transport } = createScriptedTransport();
      using router = createRouterServer(transport, { intake: { maximumUntakenEnvelopes: 1 } });
      const seen: string[] = [];

      open(first);
      open(second);
      router.on('debug', ({ direction, header }) => {
        if (direction === 'rx' && header.callId === 1) {
          // * handed within the telling of this listener: counted as it is handed
          deliver(second, cancelOf(3));
          seen.push(`the second paused within the telling: ${String(isPaused(second))}`);
        }
      });
      deliver(first, cancelOf(1));
      await nextTask();

      expect(seen).toEqual(['the second paused within the telling: true']);
      // released by its deferred turn's task, after the telling's
      expect(paces).toEqual(['pause first', 'pause second', 'resume first', 'resume second']);
      expect(isPaused(second)).toBe(false);
    });

    // spec 15.12.17
    test('resumes a connection whose envelope a throwing listener heard', async () => {
      const { deliver, isPaused, open, paces, transport } = createScriptedTransport();
      using router = createRouterServer(transport, { intake: { maximumUntakenEnvelopes: 1 } });
      const errors = recordErrors(router);

      open(first);
      router.on('debug', ({ direction }) => {
        if (direction === 'rx') {
          throw new Error('this listener breaks, on purpose');
        }
      });
      deliver(first, cancelOf(1));

      expect(isPaused(first)).toBe(true);

      await nextTask();

      // * the next task's release clears the count, whatever its turn threw
      expect(paces).toEqual(['pause first', 'resume first']);
      expect(reportedOf(errors)).toEqual([['this listener breaks, on purpose', first]]);
    });

    // spec 15.12.17
    test('resumes every connection it paused as it is disposed', async () => {
      const { deliver, heldOf, isPaused, open, paces, transport } = createScriptedTransport();
      const router = createRouterServer(transport, { intake: { maximumUntakenEnvelopes: 1 } });

      open(first);
      open(second);
      deliver(first, cancelOf(1));
      deliver(second, cancelOf(3));

      expect([isPaused(first), isPaused(second)]).toEqual([true, true]);

      // * at once, before the next task's release
      router[Symbol.dispose]();

      expect(paces).toEqual(['pause first', 'pause second', 'resume first', 'resume second']);

      // nothing paused after: what its transport hands from then on reaches no router
      for (const callId of [5, 7, 9]) {
        deliver(first, cancelOf(callId));
      }

      await nextTask();

      expect([paces.length, heldOf(first)]).toEqual([4, 0]);
    });
  });

  test("a server's router with no server lets go of all it holds though its transport throws as it is let go of, and gives the throw", async () => {
    for (const times of [1, Infinity]) {
      const { listeners, open, refuse, transport } = createActingServer();
      const router = createRouterServer(transport);
      const errors = heardBy(router);

      open(first);

      const waiting = callOf(router, { connectionHandle: first });

      await nextTask();
      refuse(times);

      for (const [which, given] of [
        ['first', ITS_OWN],
        ['second', 'returned'],
      ] as const) {
        expect(
          thrownBy(() => {
            router[Symbol.dispose]();
          }),
          `${which}, ${String(times)}`
        ).toBe(given);
      }

      expect(await waiting, String(times)).toBe(UNANSWERED);
      expect(errors, String(times)).toEqual([]);
      expect(
        Object.values(router.gauges().counts).filter((count) => {
          return count !== 0;
        }),
        String(times)
      ).toEqual([]);

      if (times === 1) {
        // the second dispose took off the one whose removal threw
        expect(listeners()).toEqual([]);
      }
    }
  });

  test('dispose lets go of the transport, rejects what waits, forgets every connection, and sends nothing more', async () => {
    const { deliver, emitter, open, sent, transport } = createScriptedTransport();
    const router = createRouterServer(transport);
    const services = createServiceManager(router);
    const errors = recordErrors(router);

    open(first);

    const resolver = services.getNotificationResolver(news, { serializer: answering })((
      _request,
      response
    ) => {
      return response('ok');
    });

    deliver(first, subscribingOf(1));
    await sleep(0);

    const waiting = router.request(new Uint8Array(0), {
      options: { ...options, connectionHandle: first },
      procedure: echo,
    });

    await sleep(0);
    router[Symbol.dispose]();
    sent.length = 0;

    await expect(waiting).rejects.toBeInstanceOf(DisconnectError);
    expect(router.notifications.subscriptions()).toEqual([]);
    expect(
      (['close', 'connection', 'message'] as const).map((event) => {
        return emitter.listenerCount(event);
      })
    ).toEqual([0, 0, 0]);

    // an envelope now reaches nothing, and nothing goes out
    deliver(first, subscribingOf(3));
    await resolver.notify('flash');
    await expect(
      router.request(new Uint8Array(0), {
        options: { ...options, connectionHandle: first },
        procedure: echo,
      })
    ).rejects.toBeInstanceOf(DisconnectError);

    // nor does a resolver still at work subscribe a connection nothing would clean
    expect(() => {
      return router.subscribe({
        connectionHandle: first,
        header: {
          callId: 5,
          kind: EnvelopeKind.REQUEST,
          opensSubscription: true,
          procedureId: 5,
          serviceId: 2,
        },
      });
    }).toThrow(DisconnectError);
    expect(sent).toEqual([]);
    expect(errors).toEqual([]);
  });

  // debugging 5.1
  test('tells debug each envelope, with its connection and a copy of its header without its token', async () => {
    const { deliver, sent, transport } = createScriptedTransport();
    using router = createRouterServer(transport, {
      sessionTokenOf: () => {
        return TOKEN;
      },
    });
    const services = createServiceManager(router);
    const seen: unknown[] = [];

    services.getRequestResolver(echo, { serializer: answering })((_request, response) => {
      return response('ok');
    });
    router.on('debug', ({ connectionHandle, direction, header }) => {
      seen.push([direction, connectionHandle === first ? 'first' : '?', { ...header }]);
      // what a listener does to its copy changes nothing of the envelope
      header.callId = 0;
    });

    deliver(first, requestOf(9));
    await sleep(0);

    expect(seen).toEqual([
      ['rx', 'first', { callId: 9, kind: EnvelopeKind.REQUEST, procedureId: 1, serviceId: 2 }],
      [
        'tx',
        'first',
        { callId: 9, credentialScheme: CredentialScheme.OPAQUE, kind: EnvelopeKind.RESULT },
      ],
    ]);
    expect(sent[0]?.envelope?.header).toEqual({
      callId: 9,
      credential: OPAQUE,
      kind: EnvelopeKind.RESULT,
    });
    expect(JSON.stringify(seen)).not.toContain(TOKEN);
  });
});

for (const [label, TrackedWebSocket] of IMPLEMENTATIONS) {
  test.describe(`a WebSocket client and server, the client on ${label}`, () => {
    test('ask, answer, subscribe, notify, unsubscribe and command each other over the wire', async () => {
      const serverRouter = createRouterServer(createWebSocketTransportServer({ WebSocketServer }), {
        sessionTokenOf: () => {
          return TOKEN;
        },
      });
      const serverServices = createServiceManager(serverRouter);
      const { port } = await serverRouter.transport.start({ address: host, findOpenPort: true });
      const client = createWebSocketClient({ transport: { WebSocket: TrackedWebSocket } });
      const told: unknown[] = [];

      client.router.on('debug', ({ direction, header }) => {
        told.push([direction, header.kind, header.callId, header.credentialScheme]);
      });

      try {
        const asked = Promise.withResolvers<Handle>();

        serverServices.getRequestResolver(echo, { serializer: answering })((request, response) => {
          asked.resolve(request.connectionHandle);

          return response(request.payload.toUpperCase());
        });
        const newsResolver = serverServices.getNotificationResolver(news, {
          serializer: answering,
        })(async (_request, response) => {
          await response(String(response.registerNotification()));
          // the state as it is now, right behind the answer
          await newsResolver.notify('first');
        });

        serverServices.getRequestResolver(unsubscribeProcedure, { serializer: answering })(
          (request, response) => {
            return response(
              String(
                serverRouter.unsubscribe({
                  callId: Number(request.payload),
                  connectionHandle: request.connectionHandle,
                })
              )
            );
          }
        );

        const ping = { ...echo, procedureId: 40, procedureName: 'ping' };

        client.services.getCommandResolver(ping, { serializer: answering })(
          (_request, response) => {
            return response('pong');
          }
        );

        await client.connect({ host, port });

        // the client asks, the server answers, announcing the session it gives
        await expect(client.services.getRequest(echo, { serializer: asking })('hi')).resolves.toBe(
          'HI'
        );
        expect(client.router.sessionToken).toBe(TOKEN);

        // the client subscribes, the server notifies it: right behind the answer, and after
        const heard: string[] = [];
        const unsubscribe = client.services.getRequest(unsubscribeProcedure, {
          serializer: asking,
        });
        const unsubscribed: string[] = [];
        const notification = client.services.getNotification(news, {
          serializer: asking,
          unsubscribe: async (callId, response) => {
            unsubscribed.push(`${String(callId)} ${response} ${await unsubscribe(String(callId))}`);
          },
        });
        const registration = await notification('subscribe', (payload) => {
          heard.push(payload);
        });

        await newsResolver.notify('flash');
        await expect
          .poll(() => {
            return heard;
          })
          .toEqual(['first', 'flash']);

        // the server asks the client, naming its connection, on an even call id
        await expect(
          serverServices.getCommand(ping, { serializer: asking }).to(await asked.promise)('ping')
        ).resolves.toBe('pong');

        // unsubscribed at the server, by the call id that subscribed, by the time it is taken away
        await registration.unregister();

        expect(unsubscribed).toEqual(['3 3 true']);
        expect(serverRouter.notifications.subscriptions()).toEqual([]);
        expect(told).toContainEqual(['rx', EnvelopeKind.REQUEST, 2, undefined]);
        // announced once, on the first answer
        expect(
          told.filter((entry) => {
            return (entry as unknown[])[3] !== undefined;
          })
        ).toEqual([['rx', EnvelopeKind.RESULT, 1, CredentialScheme.OPAQUE]]);

        // a subscription again, which the connection takes away with it
        const dropped: unknown[] = [];

        client.services.on('dropped', (procedure) => {
          dropped.push(procedure);
        });
        await notification('subscribe', () => {
          return undefined;
        });
        await client.disconnect();

        expect(dropped).toEqual([news]);
        await expect
          .poll(() => {
            return serverRouter.notifications.subscriptions();
          })
          .toEqual([]);
      } finally {
        await client[Symbol.asyncDispose]();
        serverRouter[Symbol.dispose]();
        await serverRouter.transport.stop();
        await allClosed();
      }
    });
  });
}

test.describe('createRouterServer, credentials', () => {
  const ELSEWHERE = Object.freeze({ scheme: CredentialScheme.ELSEWHERE });
  const CARRIED = 'Interop sub=ada';

  /** Each failure sent: its call id, its code, its detail. */
  const failuresOf = (sent: ISentEnvelope[]) => {
    return sent.flatMap(({ envelope }) => {
      return envelope?.kind === EnvelopeKind.FAILURE
        ? [[envelope.header.callId, envelope.failure.code, envelope.failure.detail]]
        : [];
    });
  };

  /** A router whose ELSEWHERE verifier is `verify`, `echo` answering the name of its call's session. */
  const createVerifying = (
    verify: NonNullable<ICredentials['verify']>,
    { clock }: { clock?: TestClock } = {}
  ) => {
    const scripted = createScriptedTransport({ clock });
    const router = createRouterServer(scripted.transport, {
      clock,
      credentials: { verify },
    });
    const services = createServiceManager(router);

    services.getRequestResolver(echo, { serializer: answering })((request, response) => {
      const { session } = request;

      return response(session === undefined ? 'none' : JSON.stringify(session.data));
    });

    return { ...scripted, errors: recordErrors(router), router };
  };

  test('moves the end of a session kept by a call whose credential renews it, and by none that settles once its call ended', async () => {
    const clock = createTestClock(1_767_225_600_000);
    const now = clock.Date.now();
    const settling = new Map<string, PromiseWithResolvers<IElsewhereSession | undefined>>();
    const { carry, deliver, errors, router, sent } = createVerifying(
      ({ carried }) => {
        const resolution = Promise.withResolvers<IElsewhereSession | undefined>();

        settling.set(carried, resolution);

        return resolution.promise;
      },
      { clock }
    );
    const subscribing = subscribingOf(1);

    using _router = router;

    createServiceManager(router).getNotificationResolver(news, { serializer: answering })(
      (_request, response) => {
        return response('subscribed');
      }
    );
    carry(first, {
      credential: 'kept',
      envelope: {
        ...subscribing,
        header: { ...subscribing.header, credential: ELSEWHERE },
      } as OutgoingEnvelope,
    });
    carry(first, { credential: 'late', envelope: requestOf(3, { credential: ELSEWHERE }) });
    carry(first, { credential: 'renewed', envelope: requestOf(5, { credential: ELSEWHERE }) });
    await sleep(0);
    settling.get('kept')?.resolve({ data: 'ada', end: now + 60_000, id: 'ada' });
    await sleep(0);

    expect(delaysOn(clock)).toEqual([60_000]);

    // cancelled as it resolves, its later end moves nothing
    deliver(first, cancelOf(3));
    settling.get('late')?.resolve({ data: 'ada', end: now + 120_000, id: 'ada' });
    await sleep(0);

    expect(delaysOn(clock)).toEqual([60_000]);

    settling.get('renewed')?.resolve({ data: 'ada', end: now + 90_000, id: 'ada' });
    await sleep(0);

    expect(delaysOn(clock)).toEqual([90_000]);
    expect(answersOf(sent)).toEqual([
      [first, 'result', 1, 'subscribed'],
      [first, 'result', 5, '"ada"'],
    ]);

    // it ends at the end it was moved to
    await clock.tickAsync(89_999);

    expect(sent).toHaveLength(2);

    await clock.tickAsync(1);

    expect(answersOf(sent.slice(2))).toEqual([
      [first, 'failure', 1, ProtocolCode.SESSION_REQUIRED],
    ]);
    expect(errors).toEqual([]);
  });

  test('requests run in none without a sessionOf, and one presenting a credential is refused SESSION_REQUIRED or CREDENTIAL_UNSUPPORTED', async () => {
    const { deliver, sent, transport } = createScriptedTransport();
    using router = createRouterServer(transport, {
      sessionTokenOf: () => {
        return TOKEN;
      },
    });

    createServiceManager(router).getRequestResolver(echo, { serializer: answering })(
      (request, response) => {
        return response(request.session === undefined ? 'none' : 'a session');
      }
    );
    deliver(first, requestOf(1));
    await sleep(0);
    deliver(first, requestOf(3, { credential: OPAQUE }));
    deliver(first, requestOf(5, { credential: { scheme: CredentialScheme.JWT, token: 'a.b.c' } }));
    await sleep(0);

    expect(answersOf(sent)).toEqual([
      [first, 'result', 1, 'none'],
      [first, 'failure', 3, ProtocolCode.SESSION_REQUIRED],
      [first, 'failure', 5, ProtocolCode.CREDENTIAL_UNSUPPORTED],
    ]);
  });

  test("ends an authentication's subscriptions at a sooner end whose timer its clock refuses (spec 13.13.3)", async () => {
    const clock = createTestClock(NOW);
    const schedule = clock.setTimeout;
    const sooner = 60_000;
    clock.setTimeout = (callback, delay) => {
      if (delay === sooner) {
        throw new Error('the clock refuses the sooner end');
      }

      return schedule(callback, delay);
    };
    const { deliver, sent, transport } = createScriptedTransport({ clock });
    const authenticate = { ...echo, procedureId: 1, procedureName: 'authenticate', serviceId: 0 };
    using router = createRouterServer(transport, {
      clock,
      credentials: {
        audiences: [AUDIENCE],
        verifyAccessToken: ({ token }) => {
          return Promise.resolve({
            aud: AUDIENCE,
            exp: NOW / 1_000 + (token === 'initial' ? 600 : sooner / 1_000),
            iss: ISSUER,
            sub: 'ada',
          });
        },
      },
    });
    const newsResolver = createServiceManager(router).getNotificationResolver(news, {
      serializer: answering,
    })((_request, response) => {
      return response('ok');
    });

    deliver(first, requestOf(1, { payload: authenticationOf('initial'), procedure: authenticate }));
    await expect
      .poll(() => {
        return answersOf(sent).at(-1)?.slice(0, 3);
      })
      .toEqual([first, 'result', 1]);
    deliver(first, subscribingOf(3));
    await expect
      .poll(() => {
        return answersOf(sent).at(-1);
      })
      .toEqual([first, 'result', 3, 'ok']);

    deliver(first, requestOf(5, { payload: authenticationOf('shorter'), procedure: authenticate }));
    await expect
      .poll(() => {
        return answersOf(sent).filter((answer) => {
          return answer[1] === 'failure';
        });
      })
      .toEqual([[first, 'failure', 3, ProtocolCode.SESSION_REQUIRED]]);
    expect(router.gauges().counts['authenticatedSessions']).toBe(0);
    const answered = sent.length;
    await newsResolver.notify('later');
    expect(sent).toHaveLength(answered);
  });

  test("counts the sessions its connections authenticated, apart from those a call's own credential opened", async () => {
    const clock = createTestClock(NOW);
    const { carry, deliver, sent, transport } = createScriptedTransport({ clock });
    const authenticate = { ...echo, procedureId: 1, procedureName: 'authenticate', serviceId: 0 };
    using router = createRouterServer(transport, {
      clock,
      credentials: {
        audiences: [AUDIENCE],
        verify: ({ carried }) => {
          return Promise.resolve({ data: { sub: carried }, end: NOW + 300_000, id: carried });
        },
        verifyAccessToken: ({ token }) => {
          return Promise.resolve({
            aud: AUDIENCE,
            exp: NOW / 1_000 + 600,
            iss: ISSUER,
            ...(token === 'sid' ? { sid: 'one' } : {}),
            sub: 'ada',
          });
        },
      },
    });
    const notification = createServiceManager(router).getNotificationResolver(news, {
      serializer: answering,
    })((_request, response) => {
      return response('ok');
    });
    deliver(first, requestOf(1, { payload: authenticationOf('sid'), procedure: authenticate }));
    deliver(second, requestOf(1, { payload: authenticationOf('sub'), procedure: authenticate }));
    await expect
      .poll(() => {
        return router.gauges().counts['authenticatedSessions'];
      })
      .toBe(2);
    deliver(first, subscribingOf(3));
    carry(first, { credential: 'ada', envelope: subscribingOf(5, { credential: ELSEWHERE }) });
    await expect
      .poll(() => {
        return answersOf(sent).filter((answer) => {
          return answer[3] === 'ok';
        });
      })
      .toEqual([
        [first, 'result', 3, 'ok'],
        [first, 'result', 5, 'ok'],
      ]);
    expect(router.gauges().counts).toMatchObject({
      authenticatedSessions: 2,
      credentialSessions: 1,
      timedCredentialSessions: 1,
    });

    await router.endSession({ issuer: ISSUER, sub: 'ada' });
    expect(router.gauges().counts).toMatchObject({
      authenticatedSessions: 0,
      credentialSessions: 1,
      timedCredentialSessions: 1,
    });
    expect(answersOf(sent)).toContainEqual([first, 'failure', 3, ProtocolCode.SESSION_REQUIRED]);
    await notification.notify('still subscribed');
    expect(answersOf(sent).at(-1)).toEqual([
      first,
      EnvelopeKind.NOTIFICATION,
      5,
      'still subscribed',
    ]);
    await router.endSession({ id: 'ada' });
    expect(answersOf(sent).at(-1)).toEqual([first, 'failure', 5, ProtocolCode.SESSION_REQUIRED]);
    expect(router.gauges().counts).toMatchObject({
      authenticatedSessions: 0,
      credentialSessions: 0,
      timedCredentialSessions: 0,
    });
  });

  test("keeps an application's own session to the later end, whatever identifier it gives (spec 13.10)", async () => {
    for (const identifier of [{ id: 'ada' }, { issuer: ISSUER, sub: 'ada' }]) {
      const clock = createTestClock(NOW);
      const { deliver, sent, transport } = createScriptedTransport({ clock });
      using router = createRouterServer(transport, {
        clock,
        sessionOf: ({ header }) => {
          return { data: undefined, end: NOW + (header.callId === 3 ? 10_000 : 5_000), identifier };
        },
      });
      const services = createServiceManager(router);
      const other = { ...news, procedureId: 7, procedureName: 'other' };
      for (const [callId, procedure] of [
        [1, news],
        [3, other],
      ] as const) {
        services.getNotificationResolver(procedure, { serializer: answering })(
          (_request, response) => {
            return response('registered');
          }
        );
        deliver(first, subscribingOf(callId, { procedure }));
        await expect
          .poll(() => {
            return answersOf(sent).at(-1);
          })
          .toEqual([first, 'result', callId, 'registered']);
      }

      await clock.tickAsync(9_999);
      expect(sent).toHaveLength(2);
      await clock.tickAsync(1);
      expect(answersOf(sent).slice(2)).toEqual(
        expect.arrayContaining([
          [first, 'failure', 1, ProtocolCode.SESSION_REQUIRED],
          [first, 'failure', 3, ProtocolCode.SESSION_REQUIRED],
        ])
      );
      await clock.tickAsync(4_000);
      expect(sent).toHaveLength(4);
    }
  });

  test('gives a Bearer credential to verifyAccessToken and any other to verify, and no payload to verify (spec 13.11)', async () => {
    for (const hasAccessVerifier of [true, false]) {
      const clock = createTestClock(NOW);
      const { carry, deliver, sent, transport } = createScriptedTransport({ clock });
      const checked: string[] = [];
      const authenticate = { ...echo, procedureId: 1, procedureName: 'authenticate', serviceId: 0 };
      using router = createRouterServer(transport, {
        clock,
        credentials: {
          audiences: [AUDIENCE],
          verify: ({ carried }) => {
            checked.push('elsewhere ' + carried);

            return Promise.resolve({ id: 'ada' });
          },
          verifyAccessToken: hasAccessVerifier
            ? ({ token }) => {
                checked.push('access ' + token);

                return Promise.resolve({
                  aud: AUDIENCE,
                  exp: NOW / 1_000 + 600,
                  iss: ISSUER,
                  sub: 'ada',
                });
              }
            : undefined,
        },
      });
      createServiceManager(router).getRequestResolver(echo, { serializer: answering })(
        (request, response) => {
          return response(request.payload);
        }
      );

      for (const [callId, credential] of [
        [1, 'bEaReR here'],
        [3, 'Interop other'],
      ] as const) {
        carry(first, {
          credential,
          envelope: requestOf(callId, { credential: ELSEWHERE, payload: text.encode('body') }),
        });
        await expect
          .poll(() => {
            return answersOf(sent).at(-1);
          })
          .toEqual([first, 'result', callId, 'body']);
      }
      if (!hasAccessVerifier) {
        deliver(
          first,
          requestOf(5, { payload: authenticationOf('in-body'), procedure: authenticate })
        );
        await expect
          .poll(() => {
            return answersOf(sent).at(-1);
          })
          .toEqual([first, 'failure', 5, ProtocolCode.SERVICE_UNKNOWN]);
      }
      expect(checked).toEqual([
        hasAccessVerifier ? 'access here' : 'elsewhere bEaReR here',
        'elsewhere Interop other',
      ]);
    }
  });

  test('answers ACCESS_DENIED where a resolver gives SESSION_REQUIRED to a call that presented a credential (spec 9.2)', async () => {
    const { deliver, sent, transport } = createScriptedTransport();
    using router = createRouterServer(transport, {
      sessionOf: () => {
        return { data: 'leg A' };
      },
    });
    const raw = { ...echo, procedureId: 6, procedureName: 'raw' };
    const refusal = { ...SERVER_FAILURES.sessionRequired, detail: 'sign in first' };
    createServiceManager(router).getRequestResolver(echo, { serializer: answering })(
      (_request, response) => {
        return response(null, refusal);
      }
    );
    router.registerResolver(
      Object.assign((request: IRequestResolverProps<Handle>) => {
        return router.respond({ failure: refusal }, request);
      }, raw)
    );

    for (const [callId, code, procedure, credential] of [
      [1, ProtocolCode.SESSION_REQUIRED, echo, undefined],
      [3, ProtocolCode.ACCESS_DENIED, echo, OPAQUE],
      [5, ProtocolCode.ACCESS_DENIED, raw, OPAQUE],
    ] as const) {
      deliver(
        first,
        requestOf(callId, { ...(credential === undefined ? {} : { credential }), procedure })
      );
      await expect
        .poll(() => {
          return failuresOf(sent).at(-1);
        })
        .toEqual([callId, code, 'sign in first']);
    }
  });

  test("answers an admission's SESSION_REQUIRED to a call that presented a credential ACCESS_DENIED, and to one that presented none SESSION_REQUIRED", async () => {
    const clock = createTestClock(NOW);
    const { carry, deliver, sent, transport } = createScriptedTransport({ clock });
    using router = createRouterServer(transport, {
      clock,
      credentials: {
        audiences: [AUDIENCE],
        keys: [KEY],
        verify: () => {
          return Promise.resolve({ id: 'ada' });
        },
      },
      sessionOf: ({ header }) => {
        return header.credential === undefined ? undefined : Object.freeze({ data: 'leg A' });
      },
      sessionTokenOf: () => {
        return TOKEN;
      },
    });
    const errors = recordErrors(router);

    // an admission of the application's own, which refuses every call with SESSION_REQUIRED, its
    // detail its own
    createServiceManager(router).getRequestResolver(echo, {
      beforeRequest: Object.assign(
        () => {
          return false;
        },
        { refusal: { ...SERVER_FAILURES.sessionRequired, detail: 'not this one' } }
      ),
      serializer: answering,
    })((_request, response) => {
      return response('admitted');
    });
    deliver(first, requestOf(1));
    deliver(first, requestOf(3, { credential: OPAQUE }));
    deliver(
      first,
      requestOf(5, {
        credential: { scheme: CredentialScheme.JWT, token: jwtOf(NOW / 1_000 + 3_600) },
      })
    );
    carry(first, { credential: CARRIED, envelope: requestOf(7, { credential: ELSEWHERE }) });
    await expect
      .poll(() => {
        return sent.length;
      })
      .toBe(4);

    // each credential held, and its call in a session: the admission's refusal is not the
    // credential's, which its requester keeps
    expect(
      failuresOf(sent).toSorted(([a], [b]) => {
        return Number(a) - Number(b);
      })
    ).toEqual([
      [1, ProtocolCode.SESSION_REQUIRED, 'not this one'],
      [3, ProtocolCode.ACCESS_DENIED, 'not this one'],
      [5, ProtocolCode.ACCESS_DENIED, 'not this one'],
      [7, ProtocolCode.ACCESS_DENIED, 'not this one'],
    ]);
    expect(errors).toEqual([]);
  });

  test('asks verify once per request with exactly what its transport carried and a live signal, never for none, OPAQUE or an ELSEWHERE that carried nothing', async () => {
    const asked: unknown[] = [];
    const { carry, deliver, router, sent } = createVerifying(({ carried }, signal) => {
      asked.push([carried, signal.aborted]);

      return Promise.resolve({ data: carried, id: carried });
    });

    using _router = router;

    carry(first, {
      credential: ` \t${CARRIED}`,
      envelope: requestOf(1, { credential: ELSEWHERE }),
    });
    carry(first, { credential: CARRIED, envelope: requestOf(3) });
    carry(first, { credential: CARRIED, envelope: requestOf(5, { credential: OPAQUE }) });
    carry(first, {
      credential: CARRIED,
      envelope: requestOf(9, { credential: { scheme: CredentialScheme.JWT, token: 'a.b.c' } }),
    });
    deliver(first, requestOf(7, { credential: ELSEWHERE }));
    await sleep(0);

    const answers = answersOf(sent);
    const at = (callId: number): number => {
      return answers.findIndex(([, , answered]) => {
        return answered === callId;
      });
    };

    expect(asked).toEqual([[` \t${CARRIED}`, false]]);
    expect(
      answers.toSorted(([, , a], [, , b]) => {
        return Number(a) - Number(b);
      })
    ).toEqual([
      [first, 'result', 1, JSON.stringify(` \t${CARRIED}`)],
      [first, 'result', 3, 'none'],
      [first, 'failure', 5, ProtocolCode.SESSION_REQUIRED],
      [first, 'failure', 7, ProtocolCode.SESSION_REQUIRED],
      [first, 'failure', 9, ProtocolCode.CREDENTIAL_UNSUPPORTED],
    ]);
    // * the refusals in the turns their requests came, in their order, and a later request's
    // refusal before the answer a resolver gives at once, which it is handed in a later turn
    // (decision 0010); 3 and 7 keep no order between them
    expect(at(5)).toBeLessThan(at(9));
    expect(at(9)).toBeLessThan(at(3));
    expect(at(9)).toBeLessThan(at(7));
    // 3 before 1 and 7 before 1 are what this side's turns give, not an order the spec states
    expect(at(3)).toBeLessThan(at(1));
    expect(at(7)).toBeLessThan(at(1));
    expect(failuresOf(sent)).toEqual([
      [5, ProtocolCode.SESSION_REQUIRED, 'the credential does not hold'],
      [9, ProtocolCode.CREDENTIAL_UNSUPPORTED, 'OPAQUE, ELSEWHERE'],
      [7, ProtocolCode.SESSION_REQUIRED, 'no credential came'],
    ]);
  });

  test('resolves an ELSEWHERE whose verifier settles at once in a later turn, answering a request presenting none delivered behind it first', async () => {
    const { carry, deliver, router, sent } = createVerifying(({ carried }) => {
      return { data: carried, id: carried };
    });

    using _router = router;

    carry(first, { credential: CARRIED, envelope: requestOf(1, { credential: ELSEWHERE }) });
    deliver(first, requestOf(3));
    await sleep(0);

    expect(answersOf(sent)).toEqual([
      [first, 'result', 3, 'none'],
      [first, 'result', 1, JSON.stringify(CARRIED)],
    ]);
  });

  test('a cancel and a close during resolution abort the signal, and what the verifier settles to after is dropped in silence', async () => {
    const pending: {
      resolution: PromiseWithResolvers<IElsewhereSession | undefined>;
      signal: AbortSignal;
    }[] = [];
    const { carry, close, deliver, errors, router, sent } = createVerifying((_carried, signal) => {
      const resolution = Promise.withResolvers<IElsewhereSession | undefined>();

      pending.push({ resolution, signal });

      return resolution.promise;
    });

    using _router = router;

    carry(first, { credential: CARRIED, envelope: requestOf(1, { credential: ELSEWHERE }) });
    carry(first, { credential: CARRIED, envelope: requestOf(3, { credential: ELSEWHERE }) });
    carry(second, { credential: CARRIED, envelope: requestOf(1, { credential: ELSEWHERE }) });
    await sleep(0);
    deliver(first, cancelOf(1));
    // its call id is free again at once
    deliver(first, requestOf(1));
    close(second);

    expect(
      pending.map(({ signal }) => {
        return signal.aborted;
      })
    ).toEqual([true, false, true]);

    pending[0]?.resolution.resolve({ data: 'ada', id: 'ada' });
    pending[2]?.resolution.reject(new Error('a verifier that fails late'));
    pending[1]?.resolution.resolve(undefined);
    await sleep(0);

    expect(answersOf(sent)).toEqual([
      [first, 'result', 1, 'none'],
      [first, 'failure', 3, ProtocolCode.SESSION_REQUIRED],
    ]);
    expect(errors).toEqual([]);
  });

  test('answers a verifier that throws at once PROCEDURE_FAILED, and reports it as one that rejects, never SESSION_REQUIRED', async () => {
    const { carry, errors, router, sent } = createVerifying(({ carried }) => {
      if (carried === 'throws') {
        throw new Error('this verifier throws');
      }

      return Promise.reject(new Error('this verifier rejects'));
    });

    using _router = router;

    carry(first, { credential: 'throws', envelope: requestOf(1, { credential: ELSEWHERE }) });
    carry(first, { credential: 'rejects', envelope: requestOf(3, { credential: ELSEWHERE }) });
    await sleep(0);

    expect(answersOf(sent)).toEqual([
      [first, 'failure', 1, ProtocolCode.PROCEDURE_FAILED],
      [first, 'failure', 3, ProtocolCode.PROCEDURE_FAILED],
    ]);
    expect(reportedOf(errors)).toEqual([
      ['this verifier throws', first],
      ['this verifier rejects', first],
    ]);
  });

  test('reports and traces no carried value of an ELSEWHERE, only its scheme', async () => {
    const secret = 'Interop sub=secret';
    const { carry, router, sent } = createVerifying(() => {
      return Promise.reject(new Error('this verifier fails, on purpose'));
    });
    const told: unknown[] = [];

    using _router = router;

    router.on('error', (error) => {
      told.push(error.message, error.cause, (error as { header?: unknown }).header);
    });
    router.on('debug', (info) => {
      told.push(info);
    });
    carry(first, { credential: secret, envelope: requestOf(1, { credential: ELSEWHERE }) });
    carry(first, {
      credential: secret,
      envelope: requestOf(3, { credential: { bytes: new Uint8Array(), scheme: 9 } }),
    });
    await sleep(0);

    expect(answersOf(sent)).toEqual([
      [first, 'failure', 3, ProtocolCode.CREDENTIAL_UNSUPPORTED],
      [first, 'failure', 1, ProtocolCode.PROCEDURE_FAILED],
    ]);
    expect(JSON.stringify([told, sent])).not.toContain('secret');
    expect(
      told.flatMap((info) => {
        return typeof info === 'object' && info !== null && 'direction' in info
          ? [(info as unknown as { header: { credentialScheme?: number } }).header.credentialScheme]
          : [];
      })
    ).toEqual([CredentialScheme.ELSEWHERE, 9, undefined, undefined]);
  });

  test('fails a command presenting ELSEWHERE over a transport that carries none, and a JWT command over one not secure, before they go, DESTINATION_UNREACHABLE', async () => {
    const elsewhere = { carried: CARRIED, scheme: CredentialScheme.ELSEWHERE } as const;
    const jwt = { scheme: CredentialScheme.JWT, token: 'a.b.c' } as const;
    const command = async (
      router: ReturnType<typeof createRouterServer>,
      credential: typeof elsewhere | typeof jwt
    ) => {
      return router
        .request(new Uint8Array(0), {
          options: { ...options, connectionHandle: first, credential },
          procedure: echo,
        })
        .then(
          () => {
            return 'answered';
          },
          (reason: unknown) => {
            return reason instanceof FailureError ? [reason.code, reason.origin] : reason;
          }
        );
    };

    for (const [carriesCredential, isSecure] of [
      [false, true],
      [true, false],
    ] as const) {
      const { open, sent, transport } = createScriptedTransport({ carriesCredential, isSecure });

      using router = createRouterServer(transport);
      const errors = recordErrors(router);

      open(first);

      const unreachable = [ProtocolCode.DESTINATION_UNREACHABLE, 'local'];

      expect([await command(router, elsewhere)]).toEqual([unreachable]);

      if (isSecure) {
        const going = command(router, jwt);

        await sleep(0);

        expect(sent[0]?.envelope?.header).toMatchObject({ callId: 2, credential: jwt });
        router[Symbol.dispose]();
        await going;
      } else {
        expect([await command(router, jwt)]).toEqual([unreachable]);
        expect(sent).toEqual([]);
      }

      expect(errors).toEqual([]);
    }

    // an ELSEWHERE goes over a transport that carries it, what it stands for beside its envelope
    const { carried, open, sent, transport } = createScriptedTransport();

    using router = createRouterServer(transport);
    const errors = recordErrors(router);

    open(first);

    const going = command(router, elsewhere);

    await sleep(0);

    expect(sent[0]?.envelope?.header).toMatchObject({
      callId: 2,
      credential: { scheme: CredentialScheme.ELSEWHERE },
    });
    expect(carried).toEqual([CARRIED]);
    router[Symbol.dispose]();
    await going;

    expect(errors).toEqual([]);
  });

  // spec 13.4, spec/debugging.md 9.3
  test("refuses a command presenting a JWT with no token, an ELSEWHERE that gives nothing for its transport to carry, or a scheme to come, as a programmer's error, nothing sent", async () => {
    const { open, sent, transport } = createScriptedTransport({
      carriesCredential: true,
      isSecure: true,
    });

    using router = createRouterServer(transport);

    open(first);

    for (const credential of [
      { scheme: CredentialScheme.JWT, token: '' },
      { scheme: CredentialScheme.ELSEWHERE },
      { scheme: 4 },
    ]) {
      await expect(
        router.request(new Uint8Array(0), {
          options: {
            ...options,
            connectionHandle: first,
            credential: credential as unknown as RequestCredential,
          },
          procedure: echo,
        })
      ).rejects.toBeInstanceOf(ProgrammerError);
    }

    await sleep(0);

    expect(sent).toEqual([]);
  });

  test('refuses as it is built limits that hold no header of 1020 bytes once it takes a JWT', () => {
    const { transport } = createScriptedTransport();
    const limits = { chunkBytes: 1_000, maximumEnvelopeBytes: 1_000, windowBytes: 2_000 };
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
        return createRouterServer(transport, {
          credentials: { ...credentials, audiences: ['https://bead.example'] },
          limits,
        });
      }).toThrow(/limits do not hold together/);
    }

    expect(() => {
      return createRouterServer(transport, {
        credentials: {
          audiences: ['https://bead.example'],
          keys: [{ ...key, jwk: { k: 'A'.repeat(42), kty: 'oct' } }],
        },
      });
    }).toThrow(ProgrammerError);

    // an ELSEWHERE's verifier holds whatever the limits
    using router = createRouterServer(transport, {
      credentials: {
        verify: () => {
          return Promise.resolve(undefined);
        },
      },
      limits,
    });

    expect(router.limits.chunkBytes).toBe(1_000);
  });

  test('refuses as it is built keys or a key set without an audience, whatever its relay does, and a key set given no issuer', () => {
    const { transport } = createScriptedTransport();
    const key = {
      algorithm: 'HS256',
      issuer: 'https://issuer.example',
      jwk: { k: 'A'.repeat(43), kty: 'oct' },
    } as const;
    const ask = () => {
      return Promise.resolve([]);
    };
    const keySet = { ask, issuers: ['https://keys.example'] };

    for (const credentials of [{ keys: [key] }, { keySet }]) {
      // a relay that verifies holds the audiences of its destinations, but a request to the
      // server itself holds its own
      for (const relay of [undefined, { verifies: false }, { verifies: true }]) {
        expect(() => {
          return createRouterServer(transport, { credentials, relay });
        }).toThrow(ProgrammerError);
      }
    }

    expect(() => {
      return createRouterServer(transport, {
        credentials: { audiences: ['https://bead.example'], keySet: { ask, issuers: [] } },
      });
    }).toThrow(ProgrammerError);

    // an ELSEWHERE's verifier needs none
    expect(() => {
      createRouterServer(transport, {
        credentials: {
          verify: () => {
            return Promise.resolve(undefined);
          },
        },
      })[Symbol.dispose]();
    }).not.toThrow();
  });

  // spec 12.2
  test('judges its limits, the JWT floor included, before its credentials, its pacing and its intake', () => {
    const { transport } = createScriptedTransport();
    // keys held to no audience, which its credentials refuse once its limits hold
    const credentials = { keys: [KEY] };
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
      [
        { limits: { maximumAnsweringCalls: 0 }, pacing: { maximumQueuedNotifications: 0 } },
        answering,
      ],
      [{ intake: { maximumUntakenEnvelopes: 0 }, limits: { maximumAnsweringCalls: 0 } }, answering],
    ] as const) {
      expect(() => {
        return createRouterServer(transport, options);
      }, refusal).toThrow(new ProgrammerError(refusal));
    }

    // each of the three refused alone
    for (const options of [
      { credentials },
      { pacing: { maximumQueuedNotifications: 0 } },
      { intake: { maximumUntakenEnvelopes: 0 } },
    ]) {
      expect(() => {
        return createRouterServer(transport, options);
      }).toThrow(ProgrammerError);
    }
  });

  test('hands the filter one subscriber, its connection and its session, its data, its end and its identifier', async () => {
    const { carry, deliver, transport } = createScriptedTransport();
    const end = Date.now() + 3_600_000;
    using router = createRouterServer(transport, {
      credentials: {
        verify: ({ carried }) => {
          return Promise.resolve({ data: { name: carried }, end, id: carried });
        },
      },
    });
    const notification = createServiceManager(router).getNotificationResolver(news, {
      serializer: answering,
    })((_request, response) => {
      return response('subscribed');
    });
    const envelope = subscribingOf(3);
    const seen: unknown[] = [];

    deliver(first, subscribingOf(1));
    carry(first, {
      credential: 'ada',
      envelope: {
        ...envelope,
        header: { ...envelope.header, credential: ELSEWHERE },
      } as OutgoingEnvelope,
    });
    await sleep(0);

    await notification.notify('to none', {
      filter: (subscriber) => {
        seen.push(subscriber);

        return false;
      },
    });

    // * its subscriber alone: nothing of the subscription's call reaches a filter
    expect(seen).toStrictEqual([
      { connectionHandle: first, session: undefined },
      {
        connectionHandle: first,
        session: {
          data: { name: 'ada' },
          end,
          identifier: { id: 'ada' },
        },
      },
    ]);
  });

  test("holds one subscription a procedure per session of a connection, its connection's and each credential's, each notified alone, and ends a credential's by its identifier", async () => {
    const { carry, deliver, sent, transport } = createScriptedTransport();
    using router = createRouterServer(transport, {
      credentials: {
        verify: ({ carried }) => {
          return Promise.resolve({ data: carried, id: carried });
        },
      },
    });
    const notification = createServiceManager(router).getNotificationResolver(news, {
      serializer: answering,
    })((_request, response) => {
      return response('subscribed');
    });
    const subscribe = (callId: number, carried?: string) => {
      const envelope = subscribingOf(callId);

      if (carried === undefined) {
        return (deliver(first, envelope), undefined);
      }

      return (
        carry(first, {
          credential: carried,
          envelope: {
            ...envelope,
            header: { ...envelope.header, credential: ELSEWHERE },
          } as OutgoingEnvelope,
        }),
        undefined
      );
    };

    subscribe(1);
    subscribe(3, 'ada');
    subscribe(5, 'bob');
    subscribe(7, 'ada');
    await sleep(0);

    // ada's second call is answered, its session holding its one subscription already
    expect(answersOf(sent)).toEqual([
      [first, 'result', 1, 'subscribed'],
      [first, 'result', 3, 'subscribed'],
      [first, 'result', 5, 'subscribed'],
      [first, 'result', 7, 'subscribed'],
    ]);

    sent.length = 0;

    await notification.notify('to ada', {
      filter: ({ session }) => {
        return session?.data === 'ada';
      },
    });
    await notification.notify('to all');
    await router.endSession({ id: 'bob' });
    // none keeps it now: it ends nothing
    await router.endSession({ id: 'bob' });

    expect(answersOf(sent)).toEqual([
      [first, EnvelopeKind.NOTIFICATION, 3, 'to ada'],
      [first, EnvelopeKind.NOTIFICATION, 1, 'to all'],
      [first, EnvelopeKind.NOTIFICATION, 3, 'to all'],
      [first, EnvelopeKind.NOTIFICATION, 5, 'to all'],
      [first, 'failure', 5, ProtocolCode.SESSION_REQUIRED],
    ]);
    expect(
      router.notifications.subscriptions().map(({ callId, identifier }) => {
        return [callId, identifier];
      })
    ).toEqual([
      [1, undefined],
      [3, { id: 'ada' }],
    ]);
  });

  test("answers a subscribing call whose JWT's end passes before its answer with its RESULT, then SESSION_REQUIRED, and its client withdraws nothing", async () => {
    const clock = createTestClock(NOW);
    const pipe = createPipedTransports({ clock, connectionHandle: first });
    // its end, exp plus 60 s, two minutes on
    const credential = { scheme: CredentialScheme.JWT, token: jwtOf(NOW / 1_000 + 60) } as const;
    using server = createRouterServer(pipe.server, {
      clock,
      credentials: { audiences: [AUDIENCE], keys: [KEY] },
    });
    using client = createRouterClient(pipe.client, { clock, credential });
    const serverServices = createServiceManager(server);
    const flash: IProcedure = { ...news, procedureId: 7, procedureName: 'flash' };
    const released = Promise.withResolvers<void>();
    const withdrawn: unknown[] = [];
    const dropped: [string, number | undefined][] = [];
    const errors: unknown[] = [];
    const serverErrors = recordErrors(server);
    let entered = 0;

    // news subscribes in flight once released, and answers a turn later; flash's answer alone
    // subscribes it
    serverServices.getNotificationResolver(news, { serializer: answering })(
      async (_request, response) => {
        entered += 1;
        await released.promise;
        response.registerNotification();
        await sleep(0);

        return response('subscribed');
      }
    );
    serverServices.getNotificationResolver(flash, { serializer: answering })(
      async (_request, response) => {
        entered += 1;
        await released.promise;

        return response('subscribed');
      }
    );
    client.on('credentialWithdrawn', (scheme) => {
      withdrawn.push(scheme);
    });
    client.on('error', (error) => {
      errors.push(error);
    });
    pipe.open();

    const subscribing = [news, flash].map(async (procedure) => {
      const notification: INotificationLike = {
        ...procedure,
        drop: (failure) => {
          dropped.push([procedure.procedureName, failure?.code]);
        },
        trigger: () => {
          return Promise.resolve([]);
        },
      };

      await client.registerNotification(notification);

      const { payload } = await client.request(new Uint8Array(0), {
        options,
        procedure,
        subscribes: notification,
      });

      return text.decode(payload);
    });

    // both resolved before their end, and wait in their resolvers while the wall clock passes it
    await expect
      .poll(() => {
        return entered;
      })
      .toBe(2);
    clock.setSystemTime(NOW + 120_000);
    released.resolve();

    expect(await Promise.all(subscribing)).toEqual(['subscribed', 'subscribed']);
    await expect
      .poll(() => {
        return dropped.length;
      })
      .toBe(2);

    // each call's RESULT goes first, its FAILURE behind it, never a FAILURE on a call still owed its
    // answer
    const answers = answersOf(
      pipe.sent.server.map((bytes) => {
        return {
          connectionHandle: first,
          envelope: readEnvelope(bytes, {
            failures: CLIENT_FAILURES,
            maximumEnvelopeBytes: Number.MAX_SAFE_INTEGER,
          }),
        };
      })
    );

    for (const callId of [1, 3]) {
      expect(
        answers.filter((answer) => {
          return answer[2] === callId;
        })
      ).toEqual([
        [first, 'result', callId, 'subscribed'],
        [first, 'failure', callId, ProtocolCode.SESSION_REQUIRED],
      ]);
    }

    expect(answers).toHaveLength(4);
    // each dropped once
    expect(
      dropped.toSorted(([a], [b]) => {
        return a.localeCompare(b);
      })
    ).toEqual([
      ['flash', ProtocolCode.SESSION_REQUIRED],
      ['news', ProtocolCode.SESSION_REQUIRED],
    ]);
    expect(withdrawn).toEqual([]);
    expect(client.credential).toEqual(credential);
    expect([errors, serverErrors]).toEqual([[], []]);
  });

  test('answers nothing to a call cancelled while it waits on its key set, whose ask goes on for the others', async () => {
    const { asks, keySet } = createKeySet();
    const clock = createTestClock(NOW);
    const { deliver, sent, transport } = createScriptedTransport({ clock });
    using router = createRouterServer(transport, {
      clock,
      credentials: { audiences: [AUDIENCE], keySet },
    });
    const errors = recordErrors(router);
    const presenting = {
      credential: {
        scheme: CredentialScheme.JWT,
        token: jwtOf(NOW / 1_000 + 3_600, { kid: SET_KID }),
      },
    } as const;

    let ran = 0;

    createServiceManager(router).getRequestResolver(echo, { serializer: answering })(
      (request, response) => {
        ran += 1;

        return response(String((request.session?.data as { sub?: unknown } | undefined)?.sub));
      }
    );
    deliver(first, requestOf(1, presenting));
    deliver(first, requestOf(3, presenting));
    await expect
      .poll(() => {
        return asks.length;
      })
      .toBe(1);
    deliver(first, cancelOf(1));
    asks[0]?.settle.resolve([SET_KEY]);
    await expect
      .poll(() => {
        return sent.length;
      })
      .toBe(1);
    await sleep(0);

    expect(answersOf(sent)).toEqual([[first, 'result', 3, 'grace']]);
    expect([asks.length, ran]).toEqual([1, 1]);
    expect(errors).toEqual([]);
  });

  test('dispatches nothing and runs no resolver for a JWT call that waits on its key set as the router is disposed', async () => {
    const { asks, keySet } = createKeySet();
    const clock = createTestClock(NOW);
    const { deliver, sent, transport } = createScriptedTransport({ clock });
    const router = createRouterServer(transport, {
      clock,
      credentials: { audiences: [AUDIENCE], keySet },
    });
    const errors = recordErrors(router);
    // a router left live, given the same call: once it answered, the disposed one had its key and
    // its signature verified as long, had its call gone on
    const liveClock = createTestClock(NOW);
    const live = createScriptedTransport({ clock: liveClock });
    using liveRouter = createRouterServer(live.transport, {
      clock: liveClock,
      credentials: { audiences: [AUDIENCE], keySet },
    });
    const request = requestOf(1, {
      credential: {
        scheme: CredentialScheme.JWT,
        token: jwtOf(NOW / 1_000 + 3_600, { kid: SET_KID }),
      },
    });
    let resolved = 0;

    for (const each of [router, liveRouter]) {
      createServiceManager(each).getRequestResolver(echo, { serializer: answering })(
        (_request, response) => {
          resolved += each === router ? 1 : 0;

          return response('ran');
        }
      );
    }

    deliver(first, request);
    live.deliver(first, request);
    await expect
      .poll(() => {
        return asks.length;
      })
      .toBe(2);
    router[Symbol.dispose]();

    for (const { settle } of asks) {
      settle.resolve([SET_KEY]);
    }

    await expect
      .poll(() => {
        return answersOf(live.sent);
      })
      .toEqual([[first, 'result', 1, 'ran']]);

    expect(resolved).toBe(0);
    expect(sent).toEqual([]);
    expect(errors).toEqual([]);
  });

  test('answers SESSION_REQUIRED from the admission of a resolver registered on it ACCESS_DENIED to a call that presented a JWT that holds, whose client keeps its default, and SESSION_REQUIRED to one that presented none', async () => {
    const clock = createTestClock(NOW);
    const pipe = createPipedTransports({ clock, connectionHandle: first });
    const credential = { scheme: CredentialScheme.JWT, token: jwtOf(NOW / 1_000 + 3_600) } as const;
    using server = createRouterServer(pipe.server, {
      clock,
      credentials: { audiences: [AUDIENCE], keys: [KEY] },
    });
    using client = createRouterClient(pipe.client, { clock, credential });
    const errors = recordErrors(server);
    const withdrawn: unknown[] = [];
    const refusedOf = (requesting: Promise<unknown>) => {
      return requesting.then(
        () => {
          return 'answered';
        },
        (reason: unknown) => {
          return reason instanceof FailureError ? [reason.code, reason.detail] : reason;
        }
      );
    };

    // registered raw, no service manager between: its admission refuses every call
    server.registerResolver(
      Object.assign(
        () => {
          return Promise.resolve();
        },
        echo,
        {
          admit: () => {
            return { ...SERVER_FAILURES.sessionRequired, detail: 'sign in first' };
          },
        }
      )
    );
    client.on('credentialWithdrawn', (scheme) => {
      withdrawn.push(scheme);
    });
    pipe.open();

    expect(
      await refusedOf(client.request(new Uint8Array(0), { options, procedure: echo }))
    ).toEqual([ProtocolCode.ACCESS_DENIED, 'sign in first']);
    expect(
      await refusedOf(
        client.request(new Uint8Array(0), {
          options: { ...options, credential: { scheme: CredentialScheme.NONE } },
          procedure: echo,
        })
      )
    ).toEqual([ProtocolCode.SESSION_REQUIRED, 'sign in first']);
    expect(withdrawn).toEqual([]);
    expect(client.credential).toEqual(credential);
    expect(errors).toEqual([]);
  });

  test("answers a JWT call past the calls its key set lets wait for an issuer's deadline CAPACITY_EXCEEDED, reporting nothing, and its client keeps its default", async () => {
    const clock = createTestClock(NOW);
    const pipe = createPipedTransports({ clock, connectionHandle: first });
    const { asks, keySet } = createKeySet();
    // the client's default names a kid the key set's first answer does not
    const credential = {
      scheme: CredentialScheme.JWT,
      token: jwtOf(NOW / 1_000 + 3_600, { kid: 'set-2' }),
    } as const;
    using server = createRouterServer(pipe.server, {
      clock,
      credentials: { audiences: [AUDIENCE], keySet: { ...keySet, maximumWaitingCalls: 1 } },
    });
    using client = createRouterClient(pipe.client, { clock, credential });
    const errors = recordErrors(server);
    const withdrawn: unknown[] = [];

    createServiceManager(server).getRequestResolver(echo, { serializer: answering })(
      (request, response) => {
        return response(String((request.session?.data as { sub?: unknown } | undefined)?.sub));
      }
    );
    client.on('credentialWithdrawn', (scheme) => {
      withdrawn.push(scheme);
    });
    pipe.open();

    // the key set's keys held, by a call presenting a kid its answer names
    const holding = client.request(new Uint8Array(0), {
      options: {
        ...options,
        credential: {
          scheme: CredentialScheme.JWT,
          token: jwtOf(NOW / 1_000 + 3_600, { kid: SET_KID }),
        },
      },
      procedure: echo,
    });

    await expect
      .poll(() => {
        return asks.length;
      })
      .toBe(1);
    asks[0]?.settle.resolve([SET_KEY]);

    expect(text.decode((await holding).payload)).toBe('grace');

    // within the minute, one waits for the deadline, the other is past the bound
    const outcomes = [1, 2].map(() => {
      return client
        .request(new Uint8Array(0), { options: { timeout: 120_000 }, procedure: echo })
        .then(
          ({ payload }) => {
            return text.decode(payload);
          },
          (reason: unknown) => {
            return reason instanceof FailureError ? [reason.code, reason.origin] : reason;
          }
        );
    });
    const refused = await Promise.race(outcomes);

    expect(refused).toEqual([ProtocolCode.CAPACITY_EXCEEDED, 'peer']);
    expect(asks).toHaveLength(1);

    // at the deadline, the ask then names its kid
    await clock.tickAsync(60_000);
    await expect
      .poll(() => {
        return asks.length;
      })
      .toBe(2);
    asks[1]?.settle.resolve([SET_KEY, { ...SET_KEY, jwk: { ...SET_KEY.jwk, kid: 'set-2' } }]);

    expect(
      (await Promise.all(outcomes)).toSorted((a, b) => {
        return String(a).localeCompare(String(b));
      })
    ).toEqual([[ProtocolCode.CAPACITY_EXCEEDED, 'peer'], 'grace']);
    expect(withdrawn).toEqual([]);
    expect(client.credential).toEqual(credential);
    expect(errors).toEqual([]);
  });

  test("ends every credential's session of an issuer by that issuer on every connection, its sid's and its sub's alike, and nothing of another issuer's nor an ELSEWHERE's whose id is that issuer; an issuer none names ends nothing", async () => {
    const clock = createTestClock(NOW);
    const { carry, deliver, sent, transport } = createScriptedTransport({ clock });
    const otherIssuer = 'https://other.example';
    using router = createRouterServer(transport, {
      clock,
      credentials: {
        audiences: [AUDIENCE],
        keys: [KEY, { ...KEY, issuer: otherIssuer }],
        verify: ({ carried }) => {
          return Promise.resolve({ data: carried, id: carried });
        },
      },
    });
    const errors = recordErrors(router);
    const exp = NOW / 1_000 + 3_600;

    createServiceManager(router).getNotificationResolver(news, { serializer: answering })(
      (_request, response) => {
        return response('subscribed');
      }
    );

    const presenting = (callId: number, credential: Credential): OutgoingEnvelope => {
      const envelope = subscribingOf(callId);

      return { ...envelope, header: { ...envelope.header, credential } } as OutgoingEnvelope;
    };
    const jwt = (extra: Record<string, unknown>): Credential => {
      return { scheme: CredentialScheme.JWT, token: jwtOf(exp, { claims: extra }) };
    };

    deliver(first, presenting(1, jwt({})));
    deliver(first, presenting(3, jwt({ sid: 'one' })));
    deliver(first, presenting(5, jwt({ iss: otherIssuer })));
    carry(first, {
      credential: ISSUER,
      envelope: presenting(7, { scheme: CredentialScheme.ELSEWHERE }),
    });
    deliver(second, presenting(1, jwt({ sub: 'carol' })));
    await expect
      .poll(() => {
        return sent.length;
      })
      .toBe(5);
    sent.length = 0;

    // octet for octet: the issuer in upper case names none
    await router.endSessionsOf(ISSUER.toUpperCase());

    expect(sent).toEqual([]);

    await router.endSessionsOf(ISSUER);
    // none keeps one now, and no session names this one: each ends nothing
    await router.endSessionsOf(ISSUER);
    await router.endSessionsOf('https://unnamed.example');

    expect(
      answersOf(sent).toSorted((a, b) => {
        return String(a).localeCompare(String(b));
      })
    ).toEqual([
      [first, 'failure', 1, ProtocolCode.SESSION_REQUIRED],
      [first, 'failure', 3, ProtocolCode.SESSION_REQUIRED],
      [second, 'failure', 1, ProtocolCode.SESSION_REQUIRED],
    ]);
    expect(
      router.notifications
        .subscriptions()
        .map(({ callId, connectionHandle, identifier }) => {
          return [connectionHandle, callId, identifier];
        })
        .toSorted(([, a], [, b]) => {
          return Number(a) - Number(b);
        })
    ).toEqual([
      [first, 5, { issuer: otherIssuer, sub: 'grace' }],
      [first, 7, { id: ISSUER }],
    ]);

    // ending refuses no credential: one that still holds opens its session anew
    sent.length = 0;
    deliver(first, presenting(9, jwt({ sid: 'one' })));
    await expect
      .poll(() => {
        return sent.length;
      })
      .toBe(1);

    expect(answersOf(sent)).toEqual([[first, 'result', 9, 'subscribed']]);
    expect(
      router.notifications
        .subscriptions()
        .map(({ callId }) => {
          return callId;
        })
        .toSorted((a, b) => {
          return a - b;
        })
    ).toEqual([5, 7, 9]);
    expect(errors).toEqual([]);
  });

  test('refuses endSessionsOf an issuer that is no string, ending nothing', async () => {
    const clock = createTestClock(NOW);
    const { deliver, sent, transport } = createScriptedTransport({ clock });
    using router = createRouterServer(transport, {
      clock,
      credentials: { audiences: [AUDIENCE], keys: [KEY] },
    });
    const errors = recordErrors(router);
    const subscribing = subscribingOf(1);

    createServiceManager(router).getNotificationResolver(news, { serializer: answering })(
      (_request, response) => {
        return response('subscribed');
      }
    );
    deliver(first, {
      ...subscribing,
      header: {
        ...subscribing.header,
        credential: { scheme: CredentialScheme.JWT, token: jwtOf(NOW / 1_000 + 3_600) },
      },
    } as OutgoingEnvelope);
    await expect
      .poll(() => {
        return sent.length;
      })
      .toBe(1);

    for (const [index, issuer] of [undefined, null, 7, { issuer: ISSUER }].entries()) {
      await expect(
        router.endSessionsOf(issuer as unknown as string),
        String(index)
      ).rejects.toBeInstanceOf(ProgrammerError);
    }

    expect(sent).toHaveLength(1);
    expect(router.notifications.subscriptions()).toHaveLength(1);
    expect(errors).toEqual([]);
  });
});

test.describe('createRouterServer, the session a filter reads', () => {
  const MINUTE = 60_000;
  const ELSEWHERE = Object.freeze({ scheme: CredentialScheme.ELSEWHERE });
  const GRACE = Object.freeze({ issuer: ISSUER, sub: 'grace' });
  const ADA = Object.freeze({ id: 'ada' });
  const DESTINATION = 'https://device.example';
  const LATE_KID = 'set-2';
  const LATE_KEY: IJwtSetKey = { ...SET_KEY, jwk: { ...SET_KEY.jwk, kid: LATE_KID } };
  const flash: IProcedure = { ...news, procedureId: 7, procedureName: 'flash' };

  /** A JWT of grace's named `name`, whose session ends `minutes` past {@link NOW}. */
  const tokenOf = (
    name: string,
    minutes: number,
    { claims = {}, kid }: { claims?: Record<string, unknown>; kid?: string | undefined } = {}
  ) => {
    return {
      scheme: CredentialScheme.JWT,
      // a session ends 60 s past its token's `exp`
      token: jwtOf(NOW / 1_000 + minutes * 60 - 60, {
        claims: { name, ...claims },
        ...(kid === undefined ? {} : { kid }),
      }),
    } as const;
  };

  /** The connection each envelope went to, in order. */
  const connectionsOf = (sent: ISentEnvelope[]): Handle[] => {
    return sent.map(({ connectionHandle }) => {
      return connectionHandle;
    });
  };

  /** What a filter read of a session: what its credential was named, and its end in minutes. */
  const readOf = (session: ICallSession | undefined) => {
    if (session === undefined) {
      return 'no session';
    }

    const { data, end } = session;

    return [
      typeof data === 'object' ? (data as { name?: unknown }).name : data,
      end === undefined ? undefined : (end - NOW) / MINUTE,
    ];
  };

  /**
   * A router whose `echo` answers, whose `news` subscribes as it answers, and whose `flash` answers
   * once released, subscribed at once, or by its answer alone when `isLate`. Its key set and its verifier answer as the test
   * settles them, and a request that names destination 7 is answered by `second`, the connection
   * behind it, which verifies {@link DESTINATION}.
   */
  const createReading = ({ isLate = false }: { isLate?: boolean } = {}) => {
    const clock = createTestClock(NOW);
    const scripted = createScriptedTransport({ clock });
    const { asks, keySet } = createKeySet();
    const settling = new Map<string, PromiseWithResolvers<IElsewhereSession | undefined>>();
    const answers = new Map<number, PromiseWithResolvers<void>>();
    const routed: unknown[] = [];
    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const router = createRouterServer(scripted.transport, {
      clock,
      credentials: {
        audiences: [AUDIENCE],
        keys: [KEY],
        keySet,
        verify: ({ carried }) => {
          const resolution = Promise.withResolvers<IElsewhereSession | undefined>();

          settling.set(carried, resolution);

          return resolution.promise;
        },
      },
      relay: {
        beforeRoute: ({ session }) => {
          routed.push(readOf(session));

          return true;
        },
        verifies: true,
      },
    });
    const errors = recordErrors(router);
    const services = createServiceManager(router);

    /** Settles once the call was answered. */
    const answered = (callId: number): Promise<void> => {
      const known = answers.get(callId) ?? Promise.withResolvers<void>();

      answers.set(callId, known);

      return known.promise;
    };

    scripted.control.onSend = ({ connectionHandle, envelope }) => {
      if (envelope?.kind === EnvelopeKind.RESULT || envelope?.kind === EnvelopeKind.FAILURE) {
        void answered(envelope.header.callId);
        answers.get(envelope.header.callId)?.resolve();
      } else if (connectionHandle === second && envelope?.kind === EnvelopeKind.REQUEST) {
        const { callId } = envelope.header;

        queueMicrotask(() => {
          scripted.deliver(second, resultOf(callId));
        });
      }
    };
    services.getRequestResolver(echo, { serializer: answering })((_request, response) => {
      return response('echoed');
    });

    const newsResolver = services.getNotificationResolver(news, { serializer: answering })((
      _request,
      response
    ) => {
      return response('subscribed');
    });
    const flashResolver = services.getNotificationResolver(flash, { serializer: answering })(async (
      _request,
      response
    ) => {
      if (!isLate) {
        response.registerNotification();
      }

      entered.resolve();
      await released.promise;

      return response('subscribed');
    });

    scripted.open(first);
    scripted.open(second);
    router.registerDestination(
      { connectionHandle: second },
      { audience: DESTINATION, destinationId: 7 }
    );

    /** A request on `callId`, presenting a token, or what its transport carries. */
    const present = (
      callId: number,
      credential: ReturnType<typeof tokenOf> | string,
      { destinationId, procedure = echo }: { destinationId?: number; procedure?: IProcedure } = {}
    ): void => {
      const isCarried = typeof credential === 'string';
      const envelope = requestOf(callId, {
        credential: isCarried ? ELSEWHERE : credential,
        procedure,
        ...(destinationId === undefined ? {} : { destinationId }),
        ...(procedure === echo ? {} : { opensSubscription: true }),
      });

      if (isCarried) {
        scripted.carry(first, { credential, envelope });
      } else {
        scripted.deliver(first, envelope);
      }
    };

    /** Settles the verifier with `ada`'s session, its data what was carried, once it was asked. */
    const verify = async (carried: string, minutes?: number): Promise<void> => {
      await expect
        .poll(() => {
          return settling.has(carried);
        })
        .toBe(true);
      settling.get(carried)?.resolve({
        data: carried,
        id: 'ada',
        ...(minutes === undefined ? {} : { end: NOW + minutes * MINUTE }),
      });
    };

    /** Settles the key set's ask `index` with `keys`, once it was asked. */
    const serve = async (index: number, keys: readonly IJwtSetKey[]): Promise<void> => {
      await expect
        .poll(() => {
          return asks.length;
        })
        .toBe(index + 1);
      asks[index]?.settle.resolve(keys);
    };

    /** What a filter reads of each subscription to `news`, or to `flash`. */
    const reads = async (resolver: typeof newsResolver = newsResolver) => {
      const seen: unknown[] = [];

      await resolver.notify('read', {
        filter: ({ session }) => {
          seen.push(readOf(session));

          return false;
        },
      });

      return seen;
    };

    /** The calls `first` was failed on, with their codes. */
    const failed = () => {
      return answersOf(scripted.sent).flatMap(([, kind, callId, code]) => {
        return kind === 'failure' ? [[callId, code]] : [];
      });
    };

    return {
      ...scripted,
      answered,
      clock,
      entered: entered.promise,
      errors,
      failed,
      flashResolver,
      newsResolver,
      present,
      reads,
      release: () => {
        released.resolve();
      },
      routed,
      router,
      serve,
      verify,
      [Symbol.dispose]: () => {
        router[Symbol.dispose]();
      },
    };
  };

  /**
   * A session of a JWT of 60 minutes, kept, then two tokens presented one after the other, the
   * second settling first when `isReversed`: a key the key set has yet to give holds the slower one.
   */
  const renewInFlight = async (
    reading: ReturnType<typeof createReading>,
    {
      isReversed,
      later,
      sooner,
    }: {
      isReversed: boolean;
      later: [name: string, minutes: number];
      sooner: [name: string, minutes: number];
    }
  ): Promise<void> => {
    const { answered, clock, present, serve } = reading;
    const [quick, slow] = [{ kid: SET_KID }, { kid: LATE_KID }];

    present(1, tokenOf('kept', 60, quick), { procedure: news });
    await serve(0, [SET_KEY]);
    await answered(1);
    // the key set may be asked again a minute later
    await clock.tickAsync(MINUTE);
    present(3, tokenOf(...sooner, isReversed ? slow : quick));
    present(5, tokenOf(...later, isReversed ? quick : slow));
    await answered(isReversed ? 5 : 3);
    await serve(1, [SET_KEY, LATE_KEY]);
    await answered(isReversed ? 3 : 5);
  };

  /** A server over memory with a client connected, subscribed to `news` in no session. */
  const createSubscribedInNone = async () => {
    const memory = createMemoryTransportServer();
    const server = createServer<typeof memory, string>({ transport: memory });
    const transport = createMemoryTransportClient();
    const client = createRouterClient(transport);
    const connected = Promise.withResolvers<Handle>();
    const resolver = server.services.getNotificationResolver(news, { serializer: answering })(
      ({ connectionHandle }, response) => {
        connected.resolve(connectionHandle);

        return response('subscribed');
      }
    );
    const heard: string[] = [];
    const last = Promise.withResolvers<void>();

    await memory.start();
    await transport.connect({ server: memory });
    await createServiceManager(client).getNotification(news, { serializer: asking })(
      'subscribe',
      (payload) => {
        heard.push(payload);

        if (payload === 'to all') {
          last.resolve();
        }
      }
    );

    return {
      connectionHandle: await connected.promise,
      heard,
      last: last.promise,
      resolver,
      server,
      [Symbol.asyncDispose]: async () => {
        client[Symbol.dispose]();
        await transport[Symbol.asyncDispose]();
        await server[Symbol.asyncDispose]();
      },
    };
  };

  test('hands the filter no session for a subscription held in none', async () => {
    await using subscribed = await createSubscribedInNone();
    const { heard, last, resolver } = subscribed;
    const seen: unknown[] = [];

    await resolver.notify('to admins', {
      filter: ({ session }) => {
        seen.push(session);

        const { roles } = (session?.data ?? {}) as { roles?: unknown };

        return Array.isArray(roles) && roles.includes('admin');
      },
    });
    await resolver.notify('to all');
    await last;

    expect(seen).toEqual([undefined]);
    expect(heard).toEqual(['to all']);
  });

  test("hands the filter the connection's session as it is when the notification goes", async () => {
    await using subscribed = await createSubscribedInNone();
    const {
      connectionHandle,
      heard,
      last,
      resolver,
      server: { sessions },
    } = subscribed;
    const seen: unknown[] = [];
    const notifyAda = (payload: string): Promise<void> => {
      return resolver.notify(payload, {
        filter: ({ session }) => {
          seen.push(session);

          return session?.data === 'ada';
        },
      });
    };

    await notifyAda('before');
    sessions.set({ ...sessions.create(connectionHandle), data: 'ada' });
    await notifyAda('as ada');
    sessions.updateData({ ...sessions.create(connectionHandle), data: 'bob' });
    await notifyAda('as bob');
    // a new session, in place of the one before
    sessions.set({ ...sessions.create(connectionHandle), data: 'ada' });
    await notifyAda('as ada again');
    await resolver.notify('to all');
    await last;

    expect(seen).toEqual([undefined, { data: 'ada' }, { data: 'bob' }, { data: 'ada' }]);
    expect(heard).toEqual(['as ada', 'as ada again', 'to all']);
  });

  // spec 13.10
  test('keeps the data of the JWT whose end the session keeps, in either order they settle while it is kept', async () => {
    for (const isReversed of [false, true]) {
      using reading = createReading();

      await renewInFlight(reading, {
        isReversed,
        later: ['of 90', 90],
        sooner: ['of 120', 120],
      });

      expect(await reading.reads(), String(isReversed)).toEqual([['of 120', 120]]);
      expect(reading.errors).toEqual([]);
    }
  });

  // spec 13.10
  test('keeps the data of the JWT that ends last when one that ends sooner is presented after it', async () => {
    using reading = createReading();
    const { answered, present, reads } = reading;

    present(1, tokenOf('of 60', 60), { procedure: news });
    await answered(1);

    expect(await reads()).toEqual([['of 60', 60]]);

    present(3, tokenOf('of 120', 120));
    await answered(3);

    expect(await reads()).toEqual([['of 120', 120]]);

    present(5, tokenOf('of 30', 30));
    await answered(5);

    expect(await reads()).toEqual([['of 120', 120]]);
  });

  // spec 13.10
  test('keeps the data of the JWT that ends last when one that ends sooner subscribes', async () => {
    using reading = createReading();
    const { answered, entered, flashResolver, present, reads, release } = reading;

    present(1, tokenOf('of 120', 120), { procedure: news });
    await answered(1);
    present(3, tokenOf('of 30', 30), { procedure: flash });
    await entered;

    expect(await reads(flashResolver)).toEqual([['of 120', 120]]);

    release();
    await answered(3);

    expect(await reads(flashResolver)).toEqual([['of 120', 120]]);
    expect(await reads()).toEqual([['of 120', 120]]);
  });

  // spec 13.10
  test('gives a session the data of the JWT presented last when two end together, in either order they settle while it is kept', async () => {
    for (const isReversed of [false, true]) {
      using reading = createReading();

      await renewInFlight(reading, {
        isReversed,
        later: ['presented last', 60],
        sooner: ['presented first', 60],
      });

      expect(await reading.reads(), String(isReversed)).toEqual([['presented last', 60]]);
    }
  });

  // spec 13.10
  test('takes nothing of a credential that settled before its session was kept', async () => {
    using reading = createReading();
    const { answered, present, reads } = reading;

    present(1, tokenOf('of 120', 120));
    await answered(1);
    present(3, tokenOf('of 60', 60), { procedure: news });
    await answered(3);

    expect(await reads()).toEqual([['of 60', 60]]);

    // presented after the one that opens its session, and settled before it
    using carrying = createReading();

    carrying.present(1, 'opening', { procedure: news });
    carrying.present(3, 'settled before');
    await carrying.verify('settled before', 120);
    await carrying.answered(3);
    await carrying.verify('opening', 60);
    await carrying.answered(1);

    expect(await carrying.reads()).toEqual([['opening', 60]]);
  });

  // spec 13.10
  test("gives an ELSEWHERE's session what its verifier made of the call that came last, its end none or sooner, in either order they settle while it is kept", async () => {
    for (const isReversed of [false, true]) {
      for (const minutes of [undefined, 10]) {
        using reading = createReading();
        const { answered, present, reads, verify } = reading;
        const settleLast = async (): Promise<void> => {
          await verify('came last', minutes);
          await answered(5);
        };

        present(1, 'kept', { procedure: news });
        await verify('kept', 60);
        await answered(1);
        present(3, 'came first');
        present(5, 'came last');

        if (isReversed) {
          await settleLast();
        }

        await verify('came first', 90);
        await answered(3);

        if (!isReversed) {
          await settleLast();
        }

        expect(await reads(), `${String(isReversed)} ${String(minutes)}`).toEqual([
          ['came last', minutes === undefined ? undefined : 90],
        ]);
      }
    }
  });

  // spec 13.10
  test("hands the filter an ELSEWHERE's session with no data once the credential that gave it has ended, and with the next call's data after", async () => {
    using reading = createReading();
    const { answered, clock, newsResolver, present, reads, verify } = reading;
    const seen: unknown[] = [];

    present(1, 'of 480', { procedure: news });
    await verify('of 480', 480);
    await answered(1);
    present(3, 'of 10');
    await verify('of 10', 10);
    await answered(3);
    await clock.tickAsync(10 * MINUTE - 1);

    expect(await reads()).toEqual([['of 10', 480]]);

    await clock.tickAsync(1);
    await newsResolver.notify('read', {
      filter: ({ session }) => {
        seen.push(session);

        return false;
      },
    });

    expect(seen).toEqual([{ data: undefined, end: NOW + 480 * MINUTE, identifier: ADA }]);

    present(5, 'of 31');
    await verify('of 31', 31);
    await answered(5);

    expect(await reads()).toEqual([['of 31', 480]]);
  });

  // spec 13.10
  test("hands the filter the call's own session once its session ended before its answer", async () => {
    using reading = createReading();
    const { answered, clock, entered, failed, flashResolver, present, reads, router } = reading;

    present(1, tokenOf('of 120', 120), { procedure: news });
    await answered(1);
    present(3, tokenOf('of 30', 30), { procedure: flash });
    await entered;

    expect(await reads(flashResolver)).toEqual([['of 120', 120]]);

    await router.endSession(GRACE);

    expect(failed()).toEqual([[1, ProtocolCode.SESSION_REQUIRED]]);
    expect(await reads(flashResolver)).toEqual([['of 30', 30]]);

    // nor is it read past that end, its call still in flight
    await clock.tickAsync(30 * MINUTE);

    expect(await reads(flashResolver)).toEqual([[undefined, 30]]);
  });

  // a call in flight whose session ends by `leave` opens it anew as it is answered, and its own end
  // is the session's
  const playOpenedAnew = async (
    leave: (reading: ReturnType<typeof createReading>) => Promise<void>,
    { isLate }: { isLate: boolean }
  ): Promise<void> => {
    using reading = createReading({ isLate });
    const { answered, clock, entered, errors, failed, flashResolver, present, reads, release } =
      reading;

    present(1, tokenOf('of 120', 120), { procedure: news });
    await answered(1);
    present(3, tokenOf('of 30', 30), { procedure: flash });
    await entered;
    await leave(reading);
    release();
    await answered(3);

    const before = failed();

    expect(await reads(flashResolver)).toEqual([['of 30', 30]]);

    await clock.tickAsync(30 * MINUTE - 1);

    expect(failed()).toEqual(before);

    await clock.tickAsync(1);

    expect(failed()).toEqual([...before, [3, ProtocolCode.SESSION_REQUIRED]]);
    expect(errors).toEqual([]);
  };

  // spec 13.10
  test('ends a session opened anew with the credential that opened it, never with the end kept before', async () => {
    await playOpenedAnew(
      ({ router }) => {
        return router.endSession(GRACE);
      },
      { isLate: false }
    );
  });

  // spec 13.10
  test('ends a session opened anew with the credential that opened it, its last subscription gone before the answer', async () => {
    await playOpenedAnew(
      ({ deliver, router }) => {
        deliver(first, cancelOf(1));

        return expect
          .poll(() => {
            return router.notifications.subscriptions();
          })
          .toEqual([]);
      },
      { isLate: true }
    );
  });

  // spec 13.10, 14.3
  test('gives a session nothing of a JWT its relay verified for a destination alone, neither its data nor its end', async () => {
    // a later end, then the same end, which the one presented last would take
    for (const minutes of [120, 60]) {
      using reading = createReading();
      const { answered, clock, errors, failed, present, reads, routed, sent } = reading;

      present(1, tokenOf('here', 60), { procedure: news });
      await answered(1);
      present(3, tokenOf('there', minutes, { claims: { aud: DESTINATION, roles: ['admin'] } }), {
        destinationId: 7,
      });
      await answered(3);

      // it crossed, its call run with its own data and its own end
      expect(connectionsOf(sent)).toEqual([first, second, first]);
      expect(routed).toEqual([['there', minutes]]);
      expect(await reads()).toEqual([['here', 60]]);

      await clock.tickAsync(60 * MINUTE - 1);

      expect(failed()).toEqual([]);

      await clock.tickAsync(1);

      expect(failed()).toEqual([[1, ProtocolCode.SESSION_REQUIRED]]);
      expect(errors).toEqual([]);
    }
  });

  // spec 13.10, 14.3
  test('gives a session the data and the end of a JWT its relay verified, once its audience names this side too', async () => {
    using reading = createReading();
    const { answered, clock, errors, failed, newsResolver, present, reads, sent } = reading;
    const aud = [AUDIENCE, DESTINATION];

    present(1, tokenOf('first', 60, { claims: { aud } }), { procedure: news });
    await answered(1);
    present(3, tokenOf('second', 120, { claims: { aud, roles: ['admin'] } }), { destinationId: 7 });
    await answered(3);

    expect(connectionsOf(sent)).toEqual([first, second, first]);
    expect(await reads()).toEqual([['second', 120]]);

    await clock.tickAsync(61 * MINUTE);
    await newsResolver.notify('to admins', {
      filter: ({ session }) => {
        return (
          (session?.data as { roles?: string[] } | undefined)?.roles?.includes('admin') === true
        );
      },
    });

    expect(answersOf(sent.slice(3))).toEqual([[first, EnvelopeKind.NOTIFICATION, 1, 'to admins']]);

    await clock.tickAsync(59 * MINUTE);

    expect(failed()).toEqual([[1, ProtocolCode.SESSION_REQUIRED]]);
    expect(errors).toEqual([]);
  });

  // spec 13.10, 14.3
  test("gives an ELSEWHERE's session what its verifier made of a relayed call", async () => {
    using reading = createReading();
    const { answered, present, reads, sent, verify } = reading;

    present(1, 'here', { procedure: news });
    await verify('here', 60);
    await answered(1);
    present(3, 'relayed', { destinationId: 7 });
    await verify('relayed', 120);
    await answered(3);

    expect(connectionsOf(sent)).toEqual([first, second, first]);
    expect(await reads()).toEqual([['relayed', 120]]);
  });

  test('reads a session given to subscribe that its router did not resolve as it was given, a call it takes later giving the data', async () => {
    const { deliver, open, transport } = createScriptedTransport();
    using router = createRouterServer(transport, {
      credentials: { audiences: [AUDIENCE], keys: [KEY] },
    });
    const handed = Promise.withResolvers<IRequestResolverProps<Handle>>();
    const end = Math.floor(Date.now() / 1_000) * 1_000 + 3_600_000;
    const read = async () => {
      const seen: unknown[] = [];

      await router.notify(new Uint8Array(0), {
        filter: ({ session }) => {
          seen.push(session);

          return false;
        },
        procedure: news,
      });

      return seen;
    };

    open(first);
    router.registerResolver(
      Object.assign((props: IRequestResolverProps<Handle>) => {
        handed.resolve(props);

        return Promise.withResolvers<void>().promise;
      }, news)
    );
    router.registerResolver(
      Object.assign(() => {
        return Promise.resolve();
      }, echo)
    );
    deliver(first, subscribingOf(1));

    const session = { data: 'by hand', end, identifier: GRACE };

    router.subscribe({ ...(await handed.promise), session });

    expect(await read()).toEqual([session]);

    // of two that end together, the one its router took
    deliver(
      first,
      requestOf(3, {
        credential: { scheme: CredentialScheme.JWT, token: jwtOf(end / 1_000 - 60) },
      })
    );
    await expect
      .poll(async () => {
        const [seen] = (await read()) as { data?: unknown }[];

        return seen?.data;
      })
      .toMatchObject({ sub: 'grace' });
  });

  // spec 13.10
  test('leaves out a role withdrawn while its token still holds, once the hook and the filter read it withdrawn', async () => {
    const { deliver, sent, transport } = createScriptedTransport();
    using router = createRouterServer(transport, {
      credentials: { audiences: [AUDIENCE], keys: [KEY] },
    });
    const services = createServiceManager(router);
    const withdrawn = new Set<unknown>();
    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const rolesOf = (session: ICallSession | undefined): readonly unknown[] => {
      const { jti, roles } = (session?.data ?? {}) as { jti?: unknown; roles?: unknown };

      return withdrawn.has(jti) || !Array.isArray(roles) ? [] : roles;
    };
    const isAdmin = ({ session }: { session?: ICallSession | undefined }): boolean => {
      return rolesOf(session).includes('admin');
    };
    const newsResolver = services.getNotificationResolver(news, {
      beforeRequest: isAdmin,
      serializer: answering,
    })((_request, response) => {
      return response('subscribed');
    });
    const flashResolver = services.getNotificationResolver(flash, {
      beforeRequest: isAdmin,
      serializer: answering,
    })(async (_request, response) => {
      entered.resolve();
      await released.promise;

      return response('subscribed');
    });
    const credential = {
      scheme: CredentialScheme.JWT,
      token: jwtOf(Math.floor(Date.now() / 1_000) + 3_600, {
        claims: { jti: 'one', roles: ['admin'] },
      }),
    } as const;
    const subscribe = (callId: number, procedure: IProcedure): void => {
      deliver(first, requestOf(callId, { credential, opensSubscription: true, procedure }));
    };
    const answered = async (callId: number): Promise<void> => {
      await expect
        .poll(() => {
          return answersOf(sent).some(([, kind, id]) => {
            return id === callId && kind !== EnvelopeKind.NOTIFICATION;
          });
        })
        .toBe(true);
    };

    subscribe(1, news);
    await answered(1);

    // admitted while the role holds, and answered once it is withdrawn
    subscribe(3, flash);
    await entered.promise;
    await newsResolver.notify('to admins', { filter: isAdmin });
    withdrawn.add('one');
    await newsResolver.notify('to admins, withdrawn', { filter: isAdmin });
    await newsResolver.notify('to all');
    await router.endSession(GRACE);
    released.resolve();
    await answered(3);
    await flashResolver.notify('to admins, withdrawn', { filter: isAdmin });
    await flashResolver.notify('to all');
    subscribe(5, news);
    await answered(5);

    expect(answersOf(sent)).toEqual([
      [first, 'result', 1, 'subscribed'],
      [first, EnvelopeKind.NOTIFICATION, 1, 'to admins'],
      [first, EnvelopeKind.NOTIFICATION, 1, 'to all'],
      [first, 'failure', 1, ProtocolCode.SESSION_REQUIRED],
      [first, 'result', 3, 'subscribed'],
      [first, EnvelopeKind.NOTIFICATION, 3, 'to all'],
      [first, 'failure', 5, ProtocolCode.ACCESS_DENIED],
    ]);
  });
});

test.describe('createRouterServer, relaying', () => {
  const device: Handle = 'type=WS;ip=127.0.0.1;port=50100;ordinal=1';
  const failing: IProcedure = { ...echo, procedureId: 2, procedureName: 'failing' };
  const held: IProcedure = { ...echo, procedureId: 3, procedureName: 'held' };
  const admitting: IRelayOptions = {
    beforeRoute: () => {
      return true;
    },
  };

  /**
   * A device's router on a pipe, and the relay's client router to it — leg B — under `limits`,
   * which answers `echo` in upper case, fails `failing` with its code 21, and holds `held` until its
   * signal aborts; `isDeferred` hands each message a turn later.
   */
  const createDevice = ({
    clock,
    isDeferred,
    limits,
  }: {
    clock?: TestClock | undefined;
    isDeferred?: boolean | undefined;
    limits?: RouterLimitsOptions | undefined;
  } = {}) => {
    const pipe = createPipedTransports({ clock, connectionHandle: device, isDeferred });
    const toDevice = createRouterClient(pipe.client, { clock, limits });
    const deviceRouter = createRouterServer(pipe.server, { clock, limits });
    const services = createServiceManager(deviceRouter);
    const aborted: unknown[] = [];

    services.getRequestResolver(echo, { serializer: answering })((request, response) => {
      return response(request.payload.toUpperCase());
    });
    services.getRequestResolver(failing, { serializer: answering })((_request, response) => {
      return response(null, { code: 21, detail: 'nothing to echo' });
    });
    services.getRequestResolver(held, { serializer: answering })((request) => {
      return new Promise((resolve) => {
        request.signal.addEventListener(
          'abort',
          () => {
            aborted.push(request.signal.reason);
            resolve(undefined);
          },
          { once: true }
        );
      });
    });
    pipe.open();

    return {
      aborted,
      deviceRouter,
      pipe,
      toDevice,
      [Symbol.dispose]: () => {
        toDevice[Symbol.dispose]();
        deviceRouter[Symbol.dispose]();
      },
    };
  };

  /**
   * A relay on the scripted transport — leg A, `first` open, under `limits` — relaying as `relay`
   * says, every request by default, with the device behind it at destination 7; what the relay
   * reports is recorded.
   */
  const createRelayed = ({
    clock,
    deviceLimits,
    isDeferred,
    limits,
    relay = admitting,
    sessionOf,
  }: {
    clock?: TestClock;
    deviceLimits?: RouterLimitsOptions;
    isDeferred?: boolean;
    limits?: RouterLimitsOptions;
    relay?: IRelayOptions;
    sessionOf?: SessionOf<Handle>;
  } = {}) => {
    const legA = createScriptedTransport({ clock });
    const router = createRouterServer(legA.transport, { clock, limits, relay, sessionOf });
    const { [Symbol.dispose]: disposeDevice, ...behind } = createDevice({
      clock,
      isDeferred,
      limits: deviceLimits,
    });

    legA.open(first);
    router.registerDestination(behind.toDevice, { destinationId: 7, label: 'the device' });

    return {
      ...legA,
      ...behind,
      errors: recordErrors(router),
      router,
      [Symbol.dispose]: () => {
        router[Symbol.dispose]();
        disposeDevice();
      },
    };
  };

  test("relays a destination's SESSION_REQUIRED unchanged, to a call that presented OPAQUE (spec 9.2)", async () => {
    using relayed = createRelayed({
      sessionOf: () => {
        return { data: 'leg A' };
      },
    });
    const { deliver, deviceRouter, sent } = relayed;
    const signIn = { ...echo, procedureId: 6, procedureName: 'signIn' };
    const refusal = { ...SERVER_FAILURES.sessionRequired, detail: 'sign in at the destination' };
    createServiceManager(deviceRouter).getRequestResolver(signIn, { serializer: answering })(
      (_request, response) => {
        return response(null, refusal);
      }
    );

    deliver(first, requestOf(1, { credential: OPAQUE, destinationId: 7, procedure: signIn }));
    await expect
      .poll(() => {
        const answer = sent[0]?.envelope;

        return answer?.kind === EnvelopeKind.FAILURE ? answer.failure : undefined;
      })
      .toEqual({
        code: ProtocolCode.SESSION_REQUIRED,
        detail: refusal.detail,
        relays: 1,
        scope: FailureScope.PROTOCOL,
      });
    expect(answersOf(sent)).toEqual([[first, 'failure', 1, ProtocolCode.SESSION_REQUIRED]]);
  });

  test("relays a request to the destination it names, admitted once, and brings the answer back under its call id — a failure of the target's one relay more", async () => {
    let admissions = 0;
    using relayed = createRelayed({
      relay: {
        beforeRoute: () => {
          admissions += 1;

          return true;
        },
      },
    });
    const { deliver, errors, router, sent } = relayed;

    deliver(first, requestOf(1, { destinationId: 7, payload: text.encode('hi') }));
    deliver(first, requestOf(3, { destinationId: 7, procedure: failing }));
    deliver(first, requestOf(5, { destinationId: 7, procedure: { ...echo, procedureId: 9 } }));
    await sleep(0);

    // the target's refusal in the turn its request came, its resolvers' answers in a later turn
    expect(answersOf(sent)).toEqual([
      [first, 'failure', 5, ProtocolCode.PROCEDURE_UNKNOWN],
      [first, 'result', 1, 'HI'],
      [first, 'failure', 3, 21],
    ]);
    expect(
      sent.map(({ envelope }) => {
        return envelope?.kind === EnvelopeKind.FAILURE ? envelope.failure : envelope?.header;
      })
    ).toEqual([
      {
        code: ProtocolCode.PROCEDURE_UNKNOWN,
        detail: 'no procedure 9 in service 2',
        relays: 1,
        scope: FailureScope.PROTOCOL,
      },
      // an answer names its call alone
      { callId: 1, kind: EnvelopeKind.RESULT },
      { code: 21, detail: 'nothing to echo', relays: 1, scope: FailureScope.APPLICATION },
    ]);
    expect(admissions).toBe(3);
    // the target's own failures are answered, not reported
    expect(errors).toEqual([]);
    expect(router.destinations()).toEqual([
      { destinationId: 7, isClosed: false, label: 'the device' },
    ]);
  });

  test("a relay returns the first refusal of a destination's ordered admission with its detail", async () => {
    const transport = createMemoryTransportServer();
    await using deviceServer = createServer({ transport });
    await using outbound = createMemoryTransportClient();
    using toDevice = createRouterClient(outbound);
    const legA = createScriptedTransport();
    const { deliver, sent } = legA;
    using relay = createRouterServer(legA.transport, { relay: admitting });
    const procedure = { ...echo, procedureId: 4, procedureName: 'edit' };
    let admitWriter = false;
    const service = createServiceServer(
      {
        edit: describeRequest({
          procedure,
          admission: { allOf: [{ hook: 'writer' }, 'session'] },
          request: text,
          result: text,
          failures: {},
        }),
      },
      {
        admissions: {
          writer: {
            admits: () => {
              return admitWriter;
            },
            detail: 'writers alone',
          },
        },
      }
    );

    service.on('edit', () => {
      throw new Error('a refused call reached its resolver');
    });
    service.offer(deviceServer);
    await transport.start();
    await outbound.connect({ server: transport });
    legA.open(first);
    relay.registerDestination(toDevice, { destinationId: 7, label: 'the device' });

    deliver(first, requestOf(1, { destinationId: 7, procedure }));
    await expect
      .poll(() => {
        return sent.length;
      })
      .toBe(1);
    admitWriter = true;
    deliver(first, requestOf(3, { destinationId: 7, procedure }));
    await expect
      .poll(() => {
        return sent.length;
      })
      .toBe(2);

    expect(answersOf(sent)).toEqual([
      [first, 'failure', 1, ProtocolCode.ACCESS_DENIED],
      [first, 'failure', 3, ProtocolCode.SESSION_REQUIRED],
    ]);
    expect(
      sent.map(({ envelope }) => {
        return envelope?.kind === EnvelopeKind.FAILURE
          ? [envelope.failure.detail, envelope.failure.relays]
          : undefined;
      })
    ).toEqual([
      ['writers alone', 1],
      ['the call runs in no session', 1],
    ]);
  });

  // spec 10.1, 14.4: leg A ended by its CANCEL or its close, the dispose made in the same turn
  test("cancels leg B on a connection of its own as leg A ends right ahead of its router's dispose", async () => {
    for (const isClosed of [false, true]) {
      const { close, deliver, open, sent, transport } = createScriptedTransport();
      const router = createRouterServer(transport, {
        relay: {
          beforeRoute: () => {
            return true;
          },
        },
      });

      open(first);
      open(second);
      router.registerDestination({ connectionHandle: second }, { destinationId: 7 });
      deliver(first, requestOf(1, { destinationId: 7 }));
      await expect
        .poll(() => {
          return sent.length;
        })
        .toBe(1);

      if (isClosed) {
        close(first);
      } else {
        deliver(first, cancelOf(1));
      }

      router[Symbol.dispose]();
      await expect
        .poll(() => {
          return sent.map(({ connectionHandle, envelope }) => {
            return [connectionHandle, envelope?.kind, envelope?.header.callId];
          });
        })
        .toEqual([
          [second, EnvelopeKind.REQUEST, 2],
          [second, EnvelopeKind.CANCEL, 2],
        ]);
    }
  });

  test("hands beforeRoute a JWT unresolved, refusing a scheme to come CREDENTIAL_UNSUPPORTED and an ELSEWHERE that carried nothing SESSION_REQUIRED before it; OPAQUE resolves to leg A's connection's session, which beforeRoute reads", async () => {
    const admitted: unknown[] = [];
    using relayed = createRelayed({
      relay: {
        beforeRoute: ({ header, session }) => {
          admitted.push([header.callId, session?.data]);

          return true;
        },
      },
      sessionOf: ({ header }) => {
        return connectionSessionOf(header.credential, {
          dataOf: () => {
            return 'ada';
          },
          token: TOKEN,
        });
      },
    });
    const { deliver, pipe, sent } = relayed;
    const failuresOf = () => {
      return sent.splice(0).map(({ envelope }) => {
        return envelope?.kind === EnvelopeKind.FAILURE
          ? [envelope.header.callId, envelope.failure.code, envelope.failure.detail]
          : [envelope?.header.callId, envelope?.kind];
      });
    };

    // a JWT read from its scheme alone reaches beforeRoute in no session, and its destination,
    // registered with no audience, cannot take it; a scheme to come is refused before its
    // destination, unknown, is looked for
    deliver(
      first,
      requestOf(1, {
        credential: { scheme: CredentialScheme.JWT, token: 'a.b.c' },
        destinationId: 7,
      })
    );
    deliver(
      first,
      requestOf(3, { credential: { scheme: CredentialScheme.ELSEWHERE }, destinationId: 7 })
    );
    deliver(
      first,
      requestOf(5, { credential: { bytes: new Uint8Array(), scheme: 7 }, destinationId: 8 })
    );
    await sleep(0);

    // the scheme to come in the turn it came; a JWT and an ELSEWHERE in a later one
    expect(failuresOf()).toEqual([
      [5, ProtocolCode.CREDENTIAL_UNSUPPORTED, 'OPAQUE, JWT, ELSEWHERE'],
      [
        1,
        ProtocolCode.DESTINATION_UNREACHABLE,
        'destination 7 is unreachable: it verifies another audience than the one the token names, or none',
      ],
      [3, ProtocolCode.SESSION_REQUIRED, 'no credential came'],
    ]);
    expect(admitted.splice(0)).toEqual([[1, undefined]]);
    expect(pipe.sent.client).toEqual([]);

    // none and its OPAQUE run in leg A's connection's session; another token does not hold
    deliver(first, requestOf(7, { destinationId: 7, payload: text.encode('hi') }));
    deliver(
      first,
      requestOf(9, { credential: OPAQUE, destinationId: 7, payload: text.encode('ho') })
    );
    deliver(
      first,
      requestOf(11, {
        credential: { scheme: CredentialScheme.OPAQUE, token: OTHER_TOKEN },
        destinationId: 7,
      })
    );
    await sleep(0);

    expect(failuresOf()).toEqual([
      [11, ProtocolCode.SESSION_REQUIRED, 'the credential does not hold'],
      [7, EnvelopeKind.RESULT],
      [9, EnvelopeKind.RESULT],
    ]);
    expect(admitted).toEqual([
      [7, 'ada'],
      [9, 'ada'],
    ]);
    // leg B presents nothing
    expect(
      pipe.sent.client.map((bytes) => {
        return readEnvelope(bytes, {
          failures: SERVER_FAILURES,
          maximumEnvelopeBytes: Number.MAX_SAFE_INTEGER,
        })?.header;
      })
    ).toEqual([
      { callId: 1, kind: EnvelopeKind.REQUEST, procedureId: 1, serviceId: 2 },
      { callId: 3, kind: EnvelopeKind.REQUEST, procedureId: 1, serviceId: 2 },
    ]);
  });

  test('answers a JWT and an ELSEWHERE it forwards without verifying ACCESS_DENIED once beforeRoute is requireSession, a call in none SESSION_REQUIRED, and relays an OPAQUE that holds', async () => {
    using relayed = createRelayed({
      relay: { beforeRoute: requireSession },
      sessionOf: ({ header }) => {
        const { credential } = header;

        return credential !== undefined && 'token' in credential && credential.token === TOKEN
          ? Object.freeze({ data: 'leg A' })
          : undefined;
      },
    });
    const { carry, deliver, errors, pipe, sent } = relayed;

    deliver(
      first,
      requestOf(1, {
        credential: { scheme: CredentialScheme.JWT, token: 'a.b.c' },
        destinationId: 7,
      })
    );
    carry(first, {
      credential: 'Bearer mF_9.B5f-4.1JqM',
      envelope: requestOf(3, {
        credential: { scheme: CredentialScheme.ELSEWHERE },
        destinationId: 7,
      }),
    });
    deliver(first, requestOf(5, { destinationId: 7 }));
    deliver(
      first,
      requestOf(7, { credential: OPAQUE, destinationId: 7, payload: text.encode('hi') })
    );
    await expect
      .poll(() => {
        return sent.length;
      })
      .toBe(4);

    expect(
      sent
        .map(({ envelope }) => {
          return envelope?.kind === EnvelopeKind.FAILURE
            ? [envelope.header.callId, envelope.failure.code, envelope.failure.relays]
            : [envelope?.header.callId, envelope?.kind];
        })
        .toSorted(([a], [b]) => {
          return Number(a) - Number(b);
        })
    ).toEqual([
      [1, ProtocolCode.ACCESS_DENIED, 0],
      [3, ProtocolCode.ACCESS_DENIED, 0],
      [5, ProtocolCode.SESSION_REQUIRED, 0],
      [7, EnvelopeKind.RESULT],
    ]);
    // leg B carried the OPAQUE call alone
    expect(pipe.sent.client).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  test('answers a JWT past the calls its key set lets wait CAPACITY_EXCEEDED at its first step, reporting nothing, as a relay that verifies', async () => {
    const clock = createTestClock(NOW);
    const legA = createScriptedTransport({ clock });
    const { asks, keySet } = createKeySet();
    using router = createRouterServer(legA.transport, {
      clock,
      credentials: { audiences: [AUDIENCE], keySet: { ...keySet, maximumWaitingCalls: 1 } },
      relay: { ...admitting, verifies: true },
    });
    using behind = createDevice({ clock });
    const errors = recordErrors(router);
    const presenting = {
      credential: {
        scheme: CredentialScheme.JWT,
        token: jwtOf(NOW / 1_000 + 3_600, { kid: SET_KID }),
      },
      destinationId: 7,
      payload: text.encode('hi'),
    } as const;

    legA.open(first);
    router.registerDestination(behind.toDevice, { audience: AUDIENCE, destinationId: 7 });

    // the ask its one call left answers no key: within the minute, a token waits for the deadline
    legA.deliver(first, requestOf(1, presenting));
    await expect
      .poll(() => {
        return asks.length;
      })
      .toBe(1);
    legA.deliver(first, cancelOf(1));
    asks[0]?.settle.resolve([]);
    await sleep(0);

    // one waits for the deadline, the other is refused before leg B
    legA.deliver(first, requestOf(3, presenting));
    legA.deliver(first, requestOf(5, presenting));
    await expect
      .poll(() => {
        return legA.sent.length;
      })
      .toBe(1);

    expect(answersOf(legA.sent)).toEqual([[first, 'failure', 5, ProtocolCode.CAPACITY_EXCEEDED]]);
    expect([asks.length, behind.pipe.sent.client]).toEqual([1, []]);

    // at the deadline, the ask then names its kid: verified, the other goes on through leg B,
    // whatever the device answers it
    await clock.tickAsync(60_000);
    await expect
      .poll(() => {
        return asks.length;
      })
      .toBe(2);
    asks[1]?.settle.resolve([SET_KEY]);
    await expect
      .poll(() => {
        return legA.sent.length;
      })
      .toBe(2);

    expect(behind.pipe.sent.client).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  test('keeps the default JWT a client presents through a relay whose beforeRoute is requireSession: its ACCESS_DENIED withdraws nothing', async () => {
    const legA = createPipedTransports({ connectionHandle: first });
    const credential = { scheme: CredentialScheme.JWT, token: 'a.b.c' } as const;
    using router = createRouterServer(legA.server, { relay: { beforeRoute: requireSession } });
    using requester = createRouterClient(legA.client, { credential });
    using behind = createDevice();
    const withdrawn: unknown[] = [];

    router.registerDestination(behind.toDevice, { destinationId: 7 });
    requester.on('credentialWithdrawn', (scheme) => {
      withdrawn.push(scheme);
    });
    legA.open();

    await expect(
      requester.request(text.encode('hi'), {
        options: { destinationId: 7, timeout: 5_000 },
        procedure: echo,
      })
    ).rejects.toMatchObject({ code: ProtocolCode.ACCESS_DENIED, relays: 0 });

    expect(withdrawn).toEqual([]);
    expect(requester.credential).toEqual(credential);
    expect(behind.pipe.sent.client).toEqual([]);
  });

  test("refuses before leg B — the routing not admitted, the destination unknown, a subscription, a payload past the target's limit — and sends the target nothing", async () => {
    using relayed = createRelayed({
      deviceLimits: { maximumPayloadBytes: 4 },
      relay: {
        beforeRoute: ({ header }) => {
          return header.callId !== 1;
        },
      },
    });
    const { deliver, pipe, sent } = relayed;

    deliver(first, requestOf(1, { destinationId: 7 }));
    deliver(first, requestOf(3, { destinationId: 8 }));
    deliver(first, requestOf(5, { destinationId: 7, opensSubscription: true }));
    deliver(first, requestOf(7, { destinationId: 7, payload: text.encode('too long') }));
    await sleep(0);

    expect(answersOf(sent)).toEqual([
      [first, 'failure', 1, ProtocolCode.ACCESS_DENIED],
      [first, 'failure', 3, ProtocolCode.DESTINATION_UNKNOWN],
      [first, 'failure', 5, ProtocolCode.SUBSCRIPTION_UNSUPPORTED],
      [first, 'failure', 7, ProtocolCode.PAYLOAD_TOO_LARGE],
    ]);
    expect(pipe.sent.client).toEqual([]);
  });

  test('cancels leg B when leg A cancels its call, when its connection goes, and when the relay is disposed, freeing the call id each time', async () => {
    using relayed = createRelayed();
    const { aborted, close, deliver, open, pipe, router, sent } = relayed;

    deliver(first, requestOf(1, { destinationId: 7, procedure: held }));
    await sleep(0);
    deliver(first, cancelOf(1));
    await sleep(0);

    expect(aborted).toHaveLength(1);

    // the same call id, free again, relayed anew
    deliver(first, requestOf(1, { destinationId: 7, procedure: held }));
    await sleep(0);
    close(first);
    await sleep(0);

    expect(aborted).toHaveLength(2);

    open(first);
    deliver(first, requestOf(1, { destinationId: 7, procedure: held }));
    await sleep(0);
    router[Symbol.dispose]();
    await sleep(0);

    expect(aborted).toEqual([
      expect.any(CancelError),
      expect.any(CancelError),
      expect.any(CancelError),
    ]);
    // each end went to the target as a CANCEL
    expect(
      pipe.sent.client.map((bytes) => {
        return readEnvelope(bytes, {
          failures: SERVER_FAILURES,
          maximumEnvelopeBytes: Number.MAX_SAFE_INTEGER,
        })?.kind;
      })
    ).toEqual([
      EnvelopeKind.REQUEST,
      EnvelopeKind.CANCEL,
      EnvelopeKind.REQUEST,
      EnvelopeKind.CANCEL,
      EnvelopeKind.REQUEST,
      EnvelopeKind.CANCEL,
    ]);
    // leg A heard nothing: each answer went nowhere
    expect(sent).toEqual([]);
  });

  test("cancels leg B when leg A cancels its call as leg B's request is handed over", async () => {
    using relayed = createRelayed();
    const { aborted, deliver, deviceRouter, sent } = relayed;
    const taken: number[] = [];

    // leg A's cancel comes as the device takes the request, within the relay's send on leg B
    deviceRouter.on('debug', ({ direction, header }) => {
      if (direction === 'rx') {
        taken.push(header.kind);

        if (taken.length === 1) {
          deliver(first, cancelOf(1));
        }
      }
    });
    deliver(first, requestOf(1, { destinationId: 7, procedure: held }));
    await sleep(0);

    expect(taken).toEqual([EnvelopeKind.REQUEST, EnvelopeKind.CANCEL]);
    expect(aborted).toEqual([expect.any(CancelError)]);
    expect(sent).toEqual([]);
  });

  test('relays over a pipe that hands each message a turn later, and cancels over it', async () => {
    using relayed = createRelayed({ isDeferred: true });
    const { aborted, deliver, sent } = relayed;

    deliver(first, requestOf(1, { destinationId: 7, payload: text.encode('hi') }));
    deliver(first, requestOf(3, { destinationId: 7, procedure: held }));
    await expect
      .poll(() => {
        return answersOf(sent);
      })
      .toEqual([[first, 'result', 1, 'HI']]);
    deliver(first, cancelOf(3));
    await expect
      .poll(() => {
        return aborted;
      })
      .toEqual([expect.any(CancelError)]);
    expect(answersOf(sent)).toEqual([[first, 'result', 1, 'HI']]);
  });

  test('answers unreachable when the target never had the request, and lost when it went after it had it, reporting why', async () => {
    using relayed = createRelayed();
    const { deliver, errors, pipe, sent } = relayed;

    deliver(first, requestOf(1, { destinationId: 7, procedure: held }));
    await sleep(0);
    pipe.close();
    await sleep(0);
    deliver(first, requestOf(3, { destinationId: 7 }));
    await sleep(0);

    expect(answersOf(sent)).toEqual([
      [first, 'failure', 1, ProtocolCode.DESTINATION_LOST],
      [first, 'failure', 3, ProtocolCode.DESTINATION_UNREACHABLE],
    ]);
    // the relay's own, with no address behind it: why is reported, with leg A's connection
    expect(
      sent.map(({ envelope }) => {
        return envelope?.kind === EnvelopeKind.FAILURE ? envelope.failure : undefined;
      })
    ).toEqual([
      {
        code: ProtocolCode.DESTINATION_LOST,
        detail: 'destination 7 was lost once handed the request: the procedure may have run',
        relays: 0,
        scope: FailureScope.PROTOCOL,
      },
      {
        code: ProtocolCode.DESTINATION_UNREACHABLE,
        detail: 'destination 7 is unreachable: nothing was tried',
        relays: 0,
        scope: FailureScope.PROTOCOL,
      },
    ]);
    expect(reportedOf(errors)).toEqual([
      ['the connection closed before the answer', first],
      [`${device} is not open`, first],
    ]);
  });

  // spec 14.5: an answer that did not go out goes nowhere again
  test("hands leg A's transport the relayed result once, answers nothing after it refuses it, and reports why with leg A's connection", async () => {
    using relayed = createRelayed();
    const { control, deliver, errors, sent } = relayed;

    control.sendErrors.set(first, new Error('this transport refuses, once it has it'));
    deliver(first, requestOf(1, { destinationId: 7, payload: text.encode('hi') }));
    await sleep(0);

    expect(answersOf(sent)).toEqual([[first, 'result', 1, 'HI']]);
    expect(reportedOf(errors)).toEqual([['this transport refuses, once it has it', first]]);
  });

  // spec 9.0, 12.1, 14.5: a result goes back counted with the 20 bytes of an announcement, so 8 + 36
  // + 20 fill an envelope of 64, and one byte more needs a transfer, which leg A sends none of
  test("answers a relayed result past leg A's limit PROCEDURE_FAILED with no detail, and reports PAYLOAD_TOO_LARGE with leg A's connection", async () => {
    using relayed = createRelayed({
      limits: { chunkBytes: 64, maximumTransfers: 0, windowBytes: 128 },
    });
    const { deliver, errors, sent } = relayed;

    deliver(first, requestOf(1, { destinationId: 7, payload: text.encode('x'.repeat(36)) }));
    await sleep(0);
    deliver(first, requestOf(3, { destinationId: 7, payload: text.encode('x'.repeat(37)) }));
    await sleep(0);

    expect(answersOf(sent)).toEqual([
      [first, 'result', 1, 'X'.repeat(36)],
      [first, 'failure', 3, ProtocolCode.PROCEDURE_FAILED],
    ]);
    expect(sent[1]?.envelope?.kind === EnvelopeKind.FAILURE && sent[1].envelope.failure).toEqual({
      code: ProtocolCode.PROCEDURE_FAILED,
      detail: '',
      relays: 0,
      scope: FailureScope.PROTOCOL,
    });
    expect(reportedOf(errors)).toEqual([[ProtocolCode.PAYLOAD_TOO_LARGE, first]]);
  });

  test("ends leg B past the relay's timeout, cancelling it at the target, and answers lost; no timer without one", async () => {
    const clock = createTestClock();
    using relayed = createRelayed({ clock, relay: { ...admitting, timeout: 250 } });
    const { aborted, deliver, errors, sent } = relayed;
    const delaysArmed = () => {
      return clock.armed.map(({ delay }) => {
        return delay;
      });
    };

    deliver(first, requestOf(1, { destinationId: 7, procedure: held }));
    await sleep(0);

    expect(delaysArmed()).toEqual([250]);

    await clock.tickAsync(250);
    await sleep(0);

    // its call id on leg B stays reserved as long as its timeout, against a late answer
    expect(delaysArmed()).toEqual([250, 250]);

    expect(aborted).toEqual([expect.any(CancelError)]);
    expect(answersOf(sent)).toEqual([[first, 'failure', 1, ProtocolCode.DESTINATION_LOST]]);
    expect(sent[0]?.envelope).toMatchObject({ failure: { relays: 0 } });
    expect(reportedOf(errors)).toEqual([[expect.stringContaining('250'), first]]);

    const unboundedClock = createTestClock();
    using unbounded = createRelayed({ clock: unboundedClock });
    const { armed: none } = await timersUntil(unboundedClock, async () => {
      unbounded.deliver(first, requestOf(1, { destinationId: 7, procedure: held }));
      await sleep(0);
    });

    expect(none).toEqual([]);
  });

  test("holds a transfer to the target's limit at its opening, and relays one to the destination it opened on", async () => {
    const limits = { chunkBytes: 1_024, maximumEnvelopeBytes: 1_024, windowBytes: 4_096 };
    const legA = createPipedTransports({ connectionHandle: first });
    let admissions = 0;
    using router = createRouterServer(legA.server, {
      limits,
      relay: {
        beforeRoute: () => {
          admissions += 1;

          return true;
        },
      },
    });
    using requester = createRouterClient(legA.client, { limits });
    using behind = createDevice({ limits: { ...limits, maximumPayloadBytes: 4_096 } });
    const registration = router.registerDestination(behind.toDevice, { destinationId: 7 });
    // registered in its place as the transfer comes, and never asked
    const later: RelayTarget = {
      limits: behind.toDevice.limits,
      request: () => {
        return Promise.reject(new Error('asked a call it did not open'));
      },
    };
    const credits: number[] = [];

    router.on('debug', ({ direction, header }) => {
      if (direction === 'tx' && header.kind === EnvelopeKind.CREDIT) {
        credits.push(header.callId);
      }

      if (direction === 'rx' && header.kind === EnvelopeKind.CHUNK && registration.unregister()) {
        router.registerDestination(later, { destinationId: 7 });
      }
    });
    legA.open();

    const ask = (length: number) => {
      return requester
        .request(text.encode('x'.repeat(length)), {
          options: { destinationId: 7, timeout: 5_000 },
          procedure: echo,
        })
        .then(
          ({ payload }) => {
            return text.decode(payload);
          },
          (reason: unknown) => {
            return reason;
          }
        );
    };

    // past the device's 4 KiB: refused at its opening, before any credit
    expect(await ask(5_000)).toMatchObject({ code: ProtocolCode.PAYLOAD_TOO_LARGE, relays: 0 });
    expect(credits).toEqual([]);
    expect(behind.pipe.sent.client).toEqual([]);
    // within it: credited, and relayed to the device it opened on
    expect(await ask(3_000)).toBe('X'.repeat(3_000));
    expect(credits.length).toBeGreaterThan(0);
    expect(admissions).toBe(2);
  });

  test('asks a connection of its own by a command, cancels it with leg A, answers lost when it goes, and unreachable after, until a connection opened since takes its place', async () => {
    const legA = createScriptedTransport();
    using relay = createRouterServer(legA.transport, { relay: admitting });
    const { close, deliver, open, sent } = legA;
    const errors = recordErrors(relay);
    // the connection the device opened next, under a handle its transport never gave
    const newcomer: Handle = 'type=WS;ip=127.0.0.1;port=50002;ordinal=2';

    open(first);
    open(second);

    const registration = relay.registerDestination(
      { connectionHandle: second },
      { destinationId: 9 }
    );

    deliver(first, requestOf(1, { destinationId: 9, payload: text.encode('hi') }));
    await sleep(0);
    deliver(second, resultOf(2, text.encode('HI')));
    await sleep(0);
    // leg A's cancel goes on to the connection
    deliver(first, requestOf(3, { destinationId: 9 }));
    await sleep(0);
    deliver(first, cancelOf(3));
    await sleep(0);
    deliver(first, requestOf(5, { destinationId: 9 }));
    await sleep(0);
    close(second);
    await sleep(0);
    // the connection opened next is not the destination
    open(newcomer);
    deliver(first, requestOf(7, { destinationId: 9 }));
    await sleep(0);

    expect(answersOf(sent)).toEqual([
      [second, EnvelopeKind.REQUEST, 2, 'hi'],
      [first, 'result', 1, 'HI'],
      [second, EnvelopeKind.REQUEST, 4, ''],
      [second, EnvelopeKind.CANCEL, 4, undefined],
      [second, EnvelopeKind.REQUEST, 6, ''],
      [first, 'failure', 5, ProtocolCode.DESTINATION_LOST],
      [first, 'failure', 7, ProtocolCode.DESTINATION_UNREACHABLE],
    ]);
    // the command names no destination: the connection is what is behind the relay
    expect(sent[0]?.envelope?.header).toEqual({
      callId: 2,
      kind: EnvelopeKind.REQUEST,
      procedureId: 1,
      serviceId: 2,
    });
    expect(relay.destinations()).toEqual([{ destinationId: 9, isClosed: true, label: undefined }]);
    expect(registration.isClosed).toBe(true);

    // registered on the connection it no longer holds, it is closed at once
    const again = relay.registerDestination(
      { connectionHandle: second },
      { replaces: registration }
    );

    deliver(first, requestOf(9, { destinationId: 9 }));
    await sleep(0);

    expect(again.isClosed).toBe(true);
    expect(answersOf(sent.slice(7))).toEqual([
      [first, 'failure', 9, ProtocolCode.DESTINATION_UNREACHABLE],
    ]);

    // in its place, the newcomer is asked; the relay disposed, neither leg hears more
    relay.registerDestination({ connectionHandle: newcomer }, { replaces: again });
    deliver(first, requestOf(11, { destinationId: 9, payload: text.encode('again') }));
    await sleep(0);
    relay[Symbol.dispose]();
    await sleep(0);

    expect(registration.unregister()).toBe(false);
    expect(answersOf(sent.slice(8))).toEqual([[newcomer, EnvelopeKind.REQUEST, 8, 'again']]);
    expect(reportedOf(errors)).toEqual([['the connection closed before the answer', first]]);
  });

  // relay.test.ts tests the relay alone; here, through the router, which hands it its own limits
  // and what its transport says each connection carries
  test("holds a connection of its own to the router's own limits, and passes nothing on to one that carries no request", async () => {
    const third: Handle = 'type=WS;ip=127.0.0.1;port=50003;ordinal=1';
    // past the default, so a limit not the router's own shows
    const past = LIMIT_DEFAULTS.maximumPayloadBytes + 1;
    const { deliver, open, sent, transport } = createScriptedTransport();
    using router = createRouterServer(
      {
        ...transport,
        isTwoWay: (connectionHandle) => {
          return connectionHandle !== third;
        },
      },
      { limits: { maximumPayloadBytes: 2 * past }, relay: admitting }
    );
    const { header } = requestOf(1, { destinationId: 9 });
    const openingHeader = { ...header, total: past };
    // full, as its sender places it: a chunk's envelope less its header
    const opening = {
      header: openingHeader,
      kind: EnvelopeKind.REQUEST,
      payload: new Uint8Array(LIMIT_DEFAULTS.chunkBytes - headerBytesOf(openingHeader)),
    } as OutgoingEnvelope;

    for (const connectionHandle of [first, second, third]) {
      open(connectionHandle);
    }

    router.registerDestination({ connectionHandle: second }, { destinationId: 9 });
    router.registerDestination({ connectionHandle: third }, { destinationId: 11 });

    // a transfer's opening past the default, credited; nothing goes on before it is whole
    deliver(first, opening);
    deliver(first, requestOf(3, { destinationId: 11 }));
    await sleep(0);

    const last = sent.at(-1)?.envelope;

    expect(last?.kind === EnvelopeKind.FAILURE ? last.failure : undefined).toEqual({
      code: ProtocolCode.DESTINATION_UNREACHABLE,
      detail: 'destination 11 is unreachable: its connection carries no request',
      relays: 0,
      scope: FailureScope.PROTOCOL,
    });
    expect(answersOf(sent)).toEqual([
      [first, EnvelopeKind.CREDIT, 1, undefined],
      [first, 'failure', 3, ProtocolCode.DESTINATION_UNREACHABLE],
    ]);
  });
});

test.describe('createRouterServer, its gauges', () => {
  test('counts what it and its parts hold, for the connections it follows, which it forgets as each closes', () => {
    const scripted = createScriptedTransport();
    using router = createRouterServer(scripted.transport, {
      relay: {
        beforeRoute: () => {
          return true;
        },
      },
    });
    const { close, deliver, open } = scripted;

    // a request its resolver never answers
    router.registerResolver(
      Object.assign(() => {
        return new Promise<void>(() => {});
      }, echo)
    );
    open(first);
    open(second);

    // followed, and kept by nothing else
    expect(router.gauges().connectionHandles).toEqual(new Set([first, second]));

    deliver(first, requestOf(1));
    router.registerDestination({ connectionHandle: second }, { destinationId: 5 });
    close(second);

    expect(router.gauges()).toMatchObject({
      anomalies: [],
      connectionHandles: new Set([first]),
      counts: {
        answeringCalls: 1,
        closedDestinations: 1,
        connections: 1,
        destinations: 1,
        largestTrackedCalls: 1,
        notifiedSubscriptions: 0,
        outlivingResolvers: 0,
        outlivingTransfers: 0,
        pendingCalls: 0,
        subscriptionsInFlight: 0,
        subscriptionsWaiting: 0,
      },
    });

    close(first);

    // the destination stays, on purpose, for no connection
    expect(router.gauges()).toMatchObject({
      connectionHandles: new Set(),
      counts: {
        answeringCalls: 0,
        closedDestinations: 1,
        connections: 0,
        destinations: 1,
        largestTrackedCalls: 0,
        outlivingResolvers: 0,
      },
    });
  });
});

test.describe('createRouterServer, its paced subscriptions', () => {
  /** A server whose `news` resolver answers at once, but for `hold`, which it holds until released. */
  const createPaced = (routerOptions?: Parameters<typeof createRouterServer>[1]) => {
    const scripted = createScriptedTransport({ clock: routerOptions?.clock });
    const router = createRouterServer(scripted.transport, routerOptions);
    const services = createServiceManager(router);
    const errors = recordErrors(router);
    const { promise: released, resolve: release } = Promise.withResolvers<void>();

    scripted.open(first);
    scripted.open(second);

    const resolver = services.getNotificationResolver(news, { serializer: answering })(async (
      request,
      response
    ) => {
      response.registerNotification();

      if (request.payload === 'hold') {
        await released;
      }

      return response('ok');
    });

    /** What the connections were sent since the last call, as `answersOf` reads it. */
    const sentSince = () => {
      return answersOf(scripted.sent.splice(0));
    };

    return { ...scripted, errors, release, resolver, router, sentSince, services };
  };

  /** The queued counts of `router`'s gauges. */
  const queuedOf = (router: ReturnType<typeof createRouterServer>) => {
    const { pausedSubscriptions, queuedNotifications } = router.gauges().counts;

    return { pausedSubscriptions, queuedNotifications };
  };

  test('sends one notification per credit, and queues the others, the latest of a key in its place', async () => {
    const { deliver, errors, resolver, router, sentSince } = createPaced();

    using _router = router;

    deliver(first, pacedOf(3));
    await sleep(0);

    expect(sentSince()).toEqual([[first, 'result', 3, 'ok']]);

    await resolver.notify('7 a', { key: 7 });
    // each resolves once queued, the transport having nothing of it
    await resolver.notify('7 b', { key: 7 });
    await resolver.notify('9 a', { key: 9 });
    await resolver.notify('event');
    await resolver.notify('7 c', { key: 7 });

    expect(sentSince()).toEqual([[first, EnvelopeKind.NOTIFICATION, 3, '7 a']]);
    expect(queuedOf(router)).toEqual({ pausedSubscriptions: 1, queuedNotifications: 3 });

    deliver(first, pacedCreditOf(3, 3));
    await sleep(0);

    expect(sentSince()).toEqual([
      [first, EnvelopeKind.NOTIFICATION, 3, '7 c'],
      [first, EnvelopeKind.NOTIFICATION, 3, '9 a'],
    ]);

    // a credit that came late, and a transfer's on the same call id, let nothing go
    deliver(first, pacedCreditOf(3, 2));
    deliver(first, {
      header: { callId: 3, creditEnd: 100, kind: EnvelopeKind.CREDIT },
      kind: EnvelopeKind.CREDIT,
    });
    await sleep(0);

    expect(sentSince()).toEqual([]);

    deliver(first, pacedCreditOf(3, 5));
    await sleep(0);
    await resolver.notify('after');
    await resolver.notify('past');

    expect(sentSince()).toEqual([
      [first, EnvelopeKind.NOTIFICATION, 3, 'event'],
      [first, EnvelopeKind.NOTIFICATION, 3, 'after'],
    ]);
    expect(queuedOf(router)).toEqual({ pausedSubscriptions: 1, queuedNotifications: 1 });
    expect(errors).toEqual([]);
  });

  test('paces no subscription that did not ask, beside one that did', async () => {
    const { activity, deliver, resolver, router, sentSince } = (() => {
      const paced = createPaced();

      return { ...paced, activity: recordActivity(paced.router) };
    })();

    using _router = router;

    deliver(first, pacedOf(3));
    deliver(second, subscribingOf(3));
    await sleep(0);
    sentSince();

    for (const word of ['a', 'b', 'c']) {
      await resolver.notify(word);
    }

    expect(sentSince()).toEqual([
      [first, EnvelopeKind.NOTIFICATION, 3, 'a'],
      [second, EnvelopeKind.NOTIFICATION, 3, 'a'],
      [second, EnvelopeKind.NOTIFICATION, 3, 'b'],
      [second, EnvelopeKind.NOTIFICATION, 3, 'c'],
    ]);

    activity.length = 0;
    deliver(first, pacedCreditOf(3, 2));
    await sleep(0);

    // a notification the credit let go is one sent, as any
    expect(sentSince()).toEqual([[first, EnvelopeKind.NOTIFICATION, 3, 'b']]);
    expect(activity).toEqual(['notification first']);
  });

  test('drops in silence a credit for no subscription paced, which may have crossed its end', async () => {
    const { deliver, errors, router, sentSince } = createPaced();

    using _router = router;

    deliver(second, subscribingOf(3));
    await sleep(0);
    sentSince();
    deliver(first, pacedCreditOf(9, 4));
    deliver(second, pacedCreditOf(3, 4));
    await sleep(0);

    expect(sentSince()).toEqual([]);
    expect(errors).toEqual([]);
  });

  test('ends an established subscription whose queue goes past its bounds, and sends it nothing after', async () => {
    const { deliver, errors, resolver, router, sent, sentSince } = createPaced({
      pacing: { maximumQueuedNotifications: 2 },
    });

    using _router = router;

    deliver(first, pacedOf(3));
    deliver(second, pacedOf(5));
    await sleep(0);
    sentSince();

    for (const word of ['a', 'b', 'c', 'd']) {
      await resolver.notify(word, {
        filter: ({ connectionHandle }) => {
          return connectionHandle === first;
        },
      });
    }

    expect(sent.at(-1)?.envelope).toMatchObject({
      failure: { detail: 'the notifications queued for call 3 went past their bounds' },
    });
    expect(sentSince()).toEqual([
      [first, EnvelopeKind.NOTIFICATION, 3, 'a'],
      [first, 'failure', 3, ProtocolCode.CAPACITY_EXCEEDED],
    ]);
    expect(router.notifications.subscriptions()).toEqual([
      { callId: 5, connectionHandle: second, procedureId: 5, serviceId: 2 },
    ]);
    expect(queuedOf(router)).toEqual({ pausedSubscriptions: 0, queuedNotifications: 0 });

    await resolver.notify('e');
    deliver(first, pacedCreditOf(3, 10));
    await sleep(0);

    expect(sentSince()).toEqual([[second, EnvelopeKind.NOTIFICATION, 5, 'e']]);
    expect(errors).toEqual([]);
  });

  test("ends with a connection's session what was subscribed before it authenticated, paced or in flight (spec 13.13.5)", async () => {
    for (const by of ['sid', 'sub', 'issuer'] as const) {
      const clock = createTestClock(NOW);
      const paced = createPaced({
        clock,
        credentials: {
          audiences: [AUDIENCE],
          verifyAccessToken: () => {
            return Promise.resolve({
              aud: AUDIENCE,
              exp: NOW / 1_000 + 600,
              iss: ISSUER,
              sid: 'one',
              sub: 'ada',
            });
          },
        },
      });
      const { deliver, release, resolver, router, sent, sentSince } = paced;
      using _router = router;
      deliver(first, pacedOf(1));
      deliver(second, subscribingOf(3, { payload: text.encode('hold') }));
      deliver(second, subscribingOf(5));
      await expect
        .poll(() => {
          return answersOf(sent);
        })
        .toEqual([
          [first, 'result', 1, 'ok'],
          [second, 'result', 5, 'ok'],
        ]);
      sentSince();

      for (const word of ['a', 'b', 'c']) {
        await resolver.notify(word, {
          filter: ({ connectionHandle }) => {
            return connectionHandle === first;
          },
        });
      }
      expect(sentSince()).toEqual([[first, EnvelopeKind.NOTIFICATION, 1, 'a']]);
      expect(router.gauges().counts).toMatchObject({
        queuedNotifications: 2,
        subscriptionsInFlight: 1,
        subscriptionsWaiting: 1,
      });

      const authenticate = { ...echo, procedureId: 1, procedureName: 'authenticate', serviceId: 0 };
      for (const connection of [first, second]) {
        deliver(
          connection,
          requestOf(7, { payload: authenticationOf('ada'), procedure: authenticate })
        );
      }
      await expect
        .poll(() => {
          return answersOf(sent).map((answer) => {
            return answer.slice(0, 3);
          });
        })
        .toEqual([
          [first, 'result', 7],
          [second, 'result', 7],
        ]);
      sentSince();
      expect(router.gauges().counts).toMatchObject({
        authenticatedSessions: 2,
        queuedNotifications: 2,
        subscriptionsInFlight: 1,
        subscriptionsWaiting: 1,
      });

      await resolver.notify('during', {
        filter: ({ connectionHandle, session }) => {
          return (
            connectionHandle === second &&
            (session?.data as { sub?: string } | undefined)?.sub === 'ada'
          );
        },
      });
      expect(sentSince()).toEqual([[second, EnvelopeKind.NOTIFICATION, 3, 'during']]);
      deliver(second, cancelOf(3));
      release();
      await expect
        .poll(() => {
          return router.gauges().counts['subscriptionsWaiting'];
        })
        .toBe(0);
      await resolver.notify('after', {
        filter: ({ session }) => {
          return (session?.data as { sub?: string } | undefined)?.sub === 'ada';
        },
      });
      expect(sentSince()).toEqual([[second, EnvelopeKind.NOTIFICATION, 5, 'after']]);
      deliver(first, pacedCreditOf(1, 4));
      await expect
        .poll(() => {
          return answersOf(sent);
        })
        .toEqual([
          [first, EnvelopeKind.NOTIFICATION, 1, 'b'],
          [first, EnvelopeKind.NOTIFICATION, 1, 'c'],
          [first, EnvelopeKind.NOTIFICATION, 1, 'after'],
        ]);
      sentSince();
      await clock.tickAsync(4_000);
      expect(sentSince()).toEqual([]);

      if (by === 'issuer') {
        await router.endSessionsOf(ISSUER);
      } else {
        await router.endSession(
          by === 'sid' ? { issuer: ISSUER, sid: 'one' } : { issuer: ISSUER, sub: 'ada' }
        );
      }
      const ended = sentSince();
      expect(ended).toHaveLength(2);
      expect(ended).toEqual(
        expect.arrayContaining([
          [first, 'failure', 1, ProtocolCode.SESSION_REQUIRED],
          [second, 'failure', 5, ProtocolCode.SESSION_REQUIRED],
        ])
      );
      await resolver.notify('past end');
      await clock.tickAsync(4_000);
      expect(sentSince()).toEqual([]);
    }
  });

  test('answers with the failure a call in flight whose queue goes past its bounds, and hands its place over', async () => {
    const { deliver, errors, release, resolver, router, sentSince } = createPaced({
      pacing: { maximumQueuedNotifications: 1 },
    });

    using _router = router;

    // the holder, in flight; then one answered meanwhile, which waits for its place
    deliver(first, pacedOf(3, text.encode('hold')));
    deliver(first, pacedOf(5));
    await sleep(0);

    expect(sentSince()).toEqual([[first, 'result', 5, 'ok']]);

    for (const word of ['a', 'b', 'c']) {
      await resolver.notify(word);
    }

    expect(sentSince()).toEqual([
      [first, EnvelopeKind.NOTIFICATION, 3, 'a'],
      [first, 'failure', 3, ProtocolCode.CAPACITY_EXCEEDED],
    ]);

    // the one that waited took the place, paced as it asked
    await resolver.notify('d');
    await resolver.notify('e');
    release();
    await sleep(0);

    // the holder's own answer goes nowhere: its call was answered
    expect(sentSince()).toEqual([[first, EnvelopeKind.NOTIFICATION, 5, 'd']]);
    expect(router.notifications.subscriptions()).toEqual([
      { callId: 5, connectionHandle: first, procedureId: 5, serviceId: 2 },
    ]);

    // the place is its own: its credit lets go what it queued
    deliver(first, pacedCreditOf(5, 2));
    await sleep(0);

    expect(sentSince()).toEqual([[first, EnvelopeKind.NOTIFICATION, 5, 'e']]);
    expect(errors).toEqual([]);
  });

  // debugging 4.2
  test("tells the failure its router answered in the resolver's place", async () => {
    const { deliver, errors, release, resolver, router, sentSince, services } = createPaced({
      pacing: { maximumQueuedNotifications: 1 },
    });
    // the steps of the call in flight: their direction, what came in and went out, and why
    const told: unknown[][] = [];

    using _router = router;

    services.on('debug', (error, { callId, direction, rx, tx }) => {
      if (callId === 3) {
        told.push([
          direction,
          rx,
          tx,
          error instanceof FailureError ? [error.code, error.detail, error.side] : error,
        ]);
      }
    });
    deliver(first, pacedOf(3, text.encode('hold')));
    await sleep(0);

    for (const word of ['a', 'b', 'c']) {
      await resolver.notify(word);
    }

    release();
    await sleep(0);

    // its resolver's answer goes nowhere, told once with the failure that went in its place
    expect(sentSince()).toEqual([
      [first, EnvelopeKind.NOTIFICATION, 3, 'a'],
      [first, 'failure', 3, ProtocolCode.CAPACITY_EXCEEDED],
    ]);
    expect(told).toEqual([
      ['rx', 'hold', undefined, null],
      [
        'tx',
        'hold',
        'ok',
        [
          ProtocolCode.CAPACITY_EXCEEDED,
          'the notifications queued for call 3 went past their bounds',
          'server',
        ],
      ],
    ]);
    expect(errors).toEqual([]);
  });

  // debugging 4.2, spec 11.10: the resolver's own flow, no telling around it
  test('tells once, with the failure its router answered in its place, an answer given behind notifications that went past their bounds', async () => {
    const { deliver, open, sent, transport } = createScriptedTransport();
    using router = createRouterServer(transport, { pacing: { maximumQueuedNotifications: 1 } });
    const services = createServiceManager(router);
    const errors = recordErrors(router);
    const told: unknown[][] = [];

    open(first);

    // three notifications past a queue of one, not waited on, then its answer
    const resolver = services.getNotificationResolver(news, { serializer: answering })((
      _request,
      response
    ) => {
      response.registerNotification();

      for (const word of ['a', 'b', 'c']) {
        void resolver.notify(word);
      }

      return response('ok');
    });

    services.on('debug', (error, { callId, direction, rx, tx }) => {
      if (callId === 3) {
        told.push([direction, rx, tx, error instanceof FailureError ? error.code : error]);
      }
    });
    deliver(first, pacedOf(3, text.encode('hold')));
    await expect
      .poll(() => {
        return told.length;
      })
      .toBe(2);
    await sleep(0);

    expect(answersOf(sent)).toEqual([
      [first, EnvelopeKind.NOTIFICATION, 3, 'a'],
      [first, 'failure', 3, ProtocolCode.CAPACITY_EXCEEDED],
    ]);
    expect(told).toEqual([
      ['rx', 'hold', undefined, null],
      ['tx', 'hold', 'ok', ProtocolCode.CAPACITY_EXCEEDED],
    ]);
    expect(errors).toEqual([]);
  });

  test('reports the failure it could not send a call in flight whose queue went past its bounds', async () => {
    const { control, deliver, errors, release, resolver, router, sentSince } = createPaced({
      pacing: { maximumQueuedNotifications: 1 },
    });

    using _router = router;

    const gone = new Error('gone');

    deliver(first, pacedOf(3, text.encode('hold')));
    await sleep(0);
    await resolver.notify('a');
    await resolver.notify('b');
    control.sendErrors.set(first, gone);
    await resolver.notify('c');
    release();
    await sleep(0);
    control.sendErrors.clear();

    expect(sentSince().at(-1)).toEqual([first, 'failure', 3, ProtocolCode.CAPACITY_EXCEEDED]);
    expect(errors).toContainEqual([gone, first]);

    // no subscription remains on the call: a credit lets nothing go, and nothing hears a notification
    deliver(first, pacedCreditOf(3, 10));
    await sleep(0);

    expect(sentSince()).toEqual([]);
    expect(router.notifications.subscriptions()).toEqual([]);
  });

  test('paces a call handed its place as its own request asked, whatever its holder asked', async () => {
    const { deliver, open, sent, transport } = createScriptedTransport();
    using router = createRouterServer(transport);
    const services = createServiceManager(router);
    const { promise: released, resolve: release } = Promise.withResolvers<void>();

    open(first);
    open(second);

    const resolver = services.getNotificationResolver(news, { serializer: answering })(async (
      request,
      response
    ) => {
      response.registerNotification();

      if (request.payload === 'hold') {
        await released;

        return response(null, { code: 1 });
      }

      return response('ok');
    });

    // on the first, a paced holder and a waiter that is not; on the second, the other way round
    deliver(first, pacedOf(1, text.encode('hold')));
    deliver(first, subscribingOf(3, { payload: text.encode('subscribe') }));
    deliver(second, subscribingOf(1, { payload: text.encode('hold') }));
    deliver(second, pacedOf(3, text.encode('subscribe')));
    await sleep(0);

    // the first's holder fails, the second's is cancelled: each hands its place over
    deliver(second, cancelOf(1));
    await sleep(0);
    release();
    await sleep(0);
    sent.length = 0;

    for (const word of ['a', 'b']) {
      await resolver.notify(word);
    }

    // the second's handed over first, so notified first
    expect(answersOf(sent)).toEqual([
      [second, EnvelopeKind.NOTIFICATION, 3, 'a'],
      [first, EnvelopeKind.NOTIFICATION, 3, 'a'],
      [first, EnvelopeKind.NOTIFICATION, 3, 'b'],
    ]);
  });

  // spec 11.7.3
  test('lets a queue go with its subscription: unsubscribed, cancelled, its session ended, its connection closed', async () => {
    const { close, deliver, resolver, router } = createPaced();
    const third = 'type=WS;ip=127.0.0.1;port=50003;ordinal=1';

    using _router = router;

    deliver(first, pacedOf(3));
    deliver(first, pacedOf(5, text.encode('other')));
    deliver(second, pacedOf(3));
    deliver(third, pacedOf(3));
    await sleep(0);

    // the first connection holds its place under 3, so 5, answered after it, subscribes nothing
    for (const word of ['a', 'b', 'c']) {
      await resolver.notify(word);
    }

    expect(queuedOf(router)).toEqual({ pausedSubscriptions: 3, queuedNotifications: 6 });

    router.unsubscribe({ callId: 3, connectionHandle: first });

    expect(queuedOf(router)).toEqual({ pausedSubscriptions: 2, queuedNotifications: 4 });

    deliver(second, cancelOf(3));

    expect(queuedOf(router)).toEqual({ pausedSubscriptions: 1, queuedNotifications: 2 });

    await router.dropSubscriptions(third, SERVER_FAILURES.sessionRequired);

    expect(queuedOf(router)).toEqual({ pausedSubscriptions: 0, queuedNotifications: 0 });

    deliver(third, pacedOf(7));
    await sleep(0);
    await resolver.notify('d');
    await resolver.notify('e');

    expect(queuedOf(router)).toEqual({ pausedSubscriptions: 1, queuedNotifications: 1 });

    close(third);

    expect(queuedOf(router)).toEqual({ pausedSubscriptions: 0, queuedNotifications: 0 });
  });

  test('tells in its gauges what its fullest queue holds, at the bounds its options give', async () => {
    const { deliver, resolver, router } = createPaced({
      pacing: { maximumQueuedNotificationBytes: 10, maximumQueuedNotifications: 4 },
    });

    using _router = router;
    using defaults = createRouterServer(createScriptedTransport().transport);

    deliver(first, pacedOf(3));
    await sleep(0);

    for (const word of ['a', 'bb', 'ccc']) {
      await resolver.notify(word);
    }

    expect(router.gauges()).toMatchObject({
      ceilings: { largestQueuedNotificationBytes: 10, largestQueuedNotifications: 4 },
      counts: {
        largestQueuedNotificationBytes: 5,
        largestQueuedNotifications: 2,
        queuedNotificationBytes: 5,
      },
    });
    expect(defaults.gauges().ceilings).toMatchObject({
      largestQueuedNotificationBytes: 1_048_576,
      largestQueuedNotifications: 64,
    });
  });
});

test.describe('createRouterServer, its metrics', () => {
  // debugging 2.1
  test('sends the same bytes for an answer and a notification whether they are traced, filtered and counted or nobody listens', async () => {
    // the bytes a router hands its transport for an answer, a subscription's and a notification
    // to it, traced, filtered and counted or not
    const play = async (isWatched: boolean) => {
      const { deliver, open, raw, transport } = createScriptedTransport();
      const metricsRegistry = createMetricsRegistry();
      using router = createRouterServer(transport, isWatched ? { metricsRegistry } : undefined);
      const services = createServiceManager(router);
      const heard: string[] = [];
      const steps: string[] = [];

      if (isWatched) {
        // * an empty filter keeps every envelope, and every call
        router.on(
          'debug',
          filterEnvelopeDebug(({ direction }) => {
            heard.push(direction);
          }, '')
        );
        services.on(
          'debug',
          filterDebug((_error, { direction, procedureName }) => {
            steps.push(`${direction} ${procedureName}`);
          }, '')
        );
      }

      services.getRequestResolver(echo, { serializer: answering })((request, response) => {
        return response(request.payload);
      });

      const notifying = services.getNotificationResolver(news, { serializer: answering })((
        _request,
        response
      ) => {
        return response('ok');
      });

      open(first);
      deliver(first, requestOf(1, { payload: text.encode('hi') }));
      await sleep(0);
      deliver(first, subscribingOf(3));
      await sleep(0);
      await notifying.notify('news');

      return { counted: countedOf(metricsRegistry), heard, raw, steps };
    };

    const plain = await play(false);
    const watched = await play(true);

    expect(watched.heard).toEqual(['rx', 'tx', 'rx', 'tx', 'tx']);
    expect(watched.steps).toEqual(['rx echo', 'tx echo', 'rx news', 'tx news', 'tx news']);
    expect(watched.counted).toContain('bead_notifications_sent_total{rpc_method="2/news"} 1');
    expect(plain.raw).toHaveLength(3);
    expect(watched.raw).toEqual(plain.raw);
  });

  // debugging 2.2 and 2.3
  test('a debug listener that throws on an envelope is reported with its connection, and the envelope and its call go on, every listener told', async () => {
    const { deliver, open, sent, transport } = createScriptedTransport();
    using router = createRouterServer(transport);
    const errors = recordErrors(router);
    const failure = new Error('listener bug');
    const heard: string[] = [];

    router.on('debug', () => {
      throw failure;
    });
    router.on('debug', ({ direction }) => {
      heard.push(direction);
    });
    createServiceManager(router).getRequestResolver(echo, { serializer: answering })(
      (request, response) => {
        return response(request.payload);
      }
    );
    open(first);
    deliver(first, requestOf(1, { payload: text.encode('hi') }));
    await sleep(0);

    expect(answersOf(sent)).toEqual([[first, 'result', 1, 'hi']]);
    expect(heard).toEqual(['rx', 'tx']);
    expect(errors).toEqual([
      [failure, first],
      [failure, first],
    ]);
  });

  // spec 15.1; debugging 2.2
  test('drops what an error listener throws, the next error listener told, and the call goes on', async () => {
    using uncaught = trapUncaught();
    const { deliver, open, sent, transport } = createScriptedTransport();
    using router = createRouterServer(transport);
    const failure = new Error('listener bug');
    const heard: [Error, string | undefined][] = [];

    router.once('debug', () => {
      throw failure;
    });
    router.on('error', () => {
      throw new Error('an error listener that throws');
    });
    router.on('error', (error, connectionHandle) => {
      heard.push([error, connectionHandle]);
    });
    createServiceManager(router).getRequestResolver(echo, { serializer: answering })(
      (request, response) => {
        return response(request.payload);
      }
    );
    open(first);
    deliver(first, requestOf(1, { payload: text.encode('hi') }));
    await sleep(0);

    // * the debug listener's throw told the next error listener, with its connection, and the
    // throw of the first dropped: the call answered with its result
    expect(answersOf(sent)).toEqual([[first, 'result', 1, 'hi']]);
    expect(heard).toEqual([[failure, first]]);
    expect(uncaught.thrown).toEqual([]);
  });

  // debugging 9.7: whatever it presents, which its transport carries nowhere
  test('counts a command to a connection not open as started and closed in the turn it started', async () => {
    for (const credential of [
      undefined,
      { scheme: CredentialScheme.OPAQUE },
      { scheme: CredentialScheme.JWT, token: 'a.b.c' },
      { carried: 'ada:61000', scheme: CredentialScheme.ELSEWHERE },
    ] as const) {
      const metricsRegistry = createMetricsRegistry();
      const clock = createTestClock();
      const { transport } = createScriptedTransport({ clock });
      const uncarrying = () => {
        return false;
      };
      using router = createRouterServer(
        { ...transport, carriesCredential: uncarrying, isSecure: uncarrying },
        { clock, metricsRegistry }
      );
      const series = router.declareRequester(echo);
      const asking = router.request(new Uint8Array(0), {
        options: { ...options, connectionHandle: first, credential },
        procedure: echo,
        series,
      });
      const made = lineOf('client', '2/echo');

      expect(countedOf(metricsRegistry)).toEqual([
        made('handled_total{error_type="closed",rpc_status_code="closed"} 1'),
        made('started_total{} 1'),
        made('duration_seconds_count{error_type="closed",rpc_status_code="closed"} 1'),
      ]);
      expect(metricsRegistry.exposition().text).toContain(
        'rpc_client_call_duration_seconds_sum{rpc_system_name="bead",rpc_method="2/echo",error_type="closed",rpc_status_code="closed"} 0\n'
      );
      await expect(asking).rejects.toBeInstanceOf(DisconnectError);
    }
  });

  // spec 9.1; debugging 9.6: what comes first ends the command, though the dispose lets go of it in a
  // later turn
  test('counts a command whose signal ends after the dispose as closed, failed as disposed, and one whose signal ended before it as cancelled', async () => {
    const made = lineOf('client', '2/echo');

    // * within a telling, the dispose's own turn is behind both
    for (const [isSignalFirst, isTold] of [
      [true, false],
      [true, true],
      [false, false],
      [false, true],
    ] as const) {
      const metricsRegistry = createMetricsRegistry();
      const clock = createTestClock();
      const { emitter, open, sent, transport } = createScriptedTransport({ clock });
      const router = createRouterServer(transport, { clock, metricsRegistry });
      const controller = new AbortController();

      open(first);

      const waiting = router.request(new Uint8Array(0), {
        options: { ...options, connectionHandle: first, signal: controller.signal },
        procedure: echo,
        series: router.declareRequester(echo),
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
        emitter.emit('message', { data: Uint8Array.of(0x0a, 0x02) }, first);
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
        sent.map(({ envelope }) => {
          return envelope?.header.kind;
        })
      ).toEqual(
        isSignalFirst ? [EnvelopeKind.REQUEST, EnvelopeKind.CANCEL] : [EnvelopeKind.REQUEST]
      );
    }
  });

  // spec 9.1; debugging 9.7: what comes first ends the command, though the close lets go of it in a
  // later turn
  test('a command whose signal ends after its connection closed fails as closed, and one whose signal ended before as cancelled', async () => {
    const made = lineOf('client', '2/echo');

    for (const [steps, isClosed] of [
      ['close abort', true],
      ['close abort dispose', true],
      ['abort close', false],
      ['abort close dispose', false],
    ] as const) {
      // * within a telling, the close's own turn is behind each
      for (const isTold of [false, true]) {
        const at = `${steps}, ${isTold ? 'told' : 'outside'}`;
        const metricsRegistry = createMetricsRegistry();
        const clock = createTestClock();
        const { close, emitter, open, transport } = createScriptedTransport({ clock });
        using router = createRouterServer(transport, { clock, metricsRegistry });
        const controller = new AbortController();

        open(first);

        const waiting = router.request(new Uint8Array(0), {
          options: { ...options, connectionHandle: first, signal: controller.signal },
          procedure: echo,
          series: router.declareRequester(echo),
        });
        waiting.catch(noop);

        const end = (): void => {
          for (const step of steps.split(' ')) {
            if (step === 'abort') {
              controller.abort();
            } else if (step === 'close') {
              close(first);
            } else {
              router[Symbol.dispose]();
            }
          }
        };

        if (isTold) {
          router.on('error', end);
          emitter.emit('message', { data: Uint8Array.of(0x0a, 0x02) }, first);
        } else {
          end();
        }

        if (isClosed) {
          await expect(waiting, at).rejects.toBeInstanceOf(DisconnectError);
        } else {
          await expect(waiting, at).rejects.toBeInstanceOf(CancelError);
        }

        const status = isClosed ? 'closed' : 'cancelled';

        expect(countedOf(metricsRegistry), at).toContain(
          made(`handled_total{error_type="${status}",rpc_status_code="${status}"} 1`)
        );
      }
    }
  });

  // spec 9.1; debugging 9.1 and 9.3: made within a telling, so each step comes before the call's turn
  test("a call whose signal ends after its router's dispose and before its turn fails as disposed, and one whose signal ended before that dispose as cancelled", async () => {
    const made = lineOf('client', '2/echo');

    for (const [steps, isDisposed] of [
      ['dispose abort', true],
      ['dispose abort dispose', true],
      ['abort dispose', false],
      ['abort dispose dispose', false],
    ] as const) {
      const metricsRegistry = createMetricsRegistry();
      const clock = createTestClock();
      const { emitter, open, sent, transport } = createScriptedTransport({ clock });
      const router = createRouterServer(transport, { clock, metricsRegistry });
      const controller = new AbortController();
      let waiting: Promise<unknown> | undefined;

      router.on('error', () => {
        waiting = router.request(new Uint8Array(0), {
          options: { ...options, connectionHandle: first, signal: controller.signal },
          procedure: echo,
          series: router.declareRequester(echo),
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
      open(first);
      emitter.emit('message', { data: Uint8Array.of(0x0a, 0x02) }, first);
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
  test('a command whose signal ends before its turn goes nowhere and counts nothing', async () => {
    const metricsRegistry = createMetricsRegistry();
    const clock = createTestClock();
    const { emitter, open, sent, transport } = createScriptedTransport({ clock });
    using router = createRouterServer(transport, { clock, metricsRegistry });
    const controller = new AbortController();
    let waiting: Promise<unknown> | undefined;

    router.on('error', () => {
      waiting = router.request(new Uint8Array(0), {
        options: { ...options, connectionHandle: first, signal: controller.signal },
        procedure: echo,
        series: router.declareRequester(echo),
      });
      // heard as it ends, behind the turn it waits for
      waiting.catch(noop);
      controller.abort();
    });
    open(first);
    emitter.emit('message', { data: Uint8Array.of(0x0a, 0x02) }, first);
    await nextTask();

    await expect(waiting).rejects.toBeInstanceOf(CancelError);
    // * past every bound a side gives a send (spec 15.12)
    await clock.tickAsync(5_000);
    expect(sent).toEqual([]);
    expect(countedOf(metricsRegistry)).toEqual([]);
  });

  // spec 9.1: its signal ended first, though the dispose is heard first
  test("a command under way whose signal's own listener disposes of its router ends as cancelled", async () => {
    const metricsRegistry = createMetricsRegistry();
    const clock = createTestClock();
    const { open, sent, transport } = createScriptedTransport({ clock });
    const router = createRouterServer(transport, { clock, metricsRegistry });
    const controller = new AbortController();

    controller.signal.addEventListener('abort', () => {
      router[Symbol.dispose]();
    });
    open(first);

    const waiting = router.request(new Uint8Array(0), {
      options: { ...options, connectionHandle: first, signal: controller.signal },
      procedure: echo,
      series: router.declareRequester(echo),
    });

    expect(sent).toHaveLength(1);
    controller.abort();

    await expect(waiting).rejects.toBeInstanceOf(CancelError);
    expect(countedOf(metricsRegistry)).toContain(
      lineOf(
        'client',
        '2/echo'
      )('handled_total{error_type="cancelled",rpc_status_code="cancelled"} 1')
    );
    expect(
      sent.map(({ envelope }) => {
        return envelope?.header.kind;
      })
    ).toEqual([EnvelopeKind.REQUEST, EnvelopeKind.CANCEL]);
  });

  // spec 9.1; debugging 9.3
  test("a call whose signal had ended as it was made is refused behind a programmer's error, and counts nothing", async () => {
    const metricsRegistry = createMetricsRegistry();
    const clock = createTestClock();
    const { open, sent, transport } = createScriptedTransport({ clock });
    using router = createRouterServer(transport, { clock, metricsRegistry });
    const series = router.declareRequester(echo);
    const ended = { ...options, connectionHandle: first, signal: AbortSignal.abort() };

    open(first);
    // a credential no header of its request holds, whatever its payload
    await expect(
      router.request(new Uint8Array(0), {
        options: {
          ...ended,
          credential: { scheme: CredentialScheme.JWT, token: 'a'.repeat(1_005) },
        },
        procedure: echo,
        series,
      })
    ).rejects.toBeInstanceOf(ProgrammerError);
    await expect(
      router.request(new Uint8Array(0), { options: ended, procedure: echo, series })
    ).rejects.toBeInstanceOf(CancelError);
    await clock.tickAsync(5_000);
    expect(sent).toEqual([]);
    expect(countedOf(metricsRegistry)).toEqual([]);
  });

  // spec 9.1
  test('keeps no listener on the signal of a call made within a telling', async () => {
    const { emitter, open, transport } = createScriptedTransport();
    const router = createRouterServer(transport);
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
          options: { ...options, connectionHandle: first, signal: signal },
          procedure: echo,
        })
      );
      router[Symbol.dispose]();
    });
    open(first);
    emitter.emit('message', { data: Uint8Array.of(0x0a, 0x02) }, first);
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

  // debugging 9.2
  test('counts a notification it cannot hand to its transport as failed, and one its transport refuses once it has it as sent', async () => {
    const metricsRegistry = createMetricsRegistry();
    const clock = createTestClock();
    const { control, deliver, open, transport } = createScriptedTransport({ clock });
    using router = createRouterServer(transport, {
      clock,
      // a notification of 100 bytes goes in no envelope of 64
      limits: { chunkBytes: 64, maximumEnvelopeBytes: 64, windowBytes: 128 },
      metricsRegistry,
    });
    const errors = recordErrors(router);
    const notifying = createServiceManager(router).getNotificationResolver(news, {
      serializer: answering,
    })((_request, response) => {
      return response('ok');
    });

    open(first);
    deliver(first, subscribingOf(1));
    await sleep(0);
    await notifying.notify('x'.repeat(100));
    control.sendErrors.set(first, new Error('this transport refuses, once it has it'));
    await notifying.notify('x');

    expect(reportedOf(errors)).toEqual([
      [ProtocolCode.PAYLOAD_TOO_LARGE, first],
      ['this transport refuses, once it has it', first],
    ]);
    expect(
      countedOf(metricsRegistry).filter((line) => {
        return line.startsWith('bead_notifications');
      })
    ).toEqual([
      'bead_notifications_sent_total{rpc_method="2/news"} 1',
      'bead_notifications_sent_total{rpc_method="2/news",error_type="error"} 1',
    ]);
  });

  // spec 17.2.6
  test('counts a notification whose value does not write as failed for each subscription it was for, sends it to none, reports why once, and fails no caller', async () => {
    const metricsRegistry = createMetricsRegistry();
    const clock = createTestClock();
    const { deliver, open, sent, transport } = createScriptedTransport({ clock });
    using router = createRouterServer(transport, { clock, metricsRegistry });
    const errors = recordErrors(router);
    const refusal = new TypeError('this value does not write');
    const services = createServiceManager(router);
    const told: [boolean, string][] = [];
    const notifying = services.getNotificationResolver(news, {
      serializer: {
        ...answering,
        encodeNotification: () => {
          throw refusal;
        },
      },
    })((_request, response) => {
      return response('ok');
    });

    open(first);
    open(second);
    deliver(first, subscribingOf(1));
    deliver(second, subscribingOf(1));
    await sleep(0);
    services.on('debug', (error, { direction }) => {
      told.push([error === refusal, direction]);
    });

    const answered = sent.length;

    await expect(notifying.notify('x')).resolves.toBeUndefined();
    expect(sent).toHaveLength(answered);
    expect(errors).toEqual([[refusal, undefined]]);
    // told as a notification sent, then as its failure to go at that start (spec/debugging.md 4.2)
    expect(told).toEqual([
      [false, 'tx'],
      [true, 'tx'],
    ]);
    expect(
      countedOf(metricsRegistry).filter((line) => {
        return line.startsWith('bead_notifications');
      })
    ).toEqual(['bead_notifications_sent_total{rpc_method="2/news",error_type="error"} 2']);
  });

  // debugging 9.4.6
  test('counts a call whose admission fails PROCEDURE_FAILED, and one whose subscription its connection cannot carry back SUBSCRIPTION_UNSUPPORTED', async () => {
    const metricsRegistry = createMetricsRegistry();
    const clock = createTestClock();
    const { deliver, open, sent, transport } = createScriptedTransport({ clock });
    using router = createRouterServer(
      {
        ...transport,
        isTwoWay: () => {
          return false;
        },
      },
      { clock, metricsRegistry }
    );
    const errors = recordErrors(router);
    const services = createServiceManager(router);

    services.getRequestResolver(echo, {
      beforeRequest: () => {
        throw new Error('this admission fails');
      },
      serializer: answering,
    })((request, response) => {
      return response(request.payload);
    });
    services.getNotificationResolver(news, { serializer: answering })((_request, response) => {
      return response('ok');
    });
    open(first);
    deliver(first, requestOf(1));
    deliver(first, subscribingOf(3));
    await sleep(0);

    expect(answersOf(sent)).toEqual([
      [first, 'failure', 1, ProtocolCode.PROCEDURE_FAILED],
      [first, 'failure', 3, ProtocolCode.SUBSCRIPTION_UNSUPPORTED],
    ]);
    expect(reportedOf(errors)).toEqual([['this admission fails', first]]);
    expect(
      countedOf(metricsRegistry).filter((line) => {
        return line.startsWith('bead_server_call_handled_total');
      })
    ).toEqual([
      'bead_server_call_handled_total{rpc_method="2/echo",error_type="PROCEDURE_FAILED",rpc_status_code="PROCEDURE_FAILED"} 1',
      'bead_server_call_handled_total{rpc_method="2/news",rpc_status_code="SUBSCRIPTION_UNSUPPORTED"} 1',
    ]);
    // a subscription refused in its own answer is its call's failure: none dropped
    expect(
      countedOf(metricsRegistry).filter((line) => {
        return line.startsWith('bead_server_subscriptions_dropped_total');
      })
    ).toEqual([]);
  });

  // echo served on the first connection with `dependencies`, a request delivered to it: what it
  // sent, what it reported and what the registry counted of its server calls
  const countedThrough = async (
    dependencies: IRequestResolverDependencies<string, string, Handle>
  ) => {
    const metricsRegistry = createMetricsRegistry();
    const clock = createTestClock();
    const { deliver, open, sent, transport } = createScriptedTransport({ clock });
    using router = createRouterServer(transport, { clock, metricsRegistry });
    const errors = recordErrors(router);
    const reached: string[] = [];
    const services = createServiceManager(router);

    services.getRequestResolver(
      echo,
      dependencies
    )((request, response) => {
      reached.push(request.payload);

      return response(request.payload);
    });
    open(first);
    deliver(first, requestOf(1, { payload: text.encode('x') }));
    await sleep(0);

    // never reaching the callback
    expect(reached).toEqual([]);

    return {
      answers: answersOf(sent),
      counted: countedOf(metricsRegistry).filter((line) => {
        return line.startsWith('bead_server_call_') || line.startsWith('rpc_server_call_');
      }),
      errors,
    };
  };

  // a request's call counted once, a failure under PROCEDURE_FAILED: never as its codec's refusal,
  // PAYLOAD_UNDECODABLE, nor as an error
  const echoed = lineOf('server', '2/echo');
  const countedProcedureFailed = [
    echoed('handled_total{error_type="PROCEDURE_FAILED",rpc_status_code="PROCEDURE_FAILED"} 1'),
    echoed('started_total{} 1'),
    echoed(
      'duration_seconds_count{error_type="PROCEDURE_FAILED",rpc_status_code="PROCEDURE_FAILED"} 1'
    ),
  ];

  // debugging 9.4.14, spec 9.0, 17.2
  test('counts a request whose codec throws other than its refusal as failure PROCEDURE_FAILED', async () => {
    // * a TypeError, not the SyntaxError a codec refuses with: its side's own error
    const broken = new TypeError('this codec breaks as it reads, on purpose');
    const { answers, counted, errors } = await countedThrough({
      serializer: {
        ...answering,
        decode: () => {
          throw broken;
        },
      },
    });

    expect(answers).toEqual([[first, 'failure', 1, ProtocolCode.PROCEDURE_FAILED]]);
    expect(errors).toEqual([[broken, first]]);
    expect(counted).toEqual(countedProcedureFailed);
  });

  // debugging 9.4.14, spec 18.2
  test('counts a request whose rule fails to judge as failure PROCEDURE_FAILED', async () => {
    const broken = new RangeError('this rule fails to judge, on purpose');
    const { answers, counted, errors } = await countedThrough({
      serializer: answering,
      validate: () => {
        throw broken;
      },
    });

    expect(answers).toEqual([[first, 'failure', 1, ProtocolCode.PROCEDURE_FAILED]]);
    expect(errors).toEqual([[broken, first]]);
    expect(counted).toEqual(countedProcedureFailed);
  });

  test("one registry given to a client's router and a server's counts a call at each of its ends, a command among them", async () => {
    const metricsRegistry = createMetricsRegistry();
    const clock = createTestClock();
    const pipe = createPipedTransports({ clock, connectionHandle: first });
    using server = createRouterServer(pipe.server, { clock, metricsRegistry });
    using client = createRouterClient(pipe.client, { clock, metricsRegistry });
    const ask: IProcedure = { ...echo, procedureId: 2, procedureName: 'ask' };
    const clockOf: IProcedure = { ...echo, procedureId: 3, procedureName: 'clock' };
    const made = (procedure: string) => {
      return lineOf('client', `2/${procedure}`);
    };
    const answered = (procedure: string) => {
      return lineOf('server', `2/${procedure}`);
    };
    const serverServices = createServiceManager(server);
    const asked = serverServices.getCommand(clockOf, { serializer: asking });

    serverServices.getRequestResolver(echo, { serializer: answering })((request, response) => {
      return response(request.payload);
    });
    // * the server asks its client back, by a command, before it answers
    serverServices.getRequestResolver(ask, { serializer: answering })(
      async ({ connectionHandle }, response) => {
        return response(await asked.to(connectionHandle)('now', { timeout: 1_000 }));
      }
    );
    createServiceManager(client).getCommandResolver(clockOf, { serializer: answering })(
      (_request, response) => {
        return response('noon');
      }
    );
    pipe.open();

    const clientServices = createServiceManager(client);

    await expect(clientServices.getRequest(echo, { serializer: asking })('hi')).resolves.toBe('hi');
    await expect(clientServices.getRequest(ask, { serializer: asking })('')).resolves.toBe('noon');
    await sleep(0);

    // the command: made by the server, among its client families; answered by the client, among
    // its server families
    expect(countedOf(metricsRegistry).toSorted()).toEqual(
      [
        made('echo')('handled_total{rpc_status_code="OK"} 1'),
        answered('echo')('handled_total{rpc_status_code="OK"} 1'),
        made('ask')('handled_total{rpc_status_code="OK"} 1'),
        answered('ask')('handled_total{rpc_status_code="OK"} 1'),
        made('clock')('handled_total{rpc_status_code="OK"} 1'),
        answered('clock')('handled_total{rpc_status_code="OK"} 1'),
        made('echo')('started_total{} 1'),
        answered('echo')('started_total{} 1'),
        made('ask')('started_total{} 1'),
        answered('ask')('started_total{} 1'),
        made('clock')('started_total{} 1'),
        answered('clock')('started_total{} 1'),
        made('echo')('duration_seconds_count{rpc_status_code="OK"} 1'),
        answered('echo')('duration_seconds_count{rpc_status_code="OK"} 1'),
        made('ask')('duration_seconds_count{rpc_status_code="OK"} 1'),
        answered('ask')('duration_seconds_count{rpc_status_code="OK"} 1'),
        made('clock')('duration_seconds_count{rpc_status_code="OK"} 1'),
        answered('clock')('duration_seconds_count{rpc_status_code="OK"} 1'),
      ].toSorted()
    );
  });

  test('answers a call whose handler fails before it answers PROCEDURE_FAILED, and counts it so', async () => {
    const metricsRegistry = createMetricsRegistry();
    const clock = createTestClock();
    const { deliver, open, sent, transport } = createScriptedTransport({ clock });
    using router = createRouterServer(transport, { clock, metricsRegistry });
    const errors = recordErrors(router);
    const other: IProcedure = { ...echo, procedureId: 7, procedureName: 'other' };
    const answered = lineOf('server', '2/other');

    // a resolver of its own whose handler fails before it answers: its router answers it
    router.registerResolver(
      Object.assign(() => {
        return Promise.reject(new Error('this handler breaks, on purpose'));
      }, other)
    );
    open(first);
    deliver(first, requestOf(1, { procedure: other }));
    await sleep(0);

    expect(answersOf(sent)).toEqual([[first, 'failure', 1, ProtocolCode.PROCEDURE_FAILED]]);
    expect(reportedOf(errors)).toEqual([['this handler breaks, on purpose', first]]);
    expect(metricsRegistry.exposition().text).toContain(
      'rpc_server_call_duration_seconds_sum{rpc_system_name="bead",rpc_method="2/other",error_type="PROCEDURE_FAILED",rpc_status_code="PROCEDURE_FAILED"} 0\n'
    );
    expect(countedOf(metricsRegistry)).toEqual([
      answered('handled_total{error_type="PROCEDURE_FAILED",rpc_status_code="PROCEDURE_FAILED"} 1'),
      answered('started_total{} 1'),
      answered(
        'duration_seconds_count{error_type="PROCEDURE_FAILED",rpc_status_code="PROCEDURE_FAILED"} 1'
      ),
    ]);
  });

  test('drops each subscription a close or its disposal ends as closed, and none its client cancels', async () => {
    const metricsRegistry = createMetricsRegistry();
    const clock = createTestClock();
    const { close, deliver, open, transport } = createScriptedTransport({ clock });
    using router = createRouterServer(transport, { clock, metricsRegistry });
    const third: Handle = 'type=WS;ip=127.0.0.1;port=50003;ordinal=1';
    const droppedOf = () => {
      return countedOf(metricsRegistry).filter((line) => {
        return line.startsWith('bead_server_subscriptions_dropped_total');
      });
    };

    createServiceManager(router).getNotificationResolver(news, { serializer: answering })(
      (_request, response) => {
        return response('ok');
      }
    );

    for (const connectionHandle of [first, second, third]) {
      open(connectionHandle);
    }

    for (const connectionHandle of [first, second, third]) {
      deliver(connectionHandle, subscribingOf(1));
    }

    await sleep(0);

    // a cancel ends a subscription its client asked to end: no drop
    deliver(third, cancelOf(1));
    await sleep(0);

    expect(droppedOf()).toEqual([]);

    close(first);
    await sleep(0);

    expect(droppedOf()).toEqual([
      'bead_server_subscriptions_dropped_total{rpc_method="2/news",rpc_status_code="closed"} 1',
    ]);

    router[Symbol.dispose]();
    await sleep(0);

    expect(droppedOf()).toEqual([
      'bead_server_subscriptions_dropped_total{rpc_method="2/news",rpc_status_code="closed"} 2',
    ]);
  });

  test('counts a subscription its application drops under the code of the failure that ends it, whatever its code', async () => {
    const metricsRegistry = createMetricsRegistry();
    const clock = createTestClock();
    const { deliver, open, sent, transport } = createScriptedTransport({ clock });
    using router = createRouterServer(transport, { clock, metricsRegistry });
    const third: Handle = 'type=WS;ip=127.0.0.1;port=50003;ordinal=1';
    // a protocol code, a code of the procedure's own, and a code section 8 names none of
    const ending: [Handle, IFailure][] = [
      [first, SERVER_FAILURES.accessDenied],
      [second, { code: 9, scope: FailureScope.APPLICATION }],
      [third, { code: 99, scope: FailureScope.PROTOCOL }],
    ];

    createServiceManager(router).getNotificationResolver(news, { serializer: answering })(
      (_request, response) => {
        return response('ok');
      }
    );

    for (const [connectionHandle] of ending) {
      open(connectionHandle);
      deliver(connectionHandle, subscribingOf(1));
    }

    await sleep(0);
    sent.length = 0;

    for (const [connectionHandle, failure] of ending) {
      await router.dropSubscriptions(connectionHandle, failure);
    }

    expect(answersOf(sent)).toEqual([
      [first, 'failure', 1, ProtocolCode.ACCESS_DENIED],
      [second, 'failure', 1, 9],
      [third, 'failure', 1, 99],
    ]);
    expect(
      countedOf(metricsRegistry).filter((line) => {
        return line.startsWith('bead_server_subscriptions_dropped_total');
      })
    ).toEqual([
      'bead_server_subscriptions_dropped_total{rpc_method="2/news",rpc_status_code="ACCESS_DENIED"} 1',
      'bead_server_subscriptions_dropped_total{rpc_method="2/news",rpc_status_code="application"} 1',
      'bead_server_subscriptions_dropped_total{rpc_method="2/news",rpc_status_code="_OTHER"} 1',
    ]);
    // nothing under none, and every code a series, made at 0 as its procedure was declared
    expect(
      metricsRegistry
        .exposition()
        .text.split('\n')
        .filter((line) => {
          return line.startsWith('bead_server_subscriptions_dropped_total{rpc_method="2/news"');
        })
    ).toHaveLength(26);
  });

  // spec 16.7
  test('a router refuses a resolver its registry refuses, registering nothing, and a manager a requester, as it is made, its names folded', () => {
    const clock = createTestClock();
    const { transport } = createScriptedTransport({ clock });
    using router = createRouterServer(transport, {
      clock,
      metricsRegistry: createMetricsRegistry(),
    });
    const services = createServiceManager(router);
    const resolve = (procedure: IProcedure) => {
      services.getRequestResolver(procedure, { serializer: answering })((_request, response) => {
        return response(procedure.procedureName);
      });
    };

    resolve(echo);

    // the same procedure under its name, at another address, its case another: one name (spec 16.6)
    expect(() => {
      resolve({ ...echo, procedureId: 2, procedureName: 'eCHO' });
    }).toThrow(
      new ProgrammerError(
        'the metrics registry holds "echo" at 2/1, and is given "eCHO" at 2/2: its name at another address'
      )
    );

    // it registered nothing: its address is free, for its own name
    resolve({ ...echo, procedureId: 2, procedureName: 'twice' });

    expect(() => {
      return services.getCommand({ ...echo, procedureName: 'clock' }, { serializer: asking });
    }).toThrow(
      new ProgrammerError(
        'the metrics registry holds 2/1 as "echo", and is given "clock": another name at its address'
      )
    );
  });
});

test.describe('createRouterServer, the accesses it refuses', () => {
  // where the requests of these tests come from, as a refusal tells it
  const FROM = { address: '192.0.2.1', port: 4_321 } as const;
  const guarded: IProcedure = { ...echo, procedureId: 9, procedureName: 'guarded' };
  const ELSEWHERE = Object.freeze({ scheme: CredentialScheme.ELSEWHERE });
  const admitsAll = () => {
    return true;
  };

  /** A router on a scripted transport, `echo` answering, `guarded` behind `beforeRequest`. */
  const createRefusing = ({
    beforeRequest = requireSession,
    ...options
  }: NonNullable<Parameters<typeof createRouterServer>[1]> & {
    beforeRequest?: IBeforeRequest<Handle>;
  } = {}) => {
    const scripted = createScriptedTransport({ clock: options.clock });
    const router = createRouterServer(scripted.transport, options);
    const services = createServiceManager(router);
    const told: unknown[] = [];

    services.getRequestResolver(echo, { serializer: answering })((_request, response) => {
      return response('ok');
    });
    services.getRequestResolver(guarded, { beforeRequest, serializer: answering })(
      (_request, response) => {
        return response('guarded');
      }
    );
    router.on('accessRefused', (refusal) => {
      told.push(refusal);
    });

    // a request as its transport hands it: from `FROM`, with what it carried
    const send = (
      envelope: OutgoingEnvelope,
      { carried, connectionHandle = first }: { carried?: string; connectionHandle?: Handle } = {}
    ) => {
      scripted.emitter.emit(
        'message',
        {
          ...(carried === undefined ? {} : { credential: carried }),
          clientAddress: { address: FROM.address, kind: 'ip' },
          data: envelopeOf(envelope),
          port: FROM.port,
        },
        connectionHandle
      );
    };

    return { ...scripted, errors: recordErrors(router), router, send, told };
  };

  test("tells each access it refuses, its stage, its code, its reason and what was called, with the connection and the request's address and port, never the credential", async () => {
    const { errors, send, sent, told } = createRefusing({
      credentials: { audiences: [AUDIENCE], keys: [KEY] },
    });
    const token = 'eyJ.not.a-token';

    send(requestOf(1, { credential: { scheme: CredentialScheme.JWT, token } }));
    send(requestOf(3, { credential: { bytes: Uint8Array.of(1, 2), scheme: 4 } }));
    send(requestOf(5, { procedure: guarded }));
    await expect
      .poll(() => {
        return told.length;
      })
      .toBe(3);

    expect(told).toEqual([
      {
        ...FROM,
        code: ProtocolCode.CREDENTIAL_UNSUPPORTED,
        connectionHandle: first,
        credentialScheme: 4,
        procedureId: echo.procedureId,
        reason: 'scheme',
        serviceId: echo.serviceId,
        stage: 'credential',
      },
      {
        ...FROM,
        code: ProtocolCode.SESSION_REQUIRED,
        connectionHandle: first,
        procedureId: guarded.procedureId,
        reason: 'requireSession',
        serviceId: guarded.serviceId,
        stage: 'admission',
      },
      {
        ...FROM,
        code: ProtocolCode.SESSION_REQUIRED,
        connectionHandle: first,
        credentialScheme: CredentialScheme.JWT,
        procedureId: echo.procedureId,
        reason: 'token',
        serviceId: echo.serviceId,
        stage: 'credential',
      },
    ]);
    // told in the turn each is answered, a JWT's in a later turn, each answered as it would be
    // untold, never the token
    expect(answersOf(sent)).toEqual([
      [first, 'failure', 3, ProtocolCode.CREDENTIAL_UNSUPPORTED],
      [first, 'failure', 5, ProtocolCode.SESSION_REQUIRED],
      [first, 'failure', 1, ProtocolCode.SESSION_REQUIRED],
    ]);
    expect(JSON.stringify(told)).not.toContain(token);
    expect(told.every(Object.isFrozen)).toBe(true);
    expect(errors).toEqual([]);
  });

  // spec 14.3, 15.1
  test("hands beforeRoute the address of leg A's client", () => {
    const asked: unknown[] = [];
    const { open, router, send, told } = createRefusing({
      relay: {
        beforeRoute: ({ clientAddress }) => {
          asked.push(clientAddress);

          return false;
        },
      },
    });

    open(second);
    router.registerDestination({ connectionHandle: second }, { destinationId: 7 });
    send(requestOf(1, { destinationId: 7 }));

    expect(asked).toEqual([{ address: FROM.address, kind: 'ip' }]);
    expect(told).toMatchObject([{ ...FROM, destinationId: 7, stage: 'admission' }]);
  });

  test('tells a JWT refused by the step of section 13.8 that refused it, for every verdict of spec/vectors.json that refuses', async () => {
    for (const { audience, keys, name, now, token, verdict } of VECTORS.jwtVerdicts) {
      if (verdict.holds) {
        continue;
      }

      const clock = createTestClock(Date.parse(now));
      // a set of audiences is a relay's that verifies, one of its destinations each
      const isSet = Array.isArray(audience);
      const { open, router, send, told } = createRefusing({
        clock,
        credentials: { audiences: isSet ? audience.slice(0, 1) : [audience], keys },
        ...(isSet ? { relay: { beforeRoute: admitsAll, verifies: true } } : {}),
      });

      if (isSet) {
        open(second);

        for (const [index, each] of audience.entries()) {
          router.registerDestination(
            { connectionHandle: second },
            { audience: each, destinationId: 7 + index }
          );
        }
      }

      send(
        requestOf(1, {
          credential: { scheme: CredentialScheme.JWT, token },
          ...(isSet ? { destinationId: 7 } : {}),
        })
      );
      await expect
        .poll(
          () => {
            return told.length;
          },
          { message: name }
        )
        .toBe(1);

      expect(told, name).toEqual([
        {
          ...FROM,
          code: ProtocolCode.SESSION_REQUIRED,
          connectionHandle: first,
          credentialScheme: CredentialScheme.JWT,
          ...(isSet ? { destinationId: 7 } : {}),
          procedureId: echo.procedureId,
          reason: verdict.reason,
          serviceId: echo.serviceId,
          stage: 'credential',
        },
      ]);
      router[Symbol.dispose]();
    }
  });

  test("tells each credential refused by the reason spec/vectors.json's credentialRefusals gives it", async () => {
    for (const { code, name, reason, scheme, situation } of VECTORS.credentialRefusals) {
      if (situation.startsWith('authentication-')) {
        const clock = createTestClock(NOW);
        const procedure = { ...echo, procedureId: 1, procedureName: 'authenticate', serviceId: 0 };
        const { router, send, sent, told } = createRefusing({
          clock,
          credentials: {
            audiences: ['api'],
            verifyAccessToken: ({ token }) => {
              if (situation === 'authentication-makes-none') {
                return Promise.resolve(undefined);
              }

              return Promise.resolve({
                aud: situation === 'authentication-other-audience' ? 'other' : 'api',
                exp: NOW / 1_000 + (situation === 'authentication-end-come' ? 0 : 60),
                iss: ISSUER,
                sub: token,
              });
            },
          },
          sessionTokenOf: () => {
            return situation === 'authentication-application-session' ? TOKEN : undefined;
          },
        });
        const sendAuthentication = (callId: number, token: string) => {
          send(requestOf(callId, { payload: authenticationOf(token), procedure }));
        };

        if (situation === 'authentication-as-another') {
          sendAuthentication(3, 'grace');
          await expect
            .poll(() => {
              return answersOf(sent).map((answer) => {
                return answer.slice(0, 3);
              });
            })
            .toEqual([[first, 'result', 3]]);
        }

        sendAuthentication(1, 'ada');
        await expect
          .poll(
            () => {
              return told.length;
            },
            { message: name }
          )
          .toBe(1);
        expect(answersOf(sent).at(-1), name).toEqual([first, 'failure', 1, code]);
        expect(told, name).toEqual([
          {
            ...FROM,
            code,
            connectionHandle: first,
            procedureId: 1,
            reason,
            serviceId: 0,
            stage: 'credential',
          },
        ]);
        router[Symbol.dispose]();
        continue;
      }

      // * the scheme the entry names, a name or a number to come, as the C# side reads it
      const credentialScheme = typeof scheme === 'number' ? scheme : CredentialScheme[scheme];
      const clock = createTestClock(NOW);
      // the verifier's settling, or none: none makes no session, a past end one whose end came
      const settled = situation === 'end-come' ? { data: 'ada', end: NOW, id: 'ada' } : undefined;
      const { router, send, sent, told } = createRefusing({
        clock,
        ...(situation === 'no-verifier' || situation === 'no-keys' || situation === 'scheme-to-come'
          ? {}
          : {
              credentials: {
                verify: () => {
                  return Promise.resolve(settled);
                },
              },
            }),
        // an OPAQUE holds on the connection whose session its token is: second's here
        sessionOf: ({ connectionHandle, header }) => {
          const { credential } = header;

          return credential?.scheme === CredentialScheme.OPAQUE &&
            'token' in credential &&
            credential.token === TOKEN &&
            connectionHandle === second
            ? { data: 'ada' }
            : undefined;
        },
      });
      const credential: Credential = {
        'another-connections-session': OPAQUE,
        'end-come': ELSEWHERE,
        'no-keys': { scheme: CredentialScheme.JWT, token: 'a.b.c' },
        'no-session': { scheme: CredentialScheme.OPAQUE, token: OTHER_TOKEN },
        'no-verifier': ELSEWHERE,
        'nothing-carried': ELSEWHERE,
        'scheme-to-come': { bytes: new Uint8Array(0), scheme: credentialScheme },
        'verifier-makes-none': ELSEWHERE,
      }[situation as Exclude<typeof situation, `authentication-${string}`>];

      send(
        requestOf(1, { credential }),
        situation === 'nothing-carried' ? {} : { carried: 'Interop sub=ada' }
      );
      await expect
        .poll(
          () => {
            return told.length;
          },
          { message: name }
        )
        .toBe(1);

      expect(answersOf(sent), name).toEqual([[first, 'failure', 1, code]]);
      expect(told, name).toEqual([
        {
          ...FROM,
          code,
          connectionHandle: first,
          credentialScheme,
          procedureId: echo.procedureId,
          reason,
          serviceId: echo.serviceId,
          stage: 'credential',
        },
      ]);
      router[Symbol.dispose]();
    }
  });

  test('tells the admission a relay or a procedure refused with, by its name, no-before-route for a relay with none, never its detail', async () => {
    const detail = "the application's own reason, which is told nowhere";
    const own = Object.assign(
      () => {
        return false;
      },
      { refusal: { ...SERVER_FAILURES.accessDenied, detail } }
    );
    const reasonsOf = async ({
      beforeRequest,
      relay,
      request,
    }: {
      beforeRequest?: typeof own;
      relay?: IRelayOptions;
      request: OutgoingEnvelope;
    }) => {
      const { open, router, send, told } = createRefusing({
        ...(beforeRequest === undefined ? {} : { beforeRequest }),
        ...(relay === undefined ? {} : { relay }),
      });

      open(second);
      router.registerDestination({ connectionHandle: second }, { destinationId: 7 });
      send(request);
      await expect
        .poll(() => {
          return told.length;
        })
        .toBe(1);
      router[Symbol.dispose]();

      return told[0];
    };
    const relayed = requestOf(1, { destinationId: 7 });

    expect([
      await reasonsOf({ request: requestOf(1, { procedure: guarded }) }),
      await reasonsOf({ beforeRequest: own, request: requestOf(1, { procedure: guarded }) }),
      await reasonsOf({ relay: {}, request: relayed }),
      await reasonsOf({ relay: { beforeRoute: requireCredential }, request: relayed }),
      await reasonsOf({ relay: { beforeRoute: shareLegBSession }, request: relayed }),
    ]).toEqual([
      expect.objectContaining({
        code: ProtocolCode.SESSION_REQUIRED,
        reason: 'requireSession',
        stage: 'admission',
      }),
      {
        ...FROM,
        code: ProtocolCode.ACCESS_DENIED,
        connectionHandle: first,
        procedureId: guarded.procedureId,
        serviceId: guarded.serviceId,
        stage: 'admission',
      },
      expect.objectContaining({
        code: ProtocolCode.ACCESS_DENIED,
        destinationId: 7,
        reason: 'no-before-route',
        stage: 'admission',
      }),
      expect.objectContaining({ code: ProtocolCode.ACCESS_DENIED, reason: 'requireCredential' }),
      expect.objectContaining({ code: ProtocolCode.SESSION_REQUIRED, reason: 'shareLegBSession' }),
    ]);
  });

  test('tells nothing of a verifier or an admission that fails, or of a call past those let wait for an issuer', async () => {
    const clock = createTestClock(NOW);
    const { asks, keySet } = createKeySet();
    const { errors, send, sent, told } = createRefusing({
      beforeRequest: () => {
        throw new Error('the admission fails');
      },
      clock,
      credentials: {
        audiences: [AUDIENCE],
        keySet: { ...keySet, maximumWaitingCalls: 1 },
        verify: () => {
          return Promise.reject(new Error('the verifier fails'));
        },
      },
    });
    const presenting = {
      credential: {
        scheme: CredentialScheme.JWT,
        token: jwtOf(NOW / 1_000 + 3_600, { kid: SET_KID }),
      },
    } as const;

    send(requestOf(1, { credential: ELSEWHERE }), { carried: 'Interop sub=ada' });
    send(requestOf(3, { procedure: guarded }));
    // the ask the first call left answers no key: within the minute, a token waits for the
    // deadline, and one more is past the bound
    send(requestOf(5, presenting));
    await expect
      .poll(() => {
        return asks.length;
      })
      .toBe(1);
    send(cancelOf(5));
    asks[0]?.settle.resolve([]);
    await sleep(0);
    send(requestOf(7, presenting));
    send(requestOf(9, presenting));
    await expect
      .poll(() => {
        return sent.length;
      })
      .toBe(3);

    expect(answersOf(sent)).toEqual([
      [first, 'failure', 3, ProtocolCode.PROCEDURE_FAILED],
      [first, 'failure', 1, ProtocolCode.PROCEDURE_FAILED],
      [first, 'failure', expect.any(Number), ProtocolCode.CAPACITY_EXCEEDED],
    ]);
    expect(reportedOf(errors)).toEqual([
      ['the admission fails', first],
      ['the verifier fails', first],
    ]);
    expect(told).toEqual([]);
  });

  // spec 9.2 step 6: an ES256 key off P-256 (SEC 1 §3.2.2) fails the verifier, as Web Crypto's
  // import refuses it, so its call is never answered SESSION_REQUIRED
  test('answers a call under an ES256 key off its curve PROCEDURE_FAILED and reports it, never SESSION_REQUIRED', async () => {
    const ones = Buffer.alloc(32, 1).toString('base64url');
    const { errors, send, sent } = createRefusing({
      clock: createTestClock(NOW),
      credentials: {
        audiences: [AUDIENCE],
        keys: [
          {
            algorithm: 'ES256',
            issuer: ISSUER,
            jwk: { crv: 'P-256', kty: 'EC', x: ones, y: ones },
          },
        ],
      },
    });
    const part = (value: object): string => {
      return Buffer.from(JSON.stringify(value)).toString('base64url');
    };
    const token = [
      part({ alg: 'ES256', typ: 'at+jwt' }),
      part({ aud: AUDIENCE, exp: NOW / 1_000 + 3_600, iss: ISSUER, sub: 'grace' }),
      Buffer.alloc(64, 1).toString('base64url'),
    ].join('.');

    send(requestOf(1, { credential: { scheme: CredentialScheme.JWT, token } }));
    await expect
      .poll(() => {
        return sent.length;
      })
      .toBe(1);

    expect(answersOf(sent)).toEqual([[first, 'failure', 1, ProtocolCode.PROCEDURE_FAILED]]);
    expect(reportedOf(errors)).toHaveLength(1);
  });

  test('refuses as it would though an accessRefused listener throws, the throw reported with its connection', async () => {
    const { errors, router, send, sent } = createRefusing();
    const thrown = new Error('an accessRefused listener that throws');
    const after: unknown[] = [];

    router.on('accessRefused', () => {
      throw thrown;
    });
    router.on('accessRefused', (refusal) => {
      after.push(refusal);
    });
    send(requestOf(1, { procedure: guarded }));
    send(requestOf(3));
    await expect
      .poll(() => {
        return sent.length;
      })
      .toBe(2);

    expect(answersOf(sent)).toEqual([
      [first, 'failure', 1, ProtocolCode.SESSION_REQUIRED],
      [first, 'result', 3, 'ok'],
    ]);
    // the listener after it told all the same
    expect(after).toHaveLength(1);
    expect(errors).toEqual([[thrown, first]]);
  });
});

test.describe('createRouterServer, within a telling', () => {
  /** A request of the router's own to `first`, carrying `payload`, its rejection kept apart. */
  const askFirst = (router: ReturnType<typeof createRouterServer>, payload: string) => {
    return router.request(text.encode(payload), {
      options: { ...options, connectionHandle: first },
      procedure: echo,
    });
  };

  // spec 9.0; decision 0045
  test('a call its report listener makes goes behind what that turn answers', async () => {
    const { deliver, open, sent, transport } = createScriptedTransport();
    using router = createRouterServer(transport);
    const failure = new Error('the resolver failed');
    const made: Promise<unknown>[] = [];

    router.registerResolver(
      Object.assign(() => {
        throw failure;
      }, echo)
    );
    router.on('error', (error) => {
      if (error === failure) {
        // within the reporting turn, a call on the connection it reports
        made.push(askFirst(router, 'what time?').catch(noop));
      }
    });
    open(first);
    deliver(first, requestOf(5));
    // the turn its resolver is handed the request in, a later one, then the turn its throw fails in
    // (spec 9.5)
    await Promise.resolve();
    await Promise.resolve();

    // * nothing of the call within the turn: its answer first
    expect(answersOf(sent)).toEqual([[first, 'failure', 5, ProtocolCode.PROCEDURE_FAILED]]);
    await sleep(0);

    expect(answersOf(sent)).toEqual([
      [first, 'failure', 5, ProtocolCode.PROCEDURE_FAILED],
      [first, EnvelopeKind.REQUEST, 2, 'what time?'],
    ]);
    expect(made).toHaveLength(1);
  });

  // spec 9.0, 9.1; decision 0045: the call goes behind the turn's answer, and the dispose's turn
  // lets go of it behind them both
  test("a call then a dispose its report listener makes go behind that turn's answer, the call before the dispose", async () => {
    const { deliver, open, sent, transport } = createScriptedTransport();
    const router = createRouterServer(transport);
    const errors = recordErrors(router);
    const failure = new Error('the resolver failed');
    // why the call made before the dispose failed
    const reasons: unknown[] = [];

    router.registerResolver(
      Object.assign(() => {
        throw failure;
      }, echo)
    );
    router.on('error', (error) => {
      if (error === failure) {
        askFirst(router, 'before').catch((reason: unknown) => {
          reasons.push(reason);
        });
        router[Symbol.dispose]();
      }
    });
    open(first);
    deliver(first, requestOf(5));
    await sleep(0);

    expect(answersOf(sent)).toEqual([
      [first, 'failure', 5, ProtocolCode.PROCEDURE_FAILED],
      [first, EnvelopeKind.REQUEST, 2, 'before'],
    ]);
    // the failure reported, and nothing refused as disposed
    expect(reportedOf(errors)).toEqual([['the resolver failed', first]]);
    // it went, and the dispose's turn rejected it as it waited
    expect(reasons).toEqual([new DisconnectError('the router was disposed before the answer')]);
  });

  // spec 9.1; decision 0045: its handle's mark at once, its state's by its own turn; each failure
  // says which side of the dispose its call was
  test("a call made before its router's dispose goes, and one made after it fails unsent", async () => {
    const { open, sent, transport } = createScriptedTransport();
    const router = createRouterServer(transport);

    open(first);

    const before = askFirst(router, 'before');

    router[Symbol.dispose]();

    const after = askFirst(router, 'after');

    await expect(before).rejects.toThrow(/^the router was disposed before the answer$/);
    await expect(after).rejects.toThrow(/^the router was disposed$/);
    await expect(after).rejects.toBeInstanceOf(DisconnectError);
    expect(answersOf(sent)).toEqual([[first, EnvelopeKind.REQUEST, 2, 'before']]);
  });

  // decision 0045: the skip of an answer to a call no longer answering and the send gate read one
  // mark, the state's, so an answer taken ahead of a dispose's turn, on a call its requester
  // cancelled, goes nowhere, though the handle's mark is set
  test('an answer its resolver gives after a dispose queued behind it sends nothing on a cancelled call', async () => {
    const { deliver, emitter, open, sent, transport } = createScriptedTransport();
    const router = createRouterServer(transport);
    const errors = recordErrors(router);
    const requests: { connectionHandle: Handle; header: IHandedRequestHeader }[] = [];
    let answering: Promise<void> | undefined;

    router.registerResolver(
      Object.assign((props: { connectionHandle: Handle; header: IHandedRequestHeader }) => {
        requests.push(props);

        return new Promise<void>(noop);
      }, echo)
    );
    open(first);
    deliver(first, requestOf(5));
    // its resolver handed it in a later turn, before its cancel comes
    await sleep(0);
    deliver(first, cancelOf(5));
    await sleep(0);
    sent.length = 0;

    // * within a telling: the answer, then the dispose behind it, its handle's mark set at once
    router.once('error', () => {
      answering = router.respond({ payload: text.encode('late') }, requests[0]!);
      router[Symbol.dispose]();
    });
    emitter.emit('message', { data: 'text' }, first);
    await sleep(0);

    expect(sent).toEqual([]);
    // its answer skipped, as a cancelled call's is, never refused as disposed
    await expect(answering).resolves.toBeUndefined();
    expect(reportedOf(errors)).toEqual([[ProtocolCode.ENVELOPE_MALFORMED, first]]);
  });

  // spec 9.0, 11.7; decision 0045: what is asked of the application defers what it does, as a telling
  test("the subscriber's own session a filter deletes ends behind the notification it lets go", async () => {
    const { carry, open, sent, transport } = createScriptedTransport();
    using router = createRouterServer(transport, {
      credentials: {
        verify: ({ carried }) => {
          return Promise.resolve({ id: carried });
        },
      },
    });
    const errors = recordErrors(router);

    router.registerResolver(notifying(router));
    open(first);
    carry(first, { credential: 'ada', envelope: subscribingOf(1, { credential: ELSEWHERE }) });
    await sleep(0);
    sent.length = 0;
    await router.notify(text.encode('x'), {
      filter: ({ session }) => {
        void router.endSession(session!.identifier!);

        return true;
      },
      procedure: news,
      recipients: undefined,
    });
    await sleep(0);

    expect(answersOf(sent)).toEqual([
      [first, EnvelopeKind.NOTIFICATION, 1, 'x'],
      [first, 'failure', 1, ProtocolCode.SESSION_REQUIRED],
    ]);
    expect(reportedOf(errors)).toEqual([]);
  });

  test('a call an admission makes goes behind the refusal it gives', async () => {
    const { deliver, open, sent, transport } = createScriptedTransport();
    using router = createRouterServer(transport);

    router.registerResolver(
      unreached(() => {
        void askFirst(router, 'what time?').catch(noop);

        return SERVER_FAILURES.accessDenied;
      })
    );
    open(first);
    deliver(first, requestOf(5));
    await sleep(0);

    expect(answersOf(sent)).toEqual([
      [first, 'failure', 5, ProtocolCode.ACCESS_DENIED],
      [first, EnvelopeKind.REQUEST, 2, 'what time?'],
    ]);
  });

  test("a dispose an admission or a session's provider makes lets the refusal it gives go", async () => {
    for (const asked of ['admission', 'sessionOf']) {
      const { deliver, open, sent, transport } = createScriptedTransport();
      const router: ReturnType<typeof createRouterServer> = createRouterServer(transport, {
        sessionOf: () => {
          if (asked === 'sessionOf') {
            router[Symbol.dispose]();
          }

          return undefined;
        },
      });
      const errors = recordErrors(router);

      router.registerResolver(
        unreached(() => {
          router[Symbol.dispose]();

          return SERVER_FAILURES.accessDenied;
        })
      );
      open(first);
      deliver(first, requestOf(5));
      await sleep(0);

      expect(answersOf(sent), asked).toEqual([[first, 'failure', 5, ProtocolCode.ACCESS_DENIED]]);
      expect(reportedOf(errors), asked).toEqual([]);
    }
  });

  test('a call made as a request hears its call id goes behind that request', async () => {
    const { open, sent, transport } = createScriptedTransport();
    using router = createRouterServer(transport);

    open(first);
    void router
      .request(text.encode('first'), {
        onCallId: () => {
          void askFirst(router, 'second').catch(noop);
        },
        options: { ...options, connectionHandle: first },
        procedure: echo,
      })
      .catch(noop);
    await sleep(0);

    expect(answersOf(sent)).toEqual([
      [first, EnvelopeKind.REQUEST, 2, 'first'],
      [first, EnvelopeKind.REQUEST, 4, 'second'],
    ]);
  });
});

// decision 0011: what a timer bounded ends, or keeps the one it had, and the refusal is told
test.describe('createRouterServer, a timer its clock refuses', () => {
  const REFUSAL = 'the clock refuses this timer';
  const LIMITS = { bufferedBytesBudget: 5_000, chunkBytes: 1_024, maximumPayloadBytes: 5_000 };
  const TOTAL = 5_000;
  const DAY = 86_400_000;
  const placement = createPayloadPlacement(SERVER_FAILURES, { ...LIMIT_DEFAULTS, ...LIMITS });

  /**
   * A router on a clock that refuses each timer `control.refuses` says, its ELSEWHERE read as
   * `id:milliseconds from now`, its data what was carried, with `first` open.
   */
  const createRefusing = ({
    members = {},
    ...more
  }: IRouterServerOptions & { members?: Partial<IRouterServerTransportLike> } = {}) => {
    const clock = createTestClock();
    const { setTimeout: arm } = clock;
    const control = {
      refuses: (_delay: number): boolean => {
        return false;
      },
    };

    clock.setTimeout = ((callback: () => void, delay: number) => {
      if (control.refuses(delay)) {
        throw new Error(REFUSAL);
      }

      return arm(callback, delay);
    }) as typeof clock.setTimeout;

    const scripted = createScriptedTransport({ clock });
    const transport = { ...scripted.transport, ...members };
    const started = clock.Date.now();
    const router = createRouterServer(transport, {
      credentials: {
        audiences: [AUDIENCE],
        keys: [KEY],
        verify: ({ carried }) => {
          const [id = '', end] = carried.split(':');

          return Promise.resolve({ data: carried, end: started + Number(end), id });
        },
      },
      ...more,
    });
    const errors = recordErrors(router);
    const settle = async (): Promise<void> => {
      for (let turn = 0; turn < 4; turn += 1) {
        await clock.tickAsync(0);
        await nextTask();
      }
    };
    const advance = async (milliseconds: number): Promise<void> => {
      await clock.tickAsync(milliseconds);
      await settle();
    };
    // what went since it was last asked, by its kind, its call id and its code or its text
    const went = () => {
      return answersOf(scripted.sent.splice(0)).map(([, ...rest]) => {
        return rest;
      });
    };
    const notify = async (filter?: Parameters<typeof router.notify>[1]['filter']) => {
      await router.notify(text.encode('x'), {
        ...(filter === undefined ? {} : { filter }),
        procedure: news,
        recipients: undefined,
      });
      await settle();
    };
    const elsewhere = (
      callId: number,
      carried: string,
      { opens = true }: { opens?: boolean } = {}
    ) => {
      scripted.carry(first, {
        credential: carried,
        envelope: (opens ? subscribingOf : requestOf)(callId, { credential: ELSEWHERE }),
      });
    };

    scripted.open(first);

    return {
      ...scripted,
      advance,
      clock,
      control,
      elsewhere,
      errors,
      notify,
      router,
      settle,
      went,
    };
  };

  const ended = (callId: number) => {
    return ['failure', callId, ProtocolCode.SESSION_REQUIRED];
  };

  // spec 13.10: at each of the moments a session is first kept, as its resolver subscribes, as its
  // answer goes, and as that answer keeps it anew
  test("a credential's session no timer bounds as it is first kept ends behind the answer, the refusal reported with its connection", async () => {
    for (const { isEnded, refusals, subscribes } of [
      { isEnded: false, refusals: 2, subscribes: true },
      { isEnded: false, refusals: 1, subscribes: false },
      { isEnded: true, refusals: 1, subscribes: true },
    ]) {
      const built = createRefusing();
      const { control, elsewhere, errors, notify, router, settle, went } = built;
      const answering = Promise.withResolvers<void>();

      router.registerResolver(
        Object.assign(
          async (request: IRequestResolverProps<Handle>) => {
            if (subscribes) {
              router.subscribe(request);
            }

            await answering.promise;
            await router.respond({ payload: text.encode('') }, request);
          },
          news,
          { notify: noop }
        )
      );
      control.refuses = (delay) => {
        return !isEnded && delay === 61_000;
      };
      elsewhere(1, 'ada:61000');
      await settle();

      if (isEnded) {
        await router.endSession({ id: 'ada' });
        control.refuses = (delay) => {
          return delay === 61_000;
        };
      }

      answering.resolve();
      await settle();

      const name = JSON.stringify({ isEnded, subscribes });

      expect(went(), name).toEqual([['result', 1, ''], ended(1)]);
      expect(reportedOf(errors), name).toEqual(Array(refusals).fill([REFUSAL, first]));
      await notify();
      expect(went(), name).toEqual([]);
      expect(router.gauges().counts, name).toMatchObject({
        credentialSessions: 0,
        notifiedSubscriptions: 0,
      });
      router[Symbol.dispose]();
    }
  });

  test("a credential's session no timer bounds as a cancel hands its place over ends, the cancelled call's signal aborted", async () => {
    const { control, deliver, elsewhere, errors, notify, router, settle, went } = createRefusing();
    const calls: IRequestResolverProps<Handle>[] = [];

    router.registerResolver(
      Object.assign(
        (request: IRequestResolverProps<Handle>) => {
          router.subscribe(request);
          calls.push(request);

          return calls.length === 2
            ? router.respond({ payload: text.encode('') }, request)
            : new Promise<void>(noop);
        },
        news,
        { notify: noop }
      )
    );
    elsewhere(1, 'ada:61000');
    await settle();
    elsewhere(3, 'ada:61000');
    await settle();
    expect(went()).toEqual([['result', 3, '']]);

    control.refuses = (delay) => {
      return delay === 61_000;
    };
    deliver(first, cancelOf(1));
    await settle();

    expect(calls[0]!.signal.aborted).toBe(true);
    expect(went()).toEqual([ended(3)]);
    expect(reportedOf(errors)).toEqual([[REFUSAL, first]]);
    await notify();
    expect(went()).toEqual([]);
    router[Symbol.dispose]();
  });

  // spec 13.10: a JWT's data is that of the token whose end the session keeps
  test("a renewal whose timer its clock refuses is answered and leaves the session its end, its timer and a JWT's data", async () => {
    for (const isJwt of [false, true]) {
      const {
        advance,
        clock,
        control,
        deliver,
        elsewhere,
        errors,
        notify,
        router,
        sent,
        settle,
        went,
      } = createRefusing();
      const start = clock.Date.now();
      // a token's end is its `exp` and the minute of leeway; a token is verified off the event loop,
      // so its call's answer is waited for
      const present = async (
        callId: number,
        seconds: number,
        { opens = false }: { opens?: boolean } = {}
      ) => {
        if (isJwt) {
          const token = jwtOf(start / 1_000 + seconds - 60, { claims: { seconds } });
          const credential = { scheme: CredentialScheme.JWT, token } as const;

          deliver(first, (opens ? subscribingOf : requestOf)(callId, { credential }));
        } else {
          elsewhere(callId, `ada:${String(seconds * 1_000)}`, { opens });
        }

        await untilHolds(() => {
          return answersOf(sent).some(([, , answered]) => {
            return answered === callId;
          });
        });
        await settle();
      };
      const read: unknown[] = [];
      const reading = async () => {
        await notify(({ session }) => {
          const data = session?.data as { seconds?: number } | string | undefined;

          read.push([typeof data === 'object' ? data.seconds : data, session!.end! - start]);

          return false;
        });
      };

      router.registerResolver(notifying(router));
      router.registerResolver(echoing(router));
      await present(1, 100, { opens: true });
      control.refuses = (delay) => {
        return delay === 200_000;
      };
      await present(3, 200);

      expect(went(), String(isJwt)).toEqual([
        ['result', 1, ''],
        ['result', 3, ''],
      ]);
      expect(reportedOf(errors), String(isJwt)).toEqual([[REFUSAL, first]]);
      await reading();
      await present(5, 150);
      went();
      await reading();
      expect(read, String(isJwt)).toEqual(
        isJwt
          ? [
              [100, 100_000],
              [150, 150_000],
            ]
          : [
              ['ada:200000', 100_000],
              ['ada:150000', 150_000],
            ]
      );
      await advance(149_999);
      expect(went(), String(isJwt)).toEqual([]);
      await advance(1);
      expect(went(), String(isJwt)).toEqual([ended(1)]);
      router[Symbol.dispose]();
    }
  });

  // the first step's timer runs on at a renewal refused, and is the one that ends the session
  test('a renewal whose timer its clock refuses ends the session at the end it had, and one whose next step it refuses ends then', async () => {
    for (const isStep of [false, true]) {
      const { advance, control, elsewhere, errors, notify, router, settle, went } =
        createRefusing();

      router.registerResolver(notifying(router));
      router.registerResolver(echoing(router));
      elsewhere(1, `ada:${String(isStep ? 30 * DAY : 61_000)}`);
      await settle();
      control.refuses = () => {
        return true;
      };

      if (!isStep) {
        elsewhere(3, 'ada:121000', { opens: false });
      }

      await advance((isStep ? 2 ** 31 - 1 : 61_000) - 1);
      expect(went(), String(isStep)).toEqual(
        isStep
          ? [['result', 1, '']]
          : [
              ['result', 1, ''],
              ['result', 3, ''],
            ]
      );
      await advance(1);
      expect(went(), String(isStep)).toEqual([ended(1)]);
      expect(reportedOf(errors), String(isStep)).toEqual([[REFUSAL, first]]);
      await notify();
      expect(went(), String(isStep)).toEqual([]);
      router[Symbol.dispose]();
    }
  });

  /** The opening of a request's transfer of {@link TOTAL} bytes on `callId`. */
  const openingOf = (callId: number, credential?: Credential): OutgoingEnvelope => {
    const envelope = requestOf(callId, credential === undefined ? {} : { credential });
    const header = { ...(envelope.header as IRequestHeader), total: TOTAL };

    return {
      header,
      kind: EnvelopeKind.REQUEST,
      payload: new Uint8Array(placement.openingBytesOf(header)),
    };
  };

  /** The chunk behind the opening of the request's transfer on `callId`, more to come. */
  const chunkOf = (callId: number): OutgoingEnvelope => {
    const { payload } = openingOf(callId) as { payload: Uint8Array };

    return {
      header: { callId, isLast: false, kind: EnvelopeKind.CHUNK, offset: payload.length },
      kind: EnvelopeKind.CHUNK,
      payload: new Uint8Array(LIMITS.chunkBytes - 16),
    };
  };

  // spec 9.0: a failure of its own, so PROCEDURE_FAILED, and nothing nothing bounds
  test("a request's transfer whose timer its clock refuses is answered PROCEDURE_FAILED and holds nothing", async () => {
    for (const moment of ['opening', 'opening under a credential', 'waiting', 'admitted']) {
      const { advance, carry, control, deliver, errors, router, settle, went } = createRefusing({
        limits: LIMITS,
      });
      const isHeld = moment === 'waiting' || moment === 'admitted';
      const refused = isHeld ? 3 : 1;

      router.registerResolver(unreached());

      if (isHeld) {
        deliver(first, openingOf(1));
        await settle();
        went();
      }

      if (moment === 'admitted') {
        deliver(first, openingOf(3));
        await settle();
      }

      // the wait for the budget is half the inactivity
      control.refuses = (delay) => {
        return delay === (moment === 'waiting' ? 15_000 : 30_000);
      };

      if (moment === 'admitted') {
        deliver(first, cancelOf(1));
      } else if (moment === 'opening under a credential') {
        carry(first, { credential: 'ada:61000', envelope: openingOf(1, ELSEWHERE) });
      } else {
        deliver(first, openingOf(refused));
      }

      await settle();
      expect(went(), moment).toEqual([['failure', refused, ProtocolCode.PROCEDURE_FAILED]]);

      // the calls abandoned have the same timer, each refusal told
      for (const [error, connectionHandle] of errors) {
        expect([error.message, connectionHandle], moment).toEqual([REFUSAL, first]);
      }

      expect(errors, moment).toHaveLength(moment === 'admitted' ? 3 : 1);

      if (moment === 'waiting') {
        control.refuses = () => {
          return false;
        };
        deliver(first, cancelOf(1));
      }

      await advance(60_000);
      expect(router.gauges().counts, moment).toMatchObject({
        answeringCalls: 0,
        bufferedBytes: 0,
        receivingTransfers: 0,
        reservedBytes: 0,
      });
      router[Symbol.dispose]();
    }
  });

  test('a transfer whose timer its clock refuses as a chunk comes keeps the timer it had, the refusal reported', async () => {
    const { advance, control, deliver, errors, router, settle, went } = createRefusing({
      limits: LIMITS,
    });
    router.registerResolver(unreached());
    deliver(first, openingOf(1));
    await advance(10_000);
    went();
    control.refuses = () => {
      return true;
    };
    deliver(first, chunkOf(1));
    await settle();
    expect(reportedOf(errors)).toEqual([[REFUSAL, first]]);
    control.refuses = () => {
      return false;
    };
    await advance(19_999);
    expect(went()).toEqual([]);
    await advance(1);
    expect(went()).toEqual([['failure', 1, ProtocolCode.TRANSFER_STALLED]]);
    router[Symbol.dispose]();
  });

  // spec 10.3: the call id is never free before its later end
  test("a call id whose reservation's timer its clock refuses stays reserved until its connection closes, and its call ends", async () => {
    const { advance, close, control, deliver, errors, router, settle, went } = createRefusing();
    const call = router.request(text.encode('now'), {
      options: { ...options, connectionHandle: first },
      procedure: echo,
    });
    const outcome = call.catch((reason: unknown) => {
      return reason;
    });

    await settle();
    control.refuses = () => {
      return true;
    };
    await advance(1_000);

    expect(await outcome).toBeInstanceOf(TimeoutError);
    expect(went()).toEqual([
      [EnvelopeKind.REQUEST, 2, 'now'],
      [EnvelopeKind.CANCEL, 2, undefined],
    ]);
    expect(reportedOf(errors)).toEqual([[REFUSAL, first]]);
    // past twice its five seconds by default
    await advance(10_000);
    deliver(first, resultOf(2));
    await settle();
    expect(router.gauges().counts['reservedCallIds']).toBe(1);
    expect(errors).toHaveLength(1);
    close(first);
    expect(router.gauges().counts['reservedCallIds']).toBe(0);
    router[Symbol.dispose]();
  });

  // spec 12.9: what comes late on it is known for late
  test('a call abandoned whose timer its clock refuses stays abandoned until its connection closes, its transfer ended', async () => {
    const { advance, close, control, deliver, errors, router, settle } = createRefusing({
      limits: LIMITS,
    });
    router.registerResolver(unreached());
    deliver(first, openingOf(1));
    await settle();
    control.refuses = () => {
      return true;
    };
    deliver(first, cancelOf(1));
    await advance(60_000);
    deliver(first, chunkOf(1));
    await settle();

    expect(reportedOf(errors)).toEqual([[REFUSAL, first]]);
    expect(router.gauges().counts).toMatchObject({
      abandonedCalls: 1,
      receivingTransfers: 0,
      reservedBytes: 0,
    });
    close(first);
    expect(router.gauges().counts['abandonedCalls']).toBe(0);
    router[Symbol.dispose]();
  });

  /** The opening of the result's transfer of TOTAL bytes on call id 2. */
  const resultOpening = (): Extract<OutgoingEnvelope, { kind: typeof EnvelopeKind.RESULT }> => {
    const header = { callId: 2, kind: EnvelopeKind.RESULT, total: TOTAL } as const;

    return {
      header,
      kind: EnvelopeKind.RESULT,
      payload: new Uint8Array(placement.openingBytesOf(header)),
    };
  };

  /** The chunks of TOTAL bytes on call id 2, past the first \`from\`. */
  const chunksFrom = (from: number): OutgoingEnvelope[] => {
    const full = LIMITS.chunkBytes - 16;

    return Array.from({ length: Math.ceil((TOTAL - from) / full) }, (_, index) => {
      const offset = from + index * full;
      const length = Math.min(full, TOTAL - offset);

      return {
        header: {
          callId: 2,
          isLast: offset + length === TOTAL,
          kind: EnvelopeKind.CHUNK,
          offset,
        },
        kind: EnvelopeKind.CHUNK,
        payload: new Uint8Array(length),
      };
    });
  };

  const always = (): boolean => {
    return true;
  };

  const never = (): boolean => {
    return false;
  };

  // spec 12.8: a call given no time, so no timer runs before its result's; one given some still ends
  // as its wait for the budget is refused
  test("a call whose timer its clock refuses as its result comes fails with the clock's error and is cancelled", async () => {
    for (const { moment, refusals, timeout = Infinity } of [
      { moment: 'opening', refusals: 1 },
      { moment: 'waiting', refusals: 0 },
      { moment: 'waiting', refusals: 0, timeout: 60_000 },
      { moment: 'admitted', refusals: 2 },
    ]) {
      const { control, deliver, errors, router, settle, went } = createRefusing({ limits: LIMITS });
      const isHeld = moment !== 'opening';

      router.registerResolver(unreached());

      if (isHeld) {
        deliver(first, openingOf(1));
        await settle();
        went();
      }

      const outcome = router
        .request(text.encode('all'), {
          options: { connectionHandle: first, timeout },
          procedure: echo,
        })
        .catch((reason: unknown) => {
          return reason;
        });

      await settle();

      if (moment === 'admitted') {
        deliver(first, resultOpening());
        await settle();
      }

      control.refuses = (delay) => {
        return delay === (moment === 'waiting' ? 15_000 : 30_000);
      };
      // the transfer that filled the budget goes, and the result's is admitted
      deliver(first, moment === 'admitted' ? cancelOf(1) : resultOpening());
      await settle();

      expect((await outcome) as Error, moment).toMatchObject({ message: REFUSAL });
      expect(went(), moment).toEqual([
        [EnvelopeKind.REQUEST, 2, 'all'],
        [EnvelopeKind.CANCEL, 2, undefined],
      ]);
      // the call id is reserved for as long as a transfer's inactivity, whose timer is refused too,
      // as the call abandoned's is
      expect(reportedOf(errors), moment).toEqual(
        Array.from({ length: refusals }, () => {
          return [REFUSAL, first];
        })
      );
      expect(router.gauges().counts, moment).toMatchObject({
        pendingCalls: 0,
        receivingTransfers: moment === 'waiting' ? 1 : 0,
      });
      router[Symbol.dispose]();
    }
  });

  /** A credit of one chunk behind the opening of the request's transfer of TOTAL bytes on call id 2. */
  const creditOfOneChunk = (): OutgoingEnvelope => {
    const header = { ...(requestOf(2).header as IRequestHeader), total: TOTAL };
    const creditEnd = placement.openingBytesOf(header) + LIMITS.chunkBytes - 16;

    return {
      header: { callId: 2, creditEnd, kind: EnvelopeKind.CREDIT },
      kind: EnvelopeKind.CREDIT,
    };
  };

  // spec 12.4, 12.8: its wait bounds it, half the inactivity
  test('a call whose result waits for the budget ends with that wait, whether a credit of its request sets a timer going or its clock refuses it', async () => {
    for (const { isCredited, refusals } of [
      { isCredited: false, refusals: 0 },
      { isCredited: true, refusals: 0 },
      // the credit's, and that of the chunk it lets go
      { isCredited: true, refusals: 2 },
    ]) {
      const { advance, control, deliver, errors, router, settle, went } = createRefusing({
        limits: LIMITS,
      });
      const name = JSON.stringify({ isCredited, refusals });
      let isSettled = false;

      router.registerResolver(unreached());
      deliver(first, openingOf(1));
      await settle();

      const outcome = router
        .request(new Uint8Array(TOTAL), {
          options: { connectionHandle: first, timeout: 60_000 },
          procedure: echo,
        })
        .catch((reason: unknown) => {
          return reason;
        });

      void outcome.then(() => {
        isSettled = true;
      });
      await settle();
      deliver(first, resultOpening());
      await advance(10_000);
      control.refuses = refusals === 0 ? never : always;

      if (isCredited) {
        deliver(first, creditOfOneChunk());
        await settle();
      }

      control.refuses = never;
      expect(reportedOf(errors), name).toEqual(
        Array.from({ length: refusals }, () => {
          return [REFUSAL, first];
        })
      );
      await advance(4_999);
      expect(isSettled, name).toBe(false);
      await advance(1);
      expect(isSettled, name).toBe(true);
      expect(await outcome, name).toMatchObject({ code: ProtocolCode.CAPACITY_EXCEEDED });
      expect(went().at(-1), name).toEqual([EnvelopeKind.CANCEL, 2, undefined]);
      router[Symbol.dispose]();
    }
  });

  // spec 12.8: whichever end of its transfers the call is, it waits on
  test('a call whose timer its clock refuses past its first keeps the timer it had, the refusal reported', async () => {
    for (const { due, moment, refusals } of [
      // its request credited one chunk, whose hand-off sets the timer going too
      { due: 30_000, moment: 'request credited', refusals: 2 },
      // its own timeout runs still, from its start
      { due: 60_000, moment: 'result opened', refusals: 1 },
      { due: 40_000, moment: 'result received', refusals: 1 },
      // its request credited as the result waited; the call abandoned's timer is refused too
      { due: 40_000, moment: 'result admitted', refusals: 2 },
    ]) {
      const { advance, control, deliver, errors, router, settle, went } = createRefusing({
        limits: LIMITS,
      });
      const isAdmitted = moment === 'result admitted';
      const isSending = isAdmitted || moment === 'request credited';

      if (isAdmitted) {
        router.registerResolver(unreached());
        deliver(first, openingOf(1));
        await settle();
      }

      const outcome = router
        .request(isSending ? new Uint8Array(TOTAL) : text.encode('all'), {
          options: { connectionHandle: first, timeout: 60_000 },
          procedure: echo,
        })
        .catch((reason: unknown) => {
          return reason;
        });
      let isSettled = false;

      void outcome.then(() => {
        isSettled = true;
      });
      const opening = resultOpening();
      const [chunk] = chunksFrom(opening.payload.length);
      let elapsed = 10_000;

      await settle();

      if (isAdmitted) {
        deliver(first, opening);
      }

      await advance(10_000);

      if (isAdmitted) {
        deliver(first, creditOfOneChunk());
        await settle();
      }

      if (moment === 'result received') {
        deliver(first, opening);
        await advance(10_000);
        elapsed += 10_000;
      }

      went();
      control.refuses = always;

      if (isAdmitted) {
        deliver(first, cancelOf(1));
      } else if (isSending) {
        deliver(first, creditOfOneChunk());
      } else {
        deliver(first, moment === 'result opened' ? opening : (chunk as OutgoingEnvelope));
      }

      await settle();
      expect(reportedOf(errors), moment).toEqual(
        Array.from({ length: refusals }, () => {
          return [REFUSAL, first];
        })
      );
      control.refuses = never;
      await advance(due - elapsed - 1);
      expect(isSettled, moment).toBe(false);
      await advance(1);
      expect(await outcome, moment).toBeInstanceOf(TimeoutError);
      expect(went().at(-1), moment).toEqual([EnvelopeKind.CANCEL, 2, undefined]);
      router[Symbol.dispose]();
    }
  });

  // spec 12.8: nothing of what came is lost to a clock that refuses every timer meanwhile
  test("a result comes whole though its clock refuses each timer behind its call's own", async () => {
    const { control, deliver, errors, router, settle } = createRefusing({ limits: LIMITS });
    const call = router.request(text.encode('all'), {
      options: { connectionHandle: first, timeout: 60_000 },
      procedure: echo,
    });
    const opening = resultOpening();
    const chunks = chunksFrom(opening.payload.length);

    await settle();
    control.refuses = always;

    for (const envelope of [opening, ...chunks]) {
      deliver(first, envelope);
      await settle();
    }

    expect((await call).payload).toHaveLength(TOTAL);
    // the opening's, each chunk's but the last, and its call id's reservation
    expect(errors).toHaveLength(chunks.length + 1);
    router[Symbol.dispose]();
  });

  test('a result that comes as its request goes and whose timer its clock refuses fails its call, which is cancelled', async () => {
    let answer: (() => void) | undefined;
    let isSettled = false;
    const thrown: unknown[] = [];
    const built = createRefusing({
      limits: LIMITS,
      members: {
        // handed over within the send, before its router is told the request went
        send: (message, connectionHandle) => {
          const sending = built.transport.send(message, connectionHandle);

          try {
            answer?.();
          } catch (reason) {
            thrown.push(reason);
          }

          answer = undefined;

          return sending;
        },
      },
    });
    const { control, deliver, router, settle, went } = built;

    answer = () => {
      control.refuses = always;
      deliver(first, resultOpening());
    };

    const outcome = router
      .request(text.encode('all'), {
        options: { connectionHandle: first, timeout: Infinity },
        procedure: echo,
      })
      .catch((reason: unknown) => {
        return reason;
      });

    void outcome.then(() => {
      isSettled = true;
    });
    await settle();
    expect(isSettled).toBe(true);
    expect(await outcome).toMatchObject({ message: REFUSAL });
    expect(thrown).toEqual([]);
    expect(went()).toEqual([
      [EnvelopeKind.REQUEST, 2, 'all'],
      [EnvelopeKind.CANCEL, 2, undefined],
    ]);
    expect(router.gauges().counts).toMatchObject({
      pendingCalls: 0,
      receivingTransfers: 0,
      reservedBytes: 0,
    });
    router[Symbol.dispose]();
  });

  /** Echo, answered with TOTAL bytes. */
  const answerWhole = (router: ReturnType<typeof createRouterServer>) => {
    router.registerResolver(
      Object.assign((request: IRequestResolverProps<Handle>) => {
        return router.respond({ payload: new Uint8Array(TOTAL) }, request);
      }, echo)
    );
  };

  test('a result whose timer its clock refuses is answered PROCEDURE_FAILED in its place, the refusal reported once', async () => {
    const { advance, control, deliver, errors, router, settle, went } = createRefusing({
      limits: LIMITS,
    });

    answerWhole(router);
    control.refuses = always;
    deliver(first, requestOf(1));
    await settle();

    expect(went()).toEqual([['failure', 1, ProtocolCode.PROCEDURE_FAILED]]);
    expect(reportedOf(errors)).toEqual([[REFUSAL, first]]);
    await advance(60_000);
    expect(went()).toEqual([]);
    expect(router.gauges().counts).toMatchObject({ answeringCalls: 0, sendingTransfers: 0 });
    router[Symbol.dispose]();
  });

  // spec 12.8
  test('a result whose timer its clock refuses at a credit keeps the timer it had, the refusal reported', async () => {
    const { advance, control, deliver, errors, router, settle, went } = createRefusing({
      limits: LIMITS,
    });

    answerWhole(router);
    deliver(first, requestOf(1));
    await advance(10_000);
    expect(went()).toHaveLength(1);
    control.refuses = always;
    // one chunk's worth, whose hand-off sets the timer going too
    deliver(first, {
      header: {
        callId: 1,
        creditEnd: resultOpening().payload.length + LIMITS.chunkBytes - 16,
        kind: EnvelopeKind.CREDIT,
      },
      kind: EnvelopeKind.CREDIT,
    });
    await settle();
    expect(went()).toEqual([[EnvelopeKind.CHUNK, 1, expect.any(String)]]);
    expect(reportedOf(errors)).toEqual([
      [REFUSAL, first],
      [REFUSAL, first],
    ]);
    control.refuses = never;
    await advance(19_999);
    expect(went()).toEqual([]);
    await advance(1);
    expect(went()).toEqual([['failure', 1, ProtocolCode.TRANSFER_STALLED]]);
    router[Symbol.dispose]();
  });

  // spec 9.0: what this side throws of its own, in a turn nothing waits on
  test('what a transport throws once a credential resolved fails its call and is reported', async () => {
    const { elsewhere, errors, router, settle, went } = createRefusing({
      members: {
        isTwoWay: () => {
          throw new Error('no way back');
        },
      },
    });

    router.registerResolver(notifying(router));
    elsewhere(1, 'ada:61000');
    await settle();

    expect(went()).toEqual([['failure', 1, ProtocolCode.PROCEDURE_FAILED]]);
    expect(reportedOf(errors)).toEqual([['no way back', first]]);
    router[Symbol.dispose]();
  });

  const broken = (): never => {
    throw new Error('the transport broke');
  };

  /** A client's router whose transport throws as it is asked `member`, and what it sent. */
  const clientBroken = (member: string) => {
    const { client, open, sent } = createPipedTransports({ connectionHandle: second });
    const router = createRouterClient(
      // * isSecure throws as it is read, carries as it is called
      Object.create(client, {
        [member]: member === 'isSecure' ? { get: broken } : { value: broken },
      }) as typeof client
    );

    open();

    return { router, sent: sent.client };
  };

  // spec 9.0, 9.11, 14.3: asked before the call's resolver is known, and of a relay's leg B
  test("what a transport throws as it is asked of a procedure or of a relay's target fails its call and is reported", async () => {
    for (const { credential, isClient, isRelayed, member, procedure } of [
      { isRelayed: false, member: 'takesProcedure', procedure: echo },
      // a procedure none answers, its service's others asked of
      {
        isRelayed: false,
        member: 'takesProcedure',
        procedure: { ...echo, procedureId: echo.procedureId + 900 },
      },
      { isRelayed: true, member: 'isTwoWay', procedure: echo },
      { credential: ELSEWHERE, isRelayed: true, member: 'carriesCredential', procedure: echo },
      { credential: ELSEWHERE, isRelayed: true, member: 'isSecure', procedure: echo },
      // the target a client's router
      {
        credential: ELSEWHERE,
        isClient: true,
        isRelayed: true,
        member: 'carries',
        procedure: echo,
      },
      {
        credential: ELSEWHERE,
        isClient: true,
        isRelayed: true,
        member: 'isSecure',
        procedure: echo,
      },
    ] as const) {
      const { carry, deliver, errors, open, router, settle, went } = createRefusing({
        members: isClient === true ? {} : { [member]: broken },
        relay: { beforeRoute: always },
      });

      open(second);
      router.registerResolver(unreached());

      const { destinationId } = router.registerDestination(
        isClient === true ? clientBroken(member).router : { connectionHandle: second },
        { audience: AUDIENCE }
      );

      const envelope = requestOf(1, {
        ...(credential === undefined ? {} : { credential }),
        ...(isRelayed ? { destinationId } : {}),
        procedure,
      });

      if (credential === undefined) {
        deliver(first, envelope);
      } else {
        carry(first, { credential: 'ada:61000', envelope });
      }

      await settle();

      const label = `${member} of ${String(procedure.procedureId)}, a client's ${String(isClient === true)}`;

      expect(went(), label).toEqual([['failure', 1, ProtocolCode.PROCEDURE_FAILED]]);
      expect(reportedOf(errors), label).toEqual([['the transport broke', first]]);
      expect(router.gauges().counts['answeringCalls'], label).toBe(0);
      router[Symbol.dispose]();
    }
  });

  // spec 9.0, 14.3: step 5 judges a bearer credential alone, and what carries it an ELSEWHERE alone
  test("a relayed request crosses though its target's transport throws as it is asked what that request does not need", async () => {
    for (const { isClient, isToken, member } of [
      { isClient: false, isToken: false, member: 'carriesCredential' },
      { isClient: false, isToken: false, member: 'isSecure' },
      { isClient: false, isToken: true, member: 'carriesCredential' },
      { isClient: true, isToken: false, member: 'carries' },
      { isClient: true, isToken: false, member: 'isSecure' },
      { isClient: true, isToken: true, member: 'carries' },
    ] as const) {
      const { carry, clock, errors, open, router, sent, settle } = createRefusing({
        members: isClient ? {} : { [member]: broken },
        relay: { beforeRoute: always },
      });
      const client = isClient ? clientBroken(member) : undefined;

      open(second);

      const { destinationId } = router.registerDestination(
        client?.router ?? { connectionHandle: second },
        { audience: AUDIENCE }
      );
      const token = jwtOf(clock.Date.now() / 1_000 + 60);

      carry(first, {
        credential: 'ada:61000',
        envelope: requestOf(1, {
          ...(isToken ? { credential: { scheme: CredentialScheme.JWT, token } } : {}),
          destinationId,
          procedure: echo,
        }),
      });
      // a token is verified off the event loop: what goes, or answers in its place, is waited for
      await untilHolds(() => {
        return sent.length + (client?.sent.length ?? 0) > 0;
      });
      await settle();

      const label = `${member}, ${isToken ? 'a JWT' : 'no credential'}`;

      expect(answersOf(sent), label).toEqual(
        isClient ? [] : [[second, EnvelopeKind.REQUEST, 2, '']]
      );
      expect(client?.sent.length, label).toBe(isClient ? 1 : undefined);
      expect(reportedOf(errors), label).toEqual([]);
      router[Symbol.dispose]();
    }
  });

  // debugging 9.3, 9.6: the call started, so what refuses it ends it, and is counted
  test("a server's own call whose transport throws as it is asked what the call needs fails with that throw, counted an error and reported nowhere", async () => {
    const carried = { carried: 'ada:61000', scheme: CredentialScheme.ELSEWHERE } as const;
    const token = { scheme: CredentialScheme.JWT, token: 'a.b.c' } as const;
    const none = { scheme: CredentialScheme.NONE } as const;

    for (const { carries = true, credential, ending, member } of [
      { credential: none, member: 'carriesCredential' },
      { credential: none, member: 'isSecure' },
      { credential: token, member: 'carriesCredential' },
      { credential: token, ending: 'error', member: 'isSecure' },
      { credential: carried, ending: 'error', member: 'carriesCredential' },
      { credential: carried, ending: 'error', member: 'isSecure' },
      // refused already, so asked no more
      { carries: false, credential: carried, ending: 'failure', member: 'isSecure' },
    ] as readonly {
      carries?: boolean;
      credential: RequestCredential;
      ending?: 'error' | 'failure';
      member: 'carriesCredential' | 'isSecure';
    }[]) {
      const metricsRegistry = createMetricsRegistry();
      const { errors, router, settle, went } = createRefusing({
        members: {
          carriesCredential: () => {
            return carries;
          },
          isSecure: () => {
            return true;
          },
          [member]: broken,
        },
        metricsRegistry,
      });
      const outcome = router
        .request(text.encode('x'), {
          options: { connectionHandle: first, credential, timeout: Infinity },
          procedure: echo,
          series: router.declareRequester(echo),
        })
        .catch((reason: unknown) => {
          return reason;
        });
      const status = ending === 'failure' ? 'DESTINATION_UNREACHABLE' : 'error';
      const label = `${member}, scheme ${String(credential.scheme)}`;

      await settle();
      expect(went(), label).toEqual(ending === undefined ? [[EnvelopeKind.REQUEST, 2, 'x']] : []);
      expect(reportedOf(errors), label).toEqual([]);
      expect(
        countedOf(metricsRegistry).filter((line) => {
          return line.startsWith('bead_client_call_handled');
        }),
        label
      ).toEqual(
        ending === undefined
          ? []
          : [
              `bead_client_call_handled_total{rpc_method="2/echo",error_type="${status}",rpc_status_code="${status}"} 1`,
            ]
      );

      if (ending !== undefined) {
        expect(await outcome, label).toMatchObject(
          ending === 'error'
            ? { message: 'the transport broke' }
            : { code: ProtocolCode.DESTINATION_UNREACHABLE }
        );
      }

      router[Symbol.dispose]();
    }
  });
});

test("a listener's panic is reported and the transport goes on", async () => {
  const memory = createMemoryTransportServer();
  using server = createRouterServer(memory);
  await using transport = createMemoryTransportClient();
  using client = createRouterClient(transport);
  const caller = createServiceManager(client);
  const reported = Promise.withResolvers<{ error: Error; connectionHandle: Handle | undefined }>();
  const routerReports: unknown[] = [];
  const broken = new Error('this listener breaks, on purpose');

  createServiceManager(server).getRequestResolver(echo, { serializer: answering })(
    (request, response) => {
      return response(request.payload);
    }
  );
  memory.on('message', () => {
    throw broken;
  });
  memory.on('error', (error, connectionHandle) => {
    reported.resolve({ error, connectionHandle });
  });
  server.on('error', (error) => {
    routerReports.push(error);
  });
  await memory.start();

  try {
    await transport.connect({ server: memory });
    await expect(caller.getRequest(echo, { serializer: asking })('hi')).resolves.toBe('hi');

    const failure = await reported.promise;

    expect(failure.error).toBe(broken);
    expect(failure.connectionHandle).toBe('type=MEMORY;ip=local;ordinal=1');
    expect(routerReports).toEqual([]);
  } finally {
    await transport.disconnect();
    await memory.stop();
  }
});

test('a client and a server ask, answer, subscribe, notify, unsubscribe and command each other over a link', async () => {
  const memory = createMemoryTransportServer();
  const serverRouter = createRouterServer(memory, {
    sessionTokenOf: () => {
      return TOKEN;
    },
  });
  const serverServices = createServiceManager(serverRouter);
  await memory.start();
  const clientTransport = createMemoryTransportClient();
  using clientRouter = createRouterClient(clientTransport);
  const clientServices = createServiceManager(clientRouter);
  const told: unknown[] = [];

  clientRouter.on('debug', ({ direction, header }) => {
    told.push([direction, header.kind, header.callId, header.credentialScheme]);
  });

  try {
    const asked = Promise.withResolvers<Handle>();

    serverServices.getRequestResolver(echo, { serializer: answering })((request, response) => {
      asked.resolve(request.connectionHandle);

      return response(request.payload.toUpperCase());
    });
    const newsResolver = serverServices.getNotificationResolver(news, {
      serializer: answering,
    })(async (_request, response) => {
      await response(String(response.registerNotification()));
      // the state as it is now, right behind the answer
      await newsResolver.notify('first');
    });

    serverServices.getRequestResolver(unsubscribeProcedure, { serializer: answering })(
      (request, response) => {
        return response(
          String(
            serverRouter.unsubscribe({
              callId: Number(request.payload),
              connectionHandle: request.connectionHandle,
            })
          )
        );
      }
    );

    const ping = { ...echo, procedureId: 40, procedureName: 'ping' };

    clientServices.getCommandResolver(ping, { serializer: answering })((_request, response) => {
      return response('pong');
    });

    await clientTransport.connect({ server: memory });

    // the client asks, the server answers, announcing the session it gives
    await expect(clientServices.getRequest(echo, { serializer: asking })('hi')).resolves.toBe('HI');
    expect(clientRouter.sessionToken).toBe(TOKEN);

    // the client subscribes, the server notifies it: right behind the answer, and after
    const heard: string[] = [];
    const unsubscribe = clientServices.getRequest(unsubscribeProcedure, {
      serializer: asking,
    });
    const unsubscribed: string[] = [];
    const notification = clientServices.getNotification(news, {
      serializer: asking,
      unsubscribe: async (callId, response) => {
        unsubscribed.push(`${String(callId)} ${response} ${await unsubscribe(String(callId))}`);
      },
    });
    const registration = await notification('subscribe', (payload) => {
      heard.push(payload);
    });

    await newsResolver.notify('flash');
    await expect
      .poll(() => {
        return heard;
      })
      .toEqual(['first', 'flash']);

    // the server asks the client, naming its connection, on an even call id
    await expect(
      serverServices.getCommand(ping, { serializer: asking }).to(await asked.promise)('ping')
    ).resolves.toBe('pong');

    // unsubscribed at the server, by the call id that subscribed, by the time it is taken away
    await registration.unregister();

    expect(unsubscribed).toEqual(['3 3 true']);
    expect(serverRouter.notifications.subscriptions()).toEqual([]);
    expect(told).toContainEqual(['rx', EnvelopeKind.REQUEST, 2, undefined]);
    // announced once, on the first answer
    expect(
      told.filter((entry) => {
        return (entry as unknown[])[3] !== undefined;
      })
    ).toEqual([['rx', EnvelopeKind.RESULT, 1, CredentialScheme.OPAQUE]]);

    // a subscription again, which the connection takes away with it
    const dropped: unknown[] = [];

    clientServices.on('dropped', (procedure) => {
      dropped.push(procedure);
    });
    await notification('subscribe', () => {
      return undefined;
    });
    await clientTransport.disconnect();

    expect(dropped).toEqual([news]);
    await expect
      .poll(() => {
        return serverRouter.notifications.subscriptions();
      })
      .toEqual([]);
  } finally {
    await clientTransport[Symbol.asyncDispose]();
    serverRouter[Symbol.dispose]();
    await serverRouter.transport.stop();
  }
});
