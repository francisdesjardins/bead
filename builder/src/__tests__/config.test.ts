import path from 'node:path';

import { expect, test } from '@playwright/test';

import { againstOfText, type IConfig, isInside, parseConfig } from '../config.ts';
import { InputError } from '../diagnostics.ts';
import { DEFAULT_PROTO_RUNTIME, DEFAULT_RUNTIME } from '../targets/typescript/options.ts';

test("a path outside the folder is refused in Windows' forms, a backslash, a drive letter and a second drive, through path.win32", () => {
  const folder = 'C:\\work\\project';
  const win32 = path.win32;

  expect(isInside(folder, { target: 'proto', path: win32 })).toBe(true);
  expect(isInside(folder, { target: 'proto\\bead\\v1', path: win32 })).toBe(true);
  expect(isInside(folder, { target: 'C:\\work\\project\\proto', path: win32 })).toBe(true);
  expect(isInside(folder, { target: 'c:\\WORK\\Project\\proto', path: win32 })).toBe(true);
  expect(isInside(folder, { target: '..\\other', path: win32 })).toBe(false);
  expect(isInside(folder, { target: 'proto\\..\\..\\other', path: win32 })).toBe(false);
  expect(isInside(folder, { target: 'C:\\work\\other', path: win32 })).toBe(false);
  expect(isInside(folder, { target: 'D:\\project\\proto', path: win32 })).toBe(false);
  expect(isInside(folder, { target: '\\\\server\\share\\proto', path: win32 })).toBe(false);
  expect(() => {
    return parseConfig('version: 1\nsource:\n  proto: [D:\\proto]\n', { folder, path: win32 });
  }).toThrow(/outside the folder that holds beadc\.yaml.*move beadc\.yaml up/u);
  expect(
    parseConfig('version: 1\nsource:\n  proto: [proto]\nblueprint: gen\\bead.json\n', {
      folder,
      path: win32,
    })
  ).toEqual({
    folder,
    source: { proto: ['C:\\work\\project\\proto'] },
    blueprint: 'C:\\work\\project\\gen\\bead.json',
  });
});

test('reads its version, its source and its blueprint, each path under its folder', () => {
  const folder = '/work';
  const posix = path.posix;

  expect(parseConfig('version: 1\nsource:\n  proto: proto\n', { folder, path: posix })).toEqual({
    folder,
    source: { proto: ['/work/proto'] },
  });
  expect(
    parseConfig('version: 1\nsource:\n  blueprint: spec/a.json\n', { folder, path: posix })
  ).toEqual({ folder, source: { blueprint: '/work/spec/a.json' } });
  expect(isInside(folder, { target: '../other', path: posix })).toBe(false);
  expect(isInside(folder, { target: '/elsewhere', path: posix })).toBe(false);
});

test('refuses a key it does not read, and a source of neither or both kinds', () => {
  const refused = [
    'version: 1\nsource:\n  proto: [proto]\noutputs: []\n',
    'version: 2\nsource:\n  proto: [proto]\n',
    'version: 1\nsource:\n  proto: [proto]\n  blueprint: a.json\n',
    'version: 1\nsource: {}\n',
    'version: 1\nsource:\n  blueprint: a.json\nblueprint: b.json\n',
    'version: 1\nsource:\n  protos: [proto]\n',
    '- a list\n',
    'version: [1\n',
  ];

  for (const text of refused) {
    expect(() => {
      return parseConfig(text, { folder: '/work', path: path.posix });
    }, text).toThrow(InputError);
  }
});

