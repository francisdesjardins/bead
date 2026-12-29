// ── Record ────────────────────────────────────────────────────────────────────

// `beadc.yaml` as init writes it (decision 0058): a contract's, its choices under `init`, its
// release under `contract`, its source and its blueprint; a service's, beside them, the one output
// that holds `wiring`, its server's and its client's transports each by its kind, and the
// procedures `--procedure` selects. A service init in a contract's folder adds its choices to the
// file the contract init wrote, through `yaml`'s `Document`, so its comments and its order stay.

// dependencies

import { isDeepStrictEqual } from 'node:util';

import {
  isCollection,
  isMap,
  isPair,
  isScalar,
  isSeq,
  parse,
  parseDocument,
  stringify,
  type YAMLMap,
} from 'yaml';

import { InputError } from '../diagnostics.ts';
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
  /** Whether a gateway stands beside the server, on the in-memory transport. */
  readonly gateway: boolean;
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

/** The folder init has beadc write in, the contract's blueprint among it. */
export const GENERATED = 'generated';

/** The release a contract init gives its contract, which its owner moves at each release. */
export const FIRST_CONTRACT_VERSION = '0.1.0';

// how an output is written for a second init to add to it
const AS_WRITTEN =
  'in the form it is written: write its output that holds `wiring` a key a line, `language` first, with no anchor or alias, then run init again';

// helpers

// what `beadc.yaml` says of a selection of procedures, of one side of an output, and of an output
interface ISelectionData {
  readonly include?: string[];
}

interface ISideData {
  readonly procedures?: ISelectionData | readonly ISelectionData[];
  readonly transports: Record<string, { readonly kind?: string }>;
}

interface IOutputData {
  readonly server?: ISideData;
  readonly client?: ISideData;
  readonly gateway?: unknown;
}

// what `text`, a `beadc.yaml` or lines of one, says
// ! as JSON: two aliases of one anchor are one object, and a change to one would show in the other
const dataOf = (text: string): unknown => {
  return JSON.parse(JSON.stringify(parse(text, { logLevel: 'error' })));
};

// what `text` says, or nothing where it is no YAML
const saidBy = (text: string): unknown => {
  try {
    return dataOf(text);
  } catch {
    return undefined;
  }
};

