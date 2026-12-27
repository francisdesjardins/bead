import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, test } from '@playwright/test';
import { createTestClock, hasRef, timersBy } from '../../transport/__tests__/fixtures';
import type { IClock } from '../../runtime/clock';
import type { TransportServerConnectionHandle } from '../../transport/server-types';
import { createEmitter } from '../../runtime/emitter';
import { CancelError, ProgrammerError, TimeoutError } from '../../transport/errors';
import { nextTask } from '../../runtime/later-task';
import { noop } from '../../runtime/noop';
import {
  CLIENT_FAILURES,
  CredentialScheme,
  EnvelopeKind,
  FailureScope,
  LIMIT_DEFAULTS,
  ProtocolCode,
  SERVER_FAILURES,
} from '../../envelope/constants';
import { CapacityError, DisconnectError, FailureError } from '../../failures/errors';
import { createMetricsRegistry, type IMetricsRegistryInternal } from '../../debug/metrics-registry';
import { toSessionToken } from '../../envelope/identifiers';
import { connectionSessionOf } from '../../credentials/call-session';
import * as routerClient from '../router-client';
import * as routerServer from '../router-server';
import { createRouterCore } from '../core';
import * as serviceManager from '../../service/service-manager';
import { bytesOf, readEnvelope } from '../../envelope/envelope';
import type {
  Envelope,
  IAdmissionRequest,
  ICallSession,
  ICreditHeader,
  IFailure,
  INotificationHeader,
  IProcedure,
  IProcedureAddress,
  IDestinationHandler,
  IRequestHandler,
  IRequestHeader,
  IRequestResolver,
  IRequestResolverProps,
  IRouterCore,
  IRouterCorePort,
  ISessionRequest,
  ITransportCarried,
  OutgoingEnvelope,
} from '../types';
import { callIdsOf, countedOf, createLoopback, digestOf, envelopeOf, patternOf } from './fixtures';
import {
  type Handle,
  OPAQUE,
  TOKEN,
  answerOf,
  answersOf,
  cancelOf,
  chunkOf,
  codesOf,
  createAnswering,
  createPort,
  creditOf,
  echo,
  fromHexadecimal,
  headerOf,
  limits,
  lineOf,
  narrow,
  openerOn,
  openingBytesOf,
  options,
  payloadOf,
  piecesOf,
  requestOf,
  resolverOf,
  resultOf,
  resultOpeningOf,
  settledOf,
} from './core-fixtures';

// constants

const PACKAGE = JSON.parse(
  readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')
) as { exports: Record<string, string> };

// definition

