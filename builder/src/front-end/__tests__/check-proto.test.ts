import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test } from '@playwright/test';

import { checkRoots } from '../../check.ts';
import { InputError } from '../../diagnostics.ts';
import { deriveRoot, INTEROP_PROTO, RULE_FIXTURES, writeRoot } from './derive.ts';

// a file admitted by `file`, or by a session, of one service admitted by `service`, where given, and
// of its rpcs, each by its own admission where it states one
interface IContract {
  readonly file?: string;
  readonly service?: string;
  readonly rpcs: Readonly<Record<string, { readonly admission?: string; readonly command?: true }>>;
}

const SESSION = '{session: {}}';
const NONE = '{none: {}}';
const STAFF = '{hook: "staff"}';

const allOf = (rules: readonly string[]): string => {
  return `{all_of: {rules: [${rules.join(', ')}]}}`;
};

const contractOf = (contract: IContract): string => {
  const rpcs = Object.entries(contract.rpcs).map(([name, rpc], index) => {
    const admission = rpc.admission === undefined ? '' : ` admission: ${rpc.admission}`;
    const command = rpc.command === undefined ? '' : ' command: {}';

    return `  rpc ${name}(bead.Json) returns (bead.Json) {option (bead.procedure) = {id: ${String(index + 1)}${command}${admission}};}`;
  });

  return [
    'syntax = "proto3";',
    'package x.v1;',
    'import "bead/options.proto";',
    `option (bead.file) = {admission: ${contract.file ?? SESSION}};`,
    '// The office.',
    'service OfficeService {',
    `  option (bead.service) = {id: 1 revision: 1${contract.service === undefined ? '' : ` admission: ${contract.service}`}};`,
    ...rpcs,
    '}',
    '',
  ].join('\n');
};

let written = 0;

// each finding of `contract`, its rule and its message
const findingsOf = (contract: IContract): string[] => {
  written += 1;

  return checkRoots([
    writeRoot('x/v1/x.proto', { root: `x-${String(written)}`, text: contractOf(contract) }),
  ]).diagnostics.map((diagnostic) => {
    return `${diagnostic.rule} ${diagnostic.message}`;
  });
};

test('each fixture of test/proto/ gives its rule', () => {
  const rules = readdirSync(RULE_FIXTURES);

  expect(rules.length).toBeGreaterThan(0);

  for (const rule of rules) {
    const root = join(RULE_FIXTURES, rule);
    const expected = JSON.parse(readFileSync(join(root, 'expected.json'), 'utf8')) as unknown[];
    const checked = checkRoots([root]);

    expect(
      checked.diagnostics.map((diagnostic) => {
        return { rule: diagnostic.rule, line: diagnostic.line, column: diagnostic.column };
      }),
      rule
    ).toEqual(expected);
    expect(
      checked.diagnostics.map((diagnostic) => {
        return diagnostic.rule;
      }),
      rule
    ).toContain(rule);
  }
});

test('an admission written {} is ADMISSION_EMPTY', () => {
  const root = deriveRoot(INTEROP_PROTO, {
    root: 'admission-empty',
    change: (text) => {
      return text.replace(
        '      admission: {\n        session: {}\n      }\n',
        '      admission: {}\n'
      );
    },
  });
  const checked = checkRoots([root]);

  expect(
    checked.diagnostics.map((diagnostic) => {
      return diagnostic.rule;
    })
  ).toEqual(['ADMISSION_EMPTY']);
});

test("two kinds are buf's refusal, exit 2", () => {
  const root = deriveRoot(INTEROP_PROTO, {
    root: 'two-kinds',
    change: (text) => {
      return text.replace(
        '      command: {}\n',
        '      command: {}\n      notifies: {message: "bead.Json"}\n'
      );
    },
  });

  expect(() => {
    return checkRoots([root]);
  }).toThrow(InputError);
  expect(() => {
    return checkRoots([root]);
  }).toThrow(/oneof `?bead\.Procedure\.procedure_kind`? set multiple times/u);
});

