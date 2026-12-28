import { expect, test } from '@playwright/test';

import type { Language } from '../init.ts';
import { type IProcedurePlaces, type ITodo, todoText } from '../todo.ts';

const RELEASE = 'https://github.com/francisdesjardins/bead/releases/download/v0.18.1';

const textOf = (language: Language, given: Partial<ITodo> = {}): string => {
  return todoText({
    language,
    name: 'demo',
    version: '0.18.1',
    procedure: { proto: 'proto/demo/v1/demo.proto', selected: false },
    leaves: false,
    variables: [],
    ...given,
  });
};

// a section's text, from its heading to the next
const sectionOf = (todo: string, heading: string): string => {
  const [, after = ''] = todo.split(`\n## ${heading}\n`);

  return after.split('\n## ')[0] ?? '';
};

test("the TypeScript TODO downloads nothing: npm installs by the release's address, and it says what npm 12 asks and how the archive checked is compared with the one installed", () => {
  const todo = textOf('typescript');

  expect(todo).not.toContain('bead-release/');
  expect(todo).not.toContain('curl');
  expect(todo).not.toContain('SHA256SUMS');
  expect(todo).toContain('`allow-remote=root`');
  expect(todo).toContain('A workspace of several packages needs it in its root');
  expect(todo).toContain("Init wrote it in this folder's.");
  expect(sectionOf(todo, 'Commit')).toContain('Commit `package-lock.json` and `.npmrc`');
  expect(todo).toContain(
    '"Check the release\'s archives", in Bead\'s docs/guides/installing.md, checks who made the archive.\nIts TypeScript section then compares the file you checked with `integrity`, the one npm installed.'
  );
});

test("the TypeScript TODO says what the project's own .npmrc gives, which init leaves", () => {
  const saysOf = (allowsRemote: string): string => {
    return textOf('typescript', { allowsRemote });
  };

  expect(saysOf('none')).toContain(
    '`allow-remote=none`, which init left: npm 12 refuses Bead until'
  );
  expect(saysOf('none')).not.toContain('Init wrote it');
  expect(saysOf('all')).toContain('`allow-remote=all`, which init left.');
});

test("the C# TODO's download needs no folder made and no cd, which PowerShell on Windows skips where the folder is there, and its check is given for both shells", () => {
  const todo = textOf('csharp');

  expect(todo).not.toContain('mkdir');
  expect(todo).not.toContain('\ncd ');

  // * a message's package among them, which the project names from the start
  for (const name of ['Core', 'Transport.WebSockets', 'Protobuf']) {
    const file = `FrancisDesjardins.Bead.${name}.0.18.1.nupkg`;

    expect(todo).toContain(`curl -fsSL --create-dirs -o bead-release/${file} ${RELEASE}/${file}\n`);
  }

  expect(todo).toContain('(cd bead-release && sha256sum -c SHA256SUMS --ignore-missing)');
  expect(todo).toContain('```powershell\n$sums = Get-Content bead-release/SHA256SUMS\n');
  expect(todo).toContain('run its `gh attestation verify` on each file of\n`bead-release/`.');
  // ! a first build locks the package of that version the machine already held
  expect(todo).toContain('for each in bead-release/*.0.18.1.nupkg; do\n');
  expect(todo).toContain('`dotnet nuget locals global-packages --clear`');
  expect(todo).toContain('Commit `bead-release/` and `packages.lock.json` with the project.');
});

test('the C# TODO has the line an earlier beadc wrote taken out of .gitignore, where it is there', () => {
  const line = 'take the line `bead-release/` out of `.gitignore`';

  expect(textOf('csharp', { ignoresPackages: true })).toContain(line);
  expect(textOf('csharp')).not.toContain(line);
});

test("the TODO's steps to add a procedure are the ones the project's choices ask", () => {
  const stepsOf = (procedure: IProcedurePlaces, given: Pick<ITodo, 'contract'> = {}): string => {
    return sectionOf(textOf('typescript', { procedure, ...given }), 'Add a procedure');
  };
  const proto = 'proto/demo/v1/demo.proto';
  const generate = 'Generate its code: `bash beadc.sh generate`, or `./beadc.ps1 generate`';

  // * a service of both sides, over a contract of its own
  const both = stepsOf({
    proto,
    selected: false,
    resolver: '`src/resolvers.ts`',
    calls: 'src/calls.ts',
  });

  expect(both).toContain(`1. Add it to \`${proto}\``);
  expect(both).toContain(`2. ${generate}`);
  expect(both).toContain('3. Answer it, in `src/resolvers.ts`.');
  expect(both).toContain('4. Call it, in `src/calls.ts`.');
  expect(both).not.toContain('include');

  // * a client alone answers nothing, and a server alone calls nothing
  expect(stepsOf({ proto, selected: false, calls: 'src/calls.ts' })).not.toContain('Answer it');
  expect(stepsOf({ proto, selected: false, resolver: '`src/resolvers.ts`' })).not.toContain(
    'Call it'
  );

  // ! generate says nothing of a procedure no selector names
  expect(stepsOf({ proto, selected: true })).toContain('2. Name it in each `include`');

  // * a contract of another repository, at the version beadc.yaml names
  const brought = stepsOf(
    { selected: false },
    { contract: { path: 'contract', version: '1.0.0' } }
  );

  expect(brought).toContain("1. Add it to the contract, in the contract's own repository");
  expect(brought).toContain('Then bring `contract` to that version');
  expect(brought).not.toContain('proto/demo');
});

test("the C# TODO says where a line's version goes in a project that keeps its versions in one file", () => {
  const additionOf = (
    language: Language,
    given: { readonly unread?: readonly string[]; readonly line?: string }
  ): string => {
    const { unread = [], line = '+    <A />' } = given;

    return textOf(language, { additions: [{ path: 'Demo.csproj', lines: [line], unread }] });
  };
  const rule =
    'Where `Directory.Packages.props` holds the versions, a line marked `+` gives no `Version`: that\nfile takes it, in a `PackageVersion` of the same package.';

  // ! NuGet refuses a reference that gives its own version there, NU1008
  expect(additionOf('csharp', { unread: ['<B />'] })).toContain(rule);
  expect(additionOf('csharp', { line: '-    <A VersionOverride="1.0.0" />' })).toContain(rule);
  expect(additionOf('csharp', {})).not.toContain(rule);
  expect(additionOf('rust', { unread: ['b = {}'] })).not.toContain(rule);
});

test('the TODO ends on the commands that run the service, after what they ask first', () => {
  const nextOf = (todo: string): string => {
    return todo.slice(todo.lastIndexOf('\n## ')).trim();
  };

  expect(nextOf(textOf('typescript'))).toBe(
    '## Next\n\nRun it:\n\n```sh\nnpm install\nnpm run check\nnpm start\n```'
  );
  expect(nextOf(textOf('rust'))).toBe('## Next\n\nRun it:\n\n```sh\ncargo run\n```');
  expect(nextOf(textOf('csharp', { brokers: ['mqtt'] }))).toBe(
    '## Next\n\nOnce `bead-release/` holds the packages and `.env` is loaded, run it:\n\n```sh\ndocker compose up -d --wait\ndotnet run\n```'
  );
});

test('the TODO gives a clone on Linux the mode git on Windows does not record', () => {
  for (const language of ['typescript', 'csharp', 'rust'] as const) {
    expect(sectionOf(textOf(language), 'Commit'), language).toContain(
      'git add --chmod=+x beadc.sh'
    );
  }
});
