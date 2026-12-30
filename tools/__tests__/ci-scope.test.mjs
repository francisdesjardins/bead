import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';
import { describe, test } from 'node:test';

import {
  AREAS,
  areasOf,
  closureOf,
  dotnetProjectsOf,
  ENVIRONMENTS,
  GENERATORS,
  linesOf,
  LOCAL,
  modeOf,
  NEEDS,
  PARTS,
  patternOf,
  reachOf,
  ROOT,
  RULES,
  ruleOf,
  rulesOf,
  runSteps,
  QUIET_TAIL,
  stepsOf,
  verdictOf,
} from '../ci-scope.mjs';

// ── ci.yml ─────────────────────────────────────────────────────────────────────

// each job of ci.yml: its id, the jobs it needs and its `if:`, read from the file's own layout
const jobsOf = (text) => {
  const body = text.slice(text.indexOf('\njobs:\n'));
  const jobs = new Map();
  const headers = [...body.matchAll(/^ {2}([a-z][a-z0-9-]*):\n/gm)];
  headers.forEach((header, index) => {
    const end = index + 1 < headers.length ? headers[index + 1].index : body.length;
    const block = body.slice(header.index, end);
    const needs = /^ {4}needs:\s*(\[[^\]]*\]|[^\n]+)/m.exec(block);
    const condition = /^ {4}if: (.+)$/m.exec(block);
    jobs.set(header[1], {
      body: block,
      needs: needs
        ? needs[1]
            .replace(/[[\]]/g, '')
            .split(',')
            .map((each) => {
              return each.trim();
            })
            .filter(Boolean)
        : [],
      if: condition ? condition[1].trim() : undefined,
    });
  });
  return jobs;
};

const CI = jobsOf(readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8'));

describe('ci.yml', () => {
  test('a job reaches its Node tools and the files they import', () => {
    for (const [job, { body }] of CI) {
      const area = PARTS[job]?.area ?? job;
      if (!AREAS.includes(area)) {
        continue;
      }
      const scripts = [...body.matchAll(/\bnode (?:\.\.\/)*((?:site|tools)\/[\w-]+\.mjs)\b/gu)].map(
        ([, file]) => {
          const path = [file, 'builder/' + file, 'implementations/rust/' + file].find(
            (candidate) => {
              return existsSync(join(ROOT, candidate));
            }
          );
          assert.ok(path, job + ': ' + file);
          return path;
        }
      );
      if (area === 'site') {
        scripts.push('site/check.mjs', 'site/layout.mjs');
      }
      if (area === 'init') {
        const { scripts: packageScripts } = JSON.parse(
          readFileSync(join(ROOT, 'implementations/typescript/package.json'), 'utf8')
        );
        const prepack = /^node \.\.\/\.\.\/(tools\/[\w-]+\.mjs)$/u.exec(packageScripts.prepack);
        assert.ok(prepack, 'the TypeScript tarball prepack command');
        scripts.push(prepack[1]);
      }
      const files = new Set(scripts);
      for (const path of files) {
        assert.ok(areasOf([path]).includes(area), job + ': ' + path);
        const source = readFileSync(join(ROOT, path), 'utf8');
        for (const [, child] of source.matchAll(
          /^(?:import .*?from |\} from |import )['"](\.{1,2}\/[^'"]+)['"]/gmu
        )) {
          files.add(posix.join(posix.dirname(path), child));
        }
      }
    }
  });

  test('the spec job runs each generator as a step of its own, in their order', () => {
    // ! a generator on a continuation line folds into the step above it, and runs as its argument
    const steps = CI.get('spec')
      .body.split(/^ {6}- /m)
      .slice(1)
      .filter((step) => {
        return step.includes('spec/generators/make_');
      })
      .map((step) => {
        return step.trim();
      });
    assert.deepEqual(
      steps,
      GENERATORS.map((name) => {
        return `run: python spec/generators/make_${name}.py`;
      })
    );
  });

  test('its jobs are the areas, their parts, the scope and CI ok, each way', () => {
    assert.deepEqual(
      [...CI.keys()].sort(),
      [...AREAS, ...Object.keys(PARTS), 'scope', 'ci-ok'].sort()
    );
  });

  test('each scoped job needs the scope and runs when its area is in it, and commits runs always', () => {
    for (const area of AREAS) {
      const job = CI.get(area);
      if (area === 'commits') {
        assert.deepEqual(job.needs, [], area);
        assert.equal(job.if, undefined, area);
        continue;
      }
      assert.ok(job.needs.includes('scope'), area);
      assert.equal(job.if, `contains(fromJSON(needs.scope.outputs.areas), '${area}')`, area);
    }
  });

  test('the jobs an area needs are the jobs its job needs', () => {
    for (const area of AREAS) {
      const needed = CI.get(area).needs.filter((job) => {
        return job !== 'scope';
      });
      assert.deepEqual(needed.sort(), [...(NEEDS[area] || [])].sort(), area);
    }
  });

  test('each part runs when its area is in the scope, and needs what it is given, within its area', () => {
    for (const [job, part] of Object.entries(PARTS)) {
      assert.ok(AREAS.includes(part.area), job);
      assert.ok(CI.get(job).needs.includes('scope'), job);
      assert.equal(
        CI.get(job).if,
        `contains(fromJSON(needs.scope.outputs.areas), '${part.area}')`,
        job
      );
      const needed = CI.get(job).needs.filter((each) => {
        return each !== 'scope';
      });
      assert.deepEqual(needed.sort(), [...part.needs].sort(), job);
      for (const each of part.needs) {
        assert.ok(closureOf([part.area]).includes(each), `${job} needs ${each}`);
      }
    }
  });

  test('each area whose job asks for the interop asks for it on the local list, and the Rust suite runs without it', () => {
    const asking = AREAS.filter((area) => {
      return /^ {6}BEAD_INTEROP_REQUIRED: 1$/m.test(CI.get(area).body);
    });
    assert.ok(asking.includes('interop-rust'));
    assert.deepEqual(
      Object.keys(ENVIRONMENTS).filter((area) => {
        return ENVIRONMENTS[area].BEAD_INTEROP_REQUIRED === '1';
      }),
      asking
    );
    assert.ok(Object.hasOwn(ENVIRONMENTS.rust, 'BEAD_INTEROP_REQUIRED'));
    assert.equal(ENVIRONMENTS.rust.BEAD_INTEROP_REQUIRED, undefined);
  });

  test('CI ok needs every job and runs always', () => {
    const ok = CI.get('ci-ok');
    assert.deepEqual(ok.needs.sort(), [...AREAS, ...Object.keys(PARTS), 'scope'].sort());
    assert.equal(ok.if, 'always()');
  });
});

