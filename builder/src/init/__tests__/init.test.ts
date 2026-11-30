import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test } from '@playwright/test';

import { InputError } from '../../diagnostics.ts';
import { beadcVersion } from '../../version.ts';
import { WRAPPERS, wrapperText } from '../../wrappers.ts';
import { needsProtoc } from '../../__tests__/pinned.ts';
import { initProject } from '../init.ts';
import { CSHARP_VERSIONS, RUST_VERSIONS, TYPESCRIPT_VERSIONS } from '../versions.ts';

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
    `version: 1\ninit:\n  beadc: ${beadcVersion()}\n  name: hello\ncontract:\n  version: ${version}\nsource:\n  proto: [proto]\nblueprint: gen/hello.blueprint.json\n`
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
        // and its source checks against the DOM's types, as its own configuration does
        lib: ['ES2024', 'ESNext.Disposable', 'ESNext.Iterator', 'DOM'],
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
  expect(existsSync(join(folder, 'gen', 'hello_world.blueprint.json'))).toBe(true);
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
  expect(existsSync(join(folder, 'gen', 'bead_wiring.ts'))).toBe(true);
  expect(existsSync(join(folder, 'src', 'calls.ts'))).toBe(false);
  expect(beadc(['generate', '--check'], folder)).toEqual({ status: 0, stdout: '', stderr: '' });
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
  }

  // * the TypeScript service against the side's source; the C# and Rust builds are the init job's,
  // against the release's packages and the commit's crates
  const checked = typeCheck(join(test.info().outputPath('typescript')));

  expect(checked.stdout).toBe('');
  expect(checked.status).toBe(0);

  // * and each shape of a TypeScript service: a server alone, a client alone, and procedures
  // selected, on init's own contract and on hello's
  for (const [shape, args, hello] of [
    ['server', ['--server', 'websocket'], false],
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
      /response(?:\.Answer|\.result)?\(request\.(?:payload|Payload)\)/u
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
          !path.startsWith('gen/') &&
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
        csharp: 'by hello.Notify.CountDown',
        rust: 'by hello.notify().count_down',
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

test("writes no toolchain pin and each dependency at its side's floor", () => {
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
    '@francisdesjardins/bead': `file:bead-release/francisdesjardins-bead-${version}.tgz`,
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
    `<PackageReference Include="Bead.Transport.WebSockets" Version="${version}" />`
  );
  expect(project).not.toContain('Google.Protobuf');
  expect(readFileSync(join(csharp, 'nuget.config'), 'utf8')).toContain(
    '<package pattern="Bead.*" />'
  );

  const cargo = readFileSync(join(rust, 'Cargo.toml'), 'utf8');

  expect(cargo).toContain(`edition = "${RUST_VERSIONS.edition}"`);
  expect(cargo).toContain(`rust-version = "${RUST_VERSIONS.rustVersion}"`);
  expect(cargo).toContain(`tag = "v${version}", features = ["websocket"] }`);
  expect(cargo).toContain(
    `tokio = { version = "${RUST_VERSIONS.tokio}", features = ["rt-multi-thread", "signal"] }`
  );
  expect(cargo).not.toContain('[lints]');
});

// ── The contract ──────────────────────────────────────────────────────────────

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

  const earlier = `${readFileSync(join(donor, 'gen', 'demo', 'v1', 'demo_bead.ts'), 'utf8')}// an earlier run's\n`;
  const folder = folderOf();

  await initProject('demo', { folder, version });
  mkdirSync(join(folder, 'gen', 'demo', 'v1'), { recursive: true });
  writeFileSync(join(folder, 'gen', 'demo', 'v1', 'demo_bead.ts'), earlier);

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
  expect(readFileSync(join(folder, 'gen', 'demo', 'v1', 'demo_bead.ts'), 'utf8')).toBe(
    readFileSync(join(donor, 'gen', 'demo', 'v1', 'demo_bead.ts'), 'utf8')
  );
  expect(existsSync(join(folder, 'src', 'main.ts'))).toBe(true);
  expect(readdirSync(join(folder, '.beadc'))).toEqual(['include']);
});

test("refuses Rust with AMQP, naming the support matrix's row", () => {
  const folder = folderOf();
  const run = beadc(['init', 'demo', '--language', 'rust', '--server', 'websocket,amqp'], folder);

  expect(run.status).toBe(2);
  expect(run.stderr).toContain("Rust's AMQP 1.0 binding");
  expect(readdirSync(folder)).toEqual([]);

  // * every other kind but websocket is ahead, and a gateway with it
  for (const args of [
    ['--language', 'typescript', '--server', 'http'],
    ['--language', 'csharp', '--client', 'mqtt'],
    ['--language', 'typescript', '--server', 'websocket', '--gateway'],
  ]) {
    const ahead = beadc(['init', 'demo', ...args], folder);

    expect(ahead.status, args.join(' ')).toBe(2);
    expect(ahead.stderr, args.join(' ')).toContain('(WIRING_KIND_AHEAD)');
  }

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
      'gen/** text eol=lf linguist-generated=true',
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
