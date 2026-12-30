import { expect, test } from '@playwright/test';
import { EnvelopeKind } from '../../../src/envelope/constants';
import { IDS, T0, TRAFFIC, TRAFFIC_HEARD_LATE } from '../../__tests__/traffic';
import type {
  ActivityRecord,
  ICallRecord,
  IConnectionRecord,
  IEnvelopeRecord,
} from '../../messages';
import { createCallBook, type ICallBook, NOTIFICATIONS_KEPT } from '../calls';
import { endOf, outcomeOf, statusOf } from '../facts';
import { stateAt } from '../state';

// helpers

const bookOf = (records: readonly ActivityRecord[], options?: { kept?: number }): ICallBook => {
  const book = createCallBook(options);

  for (const record of records) {
    book.take(record);
  }

  return book;
};

const callOf = (
  book: ICallBook,
  { callId, name }: { callId: number | undefined; name?: string | undefined }
) => {
  return book.calls.find((call) => {
    return call.callId === callId && (name === undefined || call.procedureName === name);
  });
};

const request = (callId: number, at: number): IEnvelopeRecord => {
  return {
    at,
    connectionHandle: 'server',
    direction: 'tx',
    header: { callId, kind: EnvelopeKind.REQUEST, procedureId: 3, serviceId: 1 },
    kind: 'envelope',
    source: 1,
  };
};

const made = (fields: Partial<ICallRecord>): ICallRecord => {
  return {
    callId: 21,
    connectionHandle: 'server',
    direction: 'tx',
    kind: 'call',
    procedureId: 3,
    procedureName: 'read',
    serviceId: 1,
    serviceRevision: 1,
    source: 1,
    startedAt: T0,
    type: 'request',
    ...fields,
  };
};

// definition

