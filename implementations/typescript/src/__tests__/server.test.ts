import { once } from 'node:events';
import { noop } from '../runtime/noop';
import { createServer as createHTTP, type IncomingMessage, request } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, test } from '@playwright/test';
import { WebSocketServer } from 'ws';
import { InteropProcedures } from '../../interop/generated/interop_bead';
import { offerInterop } from '../../interop/handlers';
import { createClient } from '../client';
import { createHTTPClient } from '../http/http-client';
import { createRouterServer } from '../router/router-server';
import { FILTERED_DATA_OF } from '../router/server-constants';
import { createSessionManager } from '../credentials/session-manager';
import { notificationsOf, timersOf } from '../router/__tests__/server-fixtures';
import { CredentialScheme, EnvelopeKind } from '../envelope/constants';
import { bytesOf, readEnvelope } from '../envelope/envelope';
import { toSessionToken } from '../envelope/identifiers';
import { createServiceManager } from '../service/service-manager';
import type {
  IRouterServerOptions,
  ISessionManager,
  SESSION_MANAGER_EVENTS,
} from '../router/server-types';
import type { Credential, Envelope, IProcedure, IServiceManagerOptions } from '../router/types';
import {
  callOf,
  createActingServer,
  ECHO,
  heardBy,
  ITS_OWN,
  NEXT_ONE,
  outcomeOf,
  requestOf,
  resultOf,
  thrownBy,
  UNANSWERED,
  UNCLEARED,
  UNSENT,
} from '../router/__tests__/acting';
import { callIdsOf, envelopeOf } from '../router/__tests__/fixtures';
import { type IClock, LONGEST_TIMER, PLATFORM_CLOCK } from '../runtime/clock';
import {
  createTestClock,
  delaysOn,
  duesOn,
  tcpSocketsClosed,
} from '../transport/__tests__/fixtures';
import { heldStartOf } from '../broker/__tests__/held-adapter';
import type {
  ITransportServerConnection,
  ITransportServerRefusal,
  TransportServerConnectionHandle,
} from '../transport/server-types';
import { createMemoryTransportClient } from '../memory/memory-transport-client';
import { createHTTPTransportServer } from '../http/http-transport-server';
import { createMemoryTransportServer } from '../memory/memory-transport-server';
import { createWebSocketTransportServer } from '../websocket/websocket-transport-server';
import { createEmitter } from '../runtime/emitter';
import { createBrokerParticipant } from '../broker/broker-participant';
import { ProgrammerError } from '../transport/errors';
import { nextTask } from '../runtime/later-task';
import { createMemoryBroker } from '../broker/memory-broker';
import type { ITransportMessage } from '../transport/types';
import {
  CLIENT_FAILURES,
  createServer,
  DisconnectError,
  ProtocolCode,
  requireCredential,
  shareLegBSession,
  TimeoutError,
  type IServer,
  type IServerOptions,
  type IServerTransportLike,
} from '../server';
import type { IServerLayers, IServerLayersInternal } from '../server-types';
import { createHTTPServer } from '../http/http-server';
import { createWebSocketServer } from '../websocket/websocket-server';
import { createWorkerServer } from '../worker/worker-server';

// helpers

type Handle = TransportServerConnectionHandle;

/** `layers` as `createServer` takes them, with the builders its public type leaves out. */
const layersOf = <Transport extends IServerTransportLike>(
  layers: IServerLayersInternal<Transport>
): IServerLayers<Transport> => {
  return layers;
};

const first: Handle = 'type=WS;ip=127.0.0.1;port=50001;ordinal=1';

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

const openSession: IProcedure = {
  procedureId: 1,
  procedureName: 'openSession',
  serviceId: 1,
  serviceRevision: 1,
};
const echo: IProcedure = {
  procedureId: 2,
  procedureName: 'echo',
  serviceId: 1,
  serviceRevision: 1,
};
const greet: IProcedure = {
  procedureId: 30,
  procedureName: 'greet',
  serviceId: 1,
  serviceRevision: 1,
};

/**
 * A transport server that records what it sends and closes, and hands on what a test delivers, on
 * the clock it is given: the platform's by default.
 */
const createScriptedTransport = ({
  clock = PLATFORM_CLOCK,
}: { clock?: IClock | undefined } = {}) => {
  const emitter = createEmitter<{
    close: [wasClean: boolean, connectionHandle: Handle];
    connection: [connection: ITransportServerConnection, connectionHandle: Handle];
    listen: [isHeld: boolean, connectionHandle: Handle];
    message: [message: ITransportMessage, connectionHandle: Handle];
  }>();
  const sent: { connectionHandle: Handle; envelope: Envelope | undefined }[] = [];
  // the client's call ids, odd, one after the other
  const nextCallId = callIdsOf('client');
  const closed: Handle[] = [];
  const control = {
    closeError: undefined as Error | undefined,
    /** What a close waits on before it settles, when set. */
    closeHold: undefined as Promise<void> | undefined,
    /** What a close resolves to: `false` for a connection the transport no longer holds. */
    closeResult: true,
    stops: 0,
  };

  const transport: IServerTransportLike = {
    clock,
    off: emitter.off,
    on: emitter.on,
    close: async (connectionHandle) => {
      closed.push(connectionHandle);
      await control.closeHold;

      if (control.closeError !== undefined) {
        throw control.closeError;
      }

      return control.closeResult;
    },
    pause: noop,
    resume: noop,
    send: ({ data }, connectionHandle) => {
      sent.push({
        connectionHandle,
        envelope: readEnvelope(bytesOf(data), {
          failures: CLIENT_FAILURES,
          maximumEnvelopeBytes: Number.MAX_SAFE_INTEGER,
        }),
      });

      return Promise.resolve();
    },
    stop: () => {
      control.stops += 1;

      return Promise.resolve();
    },
  };

  /**
   * A request for `procedure` from `connectionHandle`, on the next of the client's call ids,
   * presenting `credential`; one that opens a subscription when `opensSubscription` says so.
   */
  const ask = (
    connectionHandle: Handle,
    {
      credential,
      opensSubscription,
      procedure,
    }: { credential?: Credential; opensSubscription?: true; procedure: IProcedure }
  ) => {
    emitter.emit(
      'message',
      {
        data: envelopeOf({
          header: {
            callId: nextCallId(),
            credential,
            kind: EnvelopeKind.REQUEST,
            opensSubscription,
            procedureId: procedure.procedureId,
            serviceId: procedure.serviceId,
          },
          kind: EnvelopeKind.REQUEST,
          payload: text.encode('hi'),
        }),
      },
      connectionHandle
    );
  };

  const open = (connectionHandle: Handle) => {
    emitter.emit('connection', { request: {}, socket: {} }, connectionHandle);
  };

  /** A listen held on `connectionHandle`, as an HTTP transport tells it, or its end. */
  const listen = (connectionHandle: Handle, isHeld: boolean) => {
    emitter.emit('listen', isHeld, connectionHandle);
  };

  return { ask, closed, control, emitter, listen, open, sent, transport };
};

/**
 * A server whose `openSession` stores a session with `timeouts`, whose `echo` needs one, and whose
 * `greet` needs none.
 */
const createSessionServer = (
  timeouts: { connectionInactivityTimeout: number; sessionInactivityTimeout: number },
  options?: IServerOptions
) => {
  const scripted = createScriptedTransport({ clock: options?.clock });
  const server = createServer({ transport: scripted.transport }, options);

  server.services.getRequestResolver(openSession, { serializer: text })((request, response) => {
    const session = server.sessions.set({
      ...server.sessions.create(request.connectionHandle),
      ...timeouts,
    });

    return response(session.sessionToken ?? '');
  });
  server.services.getRequestResolver(echo, {
    beforeRequest: server.requireSession,
    serializer: text,
  })((request, response) => {
    return response(request.payload);
  });
  server.services.getRequestResolver(greet, { serializer: text })((request, response) => {
    return response(request.payload);
  });

  return { ...scripted, server };
};

const forever = { connectionInactivityTimeout: Infinity, sessionInactivityTimeout: Infinity };

/** What `run` gives, and how many structured clones were made meanwhile. */
const countingClones = async <Result>(
  run: () => Promise<Result>
): Promise<{ clones: number; result: Result }> => {
  const { structuredClone: clone } = globalThis;
  let clones = 0;

  globalThis.structuredClone = (value, cloneOptions) => {
    clones += 1;

    return clone(value, cloneOptions);
  };

  try {
    const result = await run();

    return { clones, result };
  } finally {
    globalThis.structuredClone = clone;
  }
};

/** A procedure nobody answers: a request for it passes no `beforeRequest`. */
const unknown: IProcedure = { ...echo, procedureId: 99, procedureName: 'unknown' };

/** The delays of the timers armed on `clock`, in the order they were armed. */
const delaysArmed = (clock: ReturnType<typeof createTestClock>) => {
  return clock.armed.map(({ delay }) => {
    return delay;
  });
};

/**
 * `clock`, which refuses to arm a timer of `delay` milliseconds with `refusal` while `isRefusing`:
 * the test clock patched in place, so what lists its timers lists what it armed.
 */
const refuseOn = (clock: ReturnType<typeof createTestClock>, delay: number) => {
  const { setTimeout: arm } = clock;
  const control = { isRefusing: false, refusal: new Error(`the clock refuses ${String(delay)}`) };

  clock.setTimeout = (callback, given) => {
    if (control.isRefusing && given === delay) {
      throw control.refusal;
    }

    return arm(callback, given);
  };

  return control;
};

/** What the server's router reports from now on: each error, and the connection it names. */
const recordReports = (server: Pick<IServer, 'router'>) => {
  const reports: [Error, string | undefined][] = [];

  server.router.on('error', (error, connectionHandle) => {
    reports.push([error, connectionHandle]);
  });

  return reports;
};

/**
 * Asks `greet` over `connectionHandle`, and waits for its answer: what was queued before it, a
 * report or a close, has run.
 */
const answered = async (
  { ask, sent }: Pick<ReturnType<typeof createScriptedTransport>, 'ask' | 'sent'>,
  connectionHandle: Handle
) => {
  const before = sent.length;

  ask(connectionHandle, { procedure: greet });
  await expect
    .poll(() => {
      return sent.slice(before).map(({ connectionHandle: to, envelope }) => {
        return [to, envelope?.kind];
      });
    })
    .toEqual([[connectionHandle, EnvelopeKind.RESULT]]);
};

// definition