test.describe('createRouterCore', () => {
  test('a core port without a close policy keeps processing after its capacity refusal run', async () => {
    const { port, reported, sent } = createPort();
    const seen: IRequestResolverProps<Handle>[] = [];
    const held = Promise.withResolvers<void>();
    delete port.close;
    using core = createRouterCore(port, {
      limits: { maximumAnsweringCalls: 1 },
    });

    core.registerResolver(
      Object.assign((props: IRequestResolverProps<Handle>) => {
        seen.push(props);
        return held.promise;
      }, echo)
    );
    const deliver = async (bytes: Uint8Array) => {
      core.receive(bytes, 'a');
      await sleep(0);
    };

    try {
      await deliver(requestOf(1));
      await deliver(cancelOf(1));
      await deliver(requestOf(3));
      await deliver(requestOf(5));
      await deliver(requestOf(7));
      expect(seen).toHaveLength(2);
      expect(answersOf(sent)).toEqual([
        ['a', 'failure', 5, ProtocolCode.CAPACITY_EXCEEDED],
        ['a', 'failure', 7, ProtocolCode.CAPACITY_EXCEEDED],
      ]);
      expect(reported).toHaveLength(1);
      expect(reported[0]?.[0].message).toContain('the connection is closed');
    } finally {
      held.resolve();
    }

    await sleep(0);
    await core.respond({ payload: Uint8Array.of(1) }, seen[1]!);
    await deliver(requestOf(9));
    expect(
      seen.map(({ header }) => {
        return header.callId;
      })
    ).toEqual([1, 3, 9]);
  });

  test('answers a resolver that panics PROCEDURE_FAILED with no detail and reported', async () => {
    const { port, sent, reported } = createPort();
    using core = createRouterCore(port);
    const broken = new Error('this resolver breaks, on purpose');

    core.registerResolver(
      Object.assign(() => {
        return Promise.reject(broken);
      }, echo)
    );
    core.receive(requestOf(1, { payload: new TextEncoder().encode('hi') }), 'a');
    await sleep(0);

    expect(answersOf(sent)).toEqual([['a', 'failure', 1, ProtocolCode.PROCEDURE_FAILED]]);
    expect(sent[0]?.envelope).toMatchObject({ failure: { detail: '' } });
    expect(reported).toEqual([[broken, 'a']]);
  });

  test('a hook that panics fails its own call and the router answers the next', async () => {
    const { control, port, sent, reported } = createPort();
    using core = createRouterCore(port);
    const kindsOf = (from: number) => {
      return sent.slice(from).map(({ envelope }) => {
        return [envelope?.kind, envelope?.header.callId];
      });
    };

    for (const hook of ['onCallId', 'onSent'] as const) {
      const broken = new Error(`this ${hook} breaks, on purpose`);
      const told: boolean[] = [];
      const from = sent.length;
      const asking = core.request(new TextEncoder().encode('hi'), {
        connectionHandle: 'a',
        options,
        procedure: echo,
        [hook]: (isSent: unknown) => {
          if (hook === 'onSent') {
            told.push(isSent as boolean);
          }

          throw broken;
        },
      });

      await expect(asking).rejects.toBe(broken);

      if (hook === 'onCallId') {
        // nothing went, and nothing of the call is kept
        expect(sent).toEqual([]);
        expect(core.gauges().counts['pendingCalls']).toBe(0);
      } else {
        const callId = sent[from]?.envelope?.header.callId;

        // gone out, then ended by its hook as a timeout ends it: the peer told to cancel it
        expect(kindsOf(from)).toEqual([
          [EnvelopeKind.REQUEST, callId],
          [EnvelopeKind.CANCEL, callId],
        ]);
        expect(told).toEqual([true]);
        expect(core.gauges().counts['pendingCalls']).toBe(0);
      }
    }

    // a hook that throws as its transport then refuses the send: told nothing more, the call failed
    // by the hook's throw
    {
      const broken = new Error('this onSent breaks, on purpose');
      const told: boolean[] = [];
      const from = sent.length;

      control.held = [];

      const asking = core.request(new TextEncoder().encode('hi'), {
        connectionHandle: 'a',
        onSent: (isSent) => {
          told.push(isSent);

          throw broken;
        },
        options,
        procedure: echo,
      });

      await expect(asking).rejects.toBe(broken);

      const callId = sent[from]?.envelope?.header.callId;

      expect(kindsOf(from)).toEqual([
        [EnvelopeKind.REQUEST, callId],
        [EnvelopeKind.CANCEL, callId],
      ]);

      // the request's send refused, the cancel's taken
      const [request, cancel] = control.held.splice(0);

      control.held = undefined;
      request?.reject(new Error('the transport refuses it'));
      cancel?.resolve();
      await sleep(0);

      expect(told).toEqual([true]);
      await expect(asking).rejects.toBe(broken);
    }

    // a hook told its send refused while its call waits, that throws: its throw is the call's failure
    {
      const broken = new Error('this onSent breaks, on purpose');
      const told: boolean[] = [];

      control.sendErrors.set('a', new Error('the transport refuses it'));

      const asking = core.request(new TextEncoder().encode('hi'), {
        connectionHandle: 'a',
        onSent: (isSent) => {
          told.push(isSent);

          if (!isSent) {
            throw broken;
          }
        },
        options,
        procedure: echo,
      });

      await expect(asking).rejects.toBe(broken);
      expect(told).toEqual([true, false]);
      control.sendErrors.delete('a');
    }

    const next = core.request(new TextEncoder().encode('hi'), {
      connectionHandle: 'a',
      options,
      procedure: echo,
    });
    const callId = sent.at(-1)?.envelope?.header.callId;

    expect(callId).toBeDefined();
    core.receive(resultOf(callId!), 'a');
    await expect(next).resolves.toMatchObject({ header: { callId } });
    expect(reported).toEqual([]);
  });

  test("a request whose send panics fails as its transport's throw would and the router answers the next", async () => {
    for (const asynchronous of [false, true]) {
      const { port, sent, reported } = createPort();
      const broken = new Error('the transport breaks');
      let refuses = true;
      using core = createRouterCore({
        ...port,
        send: (message, connectionHandle) => {
          if (refuses) {
            if (asynchronous) {
              return Promise.reject(broken);
            }

            throw broken;
          }

          return port.send(message, connectionHandle);
        },
      });

      await expect(
        core.request(new TextEncoder().encode('hi'), {
          connectionHandle: 'a',
          options,
          procedure: echo,
        })
      ).rejects.toBe(broken);
      refuses = false;

      const next = core.request(new TextEncoder().encode('hi'), {
        connectionHandle: 'a',
        options,
        procedure: echo,
      });
      const callId = sent.at(-1)?.envelope?.header.callId;

      expect(callId).toBeDefined();
      core.receive(resultOf(callId!), 'a');
      await expect(next).resolves.toMatchObject({ header: { callId } });
      expect(reported).toEqual([]);
    }
  });

  test("refuses a last call id of zero or its peer's parity before a router starts", () => {
    for (const [failures, refused, accepted] of [
      [CLIENT_FAILURES, [0, 2, 8, 0xfffffffe], [1, 0xffffffff]],
      [SERVER_FAILURES, [0, 1, 7, 0xffffffff], [2, 0xfffffffe]],
    ] as const) {
      const { port, sent } = createPort({ failures });

      for (const lastCallId of refused) {
        expect(() => {
          return createRouterCore(port, { lastCallId });
        }).toThrow(ProgrammerError);
      }

      for (const lastCallId of accepted) {
        using core = createRouterCore(port, { lastCallId });

        expect(core.gauges().counts['pendingCalls']).toBe(0);
      }

      expect(sent).toEqual([]);
    }
  });

  test('answers a failure its resolver answers as it is, and any error it fails with PROCEDURE_FAILED with no detail and reported, a failure of its own among them', async () => {
    const { port, sent, reported } = createPort();
    using core = createRouterCore(port);
    const failure = { code: 21, detail: 'nothing to echo', scope: FailureScope.APPLICATION };
    const thrown = new FailureError(failure);
    const other = new Error('internal: 10.0.0.5:8443');

    core.registerResolver(
      Object.assign(
        async ({ connectionHandle, header, payload }: IRequestResolverProps<Handle>) => {
          const asked = new TextDecoder().decode(payload);

          // a procedure answers its own failure through its answerer (spec 9.0, 9.5)
          if (asked === 'own') {
            await core.respond({ failure }, { connectionHandle, header });

            return;
          }

          throw asked === 'thrown' ? thrown : other;
        },
        echo
      )
    );
    core.receive(requestOf(1, { payload: new TextEncoder().encode('own') }), 'a');
    core.receive(requestOf(3, { payload: new TextEncoder().encode('thrown') }), 'a');
    core.receive(requestOf(5, { payload: new TextEncoder().encode('other') }), 'a');
    await sleep(0);

    expect(
      sent.map(({ envelope }) => {
        return envelope?.kind === EnvelopeKind.FAILURE
          ? [envelope.header.callId, envelope.failure.code, envelope.failure.detail]
          : envelope?.kind;
      })
    ).toEqual([
      [1, 21, 'nothing to echo'],
      [3, ProtocolCode.PROCEDURE_FAILED, ''],
      [5, ProtocolCode.PROCEDURE_FAILED, ''],
    ]);
    expect(reported).toEqual([
      [thrown, 'a'],
      [other, 'a'],
    ]);
  });

  const checkSubscriptionResult = async (includesPattern: boolean): Promise<void> => {
    for (const sample of [
      { length: 37, requestPayload: new Uint8Array(0), patterned: false },
      { length: 100, requestPayload: new Uint8Array([1]), patterned: false },
      ...(includesPattern
        ? [{ length: 100, requestPayload: new Uint8Array([1]), patterned: true }]
        : []),
    ]) {
      let told = 0;
      const { port, sent, reported } = createPort({
        beforeAnswer: () => {
          told += 1;

          return undefined;
        },
      });
      using core = createRouterCore(port, { limits });
      const seen: IRequestResolverProps<Handle>[] = [];

      core.registerResolver(resolverOf(echo, seen));
      core.receive(requestOf(1, { opensSubscription: true, payload: sample.requestPayload }), 'a');
      await sleep(0);

      const target = { connectionHandle: 'a' as const, header: seen[0]?.header ?? headerOf(1) };

      await expect(
        core.respond(
          { payload: sample.patterned ? patternOf(sample.length) : new Uint8Array(sample.length) },
          target
        )
      ).rejects.toMatchObject({
        code: ProtocolCode.PAYLOAD_TOO_LARGE,
        detail: "a subscription's result goes in one envelope, of 64 bytes at most",
      });
      expect([told, sent, reported]).toEqual([0, [], []]);

      if (sample.length === 37) {
        await core.respond({ payload: new Uint8Array(36) }, target);
        expect(told).toBe(1);
        expect(piecesOf(sent)).toEqual([[EnvelopeKind.RESULT, 1, undefined, 36]]);
        expect(sent[0]?.envelope).toMatchObject({ payload: new Uint8Array(36) });
      }

      expect(reported).toEqual([]);
    }
  };

  test("a subscription's result stays within one envelope before the side hears of it", async () => {
    await checkSubscriptionResult(false);
  });

  test("refuse a transfer for a subscription's result before the side hears of it", async () => {
    await checkSubscriptionResult(true);
  });

  /**
   * A core that answers its peer's request on call 1 with a result of 100 bytes, its opening and two
   * chunks under `limits`: its `held`th send waits for the test to settle it, the others go as they
   * come. Nothing is credited yet.
   */
  const answerHolding = async (held: number) => {
    const { port, sent } = createPort();
    const holding = Promise.withResolvers<void>();
    let sends = 0;
    const core = createRouterCore(
      {
        ...port,
        send: (bytes, handle) => {
          const going = port.send(bytes, handle);

          sends += 1;

          return sends === held ? holding.promise : going;
        },
      },
      { limits }
    );
    const seen: IRequestResolverProps<Handle>[] = [];

    core.registerResolver(resolverOf(echo, seen));
    core.receive(requestOf(1, { payload: new Uint8Array([1]) }), 'a');
    await sleep(0);

    const responding = core.respond(
      { payload: patternOf(100) },
      { connectionHandle: 'a', header: seen[0]?.header ?? headerOf(1) }
    );
    const kinds = () => {
      return sent.map(({ envelope }) => {
        return envelope?.kind;
      });
    };

    return { core, holding, kinds, responding };
  };

  // spec 12.7
  test('a chunk refused after the last one went fails the answer', async () => {
    const refused = new Error('the transport refused the chunk');
    const { core: answering, holding, kinds, responding } = await answerHolding(2);
    using core = answering;
    const failed = expect(responding).rejects.toBe(refused);

    core.receive(creditOf(1, 100), 'a');
    await sleep(0);
    expect(kinds()).toEqual([EnvelopeKind.RESULT, EnvelopeKind.CHUNK, EnvelopeKind.CHUNK]);
    holding.reject(refused);
    await failed;
  });

  // spec 12.7
  test('an opening refused after the last chunk went fails the answer', async () => {
    const refused = new Error('the transport refused the opening');
    const { core: answering, holding, kinds, responding } = await answerHolding(1);
    using core = answering;
    const failed = expect(responding).rejects.toBe(refused);

    core.receive(creditOf(1, 100), 'a');
    await sleep(0);
    expect(kinds()).toEqual([EnvelopeKind.RESULT, EnvelopeKind.CHUNK, EnvelopeKind.CHUNK]);
    holding.reject(refused);
    await failed;
  });

  // spec 12.7
  test('an opening that goes after the last chunk holds the answer until it went', async () => {
    const { core: answering, holding, kinds, responding } = await answerHolding(1);
    using core = answering;
    let isAnswered = false;

    void responding.then(() => {
      isAnswered = true;
    });
    core.receive(creditOf(1, 100), 'a');
    await sleep(0);
    expect(kinds()).toEqual([EnvelopeKind.RESULT, EnvelopeKind.CHUNK, EnvelopeKind.CHUNK]);
    expect(isAnswered).toBe(false);
    holding.resolve();
    await responding;
    expect(isAnswered).toBe(true);
  });

  test.describe('takes what comes in', () => {
    // debugging 5.2
    test('reads, traces, then dispatches what comes in, and reports what does not read untraced', async () => {
      const { port, reported, traced } = createPort();
      using core = createRouterCore(port);
      const seen: IRequestResolverProps<Handle>[] = [];
      const nextCallId = callIdsOf('client');
      const callId = nextCallId();

      core.registerResolver(resolverOf(echo, seen));
      core.receive('text', 'a');
      core.receive(Uint8Array.of(0x0a, 0xff), 'b');
      core.receive(requestOf(callId, { payload: Uint8Array.of(7) }), 'a');

      expect(codesOf(reported)).toEqual([
        [ProtocolCode.ENVELOPE_MALFORMED, 'a'],
        [ProtocolCode.ENVELOPE_MALFORMED, 'b'],
      ]);
      expect(reported[0]?.[0].cause).toBeInstanceOf(TypeError);
      expect(traced).toEqual([`rx 10 ${String(callId)} a`]);
      await sleep(0);
      // admitted already: its resolver asks nothing again
      expect(seen).toEqual([
        {
          connectionHandle: 'a',
          header: headerOf(callId),
          isAdmitted: true,
          payload: Uint8Array.of(7),
          signal: expect.any(AbortSignal),
        },
      ]);
    });

    // spec 15.12.17
    test('reports what its transport throws as it pauses or resumes a connection, and takes the envelope all the same', async () => {
      const { port, reported } = createPort({
        pause: () => {
          throw new Error('no pause');
        },
        resume: () => {
          throw new Error('no resume');
        },
      });
      using core = createRouterCore(port, { intake: { maximumUntakenEnvelopes: 1 } });
      const seen: IRequestResolverProps<Handle>[] = [];
      const nextCallId = callIdsOf('client');

      core.registerResolver(resolverOf(echo, seen));
      core.receive(requestOf(nextCallId(), { payload: Uint8Array.of(7) }), 'a');
      await nextTask();

      expect(
        reported.map(([error, connectionHandle]) => {
          return [error.message, connectionHandle];
        })
      ).toEqual([
        ['no pause', 'a'],
        ['no resume', 'a'],
      ]);
      expect(seen).toHaveLength(1);
    });

    // spec 9.0
    test('answers a request its codec throws on other than a refusal ENVELOPE_MALFORMED with no detail, and reports the error with its connection', async () => {
      const { port, reported, sent } = createPort();
      using core = createRouterCore(port);
      const callId = callIdsOf('client')();
      const bytes = requestOf(callId, {
        credential: { scheme: CredentialScheme.JWT, token: 'a.b.c' },
      });
      const thrown = new Error('internal: 10.0.0.5:8443');
      const { fromCharCode } = String;

      // * the codec reads a JWT's bytes as text: there, and once, it throws what is not a refusal
      String.fromCharCode = () => {
        String.fromCharCode = fromCharCode;

        throw thrown;
      };

      try {
        core.receive(bytes, 'a');
      } finally {
        String.fromCharCode = fromCharCode;
      }

      await sleep(0);

      expect(answersOf(sent)).toEqual([['a', 'failure', callId, ProtocolCode.ENVELOPE_MALFORMED]]);
      expect(sent[0]?.envelope).toMatchObject({
        failure: {
          code: ProtocolCode.ENVELOPE_MALFORMED,
          detail: '',
          scope: FailureScope.PROTOCOL,
        },
      });
      expect(codesOf(reported)).toEqual([[ProtocolCode.ENVELOPE_MALFORMED, 'a']]);
      expect(reported[0]?.[0]).toMatchObject({ cause: thrown, detail: thrown.message });
    });

    test("asks a request's admission on its header, once, past its route and before its payload: a refusal answers it before any credit", async () => {
      const { port, reported, sent } = createPort();
      using core = createRouterCore(port, { limits });
      const seen: IRequestResolverProps<Handle>[] = [];
      const asked: [callId: number, keys: string[]][] = [];
      const payload = patternOf(100);

      core.registerResolver(
        Object.assign(resolverOf(echo, seen), {
          admit: (request: { header: IRequestHeader }) => {
            asked.push([request.header.callId, Object.keys(request)]);

            return request.header.callId === 3 || request.header.callId === 7
              ? SERVER_FAILURES.accessDenied
              : undefined;
          },
        })
      );
      // whole, then as a transfer: admitted, then refused
      core.receive(requestOf(1), 'a');
      core.receive(requestOf(3), 'a');
      core.receive(requestOf(5, { payload: payload.subarray(0, 44), total: 100 }), 'a');
      core.receive(chunkOf(5, { offset: 44, payload: payload.subarray(44, 92), total: 100 }), 'a');
      core.receive(chunkOf(5, { offset: 92, payload: payload.subarray(92), total: 100 }), 'a');
      core.receive(requestOf(7, { payload: payload.subarray(0, 44), total: 100 }), 'a');
      // no route: never asked
      core.receive(requestOf(9, { procedure: { ...echo, serviceId: 8 } }), 'a');
      await sleep(0);

      expect(asked).toEqual([
        [1, ['connectionHandle', 'header', 'session']],
        [3, ['connectionHandle', 'header', 'session']],
        [5, ['connectionHandle', 'header', 'session']],
        [7, ['connectionHandle', 'header', 'session']],
      ]);
      expect(
        seen.map(({ header: { callId }, isAdmitted, payload: whole }) => {
          return [callId, isAdmitted, whole.length];
        })
      ).toEqual([
        [1, true, 0],
        [5, true, 100],
      ]);
      expect(answersOf(sent)).toEqual([
        ['a', 'failure', 3, ProtocolCode.ACCESS_DENIED],
        ['a', 'credit', 5, 100],
        ['a', 'failure', 7, ProtocolCode.ACCESS_DENIED],
        ['a', 'failure', 9, ProtocolCode.SERVICE_UNKNOWN],
      ]);
      expect(reported).toEqual([]);
    });

    test('reports a refusal of admission that cannot be written, and leaves no call open behind it', async () => {
      const { port, reported, sent } = createPort();
      using core = createRouterCore(port);
      const seen: IRequestResolverProps<Handle>[] = [];
      let isAsked = false;

      core.registerResolver(
        Object.assign(resolverOf(echo, seen), {
          // a hand-written admission: its first refusal has no code a failure takes
          admit: () => {
            const refusal = isAsked ? undefined : { code: 0, scope: FailureScope.PROTOCOL };

            isAsked = true;

            return refusal;
          },
        })
      );
      core.receive(requestOf(1), 'a');
      await sleep(0);
      // the call closed: a request on its call id is dispatched
      core.receive(requestOf(1), 'a');
      await sleep(0);

      expect(sent).toEqual([]);
      expect(
        reported.map(([error]) => {
          return error;
        })
      ).toEqual([expect.any(ProgrammerError)]);
      expect(seen).toHaveLength(1);
    });

    test('answers as failed a request whose admission throws, and reports why', async () => {
      for (const message of ['thrown', 'the admission broke']) {
        const { port, reported, sent } = createPort();
        using core = createRouterCore(port);
        const seen: IRequestResolverProps<Handle>[] = [];
        const thrown = new Error(message);

        core.registerResolver(
          Object.assign(resolverOf(echo, seen), {
            admit: () => {
              throw thrown;
            },
          })
        );
        core.receive(requestOf(1), 'a');
        await sleep(0);

        expect(seen).toEqual([]);
        expect(answersOf(sent)).toEqual([['a', 'failure', 1, ProtocolCode.PROCEDURE_FAILED]]);
        expect(reported).toEqual([[thrown, 'a']]);
      }
    });

    test('refuses a request for a destination, a service or a procedure it does not know, on its call id alone', async () => {
      const { port, sent } = createPort();
      using core = createRouterCore(port);
      const nextCallId = callIdsOf('client');

      core.registerResolver(resolverOf({ ...echo, procedureId: 9 }));
      core.receive(requestOf(nextCallId(), { procedure: { ...echo, serviceId: 8 } }), 'a');
      core.receive(requestOf(nextCallId()), 'a');
      core.receive(requestOf(nextCallId(), { destinationId: 4 }), 'b');
      await sleep(0);

      expect(answersOf(sent)).toEqual([
        ['a', 'failure', 1, ProtocolCode.SERVICE_UNKNOWN],
        ['a', 'failure', 3, ProtocolCode.PROCEDURE_UNKNOWN],
        ['b', 'failure', 5, ProtocolCode.DESTINATION_UNKNOWN],
      ]);
      // the answer names the call alone: no destination, no procedure
      expect(
        sent.map(({ envelope }) => {
          return envelope?.header;
        })
      ).toEqual([
        { callId: 1, kind: EnvelopeKind.FAILURE },
        { callId: 3, kind: EnvelopeKind.FAILURE },
        { callId: 5, kind: EnvelopeKind.FAILURE },
      ]);
      expect(sent[0]?.envelope).toMatchObject({
        failure: { detail: 'no service 8', relays: 0, scope: FailureScope.PROTOCOL },
      });
    });

    test('answers CAPACITY_EXCEEDED a request past the calls its peer has it answer on its connection, before its route, its credential or its transfer, and takes one once a call ends', async () => {
      let asked = 0;
      const { port, sent } = createPort({
        credentialSchemes: [CredentialScheme.JWT],
        sessionOf: ({ header }) => {
          if (header.credential === undefined) {
            return undefined;
          }

          asked += 1;

          return Promise.resolve(undefined);
        },
      });
      const seen: IRequestResolverProps<Handle>[] = [];
      using core = createRouterCore(port, {
        limits: { ...limits, maximumAnsweringCalls: 2, maximumEnvelopeBytes: 1_024 },
      });
      const jwt = { scheme: CredentialScheme.JWT, token: 'a.b.c' } as const;

      core.registerResolver(resolverOf(echo, seen));
      core.receive(requestOf(1), 'a');
      core.receive(requestOf(3), 'a');
      // another connection's calls are its own
      core.receive(requestOf(1), 'b');
      core.receive(requestOf(5, { procedure: { ...echo, serviceId: 8 } }), 'a');
      core.receive(requestOf(7, { destinationId: 4 }), 'a');
      core.receive(requestOf(9, { credential: jwt }), 'a');
      core.receive(requestOf(11, { payload: patternOf(8), total: 100 }), 'a');
      await sleep(0);

      expect(seen).toHaveLength(3);
      expect(asked).toBe(0);
      expect(answersOf(sent)).toEqual([
        ['a', 'failure', 5, ProtocolCode.CAPACITY_EXCEEDED],
        ['a', 'failure', 7, ProtocolCode.CAPACITY_EXCEEDED],
        ['a', 'failure', 9, ProtocolCode.CAPACITY_EXCEEDED],
        ['a', 'failure', 11, ProtocolCode.CAPACITY_EXCEEDED],
      ]);
      expect(sent[0]?.envelope).toMatchObject({
        failure: { detail: 'the calls a connection has answered at once are 2 at most' },
      });

      // a call answered gives its place back, and the next request is taken
      await answerOf({ core, seen }, { payload: new Uint8Array(0) });
      core.receive(requestOf(13), 'a');
      await sleep(0);

      expect(seen).toHaveLength(4);
      expect(seen[3]?.header.callId).toBe(13);
    });

    // spec 9.2
    test('answers a request when twice its calls at once pass 2³¹ − 1', async () => {
      const { port, sent } = createPort();
      using core = createRouterCore(port, { limits: { maximumAnsweringCalls: 1_073_741_824 } });

      // its procedure answers at once
      core.registerResolver(
        Object.assign(async (props: IRequestResolverProps<Handle>) => {
          await core.respond({ payload: Uint8Array.of(1) }, props);
        }, echo)
      );
      core.receive(requestOf(1), 'a');
      await sleep(0);

      expect(answersOf(sent)).toEqual([['a', 'result', 1, [1]]]);
    });

    test('answers ENVELOPE_TOO_LARGE a request that came whole past chunkBytes, and holds nothing of it', async () => {
      const { port, sent } = createPort();
      const seen: IRequestResolverProps<Handle>[] = [];
      using core = createRouterCore(port, {
        limits: { ...limits, maximumEnvelopeBytes: 1_024 },
      });

      core.registerResolver(resolverOf(echo, seen));
      // 12 bytes of header, then 53 of payload: one past chunkBytes, within an envelope
      core.receive(requestOf(1, { payload: patternOf(53) }), 'a');
      // an opening past it too
      core.receive(requestOf(3, { payload: patternOf(49), total: 300 }), 'a');
      // a request of chunkBytes, taken
      core.receive(requestOf(5, { payload: patternOf(52) }), 'a');
      await sleep(0);

      expect(answersOf(sent)).toEqual([
        ['a', 'failure', 1, ProtocolCode.ENVELOPE_TOO_LARGE],
        ['a', 'failure', 3, ProtocolCode.ENVELOPE_TOO_LARGE],
      ]);
      expect(sent[0]?.envelope).toMatchObject({
        failure: { detail: 'a request is 64 bytes at most, not 65' },
      });
      expect(
        seen.map(({ header }) => {
          return header.callId;
        })
      ).toEqual([5]);
      expect(core.gauges().counts).toMatchObject({ answeringCalls: 1, receivingTransfers: 0 });
    });

    test('takes a request for a destination to the handler its port gives, and answers it by that handler, never a resolver at the same address', async () => {
      const told: unknown[] = [];
      const handled: IRequestResolverProps<Handle>[] = [];
      const handler: IRequestHandler<Handle> = (props) => {
        handled.push(props);

        return Promise.resolve();
      };
      const refusing: IRequestHandler<Handle> = Object.assign(
        () => {
          return Promise.reject(new Error('never called'));
        },
        {
          admit: () => {
            return SERVER_FAILURES.accessDenied;
          },
        }
      );
      const { port, sent } = createPort({
        beforeAnswer: ({ resolver }) => {
          told.push(resolver);

          return undefined;
        },
        handlerOfDestination: (destinationId) => {
          return destinationId === 5 ? handler : destinationId === 7 ? refusing : undefined;
        },
      });
      using core = createRouterCore(port);
      const local: IRequestResolverProps<Handle>[] = [];

      // a resolver of this side's at the same address, whose limit is 8 bytes
      core.registerResolver(resolverOf({ ...echo, maximumPayloadBytes: 8 }, local));
      core.receive(requestOf(1, { destinationId: 5, payload: patternOf(4) }), 'a');
      core.receive(requestOf(3, { destinationId: 6 }), 'a');
      core.receive(requestOf(5, { destinationId: 7 }), 'a');
      core.receive(requestOf(7, { destinationId: 5 }), 'a');
      await sleep(0);

      expect(
        handled.map(({ header, payload }) => {
          return [header.destinationId, [...payload]];
        })
      ).toEqual([
        [5, [...patternOf(4)]],
        [5, []],
      ]);
      expect(local).toEqual([]);

      const [first, seventh] = handled;

      if (first === undefined || seventh === undefined) {
        throw new Error('both requests reach the handler');
      }

      await core.respond({ payload: patternOf(64) }, first);
      // a copy of its header was never dispatched: it is refused, and nothing goes out on 7
      await expect(
        core.respond(
          { payload: patternOf(64) },
          { connectionHandle: 'a', header: { ...seventh.header } }
        )
      ).rejects.toBeInstanceOf(ProgrammerError);

      expect(answersOf(sent)).toEqual([
        ['a', 'failure', 3, ProtocolCode.DESTINATION_UNKNOWN],
        ['a', 'failure', 5, ProtocolCode.ACCESS_DENIED],
        ['a', 'result', 1, [...patternOf(64)]],
      ]);

      // until its own header answers it
      await core.respond({ payload: patternOf(64) }, seventh);

      expect(answersOf(sent).at(-1)).toEqual(['a', 'result', 7, [...patternOf(64)]]);
      expect(sent[0]?.envelope).toMatchObject({
        failure: { detail: 'this peer relays nothing, to 6 or elsewhere' },
      });
      // a request for a destination is written by the handler it was routed to, never by a resolver
      // of this side's; one routed to none, by none
      expect(told).toEqual([undefined, refusing, handler, handler]);
    });

    test("takes a destination's admission at its deferred turn, including one removed while its credential waits", async () => {
      const handled: IRequestResolverProps<Handle>[] = [];
      const asked: number[] = [];
      const handler: IDestinationHandler<Handle> = Object.assign(
        (props: IRequestResolverProps<Handle>) => {
          handled.push(props);

          return Promise.resolve();
        },
        {
          admit: () => {
            throw new Error('the withdrawn admission is not asked');
          },
          forwardsCredentials: true,
        }
      );
      const { port, reported, sent } = createPort({
        handlerOfDestination: () => {
          return handler;
        },
      });
      using core = createRouterCore(port);
      const credential = { scheme: CredentialScheme.JWT, token: 'a.b.c' } as const;

      core.receive(requestOf(1, { credential, destinationId: 5 }), 'a');
      expect(handled).toEqual([]);
      delete handler.admit;
      await sleep(0);

      expect(handled).toHaveLength(1);
      expect(handled[0]).toMatchObject({
        connectionHandle: 'a',
        header: { callId: 1, credential, destinationId: 5 },
        isAdmitted: true,
      });
      await core.respond({ payload: Uint8Array.of(7) }, handled[0]!);
      expect(core.gauges().counts).toMatchObject({ answeringCalls: 0 });

      handler.admit = () => {
        throw new Error('the replaced admission is not asked');
      };
      core.receive(requestOf(3, { credential, destinationId: 5 }), 'a');
      handler.admit = ({ header }) => {
        asked.push(header.callId);

        return SERVER_FAILURES.accessDenied;
      };
      await Promise.resolve();

      expect(asked).toEqual([3]);
      expect(handled).toHaveLength(1);
      expect(answersOf(sent)).toEqual([
        ['a', 'result', 1, [7]],
        ['a', 'failure', 3, ProtocolCode.ACCESS_DENIED],
      ]);
      expect(core.gauges().counts).toMatchObject({ answeringCalls: 0, receivingTransfers: 0 });
      expect(reported).toEqual([]);
    });

    test('refuses a request that opens a subscription on a connection that carries one way, once admitted, and asks nothing of another', async () => {
      const asked: string[] = [];
      const { port, sent } = createPort({
        isTwoWay: (connectionHandle) => {
          asked.push(connectionHandle);

          return connectionHandle !== 'a';
        },
      });
      using core = createRouterCore(port);
      const seen: IRequestResolverProps<Handle>[] = [];
      const guarded = { ...echo, procedureId: 2, procedureName: 'guarded' };

      core.registerResolver(resolverOf(echo, seen));
      // admitted by nobody: its refusal comes first, and nothing is asked of the connection
      core.registerResolver(
        Object.assign(resolverOf(guarded, seen), {
          admit: () => {
            return SERVER_FAILURES.accessDenied;
          },
        })
      );
      core.receive(requestOf(1, { opensSubscription: true }), 'a');
      core.receive(requestOf(3, { opensSubscription: true, procedure: guarded }), 'a');
      core.receive(requestOf(5), 'a');
      core.receive(requestOf(7, { opensSubscription: true }), 'b');
      // a transfer's opening too, before any credit
      core.receive(
        requestOf(9, { opensSubscription: true, payload: new Uint8Array(4), total: 400 }),
        'a'
      );
      await sleep(0);

      expect(answersOf(sent)).toEqual([
        ['a', 'failure', 1, ProtocolCode.SUBSCRIPTION_UNSUPPORTED],
        ['a', 'failure', 3, ProtocolCode.ACCESS_DENIED],
        ['a', 'failure', 9, ProtocolCode.SUBSCRIPTION_UNSUPPORTED],
      ]);
      expect(sent[0]?.envelope).toMatchObject({
        failure: { detail: 'this connection carries no notification back' },
      });
      expect(
        seen.map(({ header }) => {
          return header.callId;
        })
      ).toEqual([5, 7]);
      expect(asked).toEqual(['a', 'b', 'a']);
    });

    test('answers a request of a layout to come with the layouts it reads, under one rule', async () => {
      const { port, reported, sent } = createPort({
        isCallIdInUse: (callId) => {
          return callId === 9;
        },
      });
      using core = createRouterCore(port);

      core.registerResolver(
        Object.assign(() => {
          return new Promise<void>(() => {
            return undefined;
          });
        }, echo)
      );
      // call 7 open, and waiting on its resolver
      core.receive(requestOf(7), 'a');

      for (const layout of ['A2', 'AF']) {
        // a free call id of the peer's parity: answered
        core.receive(fromHexadecimal(`${layout} 10 00 03  00 00 00 03  00 02 00 01`), 'a');
        // this side's parity, an open call, a call the side holds, a result, 7 bytes: reported
        core.receive(fromHexadecimal(`${layout} 10 00 03  00 00 00 04  00 02 00 01`), 'a');
        core.receive(fromHexadecimal(`${layout} 10 00 03  00 00 00 07  00 02 00 01`), 'a');
        core.receive(fromHexadecimal(`${layout} 10 00 03  00 00 00 09  00 02 00 01`), 'a');
        core.receive(fromHexadecimal(`${layout} 11 00 02  00 00 00 0B`), 'a');
        core.receive(fromHexadecimal(`${layout} 10 00 03  00 00 00`), 'a');
      }

      await sleep(0);

      expect(answersOf(sent)).toEqual([
        ['a', 'failure', 3, ProtocolCode.LAYOUT_UNSUPPORTED],
        ['a', 'failure', 3, ProtocolCode.LAYOUT_UNSUPPORTED],
      ]);
      expect(sent[0]?.envelope).toMatchObject({ failure: { detail: '0xA1' } });
      // for each layout: this side's parity, an open call, a call held, a result, then 7 bytes
      const perLayout = [
        ProtocolCode.LAYOUT_UNSUPPORTED,
        ProtocolCode.LAYOUT_UNSUPPORTED,
        ProtocolCode.LAYOUT_UNSUPPORTED,
        ProtocolCode.LAYOUT_UNSUPPORTED,
        ProtocolCode.ENVELOPE_MALFORMED,
      ];

      expect(codesOf(reported)).toEqual(
        [...perLayout, ...perLayout].map((code) => {
          return [code, 'a'];
        })
      );
    });

    test("answers under the same rule on a client's core, whose peer opens even call ids", async () => {
      const { port, reported, sent } = createPort();
      using core = createRouterCore({ ...port, failures: CLIENT_FAILURES });

      core.receive(fromHexadecimal('A2 10 00 03  00 00 00 04  00 02 00 01'), 'a');
      core.receive(fromHexadecimal('A2 10 00 03  00 00 00 03  00 02 00 01'), 'a');
      await sleep(0);

      expect(answersOf(sent)).toEqual([['a', 'failure', 4, ProtocolCode.LAYOUT_UNSUPPORTED]]);
      expect(codesOf(reported)).toEqual([[ProtocolCode.LAYOUT_UNSUPPORTED, 'a']]);
      expect(reported[0]?.[0]).toMatchObject({ side: 'client' });
    });

    test('lets go of the call id of a refusal that cannot go out, so the same request is refused again', async () => {
      const { control, port, reported } = createPort();
      using core = createRouterCore(port);

      control.sessionTokenOf = () => {
        throw new Error('no session');
      };
      core.receive(requestOf(5, { procedure: { ...echo, serviceId: 8 } }), 'a');
      await sleep(0);
      core.receive(requestOf(5, { procedure: { ...echo, serviceId: 8 } }), 'a');
      await sleep(0);

      expect(codesOf(reported)).toEqual([
        ['no session', 'a'],
        ['no session', 'a'],
      ]);
    });

    test('reports a refusal of the gate that cannot go out', async () => {
      const { control, port, reported } = createPort();
      using core = createRouterCore(port);

      control.sendErrors.set('a', new Error('gone'));
      core.receive(fromHexadecimal('A2 10 00 03  00 00 00 03  00 02 00 01'), 'a');
      await sleep(0);

      expect(codesOf(reported)).toEqual([['gone', 'a']]);
    });

    test('never answers what is not an envelope, and answers a request of this layout that does not read', async () => {
      const { port, reported, sent } = createPort();
      using core = createRouterCore(port);

      core.receive(fromHexadecimal('0A 10 00 03  00 00 00 03  00 02 00 01'), 'a');
      core.receive(fromHexadecimal('00 10 00 03  00 00 00 03  00 02 00 01'), 'a');
      // the kept bit
      core.receive(fromHexadecimal('A1 10 01 03  00 00 00 05  00 02 00 01'), 'a');
      await sleep(0);

      expect(answersOf(sent)).toEqual([['a', 'failure', 5, ProtocolCode.ENVELOPE_MALFORMED]]);
      expect(codesOf(reported)).toEqual([
        [ProtocolCode.ENVELOPE_MALFORMED, 'a'],
        [ProtocolCode.ENVELOPE_MALFORMED, 'a'],
      ]);
    });

    test('settles a call with an answer of this layout that does not read, and never with one of another', async () => {
      const { port, reported, sent } = createPort();
      const clock = createTestClock();
      using core = createRouterCore(port, { clock });
      const first = core.request(new Uint8Array(0), {
        connectionHandle: 'a',
        options,
        procedure: echo,
      });
      const second = core.request(new Uint8Array(0), {
        connectionHandle: 'a',
        options: { timeout: 50 },
        procedure: echo,
      });
      const tooLarge = new Uint8Array(16_778_241);

      tooLarge.set(fromHexadecimal('A2 11 00 02  00 00 00 04'));

      // a result of a layout to come, even too large, names no call this side can trust
      core.receive(tooLarge, 'a');
      core.receive(fromHexadecimal('A2 11 00 02  00 00 00 04'), 'a');
      core.receive(fromHexadecimal('A2 12 00 02  00 00 00 04  00 13 00 00'), 'a');
      // one on a connection that waits on nothing
      core.receive(fromHexadecimal('A1 12 00 02  00 00 00 02  00 13 00'), 'b');
      // a failure whose record is 3 bytes
      core.receive(fromHexadecimal('A1 12 00 02  00 00 00 02  00 13 00'), 'a');

      await expect(first).rejects.toMatchObject({
        code: ProtocolCode.ENVELOPE_MALFORMED,
        origin: 'local',
        procedureAddress: { procedureId: echo.procedureId, serviceId: echo.serviceId },
        side: 'server',
      });
      clock.tick(50);
      await expect(second).rejects.toBeInstanceOf(TimeoutError);
      await expect(second).rejects.toMatchObject({
        message: 'no answer came in 50 milliseconds',
        timeout: 50,
      });
      // the peer, which may hold either call still, is told of each
      expect(answersOf(sent)).toEqual([
        ['a', EnvelopeKind.REQUEST, 2],
        ['a', EnvelopeKind.REQUEST, 4],
        ['a', EnvelopeKind.CANCEL, 2],
        ['a', EnvelopeKind.CANCEL, 4],
      ]);
      expect(codesOf(reported)).toEqual([
        [ProtocolCode.ENVELOPE_TOO_LARGE, 'a'],
        [ProtocolCode.LAYOUT_UNSUPPORTED, 'a'],
        [ProtocolCode.LAYOUT_UNSUPPORTED, 'a'],
        [ProtocolCode.ENVELOPE_MALFORMED, 'b'],
      ]);

      const client = createPort({ failures: CLIENT_FAILURES });
      using clientCore = createRouterCore(client.port);
      const asked = clientCore.request(Uint8Array.of(1), {
        connectionHandle: 'a',
        options: { timeout: 5_000 },
        procedure: echo,
      });
      let isSettled = false;

      void settledOf(asked).then(() => {
        isSettled = true;
      });

      clientCore.receive(fromHexadecimal('A2 11 00 02  00 00 00 01'), 'a');
      await sleep(0);
      expect(isSettled).toBe(false);
      expect(codesOf(client.reported)).toEqual([[ProtocolCode.LAYOUT_UNSUPPORTED, 'a']]);
      clientCore.receive(fromHexadecimal('A1 12 00 02  00 00 00 01  00'), 'a');
      await expect(asked).rejects.toMatchObject({
        code: ProtocolCode.ENVELOPE_MALFORMED,
        origin: 'local',
        procedureAddress: { procedureId: echo.procedureId, serviceId: echo.serviceId },
        side: 'client',
      });
      clientCore.receive(fromHexadecimal('A1 12 00 02  00 00 00 01  00'), 'b');
      expect(codesOf(client.reported)).toEqual([
        [ProtocolCode.LAYOUT_UNSUPPORTED, 'a'],
        [ProtocolCode.ENVELOPE_MALFORMED, 'b'],
      ]);
      expect(answersOf(client.sent)).toEqual([
        ['a', EnvelopeKind.REQUEST, 1],
        ['a', EnvelopeKind.CANCEL, 1],
      ]);
    });

    test('reports a request of its own parity or on a call open, and answers the open one once', async () => {
      const { port, reported, sent } = createPort();
      using core = createRouterCore(port);
      const answering = Promise.withResolvers<void>();
      let calls = 0;

      core.registerResolver(
        Object.assign(async (props: IRequestResolverProps<Handle>) => {
          calls += 1;
          await answering.promise;
          await core.respond({ payload: Uint8Array.of(calls) }, props);
        }, echo)
      );
      core.receive(requestOf(5), 'a');
      core.receive(requestOf(5), 'a');
      core.receive(requestOf(4), 'a');
      // the same call id on another connection is another call
      core.receive(requestOf(5), 'b');
      answering.resolve();
      await sleep(0);

      expect(codesOf(reported)).toEqual([
        [ProtocolCode.ENVELOPE_MALFORMED, 'a'],
        [ProtocolCode.ENVELOPE_MALFORMED, 'a'],
      ]);
      expect(answersOf(sent)).toEqual([
        ['a', 'result', 5, [2]],
        ['b', 'result', 5, [2]],
      ]);
      expect(calls).toBe(2);

      // answered, the call id is the peer's again
      core.receive(requestOf(5), 'a');
      await sleep(0);

      expect(calls).toBe(3);
    });

    // spec 9.0
    test("answers a failed resolver's call PROCEDURE_FAILED before what its report listener hands its router, whose cancel crosses that answer and whose replacement opens the call id again", async () => {
      const cancels: [number, Handle][] = [];
      const { port, reported, sent } = createPort({
        onCancel: (callId, connectionHandle) => {
          cancels.push([callId, connectionHandle]);
        },
      });
      using core = createRouterCore(port);
      const requests: IRequestResolverProps<Handle>[] = [];
      const failure = new Error('the resolver failed');
      const report = port.report;

      core.registerResolver(
        Object.assign((props: IRequestResolverProps<Handle>) => {
          requests.push(props);

          if (requests.length === 1) {
            throw failure;
          }

          return Promise.resolve();
        }, echo)
      );
      port.report = (reason, connectionHandle) => {
        report(reason, connectionHandle);
        core.receive(cancelOf(5), 'a');
        core.receive(requestOf(5), 'a');
      };
      core.receive(requestOf(5), 'a');
      await sleep(0);

      expect(reported).toEqual([[failure, 'a']]);
      expect(answersOf(sent)).toEqual([['a', 'failure', 5, ProtocolCode.PROCEDURE_FAILED]]);
      expect(requests).toHaveLength(2);
      // the cancel crossed that answer: it found no call, and aborted nothing
      expect(
        requests.map(({ signal }) => {
          return signal.aborted;
        })
      ).toEqual([false, false]);
      expect(cancels).toEqual([[5, 'a']]);
      expect(core.gauges().counts['answeringCalls']).toBe(1);

      await core.respond({ payload: Uint8Array.of(1) }, requests[0]!);
      expect(answersOf(sent)).toEqual([['a', 'failure', 5, ProtocolCode.PROCEDURE_FAILED]]);
      await core.respond({ payload: Uint8Array.of(2) }, requests[1]!);

      expect(answersOf(sent)).toEqual([
        ['a', 'failure', 5, ProtocolCode.PROCEDURE_FAILED],
        ['a', 'result', 5, [2]],
      ]);
      expect(core.gauges().counts['answeringCalls']).toBe(0);
      expect(reported).toEqual([[failure, 'a']]);
    });

    // spec 9.0
    test("answers a failed admission's call PROCEDURE_FAILED before what its report listener hands its router, and the replacement opens the call id again", async () => {
      const { port, reported, sent } = createPort();
      using core = createRouterCore(port);
      const requests: IRequestResolverProps<Handle>[] = [];
      const failure = new Error('the admission failed');
      const report = port.report;
      let admitted = 0;

      core.registerResolver(
        Object.assign(
          (props: IRequestResolverProps<Handle>) => {
            requests.push(props);

            return Promise.resolve();
          },
          echo,
          {
            admit: () => {
              admitted += 1;

              if (admitted === 1) {
                throw failure;
              }

              return undefined;
            },
          }
        )
      );
      port.report = (reason, connectionHandle) => {
        report(reason, connectionHandle);
        core.receive(cancelOf(5), 'a');
        core.receive(requestOf(5), 'a');
      };
      core.receive(requestOf(5), 'a');
      await sleep(0);

      expect(reported).toEqual([[failure, 'a']]);
      expect(answersOf(sent)).toEqual([['a', 'failure', 5, ProtocolCode.PROCEDURE_FAILED]]);
      expect(admitted).toBe(2);
      expect(requests).toHaveLength(1);
      expect(core.gauges().counts['answeringCalls']).toBe(1);

      await core.respond({ payload: Uint8Array.of(2) }, requests[0]!);

      expect(answersOf(sent)).toEqual([
        ['a', 'failure', 5, ProtocolCode.PROCEDURE_FAILED],
        ['a', 'result', 5, [2]],
      ]);
      expect(core.gauges().counts['answeringCalls']).toBe(0);
      expect(reported).toEqual([[failure, 'a']]);
    });

    // spec 9.0; decision 0045: its mark set at once, what it holds let go in a later turn, behind
    // the answer of the turn its report listener disposes it in
    test("lets its connections go after the turn its report listener disposes it in, behind the failed resolver's answer", async () => {
      const { port, reported, sent } = createPort();
      const core = createRouterCore(port);
      const failure = new Error('the resolver failed');
      const report = port.report;
      // what the core holds as its report listener disposes it
      const disposed: { answering?: number | undefined; isDisposed: boolean }[] = [];

      const requests: IRequestResolverProps<Handle>[] = [];

      core.registerResolver(
        Object.assign((props: IRequestResolverProps<Handle>) => {
          requests.push(props);

          throw failure;
        }, echo)
      );
      port.report = (reason, connectionHandle) => {
        report(reason, connectionHandle);

        if (reason === failure) {
          core[Symbol.dispose]();
          disposed.push({
            answering: core.gauges().counts['answeringCalls'],
            isDisposed: core.isDisposed,
          });
        }
      };
      core.receive(requestOf(5), 'a');
      await sleep(0);

      // marked at once, what it holds let go in a later turn, behind the turn's answer
      expect(disposed).toEqual([{ answering: 1, isDisposed: true }]);
      expect(answersOf(sent)).toEqual([['a', 'failure', 5, ProtocolCode.PROCEDURE_FAILED]]);
      expect(reported).toEqual([[failure, 'a']]);
      expect(core.isDisposed).toBe(true);
      expect(core.gauges().counts['answeringCalls']).toBe(0);
      // its call closed as its answer went, before what the dispose lets go: nothing aborted
      expect(requests).toHaveLength(1);
      expect(requests[0]?.signal.aborted).toBe(false);
    });

    test('lets go of the call id of a resolver that fails without answering, and of that one alone', async () => {
      const { port, reported, sent } = createPort();
      using core = createRouterCore(port);
      const seen: number[] = [];
      const failing = Promise.withResolvers<void>();
      const cancelled = Promise.withResolvers<void>();
      const requests: IRequestResolverProps<Handle>[] = [];

      core.registerResolver(
        Object.assign((props: IRequestResolverProps<Handle>) => {
          seen.push(props.header.callId);
          requests.push(props);

          return seen.length === 1
            ? failing.promise
            : seen.length === 2
              ? cancelled.promise
              : Promise.resolve();
        }, echo)
      );
      core.receive(requestOf(5), 'a');
      failing.reject(new Error('rejected'));
      await sleep(0);
      core.receive(requestOf(5), 'a');
      await sleep(0);

      expect(seen).toEqual([5, 5]);
      expect(codesOf(reported)).toEqual([['rejected', 'a']]);
      // the first answers PROCEDURE_FAILED; the second waits without answering
      expect(answersOf(sent)).toEqual([['a', 'failure', 5, ProtocolCode.PROCEDURE_FAILED]]);
      core.receive(cancelOf(5), 'a');
      core.receive(requestOf(5), 'a');
      cancelled.reject(new Error('rejected'));
      await sleep(0);
      expect(seen).toEqual([5, 5, 5]);
      expect(codesOf(reported)).toEqual([['rejected', 'a']]);
      await core.respond({ payload: Uint8Array.of(3) }, requests[2]!);
      expect(answersOf(sent)).toEqual([
        ['a', 'failure', 5, ProtocolCode.PROCEDURE_FAILED],
        ['a', 'result', 5, [3]],
      ]);
    });

    test('sends nothing for an answer whose call its connection took away, though the peer opens its call id again', async () => {
      const { port, reported, sent } = createPort();
      using core = createRouterCore(port);
      const seen: number[] = [];
      const answers = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];

      core.registerResolver(
        Object.assign(async (props: IRequestResolverProps<Handle>) => {
          const index = seen.push(props.header.callId) - 1;

          await answers[index]?.promise;
          await core.respond({ payload: new Uint8Array([index]) }, props);
        }, echo)
      );
      core.receive(requestOf(5), 'a');
      // its resolver handed it in a later turn, before its connection goes
      await sleep(0);
      // the connection is replaced, and the peer opens call 5 again before the first one answers
      core.rejectPending('a replaced', 'a');
      core.receive(requestOf(5), 'a');
      answers[0]?.resolve();
      await sleep(0);
      // still open, for the call that holds it now
      core.receive(requestOf(5), 'a');
      answers[1]?.resolve();
      await sleep(0);

      expect(seen).toEqual([5, 5]);
      expect(answersOf(sent)).toEqual([['a', 'result', 5, [1]]]);
      expect(codesOf(reported)).toEqual([[ProtocolCode.ENVELOPE_MALFORMED, 'a']]);
    });

    test('lets a resolver that fails after it answered take nothing from the call holding its call id now', async () => {
      const { port, reported, sent } = createPort();
      using core = createRouterCore(port);
      const seen: number[] = [];
      const failing = Promise.withResolvers<void>();
      const holding = Promise.withResolvers<void>();

      core.registerResolver(
        Object.assign(async (props: IRequestResolverProps<Handle>) => {
          seen.push(props.header.callId);

          if (seen.length === 1) {
            await core.respond({ payload: new Uint8Array(0) }, props);
            await failing.promise;
          } else {
            await holding.promise;
          }
        }, echo)
      );
      core.receive(requestOf(5), 'a');
      await sleep(0);
      // answered, so the peer opens call 5 again; then the first resolver fails
      core.receive(requestOf(5), 'a');
      failing.reject(new Error('late'));
      await sleep(0);
      // still open, for the call that holds it
      core.receive(requestOf(5), 'a');
      await sleep(0);

      expect(seen).toEqual([5, 5]);
      expect(codesOf(reported)).toEqual([
        ['late', 'a'],
        [ProtocolCode.ENVELOPE_MALFORMED, 'a'],
      ]);
      expect(answersOf(sent)).toEqual([['a', 'result', 5, []]]);
      holding.resolve();

      const before = createPort();
      using earlier = createRouterCore(before.port);
      const broken = new Error('the resolver broke after its answer');
      const requests: number[] = [];

      earlier.registerResolver(
        Object.assign(async (props: IRequestResolverProps<Handle>) => {
          requests.push(props.header.callId);
          if (props.payload[0] === 1) {
            await earlier.respond({ payload: Uint8Array.of(1) }, props);
            throw broken;
          }
        }, echo)
      );
      earlier.receive(requestOf(1, { payload: Uint8Array.of(1) }), 'a');
      await sleep(0);
      expect(before.reported).toEqual([[broken, 'a']]);
      expect(answersOf(before.sent)).toEqual([['a', 'result', 1, [1]]]);
      earlier.receive(requestOf(1, { payload: Uint8Array.of(2) }), 'a');
      earlier.receive(requestOf(1, { payload: Uint8Array.of(3) }), 'a');
      await sleep(0);
      expect(requests).toEqual([1, 1]);
      expect(codesOf(before.reported)).toEqual([
        [broken.message, 'a'],
        [ProtocolCode.ENVELOPE_MALFORMED, 'a'],
      ]);
    });

    // debugging 5.2
    test('reports the kinds to come, and skips the advisory ones in silence', async () => {
      const { port, reported, sent, traced } = createPort();
      using core = createRouterCore(port);

      for (const kind of ['17', '7F', '80', 'FF']) {
        core.receive(fromHexadecimal(`A1 ${kind} 00 02  00 00 00 03`), 'a');
      }

      await sleep(0);

      expect(sent).toEqual([]);
      expect(codesOf(reported)).toEqual([
        [ProtocolCode.KIND_UNSUPPORTED, 'a'],
        [ProtocolCode.KIND_UNSUPPORTED, 'a'],
      ]);
      // none traced: the advisory ones skipped before it, the others reported as they do not read
      expect(traced).toEqual([]);
    });

    test('routes a request that opens a transfer, then refuses it, its route first', async () => {
      const { port, sent } = createPort();
      using core = createRouterCore(port);
      const seen: IRequestResolverProps<Handle>[] = [];
      const transfer = '00 00 00 00 02 80 00 00';

      core.registerResolver(resolverOf(echo, seen));
      core.receive(fromHexadecimal(`A1 10 04 05  00 00 00 01  00 08 00 01  ${transfer}`), 'a');
      core.receive(
        fromHexadecimal(`A1 10 06 06  00 00 00 03  00 02 00 01  00 00 00 04  ${transfer}`),
        'a'
      );
      core.receive(fromHexadecimal(`A1 10 04 05  00 00 00 05  00 02 00 01  ${transfer}  01`), 'a');
      core.receive(
        requestOf(7, { procedure: { ...echo, serviceId: 9 }, total: 300, payload: patternOf(44) }),
        'a'
      );
      core.receive(requestOf(9, { destinationId: 7, total: 300, payload: patternOf(40) }), 'a');
      await sleep(0);

      expect(answersOf(sent)).toEqual([
        ['a', 'failure', 1, ProtocolCode.SERVICE_UNKNOWN],
        ['a', 'failure', 3, ProtocolCode.DESTINATION_UNKNOWN],
        ['a', 'failure', 5, ProtocolCode.PAYLOAD_TOO_LARGE],
        ['a', 'failure', 7, ProtocolCode.SERVICE_UNKNOWN],
        ['a', 'failure', 9, ProtocolCode.DESTINATION_UNKNOWN],
      ]);
      expect(seen).toEqual([]);
    });

    test('answers an envelope larger than it reads, on its call id', async () => {
      const { port, sent } = createPort();
      using core = createRouterCore(port);
      const large = new Uint8Array(16_778_241);

      large.set(fromHexadecimal('A1 10 00 03  00 00 00 03  00 02 00 01'));
      core.receive(large, 'a');
      await sleep(0);

      expect(answersOf(sent)).toEqual([['a', 'failure', 3, ProtocolCode.ENVELOPE_TOO_LARGE]]);
    });

    test('hands a notification to the side that takes them, and reports it where none does', () => {
      const taken: [INotificationHeader, Handle, Uint8Array][] = [];
      const taking = createPort({
        onNotification: (header, { connectionHandle, payload }) => {
          taken.push([header, connectionHandle, payload]);
        },
      });
      const refusing = createPort();
      using core = createRouterCore(taking.port);
      using other = createRouterCore(refusing.port);
      const notification = envelopeOf({
        header: { callId: 41, kind: EnvelopeKind.NOTIFICATION },
        kind: EnvelopeKind.NOTIFICATION,
        payload: Uint8Array.of(1),
      });

      core.receive(notification, 'b');
      other.receive(notification, 'b');

      expect(taken).toEqual([
        [{ callId: 41, kind: EnvelopeKind.NOTIFICATION }, 'b', Uint8Array.of(1)],
      ]);
      expect(codesOf(refusing.reported)).toEqual([[ProtocolCode.KIND_UNSUPPORTED, 'b']]);
      expect(refusing.sent).toEqual([]);
    });

    test("hands a credit of notifications to the side that paces them, a transfer's to its transfer, and reports it where none does", () => {
      const credited: [ICreditHeader, Handle][] = [];
      const pacing = createPort({
        onSubscriptionCredit: (header, connectionHandle) => {
          credited.push([header, connectionHandle]);
        },
      });
      const refusing = createPort();
      using core = createRouterCore(pacing.port);
      using other = createRouterCore(refusing.port);
      const credit = envelopeOf({
        header: { callId: 41, creditEnd: 3, kind: EnvelopeKind.CREDIT, paced: true },
        kind: EnvelopeKind.CREDIT,
      });

      core.receive(credit, 'b');
      // a transfer's, on the same call id, sends no transfer and reaches no pacing
      core.receive(creditOf(41, 5), 'b');
      other.receive(credit, 'b');

      expect(credited).toEqual([
        [{ callId: 41, creditEnd: 3, kind: EnvelopeKind.CREDIT, paced: true }, 'b'],
      ]);
      expect(pacing.reported).toEqual([]);
      expect(pacing.sent).toEqual([]);
      expect(codesOf(refusing.reported)).toEqual([[ProtocolCode.KIND_UNSUPPORTED, 'b']]);
      expect(refusing.reported[0]?.[0].message).toContain('this side sends no notification');
      expect(refusing.sent).toEqual([]);
    });

    test('reports a resolver that throws or rejects, with its connection', async () => {
      const { port, reported } = createPort();
      using core = createRouterCore(port);

      core.registerResolver(
        Object.assign(() => {
          throw new Error('thrown');
        }, echo)
      );
      core.registerResolver(
        Object.assign(
          () => {
            return Promise.reject(new Error('rejected'));
          },
          { ...echo, procedureId: 2 }
        )
      );

      // * one that gives no promise fails as a rejection does
      core.registerResolver(
        Object.assign(
          () => {
            return 42;
          },
          { ...echo, procedureId: 3 }
        ) as unknown as Parameters<typeof core.registerResolver>[0]
      );

      core.receive(requestOf(1), 'a');
      core.receive(requestOf(3, { procedure: { ...echo, procedureId: 2 } }), 'b');
      core.receive(requestOf(5, { procedure: { ...echo, procedureId: 3 } }), 'a');
      await sleep(0);

      expect(codesOf(reported)).toEqual([
        ['thrown', 'a'],
        ['rejected', 'b'],
        ['a resolver gives a promise, not number', 'a'],
      ]);
    });

    test('refuses a second resolver for one procedure, and an address, a revision or a name outside section 16', () => {
      using core = createRouterCore(createPort().port);

      core.registerResolver(resolverOf(echo));

      expect(() => {
        core.registerResolver(resolverOf({ ...echo, procedureName: 'again' }));
      }).toThrow(ProgrammerError);

      for (const procedure of [
        { procedureId: 0, serviceId: 2 },
        { procedureId: 1, serviceId: 0 },
        { procedureId: 0x10000, serviceId: 2 },
        { procedureId: 1, serviceId: 1.5 },
        { serviceRevision: 0 },
        { serviceRevision: 2 ** 31 },
      ]) {
        expect(() => {
          core.registerResolver(resolverOf({ ...echo, procedureId: 2, ...procedure }));
        }, JSON.stringify(procedure)).toThrow(/ is out of its range: /);
      }

      for (const procedureName of ['Echo', '_OTHER', 'echo\n', 'get_thing', 'a'.repeat(64)]) {
        expect(() => {
          core.registerResolver(resolverOf({ ...echo, procedureId: 2, procedureName }));
        }, procedureName).toThrow(/ is off its form: /);
      }

      // its identity before any reason of the router's: a payload limit of 0, at service 0
      expect(() => {
        core.registerResolver(resolverOf({ ...echo, procedureId: 9, maximumPayloadBytes: 0 }));
      }).toThrow(ProgrammerError);
      expect(() => {
        core.registerResolver(resolverOf({ ...echo, maximumPayloadBytes: 0, serviceId: 0 }));
      }).toThrow(/ is out of its range: /);

      core.registerResolver(
        resolverOf({
          ...echo,
          procedureId: 0xffff,
          serviceId: 0xffff,
          serviceRevision: 2 ** 31 - 1,
        })
      );
    });
  });

  test.describe("a request's credential", () => {
    const JWT = Object.freeze({ scheme: CredentialScheme.JWT, token: 'a.b.c' });
    const ELSEWHERE = Object.freeze({ scheme: CredentialScheme.ELSEWHERE });
    const SESSION: ICallSession = Object.freeze({ data: 'ada' });
    const unknown = { ...echo, procedureId: 99 };

    /** What sent says of each failure: its call id, its code and its detail. */
    const failuresOf = (sent: { envelope: Envelope | undefined }[]) => {
      return sent.flatMap(({ envelope }) => {
        return envelope?.kind === EnvelopeKind.FAILURE
          ? [[envelope.header.callId, envelope.failure.code, envelope.failure.detail]]
          : [];
      });
    };

    test('a credential of a scheme the side takes none of is refused CREDENTIAL_UNSUPPORTED, naming those it takes, past its route and before it resolves', () => {
      for (const sourceOrder of [false, true]) {
        const asked: string[] = [];
        const sessionOf = ({ header }: ISessionRequest<Handle>) => {
          asked.push(`resolve ${String(header.callId)}`);

          return undefined;
        };
        const resolver = Object.assign(resolverOf(echo), {
          admit: ({ header }: IAdmissionRequest<Handle>) => {
            asked.push(`admit ${String(header.callId)}`);

            return undefined;
          },
        });
        const opaqueOnly = createPort({ sessionOf });
        const every = createPort({
          credentialSchemes: [CredentialScheme.ELSEWHERE, CredentialScheme.JWT],
          sessionOf,
        });
        using first = createRouterCore(opaqueOnly.port);
        using second = createRouterCore(every.port);

        first.registerResolver(resolver);
        second.registerResolver(resolver);

        for (const [callId, credential] of [
          [1, JWT],
          [3, ELSEWHERE],
          [5, { bytes: Uint8Array.of(1, 2), scheme: 0xffff }],
        ] as const) {
          first.receive(requestOf(callId, { credential }), 'a');
        }

        // a scheme to come, to a procedure no route reaches: the route refuses it first
        if (sourceOrder) {
          first.receive(
            requestOf(7, {
              credential: { bytes: new Uint8Array(0), scheme: 7 },
              procedure: unknown,
            }),
            'a'
          );
        }
        second.receive(requestOf(1, { credential: { bytes: new Uint8Array(0), scheme: 4 } }), 'a');
        first.receive(
          requestOf(11, { credential: { bytes: Uint8Array.of(1, 2), scheme: 7 } }),
          'a'
        );
        if (!sourceOrder) {
          first.receive(
            requestOf(7, {
              credential: { bytes: new Uint8Array(0), scheme: 7 },
              procedure: unknown,
            }),
            'a'
          );
        }
        second.receive(
          requestOf(3, { credential: { bytes: new Uint8Array(0), scheme: 0xffff } }),
          'a'
        );
        first.receive(
          requestOf(9, {
            credential: { bytes: new Uint8Array(0), scheme: 7 },
            procedure: { ...echo, serviceId: 9 },
          }),
          'a'
        );

        expect(failuresOf(opaqueOnly.sent)).toEqual([
          [1, ProtocolCode.CREDENTIAL_UNSUPPORTED, 'OPAQUE'],
          [3, ProtocolCode.CREDENTIAL_UNSUPPORTED, 'OPAQUE'],
          [5, ProtocolCode.CREDENTIAL_UNSUPPORTED, 'OPAQUE'],
          ...(sourceOrder
            ? [
                [7, ProtocolCode.PROCEDURE_UNKNOWN, 'no procedure 99 in service 2'],
                [11, ProtocolCode.CREDENTIAL_UNSUPPORTED, 'OPAQUE'],
              ]
            : [
                [11, ProtocolCode.CREDENTIAL_UNSUPPORTED, 'OPAQUE'],
                [7, ProtocolCode.PROCEDURE_UNKNOWN, 'no procedure 99 in service 2'],
              ]),
          [9, ProtocolCode.SERVICE_UNKNOWN, 'no service 9'],
        ]);
        expect(failuresOf(every.sent)).toEqual([
          [1, ProtocolCode.CREDENTIAL_UNSUPPORTED, 'OPAQUE, JWT, ELSEWHERE'],
          [3, ProtocolCode.CREDENTIAL_UNSUPPORTED, 'OPAQUE, JWT, ELSEWHERE'],
        ]);
        expect(asked).toEqual([]);
      }
    });

    test("of none or OPAQUE resolves in the turn it came, the call's session handed to its admission, then to its resolver", async () => {
      const asked: unknown[] = [];
      const seen: IRequestResolverProps<Handle>[] = [];
      const { port, reported } = createPort({
        sessionOf: ({ connectionHandle, header }, signal) => {
          asked.push([connectionHandle, header.callId, header.credential, signal.aborted]);

          return header.credential === undefined ? undefined : SESSION;
        },
      });
      using core = createRouterCore(port);

      core.registerResolver(
        Object.assign(resolverOf(echo, seen), {
          admit: ({ header, session }: IAdmissionRequest<Handle>) => {
            asked.push(['admit', header.callId, session]);

            return undefined;
          },
        })
      );
      core.receive(requestOf(1), 'a');
      core.receive(requestOf(3, { credential: OPAQUE }), 'b');

      // nothing awaited: each resolved and was admitted as it came
      expect(asked).toEqual([
        ['a', 1, undefined, false],
        ['admit', 1, undefined],
        ['b', 3, OPAQUE, false],
        ['admit', 3, SESSION],
      ]);
      // then handed to its resolver in a later turn
      await sleep(0);
      expect(
        seen.map(({ header, session }) => {
          return [header.callId, session];
        })
      ).toEqual([
        [1, undefined],
        [3, SESSION],
      ]);
      expect(reported).toEqual([]);

      const resolved: { header: IRequestHeader; connectionHandle: Handle; signal: AbortSignal }[] =
        [];
      const admitted: unknown[] = [];
      const dispatched: IRequestResolverProps<Handle>[] = [];
      const other = createPort({
        sessionOf: ({ header, connectionHandle }, signal) => {
          resolved.push({ header, connectionHandle, signal });
          return { data: header.credential === undefined ? 'none' : 'OPAQUE' };
        },
      });
      using otherCore = createRouterCore(other.port);
      otherCore.registerResolver(
        Object.assign(resolverOf(echo, dispatched), {
          admit: ({ session }: IAdmissionRequest<Handle>) => {
            admitted.push(session?.data);
            return undefined;
          },
        })
      );
      otherCore.receive(requestOf(1), 'a');
      otherCore.receive(requestOf(3, { credential: OPAQUE }), 'a');
      otherCore.receive(requestOf(1), 'a');
      otherCore.receive(requestOf(5, { procedure: { ...echo, serviceId: 9 } }), 'a');
      await sleep(0);
      expect(admitted).toEqual(['none', 'OPAQUE']);
      expect(
        dispatched.map(({ session }) => {
          return session?.data;
        })
      ).toEqual(['none', 'OPAQUE']);
      expect(resolved).toHaveLength(2);
      for (const [index, resolution] of resolved.entries()) {
        expect(resolution.header).toBe(dispatched[index]?.header);
        expect(resolution.connectionHandle).toBe('a');
        expect(resolution.signal).toBe(dispatched[index]?.signal);
      }
    });

    test('that does not resolve is refused SESSION_REQUIRED, whatever its procedure requires, never admitted, an ELSEWHERE as one that came without; none resolving to none runs in none', async () => {
      const admitted: unknown[] = [];
      const resolver = Object.assign(resolverOf(echo), {
        admit: ({ header, session }: IAdmissionRequest<Handle>) => {
          admitted.push([header.callId, session]);

          return undefined;
        },
      });
      const resolving = createPort({
        credentialSchemes: [CredentialScheme.ELSEWHERE],
        sessionOf: () => {
          return undefined;
        },
      });
      // no sessionOf at all resolves nothing either
      const bare = createPort();
      using first = createRouterCore(resolving.port);
      using second = createRouterCore(bare.port);

      first.registerResolver(resolver);
      second.registerResolver(resolver);
      first.receive(requestOf(1, { credential: OPAQUE }), 'a');
      first.receive(requestOf(3), 'a');
      first.receive(requestOf(5, { credential: ELSEWHERE }), 'a');
      // one its transport carried a credential beside came, and did not hold
      first.receive(
        { credential: 'Interop sub=Ada', data: requestOf(7, { credential: ELSEWHERE }) },
        'a'
      );
      second.receive(requestOf(1, { credential: OPAQUE }), 'a');
      second.receive(requestOf(3), 'a');
      await sleep(0);

      expect(failuresOf(resolving.sent)).toEqual([
        [1, ProtocolCode.SESSION_REQUIRED, 'the credential does not hold'],
        [5, ProtocolCode.SESSION_REQUIRED, 'no credential came'],
        [7, ProtocolCode.SESSION_REQUIRED, 'the credential does not hold'],
      ]);
      expect(failuresOf(bare.sent)).toEqual([
        [1, ProtocolCode.SESSION_REQUIRED, 'the credential does not hold'],
      ]);
      expect(admitted).toEqual([
        [3, undefined],
        [3, undefined],
      ]);

      let heldToken: typeof TOKEN | undefined = TOKEN;
      const fallback = createPort({
        credentialSchemes: [CredentialScheme.ELSEWHERE],
        sessionOf: ({ header }) => {
          return connectionSessionOf(header.credential, { token: heldToken });
        },
      });
      const fallbackSeen: IRequestResolverProps<Handle>[] = [];
      using fallbackCore = createRouterCore(fallback.port);
      fallbackCore.registerResolver(resolverOf(echo, fallbackSeen));
      fallback.control.sessionTokenOf = () => {
        return TOKEN;
      };
      fallbackCore.receive(
        requestOf(1, {
          credential: {
            scheme: CredentialScheme.OPAQUE,
            token: toSessionToken(
              Uint8Array.from({ length: 16 }, (_, index) => {
                return index;
              })
            ),
          },
        }),
        'a'
      );
      fallbackCore.receive(requestOf(3, { credential: ELSEWHERE }), 'a');
      await sleep(0);
      heldToken = undefined;
      fallback.control.sessionTokenOf = () => {
        return undefined;
      };
      fallbackCore.receive(requestOf(5, { credential: OPAQUE }), 'a');
      fallbackCore.receive(
        { credential: 'Interop sub=ada', data: requestOf(13, { credential: ELSEWHERE }) },
        'a'
      );
      await sleep(0);
      heldToken = TOKEN;
      fallback.control.sessionTokenOf = () => {
        return TOKEN;
      };
      fallbackCore.receive(requestOf(7, { credential: OPAQUE }), 'a');
      fallbackCore.receive(requestOf(9), 'a');
      heldToken = undefined;
      fallback.control.sessionTokenOf = () => {
        return undefined;
      };
      fallbackCore.receive(requestOf(11), 'a');
      await sleep(0);
      expect(failuresOf(fallback.sent)).toEqual([
        [1, ProtocolCode.SESSION_REQUIRED, 'the credential does not hold'],
        [3, ProtocolCode.SESSION_REQUIRED, 'no credential came'],
        [5, ProtocolCode.SESSION_REQUIRED, 'the credential does not hold'],
        [13, ProtocolCode.SESSION_REQUIRED, 'the credential does not hold'],
      ]);
      expect(
        fallbackSeen.map(({ header, session }) => {
          return [header.callId, session !== undefined];
        })
      ).toEqual([
        [7, true],
        [9, true],
        [11, false],
      ]);
    });

    test("whose resolution throws or rejects, or promises for none or OPAQUE, is answered PROCEDURE_FAILED, and reported, a JWT's in a later turn", async () => {
      const broken = new Error('no verifier answers');
      const admitted: number[] = [];
      const { port, reported, sent } = createPort({
        credentialSchemes: [CredentialScheme.JWT],
        sessionOf: ({ header }) => {
          switch (header.callId) {
            case 1:
            case 7:
              throw broken;
            case 3:
              return Promise.reject(broken);
            default:
              return Promise.resolve(SESSION);
          }
        },
      });
      using core = createRouterCore(port);

      core.registerResolver(
        Object.assign(resolverOf(echo), {
          admit: ({ header }: IAdmissionRequest<Handle>) => {
            admitted.push(header.callId);

            return undefined;
          },
        })
      );
      core.receive(requestOf(1), 'a');
      core.receive(requestOf(3, { credential: JWT }), 'a');
      // a JWT's that throws at once is answered after one presenting OPAQUE that came after it
      core.receive(requestOf(7, { credential: JWT }), 'a');
      core.receive(requestOf(5, { credential: OPAQUE }), 'a');
      await sleep(0);

      expect(answersOf(sent)).toEqual([
        ['a', 'failure', 1, ProtocolCode.PROCEDURE_FAILED],
        ['a', 'failure', 5, ProtocolCode.PROCEDURE_FAILED],
        ['a', 'failure', 3, ProtocolCode.PROCEDURE_FAILED],
        ['a', 'failure', 7, ProtocolCode.PROCEDURE_FAILED],
      ]);
      expect(
        reported.map(([error, connectionHandle]) => {
          return [error === broken ? 'broken' : error.constructor.name, connectionHandle];
        })
      ).toEqual([
        ['broken', 'a'],
        ['ProgrammerError', 'a'],
        ['broken', 'a'],
        ['broken', 'a'],
      ]);
      expect(admitted).toEqual([]);

      const thrown = new Error('the key set cannot be reached');
      const faulted = new Error('the verifier broke');
      const waiting = Promise.withResolvers<ICallSession>();
      const legacy = createPort({
        credentialSchemes: [CredentialScheme.OPAQUE, CredentialScheme.JWT],
        sessionOf: ({ header }) => {
          if (header.callId === 1) {
            throw thrown;
          }
          return header.callId === 3 ? Promise.reject(faulted) : waiting.promise;
        },
      });
      using legacyCore = createRouterCore(legacy.port);
      let admissions = 0;

      legacyCore.registerResolver(
        Object.assign(resolverOf(echo), {
          admit: () => {
            admissions += 1;
            return undefined;
          },
        })
      );
      legacyCore.receive(requestOf(1, { credential: JWT, payload: Uint8Array.of(1) }), 'a');
      legacyCore.receive(requestOf(3, { credential: JWT, payload: Uint8Array.of(1) }), 'a');
      legacyCore.receive(requestOf(5, { credential: OPAQUE, payload: Uint8Array.of(1) }), 'a');
      await sleep(0);
      expect(answersOf(legacy.sent)).toEqual([
        ['a', 'failure', 5, ProtocolCode.PROCEDURE_FAILED],
        ['a', 'failure', 1, ProtocolCode.PROCEDURE_FAILED],
        ['a', 'failure', 3, ProtocolCode.PROCEDURE_FAILED],
      ]);
      expect(legacy.reported[0]).toEqual([expect.any(ProgrammerError), 'a']);
      expect(legacy.reported.slice(1)).toEqual([
        [thrown, 'a'],
        [faulted, 'a'],
      ]);
      expect(
        [...sent, ...legacy.sent].map(({ envelope }) => {
          return envelope?.kind === EnvelopeKind.FAILURE ? envelope.failure.detail : undefined;
        })
      ).toEqual(['', '', '', '', '', '', '']);
      waiting.resolve(SESSION);
      await sleep(0);
      expect(legacy.sent).toHaveLength(3);
      expect(legacy.reported).toHaveLength(3);
      expect(admissions).toBe(0);

      // a NONE resolution that waits fails before its result is available too
      const unresolved = Promise.withResolvers<ICallSession>();
      const none = createPort({
        sessionOf: () => {
          return unresolved.promise;
        },
      });
      using noneCore = createRouterCore(none.port);
      let noneAdmissions = 0;

      noneCore.registerResolver(
        Object.assign(resolverOf(echo), {
          admit: () => {
            noneAdmissions += 1;
            return undefined;
          },
        })
      );
      noneCore.receive(requestOf(1), 'a');
      await sleep(0);
      expect(answersOf(none.sent)).toEqual([['a', 'failure', 1, ProtocolCode.PROCEDURE_FAILED]]);
      expect(none.reported).toEqual([[expect.any(ProgrammerError), 'a']]);
      expect(none.sent[0]?.envelope).toMatchObject({ failure: { detail: '' } });
      expect(noneAdmissions).toBe(0);
      unresolved.resolve(SESSION);
      await sleep(0);
      expect(none.sent).toHaveLength(1);
      expect(none.reported).toHaveLength(1);
      expect(noneAdmissions).toBe(0);
    });

    test('whose resolution rejects with a CapacityError is answered CAPACITY_EXCEEDED, its message for detail, and reported nowhere; a FailureError of that code stays PROCEDURE_FAILED, reported', async () => {
      const bounded = new CapacityError('as many calls wait already');
      const thrown = new FailureError(SERVER_FAILURES.capacityExceeded);
      const { port, reported, sent } = createPort({
        credentialSchemes: [CredentialScheme.JWT],
        sessionOf: ({ header }) => {
          return Promise.reject(header.callId === 1 ? bounded : thrown);
        },
      });
      using core = createRouterCore(port);

      core.registerResolver(resolverOf(echo));
      core.receive(requestOf(1, { credential: JWT }), 'a');
      core.receive(requestOf(3, { credential: JWT }), 'a');
      await sleep(0);

      expect(
        sent.map(({ envelope }) => {
          return envelope?.kind === EnvelopeKind.FAILURE
            ? [envelope.header.callId, envelope.failure.code, envelope.failure.detail]
            : envelope;
        })
      ).toEqual([
        [1, ProtocolCode.CAPACITY_EXCEEDED, 'as many calls wait already'],
        [3, ProtocolCode.PROCEDURE_FAILED, ''],
      ]);
      expect(reported).toEqual([[thrown, 'a']]);
    });

    test("answers an admission's SESSION_REQUIRED to a request that presented a credential ACCESS_DENIED, its detail kept, and to one that presented none SESSION_REQUIRED, whatever its handler", async () => {
      const detailed: IProcedure = { ...echo, procedureId: 4, procedureName: 'detailed' };
      const own: IProcedure = { ...echo, procedureId: 5, procedureName: 'own' };
      const credentials = [undefined, OPAQUE, JWT, ELSEWHERE] as const;

      // a core on each side, its own table, its peer's call ids
      for (const [failures, firstCallId, noneSession] of [
        [SERVER_FAILURES, 1, undefined],
        [SERVER_FAILURES, 1, SESSION],
        [CLIENT_FAILURES, 2, undefined],
        [CLIENT_FAILURES, 2, SESSION],
      ] as const) {
        const { port, reported, sent } = createPort({
          credentialSchemes: [CredentialScheme.ELSEWHERE, CredentialScheme.JWT],
          failures,
          sessionOf: ({ header }) => {
            return header.credential === undefined ? noneSession : SESSION;
          },
        });
        const refusing = (procedure: IProcedure, refusal: IFailure) => {
          return Object.assign(resolverOf(procedure), {
            admit: () => {
              admissions += 1;
              return refusal;
            },
          });
        };
        using core = createRouterCore(port);
        let admissions = 0;
        const expected: unknown[] = [];
        let callId = firstCallId;

        // handlers registered raw, refusing every call: the table's SESSION_REQUIRED, one with a
        // detail of its own, and an application's failure whose code is 32, which is left alone
        core.registerResolver(refusing(echo, failures.sessionRequired));
        core.registerResolver(
          refusing(detailed, { ...failures.sessionRequired, detail: 'sign in first' })
        );
        core.registerResolver(
          refusing(own, { code: 32, detail: 'its own', scope: FailureScope.APPLICATION })
        );

        for (const [procedure, detail] of [
          [echo, ''],
          [detailed, 'sign in first'],
        ] as const) {
          for (const credential of credentials) {
            core.receive(
              {
                data: requestOf(callId, {
                  ...(credential === undefined ? {} : { credential }),
                  procedure,
                }),
                ...(credential === ELSEWHERE ? { credential: 'carried' } : {}),
              },
              'a'
            );
            expected.push([
              callId,
              credential === undefined ? ProtocolCode.SESSION_REQUIRED : ProtocolCode.ACCESS_DENIED,
              FailureScope.PROTOCOL,
              detail,
            ]);
            callId += 2;
          }
        }

        core.receive(requestOf(callId, { credential: JWT, procedure: own }), 'a');
        expected.push([callId, 32, FailureScope.APPLICATION, 'its own']);
        const short = { ...echo, procedureId: 6, procedureName: 'short' };
        const empty = { ...echo, procedureId: 7, procedureName: 'empty' };
        core.registerResolver(
          refusing(short, { ...failures.sessionRequired, detail: 'short of its scope' })
        );
        core.registerResolver(
          refusing(empty, { code: 32, detail: '', scope: FailureScope.APPLICATION })
        );
        for (const credential of credentials) {
          callId += 2;
          core.receive(
            {
              data: requestOf(callId, {
                ...(credential === undefined ? {} : { credential }),
                procedure: short,
              }),
              ...(credential === ELSEWHERE ? { credential: 'carried' } : {}),
            },
            'a'
          );
          expected.push([
            callId,
            credential === undefined ? ProtocolCode.SESSION_REQUIRED : ProtocolCode.ACCESS_DENIED,
            FailureScope.PROTOCOL,
            'short of its scope',
          ]);
        }
        callId += 2;
        core.receive(requestOf(callId, { credential: JWT, procedure: empty }), 'a');
        expected.push([callId, 32, FailureScope.APPLICATION, '']);
        await sleep(0);

        expect(
          sent
            .map(({ envelope }) => {
              return envelope?.kind === EnvelopeKind.FAILURE
                ? [
                    envelope.header.callId,
                    envelope.failure.code,
                    envelope.failure.scope,
                    envelope.failure.detail,
                  ]
                : envelope;
            })
            .toSorted((a, b) => {
              return Number((a as number[])[0]) - Number((b as number[])[0]);
            })
        ).toEqual(expected);
        expect(admissions).toBe(14);
        expect(reported).toEqual([]);
      }
    });

    test('a credential of a JWT or an ELSEWHERE resolves in a later turn, whether its resolution waits or not, its call id held meanwhile', async () => {
      const order: string[] = [];
      const carried: unknown[] = [];
      const { port, reported, sent } = createPort({
        credentialSchemes: [CredentialScheme.ELSEWHERE, CredentialScheme.JWT],
        // at once, never waiting
        sessionOf: ({ header, transportCredential }) => {
          order.push(`resolve ${String(header.callId)}`);
          carried.push([header.callId, transportCredential]);

          return SESSION;
        },
      });
      using core = createRouterCore(port);

      core.registerResolver(
        Object.assign(resolverOf(echo), {
          admit: ({ header, session }: IAdmissionRequest<Handle>) => {
            order.push(`admit ${String(header.callId)} ${String(session?.data)}`);

            return undefined;
          },
        })
      );
      core.receive(requestOf(1, { credential: JWT }), 'a');
      core.receive(
        { credential: 'Bearer mF_9.B5f-4.1JqM', data: requestOf(3, { credential: ELSEWHERE }) },
        'a'
      );
      // one presenting none, which came after, goes first
      core.receive(requestOf(5), 'a');
      // the call id of one resolving is open: a request on it is reported, never answered
      core.receive(requestOf(1), 'a');

      expect(order).toEqual(['resolve 1', 'resolve 3', 'resolve 5', 'admit 5 ada']);
      expect(codesOf(reported)).toEqual([[ProtocolCode.ENVELOPE_MALFORMED, 'a']]);

      await sleep(0);

      expect(order).toEqual([
        'resolve 1',
        'resolve 3',
        'resolve 5',
        'admit 5 ada',
        'admit 1 ada',
        'admit 3 ada',
      ]);
      // the credential an ELSEWHERE stands for is the one its transport carried
      expect(carried).toEqual([
        [1, undefined],
        [3, 'Bearer mF_9.B5f-4.1JqM'],
        [5, undefined],
      ]);
      expect(sent).toEqual([]);
      const gate = Promise.withResolvers<ICallSession | undefined>();
      const admitted: number[] = [];
      const recorded = createPort({
        credentialSchemes: [
          CredentialScheme.OPAQUE,
          CredentialScheme.JWT,
          CredentialScheme.ELSEWHERE,
        ],
        sessionOf: ({ header }) => {
          return header.callId === 9 ? gate.promise : SESSION;
        },
      });
      using held = createRouterCore(recorded.port);

      held.registerResolver(
        Object.assign(resolverOf(echo), {
          admit: ({ header }: IAdmissionRequest<Handle>) => {
            admitted.push(header.callId);
            return undefined;
          },
        })
      );
      held.receive(requestOf(1, { credential: JWT }), 'a');
      held.receive(requestOf(3), 'a');
      held.receive(
        { credential: 'Bearer a.b.c', data: requestOf(5, { credential: ELSEWHERE }) },
        'a'
      );
      held.receive(
        requestOf(7, {
          credential: { scheme: CredentialScheme.OPAQUE, token: toSessionToken(patternOf(16)) },
        }),
        'a'
      );
      expect(admitted).toEqual([3, 7]);
      await sleep(0);
      expect(admitted).toEqual([3, 7, 1, 5]);
      held.receive(requestOf(9, { credential: JWT }), 'a');
      held.receive(requestOf(9, { credential: JWT }), 'a');
      expect(codesOf(recorded.reported)).toEqual([[ProtocolCode.ENVELOPE_MALFORMED, 'a']]);
      gate.resolve(SESSION);
      await sleep(0);
      expect(admitted).toEqual([3, 7, 1, 5, 9]);
      expect(recorded.sent).toEqual([]);
    });

    test('of a JWT or an ELSEWHERE its handler forwards resolves to none in a later turn all the same, a request presenting none delivered behind it taken first', async () => {
      for (const [destinationId, transported] of [
        [7, 'Bearer a.b.c'],
        [9, 'Bearer mF_9.B5f-4.1JqM'],
      ] as const) {
        const admitted: number[] = [];
        const asked: number[] = [];
        const { port, reported, sent } = createPort({
          credentialSchemes: [CredentialScheme.JWT],
          sessionOf: ({ header }) => {
            asked.push(header.callId);

            return undefined;
          },
        });
        const forwarding: IDestinationHandler<Handle> = Object.assign(
          () => {
            return Promise.resolve();
          },
          {
            admit: ({ header }: IAdmissionRequest<Handle>) => {
              admitted.push(header.callId);

              return undefined;
            },
            forwardsCredentials: true,
          }
        );

        port.handlerOfDestination = () => {
          return forwarding;
        };

        using core = createRouterCore(port);

        // one turn, to a destination: a JWT, none, an ELSEWHERE its transport carried, none
        core.receive(requestOf(1, { credential: JWT, destinationId }), 'a');
        core.receive(requestOf(3, { destinationId }), 'a');
        core.receive(
          {
            credential: transported,
            data: requestOf(5, { credential: ELSEWHERE, destinationId }),
          },
          'a'
        );
        core.receive(requestOf(7, { destinationId }), 'a');

        expect(admitted).toEqual([3, 7]);

        await sleep(0);

        // read from its scheme alone, a forwarded one is never asked of this side's sessionOf
        expect(admitted).toEqual([3, 7, 1, 5]);
        expect(asked).toEqual([3, 7]);
        expect(reported).toEqual([]);
        expect(sent).toEqual([]);
      }
    });

    // spec 13.1
    test("hands a destination's handler the bearer credentials its call came with, and a resolver neither, its admission neither", async () => {
      const resolved: IRequestResolverProps<Handle>[] = [];
      const admitted: IAdmissionRequest<Handle>[] = [];
      const relayed: (IRequestResolverProps<Handle> & ITransportCarried)[] = [];
      const relayAdmitted: (IAdmissionRequest<Handle> & ITransportCarried)[] = [];
      const destination: IDestinationHandler<Handle> = Object.assign(
        (props: IRequestResolverProps<Handle> & ITransportCarried) => {
          relayed.push(props);

          return Promise.resolve();
        },
        {
          admit: (request: IAdmissionRequest<Handle> & ITransportCarried) => {
            relayAdmitted.push(request);

            return undefined;
          },
          forwardsCredentials: true,
        }
      );
      const { port, reported, sent } = createPort({
        credentialSchemes: [CredentialScheme.ELSEWHERE, CredentialScheme.JWT],
        handlerOfDestination: () => {
          return destination;
        },
        sessionOf: () => {
          return SESSION;
        },
      });
      using core = createRouterCore(port);
      const resolver: IRequestResolver<Handle> = Object.assign(resolverOf(echo, resolved), {
        admit: (request: IAdmissionRequest<Handle>) => {
          admitted.push(request);

          return undefined;
        },
      });

      core.registerResolver(resolver);

      // each beside what its transport carried: none, a JWT and an ELSEWHERE to a resolver; a JWT
      // and an ELSEWHERE to a destination whose handler forwards them
      for (const data of [
        requestOf(1),
        requestOf(3, { credential: JWT }),
        requestOf(5, { credential: ELSEWHERE }),
        requestOf(7, { credential: JWT, destinationId: 9 }),
        requestOf(9, { credential: ELSEWHERE, destinationId: 9 }),
      ]) {
        core.receive({ credential: 'Bearer e', data }, 'a');
      }

      await sleep(0);

      /** What a handler was handed of its call's credentials, call by call. */
      const credentialsOf = (
        requests: (IAdmissionRequest<Handle> & { transportCredential?: string | undefined })[]
      ): unknown[] => {
        return requests
          .map(({ header: { callId, credential }, session, transportCredential }) => {
            return [callId, credential, transportCredential, session];
          })
          .toSorted(([a], [b]) => {
            return Number(a) - Number(b);
          });
      };
      // a resolver and its admission: no transport's credential, a JWT's scheme alone, its call in
      // the session its JWT resolved to
      const procedure = [
        [1, undefined, undefined, SESSION],
        [3, { scheme: CredentialScheme.JWT }, undefined, SESSION],
        [5, ELSEWHERE, undefined, SESSION],
      ];

      expect(credentialsOf(resolved)).toStrictEqual(procedure);
      expect(credentialsOf(admitted)).toStrictEqual(procedure);
      expect(
        [...resolved, ...admitted].some((request) => {
          return 'transportCredential' in request;
        })
      ).toBe(false);

      // a destination's handler and its admission: the JWT's token whole, what an ELSEWHERE's
      // transport carried, each forwarded unresolved
      const relaying = [
        [7, JWT, undefined, undefined],
        [9, ELSEWHERE, 'Bearer e', undefined],
      ];

      expect(credentialsOf(relayed)).toStrictEqual(relaying);
      expect(credentialsOf(relayAdmitted)).toStrictEqual(relaying);
      expect(reported).toEqual([]);
      expect(sent).toEqual([]);
    });

    // spec 13.1 and decision 0047: the TypeScript side's surface, by its entry points and its
    // types, which the C# side's twin holds by reflection: the envelope's codec is internal on
    // every side
    test("keeps the router core, the envelope codec and the transport's credential out of the public surface", () => {
      // no entry point is the core or the codec, nor exports either
      for (const internal of ['router-core', 'envelope', 'header']) {
        expect(Object.values(PACKAGE.exports)).not.toContain(`./src/router/shared/${internal}.ts`);
      }

      for (const entry of [routerClient, routerServer, serviceManager]) {
        for (const name of [
          'createRouterCore',
          'readEnvelope',
          'writeEnvelope',
          'readHeader',
          'writeHeader',
          'readPrefix',
          'readFailure',
          'writeFailure',
        ]) {
          expect(Object.keys(entry)).not.toContain(name);
        }
      }

      // ! none of the public types carries a bearer credential, nor a resolver the flag that would
      // forward one
      const resolver: IRequestResolver<Handle> = resolverOf(echo);
      const props: IRequestResolverProps<Handle> = {
        connectionHandle: 'a',
        header: headerOf(1),
        payload: new Uint8Array(),
        signal: new AbortController().signal,
      };
      const request: IAdmissionRequest<Handle> = { connectionHandle: 'a', header: headerOf(1) };
      const sessionRequest: ISessionRequest<Handle> = {
        connectionHandle: 'a',
        header: headerOf(1),
      };

      // @ts-expect-error a resolver is handed no transport's credential
      const _propsCredential: unknown = props.transportCredential;
      // @ts-expect-error an admission is handed no transport's credential
      const _admissionCredential: unknown = request.transportCredential;
      // @ts-expect-error what sessionOf is asked carries no transport's credential, but the core's
      const _sessionCredential: unknown = sessionRequest.transportCredential;
      // @ts-expect-error a resolver forwards nothing: a destination's handler does
      const _forwardsCredentials: unknown = resolver.forwardsCredentials;
      expect(
        [props, request, sessionRequest].some((handed) => {
          return 'transportCredential' in handed;
        })
      ).toBe(false);
      expect('forwardsCredentials' in resolver).toBe(false);
    });

    test('hands sessionOf what its transport carried for an ELSEWHERE alone, what came beside any other staying here', async () => {
      const carried: unknown[] = [];
      const { port, reported } = createPort({
        credentialSchemes: [CredentialScheme.ELSEWHERE, CredentialScheme.JWT],
        sessionOf: ({ header, transportCredential }) => {
          carried.push([header.callId, transportCredential]);

          return SESSION;
        },
      });
      using core = createRouterCore(port);

      core.registerResolver(resolverOf(echo));
      core.receive({ credential: 'Bearer a', data: requestOf(1) }, 'a');
      core.receive({ credential: 'Bearer b', data: requestOf(3, { credential: OPAQUE }) }, 'a');
      core.receive({ credential: 'Bearer c', data: requestOf(5, { credential: JWT }) }, 'a');
      core.receive({ credential: 'Bearer d', data: requestOf(7, { credential: ELSEWHERE }) }, 'a');

      await sleep(0);

      expect(carried).toEqual([
        [1, undefined],
        [3, undefined],
        [5, undefined],
        [7, 'Bearer d'],
      ]);
      expect(reported).toEqual([]);
    });

    test("resolving, its call's cancel or its connection's close tells sessionOf by the call's signal, and what it settles to then is dropped", async () => {
      const pending = new Map<number, PromiseWithResolvers<ICallSession | undefined>>();
      const signals = new Map<number, AbortSignal>();
      const admitted: number[] = [];
      const { port, reported, sent } = createPort({
        credentialSchemes: [CredentialScheme.JWT],
        sessionOf: ({ header }, signal) => {
          const resolution = Promise.withResolvers<ICallSession | undefined>();

          pending.set(header.callId, resolution);
          signals.set(header.callId, signal);

          return resolution.promise;
        },
      });
      using core = createRouterCore(port);

      core.registerResolver(
        Object.assign(resolverOf(echo), {
          admit: ({ header }: IAdmissionRequest<Handle>) => {
            admitted.push(header.callId);

            return undefined;
          },
        })
      );
      core.receive(requestOf(1, { credential: JWT }), 'a');
      core.receive(requestOf(3, { credential: JWT }), 'a');
      core.receive(requestOf(5, { credential: JWT }), 'a');
      core.receive(cancelOf(1), 'a');
      core.rejectPending('a closed', 'a');

      expect(signals.get(1)?.reason).toBeInstanceOf(CancelError);
      expect(signals.get(3)?.reason).toBeInstanceOf(DisconnectError);
      expect(signals.get(5)?.reason).toBeInstanceOf(DisconnectError);

      pending.get(1)?.resolve(SESSION);
      pending.get(3)?.reject(new Error('stopped'));
      pending.get(5)?.resolve(undefined);
      await sleep(0);

      // the call id it held is free: a call on it is a new one
      core.receive(requestOf(1, { credential: JWT }), 'a');
      pending.get(1)?.resolve(SESSION);
      await sleep(0);

      expect(sent).toEqual([]);
      expect(reported).toEqual([]);
      expect(admitted).toEqual([1]);

      const waiting: PromiseWithResolvers<ICallSession | undefined>[] = [];
      const resolvingSignals: AbortSignal[] = [];
      const continued: IRequestResolverProps<Handle>[] = [];
      const other = createPort({
        credentialSchemes: [CredentialScheme.JWT],
        sessionOf: ({ header }, signal) => {
          resolvingSignals.push(signal);
          if (header.credential === undefined) {
            return SESSION;
          }
          const resolution = Promise.withResolvers<ICallSession | undefined>();
          waiting.push(resolution);
          return resolution.promise;
        },
      });
      using otherCore = createRouterCore(other.port);
      otherCore.registerResolver(resolverOf(echo, continued));
      otherCore.receive(requestOf(1, { credential: JWT }), 'a');
      expect(resolvingSignals[0]?.aborted).toBe(false);
      otherCore.receive(cancelOf(1), 'a');
      expect(resolvingSignals[0]?.aborted).toBe(true);
      otherCore.receive(requestOf(1), 'a');
      waiting[0]?.resolve(SESSION);
      await sleep(0);
      expect(
        continued.map(({ header }) => {
          return header.callId;
        })
      ).toEqual([1]);
      otherCore.receive(requestOf(3, { credential: JWT }), 'b');
      otherCore.receive(requestOf(5, { credential: JWT }), 'a');
      otherCore.rejectPending('the connection closed', 'b');
      expect(resolvingSignals[2]?.aborted).toBe(true);
      expect(resolvingSignals[3]?.aborted).toBe(false);
      waiting[1]?.reject(new CancelError());
      await sleep(0);
      expect(other.sent).toEqual([]);
      expect(other.reported).toEqual([]);
      expect(continued).toHaveLength(1);
      waiting[2]?.resolve(SESSION);
      await sleep(0);
      expect(
        continued.map(({ header }) => {
          return header.callId;
        })
      ).toEqual([1, 5]);
    });

    test("resolving, a transfer's opening gets no credit until its resolution and its admission settle", async () => {
      for (const total of [100, 300]) {
        const opening = openingBytesOf({
          callId: 1,
          credential: JWT,
          kind: EnvelopeKind.REQUEST,
          procedureId: echo.procedureId,
          serviceId: echo.serviceId,
          total,
        });
        const resolution = Promise.withResolvers<ICallSession | undefined>();
        const clock = createTestClock();
        let admitted = 0;
        const { port, sent } = createPort({
          credentialSchemes: [CredentialScheme.JWT],
          sessionOf: () => {
            return resolution.promise;
          },
        });
        using core = createRouterCore(port, { clock, limits });

        core.registerResolver(
          Object.assign(resolverOf(echo), {
            admit: () => {
              admitted += 1;
              return undefined;
            },
          })
        );
        core.receive(requestOf(1, { credential: JWT, payload: patternOf(opening), total }), 'a');
        await sleep(0);

        clock.tick(1_000);
        expect(sent).toEqual([]);
        expect(admitted).toBe(0);

        resolution.resolve(SESSION);
        await sleep(0);

        expect(admitted).toBe(1);
        expect(answersOf(sent)).toEqual([['a', 'credit', 1, Math.min(total, opening + 128)]]);
      }
    });
  });

  // spec 9.2, step 5; 9.11
  test.describe('the procedures its transport takes', () => {
    test('a router asks its transport of each request that names no destination, and of none that names one', async () => {
      const asked: string[] = [];
      const relayed: IRequestResolverProps<Handle>[] = [];
      const other: IProcedure = { ...echo, procedureId: 2, procedureName: 'other' };
      // `a` takes echo alone; `b` none
      const { port, sent } = createPort({
        handlerOfDestination: () => {
          return (props) => {
            relayed.push(props);

            return Promise.resolve();
          };
        },
        takesProcedure: (connectionHandle, { procedureId, serviceId }) => {
          asked.push(`${connectionHandle} ${String(serviceId)}/${String(procedureId)}`);

          return connectionHandle === 'a' && procedureId === echo.procedureId;
        },
      });
      using core = createRouterCore(port);
      const seen: IRequestResolverProps<Handle>[] = [];

      core.registerResolver(resolverOf(echo, seen));
      core.registerResolver(resolverOf(other));
      core.receive(requestOf(1), 'a');
      core.receive(requestOf(3, { procedure: other }), 'a');
      core.receive(requestOf(5, { destinationId: 5 }), 'a');
      core.receive(requestOf(7), 'b');
      await sleep(0);

      expect(
        seen.map(({ header }) => {
          return header.callId;
        })
      ).toEqual([1]);
      expect(
        relayed.map(({ header }) => {
          return header.callId;
        })
      ).toEqual([5]);
      // * its address, then, refused, its service's procedures until one is taken; never one that
      // names a destination
      expect(asked).toEqual(['a 2/1', 'a 2/2', 'a 2/1', 'b 2/1', 'b 2/1', 'b 2/2']);
      expect(answersOf(sent)).toEqual([
        ['a', 'failure', 3, ProtocolCode.PROCEDURE_UNKNOWN],
        ['b', 'failure', 7, ProtocolCode.SERVICE_UNKNOWN],
      ]);
    });

    test('a router whose transport names no procedures never asks', async () => {
      const handle: TransportServerConnectionHandle = 'type=WS;ip=127.0.0.1;port=50001;ordinal=1';
      const emitter = createEmitter<{
        close: [wasClean: boolean, connectionHandle: TransportServerConnectionHandle];
        connection: [
          connection: { request: unknown; socket: unknown },
          connectionHandle: TransportServerConnectionHandle,
        ];
        message: [message: { data: Uint8Array }, connectionHandle: TransportServerConnectionHandle];
      }>();
      const sent: (Envelope | undefined)[] = [];
      const asked: IProcedureAddress[] = [];
      const transport: routerServer.IRouterServerTransportLike = {
        clock: routerServer.PLATFORM_CLOCK,
        // oxlint-disable-next-line typescript/unbound-method -- `createEmitter` returns arrow functions, which have no `this` to lose
        off: emitter.off,
        // oxlint-disable-next-line typescript/unbound-method -- as above
        on: emitter.on,
        pause: noop,
        resume: noop,
        send: ({ data }) => {
          sent.push(
            readEnvelope(bytesOf(data), {
              failures: CLIENT_FAILURES,
              maximumEnvelopeBytes: Number.MAX_SAFE_INTEGER,
            })
          );

          return Promise.resolve();
        },
      };
      using router = routerServer.createRouterServer(transport);
      const seen: IRequestResolverProps<TransportServerConnectionHandle>[] = [];

      router.registerResolver(
        Object.assign((props: IRequestResolverProps<TransportServerConnectionHandle>) => {
          seen.push(props);

          return Promise.resolve();
        }, echo)
      );
      // ! named once its router is built, which asked then: it is never asked since
      Object.assign(transport, {
        takesProcedure: (
          _connectionHandle: TransportServerConnectionHandle,
          address: IProcedureAddress
        ) => {
          asked.push(address);

          return false;
        },
      });
      emitter.emit('connection', { request: {}, socket: {} }, handle);
      emitter.emit('message', { data: requestOf(1) }, handle);
      emitter.emit(
        'message',
        { data: requestOf(3, { procedure: { ...echo, procedureId: 9 } }) },
        handle
      );
      await sleep(0);

      expect(asked).toEqual([]);
      expect(
        seen.map(({ header }) => {
          return header.callId;
        })
      ).toEqual([1]);
      expect(
        sent.map((envelope) => {
          return envelope?.kind === EnvelopeKind.FAILURE ? envelope.failure.code : envelope?.kind;
        })
      ).toEqual([ProtocolCode.PROCEDURE_UNKNOWN]);
    });
  });

  test.describe('its gauges', () => {
    test('count what its pieces hold, together, and nothing once its connections went', async () => {
      const { port } = createPort();
      using core = createRouterCore(port);
      const waiting = core.request(new Uint8Array(0), {
        connectionHandle: 'a',
        options,
        procedure: echo,
      });

      // a request the resolver has not answered yet
      core.registerResolver(resolverOf(echo));
      core.receive(requestOf(3), 'b');

      const { anomalies, ceilings, connectionHandles, counts } = core.gauges();

      expect({ anomalies, ceilings, connectionHandles, counts }).toEqual({
        anomalies: [],
        ceilings: {
          largestAnsweringCalls: 64,
          largestTrackedCalls: 128,
          reservedBytes: LIMIT_DEFAULTS.bufferedBytesBudget,
        },
        connectionHandles: new Set(['a', 'b']),
        counts: {
          abandonedCalls: 0,
          announced: 0,
          answeringCalls: 1,
          bufferedBytes: 0,
          largestAnsweringCalls: 1,
          largestTrackedCalls: 1,
          outlivingResolvers: 0,
          outlivingTransfers: 0,
          pendingCalls: 1,
          receivingTransfers: 0,
          reservedBytes: 0,
          reservedCallIds: 0,
          sendingTransfers: 0,
          waitingTransfers: 0,
        },
      });

      core.rejectPending('all gone');
      await expect(waiting).rejects.toBeInstanceOf(DisconnectError);

      expect(core.gauges().connectionHandles).toEqual(new Set());
    });
  });

  test.describe('its answers', () => {
    test('name their call alone: a result with its payload, a failure with its record', async () => {
      const handled: IRequestResolverProps<Handle>[] = [];
      const { port, sent } = createPort({
        handlerOfDestination: () => {
          return (props) => {
            handled.push(props);

            return Promise.resolve();
          };
        },
      });
      using core = createRouterCore(port);
      const open = openerOn(core);

      await core.respond({ payload: Uint8Array.of(4) }, await open(77, 'b'));
      core.receive(requestOf(77, { destinationId: 3 }), 'a');
      await sleep(0);
      await core.respond(
        { failure: { code: 12, detail: 'why', scope: FailureScope.APPLICATION } },
        handled[0] ?? { connectionHandle: 'a', header: headerOf(77) }
      );

      expect(sent).toEqual([
        {
          connectionHandle: 'b',
          envelope: {
            header: { callId: 77, kind: EnvelopeKind.RESULT },
            kind: EnvelopeKind.RESULT,
            payload: Uint8Array.of(4),
          },
        },
        {
          connectionHandle: 'a',
          envelope: {
            failure: { code: 12, detail: 'why', relays: 0, scope: FailureScope.APPLICATION },
            header: { callId: 77, kind: EnvelopeKind.FAILURE },
            kind: EnvelopeKind.FAILURE,
          },
        },
      ]);
    });

    test('refuse a failure whose code is not one, sending nothing and telling nothing', async () => {
      const answered: number[] = [];
      const { port, sent } = createPort({
        beforeAnswer: () => {
          answered.push(1);

          return undefined;
        },
      });
      using core = createRouterCore(port);

      for (const code of [0, 0x10000, 1.5, -1]) {
        await expect(
          core.respond(
            { failure: { code, scope: FailureScope.APPLICATION } },
            { connectionHandle: 'a', header: headerOf(1) }
          )
        ).rejects.toBeInstanceOf(ProgrammerError);
      }

      expect(sent).toEqual([]);
      expect(answered).toEqual([]);
    });

    test('tell the side of each answer before it goes out, and undo it when it does not go out', async () => {
      const told: string[] = [];
      const { control, port, sent } = createPort({
        beforeAnswer: ({ connectionHandle, isFailure, resolver }) => {
          told.push(
            `${isFailure ? 'failure' : 'result'} ${connectionHandle} ${resolver !== undefined && 'procedureName' in resolver ? String(resolver.procedureName) : 'undefined'} after ${String(sent.length)} sent`
          );

          return () => {
            told.push(`undo ${connectionHandle}`);
          };
        },
      });
      using core = createRouterCore(port);
      const open = openerOn(core);
      const [one, three, five, seven] = [
        await open(1),
        await open(3),
        await open(5, 'b'),
        await open(7),
      ];

      control.sendErrors.set('b', new Error('gone'));

      await core.respond({ payload: Uint8Array.of(1) }, one);
      await core.respond({ failure: SERVER_FAILURES.accessDenied }, three);
      await expect(core.respond({ payload: Uint8Array.of(1) }, five)).rejects.toThrow('gone');
      // past its limit, a result is refused before the side hears of it
      await expect(
        core.respond({ payload: new Uint8Array(0x1000001) }, seven)
      ).rejects.toMatchObject({ code: ProtocolCode.PAYLOAD_TOO_LARGE });

      expect(told).toEqual([
        'result a echo after 0 sent',
        'failure a echo after 1 sent',
        'result b echo after 2 sent',
        'undo b',
      ]);

      const boundedTold: string[] = [];
      const bounded = createPort({
        beforeAnswer: () => {
          boundedTold.push('before');
          return () => {
            boundedTold.push('undo');
          };
        },
      });
      using boundedCore = createRouterCore(bounded.port);
      const boundedSeen: IRequestResolverProps<Handle>[] = [];
      boundedCore.registerResolver(resolverOf({ ...echo, maximumPayloadBytes: 10 }, boundedSeen));
      bounded.control.sendErrors.set('a', new Error('the transport refused the result'));
      boundedCore.receive(requestOf(1, { payload: Uint8Array.of(1) }), 'a');
      await sleep(0);
      await expect(
        boundedCore.respond({ payload: Uint8Array.of(1) }, boundedSeen[0]!)
      ).rejects.toThrow('the transport refused the result');
      expect(boundedTold).toEqual(['before', 'undo']);
      boundedCore.receive(requestOf(3, { payload: Uint8Array.of(1) }), 'a');
      await sleep(0);
      await expect(
        boundedCore.respond({ payload: new Uint8Array(11) }, boundedSeen[1]!)
      ).rejects.toMatchObject({ code: ProtocolCode.PAYLOAD_TOO_LARGE });
      expect(boundedTold).toEqual(['before', 'undo']);
    });

    test('keep a call open when its answer cannot go out, so a fallback answers it', async () => {
      const { port, reported, sent } = createPort();
      using core = createRouterCore(port);
      let answering: Promise<void> | undefined;

      const retrying = Promise.withResolvers<void>();

      core.registerResolver(
        Object.assign(async (props: IRequestResolverProps<Handle>) => {
          await core.respond({ payload: new Uint8Array(0x1000001) }, props).catch(async () => {
            await retrying.promise;
            answering = core.respond({ failure: SERVER_FAILURES.procedureFailed }, props);
          });
        }, echo)
      );
      core.receive(requestOf(5), 'a');
      await sleep(0);
      // its answer did not go out: the call is open still, and the same call id is refused
      core.receive(requestOf(5), 'a');
      retrying.resolve();
      await sleep(0);
      await answering;
      // answered at last: a request on the same call id is dispatched
      core.receive(requestOf(5), 'a');
      await sleep(0);

      expect(answersOf(sent)).toEqual([
        ['a', 'failure', 5, ProtocolCode.PROCEDURE_FAILED],
        ['a', 'failure', 5, ProtocolCode.PROCEDURE_FAILED],
      ]);
      expect(codesOf(reported)).toEqual([[ProtocolCode.ENVELOPE_MALFORMED, 'a']]);
    });

    test('trace what goes out and what comes in without its credential, its scheme alone', async () => {
      const headers: unknown[] = [];
      const { control, port, sent } = createPort({
        trace: (direction, { header }) => {
          headers.push([direction, header]);
        },
      });
      using core = createRouterCore(port);
      const request = await openerOn(core)(1);

      control.sessionTokenOf = () => {
        return TOKEN;
      };
      await core.respond({ payload: new Uint8Array(0) }, request);
      core.receive(
        envelopeOf({
          header: { ...headerOf(3), credential: { scheme: CredentialScheme.JWT, token: 'a.b.c' } },
          kind: EnvelopeKind.REQUEST,
          payload: new Uint8Array(0),
        } satisfies OutgoingEnvelope),
        'a'
      );

      // the JWT is refused, a scheme this side takes none of
      expect(headers).toEqual([
        ['rx', headerOf(1)],
        ['tx', { callId: 1, credentialScheme: CredentialScheme.OPAQUE, kind: EnvelopeKind.RESULT }],
        ['rx', { ...headerOf(3), credentialScheme: CredentialScheme.JWT }],
        ['tx', { callId: 3, kind: EnvelopeKind.FAILURE }],
      ]);
      expect(JSON.stringify(headers)).not.toContain(TOKEN);
      expect(JSON.stringify(headers)).not.toContain('a.b.c');
      expect(sent[0]?.envelope?.header).toEqual({
        callId: 1,
        credential: OPAQUE,
        kind: EnvelopeKind.RESULT,
      });

      const firstHeaders: unknown[] = [];
      const first = createPort({
        trace: (direction, { header }) => {
          firstHeaders.push([direction, header]);
        },
      });
      using firstCore = createRouterCore(first.port);
      first.control.sessionTokenOf = () => {
        return TOKEN;
      };
      firstCore.registerResolver(resolverOf(echo));
      firstCore.receive(
        requestOf(1, {
          credential: { scheme: CredentialScheme.JWT, token: 'a.b.c' },
          payload: Uint8Array.of(1),
        }),
        'a'
      );
      expect(firstHeaders).toEqual([
        ['rx', { ...headerOf(1), credentialScheme: CredentialScheme.JWT }],
        [
          'tx',
          { callId: 1, kind: EnvelopeKind.FAILURE, credentialScheme: CredentialScheme.OPAQUE },
        ],
      ]);
      expect(first.sent[0]?.envelope?.header).toEqual({
        callId: 1,
        kind: EnvelopeKind.FAILURE,
        credential: OPAQUE,
      });
      expect(JSON.stringify(firstHeaders)).not.toContain(TOKEN);
      expect(JSON.stringify(firstHeaders)).not.toContain('a.b.c');
    });

    // debugging 4.2, spec 9.5 and 11.10: the record a resolver reads once its answer settled
    test("holds for its manager the failure it answered in a resolver's place, and none its resolver answered", async () => {
      const { control, port, reported, sent } = createPort();
      using core = createRouterCore(port);
      const open = openerOn(core);
      const failing = { ...echo, procedureId: 9, procedureName: 'failing' };
      const failed: IRequestResolverProps<Handle>[] = [];
      const exceeded = { ...SERVER_FAILURES.capacityExceeded, detail: 'past its bounds' };
      const [own, inPlace, unsent, answered] = [
        await open(1),
        await open(3),
        await open(5, 'b'),
        await open(7),
      ];

      core.registerResolver(
        Object.assign((props: IRequestResolverProps<Handle>) => {
          failed.push(props);

          return Promise.reject(new Error('the resolver failed'));
        }, failing)
      );
      control.sendErrors.set('b', new Error('gone'));

      // its resolver's own failure; one answered in its place; one in its place that could not go
      await core.respond({ failure: SERVER_FAILURES.accessDenied }, own);
      await core.answerInPlace(exceeded, inPlace);
      await expect(core.answerInPlace(exceeded, unsent)).rejects.toThrow('gone');
      // a call its resolver answered takes no answer in its place, nor a record of one
      await core.respond({ payload: Uint8Array.of(1) }, answered);
      await core.answerInPlace(exceeded, answered);
      // a resolver that fails before it answers is answered PROCEDURE_FAILED in its place
      core.receive(requestOf(9, { procedure: failing }), 'a');
      await sleep(0);

      expect(
        [own, inPlace, unsent, answered, ...failed].map((request) => {
          return core.answeredOf(request);
        })
      ).toEqual([undefined, exceeded, exceeded, undefined, SERVER_FAILURES.procedureFailed]);
      expect(answersOf(sent)).toEqual([
        ['a', 'failure', 1, ProtocolCode.ACCESS_DENIED],
        ['a', 'failure', 3, ProtocolCode.CAPACITY_EXCEEDED],
        // handed to its transport, which refused it
        ['b', 'failure', 5, ProtocolCode.CAPACITY_EXCEEDED],
        ['a', 'result', 7, [1]],
        ['a', 'failure', 9, ProtocolCode.PROCEDURE_FAILED],
      ]);
      expect(codesOf(reported)).toEqual([['the resolver failed', 'a']]);
    });
  });

  test.describe('cancels', () => {
    test('forgets a call its requester cancels, then cancels its signal: nothing answers it, and its call id is free', async () => {
      const offered: string[] = [];
      const { port, reported, sent } = createPort({
        onCancel: (callId, connectionHandle) => {
          offered.push(`${String(callId)} ${connectionHandle}`);
        },
      });
      using core = createRouterCore(port);
      const seen: number[] = [];
      const reasons: unknown[] = [];

      core.registerResolver(
        Object.assign((props: IRequestResolverProps<Handle>) => {
          seen.push(props.header.callId);

          return new Promise<void>((_resolve, reject) => {
            props.signal.addEventListener('abort', () => {
              reasons.push(props.signal.reason);

              // an answer from what hears the signal finds no call to answer
              if (props.signal.reason instanceof CancelError) {
                void core.respond({ payload: Uint8Array.of(1) }, props);
              }

              reject(new Error('stopped'));
            });
          });
        }, echo)
      );
      core.receive(requestOf(5), 'a');
      await sleep(0);
      core.receive(cancelOf(5), 'a');
      await sleep(0);
      // free again: a request on it is dispatched
      core.receive(requestOf(5), 'a');
      await sleep(0);

      expect(seen).toEqual([5, 5]);
      expect(reasons).toEqual([expect.any(CancelError)]);
      expect(offered).toEqual(['5 a']);
      // nor is the resolver that stopped reported: its call is no one's to hear of
      expect(sent).toEqual([]);
      expect(reported).toEqual([]);
    });

    test('take a cancel of no call in silence, offered to the side, and report one of its own parity', () => {
      const offered: string[] = [];
      const { port, reported, sent } = createPort({
        onCancel: (callId, connectionHandle) => {
          offered.push(`${String(callId)} ${connectionHandle}`);
        },
      });
      using core = createRouterCore(port);

      // crossed its answer, say
      core.receive(cancelOf(7), 'a');
      // a call this side opened is not the peer's to cancel
      core.receive(cancelOf(2), 'a');

      expect(offered).toEqual(['7 a']);
      expect(codesOf(reported)).toEqual([[ProtocolCode.ENVELOPE_MALFORMED, 'a']]);
      expect(sent).toEqual([]);
    });

    test('abort the signal of each call a closing connection opened, and of no other, once nothing can answer it', async () => {
      const { port, reported, sent } = createPort();
      using core = createRouterCore(port);
      const reasons: unknown[] = [];

      core.registerResolver(
        Object.assign((props: IRequestResolverProps<Handle>) => {
          return new Promise<void>((_resolve, reject) => {
            props.signal.addEventListener('abort', () => {
              reasons.push(props.signal.reason);

              // what closed may answer nothing, and a disposed router refuses to
              if (!core.isDisposed) {
                void core.respond({ payload: Uint8Array.of(1) }, props);
              }

              reject(new Error('stopped'));
            });
          });
        }, echo)
      );
      core.receive(requestOf(5), 'a');
      core.receive(requestOf(5), 'b');
      await sleep(0);
      core.rejectPending('a closed', 'a');
      await sleep(0);

      expect(reasons).toEqual([expect.any(DisconnectError)]);
      expect((reasons[0] as Error).message).toBe('a closed');
      expect(sent).toEqual([]);
      expect(reported).toEqual([]);
    });

    // a connection that closes as each of its resolvers awaits an outgoing call, an answer of its
    // own held for credit: the gauges at each counted end, as the core reads its clock, and what
    // each resolver hears
    const closeAwaiting = async ({ forward, incoming }: { forward: boolean; incoming: number }) => {
      const registry = createMetricsRegistry() as IMetricsRegistryInternal;
      const metrics = registry.attach();
      const clock = createTestClock();
      const { port, reported, sent } = createPort();
      using core = createRouterCore(port, { clock, limits, metrics });
      const entered = Promise.withResolvers<void>();
      const steps: string[] = [];
      const snapshots: ReturnType<typeof core.gauges>[] = [];
      const answers: Promise<void>[] = [];
      const finished: Promise<void>[] = [];
      // what each resolver's outgoing call rejected with, and whether its signal was aborted then
      const caught: { aborted: boolean; reason: unknown }[] = [];
      // the clock as the core reads it
      const read: Pick<IClock, 'performance'> = clock;
      const monotonicNow = read.performance.now.bind(read.performance);
      // records the state at a counted call's end, as the core reads its clock
      let reading: (() => void) | undefined;

      read.performance.now = () => {
        reading?.();

        return monotonicNow();
      };
      core.registerResolver(
        Object.assign((props: IRequestResolverProps<Handle>) => {
          const resolved = (async () => {
            props.signal.addEventListener('abort', () => {
              steps.push('incoming-aborted');
            });

            const made = core.request(new Uint8Array(0), {
              connectionHandle: props.connectionHandle,
              options: forward
                ? { signal: props.signal, timeout: Infinity }
                : { timeout: Infinity },
              procedure: echo,
              series: metrics.declareRequester(echo),
            });

            // an incoming result held for credit, while the resolver still awaits its outgoing call
            answers.push(core.respond({ payload: patternOf(200) }, props));

            if (answers.length === incoming) {
              entered.resolve();
            }

            try {
              await made;
            } catch (reason) {
              caught.push({ aborted: props.signal.aborted, reason });
              steps.push('incoming-await-rejected');
            }
          })();

          finished.push(resolved);

          return resolved;
        }, echo)
      );

      // the peer's call ids, odd
      for (let index = 0; index < incoming; index += 1) {
        core.receive(requestOf(2 * index + 1), 'a');
      }

      await entered.promise;

      const before = core.gauges();
      const sentBefore = sent.length;

      reading = () => {
        snapshots.push(core.gauges());
        steps.push(snapshots.length <= incoming ? 'incoming-ended' : 'outgoing-ended');
      };
      core.rejectPending('the connection closed', 'a');
      reading = undefined;

      const atReturn = [...steps];

      await Promise.all(finished);

      const settled = await Promise.allSettled(answers);

      // neither the resolver unwinding nor another close ends its incoming metrics again
      core.rejectPending('closed again', 'a');
      await sleep(0);

      return {
        atReturn,
        before,
        caught,
        reported,
        sentAfter: sent.slice(sentBefore),
        settled,
        snapshots,
        steps,
        text: registry.exposition().text,
      };
    };

    // what a connection's close leaves of one call it answered and the call its resolver made
    const expectClosedOnce = (text: string) => {
      expect(text).toContain(
        'bead_server_call_handled_total{rpc_method="2/echo",rpc_status_code="closed"} 1\n'
      );
      expect(text).toContain(
        'rpc_server_call_duration_seconds_count{rpc_system_name="bead",rpc_method="2/echo",rpc_status_code="closed"} 1\n'
      );
      expect(text).toContain(
        'bead_client_call_handled_total{rpc_method="2/echo",error_type="closed",rpc_status_code="closed"} 1\n'
      );
      expect(text).not.toMatch(/outcome="cancelled"\} [1-9]/);
    };

    // every transfer went with the calls, before any end was counted
    const expectDetached = (snapshots: { counts: Record<string, number> }[]) => {
      for (const { counts } of snapshots) {
        expect(counts).toMatchObject({
          answeringCalls: 0,
          pendingCalls: 0,
          receivingTransfers: 0,
          sendingTransfers: 0,
        });
      }
    };

    test('detaches calls before settling an incoming resolver awaiting an outgoing call, and counts its incoming close once', async () => {
      const { atReturn, before, caught, reported, sentAfter, settled, snapshots, steps, text } =
        await closeAwaiting({ forward: false, incoming: 1 });

      expect(before.counts).toMatchObject({
        answeringCalls: 1,
        pendingCalls: 1,
        sendingTransfers: 1,
      });
      expect(snapshots).toHaveLength(2);
      expectDetached(snapshots);
      expect(atReturn).toEqual(['incoming-ended', 'outgoing-ended', 'incoming-aborted']);
      expect(steps).toEqual([
        'incoming-ended',
        'outgoing-ended',
        'incoming-aborted',
        'incoming-await-rejected',
      ]);
      // the resolver hears its signal before its call's rejection
      expect(caught).toEqual([{ aborted: true, reason: expect.any(DisconnectError) }]);
      expect(settled).toEqual([{ reason: expect.any(DisconnectError), status: 'rejected' }]);
      expectClosedOnce(text);
      expect(sentAfter).toEqual([]);
      expect(reported).toEqual([]);
    });

    // debugging 9.7
    test('detach calls before settling an incoming resolver awaiting an outgoing call given its signal, and fail that call as closed, never as a cancel', async () => {
      const { atReturn, before, caught, reported, sentAfter, settled, snapshots, steps, text } =
        await closeAwaiting({ forward: true, incoming: 1 });

      expect(before.counts).toMatchObject({
        answeringCalls: 1,
        pendingCalls: 1,
        sendingTransfers: 1,
      });
      expect(snapshots).toHaveLength(2);
      expectDetached(snapshots);
      expect(atReturn).toEqual(['incoming-ended', 'outgoing-ended', 'incoming-aborted']);
      expect(steps).toEqual([
        'incoming-ended',
        'outgoing-ended',
        'incoming-aborted',
        'incoming-await-rejected',
      ]);
      // ! the signal is aborted once the call it was given is rejected: aborted first, it would
      // fail that call as a cancel
      expect(caught).toEqual([{ aborted: true, reason: expect.any(DisconnectError) }]);
      expect(caught[0]?.reason).not.toBeInstanceOf(CancelError);
      expect(settled).toEqual([{ reason: expect.any(DisconnectError), status: 'rejected' }]);
      expectClosedOnce(text);
      expect(sentAfter).toEqual([]);
      expect(reported).toEqual([]);
    });

    test('detach every transfer of a closing connection before counting any of its calls, two incoming calls each answering as a transfer', async () => {
      const { before, reported, sentAfter, snapshots } = await closeAwaiting({
        forward: false,
        incoming: 2,
      });

      expect(before.counts).toMatchObject({
        answeringCalls: 2,
        pendingCalls: 2,
        sendingTransfers: 2,
      });
      // each call answered and each call made
      expect(snapshots).toHaveLength(4);
      expectDetached(snapshots);
      expect(sentAfter).toEqual([]);
      expect(reported).toEqual([]);
    });

    test('say whether the call of a request is open still', async () => {
      const { port } = createPort();
      using core = createRouterCore(port);
      const seen: IRequestResolverProps<Handle>[] = [];

      core.registerResolver(
        Object.assign((props: IRequestResolverProps<Handle>) => {
          seen.push(props);

          return new Promise<void>(() => {
            // answers nothing
          });
        }, echo)
      );
      core.receive(requestOf(5), 'a');
      core.receive(requestOf(7), 'a');
      await sleep(0);

      const [cancelled, answered] = seen;

      if (cancelled === undefined || answered === undefined) {
        throw new Error('both requests reach the resolver');
      }

      expect([core.isAnswering(cancelled), core.isAnswering(answered)]).toEqual([true, true]);

      core.receive(cancelOf(5), 'a');
      await core.respond({ payload: new Uint8Array(0) }, answered);

      expect([core.isAnswering(cancelled), core.isAnswering(answered)]).toEqual([false, false]);
      // a request never dispatched is open to none
      expect(core.isAnswering({ connectionHandle: 'a', header: headerOf(9) })).toBe(false);
    });
  });

  test('once disposed, rejects what waits, and sends nothing more', async () => {
    const { port, reported, sent } = createPort();
    const core = createRouterCore(port);
    const waiting = core.request(new Uint8Array(0), {
      connectionHandle: 'a',
      options,
      procedure: echo,
    });
    const answering = Promise.withResolvers<void>();
    let answered: Promise<unknown> | undefined;
    let handed: IRequestResolverProps<Handle> | undefined;

    core.registerResolver(
      Object.assign(async (props: IRequestResolverProps<Handle>) => {
        handed = props;
        await answering.promise;
        answered = core.respond({ payload: new Uint8Array(0) }, props).catch((reason: unknown) => {
          return reason;
        });
      }, echo)
    );
    core.receive(requestOf(5), 'a');
    await sleep(0);
    expect(core.isDisposed).toBe(false);

    core[Symbol.dispose]();
    expect(piecesOf(sent)).toEqual([[EnvelopeKind.REQUEST, 2, undefined, 0]]);
    sent.length = 0;

    expect(core.isDisposed).toBe(true);
    await expect(waiting).rejects.toThrow(
      new DisconnectError('the router was disposed before the answer')
    );

    // a call dispatched before, answered after
    answering.resolve();
    await sleep(0);

    expect(await answered).toBeInstanceOf(DisconnectError);

    // nor a cancel, which fails nowhere
    core.cancel({ callId: 2, connectionHandle: 'a' });
    await sleep(0);

    expect(reported).toEqual([]);
    expect(core.isReserved(2, 'a')).toBe(false);
    await expect(
      core.request(new Uint8Array(0), { connectionHandle: 'a', options, procedure: echo })
    ).rejects.toBeInstanceOf(DisconnectError);
    await expect(
      core.respond(
        { payload: new Uint8Array(0) },
        handed ?? { connectionHandle: 'a', header: headerOf(5) }
      )
    ).rejects.toBeInstanceOf(DisconnectError);
    await expect(
      core.send(
        {
          header: { callId: 1, kind: EnvelopeKind.NOTIFICATION },
          kind: EnvelopeKind.NOTIFICATION,
          payload: new Uint8Array(0),
        },
        'a'
      )
    ).rejects.toBeInstanceOf(DisconnectError);
    expect(sent).toEqual([]);

    const client = createPort({ failures: CLIENT_FAILURES });
    const clientCore = createRouterCore(client.port);
    const asked = clientCore.request(Uint8Array.of(1), {
      connectionHandle: 'a',
      options: { timeout: 5_000 },
      procedure: echo,
    });
    const handedClient = await openerOn(clientCore)(2);

    expect(clientCore.isDisposed).toBe(false);
    clientCore[Symbol.dispose]();
    expect(clientCore.isDisposed).toBe(true);
    await expect(asked).rejects.toThrow(
      new DisconnectError('the router was disposed before the answer')
    );
    await expect(
      clientCore.respond({ payload: Uint8Array.of(1) }, handedClient)
    ).rejects.toBeInstanceOf(DisconnectError);
    await expect(
      clientCore.send(
        {
          header: { callId: 2, kind: EnvelopeKind.RESULT },
          kind: EnvelopeKind.RESULT,
          payload: Uint8Array.of(1),
        },
        'a'
      )
    ).rejects.toBeInstanceOf(DisconnectError);
    clientCore.cancel({ callId: 3, connectionHandle: 'a' });
    await sleep(0);
    expect(answersOf(client.sent)).toEqual([['a', EnvelopeKind.REQUEST, 1]]);
    expect(client.reported).toEqual([]);
    expect(clientCore.gauges().counts['reservedCallIds']).toBe(0);
  });

  test.describe('the resolvers that outlive their call', () => {
    const JWT = Object.freeze({ scheme: CredentialScheme.JWT, token: 'a.b.c' });
    const SESSION: ICallSession = Object.freeze({ data: 'ada' });
    const ANSWER = new TextEncoder().encode('answer');
    // the payload of a request whose resolver is answered PROCEDURE_FAILED first, as a service's
    // callback that fails is, then runs on
    const FAILED = new TextEncoder().encode('failed');

    /** What sent says of each failure: its call id, its code and its detail. */
    const failuresOf = (sent: { envelope: Envelope | undefined }[]) => {
      return sent.flatMap(({ envelope }) => {
        return envelope?.kind === EnvelopeKind.FAILURE
          ? [[envelope.header.callId, envelope.failure.code, envelope.failure.detail]]
          : [];
      });
    };

    /** The counts of the calls a connection has it answer and of the resolvers that outlive them. */
    const trackedOf = (core: IRouterCore<Handle>) => {
      const { answeringCalls, largestTrackedCalls, outlivingResolvers } = core.gauges().counts;

      return { answeringCalls, largestTrackedCalls, outlivingResolvers };
    };

    /**
     * A core whose resolver of echo holds each call it is handed until the test settles it, deaf to
     * its signal; one whose payload says `answer` answers first, one whose payload says `failed` is
     * answered PROCEDURE_FAILED first.
     */
    const createHolding = (
      maximumAnsweringCalls: number,
      hooks: Partial<IRouterCorePort<Handle>> = {}
    ) => {
      const recorded = createPort(hooks);
      const core = createRouterCore(recorded.port, {
        limits: { ...limits, maximumAnsweringCalls, maximumEnvelopeBytes: 1_024 },
      });
      const handed: IRequestResolverProps<Handle>[] = [];
      const held: PromiseWithResolvers<void>[] = [];

      core.registerResolver(
        Object.assign(async (props: IRequestResolverProps<Handle>) => {
          const holding = Promise.withResolvers<void>();

          handed.push(props);
          held.push(holding);

          const said = new TextDecoder().decode(props.payload);

          if (said === 'answer') {
            await core.respond({ payload: new Uint8Array(0) }, props);
          } else if (said === 'failed') {
            await core.respond({ failure: recorded.port.failures.procedureFailed }, props);
          }

          await holding.promise;
        }, echo)
      );

      return { ...recorded, core, handed, held };
    };

    const callIdsOfHanded = (handed: IRequestResolverProps<Handle>[]) => {
      return handed.map(({ header }) => {
        return header.callId;
      });
    };

    test('holds a call whose resolver outlives its cancel among the calls it counts until that resolver settles, and answers CAPACITY_EXCEEDED a request that comes while they and the calls it answers number twice maximumAnsweringCalls', async () => {
      const { core, handed, held, reported, sent } = createHolding(2);

      core.receive(requestOf(1), 'a');
      core.receive(requestOf(3), 'a');
      await sleep(0);
      // * both resolvers run on past their cancel: the calls leave, their places stay
      core.receive(cancelOf(1), 'a');
      core.receive(cancelOf(3), 'a');

      expect(trackedOf(core)).toEqual({
        answeringCalls: 0,
        largestTrackedCalls: 2,
        outlivingResolvers: 2,
      });

      core.receive(requestOf(5), 'a');
      core.receive(requestOf(7), 'a');
      core.receive(requestOf(9), 'a');
      await sleep(0);

      expect(callIdsOfHanded(handed)).toEqual([1, 3, 5, 7]);
      expect(failuresOf(sent)).toEqual([
        [
          9,
          ProtocolCode.CAPACITY_EXCEEDED,
          'the calls a connection answers and those its resolvers outlive are 4 at most',
        ],
      ]);

      // one settles: its place goes back among both counts, while the calls answered stay at
      // their own bound
      held[0]?.resolve();
      await sleep(0);
      core.receive(requestOf(11), 'a');
      await sleep(0);

      expect(failuresOf(sent).at(-1)).toEqual([
        11,
        ProtocolCode.CAPACITY_EXCEEDED,
        'the calls a connection has answered at once are 2 at most',
      ]);

      // a call cancelled leaves room among the calls answered, and the next is taken
      core.receive(cancelOf(5), 'a');
      core.receive(requestOf(13), 'a');
      // another connection's counts are its own
      core.receive(requestOf(1), 'b');
      await sleep(0);

      expect(callIdsOfHanded(handed)).toEqual([1, 3, 5, 7, 13, 1]);
      expect(trackedOf(core)).toEqual({
        answeringCalls: 3,
        largestTrackedCalls: 4,
        outlivingResolvers: 2,
      });
      expect(reported).toEqual([]);
      core[Symbol.dispose]();
    });

    test('holds a call whose resolver outlives its answer among the calls it counts until that resolver settles', async () => {
      const { core, handed, held, reported, sent } = createHolding(1);

      core.receive(requestOf(1, { payload: ANSWER }), 'a');
      await sleep(0);

      // answered, its resolver runs on: the call left, its place stays
      expect(answersOf(sent)).toEqual([['a', 'result', 1, []]]);
      expect(trackedOf(core)).toEqual({
        answeringCalls: 0,
        largestTrackedCalls: 1,
        outlivingResolvers: 1,
      });

      core.receive(requestOf(3), 'a');
      core.receive(requestOf(5), 'a');
      await sleep(0);

      expect(callIdsOfHanded(handed)).toEqual([1, 3]);
      expect(failuresOf(sent)).toEqual([
        [
          5,
          ProtocolCode.CAPACITY_EXCEEDED,
          'the calls a connection answers and those its resolvers outlive are 2 at most',
        ],
      ]);

      held[0]?.resolve();
      await sleep(0);

      expect(trackedOf(core)).toEqual({
        answeringCalls: 1,
        largestTrackedCalls: 1,
        outlivingResolvers: 0,
      });

      // the calls answered at their own bound still refuse the next, by their own detail
      core.receive(requestOf(7), 'a');
      await sleep(0);

      expect(failuresOf(sent).at(-1)).toEqual([
        7,
        ProtocolCode.CAPACITY_EXCEEDED,
        'the calls a connection has answered at once are 1 at most',
      ]);
      expect(reported).toEqual([]);
      core[Symbol.dispose]();
    });

    test('gives a place back as the resolver that outlives its call settles, whether it resolves, rejects or throws', async () => {
      const { port, reported, sent } = createPort();
      using core = createRouterCore(port, {
        limits: { ...limits, maximumAnsweringCalls: 1, maximumEnvelopeBytes: 1_024 },
      });
      const settling = new Map<number, PromiseWithResolvers<void>>();

      core.registerResolver(
        Object.assign((props: IRequestResolverProps<Handle>) => {
          // its answer gone, it throws before it returns
          if (new TextDecoder().decode(props.payload) === 'throws') {
            void core.respond({ payload: new Uint8Array(0) }, props);

            throw new Error('thrown');
          }

          const holding = Promise.withResolvers<void>();

          settling.set(props.header.callId, holding);

          return holding.promise;
        }, echo)
      );

      const outliving = () => {
        return core.gauges().counts['outlivingResolvers'];
      };

      // it resolves, past its cancel
      core.receive(requestOf(1), 'a');
      await sleep(0);
      core.receive(cancelOf(1), 'a');

      expect(outliving()).toBe(1);

      settling.get(1)?.resolve();
      await sleep(0);

      expect(outliving()).toBe(0);

      // it rejects, past its cancel: reported by none, its call no one's to hear of
      core.receive(requestOf(3), 'a');
      await sleep(0);
      core.receive(cancelOf(3), 'a');

      expect(outliving()).toBe(1);

      settling.get(3)?.reject(new Error('rejected'));
      await sleep(0);

      expect(outliving()).toBe(0);

      // it throws past its answer, in the turn it was handed: reported, its place back in that turn
      core.receive(requestOf(5, { payload: new TextEncoder().encode('throws') }), 'a');
      await sleep(0);

      expect(outliving()).toBe(0);

      // no place held: the next is taken, and the one after refused at the calls answered alone
      core.receive(requestOf(7), 'a');
      core.receive(requestOf(9), 'a');
      await sleep(0);

      expect([...settling.keys()]).toEqual([1, 3, 7]);
      expect(answersOf(sent)).toEqual([
        ['a', 'result', 5, []],
        ['a', 'failure', 9, ProtocolCode.CAPACITY_EXCEEDED],
      ]);
      expect(sent.at(-1)?.envelope).toMatchObject({
        failure: { detail: 'the calls a connection has answered at once are 1 at most' },
      });
      expect(codesOf(reported)).toEqual([['thrown', 'a']]);
    });

    test('holds a peer that cancels each request it sends to twice maximumAnsweringCalls resolvers at once, however many it sends', async () => {
      const { port, sent } = createPort();
      using core = createRouterCore(port, { limits: { ...limits, maximumAnsweringCalls: 2 } });
      let live = 0;
      let largest = 0;

      core.registerResolver(
        Object.assign(() => {
          live += 1;
          largest = Math.max(largest, live);

          // deaf to its signal, it never settles
          return new Promise<void>(noop);
        }, echo)
      );

      // * the review's probe: a request, its resolver handed it, then its cancel, 200 times
      for (let round = 0; round < 200; round += 1) {
        const callId = 2 * round + 1;

        core.receive(requestOf(callId), 'a');
        await sleep(0);
        core.receive(cancelOf(callId), 'a');
      }

      await sleep(0);

      expect([live, largest]).toEqual([4, 4]);
      expect(
        answersOf(sent).filter(([, kind, , code]) => {
          return kind === 'failure' && code === ProtocolCode.CAPACITY_EXCEEDED;
        })
      ).toHaveLength(196);
      expect(sent).toHaveLength(196);
      expect(trackedOf(core)).toEqual({
        answeringCalls: 0,
        largestTrackedCalls: 4,
        outlivingResolvers: 4,
      });
    });

    test('holds a call cancelled while its credential resolves among the calls it counts until its verifier settles', async () => {
      const verifying: PromiseWithResolvers<ICallSession | undefined>[] = [];
      const signals: AbortSignal[] = [];
      const { port, reported, sent } = createPort({
        credentialSchemes: [CredentialScheme.JWT],
        sessionOf: ({ header }, signal) => {
          if (header.credential === undefined) {
            return undefined;
          }

          const resolution = Promise.withResolvers<ICallSession | undefined>();

          verifying.push(resolution);
          signals.push(signal);

          return resolution.promise;
        },
      });
      const seen: IRequestResolverProps<Handle>[] = [];
      using core = createRouterCore(port, {
        limits: { ...limits, maximumAnsweringCalls: 1, maximumEnvelopeBytes: 1_024 },
      });

      core.registerResolver(resolverOf(echo, seen));
      core.receive(requestOf(1, { credential: JWT }), 'a');
      core.receive(cancelOf(1), 'a');

      // * its verifier told, it runs on: the call left, its place stays
      expect(signals[0]?.aborted).toBe(true);
      expect(trackedOf(core)).toEqual({
        answeringCalls: 0,
        largestTrackedCalls: 1,
        outlivingResolvers: 1,
      });

      // a call beside it, which its resolver leaves open, then one past both refused
      core.receive(requestOf(3), 'a');
      await sleep(0);
      core.receive(requestOf(5), 'a');
      await sleep(0);

      expect(failuresOf(sent)).toEqual([
        [
          5,
          ProtocolCode.CAPACITY_EXCEEDED,
          'the calls a connection answers and those its resolvers outlive are 2 at most',
        ],
      ]);

      // its verifier settles, to a session dropped in silence: its place goes back
      verifying[0]?.resolve(SESSION);
      await sleep(0);

      expect(trackedOf(core)).toEqual({
        answeringCalls: 1,
        largestTrackedCalls: 1,
        outlivingResolvers: 0,
      });

      core.receive(requestOf(7), 'a');
      await sleep(0);

      expect(failuresOf(sent).at(-1)).toEqual([
        7,
        ProtocolCode.CAPACITY_EXCEEDED,
        'the calls a connection has answered at once are 1 at most',
      ]);
      expect(callIdsOfHanded(seen)).toEqual([3]);
      expect(reported).toEqual([]);
    });

    test('hands nothing to the resolver of a request whose cancel came in the same read', async () => {
      const { port, reported, sent } = createPort();
      const seen: IRequestResolverProps<Handle>[] = [];
      using core = createRouterCore(port);

      core.registerResolver(resolverOf(echo, seen));

      // ! each request and its cancel received in one turn of the router, before its resolver's
      // own: its call ended before that turn came
      for (let callId = 1; callId < 200; callId += 2) {
        core.receive(requestOf(callId), 'a');
        core.receive(cancelOf(callId), 'a');
      }

      await sleep(0);

      expect(seen).toEqual([]);
      expect(sent).toEqual([]);
      expect(reported).toEqual([]);
      expect(trackedOf(core)).toEqual({
        answeringCalls: 0,
        largestTrackedCalls: 0,
        outlivingResolvers: 0,
      });
    });

    test('closes a connection that it refused twice maximumAnsweringCalls requests in a row past the resolvers that outlive its calls, nothing settling between, and reports it', async () => {
      for (const isAtCall of [false, true]) {
        const closed: Handle[] = [];
        const { control, core, held, reported, sent } = createHolding(1, {
          // what its close throws as it is called, or rejects with as it settles, is reported
          close: (connectionHandle) => {
            closed.push(connectionHandle);

            const failure = new Error('the transport would not close');

            if (isAtCall) {
              throw failure;
            }

            return Promise.reject(failure);
          },
        });
        const closeDetail =
          'the calls a connection answers and those its resolvers outlive stayed at 2 for 2 requests: the connection is closed';

        core.receive(requestOf(1), 'a');
        await sleep(0);
        core.receive(cancelOf(1), 'a');
        core.receive(requestOf(3), 'a');
        await sleep(0);
        // the first of a run past both counts
        core.receive(requestOf(5), 'a');
        await sleep(0);
        // a settle, then a request refused at the calls answered alone: the run starts over
        held[0]?.resolve();
        await sleep(0);
        core.receive(requestOf(7), 'a');
        core.receive(cancelOf(3), 'a');
        core.receive(requestOf(9), 'a');
        await sleep(0);
        // past both again: once
        core.receive(requestOf(11), 'a');
        await sleep(0);

        expect(
          failuresOf(sent).map(([callId]) => {
            return callId;
          })
        ).toEqual([5, 7, 11]);
        expect(closed).toEqual([]);
        expect(reported).toEqual([]);

        // twice, in a row: reported at once, and closed once its transport settled that refusal
        control.held = [];
        core.receive(requestOf(13), 'a');

        expect(codesOf(reported)).toEqual([[ProtocolCode.CAPACITY_EXCEEDED, 'a']]);
        expect(reported[0]?.[0]).toMatchObject({ detail: closeDetail });

        // one more refused before the close lands closes nothing more
        core.receive(requestOf(15), 'a');
        await sleep(0);

        expect(closed).toEqual([]);

        for (const { resolve } of control.held) {
          resolve();
        }

        await sleep(0);

        expect(
          failuresOf(sent).map(([callId]) => {
            return callId;
          })
        ).toEqual([5, 7, 11, 13, 15]);
        expect(failuresOf(sent).at(-2)).toEqual([
          13,
          ProtocolCode.CAPACITY_EXCEEDED,
          'the calls a connection answers and those its resolvers outlive are 2 at most',
        ]);
        expect(closed).toEqual(['a']);
        expect(codesOf(reported)).toEqual([
          [ProtocolCode.CAPACITY_EXCEEDED, 'a'],
          ['the transport would not close', 'a'],
        ]);
        core[Symbol.dispose]();
      }
    });

    test('closes nothing and reports nothing more of a connection it refused twice maximumAnsweringCalls requests in a row once its router was disposed before that close came due', async () => {
      const closed: Handle[] = [];
      const { control, core, reported } = createHolding(1, {
        // a close made would be reported, as it rejects
        close: (connectionHandle) => {
          closed.push(connectionHandle);

          return Promise.reject(new Error('the transport would not close'));
        },
      });

      core.receive(requestOf(1), 'a');
      await sleep(0);
      core.receive(cancelOf(1), 'a');
      core.receive(requestOf(3), 'a');
      await sleep(0);
      core.receive(requestOf(5), 'a');
      await sleep(0);

      // twice, in a row: reported at once, its close waiting on its transport
      control.held = [];
      core.receive(requestOf(7), 'a');

      expect(codesOf(reported)).toEqual([[ProtocolCode.CAPACITY_EXCEEDED, 'a']]);

      // * disposed before the refusal settles: the close it comes to is none
      core[Symbol.dispose]();
      await sleep(0);

      expect(closed).toEqual([]);

      for (const { resolve } of control.held) {
        resolve();
      }

      await sleep(0);

      expect(closed).toEqual([]);
      expect(codesOf(reported)).toEqual([[ProtocolCode.CAPACITY_EXCEEDED, 'a']]);
    });

    test('tells every resolver still running on a connection as it closes, its call answered or not, and counts those that outlive it side-wide until they settle', async () => {
      const { core, handed, held, reported, sent } = createHolding(2);

      core.receive(requestOf(1, { payload: ANSWER }), 'a');
      await sleep(0);
      core.receive(requestOf(3), 'a');
      core.receive(requestOf(5), 'a');
      await sleep(0);
      core.receive(cancelOf(5), 'a');

      expect(
        handed.map(({ signal }) => {
          return signal.aborted;
        })
      ).toEqual([false, false, true]);

      core.rejectPending('a closed', 'a');

      // * each told: one answered and one open by the close, one cancelled by its cancel already
      expect(
        handed.map(({ signal }): unknown => {
          return signal.reason;
        })
      ).toEqual([
        expect.any(DisconnectError),
        expect.any(DisconnectError),
        expect.any(CancelError),
      ]);
      expect(core.gauges().connectionHandles).toEqual(new Set());
      expect(trackedOf(core)).toEqual({
        answeringCalls: 0,
        largestTrackedCalls: 0,
        outlivingResolvers: 3,
      });

      // a connection opened again under its handle starts from none of them
      core.receive(requestOf(1), 'a');
      core.receive(requestOf(3), 'a');
      await sleep(0);

      expect(callIdsOfHanded(handed)).toEqual([1, 3, 5, 1, 3]);
      expect(trackedOf(core)).toEqual({
        answeringCalls: 2,
        largestTrackedCalls: 2,
        outlivingResolvers: 3,
      });

      // each settles, and its place goes back side-wide alone
      for (const holding of held.slice(0, 3)) {
        holding.resolve();
      }

      await sleep(0);

      expect(trackedOf(core)).toEqual({
        answeringCalls: 2,
        largestTrackedCalls: 2,
        outlivingResolvers: 0,
      });
      expect(answersOf(sent)).toEqual([['a', 'result', 1, []]]);
      expect(reported).toEqual([]);
      core[Symbol.dispose]();
    });

    test('reports the failure of a resolver its side answered PROCEDURE_FAILED once its connection closed, and none of one answered otherwise or cancelled', async () => {
      const { core, held, reported, sent } = createHolding(4);
      const rejected = new Error('rejected');

      core.receive(requestOf(1, { payload: FAILED }), 'a');
      core.receive(requestOf(3, { payload: ANSWER }), 'a');
      core.receive(requestOf(5), 'a');
      await sleep(0);
      core.receive(cancelOf(5), 'a');

      expect(answersOf(sent)).toEqual([
        ['a', 'failure', 1, ProtocolCode.PROCEDURE_FAILED],
        ['a', 'result', 3, []],
      ]);

      // * the close its answers bring about tells each before its failure comes
      core.rejectPending('a closed', 'a');

      for (const holding of held.slice(0, 3)) {
        holding.reject(rejected);
      }

      await sleep(0);

      expect(reported).toEqual([[rejected, 'a']]);
      expect(trackedOf(core)).toEqual({
        answeringCalls: 0,
        largestTrackedCalls: 0,
        outlivingResolvers: 0,
      });
      core[Symbol.dispose]();
    });

    test('reports no failure of a resolver its side answered PROCEDURE_FAILED once its router was disposed', async () => {
      const { port, reported, sent } = createPort();
      const core = createRouterCore(port, {
        limits: { ...limits, maximumAnsweringCalls: 4, maximumEnvelopeBytes: 1_024 },
      });
      const answering = Promise.withResolvers<void>();
      const holding = Promise.withResolvers<void>();
      const answered: unknown[] = [];

      // a resolver answered PROCEDURE_FAILED when the test says, then held until it rejects
      core.registerResolver(
        Object.assign(async (props: IRequestResolverProps<Handle>) => {
          await answering.promise;
          await core
            .respond({ failure: port.failures.procedureFailed }, props)
            .catch((reason: unknown) => {
              answered.push(reason);
            });
          await holding.promise;
        }, echo)
      );

      core.receive(requestOf(1), 'a');
      await sleep(0);

      // * its answer comes after the dispose, which told it: never marked, its failure silent
      core[Symbol.dispose]();
      answering.resolve();
      await sleep(0);

      expect(answered).toEqual([expect.any(DisconnectError)]);

      holding.reject(new Error('rejected'));
      await sleep(0);

      expect(sent).toEqual([]);
      expect(reported).toEqual([]);
    });
  });

  test.describe('the transfers it receives', () => {
    test('refuse an opening before any credit goes, each by its own failure, and keep nothing of it', async () => {
      const opening = requestOf(1, { payload: new Uint8Array(44), total: 128 });

      for (const [given, openings, answers] of [
        [
          {},
          [requestOf(3, { payload: Uint8Array.of(1), total: 0 })],
          [[3, ProtocolCode.PAYLOAD_TOO_LARGE, 'a transfer declares its total, not 0']],
        ],
        [
          {},
          [requestOf(3, { payload: Uint8Array.of(1), total: 1_025 })],
          [[3, ProtocolCode.PAYLOAD_TOO_LARGE, 'a payload is 1024 bytes at most, not 1025']],
        ],
        [
          { maximumTransfers: 0 },
          [requestOf(3, { payload: Uint8Array.of(1), total: 8 })],
          [[3, ProtocolCode.PAYLOAD_TOO_LARGE, 'this peer takes no transfer']],
        ],
        [
          {},
          [requestOf(3, { payload: new Uint8Array(4), total: 4 })],
          [[3, ProtocolCode.CHUNK_INVALID, 'an opening of 4 bytes holds its whole total of 4']],
        ],
        [
          { maximumTransfers: 1 },
          [opening, requestOf(3, { payload: Uint8Array.of(1), total: 8 })],
          [
            [1, EnvelopeKind.CREDIT],
            [
              3,
              ProtocolCode.CAPACITY_EXCEEDED,
              'the transfers a connection receives at once are 1 at most',
            ],
          ],
        ],
        [
          {},
          [requestOf(3, { payload: Uint8Array.of(1), total: 8 })],
          [[3, ProtocolCode.CHUNK_INVALID, 'an opening carries 44 bytes of its payload, not 1']],
        ],
        [
          // a wait of 0 for the budget refuses at once an opening the budget left cannot hold
          { bufferedBytesBudget: 128, maximumPayloadBytes: 128, transferInactivityTimeout: 1 },
          [opening, requestOf(3, { payload: new Uint8Array(44), total: 100 })],
          [
            [1, EnvelopeKind.CREDIT],
            [
              3,
              ProtocolCode.CAPACITY_EXCEEDED,
              'a total of 100 bytes waited 0 milliseconds for the budget',
            ],
          ],
        ],
      ] as const) {
        const { port, reported, sent } = createPort();
        // chunks of 64 bytes, in envelopes as large as by default, for a refusal's detail to go
        // whole
        using core = createRouterCore(port, {
          clock: createTestClock(),
          limits: { chunkBytes: 64, maximumPayloadBytes: 1_024, windowBytes: 128, ...given },
        });
        const seen: IRequestResolverProps<Handle>[] = [];

        core.registerResolver(resolverOf(echo, seen));

        for (const bytes of openings) {
          core.receive(bytes, 'a');
        }

        // no credit went: what comes after a refusal belongs to no call
        core.receive(chunkOf(3, { offset: 4, payload: Uint8Array.of(1), total: 8 }), 'a');
        await sleep(0);

        expect(
          sent.map(({ envelope }) => {
            return envelope?.kind === EnvelopeKind.FAILURE
              ? [envelope.header.callId, envelope.failure.code, envelope.failure.detail]
              : [envelope?.header.callId, envelope?.kind];
          }),
          JSON.stringify(given)
        ).toEqual(answers);
        expect(codesOf(reported)).toEqual([[ProtocolCode.CALL_UNKNOWN, 'a']]);
        expect(seen).toEqual([]);
      }
    });

    test('answer CHUNK_INVALID to an opening that carries other than its sender places in it', async () => {
      const { port, sent } = createPort();
      // chunks of 64 bytes, in envelopes as large as by default, for a refusal's detail to go whole
      using core = createRouterCore(port, {
        limits: { chunkBytes: 64, maximumPayloadBytes: 1_024, windowBytes: 128 },
      });
      const seen: IRequestResolverProps<Handle>[] = [];
      const payload = patternOf(300);

      core.registerResolver(resolverOf(echo, seen));

      // a byte short of what its sender places, all but a byte short, then just that; a request
      // past it is past its chunk, too large before its transfer is read
      for (const [callId, opening] of [
        [1, 43],
        [3, 1],
        [5, 44],
      ] as const) {
        core.receive(requestOf(callId, { payload: payload.subarray(0, opening), total: 300 }), 'a');
      }

      await sleep(0);

      expect(
        sent.map(({ envelope }) => {
          return envelope?.kind === EnvelopeKind.FAILURE
            ? [envelope.header.callId, envelope.failure.code, envelope.failure.detail]
            : [envelope?.header.callId, envelope?.kind];
        })
      ).toEqual([
        [1, ProtocolCode.CHUNK_INVALID, 'an opening carries 44 bytes of its payload, not 43'],
        [3, ProtocolCode.CHUNK_INVALID, 'an opening carries 44 bytes of its payload, not 1'],
        [5, EnvelopeKind.CREDIT],
      ]);
      expect(seen).toEqual([]);
    });

    test('find a transfer that a chunk comes for at once, as its first credit goes out', async () => {
      const { port, reported, sent } = createPort();
      const seen: IRequestResolverProps<Handle>[] = [];
      const payload = patternOf(76);
      // the chunk each call's first credit brings
      const chunks = new Map([
        [1, chunkOf(1, { offset: 44, payload: payload.subarray(44), total: 76 })],
        [2, chunkOf(2, { offset: 28, payload: payload.subarray(28), total: 76 })],
      ]);
      using core = createRouterCore(
        {
          ...port,
          // a transport that hands a credit's answer back before its send returns
          send: (bytes, connectionHandle) => {
            const sending = port.send(bytes, connectionHandle);
            const envelope = sent.at(-1)?.envelope;
            const chunk =
              envelope?.kind === EnvelopeKind.CREDIT
                ? chunks.get(envelope.header.callId)
                : undefined;

            if (chunk !== undefined) {
              core.receive(chunk, connectionHandle);
            }

            return sending;
          },
        },
        { limits }
      );
      const answering = core.request(new Uint8Array(0), {
        connectionHandle: 'a',
        options,
        procedure: echo,
      });

      core.registerResolver(resolverOf(echo, seen));
      core.receive(requestOf(1, { payload: payload.subarray(0, 44), total: 76 }), 'a');
      await sleep(0);
      core.receive(resultOpeningOf(2, { payload: payload.subarray(0, 28), total: 76 }), 'a');

      await expect(answering).resolves.toMatchObject({ payload });
      expect(
        seen.map(({ payload: whole }) => {
          return whole;
        })
      ).toEqual([payload]);
      expect(reported).toEqual([]);
    });

    test("assemble a request's payload from full chunks in any order, credited half a window at least at a time, then dispatch it", async () => {
      const { port, reported, sent } = createPort();
      using core = createRouterCore(port, { limits });
      const seen: IRequestResolverProps<Handle>[] = [];
      const payload = patternOf(300);
      const chunk = (start: number, end: number) => {
        return chunkOf(1, { offset: start, payload: payload.subarray(start, end), total: 300 });
      };

      core.registerResolver(resolverOf(echo, seen));
      core.receive(requestOf(1, { payload: payload.subarray(0, 44), total: 300 }), 'a');

      // out of order, and again: each byte placed once; the last may come before the chunk ahead
      for (const [start, end] of [
        [92, 140],
        [44, 92],
        [188, 236],
        [140, 188],
        [44, 92],
        [284, 300],
      ] as const) {
        core.receive(chunk(start, end), 'a');
      }

      expect(seen).toEqual([]);

      core.receive(chunk(236, 284), 'a');
      await sleep(0);

      expect(
        seen.map(({ header, payload: whole }) => {
          return [header.total, whole];
        })
      ).toEqual([[300, payload]]);

      await core.respond(
        { payload: Uint8Array.of(9) },
        { connectionHandle: 'a', header: seen[0]?.header ?? headerOf(1) }
      );
      // once answered, a chunk under the credit granted is late, and one past it never granted
      core.receive(chunk(236, 284), 'a');
      core.receive(chunkOf(1, { offset: 290, payload: new Uint8Array(48), total: 1_024 }), 'a');
      await sleep(0);

      // the window past the opening; 96 more once 140 came, half a window at least; then the rest
      expect(answersOf(sent)).toEqual([
        ['a', 'credit', 1, 172],
        ['a', 'credit', 1, 268],
        ['a', 'credit', 1, 300],
        ['a', 'result', 1, [9]],
      ]);
      expect(codesOf(reported)).toEqual([[ProtocolCode.CREDIT_EXCEEDED, 'a']]);
    });

    test("hold a connection's place for a transfer until its call ends, not once its payload is whole", async () => {
      const { port, sent } = createPort();
      using core = createRouterCore(port, { limits: { ...limits, maximumTransfers: 1 } });
      const seen: IRequestResolverProps<Handle>[] = [];
      const payload = patternOf(100);

      core.registerResolver(resolverOf(echo, seen));
      core.receive(requestOf(1, { payload: payload.subarray(0, 44), total: 100 }), 'a');
      core.receive(chunkOf(1, { offset: 44, payload: payload.subarray(44, 92), total: 100 }), 'a');
      core.receive(chunkOf(1, { offset: 92, payload: payload.subarray(92), total: 100 }), 'a');
      // whole and dispatched, its call not answered yet; its place refused before its opening is
      // read
      core.receive(requestOf(3, { payload: Uint8Array.of(1), total: 8 }), 'a');
      await sleep(0);
      await core.respond(
        { payload: Uint8Array.of(9) },
        { connectionHandle: 'a', header: seen[0]?.header ?? headerOf(1) }
      );
      core.receive(requestOf(5, { payload: payload.subarray(0, 44), total: 60 }), 'a');
      await sleep(0);

      expect(answersOf(sent)).toEqual([
        ['a', 'credit', 1, 100],
        ['a', 'failure', 3, ProtocolCode.CAPACITY_EXCEEDED],
        ['a', 'result', 1, [9]],
        ['a', 'credit', 5, 60],
      ]);

      const same = createPort();
      using sameCore = createRouterCore(same.port, { limits: { ...limits, maximumTransfers: 1 } });
      const sameSeen: IRequestResolverProps<Handle>[] = [];
      sameCore.registerResolver(resolverOf(echo, sameSeen));
      sameCore.receive(requestOf(1, { payload: payload.subarray(0, 44), total: 100 }), 'a');
      sameCore.receive(
        chunkOf(1, { offset: 44, payload: payload.subarray(44, 92), total: 100 }),
        'a'
      );
      sameCore.receive(chunkOf(1, { offset: 92, payload: payload.subarray(92), total: 100 }), 'a');
      sameCore.receive(requestOf(3, { payload: payload.subarray(0, 44), total: 100 }), 'a');
      await sleep(0);
      await sameCore.respond({ payload: Uint8Array.of(1) }, sameSeen[0]!);
      sameCore.receive(requestOf(5, { payload: payload.subarray(0, 44), total: 100 }), 'a');
      expect(answersOf(same.sent)).toEqual([
        ['a', 'credit', 1, 100],
        ['a', 'failure', 3, ProtocolCode.CAPACITY_EXCEEDED],
        ['a', 'result', 1, [1]],
        ['a', 'credit', 5, 100],
      ]);
    });

    test('give the budget back once a payload is whole, and admit the opening that waits for it, its credit setting its inactivity going', async () => {
      const { port, sent } = createPort();
      const clock = createTestClock();
      using core = createRouterCore(port, { clock, limits: narrow });
      const seen: IRequestResolverProps<Handle>[] = [];
      const payload = patternOf(150);

      core.registerResolver(resolverOf(echo, seen));
      core.receive(requestOf(1, { payload: payload.subarray(0, 44), total: 100 }), 'a');
      // past the 100 bytes left: it waits, granted nothing
      core.receive(requestOf(3, { payload: payload.subarray(0, 44), total: 150 }), 'b');
      // within the 100 bytes left, it waits behind it all the same
      core.receive(requestOf(5, { payload: payload.subarray(0, 44), total: 60 }), 'a');
      clock.tick(10_000);

      for (const offset of [44, 92]) {
        core.receive(
          chunkOf(1, {
            offset,
            payload: payload.subarray(offset, Math.min(offset + 48, 100)),
            total: 100,
          }),
          'a'
        );
      }

      await sleep(0);

      // whole, its call not answered yet: its budget admits the first that waits, and the 50 bytes
      // left not the second, refused once its wait passed half the inactivity allowed
      expect(seen).toHaveLength(1);
      expect(answersOf(sent)).toEqual([
        ['a', 'credit', 1, 100],
        ['b', 'credit', 3, 150],
      ]);

      clock.tick(5_000);
      await sleep(0);

      expect(answersOf(sent).at(-1)).toEqual(['a', 'failure', 5, ProtocolCode.CAPACITY_EXCEEDED]);

      // its inactivity counted from the credit that admitted it, not from its opening
      clock.tick(24_999);
      await sleep(0);

      expect(answersOf(sent)).toHaveLength(3);

      clock.tick(1);
      await sleep(0);

      expect(answersOf(sent).at(-1)).toEqual(['b', 'failure', 3, ProtocolCode.TRANSFER_STALLED]);

      const same = createPort();
      using sameCore = createRouterCore(same.port, {
        limits: { ...limits, bufferedBytesBudget: 256, maximumPayloadBytes: 256 },
      });
      sameCore.registerResolver(resolverOf(echo));
      const whole = patternOf(200);
      sameCore.receive(requestOf(1, { payload: whole.subarray(0, 44), total: 200 }), 'a');
      sameCore.receive(requestOf(3, { payload: whole.subarray(0, 44), total: 200 }), 'a');
      expect(answersOf(same.sent)).toEqual([['a', 'credit', 1, 172]]);
      for (const offset of [44, 92]) {
        sameCore.receive(
          chunkOf(1, { offset, payload: whole.subarray(offset, offset + 48), total: 200 }),
          'a'
        );
      }
      expect(answersOf(same.sent)).toEqual([
        ['a', 'credit', 1, 172],
        ['a', 'credit', 1, 200],
      ]);
      for (const offset of [140, 188]) {
        sameCore.receive(
          chunkOf(1, { offset, payload: whole.subarray(offset, offset + 48), total: 200 }),
          'a'
        );
      }
      expect(answersOf(same.sent)).toEqual([
        ['a', 'credit', 1, 172],
        ['a', 'credit', 1, 200],
        ['a', 'credit', 3, 172],
      ]);
    });

    test("end a request's transfer with the failure a chunk breaks, and drop what its credit let come after", async () => {
      const { port, reported, sent } = createPort();
      using core = createRouterCore(port, { limits });
      const seen: IRequestResolverProps<Handle>[] = [];
      const payload = patternOf(200);

      core.registerResolver(resolverOf(echo, seen));
      core.receive(requestOf(1, { payload: payload.subarray(0, 44), total: 200 }), 'a');
      // the last, it says, yet it ends before the total
      core.receive(
        envelopeOf({
          header: { callId: 1, isLast: true, kind: EnvelopeKind.CHUNK, offset: 44 },
          kind: EnvelopeKind.CHUNK,
          payload: payload.subarray(44, 84),
        }),
        'a'
      );
      // under the credit granted, then past it
      core.receive(chunkOf(1, { offset: 84, payload: payload.subarray(84, 124), total: 200 }), 'a');
      core.receive(chunkOf(1, { offset: 160, payload: payload.subarray(160), total: 200 }), 'a');
      core.receive(requestOf(3, { payload: payload.subarray(0, 44), total: 200 }), 'a');
      core.receive(chunkOf(3, { offset: 168, payload: payload.subarray(168), total: 200 }), 'a');
      // a request opens the call id abandoned again, without a transfer
      core.receive(requestOf(1), 'a');
      core.receive(chunkOf(1, { offset: 84, payload: payload.subarray(84, 124), total: 200 }), 'a');
      await sleep(0);

      expect(answersOf(sent)).toEqual([
        ['a', 'credit', 1, 172],
        ['a', 'failure', 1, ProtocolCode.CHUNK_INVALID],
        ['a', 'credit', 3, 172],
        ['a', 'failure', 3, ProtocolCode.CREDIT_EXCEEDED],
      ]);
      expect(codesOf(reported)).toEqual([
        [ProtocolCode.CREDIT_EXCEEDED, 'a'],
        [ProtocolCode.ENVELOPE_MALFORMED, 'a'],
      ]);
      expect(reported[1]?.[0].message).toContain('call 1 receives no transfer');
      expect(
        seen.map(({ header }) => {
          return [header.callId, header.total];
        })
      ).toEqual([[1, undefined]]);
    });

    test("end a request's transfer its requester cancels, giving the budget back", async () => {
      const { port, reported, sent } = createPort();
      using core = createRouterCore(port, { limits: narrow });

      core.registerResolver(resolverOf(echo));
      core.receive(requestOf(1, { payload: new Uint8Array(44), total: 200 }), 'a');
      core.receive(cancelOf(1), 'a');
      // under the credit granted: late
      core.receive(chunkOf(1, { offset: 44, payload: new Uint8Array(48), total: 200 }), 'a');
      // the whole budget its total reserved came back: admitted at once
      core.receive(requestOf(3, { payload: new Uint8Array(44), total: 200 }), 'a');
      await sleep(0);

      expect(answersOf(sent)).toEqual([
        ['a', 'credit', 1, 172],
        ['a', 'credit', 3, 172],
      ]);
      expect(reported).toEqual([]);
    });

    test('report a chunk no transfer takes, on a call open without one or on none, and drop one on a call id reserved and a credit in silence', async () => {
      const { port, reported, sent } = createPort();
      using core = createRouterCore(port, { limits });
      const asking = core
        .request(new Uint8Array(0), { connectionHandle: 'a', options, procedure: echo })
        .catch((reason: unknown) => {
          return reason;
        });

      core.registerResolver(resolverOf(echo));
      await sleep(0);
      core.receive(requestOf(1), 'a');
      core.reserve({ callId: 6, connectionHandle: 'a', timeout: 5_000 });

      // the peer's call open, and none; this side's, then none; then one on a call id reserved
      for (const callId of [1, 3, 2, 4, 6]) {
        core.receive(chunkOf(callId, { offset: 0, payload: Uint8Array.of(1), total: 8 }), 'a');
      }

      for (const callId of [1, 2, 9]) {
        core.receive(creditOf(callId), 'a');
      }

      await sleep(0);

      expect(answersOf(sent)).toEqual([['a', EnvelopeKind.REQUEST, 2]]);
      expect(codesOf(reported)).toEqual([
        [ProtocolCode.ENVELOPE_MALFORMED, 'a'],
        [ProtocolCode.CALL_UNKNOWN, 'a'],
        [ProtocolCode.ENVELOPE_MALFORMED, 'a'],
        [ProtocolCode.CALL_UNKNOWN, 'a'],
      ]);
      expect(reported[0]?.[0].message).toContain('call 1 receives no transfer');
      expect(reported[2]?.[0].message).toContain('call 2 receives no transfer');
      core.cancel({ callId: 2, connectionHandle: 'a' });
      await expect(asking).resolves.toBeInstanceOf(CancelError);
    });

    test('end the transfer a chunk that does not read was for, but where it is late, or its payload whole', async () => {
      const { port, reported, sent } = createPort();
      using core = createRouterCore(port, { limits });
      const seen: IRequestResolverProps<Handle>[] = [];
      const payload = patternOf(200);
      // a chunk with no byte does not read
      const emptyChunkOf = (callId: number) => {
        return fromHexadecimal(`A1 14 00 04  00 00 00 0${String(callId)}  00 00 00 00 00 00 00 00`);
      };
      const asking = core.request(new Uint8Array(0), {
        connectionHandle: 'a',
        options,
        procedure: echo,
      });

      core.registerResolver(resolverOf(echo, seen));
      await sleep(0);
      core.receive(requestOf(1, { payload: payload.subarray(0, 44), total: 200 }), 'a');
      core.receive(resultOpeningOf(2, { payload: payload.subarray(0, 28), total: 200 }), 'a');
      // a request's payload whole: its call is its resolver's
      core.receive(requestOf(3, { payload: payload.subarray(0, 44), total: 60 }), 'a');
      core.receive(chunkOf(3, { offset: 44, payload: payload.subarray(44, 60), total: 60 }), 'a');

      for (const callId of [1, 1, 2, 2, 3, 5]) {
        core.receive(emptyChunkOf(callId), 'a');
      }

      // a credit with a byte does not read either
      core.receive(fromHexadecimal('A1 15 00 04  00 00 00 01  00 00 00 00 00 00 00 08  01'), 'a');
      // a chunk past the total of a payload whole ends nothing
      core.receive(chunkOf(3, { offset: 50, payload: new Uint8Array(20), total: 1_024 }), 'a');
      // its resolver is handed the request in a microtask, which alone this waits for: the call
      // asking is still heard of in this task
      await Promise.resolve();
      await core.respond(
        { payload: Uint8Array.of(9) },
        { connectionHandle: 'a', header: seen[0]?.header ?? headerOf(3) }
      );

      await expect(asking).rejects.toMatchObject({
        code: ProtocolCode.CHUNK_INVALID,
        origin: 'local',
        side: 'server',
      });
      expect(answersOf(sent)).toEqual([
        ['a', EnvelopeKind.REQUEST, 2],
        ['a', 'credit', 1, 172],
        ['a', 'credit', 2, 156],
        ['a', 'credit', 3, 60],
        ['a', 'failure', 1, ProtocolCode.CHUNK_INVALID],
        ['a', EnvelopeKind.CANCEL, 2],
        ['a', 'result', 3, [9]],
      ]);
      expect(codesOf(reported)).toEqual([
        [ProtocolCode.ENVELOPE_MALFORMED, 'a'],
        [ProtocolCode.ENVELOPE_MALFORMED, 'a'],
        [ProtocolCode.ENVELOPE_MALFORMED, 'a'],
        [ProtocolCode.CHUNK_INVALID, 'a'],
      ]);
      expect(
        seen.map(({ header, payload: bytes }) => {
          return [header.callId, header.total, bytes];
        })
      ).toEqual([[3, 60, payload.subarray(0, 60)]]);

      // a chunk whose offset is above the largest safe integer does not read either
      const unreadableOf = (callId: number) => {
        return fromHexadecimal(
          `A1 14 40 04  00 00 00 0${String(callId)}  00 20 00 00 00 00 00 00  01`
        );
      };
      const client = createPort({ failures: CLIENT_FAILURES });
      using clientCore = createRouterCore(client.port, { limits });
      const asked = clientCore.request(Uint8Array.of(1), {
        connectionHandle: 'a',
        options: { timeout: 5_000 },
        procedure: echo,
      });

      await sleep(0);
      clientCore.receive(resultOpeningOf(1, { payload: patternOf(28), total: 300 }), 'a');
      clientCore.receive(unreadableOf(1), 'a');
      await expect(asked).rejects.toMatchObject({
        code: ProtocolCode.CHUNK_INVALID,
        origin: 'local',
        side: 'client',
      });
      expect(answersOf(client.sent)).toEqual([
        ['a', EnvelopeKind.REQUEST, 1],
        ['a', 'credit', 1, 156],
        ['a', EnvelopeKind.CANCEL, 1],
      ]);

      clientCore.receive(unreadableOf(1), 'a');
      expect(client.reported).toEqual([]);
      clientCore.receive(unreadableOf(5), 'a');
      expect(codesOf(client.reported)).toEqual([[ProtocolCode.ENVELOPE_MALFORMED, 'a']]);

      const server = createPort();
      using serverCore = createRouterCore(server.port, { limits });
      const received: IRequestResolverProps<Handle>[] = [];
      const whole = patternOf(100);

      serverCore.registerResolver(resolverOf(echo, received));
      serverCore.receive(requestOf(1, { payload: whole.subarray(0, 44), total: 100 }), 'a');
      serverCore.receive(
        chunkOf(1, { offset: 44, payload: whole.subarray(44, 92), total: 100 }),
        'a'
      );
      serverCore.receive(chunkOf(1, { offset: 92, payload: whole.subarray(92), total: 100 }), 'a');
      serverCore.receive(unreadableOf(1), 'a');
      expect(codesOf(server.reported)).toEqual([[ProtocolCode.ENVELOPE_MALFORMED, 'a']]);
      serverCore.receive(requestOf(3, { payload: whole.subarray(0, 44), total: 100 }), 'a');
      serverCore.receive(
        chunkOf(3, { offset: 44, payload: whole.subarray(44, 64), total: 100 }),
        'a'
      );
      serverCore.receive(unreadableOf(3), 'a');
      expect(codesOf(server.reported)).toEqual([[ProtocolCode.ENVELOPE_MALFORMED, 'a']]);
      serverCore.receive(unreadableOf(5), 'a');
      await sleep(0);

      expect(codesOf(server.reported)).toEqual([
        [ProtocolCode.ENVELOPE_MALFORMED, 'a'],
        [ProtocolCode.ENVELOPE_MALFORMED, 'a'],
      ]);
      expect(answersOf(server.sent)).toEqual([
        ['a', 'credit', 1, 100],
        ['a', 'credit', 3, 100],
        ['a', 'failure', 3, ProtocolCode.CHUNK_INVALID],
      ]);
      expect(
        received.map(({ header, payload: bytes }) => {
          return [header.callId, bytes];
        })
      ).toEqual([[1, whole]]);
    });

    test("end a transfer nothing comes for: a request's with a failure, a result's with a timeout", async () => {
      const { port, reported, sent } = createPort();
      const clock = createTestClock();
      using core = createRouterCore(port, {
        clock,
        limits: { ...limits, transferInactivityTimeout: 250 },
      });
      let asking: Promise<unknown> = Promise.resolve();

      core.registerResolver(resolverOf(echo));

      const { armed } = timersBy(clock, () => {
        core.receive(requestOf(1, { payload: new Uint8Array(44), total: 200 }), 'a');
        asking = core.request(new Uint8Array(0), {
          connectionHandle: 'a',
          options,
          procedure: echo,
        });
        core.receive(resultOpeningOf(2, { payload: new Uint8Array(28), total: 200 }), 'a');
      });
      const stalls = armed.filter(({ delay }) => {
        return delay === 250;
      });

      // nothing waits on the timer of a request's transfer: it keeps no process alive; the caller
      // waits on its call's, which does
      expect(
        stalls.map(({ handle }) => {
          return hasRef(handle);
        })
      ).toEqual([false, true]);

      clock.tick(250);

      await expect(asking).rejects.toMatchObject({
        message: 'no answer came in 250 milliseconds',
        name: 'TimeoutError',
        timeout: 250,
      });
      // late, and dropped in silence
      core.receive(chunkOf(1, { offset: 44, payload: new Uint8Array(48), total: 200 }), 'a');
      core.receive(chunkOf(2, { offset: 28, payload: new Uint8Array(48), total: 200 }), 'a');
      await sleep(0);

      expect(answersOf(sent)).toEqual([
        ['a', 'credit', 1, 172],
        ['a', EnvelopeKind.REQUEST, 2],
        ['a', 'credit', 2, 156],
        ['a', 'failure', 1, ProtocolCode.TRANSFER_STALLED],
        ['a', EnvelopeKind.CANCEL, 2],
      ]);
      expect(reported).toEqual([]);
      const progressClock = createTestClock();
      const progressed = createPort();
      const received: IRequestResolverProps<Handle>[] = [];
      using progressing = createRouterCore(progressed.port, {
        clock: progressClock,
        limits: { ...limits, transferInactivityTimeout: 2_000 },
      });
      progressing.registerResolver(resolverOf(echo, received));
      const payload = patternOf(300);
      progressing.receive(requestOf(1, { payload: payload.subarray(0, 44), total: 300 }), 'a');
      progressClock.tick(1_500);
      progressing.receive(
        chunkOf(1, { offset: 44, payload: payload.subarray(44, 92), total: 300 }),
        'a'
      );
      progressClock.tick(1_500);
      expect(
        answersOf(progressed.sent).filter((row) => {
          return row[1] === 'failure';
        })
      ).toEqual([]);
      progressClock.tick(500);
      await sleep(0);
      expect(answersOf(progressed.sent)).toEqual([
        ['a', 'credit', 1, 172],
        ['a', 'failure', 1, ProtocolCode.TRANSFER_STALLED],
      ]);
      expect(received).toEqual([]);
      expect(progressed.reported).toEqual([]);

      const clientClock = createTestClock();
      const client = createPort({ failures: CLIENT_FAILURES });
      using requesting = createRouterCore(client.port, {
        clock: clientClock,
        limits: { ...limits, transferInactivityTimeout: 2_000 },
      });
      const requested = requesting.request(Uint8Array.of(1), {
        connectionHandle: 'a',
        options: { timeout: Infinity },
        procedure: echo,
      });
      requesting.receive(resultOpeningOf(1, { payload: payload.subarray(0, 28), total: 300 }), 'a');
      clientClock.tick(2_000);
      await expect(requested).rejects.toMatchObject({
        message: 'no answer came in 2000 milliseconds',
        name: 'TimeoutError',
        timeout: 2_000,
      });
      await sleep(0);
      expect(answersOf(client.sent)).toEqual([
        ['a', EnvelopeKind.REQUEST, 1],
        ['a', 'credit', 1, 156],
        ['a', EnvelopeKind.CANCEL, 1],
      ]);
      expect(client.reported).toEqual([]);
    });

    // spec 12.10
    test('end the transfers of a connection that goes, waiting or admitted, before their budget admits any opening, and send nothing once disposed', async () => {
      const { port, reported, sent } = createPort();
      const core = createRouterCore(port, { limits: narrow });

      core.registerResolver(resolverOf(echo));
      core.receive(requestOf(1, { payload: new Uint8Array(44), total: 168 }), 'a');
      // waiting, each: the 32 bytes left hold neither; 'a' 3 ends with its connection before 'b' 1
      // is admitted
      core.receive(requestOf(3, { payload: new Uint8Array(44), total: 100 }), 'a');
      core.receive(requestOf(1, { payload: new Uint8Array(44), total: 100 }), 'b');
      core.rejectPending('gone', 'a');
      core.receive(requestOf(3, { payload: new Uint8Array(44), total: 200 }), 'b');
      core[Symbol.dispose]();
      await sleep(0);

      expect(answersOf(sent)).toEqual([
        ['a', 'credit', 1, 168],
        ['b', 'credit', 1, 100],
      ]);
      expect(reported).toEqual([]);

      const same = createPort();
      const sameCore = createRouterCore(same.port, {
        limits: { ...limits, bufferedBytesBudget: 256, maximumPayloadBytes: 256 },
      });
      sameCore.registerResolver(resolverOf(echo));
      const payload = patternOf(200);
      sameCore.receive(requestOf(1, { payload: payload.subarray(0, 44), total: 200 }), 'a');
      sameCore.receive(requestOf(3, { payload: payload.subarray(0, 44), total: 200 }), 'a');
      sameCore.rejectPending('the connection closed', 'a');
      expect(answersOf(same.sent)).toEqual([['a', 'credit', 1, 172]]);
      sameCore[Symbol.dispose]();
      sameCore.receive(requestOf(5, { payload: payload.subarray(0, 44), total: 200 }), 'a');
      expect(answersOf(same.sent)).toEqual([['a', 'credit', 1, 172]]);
    });

    test('stall no request whose payload came whole, however long its resolver takes', async () => {
      const { port, sent } = createPort();
      const clock = createTestClock();
      using core = createRouterCore(port, {
        clock,
        limits: { ...limits, transferInactivityTimeout: 250 },
      });

      // a resolver that never answers
      core.registerResolver(
        Object.assign(() => {
          return new Promise<void>(() => {
            return undefined;
          });
        }, echo)
      );

      core.receive(requestOf(1, { payload: patternOf(44), total: 60 }), 'a');
      core.receive(chunkOf(1, { offset: 44, payload: patternOf(16), total: 60 }), 'a');
      // every timer still armed fires
      clock.runAll();

      expect(answersOf(sent)).toEqual([['a', 'credit', 1, 60]]);

      const whole = createPort();
      const wholeClock = createTestClock();
      using wholeCore = createRouterCore(whole.port, {
        clock: wholeClock,
        limits: { ...limits, transferInactivityTimeout: 2_000 },
      });
      const seen: IRequestResolverProps<Handle>[] = [];
      const payload = patternOf(100);
      wholeCore.registerResolver(resolverOf(echo, seen));
      wholeCore.receive(requestOf(1, { payload: payload.subarray(0, 44), total: 100 }), 'a');
      wholeCore.receive(
        chunkOf(1, { offset: 44, payload: payload.subarray(44, 92), total: 100 }),
        'a'
      );
      wholeCore.receive(chunkOf(1, { offset: 92, payload: payload.subarray(92), total: 100 }), 'a');
      await sleep(0);
      expect(seen[0]?.payload).toEqual(payload);
      wholeClock.tick(10_000);
      wholeCore.receive(chunkOf(1, { offset: 100, payload: Uint8Array.of(1), total: 101 }), 'a');
      expect(codesOf(whole.reported)).toEqual([[ProtocolCode.CHUNK_INVALID, 'a']]);
      expect(answersOf(whole.sent)).toEqual([['a', 'credit', 1, 100]]);
      await wholeCore.respond({ payload: Uint8Array.of(1) }, seen[0]!);
      expect(answersOf(whole.sent)).toEqual([
        ['a', 'credit', 1, 100],
        ['a', 'result', 1, [1]],
      ]);
    });

    test('refuses the opening of a sender whose chunkBytes is larger than its own ENVELOPE_TOO_LARGE, and that of one whose chunkBytes is smaller CHUNK_INVALID, both ends setting their limits alike', async () => {
      const payload = patternOf(300);

      for (const [requester, receiver, code, detail] of [
        // its opening of 128 bytes past the receiver's request of 64 at most, nothing credited
        [
          { chunkBytes: 128, windowBytes: 256 },
          { chunkBytes: 64, windowBytes: 128 },
          ProtocolCode.ENVELOPE_TOO_LARGE,
          'a request is 64 bytes at most, not 128',
        ],
        // its opening of 44 bytes short of the 108 the receiver places in one, nothing credited
        [
          { chunkBytes: 64, windowBytes: 128 },
          { chunkBytes: 128, windowBytes: 256 },
          ProtocolCode.CHUNK_INVALID,
          'an opening carries 108 bytes of its payload, not 44',
        ],
      ] as const) {
        const loop = createLoopback({ limits: requester, serverLimits: receiver });
        const heard: string[] = [];

        loop.server.registerResolver(
          Object.assign((props: IRequestResolverProps<'a'>) => {
            heard.push(digestOf(props.payload));

            return Promise.resolve();
          }, echo)
        );

        const failed = loop.client
          .request(payload, { connectionHandle: 'server', options, procedure: echo })
          .catch((error: unknown) => {
            return error;
          });

        await loop.flush();

        const label = `${String(requester.chunkBytes)} to ${String(receiver.chunkBytes)}`;

        expect(await failed, label).toMatchObject({ code, detail, origin: 'peer' });
        // the opening refused, before any credit
        expect(
          loop.traffic.sent.map(({ bytes, to }) => {
            return [to, bytes[1], bytes.length];
          }),
          label
        ).toEqual([
          ['server', EnvelopeKind.REQUEST, requester.chunkBytes],
          ['client', EnvelopeKind.FAILURE, expect.any(Number)],
        ]);
        expect(heard, label).toEqual([]);

        loop.client[Symbol.dispose]();
        loop.server[Symbol.dispose]();
      }
    });

    test('ends ENVELOPE_TOO_LARGE the call of a server whose chunkBytes is larger than its own, its result whole or an opening, and cancels it, both ends setting their limits alike', async () => {
      const loop = createLoopback({
        limits: { chunkBytes: 64, windowBytes: 128 },
        serverLimits: { chunkBytes: 128, windowBytes: 256 },
      });
      const answered: Promise<unknown>[] = [];

      // a result of 100 bytes goes whole, one of 300 opens a transfer: each envelope is 108 bytes
      loop.server.registerResolver(
        Object.assign((props: IRequestResolverProps<'a'>) => {
          const responding = loop.server
            .respond({ payload: patternOf(answered.length === 0 ? 100 : 300) }, props)
            .catch((error: unknown) => {
              return error;
            });

          answered.push(responding);

          return responding.then(noop);
        }, echo)
      );

      for (const [index, total] of [100, 300].entries()) {
        const from = loop.traffic.sent.length;
        const failed = loop.client
          .request(new Uint8Array(0), { connectionHandle: 'server', options, procedure: echo })
          .catch((error: unknown) => {
            return error;
          });

        await loop.flush();

        const label = `a result of ${String(total)} bytes`;

        // the requester's own refusal, its call ended and the peer told
        expect(await failed, label).toMatchObject({
          code: ProtocolCode.ENVELOPE_TOO_LARGE,
          detail: 'a result is 64 bytes at most, not 108',
          origin: 'local',
        });
        expect(
          loop.traffic.sent.slice(from).map(({ bytes, to }) => {
            return [to, bytes[1], bytes.length];
          }),
          label
        ).toEqual([
          ['server', EnvelopeKind.REQUEST, 12],
          ['client', EnvelopeKind.RESULT, 108],
          ['server', EnvelopeKind.CANCEL, 8],
        ]);
        expect(answered, label).toHaveLength(index + 1);
      }

      // the server's answers settle, the transfer it opened among them, once its call is cancelled
      await Promise.all(answered);

      loop.client[Symbol.dispose]();
      loop.server[Symbol.dispose]();
    });
  });

  test.describe('the transfers it sends', () => {
    test('send a result as a transfer, its call held open until its last chunk is handed off', async () => {
      for (const total of [100, 150]) {
        const answering = createAnswering();
        using core = answering.core;
        const { reported, seen, sent, sizes } = answering;
        const payload = patternOf(total);
        let isAnswered = false;

        core.receive(requestOf(1), 'a');
        await sleep(0);

        const responding = answerOf(answering, { payload }).then(() => {
          isAnswered = true;
        });

        // its call is open still: the same call id is refused
        core.receive(requestOf(1), 'a');
        core.receive(creditOf(1, total === 100 ? 76 : 80), 'a');
        await sleep(0);

        expect(isAnswered).toBe(false);

        core.receive(creditOf(1, total), 'a');
        await responding;
        // answered: a request on its call id is dispatched
        core.receive(requestOf(1), 'a');
        await sleep(0);

        expect(seen).toHaveLength(2);
        expect(piecesOf(sent)).toEqual(
          total === 100
            ? [
                [EnvelopeKind.RESULT, 1, 100, 28],
                [EnvelopeKind.CHUNK, 1, 28, 48],
                [EnvelopeKind.CHUNK, 1, 76, 24],
              ]
            : [
                [EnvelopeKind.RESULT, 1, 150, 28],
                [EnvelopeKind.CHUNK, 1, 28, 48],
                [EnvelopeKind.CHUNK, 1, 76, 48],
                [EnvelopeKind.CHUNK, 1, 124, 26],
              ]
        );
        expect(payloadOf(sent, 1)).toEqual(payload);
        expect(Math.max(...sizes)).toBeLessThanOrEqual(64);
        expect(sizes).toEqual(total === 100 ? [44, 64, 40] : [44, 64, 64, 42]);
        expect(
          sent.flatMap(({ envelope }) => {
            return envelope?.kind === EnvelopeKind.CHUNK ? [envelope.header.isLast] : [];
          })
        ).toEqual(total === 100 ? [false, true] : [false, false, true]);
        expect(codesOf(reported)).toEqual([[ProtocolCode.ENVELOPE_MALFORMED, 'a']]);
      }
    });

    test('find a transfer it sends at once, for a credit that comes back as its opening goes, and never send inside a send', async () => {
      const { port, reported, sent } = createPort();
      const seen: IRequestResolverProps<Handle>[] = [];
      let depth = 0;
      let deepest = 0;
      using core = createRouterCore(
        {
          ...port,
          // a transport that credits one chunk more of what it is handed, before its send returns
          send: (bytes, connectionHandle) => {
            depth += 1;
            deepest = Math.max(deepest, depth);

            const sending = port.send(bytes, connectionHandle);
            const envelope = sent.at(-1)?.envelope;
            const end =
              envelope?.kind === EnvelopeKind.CHUNK
                ? envelope.header.offset + envelope.payload.length
                : (envelope?.kind === EnvelopeKind.REQUEST ||
                      envelope?.kind === EnvelopeKind.RESULT) &&
                    envelope.header.total !== undefined
                  ? envelope.payload.length
                  : undefined;

            if (envelope !== undefined && end !== undefined) {
              core.receive(creditOf(envelope.header.callId, end + 48), connectionHandle);
            }

            depth -= 1;

            return sending;
          },
        },
        { limits }
      );
      const payload = patternOf(200);
      const asking = core.request(payload, { connectionHandle: 'a', options, procedure: echo });

      core.registerResolver(resolverOf(echo, seen));
      core.receive(requestOf(1), 'a');
      await sleep(0);
      await core.respond(
        { payload },
        { connectionHandle: 'a', header: seen[0]?.header ?? headerOf(1) }
      );
      core.receive(resultOf(2), 'a');
      await asking;

      expect(piecesOf(sent)).toEqual([
        [EnvelopeKind.REQUEST, 2, 200, 44],
        [EnvelopeKind.CHUNK, 2, 44, 48],
        [EnvelopeKind.CHUNK, 2, 92, 48],
        [EnvelopeKind.CHUNK, 2, 140, 48],
        [EnvelopeKind.CHUNK, 2, 188, 12],
        [EnvelopeKind.RESULT, 1, 200, 28],
        [EnvelopeKind.CHUNK, 1, 28, 48],
        [EnvelopeKind.CHUNK, 1, 76, 48],
        [EnvelopeKind.CHUNK, 1, 124, 48],
        [EnvelopeKind.CHUNK, 1, 172, 28],
      ]);
      expect([payloadOf(sent, 2), payloadOf(sent, 1)]).toEqual([payload, payload]);
      // the chunks go inside the opening's send, whose credit came back as it went, and one after the
      // other: a credit that comes as a chunk goes only raises the end, and no chunk goes inside another
      expect(deepest).toBe(2);
      expect(reported).toEqual([]);
    });

    test('stop a result the peer cancels, and send nothing more of it, whatever credit comes', async () => {
      for (const [total, initialCredit] of [
        [100, undefined],
        [150, 80],
      ] as const) {
        const answering = createAnswering();
        using core = answering.core;
        const { reported, seen, sent } = answering;

        core.receive(
          requestOf(1, { payload: total === 100 ? Uint8Array.of(1) : new Uint8Array(0) }),
          'a'
        );
        await sleep(0);

        const responding = answerOf(answering, { payload: patternOf(total) });

        if (initialCredit !== undefined) {
          core.receive(creditOf(1, initialCredit), 'a');
        }
        core.receive(cancelOf(1), 'a');
        core.receive(creditOf(1, total), 'a');

        await expect(responding).rejects.toBeInstanceOf(CancelError);
        expect(seen[0]?.signal.aborted).toBe(true);
        expect(piecesOf(sent)).toEqual([
          [EnvelopeKind.RESULT, 1, total, 28],
          ...(initialCredit === undefined ? [] : [[EnvelopeKind.CHUNK, 1, 28, 48]]),
        ]);
        expect(payloadOf(sent, 1)).toEqual(
          new Uint8Array(total).map((_, index) => {
            return index < (initialCredit === undefined ? 28 : 76) ? (index * 7 + 3) % 256 : 0;
          })
        );
        expect(reported).toEqual([]);
      }
    });

    test('keep a result going that its resolver failed behind, a second answer going nowhere, until the peer cancels it', async () => {
      const { port, reported, sent } = createPort();
      using core = createRouterCore(port, { limits });
      const answers: Promise<unknown>[] = [];

      // a resolver that answers with a transfer, answers again, then fails
      core.registerResolver(
        Object.assign(({ connectionHandle, header }: IRequestResolverProps<Handle>) => {
          answers.push(
            settledOf(core.respond({ payload: patternOf(150) }, { connectionHandle, header })),
            settledOf(core.respond({ payload: Uint8Array.of(1) }, { connectionHandle, header }))
          );

          return Promise.reject(new Error('failed behind its answer'));
        }, echo)
      );
      core.receive(requestOf(1), 'a');
      await sleep(0);
      core.receive(creditOf(1, 80), 'a');
      core.receive(cancelOf(1), 'a');
      core.receive(creditOf(1, 150), 'a');

      await expect(Promise.all(answers)).resolves.toEqual([expect.any(CancelError), undefined]);
      expect(piecesOf(sent)).toEqual([
        [EnvelopeKind.RESULT, 1, 150, 28],
        [EnvelopeKind.CHUNK, 1, 28, 48],
      ]);
      expect(codesOf(reported)).toEqual([['failed behind its answer', 'a']]);
    });

    test("an answer whose send panics fails as its transport's throw would, and its call id opens again", async () => {
      for (const message of [
        'the transport is closing',
        'the transport refused the result',
        'the transport breaks',
      ]) {
        const { port, reported, sent } = createPort();
        const seen: IRequestResolverProps<Handle>[] = [];
        let isRefusing = true;
        const refused = new Error(message);
        using core = createRouterCore(
          {
            ...port,
            // a transport that throws as it is handed the first answer
            send: (message, connectionHandle) => {
              if (isRefusing && message.data[1] === EnvelopeKind.RESULT) {
                isRefusing = false;

                throw refused;
              }

              return port.send(message, connectionHandle);
            },
          },
          { limits }
        );

        core.registerResolver(resolverOf(echo, seen));
        core.receive(
          requestOf(1, {
            payload: message === 'the transport is closing' ? new Uint8Array(0) : Uint8Array.of(1),
          }),
          'a'
        );
        await sleep(0);

        await expect(answerOf({ core, seen }, { payload: Uint8Array.of(1) })).rejects.toThrow(
          message
        );

        core.receive(
          requestOf(1, {
            payload: message === 'the transport is closing' ? new Uint8Array(0) : Uint8Array.of(2),
          }),
          'a'
        );
        await sleep(0);

        expect(
          seen.map(({ header }) => {
            return header.callId;
          })
        ).toEqual([1, 1]);
        await answerOf({ core, seen }, { index: 1, payload: Uint8Array.of(2) });
        expect(sent).toHaveLength(1);
        expect(sent[0]?.envelope).toMatchObject({
          kind: EnvelopeKind.RESULT,
          header: { callId: 1 },
          payload: Uint8Array.of(2),
        });
        expect(reported).toEqual([]);
      }
    });

    test('end a result whose chunk cannot go out, forgetting its call', async () => {
      for (const [total, credit, message] of [
        [150, 80, 'gone'],
        [100, 100, 'the transport refused the chunk'],
      ] as const) {
        const answering = createAnswering();
        using core = answering.core;
        const { control, reported, seen } = answering;

        core.receive(
          requestOf(1, { payload: total === 150 ? new Uint8Array(0) : Uint8Array.of(1) }),
          'a'
        );
        await sleep(0);

        const responding = answerOf(answering, { payload: patternOf(total) });

        const refused = new Error(message);

        control.sendErrors.set('a', refused);
        core.receive(creditOf(1, credit), 'a');

        await expect(responding).rejects.toBe(refused);

        // forgotten: a request on its call id is dispatched
        core.receive(
          requestOf(1, { payload: total === 150 ? new Uint8Array(0) : Uint8Array.of(2) }),
          'a'
        );
        await sleep(0);

        expect(seen).toHaveLength(2);
        expect(reported).toEqual([]);
        await expect(responding).rejects.toThrow(message);
      }
    });

    test('end a result whose opening cannot go out, forgetting its call', async () => {
      const answering = createAnswering();
      using core = answering.core;
      const { control, reported, seen, sent } = answering;
      const refused = new Error('the transport refused the opening');

      core.receive(requestOf(1, { payload: Uint8Array.of(1) }), 'a');
      await sleep(0);
      control.sendErrors.set('a', refused);

      await expect(answerOf(answering, { payload: patternOf(100) })).rejects.toBe(refused);
      expect(piecesOf(sent)).toEqual([[EnvelopeKind.RESULT, 1, 100, 28]]);

      // forgotten: a request on its call id is dispatched
      control.sendErrors.delete('a');
      core.receive(requestOf(1, { payload: Uint8Array.of(2) }), 'a');
      await sleep(0);

      expect(seen).toHaveLength(2);
      expect(reported).toEqual([]);
    });

    test('end a transfer it sends that no credit comes for: a request with a timeout, a result with a failure', async () => {
      const answering = createAnswering({ transferInactivityTimeout: 250 });
      using core = answering.core;
      const { clock, reported, seen, sent } = answering;
      let asking: Promise<unknown> = Promise.resolve();
      let responding: Promise<unknown> = Promise.resolve();

      core.receive(requestOf(1), 'a');
      await sleep(0);

      const { armed } = timersBy(clock, () => {
        asking = core.request(patternOf(200), { connectionHandle: 'a', options, procedure: echo });
        responding = answerOf(answering, { payload: patternOf(150) });
      });

      // the caller waits on its call's timer; nothing waits on the answer's
      expect(
        armed.map(({ delay, handle }) => {
          return [delay, hasRef(handle)];
        })
      ).toEqual([
        [250, true],
        [250, false],
      ]);

      clock.tick(250);

      await expect(asking).rejects.toMatchObject({
        message: 'no answer came in 250 milliseconds',
        name: 'TimeoutError',
        timeout: 250,
      });
      await expect(responding).rejects.toMatchObject({ code: ProtocolCode.TRANSFER_STALLED });
      await sleep(0);
      // its call forgotten, a request on its call id is dispatched
      core.receive(requestOf(1), 'a');
      await sleep(0);

      expect(seen).toHaveLength(2);
      expect(answersOf(sent).slice(2)).toEqual([
        ['a', EnvelopeKind.CANCEL, 2],
        ['a', 'failure', 1, ProtocolCode.TRANSFER_STALLED],
      ]);
      expect(reported).toEqual([]);
      const clientClock = createTestClock();
      const client = createPort({ failures: CLIENT_FAILURES });
      using requesting = createRouterCore(client.port, {
        clock: clientClock,
        limits: { ...limits, transferInactivityTimeout: 2_000 },
      });
      const request = requesting.request(patternOf(300), {
        connectionHandle: 'a',
        options: { timeout: Infinity },
        procedure: echo,
      });
      clientClock.tick(2_000);
      await expect(request).rejects.toMatchObject({
        message: 'no answer came in 2000 milliseconds',
        name: 'TimeoutError',
        timeout: 2_000,
      });
      await sleep(0);
      expect(answersOf(client.sent)).toEqual([
        ['a', EnvelopeKind.REQUEST, 1],
        ['a', EnvelopeKind.CANCEL, 1],
      ]);
      expect(client.reported).toEqual([]);

      const result = createAnswering({ transferInactivityTimeout: 2_000 });
      using answeringResult = result.core;
      answeringResult.receive(requestOf(1, { payload: Uint8Array.of(1) }), 'a');
      await sleep(0);
      const answer = answerOf(result, { payload: patternOf(300) });
      result.clock.tick(2_000);
      await expect(answer).rejects.toMatchObject({ code: ProtocolCode.TRANSFER_STALLED });
      await sleep(0);
      expect(
        result.sent.map(({ envelope }) => {
          return [envelope?.kind, envelope?.header.callId];
        })
      ).toEqual([
        [EnvelopeKind.RESULT, 1],
        [EnvelopeKind.FAILURE, 1],
      ]);
      expect(answersOf(result.sent).at(-1)).toEqual([
        'a',
        'failure',
        1,
        ProtocolCode.TRANSFER_STALLED,
      ]);
      answeringResult.receive(requestOf(1, { payload: Uint8Array.of(2) }), 'a');
      await sleep(0);
      expect(result.seen).toHaveLength(2);
      expect(result.reported).toEqual([]);
      expect(
        sent.map(({ envelope }) => {
          return [envelope?.kind, envelope?.header.callId];
        })
      ).toEqual([
        [EnvelopeKind.REQUEST, 2],
        [EnvelopeKind.RESULT, 1],
        [EnvelopeKind.CANCEL, 2],
        [EnvelopeKind.FAILURE, 1],
      ]);
    });

    test("refuse a transfer for a subscription's result, or on a call it never dispatched, before the side hears of it", async () => {
      const told: string[] = [];
      const { port, sent } = createPort({
        beforeAnswer: () => {
          told.push('told');

          return undefined;
        },
      });
      using core = createRouterCore(port, { limits });
      const seen: IRequestResolverProps<Handle>[] = [];

      core.registerResolver(resolverOf(echo, seen));
      core.receive(
        envelopeOf({
          header: {
            callId: 1,
            kind: EnvelopeKind.REQUEST,
            opensSubscription: true,
            procedureId: 1,
            serviceId: 2,
          },
          kind: EnvelopeKind.REQUEST,
          payload: new Uint8Array(0),
        }),
        'a'
      );
      await sleep(0);

      const subscribing = {
        connectionHandle: 'a',
        header: seen[0]?.header ?? headerOf(1),
      } as const;

      await expect(
        core.respond({ payload: new Uint8Array(37) }, subscribing)
      ).rejects.toMatchObject({
        code: ProtocolCode.PAYLOAD_TOO_LARGE,
        detail: "a subscription's result goes in one envelope, of 64 bytes at most",
      });
      await expect(
        core.respond(
          { payload: new Uint8Array(37) },
          { connectionHandle: 'a', header: headerOf(3) }
        )
      ).rejects.toBeInstanceOf(ProgrammerError);
      // in one envelope, it goes
      await core.respond({ payload: new Uint8Array(36) }, subscribing);

      expect(told).toEqual(['told']);
      expect(piecesOf(sent)).toEqual([[EnvelopeKind.RESULT, 1, undefined, 36]]);

      const rejected = createPort();
      using rejectedCore = createRouterCore(rejected.port, { limits });
      const rejectedSeen: IRequestResolverProps<Handle>[] = [];
      rejectedCore.registerResolver(resolverOf(echo, rejectedSeen));
      rejectedCore.receive(
        requestOf(1, { opensSubscription: true, payload: Uint8Array.of(1) }),
        'a'
      );
      await sleep(0);
      await expect(
        rejectedCore.respond({ payload: patternOf(100) }, rejectedSeen[0]!)
      ).rejects.toMatchObject({ code: ProtocolCode.PAYLOAD_TOO_LARGE });
      await expect(
        rejectedCore.respond(
          { payload: patternOf(100) },
          { connectionHandle: 'a', header: headerOf(3) }
        )
      ).rejects.toBeInstanceOf(ProgrammerError);
      expect(rejected.sent).toEqual([]);
    });

    test("announce a session on a result's opening, which leaves room for it within its envelope", async () => {
      const answering = createAnswering();
      using core = answering.core;
      const { control, sent, sizes } = answering;

      control.sessionTokenOf = () => {
        return TOKEN;
      };
      core.receive(requestOf(1), 'a');
      await sleep(0);

      const responding = answerOf(answering, { payload: patternOf(100) });

      core.receive(creditOf(1, 100), 'a');
      await responding;

      expect(sizes).toEqual([64, 64, 40]);
      expect(sent[0]?.envelope?.kind === EnvelopeKind.RESULT && sent[0].envelope.header).toEqual({
        callId: 1,
        credential: OPAQUE,
        kind: EnvelopeKind.RESULT,
        total: 100,
      });
    });

    // spec 12.10
    test('ends the transfers it sends on a connection that goes, and on a router disposed, sending nothing more', async () => {
      const answering = createAnswering();
      using core = answering.core;
      const { reported, sent } = answering;
      const asking = settledOf(
        core.request(patternOf(200), { connectionHandle: 'b', options, procedure: echo })
      );

      core.receive(requestOf(1), 'a');
      await sleep(0);

      const responding = settledOf(answerOf(answering, { payload: patternOf(150) }));

      core.rejectPending('gone', 'a');
      core.receive(creditOf(1, 150), 'a');

      expect(await responding).toBeInstanceOf(DisconnectError);

      core[Symbol.dispose]();
      core.receive(creditOf(2, 200), 'b');

      expect(await asking).toBeInstanceOf(DisconnectError);
      expect(piecesOf(sent)).toEqual([
        [EnvelopeKind.REQUEST, 2, 200, 44],
        [EnvelopeKind.RESULT, 1, 150, 28],
      ]);
      expect(reported).toEqual([]);

      for (const dispose of [false, true]) {
        const other = createPort({ failures: CLIENT_FAILURES });
        const otherCore = createRouterCore(other.port, { limits });
        const asked = settledOf(
          otherCore.request(patternOf(300), {
            connectionHandle: 'a',
            procedure: echo,
            options: { timeout: 5_000 },
          })
        );
        if (dispose) {
          otherCore[Symbol.dispose]();
        } else {
          otherCore.rejectPending('the connection closed', 'a');
        }
        expect(await asked).toBeInstanceOf(DisconnectError);
        otherCore.receive(creditOf(1, 300), 'a');
        expect(piecesOf(other.sent)).toEqual([[EnvelopeKind.REQUEST, 1, 300, 44]]);
        otherCore[Symbol.dispose]();
      }
    });
  });

  test.describe('its metrics', () => {
    const answered = lineOf('server', '2/echo');

    // debugging 9.2 and 9.4.21
    test('count a call answered whose answer its transport throws on as an error, and one its transport rejects once it has it as answered', async () => {
      const registry = createMetricsRegistry() as IMetricsRegistryInternal;
      const metrics = registry.attach();
      const refusal = { isThrown: true };
      const { port } = createPort({
        send: () => {
          if (refusal.isThrown) {
            throw new Error('this transport refuses, as it is handed it');
          }

          return Promise.reject(new Error('this transport refuses, once it has it'));
        },
      });
      using core = createRouterCore(port, { clock: createTestClock(), metrics });
      const answers: Promise<unknown>[] = [];

      core.registerResolver(
        Object.assign((props: IRequestResolverProps<Handle>) => {
          answers.push(core.respond({ payload: new Uint8Array(0) }, props).catch(noop));

          return Promise.resolve();
        }, echo)
      );

      core.receive(requestOf(1), 'a');
      await Promise.all(answers);

      refusal.isThrown = false;
      core.receive(requestOf(3), 'a');
      await Promise.all(answers);

      expect(countedOf(registry)).toEqual([
        answered('handled_total{rpc_status_code="OK"} 1'),
        answered('handled_total{error_type="error",rpc_status_code="error"} 1'),
        answered('started_total{} 2'),
        answered('duration_seconds_count{rpc_status_code="OK"} 1'),
        answered('duration_seconds_count{error_type="error",rpc_status_code="error"} 1'),
      ]);
    });

    // debugging 3.3, 3.4 and 3.5
    test('read the monotonic clock twice more for a counted call than for one counted nothing, once at each of its gates, and the wall clock never', async () => {
      // the readings of each kind a call answered, then a call made, take
      const readingsOf = async (isCounted: boolean): Promise<number[][]> => {
        const clock = createTestClock();
        const { port } = createPort();
        const metrics = isCounted
          ? (createMetricsRegistry() as IMetricsRegistryInternal).attach()
          : undefined;
        using core = createRouterCore(port, { clock, metrics });
        const read = () => {
          return [clock.readings.monotonic, clock.readings.wall];
        };
        const since = (from: number[], to: number[]) => {
          return to.map((reading, index) => {
            return reading - (from[index] ?? 0);
          });
        };

        core.registerResolver(
          Object.assign((props: IRequestResolverProps<Handle>) => {
            return core.respond({ payload: new Uint8Array(0) }, props);
          }, echo)
        );

        // a call answered, then a call made
        const before = read();

        core.receive(requestOf(1), 'a');
        await sleep(0);

        const between = read();
        const asking = core.request(new Uint8Array(0), {
          connectionHandle: 'a',
          options,
          procedure: echo,
          series: metrics?.declareRequester(echo),
        });

        core.receive(resultOf(2), 'a');
        await asking;

        return [since(before, between), since(between, read())];
      };
      const uncounted = await readingsOf(false);
      expect(uncounted).toEqual([
        [0, 0],
        [0, 0],
      ]);

      // * two more of the monotonic clock, and not one more of the wall clock (spec/debugging.md 3.3)
      expect(await readingsOf(true)).toEqual(
        uncounted.map(([monotonic = 0, wall = 0]) => {
          return [monotonic + 2, wall];
        })
      );
    });

    test('counts an unreadable request once when its refusal transport throws or rejects', async () => {
      for (const isThrown of [true, false]) {
        const registry = createMetricsRegistry() as IMetricsRegistryInternal;
        const { port, reported, sent } = createPort();
        const failure = new Error('the refusal transport failed');
        const failed = Promise.withResolvers<void>();
        const send = port.send;
        const report = port.report;

        port.send = (message, connectionHandle) => {
          if (isThrown) {
            throw failure;
          }

          return send(message, connectionHandle).then(() => {
            throw failure;
          });
        };
        port.report = (reason, connectionHandle) => {
          report(reason, connectionHandle);

          if (reason === failure) {
            failed.resolve();
          }
        };
        using core = createRouterCore(port, {
          clock: createTestClock(),
          metrics: registry.attach(),
        });
        // * a readable prefix names the call; its request header has no procedure fields.
        const unreadable = fromHexadecimal('A1 10 00 02 00 00 00 01');

        core.receive(unreadable, 'a');
        await failed.promise;
        expect(sent).toHaveLength(isThrown ? 0 : 1);
        expect(
          reported.filter(([reason]) => {
            return reason === failure;
          })
        ).toEqual([[failure, 'a']]);
        expect(core.gauges().counts['answeringCalls']).toBe(0);

        port.send = send;
        core.receive(unreadable, 'a');
        expect(sent).toHaveLength(isThrown ? 1 : 2);
        expect(sent.at(-1)?.envelope).toMatchObject({
          failure: {
            code: ProtocolCode.ENVELOPE_MALFORMED,
            detail: 'a 0x10 header of flags 0x00 is 12 bytes, not 8 of 8',
            scope: FailureScope.PROTOCOL,
          },
          header: { callId: 1, kind: EnvelopeKind.FAILURE },
        });
        expect(core.gauges().counts['answeringCalls']).toBe(0);
        expect(countedOf(registry)).toEqual([
          `bead_server_call_handled_total{rpc_method="_OTHER",rpc_status_code="ENVELOPE_MALFORMED"} ${isThrown ? '1' : '2'}`,
          ...(isThrown
            ? [
                'bead_server_call_handled_total{rpc_method="_OTHER",error_type="error",rpc_status_code="error"} 1',
              ]
            : []),
          'bead_server_call_started_total{rpc_method="_OTHER"} 2',
          `rpc_server_call_duration_seconds_count{rpc_system_name="bead",rpc_method="_OTHER",rpc_status_code="ENVELOPE_MALFORMED"} ${isThrown ? '1' : '2'}`,
          ...(isThrown
            ? [
                'rpc_server_call_duration_seconds_count{rpc_system_name="bead",rpc_method="_OTHER",error_type="error",rpc_status_code="error"} 1',
              ]
            : []),
        ]);
      }
    });

    test('count a call that carries no series under _OTHER, and a router given no registry counts nothing', async () => {
      const registry = createMetricsRegistry() as IMetricsRegistryInternal;
      const metrics = registry.attach();
      using counted = createRouterCore(createPort().port, { clock: createTestClock(), metrics });
      using uncounted = createRouterCore(createPort().port, { clock: createTestClock() });

      // a router given none declares nothing of what it registers
      expect(uncounted.registerResolver(resolverOf(echo))).toBeUndefined();

      // a call that carries none counts under _OTHER; a router given none counts nothing, not even
      // into the series another router's registry gave
      void counted
        .request(new Uint8Array(0), { connectionHandle: 'a', options, procedure: echo })
        .catch(noop);
      void uncounted
        .request(new Uint8Array(0), {
          connectionHandle: 'a',
          options,
          procedure: echo,
          series: metrics.declareRequester(echo),
        })
        .catch(noop);
      await sleep(0);

      expect(countedOf(registry)).toEqual([
        'bead_client_call_started_total{rpc_method="_OTHER"} 1',
      ]);
    });
  });

  test.describe('between two cores', () => {
    // spec 15.12.17; decision 0046
    test('a result sent as a transfer completes while its credits come on a paused connection', async () => {
      const small = { chunkBytes: 1_024, maximumEnvelopeBytes: 1_024, windowBytes: 2_048 };
      const result = patternOf(10_240);
      // * each envelope pauses its connection at a bound of 1, and the release never waits on the
      // peer: the next task's
      const loop = createLoopback({ intake: { maximumUntakenEnvelopes: 1 }, limits: small });

      loop.server.registerResolver(
        Object.assign((props: IRequestResolverProps<'a'>) => {
          return loop.server.respond({ payload: result }, props);
        }, echo)
      );

      const asking = loop.client.request(patternOf(16), {
        connectionHandle: 'server',
        options,
        procedure: echo,
      });

      await loop.flush();

      const credits = loop.taken.server.filter(({ kind }) => {
        return kind === EnvelopeKind.CREDIT;
      });

      expect(digestOf((await asking).payload)).toBe(digestOf(result));
      expect(credits.length).toBeGreaterThan(1);
      expect(
        credits.every(({ isPaused }) => {
          return isPaused;
        })
      ).toBe(true);
      expect([loop.recorded.client.reported, loop.recorded.server.reported]).toEqual([[], []]);

      loop.client[Symbol.dispose]();
      loop.server[Symbol.dispose]();
    });

    test('carry a request, its result and a command as transfers, their chunks and credits shuffled and doubled', async () => {
      const small = { chunkBytes: 1_024, maximumEnvelopeBytes: 1_024, windowBytes: 8_192 };
      const ping: IProcedure = { ...echo, procedureId: 2, procedureName: 'ping' };
      const [request, result, command] = [1, 2, 3].map((index) => {
        return patternOf(102_400 + index);
      }) as [Uint8Array, Uint8Array, Uint8Array];
      // one envelope: the command's call ends as soon as it is answered, with copies of its chunks
      // still on their way
      const answer = patternOf(64);

      for (const seed of [undefined, 1, 2, 3, 4, 5]) {
        const loop = createLoopback({ limits: small, seed });
        const heard: string[] = [];

        // each side answers what it is asked with a payload of its own
        loop.server.registerResolver(
          Object.assign((props: IRequestResolverProps<'a'>) => {
            heard.push(`server ${digestOf(props.payload)}`);

            return loop.server.respond({ payload: result }, props);
          }, echo)
        );
        loop.client.registerResolver(
          Object.assign((props: IRequestResolverProps<'server'>) => {
            heard.push(`client ${digestOf(props.payload)}`);

            return loop.client.respond({ payload: answer }, props);
          }, ping)
        );

        const asking = loop.client.request(request, {
          connectionHandle: 'server',
          options,
          procedure: echo,
        });

        await loop.flush();

        const commanding = loop.server.request(command, {
          connectionHandle: 'a',
          options,
          procedure: ping,
        });

        await loop.flush();

        const label = `seed ${String(seed)}`;
        const credits = (sent: number[]) => {
          return sent.filter((kind) => {
            return kind === EnvelopeKind.CREDIT;
          }).length;
        };

        expect(digestOf((await asking).payload), label).toBe(digestOf(result));
        expect(digestOf((await commanding).payload), label).toBe(digestOf(answer));
        // each resolver called once, with every byte
        expect(heard, label).toEqual([
          `server ${digestOf(request)}`,
          `client ${digestOf(command)}`,
        ]);
        expect(Math.max(...loop.sizes), label).toBeLessThanOrEqual(1_024);
        expect(credits(loop.recorded.client.sent), label).toBeGreaterThan(1);
        expect(credits(loop.recorded.server.sent), label).toBeGreaterThan(1);
        // late copies of the chunks and credits are dropped in silence
        expect([loop.recorded.client.reported, loop.recorded.server.reported], label).toEqual([
          [],
          [],
        ]);

        const { delivered, sent } = loop.traffic;
        const orderly = (queued: typeof sent) => {
          return queued.flatMap(({ bytes, isLoose }) => {
            return isLoose ? [] : [bytes];
          });
        };
        // a chunk handed over after one further on in the same call, one way
        const isShuffled = delivered.some(({ bytes, to }, index) => {
          const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

          return (
            bytes[1] === EnvelopeKind.CHUNK &&
            delivered.slice(0, index).some((earlier) => {
              const before = new DataView(
                earlier.bytes.buffer,
                earlier.bytes.byteOffset,
                earlier.bytes.byteLength
              );

              return (
                earlier.to === to &&
                earlier.bytes[1] === EnvelopeKind.CHUNK &&
                before.getUint32(4) === view.getUint32(4) &&
                before.getUint32(12) > view.getUint32(12)
              );
            })
          );
        });

        // every other kind in order, and once, whatever the seed
        expect(orderly(delivered), label).toEqual(orderly(sent));
        expect([delivered.length > sent.length, isShuffled], label).toEqual(
          seed === undefined ? [false, false] : [true, true]
        );

        loop.client[Symbol.dispose]();
        loop.server[Symbol.dispose]();
      }
    });
  });
});

