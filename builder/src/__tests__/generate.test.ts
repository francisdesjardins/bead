import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import nodePath, { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test } from '@playwright/test';

import { checkBlueprintFile, checkRoots, type IChecked } from '../check.ts';
import { type IConfig, parseConfig } from '../config.ts';
import { InputError } from '../diagnostics.ts';
import type { IBlueprint } from '../model/blueprint.ts';
import type { TransportKind } from '../model/selection.ts';
import {
  differencesOf,
  EDITOR_COPY,
  planOf,
  ungeneratedOf,
  writeEditorCopy,
  writePlan,
} from '../generate.ts';
import { PROTOC_CSHARP_HEADER } from '../protoc.ts';
import { hasPinnedBuffa, needsProtoc } from './pinned.ts';

const CLI = fileURLToPath(new URL('../cli.ts', import.meta.url));
const INTEROP = fileURLToPath(new URL('../../../spec/interop-blueprint.json', import.meta.url));
const MESSAGES = fileURLToPath(new URL('../../test/messages/', import.meta.url));
const OPTIONS = fileURLToPath(new URL('../../proto/bead/options.proto', import.meta.url));
const VALIDATE = fileURLToPath(new URL('../../proto/buf/validate/validate.proto', import.meta.url));
const MESSAGES_PROTO = 'bead/messages/v1/messages.proto';
const SUBSETS = fileURLToPath(new URL('../../test/golden/subsets.blueprint.json', import.meta.url));

// a project in the running test's output folder: its beadc.yaml and its files, by their paths
const projectOf = (yaml: string, files: Readonly<Record<string, string>> = {}): string => {
  const folder = test.info().outputPath('project');

  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'beadc.yaml'), yaml);

  for (const [path, from] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    cpSync(from, join(folder, path), { recursive: true });
  }

  return folder;
};

const configOf = (folder: string): IConfig => {
  return parseConfig(readFileSync(join(folder, 'beadc.yaml'), 'utf8'), { folder, path: nodePath });
};

const checkedOf = (config: IConfig): IChecked => {
  const { source } = config;

  return 'proto' in source
    ? checkRoots(source.proto)
    : checkBlueprintFile(source.blueprint, { file: 'blueprint.json' });
};

// what --check finds, each path from the project's folder, with slashes
const findingsOf = (folder: string): string[] => {
  const config = configOf(folder);

  return differencesOf(planOf(config, checkedOf(config))).map((difference) => {
    const path = difference.path.slice(folder.length + 1).replaceAll('\\', '/');

    return `${path}${difference.line === undefined ? '' : `:${String(difference.line)}`}: ${difference.message}`;
  });
};

const generate = (folder: string): void => {
  const config = configOf(folder);

  writePlan(planOf(config, checkedOf(config)), config);
};

const TWO_OUTPUTS = [
  'version: 1',
  'source:',
  '  blueprint: spec/interop-blueprint.json',
  'outputs:',
  '  - language: typescript',
  '    out: a',
  '  - language: typescript',
  '    out: b',
  '    importExtension: none',
  '',
].join('\n');

test('refuses document outputs over configuration, sources and project files before writing', () => {
  for (const key of ['blueprint', 'openapi.out']) {
    for (const output of [
      'beadc.yaml',
      'proto/echo/v1/echo.proto',
      'proto/snapshot.json',
      'contract/schema.json',
      'src/main.ts',
      'package.json',
      'tsconfig.json',
      'document.txt',
    ]) {
      const folder = projectOf(
        `version: 1\nsource:\n  proto: [proto]\n  contract: { path: contract, version: 1.0.0 }\n${key === 'blueprint' ? `blueprint: ${output}` : `openapi: { out: ${output} }`}\noutputs:\n  - language: typescript\n    out: gen\n`
      );
      const file = join(folder, output);
      const before = readFileSync(join(folder, 'beadc.yaml'), 'utf8');

      if (output !== 'beadc.yaml') {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, 'held');
      }

      const checked = checkBlueprintFile(INTEROP, { file: 'interop.json' });

      expect(() => {
        writePlan(planOf(configOf(folder), checked), configOf(folder));
      }, `${key}: ${output}`).toThrow(new RegExp(key.replace('.', '\\.'), 'u'));
      expect(readFileSync(file, 'utf8')).toBe(output === 'beadc.yaml' ? before : 'held');
      expect(existsSync(join(folder, 'gen'))).toBe(false);
    }
  }
});

test('the command line refuses a document destination over its config with exit 2', () => {
  for (const key of ['blueprint', 'openapi']) {
    const folder = projectOf(
      `version: 1\nsource:\n  proto: [proto]\n${key === 'blueprint' ? 'blueprint: beadc.yaml' : 'openapi: { out: beadc.yaml }'}\n`
    );
    const before = readFileSync(join(folder, 'beadc.yaml'), 'utf8');

    for (const command of ['generate', 'blueprint']) {
      const result = spawnSync(process.execPath, [CLI, command], { cwd: folder, encoding: 'utf8' });

      expect(result.status).toBe(2);
      expect(result.stderr).toContain(`${key === 'blueprint' ? key : 'openapi.out'}: beadc.yaml`);
      expect(readFileSync(join(folder, 'beadc.yaml'), 'utf8')).toBe(before);
    }
  }
});

test('refuses output junctions and nested links outside the project before writing any file', () => {
  const folder = projectOf(TWO_OUTPUTS, { 'spec/interop-blueprint.json': INTEROP });
  const outside = test.info().outputPath('outside');

  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, 'held.txt'), 'held');
  symlinkSync(outside, join(folder, 'b'), process.platform === 'win32' ? 'junction' : 'dir');

  expect(() => {
    generate(folder);
  }).toThrow(/outputs\[1\]\.out.*outside/u);
  expect(existsSync(join(folder, 'a'))).toBe(false);
  expect(existsSync(join(outside, 'interop_bead.ts'))).toBe(false);
  expect(readFileSync(join(outside, 'held.txt'), 'utf8')).toBe('held');

  unlinkSync(join(folder, 'b'));
  mkdirSync(join(folder, 'b'), { recursive: true });
  symlinkSync(
    outside,
    join(folder, 'b', 'nested'),
    process.platform === 'win32' ? 'junction' : 'dir'
  );

  const config = configOf(folder);
  const plan = planOf(config, checkedOf(config));

  expect(() => {
    writePlan(
      {
        ...plan,
        files: [
          ...plan.files,
          { path: join(folder, 'b', 'nested', 'new.ts'), content: '', source: '' },
        ],
      },
      config
    );
  }).toThrow(/outside/u);
  expect(existsSync(join(folder, 'a'))).toBe(false);
  expect(existsSync(join(outside, 'new.ts'))).toBe(false);
});

test("--check names a difference, a file missing and, under clean, a stale _bead.ts by its header, and leaves another generator's file and a person's alone", () => {
  const folder = projectOf(`${TWO_OUTPUTS}clean: true\n`, {
    'spec/interop-blueprint.json': INTEROP,
  });

  expect(findingsOf(folder)).toEqual([
    'a/interop_bead.ts: no such file; beadc generate writes it',
    'b/interop_bead.ts: no such file; beadc generate writes it',
  ]);

  generate(folder);
  expect(findingsOf(folder)).toEqual([]);

  const changed = join(folder, 'a', 'interop_bead.ts');

  writeFileSync(
    changed,
    readFileSync(changed, 'utf8').replace('echo: requestOf', 'echoed: requestOf')
  );
  rmSync(join(folder, 'b', 'interop_bead.ts'));
  writeFileSync(
    join(folder, 'a', 'old_bead.ts'),
    '// @generated by beadc 0.1.0 from spec/old.json: bead-blueprint/1, spec 0.1.0.\nexport {};\n'
  );
  writeFileSync(join(folder, 'a', 'legacy_bead.ts'), 'export {};\n');
  writeFileSync(join(folder, 'a', 'other_pb.ts'), 'export {};\n');
  writeFileSync(join(folder, 'a', 'handlers.ts'), 'export {};\n');

  expect(findingsOf(folder)).toEqual([
    'a/interop_bead.ts:17: line 17 differs from what beadc generate writes',
    'b/interop_bead.ts: no such file; beadc generate writes it',
    'a/old_bead.ts: spec/old.json no longer gives it: beadc generate takes it out, under clean',
  ]);

  generate(folder);
  expect(findingsOf(folder)).toEqual([]);
  expect(existsSync(join(folder, 'a', 'old_bead.ts'))).toBe(false);

  for (const kept of ['legacy_bead.ts', 'other_pb.ts', 'handlers.ts']) {
    expect(existsSync(join(folder, 'a', kept)), kept).toBe(true);
  }
});

test('--check reads CRLF as LF', () => {
  const folder = projectOf(TWO_OUTPUTS, { 'spec/interop-blueprint.json': INTEROP });

  generate(folder);

  for (const out of ['a', 'b']) {
    const file = join(folder, out, 'interop_bead.ts');

    writeFileSync(file, readFileSync(file, 'utf8').replaceAll('\n', '\r\n'));
  }

  expect(findingsOf(folder)).toEqual([]);
});

test("refuses, for each target, a message that takes the name of a service's resolvers or of what it sends", () => {
  for (const language of ['typescript', 'csharp', 'rust']) {
    for (const name of ['ShopResolvers', 'ShopOutbound']) {
      const folder = projectOf(
        `version: 1\nsource:\n  proto: [proto]\noutputs:\n  - language: ${language}\n    out: gen\n`
      );

      mkdirSync(join(folder, 'proto', 'shop', 'v1'), { recursive: true });
      writeFileSync(
        join(folder, 'proto', 'shop', 'v1', 'shop.proto'),
        [
          'syntax = "proto3";',
          'package shop.v1;',
          'import "bead/options.proto";',
          'option (bead.file) = { admission: { none: {} } };',
          'service ShopService {',
          '  option (bead.service) = { id: 1, revision: 1 };',
          `  rpc Order(${name}) returns (${name}) {`,
          '    option (bead.procedure) = { id: 1 };',
          '  }',
          '}',
          `message ${name} {}`,
          '',
        ].join('\n')
      );

      const run = spawnSync(process.execPath, [CLI, 'generate'], { cwd: folder, encoding: 'utf8' });

      expect(run.status, `${language}: ${name}`).toBe(1);
      expect(run.stdout, `${language}: ${name}`).toMatch(
        new RegExp(`error NAME_TARGET.*${name}`, 'u')
      );
      expect(existsSync(join(folder, 'gen')), `${language}: ${name}`).toBe(false);
    }
  }
});

