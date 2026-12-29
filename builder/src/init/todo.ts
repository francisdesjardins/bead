// ── To do ─────────────────────────────────────────────────────────────────────

// `BEADC-TODO.md`, which a service init writes, git-ignores and prints (decision 0058): what the
// service needs before it runs, then what its next procedure asks, and last the commands that run it.
// Bead's libraries: the TypeScript archive by its release's address, which npm installs and the
// lockfile holds by its sha512; the `.nupkg`s downloaded into `bead-release/`, checked by their sums
// and committed, since NuGet restores from a feed or a folder alone; the Rust crates by their git
// tag. Installing Bead's check names who made them. Then the lines that load `.env` under sh and
// under PowerShell; the brokers, their compose lines, a key added by hand and two processes on one
// broker; the contract's submodule, where it is a folder under the service; and what a second init's
// choices add to the files the first wrote.

// dependencies

import type { BrokerKind, TransportKind } from '../model/selection.ts';
import type { IVariable } from './environment.ts';
import type { Language } from './init.ts';
import { REPORT_LINES } from './reports.ts';
import { BEAD_RELEASES } from './versions.ts';

// types

/** Where the parts of a new procedure go. */
export interface IProcedurePlaces {
  /** The contract's `.proto`, where the project holds one of its own. */
  readonly proto?: string;
  /** Whether `beadc.yaml` names the procedures it takes, by `--procedure`. */
  readonly selected: boolean;
  /** Where its resolver goes, as the sentence says it, on a project that serves. */
  readonly resolver?: string;
  /** The file of the calls, on a project that calls. */
  readonly calls?: string;
}

/** What `BEADC-TODO.md` is written of. */
export interface ITodo {
  readonly language: Language;
  readonly name: string;
  /** The running beadc's version, the release Bead's libraries come from. */
  readonly version: string;
  /** The contract's folder and version, where it is a folder under the service. */
  readonly contract?: { readonly path: string; readonly version: string };
  /** Where a procedure is added, by the project's choices. */
  readonly procedure: IProcedurePlaces;
  /** Whether a resolver, a command's or a hook of the project is left to write. */
  readonly leaves: boolean;
  /** Whether `.gitignore` holds the line an earlier beadc wrote, which leaves the packages out. */
  readonly ignoresPackages?: boolean;
  /** What the project's own `.npmrc` gave `allow-remote` before init, which init leaves as it is. */
  readonly allowsRemote?: string;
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
  readonly additions?: readonly {
    readonly path: string;
    readonly lines: readonly string[];
    /** Bead's lines due that the file gives in a form init does not read. */
    readonly unread?: readonly string[];
  }[];
  /** The beadc that wrote its main, where that main gave its wiring no `report`. */
  readonly unreported?: string;
}

// constants

/** The file a service init writes what is left to do in. */
export const TODO_FILE = 'BEADC-TODO.md';

// helpers

const fenced = (language: string, lines: readonly string[]): string[] => {
  return [`\`\`\`${language}`, ...lines, '```'];
};

// ! NuGet takes a package of that version from this machine's own folder where one is there, and a
// first build then locks that one: the lock is held to the files checked
const lockOf = (version: string): string[] => {
  return [
    'The first build writes `packages.lock.json`, which holds the sha512 of each package it took, and each',
    "later restore refuses any other. This machine's NuGet folder may have given it a package of that",
    'version already there, so check after the build, under sh, then under PowerShell, that it holds the',
    'files of `bead-release/`:',
    '',
    ...fenced('sh', [
      `for each in bead-release/*.${version}.nupkg; do`,
      '  sum=$(openssl dgst -sha512 -binary "$each" | openssl base64 -A)',
      '  grep -qF "$sum" packages.lock.json && echo "$each: OK" || echo "$each: FAILED"',
      'done',
    ]),
    '',
    ...fenced('powershell', [
      '$lock = Get-Content -Raw packages.lock.json',
      `Get-ChildItem bead-release/*.${version}.nupkg | ForEach-Object { "$($_.Name): $(if ($lock.Contains([Convert]::ToBase64String([Security.Cryptography.SHA512]::Create().ComputeHash([IO.File]::ReadAllBytes($_.FullName))))) { 'OK' } else { 'FAILED' })" }`,
    ]),
    '',
    'On a `FAILED`, run `dotnet nuget locals global-packages --clear`, delete `packages.lock.json` and build',
    'again.',
  ];
};

