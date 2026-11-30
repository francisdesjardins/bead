// ── Config ────────────────────────────────────────────────────────────────────

// `beadc.yaml`, at a project's root: its `version`, its `source` — `.proto` roots, or a blueprint —
// where `beadc blueprint` writes, the `outputs` `beadc generate` writes, a language and a folder
// each, TypeScript, C# or Rust, and whether `generate` takes out what it no longer writes, `clean`, buf's
// opt-in, off unless set; its HTTP prefix, the OpenAPI document `generate` writes (decision 0037),
// and each output's `server`, `client` and `gateway`, each its own selection of procedures, and the
// procedures each transport of its server takes (decision 0048). Every path stays under the folder
// that holds it, since the image sees nothing else; no output's folder holds another's, or another's messages, nor lies in one; a key
// beadc does not read is refused, never left unchecked. An earlier release's, which `beadc breaking`
// compares against, is read for its `version`, its `source` and its `blueprint` alone.

// dependencies

import type { PlatformPath } from 'node:path';

import { parse } from 'yaml';

import { InputError } from './diagnostics.ts';
import type { ProcedureKind } from './model/blueprint.ts';
import { DEFAULT_PREFIX, PREFIX } from './model/routes.ts';
import {
  type IClientSide,
  type IClientTransport,
  type IdempotencyLevelName,
  type ISelection,
  type IServerSide,
  type ISide,
  type ITransportSide,
  SELECTOR,
  type Selections,
  type TransportKind,
} from './model/selection.ts';
import { NAMESPACE } from './targets/csharp/options.ts';
import { Messages } from './targets/messages.ts';
import { toSnakeCase } from './targets/rust/names.ts';
import {
  DEFAULT_HTTP_RUNTIME,
  DEFAULT_PROTO_RUNTIME,
  DEFAULT_RUNTIME,
  IMPORT_EXTENSIONS,
  type ImportExtension,
} from './targets/typescript/options.ts';

// types

/** Where a project's blueprint is read from: its `.proto` roots, or a blueprint's file. */
export type Source = { readonly proto: readonly string[] } | { readonly blueprint: string };

/** A TypeScript output: its folder, and how its files import. */
export interface ITypeScriptOutput {
  readonly language: 'typescript';
  readonly out: string;
  readonly importExtension: ImportExtension;
  /** A package's name, or a path relative to `out` without its extension. */
  readonly runtime: string;
  /** The module of the check of a `proto` payload's records, as `runtime` names its own. */
  readonly protoRuntime: string;
  readonly messages: Messages;
  /** Where another generator writes the messages, for `external`. */
  readonly messagesOut?: string;
  /**
   * Whether the messages it generates keep protovalidate's options and its import, for a project
   * that runs protovalidate on its own; off, they go (decision 0035).
   */
  readonly keepValidateOptions?: boolean;
  /** Whether the messages it generates keep `google.api.http` and its import; off, they go. */
  readonly keepHttpOptions?: boolean;
  /** What its server class holds, and what each transport of it takes (decision 0048). */
  readonly server?: IServerSide;
  /** What its client class holds, and its transports, each a kind (decision 0058). */
  readonly client?: IClientSide;
  /** Whether generate writes its wiring, `bead_wiring.ts` (decision 0058). */
  readonly wiring?: boolean;
  /**
   * What its route table, its document and its HTTP client hold, for a gateway (decision 0037),
   * and the module the route table imports its runtime from, as `runtime` names one; none without.
   */
  readonly gateway?: ISide & { readonly runtime: string };
}

/** A C# output: its folder, the namespace of a blueprint's services, and its messages. */
export interface ICSharpOutput {
  readonly language: 'csharp';
  readonly out: string;
  /** For a blueprint source alone: a `.proto`'s services take their file's. */
  readonly namespace?: string;
  readonly messages: Messages;
  /** As a TypeScript output's: protovalidate's options kept in the messages it generates. */
  readonly keepValidateOptions?: boolean;
  /** As a TypeScript output's: `google.api.http` kept in the messages it generates. */
  readonly keepHttpOptions?: boolean;
  /** As a TypeScript output's: its server class, and each transport of it. */
  readonly server?: IServerSide;
  /** As a TypeScript output's: its client class, and its transports. */
  readonly client?: IClientSide;
  /** As a TypeScript output's: its wiring, `BeadWiring.cs`. */
  readonly wiring?: boolean;
  /** As a TypeScript output's: its route table, its document and its HTTP client, for a gateway. */
  readonly gateway?: ISide;
}

/** What `beadc.yaml`'s `http` says of every route: the default routes' prefix (transcoding 3.3). */
export interface IHttpConfig {
  readonly prefix: string;
}

/** The OpenAPI document `generate` writes of the blueprint, and what it says (decision 0037). */
export interface IOpenApiConfig {
  /** Where it is written; none where `beadc.yaml` names no `openapi.out`, an output's embedding it alone. */
  readonly out?: string;
  readonly title?: string;
  /** Its one security scheme, an OpenAPI Security Scheme Object; `{type: http, scheme: bearer}` by default. */
  readonly security?: Readonly<Record<string, unknown>>;
  /** The base of an application failure's problem type, an absolute URI (transcoding 7.3). */
  readonly problemTypes?: string;
}

/**
 * A Rust output: its folder and its messages (decision 0051); no runtime, namespace nor folder of
 * messages to name, its code naming every runtime item from its crate's root and its messages
 * under its own `messages` root.
 */
