// ── Init ──────────────────────────────────────────────────────────────────────

// `beadc init <name>`, by what a team wants to generate (decision 0058). Without `--language`, a
// contract: its `beadc.yaml`, its `.proto` of one service that `beadc check` passes and buf's
// STANDARD lint takes, buf's own `buf.yaml` for an editor, the editor's copy of Bead's options, the
// wrappers `beadc.sh` and `beadc.ps1` filled with beadc's version, and the contract's git lines.
// With `--language`, one service in that language at the folder's root, over WebSocket, that
// compiles, starts and answers: its manifest, `main`, its resolvers in one file or a file a
// procedure, its commands' resolvers, its calls, `BEADC-TODO.md`, and what generate writes for it,
// its wiring among them. Its contract is the folder's own, or a folder under it at the version
// `beadc.yaml` names.
//
// A second init reads the choices `beadc.yaml` holds, never which files are there: the same, or
// fewer, write nothing; a contract's folder takes a service; a contrary one is refused, naming each
// difference. It writes all or nothing: every path planned in memory, its own and generate's, a
// planned path refused where it is there and is not beadc's own, each new file written under
// `.beadc/init-<id>/new/` inside the project, then moved into place, `beadc.yaml` last, each one it
// replaces kept under `.beadc/init-<id>/old/` and put back where a move fails. The staging folder
// is inside the project: the image's `/tmp` is another file system, which `rename(2)` refuses.
//
// The name is asked, never taken from the folder: in the image the folder is `/work`, whatever the
// host calls it, and beadc on Node takes it the same way.

// dependencies

import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import nodePath, { dirname, join, relative } from 'node:path';

import { fromBinary } from '@bufbuild/protobuf';
import { FileDescriptorSetSchema } from '@bufbuild/protobuf/wkt';

import { checkRoots } from '../check.ts';
import {
  BEADC_FOLDER,
  CONFIG_FILE,
  type IConfig,
  INIT_NAME,
  isInside,
  parseConfig,
  type Output,
} from '../config.ts';
import { checkContract, checkOutputPath } from '../config-files.ts';
import { diagnosticOf, hasError, InputError } from '../diagnostics.ts';
import { ErrorFormat, formatDiagnostic } from '../format-diagnostic.ts';
import { EDITOR_COPY, planOf, TARGETS, ungeneratedOf, writeEditorCopy } from '../generate.ts';
import { compareVersions, type IProcedureEntry } from '../model/blueprint.ts';
import {
  cutOf,
  type ISides,
  type IWiredTransport,
  leadOf,
  leftOutOf,
  selectionFindingsOf,
  type TransportKind,
} from '../model/selection.ts';
import { wiringModelOf } from '../model/wiring.ts';
import { BEADC_FILES, HTTP_FOLDER, VALIDATE_FILE } from '../roots.ts';
import { SERVED_FILE } from '../targets/csharp/served.ts';
import { WIRING_FILE } from '../targets/csharp/wiring.ts';
import { Messages } from '../targets/messages.ts';
import { pascalOfSnake } from '../targets/names.ts';
import { WRAPPERS, wrapperText } from '../wrappers.ts';
import {
  BROKER_SCRIPTS_ATTRIBUTES,
  brokerFilesOf,
  brokerKindsOf,
  ENV_FILE,
  ENV_HEAD,
  envLinesOf,
  ownServerVariablesOf,
  passwordsOf,
  variablesOf,
} from './broker.ts';
import {
  addChoices,
  addService,
  FIRST_CONTRACT_VERSION,
  GENERATED,
  type IOutputRecord,
  type Layout,
  recordText,
} from './record.ts';
import { manifestHeldOf } from './manifest.ts';
import { REPORT_SINCE } from './reports.ts';
import { leavesOf, sidesOf } from './sides.ts';
import { stagingOf, sweepStaging } from './staging.ts';
import { type IProcedurePlaces, TODO_FILE, todoText } from './todo.ts';

// types

/** The languages `init` writes a service in. */
export const Language = Object.freeze({
  TYPESCRIPT: 'typescript',
  CSHARP: 'csharp',
  RUST: 'rust',
} as const);

export type Language = (typeof Language)[keyof typeof Language];

/** What the command line gave init, each flag as it came. */
export interface IInitFlags {
  readonly language?: readonly string[];
  readonly server?: readonly string[];
  readonly client?: readonly string[];
  readonly gateway?: boolean;
  readonly layout?: string;
  readonly contract?: string;
  readonly procedure?: readonly string[];
}

/** What `init` did, each path from the folder, with slashes. */
export interface IInitialized {
  readonly written: readonly string[];
  readonly kept: readonly string[];
  readonly appended: readonly string[];
  /** Whether the choices given are those `beadc.yaml` holds, or fewer: nothing written. */
  readonly nothing: boolean;
  /** What a later init from another beadc says of the folder's templates. */
  readonly notes: readonly string[];
  /** `BEADC-TODO.md`'s text, where a service init wrote it. */
  readonly todo?: string;
}

/** A service, as a language's printer writes it: what each of its sides holds. */
export interface IPlannedService {
  readonly name: string;
  /** Its `_bead` file's path under the output, the TypeScript target's. */
  readonly file: string;
  /** Its `.proto`'s C# namespace, or the output's, where it has a server or a client. */
  readonly namespace: string;
  /** Its package's module path under the Rust output's `services`. */
  readonly module: readonly string[];
  /** The requests and the procedures that notify its server holds. */
  readonly resolved: readonly IProcedureEntry[];
  /** The hooks those name. */
  readonly hooks: readonly string[];
  /** Whether the wiring makes its server. */
  readonly serving: boolean;
  /** The requests and the procedures that notify its client calls. */
  readonly calls: readonly IProcedureEntry[];
  /** The commands its client answers. */
  readonly commands: readonly IProcedureEntry[];
  /** Whether the wiring makes its client. */
  readonly calling: boolean;
}

/** What a language's printer writes a service from. */
export interface IProject {
  readonly name: string;
  readonly version: string;
  readonly layout: Layout;
  readonly out: string;
  /** The services its wiring holds, which main gives it. */
  readonly services: readonly IPlannedService[];
  /** The C# namespace its wiring is written in. */
  readonly wiringNamespace: string;
  readonly server?: readonly IWiredTransport[];
  readonly client?: readonly IWiredTransport[];
  /** Whether a gateway stands beside its server, on the in-memory transport. */
  readonly gateway: boolean;
  /** Whether the contract is init's own, whose `echo` is written whole. */
  readonly own: boolean;
  /** A message's C# type, by its full name, qualified from `global::`. */
  readonly csharpTypeOf: (fullName: string) => string;
  /** A message's Rust path, by its full name, from the crate's root. */
  readonly rustPathOf: (fullName: string) => string;
}

// a planned file: its text, and whether one there is beadc's to replace
interface IPlanned {
  readonly text: string;
  readonly replaces: boolean;
}

