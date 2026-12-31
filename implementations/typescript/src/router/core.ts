// ── Router core ───────────────────────────────────────────────────────────────

// dependencies

import { PLATFORM_CLOCK, type TimeoutId } from '../runtime/clock';
import { clientAddressTextOf, heldClientAddressOf } from '../transport/client-address';
import { byteCountOf, CancelError, ProgrammerError, toError } from '../transport/errors';
import { mergeGauges } from '../transport/gauges';
import { noop } from '../runtime/noop';
import type { ClientAddress, Data, ITransportMessage } from '../transport/types';
import { writtenOf } from '../runtime/written-of';
import { toldOfAdmission } from '../credentials/admission';
import { createAnsweringCalls } from './answering-calls';
import { credentialSchemesDetailOf, handedHeaderOf } from '../credentials/call-session';
import { CredentialScheme, EnvelopeKind, EnvelopeLayout } from '../envelope/constants';
import { bytesOf, readEnvelope, writeFailure } from '../envelope/envelope';
import { CapacityError, DisconnectError, FailureError, redactHeader } from '../failures/errors';
import { readPrefix } from '../envelope/header';
import { sideOfCallId } from '../envelope/identifiers';
import { checkDeclaration } from '../service/identity';
import {
  CallEnding,
  endingOf,
  type IResolverSeries,
  microsecondsOf,
} from '../debug/metrics-registry';
import { type ChunkEnvelope, createPayloadPlacement, isPayloadLimit } from './payload-placement';
import { createIntake } from './intake';
import { createJournal } from '../runtime/journal';
import { intakeLimitsOf } from './intake-limits';
import { createProcedureMap } from './procedure-map';
import { createReceivingTransfers, type IReceiving } from './receiving-transfers';
import { limitsOf } from './limits';
import { createRouterRequester } from './requester';
import { createRouterWriter, DISPOSED } from './writer';
import { PROTOCOL_SERVICE } from '../envelope/authenticate';
import { createSendingTransfers } from './sending-transfers';
import { createCallSignals } from './call-signals';
import { createTelling } from './telling';
import { ChunkOutcome, type IChunk, type IOutgoingTransfer } from './transfer';
import type {
  AccessRefusalStage,
  CallId,
  Credential,
  Envelope,
  IAdmissionRequest,
  ICallAddress,
  ICallSession,
  ICredentialRefused,
  IEnvelopePrefix,
  IDestinationHandler,
  IFailure,
  IHandedRequestHeader,
  IProcedureAddress,
  IRequestHandler,
  IRequestResolver,
  IRequestResolverProps,
  IResultHeader,
  IRouterCore,
  IRouterCoreOptions,
  IRouterCorePort,
  IRouterFailures,
  ISessionRequest,
  ITransportCarried,
  OutgoingEnvelope,
  RouterAnswer,
  RouterSide,
  SessionCameIn,
  SessionOf,
} from './types';

// interfaces

/**
 * A request of the peer's as this side dispatches it: its connection, its call's header — a
 * procedure's made, its `JWT`'s scheme alone; a destination's as it came — its controller, and the
 * call's session once its credential resolved.
 */
interface IDispatched<Handle extends string> {
  clientAddress?: ClientAddress | undefined;
  connectionHandle: Handle;
  controller: AbortController;
  header: IHandedRequestHeader;
  session?: ICallSession | undefined;
}

/**
 * A request routed to its handler, with its payload as it came: a transfer's opening, for one, and
 * the bytes of its payload that opening carries as its sender places them, by its header as it
 * came.
 */
interface IRouted<Handle extends string> {
  readonly dispatched: IDispatched<Handle>;
  readonly openingBytes: number | undefined;
  readonly payload: Uint8Array;
  readonly resolver: IRequestHandler<Handle>;
}

/**
 * A request whose payload comes in a transfer: as it is dispatched once whole, to its resolver, and
 * the end of the credit its transfer granted so far.
 */
interface IRequestReceiving<Handle extends string> {
  readonly creditEnd: number;
  readonly dispatched: IDispatched<Handle>;
  readonly resolver: IRequestHandler<Handle>;
  readonly transfer: IReceiving<Handle>;
}

/** A resolver registered, and the series its calls count into when the router counts. */
interface IRegistered<Handle extends string> {
  readonly resolver: IRequestResolver<Handle>;
  readonly series: IResolverSeries | undefined;
}

// constants

// SESSION_REQUIRED's details at a credential's resolution, which the spec states: one came and did
// not hold, or none came
const CREDENTIAL_NOT_HELD = 'the credential does not hold';
const NO_CREDENTIAL = 'no credential came';

// the schemes a destination's handler that forwards credentials unresolved takes: every one the
// protocol names
const FORWARDED_SCHEMES: ReadonlySet<number> = new Set([
  CredentialScheme.OPAQUE,
  CredentialScheme.JWT,
  CredentialScheme.ELSEWHERE,
]);

// helpers

/**
 * `reason` as the failure it is, or as an envelope malformed in a way the codec did not name, its
 * words for the side's report alone (spec 9.0).
 */
const failureOf = (reason: unknown, failures: Pick<IRouterFailures, 'envelopeMalformed'>) => {
  return reason instanceof FailureError
    ? reason
    : new FailureError(
        // ! a detail of the side's own words: the codec's, for the side's report alone (spec 9.0)
        { ...failures.envelopeMalformed, detail: toError(reason).message },
        { cause: reason }
      );
};

/** Whether every byte of a transfer came. */
const isWhole = ({ incoming }: IReceiving<string>): boolean => {
  return incoming.contiguous === incoming.total;
};

/** Whether what a credential resolved to is its refusal, and why. */
const isRefused = (
  resolved: ICallSession | ICredentialRefused | undefined
): resolved is ICredentialRefused => {
  return typeof (resolved as Partial<ICredentialRefused> | undefined)?.refused === 'string';
};

/** Whether `failure` is of the admission's block, 32 to 47, the protocol's (spec 8.1). */
const isAdmissionCode = ({ code, scope }: IFailure): boolean => {
  return scope === 0 && code >= 32 && code <= 47;
};

/** Whether `value` is a promise, or anything that settles as one. */
const isThenable = (value: unknown): value is PromiseLike<unknown> => {
  return typeof (value as { then?: unknown } | undefined)?.then === 'function';
};

/** Whether a request presenting `credential` resolves in a later turn: a `JWT` or an `ELSEWHERE`. */
const resolvesLater = (credential: Credential | undefined): boolean => {
  return (
    credential?.scheme === CredentialScheme.JWT || credential?.scheme === CredentialScheme.ELSEWHERE
  );
};

/**
 * A destination's handler as the core hands it a request: with what the request came with — its
 * header as it came, what its transport carried — which its call keeps for it alone (spec 14.2).
 */
const carryingOf = <Handle extends string>(
  handler: IDestinationHandler<Handle>,
  carried: ITransportCarried
): IRequestHandler<Handle> => {
  return Object.assign(
    (props: IRequestResolverProps<Handle>) => {
      return handler({ ...props, ...carried });
    },
    {
      ...(handler.admit === undefined
        ? {}
        : {
            admit: (request: IAdmissionRequest<Handle>) => {
              return handler.admit?.({ ...request, ...carried });
            },
          }),
      maximumPayloadBytes: handler.maximumPayloadBytes,
    }
  );
};

/** `message` as a transport hands it on: an envelope alone carried nothing beside it. */
const messageOf = (message: Data | ITransportMessage): ITransportMessage => {
  return typeof message === 'object' &&
    !ArrayBuffer.isView(message) &&
    !(message instanceof ArrayBuffer) &&
    'data' in message
    ? message
    : { data: message };
};

/** The side at the other end of a connection. */
const peerOf = (side: RouterSide): RouterSide => {
  return side === 'client' ? 'server' : 'client';
};

// definition

/**
 * What both sides of a router do alike: write what goes out, take what comes in — read, checked,
 * traced, then dispatched by kind — pair each result and failure with its request by call id, send
 * a payload too large for one envelope as a transfer and put together one that comes as a transfer,
 * and hand each request to the resolver registered for it. What sets a side apart is its `port`:
 * its failures, how it sends, the session its answers announce, the call ids it holds, what it does
 * with a notification, and what an answer does first.
 */