test('writes nothing when check refuses', () => {
  const folder = projectOf(TWO_OUTPUTS, { 'spec/interop-blueprint.json': INTEROP });

  writeFileSync(
    join(folder, 'spec', 'interop-blueprint.json'),
    readFileSync(INTEROP, 'utf8').replace('"serviceId": 1', '"serviceId": 0')
  );

  const run = spawnSync(process.execPath, [CLI, 'generate'], { cwd: folder, encoding: 'utf8' });

  expect(run.status).toBe(1);
  expect(run.stdout).toContain('error SERVICE_ID_RANGE');
  expect(existsSync(join(folder, 'a'))).toBe(false);
  expect(existsSync(join(folder, 'b'))).toBe(false);
});

test("writes the editor's copy for a .proto source and never compares it", () => {
  const folder = projectOf(
    [
      'version: 1',
      'source:',
      '  proto: [proto]',
      'blueprint: gen/bead.blueprint.json',
      'outputs:',
      '  - language: typescript',
      '    out: gen/ts',
      '',
    ].join('\n'),
    { proto: MESSAGES }
  );
  const copy = join(folder, ...EDITOR_COPY.split('/'), 'bead', 'options.proto');
  const validate = join(folder, ...EDITOR_COPY.split('/'), 'buf', 'validate', 'validate.proto');

  generate(folder);

  expect(readFileSync(copy, 'utf8')).toBe(readFileSync(OPTIONS, 'utf8'));
  expect(readFileSync(validate, 'utf8')).toBe(readFileSync(VALIDATE, 'utf8'));
  expect(existsSync(join(folder, 'gen', 'bead.blueprint.json'))).toBe(true);
  expect(existsSync(join(folder, 'gen', 'ts', 'bead', 'options_pb.ts'))).toBe(true);
  expect(existsSync(join(folder, 'gen', 'ts', 'bead', 'messages', 'v1', 'messages_pb.ts'))).toBe(
    true
  );
  expect(
    readFileSync(join(folder, 'gen', 'ts', 'bead', 'messages', 'v1', 'messages_bead.ts'), 'utf8')
  ).toMatch(/^\/\/ @generated by beadc [^ ]+ from proto\/bead\/messages\/v1\/messages\.proto: /u);

  writeFileSync(copy, '// changed\n');

  expect(findingsOf(folder)).toEqual([]);
});

test("writes the editor's copy by its content, its mode the folder's own", () => {
  const folder = test.info().outputPath('project');
  const copy = join(folder, ...EDITOR_COPY.split('/'), 'bead', 'options.proto');

  writeEditorCopy(folder);

  expect(readFileSync(copy, 'utf8')).toBe(readFileSync(OPTIONS, 'utf8'));

  // ! a copy of the file would carry its mode, 0755 in an image built from a Windows checkout:
  // written, it takes the one any file written there takes
  const written = join(folder, 'written');

  writeFileSync(written, '');

  expect(statSync(copy).mode & 0o777).toBe(statSync(written).mode & 0o777);
});

// protoc's first lines for `source`, and the namespace it writes its types in, as its C# file holds
const protocFileOf = (source: string, namespace: string): string => {
  return [
    `${PROTOC_CSHARP_HEADER}//     source: ${source}`,
    '// </auto-generated>',
    '#pragma warning disable 1591, 0612, 3021, 8981',
    '#region Designer generated code',
    '',
    `namespace ${namespace} {`,
    '}',
    '',
    '#endregion Designer generated code',
    '',
  ].join('\n');
};

// a .proto of package `packageName` declaring `service`, its procedures over JSON
const greeterOf = (
  packageName: string,
  service: { readonly name: string; readonly id: number }
) => {
  return [
    'syntax = "proto3";',
    '',
    `package ${packageName};`,
    '',
    'import "bead/options.proto";',
    '',
    'option (bead.file) = {',
    '  admission: {',
    '    none: {}',
    '  }',
    '};',
    '',
    `service ${service.name}Service {`,
    `  option (bead.service) = {id: ${String(service.id)}, revision: 1};`,
    '',
    '  rpc Greet(bead.Json) returns (bead.Json) {',
    '    option (bead.procedure) = {id: 1};',
    '  }',
    '}',
    '',
  ].join('\n');
};

test("--check names a stale Bead.cs by its header and protoc's file by its header and the path protoc gives its source, and leaves a project's .cs, a gRPC stub and a build's obj/ alone", () => {
  needsProtoc();

  const folder = projectOf(
    [
      'version: 1',
      'source:',
      '  proto: [proto]',
      'outputs:',
      '  - language: csharp',
      '    out: gen',
      'clean: true',
      '',
    ].join('\n'),
    { proto: MESSAGES }
  );
  const write = (path: string, content: string): string => {
    const file = join(folder, 'gen', ...path.split('/'));

    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);

    return file;
  };

  expect(findingsOf(folder)).toEqual([
    'gen/Bead/Messages/V1/Messages.cs: no such file; beadc generate writes it',
    'gen/Bead/Messages/V1/Rules.cs: no such file; beadc generate writes it',
    'gen/Bead/Protobuf/Options/Options.cs: no such file; beadc generate writes it',
    'gen/Bead/Messages/V1/MessagesBead.cs: no such file; beadc generate writes it',
    'gen/Bead/Messages/V1/RulesBead.cs: no such file; beadc generate writes it',
  ]);

  generate(folder);
  expect(findingsOf(folder)).toEqual([]);

  const kept = [
    // a project's own, gRPC's stub of a source beadc generates, and a build's outputs
    write('Notes.cs', 'namespace Acme;\n'),
    write('Bead/Messages/V1/MessagesGrpc.cs', protocFileOf(MESSAGES_PROTO, 'Bead.Messages.V1')),
    write(
      'obj/Debug/net10.0/Bead/Messages/V1/Messages.cs',
      protocFileOf(MESSAGES_PROTO, 'Bead.Messages.V1')
    ),
    write('obj/OldBead.cs', `// @generated by beadc 0.1.0 from proto/old.proto: x, spec 0.1.0.\n`),
  ];
  const taken = [
    write(
      'Bead/Messages/V1/Old.cs',
      protocFileOf('bead/messages/v1/old.proto', 'Bead.Messages.V1')
    ),
    write('OldBead.cs', `// @generated by beadc 0.1.0 from proto/old.proto: x, spec 0.1.0.\n`),
  ];

  expect(findingsOf(folder)).toEqual([
    'gen/Bead/Messages/V1/Old.cs: bead/messages/v1/old.proto no longer gives it: beadc generate takes it out, under clean',
    'gen/OldBead.cs: proto/old.proto no longer gives it: beadc generate takes it out, under clean',
  ]);

  generate(folder);
  expect(findingsOf(folder)).toEqual([]);
  expect(
    taken.filter((file) => {
      return existsSync(file);
    })
  ).toEqual([]);
  expect(
    kept.filter((file) => {
      return existsSync(file);
    })
  ).toEqual(kept);
});

test("takes out nothing unless clean is set, and under it a foreign protoc-gen-es file alone, named, a person's _bead.ts and a gRPC stub kept", () => {
  const yaml = [
    'version: 1',
    'source:',
    '  proto: [proto]',
    'outputs:',
    '  - language: typescript',
    '    out: gen',
    '',
  ].join('\n');
  // a protoc-gen-es file of a source the project no longer has, a person's own _bead.ts and a
  // stub another plugin wrote
  const foreign = {
    'other/v1/other_pb.ts':
      '// @generated by protoc-gen-es v2.16.0 with parameter "target=ts"\n// @generated from file other/v1/other.proto (package other.v1, syntax proto3)\n/* eslint-disable */\n\nexport {};\n',
    'legacy_bead.ts':
      '// A resolver module of the project, named as beadc names its files.\nexport {};\n',
    'other/v1/other_grpc_pb.ts': '// GENERATED CODE -- DO NOT EDIT!\nexport {};\n',
  };
  const projectWith = (text: string): string => {
    const folder = projectOf(text, { proto: MESSAGES });

    generate(folder);

    for (const [path, content] of Object.entries(foreign)) {
      mkdirSync(dirname(join(folder, 'gen', path)), { recursive: true });
      writeFileSync(join(folder, 'gen', path), content);
    }

    return folder;
  };
  const left = (folder: string): string[] => {
    return Object.keys(foreign).filter((path) => {
      return existsSync(join(folder, 'gen', path));
    });
  };

  // * buf's default, protoc's only behaviour: nothing taken out, and nothing named
  const kept = projectWith(yaml);

  expect(findingsOf(kept)).toEqual([]);
  expect(
    spawnSync(process.execPath, [CLI, 'generate'], { cwd: kept, encoding: 'utf8' }).stdout
  ).toBe('');
  expect(left(kept)).toEqual(Object.keys(foreign));

  // under clean: the protoc-gen-es file alone, by its header, named as it goes
  const cleaned = projectWith(`${yaml}clean: true\n`);

  expect(findingsOf(cleaned)).toEqual([
    'gen/other/v1/other_pb.ts: other/v1/other.proto no longer gives it: beadc generate takes it out, under clean',
  ]);
  expect(
    spawnSync(process.execPath, [CLI, 'generate'], { cwd: cleaned, encoding: 'utf8' }).stdout
  ).toBe(
    'beadc: generate takes out gen/other/v1/other_pb.ts: other/v1/other.proto no longer gives it\n'
  );
  expect(left(cleaned)).toEqual(['legacy_bead.ts', 'other/v1/other_grpc_pb.ts']);
});

test("without clean, a _bead.ts under beadc's header it no longer writes is named by --check and by generate, and left", () => {
  const folder = projectOf(TWO_OUTPUTS, { 'spec/interop-blueprint.json': INTEROP });
  const old = join(folder, 'a', 'old_bead.ts');

  generate(folder);
  writeFileSync(
    old,
    '// @generated by beadc 0.1.0 from spec/old.json: bead-blueprint/1, spec 0.1.0.\nexport {};\n'
  );
  writeFileSync(join(folder, 'a', 'legacy_bead.ts'), 'export {};\n');

  // * nothing but beadc writes its header: a service a source no longer gives is no project's file
  expect(findingsOf(folder)).toEqual([
    'a/old_bead.ts: spec/old.json no longer gives it: take it out, or set clean: true, under which beadc generate does',
  ]);
  expect(
    spawnSync(process.execPath, [CLI, 'generate'], { cwd: folder, encoding: 'utf8' }).stdout
  ).toBe(
    'beadc: generate leaves a/old_bead.ts: spec/old.json no longer gives it; take it out, or set clean: true\n'
  );
  expect(existsSync(old)).toBe(true);
  expect(existsSync(join(folder, 'a', 'legacy_bead.ts'))).toBe(true);
});