describe('running the local commands', () => {
  test('prints each command before running it, in order, in its folder under the root', () => {
    const steps = [
      { area: 'commits', folder: '.', command: 'node tools/check-commits.mjs {base}..{head}' },
      {
        area: 'typescript',
        folder: 'implementations/typescript',
        command: 'yarn test --grep "a test"',
        note: 'the environment comes from the caller',
      },
      { area: 'builder', folder: 'builder', command: "tool --pattern '*.txt'" },
      { area: 'builder', folder: '.', command: 'node tools/check-links.mjs' },
    ];
    const lines = [];
    const calls = [];
    const code = runSteps(steps, {
      base: 'base',
      head: 'head',
      log: (line) => {
        lines.push(line);
      },
      spawn: (shell, args, options) => {
        assert.equal(lines.at(-1), args[1]);
        assert.equal(shell, process.platform === 'win32' ? 'bash' : '/bin/sh');
        assert.equal(args[0], '-c');
        assert.equal(options.env, process.env);
        assert.equal(options.stdio, 'inherit');
        calls.push({ command: args[1], cwd: options.cwd });
        return { status: 0 };
      },
    });
    assert.equal(code, 0);
    assert.deepEqual(lines, linesOf(steps, 'base', 'head'));
    assert.deepEqual(calls, [
      { command: 'node tools/check-commits.mjs base..head', cwd: ROOT },
      {
        command: 'yarn test --grep "a test"',
        cwd: resolve(ROOT, 'implementations/typescript'),
      },
      { command: "tool --pattern '*.txt'", cwd: resolve(ROOT, 'builder') },
      { command: 'node tools/check-links.mjs', cwd: ROOT },
    ]);
  });

  test("gives each area's commands its own environment over the caller's, a variable set or unset, and says so under its heading", () => {
    const steps = [
      { area: 'dotnet', env: { BEAD_ASKED: '1' } },
      { area: 'rust', env: { BEAD_ASKED: undefined } },
      { area: 'site' },
    ].map((each) => {
      return { ...each, folder: '.', command: "node -p '`asked ${process.env.BEAD_ASKED}`'" };
    });
    const lines = [];
    const heard = [];
    process.env.BEAD_ASKED = 'by the caller';
    try {
      runSteps(steps, {
        log: (line) => {
          lines.push(line);
        },
        spawn: (shell, args, options) => {
          heard.push(execFileSync(shell, args, { env: options.env, encoding: 'utf8' }).trim());
          return { status: 0 };
        },
      });
    } finally {
      delete process.env.BEAD_ASKED;
    }
    assert.deepEqual(heard, ['asked 1', 'asked undefined', 'asked by the caller']);
    assert.deepEqual(
      lines.filter((line) => {
        return line.startsWith('#');
      }),
      [
        '# dotnet',
        '# BEAD_ASKED=1 in the environment of its commands',
        '# rust',
        '# BEAD_ASKED unset in the environment of its commands',
        '# site',
      ]
    );
  });

  test('stops at the first failed command, names it and returns its exit code', () => {
    const steps = ['first', 'second', 'third'].map((command) => {
      return { area: 'commits', folder: '.', command };
    });
    const lines = [];
    const errors = [];
    const commands = [];
    assert.equal(
      runSteps(steps, {
        log: (line) => {
          lines.push(line);
        },
        error: (line) => {
          errors.push(line);
        },
        spawn: (_shell, args) => {
          commands.push(args[1]);
          return { status: args[1] === 'second' ? 17 : 0 };
        },
      }),
      17
    );
    assert.deepEqual(commands, ['first', 'second']);
    assert.deepEqual(lines, ['# commits', 'first', 'second']);
    assert.deepEqual(errors, ['ci-scope: second failed (exit 17)']);
  });

  test('a command that cannot start or ends by a signal fails and names the reason', () => {
    for (const result of [
      { status: null, error: new Error('shell unavailable') },
      { status: null, signal: 'SIGTERM' },
    ]) {
      const errors = [];
      assert.equal(
        runSteps([{ area: 'commits', folder: '.', command: 'check' }], {
          log: () => {},
          error: (line) => {
            errors.push(line);
          },
          spawn: () => {
            return result;
          },
        }),
        1
      );
      assert.deepEqual(errors, [
        `ci-scope: check failed (${result.error?.message ?? result.signal})`,
      ]);
    }
  });

  test('quiet, holds what each command prints, says one passed with its time, and shows the end of one that failed', () => {
    const steps = ['first', 'second'].map((command) => {
      return { area: 'commits', folder: '.', command };
    });
    const printed = Array.from({ length: QUIET_TAIL + 2 }, (_, at) => {
      return `line ${at}`;
    });
    const lines = [];
    const errors = [];
    const calls = [];
    let clock = 0;
    assert.equal(
      runSteps(steps, {
        quiet: true,
        now: () => {
          clock += 1500;
          return clock;
        },
        log: (line) => {
          lines.push(line);
        },
        error: (line) => {
          errors.push(line);
        },
        spawn: (_shell, args, options) => {
          calls.push({ command: args[1], stdio: options.stdio, maxBuffer: options.maxBuffer });
          return args[1].endsWith('second')
            ? { status: 3, stdout: `${printed.join('\n')}\n` }
            : { status: 0, stdout: 'held\n' };
        },
      }),
      3
    );
    assert.deepEqual(calls, [
      { command: 'exec 2>&1; first', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: Infinity },
      { command: 'exec 2>&1; second', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: Infinity },
    ]);
    assert.deepEqual(lines, [
      '# commits',
      'first',
      '  passed in 2 s',
      'second',
      '  … 2 lines before these left out',
      printed.slice(2).join('\n'),
    ]);
    assert.deepEqual(errors, ['ci-scope: second failed (exit 3)']);
  });

  test('runs the same selection as --local for --gates, --all and their combination', () => {
    const paths = ['implementations/dotnet/tests/Bead.Core.Tests/A.cs'];
    for (const options of [{}, { gates: true }, { all: true }, { all: true, gates: true }]) {
      const steps = stepsOf(options.all ? AREAS : areasOf(paths), paths, options);
      const commands = [];
      const lines = [];
      assert.equal(
        runSteps(steps, {
          log: (line) => {
            lines.push(line);
          },
          spawn: (_shell, args) => {
            commands.push(args[1]);
            return { status: 0 };
          },
        }),
        0
      );
      assert.deepEqual(lines, linesOf(steps, 'origin/develop'));
      assert.deepEqual(
        commands,
        steps
          .filter((each) => {
            return !each.skip;
          })
          .map(({ command }) => {
            return command.replace('{base}', 'origin/develop').replace('{head}', 'HEAD');
          })
      );
    }
  });
});