export const createRouterCore = <Handle extends string>(
  port: IRouterCorePort<Handle>,
  options?: IRouterCoreOptions
): IRouterCore<Handle> => {
  const { failures } = port;
  // * read once, as the core is built: a port that names no procedures is never asked (spec 9.11)
  const takesProcedure = port.takesProcedure?.bind(port);
  const clock = options?.clock ?? PLATFORM_CLOCK;
  const metrics = options?.metrics;
  const limits = limitsOf(options?.limits);
  const placement = createPayloadPlacement(failures, limits);
  const {
    chunkEnvelopeOf,
    openingBytesOf,
    payloadBytesPerChunk,
    payloadLimitOf,
    tooLargeOf,
    transferOf,
    wholeBytes,
  } = placement;
  // a timer the clock refused, of what goes on without it or ends for want of it (decision 0011)
  const onUnarmed = (reason: unknown, connectionHandle: Handle): void => {
    heard(() => {
      port.report(toError(reason), connectionHandle);
    });
  };
  const receivings = createReceivingTransfers<Handle>({
    clock,
    failures,
    limits,
    onUnarmed,
    payloadBytesPerChunk,
    sendCredit: ({ callId, connectionHandle }, creditEnd) => {
      sendReporting(
        { header: { callId, creditEnd, kind: EnvelopeKind.CREDIT }, kind: EnvelopeKind.CREDIT },
        connectionHandle
      );
    },
  });
  const sendings = createSendingTransfers<Handle>();
  const answeringCalls = createAnsweringCalls<Handle, IRequestReceiving<Handle>>({
    clock,
    limits,
    // a transfer whose call's resolver outlives the call keeps its place until that resolver
    // settles (spec 12.3)
    onOutlive: ({ transfer }) => {
      receivings.outlive(transfer);
    },
    onRemove: ({ transfer }) => {
      receivings.close(transfer);
    },
    onSettle: ({ transfer }) => {
      receivings.settle(transfer);
    },
    onUnarmed,
  });
  // * what each connection's transport handed within this task, paused past a bound and resumed in
  // the next, whatever a turn threw; what the port throws as it pauses or resumes is reported
  // (spec 15.12; decision 0046)
  const paced = (connectionHandle: Handle, isPaused: boolean): void => {
    try {
      if (isPaused) {
        port.pause(connectionHandle);
      } else {
        port.resume(connectionHandle);
      }
    } catch (reason) {
      heard(() => {
        port.report(toError(reason), connectionHandle);
      });
    }
  };
  const intake = createIntake<Handle>(
    {
      pause: (connectionHandle) => {
        paced(connectionHandle, true);
      },
      resume: (connectionHandle) => {
        paced(connectionHandle, false);
      },
    },
    intakeLimitsOf(options?.intake)
  );
  // ! its port's listeners this core calls run within the telling it shares with its router: what
  // one hands this core back is taken in a later turn, behind what came before it (spec 9.0)
  const telling = options?.telling ?? createTelling();
  const callSignals = options?.callSignals ?? createCallSignals();
  const heard = <Value>(listener: () => Value): Value => {
    return telling.heard(listener);
  };
  // what the writer tells the side, heard as this core's listeners are; the rest asked of the
  // port as it stands
  const writer = createRouterWriter<Handle>(
    {
      failures,

      isTracing: () => {
        return port.isTracing();
      },
      report: (error, connectionHandle) => {
        heard(() => {
          port.report(error, connectionHandle);
        });
      },
      send: (message, connectionHandle) => {
        return port.send(message, connectionHandle);
      },
      // none given, none announced: a side without it announces no session
      sessionTokenOf: (connectionHandle) => {
        return heard(() => {
          return port.sessionTokenOf?.(connectionHandle);
        });
      },
      trace: (direction, envelope) => {
        heard(() => {
          port.trace(direction, envelope);
        });
      },
    },
    {
      isDisposed: () => {
        return isDisposed;
      },
      limits,
      tooLargeOf,
    }
  );
  const { deliver, sendReporting } = writer;
  // the credential schemes this side takes, OPAQUE always, and the detail that names them
  const schemesTaken: ReadonlySet<number> = new Set([
    CredentialScheme.OPAQUE,
    ...(port.credentialSchemes ?? []),
  ]);
  const unsupported = {
    ...failures.credentialUnsupported,
    detail: credentialSchemesDetailOf(schemesTaken),
  };
  const unforwarded = {
    ...failures.credentialUnsupported,
    detail: credentialSchemesDetailOf(FORWARDED_SCHEMES),
  };
  const resolvers = createProcedureMap<IRegistered<Handle>>();
  const journal = createJournal();
  // the handler each request was routed to, by the very header dispatched: its answer is written by
  // that one's limit, whatever else holds the same address
  const handlers = new WeakMap<
    IHandedRequestHeader,
    IDestinationHandler<Handle> | IRequestHandler<Handle>
  >();
  // the call's session each request was admitted in, by the very header dispatched, for what its
  // answer does first
  const callSessions = new WeakMap<IHandedRequestHeader, ICallSession>();
  // the failure the router answered each request dispatched with in its resolver's place, by the
  // very header dispatched, which its resolver's answer tells once settled (debugging 4.2)
  const failuresAnswered = new WeakMap<IHandedRequestHeader, IFailure>();
  // the calls this side answered PROCEDURE_FAILED, its own failure, by the very header dispatched:
  // what their resolver fails with is reported, whatever tells it after (spec 9.0)
  const failedAnswered = new WeakSet<IHandedRequestHeader>();
  // the client's address and the port each request came from, as its transport handed them, by the
  // very header dispatched, which a refusal told names (spec 13.12, 15.1)
  const origins = new WeakMap<
    IHandedRequestHeader,
    Pick<ITransportMessage, 'clientAddress' | 'port'>
  >();

  // ! the state's mark, set by the dispose's own turn: what skips an answer, gates a send and sends
  // a cancel read it, never the handle's, so the skip and the gate always agree (decision 0045)
  let isDisposed = false;
  // the handle's mark, set at once by the dispose, which `isDisposed` gives
  let isDisposeMarked = false;

  // what the core raises itself, for the side to hear
  const report = (
    failure: IFailure,
    {
      cause,
      connectionHandle,
      detail,
      envelope,
    }: {
      cause?: unknown;
      connectionHandle: Handle;
      detail?: string | undefined;
      envelope: Envelope;
    }
  ): void => {
    heard(() => {
      port.report(
        new FailureError(
          { ...failure, ...(detail === undefined ? {} : { detail }) },
          { cause, header: envelope.header }
        ),
        connectionHandle
      );
    });
  };

  const requester = createRouterRequester(
    {
      activity: (kind, connectionHandle) => {
        heard(() => {
          port.activity(kind, connectionHandle);
        });
      },
      failures,
      heard,
      isCallIdInUse: (callId, connectionHandle) => {
        return port.isCallIdInUse?.(callId, connectionHandle) === true;
      },
      isDisposed: () => {
        return isDisposed;
      },
      onAnswerReceived: (header, connectionHandle) => {
        heard(() => {
          port.onAnswerReceived?.(header, connectionHandle);
        });
      },
      onUnpairedFailure: (envelope, connectionHandle) => {
        return heard(() => {
          return port.onUnpairedFailure?.(envelope, connectionHandle) === true;
        });
      },
      receiveUnplaced: (envelope, unplaced) => {
        receiveUnplaced(envelope, unplaced);
      },
      report: (error, connectionHandle) => {
        heard(() => {
          port.report(error, connectionHandle);
        });
      },
      reportFailure: (failure, details) => {
        report(failure, details);
      },
    },
    {
      callSignals,
      clock,
      lastCallId: options?.lastCallId,
      limits,
      metrics,
      placement,
      receivings,
      sendings,
      writer,
    }
  );

  // whether a call id is the peer's to open on this connection, and free: a refusal on it is answered
  const isAnswerable = (callId: CallId, connectionHandle: Handle): boolean => {
    return (
      sideOfCallId(callId) === peerOf(failures.side) &&
      !answeringCalls.has({ callId, connectionHandle }) &&
      port.isCallIdInUse?.(callId, connectionHandle) !== true
    );
  };

  // answers a request whose header does not read, at the gate: a call of _OTHER's, counted, that
  // starts and ends in one turn, as its answer is handed off — or, should it not be, as an error
  const refuseUnread = (
    refusal: Extract<OutgoingEnvelope, { kind: typeof EnvelopeKind.FAILURE }>,
    connectionHandle: Handle
  ): void => {
    const series = metrics?.otherServer;

    if (series === undefined) {
      return (sendReporting(refusal, connectionHandle), undefined);
    }

    series.start();

    const startedAt = clock.performance.now();
    let isEnded = false;
    const end = (ending: CallEnding): void => {
      if (!isEnded) {
        isEnded = true;
        series.end(ending, microsecondsOf(clock.performance.now() - startedAt));
      }
    };

    deliver(refusal, {
      connectionHandle,
      onHandOff: () => {
        end(endingOf(refusal.failure));
      },
    }).catch((reason: unknown) => {
      end(CallEnding.ERROR);
      heard(() => {
        port.report(toError(reason), connectionHandle);
      });
    });
  };

  // a result as a transfer: its opening, then each chunk credited; its call stays open until the
  // last chunk is handed off, and the answer goes out once every envelope of it went, the last
  // chunk ending the call as it is handed off
  const sendResult = (
    outgoing: IOutgoingTransfer,
    {
      connectionHandle,
      controller,
      header,
      request,
    }: {
      connectionHandle: Handle;
      controller: AbortController;
      header: IResultHeader;
      request: IHandedRequestHeader;
    }
  ): Promise<void> => {
    const { callId } = header;
    const call = { callId, connectionHandle };
    const { promise, reject, resolve } = Promise.withResolvers<void>();
    let isOpen = true;
    let timer: TimeoutId | undefined;
    // the sends handed to the transport that have not settled, and whether the last chunk went
    let pending = 0;
    let isLastGone = false;

    // nothing more goes, and nothing more ends it
    const stop = (): void => {
      isOpen = false;
      sendings.close(sending);
      clock.clearTimeout(timer);
      controller.signal.removeEventListener('abort', onAbort);
    };
    // the call goes with it while it is open: its call id is the peer's to open again; once it
    // ended, a refusal closes nothing, and fails the answer unless it settled
    const fail = (reason: unknown): void => {
      if (isOpen) {
        stop();
        answeringCalls.close(call, controller);
      }

      reject(reason);
    };
    // ! every envelope of the transfer goes before its answer does: a refusal, whenever it comes,
    // fails it (spec 12.7)
    const went = (): void => {
      pending -= 1;

      if (isLastGone && pending === 0) {
        resolve();
      }
    };
    // the call's signal ends it: a cancel, the connection gone
    const onAbort = (): void => {
      stop();
      reject(controller.signal.reason);
    };
    // it ends short of its result: its answer fails with `reason`, and the peer is told `failure`
    const cut = (failure: IFailure, reason: unknown): void => {
      if (metrics !== undefined) {
        answeringCalls.end({ connectionHandle, header: request }, endingOf(failure));
      }

      fail(reason);
      sendReporting(
        { failure, header: { callId, kind: EnvelopeKind.FAILURE }, kind: EnvelopeKind.FAILURE },
        connectionHandle
      );
    };
    // what the transfer does sets its timer going again, never once it stopped; it keeps no process
    // alive. One the clock refuses leaves the one before it running, and ends the transfer with none
    // before (decision 0011). Gives whether the transfer goes on
    const progress = (): boolean => {
      if (!isOpen) {
        return false;
      }

      let armed: TimeoutId;

      try {
        // silent too long, it ends
        armed = clock.setTimeout(() => {
          const stalled = {
            ...failures.transferStalled,
            detail: `no credit came for ${String(limits.transferInactivityTimeout)} milliseconds`,
          };

          cut(stalled, new FailureError(stalled, { header }));
        }, limits.transferInactivityTimeout);
        // a browser's timer has no `unref`
        (armed as { unref?: () => unknown }).unref?.();
      } catch (reason) {
        if (timer === undefined) {
          cut(failures.procedureFailed, toError(reason));
        } else {
          onUnarmed(reason, connectionHandle);
        }

        return isOpen;
      }

      clock.clearTimeout(timer);
      timer = armed;

      return true;
    };
    // kept before its opening goes, so a credit that comes back as it goes finds it
    const sending = sendings.open(outgoing, {
      call,
      onCredit: progress,
      send: (chunk) => {
        // ! counted before its hand-off, so the last chunk's own send is in the count as it goes
        pending += 1;
        deliver(chunkEnvelopeOf(callId, chunk), {
          connectionHandle,
          // the last one handed off ends the call
          onHandOff: chunk.isLast
            ? () => {
                stop();

                if (metrics !== undefined) {
                  answeringCalls.end({ connectionHandle, header: request }, CallEnding.RESULT);
                }

                answeringCalls.close(call, controller);
                isLastGone = true;
              }
            : progress,
        }).then(went, fail);
      },
    });

    controller.signal.addEventListener('abort', onAbort, { once: true });

    if (!progress()) {
      return promise;
    }

    pending += 1;
    deliver(
      {
        header: { ...header, total: outgoing.total },
        kind: EnvelopeKind.RESULT,
        payload: outgoing.opening,
      },
      { connectionHandle }
    ).then(went, fail);

    return promise;
  };

  // how a result goes, decided before anything is done for it: whole — `undefined` — or as a
  // transfer on the call it answers, which it keeps open; it throws as `respond` says
  const resultTransferOf = (
    payload: Uint8Array,
    {
      header,
      maximumPayloadBytes,
      request,
    }: {
      header: IResultHeader;
      maximumPayloadBytes: number;
      request: IHandedRequestHeader;
    }
  ): IOutgoingTransfer | undefined => {
    const outgoing = transferOf(payload, { header, maximumPayloadBytes });

    if (outgoing === undefined) {
      return undefined;
    }

    if ('code' in outgoing) {
      throw new FailureError(outgoing, { header });
    }

    if (request.opensSubscription === true) {
      throw new FailureError(
        {
          ...failures.payloadTooLarge,
          detail: `a subscription's result goes in one envelope, of ${byteCountOf(wholeBytes)} at most`,
        },
        { header }
      );
    }

    return outgoing;
  };

  // an answer to a dispatched call; one the router makes in its resolver's place records its
  // failure for that resolver, once it is the call's answer, whether it goes or not (debugging 4.2)
  const answerCall = async (
    response: RouterAnswer,
    {
      connectionHandle,
      header,
      isInPlace,
    }: { connectionHandle: Handle; header: IHandedRequestHeader; isInPlace: boolean }
  ): Promise<void> => {
    const { callId, procedureId, serviceId } = header;

    // a failure's code must be one before anything is done for it
    if (response.failure !== undefined) {
      writeFailure(response.failure);
    }

    // the call this answer is for, found by the very header its request was dispatched with: a copy,
    // or a header built by hand, is tied to no call, so nothing could tell it the call's only answer,
    // nor the call open (spec 9.3, 9.4)
    const controller = answeringCalls.controllerOf(header);

    if (controller === undefined) {
      throw new ProgrammerError(
        `an answer goes only to a request this router dispatched, not to call ${String(callId)}`
      );
    }

    // a call its requester cancelled, its connection took away, or whose call id another request
    // opened since, is answered by nothing: the answer would settle a call it does not belong to;
    // once disposed, the answer goes on, to reject with a DisconnectError
    if (!isDisposed && !answeringCalls.isAnswering({ connectionHandle, header })) {
      return;
    }

    // an answer names its call alone: never its procedure, never its destination
    const result: IResultHeader = { callId, kind: EnvelopeKind.RESULT };
    // the handler its request was routed to; a request refused before it was routed finds its
    // procedure's, and a request to a destination never a resolver of this side's
    const resolver =
      handlers.get(header) ??
      (header.destinationId === undefined
        ? resolvers.get({ procedureId, serviceId })?.resolver
        : undefined);
    const transfer =
      response.failure === undefined
        ? resultTransferOf(response.payload, {
            header: result,
            maximumPayloadBytes: payloadLimitOf(resolver),
            request: header,
          })
        : undefined;
    const session = callSessions.get(header);
    const isPastSession =
      response.failure === undefined &&
      session !== undefined &&
      port.hasSessionEnded?.(session) === true;
    const undo = heard(() => {
      return port.beforeAnswer?.({
        connectionHandle,
        header,
        isFailure: response.failure !== undefined,
        isPastSession,
        resolver,
        session,
      });
    });

    // its answer going out: a second goes nowhere, and this one closes the call once done
    answeringCalls.answer({ connectionHandle, header });

    if (isInPlace && response.failure !== undefined) {
      failuresAnswered.set(header, response.failure);
    }

    // ! marked in the turn it goes, before its transport has it: a close its answer brings about
    // tells its resolver, which still owes the report of its failure (spec 9.0, 9.10)
    if (
      !isDisposed &&
      response.failure?.code === failures.procedureFailed.code &&
      response.failure.scope === failures.procedureFailed.scope
    ) {
      failedAnswered.add(header);
    }

    // a whole answer ends its call as its transport has it
    const ending =
      metrics === undefined || response.failure === undefined
        ? CallEnding.RESULT
        : endingOf(response.failure);

    try {
      // ! disposed — its dispose's turn ran — it fails, its call closed, as the writer's gate would
      // fail it: both read the state's mark (decision 0045)
      if (isDisposed) {
        throw new DisconnectError(DISPOSED);
      }

      await (transfer === undefined
        ? deliver(
            response.failure === undefined
              ? { header: result, kind: EnvelopeKind.RESULT, payload: response.payload }
              : {
                  failure: response.failure,
                  header: { callId, kind: EnvelopeKind.FAILURE },
                  kind: EnvelopeKind.FAILURE,
                },
            {
              connectionHandle,
              // ! told again whatever was told: over HTTP an older answer's NONE may come after it, and
              // its client would hold a session it knows no token of (spec 13.3, 15.5)
              isAnnouncing: serviceId === PROTOCOL_SERVICE && response.failure === undefined,
              // answered: the call id is the peer's to open again
              onHandOff: () => {
                // * counted, it ends as its transport has it; uncounted, nothing is built for it
                if (metrics !== undefined) {
                  answeringCalls.end({ connectionHandle, header }, ending);
                }

                answeringCalls.close({ callId, connectionHandle }, controller);

                if (isPastSession) {
                  port.onAnsweredPastSession?.({ callId, connectionHandle });
                }
              },
            }
          )
        : sendResult(transfer, {
            connectionHandle,
            controller,
            header: result,
            request: header,
          }));
    } catch (reason) {
      // an answer that did not go out leaves nothing done for it behind, and its call closed
      undo?.();
      answeringCalls.close({ callId, connectionHandle }, controller);

      throw reason;
    }
  };

  const respond: IRouterCore<Handle>['respond'] = (given, { connectionHandle, header }) => {
    // ! as an admission's: a handler's SESSION_REQUIRED to a call that presented a credential is told
    // ACCESS_DENIED, a destination's behind a relay left as it came (spec 9.2, step 6)
    const response =
      given.failure === undefined || header.destinationId !== undefined
        ? given
        : { failure: answeredOf(given.failure, { connectionHandle, header }) };

    return answerCall(response, { connectionHandle, header, isInPlace: false });
  };

  const answerInPlace: IRouterCore<Handle>['answerInPlace'] = (
    failure,
    { connectionHandle, header }
  ) => {
    return answerCall({ failure }, { connectionHandle, header, isInPlace: true });
  };

  // * tells the side a call refused as its credential resolved or as it was admitted, in the turn
  // its refusal is answered, built only while someone listens; never the credential, nor a claim,
  // nor an admission's detail (spec 13.12)
  const tellRefused = (
    { connectionHandle, header }: IDispatched<Handle>,
    {
      code,
      hook,
      reason,
      stage,
    }: {
      code: number;
      hook?: string | undefined;
      reason?: string | undefined;
      stage: AccessRefusalStage;
    }
  ): void => {
    if (port.tellRefusal === undefined || port.isTellingRefusals?.() !== true) {
      return;
    }

    const { clientAddress, port: from } = origins.get(header) ?? {};
    const { credential, destinationId, procedureId, serviceId } = header;

    const refusal = Object.freeze({
      ...(clientAddress === undefined ? {} : { address: clientAddressTextOf(clientAddress) }),
      code,
      connectionHandle,
      ...(credential === undefined ? {} : { credentialScheme: credential.scheme }),
      ...(destinationId === undefined ? {} : { destinationId }),
      ...(hook === undefined ? {} : { hook }),
      ...(from === undefined ? {} : { port: from }),
      procedureId,
      ...(reason === undefined ? {} : { reason }),
      serviceId,
      stage,
    });

    heard(() => {
      port.tellRefusal?.(refusal);
    });
  };

  // a refusal answers a request of the peer's; the answer that cannot go out is reported
  // its promise settles once the refusal went out or was reported, and never rejects
  const refusing = (
    failure: IFailure,
    { connectionHandle, controller, header }: IDispatched<Handle>
  ): Promise<void> => {
    return answerInPlace(failure, { connectionHandle, header }).catch((reason: unknown) => {
      // a refusal that never reached the transport — its failure unwritable, say — leaves no call
      // open behind it
      answeringCalls.close({ callId: header.callId, connectionHandle }, controller);
      heard(() => {
        port.report(toError(reason), connectionHandle);
      });
    });
  };

  const refuse = (failure: IFailure, dispatched: IDispatched<Handle>): void => {
    void refusing(failure, dispatched);
  };

  // refuses a request for a failure of this side's own: PROCEDURE_FAILED, and why reported
  const refuseFailed = (reason: unknown, dispatched: IDispatched<Handle>): void => {
    heard(() => {
      port.report(toError(reason), dispatched.connectionHandle);
    });
    refuse(failures.procedureFailed, dispatched);
  };

  // hands a request to its resolver in a later turn, none if its call ended meanwhile: one that
  // throws before it returns fails as one that rejects, reported unless its signal was aborted first
  // and this side did not answer its call PROCEDURE_FAILED
  const dispatch = (
    resolver: IRequestHandler<Handle>,
    dispatched: IDispatched<Handle> & { payload: Uint8Array }
  ): void => {
    const { clientAddress, connectionHandle, controller, header, payload, session } = dispatched;
    const fail = (reason: unknown): void => {
      if (!controller.signal.aborted || failedAnswered.has(header)) {
        heard(() => {
          port.report(toError(reason), connectionHandle);
        });
      }

      // ! a resolver that fails before it answers is answered PROCEDURE_FAILED, so its requester
      // does not wait out its timeout (spec 9.5); a call cancelled, or gone with its connection, is
      // answered nothing, and one answered keeps its answer
      if (answeringCalls.isAnswering({ connectionHandle, header })) {
        refuse(failures.procedureFailed, dispatched);
      }
    };

    // ! a later turn, whether the resolver waits or not, so a later request's refusal goes before an
    // answer given at once, as on every side (decision 0010, spec 9.0)
    queueMicrotask(() => {
      // * a call that ended before this turn came hands its resolver nothing; one handed runs until
      // it settles, outliving its call if it ends first (spec 9.2, steps 3 and 9)
      if (!answeringCalls.run(controller)) {
        return;
      }

      let settling: PromiseLike<unknown>;

      try {
        const returned: unknown = resolver({
          ...(clientAddress === undefined ? {} : { clientAddress }),
          connectionHandle,
          header,
          // admitted already, before its payload was read: the resolver asks nothing again
          isAdmitted: true,
          payload,
          session,
          signal: controller.signal,
        });

        settling = isThenable(returned)
          ? returned
          : Promise.reject(
              new ProgrammerError(`a resolver gives a promise, not ${typeof returned}`)
            );
      } catch (reason) {
        // * a throw as it is called fails as a rejection does, in a later turn, so failures are
        // reported in the order they come (spec 9.5)
        settling = Promise.reject(toError(reason));
      }

      settling.then(
        () => {
          answeringCalls.settle(controller);
        },
        (reason: unknown) => {
          answeringCalls.settle(controller);
          fail(reason);
        }
      );
    });
  };

  // an admission's refusal as it is answered
  const answeredOf = (refusal: IFailure, request: IAdmissionRequest<Handle>): IFailure => {
    const { sessionRequired } = failures;

    // ! never SESSION_REQUIRED to a call that presented a credential, whatever its handler: the
    // credential may hold, and its requester would withdraw it (spec 9.2, step 6)
    if (
      refusal.scope !== sessionRequired.scope ||
      refusal.code !== sessionRequired.code ||
      request.header.credential === undefined
    ) {
      return refusal;
    }

    return refusal.detail === undefined
      ? failures.accessDenied
      : { ...failures.accessDenied, detail: refusal.detail };
  };

  // what refuses a request before its payload is read, or comes: its resolver's admission, on its
  // header, told as `toldOfAdmission` names it; one that throws refuses it as failed, and is
  // reported, never told
  const refusalOf = (
    resolver: IRequestHandler<Handle>,
    request: IAdmissionRequest<Handle>
  ): { failure: IFailure; told?: { hook?: string; reason?: string } } | undefined => {
    let refusal: IFailure | undefined;

    try {
      // ! within the telling: what it does with the side goes behind its own refusal (spec 9.0)
      refusal = heard(() => {
        return resolver.admit?.(request);
      });
    } catch (reason) {
      heard(() => {
        port.report(toError(reason), request.connectionHandle);
      });

      return { failure: failures.procedureFailed };
    }

    if (refusal === undefined) {
      return undefined;
    }

    const told = isAdmissionCode(refusal) ? toldOfAdmission(request.header) : undefined;

    return { failure: answeredOf(refusal, request), ...(told === undefined ? {} : { told }) };
  };

  // a chunk that did not read ends the transfer it was for, as invalid — unless its payload came
  // whole already; on a call id reserved or abandoned, it is late, and dropped in silence; anywhere
  // else, it is reported
  const gateChunk = (
    failure: FailureError,
    {
      callId,
      connectionHandle,
      isReported = false,
    }: ICallAddress<Handle> & { isReported?: boolean }
  ): void => {
    const call = { callId, connectionHandle };

    if (sideOfCallId(callId) === failures.side) {
      return (
        requester.gateMalformedResultChunk(failure, { callId, connectionHandle, isReported }),
        undefined
      );
    }

    const invalid = { ...failures.chunkInvalid, detail: failure.detail };
    const receiving = answeringCalls.receivingOf(call);

    if (receiving !== undefined && !isWhole(receiving.transfer)) {
      return (refuse(invalid, receiving.dispatched), undefined);
    }

    if (answeringCalls.abandonedEndOf(call) !== undefined) {
      return;
    }

    if (!isReported) {
      heard(() => {
        port.report(failure, connectionHandle);
      });
    }
  };

  // what did not read: a request of the peer's on a free call id is answered; a response or a chunk
  // of this layout ends the call or the transfer it is for; anything else is reported, once
  const gate = (
    failure: FailureError,
    {
      connectionHandle,
      isReported = false,
      prefix,
    }: { connectionHandle: Handle; isReported?: boolean; prefix: IEnvelopePrefix }
  ): void => {
    const { callId, kind, layout } = prefix;

    // a request of the peer's, on a call id free?
    if (kind === EnvelopeKind.REQUEST && isAnswerable(callId, connectionHandle)) {
      const refusal: OutgoingEnvelope = {
        failure,
        header: { callId, kind: EnvelopeKind.FAILURE },
        kind: EnvelopeKind.FAILURE,
      };

      return (refuseUnread(refusal, connectionHandle), undefined);
    }

    // a chunk of this layout, of a transfer this side receives?
    if (kind === EnvelopeKind.CHUNK && layout === EnvelopeLayout.FIRST) {
      return (gateChunk(failure, { callId, connectionHandle, isReported }), undefined);
    }

    // an answer of this layout, to a call waiting?
    if (
      (kind === EnvelopeKind.RESULT || kind === EnvelopeKind.FAILURE) &&
      layout === EnvelopeLayout.FIRST
    ) {
      return (
        requester.gateMalformedAnswer(failure, { callId, connectionHandle, isReported }), undefined
      );
    }

    if (!isReported) {
      heard(() => {
        port.report(failure, connectionHandle);
      });
    }
  };

  // a cancel from the peer ends a call it opened: forgotten first, so an answer from what hears the
  // signal finds no call to answer, then offered to the side, then the signal aborted
  const receiveCancel = (
    envelope: Extract<Envelope, { kind: typeof EnvelopeKind.CANCEL }>,
    connectionHandle: Handle
  ): void => {
    const { callId } = envelope.header;

    if (sideOfCallId(callId) === failures.side) {
      const detail = `call ${String(callId)} is this side's, which the peer cannot cancel`;

      return (
        report(failures.envelopeMalformed, { connectionHandle, detail, envelope }), undefined
      );
    }

    const controller = answeringCalls.take({ callId, connectionHandle });

    heard(() => {
      port.onCancel?.(callId, connectionHandle);
    });
    heard(() => {
      controller?.abort(new CancelError(`call ${String(callId)} was cancelled by its requester`));
    });
  };

  // a request admitted on the call's session, then where it goes: refused — a subscription where
  // nothing goes back, a payload past its limit, a transfer's opening refused — dispatched, or its
  // transfer opened, whose first credit goes only now
  const enter = ({ dispatched, openingBytes, payload, resolver }: IRouted<Handle>): void => {
    const { clientAddress, connectionHandle, header, session } = dispatched;
    const { callId, total } = header;
    const refusal = refusalOf(resolver, {
      ...(clientAddress === undefined ? {} : { clientAddress }),
      connectionHandle,
      header,
      session,
    });

    if (refusal !== undefined) {
      const { failure, told } = refusal;

      refuse(failure, dispatched);

      if (told !== undefined) {
        tellRefused(dispatched, { code: failure.code, ...told, stage: 'admission' });
      }

      return undefined;
    }

    if (session !== undefined) {
      callSessions.set(header, session);
    }

    // admitted, one that opens a subscription where nothing this side sends of its own goes is
    // refused: no notification could reach it — a transfer's opening too, before any credit
    if (header.opensSubscription === true && port.isTwoWay?.(connectionHandle) === false) {
      const detail = 'this connection carries no notification back';

      return (refuse({ ...failures.subscriptionUnsupported, detail }, dispatched), undefined);
    }

    // admitted, past its procedure's limit — or the router's, which it narrows — it is refused: a
    // transfer on the total it declares, before any credit
    const maximumPayloadBytes = payloadLimitOf(resolver);
    const length = total ?? payload.length;

    if (length > maximumPayloadBytes) {
      return (refuse(tooLargeOf(length, maximumPayloadBytes), dispatched), undefined);
    }

    if (total === undefined) {
      return (dispatch(resolver, { ...dispatched, payload }), undefined);
    }

    // a transfer's opening is not its payload: refused once routed, before any credit goes;
    // opened, its call waits on the budget, then on the rest, which one silent too long ends
    const transfer = receivings.open(payload, {
      call: { callId, connectionHandle },
      onRefused: (failure) => {
        refuse(failure, dispatched);
      },
      onStall: () => {
        const detail = `nothing came for ${String(limits.transferInactivityTimeout)} milliseconds`;

        refuse({ ...failures.transferStalled, detail }, dispatched);
      },
      openingBytes,
      total,
    });

    if ('code' in transfer) {
      return (refuse(transfer, dispatched), undefined);
    }

    // kept before its first credit goes, so a chunk that credit brings at once finds it
    answeringCalls.attach(
      { callId, connectionHandle },
      {
        get creditEnd() {
          return transfer.incoming.creditEnd;
        },
        dispatched,
        resolver,
        transfer,
      }
    );
    receivings.grant(transfer);
  };

  // ! what an entry throws, its transport's or its clock's, fails its call, reported: once a
  // credential resolved, nothing waits on the turn it runs in
  const admitRouted = (routed: IRouted<Handle>): void => {
    try {
      enter(routed);
    } catch (reason) {
      refuseFailed(reason, routed.dispatched);
    }
  };

  // the call's session, as `SessionOf` says, from what its request came with, then its admission
  // on it; while it resolves, its call id stays held, and what settles once its call ended is
  // dropped
  const resolveSession = (
    routed: IRouted<Handle>,
    {
      isForwarded,
      request,
    }: { isForwarded: boolean; request: ISessionRequest<Handle> & ITransportCarried }
  ): void => {
    const { dispatched } = routed;
    const { controller } = dispatched;
    const { credential } = request.header;
    const { signal } = controller;

    const settle = (resolved: ICallSession | ICredentialRefused | undefined): void => {
      const session = isRefused(resolved) ? undefined : resolved;

      // a credential that does not hold refuses its call, whatever the procedure requires, told
      // with why when its resolution said
      if (session === undefined && credential !== undefined) {
        const detail = CREDENTIAL_NOT_HELD;

        refuse({ ...failures.sessionRequired, detail }, dispatched);
        tellRefused(dispatched, {
          code: failures.sessionRequired.code,
          reason: isRefused(resolved) ? resolved.refused : undefined,
          stage: 'credential',
        });

        return undefined;
      }

      admitRouted({ ...routed, dispatched: { ...dispatched, session } });

      return undefined;
    };
    // a key set's bound refuses the call: nothing failed, so nothing is reported
    const fail = (reason: unknown): void => {
      if (reason instanceof CapacityError) {
        // ! a detail of the side's own words: a key set's bound, whose words conversations.json fixes
        const detail = reason.message;

        return (refuse({ ...failures.capacityExceeded, detail }, dispatched), undefined);
      }

      refuseFailed(reason, dispatched);
    };

    const isLater = resolvesLater(credential);

    // an ELSEWHERE its transport carried nothing beside has nothing to resolve: no credential came,
    // in a later turn all the same
    if (
      credential?.scheme === CredentialScheme.ELSEWHERE &&
      request.transportCredential === undefined
    ) {
      return (
        queueMicrotask(() => {
          if (!signal.aborted) {
            refuse({ ...failures.sessionRequired, detail: NO_CREDENTIAL }, dispatched);
            tellRefused(dispatched, {
              code: failures.sessionRequired.code,
              reason: 'nothing-carried',
              stage: 'credential',
            });
          }
        }),
        undefined
      );
    }

    // a JWT, or an ELSEWHERE carried, that its destination's handler forwards resolves to none
    // here, its destination's to verify, in a later turn all the same
    if (isLater && isForwarded) {
      return (
        queueMicrotask(() => {
          if (!signal.aborted) {
            admitRouted(routed);
          }
        }),
        undefined
      );
    }

    let resolution: ReturnType<SessionOf<Handle>>;

    // * the verifier of a credential that resolves later runs as a resolver does, in its call's
    // place until it settles; in the turn its request came, its call is open
    if (isLater) {
      answeringCalls.run(controller);
    }

    try {
      // ! within the telling, a verifier's first steps among it: what it does with the side goes
      // behind what this turn answers (spec 9.0)
      resolution = heard(() => {
        return port.sessionOf?.(request, signal);
      });
    } catch (reason) {
      if (!isLater) {
        return (fail(reason), undefined);
      }

      resolution = Promise.reject(toError(reason));
    }

    if (isLater) {
      // ! a later turn, whether it waits, throws or not, so the order of answers never turns on a
      // verifier; one its call ended before outlives it until it settles (spec 9.2, step 3)
      return (
        void Promise.resolve(resolution).then(
          (session) => {
            answeringCalls.settle(controller);

            if (!signal.aborted) {
              settle(session);
            }
          },
          (reason: unknown) => {
            answeringCalls.settle(controller);

            if (!signal.aborted) {
              fail(reason);
            }
          }
        ),
        undefined
      );
    }

    // none and OPAQUE resolve in the turn they came: a promise for one breaks that, and what it
    // settles to is dropped
    if (isThenable(resolution)) {
      void Promise.resolve(resolution).catch(noop);

      return (
        fail(
          new ProgrammerError(
            'sessionOf resolves a request presenting none or OPAQUE in the turn it came, never by a promise'
          )
        ),
        undefined
      );
    }

    settle(resolution);
  };

  // closes a connection its peer has this side refuse past what its resolvers outlive, none once its
  // router was disposed: what the port throws or rejects is reported
  const closeOf = (connectionHandle: Handle): void => {
    if (isDisposed) {
      return;
    }

    const reportClose = (reason: unknown): void => {
      heard(() => {
        port.report(toError(reason), connectionHandle);
      });
    };

    try {
      Promise.resolve(port.close?.(connectionHandle)).catch(reportClose);
    } catch (reason) {
      reportClose(reason);
    }
  };

  // the refusal that makes twice maximumAnsweringCalls in a row closes the connection behind it, as
  // RFC 9113 §10.5 lets an HTTP/2 endpoint treat "activity that is suspicious as a connection
  // error" of type ENHANCE_YOUR_CALM (spec 9.2, step 3)
  const refusePastTracked = (dispatched: IDispatched<Handle>, envelope: Envelope): void => {
    const { connectionHandle } = dispatched;
    const tracked = 2 * limits.maximumAnsweringCalls;

    const refused = refusing(
      {
        ...failures.capacityExceeded,
        detail: `the calls a connection answers and those its resolvers outlive are ${String(tracked)} at most`,
      },
      dispatched
    );

    // ! once, as the run reaches it: a refusal after it, before the close lands, closes nothing
    // more
    if (answeringCalls.refusedPast(connectionHandle) !== tracked) {
      return;
    }

    report(failures.capacityExceeded, {
      connectionHandle,
      detail: `the calls a connection answers and those its resolvers outlive stayed at ${String(tracked)} for ${String(tracked)} requests: the connection is closed`,
      envelope,
    });
    // a later turn, once its transport settled that last refusal, whether it went out or not
    void refused.then(() => {
      closeOf(connectionHandle);
    });
  };

  const receiveRequest = (
    envelope: Extract<Envelope, { kind: typeof EnvelopeKind.REQUEST }>,
    {
      clientAddress,
      connectionHandle,
      port: from,
      sessionCameIn,
      transportCredential,
    }: {
      clientAddress: ClientAddress | undefined;
      connectionHandle: Handle;
      port: number | undefined;
      sessionCameIn: SessionCameIn | undefined;
      transportCredential: string | undefined;
    }
  ): void => {
    const { header, payload } = envelope;
    const { callId, destinationId, procedureId, serviceId } = header;

    // a request of this side's own parity, or on a call id in use, would answer another call
    if (sideOfCallId(callId) === failures.side) {
      const detail = `call ${String(callId)} is this side's to open, not the peer's`;

      return (
        report(failures.envelopeMalformed, { connectionHandle, detail, envelope }), undefined
      );
    }

    if (
      answeringCalls.has({ callId, connectionHandle }) ||
      port.isCallIdInUse?.(callId, connectionHandle) === true
    ) {
      const detail = `call ${String(callId)} is open already`;

      return (
        report(failures.envelopeMalformed, { connectionHandle, detail, envelope }), undefined
      );
    }

    // past the calls its connection has this side answer at once, or past twice as many with those
    // whose resolvers outlive them, it is refused before anything else of it is read — its route,
    // its credential, its transfer — and counted all the same; read before its own call opens
    const isPastTracked =
      answeringCalls.trackedOn(connectionHandle) >= 2 * limits.maximumAnsweringCalls;
    const isPastBound = answeringCalls.countOn(connectionHandle) >= limits.maximumAnsweringCalls;
    // the resolver it is routed to, whose series it counts into: _OTHER's for any other
    const registered = destinationId === undefined ? resolvers.get(header) : undefined;
    // ! the protocol's own service is this side's, never a destination's: a sign-in forwarded would
    // sign a relay's own connection in for one requester (spec 14.3)
    const isProtocols = serviceId === PROTOCOL_SERVICE;
    // ! a procedure's call runs on a header made now, its JWT's scheme alone, which keys its call
    // everywhere; one that names a destination keeps the header as it came (spec 13.1)
    const request = {
      connectionHandle,
      header: destinationId === undefined ? handedHeaderOf(header) : header,
    };
    // * its call starts as its request opens it, timed from its arrival
    const controller = answeringCalls.open(
      request,
      metrics === undefined ? undefined : (registered?.series?.calls ?? metrics.otherServer)
    );
    // ! what its transport carried stands for ELSEWHERE alone, and stays here for any other: it
    // reaches sessionOf, and a destination's handler, with the header as it came, and nothing else
    // (spec 13.1, 15.1)
    const carried =
      header.credential?.scheme === CredentialScheme.ELSEWHERE ? transportCredential : undefined;
    const came = {
      ...(clientAddress === undefined ? {} : { clientAddress }),
      connectionHandle,
      header,
      ...(sessionCameIn === undefined ? {} : { sessionCameIn }),
      ...(carried === undefined ? {} : { transportCredential: carried }),
    };
    const dispatched: IDispatched<Handle> = { ...request, clientAddress, controller };

    if (clientAddress !== undefined || from !== undefined) {
      origins.set(request.header, { clientAddress, port: from });
    }

    // ! opened and refused in one turn, as HTTP/2 refuses a stream past those it lets its peer
    // open (spec 9.2, step 3)
    if (isPastTracked) {
      return (refusePastTracked(dispatched, envelope), undefined);
    }

    // * any other request that reaches this step ends the run of refusals past the second count
    answeringCalls.admitted(connectionHandle);

    if (isPastBound) {
      const detail = `the calls a connection has answered at once are ${String(limits.maximumAnsweringCalls)} at most`;

      return (refuse({ ...failures.capacityExceeded, detail }, dispatched), undefined);
    }

    // one that names a destination goes to the handler this side has for it — a relay's
    const destination =
      destinationId === undefined ? undefined : port.handlerOfDestination?.(destinationId);
    const resolver =
      destination === undefined ? registered?.resolver : carryingOf(destination, came);

    // one this side has no handler for: this peer relays nothing, to that destination or elsewhere
    if (destinationId !== undefined && resolver === undefined) {
      const detail = `this peer relays nothing, to ${String(destinationId)} or elsewhere`;

      return (refuse({ ...failures.destinationUnknown, detail }, dispatched), undefined);
    }

    if (isProtocols && destinationId !== undefined) {
      return (
        refuse(
          { ...failures.serviceUnknown, detail: `no service ${String(serviceId)}` },
          dispatched
        ),
        undefined
      );
    }

    // ! on a connection whose transport names procedures, one it does not take has no resolver, and
    // its service is known only by a resolver whose address it takes: nothing of the answer tells
    // either from one absent (spec 9.2, step 5; 9.11)
    const isTaken =
      destinationId !== undefined || takesProcedure === undefined || isProtocols
        ? undefined
        : (address: IProcedureAddress): boolean => {
            return takesProcedure(connectionHandle, address);
          };

    let taken: typeof resolver;
    let isServiceKnown: boolean;

    try {
      taken =
        resolver === undefined || isTaken?.({ procedureId, serviceId }) === false
          ? undefined
          : resolver;
      isServiceKnown =
        taken === undefined &&
        (isTaken === undefined
          ? resolvers.hasService(serviceId)
          : resolvers.hasServiceTaken(serviceId, isTaken));
    } catch (reason) {
      // ! what its transport throws as it is asked: the call is open already, so it is answered, or
      // nothing would end it (spec 9.0)
      return (refuseFailed(reason, dispatched), undefined);
    }

    if (taken === undefined) {
      const unknown = isServiceKnown
        ? {
            ...failures.procedureUnknown,
            detail: `no procedure ${String(procedureId)} in service ${String(serviceId)}`,
          }
        : { ...failures.serviceUnknown, detail: `no service ${String(serviceId)}` };

      return (refuse(unknown, dispatched), undefined);
    }

    handlers.set(request.header, destination ?? taken);

    // routed, a credential of a scheme this side takes none of — or its destination's handler
    // forwards none of — is refused before it resolves, and before any credit, the schemes it takes
    // named
    const isForwarded = destination?.forwardsCredentials === true;

    if (
      header.credential !== undefined &&
      !(isForwarded ? FORWARDED_SCHEMES : schemesTaken).has(header.credential.scheme)
    ) {
      const refusal = isForwarded ? unforwarded : unsupported;

      refuse(refusal, dispatched);
      tellRefused(dispatched, { code: refusal.code, reason: 'scheme', stage: 'credential' });

      return undefined;
    }

    // * counted by the header as it came, a JWT's token among it, as its sender placed it
    const openingBytes =
      header.total === undefined ? undefined : openingBytesOf({ ...header, total: header.total });

    resolveSession(
      { dispatched, openingBytes, payload, resolver: taken },
      { isForwarded, request: came }
    );
  };

  // a chunk no transfer takes: on a call abandoned, one under the credit it granted is late, and
  // dropped in silence, and one past it was never granted; on a call open without a transfer, or on
  // none, it is reported
  const receiveUnplaced = (
    envelope: ChunkEnvelope,
    {
      connectionHandle,
      creditEnd,
      isOpen,
    }: { connectionHandle: Handle; creditEnd?: number | undefined; isOpen: boolean }
  ): void => {
    const { callId, offset } = envelope.header;

    if (creditEnd !== undefined) {
      if (envelope.payload.length <= creditEnd - offset) {
        return;
      }

      const detail = `bytes from ${String(offset)} run past the credit's end of ${String(creditEnd)}`;

      return (report(failures.creditExceeded, { connectionHandle, detail, envelope }), undefined);
    }

    if (isOpen) {
      const detail = `call ${String(callId)} receives no transfer`;

      return (
        report(failures.envelopeMalformed, { connectionHandle, detail, envelope }), undefined
      );
    }

    return (report(failures.callUnknown, { connectionHandle, envelope }), undefined);
  };

  // a chunk of a request's payload: the call is the peer's
  const receiveRequestChunk = (
    envelope: ChunkEnvelope,
    { call, chunk }: { call: ICallAddress<Handle>; chunk: IChunk }
  ): void => {
    const { connectionHandle } = call;
    const receiving = answeringCalls.receivingOf(call);

    if (receiving === undefined) {
      const creditEnd = answeringCalls.abandonedEndOf(call);

      return (
        receiveUnplaced(envelope, {
          connectionHandle,
          creditEnd,
          isOpen: answeringCalls.has(call),
        }),
        undefined
      );
    }

    const { dispatched, resolver, transfer } = receiving;
    // once whole, the payload went on to the resolver, which answers the call: a chunk ends nothing
    const wasWhole = isWhole(transfer);
    const outcome = receivings.place(transfer, chunk);

    if (typeof outcome === 'object') {
      return wasWhole
        ? (report(outcome, { connectionHandle, envelope }), undefined)
        : (refuse(outcome, dispatched), undefined);
    }

    switch (outcome) {
      case ChunkOutcome.PLACED:
        return (receivings.grant(transfer), undefined);
      case ChunkOutcome.COMPLETE:
        return (
          dispatch(resolver, { ...dispatched, payload: receivings.complete(transfer) }), undefined
        );
      // a chunk that brings nothing new is dropped in silence
      case ChunkOutcome.DUPLICATE:
        return;
    }
  };

  // a chunk of a transfer this side receives: on the peer's call id, of a request's payload; on
  // this side's, of a result's
  const receiveChunk = (envelope: ChunkEnvelope, connectionHandle: Handle): void => {
    const { callId, isLast, offset } = envelope.header;
    const received = {
      call: { callId, connectionHandle },
      chunk: { bytes: envelope.payload, isLast, offset },
    };

    if (sideOfCallId(callId) === failures.side) {
      return (requester.receiveResultChunk(envelope, received), undefined);
    }

    return (receiveRequestChunk(envelope, received), undefined);
  };

  const receiveNotification = (
    envelope: Extract<Envelope, { kind: typeof EnvelopeKind.NOTIFICATION }>,
    connectionHandle: Handle
  ): void => {
    const { header, payload } = envelope;

    if (port.onNotification === undefined) {
      const detail = 'this side takes no notification';

      return (report(failures.kindUnsupported, { connectionHandle, detail, envelope }), undefined);
    }

    // one on a call id reserved was on its way, and is dropped in silence
    if (requester.isReserved(header.callId, connectionHandle)) {
      return;
    }

    return (
      heard(() => {
        port.onNotification?.(header, { connectionHandle, payload });
      }),
      undefined
    );
  };

  const receiveSubscriptionCredit = (
    envelope: Extract<Envelope, { kind: typeof EnvelopeKind.CREDIT }>,
    connectionHandle: Handle
  ): void => {
    if (port.onSubscriptionCredit === undefined) {
      const detail = 'this side sends no notification';

      return (report(failures.kindUnsupported, { connectionHandle, detail, envelope }), undefined);
    }

    return (
      heard(() => {
        port.onSubscriptionCredit?.(envelope.header, connectionHandle);
      }),
      undefined
    );
  };

  const take = (
    message: Data | ITransportMessage,
    connectionHandle: Handle,
    options?: { sessionCameIn?: SessionCameIn | undefined }
  ): void => {
    // ! handed within a telling, it is taken in a later turn, behind what came before it (spec 9.0)
    if (telling.isTelling()) {
      return (
        queueMicrotask(() => {
          take(message, connectionHandle, options);
        }),
        undefined
      );
    }

    // ! handed ahead of a dispose whose own step came first: what that step cleared would be kept
    // for good
    if (isDisposed) {
      return;
    }

    const {
      clientAddress,
      credential: transportCredential,
      data,
      mayOvertake = false,
      port: from,
    } = messageOf(message);
    let bytes: Uint8Array;
    let prefix: IEnvelopePrefix;

    try {
      bytes = bytesOf(data);
      prefix = readPrefix(bytes, failures);
    } catch (reason) {
      // what is not an envelope's prefix has no call to answer: it is reported
      return (
        heard(() => {
          port.report(failureOf(reason, failures), connectionHandle);
        }),
        undefined
      );
    }

    let envelope: Envelope | undefined;

    try {
      envelope = readEnvelope(bytes, {
        chunkBytes: limits.chunkBytes,
        failures,
        maximumDetailBytes: limits.maximumDetailBytes,
        maximumEnvelopeBytes: limits.maximumEnvelopeBytes,
      });
    } catch (reason) {
      if (reason instanceof FailureError) {
        return (gate(reason, { connectionHandle, prefix }), undefined);
      }

      // ! a codec that throws other than a refusal throws an error of this side's own: reported, its
      // words with it, while what answers or ends a call for it is ENVELOPE_MALFORMED with none of
      // them, which a peer's bytes could reach (spec 9.0)
      heard(() => {
        port.report(failureOf(reason, failures), connectionHandle);
      });

      const failure = new FailureError(failures.envelopeMalformed, { cause: reason });

      return (gate(failure, { connectionHandle, isReported: true, prefix }), undefined);
    }

    // an advisory kind is skipped
    if (envelope === undefined) {
      return;
    }

    if (port.isTracing()) {
      heard(() => {
        port.trace('rx', { connectionHandle, header: redactHeader(envelope.header) });
      });
    }

    switch (envelope.kind) {
      case EnvelopeKind.REQUEST:
        return (
          receiveRequest(envelope, {
            // a server alone reads its client's; what a client's transport hands tells of no client
            clientAddress:
              failures.side === 'server' ? heldClientAddressOf(clientAddress) : undefined,
            connectionHandle,
            port: from,
            sessionCameIn: options?.sessionCameIn,
            transportCredential,
          }),
          undefined
        );
      case EnvelopeKind.FAILURE:
      case EnvelopeKind.RESULT:
        return (requester.receiveAnswer(envelope, { connectionHandle, mayOvertake }), undefined);
      case EnvelopeKind.NOTIFICATION:
        return (receiveNotification(envelope, connectionHandle), undefined);
      case EnvelopeKind.CHUNK:
        return (receiveChunk(envelope, connectionHandle), undefined);
      // one for no transfer this side sends, or no subscription, may have crossed its end: dropped
      // in silence
      case EnvelopeKind.CREDIT:
        return envelope.header.paced === true
          ? (receiveSubscriptionCredit(envelope, connectionHandle), undefined)
          : (sendings.credit(
              { callId: envelope.header.callId, connectionHandle },
              envelope.header.creditEnd
            ),
            undefined);
      case EnvelopeKind.CANCEL:
        return (receiveCancel(envelope, connectionHandle), undefined);
    }
  };

  // * counted as its transport hands it, one within a telling among them, before it is taken: its
  // connection paused at a bound, the envelope that reached it taken all the same (spec 15.12)
  const receive = (
    message: Data | ITransportMessage,
    connectionHandle: Handle,
    options?: { sessionCameIn?: SessionCameIn | undefined }
  ): void => {
    intake.handed(connectionHandle, messageOf(message).data);
    take(message, connectionHandle, options);
  };

  const rejectPending = (reason: string, connectionHandle?: Handle): void => {
    // ! at once, though the rest may wait for a later turn: a signal that ends from now on ends no
    // call of the connection's
    callSignals.closed(connectionHandle);

    // ! asked within a telling, it is done in a later turn, behind what came before it (spec 9.0)
    if (telling.isTelling()) {
      return (
        queueMicrotask(() => {
          rejectPending(reason, connectionHandle);
        }),
        undefined
      );
    }

    // what the connection receives and sends, what it opened, its call ids reserved and what it was
    // told of its session go with it, before anything hears of it; its transfers first, so the
    // budget the received give back admits no opening about to go
    receivings.closeAll(connectionHandle);
    sendings.closeAll(connectionHandle);

    const rejected = requester.takeAll(connectionHandle);

    writer.forget(connectionHandle);

    // ! the calls it answers taken last, each counted closed once all are out: nothing of the
    // connection is held as any is counted
    const aborted = answeringCalls.takeAll(connectionHandle);

    // then each call waiting settled, and each signal aborted, application code last: a signal's
    // listeners run as it is aborted, and a call given it settled already fails as closed, not as a
    // cancel; a resolver hears its call's rejection a microtask later, its signal aborted
    rejected.reject(reason);

    heard(() => {
      for (const controller of aborted) {
        controller.abort(new DisconnectError(reason));
      }
    });
  };

  return {
    get isDisposed() {
      return isDisposeMarked;
    },
    get limits() {
      return limits;
    },

    answeredOf: ({ header }) => {
      return failuresAnswered.get(header);
    },
    answerInPlace,

    cancel: requester.cancel,
    gauges: () => {
      return mergeGauges([
        requester.gauges(),
        answeringCalls.gauges(),
        sendings.gauges(),
        receivings.gauges(),
        writer.gauges(),
      ]);
    },
    isAnswering: (request) => {
      return answeringCalls.isAnswering(request);
    },
    isDispatched: (header) => {
      return answeringCalls.controllerOf(header) !== undefined;
    },
    isReserved: (callId, connectionHandle) => {
      return requester.isReserved(callId, connectionHandle);
    },
    journal,
    receive,
    registerResolver: (resolver) => {
      const { maximumPayloadBytes, procedureName } = resolver;

      // * spec 16.10: its identity first, before any reason of the router's and its registry's
      checkDeclaration(resolver);

      if (!isPayloadLimit(maximumPayloadBytes)) {
        throw new ProgrammerError(
          `${procedureName}'s payload limit is a whole number above 0, not ${writtenOf(maximumPayloadBytes)}`
        );
      }

      if (resolvers.has(resolver)) {
        throw new ProgrammerError(`${procedureName} is already a registered resolver`);
      }

      // declared as it is registered: one the registry refuses is not registered either
      const series = metrics?.declareResolver(resolver, {
        notifies: typeof (resolver as { notify?: unknown }).notify === 'function',
      });

      resolvers.set(resolver, { resolver, series });
      journal.added(() => {
        resolvers.delete(resolver);
      });

      return series;
    },
    registerProtocolResolver: (resolver) => {
      resolvers.set(resolver, {
        resolver,
        series: metrics?.declareResolver(resolver, { notifies: false }),
      });
    },
    refuseAccess: async ({ connectionHandle, header }, { failure, reason }) => {
      const controller = answeringCalls.controllerOf(header);

      if (controller === undefined) {
        return;
      }

      const dispatched = { connectionHandle, controller, header };

      tellRefused(dispatched, { code: failure.code, reason, stage: 'credential' });
      await refusing(failure, dispatched);
    },
    rejectPending,
    rejectWaiting: requester.rejectWaiting,
    request: requester.request,
    reserve: requester.reserve,
    respond,
    send: (envelope, connectionHandle) => {
      return deliver(envelope, { connectionHandle });
    },
    sendNotification: async (payload, { callId, connectionHandle, series }) => {
      // set as its transport has it, out of the flow a type follows here
      let isHanded = false as boolean;

      try {
        await deliver(
          {
            header: { callId, kind: EnvelopeKind.NOTIFICATION },
            kind: EnvelopeKind.NOTIFICATION,
            payload,
          },
          {
            connectionHandle,
            onHandOff:
              series === undefined
                ? undefined
                : () => {
                    isHanded = true;
                    series.sent();
                  },
          }
        );
      } catch (reason) {
        // ! handed to its transport, and refused by it after, it keeps its count as sent
        if (!isHanded) {
          series?.failed();
        }

        throw reason;
      }
    },
    [Symbol.dispose]: () => {
      isDisposeMarked = true;
      callSignals.disposed();
      // * a transport outlives its router: each connection paused resumed at once, and none after
      intake.end();
      // * the state's mark, then every connection's calls let go, each call answering aborted too,
      // so what a resolution settles after dispatches nothing: at once, or — disposed within a
      // telling — in a later turn, behind what that turn sends (spec 9.0)
      telling.defer(() => {
        requester.endCancelled();
        isDisposed = true;
        rejectPending(`${DISPOSED} before the answer`);
      });
    },
  };
};