test('under clean, a .proto and a folder renamed by their case alone leave what this run writes on disk', () => {
  const folder = projectOf(
    'version: 1\nsource: { proto: [proto] }\nclean: true\noutputs:\n  - { language: typescript, out: gen }\n'
  );
  const proto = join(folder, 'proto', 's', 'v1');
  const write = (shared: string): void => {
    writeFileSync(
      join(proto, 'alpha.proto'),
      `syntax = "proto3"; package s.v1; import "bead/options.proto"; import "s/v1/${shared}"; option (bead.file) = { admission: { none: {} } }; service AlphaService { option (bead.service) = { id: 1 revision: 1 }; rpc Read(Asked) returns (Record) { option (bead.procedure) = { id: 1 }; } } message Asked {}`
    );
  };

  mkdirSync(proto, { recursive: true });
  writeFileSync(
    join(proto, 'Shared.proto'),
    '// A licence.\n\nsyntax = "proto3"; package s.v1; message Record { string label = 1; }'
  );
  write('Shared.proto');
  generate(folder);
  renameSync(join(proto, 'Shared.proto'), join(proto, 'shared.proto'));
  write('shared.proto');
  generate(folder);

  // * the same on a system that folds case, where the two names are one file, and on one that does not
  expect(readdirSync(join(folder, 'gen', 's', 'v1')).toSorted()).toEqual([
    'alpha_bead.ts',
    'alpha_pb.ts',
    'shared_pb.ts',
  ]);
  expect(findingsOf(folder)).toEqual([]);

  renameSync(join(folder, 'gen', 's'), join(folder, 'gen', 'S'));
  generate(folder);

  expect(existsSync(join(folder, 'gen', 's', 'v1', 'shared_pb.ts'))).toBe(true);
  expect(findingsOf(folder)).toEqual([]);

  // two outputs' folders that a system may fold into one, the first of which selects nothing
  writeFileSync(
    join(folder, 'beadc.yaml'),
    'version: 1\nsource: { proto: [proto] }\nclean: true\noutputs:\n  - { language: typescript, out: gen, client: { procedures: [] } }\n  - { language: typescript, out: Gen, client: { procedures: { include: [Alpha/*] } } }\n'
  );
  generate(folder);
  generate(folder);

  expect(existsSync(join(folder, 'Gen', 's', 'v1', 'shared_pb.ts'))).toBe(true);
  expect(findingsOf(folder)).toEqual([]);

  // one leftover file under both, taken out once
  const gone = join(folder, 'Gen', 'gone_pb.ts');

  writeFileSync(
    gone,
    '// @generated by protoc-gen-es v2.17.0\n// @generated from file gone.proto\n'
  );
  generate(folder);

  expect(existsSync(gone)).toBe(false);
});

test('under clean, a file two paths name is left where this run writes one of them', () => {
  const folder = projectOf(
    'version: 1\nsource: { proto: [proto] }\nclean: true\noutputs:\n  - { language: typescript, out: gen, client: { procedures: { include: [Alpha/*] } } }\n  - { language: typescript, out: linked, client: { procedures: { include: [Beta/*] } } }\n'
  );

  mkdirSync(join(folder, 'gen'));
  symlinkSync(join(folder, 'gen'), join(folder, 'linked'), 'junction');
  mkdirSync(join(folder, 'proto', 's', 'v1'), { recursive: true });

  for (const [id, name] of ['Alpha', 'Beta'].entries()) {
    writeFileSync(
      join(folder, 'proto', 's', 'v1', `${name.toLowerCase()}.proto`),
      `syntax = "proto3"; package s.v1; import "bead/options.proto"; option (bead.file) = { admission: { none: {} } }; service ${name}Service { option (bead.service) = { id: ${String(id + 1)} revision: 1 }; rpc Read(${name}Asked) returns (${name}Asked) { option (bead.procedure) = { id: 1 }; } } message ${name}Asked {}`
    );
  }

  const shown = join(folder, 'gen', 's', 'v1');
  const written = ['alpha_bead.ts', 'alpha_pb.ts', 'beta_bead.ts', 'beta_pb.ts'];

  // an output's folder that is a link to another's
  generate(folder);
  generate(folder);

  expect(readdirSync(shown).toSorted()).toEqual(written);

  // * a container reads a folder mounted from a system that folds case so: one file, each name its own
  // real path. A hard link gives it where case counts; where it does not, the two names are one already
  if (!existsSync(join(shown, 'Alpha_pb.ts'))) {
    linkSync(join(shown, 'alpha_pb.ts'), join(shown, 'Alpha_pb.ts'));
  }

  expect(findingsOf(folder)).toEqual([]);
});

test('refuses two files written at one path, naming both sources', () => {
  // C#: two .proto files of one namespace and one name, each a service
  const csharp = projectOf(
    [
      'version: 1',
      'source:',
      '  proto: [proto]',
      'outputs:',
      '  - language: csharp',
      '    out: gen',
      '',
    ].join('\n')
  );

  for (const [path, service] of [
    ['acme/v1/greeter.proto', { name: 'Greeter', id: 1 }],
    ['acme/v1/sub/greeter.proto', { name: 'Other', id: 2 }],
  ] as const) {
    const file = join(csharp, 'proto', ...path.split('/'));

    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, greeterOf('acme.v1', service));
  }

  const config = configOf(csharp);
  const checked = checkedOf(config);

  expect(checked.diagnostics).toEqual([]);
  expect(() => {
    return planOf(config, checked);
  }).toThrow(InputError);
  expect(() => {
    return planOf(config, checked);
  }).toThrow(
    'generate would write gen/Acme/V1/GreeterBead.cs from proto/acme/v1/greeter.proto and gen/Acme/V1/GreeterBead.cs from proto/acme/v1/sub/greeter.proto, one file where a system folds case'
  );

  // TypeScript: two outputs whose folders a system that folds case reads as one
  const typescript = projectOf(
    [
      'version: 1',
      'source:',
      '  blueprint: spec/interop-blueprint.json',
      'outputs:',
      '  - language: typescript',
      '    out: gen',
      '  - language: typescript',
      '    out: Gen',
      '',
    ].join('\n'),
    { 'spec/interop-blueprint.json': INTEROP }
  );
  const twoFolders = configOf(typescript);

  expect(() => {
    return planOf(twoFolders, checkedOf(twoFolders));
  }).toThrow(
    'generate would write gen/interop_bead.ts from spec/interop-blueprint.json and Gen/interop_bead.ts from spec/interop-blueprint.json, one file where a system folds case'
  );
});

// a blueprint whose service names `file` as its `.proto`, a description in it that a shell would run
const climbingOf = (file: string): string => {
  return `${JSON.stringify(
    {
      format: 'bead-blueprint/1',
      specVersion: '0.3.0',
      requires: [],
      reservedServices: { ids: [], names: [] },
      services: [
        {
          serviceName: 'Shop',
          serviceId: 1,
          serviceRevision: 1,
          description: 'A shop.\n\n$(echo INJECTED-BY-BLUEPRINT > injected.txt)',
          failures: [],
          reserved: { procedureIds: [], procedureNames: [], failureCodes: [] },
          procedures: [
            {
              procedureId: 1,
              procedureName: 'echo',
              procedureKind: 'request',
              request: { encoding: 'text' },
              result: { encoding: 'text' },
              admission: 'none',
              failures: [],
            },
          ],
          proto: { file, fullName: 'shop.v1.ShopService' },
        },
      ],
    },
    undefined,
    2
  )}\n`;
};

test("a blueprint's proto.file that climbs out is check's PROTO_FILE, and planOf, given it unchecked, still refuses a file outside its output's folder and writes nothing", () => {
  const folder = projectOf(
    [
      'version: 1',
      'source:',
      '  blueprint: api.blueprint.json',
      'outputs:',
      '  - language: typescript',
      '    out: gen/ts',
      '',
    ].join('\n')
  );
  const wrapper = join(folder, 'beadc.sh');

  writeFileSync(join(folder, 'api.blueprint.json'), climbingOf('../../beadc.sh'));
  writeFileSync(wrapper, '#!/bin/sh\necho kept\n');

  const config = configOf(folder);

  expect(
    checkedOf(config).diagnostics.map((diagnostic) => {
      return `${diagnostic.rule} ${diagnostic.pointer ?? ''}`;
    })
  ).toEqual(['PROTO_FILE /services/0/proto/file']);

  // * the layer below: a blueprint given to planOf through the API, without check
  const unchecked = (file: string): IChecked => {
    return { diagnostics: [], blueprint: JSON.parse(climbingOf(file)) as IBlueprint };
  };

  expect(() => {
    return planOf(config, unchecked('../../beadc.sh'));
  }).toThrow(
    "generate would write beadc.sh, outside its output gen/ts: a service's proto.file in the blueprint names a path that climbs out of it"
  );

  for (const args of [['generate'], ['generate', '--check']]) {
    const run = spawnSync(process.execPath, [CLI, ...args], { cwd: folder, encoding: 'utf8' });

    expect(run.status, args.join(' ')).toBe(1);
    expect(run.stdout, args.join(' ')).toContain('PROTO_FILE');
  }

  expect(readFileSync(wrapper, 'utf8')).toBe('#!/bin/sh\necho kept\n');
  expect(existsSync(join(folder, 'gen'))).toBe(false);

  // above the project's folder, where a run on Node reaches
  expect(() => {
    return planOf(config, unchecked('../../../outside/.bashrc.proto'));
  }).toThrow(/generate would write \.\.\/outside\/\.bashrc_bead\.ts, outside its output gen\/ts/u);
});

test('writes a C# output from a blueprint at its root, in its namespace, and --check holds it there', () => {
  const folder = projectOf(
    [
      'version: 1',
      'source:',
      '  blueprint: spec/interop-blueprint.json',
      'outputs:',
      '  - language: csharp',
      '    out: gen',
      '    namespace: Acme.Interop',
      '',
    ].join('\n'),
    { 'spec/interop-blueprint.json': INTEROP }
  );

  expect(findingsOf(folder)).toEqual([
    'gen/InteropBead.cs: no such file; beadc generate writes it',
  ]);

  generate(folder);

  const written = join(folder, 'gen', 'InteropBead.cs');

  expect(readFileSync(written, 'utf8')).toContain('\nnamespace Acme.Interop;\n');
  expect(findingsOf(folder)).toEqual([]);

  writeFileSync(written, readFileSync(written, 'utf8').replace('Acme.Interop;', 'Acme.Other;'));
  expect(findingsOf(folder)).toEqual([
    'gen/InteropBead.cs:8: line 8 differs from what beadc generate writes',
  ]);
});

