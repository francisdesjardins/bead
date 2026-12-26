// ── Demo samples ─────────────────────────────────────────────────────────────

// What the page shows of `examples/hello`: a resolver, `sayHello`'s, its calls and its main, each in
// TypeScript, C# and Rust, as the repository holds them, written into `samples.ts` so the page
// bundles them. Run from the package, `node demo/make-samples.ts`; the demo's tests hold `samples.ts`
// to what this writes, so a sample never parts from the code the example builds and runs.

// dependencies

import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

// constants

const ROOT = new URL('../../../', import.meta.url);
const OUT = new URL('./samples.ts', import.meta.url);

/** Each role the page offers, and the file of it in each language, from the repository's root. */
const FILES = Object.freeze({
  resolvers: {
    typescript: 'examples/hello/typescript/src/resolvers/hello/say-hello.ts',
    csharp: 'examples/hello/dotnet/Resolvers/Hello/SayHello.cs',
    rust: 'examples/hello/rust/src/resolvers/hello/say_hello.rs',
  },
  calls: {
    typescript: 'examples/hello/typescript/src/calls.ts',
    csharp: 'examples/hello/dotnet/Calls.cs',
    rust: 'examples/hello/rust/src/calls.rs',
  },
  main: {
    typescript: 'examples/hello/typescript/src/main.ts',
    csharp: 'examples/hello/dotnet/Program.cs',
    rust: 'examples/hello/rust/src/main.rs',
  },
} as const);

// helpers

const textOf = async (file: string): Promise<string> => {
  // * a file's lines as LF, whatever a checkout wrote
  return (await readFile(new URL(file, ROOT), 'utf8')).replaceAll('\r\n', '\n');
};

// definition

/** The text of `samples.ts`, as this script writes it from the example's files. */
export const samplesModule = async (): Promise<string> => {
  const roles = await Promise.all(
    Object.entries(FILES).map(async ([role, files]) => {
      const languages = await Promise.all(
        Object.entries(files).map(async ([language, file]) => {
          const text = await textOf(file);

          return `    ${language}: { file: ${JSON.stringify(file)}, text: ${JSON.stringify(text)} },`;
        })
      );

      return [`  ${role}: {`, ...languages, '  },'].join('\n');
    })
  );

  return [
    '// ── Demo samples ─────────────────────────────────────────────────────────────',
    '',
    "// examples/hello's files, as `make-samples.ts` writes them: never edited by hand.",
    '',
    '/** Each role the page offers, its file and its text in each language. */',
    'export const SAMPLES = Object.freeze({',
    ...roles,
    '} as const);',
    '',
  ].join('\n');
};

if (import.meta.main) {
  await writeFile(OUT, await samplesModule());
  process.stdout.write(`written ${fileURLToPath(OUT)}\n`);
}
