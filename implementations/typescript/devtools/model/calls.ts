// ── The panel's calls ─────────────────────────────────────────────────────────

// What the panel makes of the records the hook sends: one entry a call, its steps and its envelopes
// together, and the notifications a subscription heard. A step and its envelopes name their call by
// its call id on its connection (debugging 4.1, 5.1), which the call holds while it is open and its
// router may draw again once it ended (spec 9.1): the record that opens a call — its REQUEST, or
// its first step, whichever comes first — starts an entry, and every record after it under that id
// joins it until another opens. A call refused before its id was drawn names none, and its answer
// meets it by its procedure and its start. A notification's step names no call: it meets the
// NOTIFICATION envelope heard just before it, on its procedure. A subscription the panel did not see
// open, its list cleared or the panel opened since, learns its procedure from that step.

// dependencies

import { EnvelopeKind } from '../../src/envelope/constants';
import type { ActivityRecord, ICallRecord, IConnectionRecord, IEnvelopeRecord } from '../messages';

// interfaces

/** A notification a subscription heard: its envelope, its step, or both, and when. */
export interface INotificationHeard {
  /** When it was heard: its envelope's time, else its step's. */
  at: number;
  envelope?: IEnvelopeRecord | undefined;
  step?: ICallRecord | undefined;
}

/** A call, as the panel holds it: what opened it, what answered it, and what crossed between. */
export interface ICall {
  /** The step that answered it: a call made's `rx`, a command's `tx`. */
  answer?: ICallRecord | undefined;
  /** The RESULT or the FAILURE that answered it, the first that came. */
  answerEnvelope?: IEnvelopeRecord | undefined;
  callId?: number | undefined;
  /** The CANCEL that ended it. */
  cancel?: IEnvelopeRecord | undefined;
  /** The close of its connection, while its id was still its own: what is told of it later is past. */
  closing?: IConnectionRecord | undefined;
  connectionHandle?: string | undefined;
  /** A subscription's FAILURE, once its answer came. */
  endEnvelope?: IEnvelopeRecord | undefined;
  /** Its envelopes, in the order the hook heard them: its last {@link ENVELOPES_KEPT} at most. */
  envelopes: IEnvelopeRecord[];
  /** The envelopes left out of {@link ICall.envelopes}, its first ones. */
  envelopesLetGo: number;
  /** Whether the source answered it: a command its server made, or a request on a server. */
  isIncoming: boolean;
  /** Whether it is a notification heard with no subscription the panel holds, alone. */
  isNotification: boolean;
  /** Its place among the calls the panel took, in the order they opened: unlike its id, unique. */
  key: number;
  /** Its notifications, its last {@link NOTIFICATIONS_KEPT} at most. */
  notifications: INotificationHeard[];
  /** The notifications left out of {@link ICall.notifications}, its first ones. */
  notificationsLetGo: number;
  /** The step that opened it: a call made's `tx`, a command's `rx`. */
  opening?: ICallRecord | undefined;
  procedureId?: number | undefined;
  procedureName?: string | undefined;
  /** Its REQUEST envelope. */
  request?: IEnvelopeRecord | undefined;
  serviceId?: number | undefined;
  serviceRevision?: number | undefined;
  source: number;
}

/** A line between the calls: a burst the hook let go, or the page that came back. */
export interface IMarker {
  at: number;
  /** The records a gap let go. */
  count?: number | undefined;
  key: number;
  kind: 'gap' | 'reload';
}

/** The calls the panel holds, and what feeds them. */
export interface ICallBook {
  /** The calls it holds, in the order they opened: its last {@link ICallBookOptions.kept}. */
  readonly calls: readonly ICall[];
  /** The calls it let go, its first ones, past {@link ICallBookOptions.kept}. */
  readonly callsLetGo: number;
  /** Its markers, in their order among the calls. */
  readonly markers: readonly IMarker[];
  /** Marks a place between two calls: a gap of `count` records let go, or the page reloaded. */
  mark(marker: Omit<IMarker, 'key'>): void;
  /** A procedure's name, as a step of `source`'s told it, or of any client's. */
  nameOf(address: {
    procedureId: number;
    serviceId: number;
    source?: number | undefined;
  }): string | undefined;
  /** The records it holds, in the order it took them. */
  recordsOf(): ActivityRecord[];
  /** Takes one record, after those it took. */
  take(record: ActivityRecord): void;
}