test("an output whose target generates no feature its blueprint requires is FEATURE_UNGENERATED, before a file is written; both of beadc's generate validate", () => {
  const folder = projectOf(
    [
      'version: 1',
      'source:',
      '  proto: [proto]',
      'outputs:',
      '  - language: typescript',
      '    out: gen/ts',
      '  - language: csharp',
      '    out: gen/cs',
      '',
    ].join('\n'),
    { proto: MESSAGES }
  );
  const config = configOf(folder);
  const checked = checkedOf(config);

  expect(checked.blueprint?.requires).toEqual(['validate']);
  expect(ungeneratedOf(config, { checked })).toEqual([]);

  // * a target of a third language that judges nothing: refused, by the feature and the target
  const judgesNothing = {
    name: 'elsewhere',
    features: new Set<string>(),
    http: false,
    wiring: new Set<TransportKind>(),
  };
  const found = ungeneratedOf(config, {
    checked,
    targets: { typescript: judgesNothing, csharp: judgesNothing },
  });

  expect(
    found.map((diagnostic) => {
      return [diagnostic.rule, diagnostic.severity, diagnostic.message];
    })
  ).toEqual([
    [
      'FEATURE_UNGENERATED',
      'error',
      'the elsewhere target generates no validate, which the blueprint requires: an output of it would let through what the other sides refuse',
    ],
    [
      'FEATURE_UNGENERATED',
      'error',
      'the elsewhere target generates no validate, which the blueprint requires: an output of it would let through what the other sides refuse',
    ],
  ]);
  expect(existsSync(join(folder, 'gen'))).toBe(false);
});

// a .proto of one service whose rules a gateway serves, written into a project's proto root
const ROUTED = (rules: readonly (readonly [string, string])[]): string => {
  return [
    'syntax = "proto3";',
    '',
    'package x.v1;',
    '',
    'import "bead/options.proto";',
    'import "google/api/annotations.proto";',
    '',
    'option (bead.file) = {',
    '  admission: {',
    '    none: {}',
    '  }',
    '};',
    '',
    '// A request.',
    'message Request {',
    '  string name = 1;',
    '  string other = 2;',
    '}',
    '',
    '// Routed.',
    'service XService {',
    '  option (bead.service) = {',
    '    id: 1',
    '    revision: 1',
    '  };',
    ...rules.flatMap(([name, template], index) => {
      return [
        '',
        `  // ${name}.`,
        `  rpc ${name}(Request) returns (Request) {`,
        `    option (bead.procedure) = {id: ${String(index + 1)}};`,
        `    option (google.api.http) = {post: "${template}", body: "*"};`,
        '  }',
      ];
    }),
    '}',
    '',
  ].join('\n');
};

const routedProject = (yaml: string, rules: readonly (readonly [string, string])[]): string => {
  const folder = projectOf(yaml);

  mkdirSync(join(folder, 'proto', 'x', 'v1'), { recursive: true });
  writeFileSync(join(folder, 'proto', 'x', 'v1', 'x.proto'), ROUTED(rules));

  return folder;
};

test("two rules of one method that tie are HTTP_ROUTE_OVERLAP, and a rule at /openapi.json, /bead or a default route's template HTTP_ROUTE_RESERVED, before a file is written", () => {
  const folder = routedProject(
    [
      'version: 1',
      'source:',
      '  proto: [proto]',
      'http:',
      '  prefix: /rpc',
      'outputs:',
      '  - language: typescript',
      '    out: gen/ts',
      '    gateway: {}',
      '',
    ].join('\n'),
    [
      ['One', '/v1/{name}'],
      ['Two', '/v1/{other}'],
      ['Three', '/openapi.json'],
      ['Four', '/bead'],
      ['Five', '/rpc/X/one'],
      ['Six', '/api/X/one'],
    ]
  );
  const config = configOf(folder);
  const checked = checkedOf(config);

  expect(checked.diagnostics).toEqual([]);
  expect(
    ungeneratedOf(config, { checked }).map((diagnostic) => {
      return [diagnostic.rule, diagnostic.line, diagnostic.message];
    })
  ).toEqual([
    [
      'HTTP_ROUTE_OVERLAP',
      36,
      "POST /v1/{other} of X.two ties POST /v1/{name} of X.one: one template up to its variables' names, which no precedence tells apart (transcoding 3.5)",
    ],
    [
      'HTTP_ROUTE_RESERVED',
      42,
      'POST /openapi.json of X.three is at /openapi.json, where a gateway serves its document, which a gateway keeps',
    ],
    [
      'HTTP_ROUTE_RESERVED',
      48,
      "POST /bead of X.four is at /bead, the HTTP transport's pathname, which a gateway keeps",
    ],
    [
      'HTTP_ROUTE_RESERVED',
      54,
      "POST /rpc/X/one of X.five is at /rpc/X/one, X.one's default route, which a gateway keeps",
    ],
  ]);
  expect(existsSync(join(folder, 'gen'))).toBe(false);
});

test("an output with a gateway whose target writes no route table is HTTP_UNGENERATED; each of beadc's three, TypeScript, C# and Rust, writes one", () => {
  const folder = routedProject(
    [
      'version: 1',
      'source:',
      '  proto: [proto]',
      'outputs:',
      '  - language: typescript',
      '    out: gen/ts',
      '    gateway: {}',
      '  - language: csharp',
      '    out: gen/cs',
      '    messages: external',
      '    gateway: {}',
      '  - language: rust',
      '    out: gen/rs',
      '    messages: external',
      '    gateway: {}',
      '',
    ].join('\n'),
    [['One', '/v1/{name}']]
  );
  const config = configOf(folder);
  const checked = checkedOf(config);
  const routeless = {
    name: 'elsewhere',
    features: new Set(['validate']),
    http: false,
    wiring: new Set<TransportKind>(),
  };

  expect(ungeneratedOf(config, { checked })).toEqual([]);
  expect(
    ungeneratedOf(config, {
      checked,
      targets: { typescript: routeless, csharp: routeless, rust: routeless },
    }).map((diagnostic) => {
      return [diagnostic.rule, diagnostic.file, diagnostic.message];
    })
  ).toEqual(
    [0, 1, 2].map((index) => {
      return [
        'HTTP_UNGENERATED',
        'beadc.yaml',
        `outputs[${String(index)}] asks a gateway of the elsewhere target, which writes no route table: take gateway out of it, or give it to an output whose target writes one`,
      ];
    })
  );
});

test('a message a C# output holds under the name of the class its gateway or its server transports take is NAME_TARGET, and any other output takes it', () => {
  const contract = [
    'syntax = "proto3";',
    'package x.v1;',
    'import "bead/options.proto";',
    'option (bead.file) = { admission: { none: {} } };',
    'service XService {',
    '  option (bead.service) = { id: 1, revision: 1 };',
    '  rpc One(HttpRoutes) returns (Held) { option (bead.procedure) = { id: 1 }; }',
    '  rpc Two(Held) returns (Held) { option (bead.procedure) = { id: 2 }; }',
    '}',
    'message HttpRoutes { string text = 1; }',
    'message Held { ServedProcedures kind = 1; }',
    'enum ServedProcedures { SERVED_PROCEDURES_UNSPECIFIED = 0; }',
    'message Beside { HttpRoutes routes = 1; }',
    '',
  ].join('\n');
  const beside = [
    'syntax = "proto3";',
    'package y.v1;',
    'import "bead/options.proto";',
    'option (bead.file) = { admission: { none: {} } };',
    'service YService {',
    '  option (bead.service) = { id: 2, revision: 1 };',
    '  rpc One(Own) returns (Own) { option (bead.procedure) = { id: 1 }; }',
    '}',
    'message Own { string text = 1; }',
    '',
  ].join('\n');
  const namesOf = (output: readonly string[], text = contract): string[] => {
    const folder = projectOf(
      [
        'version: 1',
        'source:',
        '  proto: [proto]',
        'outputs:',
        '  - language: csharp',
        '    out: gen',
        ...output.map((line) => {
          return `    ${line}`;
        }),
        '',
      ].join('\n')
    );

    mkdirSync(join(folder, 'proto', 'x', 'v1'), { recursive: true });
    writeFileSync(join(folder, 'proto', 'x', 'v1', 'x.proto'), text);
    mkdirSync(join(folder, 'proto', 'y', 'v1'), { recursive: true });
    writeFileSync(join(folder, 'proto', 'y', 'v1', 'y.proto'), beside);

    const config = configOf(folder);
    const checked = checkedOf(config);

    expect(checked.diagnostics).toEqual([]);

    return ungeneratedOf(config, { checked }).map(({ rule, message }) => {
      return `${rule} ${message}`;
    });
  };
  const routes =
    "NAME_TARGET outputs[0]: HttpRoutes of x/v1/x.proto is the C# class of its gateway's route table in X.V1: rename it, or give its file another csharp_namespace";
  const served =
    "NAME_TARGET outputs[0]: ServedProcedures of x/v1/x.proto is the C# class of its server transports' procedures in X.V1: rename it, or give its file another csharp_namespace";
  const transports = ['server:', '  transports:', '    web: {}'];

  expect(namesOf(['gateway: {}'])).toEqual([routes]);
  expect(namesOf(transports)).toEqual([served]);
  expect(namesOf(['messages: external', 'gateway: {}', ...transports])).toEqual([routes, served]);

  // * an output that declares neither class, or writes neither message, takes the names
  expect(namesOf([])).toEqual([]);
  expect(namesOf(['client: {}'])).toEqual([]);
  expect(
    namesOf(['server:', '  procedures: []', 'gateway:', '  procedures:', '    - include: [X/two]'])
  ).toEqual([]);
  expect(
    namesOf(
      ['gateway: {}'],
      contract.replace('package x.v1;', 'package x.v1;\noption csharp_namespace = "Elsewhere";')
    )
  ).toEqual([routes.replace('X.V1', 'Elsewhere')]);
  // the class stands beside Y, the server's: X is the client's alone, outside the wiring
  expect(
    namesOf([
      'server:',
      '  procedures:',
      "    - include: ['Y/*']",
      '  transports:',
      '    web: { kind: websocket }',
      'client:',
      '  procedures:',
      "    - include: ['X/*']",
      '  transports: {}',
      'gateway:',
      '  procedures:',
      "    - include: ['Y/*']",
      'wiring: {}',
    ])
  ).toEqual([]);
});

