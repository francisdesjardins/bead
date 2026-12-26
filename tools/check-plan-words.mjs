#!/usr/bin/env node
// The documents say what holds without pointing at what git does not keep (decision 0009): a
// clone's own plan, its items and boxes, its scratch folders, the queue of an agent it runs. A
// record, the spec or a guide that names one sends its reader to a file they cannot open.
//
//   node tools/check-plan-words.mjs             every Markdown file git lists under docs/ and spec/
//   node tools/check-plan-words.mjs <file…>     those files alone
//
// Each of WORDS is read over the whole file, code spans and fenced blocks included, so a path in
// backquotes fails as plain prose would. What it does not reach: a plan's word it does not list,
// and a sentence that tells the past without one.
//
// Exit 1 on a word found, with its file, its line and the reason its entry gives.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const ROOT = resolve(import.meta.dirname, '..');

/** Each word a document must not hold, with what it points at. */
export const WORDS = Object.freeze([
  { pattern: /\bm\d{1,3}\b/g, reason: "a plan item's number, as m16" },
  { pattern: /\bplan items?\b/gi, reason: "a plan's item" },
  { pattern: /\bthe plan\b/gi, reason: "the clone's plan, which git does not keep" },
  { pattern: /\bplan (?:lines?|box(?:es)?)\b/gi, reason: "a plan's line or box" },
  { pattern: /\bstop condition\b/gi, reason: "a plan's stop condition" },
  { pattern: /\bplan\.md\b/g, reason: "the clone's plan file" },
  { pattern: /\.claude\/local\b/g, reason: 'what a clone keeps for itself' },
  { pattern: /_scratch\b/g, reason: 'a scratch folder outside the repository' },
  { pattern: /\bhandoff\//g, reason: "an agent's hand-off folder" },
  {
    pattern: /\b(?:evidence|probes|proofs|revised?|tenth|verify)\//g,
    reason: "a round's folder of proofs, outside the repository",
  },
  { pattern: /[\w-]+\.(?:jsonl|out\.txt)\b/g, reason: "a probe's output, outside the repository" },
  { pattern: /\bverified\.md\b/g, reason: "a round's verdicts, outside the repository" },
  { pattern: /\bCodex\b/g, reason: "an agent's queue" },
]);

/** Every word of WORDS `text` holds, each as `file:line: "word", reason`. */
export const problemsOf = (text, file) => {
  const problems = [];

  text.split('\n').forEach((line, index) => {
    for (const { pattern, reason } of WORDS) {
      for (const match of line.matchAll(pattern)) {
        problems.push(`${file}:${index + 1}: "${match[0]}", ${reason}`);
      }
    }
  });

  return problems;
};

/** The Markdown files git lists under docs/ and spec/. */
export const filesOf = (root = ROOT) => {
  const listed = execFileSync('git', ['ls-files', '-z', '--', 'docs/*.md', 'spec/*.md'], {
    cwd: root,
    encoding: 'utf8',
  });

  return listed.split('\0').filter((file) => {
    return file !== '';
  });
};

if (import.meta.main) {
  const given = process.argv.slice(2);
  const files = given.length > 0 ? given : filesOf();
  const problems = files.flatMap((file) => {
    return problemsOf(readFileSync(resolve(ROOT, file), 'utf8'), file);
  });

  for (const problem of problems) {
    console.error(problem);
  }
  process.exit(problems.length > 0 ? 1 : 0);
}
