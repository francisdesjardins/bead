// what a second init makes of a `beadc.yaml` its owner wrote, in the forms YAML gives one content

import { expect, test } from '@playwright/test';

import { InputError } from '../../diagnostics.ts';
import { addChoices, type IOutputRecord } from '../record.ts';

const SOCKET = { key: 'webSocket', kind: 'websocket' } as const;
const HTTP = { key: 'http', kind: 'http' } as const;
// an output with no wiring, the head of the wired one, and its server
const OTHER = ['  - language: typescript', '    out: other', '    server: {}'];
const HEAD = ['  - language: typescript', '    out: generated'];
const SERVER = ['    server:', '      transports:', '        webSocket: { kind: websocket }'];

const fileOf = (lines: readonly string[]): string => {
  return ['outputs:', ...lines, ''].join('\n');
};

// `text` with the choices asked for added to it
const addedTo = (
  text: string,
  asked: Partial<IOutputRecord> & { readonly selectors?: readonly string[] }
): string => {
  const { selectors = [], ...output } = asked;

  return addChoices(text, {
    output: {
      language: 'typescript',
      out: 'generated',
      procedures: [],
      gateway: false,
      ...output,
    },
    selectors,
  });
};

test('a selector goes after the last one of a list written a line each, and the line under it stays', () => {
  const asked = { server: [SOCKET], selectors: ['Demo/echo', 'Demo/shout'] };

  for (const [name, list, under] of [
    ['a comment beside it', ['          - Demo/echo # the first'], []],
    ['a comment under it', ['          - Demo/echo'], ['          # Demo/off, not yet']],
    ['a value on the line after its dash', ['          - >-', '            Demo/echo'], []],
  ] as const) {
    const above = [...HEAD, ...SERVER, '      procedures: # some', '        include:', ...list];
    const below = [...under, '    client: { transports: {} } # one a peer', '    wiring: {}'];

    expect(addedTo(fileOf([...above, ...below]), asked), name).toBe(
      fileOf([...above, '          - Demo/shout', ...below])
    );
  }
});

test('a side goes at the column of the output its owner wrote, whatever that column is', () => {
  const above = ['- language: typescript', '  out: generated'];

  expect(addedTo(fileOf([...above, '  wiring: {}']), { client: [HTTP] })).toBe(
    fileOf([...above, '  client:', '    transports:', '      http: { kind: http }', '  wiring: {}'])
  );
});

test('a transport after the last line of a file stands on a line of its own, never in its comment', () => {
  const text = fileOf([...HEAD, '    wiring: {}', ...SERVER]).trimEnd();

  for (const last of ['', ' # the first']) {
    expect(addedTo(`${text}${last}`, { server: [SOCKET, HTTP] })).toBe(
      `${text}${last}\n        http: { kind: http }\n`
    );
  }
});

test('an alias refuses the choice it would carry to another place, and no other', () => {
  const other = OTHER.with(-1, '    server: { procedures: { include: *some } }');
  const wired = (include: string): string[] => {
    return [...HEAD, `      procedures: { include: ${include} }`, '    wiring: {}'].toSpliced(
      HEAD.length,
      0,
      ...SERVER
    );
  };

  expect(
    addedTo(fileOf([...wired('&some [Demo/echo]'), ...other]), { server: [SOCKET, HTTP] })
  ).toContain(`${SERVER.join('\n')}\n        http: { kind: http }\n`);
  expect(() => {
    addedTo(fileOf([...wired('&some [Demo/echo]'), ...other]), {
      server: [SOCKET],
      selectors: ['Demo/shout'],
    });
  }).toThrow(
    new InputError(
      'init cannot add server.procedures.include: Demo/shout to beadc.yaml in the form it is written: write its output that holds `wiring` a key a line, `language` first, with no anchor or alias, then run init again'
    )
  );
});

test('a side goes to no other output, where the key it stands before opens its own', () => {
  const opened = [...OTHER, '  - wiring: {}', '    language: typescript', '    out: generated'];
  const inBraces = [...OTHER, '  - { language: typescript, out: generated, wiring: {} }'];

  for (const lines of [opened, inBraces]) {
    expect(() => {
      addedTo(fileOf(lines), { server: [SOCKET] });
    }).toThrow('init cannot add server to beadc.yaml in the form it is written');
  }
});