const collisionProject = (
  name: string,
  details: {
    readonly second: 'ZetaCommandService' | 'ZetaHttpService';
    readonly firstKind?: 'command';
    readonly secondKind?: 'command';
    readonly beside?: { readonly package: string; readonly namespace?: string };
    readonly outputs?: string;
  }
): string => {
  const folder = test.info().outputPath(name);
  const declarationsOf = (
    service: string,
    options: { id: number; kind: 'command' | undefined }
  ): string => {
    const { id, kind } = options;
    const rpc = id === 1 ? 'Tell' : 'Call';
    const command = kind === 'command' ? ' command: {}' : '';

    return [
      'service ' + service + ' {',
      '  option (bead.service) = { id: ' + String(id) + ', revision: 1 };',
      '  rpc ' +
        rpc +
        '(bead.Text) returns (bead.Text) { option (bead.procedure) = { id: ' +
        String(id) +
        command +
        ' }; }',
      '}',
      '',
    ].join('\n');
  };
  const headerOf = (pkg: string, namespace?: string): string => {
    return [
      'syntax = "proto3";',
      'package ' + pkg + ';',
      'import "bead/options.proto";',
      ...(namespace === undefined ? [] : ['option csharp_namespace = "' + namespace + '";']),
      'option (bead.file) = { admission: { none: {} } };',
      '',
    ].join('\n');
  };
  const first =
    headerOf('probe.v1') + declarationsOf('ZetaService', { id: 1, kind: details.firstKind });
  const second = declarationsOf(details.second, { id: 2, kind: details.secondKind });

  mkdirSync(join(folder, 'proto'), { recursive: true });
  writeFileSync(
    join(folder, 'proto', 'first.proto'),
    first + (details.beside === undefined ? second : '')
  );
  if (details.beside !== undefined) {
    writeFileSync(
      join(folder, 'proto', 'second.proto'),
      headerOf(details.beside.package, details.beside.namespace) + second
    );
  }

  const outputs =
    details.outputs ??
    [
      '  - { language: typescript, out: ts }',
      '  - { language: csharp, out: cs }',
      '  - { language: rust, out: rs }',
    ].join('\n');

  writeFileSync(
    join(folder, 'beadc.yaml'),
    'version: 1\nsource: { proto: [proto] }\noutputs:\n' + outputs + '\n'
  );
  return folder;
};

const collisionFindingsOf = (folder: string): string[] => {
  const config = configOf(folder);
  const checked = checkedOf(config);

  expect(checked.diagnostics).toEqual([]);
  return ungeneratedOf(config, { checked }).map(({ rule, message }) => {
    return rule + ' ' + message;
  });
};

const commandCollisionOf = (at: number, language: string): string => {
  return (
    'NAME_TARGET outputs[' +
    String(at) +
    ']: ' +
    language +
    ' declares ZetaCommandResolvers for ZetaService and ZetaCommandService in the same scope: rename one of the services'
  );
};

test('refuses the command and request resolver types two services give one name in three targets', () => {
  const folder = collisionProject('resolvers', {
    second: 'ZetaCommandService',
    firstKind: 'command',
  });

  expect(collisionFindingsOf(folder)).toEqual([
    commandCollisionOf(0, 'TypeScript'),
    commandCollisionOf(1, 'C#'),
    commandCollisionOf(2, 'Rust'),
  ]);

  const ran = spawnSync(process.execPath, [CLI, 'generate'], {
    cwd: folder,
    encoding: 'utf8',
    timeout: 10_000,
  });

  expect(ran.status).toBe(1);
  expect(ran.stdout).toContain(
    commandCollisionOf(0, 'TypeScript').replace('NAME_TARGET ', 'NAME_TARGET: ')
  );
  for (const out of ['ts', 'cs', 'rs']) {
    expect(existsSync(join(folder, out))).toBe(false);
  }
});

test('refuses a resolver name only where both sides write it in one scope', () => {
  const details = { second: 'ZetaCommandService', firstKind: 'command' } as const;

  expect(
    collisionFindingsOf(
      collisionProject('separate-files', {
        ...details,
        beside: { package: 'probe.v1' },
      })
    )
  ).toEqual([commandCollisionOf(1, 'C#'), commandCollisionOf(2, 'Rust')]);

  expect(
    collisionFindingsOf(
      collisionProject('separate-namespace', {
        ...details,
        beside: { package: 'probe.v1', namespace: 'Separate' },
      })
    )
  ).toEqual([commandCollisionOf(2, 'Rust')]);

  expect(
    collisionFindingsOf(
      collisionProject('separate-package', {
        ...details,
        beside: { package: 'other.v1', namespace: 'Probe.V1' },
      })
    )
  ).toEqual([commandCollisionOf(1, 'C#')]);

  expect(
    collisionFindingsOf(
      collisionProject('commands-alone', {
        ...details,
        secondKind: 'command',
      })
    )
  ).toEqual([commandCollisionOf(0, 'TypeScript')]);

  expect(
    collisionFindingsOf(
      collisionProject('selected-sides', {
        ...details,
        outputs: [
          "  - { language: typescript, out: ts, server: { procedures: [ { include: ['Zeta/*'] } ] }, client: {} }",
          "  - { language: csharp, out: cs, server: {}, client: { procedures: [ { include: ['ZetaCommand/*'] } ] } }",
          '  - { language: rust, out: rs, server: {} }',
        ].join('\n'),
      })
    )
  ).toEqual([]);
});

test('refuses the HTTP and Bead client classes with one name only in a C# gateway output', () => {
  const second = 'ZetaHttpService';
  const outputs = [
    '  - { language: typescript, out: ts, gateway: {} }',
    '  - { language: csharp, out: cs, gateway: {} }',
    '  - { language: rust, out: rs, gateway: {} }',
    '  - { language: csharp, out: cs-no-gateway }',
    '  - { language: csharp, out: cs-gateway-only, server: {}, gateway: {} }',
    "  - { language: csharp, out: cs-one-route, gateway: { procedures: [ { include: ['ZetaHttp/*'] } ] } }",
  ].join('\n');
  const collision =
    'NAME_TARGET outputs[1]: C# declares ZetaHttpClient for ZetaService and ZetaHttpService in the same scope: rename one of the services';

  expect(collisionFindingsOf(collisionProject('http', { second, outputs }))).toEqual([collision]);
  expect(
    collisionFindingsOf(
      collisionProject('http-other-namespace', {
        second,
        outputs,
        beside: { package: 'probe.v1', namespace: 'Separate' },
      })
    )
  ).toEqual([]);
});

test('a key of a wiring whose kind its target does not wire is WIRING_UNGENERATED, placed at the key: an amqp key of a Rust output, naming the support matrix', () => {
  const folder = routedProject(
    [
      'version: 1',
      'source:',
      '  proto: [proto]',
      'outputs:',
      '  - language: rust',
      '    out: gen/rs',
      '    messages: external',
      '    server:',
      '      transports:',
      '        webSocket: { kind: websocket }',
      '        amqp: { kind: amqp }',
      '    client:',
      '      transports:',
      '        mqtt: { kind: mqtt }',
      '        amqp: { kind: amqp }',
      '    wiring: {}',
      '',
    ].join('\n'),
    [['One', '/v1/{name}']]
  );
  const config = configOf(folder);
  const found = ungeneratedOf(config, { checked: checkedOf(config) }).filter((diagnostic) => {
    return diagnostic.rule === 'WIRING_UNGENERATED';
  });

  expect(
    found.map((diagnostic) => {
      return [diagnostic.severity, diagnostic.file, diagnostic.pointer];
    })
  ).toEqual([
    ['error', 'beadc.yaml', '/outputs/0/server/transports/amqp'],
    ['error', 'beadc.yaml', '/outputs/0/client/transports/amqp'],
  ]);
  expect(found[0]?.message).toBe(
    "outputs[0].server.transports.amqp: the rust target wires no amqp, which the support matrix's row names (docs/support.md): take the key out, or give it to an output whose target wires it"
  );

  // * TypeScript and C# wire every kind
  const wired = configOf(
    routedProject(
      [
        'version: 1',
        'source:',
        '  proto: [proto]',
        'outputs:',
        '  - language: typescript',
        '    out: gen/ts',
        '    server:',
        '      transports:',
        '        amqp: { kind: amqp }',
        '    wiring: {}',
        '',
      ].join('\n'),
      [['One', '/v1/{name}']]
    )
  );

  expect(
    ungeneratedOf(wired, { checked: checkedOf(wired) }).filter((diagnostic) => {
      return diagnostic.rule === 'WIRING_UNGENERATED';
    })
  ).toEqual([]);
});

test('writes the document openapi.out names, and embeds it byte for byte in each output with gateway: {}, its route table beside it; --check holds them, and clean takes a route table out', () => {
  const yaml = (http: boolean): string => {
    return [
      'version: 1',
      'source:',
      '  proto: [proto]',
      'openapi:',
      '  out: gen/openapi.json',
      '  title: Routed',
      '  problemTypes: https://example.com/problems/',
      'outputs:',
      '  - language: typescript',
      '    out: gen/ts',
      ...(http ? ['    gateway: {}'] : []),
      '  - language: csharp',
      '    out: gen/cs',
      '    messages: external',
      ...(http ? ['    gateway: {}'] : []),
      'clean: true',
      '',
    ].join('\n');
  };
  const folder = routedProject(yaml(true), [['One', '/v1/{name}']]);

  generate(folder);

  const document = readFileSync(join(folder, 'gen', 'openapi.json'), 'utf8');
  const typescript = readFileSync(join(folder, 'gen', 'ts', 'bead_http.ts'), 'utf8');
  const csharp = readFileSync(join(folder, 'gen', 'cs', 'X', 'V1', 'BeadHttp.cs'), 'utf8');
  const embedded = /export const OPENAPI_DOCUMENT = (".*");$/mu.exec(typescript)?.[1];
  const literal = /return (".*")u8;$/mu.exec(csharp)?.[1];

  expect(JSON.parse(document)).toMatchObject({ info: { title: 'Routed', version: 'X.1' } });
  expect(JSON.parse(embedded ?? '""')).toBe(document);
  // * C#'s escapes are JSON's, its line ends besides written as \u escapes JSON reads alike
  expect(JSON.parse(literal ?? '""')).toBe(document);
  expect(typescript).toContain(
    "export const HTTP_PROBLEM_TYPES = 'https://example.com/problems/';"
  );
  expect(typescript).toContain(
    "      { method: 'POST', template: '/api/X/one', body: '*' },\n      { method: 'POST', template: '/v1/{name}', body: '*' },"
  );
  expect(csharp).toContain(
    'private const bool Supported = global::Bead.GeneratedCode.SupportsVersion5;'
  );
  expect(findingsOf(folder)).toEqual([]);

  // * the gateway taken off: the route tables are a run's no longer, and clean takes them out
  writeFileSync(join(folder, 'beadc.yaml'), yaml(false));
  expect(findingsOf(folder)).toEqual([
    'gen/ts/bead_http.ts: proto/x/v1/x.proto no longer gives it: beadc generate takes it out, under clean',
    'gen/cs/X/V1/BeadHttp.cs: proto/x/v1/x.proto no longer gives it: beadc generate takes it out, under clean',
  ]);
});