test.describe('createServer', () => {
  test('keeps a session per connection, its token drawn as it is first stored', async () => {
    const { open, transport } = createScriptedTransport();
    await using server = createServer({ transport }, { connectionInactivityTimeout: Infinity });
    const sessions = server.sessions;

    open(first);
    expect(sessions.has(first)).toBe(false);

    const stored = sessions.set({ ...sessions.create(first), data: { name: 'ada' } });

    expect(stored.sessionToken).toBeDefined();
    expect(sessions.has(first)).toBe(true);
    expect(sessions.get(first)?.data).toEqual({ name: 'ada' });
    expect(sessions.connectionHandles()).toEqual([first]);
    expect(sessions.delete(first)).toBe(true);
    expect(sessions.has(first)).toBe(false);
    expect(sessions.delete(first)).toBe(false);
  });

  test('gauges each layer and passes a server that keeps nothing it should not', async () => {
    const { open, transport } = createScriptedTransport();
    await using server = createServer({ transport }, { connectionInactivityTimeout: Infinity });

    open(first);
    expect(server.gauges().router.orphans).toBe(0);
    expect(server.health().status).toBe('pass');
  });

  test('set refuses a timeout spec 1.4 does not hold as it is made, and stores nothing', async () => {
    const { open, transport } = createScriptedTransport();
    await using server = createServer({ transport }, { connectionInactivityTimeout: Infinity });
    const sessions = server.sessions;

    open(first);

    for (const timeouts of [
      { connectionInactivityTimeout: 0 },
      { sessionInactivityTimeout: 2_147_483_648 },
    ]) {
      expect(() => {
        sessions.set({ ...sessions.create(first), ...timeouts });
      }).toThrow(/an inactivity timeout is a number of milliseconds from 1 to 2147483647/);
    }

    expect(sessions.has(first)).toBe(false);
    sessions.set(sessions.create(first));
    expect(sessions.has(first)).toBe(true);
  });

  test("takes a supplied manager's token and data in separate expiry-aware reads", async () => {
    const { ask, open, sent, transport } = createScriptedTransport();
    const inner = createSessionManager();
    const reads: [string, number][] = [];
    let nextRead = 999;
    let expires = false;
    const expireOnRead = (member: string, connectionHandle: Handle) => {
      if (expires) {
        const now = nextRead++;

        reads.push([member, now]);

        if (now >= 1000) {
          inner.delete(connectionHandle);
        }
      }
    };
    const sessions: typeof inner = {
      ...inner,
      get: (connectionHandle) => {
        expireOnRead('get', connectionHandle);

        return inner.get(connectionHandle);
      },
      sessionTokenOf: (connectionHandle) => {
        expireOnRead('sessionTokenOf', connectionHandle);

        return inner.sessionTokenOf(connectionHandle);
      },
    };
    await using server = createServer({
      sessions: () => {
        return sessions;
      },
      transport,
    });
    const seen: unknown[] = [];
    const answered = Promise.withResolvers<void>();

    server.services.getRequestResolver(echo, {
      beforeRequest: server.requireSession,
      serializer: text,
    })((request, response) => {
      seen.push(request.session);
      answered.resolve();

      return response(request.payload);
    });
    open(first);
    inner.set({ ...inner.create(first), data: { role: 'member' } });
    expires = true;
    ask(first, { procedure: echo });
    await answered.promise;
    await expect
      .poll(() => {
        return sent.length;
      })
      .toBe(1);

    expect(reads.slice(0, 2)).toEqual([
      ['sessionTokenOf', 999],
      ['get', 1000],
    ]);
    expect(seen).toEqual([{ data: undefined }]);
    expect(inner.get(first)).toBeUndefined();
    expect(sent[0]?.envelope?.kind).toBe(EnvelopeKind.RESULT);
    ask(first, { procedure: echo });
    await expect
      .poll(() => {
        return sent.length;
      })
      .toBe(2);
    expect(seen).toHaveLength(1);
    expect(sent[1]?.envelope).toMatchObject({
      kind: EnvelopeKind.FAILURE,
      failure: { code: ProtocolCode.SESSION_REQUIRED },
    });
  });

  test("builds each layer on the one under it, the router with the sessions' tokens", async () => {
    const { open, transport } = createScriptedTransport();
    const built: unknown[] = [];
    const sessions = createSessionManager();
    let builtRouter: unknown;
    let routerOptions: IRouterServerOptions | undefined;
    let servicesOptions: IServiceManagerOptions<Handle> | undefined;

    await using server = createServer(
      layersOf({
        router: (below, options) => {
          const router = createRouterServer(below, options);

          built.push(['router', below === transport]);
          builtRouter = router;
          routerOptions = options;

          return router;
        },
        services: (below, options) => {
          built.push(['services', below === builtRouter]);
          servicesOptions = options;

          return createServiceManager(below, options);
        },
        sessions: () => {
          built.push(['sessions']);

          return sessions;
        },
        transport,
      }),
      { closeOnCommandTimeout: true, limits: { maximumPayloadBytes: 8 } }
    );

    expect(built).toEqual([['sessions'], ['router', true], ['services', true]]);
    // the router is built with the server's limits, and relays a credential it forwards alone
    // unless told; the admissions a relay is given are the server's members
    expect(routerOptions?.limits).toEqual({ maximumPayloadBytes: 8 });
    expect(routerOptions?.relay).toEqual({ beforeRoute: server.requireCredential });
    expect([server.requireCredential, server.shareLegBSession]).toEqual([
      requireCredential,
      shareLegBSession,
    ]);
    expect(server.router).toBe(builtRouter);
    expect(server.sessions).toBe(sessions);
    expect(server.transport).toBe(transport);

    // the router reads each connection's token from the sessions; the services close through the server
    open(first);
    sessions.set({
      ...sessions.create(first),
      sessionToken: toSessionToken(new Uint8Array(16).fill(4)),
    });

    expect(routerOptions?.sessionTokenOf?.(first)).toBe(toSessionToken(new Uint8Array(16).fill(4)));
    expect(servicesOptions?.closeConnection).toBeInstanceOf(Function);
    expect(servicesOptions?.defaults).toEqual({ closeOnTimeout: true });
  });

  test('a session is made by a request, and its connection learns the token once', async () => {
    const { ask, sent, server: sessionServer } = createSessionServer(forever);

    await using server = sessionServer;

    // without a session, only the procedure that opens one answers
    ask(first, { procedure: echo });
    ask(first, { procedure: openSession });
    await sleep(0);
    ask(first, { procedure: echo });
    await sleep(0);

    const sessionToken = server.sessions.sessionTokenOf(first);

    expect(sessionToken).toBeDefined();
    expect(
      sent.map(({ envelope }) => {
        return envelope?.kind === EnvelopeKind.FAILURE
          ? [envelope.header, envelope.failure.code]
          : [
              envelope?.header,
              text.decode(
                envelope !== undefined && 'payload' in envelope
                  ? envelope.payload
                  : new Uint8Array(0)
              ),
            ];
      })
    ).toEqual([
      [{ callId: 1, kind: EnvelopeKind.FAILURE }, ProtocolCode.SESSION_REQUIRED],
      [
        {
          callId: 3,
          credential: { scheme: CredentialScheme.OPAQUE, token: sessionToken },
          kind: EnvelopeKind.RESULT,
        },
        sessionToken,
      ],
      [{ callId: 5, kind: EnvelopeKind.RESULT }, 'hi'],
    ]);
  });

  test('the end of a session is announced on the next answer, and a session replaced is announced', async () => {
    const { ask, sent, server: sessionServer } = createSessionServer(forever);
    const closeSession: IProcedure = { ...echo, procedureId: 3, procedureName: 'closeSession' };

    await using server = sessionServer;

    server.services.getRequestResolver(closeSession, { serializer: text })((request, response) => {
      // deleted before it answers, so its answer announces the end
      server.sessions.delete(request.connectionHandle);

      return response('bye');
    });

    ask(first, { procedure: openSession });
    await sleep(0);

    const opened = server.sessions.sessionTokenOf(first);

    ask(first, { procedure: openSession });
    await sleep(0);

    const replaced = server.sessions.sessionTokenOf(first);

    ask(first, { procedure: closeSession });
    ask(first, { procedure: echo });
    await sleep(0);

    expect(replaced).not.toBe(opened);
    expect(
      sent.map(({ envelope }) => {
        const header = envelope?.header as { credential?: unknown } | undefined;

        return header !== undefined && 'credential' in header ? header.credential : 'none';
      })
    ).toEqual([
      { scheme: CredentialScheme.OPAQUE, token: opened },
      { scheme: CredentialScheme.OPAQUE, token: replaced },
      { scheme: CredentialScheme.NONE },
      'none',
    ]);
  });

  test("requireSession refuses a call in none with SESSION_REQUIRED, testing the call's session, never its connection's", async () => {
    const { open, transport } = createScriptedTransport();

    await using server = createServer({ transport });

    open(first);

    expect(server.requireSession({})).toBe(false);
    expect(server.requireSession.refusal).toEqual({
      ...server.router.failures.sessionRequired,
      detail: 'the call runs in no session',
    });

    server.sessions.set({ ...server.sessions.create(first), ...forever });

    // the connection's session is no call's until the call resolves to it
    expect(server.requireSession({ session: undefined })).toBe(false);
    expect(server.requireSession({ session: Object.freeze({ data: undefined }) })).toBe(true);
  });

  test('each message is activity: a connection that speaks keeps going, a silent one is closed', async () => {
    const clock = createTestClock();
    const {
      ask,
      closed,
      emitter,
      server: sessionServer,
    } = createSessionServer(
      { connectionInactivityTimeout: 80, sessionInactivityTimeout: Infinity },
      { clock }
    );

    await using server = sessionServer;

    ask(first, { procedure: openSession });
    await sleep(0);

    // requests for a procedure nobody answers, and a message that is not an envelope: activity all
    // the same, each stopping the connection's timer and setting another going
    for (let count = 0; count < 3; count += 1) {
      if (count === 1) {
        emitter.emit('message', { data: Uint8Array.of(0x0a, 0x02) }, first);
      } else {
        ask(first, { procedure: unknown });
      }

      await sleep(0);
    }

    expect(delaysArmed(clock)).toEqual([80, 80, 80, 80]);
    expect(delaysOn(clock)).toEqual([80]);
    expect(closed).toEqual([]);
    expect(server.sessions.has(first)).toBe(true);

    // silent past the last
    clock.tick(80);

    expect(closed).toEqual([first]);
  });

  test('a session unused past its timeout ends, and its connection stays', async () => {
    const clock = createTestClock();
    const {
      ask,
      closed,
      server: sessionServer,
    } = createSessionServer(
      { connectionInactivityTimeout: Infinity, sessionInactivityTimeout: 40 },
      { clock }
    );

    await using server = sessionServer;

    ask(first, { procedure: openSession });
    await sleep(0);

    expect(server.sessions.has(first)).toBe(true);
    expect(delaysOn(clock)).toEqual([40]);

    clock.tick(40);
    await sleep(0);

    // no timer left to close the connection
    expect(server.sessions.has(first)).toBe(false);
    expect(delaysOn(clock)).toEqual([]);
    expect(closed).toEqual([]);
  });

  test("a session that ended leaves its connection the server's own timeout, counted from its end", async () => {
    const clock = createTestClock();
    const {
      ask,
      closed,
      server: sessionServer,
    } = createSessionServer(
      { connectionInactivityTimeout: 100, sessionInactivityTimeout: 30 },
      { clock, connectionInactivityTimeout: 60 }
    );

    await using server = sessionServer;

    ask(first, { procedure: openSession });
    await sleep(0);

    expect(delaysOn(clock)).toEqual([30, 100]);

    // the session's own: it ends, and the connection waits the server's timeout from there, not
    // the session's
    clock.tick(30);
    await sleep(0);

    expect(server.sessions.has(first)).toBe(false);
    expect(closed).toEqual([]);
    expect(delaysOn(clock)).toEqual([60]);

    clock.tick(59);

    expect(closed).toEqual([]);

    clock.tick(1);

    expect(closed).toEqual([first]);
  });

  test("a request runs in its connection's session, presenting none or its token as OPAQUE, the session's data a copy the call keeps; another token is refused SESSION_REQUIRED, whatever its procedure requires", async () => {
    const { ask, sent, server: sessionServer } = createSessionServer(forever);
    const whoami: IProcedure = { ...echo, procedureId: 4, procedureName: 'whoami' };
    const held: unknown[] = [];

    await using server = sessionServer;

    // a procedure that requires nothing: the session it runs in, or none
    server.services.getRequestResolver(whoami, { serializer: text })((request, response) => {
      held.push(request.session);

      return response('');
    });
    ask(first, { procedure: whoami });
    ask(first, { procedure: openSession });
    await sleep(0);

    const token = server.sessions.sessionTokenOf(first);
    const stored = server.sessions.get(first);

    if (token === undefined || stored === undefined) {
      throw new Error('no session opened');
    }

    server.sessions.updateData({ ...stored, data: { name: 'ada' } });
    ask(first, { procedure: whoami });
    ask(first, { credential: { scheme: CredentialScheme.OPAQUE, token }, procedure: whoami });
    ask(first, {
      credential: {
        scheme: CredentialScheme.OPAQUE,
        token: toSessionToken(new Uint8Array(16).fill(9)),
      },
      procedure: whoami,
    });
    await sleep(0);
    // what the call keeps is its own copy
    server.sessions.updateData({ ...stored, data: { name: 'bob' } });

    expect(held).toEqual([undefined, { data: { name: 'ada' } }, { data: { name: 'ada' } }]);
    expect(Object.isFrozen(held[1])).toBe(true);
    expect(
      sent.flatMap(({ envelope }) => {
        return envelope?.kind === EnvelopeKind.FAILURE
          ? [[envelope.header.callId, envelope.failure.code]]
          : [];
      })
    ).toEqual([[9, ProtocolCode.SESSION_REQUIRED]]);
  });

  test("a call presenting its connection's OPAQUE and one presenting none hold one subscription to a procedure, the connection's session's", async () => {
    const { ask, sent, server: sessionServer } = createSessionServer(forever);
    const news: IProcedure = { ...echo, procedureId: 5, procedureName: 'news' };

    await using server = sessionServer;

    server.services.getNotificationResolver(news, {
      beforeRequest: server.requireSession,
      serializer: { ...text, encodeNotification: text.encode },
    })((_request, response) => {
      return response('');
    });
    ask(first, { procedure: openSession });
    await sleep(0);

    const token = server.sessions.sessionTokenOf(first);

    if (token === undefined) {
      throw new Error('no session opened');
    }

    ask(first, { opensSubscription: true, procedure: news });
    ask(first, {
      credential: { scheme: CredentialScheme.OPAQUE, token },
      opensSubscription: true,
      procedure: news,
    });
    await sleep(0);

    // both answered; the first holds the place
    expect(
      sent.map(({ envelope }) => {
        return [envelope?.kind, envelope?.header.callId];
      })
    ).toEqual([
      [EnvelopeKind.RESULT, 1],
      [EnvelopeKind.RESULT, 3],
      [EnvelopeKind.RESULT, 5],
    ]);
    expect(notificationsOf(server.router).subscriptions()).toEqual([
      { callId: 3, connectionHandle: first, procedureId: 5, serviceId: 1 },
    ]);
  });

  test("a session that ended takes its connection's subscriptions: nothing more reaches it", async () => {
    const clock = createTestClock();
    const {
      ask,
      closed,
      sent,
      server: sessionServer,
    } = createSessionServer(
      { connectionInactivityTimeout: Infinity, sessionInactivityTimeout: 30 },
      { clock }
    );
    const news: IProcedure = { ...echo, procedureId: 5, procedureName: 'news' };

    await using server = sessionServer;

    const resolver = server.services.getNotificationResolver(news, {
      beforeRequest: server.requireSession,
      serializer: { ...text, encodeNotification: text.encode },
    })((_request, response) => {
      return response('');
    });

    ask(first, { procedure: openSession });
    // its session opened in the later turn its resolver runs in, before the subscription comes
    await sleep(0);
    ask(first, { opensSubscription: true, procedure: news });
    await sleep(0);

    expect(
      notificationsOf(server.router)
        .candidates(news)
        .map(({ connectionHandle }) => {
          return connectionHandle;
        })
    ).toEqual([first]);
    expect(delaysOn(clock)).toEqual([30]);

    clock.tick(30);
    await sleep(0);

    // the session's end ended the subscription, with a failure that announced it
    expect(
      sent.slice(-1).map(({ envelope }) => {
        return envelope?.kind === EnvelopeKind.FAILURE
          ? [envelope.header, envelope.failure.code]
          : envelope;
      })
    ).toEqual([
      [
        { callId: 3, credential: { scheme: CredentialScheme.NONE }, kind: EnvelopeKind.FAILURE },
        ProtocolCode.SESSION_REQUIRED,
      ],
    ]);

    sent.length = 0;
    await resolver.notify('flash');

    expect(server.sessions.has(first)).toBe(false);
    expect(notificationsOf(server.router).subscriptions()).toEqual([]);
    expect(sent).toEqual([]);
    expect(closed).toEqual([]);
  });

  test('a connection that never opens a session is closed once silent, when the server says how long', async () => {
    const clock = createTestClock();
    const quiet = createScriptedTransport({ clock });
    const told = createScriptedTransport({ clock });

    await using server = createServer(
      { transport: told.transport },
      { clock, connectionInactivityTimeout: 60 }
    );
    await using untold = createServer({ transport: quiet.transport }, { clock });

    for (const { open } of [told, quiet]) {
      open(first);
    }

    // the server told how long arms a timer, the other none
    expect(delaysArmed(clock)).toEqual([60]);

    // a message is activity, with a session or without one
    told.ask(first, { procedure: unknown });
    await sleep(0);

    expect(delaysArmed(clock)).toEqual([60, 60]);
    expect(delaysOn(clock)).toEqual([60]);
    expect(told.closed).toEqual([]);

    clock.tick(60);

    expect(told.closed).toEqual([first]);
    expect(quiet.closed).toEqual([]);
    expect([server.sessions.getAll(), untold.sessions.getAll()]).toEqual([[], []]);
  });

  test("answers slow once its server's clock passed its wait, never before", async () => {
    const clock = createTestClock();
    const scripted = createScriptedTransport({ clock });
    const { procedure } = InteropProcedures.slow;

    await using server = createServer<IServerTransportLike, string>(
      { transport: scripted.transport },
      { clock }
    );

    offerInterop(server);
    scripted.open(first);
    scripted.emitter.emit(
      'message',
      {
        data: envelopeOf({
          header: {
            callId: 1,
            kind: EnvelopeKind.REQUEST,
            procedureId: procedure.procedureId,
            serviceId: procedure.serviceId,
          },
          kind: EnvelopeKind.REQUEST,
          payload: text.encode('{"milliseconds":50}'),
        }),
      },
      first
    );
    await sleep(0);
    await clock.tickAsync(49);

    expect(scripted.sent).toEqual([]);

    await clock.tickAsync(1);
    await expect
      .poll(() => {
        return scripted.sent.map(({ envelope }) => {
          return envelope?.header;
        });
      })
      .toEqual([{ callId: 1, kind: EnvelopeKind.RESULT }]);
  });

  test('closes a connection silent for a millisecond or the longest timer at its due', async () => {
    for (const timeout of [1, LONGEST_TIMER]) {
      const clock = createTestClock();
      const scripted = createScriptedTransport({ clock });

      await using server = createServer(
        { transport: scripted.transport },
        { clock, connectionInactivityTimeout: timeout }
      );

      scripted.open(first);
      clock.tick(timeout - 1);

      expect([timeout, scripted.closed]).toEqual([timeout, []]);

      clock.tick(1);

      expect([timeout, scripted.closed, server.sessions.getAll()]).toEqual([timeout, [first], []]);
    }
  });

  test('ignores listens outside a connection and unmatched endings without changing its inactivity deadline', async () => {
    const clock = createTestClock();
    const second: Handle = 'type=WS;ip=127.0.0.1;port=50002;ordinal=2';
    const { closed, emitter, listen, open, transport } = createScriptedTransport({ clock });

    await using server = createServer({ transport }, { clock, connectionInactivityTimeout: 60 });

    listen(first, true);
    listen(first, false);
    await clock.tickAsync(100);

    expect(server.gauges().server.counts).toMatchObject({ connections: 0, listening: 0 });
    expect(closed).toEqual([]);
    expect(delaysOn(clock)).toEqual([]);

    open(first);
    await clock.tickAsync(40);
    listen(first, false);

    expect(server.gauges().server.counts).toMatchObject({ connections: 1, idle: 1, listening: 0 });

    await clock.tickAsync(19);

    expect(closed).toEqual([]);

    await clock.tickAsync(1);

    expect(closed).toEqual([first]);

    emitter.emit('close', true, first);
    listen(first, true);
    listen(first, false);

    expect(server.gauges().server.counts).toMatchObject({ connections: 0, listening: 0 });
    expect(delaysOn(clock)).toEqual([]);

    open(second);
    listen(second, true);
    await clock.tickAsync(1_000);

    expect(closed).toEqual([first]);
    expect(server.gauges().server.counts).toMatchObject({ connections: 1, listening: 1 });

    listen(second, false);
    await clock.tickAsync(59);

    expect(closed).toEqual([first]);

    await clock.tickAsync(1);

    expect(closed).toEqual([first, second]);
    expect(server.gauges().server.counts['listening']).toBe(0);
  });

  test("a listen held is no silence: a connection with no session is not closed while one is, and is closed the server's own timeout after the last ends", async () => {
    const clock = createTestClock();
    const { ask, closed, listen, open, transport } = createScriptedTransport({ clock });

    await using server = createServer({ transport }, { clock, connectionInactivityTimeout: 60 });

    open(first);
    clock.tick(40);
    listen(first, true);

    // held: no timer runs, a message meanwhile arms none, and a second listen said before the
    // first ends keeps the connection held
    expect(delaysOn(clock)).toEqual([]);
    ask(first, { procedure: unknown });
    await sleep(0);
    clock.tick(1_000);
    listen(first, true);
    listen(first, false);
    clock.tick(1_000);

    expect([closed, delaysOn(clock), server.gauges().server.counts['listening']]).toEqual([
      [],
      [],
      1,
    ]);

    // the last ends: the silence counts anew from it
    listen(first, false);

    expect(delaysOn(clock)).toEqual([60]);

    clock.tick(59);

    expect(closed).toEqual([]);

    clock.tick(1);

    expect([closed, server.gauges().server.counts['listening']]).toEqual([[first], 0]);
  });

  test("a listen held is no silence for a session's connection timeout either: a message meanwhile restarts its session timer alone, and the listen's end counts anew", async () => {
    const clock = createTestClock();
    const {
      ask,
      closed,
      listen,
      open,
      server: sessionServer,
    } = createSessionServer(
      { connectionInactivityTimeout: 100, sessionInactivityTimeout: 1_000 },
      { clock }
    );

    await using server = sessionServer;

    // a session opened while a listen is held, as a client over HTTP logs in: its session timer alone
    open(first);
    listen(first, true);
    ask(first, { procedure: openSession });
    await sleep(0);

    expect(delaysOn(clock)).toEqual([1_000]);

    // a message, and a session opened anew, each restart the session timer alone
    clock.tick(200);
    ask(first, { procedure: unknown });
    ask(first, { procedure: openSession });
    await sleep(0);

    const { lastActivity } = server.sessions.get(first) ?? {};

    clock.tick(400);

    expect([delaysOn(clock), closed]).toEqual([[1_000], []]);

    // the listen's end starts the connection timer from it, and leaves the session timer and the
    // session's activity to the messages: a listen is no message
    listen(first, false);

    expect(duesOn(clock)).toEqual([100, 600]);
    expect(server.sessions.get(first)?.lastActivity).toBe(lastActivity);

    clock.tick(99);

    expect(closed).toEqual([]);

    clock.tick(1);

    expect(closed).toEqual([first]);

    clock.tick(499);

    expect(server.sessions.has(first)).toBe(true);

    clock.tick(1);

    expect(server.sessions.has(first)).toBe(false);
  });

  test("a session's session timeout ends its session while a listen is held: its subscription's failure goes out, and the connection stays held", async () => {
    const clock = createTestClock();
    const {
      ask,
      closed,
      listen,
      sent,
      server: sessionServer,
    } = createSessionServer(
      { connectionInactivityTimeout: 100, sessionInactivityTimeout: 30 },
      { clock, connectionInactivityTimeout: 60 }
    );
    const news: IProcedure = { ...echo, procedureId: 5, procedureName: 'news' };

    await using server = sessionServer;

    server.services.getNotificationResolver(news, {
      beforeRequest: server.requireSession,
      serializer: { ...text, encodeNotification: text.encode },
    })((_request, response) => {
      return response('');
    });
    ask(first, { procedure: openSession });
    // its session opened in the later turn its resolver runs in, before the subscription comes
    await sleep(0);
    ask(first, { opensSubscription: true, procedure: news });
    await sleep(0);
    listen(first, true);

    expect(delaysOn(clock)).toEqual([30]);

    clock.tick(30);
    await sleep(0);

    // over HTTP, the failure is what the listen held brings back
    expect(
      sent.slice(-1).map(({ envelope }) => {
        return envelope?.kind === EnvelopeKind.FAILURE
          ? [envelope.header, envelope.failure.code]
          : envelope;
      })
    ).toEqual([
      [
        { callId: 3, credential: { scheme: CredentialScheme.NONE }, kind: EnvelopeKind.FAILURE },
        ProtocolCode.SESSION_REQUIRED,
      ],
    ]);
    expect([server.sessions.has(first), delaysOn(clock), closed]).toEqual([false, [], []]);

    // the listen's end: the server's own timeout, the session gone
    listen(first, false);

    expect(delaysOn(clock)).toEqual([60]);
  });

  test('a session stored once its connection closed goes at once, and a new connection of that handle has none', async () => {
    const { ask, emitter, open, transport } = createScriptedTransport();
    const gate = Promise.withResolvers<undefined>();

    await using server = createServer({ transport });

    server.services.getRequestResolver(openSession, { serializer: text })(
      async (request, response) => {
        // a credential check, say, while the client leaves
        await gate.promise;
        server.sessions.set({ ...server.sessions.create(request.connectionHandle), ...forever });

        return response('');
      }
    );

    ask(first, { procedure: openSession });
    emitter.emit('close', false, first);
    gate.resolve(undefined);
    await sleep(0);

    expect(server.sessions.getAll()).toEqual([]);

    open(first);

    expect(server.sessions.has(first)).toBe(false);
  });

  test('a close that finds the connection gone already takes its session all the same', async () => {
    const {
      ask,
      closed,
      control,
      server: sessionServer,
    } = createSessionServer({
      connectionInactivityTimeout: 20,
      sessionInactivityTimeout: Infinity,
    });

    await using server = sessionServer;

    control.closeResult = false;
    ask(first, { procedure: openSession });

    await expect
      .poll(() => {
        return [closed, server.sessions.has(first)];
      })
      .toEqual([[first], false]);
  });

  test('a command whose timeout passes is cancelled before its connection is closed', async () => {
    const { ask, transport } = createScriptedTransport();
    const order: string[] = [];
    const close = transport.close.bind(transport);
    const send = transport.send.bind(transport);
    const ping = { ...echo, procedureId: 3, procedureName: 'ping' };

    transport.close = (connectionHandle) => {
      order.push('close');

      return close(connectionHandle);
    };
    transport.send = (message, connectionHandle) => {
      const envelope = readEnvelope(bytesOf(message.data), {
        failures: CLIENT_FAILURES,
        maximumEnvelopeBytes: Number.MAX_SAFE_INTEGER,
      });

      order.push(envelope?.kind === EnvelopeKind.CANCEL ? 'cancel' : 'other');

      return send(message, connectionHandle);
    };

    await using server = createServer({ transport }, { closeOnCommandTimeout: true });

    ask(first, { procedure: openSession });

    await expect(
      server.services.getCommand(ping, { serializer: text }).to(first)('ping', { timeout: 10 })
    ).rejects.toBeInstanceOf(TimeoutError);
    expect(
      order.filter((step) => {
        return step !== 'other';
      })
    ).toEqual(['cancel', 'close']);
  });

  test('a connection is asked to close once, however many times it earns it', async () => {
    const { ask, closed, control, transport } = createScriptedTransport();
    const release = Promise.withResolvers<undefined>();
    const ping = { ...echo, procedureId: 3, procedureName: 'ping' };

    await using server = createServer({ transport }, { closeOnCommandTimeout: true });

    control.closeHold = release.promise.then(() => {
      return undefined;
    });
    ask(first, { procedure: openSession });

    const command = server.services.getCommand(ping, { serializer: text }).to(first);

    await Promise.all(
      [command('ping', { timeout: 10 }), command('ping', { timeout: 10 })].map((answering) => {
        return answering.catch(() => {
          return undefined;
        });
      })
    );

    expect(closed).toEqual([first]);

    release.resolve(undefined);
  });

  test('a connection that closes takes its session, and a close that fails is reported', async () => {
    const {
      ask,
      control,
      emitter,
      server: sessionServer,
    } = createSessionServer({
      connectionInactivityTimeout: 30,
      sessionInactivityTimeout: Infinity,
    });
    const errors: [Error, string | undefined][] = [];

    await using server = sessionServer;

    server.router.on('error', (error, connectionHandle) => {
      errors.push([error, connectionHandle]);
    });

    ask(first, { procedure: openSession });
    await sleep(0);
    emitter.emit('close', true, first);

    expect(server.sessions.has(first)).toBe(false);

    ask(first, { procedure: openSession });
    control.closeError = new Error('refused');

    await expect
      .poll(() => {
        return errors;
      })
      .toEqual([[control.closeError, first]]);
  });

  test("a command unanswered in time closes its connection, as the server's default or the command says", async () => {
    const { ask, closed, transport } = createScriptedTransport();
    const ping = { ...echo, procedureId: 3, procedureName: 'ping' };
    const command = (server: ReturnType<typeof createServer>, closeOnTimeout?: boolean) => {
      return server.services
        .getCommand(ping, { serializer: text })
        .to(first)('ping', { closeOnTimeout, timeout: 10 })
        .catch((reason: unknown) => {
          return reason;
        });
    };

    {
      await using server = createServer({ transport }, { closeOnCommandTimeout: true });

      // a connection the router knows, which never answers
      ask(first, { procedure: openSession });

      expect(await command(server)).toBeInstanceOf(TimeoutError);
      expect(await command(server, false)).toBeInstanceOf(TimeoutError);
      expect(closed).toEqual([first]);
    }

    closed.length = 0;

    {
      await using server = createServer({ transport });

      ask(first, { procedure: openSession });

      await command(server);

      expect(closed).toEqual([]);

      await command(server, true);

      expect(closed).toEqual([first]);
    }
  });

  test("dispose lets go of the sessions' events too, and a resolver that finishes after it stores nothing", async () => {
    const { ask, transport } = createScriptedTransport();
    const inner = createSessionManager();
    const offs: string[] = [];
    const sessions: typeof inner = {
      ...inner,
      off: (event, listener) => {
        offs.push(event);
        inner.off(event, listener);

        return sessions;
      },
    };
    const gate = Promise.withResolvers<undefined>();
    const server = createServer({
      sessions: () => {
        return sessions;
      },
      transport,
    });

    server.services.getRequestResolver(openSession, { serializer: text })(
      async (request, response) => {
        await gate.promise;
        server.sessions.set({ ...server.sessions.create(request.connectionHandle), ...forever });

        return response('');
      }
    );

    ask(first, { procedure: openSession });
    await server[Symbol.asyncDispose]();
    gate.resolve(undefined);
    await sleep(0);

    expect(offs.toSorted()).toEqual([
      'connectionInactivityTimeoutReached',
      'created',
      'deleted',
      'sessionInactivityTimeoutReached',
      'updated',
    ]);
    expect(inner.getAll()).toEqual([]);
  });

  // spec 14.3.1
  test('relays as its options say, its own admission and timeout kept, requireCredential where it gives none', async () => {
    const beforeRoute = () => {
      return true;
    };
    const relays: unknown[] = [];
    const serverOf = (relay: IServerOptions['relay']) => {
      return createServer(
        layersOf({
          router: (below, options) => {
            relays.push(options.relay);

            return createRouterServer(below, options);
          },
          transport: createScriptedTransport().transport,
        }),
        { relay }
      );
    };

    await using server = serverOf({ beforeRoute, timeout: 250 });
    await using timed = serverOf({ timeout: 250 });

    expect(relays).toEqual([
      { beforeRoute, timeout: 250 },
      { beforeRoute: timed.requireCredential, timeout: 250 },
    ]);
    expect(server.router.destinations()).toEqual([]);
  });

  test('limits that do not hold together refuse the server, which leaves nothing on its transport', () => {
    const { emitter, transport } = createScriptedTransport();

    expect(() => {
      return createServer({ transport }, { limits: { chunkBytes: 63 } });
    }).toThrow(ProgrammerError);
    expect(
      (['close', 'connection', 'listen', 'message'] as const).map((event) => {
        return emitter.listenerCount(event);
      })
    ).toEqual([0, 0, 0, 0]);
  });

  test("builds its sessions with their own options on its transport's clock", async () => {
    const clock = createTestClock();
    const { open, transport } = createScriptedTransport({ clock });

    await using server = createServer({
      sessions: (options) => {
        return createSessionManager({ ...options, sessionInactivityTimeout: 3_000 });
      },
      transport,
    });

    open(first);

    const session = server.sessions.set({
      ...server.sessions.create(first),
      sessionInactivityTimeout: undefined,
    });

    // the default of its own options, timed by the server's clock
    expect([session.sessionInactivityTimeout, delaysOn(clock)]).toEqual([3_000, [3_000]]);

    clock.tick(3_000);
    await sleep(0);

    expect(server.sessions.has(first)).toBe(false);
  });

  test("takes the sessions' defaults through its server options", async () => {
    const defaults = { connectionInactivityTimeout: 33, sessionInactivityTimeout: 47 };
    await using server = createServer(
      { transport: createMemoryTransportServer() },
      { sessions: defaults }
    );

    expect(
      server.sessions.set({
        ...server.sessions.create('type=MEMORY;ip=local;ordinal=1'),
        connectionInactivityTimeout: undefined,
        sessionInactivityTimeout: undefined,
      })
    ).toMatchObject(defaults);
  });

  test('refuses sessions its layer builds beside those its options give, which would reach none of them', () => {
    let built = 0;

    expect(() => {
      return createServer(
        {
          sessions: (options) => {
            built += 1;

            return createSessionManager(options);
          },
          transport: createMemoryTransportServer(),
        },
        { sessions: { sessionInactivityTimeout: 47 } }
      );
    }).toThrow(
      new ProgrammerError("a server's sessions are its layer's or its options', not both")
    );
    expect(built).toBe(0);
  });

  test("runs every layer on its transport's clock: the sessions are built with it, and a layer on another is refused, leaving nothing on its transport", async () => {
    const clock = createTestClock();
    const { emitter, transport: clocked } = createScriptedTransport({ clock });
    const given: unknown[] = [];

    await using server = createServer({
      sessions: (options) => {
        given.push(options.clock);

        return createSessionManager(options);
      },
      transport: clocked,
    });

    expect([given, server.router.clock, server.sessions.clock]).toEqual([[clock], clock, clock]);

    for (const [refused, message] of [
      [
        () => {
          return createServer({ transport: clocked }, { clock: createTestClock() });
        },
        'a server runs on the clock of its transport, one of its own, and was given another, one of its own',
      ],
      [
        () => {
          return createServer({
            sessions: () => {
              return createSessionManager();
            },
            transport: clocked,
          });
        },
        "a server's session manager runs on the clock of its server, one of its own, and was given another, the platform's",
      ],
      [
        () => {
          return createServer(
            layersOf({
              router: (below, options) => {
                return createRouterServer(
                  { ...below, clock: PLATFORM_CLOCK },
                  {
                    ...options,
                    clock: undefined,
                  }
                );
              },
              transport: clocked,
            })
          );
        },
        "a server's router runs on the clock of its server, one of its own, and was given another, the platform's",
      ],
    ] as const) {
      expect(refused).toThrow(new ProgrammerError(message));
    }

    // the server built on it is the one listening: the refused ones let go
    expect(emitter.listenerCount('message')).toBe(2);
  });

  test('dispose stops the timer of a connection with no session: nothing is closed after it', async () => {
    const { closed, open, transport } = createScriptedTransport();
    const server = createServer({ transport }, { connectionInactivityTimeout: 20 });

    open(first);
    await server[Symbol.asyncDispose]();
    await sleep(80);

    expect(closed).toEqual([]);
  });

  test('counts no close under way once disposed', async () => {
    const { closed, control, open, transport } = createScriptedTransport();
    const release = Promise.withResolvers<void>();
    const server = createServer({ transport }, { connectionInactivityTimeout: 20 });

    // its timeout closes the connection, a close the transport holds under way
    control.closeHold = release.promise;
    open(first);
    await expect
      .poll(() => {
        return closed;
      })
      .toEqual([first]);

    expect(server.gauges().server.counts['closing']).toBe(1);

    await server[Symbol.asyncDispose]();

    expect(server.gauges().server.counts['closing']).toBe(0);

    release.resolve();
  });

  test('dispose lets go of the transport, rejects what waits, forgets the sessions, and stops', async () => {
    const { ask, control, emitter, server } = createSessionServer(forever);

    ask(first, { procedure: openSession });
    await sleep(0);

    const waiting = server.services.getCommand(echo, { serializer: text }).to(first)('ping');

    await server[Symbol.asyncDispose]();

    await expect(waiting).rejects.toBeInstanceOf(DisconnectError);
    expect(server.sessions.has(first)).toBe(false);
    expect(control.stops).toBe(1);
    expect(
      (['close', 'connection', 'listen', 'message'] as const).map((event) => {
        return emitter.listenerCount(event);
      })
    ).toEqual([0, 0, 0, 0]);
  });

  test("hears its transport's error and refusal through the server's transport", async () => {
    const transport = createWebSocketTransportServer({ WebSocketServer });
    // typed by what a server asks of its transport alone, as code over any transport sees it
    await using server: IServer = createServer({ transport });
    const refusals: [status: number, reason: string][] = [];
    const errors: [message: string, connectionHandle: string | undefined][] = [];
    const onRefusal = ({ reason, status }: ITransportServerRefusal) => {
      refusals.push([status, reason]);

      throw new Error('a refusal listener that throws');
    };

    server.transport.on('refusal', onRefusal);
    server.transport.on('error', (error, connectionHandle) => {
      errors.push([error.message, connectionHandle]);
    });

    const { port } = await transport.start({ address: '127.0.0.1', findOpenPort: true });
    const post = async () => {
      const posted = request({ agent: false, host: '127.0.0.1', method: 'POST', port });

      posted.end();

      const [answer] = (await once(posted, 'response')) as [IncomingMessage];

      answer.resume();
      await once(answer, 'end');

      return [answer.statusCode, answer.headers['bead-refusal']];
    };

    expect(await post()).toEqual([405, 'method-refused']);
    expect(refusals).toEqual([[405, 'method-refused']]);
    expect(errors).toEqual([['a refusal listener that throws', undefined]]);

    // let go of, it hears nothing more
    server.transport.off('refusal', onRefusal);

    expect(await post()).toEqual([405, 'method-refused']);
    expect(refusals).toHaveLength(1);
    expect(errors).toHaveLength(1);
  });

  test.describe('gauges and health', () => {
    test('count each layer, set against the connections it holds when its transport counts none, back to nothing as each closes', async () => {
      const { ask, emitter, open, server } = createSessionServer(forever);

      open(first);

      // no session yet: idle, until its timeout closes it
      expect(server.gauges().server.counts).toEqual({
        closing: 0,
        connections: 1,
        idle: 1,
        listening: 0,
      });

      ask(first, { procedure: openSession });
      await expect
        .poll(() => {
          return server.sessions.has(first);
        })
        .toBe(true);

      const gauges = server.gauges();

      expect([gauges.server, gauges.sessions, gauges.transport]).toEqual([
        {
          anomalies: [],
          ceilings: {},
          counts: { closing: 0, connections: 1, idle: 0, listening: 0 },
          orphans: 0,
        },
        { anomalies: [], ceilings: {}, counts: { sessions: 1, timedConnections: 1 }, orphans: 0 },
        { anomalies: [], ceilings: {}, counts: {}, orphans: 0 },
      ]);
      expect(gauges.router.counts).toMatchObject({ connections: 1, pendingCalls: 0 });
      expect(server.health().status).toBe('pass');

      emitter.emit('close', true, first);

      expect(server.gauges().server.counts).toEqual({
        closing: 0,
        connections: 0,
        idle: 0,
        listening: 0,
      });
      expect(server.gauges().sessions.counts).toEqual({ sessions: 0, timedConnections: 0 });
      expect(server.health().status).toBe('pass');
      await server[Symbol.asyncDispose]();
    });

    test('fail what a layer keeps for a connection the transport does not hold, and say why', async () => {
      const { server } = createSessionServer(forever);
      const gone: Handle = 'type=WS;ip=127.0.0.1;port=50009;ordinal=1';

      // a timer set by hand for a connection that is not there
      timersOf(server.sessions).setConnectionInactivityTimeout(
        setTimeout(() => {}, 1_000),
        gone
      );

      const { checks, status } = server.health();

      expect([status, checks['sessions:orphans'], checks['sessions:anomalies']]).toEqual([
        'fail',
        [
          {
            observedValue: 1,
            output: '1 connections kept that the transport no longer holds',
            status: 'fail',
          },
        ],
        [{ observedValue: 1, output: '1 connections keep timers with no session', status: 'fail' }],
      ]);

      timersOf(server.sessions).delete(gone);

      expect(server.health().status).toBe('pass');
      await server[Symbol.asyncDispose]();
    });
  });
});

