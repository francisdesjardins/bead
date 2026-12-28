// ── To do ─────────────────────────────────────────────────────────────────────

// `BEADC-TODO.md`, which a service init writes, git-ignores and prints (decision 0058): what the
// service needs before it runs, in the order a reader does it. Bead's libraries the release's way:
// the TypeScript tarball or the `.nupkg`s downloaded into `bead-release/` and checked by one
// `sha256sum -c SHA256SUMS`, which shows them whole, Installing Bead's check naming who made them;
// the Rust crates by their git tag; each choice's dependency by its ecosystem's own command; the
// lines that load `.env` under sh and under PowerShell; the brokers, their compose lines, a key
// added by hand and two processes on one broker; the contract's submodule, where it is a folder
// under the service; what a second init's choices add to the files the first wrote; and the lock
// to commit.

// dependencies

import type { BrokerKind, TransportKind } from '../model/selection.ts';
import type { IVariable } from './environment.ts';
import type { Language } from './init.ts';
import { REPORT_LINES } from './reports.ts';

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
  /** The variables `main` reads, each with its default; a password with none. */
  readonly variables: readonly IVariable[];
  /** Where its clients connect, where it also serves: each defaults to its own server. */
  readonly ownServer?: readonly IVariable[];
  /** The kinds of its transports, on either side. */
  readonly kinds?: readonly TransportKind[];
  /** Whether a gateway stands beside its server. */
  readonly gateway?: boolean;
  /** The broker kinds it holds, in kind order. */
  readonly brokers?: readonly BrokerKind[];
  /** What a second init's choices add to each file the first wrote, line by line. */
  readonly additions?: readonly { readonly path: string; readonly lines: readonly string[] }[];
  /** The beadc that wrote its main, where that main gave its wiring no `report`. */
  readonly unreported?: string;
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

  const kinds = new Set(todo.kinds ?? ['websocket']);
  const packages = [
    'FrancisDesjardins.Bead.Core',
    ...(kinds.has('websocket') ? ['FrancisDesjardins.Bead.Transport.WebSockets'] : []),
    ...(kinds.has('http') ? ['FrancisDesjardins.Bead.Transport.Http'] : []),
    ...(kinds.has('mqtt') ? ['FrancisDesjardins.Bead.Transport.Mqtt'] : []),
    ...(kinds.has('amqp') ? ['FrancisDesjardins.Bead.Transport.Amqp'] : []),
    ...(todo.proto || todo.gateway === true ? ['FrancisDesjardins.Bead.Protobuf'] : []),
    ...(todo.gateway === true
      ? ['FrancisDesjardins.Bead.Transcoding', 'FrancisDesjardins.Bead.Transcoding.Http']
      : []),
  ];
  const files =
    todo.language === 'typescript'
      ? [`francisdesjardins-bead-${todo.version}.tgz`]
      : packages.map((name) => {
          return `${name}.${todo.version}.nupkg`;
        });

  return [
    "## Bead, the release's way",
    '',
    `Download the release's ${todo.language === 'typescript' ? 'tarball' : 'packages'} into \`bead-release/\`, with its \`SHA256SUMS\`, and check`,
    `${todo.language === 'typescript' ? 'its sum' : 'their sums'}:`,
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
    'A sum shows a download whole, not who made it. "Check the release\'s archives", in Bead\'s',
    "docs/guides/installing.md, also checks who made it, by the release's attestations.",
    '',
    todo.language === 'typescript'
      ? 'Then install, which writes `package-lock.json`:'
      : 'Then restore and build:',
    '',
    ...fenced('sh', todo.language === 'typescript' ? ['npm install'] : ['dotnet build']),
  ];
};