test.describe('createCallBook', () => {
  test('makes one call of its steps and its envelopes, by its call id on its connection, whichever comes first', () => {
    const book = bookOf(TRAFFIC);
    const whoami = callOf(book, { callId: IDS.whoami });

    expect(book.calls).toHaveLength(10);
    expect(whoami?.opening?.direction).toBe('tx');
    expect(whoami?.answer?.direction).toBe('rx');
    expect(whoami?.request?.header['kind']).toBe(EnvelopeKind.REQUEST);
    expect(whoami?.answerEnvelope?.header['kind']).toBe(EnvelopeKind.RESULT);
    expect(callOf(book, { callId: IDS.download })?.envelopes).toHaveLength(5);
    expect(callOf(book, { callId: IDS.slow })?.cancel?.header['kind']).toBe(EnvelopeKind.CANCEL);
  });

  test('reads a command the server made the other way round: its `rx` step opens it, its `tx` step answers', () => {
    const command = callOf(bookOf(TRAFFIC), { callId: IDS.command });

    expect(command).toMatchObject({ isIncoming: true, procedureName: 'clock' });
    expect(command?.opening?.direction).toBe('rx');
    expect(command?.answer?.direction).toBe('tx');
  });

  test("meets a notification's step with the envelope heard before it, and a subscription's end by its failure", () => {
    const counter = callOf(bookOf(TRAFFIC), { callId: IDS.counter });

    expect(
      counter?.notifications.map(({ step }) => {
        return step?.rx;
      })
    ).toEqual(['{"value": 42}', '{"value": 47}']);
    expect(counter?.endEnvelope?.header['kind']).toBe(EnvelopeKind.FAILURE);
  });

  test('keeps the notifications of a subscription it did not see open in that one call, named by their steps', () => {
    const book = bookOf(TRAFFIC_HEARD_LATE);
    const counter = callOf(book, { callId: IDS.counter });

    expect(counter).toMatchObject({ procedureId: 5, procedureName: 'counter', serviceId: 1 });
    expect(
      counter?.notifications.map(({ step }) => {
        return step?.rx;
      })
    ).toEqual(['{"value": 42}', '{"value": 47}']);
    expect(
      book.calls.filter(({ isNotification }) => {
        return isNotification;
      })
    ).toEqual([]);
  });

  test('names a subscription it did not see open by the step behind its own envelope, never by an earlier one that got none', () => {
    const heard = (callId: number): IEnvelopeRecord => {
      return {
        ...request(callId, T0),
        direction: 'rx',
        header: { callId, kind: EnvelopeKind.NOTIFICATION },
      };
    };
    const book = bookOf([
      heard(21),
      heard(23),
      made({ callId: undefined, direction: 'rx', type: 'notification' }),
    ]);

    expect(
      book.calls.map(({ callId, procedureName }) => {
        return [callId, procedureName];
      })
    ).toEqual([
      [21, undefined],
      [23, 'read'],
    ]);
  });

  test('meets the answer of a call refused before its id was drawn by its procedure and its start', () => {
    const read = callOf(bookOf(TRAFFIC), { callId: undefined, name: 'read' });

    expect(read?.opening?.direction).toBe('tx');
    expect(read?.answer?.error?.name).toBe('FailureError');
  });

  test('starts a new call when an id its router drew again opens another, never joining the ended one', () => {
    const book = bookOf([
      request(21, T0),
      made({}),
      made({ direction: 'rx', duration: 1 }),
      request(21, T0 + 10),
      made({ startedAt: T0 + 10 }),
    ]);

    expect(book.calls).toHaveLength(2);
    expect(book.calls[1]?.answer).toBeUndefined();
    expect(book.calls[1]?.request?.at).toBe(T0 + 10);
  });

  test('opens a call from its step alone, for one whose envelope never went', () => {
    const book = bookOf([
      made({}),
      made({ direction: 'rx', duration: 0, error: { message: 'too large', name: 'FailureError' } }),
    ]);

    expect(book.calls).toHaveLength(1);
    expect(book.calls[0]?.request).toBeUndefined();
  });

  test("keeps a subscription's last notifications and counts the others, and its last calls past what it keeps", () => {
    const notifications = Array.from(
      { length: NOTIFICATIONS_KEPT + 3 },
      (_, index): IEnvelopeRecord => {
        return {
          at: T0 + index,
          connectionHandle: 'server',
          direction: 'rx',
          header: { callId: 21, kind: EnvelopeKind.NOTIFICATION },
          kind: 'envelope',
          source: 1,
        };
      }
    );
    const subscription = bookOf([request(21, T0), ...notifications]).calls[0];

    expect(subscription?.notifications).toHaveLength(NOTIFICATIONS_KEPT);
    expect(subscription?.notificationsLetGo).toBe(3);

    const book = bookOf(
      [1, 3, 5].map((callId) => {
        return request(callId, T0);
      }),
      { kept: 2 }
    );

    expect(
      book.calls.map(({ callId }) => {
        return callId;
      })
    ).toEqual([3, 5]);
    expect(book.callsLetGo).toBe(1);
  });

  test('gives back the records it holds in the order it took them, and names a procedure as a step told it', () => {
    const book = bookOf(TRAFFIC);

    expect(book.recordsOf()).toEqual(TRAFFIC);
    expect(book.nameOf({ procedureId: 20, serviceId: 1, source: 1 })).toBe('clock');
    expect(book.nameOf({ procedureId: 1, serviceId: 0 })).toBe('authenticate');
    expect(book.nameOf({ procedureId: 99, serviceId: 1 })).toBeUndefined();
  });

  test('marks a gap among the calls, in its place', () => {
    const book = bookOf(TRAFFIC.slice(0, 4));

    book.mark({ at: T0, count: 12, kind: 'gap' });
    book.take(request(31, T0 + 1));

    expect(book.markers).toEqual([{ at: T0, count: 12, key: 2, kind: 'gap' }]);
    expect(book.calls.at(-1)?.key).toBe(3);
  });
});