// spec 9.0 and 13.7
test.describe("a session listener's throw, and a timer its clock refuses", () => {
  const second: Handle = 'type=WS;ip=127.0.0.1;port=50002;ordinal=1';
  const failure = new Error('listener bug');
  const sessionToken = toSessionToken(new Uint8Array(16).fill(1));

  test.afterAll(async () => {
    await tcpSocketsClosed();
  });

  test('a session listener that throws as a call changes a session is reported on the router with its connection, the listeners after it told, and the change stands', async () => {
    type Sessions = IServer['sessions'];

    const timeouts = { connectionInactivityTimeout: 1_000, sessionInactivityTimeout: 2_000 };
    const store = (sessions: Sessions, data: string) => {
      return sessions.set({ ...sessions.create(first), ...timeouts, data, sessionToken });
    };
    const rows: [event: SESSION_MANAGER_EVENTS, act: (sessions: Sessions) => unknown][] = [
      [
        'created',
        (sessions) => {
          return store(sessions, 'ada');
        },
      ],
      [
        'updated',
        (sessions) => {
          return store(sessions, 'grace');
        },
      ],
      [
        'dataChanged',
        (sessions) => {
          return sessions.updateData({ ...sessions.create(first), data: 'grace' });
        },
      ],
      [
        'connectionInactivityTimeoutChanged',
        (sessions) => {
          return sessions.updateConnectionInactivityTimeout({
            ...sessions.create(first),
            connectionInactivityTimeout: 3_000,
          });
        },
      ],
      [
        'sessionInactivityTimeoutChanged',
        (sessions) => {
          return sessions.updateSessionInactivityTimeout({
            ...sessions.create(first),
            sessionInactivityTimeout: 3_000,
          });
        },
      ],
      [
        'lastActivityChanged',
        (sessions) => {
          return sessions.updateLastActivity(sessions.create(first));
        },
      ],
      [
        'deleted',
        (sessions) => {
          return sessions.delete(first);
        },
      ],
    ];

    for (const [event, act] of rows) {
      const clock = createTestClock();
      const quiet = createSessionServer(forever, { clock });
      const scripted = createSessionServer(forever, { clock });

      await using untold = quiet.server;
      await using server = scripted.server;
      const reports = recordReports(server);
      const heard: string[] = [];

      for (const { open, server: opened } of [quiet, scripted]) {
        open(first);

        if (event !== 'created') {
          store(opened.sessions, 'ada');
        }
      }

      const before = server.sessions.get(first);

      clock.tick(1);
      server.sessions.on(event, () => {
        throw failure;
      });
      server.sessions.on(event, () => {
        heard.push(event);
      });

      // what it returns, and what it leaves stored, as on a server nobody listens to
      expect(act(server.sessions), event).toEqual(act(untold.sessions));
      expect(server.sessions.get(first), event).toEqual(untold.sessions.get(first));
      expect(server.sessions.get(first), event).not.toEqual(before);

      await answered(scripted, second);

      expect(heard, event).toEqual([event]);
      expect(reports, event).toEqual([[failure, first]]);
    }
  });

  test('a session listener that throws as a timer reaches its timeout is reported on the router with its connection, the listeners after it told, and the timeout does what it does', async () => {
    for (const kind of ['connection', 'session'] as const) {
      const event = `${kind}InactivityTimeoutReached` as const;
      const clock = createTestClock();
      const scripted = createScriptedTransport({ clock });
      const heard: string[] = [];

      await using server = createServer(
        {
          // ! listening before the server does, so the throw comes ahead of what the timeout does
          sessions: (options) => {
            const sessions = createSessionManager(options);

            sessions.on(event, () => {
              throw failure;
            });
            sessions.on(event, () => {
              heard.push(event);
            });

            return sessions;
          },
          transport: scripted.transport,
        },
        { clock }
      );
      const reports = recordReports(server);

      server.services.getRequestResolver(greet, { serializer: text })((request, response) => {
        return response(request.payload);
      });
      scripted.open(first);
      server.sessions.set({
        ...server.sessions.create(first),
        ...forever,
        [`${kind}InactivityTimeout`]: 100,
      });
      clock.tick(100);
      await answered(scripted, second);

      expect(heard).toEqual([event]);
      expect(reports).toEqual([[failure, first]]);
      expect([scripted.closed, server.sessions.has(first)]).toEqual(
        kind === 'connection' ? [[first], true] : [[], false]
      );
    }
  });

  test("what a session listener throws as a message or a close comes is told on the router's error, never the transport's", async () => {
    const clock = createTestClock();
    const transport = createMemoryTransportServer({ clock });

    await using server = createServer({ transport });
    await using client = createClient({ transport: createMemoryTransportClient() });
    await using other = createClient({ transport: createMemoryTransportClient() });
    const reports = recordReports(server);
    const transportErrors: Error[] = [];
    const heard: string[] = [];
    const opened: Handle[] = [];
    const closed = Promise.withResolvers<undefined>();

    transport.on('error', (error) => {
      transportErrors.push(error);
    });
    transport.on('connection', (_, connectionHandle) => {
      opened.push(connectionHandle);
    });
    server.services.getRequestResolver(greet, { serializer: text })((request, response) => {
      return response(request.payload);
    });
    await transport.start();
    await client.connect({ server: transport });
    await other.connect({ server: transport });

    const greeting = client.services.getRequest(greet, { serializer: text });
    const [handle = first] = opened;

    server.sessions.getOrElseSet(handle);

    for (const event of ['lastActivityChanged', 'deleted'] as const) {
      server.sessions.on(event, () => {
        throw failure;
      });
      server.sessions.on(event, () => {
        heard.push(event);
      });
    }

    clock.tick(1);

    await expect(greeting('hi')).resolves.toBe('hi');
    expect(heard).toEqual(['lastActivityChanged']);
    expect(reports).toEqual([[failure, handle]]);

    transport.on('close', () => {
      closed.resolve(undefined);
    });
    await client.disconnect();
    await closed.promise;
    await expect(other.services.getRequest(greet, { serializer: text })('later')).resolves.toBe(
      'later'
    );

    expect(heard).toEqual(['lastActivityChanged', 'deleted']);
    expect(reports).toEqual([
      [failure, handle],
      [failure, handle],
    ]);
    expect(transportErrors).toEqual([]);
  });

  test('the listeners left hear the event under way, then the end of the session the listener before them deleted', async () => {
    const { open, server: built } = createSessionServer(forever);

    await using server = built;
    const { sessions } = server;
    const deleted: boolean[] = [];
    const heard: string[] = [];

    sessions.on('created', ({ connectionHandle }) => {
      deleted.push(sessions.delete(connectionHandle));
    });
    sessions.on('created', () => {
      heard.push('created');
    });
    sessions.on('deleted', () => {
      heard.push('deleted');
    });
    open(first);
    sessions.set(sessions.create(first));

    expect(deleted).toEqual([true]);
    expect(heard).toEqual(['created', 'deleted']);
    expect(sessions.has(first)).toBe(false);
  });

  // spec 9.0
  test("a filter asked after one that deletes its connection's session reads the session its notification found", async () => {
    const second: Handle = 'type=WS;ip=127.0.0.1;port=50002;ordinal=2';
    const news: IProcedure = {
      ...echo,
      procedureId: 5,
      procedureKind: 'notifies',
      procedureName: 'news',
    };
    const { ask, open, sent, server: built } = createSessionServer(forever);

    await using server = built;
    const { notify } = server.services.getNotificationResolver(news, {
      serializer: { ...text, encodeNotification: text.encode },
    })((_request, response) => {
      return response('');
    });

    for (const handle of [first, second]) {
      open(handle);
      server.sessions.set(server.sessions.create(handle));
      ask(handle, { opensSubscription: true, procedure: news });
      await sleep(0);
    }

    const read: boolean[] = [];

    sent.length = 0;
    await notify('x', {
      filter: ({ connectionHandle, session }) => {
        read.push(session !== undefined);

        if (connectionHandle === first) {
          server.sessions.delete(second);
        }

        return session !== undefined;
      },
    });
    await sleep(0);

    expect(read).toEqual([true, true]);
    expect(
      sent.map(({ connectionHandle, envelope }) => {
        return [
          connectionHandle,
          envelope?.kind === EnvelopeKind.FAILURE ? envelope.failure.code : envelope?.kind,
        ];
      })
    ).toEqual([
      [first, EnvelopeKind.NOTIFICATION],
      [second, EnvelopeKind.NOTIFICATION],
      [second, ProtocolCode.SESSION_REQUIRED],
    ]);
  });

  // spec 9.0 and 13.7
  test('a session stored for a connection gone is told created, then deleted', async () => {
    const { server: built } = createSessionServer(forever);

    await using server = built;
    const { sessions } = server;
    const heard: string[] = [];

    for (const event of ['created', 'deleted'] as const) {
      sessions.on(event, () => {
        heard.push(event);
      });
    }

    sessions.set(sessions.create(first));

    expect(heard).toEqual(['created', 'deleted']);
    expect(sessions.has(first)).toBe(false);
  });

  // spec 9.0
  test("a session's listener taken off before its event is told does not hear it", async () => {
    const { open, server: built } = createSessionServer(forever);

    await using server = built;
    const { sessions } = server;
    const heard: string[] = [];
    const leaving = (): void => {
      heard.push('the listener taken off');
    };

    sessions.on('deleted', leaving);
    sessions.on('deleted', () => {
      heard.push('the listener left');
    });
    sessions.on('created', (session) => {
      sessions.delete(session.connectionHandle);
      sessions.off('deleted', leaving);
    });
    open(first);
    sessions.set(sessions.create(first));

    // the one left is told after the one taken off would be
    expect(heard).toEqual(['the listener left']);
  });

  // spec 9.0
  test("a session's listener added before its event is told hears it", async () => {
    // nobody hears the end as it happens: a listener makes it, or the server as it reacts to a timeout
    for (const event of ['created', 'sessionInactivityTimeoutReached'] as const) {
      const clock = createTestClock();
      const { open, server: built } = createSessionServer(forever, { clock });

      await using server = built;
      const { sessions } = server;
      const heard: string[] = [];

      sessions.on(event, (session) => {
        sessions.delete(session.connectionHandle);
        sessions.on('deleted', () => {
          heard.push('deleted');
        });
      });
      open(first);
      sessions.set({ ...sessions.create(first), sessionInactivityTimeout: 1_000 });
      await clock.tickAsync(1_000);

      expect(heard, event).toEqual(['deleted']);
    }
  });

  // docs/support.md, the row on an event raised on another connection
  test("an event a session's listener raises on another connection is told in this side's order", async () => {
    const second: Handle = 'type=WS;ip=127.0.0.1;port=50002;ordinal=2';
    const { open, server: built } = createSessionServer(forever);

    await using server = built;
    const { sessions } = server;
    const heard: string[] = [];

    open(first);
    open(second);
    sessions.set(sessions.create(second));
    sessions.on('created', () => {
      sessions.delete(second);
    });
    sessions.on('created', () => {
      heard.push('created');
    });
    sessions.on('deleted', () => {
      heard.push('deleted');
    });
    sessions.set(sessions.create(first));

    expect(heard).toEqual(['created', 'deleted']);
  });

  // spec 9.0 and 13.7
  test("a session's timeout is told, then the end of the session it ends", async () => {
    const clock = createTestClock();
    const { open, server: built } = createSessionServer(forever, { clock });

    await using server = built;
    const { sessions } = server;
    const heard: string[] = [];

    for (const event of ['sessionInactivityTimeoutReached', 'deleted'] as const) {
      sessions.on(event, () => {
        heard.push(event);
      });
    }

    open(first);
    sessions.set({ ...sessions.create(first), sessionInactivityTimeout: 1_000 });
    await clock.tickAsync(1_000);

    expect(heard).toEqual(['sessionInactivityTimeoutReached', 'deleted']);
  });

  test('reports what a session listener throws through a manager its builder wrapped by a spread, and nothing through one it wrapped method by method', async () => {
    const byMethod = (manager: ISessionManager<unknown>): ISessionManager<unknown> => {
      const wrapper: ISessionManager<unknown> = {
        clock: manager.clock,
        connectionHandles: () => {
          return manager.connectionHandles();
        },
        create: (connectionHandle) => {
          return manager.create(connectionHandle);
        },
        delete: (connectionHandle) => {
          return manager.delete(connectionHandle);
        },
        events: (event, options) => {
          return manager.events(event, options);
        },
        gauges: () => {
          return manager.gauges();
        },
        get: (connectionHandle) => {
          return manager.get(connectionHandle);
        },
        getAll: () => {
          return manager.getAll();
        },
        getOrElseSet: (connectionHandle) => {
          return manager.getOrElseSet(connectionHandle);
        },
        has: (connectionHandle) => {
          return manager.has(connectionHandle);
        },
        off: (event, listener) => {
          return (manager.off(event, listener), wrapper);
        },
        on: (event, listener) => {
          return (manager.on(event, listener), wrapper);
        },
        once: (event, listener) => {
          return (manager.once(event, listener), wrapper);
        },
        resetConnectionInactivityTimeout: (session, timeout) => {
          manager.resetConnectionInactivityTimeout(session, timeout);
        },
        resetSessionInactivityTimeout: (session, timeout) => {
          manager.resetSessionInactivityTimeout(session, timeout);
        },
        sessionTokenOf: (connectionHandle) => {
          return manager.sessionTokenOf(connectionHandle);
        },
        set: (session) => {
          return manager.set(session);
        },
        touch: (connectionHandle) => {
          return manager.touch(connectionHandle);
        },
        updateConnectionInactivityTimeout: (session) => {
          return manager.updateConnectionInactivityTimeout(session);
        },
        updateData: (session) => {
          return manager.updateData(session);
        },
        updateLastActivity: (session) => {
          return manager.updateLastActivity(session);
        },
        updateSessionInactivityTimeout: (session) => {
          return manager.updateSessionInactivityTimeout(session);
        },
        [Symbol.dispose]: () => {
          manager[Symbol.dispose]();
        },
      };

      return wrapper;
    };

    for (const isSpread of [true, false]) {
      const manager = createSessionManager();
      const given = isSpread ? { ...manager } : byMethod(manager);
      const scripted = createScriptedTransport();

      await using server = createServer({
        sessions: () => {
          return given;
        },
        transport: scripted.transport,
      });
      const reports = recordReports(server);
      const heard: string[] = [];

      server.services.getRequestResolver(greet, { serializer: text })((request, response) => {
        return response(request.payload);
      });
      scripted.open(first);
      server.sessions.on('created', () => {
        throw failure;
      });
      server.sessions.on('created', ({ connectionHandle }) => {
        heard.push(connectionHandle);
      });

      const session = server.sessions.set(server.sessions.create(first));

      expect(session, String(isSpread)).toEqual(server.sessions.get(first));

      await answered(scripted, second);

      expect(heard, String(isSpread)).toEqual([first]);
      expect(reports, String(isSpread)).toEqual(isSpread ? [[failure, first]] : []);
    }
  });

  test("copies a connection's session once for every filter that reads it, anew once it is set or its data updated, and for no filter that does not", async () => {
    const scripted = createScriptedTransport();

    await using server = createServer<IServerTransportLike, { name: string }>({
      transport: scripted.transport,
    });
    const { sessions } = server;
    const resolver = server.services.getNotificationResolver(greet, {
      serializer: { ...text, encodeNotification: text.encode },
    })((_request, response) => {
      return response('subscribed');
    });
    /** The clones made as `count` notifications went, their filter reading the session or not. */
    const notifyCounting = (count: number, isRead: boolean) => {
      const seen: unknown[] = [];

      return countingClones(async () => {
        for (let index = 0; index < count; index += 1) {
          await resolver.notify('to none', {
            filter: (subscriber) => {
              if (isRead) {
                seen.push(subscriber.session?.data, subscriber.session?.data);
              }

              return false;
            },
          });
        }

        return seen;
      });
    };

    scripted.open(first);
    sessions.set({ ...sessions.create(first), data: { name: 'ada' } });
    scripted.ask(first, { opensSubscription: true, procedure: greet });
    await expect
      .poll(() => {
        return scripted.sent.length;
      })
      .toBe(1);

    expect((await notifyCounting(2, false)).clones).toBe(0);

    const read = await notifyCounting(2, true);
    const [copy] = read.result;

    expect(read.clones).toBe(1);
    expect(copy).toEqual({ name: 'ada' });
    expect(
      read.result.every((each) => {
        return each === copy;
      })
    ).toBe(true);

    sessions.updateData({ ...sessions.create(first), data: { name: 'bob' } });

    expect(await notifyCounting(1, true)).toEqual({
      clones: 1,
      result: [{ name: 'bob' }, { name: 'bob' }],
    });

    sessions.set({ ...sessions.create(first), data: { name: 'carol' } });

    expect(await notifyCounting(1, true)).toEqual({
      clones: 1,
      result: [{ name: 'carol' }, { name: 'carol' }],
    });

    // activity, or a timeout moved, copies nothing anew
    sessions.touch(first);
    sessions.updateSessionInactivityTimeout({
      ...sessions.create(first),
      sessionInactivityTimeout: 60_000,
    });

    expect((await notifyCounting(1, true)).clones).toBe(0);

    sessions.delete(first);

    expect(await notifyCounting(1, true)).toEqual({ clones: 0, result: [undefined, undefined] });
  });

  test("reads a connection's session for a filter by get, from a session manager that has no copy to give", async () => {
    const { [FILTERED_DATA_OF]: _, ...manager } = createSessionManager<string>();
    const scripted = createScriptedTransport();

    await using server = createServer<IServerTransportLike, string>({
      sessions: () => {
        return manager;
      },
      transport: scripted.transport,
    });
    const resolver = server.services.getNotificationResolver(greet, {
      serializer: { ...text, encodeNotification: text.encode },
    })((_request, response) => {
      return response('subscribed');
    });
    const seen: unknown[] = [];

    scripted.open(first);
    server.sessions.set({ ...server.sessions.create(first), data: 'ada' });
    scripted.ask(first, { opensSubscription: true, procedure: greet });
    await expect
      .poll(() => {
        return scripted.sent.length;
      })
      .toBe(1);
    await resolver.notify('to none', {
      filter: ({ session }) => {
        seen.push(session);

        return false;
      },
    });

    expect(seen).toEqual([{ data: 'ada' }]);
  });

  test('closes a connection whose timer its clock refuses as it opens, the refusal reported with it, and nothing keeps it', async () => {
    // a delay no timer of the transport's has
    const timeout = 61_000;

    for (const isOpenedFirst of [false, true]) {
      const refusal = new Error('the clock refuses it');
      const control = { isRefusing: true };
      const clock: IClock = {
        Date: globalThis.Date,
        clearInterval: (id) => {
          PLATFORM_CLOCK.clearInterval(id);
        },
        clearTimeout: (id) => {
          PLATFORM_CLOCK.clearTimeout(id);
        },
        performance: globalThis.performance,
        setInterval: (callback, delay) => {
          return PLATFORM_CLOCK.setInterval(callback, delay);
        },
        setTimeout: (callback, delay) => {
          if (control.isRefusing && delay === timeout) {
            throw refusal;
          }

          return PLATFORM_CLOCK.setTimeout(callback, delay);
        },
      };
      const transport = createHTTPTransportServer({
        clock,
        createServer: (listener) => {
          return createHTTP(listener);
        },
      });
      const { port } = await transport.start({ address: '127.0.0.1', findOpenPort: true });

      await using client = createHTTPClient({ transport: { isListening: false } });
      await using later = createHTTPClient({ transport: { isListening: false } });

      if (isOpenedFirst) {
        await client.connect({ host: '127.0.0.1', port });
      }

      await using server = createServer({ transport }, { connectionInactivityTimeout: timeout });
      const reports = recordReports(server);
      const closed: string[] = [];

      transport.on('close', (_, connectionHandle) => {
        closed.push(connectionHandle);
      });
      server.services.getRequestResolver(greet, { serializer: text })((request, response) => {
        return response(request.payload);
      });

      const greetingOf = ({ services }: typeof client) => {
        return services.getRequest(greet, { serializer: text });
      };

      // its connection closed as it opens or as it speaks: what this end hears of it is not the point
      await (
        isOpenedFirst ? greetingOf(client)('hi') : client.connect({ host: '127.0.0.1', port })
      ).catch(noop);
      await expect
        .poll(
          () => {
            return closed.length;
          },
          { timeout: 10_000 }
        )
        .toBe(1);

      const gauges = server.gauges();

      expect(reports).toEqual([[refusal, closed[0]]]);
      expect([
        gauges.router.counts['connections'],
        gauges.router.orphans,
        gauges.server.counts['connections'],
        gauges.transport.counts['connections'],
      ]).toEqual([0, 0, 0, 0]);
      expect(server.health().status).toBe('pass');

      control.isRefusing = false;
      await later.connect({ host: '127.0.0.1', port });
      await expect(greetingOf(later)('later')).resolves.toBe('later');
      expect([reports.length, closed.length]).toEqual([1, 1]);
    }
  });

  test('closes a connection whose timer its clock refuses as its session ends, the refusal reported with it, and the delete returns', async () => {
    const clock = createTestClock();
    const control = refuseOn(clock, 60);
    const scripted = createSessionServer(forever, { clock, connectionInactivityTimeout: 60 });

    await using server = scripted.server;
    const reports = recordReports(server);

    scripted.open(first);
    server.sessions.getOrElseSet(first);
    control.isRefusing = true;

    expect(server.sessions.delete(first)).toBe(true);
    expect(reports).toEqual([[control.refusal, first]]);
    // in a later turn than the report
    expect(scripted.closed).toEqual([]);

    control.isRefusing = false;
    await answered(scripted, second);

    expect(scripted.closed).toEqual([first]);
    expect(reports).toHaveLength(1);
  });

  test('closes a connection whose timer its clock refuses as its last listen ends, the refusal reported with it', async () => {
    for (const hasSession of [true, false]) {
      const clock = createTestClock();
      const control = refuseOn(clock, 100);
      const scripted = createSessionServer(forever, {
        clock,
        connectionInactivityTimeout: hasSession ? Infinity : 100,
      });

      await using server = scripted.server;
      const reports = recordReports(server);

      scripted.open(first);

      if (hasSession) {
        server.sessions.set({
          ...server.sessions.create(first),
          connectionInactivityTimeout: 100,
        });
      }

      scripted.listen(first, true);
      control.isRefusing = true;
      scripted.listen(first, false);
      control.isRefusing = false;
      await answered(scripted, second);

      expect(reports, String(hasSession)).toEqual([[control.refusal, first]]);
      expect(scripted.closed, String(hasSession)).toEqual([first]);
    }
  });

  test('keeps a connection whose timer its clock refuses as a message comes, the refusal reported with it, its call answered and the timer it had running on', async () => {
    for (const refused of ['own', 'connection', 'session'] as const) {
      const clock = createTestClock();
      const control = refuseOn(clock, 100);
      const scripted = createSessionServer(forever, {
        clock,
        connectionInactivityTimeout: refused === 'own' ? 100 : Infinity,
      });

      await using server = scripted.server;
      const reports = recordReports(server);

      scripted.open(first);

      if (refused !== 'own') {
        server.sessions.set({
          ...server.sessions.create(first),
          ...forever,
          [`${refused}InactivityTimeout`]: 100,
        });
      }

      clock.tick(50);
      control.isRefusing = true;
      await answered(scripted, first);

      expect(reports, refused).toEqual([[control.refusal, first]]);

      clock.tick(49);
      control.isRefusing = false;
      await answered(scripted, second);

      expect([scripted.closed, server.sessions.has(first)], refused).toEqual([
        [],
        refused !== 'own',
      ]);

      // the first due, whatever the message was to restart
      clock.tick(1);
      await answered(scripted, second);

      expect([scripted.closed, server.sessions.has(first)], refused).toEqual(
        refused === 'session' ? [[], false] : [[first], refused === 'connection']
      );
      expect(reports, refused).toHaveLength(1);
    }
  });

  test('keeps a connection whose timer its clock refuses as a message comes during a listen, its call answered and no connection timer left running', async () => {
    for (const refused of [100, 1_000]) {
      const clock = createTestClock();
      const control = refuseOn(clock, refused);
      const scripted = createSessionServer(forever, { clock });

      await using server = scripted.server;
      const reports = recordReports(server);

      scripted.open(first);
      server.sessions.set({
        ...server.sessions.create(first),
        connectionInactivityTimeout: 100,
        sessionInactivityTimeout: 1_000,
      });
      scripted.listen(first, true);
      control.isRefusing = true;
      await answered(scripted, first);
      control.isRefusing = false;
      await answered(scripted, second);

      expect(reports, String(refused)).toEqual([[control.refusal, first]]);
      expect(scripted.closed, String(refused)).toEqual([]);
      expect(server.sessions.has(first), String(refused)).toBe(true);
      // the session's timer alone, the one from before the message
      expect(delaysOn(clock), String(refused)).toEqual([1_000]);
    }
  });

  test('an update, a reset or a touch whose timer its clock refuses fails its caller, the timer before it running on, and nothing is reported', async () => {
    type Sessions = IServer['sessions'];

    const rows: [refused: number, act: (sessions: Sessions) => unknown][] = [
      [
        300,
        (sessions) => {
          return sessions.updateConnectionInactivityTimeout({
            ...sessions.create(first),
            connectionInactivityTimeout: 300,
          });
        },
      ],
      [
        300,
        (sessions) => {
          return sessions.updateSessionInactivityTimeout({
            ...sessions.create(first),
            sessionInactivityTimeout: 300,
          });
        },
      ],
      [
        100,
        (sessions) => {
          sessions.resetConnectionInactivityTimeout({ connectionHandle: first }, 100);
        },
      ],
      [
        1_000,
        (sessions) => {
          sessions.resetSessionInactivityTimeout({ connectionHandle: first }, 1_000);
        },
      ],
      [
        100,
        (sessions) => {
          return sessions.touch(first);
        },
      ],
    ];

    for (const [index, [refused, act]] of rows.entries()) {
      const clock = createTestClock();
      const control = refuseOn(clock, refused);
      const scripted = createSessionServer(forever, { clock });

      await using server = scripted.server;
      const reports = recordReports(server);

      scripted.open(first);
      server.sessions.set({
        ...server.sessions.create(first),
        connectionInactivityTimeout: 100,
        sessionInactivityTimeout: 1_000,
      });
      clock.tick(10);
      control.isRefusing = true;

      expect(() => {
        act(server.sessions);
      }, String(index)).toThrow(control.refusal);

      control.isRefusing = false;
      await answered(scripted, second);

      expect(server.sessions.get(first), String(index)).toMatchObject({
        connectionInactivityTimeout: 100,
        sessionInactivityTimeout: 1_000,
      });
      expect(duesOn(clock), String(index)).toEqual([90, 990]);
      expect([reports, scripted.closed], String(index)).toEqual([[], []]);
    }
  });
});