// The linked cores share a clock; each send reaches its peer in a microtask.
const createCoreLink = (lastCallId?: number) => {
  const clock = createTestClock();
  const callIds: number[] = [];
  const received: Uint8Array[] = [];
  const reported: Error[] = [];
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const ids = { echo: 1, fail: 2, slow: 3, cancellations: 4 };
  type Name = keyof typeof ids;
  const procedureOf = (name: Name): IProcedure => {
    return { serviceId: 1, procedureId: ids[name], procedureName: name, serviceRevision: 1 };
  };
  const common = {
    activity: noop,
    isTracing: () => {
      return false;
    },
    pause: noop,
    report: (error: Error) => {
      reported.push(error);
    },
    resume: noop,
    trace: noop,
  };
  const client: IRouterCore<'server'> = createRouterCore(
    {
      ...common,
      failures: CLIENT_FAILURES,
      send: ({ data }) => {
        queueMicrotask(() => {
          received.push(data);
          server.receive(data, 'a');
        });
        return Promise.resolve();
      },
    },
    { clock, lastCallId }
  );
  const server: IRouterCore<'a'> = createRouterCore(
    {
      ...common,
      failures: SERVER_FAILURES,
      send: ({ data }) => {
        queueMicrotask(() => {
          client.receive(data, 'server');
        });
        return Promise.resolve();
      },
    },
    { clock }
  );
  let cancellations = 0;

  for (const name of Object.keys(ids) as Name[]) {
    server.registerResolver(
      Object.assign(async (props: IRequestResolverProps<'a'>) => {
        if (name === 'slow') {
          await new Promise<void>((resolve) => {
            props.signal.addEventListener(
              'abort',
              () => {
                cancellations += 1;
                resolve();
              },
              { once: true }
            );
          });
          return;
        }

        if (name === 'fail') {
          await server.respond(
            {
              failure: {
                code: 7,
                scope: FailureScope.APPLICATION,
                detail: 'this procedure fails, on purpose',
              },
            },
            props
          );
          return;
        }

        await server.respond(
          {
            payload:
              name === 'cancellations' ? encoder.encode(String(cancellations)) : props.payload,
          },
          props
        );
      }, procedureOf(name))
    );
  }

  const call = (
    name: Name,
    given?: {
      payload?: Uint8Array;
      timeout?: number;
      signal?: AbortSignal;
      maximumPayloadBytes?: number;
    }
  ) => {
    return client.request(
      given?.payload ?? encoder.encode(name === 'slow' ? '{"milliseconds":3600000}' : 'null'),
      {
        connectionHandle: 'server',
        onCallId: (callId) => {
          callIds.push(callId);
        },
        options: { timeout: given?.timeout ?? 5_000, signal: given?.signal },
        procedure: { ...procedureOf(name), maximumPayloadBytes: given?.maximumPayloadBytes },
      }
    );
  };

  return {
    call,
    callIds,
    client,
    clock,
    received,
    reported,
    textOf: (bytes: Uint8Array) => {
      return decoder.decode(bytes);
    },
    [Symbol.dispose]: () => {
      client[Symbol.dispose]();
      server[Symbol.dispose]();
    },
  };
};

