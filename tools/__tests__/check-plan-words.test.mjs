import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { filesOf, problemsOf } from '../check-plan-words.mjs';

describe('check-plan-words', () => {
  test("a plan item's number fails, with its file and line", () => {
    assert.deepEqual(problemsOf('One line.\nAccepted, outside m23.', 'docs/a.md'), [
      `docs/a.md:2: "m23", a plan item's number, as m16`,
    ]);
  });

  test('the plan, its file and its folders fail, in prose or in code', () => {
    const text = [
      'The plan says so.',
      'Read `.claude/local/plan.md`.',
      'See `_scratch/round/design.md` and `handoff/report.md`.',
      'A plan item, its stop condition, a Codex queue.',
      'A plan line, a plan box; `verify/a` and `verified.md`.',
      'Measured (`tenth/cs/race`, `revise/keys.mjs`), as `linux.out.txt` and `race.jsonl` show.',
    ].join('\n');

    assert.deepEqual(
      problemsOf(text, 'spec/b.md').map((problem) => {
        return problem.split(', ')[0];
      }),
      [
        'spec/b.md:1: "The plan"',
        'spec/b.md:2: "plan.md"',
        'spec/b.md:2: ".claude/local"',
        'spec/b.md:3: "_scratch"',
        'spec/b.md:3: "handoff/"',
        'spec/b.md:4: "plan item"',
        'spec/b.md:4: "stop condition"',
        'spec/b.md:4: "Codex"',
        'spec/b.md:5: "plan line"',
        'spec/b.md:5: "plan box"',
        'spec/b.md:5: "verify/"',
        'spec/b.md:5: "verified.md"',
        'spec/b.md:6: "tenth/"',
        'spec/b.md:6: "revise/"',
        'spec/b.md:6: "linux.out.txt"',
        'spec/b.md:6: "race.jsonl"',
      ]
    );
  });

  test('what only looks like one passes', () => {
    const text = [
      'An M8 objection, a 1.4 timeout, 15m of wait, an m-dash, mqtt5 and the m.room event.',
      'Its own plan turns it on; a draft plan; the planner.',
      'Verify the line; a verified box; a plan-box drawing; a planned line.',
    ].join('\n');

    assert.deepEqual(problemsOf(text, 'docs/c.md'), []);
  });

  test('it reads the Markdown files git lists under docs/ and spec/', () => {
    const files = filesOf();

    assert.ok(
      files.some((file) => {
        return file.startsWith('docs/decisions/');
      })
    );
    assert.ok(files.includes('spec/spec.md'));
  });
});