// ── The rules ──────────────────────────────────────────────────────────────────

// a path under each rule, and the areas its rule names
const CASES = [
  ['tools/ci-scope.mjs', AREAS],
  ['.gitattributes', AREAS],
  ['docs/decisions/0001-the-envelope-sits-at-fixed-offsets.md', ['commits']],
  ['.github/workflows/drift.yml', ['commits']],
  ['.github/workflows/packages.yml', ['commits']],
  ['tools/pack-typescript.mjs', ['commits', 'typescript', 'init']],
  ['README.md', ['commits', 'typescript']],
  ['spec/README.md', ['commits', 'spec']],
  ['tools/twins.tsv', ['commits']],
  ['tools/wire-names.tsv', ['commits', 'typescript', 'dotnet', 'rust']],
  ['tools/check-versions.mjs', ['commits', 'spec']],
  ['tools/coverage-floors.json', ['commits', 'typescript', 'dotnet', 'rust']],
  ['tools/__tests__/check-a11y.test.mjs', ['commits', 'typescript']],
  ['tools/broker-fixture.mjs', ['commits', 'mqtt', 'amqp', 'builder', 'init']],
  ['tools/mqtt-broker.mjs', ['commits', 'mqtt', 'amqp', 'builder', 'init']],
  ['tools/amqp-broker.mjs', ['commits', 'amqp', 'builder']],
  ['tools/free-port.mjs', ['commits', 'mqtt', 'builder', 'examples', 'init']],
  ['tools/__tests__/free-port.test.mjs', ['commits', 'mqtt', 'builder', 'examples', 'init']],
  ['docs/guides/cookbook-realtime.md', ['commits', 'typescript', 'dotnet', 'rust']],
  ['docs/guides/getting-started.md', ['commits', 'typescript', 'dotnet']],
  ['docs/guides/first-service.md', ['commits', 'typescript']],
  ['tools/check-transcoding.mjs', ['commits', 'builder']],
  ['tools/cargo-lock-align.mjs', ['commits', 'rust']],
  ['tools/check-examples.mjs', ['commits', 'examples']],
  ['tools/hello-external.mjs', ['commits', 'examples']],
  ['tools/__tests__/check-init.test.mjs', ['commits', 'init']],
  ['tools/init-rows.json', ['commits', 'init']],
  ['tools/protobuf-conformance/runner.json', ['commits', 'spec', 'protobuf-conformance']],
  ['tools/protovalidate-differential.mjs', ['commits', 'protovalidate-differential']],
  [
    'tools/fetch-pinned.mjs',
    [
      'commits',
      'spec',
      'builder',
      'typescript',
      'mqtt',
      'examples',
      'init',
      'protobuf-conformance',
      'protovalidate-differential',
      'rust',
    ],
  ],
  ['spec/vectors.json', AREAS],
  ['site/__tests__/deploy.test.mjs', ['commits', 'site']],
  ['site/src/content.fr.html', ['commits', 'typescript', 'site']],
  ['implementations/typescript/tools/fuzz/package.json', ['typescript']],
  ['implementations/typescript/tools/fuzz/yarn.lock', ['commits']],
  ['implementations/typescript/tools/fuzz/.yarnrc.yml', ['commits']],
  ['implementations/typescript/tools/fuzz/envelope.ts', ['typescript']],
  ['builder/tools/fuzz/package.json', ['builder']],
  ['builder/tools/fuzz/yarn.lock', ['commits']],
  ['builder/tools/fuzz/.yarnrc.yml', ['commits']],
  ['builder/tools/fuzz/blueprint.ts', ['builder']],
  ['builder/test/golden/typescript/keyword-wiring/bead_wiring.ts', ['builder', 'typescript']],
  ['builder/test/golden/csharp/InteropBead.cs', ['builder', 'dotnet']],
  ['builder/test/golden/rust/lib.rs', ['builder', 'rust']],
  [
    'builder/protoc.json',
    [
      'spec',
      'builder',
      'typescript',
      'mqtt',
      'examples',
      'init',
      'protobuf-conformance',
      'protovalidate-differential',
      'rust',
    ],
  ],
  ['builder/protoc-gen-buffa.json', ['builder', 'examples', 'init', 'protovalidate-differential']],
  ['builder/wrappers/beadc.sh', ['builder', 'examples']],
  [
    'builder/src/cli.ts',
    [
      'spec',
      'builder',
      'typescript',
      'mqtt',
      'examples',
      'init',
      'protobuf-conformance',
      'protovalidate-differential',
    ],
  ],
  [
    'builder/src/init/init.ts',
    [
      'spec',
      'builder',
      'typescript',
      'mqtt',
      'examples',
      'init',
      'protobuf-conformance',
      'protovalidate-differential',
    ],
  ],
  [
    'builder/src/targets/rust/wiring.ts',
    [
      'spec',
      'builder',
      'typescript',
      'mqtt',
      'examples',
      'init',
      'protobuf-conformance',
      'protovalidate-differential',
    ],
  ],
  ['builder/Dockerfile', ['builder']],
  ['beadc.yaml', ['commits', 'builder']],
  ['examples/hello/rust/src/main.rs', ['examples', 'builder', 'rust']],
  [
    'docs/guides/contracts/office/proto/office/v1/office.proto',
    ['commits', 'typescript', 'dotnet', 'rust', 'examples'],
  ],
  ['tools/__tests__/guide-contracts.test.mjs', ['commits']],
  ['examples/hello/beadc.yaml', ['examples', 'builder']],
  ['tools/hello-pairs.mjs', ['commits', 'examples']],
  ['tools/hello-transcript.txt', ['commits', 'examples']],
  ['implementations/typescript/demo/highlight.ts', ['typescript', 'mqtt', 'site']],
  ['implementations/typescript/README.md', ['commits', 'typescript', 'examples']],
  [
    'implementations/typescript/demo/proto/demo/v1/sign_up.proto',
    ['typescript', 'mqtt', 'builder'],
  ],
  [
    'implementations/typescript/demo/generated/demo/v1/sign_up_bead.ts',
    ['typescript', 'mqtt', 'builder'],
  ],
  ['implementations/typescript/skin/mascot.js', ['typescript', 'mqtt']],
  [
    'implementations/typescript/tools/protobuf-conformance/testee.ts',
    ['typescript', 'protobuf-conformance'],
  ],
  [
    'implementations/typescript/tools/protovalidate-differential/testee.ts',
    ['typescript', 'protovalidate-differential'],
  ],
  ['implementations/typescript/tools/hello-external/buf.gen.yaml', ['typescript', 'examples']],
  ['implementations/typescript/tsconfig.json', ['typescript']],
  ['implementations/typescript/.oxfmtrc.json', ['commits', 'typescript', 'examples']],
  [
    'implementations/typescript/src/__tests__/interop.test.ts',
    [
      'spec',
      'typescript',
      'dotnet',
      'interop-rust',
      'mqtt',
      'amqp',
      'builder',
      'examples',
      'init',
      'protobuf-conformance',
      'protovalidate-differential',
    ],
  ],
  [
    'implementations/typescript/src/router/router.ts',
    [
      'spec',
      'typescript',
      'dotnet',
      'interop-rust',
      'mqtt',
      'amqp',
      'builder',
      'examples',
      'init',
      'protobuf-conformance',
      'protovalidate-differential',
    ],
  ],
  ['implementations/dotnet/tools/Bead.ProtobufConformance/Program.cs', ['protobuf-conformance']],
  [
    'implementations/dotnet/tools/Bead.ProtovalidateDifferential/Program.cs',
    ['protovalidate-differential'],
  ],
  ['implementations/dotnet/tools/Hello.External/packages.lock.json', ['examples']],
  ['implementations/dotnet/README.md', ['commits', 'dotnet']],
  ['implementations/dotnet/tools/Bead.Benchmarks/Program.cs', ['dotnet']],
  [
    'implementations/dotnet/tests/Shared/Vectors.cs',
    ['spec', 'dotnet', 'interop-rust', 'mqtt', 'amqp'],
  ],
  [
    'implementations/dotnet/tests/Bead.Transport.Mqtt.Tests/MqttFixture.cs',
    ['spec', 'dotnet', 'mqtt'],
  ],
  [
    'implementations/dotnet/tests/Bead.Transport.Amqp.Tests/AmqpFixture.cs',
    ['spec', 'dotnet', 'amqp'],
  ],
  [
    'implementations/dotnet/tests/Bead.Protobuf.Tests/Generated/Probe.cs',
    ['spec', 'dotnet', 'builder'],
  ],
  ['implementations/dotnet/tests/Bead.Core.Tests/EnvelopeTests.cs', ['spec', 'dotnet']],
  [
    'implementations/dotnet/src/Bead.Core/Envelope/Envelope.cs',
    [
      'spec',
      'dotnet',
      'interop-rust',
      'mqtt',
      'amqp',
      'builder',
      'examples',
      'init',
      'protobuf-conformance',
      'protovalidate-differential',
    ],
  ],
  ['implementations/rust/README.md', ['commits', 'rust']],
  ['implementations/rust/tools/protobuf-conformance/src/main.rs', ['rust', 'protobuf-conformance']],
  [
    'implementations/rust/tools/protovalidate-differential/src/main.rs',
    ['rust', 'protovalidate-differential'],
  ],
  ['implementations/rust/tools/hello-external/build.rs', ['rust', 'examples']],
  ['implementations/rust/crates/bead-house/src/lib.rs', ['rust']],
  [
    'implementations/rust/crates/bead/src/envelope.rs',
    [
      'spec',
      'rust',
      'interop-rust',
      'mqtt',
      'builder',
      'examples',
      'init',
      'protobuf-conformance',
      'protovalidate-differential',
    ],
  ],
];