test.describe('a linked client and server core', () => {
  test('requests and resolves with the result', async () => {
    using link = createCoreLink();
    const payload = new TextEncoder().encode('{"a":1}');
    const result = await link.call('echo', { payload });

    expect(result.payload).toEqual(payload);
    expect(result.header.callId).toBe(1);
    expect(link.reported).toEqual([]);
  });

  test('throws the failure the peer answered with, saying it raised it', async () => {
    using link = createCoreLink();
    const failure = await link.call('fail').catch((reason: unknown) => {
      return reason;
    });

    expect(failure).toBeInstanceOf(FailureError);
    expect(failure).toMatchObject({
      code: 7,
      scope: FailureScope.APPLICATION,
      origin: 'peer',
      side: 'server',
      procedureAddress: { serviceId: 1, procedureId: 2 },
      detail: 'this procedure fails, on purpose',
      message:
        'server application failure 7 (service 1, procedure 2): this procedure fails, on purpose',
    });
  });

  test('times out, cancels its call and reserves its call id as long as it was given', async () => {
    using link = createCoreLink(3);
    const slow = link.call('slow', { timeout: 1_000 });
    const timedOut = expect(slow).rejects.toBeInstanceOf(TimeoutError);

    await sleep(0);
    await link.clock.tickAsync(1_000);
    await timedOut;
    expect(link.textOf((await link.call('cancellations')).payload)).toBe('1');
    await link.call('echo');
    expect(link.callIds).toEqual([1, 3, 3]);
    await link.clock.tickAsync(1_000);
    await link.call('echo');
    expect(link.callIds).toEqual([1, 3, 3, 1]);
  });

  test('cancels its call once its token is cancelled after it went out', async () => {
    using link = createCoreLink();
    const cancelling = new AbortController();
    const slow = link.call('slow', { signal: cancelling.signal });
    const cancelled = expect(slow).rejects.toBeInstanceOf(CancelError);

    await sleep(0);
    cancelling.abort();
    await cancelled;
    expect(link.callIds).toEqual([1]);
    expect(link.textOf((await link.call('cancellations')).payload)).toBe('1');
  });

  test('draws nothing for a token cancelled already', async () => {
    using link = createCoreLink();

    await expect(link.call('echo', { signal: AbortSignal.abort() })).rejects.toBeInstanceOf(
      CancelError
    );
    expect(link.callIds).toEqual([]);
    expect(link.received).toEqual([]);
  });

  test('is CAPACITY_EXCEEDED once every call id is in use', async () => {
    using link = createCoreLink(1);
    const slow = link.call('slow');
    const stopped = expect(slow).rejects.toBeInstanceOf(DisconnectError);

    await expect(link.call('echo')).rejects.toMatchObject({
      code: ProtocolCode.CAPACITY_EXCEEDED,
      origin: 'local',
    });
    link[Symbol.dispose]();
    await stopped;
  });

  test('rejects what waits on a connection that closed', async () => {
    using link = createCoreLink();
    const slow = link.call('slow');
    const stopped = expect(slow).rejects.toThrow(
      new DisconnectError('the connection closed before the answer')
    );

    link.client.rejectPending('the connection closed before the answer', 'server');
    await stopped;
  });

  test('rejects what waits once disposed and sends nothing more', async () => {
    using link = createCoreLink();
    const slow = link.call('slow');
    const stopped = expect(slow).rejects.toBeInstanceOf(DisconnectError);

    await sleep(0);
    link.client[Symbol.dispose]();
    await stopped;
    const received = link.received.length;

    await expect(link.call('echo')).rejects.toBeInstanceOf(DisconnectError);
    await sleep(0);
    expect(link.received).toHaveLength(received);
  });

  test("refuses a payload past its procedure's limit before it sends or tells its call id", async () => {
    using link = createCoreLink();

    await expect(
      link.call('echo', { payload: new TextEncoder().encode('"too long"'), maximumPayloadBytes: 4 })
    ).rejects.toMatchObject({ code: ProtocolCode.PAYLOAD_TOO_LARGE });
    expect(link.callIds).toEqual([]);
    await sleep(0);
    expect(link.received).toEqual([]);
  });
});