// the one `include` list init writes and adds to; none where the side says anything else of its procedures
const includeOf = ({ procedures = {} }: ISideData): string[] | undefined => {
  return 'include' in procedures && Object.keys(procedures).length === 1
    ? procedures.include
    : undefined;
};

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
    ...(output.gateway
      ? ['    gateway: {} # --gateway: its route table, its document and its HTTP client']
      : []),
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
    `blueprint: ${GENERATED}/${record.name}.blueprint.json`,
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
  const given = document.get('outputs', true);
  const clean = document.has('clean');

  if (isSeq(given) && isSeq(outputs)) {
    // ! the outputs its owner wrote, none of them wired: the service's goes after them
    given.items.push(...outputs.items);
  } else if (clean) {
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

/**
 * `given`, a service's `beadc.yaml`, with the choices of `output` it does not hold yet added to the
 * output that holds `wiring`: each side it lacks, a transport of each kind a side lacks, the
 * gateway, and each selector of `selectors`, the flags', that a side's own `include` list lacks. A
 * client left out of the wiring, `transports: {}`, enters it by its first transport.
 * Each edit is an insertion, in the form its side is written in, so every line the file held stays: a
 * comment, a key renamed or added by hand, and a selection init does not write, an `exclude` or
 * `[]`, which a selector added leaves as it is.
 * An {@link InputError} refuses a file which would then say anything but what it said and the choices.
 * ! It says nothing of a selector such a selection leaves out: init holds each one to the blueprint.
 */
export const addChoices = (
  given: string,
  details: { readonly output: IOutputRecord; readonly selectors: readonly string[] }
): string => {
  const { output } = details;
  const eol = given.includes('\r\n') ? '\r\n' : '\n';
  // ! the last line ended: what is added after it would otherwise fall into its comment
  const text = given.endsWith('\n') ? given : `${given}${eol}`;
  const outputs = parseDocument(text).get('outputs', true);
  const index = isSeq(outputs)
    ? outputs.items.findIndex((item) => {
        return isMap(item) && item.has('wiring');
      })
    : -1;
  const held = isSeq(outputs) ? outputs.items[index] : undefined;

  // ! `config.ts` read a wiring there: a file whose lines hold none, over a merge key, takes no choice
  if (!isMap(held)) {
    throw new InputError(`init cannot add a choice to beadc.yaml ${AS_WRITTEN}`);
  }

  // * what the file is to say, each choice added to it beside the edit that writes it
  const wanted = dataOf(text) as { readonly outputs: readonly IOutputData[] };
  const wired = wanted.outputs[index] as IOutputData;
  const choices: string[] = [];
  // each edit: where it stands, and what it adds there
  const edits: { readonly at: number; readonly text: string }[] = [];
  const textOf = (lines: readonly string[]): string => {
    return lines
      .map((line) => {
        return `${line}${eol}`;
      })
      .join('');
  };
  const written = outputOf(output);
  // the start of the line `offset` is on
  const lineOf = (offset: number): number => {
    return text.lastIndexOf('\n', offset - 1) + 1;
  };
  // the start of the first line at `offset` or after it
  // ! a block's range ends there already: one line further, the edit would stand past the next key
  const nextLineOf = (offset: number): number => {
    return text.indexOf('\n', offset - 1) + 1;
  };
  const startOf = (node: unknown): number => {
    return (node as { range?: readonly number[] } | null)?.range?.[0] ?? text.length;
  };
  const endOf = (node: unknown): number => {
    return (node as { range?: readonly number[] } | null)?.range?.[1] ?? text.length;
  };
  // `entries` after the last one `node` holds, in the form it is written in: each on a line of its own
  // that opens as the last one's does, or inside its braces or its brackets, where a comment stays
  const addTo = (node: unknown, entries: readonly string[]): void => {
    if (!isCollection(node) || entries.length === 0) {
      return;
    }

    const last: unknown = node.items.at(-1);
    const [first, end] = isPair(last) ? [last.key, last.value ?? last.key] : [last, last];

    if (node.flow !== true) {
      const at = startOf(first);
      const opening = text.slice(lineOf(at), at);
      const column = opening.search(/\S|$/u);
      let after = nextLineOf(endOf(end));

      // ! a comment under the last one, further in than it, is said of it
      while (/^ *#/u.test(text.slice(after)) && text.slice(after).search(/\S/u) > column) {
        after = nextLineOf(after + 1);
      }

      edits.push({
        at: after,
        text: textOf(
          entries.map((entry) => {
            return `${opening}${entry}`;
          })
        ),
      });
    } else if (last === undefined) {
      const at = startOf(node) + 1;
      const space = isMap(node) ? ' ' : '';

      edits.push({
        at,
        text: `${space}${entries.join(', ')}${text[at] === '}' ? space : ''}`,
      });
    } else {
      // ! a comment beside the last one, in braces over several lines, is said of it: what is added goes under
      const [, comma] = /^[ \t]*(,?)[ \t]*#/u.exec(text.slice(endOf(end))) ?? [];
      const line = text.slice(lineOf(startOf(first)), startOf(first));
      const opening = line.trim() === '' ? line : `${/^ */u.exec(line)?.[0] ?? ''}  `;

      edits.push(
        ...(comma === undefined
          ? [{ at: endOf(end), text: `, ${entries.join(', ')}` }]
          : [
              { at: endOf(end), text: comma === '' ? ',' : '' },
              {
                at: nextLineOf(endOf(end)),
                text: textOf(
                  entries.map((entry) => {
                    return `${opening}${entry},`;
                  })
                ),
              },
            ])
      );
    }
  };
  // a side, or the gateway, as recordText writes it, before the first of `keys` the output holds and
  // at its column; `wiring` is always among them
  const addBefore = (key: 'server' | 'client' | 'gateway', keys: readonly string[]): void => {
    const next = held.items.find((pair) => {
      return isScalar(pair.key) && keys.includes(String(pair.key.value));
    });
    let at = lineOf(startOf(next?.key));
    const indent = text.slice(at, startOf(next?.key));

    // ! above the comments right above that key: they are said of it
    while (text.startsWith(`${indent}#`, lineOf(at - 1))) {
      at = lineOf(at - 1);
    }

    const from = written.findIndex((line) => {
      return line.startsWith(`    ${key}:`);
    });
    const end = written.findIndex((line, position) => {
      return position > from && /^ {4}\S/u.test(line);
    });
    const lines = written.slice(from, end);
    const beside = key === 'server' ? 'client' : 'server';
    const other = key === 'gateway' || output[beside] === undefined ? undefined : wired[beside];

    // * the selection of the side held, whole where init does not write one like it: its `include` alone
    // would give the side added what an `exclude` leaves out
    // ! never `[]`: a side of none beside another gives the output nothing to write
    const selected = [other?.procedures ?? []].flat();

    if (other !== undefined && selected.length > 0 && includeOf(other) === undefined) {
      const selection = stringify(other.procedures, { collectionStyle: 'flow', lineWidth: 0 });

      lines.splice(
        1,
        lines[1]?.startsWith('      procedures:') === true ? 1 : 0,
        `      procedures: ${selection.trimEnd()} # the ${beside}'s`
      );
    }

    choices.push(key);
    Object.assign(wired, dataOf(textOf(lines)));
    edits.push({
      at,
      text: textOf(
        lines.map((line) => {
          return `${indent}${line.slice(4)}`;
        })
      ),
    });
  };

  for (const side of ['server', 'client'] as const) {
    const asked = output[side];
    const data = wired[side];

    if (asked === undefined) {
      continue;
    }

    // * a side the service did not hold: written whole, before what follows it
    if (data === undefined) {
      addBefore(side, side === 'server' ? ['client', 'gateway', 'wiring'] : ['gateway', 'wiring']);

      continue;
    }

    // * a transport of each kind the side lacks, whatever its keys are named
    const kinds = new Set(
      Object.values(data.transports).map((transport) => {
        return transport.kind;
      })
    );
    const added = asked.filter((transport) => {
      return !kinds.has(transport.kind);
    });

    for (const { key, kind } of added) {
      // ! a key init would write, taken by a transport of another kind: renamed by hand first
      if (Object.hasOwn(data.transports, key)) {
        throw new InputError(
          `${side}.transports.${key} is a transport of another kind; init adds ${kind} under ${key}: rename that key in beadc.yaml first`
        );
      }

      choices.push(`${side}.transports.${key}`);
      data.transports[key] = { kind };
    }

    addTo(
      held.getIn([side, 'transports'], true),
      added.map(({ key, kind }) => {
        return `${key}: { kind: ${kind} }`;
      })
    );

    // * each selector the side's own include list lacks; every procedure, or a selection init does not
    // write, left as it is
    const include = includeOf(data);

    if (include !== undefined) {
      const more = details.selectors.filter((selector) => {
        return !include.includes(selector);
      });

      choices.push(
        ...more.map((selector) => {
          return `${side}.procedures.include: ${selector}`;
        })
      );
      include.push(...more);
      addTo(held.getIn([side, 'procedures', 'include'], true), more);
    }
  }

  if (output.gateway && wired.gateway === undefined) {
    addBefore('gateway', ['wiring']);
  }

  // ! from the file's end, and two at one place in their order: the later one written first
  const changed = edits
    .map((edit, position) => {
      return { ...edit, position };
    })
    .toSorted((one, other) => {
      return other.at - one.at || other.position - one.position;
    })
    .reduce((before, edit) => {
      return `${before.slice(0, edit.at)}${edit.text}${before.slice(edit.at)}`;
    }, text);

  // ! an alias shares a side, a key may stand on the line that opens the output: a choice written there
  // reaches another place, or none, and is refused rather than said to be added
  if (!isDeepStrictEqual(saidBy(changed), wanted)) {
    throw new InputError(`init cannot add ${choices.join(', ')} to beadc.yaml ${AS_WRITTEN}`);
  }

  return changed;
};