describe('the rules', () => {
  test('the Hello README reaches the Rust job', () => {
    assert.ok(areasOf(['examples/hello/README.md']).includes('rust'));
  });

  test('each path reaches the areas of its rule', () => {
    for (const [path, areas] of CASES) {
      assert.deepEqual([...reachOf(path)].sort(), [...areas].sort(), path);
    }
  });

  test('each rule has a case', () => {
    const covered = new Set(
      CASES.flatMap(([path]) => {
        return rulesOf(path);
      })
    );
    for (const rule of RULES) {
      assert.ok(
        [...covered].some((each) => {
          return each && each.why === rule.why;
        }),
        rule.why
      );
    }
  });

  test('each rule names areas of ci.yml alone', () => {
    for (const rule of RULES) {
      for (const area of rule.areas) {
        assert.ok(AREAS.includes(area), `${rule.why}: ${area}`);
      }
    }
  });

  test('every path git lists falls under a rule, so that a new folder is placed before it lands', () => {
    const paths = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' })
      .split('\0')
      .filter(Boolean);
    const unruled = paths.filter((path) => {
      return !ruleOf(path);
    });
    assert.deepEqual(unruled, []);
  });

  test('a shared path or one no rule names runs every job', () => {
    for (const path of [
      'spec/spec.md',
      'tools/ci-scope.mjs',
      '.github/workflows/ci.yml',
      '.github/actions/setup/action.yml',
      'tools/a-new-tool.mjs',
      'a-new-folder/file.txt',
      'package.json',
    ]) {
      assert.deepEqual(areasOf([path]), AREAS, path);
    }
  });

  test('a change of the documents alone runs the commits job alone', () => {
    assert.deepEqual(
      areasOf([
        'CHANGELOG.md',
        'CLAUDE.md',
        'docs/building.md',
        'docs/decisions/README.md',
        'docs/guides/installing.md',
        'docs/maintaining.md',
      ]),
      ['commits']
    );
  });

  test('the documents another job reads run that job too', () => {
    assert.deepEqual(areasOf(['docs/support.md']), ['spec', 'commits']);
    assert.deepEqual(areasOf(['spec/README.md']), ['spec', 'commits']);
    assert.deepEqual(areasOf(['implementations/typescript/README.md']), [
      'playwright',
      'typescript',
      'examples',
      'commits',
    ]);
  });

  test('each README with TypeScript blocks reaches the TypeScript job', () => {
    for (const path of [
      'README.md',
      'builder/README.md',
      'examples/hello/README.md',
      'implementations/typescript/README.md',
    ]) {
      assert.ok(areasOf([path]).includes('typescript'), path);
    }
  });

  test('the fuzz locks run commits alone, their manifests keep their own checks, and a runtime stays in scope', () => {
    const paths = [
      'implementations/typescript/tools/fuzz/package.json',
      'implementations/typescript/tools/fuzz/yarn.lock',
      'builder/tools/fuzz/package.json',
      'builder/tools/fuzz/yarn.lock',
    ];
    assert.deepEqual(areasOf([paths[1], paths[3]]), ['commits']);
    assert.deepEqual(areasOf(paths), ['playwright', 'typescript', 'builder', 'commits']);
    const runtime = 'implementations/typescript/src/router/router.ts';
    assert.deepEqual(areasOf([...paths, runtime]), areasOf([runtime]));
  });

  test('each README with C# blocks reaches the .NET job', () => {
    for (const path of [
      'builder/README.md',
      'examples/hello/README.md',
      'implementations/dotnet/README.md',
    ]) {
      assert.ok(areasOf([path]).includes('dotnet'), path);
    }
  });

  test('--explain reads a file list and prints each path, its areas and its reason', () => {
    const paths = [
      'implementations/typescript/tools/fuzz/package.json',
      'implementations/typescript/tools/fuzz/yarn.lock',
      'builder/tools/fuzz/package.json',
      'builder/tools/fuzz/yarn.lock',
    ];
    const output = execFileSync(process.execPath, ['tools/ci-scope.mjs', '--explain', ...paths], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    assert.deepEqual(output.trimEnd().split(/\r?\n/u), [
      `${paths[0]}\ttypescript\tthe TypeScript fuzz targets and their package scope, which the TypeScript job checks`,
      `${paths[1]}\tcommits\tthe JavaScript fuzz installs belong to fuzz.yml; commits scans their lockfiles`,
      `${paths[2]}\tbuilder\tthe builder's fuzz target and its package scope, which the builder job checks`,
      `${paths[3]}\tcommits\tthe JavaScript fuzz installs belong to fuzz.yml; commits scans their lockfiles`,
    ]);
  });

  test('--explain names an unruled path as reaching every area', () => {
    const output = execFileSync(
      process.execPath,
      ['tools/ci-scope.mjs', '--explain', 'a-new-folder/file.txt'],
      { cwd: ROOT, encoding: 'utf8' }
    );
    assert.equal(
      output.trimEnd(),
      `a-new-folder/file.txt\t${AREAS.join(' ')}\tno rule: every area`
    );
  });

  test('a fuzz target keeps the job that type-checks it, without the runtime jobs', () => {
    assert.deepEqual(areasOf(['implementations/typescript/tools/fuzz/envelope.ts']), [
      'playwright',
      'typescript',
      'commits',
    ]);
    assert.deepEqual(areasOf(['builder/tools/fuzz/blueprint.ts']), ['builder', 'commits']);
    assert.deepEqual(
      areasOf([
        'implementations/typescript/tools/fuzz/package.json',
        'implementations/typescript/tools/fuzz/envelope.ts',
        'builder/tools/fuzz/yarn.lock',
        'builder/tools/fuzz/blueprint.ts',
      ]),
      ['playwright', 'typescript', 'builder', 'commits']
    );
  });

  test('--explain requires paths and accepts no other mode', () => {
    for (const args of [[], ['--all', 'builder/tools/fuzz/yarn.lock']]) {
      assert.throws(
        () => {
          execFileSync(process.execPath, ['tools/ci-scope.mjs', '--explain', ...args], {
            cwd: ROOT,
            stdio: 'pipe',
          });
        },
        { status: 1 }
      );
    }
  });

  test("the mascot's merge runs neither the Rust side, the builder, the examples nor the conformance jobs", () => {
    assert.deepEqual(
      areasOf([
        'CHANGELOG.md',
        'implementations/dotnet/tests/Bead.Transport.WebSockets.Tests/WebSocketTransportServerTests.cs',
        'implementations/typescript/demo/page.ts',
        'implementations/typescript/devtools/panel.ts',
        'implementations/typescript/playwright.devtools.config.ts',
        'implementations/typescript/skin/mascot.js',
        'implementations/typescript/tsconfig.json',
        'site/__tests__/build.test.mjs',
        'site/build.mjs',
        'site/dist/index.html',
        'tools/twins.tsv',
      ]),
      ['spec', 'playwright', 'typescript', 'dotnet', 'mqtt', 'commits', 'site']
    );
  });
});

// ── Patterns ───────────────────────────────────────────────────────────────────

describe('patternOf', () => {
  test('`**` crosses folders, `*` stays in one, `{a,b}` is either', () => {
    assert.ok(patternOf('spec/**').test('spec/schemas/a.json'));
    assert.ok(!patternOf('spec/**').test('specs/a.json'));
    assert.ok(patternOf('tools/*.tsv').test('tools/twins.tsv'));
    assert.ok(!patternOf('tools/*.tsv').test('tools/fuzz/twins.tsv'));
    assert.ok(
      patternOf('tools/{,__tests__/}fuzz.{mjs,test.mjs}').test('tools/__tests__/fuzz.test.mjs')
    );
    assert.ok(patternOf('tools/{,__tests__/}fuzz.{mjs,test.mjs}').test('tools/fuzz.mjs'));
    assert.ok(!patternOf('tools/{,__tests__/}fuzz.{mjs,test.mjs}').test('tools/fuzzy.mjs'));
    assert.ok(patternOf('a/**/b.txt').test('a/b.txt'));
    assert.ok(patternOf('a/**/b.txt').test('a/x/y/b.txt'));
    assert.ok(!patternOf('a.b').test('axb'));
  });
});

// ── Areas ──────────────────────────────────────────────────────────────────────

describe('closureOf', () => {
  test('an area brings the jobs it needs, and commits always', () => {
    assert.deepEqual(closureOf(['interop-rust']), [
      'playwright',
      'rust',
      'interop-rust',
      'commits',
    ]);
    assert.deepEqual(closureOf(['site']), ['playwright', 'commits', 'site']);
    assert.deepEqual(closureOf([]), ['commits']);
  });

  test('every area of a closure has what it needs in it', () => {
    for (const area of AREAS) {
      const closure = closureOf([area]);
      for (const needed of NEEDS[area] || []) {
        assert.ok(closure.includes(needed), `${area} needs ${needed}`);
      }
    }
  });
});

// ── CI ─────────────────────────────────────────────────────────────────────────

describe('modeOf', () => {
  test('a feature branch against develop, a pull request into develop against its base', () => {
    assert.deepEqual(
      modeOf({ GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/feature/test-scope' }),
      {
        base: 'origin/develop',
      }
    );
    assert.deepEqual(
      modeOf({
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_REF: 'refs/pull/7/merge',
        GITHUB_HEAD_REF: 'dependabot/npm/x',
        GITHUB_BASE_REF: 'develop',
        BASE_SHA: 'abc',
      }),
      { base: 'abc' }
    );
  });

  test('develop, main, a release, a hotfix, a tag, a run by hand and any other branch run everything', () => {
    for (const env of [
      { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/develop' },
      { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' },
      { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/release/0.18.0' },
      { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/hotfix/0.17.1' },
      { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/tags/v0.17.0' },
      { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/dependabot/npm/x' },
      { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/feature/x' },
      {
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_HEAD_REF: 'release/0.18.0',
        GITHUB_BASE_REF: 'main',
        BASE_SHA: 'abc',
      },
      {
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_HEAD_REF: 'hotfix/0.17.1',
        GITHUB_BASE_REF: 'develop',
        BASE_SHA: 'a',
      },
      {
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_HEAD_REF: 'feature/x',
        GITHUB_BASE_REF: 'develop',
      },
    ]) {
      assert.ok(modeOf(env).all, JSON.stringify(env));
    }
  });
});

describe('verdictOf', () => {
  const ran = (result) => {
    return { result, outputs: {} };
  };

  test('passes where every job in scope succeeded and every other was skipped', () => {
    assert.deepEqual(
      verdictOf(
        {
          scope: ran('success'),
          commits: ran('success'),
          typescript: ran('success'),
          rust: ran('skipped'),
        },
        ['typescript', 'commits']
      ),
      []
    );
  });

  test('fails on a job in scope skipped because the job it needs failed', () => {
    assert.deepEqual(
      verdictOf(
        {
          scope: ran('success'),
          commits: ran('success'),
          rust: ran('failure'),
          'interop-rust': ran('skipped'),
        },
        ['rust', 'interop-rust', 'commits']
      ),
      ['rust: failure, in scope', 'interop-rust: skipped, in scope']
    );
  });

  test('fails on a job in scope cancelled, and on a job out of scope that ran', () => {
    assert.deepEqual(
      verdictOf({ scope: ran('success'), commits: ran('cancelled'), site: ran('success') }, [
        'commits',
      ]),
      ['commits: cancelled, in scope', 'site: success, out of scope, where it is skipped']
    );
  });

  test("reads a part's result against its area's scope", () => {
    assert.deepEqual(
      verdictOf(
        {
          scope: ran('success'),
          commits: ran('success'),
          typescript: ran('success'),
          'typescript-apps': ran('success'),
          'typescript-coverage': ran('success'),
        },
        ['typescript', 'commits']
      ),
      []
    );
    assert.deepEqual(
      verdictOf(
        {
          scope: ran('success'),
          commits: ran('success'),
          typescript: ran('skipped'),
          'typescript-apps': ran('skipped'),
          'typescript-coverage': ran('skipped'),
        },
        ['commits']
      ),
      []
    );
  });

  test('fails on a part in scope that failed or was skipped, and on one out of scope that ran', () => {
    assert.deepEqual(
      verdictOf(
        {
          scope: ran('success'),
          commits: ran('success'),
          typescript: ran('failure'),
          'typescript-apps': ran('failure'),
          'typescript-coverage': ran('skipped'),
        },
        ['typescript', 'commits']
      ),
      [
        'typescript: failure, in scope',
        'typescript-apps: failure, in scope',
        'typescript-coverage: skipped, in scope',
      ]
    );
    assert.deepEqual(
      verdictOf(
        {
          scope: ran('success'),
          commits: ran('success'),
          typescript: ran('skipped'),
          'typescript-apps': ran('success'),
        },
        ['commits']
      ),
      ['typescript-apps: success, out of scope, where it is skipped']
    );
  });

  test('fails when the scope failed, whatever the jobs did', () => {
    assert.deepEqual(
      verdictOf({ scope: ran('failure'), commits: ran('success'), rust: ran('skipped') }, []),
      ["scope: failure, so no job's scope is known"]
    );
  });
});

// ── Local ──────────────────────────────────────────────────────────────────────

describe('the local commands', () => {
  test('the C# browser step excludes the Rust server, whose binary belongs to the Rust interop job', () => {
    const steps = stepsOf(['dotnet'], ['tools/ci-scope.mjs']);
    const browser = steps.filter((each) => {
      return each.command.startsWith('yarn test:browser');
    });
    assert.deepEqual(
      browser.map((each) => {
        return each.command;
      }),
      ['yarn test:browser --grep-invert "the Rust server"']
    );
  });

  test('the Rust interop browser step follows the binary build and follows CI', () => {
    const steps = stepsOf(closureOf(['interop-rust']), ['tools/ci-scope.mjs']);
    const build = steps.findIndex((each) => {
      return each.command === 'cargo build -p francisdesjardins-bead-interop-server --locked';
    });
    const browser = steps.findIndex((each) => {
      return each.area === 'interop-rust' && each.command === 'yarn test:browser';
    });
    assert.ok(build >= 0);
    assert.ok(browser > build);
    assert.ok(CI.get('interop-rust').body.includes('run: $YARN test:browser'));
    assert.ok(
      !stepsOf(['interop-rust'], [], { gates: true }).some((each) => {
        return each.command.startsWith('yarn test:browser');
      })
    );
  });

  test('the added prerequisites follow the commands CI runs before their consumers', () => {
    for (const [area, commands] of [
      [
        'examples',
        [
          'node ../../builder/src/cli.ts generate --check',
          'node ../../builder/src/cli.ts generate',
          'git diff --exit-code -- .',
          '$YARN check',
        ],
      ],
      [
        'protobuf-conformance',
        [
          'node tools/protobuf-conformance.mjs csharp',
          'dotnet format Bead.ProtobufConformance.csproj --verify-no-changes --exclude Generated',
          'node tools/protobuf-conformance.mjs rust',
          'cargo fmt --check',
        ],
      ],
      [
        'protovalidate-differential',
        [
          'node tools/protovalidate-differential.mjs csharp',
          'dotnet format Bead.ProtovalidateDifferential.csproj --verify-no-changes --exclude Generated',
          'node tools/protovalidate-differential.mjs rust',
          'cargo fmt --check',
        ],
      ],
      ['mqtt', ['$YARN devtools:build', '$YARN playground:build:file', '$YARN test:devtools']],
    ]) {
      let at = 0;
      for (const command of commands) {
        const found = CI.get(area).body.indexOf(command, at);
        assert.ok(found >= at, `${area}: ${command}`);
        at = found + command.length;
      }
    }
  });

  test('hello generates its ignored includes and checks its tracked output before its consumers', () => {
    for (const platform of ['linux', 'darwin', 'win32']) {
      for (const gates of [false, true]) {
        const steps = stepsOf(['examples'], [], { platform, gates });
        assert.deepEqual(
          steps.slice(1, 5).map(({ folder, command }) => {
            return { folder, command };
          }),
          [
            { folder: 'examples/hello', command: 'node ../../builder/src/cli.ts generate --check' },
            { folder: 'examples/hello', command: 'node ../../tools/check-unchanged.mjs --take .' },
            { folder: 'examples/hello', command: 'node ../../builder/src/cli.ts generate' },
            { folder: 'examples/hello', command: 'node ../../tools/check-unchanged.mjs .' },
          ]
        );
        assert.equal(steps[5].command, 'yarn install --immutable');
        const ci = CI.get('examples').body;
        const buf = ['buf lint', 'buf format --diff --exit-code'];
        assert.deepEqual(
          steps.slice(6, 8).map(({ command }) => {
            return command.replace('node ../../builder/node_modules/@bufbuild/buf/bin/', '');
          }),
          buf
        );
        for (const command of buf) {
          const at = ci.indexOf('../../builder/node_modules/.bin/' + command);
          assert.ok(at > ci.indexOf('node ../../builder/src/cli.ts generate\n'));
          assert.ok(at < ci.indexOf('run: $YARN check'));
        }
        assert.equal(steps[8].command, 'yarn check');
      }
    }
  });

  for (const [side, command] of [
    ['typescript', 'yarn build'],
    ['dotnet', 'dotnet build'],
    ['rust', 'cargo clippy --all-targets --locked'],
    ['rust', 'cargo build --locked'],
  ]) {
    test(`hello's ${command} precedes the pairs that play both message modes`, () => {
      const ciCommand = command.replaceAll('yarn ', '$YARN ');
      const body = CI.get('examples').body;
      const built = body.indexOf(`run: ${ciCommand}\n`);
      assert.ok(built >= 0);
      assert.ok(body.indexOf('run: node tools/hello-external.mjs pairs\n') > built);
      for (const platform of ['linux', 'darwin', 'win32']) {
        const steps = stepsOf(['examples'], [], { platform });
        const at = steps.findIndex((each) => {
          return each.folder === `examples/hello/${side}` && each.command === command;
        });
        assert.ok(at > 0);
        assert.equal(steps.at(-1).command, 'node tools/hello-external.mjs pairs');
        assert.equal(steps[at].skip, undefined);
        assert.ok(
          stepsOf(['examples'], [], { platform, gates: true }).some((each) => {
            return each.command === command;
          })
        );
      }
    });
  }

  test("the external halves build after hello's own and before the pairs, under --gates too", () => {
    const body = CI.get('examples').body;
    const installed = body.lastIndexOf('run: $YARN install --immutable\n');
    const built = body.indexOf('run: node tools/hello-external.mjs build\n');
    assert.ok(installed > body.indexOf('run: cargo build --locked\n'));
    assert.ok(built > installed);
    assert.ok(body.indexOf('run: node tools/hello-external.mjs pairs\n') > built);
    for (const platform of ['linux', 'darwin', 'win32']) {
      for (const gates of [false, true]) {
        const steps = stepsOf(['examples'], [], { platform, gates });
        const at = steps.findIndex((each) => {
          return each.command === 'node tools/hello-external.mjs build';
        });
        const own = steps.findLastIndex((each) => {
          return each.folder.startsWith('examples/hello');
        });
        assert.ok(own >= 0);
        assert.ok(at > own);
        assert.equal(steps[at].folder, '.');
        assert.equal(steps[at].skip, undefined);
        assert.equal(steps[at - 1].folder, 'implementations/typescript');
        assert.equal(steps[at - 1].command, 'yarn install --immutable');
        assert.deepEqual(
          steps.slice(at + 1).map((each) => {
            return each.command;
          }),
          gates ? [] : ['node tools/hello-external.mjs pairs']
        );
      }
    }
  });

  for (const [area, folder, project] of [
    ['protobuf-conformance', 'Bead.ProtobufConformance', 'protobuf-conformance'],
    ['protovalidate-differential', 'Bead.ProtovalidateDifferential', 'protovalidate-differential'],
  ]) {
    test(`${area} generates the C# format's input under --gates too`, () => {
      for (const platform of ['linux', 'darwin']) {
        for (const gates of [false, true]) {
          const steps = stepsOf([area], [], { platform, gates });
          const at = steps.findIndex((each) => {
            return each.folder === `implementations/dotnet/tools/${folder}`;
          });
          assert.ok(at > 0);
          assert.equal(steps[at - 1].command, `node tools/${project}.mjs csharp`);
          assert.equal(steps[at - 1].folder, '.');
          assert.equal(
            steps[at].command,
            `dotnet format ${folder}.csproj --verify-no-changes --exclude Generated`
          );
          assert.equal(steps[at - 1].skip, undefined);
          assert.equal(steps[at].skip, undefined);
        }
      }
    });

    test(`${area} generates the Rust format's input under --gates too`, () => {
      for (const platform of ['linux', 'darwin']) {
        for (const gates of [false, true]) {
          const steps = stepsOf([area], [], { platform, gates });
          const at = steps.findIndex((each) => {
            return each.folder === `implementations/rust/tools/${project}`;
          });
          assert.ok(at > 0);
          assert.equal(steps[at - 1].command, `node tools/${project}.mjs rust`);
          assert.equal(steps[at - 1].folder, '.');
          assert.equal(steps[at].command, 'cargo fmt --check');
          assert.equal(steps[at - 1].skip, undefined);
          assert.equal(steps[at].skip, undefined);
        }
      }
    });
  }

  test('Windows leaves the protobuf suites and their formats to CI, naming why without running them', () => {
    for (const gates of [false, true]) {
      const steps = stepsOf(['protobuf-conformance'], [], { platform: 'win32', gates });
      const commands = [];
      const lines = [];
      assert.equal(
        runSteps(steps, {
          log: (line) => {
            lines.push(line);
          },
          spawn: (_shell, args) => {
            commands.push(args[1]);
            return { status: 0 };
          },
        }),
        0
      );
      assert.deepEqual(lines, linesOf(steps, 'origin/develop'));
      assert.deepEqual(commands, gates ? [] : ['node tools/protobuf-conformance.mjs differential']);
      const skipped = steps.filter((each) => {
        return each.skip;
      });
      assert.equal(skipped.length, gates ? 4 : 5);
      for (const each of skipped) {
        assert.ok(
          lines.includes(
            `# left to CI: ${each.command} (the protobuf conformance runner has no Windows binary)`
          )
        );
      }
    }
  });

  test('Windows runs the protovalidate generators before both formats', () => {
    for (const gates of [false, true]) {
      const commands = stepsOf(['protovalidate-differential'], [], { platform: 'win32', gates })
        .filter((each) => {
          return !each.skip;
        })
        .map((each) => {
          return each.command;
        });
      assert.deepEqual(commands.slice(-4), [
        'node tools/protovalidate-differential.mjs csharp',
        'dotnet format Bead.ProtovalidateDifferential.csproj --verify-no-changes --exclude Generated',
        'node tools/protovalidate-differential.mjs rust',
        'cargo fmt --check',
      ]);
    }
  });

  test('the MQTT job alone builds the extension and playground before their page tests', () => {
    const paths = ['tools/mqtt-broker.mjs'];
    assert.ok(!areasOf(paths).includes('typescript'));
    for (const platform of ['linux', 'darwin', 'win32']) {
      const steps = stepsOf(areasOf(paths), paths, { platform });
      const at = steps.findIndex((each) => {
        return each.command.includes('run -- yarn test:devtools');
      });
      assert.ok(at >= 2);
      assert.deepEqual(
        steps.slice(at - 2, at).map(({ area, folder, command }) => {
          return { area, folder, command };
        }),
        ['yarn devtools:build', 'yarn playground:build:file'].map((command) => {
          return { area: 'mqtt', folder: 'implementations/typescript', command };
        })
      );
    }
    assert.ok(
      !stepsOf(['mqtt'], paths, { gates: true }).some((each) => {
        return each.command.endsWith(':build') || each.command.endsWith(':build:file');
      })
    );
  });

  test('the accessibility pages reach Node through the shell as relative URL references', () => {
    const step = LOCAL.typescript.find((each) => {
      return each.command.startsWith('node tools/check-a11y.mjs ');
    });
    assert.ok(step);
    const command = step.command.replace(
      'node tools/check-a11y.mjs',
      `node -e 'process.stdout.write(JSON.stringify(process.argv.slice(1)))' --`
    );
    const args = JSON.parse(
      execFileSync(process.platform === 'win32' ? 'bash' : '/bin/sh', ['-c', command], {
        cwd: ROOT,
        encoding: 'utf8',
      })
    );
    assert.deepEqual(args.slice(0, 2), ['--serve', 'site/out']);
    assert.deepEqual(
      args.slice(2).map((page) => {
        return new URL(page, 'http://127.0.0.1/').href;
      }),
      [
        '/',
        '/?lng=fr',
        '/privacy/',
        '/privacy/?lng=fr',
        '/nowhere',
        '/playground/',
        '/playground/#calls',
        '/playground/#rules',
        '/playground/#openapi',
        '/playground/#server',
        '/playground/#code',
        '/playground/#packages',
      ].map((page) => {
        return `http://127.0.0.1${page}`;
      })
    );
  });

  test('each area has its commands, playwright none', () => {
    for (const area of AREAS) {
      assert.ok(Array.isArray(LOCAL[area]), area);
      assert.equal(LOCAL[area].length === 0, area === 'playwright', area);
    }
  });

  test("a change of the documents alone asks the commits job's steps alone", () => {
    const paths = ['docs/maintaining.md'];
    const steps = stepsOf(areasOf(paths), paths);
    assert.deepEqual(
      [
        ...new Set(
          steps.map((each) => {
            return each.area;
          })
        ),
      ],
      ['commits']
    );
    assert.ok(
      steps.some((each) => {
        return each.command === 'node tools/check-format.mjs';
      })
    );
  });

  test('the demo alone leaves out the unit suite, which the runtime asks', () => {
    const has = (paths) => {
      return stepsOf(areasOf(paths), paths).some((each) => {
        return each.command.startsWith('yarn test:coverage');
      });
    };
    assert.equal(has(['implementations/typescript/demo/page.ts']), false);
    assert.equal(has(['implementations/typescript/src/router/router.ts']), true);
  });

  test('the C# side narrows to the test projects that changed, and is whole otherwise', () => {
    assert.deepEqual(
      dotnetProjectsOf(['implementations/dotnet/tests/Bead.Core.Tests/A.cs', 'site/build.mjs']),
      ['Bead.Core.Tests']
    );
    assert.equal(dotnetProjectsOf(['implementations/dotnet/tests/Shared/Vectors.cs']), undefined);
    assert.equal(
      dotnetProjectsOf(['implementations/dotnet/src/Bead.Core/Envelope/Envelope.cs']),
      undefined
    );
    assert.equal(dotnetProjectsOf(['implementations/typescript/src/router/router.ts']), undefined);
    const paths = ['implementations/dotnet/tests/Bead.Core.Tests/A.cs'];
    const commands = stepsOf(['dotnet'], paths).map((each) => {
      return each.command;
    });
    assert.ok(commands.includes('dotnet test --project tests/Bead.Core.Tests'));
    assert.ok(
      !commands.some((each) => {
        return each.includes('Bead.slnx');
      })
    );
    const interop = ['implementations/dotnet/tests/Bead.Interop.Tests/A.cs'];
    assert.ok(
      stepsOf(['dotnet'], interop).some((each) => {
        return (
          each.command ===
          'dotnet test --project tests/Bead.Interop.Tests --filter-not-trait "server=Rust"'
        );
      })
    );
  });

  test('--gates leaves out the whole suites, --all keeps every command', () => {
    const paths = ['implementations/rust/crates/bead/src/envelope.rs'];
    const gates = stepsOf(areasOf(paths), paths, { gates: true });
    assert.ok(
      gates.every((each) => {
        return !each.suite;
      })
    );
    const all = stepsOf(AREAS, [], { all: true });
    assert.equal(
      all.length,
      AREAS.reduce((count, area) => {
        return count + LOCAL[area].length;
      }, 0)
    );
  });

  test('the lines run from the root in bash and PowerShell alike: a folder entered and left, no variable before a command', () => {
    const lines = linesOf(
      [
        { area: 'commits', folder: '.', command: 'node tools/check-commits.mjs {base}..{head}' },
        {
          area: 'typescript',
          folder: 'implementations/typescript',
          command: 'yarn check',
          note: 'a note',
        },
        { area: 'builder', folder: 'builder', command: 'yarn check' },
      ],
      'origin/develop'
    );
    assert.deepEqual(lines, [
      '# commits',
      'node tools/check-commits.mjs origin/develop..HEAD',
      '# typescript',
      'cd implementations/typescript',
      '# a note',
      'yarn check',
      'cd ../..',
      '# builder',
      'cd builder',
      'yarn check',
      'cd ..',
    ]);
    const every = linesOf(stepsOf(AREAS, [], { all: true }), 'origin/develop');
    assert.ok(
      every.every((line) => {
        return !/^[A-Z_]+=/.test(line);
      })
    );
  });
});