// ── An output's server, client and gateway (decision 0048) ───────────────────

// a project of the subsets' blueprint, Shop split, Auth beside it, and the outputs `lines` writes
const subsetsProject = (lines: readonly string[]): string => {
  return projectOf(
    [
      'version: 1',
      'source:',
      '  blueprint: shop.blueprint.json',
      'outputs:',
      ...lines,
      'clean: true',
      '',
    ].join('\n'),
    { 'shop.blueprint.json': SUBSETS }
  );
};

const SPLIT = [
  '  - language: typescript',
  '    out: gen/ts',
  '    server:',
  '      procedures: { include: [Shop/placeOrder, Shop/cancelOrder, Shop/watchOrders, Shop/refreshCatalogue] }',
  '      transports:',
  '        webSocket: {}',
  '        orders: { procedures: { include: [Shop/placeOrder, Shop/cancelOrder] } }',
  '        none: { procedures: [] }',
  '    client:',
  '      procedures: { include: [Shop/listOrders, Shop/audit, Shop/watchOrders, Shop/refreshCatalogue] }',
  '    gateway:',
  '      procedures: { include: [Shop/*], idempotencyLevel: [IDEMPOTENT] }',
  '  - language: csharp',
  '    out: gen/cs',
  '    namespace: Shop.V1',
  '    server:',
  '      procedures: { include: [Shop/placeOrder, Shop/cancelOrder, Shop/watchOrders, Shop/refreshCatalogue] }',
  '      transports:',
  '        webSocket: {}',
  '        orders: { procedures: { include: [Shop/placeOrder, Shop/cancelOrder] } }',
  '        none: { procedures: [] }',
  '    client:',
  '      procedures: { include: [Shop/listOrders, Shop/audit, Shop/watchOrders, Shop/refreshCatalogue] }',
  '    gateway:',
  '      procedures: { include: [Shop/*], idempotencyLevel: [IDEMPOTENT] }',
];

const textOf = (folder: string, path: string): string => {
  return readFileSync(join(folder, ...path.split('/')), 'utf8');
};

test('an output that serves and calls one service prints its server class over what it serves and its client class over what it calls', () => {
  const folder = subsetsProject(SPLIT);

  generate(folder);

  const typescript = textOf(folder, 'gen/ts/shop_bead.ts');
  const csharp = textOf(folder, 'gen/cs/ShopBead.cs');

  // * the union in the constant, each side over its pick
  expect(typescript).toContain('export const ShopProcedures = Object.freeze({');
  expect(typescript).toContain(
    'const ShopServed = Object.freeze({ placeOrder: ShopProcedures.placeOrder, cancelOrder: ShopProcedures.cancelOrder, watchOrders: ShopProcedures.watchOrders, refreshCatalogue: ShopProcedures.refreshCatalogue });'
  );
  expect(typescript).toContain(
    'const ShopCalled = Object.freeze({ listOrders: ShopProcedures.listOrders, watchOrders: ShopProcedures.watchOrders, refreshCatalogue: ShopProcedures.refreshCatalogue, audit: ShopProcedures.audit });'
  );
  expect(typescript).toContain('ServiceResolvers<typeof ShopServed>');
  expect(typescript).toContain('IServiceClientOptions<typeof ShopCalled>');
  expect(typescript).toContain('createServiceServer<typeof ShopServed>(ShopServed, options);');
  expect(typescript).toContain('export type ShopOutbound = IServiceOutbound<typeof ShopServed>;');
  expect(typescript).toContain('createServiceClient(ShopCalled, client, options);');
  // * the hook of audit, called and not served, is no server's: its options are optional
  expect(typescript).toContain('public constructor(options?: ShopServerOptions) {');
  expect(typescript).toContain('public readonly listOrders: ');
  expect(typescript).not.toContain('public readonly placeOrder: ');
  expect(csharp).toContain(
    'internal static global::System.Collections.Generic.IReadOnlyList<global::Bead.IServiceProcedure<ShopProcedures>> Served { get; } ='
  );
  expect(csharp).toContain(
    ': this(new global::Bead.ServiceServer<ShopProcedures>(ShopProcedures.Served))'
  );
  expect(csharp).toContain('_service = new(ShopProcedures.Called, client, options);');
  expect(csharp).toContain(
    'public sealed class ShopAdmissions : global::Bead.IServiceAdmissions<ShopProcedures>'
  );
  expect(csharp).not.toContain('Auditor');
  expect(csharp).not.toContain(
    'public global::Bead.Request<global::System.Text.Json.JsonElement, global::System.Text.Json.JsonElement> PlaceOrder { get; }'
  );
  // * a service none selects is not written
  expect(existsSync(join(folder, 'gen', 'ts', 'auth_bead.ts'))).toBe(false);
  expect(existsSync(join(folder, 'gen', 'cs', 'AuthBead.cs'))).toBe(false);
  expect(findingsOf(folder)).toEqual([]);
});

test('an output that names one side writes that side alone, and one that names neither writes both whole', () => {
  const folder = subsetsProject([
    '  - language: typescript',
    '    out: gen/client',
    '    client:',
    '      procedures: { include: [Auth/signUp] }',
    '  - language: csharp',
    '    out: gen/server',
    '    namespace: Shop.V1',
    '    server: {}',
    '  - language: typescript',
    '    out: gen/whole',
  ]);

  generate(folder);

  const client = textOf(folder, 'gen/client/auth_bead.ts');
  const server = textOf(folder, 'gen/server/ShopBead.cs');
  const whole = textOf(folder, 'gen/whole/shop_bead.ts');

  expect(client).toContain('export class AuthClient {');
  expect(client).not.toContain('AuthServer');
  expect(client).not.toContain('AuthResolvers');
  expect(existsSync(join(folder, 'gen', 'client', 'shop_bead.ts'))).toBe(false);
  expect(server).toContain('public sealed class ShopServer\n');
  expect(server).not.toContain('ShopClient');
  expect(server).not.toContain('ShopWindows');
  expect(server).not.toContain('internal static');
  expect(whole).toContain('export class ShopServer {');
  expect(whole).toContain('export class ShopClient {');
  expect(whole).not.toContain('ShopServed');
});

test('a gateway writes the route table, the document and the HTTP client of its selection alone', () => {
  const folder = subsetsProject(SPLIT);

  writeFileSync(
    join(folder, 'beadc.yaml'),
    `${readFileSync(join(folder, 'beadc.yaml'), 'utf8')}openapi:\n  out: gen/openapi.json\n`
  );
  generate(folder);

  const whole = JSON.parse(textOf(folder, 'gen/openapi.json')) as { paths: object };
  const table = textOf(folder, 'gen/ts/bead_http.ts');
  const routes = textOf(folder, 'gen/cs/BeadHttp.cs');
  const embedded = JSON.parse(
    JSON.parse(/^export const OPENAPI_DOCUMENT = (".*");$/mu.exec(table)?.[1] ?? '""') as string
  ) as { paths: object };

  // * openapi.out is the whole blueprint's; the gateway's, its two readers'
  expect(Object.keys(whole.paths)).toEqual([
    '/api/Auth/signUp',
    '/api/Shop/audit',
    '/api/Shop/cancelOrder',
    '/api/Shop/listOrders',
    '/api/Shop/placeOrder',
    '/api/Shop/watchOrders',
  ]);
  expect(Object.keys(embedded.paths)).toEqual(['/api/Shop/listOrders', '/api/Shop/watchOrders']);
  expect(table).toContain('ShopProcedures.listOrders');
  expect(table).not.toContain('ShopProcedures.placeOrder');
  expect(table).toContain('listOrders');
  expect(table).not.toContain('signUp');
  expect(routes).toContain('public sealed class ShopHttpClient');
  expect(routes).toContain('ListOrders(');
  expect(routes).toContain('SubscribeWatchOrders(');
  expect(routes).not.toContain('PlaceOrder(');
  expect(routes).not.toContain('AuthHttpClient');
  expect(findingsOf(folder)).toEqual([]);
});

test("each transport of a server takes its selection's requests and notifications", () => {
  const folder = subsetsProject(SPLIT);

  generate(folder);

  const typescript = textOf(folder, 'gen/ts/bead_served.ts');
  const csharp = textOf(folder, 'gen/cs/BeadServed.cs');

  // * every request and notification the server holds, its command never; one key in its order
  expect(typescript).toContain(
    [
      'export const SERVED_PROCEDURES = Object.freeze({',
      '  /**',
      '   * The procedures the transport `webSocket` takes: Shop/placeOrder, Shop/cancelOrder, Shop/watchOrders.',
      '   */',
      '  webSocket: Object.freeze([',
      '    Object.freeze({ serviceId: 1, procedureId: 1 }),',
      '    Object.freeze({ serviceId: 1, procedureId: 2 }),',
      '    Object.freeze({ serviceId: 1, procedureId: 4 }),',
      '  ]),',
    ].join('\n')
  );
  expect(typescript).toContain('void GENERATED_CODE_SUPPORTS_VERSION_8;');
  expect(csharp).toContain(
    [
      '    public static global::System.Collections.Generic.IReadOnlyList<global::Bead.ProcedureAddress> Orders { get; } =',
      '    [',
      '        new(1, 1),',
      '        new(1, 2),',
      '    ];',
    ].join('\n')
  );
  expect(csharp).toContain(
    'private const bool Supported = global::Bead.GeneratedCode.SupportsVersion8;'
  );
  // * every other file keeps the contract it needs
  expect(textOf(folder, 'gen/ts/shop_bead.ts')).toContain('GENERATED_CODE_SUPPORTS_VERSION_11');
  expect(textOf(folder, 'gen/cs/ShopBead.cs')).toContain('SupportsVersion11;');
  expect(findingsOf(folder)).toEqual([]);

  // * the transports taken off: their files are a run's no longer, and clean takes them out
  writeFileSync(
    join(folder, 'beadc.yaml'),
    readFileSync(join(folder, 'beadc.yaml'), 'utf8').replaceAll(
      /^ {6}transports:\n(?: {8}.+\n)+/gmu,
      ''
    )
  );
  expect(findingsOf(folder)).toEqual([
    'gen/ts/bead_served.ts: shop.blueprint.json no longer gives it: beadc generate takes it out, under clean',
    'gen/cs/BeadServed.cs: shop.blueprint.json no longer gives it: beadc generate takes it out, under clean',
  ]);
});