test("reads an output's keys and refuses another, a C# output's namespace for a .proto or none for a blueprint, and messagesOut without external", () => {
  const folder = '/work';
  const posix = path.posix;
  const read = (outputs: string): IConfig => {
    return parseConfig(`version: 1\nsource:\n  blueprint: a.json\noutputs:\n${outputs}`, {
      folder,
      path: posix,
    });
  };

  expect(read('  - language: typescript\n    out: gen\n').outputs).toEqual([
    {
      language: 'typescript',
      out: '/work/gen',
      importExtension: 'ts',
      runtime: DEFAULT_RUNTIME,
      protoRuntime: DEFAULT_PROTO_RUNTIME,
      messages: 'generate',
    },
  ]);
  expect(
    read(
      [
        '  - language: typescript',
        '    out: interop/generated',
        '    importExtension: none',
        '    runtime: ../../src/service/service',
        '    protoRuntime: ../../src/proto/proto',
        '    messages: external',
        '    messagesOut: interop/messages',
        '',
      ].join('\n')
    ).outputs
  ).toEqual([
    {
      language: 'typescript',
      out: '/work/interop/generated',
      importExtension: 'none',
      runtime: '../../src/service/service',
      protoRuntime: '../../src/proto/proto',
      messages: 'external',
      messagesOut: '/work/interop/messages',
    },
  ]);

  expect(
    read('  - language: csharp\n    out: gen/cs\n    namespace: Acme.Greeter\n').outputs
  ).toEqual([
    { language: 'csharp', out: '/work/gen/cs', namespace: 'Acme.Greeter', messages: 'generate' },
  ]);
  expect(
    parseConfig(
      'version: 1\nsource:\n  proto: [proto]\noutputs:\n  - language: csharp\n    out: gen\n    messages: external\n',
      { folder, path: posix }
    ).outputs
  ).toEqual([{ language: 'csharp', out: '/work/gen', messages: 'external' }]);

  // ! a folder whose name opens another's is not inside it, and two outputs may read one messagesOut
  expect(
    read(
      [
        '  - language: typescript',
        '    out: gen',
        '  - language: typescript',
        '    out: gen2',
        '    messages: external',
        '    messagesOut: msgs',
        '  - language: typescript',
        '    out: gen3',
        '    importExtension: js',
        '    messages: external',
        '    messagesOut: msgs',
        '',
      ].join('\n')
    ).outputs
  ).toHaveLength(3);
  expect(() => {
    return parseConfig(
      'version: 1\nsource:\n  proto: [proto]\noutputs:\n  - language: csharp\n    out: gen\n    namespace: Acme\n',
      { folder, path: posix }
    );
  }).toThrow(/outputs\[0\]\.namespace: a \.proto's services take their file's/u);

  const refused: readonly (readonly [string, RegExp])[] = [
    ['  - language: csharp\n    out: gen\n', /outputs\[0\]\.namespace names the C# namespace/u],
    ['  - language: csharp\n    out: gen\n    namespace: Acme..X\n', /is a C# namespace/u],
    ['  - language: csharp\n    out: gen\n    namespace: 1Acme\n', /is a C# namespace/u],
    [
      '  - language: csharp\n    out: gen\n    namespace: Acme\n    importExtension: ts\n',
      /outputs\[0\]\.importExtension, a key/u,
    ],
    [
      '  - language: csharp\n    out: gen\n    namespace: Acme\n    messagesOut: msgs\n',
      /outputs\[0\]\.messagesOut, a key/u,
    ],
    [
      '  - language: csharp\n    out: gen\n    namespace: Acme\n    messages: none\n',
      /generate or external/u,
    ],
    ['  - language: go\n    out: gen\n', /outputs\[0\]\.language: typescript, csharp or rust/u],
    [
      '  - language: typescript\n    out: gen\n    namespace: X\n',
      /outputs\[0\]\.namespace, a key/u,
    ],
    ['  - language: typescript\n', /outputs\[0\]\.out is a path/u],
    ['  - language: typescript\n    out: ../gen\n', /outside the folder/u],
    ['  - language: typescript\n    out: gen\n    importExtension: mjs\n', /none, js or ts/u],
    ['  - language: typescript\n    out: gen\n    runtime: ./service.ts\n', /names no extension/u],
    [
      '  - language: typescript\n    out: gen\n    runtime: /abs/service\n',
      /runtime is a package's name/u,
    ],
    [
      '  - language: typescript\n    out: gen\n    protoRuntime: ./records.ts\n',
      /protoRuntime: \.\/records\.ts names no extension/u,
    ],
    [
      '  - language: typescript\n    out: gen\n    protoRuntime: /abs/records\n',
      /protoRuntime is a package's name/u,
    ],
    ['  - language: typescript\n    out: gen\n    messages: none\n', /generate or external/u],
    ['  - language: typescript\n    out: gen\n    messagesOut: msgs\n', /messagesOut/u],
    ['  - language: typescript\n    out: gen\n    messages: external\n', /messagesOut/u],
    [
      '  - language: typescript\n    out: gen\n  - language: typescript\n    out: ./gen\n',
      /two outputs write one folder/u,
    ],
    // one output inside another, either way, in each language; another's messagesOut inside one
    [
      '  - language: typescript\n    out: gen\n  - language: typescript\n    out: gen/web\n',
      /outputs\[0\]\.out and outputs\[1\]\.out lie one inside the other/u,
    ],
    [
      '  - language: csharp\n    out: gen/web\n    namespace: Acme\n  - language: csharp\n    out: gen\n    namespace: Acme\n',
      /outputs\[0\]\.out and outputs\[1\]\.out lie one inside the other/u,
    ],
    [
      '  - language: typescript\n    out: gen\n  - language: typescript\n    out: web\n    messages: external\n    messagesOut: gen/own\n',
      /outputs\[0\]\.out and outputs\[1\]\.messagesOut lie one inside the other/u,
    ],
    [
      '  - language: typescript\n    out: web\n    messages: external\n    messagesOut: msgs\n  - language: typescript\n    out: msgs\n',
      /outputs\[1\]\.out and outputs\[0\]\.messagesOut lie one inside the other/u,
    ],
    ['  []\n', /outputs lists one output at least/u],
  ];

  for (const [outputs, reason] of refused) {
    expect(() => {
      return read(outputs);
    }, outputs).toThrow(reason);
  }
});

test('an earlier beadc.yaml gives its source and blueprint, its outputs unread', () => {
  const folder = '/earlier';
  const posix = path.posix;
  const later = [
    'version: 1',
    'source:',
    '  proto: [proto]',
    'blueprint: gen/a.blueprint.json',
    'lint: strict',
    'outputs:',
    '  - language: typescript',
    '    out: gen/typescript',
    '    dropped: true',
    '',
  ].join('\n');

  expect(() => {
    return parseConfig(later, { folder, path: posix });
  }).toThrow(InputError);
  expect(againstOfText(later, { folder, path: posix })).toEqual({
    folder,
    source: { proto: ['/earlier/proto'] },
    blueprint: '/earlier/gen/a.blueprint.json',
  });
  expect(
    againstOfText('version: 1\nsource:\n  blueprint: spec/a.json\noutputs: []\n', {
      folder,
      path: posix,
    })
  ).toEqual({ folder, source: { blueprint: '/earlier/spec/a.json' } });

  for (const refused of [
    'version: 2\nsource:\n  proto: [proto]\n',
    'version: 1\nsource:\n  proto: [../proto]\n',
    'version: 1\nsource:\n  blueprint: a.json\nblueprint: b.json\n',
  ]) {
    expect(() => {
      return againstOfText(refused, { folder, path: posix });
    }, refused).toThrow(InputError);
  }
});

test("reads clean, buf's opt-in, off unless set, and refuses one that is no boolean", () => {
  const folder = '/work';
  const read = (clean: string): IConfig => {
    return parseConfig(`version: 1\nsource:\n  blueprint: api.json\n${clean}`, {
      folder,
      path: path.posix,
    });
  };

  expect(read('').clean).toBeUndefined();
  expect(read('clean: false\n').clean).toBeUndefined();
  expect(read('clean: true\n').clean).toBe(true);
  expect(() => {
    return read('clean: yes please\n');
  }).toThrow(InputError);
});

test("reads keepValidateOptions, protovalidate's options kept in the messages an output generates, and only there", () => {
  const folder = '/work';
  const read = (output: string): IConfig => {
    return parseConfig(
      `version: 1\nsource:\n  proto: [proto]\noutputs:\n  - language: typescript\n    out: gen/ts\n${output}`,
      { folder, path: path.posix }
    );
  };
  const readCSharp = (output: string): IConfig => {
    return parseConfig(
      `version: 1\nsource:\n  proto: [proto]\noutputs:\n  - language: csharp\n    out: gen/cs\n${output}`,
      { folder, path: path.posix }
    );
  };

  expect(read('').outputs?.[0]?.keepValidateOptions).toBeUndefined();
  expect(read('    keepValidateOptions: true\n').outputs?.[0]?.keepValidateOptions).toBe(true);
  expect(readCSharp('    keepValidateOptions: true\n').outputs?.[0]?.keepValidateOptions).toBe(
    true
  );
  expect(read('    keepValidateOptions: false\n').outputs?.[0]?.keepValidateOptions).toBe(false);
  expect(() => {
    return read('    keepValidateOptions: kept\n');
  }).toThrow('outputs[0].keepValidateOptions is true or false');
  expect(() => {
    return read(
      '    messages: external\n    messagesOut: gen/messages\n    keepValidateOptions: true\n'
    );
  }).toThrow(
    "outputs[0].keepValidateOptions keeps protovalidate's options in the messages beadc generates, and only then"
  );
});

test("reads http's prefix, openapi's out, title, security and problemTypes, an output's gateway, its runtime and keepHttpOptions, and refuses each off its form", () => {
  const folder = '/work';
  const read = (text: string): IConfig => {
    return parseConfig(`version: 1\nsource:\n  proto: [proto]\n${text}`, {
      folder,
      path: path.posix,
    });
  };
  const output = (keys: string): string => {
    return `outputs:\n  - language: typescript\n    out: gen/ts\n${keys}`;
  };

  expect(read('').http).toBeUndefined();
  expect(read('http:\n  prefix: /rpc/v1\n').http).toEqual({ prefix: '/rpc/v1' });
  expect(read('http: {}\n').http).toEqual({ prefix: '/api' });
  expect(
    read(
      'openapi:\n  out: gen/openapi.json\n  title: Hello\n  security: {type: apiKey, in: header, name: x-key}\n  problemTypes: https://example.com/problems/\n'
    ).openapi
  ).toEqual({
    out: '/work/gen/openapi.json',
    title: 'Hello',
    security: { type: 'apiKey', in: 'header', name: 'x-key' },
    problemTypes: 'https://example.com/problems/',
  });

  const [typescript] = read(output('    gateway: {}\n    keepHttpOptions: true\n')).outputs ?? [];

  expect(typescript).toMatchObject({
    gateway: { runtime: '@francisdesjardins/bead/transcoding' },
    keepHttpOptions: true,
  });
  expect(read(output('')).outputs?.[0]).not.toHaveProperty('gateway');
  expect(
    read(output('    gateway:\n      runtime: ../runtime/transcoding\n')).outputs?.[0]
  ).toMatchObject({ gateway: { runtime: '../runtime/transcoding' } });

  for (const [text, refusal] of [
    ['http:\n  prefix: api\n', 'http.prefix is / and segments'],
    ['http:\n  prefix: /api/\n', 'http.prefix is / and segments'],
    ['http:\n  prefix: /a/../b\n', 'http.prefix is / and segments'],
    ['http:\n  port: 80\n', 'http.port, a key beadc does not read'],
    [
      'openapi:\n  security: {type: magic}\n',
      'openapi.security is an OpenAPI Security Scheme Object',
    ],
    ['openapi:\n  problemTypes: problems/\n', 'openapi.problemTypes is an absolute URI'],
    [
      'openapi:\n  problemTypes: "https://e.com/p\\x01q/"\n',
      'openapi.problemTypes is an absolute URI',
    ],
    [
      'openapi:\n  problemTypes: "https://e.com/p\\uD800q/"\n',
      'openapi.problemTypes is an absolute URI',
    ],
    [
      'openapi:\n  problemTypes: "https://e.com/p\\u00E9/"\n',
      'openapi.problemTypes is an absolute URI',
    ],
    ['openapi:\n  out: ../openapi.json\n', 'openapi.out: ../openapi.json is outside the folder'],
    [output('    gateway:\n      runtime: /runtime\n'), 'outputs[0].gateway.runtime is a package'],
    [
      output('    gateway:\n      runtime: ../runtime.ts\n'),
      'outputs[0].gateway.runtime: ../runtime.ts names no extension',
    ],
    [
      output('    messages: external\n    messagesOut: gen/messages\n    keepHttpOptions: true\n'),
      'outputs[0].keepHttpOptions keeps google.api.http in the messages beadc generates, and only then',
    ],
  ] as const) {
    expect(() => {
      return read(text);
    }, text).toThrow(refusal);
  }
});

test("reads an output's server, its transports, client and gateway, each a selection or a list of them, in the order written", () => {
  const [typescript, csharp] =
    parseConfig(
      [
        'version: 1',
        'source:',
        '  proto: [proto]',
        'outputs:',
        '  - language: typescript',
        '    out: gen/ts',
        '    server:',
        '      transports:',
        '        webSocket: {}',
        '        orders: { procedures: { include: [Shop/placeOrder, Shop/cancelOrder] } }',
        '        none: { procedures: [] }',
        '    gateway:',
        '      procedures: { kind: [request], idempotencyLevel: [NO_SIDE_EFFECTS] }',
        '  - language: csharp',
        '    out: gen/cs',
        '    server:',
        '      procedures: [{ include: [Shop/*], exclude: [Shop/watch] }, { kind: [command] }]',
        '    client: {}',
        '',
      ].join('\n'),
      { folder: '/work', path: path.posix }
    ).outputs ?? [];

  expect(typescript).toMatchObject({
    server: {
      transports: [
        { key: 'webSocket' },
        {
          key: 'orders',
          procedures: [{ include: ['Shop/placeOrder', 'Shop/cancelOrder'] }],
        },
        { key: 'none', procedures: [] },
      ],
    },
    gateway: {
      procedures: [{ kind: ['request'], idempotencyLevel: ['NO_SIDE_EFFECTS'] }],
      runtime: '@francisdesjardins/bead/transcoding',
    },
  });
  expect(typescript).not.toHaveProperty('client');
  expect(typescript?.server?.transports?.[0]).not.toHaveProperty('procedures');
  expect(csharp).toMatchObject({
    server: {
      procedures: [{ include: ['Shop/*'], exclude: ['Shop/watch'] }, { kind: ['command'] }],
    },
    client: {},
  });
  expect(csharp?.server).not.toHaveProperty('transports');
});

test('refuses http and httpRuntime naming their successor, and a server, client or gateway off its form', () => {
  const read = (language: string, keys: string): IConfig => {
    return parseConfig(
      `version: 1\nsource:\n  proto: [proto]\noutputs:\n  - language: ${language}\n    out: gen/x\n${keys}`,
      { folder: '/work', path: path.posix }
    );
  };

  for (const [language, keys, refusal] of [
    [
      'typescript',
      '    http: true\n',
      'outputs[0].http is no key beadc reads: said by gateway: {}, decision 0048',
    ],
    [
      'csharp',
      '    http: true\n',
      'outputs[0].http is no key beadc reads: said by gateway: {}, decision 0048',
    ],
    [
      'typescript',
      '    httpRuntime: ../runtime\n',
      'outputs[0].httpRuntime is no key beadc reads: said by gateway.runtime',
    ],
    [
      'csharp',
      '    gateway:\n      runtime: ../runtime\n',
      'outputs[0].gateway.runtime, a key beadc does not read',
    ],
    [
      'typescript',
      '    server: true\n',
      'outputs[0].server is a mapping of procedures and transports',
    ],
    [
      'typescript',
      '    server:\n      serves: {}\n',
      'outputs[0].server.serves, a key beadc does not read',
    ],
    ['typescript', '    client: []\n', 'outputs[0].client is a mapping of procedures'],
    [
      'typescript',
      '    server:\n      transports: [webSocket]\n',
      'outputs[0].server.transports is a mapping',
    ],
    [
      'typescript',
      '    server:\n      transports:\n        WebSocket: {}\n',
      'outputs[0].server.transports.WebSocket: a key is an ASCII lower-case letter',
    ],
    [
      'typescript',
      '    server:\n      transports:\n        admin:\n          transport: mqtt\n',
      'outputs[0].server.transports.admin.transport, a key beadc does not read',
    ],
    [
      'typescript',
      '    client:\n      procedures: { effects: [none] }\n',
      'outputs[0].client.procedures.effects, a key beadc does not read',
    ],
    [
      'typescript',
      '    client:\n      procedures: [{ kind: [query] }]\n',
      'outputs[0].client.procedures[0].kind[0] is request, notifies or command',
    ],
    [
      'typescript',
      '    gateway:\n      procedures: { idempotencyLevel: [SAFE] }\n',
      'outputs[0].gateway.procedures.idempotencyLevel[0] is NO_SIDE_EFFECTS, IDEMPOTENT or IDEMPOTENCY_UNKNOWN',
    ],
    [
      'typescript',
      '    server:\n      procedures: { include: [sayHello] }\n',
      'outputs[0].server.procedures.include[0] is Service/procedure or Service/*',
    ],
    [
      'typescript',
      '    server:\n      procedures: { exclude: Hello/* }\n',
      'outputs[0].server.procedures.exclude is a list of Service/procedure or Service/*',
    ],
  ] as const) {
    expect(() => {
      return read(language, keys);
    }, keys).toThrow(refusal);
  }
});

test('a C# transport key that names a member of object is NAME_TARGET', () => {
  const details = { folder: '/work', path: path.posix };
  const output =
    'version: 1\nsource: { proto: [proto] }\noutputs:\n  - language: csharp\n    out: gen\n';

  for (const [side, wiring] of [
    ['server', ''],
    ['client', '    wiring: {}\n'],
  ]) {
    expect(() => {
      return parseConfig(
        `${output}    ${side}: { transports: { getType: { kind: mqtt } } }\n${wiring}`,
        details
      );
    }).toThrow(`${side}.transports.getType: GetType is a member of object in C#`);
  }

  expect(() => {
    return parseConfig(
      `${output}    client: { transports: { getType: { kind: mqtt } } }\n`,
      details
    );
  }).not.toThrow();
});

test('the name of the C# selection type is NAME_TARGET as a server transport key', () => {
  const details = { folder: '/work', path: path.posix };

  expect(() => {
    return parseConfig(
      'version: 1\nsource: { proto: [proto] }\noutputs:\n  - language: csharp\n    out: gen\n    server: { transports: { servedProcedures: {} } }\n',
      details
    );
  }).toThrow(
    'server.transports.servedProcedures: ServedProcedures is the C# type that holds these selections'
  );
});

test("reads init's choices, a contract's version, a source's contract, each transport's kind, a client's transports and wiring", () => {
  const folder = '/work';
  const posix = path.posix;
  const service = parseConfig(
    [
      'version: 1',
      'init: { beadc: 0.18.0, name: station, layout: procedure }',
      'source:',
      '  proto: [contract/proto]',
      '  contract: { path: contract, version: 1.2.0 }',
      'outputs:',
      '  - language: typescript',
      '    out: gen',
      '    server:',
      '      transports:',
      '        webSocket: { kind: websocket }',
      '    client:',
      '      transports:',
      '        webSocket: { kind: websocket }',
      '    wiring: {}',
      '',
    ].join('\n'),
    { folder, path: posix }
  );

  expect(service.init).toEqual({ beadc: '0.18.0', name: 'station', layout: 'procedure' });
  expect(service.sourceContract).toEqual({ path: '/work/contract', version: '1.2.0' });
  expect(service.outputs?.[0]).toMatchObject({
    server: { transports: [{ key: 'webSocket', kind: 'websocket' }] },
    client: { transports: [{ key: 'webSocket', kind: 'websocket' }] },
    wiring: true,
  });
  expect(
    parseConfig(
      'version: 1\ninit: { beadc: 0.18.0, name: station }\ncontract: { version: 0.1.0 }\nsource:\n  proto: [proto]\n',
      { folder, path: posix }
    )
  ).toMatchObject({ init: { beadc: '0.18.0', name: 'station' }, contract: { version: '0.1.0' } });
});

test('takes a wiring on each output of a file, and holds each to its own transports', () => {
  const of = (kind: string): string => {
    return [
      'version: 1',
      'source:',
      '  proto: [proto]',
      'outputs:',
      ...['gen', 'other'].flatMap((out, at) => {
        return [
          '  - language: typescript',
          `    out: ${out}`,
          '    server:',
          '      transports:',
          `        webSocket: {${at === 0 ? ' kind: websocket ' : kind}}`,
          '    wiring: {}',
        ];
      }),
      '',
    ].join('\n');
  };
  const details = { folder: '/work', path: path.posix };

  expect(
    parseConfig(of(' kind: websocket '), details).outputs?.map((output) => {
      return output.wiring;
    })
  ).toEqual([true, true]);
  expect(() => {
    return parseConfig(of(''), details);
  }).toThrow(/outputs\[1\]\.server.*webSocket names no kind.*\(WIRING_KIND_MISSING\)/u);
});

test('refuses a transport of a wiring with no kind and two that listen of one type, in the order it reads them', () => {
  const folder = '/work';
  const posix = path.posix;
  const output = (sides: string, out = 'gen'): string => {
    return `  - language: typescript\n    out: ${out}\n${sides}    wiring: {}\n`;
  };
  const server = (entries: string): string => {
    return `    server:\n      transports:\n${entries}`;
  };
  const of = (outputs: string): string => {
    return `version: 1\nsource:\n  proto: [proto]\noutputs:\n${outputs}`;
  };
  const refusalOf = (text: string): string => {
    try {
      parseConfig(text, { folder, path: posix });
    } catch (error) {
      expect(error).toBeInstanceOf(InputError);

      return (error as Error).message;
    }

    throw new Error('taken');
  };
  const webSocket = '        webSocket: { kind: websocket }\n';

  expect(refusalOf(of(output(server('        webSocket: {}\n'))))).toMatch(
    /webSocket names no kind.*\(WIRING_KIND_MISSING\)/u
  );
  expect(refusalOf(of(output('')))).toMatch(/\(WIRING_KIND_MISSING\)/u);
  expect(
    refusalOf(of(output(server(`${webSocket}        second: { kind: websocket }\n`))))
  ).toMatch(/webSocket and second are both websocket.*\(WIRING_KIND_TWICE, spec 15\.14\)/u);
  // * in the order it reads beadc.yaml: the server's keys, then the client's, the first refusal
  expect(
    refusalOf(
      of(
        output(
          server(
            '        first: { kind: websocket }\n        second: { kind: websocket }\n        third: {}\n'
          )
        )
      )
    )
  ).toMatch(/server\.transports: first and second are both websocket.*\(WIRING_KIND_TWICE/u);
  expect(
    refusalOf(
      of(
        output(
          `${server(
            '        first: { kind: mqtt }\n        second: { kind: websocket }\n        third: { kind: websocket }\n'
          )}    client:\n      transports:\n        fourth: {}\n`
        )
      )
    )
  ).toMatch(/server\.transports: second and third are both websocket.*\(WIRING_KIND_TWICE/u);
  // * several keys of a broker kind are one broker transport, and a gateway is wired
  expect(() => {
    return parseConfig(
      of(
        output(
          `${server(
            `${webSocket}        http: { kind: http }\n        mqtt: { kind: mqtt }\n        other: { kind: mqtt }\n`
          )}    gateway: {}\n`
        )
      ),
      { folder, path: posix }
    );
  }).not.toThrow();
  // * a gateway on an output with no server is no refusal: its wiring holds none
  expect(
    parseConfig(of(output(`    client:\n      transports:\n${webSocket}    gateway: {}\n`)), {
      folder,
      path: posix,
    }).outputs?.[0]
  ).toMatchObject({
    client: { transports: [{ key: 'webSocket', kind: 'websocket' }] },
    gateway: {},
    wiring: true,
  });
  expect(refusalOf(of(output(server('        webSocket: { kind: smoke }\n'))))).toMatch(
    /kind is websocket, http, mqtt or amqp/u
  );
  // * without wiring, a kind is optional, and two of a type are the application's to join
  expect(() => {
    return parseConfig(
      of(`  - language: typescript\n    out: gen\n${server(`${webSocket}        second: {}\n`)}`),
      { folder, path: posix }
    );
  }).not.toThrow();
});

test("refuses init's choices, a contract's version and a source's contract off their form", () => {
  const folder = '/work';
  const posix = path.posix;

  for (const [text, refusal] of [
    ['init: { beadc: next, name: station }', /init\.beadc is the version/u],
    ['init: { beadc: 0.18.0, name: Station }', /init\.name is a proto package's part/u],
    // * its bound, 57: each token init derives from it, `<name>-server` the longest, fits spec 15.16's 64
    [
      `init: { beadc: 0.18.0, name: ${'a'.repeat(58)} }`,
      /init\.name is a proto package's part, buf's lower snake case, of at most 57 characters/u,
    ],
    [
      'init: { beadc: 0.18.0, name: station, layout: folder }',
      /init\.layout is file or procedure/u,
    ],
    ['init: { beadc: 0.18.0, name: station, extra: 1 }', /init\.extra, a key beadc does not read/u],
    ['contract: { version: 1.2 }', /contract\.version is the contract's release, SemVer 2\.0\.0/u],
  ] as const) {
    expect(() => {
      return parseConfig(`version: 1\n${text}\nsource:\n  proto: [proto]\n`, {
        folder,
        path: posix,
      });
    }, text).toThrow(refusal);
  }

  expect(
    parseConfig(
      `version: 1\ninit: { beadc: 0.18.0, name: ${'a'.repeat(57)} }\nsource:\n  proto: [proto]\n`,
      { folder, path: posix }
    ).init?.name
  ).toBe('a'.repeat(57));
  expect(() => {
    return parseConfig(
      'version: 1\nsource:\n  proto: [contract/proto]\n  contract: { path: contract, version: latest }\n',
      { folder, path: posix }
    );
  }).toThrow(/source\.contract\.version is the exact version this service takes/u);
  expect(() => {
    return parseConfig(
      'version: 1\nsource:\n  proto: [contract/proto]\n  contract: { path: ../contract, version: 1.0.0 }\n',
      { folder, path: posix }
    );
  }).toThrow(/source\.contract\.path: \.\.\/contract is outside the folder/u);
  expect(() => {
    return parseConfig(
      'version: 1\ncontract: { version: 1.0.0 }\nsource:\n  proto: [contract/proto]\n  contract: { path: contract, version: 1.0.0 }\n',
      { folder, path: posix }
    );
  }).toThrow(/a folder's contract is its own, contract\.version, or a folder's under it/u);
});