export interface ICallBookOptions {
  /** The calls kept, past which the first are let go; 1,000 by default. */
  kept?: number | undefined;
  /** The side each source is, `client` unless it says otherwise. */
  sideOf?: ((source: number) => string | undefined) | undefined;
}

// constants

/** The calls a book keeps by default. */
export const CALLS_KEPT = 1_000;

/** The envelopes a call keeps, its last ones: a transfer may cross in thousands of chunks. */
export const ENVELOPES_KEPT = 200;

/** The notifications a subscription keeps, its last ones; the others are counted. */
export const NOTIFICATIONS_KEPT = 50;

/** The notification envelopes a source holds while their steps have yet to come. */
const PENDING_KEPT = 100;

/** The calls refused before their id was drawn, held while their answer may yet come. */
const UNNUMBERED_KEPT = 50;

/** The closes of a server's connections, held while what came before each may yet be told. */
const CLOSES_KEPT = 100;

// helpers

const kindOf = (envelope: IEnvelopeRecord): number => {
  return Number(envelope.header['kind']);
};

const isSameProcedure = (call: ICall, step: ICallRecord): boolean => {
  return (
    call.serviceId === undefined ||
    (call.serviceId === step.serviceId && call.procedureId === step.procedureId)
  );
};

/** Whether its answer crossed whole: in one envelope, or down to its last chunk. */
const hasAnswerCrossed = ({ answerEnvelope, envelopes }: ICall): boolean => {
  return (
    answerEnvelope !== undefined &&
    (answerEnvelope.header['total'] === undefined ||
      envelopes.some((envelope) => {
        return (
          envelope.direction === answerEnvelope.direction && envelope.header['isLast'] === true
        );
      }))
  );
};

const pushKept = <Item>(list: Item[], { item, kept }: { item: Item; kept: number }): number => {
  list.push(item);

  if (list.length <= kept) {
    return 0;
  }

  list.splice(0, list.length - kept);

  return 1;
};

// definition