// Bead's libraries, by language: npm's address, the packages downloaded and checked, or Cargo's tag
const libraryOf = (todo: ITodo): string[] => {
  const tag = `v${todo.version}`;

  if (todo.language === 'rust') {
    return [
      '## Bead, by its git tag',
      '',
      `\`Cargo.toml\` takes Bead's crates from its repository at the tag \`${tag}\`. The first build`,
      'resolves them, and writes `Cargo.lock`.',
    ];
  }

  if (todo.language === 'typescript') {
    return [
      "## Bead, by its release's address",
      '',
      "`package.json` names the release's archive by its address, so `npm install` is the whole step. It",
      "writes `package-lock.json`, which holds the archive's sha512, `integrity`, and every later install",
      'is held to it.',
      '',
      'npm 12 installs from an address only where `.npmrc` allows it, by the line `allow-remote=root`.',
      ...(todo.allowsRemote === undefined
        ? ["Init wrote it in this folder's."]
        : /^(?:root|all)$/u.test(todo.allowsRemote)
          ? [`This folder's already says \`allow-remote=${todo.allowsRemote}\`, which init left.`]
          : [
              `This folder's says \`allow-remote=${todo.allowsRemote}\`, which init left: npm 12 refuses Bead until`,
              'it says `root`.',
            ]),
      "A workspace of several packages needs it in its root's `.npmrc`, and an image that installs copies",
      '`.npmrc` beside `package.json`. An npm older than the setting warns that it does not know it, and',
      'installs.',
      '',
      '"Check the release\'s archives", in Bead\'s docs/guides/installing.md, checks who made the archive.',
      'Its TypeScript section then compares the file you checked with `integrity`, the one npm installed.',
    ];
  }

  const kinds = new Set(todo.kinds ?? ['websocket']);
  const files = [
    'FrancisDesjardins.Bead.Core',
    ...(kinds.has('websocket') ? ['FrancisDesjardins.Bead.Transport.WebSockets'] : []),
    ...(kinds.has('http') ? ['FrancisDesjardins.Bead.Transport.Http'] : []),
    ...(kinds.has('mqtt') ? ['FrancisDesjardins.Bead.Transport.Mqtt'] : []),
    ...(kinds.has('amqp') ? ['FrancisDesjardins.Bead.Transport.Amqp'] : []),
    'FrancisDesjardins.Bead.Protobuf',
    ...(todo.gateway === true
      ? ['FrancisDesjardins.Bead.Transcoding', 'FrancisDesjardins.Bead.Transcoding.Http']
      : []),
  ].map((name) => {
    return `${name}.${todo.version}.nupkg`;
  });

  return [
    "## Bead's packages, in `bead-release/`",
    '',
    "Download the release's packages into `bead-release/`, with its `SHA256SUMS`. The lines are the same",
    'in bash and in PowerShell:',
    '',
    // ! no mkdir, no cd: PowerShell's mkdir on Windows fails on a folder that is there, and a cd
    // after it is then not run
    ...fenced(
      'sh',
      [...files, 'SHA256SUMS'].map((file) => {
        return `curl -fsSL --create-dirs -o bead-release/${file} ${BEAD_RELEASES}/${tag}/${file}`;
      })
    ),
    '',
    'Check their sums, under sh, then under PowerShell. Each package says `OK`:',
    '',
    ...fenced('sh', ['(cd bead-release && sha256sum -c SHA256SUMS --ignore-missing)']),
    '',
    ...fenced('powershell', [
      '$sums = Get-Content bead-release/SHA256SUMS',
      `Get-ChildItem bead-release/*.${todo.version}.nupkg | ForEach-Object { "$($_.Name): $(if ($sums -contains "$((Get-FileHash $_).Hash.ToLower())  $($_.Name)") { 'OK' } else { 'FAILED' })" }`,
    ]),
    '',
    'A sum shows a download whole, not who made it. "Check the release\'s archives", in Bead\'s',
    'docs/guides/installing.md, also checks who made it: run its `gh attestation verify` on each file of',
    '`bead-release/`.',
    '',
    "Commit `bead-release/`: NuGet restores from a feed or a folder, never from a file's address, so a",
    'clone builds from the packages you checked.',
    '',
    ...lockOf(todo.version),
    ...(todo.ignoresPackages === true
      ? [
          '',
          'An earlier beadc left them out of git: take the line `bead-release/` out of `.gitignore`.',
        ]
      : []),
  ];
};

