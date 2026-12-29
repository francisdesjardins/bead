// ── Record ────────────────────────────────────────────────────────────────────

// `beadc.yaml` as init writes it (decision 0058): a contract's, its choices under `init`, its
// release under `contract`, its source and its blueprint; a service's, beside them, the one output
// that holds `wiring`, its server's and its client's transports each by its kind, and the
// procedures `--procedure` selects. A service init in a contract's folder adds its choices to the
// file the contract init wrote, through `yaml`'s `Document`, so its comments and its order stay.

// dependencies

import { isMap, isScalar, isSeq, type Pair, parseDocument, type YAMLMap } from 'yaml';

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

/**
 * `text`, a service's `beadc.yaml`, with the choices of `output` it does not hold yet added to the
 * output that holds `wiring`: each side it lacks, a transport of each kind a side lacks, the
 * gateway, and each selector of `selectors`, the flags', that a side's own `include` list lacks. A
 * client left out of the wiring, `transports: {}`, enters it by its first transport.
 * Each is written in its place as recordText writes it, so every line the file held stays as it
 * was: a comment, a key renamed or added by hand, and a selection init does not write, an
 * `exclude` or `[]`, which a selector added leaves as it is.
 */
export const addChoices = (
  text: string,
  details: { readonly output: IOutputRecord; readonly selectors: readonly string[] }
): string => {
  const { output } = details;
  const document = parseDocument(text);
  const outputs = document.get('outputs', true);
  const held = isSeq(outputs)
    ? outputs.items.find((item) => {
        return isMap(item) && item.has('wiring');
      })
    : undefined;

  if (!isMap(held)) {
    return text;
  }

  // each edit: where it starts, where what it replaces ends, and what it writes there
  const edits: { readonly at: number; readonly end: number; readonly text: string }[] = [];
  const textOf = (lines: readonly string[]): string => {
    return lines.length === 0 ? '' : `${lines.join('\n')}\n`;
  };
  const written = outputOf(output);
  // the start of the line `offset` is on, and the start of the next one
  const lineOf = (offset: number): number => {
    return text.lastIndexOf('\n', offset - 1) + 1;
  };
  const nextLineOf = (offset: number): number => {
    const end = text.indexOf('\n', offset);

    return end < 0 ? text.length : end + 1;
  };
  // the line a pair of `map` keyed `key` starts on; none where it holds no such pair
  const pairOf = (map: YAMLMap, key: string): Pair | undefined => {
    return map.items.find((pair) => {
      return isScalar(pair.key) && pair.key.value === key;
    });
  };
  const startOf = (node: unknown): number => {
    return (node as { range?: readonly number[] } | null)?.range?.[0] ?? text.length;
  };
  const endOf = (node: unknown): number => {
    return (node as { range?: readonly number[] } | null)?.range?.[1] ?? text.length;
  };
  // the lines recordText writes of a side, or of the gateway, out of the output's
  const writtenOf = (key: string): string[] => {
    const at = written.findIndex((line) => {
      return line.startsWith(`    ${key}:`);
    });
    const end = written.findIndex((line, index) => {
      return index > at && /^ {4}\S/u.test(line);
    });

    return at < 0 ? [] : written.slice(at, end < 0 ? written.length : end);
  };
  // the start of the line of the first of `keys` the output holds, or of its end
  const beforeOf = (keys: readonly string[]): number => {
    const pairs = keys.flatMap((key) => {
      const pair = pairOf(held, key);

      return pair === undefined ? [] : [lineOf(startOf(pair.key))];
    });

    return pairs.length === 0 ? nextLineOf(endOf(held)) : Math.min(...pairs);
  };

  for (const side of ['server', 'client'] as const) {
    const transports = output[side];
    const node = held.get(side, true);

    if (transports === undefined) {
      continue;
    }

    if (!isMap(node)) {
      // * a side the service did not hold: written whole, before what follows it
      const at = beforeOf(
        side === 'server' ? ['client', 'gateway', 'wiring'] : ['gateway', 'wiring']
      );

      edits.push({ at, end: at, text: textOf(writtenOf(side)) });

      continue;
    }

    const keys = node.get('transports', true);

    // * a transport of each kind the side lacks, whatever its keys are named
    if (isMap(keys)) {
      const kinds = new Set(
        keys.items.map((pair) => {
          return isMap(pair.value) ? pair.value.get('kind') : undefined;
        })
      );
      const last = keys.items[keys.items.length - 1];
      const added = transports.filter((transport) => {
        return !kinds.has(transport.kind);
      });

      // ! a key init would write, taken by a transport of another kind: renamed by hand first
      for (const transport of added) {
        if (keys.has(transport.key)) {
          throw new InputError(
            `${side}.transports.${transport.key} is a transport of another kind; init adds ${transport.kind} under ${transport.key}: rename that key in beadc.yaml first`
          );
        }
      }

      const entries = added.map((transport) => {
        return `${transport.key}: { kind: ${transport.kind} }`;
      });

      if (keys.flow !== true) {
        const at = nextLineOf(endOf(last?.value ?? last?.key));

        edits.push({
          at,
          end: at,
          text: textOf(
            entries.map((entry) => {
              return `        ${entry}`;
            })
          ),
        });
      } else if (entries.length > 0) {
        // ! inside the braces, after their last key or first of all: a line of its own is no YAML
        // there, and a comment they hold stays
        const at = last === undefined ? startOf(keys) + 1 : endOf(last.value ?? last.key);
        const listed = entries.join(', ');

        edits.push({
          at,
          end: at,
          text: last === undefined ? ` ${listed}${text[at] === '}' ? ' ' : ''}` : `, ${listed}`,
        });
      }
    }

    // * the selectors the flags add to the side's own include list, written as init writes it;
    // every procedure, or a selection init does not write, left as it is
    const procedures = pairOf(node, 'procedures');
    const value = procedures?.value;
    const include =
      isMap(value) && value.items.length === 1 ? value.get('include', true) : undefined;
    const selected = isSeq(include)
      ? include.items.map((item) => {
          return isScalar(item) ? String(item.value) : '';
        })
      : undefined;
    const more = details.selectors.filter((selector) => {
      return selected !== undefined && !selected.includes(selector);
    });

    if (procedures !== undefined && selected !== undefined && more.length > 0) {
      const list = `[${[...selected, ...more].join(', ')}]`;

      // ! a side written on one line holds more than its procedures there: its list alone is replaced
      edits.push(
        node.flow === true
          ? { at: startOf(include), end: endOf(include), text: list }
          : {
              at: lineOf(startOf(procedures.key)),
              end: nextLineOf(endOf(procedures.value)),
              text: textOf([`      procedures: { include: ${list} } # --procedure`]),
            }
      );
    }
  }

  if (output.gateway && !held.has('gateway')) {
    const at = beforeOf(['wiring']);

    edits.push({ at, end: at, text: textOf(writtenOf('gateway')) });
  }

  // ! from the file's end, and two at one place in their order: the later one written first
  return edits
    .map((edit, index) => {
      return { ...edit, index };
    })
    .toSorted((one, other) => {
      return other.at - one.at || other.index - one.index;
    })
    .reduce((changed, edit) => {
      return `${changed.slice(0, edit.at)}${edit.text}${changed.slice(edit.end)}`;
    }, text);
};