test('each server built with its transport gives its router the intake its options give', () => {
  const intake = { maximumUntakenEnvelopes: 0 };

  for (const build of [
    () => {
      return createWebSocketServer({ intake, transport: { WebSocketServer } });
    },
    () => {
      return createHTTPServer({
        intake,
        transport: {
          createServer: (listener) => {
            return createHTTP(listener);
          },
        },
      });
    },
    () => {
      return createWorkerServer({ intake, transport: { scope: new MessageChannel().port1 } });
    },
  ]) {
    expect(build).toThrow(ProgrammerError);
  }
});

test.describe("a server's dispose", () => {
  const IDLE = 5_000;
  const intake = { maximumUntakenEnvelopes: 1 };
  const news: IProcedure = {
    procedureId: 5,
    procedureKind: 'notifies',
    procedureName: 'news',
    serviceId: 1,
    serviceRevision: 1,
  };

  const isEmpty = (counts: Readonly<Record<string, number>>): boolean => {
    return Object.values(counts).every((count) => {
      return count === 0;
    });
  };

  test("a server's second dispose settles with the first, its transport disposed once", async () => {
    const { control, transport } = createActingServer();
    const server = createServer({ transport });
    const asked = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const steps: string[] = [];
    const disposeOnce = async () => {
      steps.push(await outcomeOf(server[Symbol.asyncDispose]()));
    };

    control.ending = async () => {
      asked.resolve();
      await gate.promise;

      throw new Error('the transport would not close');
    };

    const disposing = [disposeOnce(), disposeOnce()];

    expect(await outcomeOf(asked.promise)).toBe('settled');
    // what is ready runs: a dispose that did not wait for the transport would have settled
    await nextTask();
    steps.push('released');
    gate.resolve();
    await Promise.all(disposing);

    expect(steps).toEqual([
      'released',
      'the transport would not close',
      'the transport would not close',
    ]);
    expect(await outcomeOf(server[Symbol.asyncDispose]())).toBe('the transport would not close');
    expect(control.asked).toBe(1);
  });

  test('a server disposed as its transport tells a connection or a message keeps nothing and arms nothing', async () => {
    for (const event of ['connection', 'message'] as const) {
      const { clock, closed, deliver, open, transport } = createActingServer();
      let server: IServer | undefined = undefined;
      let disposed: Promise<void> | undefined;
      const disposeOf = () => {
        disposed ??= server?.[Symbol.asyncDispose]();
      };

      // ! ahead of the server's own listeners, which the emit under way still reaches
      if (event === 'connection') {
        transport.on('connection', disposeOf);
      } else {
        transport.on('message', disposeOf);
      }

      const built = createServer({ transport }, { connectionInactivityTimeout: IDLE });

      server = built;

      if (event === 'connection') {
        open(first);
      } else {
        deliver(requestOf(1), first);
      }

      expect(disposed, event).toBeDefined();
      expect(await outcomeOf(disposed), event).toBe('settled');

      const { router, server: own } = built.gauges();

      expect([own.counts['idle'], own.counts['connections']], event).toEqual([0, 0]);
      expect([router.counts['connections'], router.orphans], event).toEqual([0, 0]);
      expect(built.health().status, event).toBe('pass');
      await clock.tickAsync(IDLE * 2);
      expect(closed, event).toEqual([]);
    }
  });

  test('a server disposes of all it holds though its transport throws as it is let go of, and fails with it', async () => {
    const { control, open, refuse, transport } = createActingServer();
    const server = createServer({ transport }, { connectionInactivityTimeout: IDLE });

    open(first);
    server.sessions.set(server.sessions.create(first));

    const waiting = callOf(server.router, { connectionHandle: first });

    await nextTask();
    refuse();
    // * the last to fail, which the dispose does not give
    control.ending = () => {
      return Promise.reject(new Error('the close'));
    };

    const disposing = [server[Symbol.asyncDispose](), server[Symbol.asyncDispose]()];

    expect(await Promise.all(disposing.map(outcomeOf))).toEqual([ITS_OWN, ITS_OWN]);
    expect(control.asked).toBe(1);
    expect(await waiting).toBe(UNANSWERED);

    const { router, server: own, sessions } = server.gauges();

    expect(
      [own, router, sessions].map(({ counts }) => {
        return isEmpty(counts);
      })
    ).toEqual([true, true, true]);

    // * one removal that throws: that listener alone is left on the transport
    const once = createActingServer();
    const next = createServer({ transport: once.transport });

    once.refuse(1);
    expect(await outcomeOf(next[Symbol.asyncDispose]())).toBe(ITS_OWN);
    expect(await outcomeOf(next[Symbol.asyncDispose]())).toBe(ITS_OWN);
    expect(
      once.listeners().map(([, count]) => {
        return count;
      })
    ).toEqual([1]);
    expect(once.control.asked).toBe(1);
  });

  test("a server disposed as a session's end ends its subscription arms nothing", async () => {
    const { clock, closed, deliver, open, transport } = createActingServer();
    const server = createServer({ transport }, { connectionInactivityTimeout: IDLE });
    let disposed: Promise<void> | undefined;

    server.services.getNotificationResolver(news, {
      beforeRequest: server.requireSession,
      serializer: { ...text, encodeNotification: text.encode },
    })((_, response) => {
      return response('ok');
    });
    open(first);
    server.sessions.set({ ...server.sessions.create(first), sessionInactivityTimeout: 1_000 });
    deliver(requestOf(1, { opensSubscription: true, procedure: news }), first);
    await expect
      .poll(() => {
        return server.gauges().router.counts['notifiedSubscriptions'];
      })
      .toBe(1);

    server.router.on('debug', () => {
      disposed ??= server[Symbol.asyncDispose]();
    });
    await clock.tickAsync(1_000);

    expect(disposed).toBeDefined();
    expect(await outcomeOf(disposed)).toBe('settled');
    expect(isEmpty(server.gauges().server.counts)).toBe(true);
    await clock.tickAsync(IDLE * 2);
    expect(closed).toEqual([]);
  });

  test('a call made once a second dispose returned, the first letting go of its transport, fails unsent', async () => {
    const { control, open, transport } = createActingServer();
    const server = createServer({ transport });
    let call: Promise<string> | undefined;
    let second: Promise<void> | undefined;

    open(first);
    control.removing = () => {
      if (call === undefined) {
        // ! set before the dispose, which takes listeners off too
        call = Promise.resolve('not made');
        second = server[Symbol.asyncDispose]();
        call = callOf(server.router, { connectionHandle: first });
      }
    };

    const disposing = server[Symbol.asyncDispose]();

    expect(await outcomeOf(disposing)).toBe('settled');
    // * the one promise, its transport disposed once
    expect(second).toBe(disposing);
    expect(control.asked).toBe(1);

    expect(await call).toBe(UNSENT);
    expect(control.sent).toBe(0);
  });

  test('a server disposed as its transport pauses a connection opens no call for the message taken behind', async () => {
    for (const what of ['request', 'text'] as const) {
      const { control, deliver, open, transport } = createActingServer();
      const server = createServer({ transport }, { connectionInactivityTimeout: IDLE, intake });
      const errors = heardBy(server.router);
      let disposed: Promise<void> | undefined;
      let ran = 0;

      server.router.registerResolver(
        Object.assign(() => {
          ran += 1;

          return new Promise<void>(noop);
        }, ECHO)
      );
      open(first);
      control.pausing = () => {
        disposed ??= server[Symbol.asyncDispose]();
      };
      deliver(what === 'text' ? 'text' : requestOf(1), first);

      expect(disposed, what).toBeDefined();
      expect(await outcomeOf(disposed), what).toBe('settled');
      // the message's turn, queued by now, has run
      await nextTask();

      const { router } = server.gauges();

      expect([router.counts['answeringCalls'], router.orphans, ran], what).toEqual([0, 0, 0]);
      expect(server.health().status, what).toBe('pass');
      expect(errors, what).toEqual([]);
    }
  });

  test("what a transport throws as a server's dispose resumes a connection is told on error, the dispose settling", async () => {
    const { control, deliver, open, transport } = createActingServer();
    const server = createServer({ transport }, { intake });
    const errors = heardBy(server.router);
    let disposed: Promise<void> | undefined;

    open(first);
    control.pausing = () => {
      disposed ??= server[Symbol.asyncDispose]();
    };
    control.resuming = () => {
      throw new Error('no resume');
    };
    deliver(requestOf(1), first);

    expect(disposed).toBeDefined();
    expect(await outcomeOf(disposed)).toBe('settled');
    await nextTask();
    expect(errors).toEqual([['no resume', first]]);
  });

  test('what a transport throws as it pauses a connection is told on error though its server is disposed meanwhile', async () => {
    const { control, deliver, open, transport } = createActingServer();
    const server = createServer({ transport }, { intake });
    const errors = heardBy(server.router);
    let disposed: Promise<void> | undefined;

    open(first);
    control.pausing = () => {
      disposed ??= server[Symbol.asyncDispose]();

      throw new Error('no pause');
    };
    deliver(requestOf(1), first);

    expect(disposed).toBeDefined();
    expect(await outcomeOf(disposed)).toBe('settled');
    await nextTask();
    expect(errors).toEqual([['no pause', first]]);
  });

  test('a server whose clock throws as a timer is cleared has each call settle, the throw told on error', async () => {
    // a server with a connection open, and one call it answers, which waits on its signal
    const holding = ({ hasSession = false }: { hasSession?: boolean } = {}) => {
      const acting = createActingServer();
      const { deliver, open, transport } = acting;
      const server = createServer({ transport }, { connectionInactivityTimeout: IDLE });
      const errors = heardBy(server.router);
      const signals: AbortSignal[] = [];

      server.router.registerResolver(
        Object.assign(({ signal }: { signal: AbortSignal }) => {
          signals.push(signal);

          return new Promise<void>(noop);
        }, ECHO)
      );
      open(first);

      if (hasSession) {
        server.sessions.set({
          ...server.sessions.create(first),
          connectionInactivityTimeout: IDLE,
          sessionInactivityTimeout: IDLE * 10,
        });
      }

      deliver(requestOf(1), first);

      return { ...acting, errors, server, signals };
    };

    for (const hasSession of [false, true]) {
      for (const ending of ['answers', 'close', 'dispose', 'timeouts'] as const) {
        const what = `${ending}, ${hasSession ? 'a session' : 'no session'}`;
        const { clock, close, control, deliver, errors, server, signals } = holding({ hasSession });
        const ids: number[] = [];
        const calls = [1, 2, 3].map(() => {
          return callOf(server.router, {
            connectionHandle: first,
            ids,
            ...(ending === 'timeouts' ? { timeout: 200 } : {}),
          });
        });
        let disposed: Promise<void> | undefined;

        await nextTask();
        expect([ids.length, signals.length], what).toEqual([3, 1]);
        control.uncleared = Infinity;

        if (ending === 'answers') {
          for (const id of ids) {
            deliver(resultOf(id), first);
          }
        } else if (ending === 'close') {
          close(first);
        } else if (ending === 'dispose') {
          disposed = server[Symbol.asyncDispose]();
        } else {
          await clock.tickAsync(200);
        }

        const outcomes = await Promise.all(calls);

        await nextTask();
        expect(outcomes, what).toEqual(
          Array<unknown>(3).fill(
            {
              answers: 'settled',
              close: 'the connection closed before the answer',
              dispose: UNANSWERED,
              timeouts: expect.stringContaining('200 milliseconds'),
            }[ending]
          )
        );
        expect(
          new Set(
            errors.map(([message]) => {
              return message;
            })
          ),
          what
        ).toEqual(new Set([UNCLEARED]));
        expect(await outcomeOf(disposed), what).toBe('settled');

        if (ending === 'close' || ending === 'dispose') {
          const { server: own, sessions } = server.gauges();

          expect(signals[0]?.aborted, what).toBe(true);
          expect([isEmpty(own.counts), isEmpty(sessions.counts)], what).toEqual([true, true]);
        }
      }
    }

    // * a silence timer it did not clear closes no connection that spoke since, and one that goes
    // silent is closed once
    const speaking = holding();

    await nextTask();
    speaking.control.uncleared = 1;

    for (let spoken = 0; spoken < 8; spoken += 1) {
      speaking.deliver(resultOf(900 + spoken), first);
      await speaking.clock.tickAsync(IDLE / 4);
    }

    expect(
      speaking.errors.map(([message]) => {
        return message;
      })
    ).toContain(UNCLEARED);
    expect(speaking.closed).toEqual([]);
    await speaking.clock.tickAsync(IDLE * 2);
    expect(speaking.closed).toEqual([first]);

    // * nor does it once its server is disposed
    const silent = holding();

    await nextTask();
    silent.control.uncleared = Infinity;
    expect(await outcomeOf(silent.server[Symbol.asyncDispose]())).toBe('settled');
    await silent.clock.tickAsync(IDLE * 2);
    expect(silent.closed).toEqual([]);

    // * a listener of `error` that disposes of the server as it hears the clock leaves it nothing
    const hearing = holding();
    let disposed: Promise<void> | undefined;

    hearing.server.router.on('error', () => {
      disposed ??= hearing.server[Symbol.asyncDispose]();
    });
    await nextTask();
    hearing.control.uncleared = 1;
    hearing.deliver(resultOf(900), first);
    await nextTask();
    expect(disposed).toBeDefined();
    expect(await outcomeOf(disposed)).toBe('settled');
    expect(isEmpty(hearing.server.gauges().server.counts)).toBe(true);
    await hearing.clock.tickAsync(IDLE * 2);
    expect(hearing.closed).toEqual([]);
  });

  test('a server whose own router was disposed first gives what its transport throws as it is let go of', async () => {
    const { control, refuse, transport } = createActingServer();
    const server = createServer({ transport });
    const errors = heardBy(server.router);

    refuse(1);

    expect(
      thrownBy(() => {
        server.router[Symbol.dispose]();
      })
    ).toBe(ITS_OWN);
    expect(await outcomeOf(server[Symbol.asyncDispose]())).toBe(ITS_OWN);
    expect(await outcomeOf(server[Symbol.asyncDispose]())).toBe(ITS_OWN);
    expect([errors, control.asked]).toEqual([[], 1]);
  });

  test("a dispose made while its router's first one runs gives what that one threw", async () => {
    for (const what of [
      'the server',
      'the server, ahead of the throw',
      'the server, ahead of the throw, its transport throwing at once',
      'the router',
    ] as const) {
      const { control, refuse, transport } = createActingServer();
      const isAhead = what.startsWith('the server, ahead of the throw');
      const server = createServer({
        transport: what.endsWith('at once')
          ? {
              ...transport,
              [Symbol.asyncDispose]: () => {
                throw new Error('the close');
              },
            }
          : transport,
      });
      let isServers = false;
      let isWithin = false;
      let within: Promise<string> | undefined;
      const disposeWithin = (): void => {
        if (isWithin) {
          return;
        }

        // ! set before the dispose, which takes listeners off too
        isWithin = true;

        const own = thrownBy(() => {
          server.router[Symbol.dispose]();
        });

        if (what === 'the router') {
          within = Promise.resolve(own);

          return;
        }

        isServers = true;
        within = outcomeOf(server[Symbol.asyncDispose]());
      };

      // * ahead of the throw, the removal under way alone throws
      if (!isAhead) {
        refuse(1);
      }

      const { removing } = control;

      control.removing = () => {
        // * the server's own listeners alone are left: what they throw is not what it gives
        if (isServers) {
          throw new Error(NEXT_ONE);
        }

        if (isAhead && !isWithin) {
          disposeWithin();

          throw new Error(ITS_OWN);
        }

        removing?.();
        // * the second removal: the first one threw by now
        disposeWithin();
      };

      expect(
        thrownBy(() => {
          server.router[Symbol.dispose]();
        }),
        what
      ).toBe(ITS_OWN);
      // * the router's own is a later one, which returns
      expect(await within, what).toBe(what === 'the router' ? 'returned' : ITS_OWN);
      expect(await outcomeOf(server[Symbol.asyncDispose]()), what).toBe(ITS_OWN);
    }
  });

  // decision 0003
  test("a later synchronous dispose of a server's router returns in silence, trying again the listeners that stayed", async () => {
    const { control, refuse, transport } = createActingServer();
    const server = createServer({ transport });
    const dispose = (): string => {
      return thrownBy(() => {
        server.router[Symbol.dispose]();
      });
    };
    let asked = 0;

    refuse();
    expect([dispose(), dispose()]).toEqual([ITS_OWN, 'returned']);
    control.removing = () => {
      asked += 1;
    };
    expect(dispose()).toBe('returned');
    expect(asked, 'its three listeners').toBe(3);
    expect(dispose()).toBe('returned');
    expect(asked, 'none left').toBe(3);
    expect(await outcomeOf(server[Symbol.asyncDispose]())).toBe(ITS_OWN);
    expect(await outcomeOf(server[Symbol.asyncDispose]())).toBe(ITS_OWN);

    // * a dispose made within a removal takes none off: each is the first dispose's
    const acting = createActingServer();
    const next = createServer({ transport: acting.transport });
    const within: string[] = [];
    let removals = 0;

    acting.control.removing = () => {
      removals += 1;

      // ! bounded, and counted ahead of the dispose: asked again, each would make another without end
      if (removals <= 10) {
        within.push(
          thrownBy(() => {
            next.router[Symbol.dispose]();
          })
        );
      }
    };
    next.router[Symbol.dispose]();
    expect(removals, 'each asked once').toBe(3);
    expect(within).toEqual(['returned', 'returned', 'returned']);
    acting.control.removing = undefined;
    expect(await outcomeOf(next[Symbol.asyncDispose]())).toBe('settled');
  });

  // decision 0003
  test("leaves its router's listeners to the first dispose while that one runs, which gives the first throw", async () => {
    for (const which of ['its router', 'the server'] as const) {
      const { control, listeners, transport } = createActingServer();
      const server = createServer({ transport });
      let removals = 0;

      control.removing = () => {
        removals += 1;

        const words = String(removals);

        // * the router's own three, its first dispose under way. ! Bounded: a later dispose that took
        // a listener off would make another within it
        if (removals <= 3) {
          thrownBy(() => {
            server.router[Symbol.dispose]();
          });
        }

        throw new Error(words);
      };

      if (which === 'its router') {
        expect(
          thrownBy(() => {
            server.router[Symbol.dispose]();
          })
        ).toBe('1');
        expect(removals, 'each asked once').toBe(3);
      } else {
        expect(await outcomeOf(server[Symbol.asyncDispose]())).toBe('1');
        expect(removals, 'each asked once, its own four after').toBe(7);
      }

      expect(listeners().length, which).toBe(4);
    }
  });

  // decision 0045
  test("a server disposed while its router's first dispose runs asks its transport once what that router held was let go", async () => {
    const { clock, control, open, transport } = createActingServer();
    const server = createServer({ transport });
    let left: number | undefined;
    let whole: Promise<string> | undefined;

    open(first);

    const waiting = callOf(server.router, { connectionHandle: first });

    await nextTask();
    expect(clock.countTimers(), "its call's timeout").toBeGreaterThan(0);
    control.ending = () => {
      left = clock.countTimers();

      return Promise.resolve();
    };
    control.removing = () => {
      if (whole === undefined) {
        // ! set before the dispose, which takes listeners off too
        whole = Promise.resolve('not made');
        whole = outcomeOf(server[Symbol.asyncDispose]());
      }
    };
    server.router[Symbol.dispose]();
    expect(await whole).toBe('settled');
    expect(left, 'its timers, as its transport is asked').toBe(0);
    expect(await waiting).toBe(UNANSWERED);
  });

  // decision 0003
  test("takes its router's listeners off its transport first, then its own, and gives the first refusal", async () => {
    const { control, transport } = createActingServer();
    const server = createServer({ transport });

    control.removing = () => {
      throw new Error(`no ${String(control.removals.at(-1))}`);
    };
    expect(await outcomeOf(server[Symbol.asyncDispose]())).toBe('no connection');
    expect(control.removals).toEqual([
      'connection',
      'message',
      'close',
      'connection',
      'message',
      'listen',
      'close',
    ]);
  });

  // spec 13.7
  test('hears a connection close as any listener is taken off its transport, and tells its session ended', async () => {
    for (let which = 1; which <= 7; which += 1) {
      const { close, control, open, transport } = createActingServer();
      const server = createServer({ transport });
      let ended = 0;

      open(first);
      server.sessions.set(server.sessions.create(first));
      server.sessions.on('deleted', () => {
        ended += 1;
      });
      control.removing = () => {
        if (control.removals.length === which) {
          close(first);
        }
      };
      expect(await outcomeOf(server[Symbol.asyncDispose]())).toBe('settled');
      expect(ended, `within the removal ${String(which)}`).toBe(1);
    }
  });

  test('a router disposed cleanly gives nothing on a later dispose, though its transport throws since', async () => {
    const { control, listeners, refuse, transport } = createActingServer();
    const server = createServer({ transport });
    let asked = 0;

    expect(await outcomeOf(server[Symbol.asyncDispose]())).toBe('settled');
    refuse();

    const { removing } = control;

    // * counted, since a later dispose returns whatever its transport throws
    control.removing = () => {
      asked += 1;
      removing?.();
    };
    expect(
      thrownBy(() => {
        server.router[Symbol.dispose]();
      })
    ).toBe('returned');
    expect(asked).toBe(0);
    expect(await outcomeOf(server[Symbol.asyncDispose]())).toBe('settled');
    expect([listeners(), control.asked]).toEqual([[], 1]);
  });

  // spec 13.7
  test('what a server whose router alone was disposed hears of its transport', async () => {
    const second: Handle = 'type=WS;ip=127.0.0.1;port=50002;ordinal=1';
    const { clock, close, closed, deliver, listen, open, transport } = createActingServer();
    const server = createServer({ transport }, { connectionInactivityTimeout: IDLE });
    const deleted: string[] = [];

    server.sessions.on('deleted', ({ connectionHandle }) => {
      deleted.push(connectionHandle);
    });
    open(first);
    server.sessions.set(server.sessions.create(first));
    server.router[Symbol.dispose]();
    close(first);

    const left = server.gauges();

    expect([left.server.counts['connections'], left.sessions.counts['sessions']]).toEqual([0, 0]);
    expect(deleted).toEqual([first]);

    open(second);

    const { server: held } = server.gauges();

    expect([held.counts['connections'], held.counts['idle']]).toEqual([1, 1]);

    // * a message puts its close off, a listen held stops it, and that listen's end counts it afresh
    await clock.tickAsync(IDLE * 0.75);
    deliver(requestOf(1), second);
    await clock.tickAsync(IDLE * 0.75);
    expect(closed).toEqual([]);
    listen(second, true);
    await clock.tickAsync(IDLE * 2);
    expect(closed).toEqual([]);
    listen(second, false);
    await clock.tickAsync(IDLE * 2);
    expect(closed).toEqual([second]);

    close(second);
    await nextTask();
    expect(isEmpty(server.gauges().server.counts)).toBe(true);
    await server[Symbol.asyncDispose]();
  });

  test("ends its transport's start as it is disposed", async () => {
    const { asked, held, release } = heldStartOf(createMemoryBroker().adapter({ id: 'server' }));
    const participant = createBrokerParticipant({ adapter: held });
    const transport = participant.server({ names: ['interop'] });
    const server = createServer({ transport });
    const starting = outcomeOf(transport.start());

    await expect
      .poll(() => {
        return asked;
      })
      .toEqual(['start']);
    // its adapter's start held still
    expect(await outcomeOf(server[Symbol.asyncDispose]())).toBe('settled');
    expect(transport.isClosed()).toBe(true);
    expect(await starting).toBe('the transport server stopped as it started');

    release();
    await participant.stop();
  });

  test('disposes its transport for good, a start after it refused', async () => {
    const transport = createWebSocketTransportServer({ WebSocketServer });
    const server = createServer({ transport });

    await server[Symbol.asyncDispose]();

    const refused = transport.start();

    await expect(refused).rejects.toBeInstanceOf(ProgrammerError);
    await expect(refused).rejects.toThrow('the transport server is disposed');
    expect(transport.isUninitialized(), 'its state kept').toBe(true);

    // * a transport with no dispose of its own: stopped, once
    const { control, transport: stopped } = createScriptedTransport();
    const stopping = createServer({ transport: stopped });

    await stopping[Symbol.asyncDispose]();
    await stopping[Symbol.asyncDispose]();
    expect(control.stops).toBe(1);

    // * one whose dispose throws as it is asked
    const { transport: breaking } = createActingServer();
    const failing = createServer({
      transport: Object.assign(breaking, {
        [Symbol.asyncDispose]: () => {
          throw new Error('asked');
        },
      }),
    });

    expect(await outcomeOf(failing[Symbol.asyncDispose]())).toBe('asked');
  });
});