test('an empty procedures writes an empty list', () => {
  const folder = subsetsProject(SPLIT);

  generate(folder);

  expect(textOf(folder, 'gen/ts/bead_served.ts')).toContain(
    '  /**\n   * The procedures the transport `none` takes: none.\n   */\n  none: Object.freeze([]),\n'
  );
  expect(textOf(folder, 'gen/cs/BeadServed.cs')).toContain(
    '    /// <summary>The procedures the transport <c>none</c> takes: none.</summary>\n    public static global::System.Collections.Generic.IReadOnlyList<global::Bead.ProcedureAddress> None { get; } = [];\n'
  );
});

test('the TypeScript and C# targets write the same addresses for one cut', () => {
  const folder = subsetsProject(SPLIT);

  generate(folder);

  const typescript = [
    ...textOf(folder, 'gen/ts/bead_served.ts').matchAll(
      /(?:^ {2}(\w+): Object\.freeze\(\[|serviceId: (\d+), procedureId: (\d+))/gmu
    ),
  ].map((match) => {
    return match[1] ?? `${String(match[2])}/${String(match[3])}`;
  });
  const csharp = [
    ...textOf(folder, 'gen/cs/BeadServed.cs').matchAll(
      /(?:ProcedureAddress> (\w+) \{|new\((\d+), (\d+)\))/gu
    ),
  ].map((match) => {
    return match[1] === undefined
      ? `${String(match[2])}/${String(match[3])}`
      : `${match[1].slice(0, 1).toLowerCase()}${match[1].slice(1)}`;
  });

  expect(typescript).toEqual(['webSocket', '1/1', '1/2', '1/4', 'orders', '1/1', '1/2', 'none']);
  expect(csharp).toEqual(typescript);
});

test('a selector that names nothing it can hold is SELECTOR_UNMATCHED, the Bead form where one is near; a selection that selects none SELECTION_EMPTY; a gateway that selects no route GATEWAY_EMPTY', () => {
  const folder = subsetsProject([
    '  - language: typescript',
    '    out: gen/ts',
    '    server:',
    '      procedures: [{ include: [Shop/placeOrder, Shop/refreshCatalogue] }, { include: [Shop/PlaceOrder] }]',
    '      transports:',
    '        orders: { procedures: { include: [Shop/refreshCatalogue, Shop/listOrders] } }',
    '        readers: { procedures: { include: [Shop/*], kind: [notifies] } }',
    '    client:',
    '      procedures: { include: [shop.v1.ShopService/ListOrders, Nowhere/*], exclude: [Auth/signIn] }',
    '    gateway:',
    '      procedures: { include: [Shop/refreshCatalogue] }',
    '  - language: csharp',
    '    out: gen/cs',
    '    namespace: Shop.V1',
    '    server:',
    '      procedures: []',
    '    gateway:',
    '      procedures: []',
    '  - language: csharp',
    '    out: gen/commands',
    '    namespace: Shop.V1',
    '    client:',
    '      procedures: { include: [Shop/*], kind: [command], idempotencyLevel: [IDEMPOTENT] }',
  ]);
  const config = configOf(folder);
  const checked = checkedOf(config);

  expect(checked.diagnostics).toEqual([]);
  expect(
    ungeneratedOf(config, { checked }).map((diagnostic) => {
      return [diagnostic.rule, diagnostic.file, diagnostic.message];
    })
  ).toEqual(
    [
      [
        'SELECTOR_UNMATCHED',
        'outputs[0].server.procedures[1].include[0]: Shop/PlaceOrder names no procedure of the blueprint: Shop/placeOrder?',
      ],
      [
        'SELECTOR_UNMATCHED',
        'outputs[0].server.transports.orders.procedures[0].include[0]: Shop/refreshCatalogue names no request and no procedure that notifies its server holds: a transport takes neither a command nor a procedure its server does not hold',
      ],
      [
        'SELECTOR_UNMATCHED',
        'outputs[0].server.transports.orders.procedures[0].include[1]: Shop/listOrders names no request and no procedure that notifies its server holds: a transport takes neither a command nor a procedure its server does not hold',
      ],
      [
        'SELECTION_EMPTY',
        'outputs[0].server.transports.orders.procedures selects no procedure: write procedures: [] for none',
      ],
      [
        'SELECTION_EMPTY',
        'outputs[0].server.transports.readers.procedures selects no procedure: write procedures: [] for none',
      ],
      [
        'SELECTOR_UNMATCHED',
        'outputs[0].client.procedures[0].include[0]: shop.v1.ShopService/ListOrders names no procedure of the blueprint',
      ],
      [
        'SELECTOR_UNMATCHED',
        'outputs[0].client.procedures[0].include[1]: Nowhere/* names no procedure of the blueprint',
      ],
      [
        'SELECTOR_UNMATCHED',
        'outputs[0].client.procedures[0].exclude[0]: Auth/signIn names no procedure of the blueprint',
      ],
      [
        'SELECTION_EMPTY',
        'outputs[0].client.procedures selects no procedure: write procedures: [] for none',
      ],
      [
        'SELECTOR_UNMATCHED',
        'outputs[0].gateway.procedures[0].include[0]: Shop/refreshCatalogue names a command, which a gateway does not answer (transcoding 2.6)',
      ],
      [
        'GATEWAY_EMPTY',
        'outputs[0].gateway selects no request and no procedure that notifies: it would serve no route; take gateway out of it, or select one',
      ],
      [
        'GATEWAY_EMPTY',
        'outputs[1].gateway selects no request and no procedure that notifies: it would serve no route; take gateway out of it, or select one',
      ],
      [
        'SELECTION_EMPTY',
        'outputs[2].client.procedures selects no procedure: write procedures: [] for none',
      ],
    ].map(([rule, message]) => {
      return [rule, 'beadc.yaml', message];
    })
  );
});

test("a selector copied from the .proto is SELECTOR_UNMATCHED, its service's full name and its rpc's name read as the Bead form", () => {
  const folder = routedProject(
    [
      'version: 1',
      'source:',
      '  proto: [proto]',
      'outputs:',
      '  - language: typescript',
      '    out: gen/ts',
      '    client:',
      '      procedures: { include: [x.v1.XService/One, x.v1.xservice/*] }',
      '',
    ].join('\n'),
    [['One', '/v1/{name}']]
  );
  const config = configOf(folder);
  const checked = checkedOf(config);

  expect(
    ungeneratedOf(config, { checked }).map((diagnostic) => {
      return diagnostic.message;
    })
  ).toEqual([
    'outputs[0].client.procedures[0].include[0]: x.v1.XService/One names no procedure of the blueprint: X/one?',
    'outputs[0].client.procedures[0].include[1]: x.v1.xservice/* names no procedure of the blueprint: X/*?',
    'outputs[0].client.procedures selects no procedure: write procedures: [] for none',
  ]);
});

test("writes a Rust output from a blueprint, its tree's root beside each package's services, --check holds it there, and clean takes out a file under beadc's or Buffa's header it no longer writes", () => {
  const folder = projectOf(
    [
      'version: 1',
      'source:',
      '  blueprint: spec/interop-blueprint.json',
      'outputs:',
      '  - language: rust',
      '    out: src/generated',
      'clean: true',
      '',
    ].join('\n'),
    { 'spec/interop-blueprint.json': INTEROP }
  );

  expect(findingsOf(folder)).toEqual([
    'src/generated/mod.rs: no such file; beadc generate writes it',
    'src/generated/services/__buffa.rs: no such file; beadc generate writes it',
  ]);

  generate(folder);

  expect(textOf(folder, 'src/generated/mod.rs')).toContain(
    '    include!("services/__buffa.rs");\n'
  );
  expect(findingsOf(folder)).toEqual([]);

  // * beadc's own file taken out; Buffa's, which an output of no messages Buffa writes never takes,
  // and a person's .rs, kept
  const stale = textOf(folder, 'src/generated/services/__buffa.rs');

  mkdirSync(join(folder, 'src', 'generated', 'messages'), { recursive: true });
  writeFileSync(join(folder, 'src', 'generated', 'services', 'acme.v1.rs'), stale);
  writeFileSync(
    join(folder, 'src', 'generated', 'messages', 'acme.v1.mod.rs'),
    '// @generated by buffa-codegen. DO NOT EDIT.\n'
  );
  writeFileSync(
    join(folder, 'src', 'generated', 'buffa.rs'),
    '// @generated by buffa-codegen. DO NOT EDIT.\n'
  );
  writeFileSync(join(folder, 'src', 'generated', 'own.rs'), "// a person's\n");

  expect(findingsOf(folder)).toEqual([
    'src/generated/services/acme.v1.rs: spec/interop-blueprint.json no longer gives it: beadc generate takes it out, under clean',
  ]);

  generate(folder);

  expect(existsSync(join(folder, 'src', 'generated', 'services', 'acme.v1.rs'))).toBe(false);
  expect(existsSync(join(folder, 'src', 'generated', 'messages', 'acme.v1.mod.rs'))).toBe(true);
  expect(existsSync(join(folder, 'src', 'generated', 'buffa.rs'))).toBe(true);
  expect(existsSync(join(folder, 'src', 'generated', 'own.rs'))).toBe(true);
});

test('a Rust output with a gateway writes bead_http.rs and mounts it, and one of external messages names no plugin', () => {
  const folder = routedProject(
    [
      'version: 1',
      'source:',
      '  proto: [proto]',
      'outputs:',
      '  - language: rust',
      '    out: gen/rs',
      '    messages: external',
      '    gateway: {}',
      '',
    ].join('\n'),
    [['One', '/v1/{name}']]
  );
  const config = configOf(folder);

  expect(ungeneratedOf(config, { checked: checkedOf(config) })).toEqual([]);

  generate(folder);

  const table = textOf(folder, 'gen/rs/bead_http.rs');
  const mod = textOf(folder, 'gen/rs/mod.rs');

  expect(mod).toContain('pub mod bead_http {');
  expect(mod).toContain('    include!("bead_http.rs");\n');
  // * its route of the rule, the document beside it, its client
  expect(table).toContain(
    '::bead::HttpRouteTemplate { method: ::bead::HttpMethod::Post, template: "/v1/{name}".to_owned(), body: Some("*".to_owned()), response_body: None },'
  );
  expect(table).toContain('pub const OPENAPI_DOCUMENT: &str = "{');
  expect(table).toContain('pub struct XHttpClient {');
  // * the descriptors it names, its service's file writes
  expect(table).toContain('procedure: ::bead::ServiceProcedure::from(&procedures.one),');
  expect(textOf(folder, 'gen/rs/services/x.v1.rs')).toContain('pub struct XProcedures {');
  expect(textOf(folder, 'gen/rs/services/x.v1.rs')).toContain('    pub one: ::bead::');
  // * messages taken from the application's build, which no plugin writes
  expect(existsSync(join(folder, 'gen', 'rs', 'messages'))).toBe(false);
  expect(mod).not.toContain('protoc-gen-buffa');
});

test('the Rust target writes the addresses the TypeScript target writes for one cut', () => {
  const folder = subsetsProject([
    ...SPLIT,
    '  - language: rust',
    '    out: gen/rs',
    '    server:',
    '      procedures: { include: [Shop/placeOrder, Shop/cancelOrder, Shop/watchOrders, Shop/refreshCatalogue] }',
    '      transports:',
    '        webSocket: {}',
    '        orders: { procedures: { include: [Shop/placeOrder, Shop/cancelOrder] } }',
    '        none: { procedures: [] }',
    '    client:',
    '      procedures: { include: [Shop/listOrders, Shop/audit, Shop/watchOrders, Shop/refreshCatalogue] }',
  ]);

  generate(folder);

  const typescript = [
    ...textOf(folder, 'gen/ts/bead_served.ts').matchAll(
      /(?:^ {2}(\w+): Object\.freeze\(\[|serviceId: (\d+), procedureId: (\d+))/gmu
    ),
  ].map((match) => {
    return match[1] ?? `${String(match[2])}/${String(match[3])}`;
  });
  const rust = [
    ...textOf(folder, 'gen/rs/bead_served.rs').matchAll(
      /(?:^ {4}(\w+): &\[|service_id: (\d+), procedure_id: (\d+))/gmu
    ),
  ].map((match) => {
    return match[1] === undefined
      ? `${String(match[2])}/${String(match[3])}`
      : match[1].replaceAll(/_(\w)/gu, (_, letter: string) => {
          return letter.toUpperCase();
        });
  });

  expect(rust).toEqual(typescript);
});

test("a Rust output that generates its messages writes Buffa's under messages/, and clean takes out one of Buffa's there it no longer writes", () => {
  test.skip(
    !hasPinnedBuffa(),
    'no protoc-gen-buffa at its pin: node tools/fetch-protoc-gen-buffa.mjs, then BEADC_PROTOC_GEN_BUFFA'
  );

  const folder = projectOf(
    [
      'version: 1',
      'source:',
      '  proto: [proto]',
      'outputs:',
      '  - language: rust',
      '    out: gen',
      'clean: true',
      '',
    ].join('\n'),
    { [`proto/${MESSAGES_PROTO}`]: join(MESSAGES, MESSAGES_PROTO) }
  );

  generate(folder);

  expect(textOf(folder, 'gen/messages/mod.rs')).toContain('include!("bead.messages.v1.mod.rs");');
  expect(textOf(folder, 'gen/mod.rs')).toContain('\npub mod messages;\n');
  expect(findingsOf(folder)).toEqual([]);

  writeFileSync(
    join(folder, 'gen', 'messages', 'acme.v1.mod.rs'),
    '// @generated by buffa-codegen. DO NOT EDIT.\n'
  );

  expect(findingsOf(folder)).toEqual([
    'gen/messages/acme.v1.mod.rs: proto no longer gives it: beadc generate takes it out, under clean',
  ]);
});

test('a client with no transport is written beside a wiring that does not make it, in each language', () => {
  const wired = (language: string, client: readonly string[]): string[] => {
    return [
      `  - language: ${language}`,
      `    out: gen/${language}`,
      ...(language === 'csharp' ? ['    namespace: Shop.V1'] : []),
      '    server:',
      '      procedures: { include: [Shop/placeOrder] }',
      '      transports:',
      '        webSocket: { kind: websocket }',
      ...client,
      '    wiring: {}',
    ];
  };
  const client = [
    '    client:',
    '      procedures: { include: [Shop/refreshCatalogue, Auth/signUp] }',
    '      transports: {}',
  ];

  for (const [language, wiring, service, made] of [
    ['typescript', 'bead_wiring.ts', 'shop_bead.ts', 'class ShopClient '],
    ['csharp', 'BeadWiring.cs', 'ShopBead.cs', 'class ShopClient'],
    ['rust', 'bead_wiring.rs', 'services/__buffa.rs', 'struct ShopClient'],
  ] as const) {
    // * each project is written in the test's one folder: read before the next
    const written = [[], client].map((lines) => {
      const folder = subsetsProject(wired(language, lines));

      generate(folder);

      return {
        wiring: textOf(folder, `gen/${language}/${wiring}`),
        service: textOf(folder, `gen/${language}/${service}`),
      };
    });

    expect(written[1]?.wiring).toBe(written[0]?.wiring);
    expect(written[0]?.service).not.toContain(made);
    expect(written[1]?.service).toContain(made);
  }
});

test('a client outside the wiring, its service the first, has its messages written and moves nothing of the wiring', () => {
  needsProtoc();
  test.skip(
    !hasPinnedBuffa(),
    'no protoc-gen-buffa at its pin: node tools/fetch-protoc-gen-buffa.mjs, then BEADC_PROTOC_GEN_BUFFA'
  );

  // ! a blueprint holds its services by their ids: the client's, 1, stands before the server's
  const protoOf = (name: string, id: number): string => {
    return [
      'syntax = "proto3";',
      `package acme.${name.toLowerCase()}.v1;`,
      'import "bead/options.proto";',
      'option (bead.file) = {admission: {none: {}}};',
      `service ${name} {`,
      `  option (bead.service) = {id: ${String(id)} revision: 1};`,
      `  rpc Send(${name}Item) returns (${name}Item) { option (bead.procedure) = {id: 1}; }`,
      '}',
      `message ${name}Item { string id = 1; }`,
      '',
    ].join('\n');
  };
  const client = '    client: { procedures: { include: [Mesh/*] }, transports: {} }';

  for (const [language, own, messages, item] of [
    [
      'typescript',
      ['bead_served.ts', 'bead_wiring.ts'],
      'acme/mesh/v1/mesh_pb.ts',
      'type MeshItem ',
    ],
    [
      'csharp',
      ['Acme/Shop/V1/BeadServed.cs', 'Acme/Shop/V1/BeadWiring.cs'],
      'Acme/Mesh/V1/Mesh.cs',
      'partial class MeshItem ',
    ],
    [
      'rust',
      ['bead_served.rs', 'bead_wiring.rs'],
      'messages/acme.mesh.v1.mesh.rs',
      'pub struct MeshItem ',
    ],
  ] as const) {
    // * each project is written in the test's one folder: read before the next
    const [without, beside] = [[], [client]].map((lines) => {
      const folder = projectOf(
        [
          'version: 1',
          'source:',
          '  proto: [proto]',
          'outputs:',
          `  - language: ${language}`,
          `    out: gen/${language}`,
          '    server:',
          '      procedures: { include: [Shop/*] }',
          '      transports: { webSocket: { kind: websocket } }',
          ...lines,
          '    wiring: {}',
          'clean: true',
          '',
        ].join('\n')
      );

      for (const [name, id] of [
        ['Mesh', 1],
        ['Shop', 2],
      ] as const) {
        const at = join(folder, 'proto', 'acme', name.toLowerCase(), 'v1');

        mkdirSync(at, { recursive: true });
        writeFileSync(join(at, `${name.toLowerCase()}.proto`), protoOf(name, id));
      }

      generate(folder);

      const written = join(folder, 'gen', language, ...messages.split('/'));

      return {
        own: own.map((path) => {
          return textOf(folder, `gen/${language}/${path}`);
        }),
        messages: existsSync(written) ? readFileSync(written, 'utf8') : '',
      };
    });

    expect(beside?.own, language).toEqual(without?.own);
    expect(without?.messages, language).toBe('');
    expect(beside?.messages, language).toContain(item);
  }
});

test('a wiring whose server serves no procedure says that it holds no service', () => {
  for (const [language, wiring] of [
    ['typescript', 'bead_wiring.ts'],
    ['csharp', 'BeadWiring.cs'],
    ['rust', 'bead_wiring.rs'],
  ] as const) {
    const folder = subsetsProject([
      `  - language: ${language}`,
      `    out: gen/${language}`,
      ...(language === 'csharp' ? ['    namespace: Shop.V1'] : []),
      '    server: { procedures: [], transports: { webSocket: { kind: websocket } } }',
      '    client: { transports: {} }',
      '    wiring: {}',
    ]);

    generate(folder);
    expect(textOf(folder, `gen/${language}/${wiring}`)).toContain(
      'What the wiring of no service is given'
    );
  }
});

test('an output with wiring writes it beside the procedures served, and clean takes it out once wiring is gone', () => {
  const wired = (language: string, out: string): string[] => {
    return [
      `  - language: ${language}`,
      `    out: ${out}`,
      ...(language === 'csharp' ? ['    namespace: Shop.V1'] : []),
      '    server:',
      '      procedures: { include: [Shop/placeOrder, Shop/watchOrders] }',
      '      transports:',
      '        webSocket: { kind: websocket }',
      '    client:',
      '      procedures: { include: [Shop/listOrders, Shop/refreshCatalogue] }',
      '      transports:',
      '        webSocket: { kind: websocket }',
      '    wiring: {}',
    ];
  };
  const folder = subsetsProject(wired('typescript', 'gen/ts'));

  generate(folder);

  const wiring = textOf(folder, 'gen/ts/bead_wiring.ts');

  // * one call a set: the resolvers of the server's pick, the commands of the client's
  expect(wiring).toContain('shopService.on(shopResolvers);');
  expect(wiring).toContain('webSocketShop.on(webSocketShopCommands);');
  expect(wiring).toContain('void GENERATED_CODE_SUPPORTS_VERSION_14;');
  expect(findingsOf(folder)).toEqual([]);

  // * wiring taken off: its file is a run's no longer, and clean takes it out
  writeFileSync(
    join(folder, 'beadc.yaml'),
    readFileSync(join(folder, 'beadc.yaml'), 'utf8').replace('    wiring: {}\n', '')
  );
  expect(findingsOf(folder)).toEqual([
    'gen/ts/bead_wiring.ts: shop.blueprint.json no longer gives it: beadc generate takes it out, under clean',
  ]);
});
