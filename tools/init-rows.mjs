#!/usr/bin/env node
// The rows of CI's `init` job, the projects `beadc init` writes there (decision 0058): a 2-way
// covering set (NIST SP 800-142, "Practical Combinatorial Testing"), drawn from the input of
// `tools/init-rows.json` by AETG's greedy pass. A row holds one level of each factor, and of each
// transport kind whether it holds it, the kinds standing as factors of two levels each. A row is
// valid under each of the input's constraints. The seeds come first, the projects of the first
// step; then, while a pair of two factors' levels that a valid row holds is uncovered, the valid
// row that covers the most of them, a client alone not yet served counting half a pair less, the
// first in the input's order on a tie. A client alone is served when each of its transports is held,
// on its contract, by a row that holds a server; a set that leaves one unserved is refused. Each row
// takes the step that lands it, from the input's `steps`. Required rows outside the draw come
// after it, so a shape that pairwise coverage does not demand keeps the numbers of the drawn rows.
//
//   node tools/init-rows.mjs           writes the rows drawn into tools/init-rows.json
//   node tools/init-rows.mjs --check   exits 1 where the committed rows are not the ones drawn
//
// `tools/check-init.mjs --rows` holds the committed rows to the covering property itself. Node
// alone, no dependency; the file written is laid out by the TypeScript side's formatter where it is
// installed, as tools/check-format.mjs holds it.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { join, resolve } from 'node:path';

export const ROOT = resolve(import.meta.dirname, '..');
export const ROWS_FILE = 'tools/init-rows.json';

// ── Input ──────────────────────────────────────────────────────────────────────

export const readInput = (root = ROOT) => {
  return JSON.parse(readFileSync(join(root, ROWS_FILE), 'utf8'));
};

// the transport kinds, each a factor of two levels: held or not
const kindsOf = (input) => {
  return input.factors.transports;
};

// the factors pairs are counted over, in the input's order, the transports standing as one factor
// a kind
export const factorsOf = (input) => {
  return Object.keys(input.factors).flatMap((factor) => {
    return factor === 'transports' ? kindsOf(input) : [factor];
  });
};

// a row's level of a factor: a kind's is whether the row holds it
const levelOf = (row, factor, input) => {
  return kindsOf(input).includes(factor) ? row.transports.includes(factor) : row[factor];
};

// whether a row holds each level a condition names: a factor's level among those it lists, each
// transport kind it lists held
const matches = (row, condition) => {
  return Object.entries(condition).every(([factor, wanted]) => {
    const levels = [wanted].flat();

    return factor === 'transports'
      ? levels.every((kind) => {
          return row.transports.includes(kind);
        })
      : levels.includes(row[factor]);
  });
};

// what a row breaks, in words: a level outside its factor, no transport, a constraint's reason
export const brokenOf = (row, input) => {
  const broken = [];

  for (const [factor, levels] of Object.entries(input.factors)) {
    if (factor === 'transports') {
      if (row.transports.length === 0) {
        broken.push('a row holds a transport');
      }
      for (const kind of row.transports) {
        if (!levels.includes(kind)) {
          broken.push(`transports: ${kind} is no kind of ${levels.join(', ')}`);
        }
      }
    } else if (!levels.includes(row[factor])) {
      broken.push(`${factor}: ${String(row[factor])} is no level of ${levels.join(', ')}`);
    }
  }
  for (const constraint of input.constraints) {
    const holds = constraint.never
      ? !matches(row, constraint.never)
      : !matches(row, constraint.when) || matches(row, constraint.only);

    if (!holds) {
      broken.push(constraint.why);
    }
  }

  return broken;
};

// every valid row, in the input's order: each factor's levels in turn, the last the fastest, a set
// of transports by the bits of the kinds' order, the first kind the lowest
export const candidatesOf = (input) => {
  const kinds = kindsOf(input);
  let rows = [{}];

  for (const [factor, levels] of Object.entries(input.factors)) {
    const values =
      factor === 'transports'
        ? Array.from({ length: 2 ** kinds.length - 1 }, (_, index) => {
            return kinds.filter((_kind, bit) => {
              return ((index + 1) >> bit) & 1;
            });
          })
        : levels;

    rows = rows.flatMap((row) => {
      return values.map((value) => {
        return { ...row, [factor]: value };
      });
    });
  }

  return rows.filter((row) => {
    return brokenOf(row, input).length === 0;
  });
};

// ── Pairs ──────────────────────────────────────────────────────────────────────

// a pair's key: two factors' levels, in the factors' order
const keyOf = (first, firstLevel, second, secondLevel) => {
  return `${first}=${String(firstLevel)}, ${second}=${String(secondLevel)}`;
};

// the pairs a row covers, each by its key
export const pairsOf = (row, input) => {
  const factors = factorsOf(input);
  const keys = [];

  factors.forEach((first, index) => {
    for (const second of factors.slice(index + 1)) {
      keys.push(keyOf(first, levelOf(row, first, input), second, levelOf(row, second, input)));
    }
  });

  return keys;
};