test.describe("the calls a session's listener makes", () => {
  const refresh: IProcedure = {
    procedureId: 9,
    procedureKind: 'command',
    procedureName: 'refresh',
    serviceId: 1,
    serviceRevision: 1,
  };
  const news: IProcedure = {
    procedureId: 5,
    procedureKind: 'notifies',
    procedureName: 'news',
    serviceId: 1,
    serviceRevision: 1,
  };
  /** A procedure of a service nobody offers, refused in the turn that reads its request. */
  const lost: IProcedure = { ...echo, procedureName: 'lost', serviceId: 8 };

  /** What the client reads, in order: a request by its procedure, a failure by its code. */
  const readOf = ({ sent }: Pick<ReturnType<typeof createScriptedTransport>, 'sent'>) => {
    return sent.map(({ envelope }) => {
      if (envelope?.kind === EnvelopeKind.REQUEST) {
        return ['REQUEST', envelope.header.procedureId];
      }

      if (envelope?.kind === EnvelopeKind.FAILURE) {
        return ['FAILURE', envelope.failure.code];
      }

      return [envelope?.kind === EnvelopeKind.RESULT ? 'RESULT' : 'OTHER'];
    });
  };

  /**
   * Has a listener of `event` ask `refresh` of its session's connection, the first time alone, and
   * gives how each call it made settled.
   */
  const askAt = (
    server: IServer,
    event: 'created' | 'deleted' | 'lastActivityChanged' | 'sessionInactivityTimeoutReached'
  ) => {
    const made: Promise<string>[] = [];

    server.sessions.on(event, () => {
      if (made.length === 0) {
        made.push(
          outcomeOf(server.services.getCommand(refresh, { serializer: text }).to(first)('now'))
        );
      }
    });

    return made;
  };

  // spec 9.0
  test("a call a session listener makes as a message comes goes behind what that message's turn answers", async () => {
    const clock = createTestClock();
    const { ask, open, sent, server: built } = createSessionServer(forever, { clock });

    await using server = built;

    open(first);
    server.sessions.set(server.sessions.create(first));

    const made = askAt(server, 'lastActivityChanged');

    // * its activity is told once the millisecond changed
    await clock.tickAsync(1);
    ask(first, { procedure: lost });
    await expect
      .poll(() => {
        return readOf({ sent });
      })
      .toEqual([
        ['FAILURE', ProtocolCode.SERVICE_UNKNOWN],
        ['REQUEST', refresh.procedureId],
      ]);
    expect(made).toHaveLength(1);
  });

  // spec 9.0
  test("the failures of the subscriptions of a session its listener deletes as a message comes go behind what that message's turn answers", async () => {
    const clock = createTestClock();
    const { ask, open, sent, server: built } = createSessionServer(forever, { clock });

    await using server = built;

    server.services.getNotificationResolver(news, {
      serializer: { ...text, encodeNotification: text.encode },
    })((_, response) => {
      return response('');
    });
    open(first);
    server.sessions.set(server.sessions.create(first));
    ask(first, { opensSubscription: true, procedure: news });
    await expect
      .poll(() => {
        return readOf({ sent });
      })
      .toEqual([['RESULT']]);
    server.sessions.on('lastActivityChanged', ({ session }) => {
      server.sessions.delete(session.connectionHandle);
    });

    await clock.tickAsync(1);
    ask(first, { procedure: lost });
    await expect
      .poll(() => {
        return readOf({ sent }).slice(1);
      })
      .toEqual([
        ['FAILURE', ProtocolCode.SERVICE_UNKNOWN],
        ['FAILURE', ProtocolCode.SESSION_REQUIRED],
      ]);
  });

  // spec 9.0
  test('a call whose session a listener deletes as its message comes runs in the session it came in', async () => {
    const clock = createTestClock();
    const { ask, open, sent, server: built } = createSessionServer(forever, { clock });

    await using server = built;

    open(first);
    server.sessions.set(server.sessions.create(first));
    server.sessions.on('lastActivityChanged', ({ session }) => {
      server.sessions.delete(session.connectionHandle);
    });

    await clock.tickAsync(1);
    ask(first, { procedure: echo });
    await expect
      .poll(() => {
        return readOf({ sent });
      })
      .toEqual([['RESULT']]);
    // the next one, in none, is refused
    ask(first, { procedure: echo });
    await expect
      .poll(() => {
        return readOf({ sent });
      })
      .toEqual([['RESULT'], ['FAILURE', ProtocolCode.SESSION_REQUIRED]]);
    expect(server.sessions.has(first)).toBe(false);
  });

  // spec 13.6 and 9.0
  test('a call that subscribes in a session a listener deletes as its message comes is ended right behind its answer', async () => {
    const clock = createTestClock();
    const { ask, open, sent, server: built } = createSessionServer(forever, { clock });

    await using server = built;

    const { notify } = server.services.getNotificationResolver(news, {
      serializer: { ...text, encodeNotification: text.encode },
    })((_, response) => {
      return response('');
    });

    open(first);
    server.sessions.set(server.sessions.create(first));
    server.sessions.on('lastActivityChanged', ({ session }) => {
      server.sessions.delete(session.connectionHandle);
    });

    await clock.tickAsync(1);
    ask(first, { opensSubscription: true, procedure: news });
    await expect
      .poll(() => {
        return readOf({ sent });
      })
      .toEqual([['RESULT'], ['FAILURE', ProtocolCode.SESSION_REQUIRED]]);
    // no notification reaches it
    await notify('x');
    expect(sent).toHaveLength(2);
  });

  // spec 13.6
  test('a call that would subscribe, refused once its session ended, gets its failure alone', async () => {
    const { ask, open, sent, server: built } = createSessionServer(forever);

    await using server = built;

    server.services.getNotificationResolver(news, {
      serializer: { ...text, encodeNotification: text.encode },
    })((request, response) => {
      response.registerNotification();
      server.sessions.delete(request.connectionHandle);

      return response(null, { code: 7, detail: '' });
    });
    open(first);
    server.sessions.set(server.sessions.create(first));
    ask(first, { opensSubscription: true, procedure: news });
    await expect
      .poll(() => {
        return readOf({ sent });
      })
      .toEqual([['FAILURE', 7]]);
    await sleep(0);
    expect(sent).toHaveLength(1);
  });

  // spec 9.0: its transport hands it on within the listener of another's report
  test('a call handed within a telling runs in the session its message came in', async () => {
    const { ask, emitter, open, sent, server: built } = createSessionServer(forever);

    await using server = built;

    open(first);
    server.sessions.set(server.sessions.create(first));
    server.router.on('error', () => {
      ask(first, { procedure: echo });
      server.sessions.delete(first);
    });
    emitter.emit('message', { data: Uint8Array.of(0x0a, 0x02) }, first);
    await expect
      .poll(() => {
        return readOf({ sent });
      })
      .toEqual([['RESULT']]);
  });

  // spec 9.0
  test('a call whose session the turn ahead of it ends runs in the session it came in', async () => {
    const { ask, open, sent, server: built } = createSessionServer(forever);

    await using server = built;
    const ending: IProcedure = { ...echo, procedureId: 41, procedureName: 'ending' };

    server.services.getRequestResolver(ending, {
      beforeRequest: () => {
        ask(first, { procedure: echo });

        return server.sessions.delete(first);
      },
      serializer: text,
    })((request, response) => {
      return response(request.payload);
    });
    open(first);
    server.sessions.set(server.sessions.create(first));
    ask(first, { procedure: ending });
    await expect
      .poll(() => {
        return readOf({ sent });
      })
      .toEqual([['RESULT'], ['RESULT']]);
    expect(server.sessions.has(first)).toBe(false);
  });

  // spec 9.0
  test("a call a session listener makes as a message comes goes among what that message's turn defers, in the order deferred", async () => {
    const clock = createTestClock();
    const {
      ask,
      open,
      sent,
      server: built,
    } = createSessionServer(forever, {
      clock,
      credentials: {
        verify: () => {
          return Promise.resolve(undefined);
        },
      },
    });

    await using server = built;

    open(first);
    server.sessions.set(server.sessions.create(first));

    const made = askAt(server, 'lastActivityChanged');

    await clock.tickAsync(1);
    // * its transport carried nothing beside it: the refusal is deferred
    ask(first, { credential: { scheme: CredentialScheme.ELSEWHERE }, procedure: greet });
    await expect
      .poll(() => {
        return readOf({ sent });
      })
      .toEqual([
        ['REQUEST', refresh.procedureId],
        ['FAILURE', ProtocolCode.SESSION_REQUIRED],
      ]);
    expect(made).toHaveLength(1);
  });

  // spec 9.0
  test('a call a session listener makes as its connection closes fails unsent', async () => {
    const { emitter, open, sent, server: built } = createSessionServer(forever);

    await using server = built;
    const traced: string[] = [];

    open(first);
    server.sessions.set(server.sessions.create(first));
    server.router.on('debug', ({ direction }) => {
      traced.push(direction);
    });

    const made = askAt(server, 'deleted');

    emitter.emit('close', true, first);

    expect(await Promise.all(made)).toEqual([`${first} is not an open connection`]);
    expect(traced).toEqual([]);
    expect(sent).toEqual([]);
  });

  // spec 13.7
  test('a call a session listener makes as a session timeout ends its session goes behind the failures of its subscriptions', async () => {
    const clock = createTestClock();
    const { ask, open, sent, server: built } = createSessionServer(forever, { clock });

    await using server = built;

    server.services.getNotificationResolver(news, {
      serializer: { ...text, encodeNotification: text.encode },
    })((_, response) => {
      return response('');
    });
    open(first);
    server.sessions.set({ ...server.sessions.create(first), sessionInactivityTimeout: 1_000 });
    ask(first, { opensSubscription: true, procedure: news });
    await expect
      .poll(() => {
        return readOf({ sent });
      })
      .toEqual([['RESULT']]);

    const made = askAt(server, 'sessionInactivityTimeoutReached');

    await clock.tickAsync(1_000);
    await expect
      .poll(() => {
        return readOf({ sent }).slice(1);
      })
      .toEqual([
        ['FAILURE', ProtocolCode.SESSION_REQUIRED],
        ['REQUEST', refresh.procedureId],
      ]);
    expect(made).toHaveLength(1);
  });

  // spec 9.0
  test('a call a session listener makes as a resolver stores its session goes ahead of what that resolver answers', async () => {
    const { ask, open, sent, server: built } = createSessionServer(forever);

    await using server = built;

    open(first);

    const made = askAt(server, 'created');

    ask(first, { procedure: openSession });
    await expect
      .poll(() => {
        return readOf({ sent });
      })
      .toEqual([['REQUEST', refresh.procedureId], ['RESULT']]);
    expect(made).toHaveLength(1);
  });

  // spec 13.7
  test("a resolver reads its session's activity as of its own message", async () => {
    const whoami: IProcedure = { ...echo, procedureId: 4, procedureName: 'whoami' };
    const clock = createTestClock();
    const { ask, open, sent, server: built } = createSessionServer(forever, { clock });

    await using server = built;
    const read: (number | undefined)[] = [];

    server.services.getRequestResolver(whoami, { serializer: text })((request, response) => {
      read.push(server.sessions.get(request.connectionHandle)?.lastActivity);

      return response('');
    });
    open(first);

    const stored = server.sessions.set(server.sessions.create(first));

    await clock.tickAsync(60);
    ask(first, { procedure: whoami });
    await expect
      .poll(() => {
        return readOf({ sent });
      })
      .toEqual([['RESULT']]);
    expect(read).toEqual([stored.lastActivity + 60]);
  });

  test("a router built without its server's options tells a session's event outside its telling", async () => {
    const outside = [
      ['REQUEST', refresh.procedureId],
      ['FAILURE', ProtocolCode.SERVICE_UNKNOWN],
    ];
    const builders: [
      how: string,
      given: (options?: IRouterServerOptions) => IRouterServerOptions | undefined,
      read: (number | string)[][],
    ][] = [
      [
        'drops them',
        () => {
          return undefined;
        },
        outside,
      ],
      [
        'copies them by name',
        (options) => {
          return Object.fromEntries(Object.entries(options ?? {}));
        },
        outside,
      ],
      [
        'copies them by a spread',
        (options) => {
          return { ...options };
        },
        outside.toReversed(),
      ],
    ];

    for (const [how, given, read] of builders) {
      const clock = createTestClock();
      const { ask, open, sent, transport } = createScriptedTransport({ clock });

      await using server = createServer(
        layersOf({
          router: (beneath, options) => {
            return createRouterServer(beneath, given(options));
          },
          transport,
        })
      );

      open(first);
      server.sessions.set(server.sessions.create(first));

      const made = askAt(server, 'lastActivityChanged');

      await clock.tickAsync(1);
      ask(first, { procedure: lost });
      await expect
        .poll(
          () => {
            return readOf({ sent });
          },
          { message: how }
        )
        .toEqual(read);
      expect(made, how).toHaveLength(1);
    }
  });
});