test.describe("createCallBook, of a server's records", () => {
  const PEER = 'type=WS;ordinal=1';

  const serverBookOf = (records: readonly ActivityRecord[]): ICallBook => {
    const book = createCallBook({
      sideOf: () => {
        return 'server';
      },
    });

    for (const record of records) {
      book.take(record);
    }

    return book;
  };

  const crossing = (
    at: number,
    { direction, header }: Pick<IEnvelopeRecord, 'direction' | 'header'>
  ): IEnvelopeRecord => {
    return {
      at,
      connectionHandle: PEER,
      direction,
      header,
      kind: 'envelope',
      source: 1,
    };
  };

  const closed = (at: number): ActivityRecord => {
    return { at, connectionHandle: PEER, isOpen: false, kind: 'connection', source: 1 };
  };

  test("takes an answer to a request it did not see come as a call answered, an odd id its peer's", () => {
    const book = serverBookOf([
      crossing(T0, { direction: 'tx', header: { callId: 7, kind: EnvelopeKind.RESULT } }),
      crossing(T0, { direction: 'rx', header: { callId: 2, kind: EnvelopeKind.RESULT } }),
    ]);

    expect(
      book.calls.map(({ callId, isIncoming }) => {
        return { callId, isIncoming };
      })
    ).toEqual([
      { callId: 7, isIncoming: true },
      { callId: 2, isIncoming: false },
    ]);
  });

  test('draws no row of its own for a notification sent, whose envelopes join their subscriptions, and one for a notification that failed', () => {
    const sent = made({
      callId: undefined,
      connectionHandle: undefined,
      procedureName: 'news',
      type: 'notification',
    });
    const book = serverBookOf([
      crossing(T0, {
        direction: 'rx',
        header: {
          callId: 5,
          kind: EnvelopeKind.REQUEST,
          opensSubscription: true,
          procedureId: 3,
          serviceId: 1,
        },
      }),
      crossing(T0 + 1, { direction: 'tx', header: { callId: 5, kind: EnvelopeKind.RESULT } }),
      crossing(T0 + 2, { direction: 'tx', header: { callId: 5, kind: EnvelopeKind.NOTIFICATION } }),
      sent,
      { ...sent, error: { message: 'no such value', name: 'Error' } },
    ]);

    expect(
      book.calls.map((call) => {
        return [call.callId, call.isNotification, call.notifications.length];
      })
    ).toEqual([
      [5, false, 1],
      [undefined, true, 0],
    ]);
  });

  test('ends the calls and the subscriptions of a connection that closed, and starts another under an id drawn again', () => {
    const asked = (callId: number, at: number): IEnvelopeRecord => {
      return crossing(at, {
        direction: 'rx',
        header: {
          callId,
          kind: EnvelopeKind.REQUEST,
          opensSubscription: callId === 3,
          procedureId: 3,
          serviceId: 1,
        },
      });
    };
    const records = [
      asked(1, T0),
      asked(3, T0 + 1),
      crossing(T0 + 2, { direction: 'tx', header: { callId: 3, kind: EnvelopeKind.RESULT } }),
      closed(T0 + 9),
    ];
    const book = serverBookOf(records);

    expect(book.calls.map(outcomeOf)).toEqual([
      'its connection closed',
      "0 heard · ended by its connection's close",
    ]);
    expect(
      book.calls.map((call) => {
        return statusOf(call);
      })
    ).toEqual(['ended', 'closed']);
    expect(
      book.calls.map((call) => {
        return statusOf(call, T0 + 5);
      })
    ).toEqual(['flight', 'open']);
    expect(book.calls.map(endOf)).toEqual([T0 + 9, T0 + 9]);
    expect(book.recordsOf()).toEqual(records);

    book.take(asked(1, T0 + 20));
    expect(book.calls).toHaveLength(3);
  });

  test('draws one row for a call its connection closed under, its step before the close or after it, and one for the next of its id', () => {
    const opened = { callId: 21, kind: EnvelopeKind.REQUEST, procedureId: 3, serviceId: 1 };
    const failed = made({
      direction: 'rx',
      duration: 9,
      error: { message: 'the connection closed', name: 'DisconnectError' },
    });
    const gone = { ...closed(T0 + 9), connectionHandle: 'server' };
    // the connection after it, whose ids are drawn again
    const next = made({ startedAt: T0 + 20 });
    const served = serverBookOf([
      crossing(T0, { direction: 'rx', header: opened }),
      made({ connectionHandle: PEER, direction: 'rx' }),
      closed(T0 + 9),
      made({ connectionHandle: PEER, direction: 'tx', duration: 500 }),
    ]);

    expect(served.calls.map(outcomeOf)).toEqual(['its connection closed']);

    for (const ending of [
      [gone, failed],
      [failed, gone],
    ]) {
      expect(bookOf([made({}), ...ending, next]).calls.map(outcomeOf)).toEqual([
        'its connection closed',
        'waiting',
      ]);
    }
  });

  test('draws one row for a call whose envelopes and steps are told after the close of its connection, which they came before', () => {
    const served = { connectionHandle: PEER };
    const asked = crossing(T0, {
      direction: 'rx',
      header: { callId: 21, kind: EnvelopeKind.REQUEST, procedureId: 3, serviceId: 1 },
    });
    const steps = [
      made({ ...served, direction: 'rx' }),
      made({ ...served, direction: 'tx', duration: 5 }),
    ];

    // a request read as its connection ended, by a server whose router takes it in a later turn
    for (const told of [
      [asked, closed(T0 + 1), ...steps],
      [closed(T0 + 1), asked, ...steps],
      [closed(T0 + 1), asked],
    ]) {
      expect(serverBookOf(told).calls.map(outcomeOf)).toEqual(['its connection closed']);
    }

    // an answer that came with its connection's end, which its caller read
    const answered = bookOf([
      request(21, T0),
      made({}),
      { ...closed(T0 + 1), connectionHandle: 'server' },
      {
        ...request(21, T0 + 2),
        direction: 'rx',
        header: { callId: 21, kind: EnvelopeKind.RESULT },
      },
      made({ direction: 'rx', duration: 2 }),
    ]);

    expect(
      answered.calls.map((call) => {
        return statusOf(call);
      })
    ).toEqual(['answered']);
  });

  test('draws a call of a server started again as its own, whose connection has the handle of one closed before', () => {
    const served = { connectionHandle: PEER };
    const call = [
      crossing(T0 + 20, {
        direction: 'rx',
        header: { callId: 1, kind: EnvelopeKind.REQUEST, procedureId: 3, serviceId: 1 },
      }),
      made({ ...served, callId: 1, direction: 'rx' }),
    ];
    const opened: IConnectionRecord = {
      at: T0 + 10,
      connectionHandle: PEER,
      isOpen: true,
      kind: 'connection',
      source: 1,
    };
    const heard = serverBookOf([closed(T0), opened, ...call]);
    // its opening missed, by a panel that came back after it with its log preserved
    const missed = serverBookOf([closed(T0)]);

    missed.mark({ at: T0 + 10, kind: 'reload' });

    for (const record of call) {
      missed.take(record);
    }

    for (const { calls } of [heard, missed]) {
      expect(
        calls.map((each) => {
          return statusOf(each);
        })
      ).toEqual(['flight']);
    }

    // its REQUEST missed too: what answers it is not the answer of the call that ended before
    for (const startAgain of [
      (book: ICallBook): void => {
        book.mark({ at: T0 + 40, kind: 'reload' });
      },
      (book: ICallBook): void => {
        book.take({ ...opened, at: T0 + 40 });
      },
    ]) {
      const halved = serverBookOf([...call, closed(T0 + 30)]);

      startAgain(halved);
      halved.take(
        crossing(T0 + 50, { direction: 'tx', header: { callId: 1, kind: EnvelopeKind.RESULT } })
      );

      expect(halved.calls.map(outcomeOf)).toEqual(['its connection closed', '']);
    }
  });

  test('keeps the step of a call answered before its connection closed, and no step of an answer cut short', () => {
    const answeredWith = (
      header: IEnvelopeRecord['header'],
      chunks: readonly IEnvelopeRecord[] = []
    ): ICallBook => {
      return serverBookOf([
        crossing(T0, {
          direction: 'rx',
          header: { callId: 21, kind: EnvelopeKind.REQUEST, procedureId: 3, serviceId: 1 },
        }),
        made({ connectionHandle: PEER, direction: 'rx' }),
        crossing(T0 + 5, {
          direction: 'tx',
          header: { callId: 21, kind: EnvelopeKind.RESULT, ...header },
        }),
        ...chunks,
        closed(T0 + 6),
        made({ connectionHandle: PEER, direction: 'tx', duration: 5 }),
      ]);
    };
    const last = crossing(T0 + 5, {
      direction: 'tx',
      header: { callId: 21, isLast: true, kind: EnvelopeKind.CHUNK },
    });

    for (const book of [answeredWith({}), answeredWith({ total: 200_000 }, [last])]) {
      expect(
        book.calls.map((call) => {
          return [statusOf(call), call.answer?.duration];
        })
      ).toEqual([['answered', 5]]);
    }

    expect(answeredWith({ total: 200_000 }).calls.map(outcomeOf)).toEqual([
      'its connection closed',
    ]);
  });

  test('ends a call its cancel ended, whatever its step says: a timeout by its name, and a resolver that answers all the same', () => {
    const cancelled = (direction: 'rx' | 'tx', connectionHandle: string): IEnvelopeRecord => {
      return {
        ...crossing(T0 + 100, { direction, header: { callId: 21, kind: EnvelopeKind.CANCEL } }),
        connectionHandle,
      };
    };
    const asked = bookOf([
      made({ timeout: 100 }),
      cancelled('tx', 'server'),
      made({
        direction: 'rx',
        duration: 99,
        error: { message: 'no answer came', name: 'TimeoutError' },
      }),
    ]);
    const served = serverBookOf([
      made({ connectionHandle: PEER, direction: 'rx' }),
      cancelled('rx', PEER),
      made({ connectionHandle: PEER, direction: 'tx', duration: 500 }),
    ]);

    expect(asked.calls.map(outcomeOf)).toEqual(['timed out after 100 ms']);
    expect(served.calls.map(outcomeOf)).toEqual(['cancelled']);
  });

  test("announces no session of a server's own, whose clients each hold one", () => {
    const book = serverBookOf([
      crossing(T0, {
        direction: 'rx',
        header: { callId: 1, kind: EnvelopeKind.REQUEST, procedureId: 1, serviceId: 0 },
      }),
      crossing(T0 + 1, {
        direction: 'tx',
        header: { callId: 1, credentialScheme: 1, kind: EnvelopeKind.RESULT },
      }),
    ]);

    expect(stateAt(book.calls, T0 + 2).session.announced).toBeUndefined();
  });
});
