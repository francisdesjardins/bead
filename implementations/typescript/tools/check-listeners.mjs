#!/usr/bin/env node
// ── Every listener, on an event its emitter names ────────────────────────────
// Reads each call that adds or takes off a listener, in every file `tsconfig.json` holds, through
// TypeScript 7's checker (its `unstable/sync` API, at the version the lockfile pins). A library's
// types often end their named events by one overload of any string: a name misspelled takes it, and
// compiles, and its listener is never called. A call whose event is typed as any name is refused,
// and `src/runtime/listened.ts` types an emitter by the events it tells.
//
// What it waives is `WAIVED`, by file and enclosing text, each with its reason.
//
// Usage, from the package's folder; `yarn check` runs it as `yarn listeners:check`:
//   node tools/check-listeners.mjs           every file of `tsconfig.json`
//   node tools/check-listeners.mjs --cases   `tools/listeners.cases.ts`, which must be refused on
//                                            exactly the lines its cases mark

import { createRequire } from 'node:module';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();
const CASES = 'tools/listeners.cases.ts';
const CASES_PROJECT = 'tools/listeners.cases.tsconfig.json';
// what each reading must see at least, so a checker that resolves nothing cannot pass
const CASES_FLOOR = 6;
const CALLS_FLOOR = 1_500;

const require = createRequire(join(ROOT, 'package.json'));
const moduleOf = (specifier) => {
  return import(pathToFileURL(require.resolve(specifier)).href);
};
const { API } = await moduleOf('typescript-7/unstable/sync');
const is = await moduleOf('typescript-7/unstable/ast/is');

/** The methods that take an event's name, then its listener. */
const LISTENING = new Set([
  'addEventListener',
  'addListener',
  'off',
  'on',
  'once',
  'prependListener',
  'prependOnceListener',
  'removeEventListener',
  'removeListener',
]);

/** An event's type that takes any name. */
const ANY_NAME = new Set(['any', 'string', 'string | symbol', 'symbol', 'unknown']);

/** The calls that take any name on purpose, by file and callee, each with its reason. */
const WAIVED = Object.freeze({
  'devtools/views/dom.ts element.addEventListener':
    "a type `listen` took from HTML's own map, on an `Element`, whose map lists its own alone",
  'devtools/views/dom.ts element.removeEventListener': 'the same, taken off',
  'src/http/__tests__/fake-http-server.ts emitter.on':
    'the fake HTTP server forwards registrations for any event from the transport to its scripted emitter',
  'src/websocket/__tests__/fake-websocket-server.ts emitter.on':
    'the fake WebSocket forwards registrations for any event its test can emit',
  'src/websocket/__tests__/fake-websocket-server.ts emitter.once':
    'the same, for a one-time listener',
});

/** A path relative to the package, with forward slashes, whatever the platform. */
function relativeOf(fileName) {
  return relative(ROOT, fileName).replaceAll('\\', '/');
}

/** The line of a node, 1-based. */
function lineOf(node, source) {
  return source.text.slice(0, node.getStart(source)).split('\n').length;
}

/** Each listening call of `source` with whether its event takes any name. */
function callsOf(source, checker) {
  const calls = [];
  const visit = (node) => {
    if (
      is.isCallExpression(node) &&
      is.isPropertyAccessExpression(node.expression) &&
      LISTENING.has(node.expression.name.text) &&
      node.arguments.length >= 2
    ) {
      const event = checker.getResolvedSignature(node)?.getParameters()[0];
      const type = event && checker.getTypeOfSymbol(event);
      const text = type === undefined ? 'unknown' : checker.typeToString(type);
      calls.push({
        callee: node.expression.getText(source).replaceAll(/\s+/gu, ' '),
        event: node.arguments[0].getText(source),
        isLoose: ANY_NAME.has(text),
        line: lineOf(node, source),
      });
    }
    node.forEachChild(visit);
  };
  visit(source);
  return calls;
}

/** The lines the cases mark refused: each the line below a `// refused:` comment of its own. */
function markedLines(text) {
  return text.split('\n').flatMap((line, index) => {
    return /^\s*\/\/ refused:/u.test(line) ? [index + 2] : [];
  });
}

const isCases = process.argv.includes('--cases');
const project = new API({ cwd: ROOT })
  .updateSnapshot({ openProject: join(ROOT, isCases ? CASES_PROJECT : 'tsconfig.json') })
  .getProjects()[0];
const { checker, program } = project;

if (isCases) {
  const source = program.getSourceFile(join(ROOT, CASES));
  const calls = callsOf(source, checker);
  const marked = new Set(markedLines(source.text));
  const faults = calls
    .filter(({ isLoose, line }) => {
      return isLoose !== marked.has(line);
    })
    .map(({ callee, event, isLoose, line }) => {
      return `${CASES}:${line}  ${callee}(${event}) ${isLoose ? 'is refused, and not marked' : 'is marked refused, and passes'}`;
    });
  if (marked.size < CASES_FLOOR || calls.length <= marked.size) {
    faults.push(`${CASES}: ${marked.size} lines marked of ${calls.length} calls`);
  }
  for (const fault of faults) {
    console.error(fault);
  }
  console.log(`listeners: ${calls.length} cases, ${marked.size} refused.`);
  process.exit(faults.length === 0 ? 0 : 1);
}

let count = 0;
const faults = [];
const waived = new Set();
for (const fileName of program.getSourceFileNames()) {
  const file = relativeOf(fileName);
  if (file.startsWith('..') || file.includes('node_modules/') || file.endsWith('.json')) {
    continue;
  }
  const source = program.getSourceFile(fileName);
  for (const { callee, event, isLoose, line } of callsOf(source, checker)) {
    count += 1;
    if (!isLoose) {
      continue;
    }
    const key = `${file} ${callee}`;
    if (key in WAIVED) {
      waived.add(key);
    } else {
      faults.push(`${file}:${line}  ${callee}(${event}) takes any name: type its emitter`);
    }
  }
}
for (const key of Object.keys(WAIVED)) {
  if (!waived.has(key)) {
    faults.push(`${key}: waived, and no call of it takes any name`);
  }
}
if (count < CALLS_FLOOR) {
  faults.push(`${count} listeners read, fewer than ${CALLS_FLOOR}`);
}
for (const fault of faults) {
  console.error(fault);
}
console.log(`listeners: ${count} read, ${faults.length} refused, ${waived.size} waived.`);
process.exit(faults.length === 0 ? 0 : 1);