// a procedure of the project's own: the contract, generate, then the resolver and the call
const procedureOf = (todo: ITodo): string[] => {
  const { proto, selected, resolver, calls } = todo.procedure;
  const steps = [
    proto === undefined
      ? `Add it to the contract, in the contract's own repository, and release it there. Then bring \`${todo.contract?.path ?? 'contract'}\` to that version, and write the version in \`beadc.yaml\`, under \`source.contract\`.`
      : `Add it to \`${proto}\`, with an \`id\` no other procedure of its service has had.`,
    ...(selected
      ? [
          'Name it in each `include` of `beadc.yaml`. `generate` leaves out a procedure no `include` names, and says nothing.',
        ]
      : []),
    'Generate its code: `bash beadc.sh generate`, or `./beadc.ps1 generate` in PowerShell.',
    ...(resolver === undefined ? [] : [`Answer it, in ${resolver}.`]),
    ...(calls === undefined ? [] : [`Call it, in \`${calls}\`.`]),
  ];

  return [
    '## Add a procedure',
    '',
    ...steps.map((step, index) => {
      return `${String(index + 1)}. ${step}`;
    }),
    '',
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
        'Init writes over none of them. Each takes the lines marked `+`, which the choices added, among the',
        'lines shown around them, and loses the lines marked `-`, which they replace;',
        todo.language === 'typescript'
          ? '`npm run check` names each option main still lacks.'
          : 'the compiler names each option main still lacks.',
        'The lines around them are the ones init wrote: where your file has its own, they say the place.',
        '',
        ...additions.flatMap(({ path, lines, unread = [] }) => {
          return [
            `\`${path}\`:`,
            '',
            ...(lines.length === 0 ? [] : [...fenced('diff', lines), '']),
            ...(unread.length === 0
              ? []
              : [
                  'It gives these another way, or in the table shown. There, or in the file it takes their version',
                  'from, bring each to the release and the features of its line, and add no second one:',
                  '',
                  ...fenced('', unread),
                  '',
                ]),
            // ! NuGet refuses a reference that gives a version there (NU1008)
            ...(todo.language === 'csharp' &&
            (unread.length > 0 ||
              lines.some((line) => {
                return /\bVersionOverride\b/iu.test(line);
              }))
              ? [
                  'Where `Directory.Packages.props` holds the versions, a line marked `+` gives no `Version`: that',
                  'file takes it, in a `PackageVersion` of the same package.',
                  '',
                ]
              : []),
          ];
        }),
        ...unreportedOf(todo),
      ];
};

// definition

/** `BEADC-TODO.md`'s text for `todo`. */
export const todoText = (todo: ITodo): string => {
  const start = {
    typescript: ['npm install', 'npm run check', 'npm start'],
    csharp: ['dotnet run'],
    rust: ['cargo run'],
  }[todo.language];
  const [kind] = todo.brokers ?? [];
  // what a reader does by the sections above before the commands that run it
  const conditions = [
    ...(todo.language === 'csharp' ? ['`bead-release/` holds the packages'] : []),
    ...((todo.additions ?? []).length > 0 ? ['your files hold the lines above'] : []),
    ...(kind !== undefined && todo.language !== 'typescript' ? ['`.env` is loaded'] : []),
  ];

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
      ? ['`npm start` loads a `.env`, where there is one.']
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
    ...procedureOf(todo),
    ...(todo.leaves
      ? [
          'A resolver, a command or a hook that holds a `TODO` fails its call until it is written.',
          '',
        ]
      : []),
    '## Commit',
    '',
    todo.language === 'typescript'
      ? 'Commit `package-lock.json` and `.npmrc` with the project: npm 12 installs a clone by both. A `.npmrc`\nthat holds a token stays out of git, and a clone then sets `npm_config_allow_remote=root`.'
      : todo.language === 'rust'
        ? 'Commit `Cargo.lock` with the project.'
        : 'Commit `bead-release/` and `packages.lock.json` with the project.',
    '',
    'Git on Windows records no mode. There, this line lets a clone on Linux run `./beadc.sh`:',
    '',
    ...fenced('sh', ['git add --chmod=+x beadc.sh']),
    '',
    '## Next',
    '',
    conditions.length === 0 ? 'Run it:' : `Once ${conditions.join(' and ')}, run it:`,
    '',
    ...fenced('sh', [...(kind === undefined ? [] : ['docker compose up -d --wait']), ...start]),
    '',
  ].join('\n');
};
