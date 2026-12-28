import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  brokenOf,
  candidatesOf,
  draw,
  factorsOf,
  isServed,
  pairsOf,
  readInput,
  runsOf,
  uncoveredOf,
} from '../init-rows.mjs';

// ── Fixture ───────────────────────────────────────────────────────────────────

const INPUT = readInput();

const numbersOf = (rows) => {
  return rows.map((_, index) => {
    return index + 1;
  });
};

const row = (fields) => {
  return {
    language: 'typescript',
    side: 'both',
    transports: ['websocket'],
    layout: 'file',
    gateway: 'no',
    contract: 'A',
    subset: 'all',
    ...fields,
  };
};

// ── The draw ──────────────────────────────────────────────────────────────────

describe('the draw', () => {
  test('draws the committed rows, the seeds first, each with its step', () => {
    const rows = draw(INPUT);

    assert.deepEqual(rows, INPUT.rows);
    assert.equal(rows.length, 14);
    INPUT.seeds.forEach((seed, index) => {
      assert.deepEqual({ ...rows[index], step: undefined }, { ...seed, step: undefined });
    });
    assert.deepEqual(
      rows.flatMap((each, index) => {
        return each.step === 4 ? [index + 1] : [];
      }),
      [1, 2, 3]
    );
  });

  test('draws a Rust row whose only client transport is MQTT', () => {
    assert.deepEqual(draw(INPUT).at(-1), {
      language: 'rust',
      side: 'both',
      transports: ['mqtt'],
      layout: 'procedure',
      gateway: 'no',
      contract: 'A',
      subset: 'all',
      step: 6,
    });
  });

  test("covers every pair of two factors' levels a valid row holds", () => {
    assert.deepEqual(uncoveredOf(draw(INPUT), INPUT), []);
    assert.ok(uncoveredOf(INPUT.seeds, INPUT).length > 0);
  });

  test('serves every client alone, on its contract, by a row that holds a server', () => {
    const rows = draw(INPUT);

    for (const each of rows) {
      assert.ok(isServed(each, rows), JSON.stringify(each));
    }
  });

  test('refuses a set that leaves a client alone unserved', () => {
    const clients = {
      ...INPUT,
      factors: { ...INPUT.factors, side: ['client'] },
      seeds: [],
      required: [],
      steps: {},
    };

    assert.throws(() => {
      return draw(clients);
    }, /a client alone, is served by no row/u);
  });

  test('refuses a row without its step', () => {
    assert.throws(() => {
      return draw({ ...INPUT, steps: { 4: [1, 2, 3] } });
    }, /row 4 has no step/u);
  });
});

// ── The constraints ───────────────────────────────────────────────────────────

describe('the constraints', () => {
  test('a valid row breaks nothing; each broken constraint is named by its reason', () => {
    assert.deepEqual(brokenOf(row({}), INPUT), []);
    assert.deepEqual(
      brokenOf(row({ language: 'rust', transports: ['websocket', 'amqp'] }), INPUT),
      ['the Rust side has no AMQP 1.0 binding']
    );
    assert.deepEqual(brokenOf(row({ side: 'client', gateway: 'no', subset: 'some' }), INPUT), [
      'a client takes no gateway',
    ]);
    assert.deepEqual(brokenOf(row({ gateway: 'none' }), INPUT), [
      'a row that holds a server serves a gateway or not',
    ]);
    assert.deepEqual(brokenOf(row({ side: 'client', gateway: 'none' }), INPUT), [
      'a client alone passes --procedure',
    ]);
    assert.deepEqual(
      brokenOf(
        row({ side: 'client', gateway: 'none', subset: 'some', layout: 'procedure' }),
        INPUT
      ),
      [
        'a layout counts only where a resolver file is written: a client alone on A, which has no command, takes file',
      ]
    );
    assert.deepEqual(brokenOf(row({ transports: [] }), INPUT), ['a row holds a transport']);
    assert.deepEqual(brokenOf(row({ layout: 'folder' }), INPUT), [
      'layout: folder is no level of file, procedure',
    ]);
  });

  test('every candidate is valid, and each row drawn is a candidate', () => {
    const candidates = candidatesOf(INPUT);

    assert.ok(candidates.length > 0);
    for (const each of candidates) {
      assert.deepEqual(brokenOf(each, INPUT), [], JSON.stringify(each));
    }
    assert.ok(
      !candidates.some((each) => {
        return each.language === 'rust' && each.transports.includes('amqp');
      })
    );
    const texts = new Set(
      candidates.map((each) => {
        return JSON.stringify(each);
      })
    );

    for (const { step, ...each } of draw(INPUT)) {
      assert.ok(texts.has(JSON.stringify(each)), `${JSON.stringify(each)}, step ${String(step)}`);
    }
  });

  test("a pair names two factors' levels, a transport kind by whether it is held", () => {
    const pairs = pairsOf(row({}), INPUT);

    assert.equal(pairs.length, (factorsOf(INPUT).length * (factorsOf(INPUT).length - 1)) / 2);
    assert.equal(factorsOf(INPUT).length, 10);
    assert.ok(pairs.includes('language=typescript, side=both'));
    assert.ok(pairs.includes('websocket=true, amqp=false'));
    assert.ok(pairs.includes('contract=A, subset=all'));
  });
});

// ── The runs ──────────────────────────────────────────────────────────────────

describe('the runs', () => {
  test('43 runs over the fourteen rows, 24 of them across languages, 9 at step 4', () => {
    const rows = draw(INPUT);
    const runs = runsOf(rows, numbersOf(rows));

    assert.equal(runs.length, 43);
    assert.equal(
      runs.filter(({ client, server }) => {
        return rows[client - 1].language !== rows[server - 1].language;
      }).length,
      24
    );
    assert.deepEqual(runsOf(rows.slice(0, 3), [1, 2, 3]).length, 9);
  });

  test('a client runs against a server on its contract over each transport both hold, itself among them', () => {
    const rows = [
      row({ transports: ['websocket', 'http'] }),
      row({ side: 'server', transports: ['http'] }),
      row({ side: 'client', gateway: 'none', subset: 'some', transports: ['http'] }),
      row({ side: 'server', contract: 'B' }),
    ];

    assert.deepEqual(runsOf(rows, [1, 2, 3, 4]), [
      { client: 1, server: 1, transport: 'websocket' },
      { client: 1, server: 1, transport: 'http' },
      { client: 1, server: 2, transport: 'http' },
      { client: 3, server: 1, transport: 'http' },
      { client: 3, server: 2, transport: 'http' },
    ]);
  });
});