// what init chose, read from the flags
interface IChoices {
  readonly language?: Language;
  readonly server?: readonly TransportKind[];
  readonly client?: readonly TransportKind[];
  readonly gateway: boolean;
  readonly layout: Layout;
  readonly layoutGiven: boolean;
  readonly contract?: string;
  readonly procedures: readonly string[];
}

// constants

// what Windows PowerShell's `>` writes, which pwsh does not: a UTF-16 or a UTF-8 byte order mark,
// and CRLF
const UTF16_BOMS: readonly (readonly [number, number])[] = [
  [0xff, 0xfe],
  [0xfe, 0xff],
];
const UTF8_BOM = [0xef, 0xbb, 0xbf] as const;

const LANGUAGES: readonly string[] = Object.values(Language);
const KINDS: readonly string[] = ['websocket', 'http', 'mqtt', 'amqp'];
// the lines of context a run of a diff takes, those of POSIX `diff -u`
const CONTEXT = 3;
// the key a transport of a kind takes in beadc.yaml
const KEYS: Readonly<Record<TransportKind, string>> = Object.freeze({
  websocket: 'webSocket',
  http: 'http',
  mqtt: 'mqtt',
  amqp: 'amqp',
});

// * each language's generated code under its service's folder, one name in the three: Rust's is a
// module of its crate, and edition 2024 reserves `gen` (RFC 3513)
const OUT: Readonly<Record<Language, string>> = Object.freeze({
  [Language.TYPESCRIPT]: GENERATED,
  [Language.CSHARP]: GENERATED,
  [Language.RUST]: `src/${GENERATED}`,
});

const BUF = [
  "# buf's workspace, for an editor, for buf lint, and for buf generate where a project's own build",
  '# writes its messages: beadc passes buf a configuration of its own and never reads this file.',
  "# .beadc/include holds the editor's copy of Bead's options and protovalidate's, which beadc",
  '# generate writes.',
  'version: v2',
  'modules:',
  '  - path: proto',
  '    lint:',
  '      use: [STANDARD]',
  '      # bead.Raw, bead.Text and bead.Json serve many rpcs, as request and as response',
  '      except: [RPC_REQUEST_STANDARD_NAME, RPC_RESPONSE_STANDARD_NAME, RPC_REQUEST_RESPONSE_UNIQUE]',
  `  - path: ${EDITOR_COPY}`,
  '    lint:',
  '      use: [STANDARD]',
  "      # bead/options.proto's package is `bead`, as protobuf's own options name none",
  '      except: [PACKAGE_VERSION_SUFFIX]',
  "      # protovalidate's validate.proto is Buf's to lint, googleapis' google/api Google's",
  `      ignore: [${EDITOR_COPY}/${VALIDATE_FILE}, ${EDITOR_COPY}/${HTTP_FOLDER}]`,
  '',
].join('\n');

// the lines each kind of project adds to files it may already hold, each appended when absent
const CONTRACT_GIT: ReadonlyMap<string, readonly string[]> = new Map([
  ['.gitignore', ['.beadc/']],
  ['.gitattributes', ['beadc.sh text eol=lf', 'beadc.ps1 text eol=lf']],
]);

// the line `.gitattributes` holds for a folder of files beadc writes
const writtenAttributes = (folder: string): string => {
  return `${folder}/** text eol=lf linguist-generated=true`;
};

// the folder a C# service keeps its release's packages in
const PACKAGES = 'bead-release/';

// ! npm 12 installs an archive by its address only where the project allows it, and `root` allows
// those package.json names, never a dependency's own
const NPMRC = [
  '# Bead comes by the address of its release, which npm 12 installs only where this line allows it',
  'allow-remote=root',
];

const SERVICE_IGNORED: Readonly<Record<Language, readonly string[]>> = Object.freeze({
  [Language.TYPESCRIPT]: ['node_modules/', '.beadc/', '.env', TODO_FILE],
  // * the packages committed, which `dotnet new gitignore` leaves out by `*.nupkg`
  [Language.CSHARP]: ['bin/', 'obj/', `!${PACKAGES}*.nupkg`, '.beadc/', '.env', TODO_FILE],
  [Language.RUST]: ['/target/', '.beadc/', '.env', TODO_FILE],
});

// helpers

// why a wrapper's bytes differ, where Windows PowerShell's `>` gives the cause: none otherwise
const causeOf = (bytes: Uint8Array): string => {
  const [first, second, third] = bytes;
  const cause = UTF16_BOMS.some(([one, two]) => {
    return first === one && second === two;
  })
    ? 'a UTF-16 byte order mark'
    : first === UTF8_BOM[0] && second === UTF8_BOM[1] && third === UTF8_BOM[2]
      ? 'a UTF-8 byte order mark'
      : Buffer.from(bytes).includes('\r\n')
        ? 'CRLF'
        : undefined;

  return cause === undefined
    ? ''
    : `, by ${cause}: Windows PowerShell's > wrote it; run the line in PowerShell 7.6 (pwsh)`;
};

const protoOf = (name: string): string => {
  const pascal = pascalOfSnake(name);

  return [
    'syntax = "proto3";',
    '',
    `package ${name}.v1;`,
    '',
    'import "bead/options.proto";',
    '',
    // ! above the service, a blank line after it: a comment right above a declaration is its
    // description (decision 0022), in the blueprint and in every language's generated code
    '// To add a procedure, write it in the service below, with an id of its own, then generate its code:',
    '// bash beadc.sh generate, or ./beadc.ps1 generate in PowerShell.',
    '',
    `// ${pascal}'s service: its procedures, each with its id, which a peer calls it by.`,
    `service ${pascal}Service {`,
    '  option (bead.service) = {',
    '    id: 1',
    '    revision: 1',
    '    admission: {',
    '      none: {}',
    '    }',
    '  };',
    '',
    "  // Answers its request's text.",
    '  rpc Echo(bead.Text) returns (bead.Text) {',
    '    option (bead.procedure) = {id: 1};',
    '  }',
    '}',
    '',
  ].join('\n');
};

// ! executable where the file system holds a mode its writer may set: git on Windows records none,
// and a Windows folder Docker Desktop mounts refuses a mode to the image's user for a file the caller
// wrote, beadc.sh kept as it was printed
const makeExecutable = (path: string): void => {
  if ((statSync(path).mode & 0o111) === 0o111) {
    return;
  }

  try {
    chmodSync(path, 0o755);
  } catch (error) {
    if ((error as { code?: unknown }).code !== 'EPERM') {
      throw error;
    }
  }
};

// ! the mode a file is written with: .env its owner's alone, and one that is there its own, since an
// .npmrc may hold a token
const modeOf = (folder: string, path: string): { readonly mode: number } | undefined => {
  const there = join(folder, ...path.split('/'));

  return path === ENV_FILE
    ? { mode: 0o600 }
    : existsSync(there)
      ? { mode: statSync(there).mode & 0o777 }
      : undefined;
};

// the lines of `lines` that `text` does not hold yet
const absentOf = (text: string, lines: readonly string[]): readonly string[] => {
  const held = new Set(
    text.split('\n').map((line) => {
      return line.trim();
    })
  );

  return lines.filter((line) => {
    return !held.has(line);
  });
};

