// ── Record ────────────────────────────────────────────────────────────────────

// `beadc.yaml` as init writes it (decision 0058): a contract's, its choices under `init`, its
// release under `contract`, its source and its blueprint; a service's, beside them, the one output
// that holds `wiring`, its server's and its client's transports each by its kind, and the
// procedures `--procedure` selects. A service init in a contract's folder adds its choices to the
// file the contract init wrote, through `yaml`'s `Document`, so its comments and its order stay.

// dependencies

import { isMap, parseDocument, type YAMLMap } from 'yaml';

import type { IWiredTransport } from '../model/selection.ts';

// types

/** Where a service's resolvers are written: one file, or a file a procedure. */
export type Layout = 'file' | 'procedure';

/** What a service's output is written by. */
export interface IOutputRecord {
  readonly language: 'typescript' | 'csharp' | 'rust';
  readonly out: string;
  readonly server?: readonly IWiredTransport[];
  readonly client?: readonly IWiredTransport[];
  /** The selectors `--procedure` gave, the server's and the client's alike; every one where none. */
  readonly procedures: readonly string[];
}

/** What a `beadc.yaml` of init's holds. */
export interface IRecord {
  readonly beadc: string;
  readonly name: string;
  /** The contract's release, where the contract is the folder's own. */
  readonly contract?: string;
  /** The contract a service takes from a folder under its own: its path, and its version. */
  readonly sourceContract?: { readonly path: string; readonly version: string };
  /** The `.proto` roots, from the folder. */
  readonly roots: readonly string[];
  readonly layout?: Layout;
  readonly output?: IOutputRecord;
}

// constants

/** The release a contract init gives its contract, which its owner moves at each release. */
export const FIRST_CONTRACT_VERSION = '0.1.0';

// helpers

// the lines of one side of an output: its procedures, then its transports by their kinds
const sideOf = (
  side: 'server' | 'client',
  details: {
    readonly transports: readonly IWiredTransport[];
    readonly procedures: readonly string[];
  }
): string[] => {
  return [
    `    ${side}:`,
    ...(details.procedures.length === 0
      ? []
      : [`      procedures: { include: [${details.procedures.join(', ')}] } # --procedure`]),
    '      transports:',
    ...details.transports.map((transport) => {
      return `        ${transport.key}: { kind: ${transport.kind} }`;
    }),
  ];
};

// the lines of a service's output, as a list's entry
const outputOf = (output: IOutputRecord): string[] => {
  const wired =
    output.language === 'typescript'
      ? `generate writes ${output.out}/bead_wiring.ts, createWiring`
      : output.language === 'csharp'
        ? `generate writes BeadWiring.cs under ${output.out}`
        : `generate writes ${output.out}/bead_wiring.rs, Wiring`;

  return [
    `  - language: ${output.language}`,
    `    out: ${output.out}`,
    ...(output.language === 'typescript' ? ['    importExtension: ts'] : []),
    ...(output.server === undefined
      ? []
      : sideOf('server', { transports: output.server, procedures: output.procedures })),
    ...(output.client === undefined
      ? []
      : sideOf('client', { transports: output.client, procedures: output.procedures })),
    `    wiring: {} # ${wired}`,
  ];
};

// definition

/** `beadc.yaml`'s text for `record`, a contract's or a service's, written whole. */
export const recordText = (record: IRecord): string => {
  return [
    record.output === undefined
      ? `# beadc.yaml: the contract ${record.name}, which beadc init wrote. ./beadc.sh blueprint (or`
      : `# beadc.yaml: the ${record.output.language} service ${record.name}, which beadc init wrote. ./beadc.sh`,
    record.output === undefined
      ? "# ./beadc.ps1 blueprint) writes its blueprint, and check holds it to beadc's rules."
      : '# generate (or ./beadc.ps1 generate) writes its code, and generate --check holds it there.',
    "version: 1 # the file's format",
    'init:',
    `  beadc: ${record.beadc} # the beadc whose templates wrote this folder's files`,
    `  name: ${record.name}`,
    ...(record.layout === undefined ? [] : [`  layout: ${record.layout}`]),
    ...(record.contract === undefined
      ? []
      : [
          'contract:',
          `  version: ${record.contract} # the contract's release, SemVer 2.0.0; its owner moves it at each release`,
        ]),
    'source:',
    `  proto: [${record.roots.join(', ')}]`,
    ...(record.sourceContract === undefined
      ? []
      : [
          `  contract: { path: ${record.sourceContract.path}, version: ${record.sourceContract.version} } # the contract this service takes, at this version`,
        ]),
    `blueprint: gen/${record.name}.blueprint.json`,
    ...(record.output === undefined ? [] : ['outputs:', ...outputOf(record.output)]),
    "# the output folders are beadc's own: generate takes out what it no longer writes there",
    'clean: true',
    '',
  ].join('\n');
};

/**
 * `text`, a contract's `beadc.yaml`, with a service's choices added: its layout under `init`, and
 * its output; every comment and every key's order kept.
 */
export const addService = (
  text: string,
  details: { readonly layout: Layout; readonly output: IOutputRecord }
): string => {
  const document = parseDocument(text);
  const init = document.get('init', true);

  if (isMap(init)) {
    init.set('layout', details.layout);
  }

  // * the output written as recordText writes it, read back as a node of its own
  const outputs = parseDocument(['outputs:', ...outputOf(details.output), ''].join('\n')).get(
    'outputs',
    true
  );
  const clean = document.has('clean');

  if (clean) {
    // ! `outputs` goes before `clean`, where a service's file holds it
    const items = (document.contents as YAMLMap).items;
    const at = items.findIndex((pair) => {
      return (pair.key as { value?: unknown } | undefined)?.value === 'clean';
    });

    document.set('outputs', outputs);

    const added = items.pop();

    if (added !== undefined) {
      items.splice(at, 0, added);
    }
  } else {
    document.set('outputs', outputs);
  }

  return document.toString();
};
