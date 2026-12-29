import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, test } from 'node:test';

import {
  FLOORS,
  LITERALS,
  MARKERS,
  UNTESTED_OPEN,
  cellsOf,
  poolsOf,
  problemsOf,
  shapeOf,
  skipProblemsOf,
  skipsOf,
  spansOf,
} from '../check-citations.mjs';

const ROOT = resolve(import.meta.dirname, '../..');
const SUPPORT = 'docs/support.md';

// ── Fixtures ───────────────────────────────────────────────────────────────────

// pools built in memory, each left empty but those given
const poolsWith = (given) => {
  return {
    paths: new Set(),
    titles: new Set(),
    trials: new Set(),
    templates: [],
    literals: new Map(),
    cases: new Set(),
    classes: new Map(),
    methods: new Map(),
    functions: new Set(),
    entries: new Set(),
    skips: [],
    ahead: new Set(),
    ...given,
  };
};

// the problems of a text read as a file given alone, with no floor and no list held
const problemsAlone = (text, pools) => {
  return problemsOf(text, pools, { file: 'doc.md' });
};

// the spans a text's problems name
const failedOf = (problems) => {
  return problems.map((problem) => {
    return problem.match(/: `(.*?)` \(/)[1];
  });
};

let repository;

// the matrix and the repository's pools, read once
const repositoryOf = () => {
  repository ??= {
    text: readFileSync(`${ROOT}/${SUPPORT}`, 'utf8'),
    pools: poolsOf(ROOT),
  };

  return repository;
};

// ! this file's literals are case labels of the real run: a fixture is a name no test holds, and
// a mutant or a span the matrix cites is built by replacement, never written whole, or it would
// place itself
const CREDIT = 'carries_a_transfer_under_its_routers_credit';
const CREDIX = CREDIT.replace(/t$/, 'x');
const OVER = 'over ';
const RUST_PATH = ['typescript', 'quic', '…'].join('::');

// ── spansOf ────────────────────────────────────────────────────────────────────

describe('spansOf', () => {
  test("reads a code span as CommonMark does: its backtick string, a line ending a space, one space stripped, and a table cell's escaped bar", () => {
    const text = [
      'A ``double ` tick`` span, `one',
      '  line on` the next, ` padded ` and `` ` `` and ` ` alone, an ` unclosed one.',
      '',
      '```js',
      "test('in a block', () => { return `no span`; });",
      '```',
      '',
      '| Row \\| title | `a \\| b` |',
      '| --- | --- |',
      '| Next | `c',
      'd` |',
    ].join('\r\n');
    const spans = spansOf(text);

    assert.deepEqual(
      spans.map((span) => {
        return [span.text, span.line, span.row];
      }),
      [
        ['double ` tick', 1, undefined],
        ['one line on', 1, undefined],
        ['padded', 2, undefined],
        ['`', 2, undefined],
        [' ', 2, undefined],
        ['a | b', 8, 'Row | title'],
      ]
    );
  });
});

// ── shapeOf ────────────────────────────────────────────────────────────────────

describe('shapeOf', () => {
  test("leaves out bytes, a setting or a header, a command line, a comment, a unit's number and a form with a placeholder", () => {
    const leftOut = [
      '82 A1 00',
      'connection: close',
      'panic = "abort"',
      'server=Rust',
      'node tools/check-links.mjs',
      'cargo test --workspace',
      'tools/release.mjs prepare',
      '--include-ignored',
      '// a comment',
      'spec 15.25',
      'debugging 3.5',
      'the link of <id> stopped',
    ];

    for (const span of leftOut) {
      assert.equal(shapeOf(span), undefined, span);
      assert.equal(shapeOf(span, { inParentheses: true }), undefined, span);
    }
  });

  test('holds a path, a C# class or method, a Rust function, a sentence, and what the parentheses after a file name', () => {
    const shapes = {
      'src/transport/__tests__/session-manager.test.ts': 'path',
      '…/interop.rs': 'path',
      'bead-house/surfaces/': 'path',
      'Bead.Core.Tests/RouterServerTests': 'C# class',
      RouterServerTests: 'C# class',
      A_paused_connection_closes_cleanly: 'C# method',
      'Bead.Core.Tests/RouterServerTests.Answers_…': 'C# method',
      Gauges_largestAnsweringCalls_under_its_ceiling_maximumAnsweringCalls_which_health_warns_at:
        'C# method',
      [CREDIT]: 'Rust function',
      'holds a sentence of its own: …': 'sentence',
    };

    for (const [span, shape] of Object.entries(shapes)) {
      assert.equal(shapeOf(span), shape, span);
    }
    for (const span of ['PAYLOAD_INVALID', 'HTTP_1_1_REQUIRED', RUST_PATH, 'meters']) {
      assert.equal(shapeOf(span), undefined, span);
    }
    assert.equal(shapeOf('meters', { inParentheses: true }), 'named in parentheses');

    const spans = spansOf(
      '`timers.test.ts` (`createClocks`, `meters` (`QUIC`)) and `createClocks`; `RouterTests` (`wss`\n`next`)'
    );

    assert.deepEqual(
      spans.map((span) => {
        return [span.text, span.inParentheses];
      }),
      [
        ['timers.test.ts', false],
        ['createClocks', true],
        ['meters', true],
        ['QUIC', true],
        ['createClocks', false],
        ['RouterTests', false],
        ['wss', true],
        ['next', false],
      ]
    );
  });
});

// ── poolsOf ────────────────────────────────────────────────────────────────────

describe('poolsOf', () => {
  test('fails a title one byte off', () => {
    const { text, pools } = repositoryOf();
    const lines = text.split(/\r?\n/);
    const citing = lines.flatMap((line, index) => {
      return line.includes(CREDIT) ? [index + 1] : [];
    });
    const problems = problemsOf(text.replaceAll(CREDIT, CREDIX), pools);

    assert.equal(citing.length, 2);
    assert.ok(lines[citing[0] - 1].startsWith('|'), 'a cell');
    assert.ok(!lines[citing[1] - 1].startsWith('|'), 'the prose');
    assert.deepEqual(
      problems.map((problem) => {
        return problem.split(':').slice(0, 2).join(':');
      }),
      citing.map((line) => {
        return `${SUPPORT}:${line}`;
      })
    );
    assert.match(
      problems[0],
      new RegExp(`\`${CREDIX}\` \\(Rust function\\) is no fn .*, in the row`)
    );
    assert.doesNotMatch(problems[1], /in the row/);
  });

  test('fails a file renamed', () => {
    const { text, pools } = repositoryOf();
    const renamed = [...pools.paths].map((path) => {
      return path.replace(/session-manager\.test\.ts$/, 'session-managers.test.ts');
    });
    const problems = problemsOf(text, { ...pools, paths: new Set(renamed) });

    assert.ok(problems.length > 0);
    for (const problem of problems) {
      assert.match(problem, /session-manager\.test\.ts` \(path\) is no file or folder git lists/);
    }
  });

  test('fails a test dropped that is cited by its whole name and declared once', () => {
    const { text, pools } = repositoryOf();
    const functions = new Set(pools.functions);

    functions.delete(CREDIT);
    const problems = problemsOf(text, { ...pools, functions });

    assert.deepEqual(failedOf(problems), [CREDIT, CREDIT]);
  });

  test('places every citation of the support matrix', () => {
    const { text, pools } = repositoryOf();

    assert.deepEqual(problemsOf(text, pools), []);
  });
});

// ── problemsOf ─────────────────────────────────────────────────────────────────

describe('problemsOf', () => {
  test("places a path from the repository's root, by its end, and after a leading …/", () => {
    const pools = poolsWith({
      paths: new Set([
        'implementations',
        'implementations/rust',
        'implementations/rust/crates',
        'implementations/rust/crates/bead-house',
        'implementations/rust/crates/bead-house/surfaces',
        'implementations/rust/crates/bead-house/surfaces/core.txt',
        'implementations/rust/crates/bead/tests/interop.rs',
      ]),
    });
    const text = [
      '`implementations/rust/crates/bead/tests/interop.rs`, `crates/bead/tests/interop.rs`,',
      '`interop.rs`, `…/interop.rs`, `bead-house/surfaces/`, `implementations/rust/…/core.txt`;',
      '`interops.rs`, `…/bead-house/core.txt`',
    ].join('\n');

    assert.deepEqual(problemsAlone(text, pools), [
      'doc.md:3: `interops.rs` (path) is no file or folder git lists',
      'doc.md:3: `…/bead-house/core.txt` (path) is no file or folder git lists',
    ]);
  });

  test('places a C# method in the class it names, and a class in the project it names', () => {
    const file = 'implementations/dotnet/tests/Bead.Core.Tests/Router/RouterServerTests.Telling.cs';
    const pools = poolsWith({
      classes: new Map([
        ['RouterServerTests', [file]],
        [
          'ListenerGuardTests',
          ['implementations/dotnet/tests/Bead.Core.Tests/Transport/ListenerGuardTests.cs'],
        ],
      ]),
      methods: new Map([['Tells_a_peer_its_fault', [{ file, owner: 'RouterServerTests' }]]]),
    });
    const text = [
      '`Bead.Core.Tests/RouterServerTests`, `RouterServerTests`, `Tells_a_peer_its_fault`,',
      '`RouterServerTests.Tells_a_peer_its_fault`, `Bead.Core.Tests/RouterServerTests.Tells_…`;',
      '`Bead.Transport.Http.Tests/RouterServerTests`, `ListenerGuardTests.Tells_a_peer_its_fault`,',
      '`MissingTests.Tells_a_peer_its_fault`, `Tells_a_peer_its_faults`',
    ].join('\n');

    assert.deepEqual(failedOf(problemsAlone(text, pools)), [
      'Bead.Transport.Http.Tests/RouterServerTests',
      'ListenerGuardTests.Tells_a_peer_its_fault',
      'MissingTests.Tells_a_peer_its_fault',
      'Tells_a_peer_its_faults',
    ]);
  });

  test("places a sentence by a title, an entry, a case's label or a row", () => {
    const pools = poolsWith({
      titles: new Set(['holds what a title says']),
      entries: new Set(['a conversation of the file']),
      cases: new Set(['Rust, QUIC']),
    });
    const text = [
      '| Row        | Cell                                                                       |',
      '| ---------- | -------------------------------------------------------------------------- |',
      "| A row's title | `holds what a title says`, `a conversation of the file`, `Rust, QUIC` |",
      '',
      "As `A row's title` says, and not `holds what no title says`.",
    ].join('\n');

    assert.deepEqual(problemsAlone(text, pools), [
      "doc.md:5: `holds what no title says` (sentence) is no test's title, entry of spec/*.json, case's label or row of the matrix",
    ]);
  });

  test('reads … as any run of one character or more, wherever it stands and as often as it appears', () => {
    const pools = poolsWith({ titles: new Set(["holds a part's bytes: each one, its end"]) });
    const placed = [
      "`holds a part's bytes: …`",
      '`… its end`',
      '`holds … bytes: … its end`',
      "`h… a part's … each one, …`",
    ];
    const unplaced = [
      "`holds a part's bytes: each one, its end…`",
      "`…holds a part's bytes: each one, its end`",
      '`holds a part\u2019s bytes: …`',
    ];

    assert.deepEqual(problemsAlone(placed.join(', '), pools), []);
    assert.deepEqual(failedOf(problemsAlone(unplaced.join(', '), pools)), [
      ...unplaced.map((span) => {
        return span.slice(1, -1);
      }),
    ]);
  });

  test('fills a title built at run time only with a literal of its file, an entry or …', () => {
    const file = 'implementations/typescript/src/__tests__/interop.test.ts';
    const pools = poolsWith({
      templates: [
        { parts: ['over ', ''], file },
        { parts: ['gives each token its verdict: ', ''], file: 'jwt-verifier.test.ts' },
      ],
      literals: new Map([
        [file, new Set(['HTTP', 'MQTT 5'])],
        ['jwt-verifier.test.ts', new Set()],
      ]),
      cases: new Set(['HTTP', 'MQTT 5', 'an unknown key']),
      entries: new Set(['an expired token']),
    });
    const text = [
      `\`${OVER}HTTP\`, \`${OVER}MQTT 5\`, \`${OVER}…\`, \`gives each token its verdict: an expired token\`;`,
      `\`${OVER}HTTX\`, \`gives each token its verdict: an unknown key\``,
    ].join('\n');

    assert.deepEqual(failedOf(problemsAlone(text, pools)), [
      `${OVER}HTTX`,
      'gives each token its verdict: an unknown key',
    ]);
  });

  test('fails a literal LITERALS lists that no citation holds', () => {
    const literals = Object.keys(LITERALS);
    const all = literals
      .map((literal) => {
        return `\`${literal}\``;
      })
      .join(', ');
    const holding = (problems) => {
      return problems.filter((problem) => {
        return problem.includes('LITERALS holds');
      });
    };

    assert.deepEqual(holding(problemsOf(all, poolsWith({}))), []);
    assert.deepEqual(holding(problemsOf(all.replace('`a redirect`', ''), poolsWith({}))), [
      'tools/check-citations.mjs: LITERALS holds a redirect, which docs/support.md no longer cites',
    ]);
  });

  test('fails under a floor, and holds no floor when given files', () => {
    const pools = poolsWith({ paths: new Set(['a.test.ts']) });

    assert.deepEqual(
      problemsOf('`a.test.ts`', pools).filter((problem) => {
        return problem.includes('floor');
      }),
      Object.entries(FLOORS).map(([kind, floor]) => {
        return `${SUPPORT}: placed ${kind === 'paths' ? 1 : 0} ${kind}, under its floor of ${floor}`;
      })
    );
    assert.deepEqual(problemsAlone('`a.test.ts`', pools), []);
  });
});

// ── cellsOf ────────────────────────────────────────────────────────────────────

// a matrix of the differences alone, its rows given, under a section a cell may send the reader to
const differencesWith = (rows) => {
  return [
    '## Sections',
    '',
    '## Differences',
    '',
    '| Difference | Kind | TypeScript | C# | Rust | What closing it takes, or why it stays |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows,
    '',
    '## After',
  ].join('\n');
};

// the pools a fixture's cells place by: a test file, a tool's script, and a row AHEAD holds ahead
const CELL_POOLS = poolsWith({
  paths: new Set(['a.test.ts', 'tools/run.mjs']),
  ahead: new Set(['Open']),
});

describe('cellsOf', () => {
  test('fails a language cell of the differences that places no citation and says no word of the legend, none among them', () => {
    const text = differencesWith([
      '| Placed | open | held: `a.test.ts` | a run: `tools/run.mjs csharp` | the same (see Sections) | x |',
      '| Marked | platform | Not tested | not available: no such part | no counterpart: none such | x |',
      '| Silent | platform | none | `held-nowhere.test.ts` | the same (see Nowhere) | x |',
    ]);
    const silent = problemsOf(text, CELL_POOLS)
      .filter((problem) => {
        return problem.includes('places no citation');
      })
      .map((problem) => {
        return problem.match(/the (\S+) cell of the row (\S+) /).slice(1);
      });

    assert.deepEqual(silent, [
      ['TypeScript', 'Silent'],
      ['C#', 'Silent'],
      ['Rust', 'Silent'],
    ]);
    assert.deepEqual(MARKERS, ['not tested', 'not probed', 'not available', 'no counterpart']);
  });

  test('counts a cell of an open row that places no citation, says it holds by no test or cites skipped tests alone, the Rust cell of a row AHEAD holds left out', () => {
    const text = differencesWith([
      '| Open | open | held: `a.test.ts` | held: `a.test.ts`, by reading | ahead, not available | x |',
      '| Bare | open | kept | not probed | held: `a.test.ts`; by a probe outside the suite | x |',
      '| Early | open | held: `a.test.ts` | held: `a.test.ts` | ahead: designed | x |',
      '| Platform | platform | not tested | kept | by reading | x |',
      '| Skipped | open | skipped, shown failing: `a.test.ts` (`stops a wheel`) | held: `a.test.ts` (`Turns_a_wheel`), its twin skipped, shown failing: `ATests.Stops_a_wheel` | held: `a.test.ts` | x |',
    ]);
    const pools = {
      ...CELL_POOLS,
      skips: [
        { file: 'src/a.test.ts', language: 'TypeScript', name: 'stops a wheel' },
        { file: 'src/ATests.cs', language: 'C#', name: 'Stops_a_wheel' },
      ],
    };
    const untested = cellsOf(text, pools)
      .filter((cell) => {
        return cell.isUntested;
      })
      .map((cell) => {
        return [cell.row, cell.language];
      });

    assert.deepEqual(untested, [
      ['Open', 'C#'],
      ['Bare', 'TypeScript'],
      ['Bare', 'C#'],
      ['Bare', 'Rust'],
      ['Early', 'Rust'],
      ['Skipped', 'TypeScript'],
    ]);
  });

  test("reads the rows spec/check.py's AHEAD holds ahead, each an open row of the differences", () => {
    const { text, pools } = repositoryOf();
    const open = new Set(
      cellsOf(text, pools)
        .filter((cell) => {
          return cell.kind === 'open';
        })
        .map((cell) => {
          return cell.row;
        })
    );

    assert.ok(pools.ahead.size > 0);
    for (const row of pools.ahead) {
      assert.ok(open.has(row), row);
    }
  });

  test('fails over its ceiling of untested cells in open rows, and holds at it', () => {
    const rowsOf = (count) => {
      return Array.from({ length: count }, (_, index) => {
        return `| Row ${index} | open | not tested | held: \`a.test.ts\` | held: \`a.test.ts\` | x |`;
      });
    };
    const ceiling = (count) => {
      return problemsOf(differencesWith(rowsOf(count)), CELL_POOLS).filter((problem) => {
        return problem.includes('UNTESTED_OPEN');
      });
    };

    assert.deepEqual(ceiling(UNTESTED_OPEN), []);
    assert.deepEqual(ceiling(UNTESTED_OPEN + 1), [
      `${SUPPORT}: ${UNTESTED_OPEN + 1} entries in open rows hold by no test, over UNTESTED_OPEN, ${UNTESTED_OPEN}`,
    ]);
  });

  test('counts an untested claim in the closing column once per open row', () => {
    const cited = '`a.test.ts` | `a.test.ts` | `a.test.ts`';
    const rows = Array.from({ length: UNTESTED_OPEN }, (_, index) => {
      return `| Row ${index} | open | ${cited} | A case which no test plays. |`;
    });
    rows.push(`| Platform | platform | ${cited} | A case which no test plays. |`);
    rows.push(`| Other column | open | ${cited} | A test plays the case. |`);
    const ceiling = () => {
      return problemsOf(differencesWith(rows), CELL_POOLS).filter((problem) => {
        return problem.includes('UNTESTED_OPEN');
      });
    };

    assert.deepEqual(ceiling(), []);
    rows.push(
      `| Extra | open | ${cited} | No test plays it. Nor the other case, which no test plays. |`
    );
    assert.equal(ceiling().length, 1);
  });
});

// ── The tests skipped on every run ─────────────────────────────────────────────

const TS_TEST = 'implementations/typescript/src/a/__tests__/a.test.ts';
const CS_TEST = 'implementations/dotnet/tests/Bead.Core.Tests/ATests.cs';
const RS_TEST = 'implementations/rust/crates/bead/src/a/some_tests.rs';

// what a source's skips are read as: their names and their lines
const readSkips = (path, ...lines) => {
  return skipsOf(path, lines.join('\n')).map(({ name, line }) => {
    return [name, line];
  });
};

describe('skipsOf', () => {
  test("reads a TypeScript skip with no condition, by its test's title or its group's, and no other", () => {
    assert.deepEqual(
      readSkips(
        TS_TEST,
        "test('stops a wheel', () => {",
        '  test.skip(',
        '    true,',
        "    'divergence: it turns'",
        '  );',
        '});',
        'test(`stops a ${colour} wheel`, () => {',
        '  test.fixme(true, REASON);',
        '});',
        "test.describe('the wheels', () => {",
        '  test.skip(true, REASON);',
        "  test('turns a wheel', () => {",
        "    test.skip(process.platform !== 'win32', 'Windows alone');",
        '    test.skip(isMissing, REASON);',
        '    // test.skip(true,',
        '    reader.skip(true);',
        '  });',
        "  test('oils a wheel', () => {",
        '    test.skip();',
        '  });',
        "  test('greases a wheel', () => {",
        "    test.skip('divergence: it squeaks, (still)');",
        '    test.skip(',
        '      `divergence: ${WHY}`,',
        '    );',
        '  });',
        "  test.skip('paints a wheel', () => {});",
        '  test.skip(',
        '    "trues a wheel, its rim",',
        '    { tag: TAG },',
        '    () => {}',
        '  );',
        "  test.describe.skip('the hubs', () => {});",
        '  test( // its rim',
        "    'balances a wheel', () => {",
        '    test.skip( // it wobbles',
        '      /* on every',
        '         platform */ true, REASON);',
        '    test.skip( // it wobbles',
        '      isMissing, REASON);',
        '  });',
        '});'
      ),
      [
        ['stops a wheel', 2],
        ['stops a … wheel', 8],
        ['the wheels', 11],
        ['oils a wheel', 19],
        ['greases a wheel', 22],
        ['greases a wheel', 23],
        ['paints a wheel', 27],
        ['trues a wheel, its rim', 28],
        ['the hubs', 33],
        ['balances a wheel', 36],
      ]
    );
    assert.deepEqual(readSkips('tools/__tests__/a.test.mjs', "  test.skip(true, 'x');"), []);
  });

  test('reads a C# Skip with neither SkipUnless nor SkipWhen, whatever stands beside it, by the method under it', () => {
    assert.deepEqual(
      readSkips(
        CS_TEST,
        '    [Fact(Skip = "open: a \\"quoted\\" row")]',
        '    [Trait("a", "b")]',
        '    public async Task Stops_a_wheel()',
        '    [Theory(Skip = Reason, Timeout = 5)]',
        '    public void Turns_a_wheel(int size)',
        '    [Theory]',
        '    [InlineData(1, Skip = "no such size", Traits = ["size", "1"])]',
        '    [InlineData(2, Skip = NoBroker, SkipUnless = nameof(HasBroker), Traits = ["size", "2"])]',
        '    public void Sizes_a_wheel(int size)',
        '    [Fact(DisplayName = "Skip = none")]',
        '    public void Paints_a_wheel()',
        '    [Fact(Skip = "says SkipUnless = in its text")] // for now',
        '    public static Task<int> Oils_a_wheel()',
        '    [Trait("a", "b"), FactAttribute(',
        '        Skip = "too long for one line")]',
        '    public void Greases_a_wheel()',
        '    [Fact(Skip = "a list this reader does not follow"), Slow]',
        '    public void Trues_a_wheel()',
        '    [Fact(Skip = NoBroker, SkipUnless = nameof(HasBroker))]',
        '    public void Weighs_a_wheel()',
        '    [CulturedFact(["fr-CA"], Skip = "it turns")]',
        '    public void Names_a_wheel()'
      ),
      [
        ['Stops_a_wheel', 1],
        ['Turns_a_wheel', 4],
        ['Sizes_a_wheel', 7],
        ['Oils_a_wheel', 12],
        ['Greases_a_wheel', 14],
        ['Names_a_wheel', 21],
      ]
    );
  });

  test('reads a Rust ignore, with a reason or bare, by the fn under it, and none under a cfg_attr', () => {
    assert.deepEqual(
      readSkips(
        RS_TEST,
        '#[tokio::test]',
        '#[ignore = "divergence: it turns"]',
        'async fn stops_a_wheel_by_its_own_brake() {}',
        '#[test]',
        '#[ignore]',
        '#[should_panic]',
        'fn turns_a_wheel_by_its_own_weight() {}',
        '#[cfg_attr(windows, ignore)]',
        'fn oils_a_wheel_by_its_own_hub() {}'
      ),
      [
        ['stops_a_wheel_by_its_own_brake', 2],
        ['turns_a_wheel_by_its_own_weight', 5],
      ]
    );
  });
});

describe('skipProblemsOf', () => {
  const rows = [
    "| A wheel's brake | open | skipped, shown failing: `a.test.ts` (`stops a wheel`) | its twin is skipped, shown failing: `ATests.Stops_a_wheel` | skipped, shown failing: `stops_a_wheel_by_…` | x |",
    "| A wheel's weight | platform | `a.test.ts` (`turns a wheel`, `is skipped, shown failing`), which skips no spoke | `ATests` (`Turns_a_wheel`) | not tested | x |",
  ];
  const text = differencesWith(rows);
  const FILES = { TypeScript: TS_TEST, 'C#': CS_TEST, Rust: RS_TEST };
  const skipped = (language, name, file = FILES[language]) => {
    return { file, line: 1, language, name };
  };
  const ALL = [
    skipped('TypeScript', 'stops a wheel'),
    skipped('C#', 'Stops_a_wheel'),
    skipped('Rust', 'stops_a_wheel_by_its_own_brake'),
  ];

  test("passes a skipped test its own language's cell cites in the words, whole or cut by …, its file or its class before it, a title that holds the words, and the verb alone", () => {
    assert.deepEqual(skipProblemsOf(text, ALL), []);
  });

  test("fails one no row cites, one another language's cell cites, one whose name a citation only begins, and one with no name", () => {
    for (const [language, name] of [
      ['TypeScript', 'paints a wheel'],
      ['TypeScript', 'Stops_a_wheel'],
      ['C#', 'Stops_a_wheel_twice'],
      ['Rust', undefined],
    ]) {
      const problems = skipProblemsOf(text, [...ALL, skipped(language, name)]);

      assert.equal(problems.length, 1, name);
      assert.match(problems[0], /is skipped on every run, and no \S+ cell/, name);
    }
  });

  test('fails each cell that cites one as its proof, another cell saying the words of it among them, and one of the same name in another file or class in none', () => {
    const twice = differencesWith([
      ...rows,
      "| A wheel's rim | open | `stops a wheel` | `ATests` (`Stops_a_wheel`) | not tested | x |",
    ]);
    const problems = skipProblemsOf(twice, ALL);

    assert.equal(problems.length, 2);
    assert.match(problems[0], /the TypeScript cell of the row A wheel's rim cites stops a wheel, /);
    assert.match(problems[1], /the C# cell of the row A wheel's rim cites Stops_a_wheel, /);
    for (const [language, name, file] of [
      ['TypeScript', 'turns a wheel', TS_TEST.replace('a.test.ts', 'b.test.ts')],
      ['C#', 'Turns_a_wheel', CS_TEST.replace('ATests', 'BTests')],
    ]) {
      const others = skipProblemsOf(text, [...ALL, skipped(language, name, file)]);

      assert.equal(others.length, 1, name);
      assert.match(others[0], /and no \S+ cell of the differences of \S+ cites it$/, name);
    }
  });

  test('fails one cited outside the differences, in a table or in prose', () => {
    const outside = `The brake: \`ATests\` (\`Stops_a_wheel\`).\n\n| Feature | \`stops a wheel\` |\n\n${text}`;
    const problems = skipProblemsOf(outside, ALL);

    assert.equal(problems.length, 2);
    assert.match(problems[0], /^docs\/support\.md:1: Stops_a_wheel is .* outside the differences$/);
    assert.match(problems[1], /^docs\/support\.md:3: stops a wheel is .* outside the differences$/);
  });

  test('fails one of a program the matrix has no column for, the builder or an example in any language', () => {
    for (const [path, source] of [
      ['builder/src/__tests__/a.test.ts', "test.skip('paints a wheel', () => {});"],
      ['examples/hello/dotnet/ATests.cs', '[Fact(Skip = "later")]\npublic void Paints_a_wheel()'],
      ['examples/hello/rust/src/main.rs', '#[ignore]\nfn paints_a_wheel_by_its_hub() {}'],
    ]) {
      const problems = skipProblemsOf(text, [...ALL, ...skipsOf(path, source)]);

      assert.equal(problems.length, 1, path);
      assert.match(problems[0], /has no column in docs\/support\.md/, path);
    }
  });

  test('fails a cell that says the words and cites no skipped test, each cell of a language whose files were not read among them', () => {
    assert.match(
      skipProblemsOf(text, [ALL[0], ALL[2]]).join('\n'),
      /^docs\/support\.md:\d+: the C# cell of the row A wheel's brake says "skipped, shown failing", and cites no test .* write its skip in a form/
    );
    assert.equal(skipProblemsOf(text, []).length, 3);
  });

  test('holds every test the repository skips on every run', () => {
    const { text: matrix, pools } = repositoryOf();

    assert.deepEqual(skipProblemsOf(matrix, pools.skips), []);
  });
});