// the pairs some valid row covers and none of `rows` does, in the candidates' order
export const uncoveredOf = (rows, input) => {
  const covered = new Set(
    rows.flatMap((row) => {
      return pairsOf(row, input);
    })
  );

  return [
    ...new Set(
      candidatesOf(input).flatMap((row) => {
        return pairsOf(row, input);
      })
    ),
  ].filter((key) => {
    return !covered.has(key);
  });
};

// whether a client alone is served: each of its transports held, on its contract, by a row that
// holds a server; a row that holds a server is served by itself
export const isServed = (row, rows) => {
  return (
    row.side !== 'client' ||
    row.transports.every((kind) => {
      return rows.some((each) => {
        return (
          each.side !== 'client' && each.contract === row.contract && each.transports.includes(kind)
        );
      });
    })
  );
};

// ── Draw ───────────────────────────────────────────────────────────────────────

// a row as the file writes it: its factors in the input's order
const rowOf = (row, input) => {
  return Object.fromEntries(
    Object.keys(input.factors).map((factor) => {
      return [factor, row[factor]];
    })
  );
};

// the rows AETG's greedy pass draws, each with its step, or a refusal naming what stops it
export const draw = (input) => {
  const candidates = candidatesOf(input);
  const left = new Set(
    candidates.flatMap((row) => {
      return pairsOf(row, input);
    })
  );
  const picked = input.seeds.map((seed) => {
    return rowOf(seed, input);
  });

  for (const seed of picked) {
    const broken = brokenOf(seed, input);

    if (broken.length > 0) {
      throw new Error(`a seed breaks ${broken.join('; ')}`);
    }
    for (const key of pairsOf(seed, input)) {
      left.delete(key);
    }
  }
  while (left.size > 0) {
    let best;
    let gain = -1;

    for (const row of candidates) {
      const covers = pairsOf(row, input).filter((key) => {
        return left.has(key);
      }).length;
      const each = covers - (isServed(row, picked) ? 0 : 0.5);

      if (each > gain) {
        gain = each;
        best = row;
      }
    }
    for (const key of pairsOf(best, input)) {
      left.delete(key);
    }
    picked.push(rowOf(best, input));
  }

  for (const required of input.required ?? []) {
    const row = rowOf(required, input);
    const broken = brokenOf(row, input);

    if (broken.length > 0) {
      throw new Error(`a required row breaks ${broken.join('; ')}`);
    }
    if (
      !picked.some((each) => {
        return isDeepStrictEqual(each, row);
      })
    ) {
      picked.push(row);
    }
  }

  const unserved = picked.findIndex((row) => {
    return !isServed(row, picked);
  });

  if (unserved !== -1) {
    throw new Error(`row ${String(unserved + 1)}, a client alone, is served by no row`);
  }

  return picked.map((row, index) => {
    const number = index + 1;
    const step = Object.entries(input.steps).find(([, numbers]) => {
      return numbers.includes(number);
    });

    if (step === undefined) {
      throw new Error(`row ${String(number)} has no step in the input's steps`);
    }

    return { ...row, step: Number(step[0]) };
  });
};

// ── Runs ───────────────────────────────────────────────────────────────────────

// the runs of a set of rows: each row that holds a client against each row that holds a server on
// its contract, over each transport both hold, a row of both sides against itself among them; each
// row by its number
export const runsOf = (rows, numbers) => {
  const runs = [];

  rows.forEach((client, index) => {
    if (client.side === 'server') {
      return;
    }
    rows.forEach((server, at) => {
      if (server.side === 'client' || server.contract !== client.contract) {
        return;
      }
      for (const transport of client.transports) {
        if (server.transports.includes(transport)) {
          runs.push({ client: numbers[index], server: numbers[at], transport });
        }
      }
    });
  });

  return runs;
};

// ── Command line ───────────────────────────────────────────────────────────────

const OXFMT = 'implementations/typescript/node_modules/oxfmt/bin/oxfmt';
const OXFMT_CONFIG = 'implementations/typescript/.oxfmtrc.json';

// the file's text, laid out by the formatter where it is installed
const laidOut = (text) => {
  if (!existsSync(join(ROOT, OXFMT))) {
    console.error(`init-rows: no ${OXFMT}; the file is written unformatted`);

    return text;
  }

  const laid = spawnSync(
    process.execPath,
    [OXFMT, '-c', OXFMT_CONFIG, '--stdin-filepath', ROWS_FILE],
    { cwd: ROOT, encoding: 'utf8', input: text }
  );

  if (laid.status !== 0) {
    throw new Error(`the formatter refused ${ROWS_FILE}: ${laid.stderr}`);
  }

  return laid.stdout;
};

if (import.meta.main) {
  const input = readInput();
  const rows = draw(input);

  if (process.argv.includes('--check')) {
    if (!isDeepStrictEqual(input.rows, rows)) {
      console.error(
        `init-rows: ${ROWS_FILE}'s rows are not the ones its input draws: node tools/init-rows.mjs`
      );
      process.exit(1);
    }
    console.log(`init-rows: ${String(rows.length)} rows, the ones its input draws`);
  } else {
    writeFileSync(
      join(ROOT, ROWS_FILE),
      laidOut(`${JSON.stringify({ ...input, rows }, undefined, 2)}\n`)
    );
    console.log(`init-rows: ${String(rows.length)} rows written to ${ROWS_FILE}`);
  }
}