// whether the file at `path` holds `line`
const holdsLine = (path: string, line: string): boolean => {
  return existsSync(path) && absentOf(readFileSync(path, 'utf8'), [line]).length === 0;
};

// the kinds a side's flag gives, each once, in the order given
const kindsOf = (
  given: readonly string[] | undefined,
  flag: string
): TransportKind[] | undefined => {
  if (given === undefined) {
    return undefined;
  }

  const kinds = given.flatMap((each) => {
    return each.split(',').map((kind) => {
      return kind.trim();
    });
  });

  for (const kind of kinds) {
    if (!KINDS.includes(kind)) {
      throw new InputError(`--${flag} ${kind}: websocket, http, mqtt or amqp, a kind of transport`);
    }
  }

  return [...new Set(kinds)] as TransportKind[];
};

// the choices the flags give, each refused off its form before anything is read
const choicesOf = (flags: IInitFlags): IChoices => {
  const languages = flags.language ?? [];

  for (const language of languages) {
    if (!LANGUAGES.includes(language)) {
      throw new InputError(
        `--language ${language}: typescript, csharp or rust, the targets of this beadc`
      );
    }
  }

  if (new Set(languages).size > 1) {
    throw new InputError(
      `--language ${languages.join(', ')}: a service has one language; init the other in a folder of its own`
    );
  }

  const language = languages[0] as Language | undefined;
  const server = kindsOf(flags.server, 'server');
  const client = kindsOf(flags.client, 'client');

  if (language === undefined) {
    for (const [flag, given] of [
      ['server', flags.server],
      ['client', flags.client],
      ['gateway', flags.gateway === true ? true : undefined],
      ['layout', flags.layout],
      ['contract', flags.contract],
      ['procedure', flags.procedure],
    ] as const) {
      if (given !== undefined) {
        throw new InputError(
          `--${flag} is a service's: name its --language, or init the contract alone without it`
        );
      }
    }
  }

  if (language !== undefined && server === undefined && client === undefined) {
    throw new InputError(
      `--language ${language}: a service has a --server, a --client or both, each its transports' kinds`
    );
  }

  if (flags.gateway === true && server === undefined) {
    throw new InputError('--gateway serves a server: name its --server');
  }

  const layout = flags.layout ?? 'file';

  if (layout !== 'file' && layout !== 'procedure') {
    throw new InputError(`--layout ${layout}: file or procedure`);
  }

  // ! what the language's target wires, as generate holds it: AMQP 1.0 is no Rust binding's
  const target = language === undefined ? undefined : TARGETS[language];

  for (const kind of new Set([...(server ?? []), ...(client ?? [])])) {
    if (target !== undefined && !target.wiring.has(kind)) {
      throw new InputError(
        `--language ${String(language)} takes no ${kind}: the ${target.name} target wires no ${kind} (WIRING_UNGENERATED; docs/support.md, ${kind === 'amqp' ? "Rust's AMQP 1.0 binding" : 'the support matrix'})`
      );
    }
  }

  return {
    ...(language === undefined ? {} : { language }),
    ...(server === undefined ? {} : { server }),
    ...(client === undefined ? {} : { client }),
    gateway: flags.gateway === true,
    layout,
    layoutGiven: flags.layout !== undefined,
    ...(flags.contract === undefined ? {} : { contract: flags.contract }),
    procedures: [...new Set(flags.procedure ?? [])],
  };
};

// a side's transports, each under its kind's key
const transportsOf = (kinds: readonly TransportKind[]): IWiredTransport[] => {
  return kinds.map((kind) => {
    return { key: KEYS[kind], kind };
  });
};

// a path from `folder`, with slashes
const shownOf = (folder: string, path: string): string => {
  return relative(folder, path).split(nodePath.sep).join('/');
};

// the output that holds the wiring; ! refused where several do, before anything is written: init
// would add its choices to the first and leave the others as they are
const wiredOf = (config: IConfig): Output | undefined => {
  const wired = (config.outputs ?? []).filter((each) => {
    return each.wiring === true;
  });

  if (wired.length > 1) {
    throw new InputError(
      "this folder holds several wirings: init adds to a service's folder that holds one"
    );
  }

  return wired[0];
};

// the sides of `output` init adds to; never a client left out of the wiring, which is the application's
const wiredSidesOf = ({ server, client }: Output): Pick<Output, 'server' | 'client'> => {
  return {
    ...(server === undefined ? {} : { server }),
    ...(client === undefined || client.transports?.length === 0 ? {} : { client }),
  };
};

// the selectors `output` holds: the server's, or the client's where the server serves every procedure
const selectorsOf = (output: Output): string[] => {
  const { server, client } = wiredSidesOf(output);

  return (server?.procedures ?? client?.procedures ?? []).flatMap((selection) => {
    return selection.include ?? [];
  });
};

// the differences between the choices given and those `config` holds, each said as init says it;
// whether the given are more than the held besides
const differencesOf = (
  config: IConfig,
  details: { readonly choices: IChoices; readonly name: string; readonly folder: string }
): { readonly contrary: string[]; readonly more: boolean } => {
  const { choices, name } = details;
  const contrary: string[] = [];
  const held = config.init;

  if (held !== undefined && held.name !== name) {
    contrary.push(`init.name is ${held.name}; ${name} differs`);
  }

  const output = wiredOf(config);

  if (output === undefined) {
    // * a contract's folder: a service is added to it, its contract the folder's own
    if (choices.contract !== undefined) {
      contrary.push(
        `this folder's contract is its own, contract.version ${config.contract?.version ?? 'none'}; --contract ${choices.contract} differs`
      );
    }

    return { contrary, more: choices.language !== undefined };
  }

  if (choices.language === undefined) {
    return { contrary, more: false };
  }

  if (output.language !== choices.language) {
    contrary.push(
      `outputs' language is ${output.language}; --language ${choices.language} differs`
    );
  }

  if (choices.layoutGiven && held?.layout !== undefined && held.layout !== choices.layout) {
    contrary.push(`init.layout is ${held.layout}; --layout ${choices.layout} differs`);
  }

  const contract =
    config.sourceContract === undefined
      ? undefined
      : shownOf(details.folder, config.sourceContract.path);

  if ((choices.contract ?? undefined) !== contract) {
    contrary.push(
      `${contract === undefined ? "this folder's contract is its own" : `source.contract.path is ${contract}`}; ${choices.contract === undefined ? 'no --contract' : `--contract ${choices.contract}`} differs`
    );
  }

  const kindsHeld = (side: 'server' | 'client'): ReadonlySet<string> => {
    return new Set(
      (output[side]?.transports ?? []).flatMap((transport) => {
        return transport.kind === undefined ? [] : [transport.kind];
      })
    );
  };
  const more =
    (choices.server ?? []).some((kind) => {
      return !kindsHeld('server').has(kind);
    }) ||
    (choices.client ?? []).some((kind) => {
      return !kindsHeld('client').has(kind);
    }) ||
    (choices.gateway && output.gateway === undefined) ||
    // * a side none of whose `include` lists, each alone in its selection, names it: whether another selection
    // holds it is the blueprint's to say
    choices.procedures.some((selector) => {
      return Object.values(wiredSidesOf(output)).some(({ procedures }) => {
        return (
          procedures?.some(({ include = [], ...rest }) => {
            return Object.keys(rest).length === 0 && include.includes(selector);
          }) === false
        );
      });
    });

  return { contrary, more };
};

