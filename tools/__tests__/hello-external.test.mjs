import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { lintFlagsOf } from '../hello-external.mjs';

// ── Fixture ───────────────────────────────────────────────────────────────────

const TOOL = fileURLToPath(new URL('../hello-external.mjs', import.meta.url));

const CARGO = `[package]
name = "hello"

[lints.rust]
unsafe_code = "forbid"

[lints.clippy]
# excepted from pedantic, and written before it
must_use_candidate = { level = "allow", priority = 1 }
unwrap_used = "deny"
pedantic = { level = "deny", priority = -1 }
`;

const RUSTDOC = `
[lints.rustdoc]
broken_intra_doc_links = "deny"
`;

// ── Lints ─────────────────────────────────────────────────────────────────────

describe("clippy's flags", () => {
  test("turns each lint of a Cargo.toml into a flag at its level, a group's before the lints that except from it", () => {
    assert.deepEqual(lintFlagsOf(CARGO), [
      '--deny=clippy::pedantic',
      '--forbid=unsafe_code',
      '--deny=clippy::unwrap_used',
      '--allow=clippy::must_use_candidate',
    ]);
  });

  test("leaves rustdoc's lints out, which clippy does not run", () => {
    assert.deepEqual(lintFlagsOf(CARGO + RUSTDOC), lintFlagsOf(CARGO));
  });
});

// ── Arguments ─────────────────────────────────────────────────────────────────

describe('the command line', () => {
  test('refuses a side it does not know with its usage, exit 2', () => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [TOOL, 'build', 'cobol'], {
      encoding: 'utf8',
    });

    assert.equal(status, 2);
    assert.equal(stdout, '');
    assert.match(stderr, /^usage: node tools\/hello-external\.mjs build /u);
  });
});