export interface IRustOutput {
  readonly language: 'rust';
  readonly out: string;
  readonly messages: Messages;
  /** As a TypeScript output's: protovalidate's options kept in the messages it generates. */
  readonly keepValidateOptions?: boolean;
  /** As a TypeScript output's: `google.api.http` kept in the messages it generates. */
  readonly keepHttpOptions?: boolean;
  /** As a TypeScript output's: its server, and each transport of it. */
  readonly server?: IServerSide;
  /** As a TypeScript output's: its client, and its transports. */
  readonly client?: IClientSide;
  /** As a TypeScript output's: its wiring, `bead_wiring.rs`. */
  readonly wiring?: boolean;
  /** As a TypeScript output's: its route table, its document and its HTTP client, for a gateway. */
  readonly gateway?: ISide;
}

/** An output `beadc generate` writes. */
export type Output = ITypeScriptOutput | ICSharpOutput | IRustOutput;

/** What `beadc init` chose, which a second init reads (decision 0058). */
export interface IInitChoices {
  /** The beadc whose templates wrote the folder's files. */
  readonly beadc: string;
  /** A proto package's part. */
  readonly name: string;
  /** Where a service's resolvers are written: one file, or a file a procedure; a service's alone. */
  readonly layout?: 'file' | 'procedure';
}

/** The contract a service takes from a folder under its own (decision 0058). */
export interface IContractSource {
  /** The folder, resolved, whose `beadc.yaml` holds `contract.version`. */
  readonly path: string;
  /** The exact version this service takes, SemVer 2.0.0. */
  readonly version: string;
}

/** What an earlier release's `beadc.yaml` gives `beadc breaking`: its source, and its blueprint. */
export interface IAgainstConfig {
  readonly folder: string;
  readonly source: Source;
  /** Where `beadc blueprint` writes, for a `.proto` source; `beadc generate` writes it too. */
  readonly blueprint?: string;
}

/** `beadc.yaml`, read, each path resolved against its folder. */
export interface IConfig extends IAgainstConfig {
  /** What `beadc init` chose, where it wrote the folder. */
  readonly init?: IInitChoices;
  /** This contract's release, where the folder holds a contract its owner moves (SemVer 2.0.0). */
  readonly contract?: { readonly version: string };
  /** The contract this service takes from a folder under its own, at a version. */
  readonly sourceContract?: IContractSource;
  /** What `beadc generate` writes, when `beadc.yaml` names any. */
  readonly outputs?: readonly Output[];
  /**
   * Whether `generate` takes out of each output's folder a file of a kind it writes that it no
   * longer writes, as buf.gen.yaml's `clean`; off, it takes out nothing.
   */
  readonly clean?: boolean;
  /** Every route's prefix, `/api` unless given. */
  readonly http?: IHttpConfig;
  /** The OpenAPI document, where `beadc.yaml` says anything of it. */
  readonly openapi?: IOpenApiConfig;
}

// a `beadc.yaml` read as a mapping: how it refuses, and how a path of it resolves under its folder
interface IDocument {
  readonly value: Record<string, unknown>;
  readonly refuse: (reason: string) => never;
  readonly resolved: (given: unknown, key: string) => string;
}

// constants

/** The file beadc reads its project from. */
export const CONFIG_FILE = 'beadc.yaml';

/**
 * The folder beside `beadc.yaml` that holds the editor's copy of beadc's options, which `init`'s
 * `.gitignore` ignores and buf never compiles from a root.
 */
export const BEADC_FOLDER = '.beadc';

const KEYS = new Set([
  'version',
  'init',
  'contract',
  'source',
  'blueprint',
  'outputs',
  'clean',
  'http',
  'openapi',
]);
const INIT_KEYS = new Set(['beadc', 'name', 'layout']);
const CONTRACT_KEYS = new Set(['version']);
const SOURCE_CONTRACT_KEYS = new Set(['path', 'version']);
const HTTP_KEYS = new Set(['prefix']);
const OPENAPI_KEYS = new Set(['out', 'title', 'security', 'problemTypes']);
// the types of an OpenAPI 3.1 Security Scheme Object
const SECURITY_TYPES = new Set(['apiKey', 'http', 'mutualTLS', 'oauth2', 'openIdConnect']);
const SOURCE_KEYS = new Set(['proto', 'blueprint', 'contract']);
const TYPESCRIPT_KEYS = new Set([
  'language',
  'out',
  'importExtension',
  'runtime',
  'protoRuntime',
  'messages',
  'messagesOut',
  'keepValidateOptions',
  'keepHttpOptions',
  'server',
  'client',
  'gateway',
  'wiring',
]);
const CSHARP_KEYS = new Set([
  'language',
  'out',
  'namespace',
  'messages',
  'keepValidateOptions',
  'keepHttpOptions',
  'server',
  'client',
  'gateway',
  'wiring',
]);
const RUST_KEYS = new Set([
  'language',
  'out',
  'messages',
  'keepValidateOptions',
  'keepHttpOptions',
  'server',
  'client',
  'gateway',
  'wiring',
]);
// an output's keys a later beadc reads under another, refused naming it (decision 0048)
const SUCCEEDED: Readonly<Record<string, string>> = Object.freeze({
  http: 'said by gateway: {}, decision 0048',
  httpRuntime: 'said by gateway.runtime',
});
const SERVER_KEYS = new Set(['procedures', 'transports']);
const CLIENT_KEYS = new Set(['procedures', 'transports']);
const SIDE_KEYS = new Set(['procedures']);
// a transport's entry: a server's, its procedures and its kind; a client's, its kind alone
const SERVER_TRANSPORT_KEYS = new Set(['procedures', 'kind']);
const CLIENT_TRANSPORT_KEYS = new Set(['kind']);
/** The kinds of a transport, which the wiring makes it by (decision 0058). */
export const TRANSPORT_KINDS: readonly TransportKind[] = Object.freeze([
  'websocket',
  'http',
  'mqtt',
  'amqp',
]);
/** The kinds the wiring is written over; another is ahead (`WIRING_KIND_AHEAD`). */
export const WIRED_KINDS: ReadonlySet<TransportKind> = new Set<TransportKind>(['websocket']);
// the kinds one join takes once each: two of them would be one type of transport (spec 15.14)
const ONCE_KINDS: ReadonlySet<TransportKind> = new Set<TransportKind>(['websocket', 'http']);
/** A version, SemVer 2.0.0's grammar, its build metadata allowed. */
export const SEMVER =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
/** A proto package's part, buf's lower snake case: the name `init` takes. */
export const INIT_NAME = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/u;
const TYPESCRIPT_GATEWAY_KEYS = new Set(['procedures', 'runtime']);
const SELECTION_KEYS = new Set(['include', 'exclude', 'kind', 'idempotencyLevel']);
const KINDS: readonly string[] = Object.freeze(['request', 'notifies', 'command']);
const LEVELS: readonly string[] = Object.freeze([
  'NO_SIDE_EFFECTS',
  'IDEMPOTENT',
  'IDEMPOTENCY_UNKNOWN',
]);
// a key of server.transports: the member of SERVED_PROCEDURES the application hands a transport
const TRANSPORT_KEY = /^[a-z][A-Za-z0-9]*$/u;
// ! read as each output is, never as the module loads: target.ts and this module import each other
// through the targets' own imports, so Messages may not be there yet
const messagesOf = (): readonly unknown[] => {
  return Object.values(Messages);
};