// the choices an output of a second init's `beadc.yaml` holds, read as the flags give them: each
// side's kinds in their order, its gateway and its selectors; the rest as `choices` gives them, a
// contrary one refused first
const heldChoicesOf = (
  output: NonNullable<IConfig['outputs']>[number],
  details: { readonly layout: Layout; readonly choices: IChoices }
): IChoices => {
  const kindsOf = (side: 'server' | 'client'): TransportKind[] | undefined => {
    const held = output[side];

    // * a client with no transport is the application's to make: no choice of init's
    return held?.transports === undefined || held.transports.length === 0
      ? undefined
      : [
          ...new Set(
            held.transports.flatMap((transport) => {
              return transport.kind === undefined ? [] : [transport.kind];
            })
          ),
        ];
  };
  const server = kindsOf('server');
  const client = kindsOf('client');
  // ! a side the flags give and the output does not hold is no held choice
  const { server: _server, client: _client, ...rest } = details.choices;

  return {
    ...rest,
    ...(server === undefined ? {} : { server }),
    ...(client === undefined ? {} : { client }),
    gateway: output.gateway !== undefined,
    layout: details.layout,
    procedures: selectorsOf(output),
  };
};

// a second init's choices: what `beadc.yaml` held, and each one the flags add, held first; every
// procedure where the held select every one, and the held selectors kept where the flags name none
const mergedOf = (before: IChoices, given: IChoices): IChoices => {
  const sideOf = (side: 'server' | 'client'): TransportKind[] | undefined => {
    const kinds = [...(before[side] ?? []), ...(given[side] ?? [])];

    return before[side] === undefined && given[side] === undefined
      ? undefined
      : [...new Set(kinds)];
  };
  const server = sideOf('server');
  const client = sideOf('client');

  return {
    ...given,
    ...(server === undefined ? {} : { server }),
    ...(client === undefined ? {} : { client }),
    gateway: before.gateway || given.gateway,
    layout: before.layout,
    // ! a choice absent from the flags removes nothing: no --procedure keeps the selectors held
    procedures:
      before.procedures.length === 0
        ? []
        : [...new Set([...before.procedures, ...given.procedures])],
  };
};

// what a second init's choices add to a file the first init wrote, as a unified diff's lines without its
// headers (POSIX `diff -u`): each run of lines `after` adds to `before`, by their longest common
// subsequence, `+` before each and `-` before each one they replace, among the lines around it; `...`
// between two hunks; none where it adds none
const linesAddedOf = (before: string, after: string): string[] => {
  // * the last line's end opens no other
  const was = before.replace(/\n$/u, '').split('\n');
  const is = after.replace(/\n$/u, '').split('\n');
  // * the longest common subsequence's length of each pair of suffixes
  const common = Array.from({ length: was.length + 1 }, () => {
    return Array.from({ length: is.length + 1 }, () => {
      return 0;
    });
  });

  for (let one = was.length - 1; one >= 0; one -= 1) {
    for (let other = is.length - 1; other >= 0; other -= 1) {
      const row = common[one] as number[];

      row[other] =
        was[one] === is[other]
          ? (common[one + 1]?.[other + 1] ?? 0) + 1
          : Math.max(common[one + 1]?.[other] ?? 0, row[other + 1] ?? 0);
    }
  }

  // * each line marked: ` ` kept, `-` replaced, `+` added
  const marked: string[] = [];
  let one = 0;
  let other = 0;

  while (one < was.length || other < is.length) {
    if (one < was.length && other < is.length && was[one] === is[other]) {
      marked.push(` ${was[one] ?? ''}`);
      one += 1;
      other += 1;
    } else if (
      other === is.length ||
      (one < was.length && (common[one + 1]?.[other] ?? 0) >= (common[one]?.[other + 1] ?? 0))
    ) {
      marked.push(`-${was[one] ?? ''}`);
      one += 1;
    } else {
      marked.push(`+${is[other] ?? ''}`);
      other += 1;
    }
  }

  // ! one line of context places no run in main, whose `},` are many
  const shown = marked.map((_, index) => {
    return marked.slice(Math.max(0, index - CONTEXT), index + CONTEXT + 1).some((line) => {
      return !line.startsWith(' ');
    });
  });

  // ! two services alike have their three lines alike: a hunk takes the lines above it until it has one
  // place, in the file as it was and as the hunks above it leave it
  const sideOf = (lines: readonly string[], mark: string): string[] => {
    return lines.flatMap((line) => {
      return line.startsWith(mark) ? [] : [line.slice(1)];
    });
  };
  const isPlaced = (start: number, end: number): boolean => {
    const old = sideOf(marked.slice(start, end), '+');

    return [
      was,
      [...sideOf(marked.slice(0, start), '-'), ...sideOf(marked.slice(start), '+')],
    ].every((text) => {
      return (
        text.filter((_, at) => {
          return old.every((line, index) => {
            return text[at + index] === line;
          });
        }).length === 1
      );
    });
  };

  for (let end = marked.length; end > 0; end -= 1) {
    let start = end;

    while (
      shown[end] !== true &&
      start > 0 &&
      (shown[start - 1] === true || (start < end && !isPlaced(start, end)))
    ) {
      start -= 1;
      shown[start] = true;
    }
  }

  return marked.flatMap((line, index) => {
    const opens = shown[index] === true && shown[index - 1] === false;

    return shown[index] === true
      ? [...(opens && shown.indexOf(true) < index ? ['...'] : []), line]
      : [];
  });
};

// the diagnostics a check gives, one a line, as `beadc check` prints them
const linesOf = (diagnostics: Parameters<typeof hasError>[0]): string => {
  return diagnostics
    .map((diagnostic) => {
      return formatDiagnostic(diagnostic, ErrorFormat.TEXT);
    })
    .join('\n');
};

// the services the wiring of an output holds, each as a printer writes it
const plannedOf = (details: {
  readonly cut: ReturnType<typeof cutOf>;
  readonly namespaceOf: (file: string | undefined) => string;
  readonly packageOf: (file: string | undefined) => string;
}): IPlannedService[] => {
  const { cut } = details;

  if (cut.wiring === undefined) {
    throw new Error("a service's output holds its wiring");
  }

  // ! main gives the wiring one member a service it holds, and the compiler refuses any other
  return wiringModelOf(cut, cut.wiring).services.map(({ service, server, client }) => {
    const packageName = details.packageOf(service.proto?.file);

    return {
      name: service.serviceName,
      file:
        service.proto === undefined
          ? `${service.serviceName.slice(0, 1).toLowerCase()}${service.serviceName.slice(1)}_bead.ts`
          : service.proto.file.replace(/\.proto$/u, '_bead.ts'),
      namespace: details.namespaceOf(service.proto?.file),
      module: packageName === '' ? [] : packageName.split('.'),
      resolved: server?.answered ?? [],
      hooks: (server?.hooks ?? []).map((hook) => {
        return hook.name;
      }),
      serving: server !== undefined,
      calls: client?.answered ?? [],
      commands: client?.commands ?? [],
      calling: client !== undefined,
    };
  });
};