test("a message of a service's C# namespace that takes the wiring's prefix is NAME_TARGET", () => {
  const root = deriveRoot(INTEROP_PROTO, {
    root: 'wiring-prefix',
    change: (text) => {
      return `${text}\n// A message named as a type of the C# wiring.\nmessage BeadWiringOptions {}\n`;
    },
  });
  const checked = checkRoots([root]);

  expect(
    checked.diagnostics.map((diagnostic) => {
      return diagnostic.rule;
    })
  ).toEqual(['NAME_TARGET']);
  expect(checked.diagnostics[0]?.message).toContain('BeadWiringOptions');
});

test("a message or enum named as a C# output type in the service's namespace is NAME_TARGET", () => {
  const root = deriveRoot(INTEROP_PROTO, {
    root: 'output-types',
    change: (text) => {
      return `${text}\nmessage HttpRoutes {}\nenum ServedProcedures { SERVED_PROCEDURES_UNSPECIFIED = 0; }\n`;
    },
  });
  const checked = checkRoots([root]);

  expect(
    checked.diagnostics.map(({ rule }) => {
      return rule;
    })
  ).toEqual(['NAME_TARGET']);
  expect(checked.diagnostics[0]?.message).toContain('HttpRoutes, ServedProcedures');
});

test('an admission of several rules that states no rule, or a rule of none, is ADMISSION_EMPTY, its rank named', () => {
  expect(findingsOf({ rpcs: { Orders: { admission: '{all_of: {}}' } } })).toEqual([
    'ADMISSION_EMPTY an all_of that states no rule: session or a hook, two at least',
  ]);
  expect(findingsOf({ rpcs: { Orders: { admission: allOf([SESSION, '{}']) } } })).toEqual([
    'ADMISSION_EMPTY rule 2 of its all_of states nothing: session or a hook',
  ]);
  expect(findingsOf({ service: allOf(['{}', STAFF]), rpcs: { Orders: {} } })).toEqual([
    'ADMISSION_EMPTY rule 1 of its all_of states nothing: session or a hook',
  ]);
});

test('an admission that leaves out a rule of the one it replaces and adds another is ADMISSION_RULE_LEFT_OUT, and one that only takes away never is', () => {
  const inherited = allOf([SESSION, STAFF]);
  const leftOut = (rule: string): string => {
    return `ADMISSION_RULE_LEFT_OUT Refund's admission replaces the one it inherits and leaves out ${rule}: write it too, in an all_of, or leave this warning out by its name`;
  };
  const refundIn = (service: string, admission: string): string[] => {
    return findingsOf({ service, rpcs: { Orders: {}, Refund: { admission } } });
  };

  expect(refundIn(inherited, allOf([SESSION, '{hook: "canRefund"}']))).toEqual([
    leftOut('the hook staff'),
  ]);
  expect(refundIn(SESSION, '{hook: "canRefund"}')).toEqual([leftOut('session')]);
  expect(findingsOf({ service: STAFF, rpcs: { Orders: {} } })).toEqual([
    "ADMISSION_RULE_LEFT_OUT OfficeService's admission replaces the one it inherits and leaves out session: write it too, in an all_of, or leave this warning out by its name",
  ]);

  for (const admission of [SESSION, STAFF, NONE, allOf([STAFF, SESSION])]) {
    expect(refundIn(inherited, admission), admission).toEqual([]);
  }

  expect(refundIn(SESSION, allOf([SESSION, '{hook: "canRefund"}']))).toEqual([]);
});

test('a command that states session or none where a hook is inherited gives no finding, nor does its service', () => {
  for (const service of [STAFF, allOf([SESSION, STAFF])]) {
    for (const admission of [SESSION, NONE]) {
      expect(
        findingsOf({ service, rpcs: { Orders: {}, AskName: { command: true, admission } } }).filter(
          (finding) => {
            return !finding.includes('OfficeService');
          }
        ),
        `${service} ${admission}`
      ).toEqual([]);
    }
  }

  expect(
    findingsOf({ file: STAFF, service: SESSION, rpcs: { AskName: { command: true } } })
  ).toEqual([]);
  // * one request among them, and the hook left out counts again
  expect(
    findingsOf({ file: STAFF, service: SESSION, rpcs: { AskName: { command: true }, Orders: {} } })
  ).toHaveLength(1);
});
