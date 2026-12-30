import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test } from '@playwright/test';

import { InputError } from '../../diagnostics.ts';
import { protocPin } from '../../protoc.ts';
import { beadcVersion } from '../../version.ts';
import { WRAPPERS, wrapperText } from '../../wrappers.ts';
import { needsProtoc } from '../../__tests__/pinned.ts';
import { initProject } from '../init.ts';
import { BEAD_RELEASES, CSHARP_VERSIONS, RUST_VERSIONS, TYPESCRIPT_VERSIONS } from '../versions.ts';

const CLI = fileURLToPath(new URL('../../cli.ts', import.meta.url));
const OPTIONS = fileURLToPath(new URL('../../../proto/bead/options.proto', import.meta.url));
const HELLO = fileURLToPath(new URL('../../../../examples/hello/proto/', import.meta.url));
const RUNTIME = fileURLToPath(new URL('../../../../implementations/typescript/', import.meta.url));
const BUILDER = fileURLToPath(new URL('../../../', import.meta.url));
const TSC = fileURLToPath(new URL('../../../node_modules/typescript-7/bin/tsc', import.meta.url));

const WINDOWS = process.platform === 'win32';
const LANGUAGES = ['typescript', 'csharp', 'rust'] as const;
const BOTH = ['--server', 'websocket', '--client', 'websocket'];

// beadc on Node, from `cwd`
const beadc = (
  args: readonly string[],
  cwd: string
): { status: number | null; stdout: string; stderr: string } => {
  const run = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8' });

  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
};

// an empty folder in the running test's output folder
const folderOf = (name = 'project'): string => {
  const folder = test.info().outputPath(name);

  mkdirSync(folder, { recursive: true });

  return folder;
};

// every file under `folder`, by its path from it with slashes, and its text
const filesOf = (folder: string): Map<string, string> => {
  return new Map(
    readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter((entry) => {
        return entry.isFile();
      })
      .map((entry) => {
        const path = join(entry.parentPath, entry.name);

        return [relative(folder, path).split(sep).join('/'), readFileSync(path, 'utf8')] as const;
      })
  );
};

// a service's folder whose contract is hello's, brought in as a team brings one: its .proto under
// `contract/proto/`, and the contract's beadc.yaml at `version`
const helloService = (name: string, version = '1.0.0'): string => {
  const folder = folderOf(name);

  cpSync(HELLO, join(folder, 'contract', 'proto'), { recursive: true });
  writeFileSync(
    join(folder, 'contract', 'beadc.yaml'),
    `version: 1\ninit:\n  beadc: ${beadcVersion()}\n  name: hello\ncontract:\n  version: ${version}\nsource:\n  proto: [proto]\nblueprint: generated/hello.blueprint.json\n`
  );

  return folder;
};

// what `tsc --noEmit` says of a TypeScript service, the runtime and `ws`'s types mapped to the
// TypeScript side's source and install, as the goldens' type-check maps them
const typeCheck = (folder: string): { status: number | null; stdout: string } => {
  const config = join(folder, 'tsconfig.check.json');
  const from = (path: string): string => {
    return relative(folder, path).split(sep).join('/');
  };
  const manifest = JSON.parse(readFileSync(join(RUNTIME, 'package.json'), 'utf8')) as {
    readonly exports: Readonly<Record<string, string>>;
  };

  writeFileSync(
    config,
    JSON.stringify({
      extends: './tsconfig.json',
      compilerOptions: {
        // ! the side's source names its relative imports without an extension, as a bundler reads
        // them; the tarball's are Node's own
        module: 'preserve',
        moduleResolution: 'bundler',
        // and its source checks against the DOM's types and its own exact optional members, as
        // its own configuration does: an AMQP adapter's options are rhea's only so
        lib: ['ES2024', 'ESNext.Disposable', 'ESNext.Iterator', 'DOM'],
        exactOptionalPropertyTypes: true,
        typeRoots: [from(join(BUILDER, 'node_modules', '@types'))],
        paths: {
          ...Object.fromEntries(
            Object.entries(manifest.exports)
              .filter(([, path]) => {
                return path.endsWith('.ts');
              })
              .map(([name, path]) => {
                return [`@francisdesjardins/bead/${name.slice(2)}`, [from(join(RUNTIME, path))]];
              })
          ),
          ws: [from(join(BUILDER, 'node_modules', '@types', 'ws', 'index.d.mts'))],
          mqtt: [from(join(BUILDER, 'node_modules', 'mqtt', 'build', 'index.d.ts'))],
          rhea: [from(join(BUILDER, 'node_modules', 'rhea', 'typings', 'index.d.ts'))],
          '@bufbuild/protobuf': [
            from(
              join(BUILDER, 'node_modules', '@bufbuild', 'protobuf', 'dist', 'esm', 'index.d.ts')
            ),
          ],
          '@bufbuild/protobuf/*': [
            from(
              join(
                BUILDER,
                'node_modules',
                '@bufbuild',
                'protobuf',
                'dist',
                'esm',
                '*',
                'index.d.ts'
              )
            ),
          ],
        },
      },
    })
  );

  const run = spawnSync(process.execPath, [TSC, '-p', config, '--noEmit', '--pretty', 'false'], {
    encoding: 'utf8',
  });

  return { status: run.status, stdout: run.stdout };
};

// ── A contract ────────────────────────────────────────────────────────────────

test('writes a contract alone without --language, which check and blueprint pass', () => {
  const folder = folderOf();
  const init = beadc(['init', 'hello_world'], folder);

  expect(init.stderr).toBe('');
  expect(init.status).toBe(0);
  expect(init.stdout).toContain('wrote proto/hello_world/v1/hello_world.proto\n');
  expect(init.stdout).toContain('  ./beadc.sh blueprint\n  ./beadc.ps1 blueprint\n');
  expect(init.stdout).toContain('  git add --chmod=+x beadc.sh\n');
  expect(readFileSync(join(folder, '.beadc', 'include', 'bead', 'options.proto'), 'utf8')).toBe(
    readFileSync(OPTIONS, 'utf8')
  );
  expect(
    readFileSync(join(folder, 'proto', 'hello_world', 'v1', 'hello_world.proto'), 'utf8')
  ).toContain('service HelloWorldService {');

  const config = readFileSync(join(folder, 'beadc.yaml'), 'utf8');

  // * its choices and its release, no output
  expect(config).toContain(`init:\n  beadc: ${beadcVersion()} #`);
  expect(config).toContain('  name: hello_world\n');
  expect(config).toContain('contract:\n  version: 0.1.0 #');
  expect(config).not.toContain('outputs:');
  expect(beadc(['check'], folder)).toEqual({ status: 0, stdout: '', stderr: '' });
  expect(beadc(['blueprint'], folder)).toEqual({ status: 0, stdout: '', stderr: '' });
  expect(existsSync(join(folder, 'generated', 'hello_world.blueprint.json'))).toBe(true);
  expect(beadc(['generate', '--check'], folder).status).toBe(0);
});

test("adds a service to a contract it wrote, its contract the folder's own", () => {
  const folder = folderOf();

  expect(beadc(['init', 'demo'], folder).status).toBe(0);

  const added = beadc(
    ['init', 'demo', '--language', 'typescript', '--server', 'websocket'],
    folder
  );

  expect(added.stderr).toBe('');
  expect(added.status).toBe(0);

  const config = readFileSync(join(folder, 'beadc.yaml'), 'utf8');

  expect(config).toContain('  layout: file\n');
  expect(config).toContain('contract:\n  version: 0.1.0 #');
  expect(config).not.toContain('source:\n  proto: [ proto ]\n  contract:');
  expect(config).toContain('        webSocket: { kind: websocket }\n');
  expect(config).toContain('    wiring: {}');
  expect(existsSync(join(folder, 'generated', 'bead_wiring.ts'))).toBe(true);
  expect(existsSync(join(folder, 'src', 'calls.ts'))).toBe(false);
  expect(beadc(['generate', '--check'], folder)).toEqual({ status: 0, stdout: '', stderr: '' });
});

test('a service added to a contract leaves the outputs its owner wrote, each with its comment', () => {
  needsProtoc();

  const folder = folderOf();
  const path = join(folder, 'beadc.yaml');
  const init = ['init', 'demo', '--language', 'typescript', '--server', 'websocket'];

  expect(beadc(['init', 'demo'], folder).status).toBe(0);

  // * the output the getting started guide has its reader write
  const output = [
    '  # the C# side serves',
    '  - language: csharp',
    '    out: dotnet/generated',
    '    server: {}',
    '',
  ].join('\n');

  writeFileSync(
    path,
    readFileSync(path, 'utf8').replace('# the output', `outputs:\n${output}# the output`)
  );

  expect(beadc(init, folder)).toMatchObject({ status: 0, stderr: '' });

  const config = readFileSync(path, 'utf8');

  expect(config).toContain(`outputs:\n${output}  - language: typescript\n`);
  expect(config).toContain('    wiring: {}');
  expect(beadc(['generate', '--check'], folder)).toEqual({ status: 0, stdout: '', stderr: '' });
  expect(beadc(init, folder).stdout).toContain('nothing to add');
});

test("a service added to a contract is refused where an output its owner wrote has the service's folder", () => {
  needsProtoc();

  const folder = folderOf();
  const path = join(folder, 'beadc.yaml');

  expect(beadc(['init', 'demo'], folder).status).toBe(0);

  const written = readFileSync(path, 'utf8');

  for (const out of ['generated', 'generated/csharp', '.']) {
    writeFileSync(
      path,
      written.replace('clean: true', `outputs:\n  - { language: csharp, out: ${out} }\n`)
    );

    const before = filesOf(folder);

    expect(
      beadc(['init', 'demo', '--language', 'typescript', '--server', 'websocket'], folder),
      out
    ).toEqual({
      status: 2,
      stdout: '',
      stderr:
        "beadc: init writes the service's code in generated, and outputs[0].out of beadc.yaml is that folder, one inside it or one that holds it: give that output another\n",
    });
    expect(filesOf(folder), out).toEqual(before);
  }
});

// ── A service ─────────────────────────────────────────────────────────────────

test('writes a service that compiles and whose generate --check passes, in each language', () => {
  for (const language of LANGUAGES) {
    const folder = folderOf(language);
    const init = beadc(['init', 'demo', '--language', language, ...BOTH], folder);

    expect(init.stderr, language).toBe('');
    expect(init.status, language).toBe(0);
    expect(beadc(['generate', '--check'], folder), language).toEqual({
      status: 0,
      stdout: '',
      stderr: '',
    });

    // * Rust's runtime gives its workers the stack a typed proto read 100 levels deep takes
    if (language === 'rust') {
      expect(readFileSync(join(folder, 'src', 'main.rs'), 'utf8')).toContain(
        [
          '    let runtime = match tokio::runtime::Builder::new_multi_thread()',
          '        .thread_stack_size(16 * 1024 * 1024)',
        ].join('\n')
      );
    }
  }

  // * the TypeScript service against the side's source; the C# and Rust builds are the init job's,
  // against the release's packages and the commit's crates
  const checked = typeCheck(join(test.info().outputPath('typescript')));

  expect(checked.stdout).toBe('');
  expect(checked.status).toBe(0);

  // * and each shape of a TypeScript service: a server alone, a client alone, procedures
  // selected, every kind with a gateway, and brokers alone, with a gateway and without, on init's
  // own contract and on hello's
  for (const [shape, args, hello] of [
    ['server', ['--server', 'websocket'], false],
    [
      'every-kind',
      ['--server', 'websocket,http,mqtt,amqp', '--client', 'websocket,http,mqtt,amqp', '--gateway'],
      false,
    ],
    ['broker-server', ['--server', 'mqtt', '--gateway'], false],
    ['broker-alone', ['--server', 'amqp'], false],
    ['broker-client', ['--client', 'http,amqp', '--procedure', 'Demo/echo'], false],
    ['client', ['--client', 'websocket', '--procedure', 'Demo/echo'], false],
    [
      'hello-client',
      ['--client', 'websocket', '--procedure', 'Hello/sayHello', '--procedure', 'Hello/askName'],
      true,
    ],
    [
      'hello-server',
      ['--server', 'websocket', '--procedure', 'Hello/*', '--layout', 'procedure'],
      true,
    ],
  ] as const) {
    const folder = hello ? helloService(shape) : folderOf(shape);
    const init = beadc(
      [
        'init',
        hello ? 'hello' : 'demo',
        '--language',
        'typescript',
        ...args,
        ...(hello ? ['--contract', 'contract'] : []),
      ],
      folder
    );

    expect(init.stderr, shape).toBe('');
    expect(init.status, shape).toBe(0);

    const shaped = typeCheck(folder);

    expect(shaped.stdout, shape).toBe('');
    expect(shaped.status, shape).toBe(0);
  }
});