// the files each language's resolvers and calls are written in
const PLACES = Object.freeze({
  [Language.TYPESCRIPT]: {
    file: 'src/resolvers.ts',
    folder: 'src/resolvers/<service>/',
    index: 'src/resolvers/<service>.ts',
    calls: 'src/calls.ts',
  },
  [Language.CSHARP]: {
    file: 'Resolvers.cs',
    folder: 'Resolvers/<Service>/',
    index: 'Resolvers/<Service>ResolversOf.cs',
    calls: 'Calls.cs',
  },
  [Language.RUST]: {
    file: 'src/resolvers.rs',
    folder: 'src/resolvers/<service>/',
    index: 'src/resolvers/<service>.rs',
    calls: 'src/calls.rs',
  },
});

// where a new procedure's parts go, by the project's language, its layout and its sides
const placesOf = (
  project: IProject,
  details: Pick<IProcedurePlaces, 'proto' | 'selected'> & { readonly language: Language }
): IProcedurePlaces => {
  const { language, ...given } = details;
  const { served, calling } = sidesOf(project);
  const { file, folder, index, calls } = PLACES[language];

  return {
    ...given,
    ...(served.length === 0
      ? {}
      : {
          resolver:
            project.layout === 'file'
              ? `\`${file}\``
              : `a file of its own under \`${folder}\`, which \`${index}\` names`,
        }),
    ...(calling.length === 0 ? {} : { calls }),
  };
};

// definition

/**
 * Writes `name` into `options.folder` by `options.flags`: a contract, or one service, its wrappers
 * filled with `options.version`; or nothing, where `beadc.yaml` holds the same choices or more.
 * Each language's printer writes a service's own files; `options.rename` moves each file into place.
 * Throws an {@link InputError} for every refusal, before anything is written.
 */