/** A book of calls, empty, to feed record by record. */
export const createCallBook = (options?: ICallBookOptions): ICallBook => {
  const kept = options?.kept ?? CALLS_KEPT;
  const sideOf = options?.sideOf;
  const calls: ICall[] = [];
  const markers: IMarker[] = [];
  // the call open under each address: a source, its connection, a call id
  const open = new Map<string, ICall>();
  // each source's notification envelopes, waiting for their step
  const pending = new Map<number, { call: ICall; heard: INotificationHeard }[]>();
  const unnumbered: ICall[] = [];
  // the close of each of a server's connections, until its handle opens again: a server started again
  // numbers its connections from 1
  const closes = new Map<string, IConnectionRecord>();
  const names = new Map<string, string>();
  const order = new WeakMap<ActivityRecord, number>();
  let nextKey = 1;
  let callsLetGo = 0;
  let taken = 0;

  const addressOf = ({
    callId,
    connectionHandle,
    source,
  }: {
    callId: number;
    connectionHandle: string | undefined;
    source: number;
  }): string => {
    return `${String(source)}/${connectionHandle ?? ''}/${String(callId)}`;
  };

  const startCall = (fields: Partial<ICall> & { source: number }): ICall => {
    const call: ICall = {
      envelopes: [],
      envelopesLetGo: 0,
      isIncoming: false,
      isNotification: false,
      key: nextKey,
      notifications: [],
      notificationsLetGo: 0,
      ...fields,
    };

    nextKey += 1;
    calls.push(call);

    // the first calls go past what the book keeps, and what pointed at them with them
    while (calls.length > kept) {
      const [gone] = calls.splice(0, 1);

      callsLetGo += 1;

      for (const [address, held] of open) {
        if (held === gone) {
          open.delete(address);
        }
      }
    }

    while (
      markers.length > 0 &&
      calls.length > 0 &&
      (markers[0]?.key ?? 0) < (calls[0]?.key ?? 0)
    ) {
      markers.shift();
    }

    return call;
  };

  // ! a side tells a close as it hears it, and what came just before it in its router's turn, which can
  // be later (debugging 14.6): a call of a server's connection already closed starts closed
  const startAt = ({
    callId,
    connectionHandle,
    isIncoming,
    source,
  }: {
    callId: number;
    connectionHandle: string | undefined;
    isIncoming: boolean;
    source: number;
  }): ICall => {
    const call = startCall({
      callId,
      closing: closes.get(`${String(source)}/${connectionHandle ?? ''}/`),
      connectionHandle,
      isIncoming,
      source,
    });

    open.set(addressOf({ callId, connectionHandle, source }), call);

    return call;
  };

  const procedureOf = (step: ICallRecord): Partial<ICall> => {
    return {
      procedureId: step.procedureId,
      procedureName: step.procedureName,
      serviceId: step.serviceId,
      serviceRevision: step.serviceRevision,
    };
  };

  // * a call made is a request on a client and a command on a server; one answered, the other way
  const isServer = (source: number): boolean => {
    return sideOf?.(source) === 'server';
  };

  const isMadeStep = (step: ICallRecord): boolean => {
    return isServer(step.source) === (step.type === 'command');
  };

  const takeNotification = (step: ICallRecord): void => {
    // * a server's step tells one notification sent to every subscriber, whose envelopes each open
    // or join a row of their own; it stands as a row when it failed alone
    if (step.direction === 'tx' && step.error === undefined) {
      return;
    }

    const waiting = pending.get(step.source) ?? [];
    const index = waiting.findIndex(({ call }) => {
      return call.serviceId === step.serviceId && call.procedureId === step.procedureId;
    });
    const last = waiting.at(-1);
    let met = index === -1 ? undefined : waiting.splice(index, 1)[0];

    // * a call not seen open knows no procedure: the step is its when its envelope came last, since a
    // client tells the two in one turn
    if (met === undefined && last !== undefined && last.call.serviceId === undefined) {
      met = waiting.pop();
      Object.assign(last.call, procedureOf(step));
    }

    if (met !== undefined) {
      met.heard.step = step;

      return;
    }

    // a notification whose envelope the panel did not hear stands alone
    startCall({ ...procedureOf(step), isNotification: true, opening: step, source: step.source });
  };

  const takeStep = (step: ICallRecord): void => {
    names.set(
      `${String(step.source)}/${String(step.serviceId)}/${String(step.procedureId)}`,
      step.procedureName
    );

    if (step.type === 'notification') {
      takeNotification(step);

      return;
    }

    const isMade = isMadeStep(step);
    const isOpening = step.direction === (isMade ? 'tx' : 'rx');
    const { callId, connectionHandle, source } = step;

    if (callId === undefined) {
      if (isOpening) {
        unnumbered.push(
          startCall({ ...procedureOf(step), isIncoming: !isMade, opening: step, source })
        );
        unnumbered.splice(0, Math.max(0, unnumbered.length - UNNUMBERED_KEPT));

        return;
      }

      const index = unnumbered.findIndex((call) => {
        return (
          call.source === source &&
          call.opening?.startedAt === step.startedAt &&
          isSameProcedure(call, step)
        );
      });
      const [met] = index === -1 ? [] : unnumbered.splice(index, 1);

      if (met === undefined) {
        startCall({ ...procedureOf(step), answer: step, isIncoming: !isMade, source });
      } else {
        met.answer = step;
      }

      return;
    }

    const address = addressOf({ callId, connectionHandle, source });
    let call = open.get(address);

    if (isOpening) {
      // its REQUEST, heard first, opened it; any other record under its id was an earlier call's
      if (
        call === undefined ||
        (call.closing !== undefined && call.request === undefined) ||
        call.opening !== undefined ||
        call.answer !== undefined ||
        !isSameProcedure(call, step)
      ) {
        call = startAt({ callId, connectionHandle, isIncoming: !isMade, source });
      }

      Object.assign(call, procedureOf(step));
      call.opening = step;

      return;
    }

    // ! a call under way as its connection closed settles after the close is told: a call made by its
    // failure, a call answered by an answer that went nowhere, whole or in chunks; one whose answer
    // crossed keeps its step
    if (call?.closing !== undefined && !hasAnswerCrossed(call)) {
      return;
    }

    if (call === undefined || call.answer !== undefined) {
      call = startAt({ callId, connectionHandle, isIncoming: !isMade, source });
    }

    Object.assign(call, procedureOf(step));
    call.answer = step;
  };

  const takeEnvelope = (envelope: IEnvelopeRecord): void => {
    const callId = Number(envelope.header['callId']);
    const { connectionHandle, direction, source } = envelope;
    const kind = kindOf(envelope);
    const address = addressOf({ callId, connectionHandle, source });
    let call = open.get(address);

    if (kind === EnvelopeKind.REQUEST) {
      const isIncoming = direction === 'rx';

      if (
        call === undefined ||
        (call.closing !== undefined && call.opening === undefined) ||
        call.request !== undefined ||
        call.answer !== undefined ||
        call.isIncoming !== isIncoming
      ) {
        call = startAt({ callId, connectionHandle, isIncoming, source });
      }

      call.request = envelope;
      call.serviceId ??= Number(envelope.header['serviceId']);
      call.procedureId ??= Number(envelope.header['procedureId']);
    } else if (call === undefined) {
      // * an envelope of a call the panel did not see open: a server opens even call ids (spec 3.5)
      const isServerCall = callId % 2 === 0;

      call = startAt({
        callId,
        connectionHandle,
        isIncoming: isServerCall !== isServer(source),
        source,
      });
    }

    call.envelopesLetGo += pushKept(call.envelopes, { item: envelope, kept: ENVELOPES_KEPT });

    if (kind === EnvelopeKind.RESULT || kind === EnvelopeKind.FAILURE) {
      if (call.answerEnvelope === undefined) {
        call.answerEnvelope = envelope;
      } else if (kind === EnvelopeKind.FAILURE) {
        call.endEnvelope ??= envelope;
      }
    } else if (kind === EnvelopeKind.CANCEL) {
      call.cancel ??= envelope;
    } else if (kind === EnvelopeKind.NOTIFICATION) {
      const heard: INotificationHeard = { at: envelope.at, envelope };
      const waiting = pending.get(source) ?? [];

      call.notificationsLetGo += pushKept(call.notifications, {
        item: heard,
        kept: NOTIFICATIONS_KEPT,
      });

      if (direction === 'rx') {
        waiting.push({ call, heard });
        waiting.splice(0, Math.max(0, waiting.length - PENDING_KEPT));
        pending.set(source, waiting);
      }
    }
  };

  // a server started again gives the handles and the ids of its ended calls to others
  const forgetEnded = (prefix = ''): void => {
    for (const [address, call] of open) {
      if (call.closing !== undefined && address.startsWith(prefix)) {
        open.delete(address);
      }
    }
  };

  // the calls of a connection that closed are over, their ids drawn again by another alone
  const takeConnection = (record: IConnectionRecord): void => {
    const prefix = `${String(record.source)}/${record.connectionHandle}/`;

    if (record.isOpen) {
      closes.delete(prefix);

      if (isServer(record.source)) {
        forgetEnded(prefix);
      }

      return;
    }

    if (isServer(record.source)) {
      closes.set(prefix, record);

      for (const [first] of closes) {
        if (closes.size <= CLOSES_KEPT) {
          break;
        }

        closes.delete(first);
      }
    }

    for (const [address, call] of open) {
      if (address.startsWith(prefix)) {
        call.closing ??= record;
      }
    }
  };

  return {
    get calls() {
      return calls;
    },
    get callsLetGo() {
      return callsLetGo;
    },
    mark: (marker) => {
      if (marker.kind === 'reload') {
        closes.clear();
        forgetEnded();
      }

      markers.push({ ...marker, key: nextKey });
      nextKey += 1;
    },
    markers,
    nameOf: ({ procedureId, serviceId, source }) => {
      if (serviceId === 0 && procedureId === 1) {
        return 'authenticate';
      }

      const suffix = `/${String(serviceId)}/${String(procedureId)}`;

      if (source !== undefined) {
        const named = names.get(`${String(source)}${suffix}`);

        if (named !== undefined) {
          return named;
        }
      }

      for (const [address, name] of names) {
        if (address.endsWith(suffix)) {
          return name;
        }
      }

      return undefined;
    },
    recordsOf: () => {
      const records = calls.flatMap((call) => {
        return [
          ...(call.opening === undefined ? [] : [call.opening]),
          ...(call.answer === undefined ? [] : [call.answer]),
          ...call.envelopes,
          ...call.notifications.flatMap(({ step }) => {
            return step === undefined ? [] : [step];
          }),
          ...(call.closing === undefined ? [] : [call.closing]),
        ];
      });

      return [...new Set(records)].sort((one, other) => {
        return (order.get(one) ?? 0) - (order.get(other) ?? 0);
      });
    },
    take: (record) => {
      if (record.kind === 'participant') {
        return;
      }
      taken += 1;
      order.set(record, taken);

      switch (record.kind) {
        case 'call':
          takeStep(record);
          break;
        case 'connection':
          takeConnection(record);
          break;
        case 'envelope':
          takeEnvelope(record);
          break;
      }
    },
  };
};