// a path an import names, relative to the importer, and the extension it would name itself
const RELATIVE = /^\.{1,2}\//u;
const EXTENSION = /\.[cm]?[jt]s$/u;

// helpers

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
};

const isText = (value: unknown): value is string => {
  return typeof value === 'string' && value !== '';
};

// an absolute URI, a scheme and what follows it (RFC 3986 §4.3), as the URL parser takes one, of
// printable ASCII alone as RFC 3986 §2 spells a URI: a control character or a lone surrogate would
// be written differently by each language's target
const isAbsoluteUri = (value: string): boolean => {
  return /^[A-Za-z][A-Za-z0-9+.-]*:[\x21-\x7E]+$/u.test(value) && URL.canParse(value);
};

// definition

/** Whether `target` is `folder` or under it, by `path`'s rules: no `..` out of it, no other drive. */
export const isInside = (
  folder: string,
  details: { readonly target: string; readonly path: PlatformPath }
): boolean => {
  const { path } = details;
  const relative = path.relative(folder, path.resolve(folder, details.target));

  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
};

// `text` read as a mapping whose version is 1, each path resolved by `path`'s rules under `folder`;
// with `keys`, a key it does not list refused
const documentOf = (
  text: string,
  options: {
    readonly folder: string;
    readonly path: PlatformPath;
    readonly keys?: ReadonlySet<string>;
  }
): IDocument => {
  const { path } = options;
  const { folder } = options;
  const refuse = (reason: string): never => {
    throw new InputError(`${path.join(folder, CONFIG_FILE)}: ${reason}`);
  };
  let value: unknown;

  try {
    value = parse(text) as unknown;
  } catch (error) {
    return refuse(`no YAML beadc reads: ${(error as Error).message}`);
  }

  if (!isRecord(value)) {
    return refuse('a mapping of version, source, blueprint and outputs is due');
  }

  for (const key of Object.keys(value)) {
    if (options.keys !== undefined && !options.keys.has(key)) {
      refuse(`${key}, a key beadc does not read`);
    }
  }

  if (value['version'] !== 1) {
    refuse('version: 1 is due');
  }

  const resolved = (given: unknown, key: string): string => {
    if (!isText(given)) {
      return refuse(`${key} is a path`);
    }

    if (!isInside(folder, { target: given, path })) {
      refuse(
        `${key}: ${given} is outside the folder that holds ${CONFIG_FILE}, which is all the image sees; move ${CONFIG_FILE} up to a folder that holds it`
      );
    }

    return path.resolve(folder, given);
  };

  return { value, refuse, resolved };
};

// a document's source, its `.proto` roots or a blueprint, and the blueprint it writes from roots;
// the contract its roots are taken from, a folder under it at a version
const sourceOf = (
  document: IDocument
): { source: Source; blueprint?: string; sourceContract?: IContractSource } => {
  const { value, refuse, resolved } = document;
  const source = value['source'];

  if (!isRecord(source)) {
    return refuse('source is a mapping of proto, its roots, or blueprint, a blueprint');
  }

  for (const key of Object.keys(source)) {
    if (!SOURCE_KEYS.has(key)) {
      refuse(`source.${key}, a key beadc does not read`);
    }
  }

  if ('proto' in source === 'blueprint' in source) {
    refuse('source names its proto roots or a blueprint, one of them');
  }

  if ('blueprint' in source) {
    if ('blueprint' in value) {
      refuse('blueprint, an output, beside a blueprint as the source, which is that file');
    }

    return { source: { blueprint: resolved(source['blueprint'], 'source.blueprint') } };
  }

  const given = source['proto'];
  const roots = (Array.isArray(given) ? given : [given]).map((root: unknown) => {
    return resolved(root, 'source.proto');
  });
  const contract = source['contract'];

  if (contract === undefined) {
    return {
      source: { proto: roots },
      ...('blueprint' in value ? { blueprint: resolved(value['blueprint'], 'blueprint') } : {}),
    };
  }

  if (!isRecord(contract)) {
    return refuse(
      'source.contract is a mapping of path, a folder under this one, and version, the version this service takes'
    );
  }

  for (const key of Object.keys(contract)) {
    if (!SOURCE_CONTRACT_KEYS.has(key)) {
      refuse(`source.contract.${key}, a key beadc does not read`);
    }
  }

  const version = contract['version'];

  if (typeof version !== 'string' || !SEMVER.test(version)) {
    return refuse(
      'source.contract.version is the exact version this service takes of its contract, SemVer 2.0.0: 1.2.0'
    );
  }

  return {
    source: { proto: roots },
    ...('blueprint' in value ? { blueprint: resolved(value['blueprint'], 'blueprint') } : {}),
    sourceContract: { path: resolved(contract['path'], 'source.contract.path'), version },
  };
};