export const initProject = async (
  name: string | undefined,
  options: {
    readonly folder: string;
    readonly version: string;
    readonly flags?: IInitFlags;
    /** Moves a file into place, `renameSync` unless a test gives a move that fails. */
    readonly rename?: (from: string, to: string) => void;
  }
): Promise<IInitialized> => {
  const { folder, version } = options;
  const rename = options.rename ?? renameSync;
  const hadBeadc = existsSync(join(folder, BEADC_FOLDER));

  if (name === undefined) {
    throw new InputError("init names the project: beadc init <name>, a proto package's part");
  }

  if (!INIT_NAME.test(name)) {
    throw new InputError(
      `init ${name}: a proto package's part is due, buf's lower snake case: words of lower-case letters and digits, one _ between two, a letter first, at most 57 characters, so that each token init derives from it fits spec 15.16's 64`
    );
  }

  const given = choicesOf(options.flags ?? {});
  let choices = given;

  if (given.contract !== undefined) {
    const target = nodePath.resolve(folder, given.contract);

    if (!isInside(folder, { target, path: nodePath })) {
      throw new InputError(
        `--contract: ${given.contract} is outside the folder init runs in, which is all the image sees; bring the contract under it, as a submodule, a subtree or a copy`
      );
    }

    choices = { ...given, contract: shownOf(folder, target) || '.' };
  }
  const configPath = join(folder, CONFIG_FILE);
  const existing = existsSync(configPath) ? readFileSync(configPath, 'utf8') : undefined;
  const held =
    existing === undefined ? undefined : parseConfig(existing, { folder, path: nodePath });

  sweepStaging(folder);

  if (held !== undefined && held.init === undefined) {
    throw new InputError(`${CONFIG_FILE} holds no init choices: init writes into a folder it made`);
  }

  const notes =
    held?.init !== undefined && held.init.beadc !== version
      ? [`this project's files are beadc ${held.init.beadc}'s templates; this is ${version}`]
      : [];

  let selectorCheckOnly = false;

  if (held !== undefined) {
    const { contrary, more } = differencesOf(held, { choices, name, folder });

    if (contrary.length > 0) {
      throw new InputError(contrary.join('\n'));
    }

    const output = wiredOf(held);
    const checksSelectors =
      choices.procedures.length > 0 &&
      output !== undefined &&
      Object.values(wiredSidesOf(output)).some(({ procedures }) => {
        return procedures === undefined;
      });

    if (!more && !checksSelectors) {
      return { written: [], kept: [], appended: [], nothing: true, notes };
    }

    selectorCheckOnly = !more;
  }

  // * a service's folder that takes one more choice: what it held, and the choices merged, whose
  // files alone it writes
  const heldOutput = held === undefined ? undefined : wiredOf(held);
  const before =
    heldOutput === undefined
      ? undefined
      : heldChoicesOf(heldOutput, { layout: held?.init?.layout ?? 'file', choices });
  const merged = before === undefined ? choices : mergedOf(before, choices);
  const planned = new Map<string, IPlanned>();
  const fresh = held === undefined;
  const own = choices.contract === undefined;

  // * the contract's files, where the folder holds none yet
  if (fresh && own) {
    planned.set(`proto/${name}/v1/${name}.proto`, { text: protoOf(name), replaces: false });
    planned.set('buf.yaml', { text: BUF, replaces: false });
  }

  const wrappers = new Map(
    (selectorCheckOnly ? [] : WRAPPERS).map((wrapper) => {
      return [wrapper, wrapperText(wrapper, { version })] as const;
    })
  );
  const kept: string[] = [];

  for (const [wrapper, text] of wrappers) {
    const path = join(folder, wrapper);

    if (existsSync(path)) {
      const bytes = readFileSync(path);

      if (bytes.toString('utf8') !== text) {
        throw new InputError(
          `init writes ${wrapper}, which is there and differs from beadc ${version}'s${causeOf(bytes)}: init writes over no file`
        );
      }

      kept.push(wrapper);
    } else {
      planned.set(wrapper, { text, replaces: false });
    }
  }

  const ownedLines = new Map(CONTRACT_GIT);
  // * where a project already written has its blueprint, which a later init leaves there
  const blueprintFolder =
    held?.blueprint === undefined ? GENERATED : shownOf(folder, nodePath.dirname(held.blueprint));

  // a blueprint beside beadc.yaml has no folder of its own
  if (blueprintFolder !== '') {
    ownedLines.set('.gitattributes', [
      ...(ownedLines.get('.gitattributes') ?? []),
      writtenAttributes(blueprintFolder),
    ]);
  }

  if (choices.language === undefined) {
    // * a contract alone: its beadc.yaml, no output
    planned.set(CONFIG_FILE, {
      text: recordText({
        beadc: version,
        name,
        contract: FIRST_CONTRACT_VERSION,
        roots: ['proto'],
      }),
      replaces: false,
    });

    return commit(folder, { planned, kept, ownedLines, notes, version, rename });
  }

  // * a service: its contract read, its output planned, generate's files planned beside init's
  const language = choices.language;
  const contractFolder =
    choices.contract === undefined ? undefined : nodePath.resolve(folder, choices.contract);
  let contractVersion = held?.contract?.version ?? FIRST_CONTRACT_VERSION;
  let roots = ['proto'];

  if (contractFolder !== undefined && choices.contract !== undefined) {
    if (!isInside(folder, { target: contractFolder, path: nodePath })) {
      throw new InputError(
        `--contract: ${choices.contract} is outside the folder init runs in, which is all the image sees; bring the contract under it, as a submodule, a subtree or a copy`
      );
    }

    const contractConfig = join(contractFolder, CONFIG_FILE);

    if (!existsSync(contractConfig)) {
      throw new InputError(
        `--contract ${choices.contract} holds no ${CONFIG_FILE}, which states the contract's version`
      );
    }

    const contract = parseConfig(readFileSync(contractConfig, 'utf8'), {
      folder: contractFolder,
      path: nodePath,
    });

    if (contract.contract === undefined || !('proto' in contract.source)) {
      throw new InputError(
        `--contract ${choices.contract}: its ${CONFIG_FILE} holds no contract.version, which its owner moves at each release, or no .proto roots`
      );
    }

    contractVersion = contract.contract.version;
    roots = contract.source.proto.map((root) => {
      return shownOf(folder, root);
    });
  }

  // * where a project already written has its generated code, which a later init leaves there
  const out = heldOutput === undefined ? OUT[language] : shownOf(folder, heldOutput.out);
  // the output a service's choices write
  const outputOf = (chosen: IChoices): IOutputRecord => {
    return {
      language,
      out,
      ...(chosen.server === undefined ? {} : { server: transportsOf(chosen.server) }),
      ...(chosen.client === undefined ? {} : { client: transportsOf(chosen.client) }),
      procedures: chosen.procedures,
      gateway: chosen.gateway,
    };
  };
  const output = outputOf(merged);

  if (heldOutput === undefined) {
    // ! generate takes out of an output's folder what it does not write there: the service's is its own
    const target = nodePath.resolve(folder, out);
    const taken = (held?.outputs ?? []).findIndex((each) => {
      return (
        isInside(each.out, { target, path: nodePath }) ||
        isInside(target, { target: each.out, path: nodePath })
      );
    });

    if (taken >= 0) {
      throw new InputError(
        `init writes the service's code in ${out}, and outputs[${String(taken)}].out of beadc.yaml is that folder, one inside it or one that holds it: give that output another`
      );
    }
  }

  const configText =
    existing === undefined
      ? recordText({
          beadc: version,
          name,
          ...(own ? { contract: contractVersion } : {}),
          ...(choices.contract === undefined
            ? {}
            : { sourceContract: { path: choices.contract, version: contractVersion } }),
          roots,
          layout: merged.layout,
          output,
        })
      : before === undefined
        ? addService(existing, { layout: merged.layout, output })
        : addChoices(existing, { output, selectors: choices.procedures });

  planned.set(CONFIG_FILE, { text: configText, replaces: true });

  // * the shadow project: what init writes, beside a copy of its contract, checked and generated
  // as generate would, inside the project, before anything moves
  const stage = stagingOf(folder);
  const shadow = join(stage, 'new');

  mkdirSync(shadow, { recursive: true });

  try {
    for (const [path, { text }] of planned) {
      mkdirSync(dirname(join(shadow, path)), { recursive: true });
      writeFileSync(join(shadow, path), text);
    }

    for (const root of roots) {
      if (existsSync(join(folder, root)) && !existsSync(join(shadow, root))) {
        cpSync(join(folder, root), join(shadow, root), { recursive: true });
      }
    }

    if (contractFolder !== undefined && choices.contract !== undefined) {
      cpSync(join(contractFolder, CONFIG_FILE), join(shadow, choices.contract, CONFIG_FILE));
    }

    const config = parseConfig(configText, { folder: shadow, path: nodePath });

    checkContract(config);

    const checked = checkRoots('proto' in config.source ? config.source.proto : []);

    if (hasError(checked.diagnostics) || checked.blueprint === undefined) {
      throw new InputError(`the contract does not check:\n${linesOf(checked.diagnostics)}`);
    }

    const ungenerated = ungeneratedOf(config, { checked });

    if (hasError(ungenerated)) {
      throw new InputError(linesOf(ungenerated));
    }

    const firstOutput = wiredOf(config);

    if (firstOutput === undefined) {
      throw new Error('a service init plans one output');
    }

    const { blueprint } = checked;

    if (heldOutput !== undefined) {
      const sides = Object.fromEntries(
        Object.entries(wiredSidesOf(firstOutput)).flatMap(([side, { procedures }]) => {
          return procedures === undefined
            ? [[side, { procedures: [{ include: choices.procedures }] }]]
            : [];
        })
      );
      const key = `outputs[${String(config.outputs?.indexOf(firstOutput) ?? 0)}]`;
      const unmatched = selectionFindingsOf(blueprint, { sides, key })
        .filter(({ rule }) => {
          return rule === 'SELECTOR_UNMATCHED';
        })
        .map(({ rule, message }) => {
          return diagnosticOf(rule, { message, place: { file: CONFIG_FILE } });
        });

      if (unmatched.length > 0) {
        throw new InputError(linesOf(unmatched));
      }

      // ! init adds to one `include` list alone: a selector any other selection leaves out is refused,
      // never said to be added
      for (const side of ['server', 'client'] as const) {
        const procedures =
          merged[side] === undefined || heldOutput[side] === undefined
            ? undefined
            : firstOutput[side]?.procedures;
        const lost = leftOutOf(blueprint, { procedures, selectors: choices.procedures });

        if (lost.length > 0) {
          throw new InputError(
            `init adds a procedure to one \`include\` list alone, and ${side}.procedures, another selection, leaves out ${lost.join(', ')}: select it there in beadc.yaml, run generate, then run init again`
          );
        }
      }

      // * each selector asked was held already, by a selection that does not name it
      if (configText === existing) {
        return { written: [], kept: [], appended: [], nothing: true, notes };
      }
    }

    const plan = planOf(config, checked);
    const removals = new Map<string, string>();
    const handledWiring = new Set<string>();

    if (language === 'csharp' && existing !== undefined && heldOutput !== undefined) {
      const oldConfig = parseConfig(existing, { folder: shadow, path: nodePath });
      const oldOutput = wiredOf(oldConfig);

      if (oldOutput === undefined) {
        throw new Error('a second service init reads one wiring');
      }

      // Compare the generated text for each set of choices. The old header alone does not show
      // whether the project edited a file, and a sibling output can write its own BeadServed.cs.
      const wiringPlanOf = (config: IConfig, output: Output) => {
        return planOf(
          { ...config, outputs: [{ ...output, messages: Messages.EXTERNAL }] },
          checked
        );
      };
      const oldWiring = wiringPlanOf(oldConfig, oldOutput);
      const newWiring = wiringPlanOf(config, firstOutput);

      for (const name of [SERVED_FILE, WIRING_FILE]) {
        const oldFile = oldWiring.files.find(({ path }) => {
          return nodePath.basename(path) === name;
        });
        const newFile = newWiring.files.find(({ path }) => {
          return nodePath.basename(path) === name;
        });

        if (oldFile === undefined || newFile === undefined || oldFile.path === newFile.path) {
          continue;
        }

        const path = shownOf(shadow, oldFile.path);

        if (
          !plan.files.some((file) => {
            return file.path === oldFile.path;
          })
        ) {
          removals.set(path, oldFile.content);
        }
        const target = shownOf(shadow, newFile.path);
        const there = join(folder, target);

        checkOutputPath(folder, { target: dirname(there), key: 'init' });
        const entry = lstatSync(there, { throwIfNoEntry: false });

        if (entry === undefined) {
          planned.set(target, { text: newFile.content, replaces: false });
        } else if (!entry.isFile() || readFileSync(there, 'utf8') !== newFile.content) {
          notes.push(`left ${target}: it differs from the wiring beadc writes`);
        }
        handledWiring.add(target);
      }
    }

    for (const file of plan.files) {
      const path = shownOf(shadow, file.path);

      if (!handledWiring.has(path)) {
        planned.set(path, { text: file.content, replaces: true });
      }
    }

    // * what each printer names its messages by: C#'s types and Rust's paths, from buf's set
    const set =
      checked.set === undefined ? [] : fromBinary(FileDescriptorSetSchema, checked.set).file;
    const { messageTypesOf, namespaceOfFile } = await import('../targets/csharp/csharp.ts');
    const { messagePathsOf } = await import('../targets/rust/rust.ts');
    const csharpTypes = messageTypesOf(set);
    const rustPaths = messagePathsOf(set);
    const files = new Map(
      set.map((file) => {
        return [file.name, file] as const;
      })
    );
    const namespaceOf = (file: string | undefined): string => {
      const descriptor = file === undefined ? undefined : files.get(file);

      return descriptor === undefined ? '' : namespaceOfFile(descriptor);
    };
    // the project a printer writes from an output's sides and the choices that wrote them
    const projectOf = (sides: ISides, chosen: IOutputRecord): IProject => {
      const cut = cutOf(blueprint, sides);

      return {
        name,
        version,
        layout: merged.layout,
        out,
        services: plannedOf({
          cut,
          namespaceOf,
          packageOf: (file) => {
            return (file === undefined ? undefined : files.get(file))?.package ?? '';
          },
        }),
        wiringNamespace: namespaceOf(leadOf(cut)?.proto?.file),
        ...(chosen.server === undefined ? {} : { server: chosen.server }),
        ...(chosen.client === undefined ? {} : { client: chosen.client }),
        gateway: chosen.gateway && chosen.server !== undefined,
        own,
        csharpTypeOf: (fullName) => {
          return csharpTypes.get(fullName) ?? fullName;
        },
        rustPathOf: (fullName) => {
          const path = rustPaths.get(fullName);

          return path === undefined || path.startsWith('::')
            ? (path ?? fullName)
            : `crate::generated::${path}`;
        },
      };
    };
    const project = projectOf(firstOutput, output);
    const printer =
      language === 'typescript'
        ? (await import('./typescript.ts')).typescriptProject
        : language === 'csharp'
          ? (await import('./csharp.ts')).csharpProject
          : (await import('./rust.ts')).rustProject;

    // * init's own files: the printer's and the brokers', each a path of its own
    const ownOf = (of: IProject): ReadonlyMap<string, string> => {
      return new Map([...printer(of), ...brokerFilesOf(of)]);
    };
    const mine = ownOf(project);
    // ! a second init writes the files its choices plan that the held ones did not: a file both
    // plan is the project's now, and BEADC-TODO.md gives each line the choices added to it
    const previous =
      before === undefined || heldOutput === undefined
        ? new Map<string, string>()
        : ownOf(projectOf(heldOutput, outputOf(before)));
    const additions = [...mine].flatMap(([path, text]) => {
      const was = previous.get(path);

      if (was === undefined) {
        return [];
      }

      const there = join(folder, ...path.split('/'));
      // ! a manifest as the project has it: an earlier beadc's names another release of Bead, and
      // may lack a dependency today's names from the start
      const held = existsSync(there)
        ? manifestHeldOf(was, { path, held: readFileSync(there, 'utf8'), after: text })
        : { was, after: text, unread: [] };
      const lines = linesAddedOf(held.was, held.after);

      return lines.length === 0 && held.unread.length === 0
        ? []
        : [{ path, lines, unread: held.unread }];
    });

    for (const [path, text] of mine) {
      if (!previous.has(path)) {
        planned.set(path, { text, replaces: false });
      }
    }

    // * .env: each password the service's brokers need, drawn where it holds none yet
    const envPath = join(folder, ENV_FILE);
    const envBefore = existsSync(envPath) ? readFileSync(envPath, 'utf8') : undefined;
    const envHeld = new Set(
      (envBefore ?? '').split('\n').map((line) => {
        return line.split('=')[0]?.trim() ?? '';
      })
    );
    const drawn = envLinesOf(
      passwordsOf(project).filter((variable) => {
        return !envHeld.has(variable.name);
      })
    );
    const appends: string[] = [];

    if (drawn.length > 0) {
      const separator =
        envBefore === undefined || envBefore === '' || envBefore.endsWith('\n') ? '' : '\n';

      planned.set(ENV_FILE, {
        text: `${
          envBefore === undefined
            ? `${ENV_HEAD.join('\n')}
`
            : `${envBefore}${separator}`
        }${drawn.join('\n')}
`,
        replaces: true,
      });

      if (envBefore !== undefined) {
        appends.push(ENV_FILE);
      }
    }

    const npmrc = join(folder, '.npmrc');
    const [, allowsRemote] =
      language === 'typescript' && existsSync(npmrc)
        ? (/^\s*allow-remote\s*=\s*(\S*)/mu.exec(readFileSync(npmrc, 'utf8')) ?? [])
        : [];
    const todo = todoText({
      language,
      name,
      version,
      procedure: placesOf(project, {
        language,
        ...(own ? { proto: `proto/${name}/v1/${name}.proto` } : {}),
        // * read off the file as written: a client just brought into the wiring has a list of its own
        // ! a selector of a service whole takes each procedure the service gains
        selected: selectorsOf(firstOutput).some((selector) => {
          return !selector.endsWith('/*');
        }),
      }),
      leaves: project.services.some((service) => {
        return (
          (service.serving && (service.hooks.length > 0 || leavesOf(project, service.resolved))) ||
          leavesOf(project, service.commands)
        );
      }),
      ignoresPackages: language === 'csharp' && holdsLine(join(folder, '.gitignore'), PACKAGES),
      ...(allowsRemote === undefined ? {} : { allowsRemote }),
      ...(choices.contract === undefined
        ? {}
        : { contract: { path: choices.contract, version: contractVersion } }),
      variables: variablesOf(project),
      ownServer: ownServerVariablesOf(project),
      kinds: [...(project.server ?? []), ...(project.client ?? [])].map((transport) => {
        return transport.kind;
      }),
      gateway: project.gateway,
      brokers: brokerKindsOf(project),
      additions,
      ...(held?.init !== undefined && compareVersions(held.init.beadc, REPORT_SINCE) < 0
        ? { unreported: held.init.beadc }
        : {}),
    });

    planned.set(TODO_FILE, { text: todo, replaces: true });

    // ! a project that says itself what npm may fetch keeps its own word
    if (language === 'typescript' && allowsRemote === undefined) {
      ownedLines.set('.npmrc', NPMRC);
    }

    ownedLines.set('.gitignore', [
      ...new Set([...(ownedLines.get('.gitignore') ?? []), ...SERVICE_IGNORED[language]]),
    ]);

    ownedLines.set('.gitattributes', [
      ...new Set([...(ownedLines.get('.gitattributes') ?? []), writtenAttributes(out)]),
    ]);

    if (brokerKindsOf(project).length > 0) {
      ownedLines.set('.gitattributes', [
        ...(ownedLines.get('.gitattributes') ?? []),
        BROKER_SCRIPTS_ATTRIBUTES,
      ]);
    }

    return {
      ...commit(folder, {
        planned,
        kept,
        ownedLines,
        appends,
        notes,
        version,
        stage,
        rename,
        removals,
      }),
      todo,
    };
  } finally {
    rmSync(stage, { recursive: true, force: true });

    // ! a refusal writes nothing: the editor's folder the staging made goes with it
    const beadc = join(folder, BEADC_FOLDER);

    if (!hadBeadc && existsSync(beadc) && readdirSync(beadc).length === 0) {
      rmSync(beadc, { recursive: true, force: true });
    }
  }
};