test('gives its wiring one report, which prints each line, and listens to no part itself', async () => {
  const given = {
    typescript: ['  report: ({ line }) => {', '    process.stderr.write(`${line}\\n`);', '  },'],
    csharp: [
      '    Report = (report) =>',
      '    {',
      '        Console.Error.Write($"{report.Line}\\n");',
      '    },',
    ],
    rust: ['options.report = Some(Arc::new(|report| eprintln!("{}", report.line)));'],
  };

  for (const language of LANGUAGES) {
    const kinds = language === 'rust' ? 'websocket,http,mqtt' : 'websocket,http,mqtt,amqp';

    for (const side of ['client', 'server', 'both']) {
      const label = `${language}-${side}`;
      const folder = folderOf(label);

      await initProject('demo', {
        folder,
        version: beadcVersion(),
        flags: {
          language: [language],
          ...(side === 'server' ? {} : { client: [kinds] }),
          ...(side === 'client' ? {} : { server: [kinds] }),
        },
      });

      const path =
        language === 'csharp' ? 'Program.cs' : `src/main.${language === 'rust' ? 'rs' : 'ts'}`;
      const main = readFileSync(join(folder, path), 'utf8')
        .split('\n')
        .map((line) => {
          return line.trimStart();
        })
        .join('\n');
      const lines = given[language]
        .map((line) => {
          return line.trimStart();
        })
        .join('\n');

      expect(main.split(lines), label).toHaveLength(2);
      expect(main, label).not.toMatch(/\.on\('(?:error|refusal)'|\.(?:Error|Refusal) \+=|on_error/);
    }
  }

  // * Rust's main imports what its options name, and nothing a report needs
  for (const [name, flags] of [
    ['rust-mqtt', { client: ['mqtt'] }],
    ['rust-websocket', { server: ['websocket'], client: ['websocket'] }],
  ] as const) {
    const folder = folderOf(name);

    await initProject('demo', {
      folder,
      version: beadcVersion(),
      flags: { language: ['rust'], ...flags },
    });

    const uses = readFileSync(join(folder, 'src', 'main.rs'), 'utf8')
      .split('\n')
      .filter((line) => {
        return line.startsWith('use bead::');
      });

    expect(uses, name).toEqual([
      name === 'rust-mqtt'
        ? 'use bead::{BrokerParticipantOptions, BrokerTransportClientConnectOptions, BrokerTransportClientOptions, ClientOptions, MqttBrokerAdapterOptions};'
        : 'use bead::{TransportServerStartOptions, WebSocketClientOptions, WebSocketTransportClientConnectOptions, WebSocketTransportServerOptions};',
    ]);
  }
});

/** The runtime main takes its line function from, a stand-in: none is installed in a test's folder. */
const writeRuntime = (folder: string): void => {
  const runtime = join(folder, 'node_modules', '@francisdesjardins', 'bead');

  mkdirSync(runtime, { recursive: true });
  writeFileSync(
    join(runtime, 'package.json'),
    `${JSON.stringify({ name: '@francisdesjardins/bead', type: 'module', exports: { './service': './service.js' } })}\n`
  );
  writeFileSync(
    join(runtime, 'service.js'),
    [
      'export const errorLineOf = (error) => { return JSON.stringify(error.message).slice(1, -1); };',
      '',
    ].join('\n')
  );
};

test('prints each report of its wiring from its start on', async () => {
  const folder = folderOf();

  await initProject('demo', {
    folder,
    version: beadcVersion(),
    flags: { language: ['typescript'], client: ['websocket'] },
  });

  // * a wiring that reports during its start, before any call, without opening a transport
  writeFileSync(
    join(folder, 'generated', 'bead_wiring.ts'),
    [
      'export const createWiring = ({ report }) => {',
      '  return {',
      '    clients: { webSocket: { demo: {} } },',
      "    start: async () => { report({ line: 'webSocket client: no route', part: 'webSocket client' }); },",
      '    [Symbol.asyncDispose]: async () => {},',
      '  };',
      '};',
      '',
    ].join('\n')
  );
  writeFileSync(join(folder, 'src', 'calls.ts'), 'export const callDemo = async () => {};\n');
  writeRuntime(folder);

  const run = spawnSync(process.execPath, [join(folder, 'src', 'main.ts')], { encoding: 'utf8' });

  expect([run.stderr, run.status]).toEqual(['webSocket client: no route\n', 0]);
});

test("stops its wiring after a start that failed, and says why before the stop's own error", async () => {
  const folder = folderOf();

  await initProject('demo', {
    folder,
    version: beadcVersion(),
    flags: { language: ['typescript'], server: ['websocket'] },
  });
  writeFileSync(
    join(folder, 'generated', 'bead_wiring.ts'),
    [
      'export const createWiring = () => {',
      '  return {',
      "    start: async () => { throw new Error('the port is taken'); },",
      "    [Symbol.asyncDispose]: async () => { process.stdout.write('stopped\\n'); throw new Error('no stop'); },",
      '  };',
      '};',
      '',
    ].join('\n')
  );
  writeRuntime(folder);

  const run = spawnSync(process.execPath, [join(folder, 'src', 'main.ts')], { encoding: 'utf8' });

  expect([run.stdout, run.stderr, run.status]).toEqual([
    'stopped\n',
    'demo: the port is taken\n',
    1,
  ]);
});

test('hears a signal until its wiring has stopped, and leaves the next to the platform', async () => {
  const folder = folderOf();

  await initProject('demo', {
    folder,
    version: beadcVersion(),
    flags: { language: ['typescript'], server: ['websocket'] },
  });
  // * a start that never comes, as one amid a name's lookup, and a stop that counts who still hears
  writeFileSync(
    join(folder, 'generated', 'bead_wiring.ts'),
    [
      'const heard = (when) => {',
      "  const counts = ['SIGINT', 'SIGTERM'].map((name) => { return process.listenerCount(name); });",
      "  process.stdout.write(`${when}: ${counts.join(' and ')}\\n`);",
      '};',
      'export const createWiring = () => {',
      '  return {',
      "    start: () => { setImmediate(() => { process.emit('SIGINT'); }); return new Promise(() => {}); },",
      "    [Symbol.asyncDispose]: async () => { heard('stopping'); },",
      '  };',
      '};',
      "process.on('exit', () => { heard('stopped'); });",
      '',
    ].join('\n')
  );
  writeRuntime(folder);

  const run = spawnSync(process.execPath, [join(folder, 'src', 'main.ts')], { encoding: 'utf8' });

  expect([run.stdout, run.stderr, run.status]).toEqual([
    'stopping: 1 and 1\nstopped: 0 and 0\n',
    '',
    0,
  ]);
});

test("tells, in BEADC-TODO.md, that a service of both sides calls its own server until its client's host and port point elsewhere", () => {
  needsProtoc();

  const sentence =
    "Its client connects to this service's own server by default, so that it runs alone. To call\nanother service, point `BEAD_WEB_SOCKET_HOST` and `BEAD_WEB_SOCKET_PORT` at it.";

  for (const language of LANGUAGES) {
    const both = folderOf(`own-server-${language}`);

    expect(beadc(['init', 'demo', '--language', language, ...BOTH], both).status, language).toBe(0);
    expect(filesOf(both).get('BEADC-TODO.md'), language).toContain(sentence);
  }

  // * a side alone calls no server of its own, and a broker's client calls by name, not by port
  for (const [shape, args] of [
    ['server', ['--server', 'websocket']],
    ['client', ['--client', 'websocket']],
    ['broker', ['--server', 'mqtt', '--client', 'mqtt']],
  ] as const) {
    const folder = folderOf(`own-server-${shape}`);

    expect(beadc(['init', 'demo', '--language', 'typescript', ...args], folder).status, shape).toBe(
      0
    );
    expect(filesOf(folder).get('BEADC-TODO.md'), shape).not.toContain('own server by default');
  }
});

test("writes each resolver failing until it is written, but its own contract's Echo", () => {
  needsProtoc();

  for (const language of LANGUAGES) {
    const own = folderOf(`own-${language}`);

    expect(
      beadc(['init', 'demo', '--language', language, ...BOTH, '--layout', 'procedure'], own).status,
      language
    ).toBe(0);

    const files = filesOf(own);
    const echo = [...files].find(([path]) => {
      return /(?:^|\/)echo\.(?:ts|cs|rs)$/iu.test(path);
    });

    // * init's own contract answers its request's text
    expect(echo?.[1], language).toMatch(
      /response(?:\.Answer|\.answer)?\(request\.(?:payload|Payload)\)/u
    );
    expect(echo?.[1], language).not.toContain('TODO: answer echo');

    // * its calls send Echo the text bead, which its answer shows crossed both ways
    const calls = [...files].find(([path]) => {
      return /(?:^|\/)calls\.(?:ts|rs)$|^Calls\.cs$/u.test(path);
    });

    expect(calls?.[1], language).toMatch(
      /\.echo\('bead'\)|\.Echo\("bead"\)|String::from\("bead"\)/u
    );

    const hello = helloService(`hello-${language}`);

    expect(
      beadc(['init', 'hello', '--language', language, ...BOTH, '--contract', 'contract'], hello)
        .status,
      language
    ).toBe(0);

    const text = [...filesOf(hello)]
      .filter(([path]) => {
        return (
          !path.startsWith('generated/') &&
          !path.startsWith('src/generated/') &&
          !path.startsWith('contract/')
        );
      })
      .map(([, each]) => {
        return each;
      })
      .join('\n');
    const failing = {
      typescript: "throw new Error('TODO: answer sayHello');",
      csharp: 'throw new NotImplementedException("TODO: answer sayHello");',
      rust: 'Err(ResolverError::other("TODO: answer sayHello"))',
    }[language];

    expect(text, language).toContain(failing);
    expect(text, language).toContain(failing.replace('sayHello', 'countDown'));
    expect(text, language).toContain(failing.replace('sayHello', 'askName'));
    expect(text, language).toContain(
      {
        typescript: 'by hello.notify.countDown',
        csharp: 'by @hello.Notify.CountDown',
        rust: 'by hello.notify().count_down',
      }[language]
    );
    expect(text, language).toContain(
      {
        typescript: 'by hello.to(connectionHandle).notify.countDown',
        csharp: 'by @hello.To(connectionHandle).Notify.CountDown',
        rust: 'by hello.to(&connection_handle).notify().count_down',
      }[language]
    );
    expect(text, language).not.toContain('todo!(');
  }
});

test('writes each hook refusing until it is written', () => {
  needsProtoc();

  for (const language of LANGUAGES) {
    const hello = helloService(`hello-${language}`);

    expect(
      beadc(
        [
          'init',
          'hello',
          '--language',
          language,
          '--server',
          'websocket',
          '--contract',
          'contract',
        ],
        hello
      ).status,
      language
    ).toBe(0);

    const text = [...filesOf(hello).values()].join('\n');

    expect(text, language).toContain(
      'TODO: write the hook greeted: it refuses every call until it is written'
    );
    expect(text, language).toMatch(/the hook greeted is not written yet/u);
    expect(text, language).toMatch(/return false;|\|_request\| false/u);
  }
});

test('restores the Bead release packages from a local address and reuses the files in locked mode', async () => {
  const sdks = spawnSync('dotnet', ['--list-sdks'], { encoding: 'utf8', timeout: 30_000 });
  test.skip(
    sdks.status !== 0 || !/^(?:1[0-9]|[2-9][0-9])\./mu.test(sdks.stdout),
    'requires a .NET SDK for net10.0'
  );
  test.setTimeout(180_000);

  const folder = folderOf();
  const version = beadcVersion();
  await initProject('demo', {
    folder,
    version,
    flags: { language: ['csharp'], server: ['websocket,http,mqtt,amqp'], gateway: true },
  });

  const packages = [
    'Core',
    'Transport.WebSockets',
    'Transport.Http',
    'Transport.Mqtt',
    'Transport.Amqp',
    'Transcoding',
    'Transcoding.Http',
    'Protobuf',
  ].map((name) => {
    return `FrancisDesjardins.Bead.${name}`;
  });
  const assets = folderOf('release-assets');
  const otherFeed = folderOf('other-feed');
  const { googleProtobuf } = protocPin();
  const fixtures = [...packages, 'Google.Protobuf'].map((id) => {
    const fixture = folderOf(`fixtures/${id}`);
    const library = join(fixture, 'lib', 'net10.0');
    const bead = id !== 'Google.Protobuf';
    const release = bead ? version : googleProtobuf;
    const archive = join(bead ? assets : otherFeed, `${id}.${release}.nupkg`);
    mkdirSync(library, { recursive: true });
    writeFileSync(join(library, '_._'), '');
    const dependencies =
      id === 'FrancisDesjardins.Bead.Protobuf'
        ? `<dependencies><dependency id="Google.Protobuf" version="${googleProtobuf}" /></dependencies>`
        : '';
    writeFileSync(
      join(fixture, `${id}.nuspec`),
      `<package><metadata><id>${id}</id><version>${release}</version><authors>Test</authors><description>Restore fixture</description>${dependencies}</metadata></package>`
    );
    return `<Fixture Include="${fixture}"><Archive>${archive}</Archive></Fixture>`;
  });

  const archiveProject = folderOf('fixtures');
  writeFileSync(
    join(archiveProject, 'fixtures.proj'),
    `<Project><ItemGroup>${fixtures.join('')}</ItemGroup><Target Name="Pack"><ZipDirectory SourceDirectory="%(Fixture.Identity)" DestinationFile="%(Fixture.Archive)" /></Target></Project>`
  );
  const env = {
    ...process.env,
    DOTNET_CLI_TELEMETRY_OPTOUT: '1',
    DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE: 'true',
    MSBUILDDISABLENODEREUSE: '1',
    NO_PROXY: '127.0.0.1',
    no_proxy: '127.0.0.1',
  };
  const dotnet = (args: string[]): Promise<void> => {
    return new Promise((resolve, reject) => {
      const run = execFile(
        'dotnet',
        args,
        { cwd: folder, env, timeout: 45_000 },
        (error, stdout) => {
          if (error !== null) {
            reject(new Error(`${error.message}\n${stdout}`, { cause: error }));
            return;
          }

          // ! on Linux, dotnet stopped at its time limit exits with 0, its work not done
          if (run.killed) {
            reject(new Error(`dotnet ${args.join(' ')} ran out of time\n${stdout}`));
            return;
          }

          resolve();
        }
      );
    });
  };
  await dotnet(['msbuild', join(archiveProject, 'fixtures.proj'), '-t:Pack']);

  const requests: string[] = [];
  const expected = packages.map((id) => {
    return `/v${version}/${id}.${version}.nupkg`;
  });
  const server = createServer((request, response) => {
    const path = request.url ?? '';
    requests.push(path);
    if (!expected.includes(path)) {
      response.writeHead(404).end();
      return;
    }
    const file = path.slice(path.lastIndexOf('/') + 1);
    response.end(readFileSync(join(assets, file)));
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');

  try {
    const bound = server.address();
    if (bound === null || typeof bound === 'string') {
      throw new Error('The release server has no loopback port.');
    }

    const project = join(folder, 'Demo.csproj');
    const config = join(folder, 'nuget.config');
    const generated = readFileSync(project, 'utf8');
    expect(generated).toContain(BEAD_RELEASES);
    writeFileSync(
      project,
      generated
        .replace(BEAD_RELEASES, `http://127.0.0.1:${bound.port}`)
        .replace(
          `Include="FrancisDesjardins.Bead.Core" Version="${version}"`,
          `Include="FrancisDesjardins.Bead.Core" Version="[${version}]"`
        )
    );
    writeFileSync(
      config,
      readFileSync(config, 'utf8').replace('https://api.nuget.org/v3/index.json', '../other-feed')
    );

    expect(existsSync(join(folder, 'bead-release'))).toBe(false);
    const restore = [
      'restore',
      project,
      '--configfile',
      config,
      '--no-http-cache',
      '-p:NuGetAudit=false',
    ];
    await dotnet([...restore, '--packages', join(folder, 'cold-cache')]);
    expect(requests.toSorted()).toEqual(expected.toSorted());

    const lock = JSON.parse(readFileSync(join(folder, 'packages.lock.json'), 'utf8')) as {
      readonly dependencies: Record<
        string,
        Record<
          string,
          { readonly contentHash: string; readonly type: string; readonly resolved: string }
        >
      >;
    };
    const dependencies = lock.dependencies['net10.0'];
    for (const id of packages) {
      const file = `${id}.${version}.nupkg`;
      const published = readFileSync(join(assets, file));
      expect(readFileSync(join(folder, 'bead-release', file))).toEqual(published);
      expect(dependencies?.[id]?.contentHash).toBe(
        createHash('sha512').update(published).digest('base64')
      );
    }

    expect(dependencies?.['Google.Protobuf']).toMatchObject({
      type: 'Transitive',
      resolved: googleProtobuf,
    });

    requests.length = 0;
    await dotnet([...restore, '--locked-mode', '--packages', join(folder, 'locked-cache')]);
    expect(requests).toEqual([]);
  } finally {
    await once(server.close(), 'close');
  }
});

test("writes no toolchain pin and each dependency at its side's floor, those a first message needs among them", () => {
  const version = beadcVersion();
  const typescript = folderOf('typescript');
  const csharp = folderOf('csharp');
  const rust = folderOf('rust');

  for (const [language, folder] of [
    ['typescript', typescript],
    ['csharp', csharp],
    ['rust', rust],
  ] as const) {
    expect(beadc(['init', 'demo', '--language', language, ...BOTH], folder).status).toBe(0);

    for (const pin of ['global.json', 'rust-toolchain.toml', '.nvmrc', '.node-version']) {
      expect(existsSync(join(folder, pin)), `${language} ${pin}`).toBe(false);
    }
  }

  const manifest = JSON.parse(readFileSync(join(typescript, 'package.json'), 'utf8')) as {
    readonly scripts: Readonly<Record<string, string>>;
    readonly dependencies: Readonly<Record<string, string>>;
    readonly devDependencies: Readonly<Record<string, string>>;
    readonly engines: Readonly<Record<string, string>>;
  };

  expect(manifest.scripts).toEqual({
    start: 'node --env-file-if-exists=.env src/main.ts',
    check: 'tsc --noEmit',
  });
  expect(manifest.dependencies).toEqual({
    '@bufbuild/protobuf': TYPESCRIPT_VERSIONS.protobuf,
    '@francisdesjardins/bead': `https://github.com/francisdesjardins/bead/releases/download/v${version}/francisdesjardins-bead-${version}.tgz`,
    ws: TYPESCRIPT_VERSIONS.ws,
  });
  expect(manifest.devDependencies).toEqual({
    '@types/node': TYPESCRIPT_VERSIONS.nodeTypes,
    '@types/ws': TYPESCRIPT_VERSIONS.wsTypes,
    typescript: TYPESCRIPT_VERSIONS.typescript,
  });
  expect(manifest.engines).toEqual({ node: TYPESCRIPT_VERSIONS.node });

  const project = readFileSync(join(csharp, 'Demo.csproj'), 'utf8');

  expect(project).toContain(`<TargetFramework>${CSHARP_VERSIONS.framework}</TargetFramework>`);
  expect(project).toContain('<TreatWarningsAsErrors>true</TreatWarningsAsErrors>');
  expect(project).toContain(
    `<PackageReference Include="FrancisDesjardins.Bead.Transport.WebSockets" Version="${version}" />`
  );
  expect(project).toContain(
    `<PackageReference Include="FrancisDesjardins.Bead.Protobuf" Version="${version}" />`
  );
  expect(project).not.toContain('<PackageReference Include="Google.Protobuf"');
  expect(project).toContain('<RestorePackagesWithLockFile>true</RestorePackagesWithLockFile>');
  expect(project).toContain('BeforeTargets="Restore;CollectPackageReferences"');
  expect(project).toContain(
    'SourceUrl="https://github.com/francisdesjardins/bead/releases/download/v%(BeadRelease.Release)/%(BeadRelease.Identity).%(BeadRelease.Release).nupkg"'
  );

  // ! the packages asked at one release, whose address the target can write: the last has no version, as
  // under central package management
  const [, asked = ''] = /IsMatch\('[^']+', '([^']+)'\)/u.exec(project) ?? [];
  const references = [
    '0.18.1',
    '[0.18.1]',
    '0.18.1-rc.1',
    '0.*',
    '[0.18.1,1.0.0)',
    '[0.18.1',
    '0.18.1]',
    '',
  ].map((each) => {
    return `FrancisDesjardins.Bead.Core ${each}`;
  });

  expect(
    [...references, 'Google.Protobuf 3.36.2'].map((each) => {
      return new RegExp(asked, 'u').test(each);
    })
  ).toEqual([true, true, true, false, false, false, false, false, false]);

  expect(readFileSync(join(csharp, 'nuget.config'), 'utf8')).toContain(
    '<package pattern="FrancisDesjardins.Bead.*" />'
  );

  const cargo = readFileSync(join(rust, 'Cargo.toml'), 'utf8');

  expect(cargo).toContain(`edition = "${RUST_VERSIONS.edition}"`);
  expect(cargo).toContain(`rust-version = "${RUST_VERSIONS.rustVersion}"`);
  expect(cargo).toContain(`tag = "v${version}", features = ["websocket"] }`);
  expect(cargo).toContain(
    `tokio = { version = "${RUST_VERSIONS.tokio}", features = ["macros", "rt-multi-thread", "signal"] }`
  );
  expect(cargo).toContain(
    `bead-protobuf = { package = "francisdesjardins-bead-protobuf", git = "https://github.com/francisdesjardins/bead", tag = "v${version}" }`
  );

  for (const crate of ['buffa', 'buffa-descriptor', 'buffa-types']) {
    expect(cargo).toContain(`\n${crate} = { version = "${RUST_VERSIONS.buffa}"`);
  }
  expect(cargo).not.toContain('[lints]');
});

// ── The contract ──────────────────────────────────────────────────────────────

test('builds TypeScript services whose names are keywords or wiring locals in each layout', async () => {
  test.setTimeout(120_000);

  for (const layout of ['file', 'procedure']) {
    for (const name of [
      'class',
      'client',
      'options',
      'async',
      'default',
      'server',
      'transports',
      'memory',
      'gateway',
      'dependencies',
      'resolver',
    ]) {
      const folder = folderOf(`${layout}-${name}`);

      await initProject(name, {
        folder,
        version: beadcVersion(),
        flags: {
          language: ['typescript'],
          server: ['websocket'],
          client: ['websocket'],
          gateway: true,
          layout,
        },
      });

      const checked = typeCheck(folder);

      expect(checked.stdout, `${layout}: ${name}`).toBe('');
      expect(checked.status, `${layout}: ${name}`).toBe(0);
    }
  }
});

test('builds a TypeScript procedure layout with a reserved procedure name', async () => {
  const folder = folderOf();

  await initProject('keyword', { folder, version: beadcVersion(), flags: {} });

  const proto = join(folder, 'proto', 'keyword', 'v1', 'keyword.proto');

  writeFileSync(proto, readFileSync(proto, 'utf8').replace('rpc Echo', 'rpc Delete'));
  await initProject('keyword', {
    folder,
    version: beadcVersion(),
    flags: {
      language: ['typescript'],
      server: ['websocket'],
      client: ['websocket'],
      layout: 'procedure',
    },
  });

  const checked = typeCheck(folder);

  expect(checked.stdout).toBe('');
  expect(checked.status).toBe(0);
});

test('refuses to add a choice to a folder that holds several wirings, and writes nothing', async () => {
  const folder = folderOf('several');

  await initProject('hello', {
    folder,
    version: beadcVersion(),
    flags: { language: ['typescript'], server: ['websocket'] },
  });

  const config = join(folder, 'beadc.yaml');
  const held = readFileSync(config, 'utf8');
  const [output = ''] = / {2}- language: typescript\n(?: {4}.*\n)+/u.exec(held) ?? [];

  expect(output).toContain('wiring: {}');
  writeFileSync(
    config,
    held.replace(output, `${output}${output.replace(/out: .*/u, 'out: other')}`)
  );

  const before = filesOf(folder);

  await expect(
    initProject('hello', {
      folder,
      version: beadcVersion(),
      flags: { language: ['typescript'], client: ['websocket'] },
    })
  ).rejects.toThrow('this folder holds several wirings');
  expect(filesOf(folder)).toEqual(before);
});

// the names init's own files take in a language, each an rpc of a service `Hello`
const TAKEN = [
  'Index',
  'Resolver',
  'Dependencies',
  'Hello',
  'HelloDefiners',
  'HelloResolversOf',
  'HelloCommandsOf',
  'Of',
];

// a service `Hello` whose procedures are named by TAKEN beside Echo, each of them a command or none
const takenService = async (
  name: string,
  shape: { readonly language: string; readonly layout: string; readonly commands: boolean }
): Promise<string> => {
  const folder = folderOf(name);

  await initProject('hello', { folder, version: beadcVersion(), flags: {} });

  const proto = join(folder, 'proto', 'hello', 'v1', 'hello.proto');
  const rpcs = TAKEN.map((rpc, at) => {
    const command = shape.commands ? ', command: {}' : '';

    return `  rpc ${rpc}(bead.Text) returns (bead.Text) {\n    option (bead.procedure) = {id: ${String(at + 2)}${command}};\n  }\n`;
  });
  const text = readFileSync(proto, 'utf8');

  // ! the service is the file's last block: its closing brace is the last line
  writeFileSync(proto, `${text.trimEnd().slice(0, -1)}${rpcs.join('')}}\n`);
  await initProject('hello', {
    folder,
    version: beadcVersion(),
    flags: {
      language: [shape.language],
      server: ['websocket'],
      client: ['websocket'],
      layout: shape.layout,
    },
  });

  return folder;
};

test("builds a TypeScript service whose procedures take the names of init's own files", async () => {
  test.setTimeout(120_000);

  for (const layout of ['file', 'procedure']) {
    for (const commands of [false, true]) {
      const shape = `${layout}-${commands ? 'commands' : 'resolvers'}`;
      const folder = await takenService(shape, { language: 'typescript', layout, commands });
      const checked = typeCheck(folder);

      expect(checked.stdout, shape).toBe('');
      expect(checked.status, shape).toBe(0);
    }
  }

  // * an index beside its folder, so an rpc's file is never its index
  const files = filesOf(test.info().outputPath('procedure-resolvers'));

  expect(files.get('src/resolvers/hello.ts')).toContain('helloResolversOf = (');
  expect(files.get('src/resolvers/hello/index.ts')).toContain('export const index = ');
  expect(files.get('src/resolvers/hello/resolver.ts')).toContain(
    'export const resolver = helloDefiners<IDependencies>().resolver('
  );
  expect(files.get('src/resolvers/hello/hello-definers.ts')).toContain('const helloDefiners_ = ');
  expect(files.get('src/resolvers/hello.resolver.ts')).toBeUndefined();
  expect(files.get('src/resolvers/hello/dependencies.ts')).toContain('const dependencies_ = ');
  expect(files.get('src/resolvers/hello/hello.ts')).toContain('export const hello_ = ');
});

test('keeps a C# index out of the namespace its procedures are written in', async () => {
  const resolvers = filesOf(
    await takenService('resolvers', { language: 'csharp', layout: 'procedure', commands: false })
  );
  const commands = filesOf(
    await takenService('commands', { language: 'csharp', layout: 'procedure', commands: true })
  );

  // * an rpc of the index's own name is a class of one more namespace, in one more folder
  for (const [files, index, procedure, namespace] of [
    [
      resolvers,
      'Resolvers/HelloResolversOf.cs',
      'Resolvers/Hello/HelloResolversOf.cs',
      'Hello.Resolvers',
    ],
    [
      commands,
      'Commands/HelloCommandsOf.cs',
      'Commands/Hello/HelloCommandsOf.cs',
      'Hello.Commands',
    ],
  ] as const) {
    expect(files.get(index)).toContain(`\nnamespace ${namespace};\n`);
    expect(files.get(procedure)).toContain(`\nnamespace ${namespace}.Hello;\n`);
    expect(files.get(`${procedure.slice(0, procedure.lastIndexOf('/'))}/Of.cs`)).toContain(
      '> Of_('
    );
    expect(files.get(index)).toContain('Of = Hello.Of.Of_(dependencies, @hello),');
  }
});

test("writes the application's dependencies once, which main makes and every resolver is given", async () => {
  const PATHS = {
    typescript: ['src/dependencies.ts', 'src/main.ts'],
    csharp: ['Dependencies.cs', 'Program.cs'],
    rust: ['src/dependencies.rs', 'src/main.rs'],
  } as const;
  const DECLARED = {
    typescript: 'export interface IDependencies {}',
    csharp: 'internal sealed class Dependencies',
    rust: 'pub struct Dependencies {}',
  } as const;
  // a service's are made inside its function of the server, the commands' once, before the wiring
  const MADE = {
    typescript: [
      /const commandDependencies: IDependencies = \{\};/u,
      /server: \(_server\) => \{\s+const dependencies: IDependencies = \{\};\s+return \{\s+options: helloServerOptionsOf\(dependencies\),/u,
      /return helloResolversOf\(dependencies, hello\);/u,
      /return helloCommandsOf\(commandDependencies, hello\);/u,
    ],
    csharp: [
      /var commandDependencies = new global::Hello\.Dependencies\(\);/u,
      /Server = \(server\) =>\s+\{\s+var dependencies = new global::Hello\.Dependencies\(\);/u,
      /HelloResolversOf\.Of\(dependencies, @hello\);/u,
      /HelloCommandsOf\.Of\(commandDependencies, @hello\);/u,
    ],
    rust: [
      /let command_dependencies = Arc::new\(Dependencies \{\}\);/u,
      /server: Arc::new\(\|_server\| \{\s+let dependencies = Arc::new\(Dependencies \{\}\);/u,
      /resolvers: Box::new\(move \|hello\| resolvers::hello(?:::resolvers)?\(&dependencies, hello\)\)/u,
      /Arc::new\(move \|hello\| commands::hello(?:::commands)?\(&dependencies, hello\)\)/u,
    ],
  } as const;

  for (const language of LANGUAGES) {
    for (const layout of ['file', 'procedure']) {
      const shape = `${language}-${layout}`;
      const files = filesOf(await takenService(shape, { language, layout, commands: true }));
      const [dependencies, main] = PATHS[language];

      expect(files.get(dependencies), shape).toContain(DECLARED[language]);

      for (const made of MADE[language]) {
        expect(files.get(main), shape).toMatch(made);
      }
    }
  }

  // * none where no resolver is written: a client whose services hold no command it answers
  for (const language of LANGUAGES) {
    const folder = folderOf(`client-${language}`);

    await initProject('demo', {
      folder,
      version: beadcVersion(),
      flags: { language: [language], client: ['websocket'] },
    });

    const files = filesOf(folder);
    const [dependencies, main] = PATHS[language];

    expect(files.has(dependencies), language).toBe(false);
    expect(files.get(main), language).not.toMatch(/dependencies/iu);
  }
});

test('writes what C# calls print of an answer in a file of its own, once the project makes calls', async () => {
  const folder = folderOf();
  const init = async (flags: Readonly<Record<string, readonly string[]>>): Promise<void> => {
    await initProject('demo', {
      folder,
      version: beadcVersion(),
      flags: { language: ['csharp'], ...flags },
    });
  };

  await init({ server: ['websocket'] });

  const served = filesOf(folder);

  expect([served.has('Lines.cs'), served.has('Calls.cs')]).toEqual([false, false]);
  expect(served.get('Program.cs')).not.toContain('Lines');

  // * a second init adds it with the calls, beside a Program.cs it leaves as it is
  await init({ client: ['websocket'] });

  const both = filesOf(folder);

  expect(both.get('Lines.cs')).toContain('namespace Demo;\n');
  expect(both.get('Calls.cs')).toContain('{Lines.Shown(answer)}');
  expect(both.get('Program.cs')).toBe(served.get('Program.cs'));
});

test('writes what reads a port only where the project has one', async () => {
  for (const [language, main, reader] of [
    ['typescript', 'src/main.ts', 'portOf'],
    ['csharp', 'Program.cs', 'PortOf'],
    ['rust', 'src/main.rs', 'port_of'],
  ] as const) {
    for (const [flags, reads] of [
      [{ server: ['mqtt'], client: ['mqtt'] }, false],
      [{ server: ['mqtt'], client: ['websocket'] }, true],
      [{ server: ['mqtt'], gateway: true }, true],
    ] as const) {
      const folder = folderOf(`${language}-${Object.values(flags).join('-')}`);

      await initProject('demo', {
        folder,
        version: beadcVersion(),
        flags: { language: [language], ...flags },
      });
      expect(
        filesOf(folder).get(main)?.includes(reader),
        `${language} ${JSON.stringify(flags)}`
      ).toBe(reads);
    }
  }
});

test('gives a TypeScript server transport nothing to build a server with', async () => {
  const folder = folderOf();

  await initProject('demo', {
    folder,
    version: beadcVersion(),
    flags: { language: ['typescript'], server: ['websocket', 'http'] },
  });

  const main = filesOf(folder).get('src/main.ts');

  // * each of them makes its own: see the wiring's optional `transport`
  expect(main).toContain('webSocket: {');
  expect(main).toContain('http: {');
  expect(main).not.toMatch(/createServer|WebSocketServer|transport: \{/u);
});

test('writes each Rust procedure as one function of what it is given and its call', async () => {
  const folder = await takenService('rust', {
    language: 'rust',
    layout: 'procedure',
    commands: false,
  });
  const files = filesOf(folder);
  const index = files.get('src/resolvers/hello.rs');

  expect(index).toContain('pub struct Given {');
  expect(index).toMatch(/: resolver_of\(&given, resolver::answer\),/u);
  // * a procedure of the service's own name is a module Clippy reports, so it is expected there
  expect(index).toMatch(/#\[expect\(clippy::module_inception, reason = "[^"]+"\)\]\nmod hello;/u);
  expect(files.get('src/resolvers/hello/echo.rs')).toMatch(
    /pub async fn answer\([\s\S]+let ResolverCall \{ request, response, \.\. \} = call;/u
  );
  expect(files.get('src/resolvers/hello/index.rs')).toMatch(
    /#\[expect\(unused_variables, reason = "TODO: answer index"\)\]\npub async fn answer\(/u
  );
});

test('writes Rust procedure modules at the paths their identifiers name', async () => {
  for (const name of ['self', 'crate', 'type', 'async']) {
    const folder = folderOf(name);

    await initProject(name, { folder, version: beadcVersion(), flags: {} });

    const proto = join(folder, 'proto', name, 'v1', `${name}.proto`);

    writeFileSync(proto, readFileSync(proto, 'utf8').replace('rpc Echo', 'rpc Self'));
    await initProject(name, {
      folder,
      version: beadcVersion(),
      flags: { language: ['rust'], server: ['websocket'], layout: 'procedure' },
    });

    for (const [path, text] of filesOf(folder)) {
      if (!path.startsWith('src/resolvers') || !path.endsWith('.rs')) {
        continue;
      }

      for (const match of text.matchAll(/^(?:pub )?mod (?:r#)?(\w+);$/gmu)) {
        expect(existsSync(join(folder, path.slice(0, -3), `${String(match[1])}.rs`)), path).toBe(
          true
        );
      }
    }
  }
});

test('normalizes a contract path before writing it and comparing a second init', async () => {
  const folder = helloService('normalized');
  const flags = {
    language: ['typescript'],
    server: ['websocket'],
    contract: 'contract/',
  };

  await initProject('hello', { folder, version: beadcVersion(), flags });
  expect(readFileSync(join(folder, 'beadc.yaml'), 'utf8')).toContain(
    'contract: { path: contract, version: 1.0.0 }'
  );

  const before = filesOf(folder);

  for (const contract of [
    'contract/',
    './contract',
    join(folder, 'contract'),
    ...(WINDOWS ? ['contract\\'] : []),
  ]) {
    expect(
      (
        await initProject('hello', {
          folder,
          version: beadcVersion(),
          flags: { ...flags, contract },
        })
      ).nothing
    ).toBe(true);
    expect(filesOf(folder)).toEqual(before);
  }
});

test('refuses a contract whose version differs from the one beadc.yaml names', () => {
  const folder = helloService('service');

  expect(
    beadc(
      [
        'init',
        'hello',
        '--language',
        'typescript',
        '--server',
        'websocket',
        '--contract',
        'contract',
      ],
      folder
    ).status
  ).toBe(0);
  expect(readFileSync(join(folder, 'beadc.yaml'), 'utf8')).toContain(
    '  contract: { path: contract, version: 1.0.0 }'
  );
  expect(beadc(['generate', '--check'], folder).status).toBe(0);

  // * the contract's owner moves its release: every command refuses the service until it names it
  writeFileSync(
    join(folder, 'contract', 'beadc.yaml'),
    readFileSync(join(folder, 'contract', 'beadc.yaml'), 'utf8').replace(
      'version: 1.0.0',
      'version: 1.1.0'
    )
  );

  for (const command of [['check'], ['blueprint', '--check'], ['generate', '--check']]) {
    const run = beadc(command, folder);

    expect(run.status, command.join(' ')).toBe(2);
    expect(run.stderr, command.join(' ')).toContain('(CONTRACT_VERSION_DIFFERS)');
  }
});

// ── A second init ─────────────────────────────────────────────────────────────

test('writes nothing and says nothing to add on the same choices', () => {
  const folder = folderOf();

  expect(beadc(['init', 'demo', '--language', 'typescript', ...BOTH], folder).status).toBe(0);

  const before = filesOf(folder);

  for (const args of [
    ['init', 'demo', '--language', 'typescript', ...BOTH],
    ['init', 'demo', '--language', 'typescript', '--server', 'websocket'],
    ['init', 'demo'],
  ]) {
    expect(beadc(args, folder), args.join(' ')).toEqual({
      status: 0,
      stdout: 'nothing to add\n',
      stderr: '',
    });
  }

  expect(filesOf(folder)).toEqual(before);
});

test('refuses a contrary name, language, layout or contract, naming each difference', () => {
  const folder = folderOf();

  expect(beadc(['init', 'demo', '--language', 'typescript', ...BOTH], folder).status).toBe(0);

  const before = filesOf(folder);

  for (const [args, difference] of [
    [['init', 'other', '--language', 'typescript', ...BOTH], 'init.name is demo; other differs'],
    [
      ['init', 'demo', '--language', 'csharp', ...BOTH],
      "outputs' language is typescript; --language csharp differs",
    ],
    [
      ['init', 'demo', '--language', 'typescript', ...BOTH, '--layout', 'procedure'],
      'init.layout is file; --layout procedure differs',
    ],
    [
      ['init', 'demo', '--language', 'typescript', ...BOTH, '--contract', 'proto'],
      "this folder's contract is its own; --contract proto differs",
    ],
  ] as const) {
    const run = beadc(args, folder);

    expect(run.status, args.join(' ')).toBe(2);
    expect(run.stderr, args.join(' ')).toContain(difference);
  }

  // * two at once, each named
  const both = beadc(['init', 'other', '--language', 'rust', ...BOTH], folder);

  expect(both.stderr).toContain('init.name is demo; other differs');
  expect(both.stderr).toContain("outputs' language is typescript; --language rust differs");
  expect(filesOf(folder)).toEqual(before);
});

test("refuses before any write when a planned file is there and is not beadc's own", () => {
  const folder = folderOf();

  mkdirSync(join(folder, 'src'), { recursive: true });
  writeFileSync(join(folder, 'src', 'main.ts'), '// mine\n');

  const run = beadc(['init', 'demo', '--language', 'typescript', ...BOTH], folder);

  expect(run.status).toBe(2);
  expect(run.stderr).toBe(
    "beadc: init writes src/main.ts, which is there and is not beadc's own: init writes over no file\n"
  );
  expect(readFileSync(join(folder, 'src', 'main.ts'), 'utf8')).toBe('// mine\n');
  expect([...filesOf(folder).keys()]).toEqual(['src/main.ts']);
  expect(existsSync(join(folder, '.beadc'))).toBe(false);

  // * a contract's .proto alike
  const other = folderOf('other');

  mkdirSync(join(other, 'proto', 'hello', 'v1'), { recursive: true });
  writeFileSync(join(other, 'proto', 'hello', 'v1', 'hello.proto'), '// mine\n');
  expect(beadc(['init', 'hello'], other).stderr).toBe(
    "beadc: init writes proto/hello/v1/hello.proto, which is there and is not beadc's own: init writes over no file\n"
  );

  for (const path of ['beadc.yaml', 'buf.yaml', 'beadc.sh', 'beadc.ps1', '.beadc', '.gitignore']) {
    expect(existsSync(join(other, path)), path).toBe(false);
  }
});

test("replaces beadc's own files and puts every one back when a move fails", async () => {
  const version = beadcVersion();
  const donor = folderOf('donor');

  // * a contract's folder holding an output's file under beadc's header, an earlier run's
  await initProject('demo', {
    folder: donor,
    version,
    flags: { language: ['typescript'], server: ['websocket'] },
  });

  const earlier = `${readFileSync(join(donor, 'generated', 'demo', 'v1', 'demo_bead.ts'), 'utf8')}// an earlier run's\n`;
  const folder = folderOf();

  await initProject('demo', { folder, version });
  mkdirSync(join(folder, 'generated', 'demo', 'v1'), { recursive: true });
  writeFileSync(join(folder, 'generated', 'demo', 'v1', 'demo_bead.ts'), earlier);

  const before = filesOf(folder);
  const flags = { language: ['typescript'], server: ['websocket'] };

  // * beadc.yaml moves last: failing it puts back every file moved before
  await expect(
    initProject('demo', {
      folder,
      version,
      flags,
      rename: (from, to) => {
        if (to.endsWith('beadc.yaml')) {
          throw Object.assign(new Error('EACCES: no right'), { code: 'EACCES' });
        }

        renameSync(from, to);
      },
    })
  ).rejects.toThrow('EACCES');
  expect(filesOf(folder)).toEqual(before);

  // * without a failure, beadc's own file is replaced
  await initProject('demo', { folder, version, flags });
  expect(readFileSync(join(folder, 'generated', 'demo', 'v1', 'demo_bead.ts'), 'utf8')).toBe(
    readFileSync(join(donor, 'generated', 'demo', 'v1', 'demo_bead.ts'), 'utf8')
  );
  expect(existsSync(join(folder, 'src', 'main.ts'))).toBe(true);
  expect(readdirSync(join(folder, '.beadc'))).toEqual(['include']);
});

test("refuses Rust with AMQP, naming WIRING_UNGENERATED and the support matrix's row, a gateway with no server and a name past 57 characters", () => {
  const folder = folderOf();

  for (const flags of [
    ['--server', 'websocket,amqp'],
    ['--client', 'amqp'],
  ]) {
    const run = beadc(['init', 'demo', '--language', 'rust', ...flags], folder);

    expect(run.status, flags.join(' ')).toBe(2);
    expect(run.stderr, flags.join(' ')).toContain(
      "--language rust takes no amqp: the rust target wires no amqp (WIRING_UNGENERATED; docs/support.md, Rust's AMQP 1.0 binding)"
    );
  }

  expect(readdirSync(folder)).toEqual([]);

  // * its bound: 57 characters, so `<name>-server` and `<name>-client` fit spec 15.16's 64
  const long = beadc(
    ['init', 'a'.repeat(58), '--language', 'typescript', '--server', 'websocket'],
    folder
  );

  expect(long.status).toBe(2);
  expect(long.stderr).toContain('at most 57 characters');

  for (const [args, refusal] of [
    [['--language', 'typescript'], 'a service has a --server, a --client or both'],
    [
      ['--language', 'typescript', '--client', 'websocket', '--gateway'],
      '--gateway serves a server',
    ],
    [
      ['--language', 'typescript', '--language', 'rust', '--server', 'websocket'],
      'a service has one language; init the other in a folder of its own',
    ],
    [['--server', 'websocket'], "--server is a service's"],
    [
      ['--language', 'typescript', '--server', 'smoke'],
      '--server smoke: websocket, http, mqtt or amqp',
    ],
    [
      ['--language', 'typescript', '--server', 'websocket', '--contract', '../elsewhere'],
      'outside the folder init runs in',
    ],
  ] as const) {
    const run = beadc(['init', 'demo', ...args], folder);

    expect(run.status, args.join(' ')).toBe(2);
    expect(run.stderr, args.join(' ')).toContain(refusal);
  }

  expect(readdirSync(folder)).toEqual([]);
});

test('refuses a folder whose beadc.yaml holds no init choices', () => {
  const folder = folderOf();

  writeFileSync(join(folder, 'beadc.yaml'), 'version: 1\nsource:\n  proto: [proto]\n');

  const run = beadc(['init', 'demo', '--language', 'typescript', '--server', 'websocket'], folder);

  expect(run.status).toBe(2);
  expect(run.stderr).toBe(
    'beadc: beadc.yaml holds no init choices: init writes into a folder it made\n'
  );
  expect(readdirSync(folder)).toEqual(['beadc.yaml']);
});

test("keeps beadc.yaml's comments and order as it adds a choice", () => {
  const folder = folderOf();

  expect(beadc(['init', 'demo'], folder).status).toBe(0);
  writeFileSync(
    join(folder, 'beadc.yaml'),
    readFileSync(join(folder, 'beadc.yaml'), 'utf8').replace('source:', '# our own words\nsource:')
  );
  expect(
    beadc(['init', 'demo', '--language', 'rust', '--server', 'websocket'], folder).status
  ).toBe(0);

  const config = readFileSync(join(folder, 'beadc.yaml'), 'utf8');
  const keys = config
    .split('\n')
    .filter((line) => {
      return /^[a-z]+:/u.test(line);
    })
    .map((line) => {
      return line.slice(0, line.indexOf(':'));
    });

  expect(config).toContain('# our own words\nsource:');
  expect(config).toContain('  beadc: 0.');
  expect(config).toContain(" # the beadc whose templates wrote this folder's files");
  expect(keys).toEqual(['version', 'init', 'contract', 'source', 'blueprint', 'outputs', 'clean']);
});

// ── The wrappers and the git files ────────────────────────────────────────────

test('keeps a wrapper that is byte for byte its own, and makes beadc.sh executable', async () => {
  const version = beadcVersion();
  const folder = folderOf();

  writeFileSync(join(folder, 'beadc.sh'), wrapperText('beadc.sh', { version }));

  const initialized = await initProject('hello', { folder, version });

  expect(initialized.kept).toEqual(['beadc.sh']);
  expect(initialized.written).toContain('beadc.ps1');
  expect(initialized.written).not.toContain('beadc.sh');

  if (!WINDOWS) {
    expect(statSync(join(folder, 'beadc.sh')).mode & 0o777).toBe(0o755);
  }

  // a wrapper of its own, or of another version, is the user's
  const other = folderOf('other');

  writeFileSync(join(other, 'beadc.ps1'), wrapperText('beadc.ps1', { version: '0.0.1' }));

  await expect(initProject('hello', { folder: other, version })).rejects.toThrow(InputError);
  expect(existsSync(join(other, 'beadc.yaml'))).toBe(false);
});

test('appends its .gitattributes and .gitignore lines once', async () => {
  const version = beadcVersion();
  const folder = folderOf();

  writeFileSync(join(folder, '.gitignore'), 'node_modules/');
  writeFileSync(join(folder, '.gitattributes'), '* text=auto\nbeadc.sh text eol=lf\n');

  expect((await initProject('hello', { folder, version })).appended).toEqual([
    '.gitignore',
    '.gitattributes',
  ]);
  expect(readFileSync(join(folder, '.gitignore'), 'utf8')).toBe('node_modules/\n.beadc/\n');
  expect(readFileSync(join(folder, '.gitattributes'), 'utf8')).toBe(
    [
      '* text=auto',
      'beadc.sh text eol=lf',
      'beadc.ps1 text eol=lf',
      'generated/** text eol=lf linguist-generated=true',
      '',
    ].join('\n')
  );

  // a second project beside the same git files appends nothing
  const again = folderOf('again');

  for (const file of ['.gitignore', '.gitattributes']) {
    writeFileSync(join(again, file), readFileSync(join(folder, file)));
  }

  expect((await initProject('hello', { folder: again, version })).appended).toEqual([]);
  expect(readFileSync(join(again, '.gitignore'), 'utf8')).toBe('node_modules/\n.beadc/\n');

  // * a service's own lines beside the contract's
  const service = folderOf('service');

  await initProject('demo', {
    folder: service,
    version,
    flags: { language: ['csharp'], server: ['websocket'] },
  });
  expect(readFileSync(join(service, '.gitignore'), 'utf8')).toBe(
    ['.beadc/', 'bin/', 'obj/', 'bead-release/', '.env', 'BEADC-TODO.md', ''].join('\n')
  );
  expect(readFileSync(join(service, '.gitattributes'), 'utf8')).toBe(
    [
      'beadc.sh text eol=lf',
      'beadc.ps1 text eol=lf',
      'generated/** text eol=lf linguist-generated=true',
      '',
    ].join('\n')
  );
});

test('lets npm install Bead by its address in a TypeScript project alone, and keeps what an .npmrc says', async () => {
  const version = beadcVersion();
  const npmrcOf = async (name: string, held?: string): Promise<string> => {
    const folder = folderOf(name);

    if (held !== undefined) {
      writeFileSync(join(folder, '.npmrc'), held, { mode: 0o600 });
    }

    await initProject('demo', {
      folder,
      version,
      flags: { language: ['typescript'], server: ['websocket'] },
    });

    if (held !== undefined && !WINDOWS) {
      // ! an .npmrc may hold a token
      expect(statSync(join(folder, '.npmrc')).mode & 0o777).toBe(0o600);
    }

    return readFileSync(join(folder, '.npmrc'), 'utf8');
  };

  expect(await npmrcOf('absent')).toMatch(/^#.*\nallow-remote=root\n$/u);
  expect(await npmrcOf('held', 'save-exact=true')).toMatch(
    /^save-exact=true\n#.*\nallow-remote=root\n$/u
  );
  expect(await npmrcOf('said', 'allow-remote = all\n')).toBe('allow-remote = all\n');

  // * a second init that adds a choice writes it where an earlier beadc's project has none
  rmSync(join(test.info().outputPath('absent'), '.npmrc'));
  await initProject('demo', {
    folder: test.info().outputPath('absent'),
    version,
    flags: { language: ['typescript'], server: ['http'] },
  });
  expect(readFileSync(join(test.info().outputPath('absent'), '.npmrc'), 'utf8')).toContain(
    'allow-remote=root'
  );

  for (const language of ['csharp', 'rust']) {
    const folder = folderOf(language);

    await initProject('demo', {
      folder,
      version,
      flags: { language: [language], server: ['websocket'] },
    });
    expect(existsSync(join(folder, '.npmrc')), language).toBe(false);
  }
});

test('says a resolver fails until it is written where init leaves one to write, and only there', async () => {
  const version = beadcVersion();
  const file = { typescript: 'src/resolvers.ts', csharp: 'Resolvers.cs', rust: 'src/resolvers.rs' };

  for (const language of LANGUAGES) {
    const folder = folderOf(language);
    const init = async (flags: { server?: string[]; client?: string[] }): Promise<string> => {
      await initProject('demo', { folder, version, flags: { language: [language], ...flags } });

      return readFileSync(join(folder, 'BEADC-TODO.md'), 'utf8');
    };

    // * a client alone, whose contract then gains Greet, then a server: init's echo is written, and
    // greet is not
    expect(await init({ client: ['websocket'] }), language).not.toContain('holds a `TODO`');

    const proto = join(folder, 'proto', 'demo', 'v1', 'demo.proto');
    const text = readFileSync(proto, 'utf8');

    writeFileSync(
      proto,
      `${text.trimEnd().slice(0, -1)}  rpc Greet(bead.Text) returns (bead.Text) {\n    option (bead.procedure) = {id: 2};\n  }\n}\n`
    );
    expect(await init({ client: ['websocket'], server: ['websocket'] }), language).toContain(
      'A resolver, a command or a hook that holds a `TODO` fails its call until it is written.'
    );
    expect(readFileSync(join(folder, file[language]), 'utf8'), language).toContain(
      'Each fails its call until it is written.'
    );

    // * a server of init's own contract alone, whose only resolver is written
    const whole = folderOf(`whole-${language}`);

    await initProject('demo', {
      folder: whole,
      version,
      flags: { language: [language], server: ['websocket'] },
    });
    expect(readFileSync(join(whole, 'BEADC-TODO.md'), 'utf8'), language).not.toContain(
      'holds a `TODO`'
    );
    expect(readFileSync(join(whole, file[language]), 'utf8'), language).not.toContain(
      'fails its call'
    );
  }
});

test("describes a procedure added to init's own .proto by its own comment alone", async () => {
  const folder = folderOf();
  const init = async (flags: { server?: string[]; client?: string[] }): Promise<void> => {
    await initProject('demo', {
      folder,
      version: beadcVersion(),
      flags: { language: ['typescript'], ...flags },
    });
  };

  await init({ client: ['websocket'] });

  const proto = join(folder, 'proto', 'demo', 'v1', 'demo.proto');
  const text = readFileSync(proto, 'utf8');

  expect(text).toContain('// To add a procedure, write it in the service below');
  // ! a comment right above a declaration is its description, in the blueprint and in the code
  writeFileSync(
    proto,
    `${text.trimEnd().slice(0, -1)}  rpc Greet(bead.Text) returns (bead.Text) {\n    option (bead.procedure) = {id: 2};\n  }\n}\n`
  );
  await init({ client: ['websocket'], server: ['websocket'] });

  for (const path of ['generated/demo.blueprint.json', 'generated/demo/v1/demo_bead.ts']) {
    expect(readFileSync(join(folder, path), 'utf8'), path).not.toContain('add a procedure');
  }
});

test("names, in BEADC-TODO.md, where a new procedure goes by the project's choices", async () => {
  const version = beadcVersion();
  const todoOf = async (
    name: string,
    flags: NonNullable<Parameters<typeof initProject>[1]['flags']>
  ): Promise<string> => {
    const folder = folderOf(name);

    await initProject('demo', { folder, version, flags });

    return readFileSync(join(folder, 'BEADC-TODO.md'), 'utf8');
  };

  for (const [language, resolvers, folder, calls] of [
    ['typescript', 'src/resolvers.ts', 'src/resolvers/<service>/', 'src/calls.ts'],
    ['csharp', 'Resolvers.cs', 'Resolvers/<Service>/', 'Calls.cs'],
    ['rust', 'src/resolvers.rs', 'src/resolvers/<service>/', 'src/calls.rs'],
  ] as const) {
    const server = await todoOf(`${language}-server`, {
      language: [language],
      server: ['websocket'],
    });

    expect(server, language).toContain('1. Add it to `proto/demo/v1/demo.proto`');
    expect(server, language).toContain(`3. Answer it, in \`${resolvers}\`.`);
    expect(server, language).not.toContain('Call it');

    const client = await todoOf(`${language}-client`, {
      language: [language],
      client: ['websocket'],
      layout: 'procedure',
      procedure: ['Demo/echo'],
    });

    expect(client, language).toContain('2. Name it in each `include`');
    expect(client, language).toContain(`4. Call it, in \`${calls}\`.`);
    expect(client, language).not.toContain('Answer it');

    const every = await todoOf(`${language}-every`, {
      language: [language],
      server: ['websocket'],
      layout: 'procedure',
      procedure: ['Demo/*'],
    });

    expect(every, language).toContain(`3. Answer it, in a file of its own under \`${folder}\``);
  }
});

test("refuses a name that is no proto package's part, in buf's lower snake case, and a missing one", async () => {
  const folder = folderOf();

  for (const args of [
    ['init'],
    ['init', 'Hello'],
    ['init', '1hello'],
    ['init', 'hello-world'],
    ['init', 'hello.v1'],
    ['init', 'hello__world'],
    ['init', 'hello_'],
    ['init', '_hello'],
    ['init', 'hello', '--language', 'go'],
    ['check', '--language', 'typescript'],
    ['check', '--server', 'websocket'],
  ]) {
    const run = beadc(args, folder);

    expect(run.status, args.join(' ')).toBe(2);
    expect(run.stderr, args.join(' ')).toMatch(/^beadc: /u);
  }

  expect(existsSync(join(folder, 'beadc.yaml'))).toBe(false);

  // * a word of digits, or one a digit ends, is buf's lower snake case
  for (const name of ['hello_2', 'ab_1c', 'a_b']) {
    expect(
      (await initProject(name, { folder: folderOf(name), version: beadcVersion() })).written,
      name
    ).toContain('beadc.yaml');
  }
});

test("names the cause of a wrapper's other bytes where Windows PowerShell's > wrote it", async () => {
  const version = beadcVersion();
  const text = wrapperText('beadc.sh', { version });

  for (const [cause, bytes] of [
    [
      'a UTF-16 byte order mark',
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]),
    ],
    [
      'a UTF-8 byte order mark',
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)]),
    ],
    ['CRLF', Buffer.from(text.replaceAll('\n', '\r\n'))],
  ] as const) {
    const folder = folderOf(cause.replaceAll(' ', '-'));

    writeFileSync(join(folder, 'beadc.sh'), bytes);
    await expect(initProject('hello', { folder, version }), cause).rejects.toThrow(
      `init writes beadc.sh, which is there and differs from beadc ${version}'s, by ${cause}: Windows PowerShell's > wrote it; run the line in PowerShell 7.6 (pwsh): init writes over no file`
    );
  }
});

test('writes beadc.sh executable, both wrappers filled and in LF', async () => {
  const version = beadcVersion();
  const folder = folderOf();

  await initProject('hello', { folder, version });

  for (const name of WRAPPERS) {
    const text = readFileSync(join(folder, name), 'utf8');

    expect(text).toBe(wrapperText(name, { version }));
    expect(text).not.toContain('\r');
    expect(text).toContain(`ghcr.io/francisdesjardins/beadc:${version}`);
  }

  if (!WINDOWS) {
    expect(statSync(join(folder, 'beadc.sh')).mode & 0o777).toBe(0o755);
  }
});

// ── The brokers ───────────────────────────────────────────────────────────────

test('comments every environment example value so a copy keeps main and compose defaults', async () => {
  for (const language of LANGUAGES) {
    const folder = folderOf(language);

    await initProject('demo', {
      folder,
      version: beadcVersion(),
      flags: { language: [language], server: ['mqtt'], client: ['mqtt'] },
    });

    const example = readFileSync(join(folder, '.env.example'), 'utf8');

    expect(example, language).not.toMatch(/^BEAD_/mu);
    expect(example, language).toContain('# BEAD_MQTT_SERVER_USER=');
    expect(example, language).toContain('# BEAD_MQTT_SERVER_PASSWORD=');
    expect(example, language).toContain('# BEAD_MQTT_CLIENT_USER=');
  }
});

test('writes broker passwords readable by their owner alone on each init', async () => {
  test.skip(WINDOWS, 'Windows does not expose POSIX permission bits');

  const folder = folderOf();
  const version = beadcVersion();
  const mask = process.umask(0o022);

  try {
    await initProject('demo', {
      folder,
      version,
      flags: { language: ['typescript'], server: ['mqtt'] },
    });
    expect(statSync(join(folder, '.env')).mode & 0o777).toBe(0o600);

    const password = readFileSync(join(folder, '.env'), 'utf8');

    chmodSync(join(folder, '.env'), 0o600);
    await initProject('demo', {
      folder,
      version,
      flags: { language: ['typescript'], server: ['mqtt'], client: ['mqtt'] },
    });
    expect(statSync(join(folder, '.env')).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(folder, '.env'), 'utf8')).toContain(password);
    expect(readFileSync(join(folder, '.env'), 'utf8')).toContain('BEAD_MQTT_CLIENT_PASSWORD=');
  } finally {
    process.umask(mask);
  }
});

test("writes a broker's compose.yaml, its scripts LF, .env drawing each password and .env.example naming each variable, for the sides a service holds", () => {
  needsProtoc();

  const folder = folderOf();

  expect(
    beadc(
      ['init', 'demo', '--language', 'typescript', '--server', 'mqtt,amqp', '--client', 'mqtt'],
      folder
    ).status
  ).toBe(0);

  const compose = readFileSync(join(folder, 'compose.yaml'), 'utf8');
  const env = readFileSync(join(folder, '.env'), 'utf8');
  const example = readFileSync(join(folder, '.env.example'), 'utf8');

  // * one broker a kind, its users from main's variables with main's defaults; a side the service
  // holds no link of takes another process's users alone
  expect(compose).toContain(
    "BEAD_BROKER_SERVERS: ${BEAD_MQTT_SERVER_USER:-demo-server}:${BEAD_MQTT_SERVER_PASSWORD:?the server's password, in .env} ${BEAD_MQTT_MORE_SERVERS:-}"
  );
  expect(compose).toContain(
    "BEAD_BROKER_CLIENTS: ${BEAD_MQTT_CLIENT_USER:-demo-client}:${BEAD_MQTT_CLIENT_PASSWORD:?the client's password, in .env} ${BEAD_MQTT_MORE_CLIENTS:-}"
  );
  expect(compose).toContain('BEAD_BROKER_CLIENTS: ${BEAD_AMQP_MORE_CLIENTS:-}');
  expect(compose).toContain('BEAD_BROKER_NAMES: ${BEAD_MQTT_NAME:-demo}');
  expect(compose).toContain('ports: ["127.0.0.1:1883:1883"]');
  expect(compose).toContain('ports: ["127.0.0.1:5672:5672"]');
  // ! a RabbitMQ command run as root ahead of the server takes the Erlang cookie from it
  expect(compose).toContain('test: ["CMD", "bash", "-c", "</dev/tcp/127.0.0.1/5672"]');
  expect(compose).not.toContain('rabbitmq-diagnostics');
  expect(compose).toContain('entrypoint: ["sh", "/bead/start.sh"]');

  // * each password the service's sides need, 18 random bytes in base64url
  expect(
    env
      .split('\n')
      .filter((line) => {
        return line.startsWith('BEAD_');
      })
      .map((line) => {
        return line.replace(/=[A-Za-z0-9_-]{24}$/u, '=');
      })
  ).toEqual([
    'BEAD_MQTT_SERVER_PASSWORD=',
    'BEAD_MQTT_CLIENT_PASSWORD=',
    'BEAD_AMQP_SERVER_PASSWORD=',
  ]);
  expect(example).toContain('BEAD_MQTT_SERVER_USER=\n');
  expect(example).toContain('# BEAD_AMQP_MORE_CLIENTS=\n');
  expect(readFileSync(join(folder, 'broker/mosquitto.conf'), 'utf8')).toContain(
    '\nmax_inflight_messages 65534\n'
  );
  expect(readFileSync(join(folder, '.gitattributes'), 'utf8')).toContain('broker/*.sh text eol=lf');
  expect(readFileSync(join(folder, '.gitignore'), 'utf8')).toContain('.env');

  for (const script of ['broker/mosquitto-start.sh', 'broker/rabbitmq-start.sh']) {
    expect(readFileSync(join(folder, script), 'utf8'), script).not.toContain('\r');
  }
});

test("the broker scripts grant what the tools' brokers grant", async () => {
  const tools = new URL('../../../../tools/', import.meta.url);
  const mqtt = (await import(new URL('mqtt-broker.mjs', tools).href)) as {
    readonly IMAGE: string;
    readonly dynamicSecurityOf: (broker: unknown, encoded: string) => string;
  };
  const amqp = (await import(new URL('amqp-broker.mjs', tools).href)) as {
    readonly IMAGE: string;
    readonly grantsOf: (broker: unknown) => readonly {
      readonly user: string;
      readonly configure: string;
      readonly write: string;
      readonly read: string;
      readonly topic?: { readonly write: string; readonly read: string };
    }[];
  };
  const { BROKER_IMAGES, MOSQUITTO_START, RABBITMQ_START } = await import('../broker.ts');

  // * each image by the digest the tools pin
  expect(BROKER_IMAGES).toEqual({ mqtt: mqtt.IMAGE, amqp: amqp.IMAGE });

  // * Mosquitto's participant role, ACL by ACL, as the fixture's dynamic security file grants it
  const fixture = JSON.parse(mqtt.dynamicSecurityOf({ users: [], strangers: [] }, 'encoded')) as {
    readonly roles: readonly {
      readonly rolename: string;
      readonly acls: readonly { readonly acltype: string; readonly topic: string }[];
    }[];
  };
  const aclsOf = (rolename: string): readonly string[] => {
    return (
      fixture.roles
        .find((role) => {
          return role.rolename === rolename;
        })
        ?.acls.map((acl) => {
          return `${acl.acltype} ${acl.topic}`;
        }) ?? []
    );
  };
  const participant = /\{"rolename": "participant", "acls": \[(.*)\]\},\n/u.exec(MOSQUITTO_START);

  expect(
    [...(participant?.[1] ?? '').matchAll(/\$\(acl (?:''|,) (\w+) '([^']+)'\)/gu)].map((match) => {
      return `${match[1]} ${match[2]}`;
    })
  ).toEqual(aclsOf('participant'));

  // * a server user subscribes each name by its topic and by its shared subscription, a client
  // user writes each name, as the interop's do
  for (const acl of [...aclsOf('ts-server').slice(0, 2), ...aclsOf('client').slice(0, 1)]) {
    const [acltype, topic] = acl.split(' ');
    const written = (topic ?? '')
      .replaceAll('interop-ts', '$name')
      .replace(/^\$share/u, '\\$share');

    expect(MOSQUITTO_START, acl).toContain(`$(acl , ${acltype} "${written}")`);
  }

  // * RabbitMQ's patterns: grantsOf's for a server user and a client user, each dot written [.],
  // each list the script builds in its place
  const formOf = (pattern: string, user: string): string => {
    return pattern
      .replaceAll('$', '\\$')
      .replace(/bead\\\.s\\\.[\w-]+(?:\|bead\\\.s\\\.[\w-]+)*/u, () => {
        return '$queues';
      })
      .replaceAll(`bead\\.i\\.${user}`, () => {
        return 'bead\\.i\\.$user';
      })
      .replaceAll('\\.', '[.]');
  };
  const grants = amqp.grantsOf({
    exchange: 'bead',
    users: [],
    names: [],
    maximumMessageSize: 4096,
  });

  for (const user of ['ts-server', 'ts-client']) {
    const grant = grants.find((each) => {
      return each.user === user;
    });

    for (const pattern of [
      grant?.configure,
      grant?.write,
      grant?.read,
      grant?.topic?.write,
      grant?.topic?.read,
    ]) {
      expect(RABBITMQ_START, `${user}: ${String(pattern)}`).toContain(
        formOf(pattern ?? 'none', user)
      );
    }
  }

  // * any token's inbox by one pattern, never a list of users: a write the grant refuses ends the
  // session that sent it (spec 15.38)
  expect(
    [...RABBITMQ_START.matchAll(/\\"exchange\\": \\"bead\\", \\"write\\": \\"(.+?)\\"/gu)].map(
      (match) => {
        return match[1];
      }
    )
  ).toEqual(['^bead[.]i[.][A-Za-z0-9_-]+\\$', '^bead[.]i[.][A-Za-z0-9_-]+\\$|^($queues)\\$']);
  expect(RABBITMQ_START).not.toContain('inboxes');
});

test("Mosquitto's start script writes the dynamic security file its plugin loads before it starts, with no admin, its four default accesses written out, and no read granted by delivery", async () => {
  const { MOSQUITTO_CONF, MOSQUITTO_START } = await import('../broker.ts');
  const lines = MOSQUITTO_CONF.split('\n');

  expect(lines).toContain('global_plugin /usr/lib/mosquitto_dynamic_security.so');
  expect(lines).toContain('plugin_opt_config_file /mosquitto/config/dynamic-security.json');
  expect(MOSQUITTO_CONF).not.toMatch(/^(?:acl_file|password_file) /mu);

  // ! a key left out takes a default no check read: each of the four is written
  expect(MOSQUITTO_START).toContain(
    '"defaultACLAccess": {"publishClientSend": false, "publishClientReceive": true, "subscribe": false, "unsubscribe": true},'
  );

  // * every read judged at the SUBSCRIBE: no role grants a receive, which a delivery would judge
  expect(MOSQUITTO_START.match(/publishClientReceive/gu)).toHaveLength(1);
  expect(MOSQUITTO_START).not.toContain('allowwildcardsubs');

  // * no admin, nothing granted on $CONTROL, so no grant changes while the broker runs
  expect(MOSQUITTO_START).not.toMatch(/\$CONTROL|mosquitto_ctrl|"admin"/u);

  // * the file written and owned before the broker takes the script's place
  const written = MOSQUITTO_START.indexOf('cat > /mosquitto/config/dynamic-security.json');

  expect(written).toBeGreaterThan(0);
  expect(
    MOSQUITTO_START.indexOf('chmod 0600 /mosquitto/config/dynamic-security.json')
  ).toBeGreaterThan(written);
  expect(MOSQUITTO_START.indexOf('exec mosquitto -c')).toBeGreaterThan(written);
});

test('the broker scripts stop the container with exit 2 on a user or a name that is no token or is longer than 64 characters', async () => {
  const { MOSQUITTO_START, RABBITMQ_START } = await import('../broker.ts');

  for (const [script, text] of [
    ['mosquitto-start.sh', MOSQUITTO_START],
    ['rabbitmq-start.sh', RABBITMQ_START],
  ] as const) {
    const body = /\ntoken\(\) \{\n([\s\S]*?)\n\}\n/u.exec(text)?.[1] ?? '';

    expect(body, script).toContain(
      `) echo "${script}: '$1' is no token (spec 15.16)" >&2; exit 2 ;;`
    );
    // ! a bare test exits 1 in silence under set -eu: the length is refused by its own message
    expect(body.split('\n').at(-1), script).toBe(
      `  [ \${#1} -le 64 ] || { echo "${script}: '$1' is longer than 64 characters (spec 15.16)" >&2; exit 2; }`
    );

    // * run under sh as the script runs it: the longest token kept, one more character refused
    const tokenOf = (argument: string) => {
      return spawnSync(
        'sh',
        ['-c', `set -eu\ntoken() {\n${body}\n}\ntoken "$1"\necho kept`, 'sh', argument],
        { encoding: 'utf8' }
      );
    };
    const longest = 'A'.repeat(64);

    test.skip(tokenOf(longest).error !== undefined, 'no sh on the path');
    expect(tokenOf(longest), script).toMatchObject({ status: 0, stdout: 'kept\n', stderr: '' });
    expect(tokenOf(`${longest}A`), script).toMatchObject({
      status: 2,
      stdout: '',
      stderr: `${script}: '${longest}A' is longer than 64 characters (spec 15.16)\n`,
    });
    expect(tokenOf('a.b'), script).toMatchObject({
      status: 2,
      stdout: '',
      stderr: `${script}: 'a.b' is no token (spec 15.16)\n`,
    });
  }
});

// ── A second init ─────────────────────────────────────────────────────────────

test('the TypeScript todo checks types before starting on the first and second init', async () => {
  const folder = folderOf();
  const version = beadcVersion();

  for (const server of [['websocket'], ['websocket', 'mqtt']]) {
    await initProject('demo', { folder, version, flags: { language: ['typescript'], server } });

    const todo = readFileSync(join(folder, 'BEADC-TODO.md'), 'utf8');

    expect(todo).toContain('npm install\nnpm run check\nnpm start\n```');

    if (server.length > 1) {
      expect(todo).toContain('`npm run check` names each option main still lacks.');
    }
  }
});

test("a second init says to give the wiring a report where an older beadc wrote main, and not over this one's", async () => {
  for (const language of LANGUAGES) {
    for (const [first, isSaid] of [
      ['0.21.0', true],
      ['0.22.0', false],
    ] as const) {
      const label = `${language}, ${first}`;
      const folder = folderOf(label);

      await initProject('demo', {
        folder,
        version: first,
        flags: { language: [language], server: ['websocket'] },
      });
      expect(readFileSync(join(folder, 'BEADC-TODO.md'), 'utf8'), label).not.toContain('`report`');
      // * the project moves to this beadc by its wrappers, as `beadc wrapper` prints them
      for (const wrapper of WRAPPERS) {
        writeFileSync(join(folder, wrapper), wrapperText(wrapper, { version: '0.22.0' }));
      }

      await initProject('demo', {
        folder,
        version: '0.22.0',
        flags: { language: [language], server: ['websocket,http'] },
      });

      const todo = readFileSync(join(folder, 'BEADC-TODO.md'), 'utf8');

      expect(todo.includes('beadc 0.21.0 wrote `main`'), label).toBe(isSaid);
      expect(todo.includes("`main`'s own listeners"), label).toBe(isSaid);
      expect(todo.includes('// * what each part reports, a line each'), label).toBe(isSaid);
    }
  }
});

test("a second init adds a choice's files alone, to beadc.yaml and .env, and gives in BEADC-TODO.md each line it adds to a file the first wrote", () => {
  needsProtoc();

  const folder = folderOf();

  expect(
    beadc(['init', 'demo', '--language', 'typescript', '--server', 'websocket'], folder).status
  ).toBe(0);
  writeFileSync(join(folder, 'src', 'main.ts'), '// main, as its team wrote it\n');

  const before = filesOf(folder);
  const added = beadc(
    ['init', 'demo', '--language', 'typescript', '--server', 'mqtt', '--gateway'],
    folder
  );

  expect(added.stderr).toBe('');
  expect(added.status).toBe(0);

  const after = filesOf(folder);

  // * main and the manifest are the project's now: no second init writes over them
  expect(after.get('src/main.ts')).toBe('// main, as its team wrote it\n');
  expect(after.get('package.json')).toBe(before.get('package.json'));

  // * its choices' own files, written: the broker's, its passwords, the gateway's route table
  for (const path of [
    'compose.yaml',
    'broker/mosquitto-start.sh',
    '.env',
    '.env.example',
    'generated/bead_http.ts',
  ]) {
    expect(before.has(path), path).toBe(false);
    expect(after.has(path), path).toBe(true);
  }

  // * beadc.yaml holds both, every line it held kept
  const record = after.get('beadc.yaml') ?? '';

  expect(record).toContain('        webSocket: { kind: websocket }');
  expect(record).toContain('        mqtt: { kind: mqtt }');
  expect(record).toContain('    gateway: {}');

  for (const line of (before.get('beadc.yaml') ?? '').split('\n')) {
    expect(record, line).toContain(line);
  }

  // * BEADC-TODO.md gives what the choices add to main and to the manifest
  const todo = after.get('BEADC-TODO.md') ?? '';

  expect(todo).toContain('## What this init adds to the files the first one wrote');
  expect(todo).toContain('`src/main.ts`:');
  expect(todo).toContain("      mqtt: { name: env['BEAD_MQTT_NAME'] ?? 'demo' },");
  expect(todo).toContain('`package.json`:');
  expect(todo).toContain('"mqtt": "^5.18.1"');

  // * the same choices again: nothing to add
  expect(
    beadc(
      ['init', 'demo', '--language', 'typescript', '--server', 'websocket,mqtt', '--gateway'],
      folder
    )
  ).toEqual({ status: 0, stdout: 'nothing to add\n', stderr: '' });
});

// `text` with each hunk of a second init's diff put in where the lines it keeps stand, `undefined` where
// a hunk stands in no place or in several
const patchedOf = (text: string, diff: string): string | undefined => {
  let patched: string | undefined = `\n${text}`;

  for (const hunk of diff.split('\n...\n')) {
    const sideOf = (mark: string): string => {
      return `\n${hunk
        .split('\n')
        .filter((line) => {
          return !line.startsWith(mark);
        })
        .map((line) => {
          return line.slice(1);
        })
        .join('\n')}\n`;
    };
    const [before, after, ...others]: string[] = patched?.split(sideOf('+')) ?? [];

    patched =
      before === undefined || after === undefined || others.length > 0
        ? undefined
        : `${before}${sideOf('-')}${after}`;
  }

  return patched?.slice(1);
};

test('each run of lines a second init gives has one place by the lines around it, and there gives the file one init of every choice writes', async () => {
  test.setTimeout(120_000);

  const version = beadcVersion();
  const cases = [
    {
      first: { server: ['websocket'] },
      second: { server: ['http'], gateway: true },
      whole: { server: ['websocket', 'http'], gateway: true },
    },
    {
      first: { client: ['websocket'] },
      second: { server: ['websocket', 'mqtt'], gateway: true },
      whole: { client: ['websocket'], server: ['websocket', 'mqtt'], gateway: true },
    },
  ];

  for (const [language, manifest, main] of [
    ['typescript', 'package.json', 'src/main.ts'],
    ['csharp', 'Demo.csproj', 'Program.cs'],
    ['rust', 'Cargo.toml', 'src/main.rs'],
  ] as const) {
    for (const [index, { first, second, whole }] of cases.entries()) {
      const twice = test.info().outputPath(`${language}-${String(index)}`);
      const once = `${twice}-once`;

      for (const [folder, flags] of [
        [twice, first],
        [twice, second],
        [once, whole],
      ] as const) {
        mkdirSync(folder, { recursive: true });
        await initProject('demo', { folder, version, flags: { language: [language], ...flags } });
      }

      const todo = readFileSync(join(twice, 'BEADC-TODO.md'), 'utf8');

      for (const path of [manifest, main]) {
        const [, given] = todo.split(`\`${path}\`:\n\n\`\`\`diff\n`);
        const text = readFileSync(join(twice, path), 'utf8');

        expect(
          given === undefined ? text : patchedOf(text, given.split('\n```')[0] ?? ''),
          `${language} ${path}, case ${String(index)}`
        ).toBe(readFileSync(join(once, path), 'utf8'));
      }
    }
  }
});

test('a procedure a second init adds stands in its own service, where another service declares one alike', async () => {
  test.setTimeout(120_000);

  const version = beadcVersion();
  const service = (name: string, id: number): string[] => {
    return [
      `service ${name} {`,
      `  option (bead.service) = {id: ${String(id)} revision: 1};`,
      '  rpc Create(Item) returns (Item) { option (bead.procedure) = {id: 1}; }',
      '  rpc Get(Item) returns (Item) { option (bead.procedure) = {id: 2}; }',
      '}',
    ];
  };
  const proto = [
    'syntax = "proto3";',
    'package shop.v1;',
    'import "bead/options.proto";',
    'option (bead.file) = {admission: {none: {}}};',
    ...service('Orders', 1),
    ...service('Stock', 2),
    ...service('Billing', 3),
    'message Item { string id = 1; }',
    '',
  ].join('\n');
  const served = {
    sides: { server: ['websocket'] },
    first: ['Stock/create', 'Billing/create'],
    second: ['Billing/get'],
  };

  for (const { language, path, sides, first, second } of [
    { ...served, language: 'typescript', path: 'src/resolvers.ts' },
    { ...served, language: 'csharp', path: 'Resolvers.cs' },
    { ...served, language: 'rust', path: 'src/resolvers.rs' },
    // * the lines given above make the ones around Billing's alike with Stock's
    {
      language: 'rust',
      path: 'src/calls.rs',
      sides: { client: ['http'] },
      first: ['Stock/create', 'Stock/get', 'Billing/create'],
      second: ['Orders/create', 'Billing/get'],
    },
  ] as const) {
    const twice = test.info().outputPath(`${language}-${String(second.length)}`);
    const once = `${twice}-once`;

    for (const [folder, procedure] of [
      [twice, first],
      [twice, second],
      [once, [...first, ...second]],
    ] as const) {
      mkdirSync(join(folder, 'contract', 'proto', 'shop', 'v1'), { recursive: true });
      writeFileSync(join(folder, 'contract', 'proto', 'shop', 'v1', 'shop.proto'), proto);
      writeFileSync(
        join(folder, 'contract', 'beadc.yaml'),
        `version: 1\ninit:\n  beadc: ${version}\n  name: shop\ncontract:\n  version: 1.0.0\nsource:\n  proto: [proto]\nblueprint: generated/shop.blueprint.json\n`
      );
      await initProject('shop', {
        folder,
        version,
        flags: { language: [language], ...sides, contract: 'contract', procedure },
      });
    }

    const todo = readFileSync(join(twice, 'BEADC-TODO.md'), 'utf8');
    const [, given = ''] = todo.split(`\`${path}\`:\n\n\`\`\`diff\n`);

    expect(
      patchedOf(readFileSync(join(twice, path), 'utf8'), given.split('\n```')[0] ?? ''),
      path
    ).toBe(readFileSync(join(once, path), 'utf8'));
  }
});

test("gives the wiring the services it holds, none its gateway holds alone, from the wiring's own namespace", async () => {
  needsProtoc();
  test.setTimeout(120_000);

  const version = beadcVersion();
  const protoOf = (name: string, id: number): string => {
    return [
      'syntax = "proto3";',
      `package ${name.toLowerCase()}.v1;`,
      'import "bead/options.proto";',
      'option (bead.file) = {admission: {none: {}}};',
      `service ${name} {`,
      `  option (bead.service) = {id: ${String(id)} revision: 1};`,
      '  rpc Create(Item) returns (Item) { option (bead.procedure) = {id: 1}; }',
      '}',
      'message Item { string id = 1; }',
      '',
    ].join('\n');
  };

  for (const { language, main, wiring, named } of [
    {
      language: 'typescript',
      main: 'src/main.ts',
      wiring: 'generated/bead_wiring.ts',
      named: '      orders: {',
    },
    {
      language: 'csharp',
      main: 'Program.cs',
      wiring: 'generated/Stock/V1/BeadWiring.cs',
      named: 'new global::Stock.V1.BeadWiring<object>(new()',
    },
    {
      language: 'rust',
      main: 'src/main.rs',
      wiring: 'src/generated/bead_wiring.rs',
      named: '        orders: WiringOrdersService {',
    },
  ] as const) {
    const folder = folderOf(language);

    // ! a blueprint holds its services by their ids: the one the gateway holds alone is the first
    for (const [name, id] of [
      ['Stock', 1],
      ['Orders', 2],
    ] as const) {
      const at = join(folder, 'contract', 'proto', name.toLowerCase(), 'v1');

      mkdirSync(at, { recursive: true });
      writeFileSync(join(at, `${name.toLowerCase()}.proto`), protoOf(name, id));
    }

    writeFileSync(
      join(folder, 'contract', 'beadc.yaml'),
      `version: 1\ninit:\n  beadc: ${version}\n  name: shop\ncontract:\n  version: 1.0.0\nsource:\n  proto: [proto]\nblueprint: generated/shop.blueprint.json\n`
    );
    await initProject('shop', {
      folder,
      version,
      flags: {
        language: [language],
        server: ['websocket'],
        gateway: true,
        contract: 'contract',
        procedure: ['Orders/create'],
      },
    });

    const written = filesOf(folder);
    const text = written.get(main) ?? '';

    expect(written.has(wiring), wiring).toBe(true);
    expect(text, language).toContain(named);
    expect(text, language).not.toMatch(/\bstock: |\bStock = |WiringStock/u);

    if (language === 'typescript') {
      expect(typeCheck(folder)).toEqual({ status: 0, stdout: '' });
    }
  }
});

test('a second init brings a client left out of the wiring into it, and leaves it out where another choice is added', () => {
  needsProtoc();

  const leftOut = '    client: { transports: {} } # one a peer';
  const inited = (name: string, more: readonly string[]): Map<string, string> => {
    const folder = folderOf(name);
    const path = join(folder, 'beadc.yaml');
    const run = (args: readonly string[]): string => {
      const { status, stdout, stderr } = beadc(
        ['init', 'demo', '--language', 'typescript', ...args],
        folder
      );

      expect({ status, stderr }).toEqual({ status: 0, stderr: '' });

      return stdout;
    };

    run(['--server', 'websocket']);
    writeFileSync(
      path,
      readFileSync(path, 'utf8').replace('    wiring: {}', `${leftOut}\n    wiring: {}`)
    );
    run(more);
    expect(run(more)).toBe('nothing to add\n');

    return filesOf(folder);
  };
  const brought = inited('brought', ['--client', 'websocket']);

  expect(brought.get('beadc.yaml')).toContain(
    '    client: { transports: { webSocket: { kind: websocket } } } # one a peer'
  );
  expect(brought.has('src/calls.ts')).toBe(true);
  expect(brought.get('BEADC-TODO.md')).toContain("\n+import { callDemo } from './calls.ts';\n");
  expect(brought.get('generated/bead_wiring.ts')).toContain('readonly clients: {');

  const other = inited('other', ['--server', 'http']);

  expect(other.get('beadc.yaml')).toContain(leftOut);
  expect(other.has('src/calls.ts')).toBe(false);
  expect(other.get('BEADC-TODO.md')).not.toContain('calls.ts');
});

test('a second init adds to a side written on one line inside its braces, and keeps the comment they hold', () => {
  needsProtoc();

  const server = ['    server:', '      transports:', '        webSocket: { kind: websocket }'];
  // a service of a wired server whose owner writes `client`, and each second init over it
  const servedWith = (name: string, client: readonly string[]) => {
    const folder = helloService(name);
    const path = join(folder, 'beadc.yaml');
    const run = (args: readonly string[]): string => {
      const { status, stdout, stderr } = beadc(
        ['init', 'hello', '--language', 'typescript', '--contract', 'contract', ...args],
        folder
      );

      expect({ status, stderr }).toEqual({ status: 0, stderr: '' });

      return stdout;
    };

    run(['--server', 'websocket']);
    writeFileSync(
      path,
      readFileSync(path, 'utf8').replace('    wiring:', `${client.join('\n')}\n    wiring:`)
    );

    return {
      run,
      sides: (): string[] => {
        const text = readFileSync(path, 'utf8');

        return text
          .slice(text.indexOf('    server:'), text.indexOf('    wiring:'))
          .trimEnd()
          .split('\n');
      },
    };
  };
  const inline = servedWith('inline', [
    '    client: { procedures: { include: [Hello/sayHello] }, transports: {} } # one a peer',
  ]);
  const more = ['--client', 'websocket', '--procedure', 'Hello/countDown'];

  // ! that line holds more than the client's procedures: written over whole, it gave them to the
  // server above it
  inline.run(more);
  expect(inline.sides()).toEqual([
    ...server,
    '    client: { procedures: { include: [Hello/sayHello, Hello/countDown] }, transports: { webSocket: { kind: websocket } } } # one a peer',
  ]);
  expect(inline.run(more)).toBe('nothing to add\n');

  inline.run(['--client', 'http']);
  expect(inline.sides()).toEqual([
    ...server,
    '    client: { procedures: { include: [Hello/sayHello, Hello/countDown] }, transports: { webSocket: { kind: websocket }, http: { kind: http } } } # one a peer',
  ]);

  // * a client left out keeps its own selection: --procedure adds none to a server that serves each
  const own =
    '    client: { procedures: { include: [Hello/sayHello] }, transports: {} } # one a peer';
  const kept = servedWith('kept', [own]);
  const served = ['--server', 'http', '--procedure', 'Hello/countDown'];

  kept.run(served);
  expect(kept.sides()).toEqual([...server, '        http: { kind: http }', own]);
  expect(kept.run(served)).toBe('nothing to add\n');

  const commented = servedWith('commented', [
    '    client:',
    '      transports: {',
    '        # one a peer',
    '      }',
  ]);

  commented.run(['--client', 'http']);
  expect(commented.sides()).toEqual([
    ...server,
    '    client:',
    '      transports: { http: { kind: http }',
    '        # one a peer',
    '      }',
  ]);
});

test('a second init adds to a side written over several lines, and takes no line of the file out', () => {
  needsProtoc();

  // ! the client on the line right under the server's list, which no edit of that list may reach
  const client = '    client: { transports: {} } # one a peer';
  const folder = helloService('under');
  const path = join(folder, 'beadc.yaml');
  const run = (args: readonly string[]): string => {
    const { status, stdout, stderr } = beadc(
      ['init', 'hello', '--language', 'typescript', '--contract', 'contract', ...args],
      folder
    );

    expect({ status, stderr }).toEqual({ status: 0, stderr: '' });

    return stdout;
  };

  run(['--server', 'websocket']);

  // the lines a second init adds to what `edit` makes of the file, where it takes none out
  const addedBy = (args: readonly string[], edit: (text: string) => string): string[] => {
    const before = edit(readFileSync(path, 'utf8'));

    writeFileSync(path, before);
    run(args);

    const held = before.trimEnd().split('\r\n');
    const after = readFileSync(path, 'utf8').trimEnd().split('\r\n');
    const added = after.filter((line) => {
      return !held.includes(line);
    });

    expect(
      after.filter((line) => {
        return !added.includes(line);
      })
    ).toEqual(held);
    expect(run(args)).toBe('nothing to add\n');

    return added;
  };

  // * as Windows writes it, and as an editor that ends no last line does
  expect(
    addedBy(['--server', 'websocket', '--procedure', 'Hello/countDown'], (text) => {
      return text
        .replace(
          '    wiring:',
          [
            '      procedures: # what it answers',
            '        include:',
            '          - Hello/sayHello # the first',
            client,
            '    wiring:',
          ].join('\n')
        )
        .trimEnd()
        .replaceAll('\n', '\r\n');
    })
  ).toEqual(['          - Hello/countDown']);
  expect(readFileSync(join(folder, 'generated/hello/v1/hello_bead.ts'), 'utf8')).toContain(
    'class HelloClient'
  );
  expect(
    addedBy(['--server', 'http'], (text) => {
      return text.replace(
        'webSocket: { kind: websocket }',
        'webSocket:\r\n          kind: websocket'
      );
    })
  ).toEqual(['        http: { kind: http }']);
});

test('a client brought into the wiring with a list of its own has each new procedure named there', () => {
  needsProtoc();

  const folder = helloService('listed');
  const path = join(folder, 'beadc.yaml');
  const run = (args: readonly string[]): string => {
    expect(
      beadc(
        ['init', 'hello', '--language', 'typescript', '--contract', 'contract', ...args],
        folder
      ).status
    ).toBe(0);

    return readFileSync(join(folder, 'BEADC-TODO.md'), 'utf8');
  };
  const step = 'Name it in each `include` of `beadc.yaml`.';

  // * its server serves every procedure
  expect(run(['--server', 'websocket'])).not.toContain(step);
  writeFileSync(
    path,
    readFileSync(path, 'utf8').replace(
      '    wiring:',
      '    client: { procedures: { include: [Hello/sayHello] }, transports: {} }\n    wiring:'
    )
  );
  expect(run(['--client', 'websocket'])).toContain(step);
});

test('a second init refuses an unknown procedure on a side that takes every procedure', () => {
  needsProtoc();
  const folder = folderOf();
  const args = ['init', 'demo', '--language', 'typescript', '--server', 'websocket'];
  const bad = [...args, '--procedure', 'Demo/typo'];
  const first = beadc(bad, folder);

  expect(first.status).toBe(2);
  expect(first.stderr).toContain('Demo/typo names no procedure of the blueprint');
  expect(beadc(args, folder).status).toBe(0);

  const before = filesOf(folder);

  const second = beadc(bad, folder);

  expect(second.status).toBe(2);
  expect(second.stderr).toContain('Demo/typo names no procedure of the blueprint');
  expect(filesOf(folder)).toEqual(before);
});

test('a second C# init removes unchanged wiring that moves and names a file edited by its reader', async () => {
  needsProtoc();

  for (const edited of [false, true]) {
    const folder = folderOf(edited ? 'edited' : 'unchanged');

    for (const [name, id] of [
      ['Stock', 1],
      ['Orders', 2],
    ] as const) {
      const packageName = name.toLowerCase();
      const dir = join(folder, 'contract', 'proto', packageName, 'v1');

      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, `${packageName}.proto`),
        [
          'syntax = "proto3";',
          `package ${packageName}.v1;`,
          'import "bead/options.proto";',
          'option (bead.file) = {admission: {none: {}}};',
          `service ${name} {`,
          `  option (bead.service) = {id: ${String(id)} revision: 1};`,
          '  rpc Create(Item) returns (Item) { option (bead.procedure) = {id: 1}; }',
          '}',
          'message Item { string id = 1; }',
          '',
        ].join('\n')
      );
    }

    writeFileSync(
      join(folder, 'contract', 'beadc.yaml'),
      ['version: 1', 'contract: { version: 1.0.0 }', 'source: { proto: [proto] }', ''].join('\n')
    );

    const args = [
      'init',
      'shop',
      '--language',
      'csharp',
      '--contract',
      'contract',
      '--server',
      'websocket',
    ];
    const first = beadc([...args, '--procedure', 'Orders/create'], folder);

    expect(first, first.stderr).toMatchObject({ status: 0 });
    const wiring = 'generated/Orders/V1/BeadWiring.cs';
    const served = 'generated/Orders/V1/BeadServed.cs';
    const before = filesOf(folder);

    expect(before.has(wiring)).toBe(true);
    expect(before.has(served)).toBe(true);
    const changed = `${before.get(wiring) ?? ''}// An application edit.\n`;

    if (edited) {
      writeFileSync(join(folder, wiring), changed);
    } else {
      await expect(
        initProject('shop', {
          folder,
          version: beadcVersion(),
          flags: {
            language: ['csharp'],
            contract: 'contract',
            server: ['websocket'],
            procedure: ['Stock/create'],
          },
          rename: (from, to) => {
            if (to === join(folder, 'beadc.yaml')) {
              throw new Error('the last move fails');
            }

            renameSync(from, to);
          },
        })
      ).rejects.toThrow('the last move fails');
      expect(filesOf(folder)).toEqual(before);
    }

    const second = beadc([...args, '--procedure', 'Stock/create'], folder);

    expect(second, second.stderr).toMatchObject({ status: 0 });
    const after = filesOf(folder);

    expect(after.has('generated/Stock/V1/BeadWiring.cs')).toBe(true);
    expect(after.has('generated/Stock/V1/BeadServed.cs')).toBe(true);
    expect(after.has(served)).toBe(false);
    expect(after.get(wiring)).toBe(edited ? changed : undefined);
    expect(after.get('Program.cs')).toBe(before.get('Program.cs'));

    if (edited) {
      expect(second.stdout).toContain(wiring);
    }
  }
});
test('a second init refuses a selector that a selection written by hand leaves out, on either side, and takes one it holds', () => {
  needsProtoc();

  const folder = helloService('selected');
  const path = join(folder, 'beadc.yaml');
  const init = (kinds: string, selectors: readonly string[] = ['Hello/countDown']) => {
    return beadc(
      [
        'init',
        'hello',
        '--language',
        'typescript',
        '--contract',
        'contract',
        '--server',
        kinds,
        ...selectors.flatMap((selector) => {
          return ['--procedure', selector];
        }),
      ],
      folder
    );
  };

  expect(init('websocket', []).status).toBe(0);

  const written = readFileSync(path, 'utf8');
  // the file with each side's `procedures` as its owner writes them
  const select = (sides: { readonly server?: string; readonly client?: string }): void => {
    const { server, client } = sides;
    const kinds = 'transports: { webSocket: { kind: websocket } }';

    writeFileSync(
      path,
      written
        .replace(
          '    server:\n',
          server === undefined ? '    server:\n' : `    server:\n      procedures: ${server}\n`
        )
        .replace(
          '    wiring:',
          client === undefined
            ? '    wiring:'
            : `    client: { procedures: ${client}, ${kinds} }\n    wiring:`
        )
    );
  };

  for (const [side, procedures, server] of [
    ['server', '[{ include: [Hello/sayHello] }]'],
    ['server', '{ include: [Hello/*], exclude: [Hello/countDown] }'],
    ['server', '{ exclude: [Hello/countDown] }'],
    ['server', '{ kind: [request] }'],
    // * named there, and left out all the same
    ['server', '[{ include: [Hello/countDown], kind: [request] }, { include: [Hello/sayHello] }]'],
    ['server', '[]'],
    // * the client's alike, whatever its server does with the selector
    ['client', '[{ include: [Hello/sayHello] }]'],
    ['client', '[{ include: [Hello/sayHello] }]', '{ include: [Hello/sayHello] }'],
    ['client', '[{ include: [Hello/sayHello] }]', '{ include: [Hello/*] }'],
  ] as const) {
    select({ ...(server === undefined ? {} : { server }), [side]: procedures });

    const before = filesOf(folder);

    for (const kinds of ['websocket', 'websocket,http']) {
      expect(init(kinds), `${side}: ${procedures}, --server ${kinds}`).toEqual({
        status: 2,
        stdout: '',
        stderr: `beadc: init adds a procedure to one \`include\` list alone, and ${side}.procedures, another selection, leaves out Hello/countDown: select it there in beadc.yaml, run generate, then run init again\n`,
      });
    }

    expect(filesOf(folder), `${side}: ${procedures}`).toEqual(before);
  }

  // * held by its service's name or by its kind: nothing to add, and another choice goes in
  for (const server of [
    '{ include: [Hello/*], kind: [notifies] }',
    '{ exclude: [Hello/sayHello] }',
  ]) {
    select({ server });

    const text = readFileSync(path, 'utf8');

    expect(init('websocket'), server).toMatchObject({ status: 0, stderr: '' });
    expect(init('websocket').stdout, server).toContain('nothing to add');
    expect(readFileSync(path, 'utf8'), server).toBe(text);
  }

  // * what the refusal says to do, done
  expect(beadc(['generate'], folder).status).toBe(0);
  expect(init('websocket,http')).toMatchObject({ status: 0, stderr: '' });
  expect(readFileSync(path, 'utf8')).toContain('        http: { kind: http }');
  expect(init('websocket,http').stdout).toContain('nothing to add');

  // * one `include` list a side: the one that lacks it takes it
  select({
    server: '{ include: [Hello/*, Hello/countDown] }',
    client: '{ include: [Hello/sayHello] }',
  });
  expect(init('websocket').status).toBe(0);
  expect(readFileSync(path, 'utf8')).toContain(
    '    client: { procedures: { include: [Hello/sayHello, Hello/countDown] }, '
  );
});

test('a second init refuses a beadc.yaml it cannot add a choice to as it is written, and writes nothing', () => {
  needsProtoc();

  const folder = folderOf();
  const path = join(folder, 'beadc.yaml');
  const init = ['init', 'demo', '--language', 'typescript'];

  expect(beadc([...init, '--server', 'websocket'], folder).status).toBe(0);
  writeFileSync(
    path,
    readFileSync(path, 'utf8')
      .replace('      transports:\n', '      transports: &both\n')
      .replace('    wiring: {}', '    client: { transports: *both }\n    wiring: {}')
  );

  const before = filesOf(folder);

  for (const [side, choice] of [
    ['--server', 'server.transports.http'],
    ['--client', 'client.transports.http'],
  ] as const) {
    const { status, stdout, stderr } = beadc([...init, side, 'http'], folder);

    expect({ status, stdout, stderr }).toEqual({
      status: 2,
      stdout: '',
      stderr: `beadc: init cannot add ${choice} to beadc.yaml in the form it is written: write its output that holds \`wiring\` a key a line, \`language\` first, with no anchor or alias, then run init again\n`,
    });
    expect(filesOf(folder)).toEqual(before);
  }
});

test('a second init leaves the generated code in the folder beadc.yaml names', async () => {
  const version = beadcVersion();
  const folder = folderOf();

  await initProject('demo', {
    folder,
    version,
    flags: { language: ['typescript'], server: ['websocket'] },
  });

  // * a project whose output and blueprint are in `gen/`
  renameSync(join(folder, 'generated'), join(folder, 'gen'));

  for (const [file, from, to] of [
    ['beadc.yaml', '    out: generated\n', '    out: gen\n'],
    ['beadc.yaml', 'blueprint: generated/', 'blueprint: gen/'],
    ['.gitattributes', 'generated/** text', 'gen/** text'],
  ] as const) {
    const text = readFileSync(join(folder, file), 'utf8');

    expect(text, file).toContain(from);
    writeFileSync(join(folder, file), text.replace(from, to));
  }

  await initProject('demo', {
    folder,
    version,
    flags: { language: ['typescript'], client: ['websocket'] },
  });

  const after = filesOf(folder);

  expect(
    [...after.keys()].filter((path) => {
      return path.startsWith('generated/');
    })
  ).toEqual([]);
  expect(after.get('.gitattributes')).not.toContain('generated/**');
  expect(after.get('src/calls.ts')).toContain("from '../gen/demo/v1/demo_bead.ts';");
  expect(after.get('BEADC-TODO.md')).toContain("from '../gen/bead_wiring.ts';");
  expect(beadc(['generate', '--check'], folder)).toEqual({ status: 0, stdout: '', stderr: '' });
});

test('a second init that names no --procedure keeps the selectors it held, and one that names more adds them', () => {
  needsProtoc();

  const folder = helloService('selected');
  const contract = ['--contract', 'contract'];

  expect(
    beadc(
      [
        'init',
        'hello',
        '--language',
        'typescript',
        '--server',
        'websocket',
        '--procedure',
        'Hello/sayHello',
        ...contract,
      ],
      folder
    ).status
  ).toBe(0);

  // * a transport added, no --procedure: the selector held stays
  expect(
    beadc(['init', 'hello', '--language', 'typescript', '--server', 'http', ...contract], folder)
      .status
  ).toBe(0);

  const held = readFileSync(join(folder, 'beadc.yaml'), 'utf8');

  expect(held).toContain('      procedures: { include: [Hello/sayHello] } # --procedure');
  expect(held).toContain('        http: { kind: http }');

  // * one more selector: both held
  expect(
    beadc(
      [
        'init',
        'hello',
        '--language',
        'typescript',
        '--server',
        'http',
        '--procedure',
        'Hello/countDown',
        ...contract,
      ],
      folder
    ).status
  ).toBe(0);
  expect(readFileSync(join(folder, 'beadc.yaml'), 'utf8')).toContain(
    '      procedures: { include: [Hello/sayHello, Hello/countDown] } # --procedure'
  );
});

test('a second init keeps a key renamed by hand and a selection init does not write, adding a kind its side lacks', () => {
  needsProtoc();

  const folder = helloService('hand');
  const contract = ['--contract', 'contract'];

  expect(
    beadc(
      ['init', 'hello', '--language', 'typescript', '--server', 'websocket', ...contract],
      folder
    ).status
  ).toBe(0);

  // * its team renames the key and selects by exclude
  const path = join(folder, 'beadc.yaml');

  writeFileSync(
    path,
    readFileSync(path, 'utf8')
      .replace('        webSocket: { kind: websocket }', '        socket: { kind: websocket }')
      .replace('    server:\n', '    server:\n      procedures: { exclude: [Hello/countDown] }\n')
  );

  const added = beadc(
    [
      'init',
      'hello',
      '--language',
      'typescript',
      '--server',
      'websocket,http',
      '--procedure',
      'Hello/sayHello',
      ...contract,
    ],
    folder
  );

  expect(added.stderr).toBe('');
  expect(added.status).toBe(0);

  const record = readFileSync(path, 'utf8');

  expect(record).toContain('        socket: { kind: websocket }');
  expect(record).toContain('        http: { kind: http }');
  expect(record).not.toContain('webSocket:');
  expect(record).toContain('      procedures: { exclude: [Hello/countDown] }');
});