/**
 * Reads `text`, a `beadc.yaml` in `folder`, each path resolved by `path`'s rules: the platform's
 * `node:path` on the command line, POSIX's in a page. Throws an {@link InputError} for a file beadc
 * cannot take, with the fix.
 */
export const parseConfig = (
  text: string,
  options: { readonly folder: string; readonly path: PlatformPath }
): IConfig => {
  const { path } = options;
  const { folder } = options;
  const document = documentOf(text, { ...options, keys: KEYS });
  const { value, refuse, resolved } = document;
  // whether an output keeps protovalidate's options, which only messages it generates hold
  const keepsOf = (
    given: Record<string, unknown>,
    details: { readonly key: string; readonly messages: unknown }
  ): { keepValidateOptions?: boolean } => {
    const keeps = given['keepValidateOptions'];

    if (keeps === undefined) {
      return {};
    }

    if (typeof keeps !== 'boolean') {
      return refuse(`${details.key}.keepValidateOptions is true or false`);
    }

    if (keeps && details.messages !== Messages.GENERATE) {
      refuse(
        `${details.key}.keepValidateOptions keeps protovalidate's options in the messages beadc generates, and only then`
      );
    }

    return { keepValidateOptions: keeps };
  };
  // whether an output keeps google.api.http in the messages it generates
  const keepHttpOf = (
    given: Record<string, unknown>,
    details: { readonly key: string; readonly messages: unknown }
  ): { keepHttpOptions?: boolean } => {
    const keeps = given['keepHttpOptions'];

    if (keeps !== undefined && typeof keeps !== 'boolean') {
      return refuse(`${details.key}.keepHttpOptions is true or false`);
    }

    if (keeps === true && details.messages !== Messages.GENERATE) {
      refuse(
        `${details.key}.keepHttpOptions keeps google.api.http in the messages beadc generates, and only then`
      );
    }

    return keeps === undefined ? {} : { keepHttpOptions: keeps };
  };
  // a mapping of `keys` alone, at `key`
  const mappingOf = (
    given: unknown,
    details: { readonly key: string; readonly keys: ReadonlySet<string>; readonly holds: string }
  ): Record<string, unknown> => {
    if (!isRecord(given)) {
      return refuse(`${details.key} is a mapping of ${details.holds}`);
    }

    for (const name of Object.keys(given)) {
      if (!details.keys.has(name)) {
        refuse(`${details.key}.${name}, a key beadc does not read`);
      }
    }

    return given;
  };
  // a list of texts at `key`, each held to `isOf`, `what` saying what one is
  const listOf = (
    given: unknown,
    details: {
      readonly key: string;
      readonly isOf: (text: string) => boolean;
      readonly what: string;
    }
  ): string[] => {
    if (!Array.isArray(given)) {
      return refuse(`${details.key} is a list of ${details.what}`);
    }

    return given.map((each: unknown, at) => {
      if (typeof each !== 'string' || !details.isOf(each)) {
        return refuse(`${details.key}[${String(at)}] is ${details.what}`);
      }

      return each;
    });
  };
  // one selection: include and exclude, Service/procedure or Service/*; kind; idempotencyLevel
  const selectionOf = (given: unknown, key: string): ISelection => {
    const selection = mappingOf(given, {
      key,
      keys: SELECTION_KEYS,
      holds: 'include, exclude, kind and idempotencyLevel',
    });
    const selectorsOf = (list: 'include' | 'exclude'): Partial<Record<typeof list, string[]>> => {
      return list in selection
        ? {
            [list]: listOf(selection[list], {
              key: `${key}.${list}`,
              isOf: (text) => {
                return SELECTOR.test(text);
              },
              what: 'Service/procedure or Service/*, by their Bead names',
            }),
          }
        : {};
    };

    return {
      ...selectorsOf('include'),
      ...selectorsOf('exclude'),
      ...('kind' in selection
        ? {
            kind: listOf(selection['kind'], {
              key: `${key}.kind`,
              isOf: (text) => {
                return KINDS.includes(text);
              },
              what: 'request, notifies or command',
            }) as ProcedureKind[],
          }
        : {}),
      ...('idempotencyLevel' in selection
        ? {
            idempotencyLevel: listOf(selection['idempotencyLevel'], {
              key: `${key}.idempotencyLevel`,
              isOf: (text) => {
                return LEVELS.includes(text);
              },
              what: 'NO_SIDE_EFFECTS, IDEMPOTENT or IDEMPOTENCY_UNKNOWN',
            }) as IdempotencyLevelName[],
          }
        : {}),
    };
  };
  // `procedures`: one selection, or a list of them; `[]` none
  const proceduresOf = (
    given: Record<string, unknown>,
    key: string
  ): { procedures?: Selections } => {
    if (!('procedures' in given)) {
      return {};
    }

    const procedures = given['procedures'];

    return {
      procedures: Array.isArray(procedures)
        ? procedures.map((each: unknown, at) => {
            return selectionOf(each, `${key}.procedures[${String(at)}]`);
          })
        : [selectionOf(procedures, `${key}.procedures`)],
    };
  };
  // a transport's kind, where its entry names one
  const kindOf = (entry: Record<string, unknown>, key: string): { kind?: TransportKind } => {
    if (!('kind' in entry)) {
      return {};
    }

    const kind = entry['kind'];

    if (typeof kind !== 'string' || !(TRANSPORT_KINDS as readonly string[]).includes(kind)) {
      return refuse(`${key}.kind is websocket, http, mqtt or amqp`);
    }

    return { kind: kind as TransportKind };
  };
  // a server's transports, each under the key the application hands it its procedures by
  const transportsOf = (
    server: Record<string, unknown>,
    key: string
  ): { transports?: readonly ITransportSide[] } => {
    if (!('transports' in server)) {
      return {};
    }

    const transports = server['transports'];

    if (!isRecord(transports)) {
      return refuse(
        `${key}.transports is a mapping: each key the one the application hands a transport its procedures under, each value a mapping of procedures`
      );
    }

    return {
      transports: Object.entries(transports).map(([name, value]) => {
        const at = `${key}.transports.${name}`;

        if (!TRANSPORT_KEY.test(name)) {
          refuse(
            `${at}: a key is an ASCII lower-case letter, then ASCII letters and digits, the member of SERVED_PROCEDURES and ServedProcedures the application hands a transport`
          );
        }

        const entry = mappingOf(value ?? {}, {
          key: at,
          keys: SERVER_TRANSPORT_KEYS,
          holds: 'procedures and kind',
        });

        return {
          key: name,
          ...proceduresOf(entry, at),
          ...kindOf(entry, at),
        };
      }),
    };
  };
  // a client's transports, each under its key, its kind alone
  const clientTransportsOf = (
    client: Record<string, unknown>,
    key: string
  ): { transports?: readonly IClientTransport[] } => {
    if (!('transports' in client)) {
      return {};
    }

    const transports = client['transports'];

    if (!isRecord(transports)) {
      return refuse(
        `${key}.transports is a mapping: each key a transport of the client, each value a mapping of its kind`
      );
    }

    return {
      transports: Object.entries(transports).map(([name, value]) => {
        const at = `${key}.transports.${name}`;

        if (!TRANSPORT_KEY.test(name)) {
          refuse(`${at}: a key is an ASCII lower-case letter, then ASCII letters and digits`);
        }

        return {
          key: name,
          ...kindOf(
            mappingOf(value ?? {}, { key: at, keys: CLIENT_TRANSPORT_KEYS, holds: 'kind' }),
            at
          ),
        };
      }),
    };
  };
  // an output's server, client and gateway, each its own selection, its server's transports, and a
  // TypeScript gateway's runtime as given; `http` and `httpRuntime` refused, naming their successor
  const sidesOf = (
    given: Record<string, unknown>,
    key: string
  ): {
    server?: IServerSide;
    client?: IClientSide;
    gateway?: ISide;
    runtime?: unknown;
    wiring?: boolean;
  } => {
    for (const [name, successor] of Object.entries(SUCCEEDED)) {
      if (name in given) {
        refuse(`${key}.${name} is no key beadc reads: ${successor}`);
      }
    }

    const typescript = given['language'] === 'typescript';
    const server =
      'server' in given
        ? mappingOf(given['server'], {
            key: `${key}.server`,
            keys: SERVER_KEYS,
            holds: 'procedures and transports',
          })
        : undefined;
    const client =
      'client' in given
        ? mappingOf(given['client'], {
            key: `${key}.client`,
            keys: CLIENT_KEYS,
            holds: 'procedures and transports',
          })
        : undefined;

    if ('wiring' in given) {
      mappingOf(given['wiring'], { key: `${key}.wiring`, keys: new Set(), holds: 'nothing: {}' });
    }
    const gateway =
      'gateway' in given
        ? mappingOf(given['gateway'], {
            key: `${key}.gateway`,
            keys: typescript ? TYPESCRIPT_GATEWAY_KEYS : SIDE_KEYS,
            holds: typescript ? 'procedures and runtime' : 'procedures',
          })
        : undefined;

    return {
      ...(server === undefined
        ? {}
        : {
            server: {
              ...proceduresOf(server, `${key}.server`),
              ...transportsOf(server, `${key}.server`),
            },
          }),
      ...(client === undefined
        ? {}
        : {
            client: {
              ...proceduresOf(client, `${key}.client`),
              ...clientTransportsOf(client, `${key}.client`),
            },
          }),
      ...('wiring' in given ? { wiring: true } : {}),
      ...(gateway === undefined ? {} : { gateway: proceduresOf(gateway, `${key}.gateway`) }),
      ...(gateway !== undefined && 'runtime' in gateway ? { runtime: gateway['runtime'] } : {}),
    };
  };
  // a C# output, its keys read or refused: a namespace for a blueprint's services, and only then
  const csharpOutputOf = (given: Record<string, unknown>, key: string): ICSharpOutput => {
    const source = value['source'];
    const fromBlueprint = isRecord(source) && 'blueprint' in source;
    const namespace = given['namespace'];
    const messages = given['messages'] ?? Messages.GENERATE;

    const sides = sidesOf(given, key);

    for (const name of Object.keys(given)) {
      if (!CSHARP_KEYS.has(name)) {
        refuse(`${key}.${name}, a key beadc does not read`);
      }
    }

    if (fromBlueprint && namespace === undefined) {
      refuse(
        `${key}.namespace names the C# namespace of the services a blueprint declares, which no .proto gives`
      );
    }

    if (!fromBlueprint && namespace !== undefined) {
      refuse(
        `${key}.namespace: a .proto's services take their file's, its csharp_namespace or its package`
      );
    }

    if (namespace !== undefined && (typeof namespace !== 'string' || !NAMESPACE.test(namespace))) {
      refuse(`${key}.namespace is a C# namespace, identifiers of letters, digits and _ by dots`);
    }

    if (!messagesOf().includes(messages)) {
      refuse(`${key}.messages is generate or external`);
    }

    return {
      language: 'csharp',
      out: resolved(given['out'], `${key}.out`),
      ...(typeof namespace === 'string' ? { namespace } : {}),
      messages: messages as Messages,
      ...keepsOf(given, { key, messages }),
      ...keepHttpOf(given, { key, messages }),
      ...(sides.server === undefined ? {} : { server: sides.server }),
      ...(sides.client === undefined ? {} : { client: sides.client }),
      ...(sides.gateway === undefined ? {} : { gateway: sides.gateway }),
      ...(sides.wiring === true ? { wiring: true } : {}),
    };
  };
  // a Rust output, its keys read or refused: two transports' keys that render as one field refused
  const rustOutputOf = (given: Record<string, unknown>, key: string): IRustOutput => {
    const messages = given['messages'] ?? Messages.GENERATE;
    const sides = sidesOf(given, key);

    for (const name of Object.keys(given)) {
      if (!RUST_KEYS.has(name)) {
        refuse(`${key}.${name}, a key beadc does not read`);
      }
    }

    if (!messagesOf().includes(messages)) {
      refuse(`${key}.messages is generate or external`);
    }

    // ! a key is not folded (spec 16.6 folds names alone), and snake case lowers an acronym into
    // one word: getHTTP and getHttp are one field of SERVED_PROCEDURES
    const fields = new Map<string, string>();

    for (const transport of sides.server?.transports ?? []) {
      const field = toSnakeCase(transport.key);
      const other = fields.get(field);

      if (other !== undefined) {
        refuse(
          `${key}.server.transports: ${other} and ${transport.key} are one field of SERVED_PROCEDURES in Rust, ${field}: rename one of them`
        );
      }

      fields.set(field, transport.key);
    }

    // * a client's keys are the wiring's fields alike
    const clientFields = new Map<string, string>();

    for (const transport of sides.client?.transports ?? []) {
      const field = toSnakeCase(transport.key);
      const other = clientFields.get(field);

      if (other !== undefined) {
        refuse(
          `${key}.client.transports: ${other} and ${transport.key} are one field of the wiring in Rust, ${field}: rename one of them`
        );
      }

      clientFields.set(field, transport.key);
    }

    return {
      language: 'rust',
      out: resolved(given['out'], `${key}.out`),
      messages: messages as Messages,
      ...keepsOf(given, { key, messages }),
      ...keepHttpOf(given, { key, messages }),
      ...(sides.server === undefined ? {} : { server: sides.server }),
      ...(sides.client === undefined ? {} : { client: sides.client }),
      ...(sides.gateway === undefined ? {} : { gateway: sides.gateway }),
      ...(sides.wiring === true ? { wiring: true } : {}),
    };
  };
  // each output, its keys read or refused, its folders under this one
  const outputOf = (given: unknown, at: number): Output => {
    const key = `outputs[${String(at)}]`;

    if (!isRecord(given)) {
      return refuse(`${key} is a mapping of language, out and the language's keys`);
    }

    if (given['language'] === 'csharp') {
      return csharpOutputOf(given, key);
    }

    if (given['language'] === 'rust') {
      return rustOutputOf(given, key);
    }

    if (given['language'] !== 'typescript') {
      return refuse(`${key}.language: typescript, csharp or rust, the targets of this beadc`);
    }

    const sides = sidesOf(given, key);

    for (const name of Object.keys(given)) {
      if (!TYPESCRIPT_KEYS.has(name)) {
        refuse(`${key}.${name}, a key beadc does not read`);
      }
    }

    const importExtension = given['importExtension'] ?? 'ts';
    const runtime = given['runtime'] ?? DEFAULT_RUNTIME;
    const protoRuntime = given['protoRuntime'] ?? DEFAULT_PROTO_RUNTIME;
    const httpRuntime = sides.runtime ?? DEFAULT_HTTP_RUNTIME;
    const messages = given['messages'] ?? Messages.GENERATE;

    if (!(IMPORT_EXTENSIONS as readonly unknown[]).includes(importExtension)) {
      refuse(`${key}.importExtension is none, js or ts`);
    }

    if (!isText(runtime) || path.isAbsolute(runtime)) {
      return refuse(`${key}.runtime is a package's name, or a path relative to out`);
    }

    if (RELATIVE.test(runtime) && EXTENSION.test(runtime)) {
      refuse(`${key}.runtime: ${runtime} names no extension; importExtension gives it`);
    }

    if (!isText(protoRuntime) || path.isAbsolute(protoRuntime)) {
      return refuse(`${key}.protoRuntime is a package's name, or a path relative to out`);
    }

    if (RELATIVE.test(protoRuntime) && EXTENSION.test(protoRuntime)) {
      refuse(`${key}.protoRuntime: ${protoRuntime} names no extension; importExtension gives it`);
    }

    if (!isText(httpRuntime) || path.isAbsolute(httpRuntime)) {
      return refuse(`${key}.gateway.runtime is a package's name, or a path relative to out`);
    }

    if (RELATIVE.test(httpRuntime) && EXTENSION.test(httpRuntime)) {
      refuse(`${key}.gateway.runtime: ${httpRuntime} names no extension; importExtension gives it`);
    }

    if (!messagesOf().includes(messages)) {
      refuse(`${key}.messages is generate or external`);
    }

    if ((messages === Messages.EXTERNAL) !== 'messagesOut' in given) {
      refuse(`${key}.messagesOut names where messages: external finds them, and only then`);
    }

    return {
      language: 'typescript',
      out: resolved(given['out'], `${key}.out`),
      importExtension: importExtension as ImportExtension,
      runtime,
      protoRuntime,
      messages: messages as Messages,
      ...('messagesOut' in given
        ? { messagesOut: resolved(given['messagesOut'], `${key}.messagesOut`) }
        : {}),
      ...keepsOf(given, { key, messages }),
      ...keepHttpOf(given, { key, messages }),
      ...(sides.server === undefined ? {} : { server: sides.server }),
      ...(sides.client === undefined ? {} : { client: sides.client }),
      ...(sides.gateway === undefined
        ? {}
        : { gateway: { ...sides.gateway, runtime: httpRuntime } }),
      ...(sides.wiring === true ? { wiring: true } : {}),
    };
  };
  // * the wiring: one output of a file; each of its transports a kind, one join taking one of a
  // type (spec 15.14); and only what it is written over, WebSocket
  const wiringOf = (outputs: readonly Output[]): void => {
    const wired = outputs.flatMap((output, at) => {
      return output.wiring === true ? [at] : [];
    });

    if (wired.length > 1) {
      refuse(
        `outputs[${String(wired[1])}].wiring: the wiring is written for one output of a file, and outputs[${String(wired[0])}] holds it (WIRING_TWICE): several services in one folder are ahead`
      );
    }

    for (const at of wired) {
      const output = outputs[at] as Output;
      const key = `outputs[${String(at)}]`;

      if (output.server === undefined && output.client === undefined) {
        refuse(
          `${key}.wiring makes a server's transports or a client's: name server.transports or client.transports, each with its kind (WIRING_KIND_MISSING)`
        );
      }

      for (const side of ['server', 'client'] as const) {
        const held = output[side];

        if (held === undefined) {
          continue;
        }

        const transports = held.transports ?? [];

        if (transports.length === 0) {
          refuse(
            `${key}.${side}.transports names no transport, and the wiring makes each of its ${side}'s by its kind: name one, with its kind (WIRING_KIND_MISSING)`
          );
        }

        const seen = new Map<TransportKind, string>();

        for (const transport of transports) {
          const { kind } = transport;

          if (kind === undefined) {
            return refuse(
              `${key}.${side}.transports.${transport.key} names no kind, which the wiring makes it by: kind: websocket, http, mqtt or amqp (WIRING_KIND_MISSING)`
            );
          }

          const other = seen.get(kind);

          if (side === 'server' && ONCE_KINDS.has(kind) && other !== undefined) {
            refuse(
              `${key}.server.transports: ${other} and ${transport.key} are both ${kind}, and one join takes one transport of a type (WIRING_KIND_TWICE, spec 15.14)`
            );
          }

          seen.set(kind, transport.key);

          if (!WIRED_KINDS.has(kind)) {
            refuse(
              `${key}.${side}.transports.${transport.key}: the wiring is written over websocket, and ${kind} is ahead (WIRING_KIND_AHEAD)`
            );
          }
        }
      }

      if (output.gateway !== undefined) {
        refuse(
          `${key}.gateway: the wiring is written over websocket, and a gateway in it is ahead (WIRING_KIND_AHEAD)`
        );
      }
    }
  };
  const outputsOf = (): { outputs?: readonly Output[] } => {
    if (!('outputs' in value)) {
      return {};
    }

    const given = value['outputs'];

    if (!Array.isArray(given) || given.length === 0) {
      return refuse('outputs lists one output at least, or is left out');
    }

    const outputs = given.map(outputOf);
    const folders = new Set(
      outputs.map((output) => {
        return path.resolve(output.out);
      })
    );

    if (folders.size < outputs.length) {
      refuse('two outputs write one folder');
    }

    // ! generate takes out of an output's folder, wherever under it, each file of its kinds that
    // output does not write: no folder another output writes, or reads its messages from, lies in it
    const others = outputs.flatMap((output, at) => {
      return [
        { at, key: `outputs[${String(at)}].out`, folder: output.out, written: true },
        ...(output.language === 'typescript' && output.messagesOut !== undefined
          ? [
              {
                at,
                key: `outputs[${String(at)}].messagesOut`,
                folder: output.messagesOut,
                written: false,
              },
            ]
          : []),
      ];
    });
    // two outputs' folders one where a system folds case are left to generate, which names the
    // sources of the files it would write at one path
    const foldedOne = (one: string, other: string): boolean => {
      return path.resolve(one).toLowerCase() === path.resolve(other).toLowerCase();
    };

    outputs.forEach((output, at) => {
      for (const other of others) {
        if (
          other.at !== at &&
          !(other.written && foldedOne(output.out, other.folder)) &&
          (isInside(output.out, { target: other.folder, path }) ||
            isInside(other.folder, { target: output.out, path }))
        ) {
          refuse(
            `outputs[${String(at)}].out and ${other.key} lie one inside the other, and generate takes out of an output's folder the files of its kinds it does not write: give each a folder of its own`
          );
        }
      }
    });

    wiringOf(outputs);

    return { outputs };
  };
  // `http`, its prefix held to 3.3's form
  const httpConfigOf = (): { http?: IHttpConfig } => {
    if (!('http' in value)) {
      return {};
    }

    const given = value['http'];

    if (!isRecord(given)) {
      return refuse("http is a mapping of prefix, the default routes' prefix");
    }

    for (const key of Object.keys(given)) {
      if (!HTTP_KEYS.has(key)) {
        refuse(`http.${key}, a key beadc does not read`);
      }
    }

    const prefix = given['prefix'] ?? DEFAULT_PREFIX;

    if (typeof prefix !== 'string' || !PREFIX.test(prefix)) {
      return refuse(
        'http.prefix is / and segments of letters, digits, -, ., _ and ~, none . or .., no / at its end (transcoding 3.3)'
      );
    }

    return { http: { prefix } };
  };
  // `openapi`: where the document goes, its title, its security scheme and its problem types
  const openapiOf = (): { openapi?: IOpenApiConfig } => {
    if (!('openapi' in value)) {
      return {};
    }

    const given = value['openapi'];

    if (!isRecord(given)) {
      return refuse('openapi is a mapping of out, title, security and problemTypes');
    }

    for (const key of Object.keys(given)) {
      if (!OPENAPI_KEYS.has(key)) {
        refuse(`openapi.${key}, a key beadc does not read`);
      }
    }

    const { title, security, problemTypes } = given;

    if (title !== undefined && !isText(title)) {
      refuse("openapi.title is a text: the document's info.title");
    }

    if (
      security !== undefined &&
      (!isRecord(security) ||
        typeof security['type'] !== 'string' ||
        !SECURITY_TYPES.has(security['type']))
    ) {
      refuse(
        'openapi.security is an OpenAPI Security Scheme Object, its type apiKey, http, mutualTLS, oauth2 or openIdConnect'
      );
    }

    if (
      problemTypes !== undefined &&
      (typeof problemTypes !== 'string' || !isAbsoluteUri(problemTypes))
    ) {
      refuse(
        "openapi.problemTypes is an absolute URI, which an application failure's name follows as its problem type (RFC 9457 §3.1.1)"
      );
    }

    return {
      openapi: {
        ...('out' in given ? { out: resolved(given['out'], 'openapi.out') } : {}),
        ...(typeof title === 'string' ? { title } : {}),
        ...(isRecord(security) ? { security } : {}),
        ...(typeof problemTypes === 'string' ? { problemTypes } : {}),
      },
    };
  };
  // `init`: the choices init wrote the folder by
  const initOf = (): { init?: IInitChoices } => {
    if (!('init' in value)) {
      return {};
    }

    const { beadc, name, layout } = mappingOf(value['init'], {
      key: 'init',
      keys: INIT_KEYS,
      holds: 'beadc, name and layout',
    });

    if (typeof beadc !== 'string' || !SEMVER.test(beadc)) {
      return refuse(
        "init.beadc is the version of the beadc whose templates wrote this folder's files"
      );
    }

    if (typeof name !== 'string' || !INIT_NAME.test(name)) {
      return refuse("init.name is a proto package's part, buf's lower snake case");
    }

    if (layout !== undefined && layout !== 'file' && layout !== 'procedure') {
      return refuse('init.layout is file or procedure');
    }

    return { init: { beadc, name, ...(layout === undefined ? {} : { layout }) } };
  };
  // `contract`: this contract's release, which its owner moves
  const contractOf = (): { contract?: { version: string } } => {
    if (!('contract' in value)) {
      return {};
    }

    const { version } = mappingOf(value['contract'], {
      key: 'contract',
      keys: CONTRACT_KEYS,
      holds: 'version',
    });

    if (typeof version !== 'string' || !SEMVER.test(version)) {
      return refuse("contract.version is the contract's release, SemVer 2.0.0: 0.1.0");
    }

    return { contract: { version } };
  };
  const read = sourceOf(document);
  const clean = value['clean'];

  if (clean !== undefined && typeof clean !== 'boolean') {
    refuse('clean is true or false: whether generate takes out what it no longer writes');
  }

  if (read.sourceContract !== undefined && 'contract' in value) {
    refuse(
      "contract and source.contract: a folder's contract is its own, contract.version, or a folder's under it, source.contract"
    );
  }

  return {
    folder,
    ...initOf(),
    ...contractOf(),
    ...read,
    ...outputsOf(),
    ...(clean === true ? { clean } : {}),
    ...httpConfigOf(),
    ...openapiOf(),
  };
};

/** Whether `config` asks for HTTP: an output with a `gateway`, or the OpenAPI document written. */
export const asksHttp = (config: Pick<IConfig, 'openapi' | 'outputs'>): boolean => {
  return (
    config.openapi?.out !== undefined ||
    (config.outputs ?? []).some((output) => {
      return output.gateway !== undefined;
    })
  );
};

/**
 * Reads `text`, an earlier release's `beadc.yaml` in `folder`, for `beadc breaking`: its `version`,
 * its `source` and its `blueprint` alone, each path under its folder, so that a key a later beadc
 * dropped stops no comparison. Throws an {@link InputError} for a file beadc cannot take.
 */
export const againstOfText = (
  text: string,
  options: { readonly folder: string; readonly path: PlatformPath }
): IAgainstConfig => {
  return { folder: options.folder, ...sourceOf(documentOf(text, options)) };
};