// * all or nothing: each planned path refused where it is there and is not beadc's own, each new
// file staged, then moved into place, `beadc.yaml` last, each one replaced put back on a failure
const commit = (
  folder: string,
  details: {
    readonly planned: Map<string, IPlanned>;
    readonly kept: readonly string[];
    readonly ownedLines: ReadonlyMap<string, readonly string[]>;
    /** The files planned whole that only add lines to one there, `.env` among them. */
    readonly appends?: readonly string[];
    readonly removals?: ReadonlyMap<string, string>;
    readonly notes: readonly string[];
    readonly version: string;
    readonly stage?: string;
    readonly rename: (from: string, to: string) => void;
  }
): IInitialized => {
  const { rename } = details;
  const { planned } = details;
  const appended: string[] = [...(details.appends ?? [])];
  const notes = [...details.notes];
  const removed: string[] = [];

  for (const [file, lines] of details.ownedLines) {
    const path = join(folder, file);
    const before = existsSync(path) ? readFileSync(path, 'utf8') : '';
    const absent = absentOf(before, lines);

    if (absent.length > 0) {
      const separator = before === '' || before.endsWith('\n') ? '' : '\n';

      planned.set(file, { text: `${before}${separator}${absent.join('\n')}\n`, replaces: true });
      appended.push(file);
    }
  }

  for (const [path, { replaces }] of planned) {
    if (!replaces && existsSync(join(folder, ...path.split('/')))) {
      throw new InputError(
        `init writes ${path}, which is there and is not beadc's own: init writes over no file`
      );
    }
  }

  const stage = details.stage ?? stagingOf(folder);
  const staged = join(stage, 'staged');
  const old = join(stage, 'old');
  // ! beadc.yaml last: a folder whose beadc.yaml is the old one holds the old choices whole
  const order = [...(details.removals?.keys() ?? []), ...planned.keys()].sort((one, other) => {
    return Number(one === CONFIG_FILE) - Number(other === CONFIG_FILE);
  });
  const moved: { readonly path: string; readonly replaced: boolean }[] = [];

  try {
    for (const [path, { text }] of planned) {
      const target = join(staged, ...path.split('/'));

      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, text, modeOf(folder, path));
    }

    for (const path of order) {
      const target = join(folder, ...path.split('/'));
      const replaced = existsSync(target);
      const expected = details.removals?.get(path);

      if (expected !== undefined) {
        checkOutputPath(folder, { target: dirname(target), key: 'init' });
        const entry = lstatSync(target, { throwIfNoEntry: false });

        if (entry === undefined) {
          continue;
        }

        if (!entry.isFile() || readFileSync(target, 'utf8') !== expected) {
          notes.push(`left ${path}: it differs from the wiring beadc writes`);
          continue;
        }
      }

      if (replaced) {
        mkdirSync(dirname(join(old, ...path.split('/'))), { recursive: true });
        renameSync(target, join(old, ...path.split('/')));
      }

      moved.push({ path, replaced });

      if (expected === undefined) {
        mkdirSync(dirname(target), { recursive: true });
        rename(join(staged, ...path.split('/')), target);
      } else {
        removed.push(path);
      }
    }
  } catch (error) {
    // * undone in reverse: each new file taken out, each old one moved back
    for (const { path, replaced } of moved.reverse()) {
      const target = join(folder, ...path.split('/'));

      rmSync(target, { force: true });

      if (replaced) {
        renameSync(join(old, ...path.split('/')), target);
      }
    }

    throw error;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }

  if (planned.has('beadc.sh') || details.kept.includes('beadc.sh')) {
    makeExecutable(join(folder, 'beadc.sh'));
  }

  writeEditorCopy(folder);

  const editorCopies = [...BEADC_FILES].map((file) => {
    return `${EDITOR_COPY}/${file}`;
  });

  return {
    written: [
      ...order.filter((path) => {
        return planned.has(path) && !appended.includes(path);
      }),
      ...editorCopies,
    ],
    kept: details.kept,
    appended,
    nothing: false,
    notes: [
      ...notes,
      ...removed.map((path) => {
        return `removed ${path}, its wiring moved`;
      }),
    ],
  };
};

/** What `beadc init` prints once it ran: what it did, then the next commands. */
export const initLines = (initialized: IInitialized): readonly string[] => {
  if (initialized.nothing) {
    return [...initialized.notes, 'nothing to add'];
  }

  return [
    ...initialized.notes,
    ...initialized.written.map((path) => {
      return `wrote ${path}`;
    }),
    ...initialized.kept.map((path) => {
      return `kept ${path}, beadc's own`;
    }),
    ...initialized.appended.map((path) => {
      return `appended to ${path}`;
    }),
    ...(initialized.todo === undefined
      ? [
          'next, in bash or in PowerShell 7.6:',
          '  ./beadc.sh blueprint',
          '  ./beadc.ps1 blueprint',
          'and, since git on Windows records no mode:',
          '  git add --chmod=+x beadc.sh',
        ]
      : ['', ...initialized.todo.trimEnd().split('\n')]),
  ];
};