// the brokers: their start, an edit of .env, a key added by hand and two processes on one broker
const brokersOf = (todo: ITodo): string[] => {
  const kinds = todo.brokers ?? [];
  const [kind] = kinds;

  if (kind === undefined) {
    return [];
  }

  const upper = kind.toUpperCase();

  return [
    '## Its brokers',
    '',
    `\`compose.yaml\` runs ${kinds.length === 1 ? 'its broker' : 'one broker a kind'} on the loopback alone, each deriving its users, its`,
    "grants and its names from `.env` and main's defaults before it starts. Docker Compose reads",
    '`.env` itself:',
    '',
    ...fenced('sh', ['docker compose up -d --wait']),
    '',
    '`.env` is the one source of each password, which init drew. After an edit of it, a second clone,',
    "a changed user, name or password, or another process's user:",
    '',
    ...fenced('sh', ['docker compose up -d --force-recreate --wait']),
    '',
    '### A key added by hand',
    '',
    `A broker key added to \`beadc.yaml\` by hand, \`${kind}Other\` say, takes its name from the variable`,
    `main gives it, \`BEAD_${upper}_OTHER_NAME\`. Its name joins its broker's names in \`compose.yaml\`:`,
    '',
    ...fenced('yaml', [
      `      BEAD_BROKER_NAMES: \${BEAD_${upper}_NAME:-${todo.name}} \${BEAD_${upper}_OTHER_NAME:-${todo.name}_other}`,
    ]),
    '',
    '### Two processes on one broker',
    '',
    'Each process links as a user of its own: two links of one id take each other over (spec 15.21).',
    "The server's project runs the broker, and its `.env` adds the other process's user:",
    '',
    ...fenced('sh', [`BEAD_${upper}_MORE_CLIENTS=other-client:<its password>`]),
    '',
    "The other process's own `.env` names that user, the server's name and its broker, and it runs no",
    'broker of its own:',
    '',
    ...fenced('sh', [
      `BEAD_${upper}_CLIENT_USER=other-client`,
      `BEAD_${upper}_CLIENT_PASSWORD=<its password>`,
      `BEAD_${upper}_NAME=<the server's name>`,
      `BEAD_${upper}_BROKER=<the server's broker>`,
    ]),
    '',
    "Then `docker compose up -d --force-recreate --wait` in the server's project.",
    '',
  ];
};

// * a service of both sides calls itself by default, so that it runs alone: the lines say so, and
// name what points its client at another service
const ownServerOf = (todo: ITodo): string[] => {
  const names = (todo.ownServer ?? []).map((variable) => {
    return `\`${variable.name}\``;
  });

  if (names.length === 0) {
    return [];
  }

  const listed =
    names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names.at(-1) ?? ''}`;

  return [
    "Its client connects to this service's own server by default, so that it runs alone. To call",
    `another service, point ${listed} at it.`,
    '',
  ];
};

// ! a main an older beadc wrote listens to each part itself, and a client or a gateway added to it
// reports nowhere, where its server's listeners hear an added server transport: the lines a second
// init adds come from two mains of this beadc, which both give the `report`
const unreportedOf = (todo: ITodo): string[] => {
  return todo.unreported === undefined
    ? []
    : [
        `beadc ${todo.unreported} wrote \`main\`, which gave its wiring no \`report\`. If it still gives none, a client`,
        'or a gateway this init adds reports nowhere. Give it one, which hears every part:',
        '',
        ...fenced(
          todo.language === 'csharp' ? 'csharp' : todo.language,
          REPORT_LINES[todo.language]
        ),
        '',
        "Then take out `main`'s own listeners of errors and refusals, or each report is told twice.",
        '',
      ];
};

// what a second init's choices add to each file the first wrote, which init writes over no more
const additionsOf = (todo: ITodo): string[] => {
  const additions = todo.additions ?? [];

  return additions.length === 0
    ? []
    : [
        '## What this init adds to the files the first one wrote',
        '',
        'Init writes over none of them. Each takes the lines marked `+`, which the choices added, each',
        todo.language === 'typescript'
          ? 'run after the line it follows; `npm run check` names each option main still lacks.'
          : 'run after the line it follows; the compiler names each option main still lacks.',
        '',
        ...additions.flatMap(({ path, lines }) => {
          return [`\`${path}\`:`, '', ...fenced('diff', lines), ''];
        }),
        ...unreportedOf(todo),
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
      return variable.fallback === undefined
        ? `- \`${variable.name}\`, no default: \`.env\` holds the one init drew, and main refuses to start without it`
        : `- \`${variable.name}\`, \`${variable.fallback}\` by default`;
    }),
    '',
    ...ownServerOf(todo),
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
    ...brokersOf(todo),
    ...additionsOf(todo),
    '## It runs',
    '',
    ...fenced('sh', [...(todo.language === 'typescript' ? ['npm run check'] : []), start]),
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
