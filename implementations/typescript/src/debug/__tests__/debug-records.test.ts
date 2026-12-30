// ── Debug records ─────────────────────────────────────────────────────────────

// Bead's debug records, `spec/debug-records.json`, played against the TypeScript side's writer: the
// JSON a debugging point gives of each event, byte for byte. The other sides play the same file.

// dependencies

import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { readHeader } from '../../envelope/header';
import { PAYLOAD_CODECS } from '../../envelope/payloads';
import { SERVER_FAILURES } from '../../client';
import { FailureError, redactHeader } from '../../failures/errors';
import { CancelError, DisconnectError, TimeoutError } from '../../transport/errors';
import type { FailureScope } from '../../envelope/constants';
import type { IDebugEvent } from '../../router/types';
import { debugRecordOf, type DebugTold } from '../debug-records';
import type { IParticipantDebugEvent } from '../participant';

// interfaces

/** An event of the file, by its kind. */
interface IEventFixture {
  at: number;
  bytes: string;
  connectionHandle: string;
  direction: 'rx' | 'tx';
  failure?: { code: number; detail: string; scope: number };
  isOpen: boolean;
  kind: DebugTold['kind'];
  message?: string;
  options?: { closeOnTimeout?: boolean; destinationId?: number; timeout?: number | 'never' };
  outcome?: 'cancelled' | 'closed' | 'timeout';
  parcelKind?: string;
  source: number;
}

interface IRecordEntry {
  event: IEventFixture;
  name: string;
  record: string;
}

// constants

const { records: RECORDS } = JSON.parse(
  readFileSync(new URL('../../../../../spec/debug-records.json', import.meta.url), 'utf8')
) as { records: IRecordEntry[] };

const EVENT: IDebugEvent = {
  callId: 1,
  connectionHandle: 'server',
  direction: 'rx',
  duration: undefined,
  options: undefined,
  procedureId: 1,
  procedureName: 'echo',
  rx: undefined,
  serviceId: 1,
  serviceRevision: 1,
  startedAt: 0,
  tx: undefined,
  type: 'request',
};

// helpers

const errorOf = ({ failure, message, options, outcome }: IEventFixture): unknown => {
  if (failure !== undefined) {
    const { code, detail, scope } = failure;

    return new FailureError({ code, detail, scope: scope as FailureScope });
  }

  if (outcome === 'cancelled') {
    return new CancelError(message);
  }

  if (outcome === 'closed') {
    return new DisconnectError(message);
  }

  if (outcome === 'timeout') {
    return new TimeoutError(Number(options?.timeout), message);
  }

  return message === undefined ? null : new Error(message);
};

/** What a source would tell of an event of the file. */
const toldOf = (event: IEventFixture): DebugTold => {
  const { at, connectionHandle, direction, kind } = event;

  switch (kind) {
    case 'call': {
      const { failure: _failure, message: _message, options, source: _source, ...step } = event;
      const { timeout, ...others } = options ?? {};

      return {
        error: errorOf(event),
        event: {
          ...step,
          options:
            options === undefined
              ? undefined
              : { ...others, timeout: timeout === 'never' ? Infinity : timeout },
        } as unknown as IDebugEvent,
        kind,
      };
    }
    case 'envelope': {
      const read = readHeader(Buffer.from(event.bytes.replaceAll(' ', ''), 'hex'), SERVER_FAILURES);

      if (read === undefined) {
        throw new Error('the entry is no header');
      }

      return {
        at,
        info: { connectionHandle, direction, header: redactHeader(read.header) },
        kind,
      };
    }
    case 'connection':
      return { at, connectionHandle, isOpen: event.isOpen, kind };
    case 'participant': {
      const { at: _at, parcelKind, source: _source, ...fields } = event;

      return {
        at,
        event: { ...fields, kind: parcelKind } as unknown as IParticipantDebugEvent,
        kind,
      };
    }
  }
};

const writtenOf = (source: number, told: DebugTold): string => {
  return new TextDecoder().decode(PAYLOAD_CODECS.json.encode(debugRecordOf(source, told)));
};

// tests

test.describe('spec/debug-records.json', () => {
  for (const { event, name, record } of RECORDS) {
    test(name, () => {
      expect(writtenOf(event.source, toldOf(event))).toBe(record);
    });
  }
});

// debugging 14.4
test('a lone surrogate in a record is written U+FFFD, in a name as in an error', () => {
  expect(
    debugRecordOf(1, {
      error: new Error('half \ud83d'),
      event: { ...EVENT, procedureName: '\udc00' },
      kind: 'call',
    })
  ).toMatchObject({ error: { message: 'half \ufffd' }, procedureName: '\ufffd' });
});

// debugging 14.4
test('what a resolver threw that is no error is told by its text, or as none', () => {
  const messageOf = (error: unknown): unknown => {
    return debugRecordOf(1, { error, event: EVENT, kind: 'call' })['error'];
  };

  expect(messageOf('a text')).toEqual({ message: 'a text' });
  expect(messageOf({ secret: 1 })).toEqual({ message: 'Non-error thrown' });
  expect(messageOf(null)).toBeUndefined();
});