test('sends nothing of a call whose timer its clock cannot arm, no request and no cancel', async () => {
  for (const size of [8, 200]) {
    const clock = createTestClock();
    const broken = new Error('the call timer broke');
    const { port, sent } = createPort();

    clock.setTimeout = () => {
      throw broken;
    };
    using core = createRouterCore(port, {
      clock,
      limits: { ...limits, transferInactivityTimeout: 30_000 },
    });
    const call = core.request(new Uint8Array(size).fill(7), {
      connectionHandle: 'a',
      options: { timeout: 60_000 },
      procedure: echo,
    });

    await expect(call).rejects.toBe(broken);
    await sleep(0);
    expect(sent).toEqual([]);
  }
});

test("holds a duration in whole microseconds, its fraction dropped, a TimeSpan's ticks over 10", async () => {
  const registry = createMetricsRegistry() as IMetricsRegistryInternal;
  const metrics = registry.attach();
  const series = metrics.declareRequester(echo);
  const { port, reported } = createPort({ failures: CLIENT_FAILURES });
  const time = createTestClock();
  let instant = 0;
  const clock = {
    ...time,
    performance: {
      now: () => {
        return instant;
      },
    },
  };
  using core = createRouterCore(port, { clock, metrics });

  // * each tick is 100 ns: 1.9 us, then 30.6 ms
  for (const [callId, ticks] of [
    [1, 19],
    [3, 306_000],
  ] as const) {
    const asking = core.request(Uint8Array.of(0), {
      connectionHandle: 'a',
      procedure: echo,
      options,
      series,
    });

    instant += ticks / 10_000;
    core.receive(resultOf(callId), 'a');
    await asking;
  }

  const samples = registry.exposition().text.split('\n');

  expect(samples).toContain(
    'rpc_client_call_duration_seconds_sum{rpc_system_name="bead",rpc_method="2/echo",rpc_status_code="OK"} 0.030601'
  );
  expect(samples).toContain(
    'rpc_client_call_duration_seconds_bucket{rpc_system_name="bead",rpc_method="2/echo",rpc_status_code="OK",le="0.0001"} 1'
  );
  expect(reported).toEqual([]);
});
