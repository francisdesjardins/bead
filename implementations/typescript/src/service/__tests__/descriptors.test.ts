import { expect, test } from '@playwright/test';
import { ProcedureKind } from '../../envelope/constants';
import { PAYLOAD_CODECS } from '../../envelope/payloads';
import { ProgrammerError } from '../../transport/errors';
import { commandOf, type IRequestInit, requestOf } from '../descriptors';

// helpers

const { text } = PAYLOAD_CODECS;

const sayHello = {
  admission: 'none',
  failures: {},
  procedure: { procedureId: 1, procedureName: 'sayHello', serviceId: 7, serviceRevision: 1 },
  request: text,
  result: text,
} as const;

// definition

test.describe('the descriptors', () => {
  test('makes a rule of every call, a session or a hook by its name', () => {
    const rules = [
      'none',
      'session',
      { hook: 'loud' },
      { allOf: ['session', { hook: 'loud' }] },
    ] as const;

    expect(
      rules.map((admission) => {
        return requestOf({ ...sayHello, admission }).admission;
      })
    ).toEqual(['none', 'session', { hook: 'loud' }, { allOf: ['session', { hook: 'loud' }] }]);
    expect(requestOf({ ...sayHello, admission: { hook: 'loud' } }).admission).toEqual({
      hook: 'loud',
    });
    expect(rules[0]).not.toEqual(rules[1]);
    expect(() => {
      return requestOf({ ...sayHello, admission: { hook: '' } });
    }).toThrow(ProgrammerError);
  });

  test('refuses an admission of several rules that holds fewer than two, or one twice', () => {
    const loud = { hook: 'loud' };
    const refusal =
      "sayHello's admission is none, session, a hook by name, or an allOf of two or more of the last two, each once";

    // * a length and a rule given twice no type holds; the rest, a caller without types may give
    for (const admission of [
      { allOf: [] },
      { allOf: ['session'] },
      { allOf: ['session', 'session'] },
      { allOf: [loud, 'session', { hook: 'loud' }] },
      { allOf: ['none', loud] },
      { allOf: ['session', { hook: '' }] },
      { allOf: ['session', { allOf: ['session', loud] }] },
      { allOf: ['session', loud], hook: 'loud' },
      { allOf: ['session', { allOf: [], hook: 'loud' }] },
      { allOf: 'session' },
      { allOf: null },
      { hooks: ['loud'] },
      null,
    ]) {
      expect(() => {
        return requestOf({ ...sayHello, admission } as never);
      }, JSON.stringify(admission)).toThrow(new ProgrammerError(refusal));
    }

    // the list given stays its caller's: the descriptor holds a copy
    const given: ('session' | { hook: string })[] = ['session', loud];
    const { admission } = requestOf({ ...sayHello, admission: { allOf: given } });

    given.shift();

    expect(admission).toEqual({ allOf: ['session', loud] });
    expect(Object.isFrozen(admission.allOf)).toBe(true);
  });

  test('holds no hook beside an allOf, nor a rule of several that is no session nor a hook, by its types', () => {
    const refused = [
      // @ts-expect-error: an admission of several rules names each hook in its list, never beside it
      { ...sayHello, admission: { allOf: ['session', { hook: 'loud' }], hook: 'loud' } },
      // @ts-expect-error: none asks nothing, so it stands alone
      { ...sayHello, admission: { allOf: ['none', { hook: 'loud' }] } },
      // @ts-expect-error: the rules of a list are no list
      { ...sayHello, admission: { allOf: ['session', { allOf: ['session', { hook: 'loud' }] }] } },
    ] as const satisfies readonly IRequestInit[];

    for (const init of refused) {
      expect(() => {
        return requestOf(init as never);
      }).toThrow(ProgrammerError);
    }
  });

  test("sets a request's kind, a notifying request's and a command's", () => {
    const request = requestOf(sayHello);
    const notifying = requestOf({ ...sayHello, notification: text });
    const command = commandOf(sayHello);

    expect(
      [request, notifying, command].map(({ procedure }) => {
        return procedure.procedureKind;
      })
    ).toEqual([ProcedureKind.REQUEST, ProcedureKind.NOTIFIES, ProcedureKind.COMMAND]);
    expect(Object.isFrozen(request)).toBe(true);
    expect(Object.isFrozen(request.procedure)).toBe(true);
    // * the procedure given stays as it was: the descriptor holds a copy
    expect(Object.hasOwn(sayHello.procedure, 'procedureKind')).toBe(false);
    // the same kind stated, it is taken
    expect(
      commandOf({ ...sayHello, procedure: { ...sayHello.procedure, procedureKind: 'command' } })
        .procedure.procedureKind
    ).toBe(ProcedureKind.COMMAND);
  });

  test('refuses a procedure that states another kind', () => {
    expect(() => {
      return requestOf({
        ...sayHello,
        procedure: { ...sayHello.procedure, procedureKind: 'command' },
      });
    }).toThrow(ProgrammerError);
    expect(() => {
      return requestOf({
        ...sayHello,
        notification: text,
        procedure: { ...sayHello.procedure, procedureKind: 'request' },
      });
    }).toThrow(ProgrammerError);
    expect(() => {
      return commandOf({
        ...sayHello,
        procedure: { ...sayHello.procedure, procedureKind: 'notifies' },
      });
    }).toThrow(ProgrammerError);
  });

  test('refuses a descriptor without a procedure', () => {
    for (const procedure of [undefined, null, 1, 'echo']) {
      expect(() => {
        return requestOf({ ...sayHello, procedure } as never);
      }).toThrow(new ProgrammerError('a descriptor holds its procedure'));
      expect(() => {
        return commandOf({ ...sayHello, procedure } as never);
      }).toThrow(new ProgrammerError('a descriptor holds its procedure'));
      expect(() => {
        return requestOf({ ...sayHello, notification: text, procedure } as never);
      }).toThrow(new ProgrammerError('a descriptor holds its procedure'));
    }
  });

  test('refuses a codec missing', () => {
    for (const init of [
      { ...sayHello, request: undefined },
      { ...sayHello, result: { decode: text.decode } },
      { ...sayHello, notification: { encode: text.encode } },
    ]) {
      expect(() => {
        return requestOf(init as never);
      }).toThrow(ProgrammerError);
    }

    // past the types: a command never notifies, a rule is one of three, a validate a function
    expect(() => {
      return commandOf({ ...sayHello, notification: text } as never);
    }).toThrow(ProgrammerError);
    expect(() => {
      return requestOf({ ...sayHello, admission: 'everyone' } as never);
    }).toThrow(ProgrammerError);
    expect(() => {
      return requestOf({ ...sayHello, validate: true } as never);
    }).toThrow(ProgrammerError);
  });
});
