// ── Debug records ─────────────────────────────────────────────────────────────

// What a debugging point tells a tool of what its sources tell it (debugging 14.3 to 14.6; decision
// 0065): each event, made a record of JSON's own values, no payload in it.

// dependencies

import { FailureError } from '../failures/errors';
import { CancelError, DisconnectError, TimeoutError } from '../transport/errors';
import { thrownMessage } from '../runtime/thrown-message';
import type { DebugDirection, IDebugEvent, RedactedHeader } from '../router/types';
import type { JsonValue } from '../envelope/payloads';
import type { IParticipantDebugEvent } from './participant';

// interfaces

/** An envelope a router of either side traced. */
export interface ITracedEnvelope {
  readonly connectionHandle: string;
  readonly direction: DebugDirection;
  readonly header: RedactedHeader;
}

// types

/** What a source tells while it is watched, by its kind. */
export type DebugTold =
  | { readonly error: unknown; readonly event: IDebugEvent; readonly kind: 'call' }
  | { readonly at: number; readonly info: ITracedEnvelope; readonly kind: 'envelope' }
  | {
      readonly at: number;
      readonly connectionHandle: string;
      readonly isOpen: boolean;
      readonly kind: 'connection';
    }
  | {
      readonly at: number;
      readonly event: IParticipantDebugEvent;
      readonly kind: 'participant';
    };

/** A record: an object of JSON, a member that has no value left out. */
export type DebugRecord = Readonly<Record<string, JsonValue>>;

// constants

/** The bytes of UTF-8 a record keeps of a detail, a message, a report and a topic (debugging 14.4). */
const MAXIMUM_TEXT_BYTES = 1_024;

// helpers

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** A text cut at what a record keeps, back to the start of the character the cut fell in. */
const cutOf = (text: string): string => {
  // ! `encodeInto` writes whole characters alone, and a lone surrogate as U+FFFD
  const bytes = new Uint8Array(MAXIMUM_TEXT_BYTES);
  const { written } = encoder.encodeInto(text, bytes);

  return decoder.decode(bytes.subarray(0, written));
};

const valueOf = (value: unknown): JsonValue => {
  if (typeof value === 'string') {
    return value.toWellFormed();
  }

  return Array.isArray(value) ? value.map(valueOf) : (value as JsonValue);
};

/** `members`, but those that have no value. */
const recordOf = (members: Readonly<Record<string, unknown>>): DebugRecord => {
  return Object.fromEntries(
    Object.entries(members).flatMap(([name, value]) => {
      return value === undefined ? [] : [[name, valueOf(value)]];
    })
  );
};

/** How a call this side made ended with no answer (debugging 9.6). */
const outcomeOf = (error: unknown): string | undefined => {
  if (error instanceof TimeoutError) {
    return 'timeout';
  }

  if (error instanceof CancelError) {
    return 'cancelled';
  }

  return error instanceof DisconnectError ? 'closed' : undefined;
};

const errorOf = (error: unknown, direction: DebugDirection): DebugRecord | undefined => {
  if (error === null || error === undefined) {
    return undefined;
  }

  if (error instanceof FailureError) {
    const { code, detail, scope } = error;

    return recordOf({ code, detail: detail === '' ? undefined : cutOf(detail), scope });
  }

  return recordOf({
    message: cutOf(error instanceof Error ? error.message : thrownMessage(error)),
    // a call answered ends with an answer, whatever error its resolver met on a call of its own
    outcome: direction === 'rx' ? outcomeOf(error) : undefined,
  });
};

const callOf = ({ error, event }: Extract<DebugTold, { kind: 'call' }>): DebugRecord => {
  const { options } = event;

  return recordOf({
    callId: event.callId,
    closeOnTimeout: options?.closeOnTimeout,
    connectionHandle: event.connectionHandle,
    destinationId: options?.destinationId,
    direction: event.direction,
    duration: event.duration,
    error: errorOf(error, event.direction),
    procedureId: event.procedureId,
    procedureName: event.procedureName,
    serviceId: event.serviceId,
    serviceRevision: event.serviceRevision,
    startedAt: event.startedAt,
    timeout: options?.timeout === Infinity ? 'never' : options?.timeout,
    type: event.type,
  });
};

/** A header's fields, each flag when it is true, its credential by its scheme's number alone. */
const headerOf = (header: RedactedHeader): DebugRecord => {
  const fields: Readonly<Record<string, unknown>> = { ...header };

  return recordOf({
    callId: fields['callId'],
    creditEnd: fields['creditEnd'],
    credentialScheme: fields['credentialScheme'],
    destinationId: fields['destinationId'],
    isLast: fields['isLast'],
    kind: fields['kind'],
    offset: fields['offset'],
    opensSubscription: fields['opensSubscription'] === true ? true : undefined,
    paced: fields['paced'] === true ? true : undefined,
    procedureId: fields['procedureId'],
    serviceId: fields['serviceId'],
    total: fields['total'],
  });
};

// ! section 13's fields by their names, and no other: an event of a participant an application wrote
// may hold more
const participantOf = ({ kind: parcelKind, ...event }: IParticipantDebugEvent): DebugRecord => {
  return recordOf({
    answers: event.answers,
    awaited: event.awaited,
    bound: event.bound,
    bytes: event.bytes,
    came: event.came,
    carriedBytes: event.carriedBytes,
    code: event.code,
    connection: event.connection,
    connectionHandle: event.connectionHandle,
    direction: event.direction,
    ended: event.ended,
    event: event.event,
    flags: event.flags,
    group: event.group,
    hasCredential: event.hasCredential,
    id: event.id,
    incarnation: event.incarnation,
    isHeld: event.isHeld,
    layout: event.layout,
    more: event.more,
    name: event.name,
    opener: event.opener,
    parcelKind,
    report: event.report === undefined ? undefined : cutOf(event.report),
    secure: event.secure,
    sequence: event.sequence,
    state: event.state,
    status: event.status,
    topic: event.topic === undefined ? undefined : cutOf(event.topic.join('\0')).split('\0'),
    verdict: event.verdict,
  });
};

const membersOf = (told: DebugTold): DebugRecord => {
  switch (told.kind) {
    case 'call':
      return callOf(told);
    case 'envelope': {
      const { connectionHandle, direction, header } = told.info;

      return { at: told.at, connectionHandle, direction, header: headerOf(header) };
    }
    case 'connection':
      return { at: told.at, connectionHandle: told.connectionHandle, isOpen: told.isOpen };
    case 'participant':
      return { at: told.at, ...participantOf(told.event) };
  }
};

// definition

/** What the source numbered `source` told, as a record (debugging 14.3). */
export const debugRecordOf = (source: number, told: DebugTold): DebugRecord => {
  return { ...membersOf(told), kind: told.kind, source };
};
