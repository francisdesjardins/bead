// ── To do ─────────────────────────────────────────────────────────────────────

// `BEADC-TODO.md`, which a service init writes, git-ignores and prints (decision 0058): what the
// service needs before it runs, in the order a reader does it. Bead's libraries the release's way:
// the TypeScript tarball or the `.nupkg`s downloaded into `bead-release/` and checked by one
// `sha256sum -c SHA256SUMS`, the Rust crates by their git tag; each choice's dependency by its
// ecosystem's own command; the lines that load `.env` under sh and under PowerShell; the contract's
// submodule, where it is a folder under the service; and the lock to commit.

// dependencies

import type { Language } from './init.ts';

// types

/** What `BEADC-TODO.md` is written of. */
export interface ITodo {
  readonly language: Language;
  readonly name: string;
  /** The running beadc's version, the release Bead's libraries come from. */
  readonly version: string;
  /** Whether a message of the contract is a protobuf message. */
  readonly proto: boolean;
  /** The contract's folder and version, where it is a folder under the service. */
  readonly contract?: { readonly path: string; readonly version: string };
  /** The variables `main` reads, each with its default. */
  readonly variables: readonly { readonly name: string; readonly fallback: string }[];
}

// constants

/** The file a service init writes what is left to do in. */
export const TODO_FILE = 'BEADC-TODO.md';

const RELEASES = 'https://github.com/francisdesjardins/bead/releases/download';

// helpers

const fenced = (language: string, lines: readonly string[]): string[] => {
  return [`\`\`\`${language}`, ...lines, '```'];
};

// the release's download, its check, and what installs it, by language
const libraryOf = (todo: ITodo): string[] => {
  const tag = `v${todo.version}`;

  if (todo.language === 'rust') {
    return [
      '## Bead, by its git tag',
      '',
      `\`Cargo.toml\` takes Bead's crates from its repository at the tag \`${tag}\`. The first build`,
      'resolves them, and writes `Cargo.lock`:',
      '',
      ...fenced('sh', ['cargo build']),
    ];
  }

  const files =
    todo.language === 'typescript'
      ? [`francisdesjardins-bead-${todo.version}.tgz`]
      : [
          `Bead.Core.${todo.version}.nupkg`,
          `Bead.Transport.WebSockets.${todo.version}.nupkg`,
          ...(todo.proto ? [`Bead.Protobuf.${todo.version}.nupkg`] : []),
        ];

  return [
    "## Bead, the release's way",
    '',
    `Download the release's ${todo.language === 'typescript' ? 'tarball' : 'packages'} into \`bead-release/\`, with its \`SHA256SUMS\`, and check`,
    'them, as the root README\'s "Check the release\'s archives" says:',
    '',
    ...fenced('sh', [
      'mkdir -p bead-release && cd bead-release',
      ...[...files, 'SHA256SUMS'].map((file) => {
        return `curl -fsSLO ${RELEASES}/${tag}/${file}`;
      }),
      'sha256sum -c SHA256SUMS --ignore-missing',
      'cd ..',
    ]),
    '',
    todo.language === 'typescript'
      ? 'Then install, which writes `package-lock.json`:'
      : 'Then restore and build:',
    '',
    ...fenced('sh', todo.language === 'typescript' ? ['npm install'] : ['dotnet build']),
  ];
};

// definition

/** `BEADC-TODO.md`'s text for `todo`. */
export const todoText = (todo: ITodo): string => {
  const start =
    todo.language === 'typescript'
      ? 'npm start'
      : todo.language === 'csharp'
        ? 'dotnet run'
        : 'cargo run';

  return [
    `# What ${todo.name} needs before it runs`,
    '',
    'beadc init wrote this file, and writes it again at each init that adds a choice. Git ignores it.',
    '',
    ...(todo.contract === undefined
      ? []
      : [
          '## The contract',
          '',
          `\`${todo.contract.path}\` holds the contract, at the version \`beadc.yaml\` names. Where it`,
          'is a git submodule, its gitlink pins its commit:',
          '',
          ...fenced('sh', [
            `git submodule add <the contract's url> ${todo.contract.path}`,
            `git -C ${todo.contract.path} checkout v${todo.contract.version}`,
          ]),
          '',
          'CI fails where `git submodule status` marks the contract off its pin, by a `+` or a `-`.',
          '',
        ]),
    ...libraryOf(todo),
    '',
    '## Its settings',
    '',
    '`main` reads each from the environment, a loopback default for each:',
    '',
    ...todo.variables.map((variable) => {
      return `- \`${variable.name}\`, \`${variable.fallback}\` by default`;
    }),
    '',
    ...(todo.language === 'typescript'
      ? [`\`${start}\` loads a \`.env\`, where there is one.`]
      : [
          'It reads no `.env`. To load one, under sh, then under PowerShell:',
          '',
          ...fenced('sh', ['set -a; . ./.env; set +a']),
          '',
          ...fenced('powershell', [
            "Get-Content .env | Where-Object { $_ -match '^[A-Z_]+=' } | ForEach-Object { $name, $value = $_ -split '=', 2; Set-Item \"env:$name\" $value }",
          ]),
        ]),
    '',
    '## It runs',
    '',
    ...fenced('sh', [start]),
    '',
    'Each resolver, each command and each hook fails its call until it is written: each holds a `TODO`.',
    '',
    '## Commit',
    '',
    todo.language === 'typescript'
      ? 'Commit `package-lock.json`.'
      : todo.language === 'rust'
        ? 'Commit `Cargo.lock`.'
        : 'Commit the project; NuGet takes each exact reference.',
    '',
  ].join('\n');
};
