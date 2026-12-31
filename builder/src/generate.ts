// ── Generate ──────────────────────────────────────────────────────────────────

// `beadc generate`, once `check` passed over `beadc.yaml`'s source (decision 0022): for a `.proto`
// source, the blueprint `beadc.yaml` names and the editor's copy of Bead's options; the OpenAPI
// document `beadc.yaml`'s `openapi.out` names, the whole blueprint's (decision 0037); then each
// output, its messages first, then its target's files over what its `server`, `client` and
// `gateway` select (decision 0048), its route table and the document of what its gateway selects
// embedded where it names one, and the procedures each transport of its server takes where it
// names them. Every file is encoded whole and moved over
// the one it replaces, as `beadc blueprint` writes; a file outside its output's folder, and two
// files at one path, compared as a system that folds case compares them, are refused before
// anything is written. Under `clean`, buf's opt-in, protoc never removing a file, a file of an
// output's folder that beadc writes the kind of, which it would not write now, is taken out and
// named: in every target by its first lines, beadc's header, or, where messages are generated,
// protoc-gen-es's on a `_pb.ts`, protoc's on a `.cs` at the path protoc gives its source, since
// protoc's file names carry no mark and gRPC's C# plugin opens its files with the same lines, or
// Buffa's on a `.rs` under a Rust output's `messages/`; a file another tool wrote or a person did
// stays. Without `clean`, nothing is taken out, and a file
// under beadc's own header it would not write now is named, left: nothing but beadc writes one. A
// leftover path that is on disk a file this run writes, by another case or through a link, is not left
// over. The walk of an output's folder never enters a build's or a package manager's folders, `bin/`,
// `obj/` and `node_modules/`. With `--check`, beadc writes nothing and names each difference, each file
// missing and each such file left over, as `buf format --exit-code` holds a file to its form; CRLF
// is read as LF, as git may check a file out. The editor's copy is git's to ignore, and never compared.
//
// `cli.ts` loads this module only for `generate`: the targets load protoplugin, which loads a
// TypeScript compiler, which `check`, `blueprint` and `version` never need.

// dependencies

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import nodePath, { dirname, join, relative, sep } from 'node:path';

import { fromBinary } from '@bufbuild/protobuf';
import { FileDescriptorSetSchema } from '@bufbuild/protobuf/wkt';

import type { IChecked } from './check.ts';
import { OPTIONS_ROOT } from './compile.ts';
import { CONFIG_FILE, type IConfig, isInside, type Output } from './config.ts';
import { checkDocumentOutputs, checkOutputPath } from './config-files.ts';
import { diagnosticOf, type IDiagnostic, InputError, type IPlace } from './diagnostics.ts';
import { messageFilesOf } from './file-descriptors.ts';
import { selectedMessagesOf } from './message-selection.ts';
import { generateMessages } from './messages.ts';
import type { IBlueprint, IServiceEntry } from './model/blueprint.ts';
import { formOf } from './model/form.ts';
import {
  cutOf,
  type ICut,
  leadOf,
  namesProcedures,
  selectionFindingsOf,
} from './model/selection.ts';
import { bindsMessages, serviceModelOf } from './model/service.ts';
import {
  DEFAULT_PREFIX,
  DOCUMENT_PATH,
  defaultTemplateOf,
  shapeOf,
  templateOf,
  TRANSPORT_PATHNAME,
} from './model/routes.ts';
import { documentOf } from './openapi/document.ts';
import {
  csharpPathOf,
  generateCSharpMessages,
  PROTOC_CSHARP_HEADER,
  PROTOC_CSHARP_SOURCE,
} from './protoc.ts';
import { BEADC_FILES, pathOnDisk } from './roots.ts';
import { csharpTarget, namespaceOfFile } from './targets/csharp/csharp.ts';
import { BUFFA_HEADER, generateRustMessages, MESSAGES_FOLDER } from './targets/rust/messages.ts';
import { packageOf as rustPackageOf, rustTarget } from './targets/rust/rust.ts';
import {
  type IGeneratedFile,
  type IHttpInput,
  type ITarget,
  type ITargetInput,
  Messages,
  type SourceNames,
} from './targets/target.ts';
import { DEFAULT_HTTP_RUNTIME } from './targets/typescript/options.ts';
import {
  fileNameOf as typescriptServiceFileOf,
  typescriptTarget,
} from './targets/typescript/typescript.ts';

// constants

/** Each language's official target, by the name `beadc.yaml` gives it. */
export const TARGETS: Readonly<
  Record<string, Pick<ITarget<unknown>, 'name' | 'features' | 'http' | 'wiring'>>
> = Object.freeze({ typescript: typescriptTarget, csharp: csharpTarget, rust: rustTarget });

// types

/** A file `generate` writes: where, its text, and what it is written from. */
export interface IPlannedFile {
  readonly path: string;
  readonly content: string;
  /** Its source, as its header names it, or the blueprint's source for the blueprint. */
  readonly source: string;
}

/** What `generate --check` finds of one file: where, at which line when it differs, and what. */
export interface IFileDifference {
  readonly path: string;
  readonly line?: number;
  readonly message: string;
}

/**
 * A file `generate` no longer writes: taken out under `clean`, left and named without it. Where it
 * is, and the source its header names.
 */
export interface IStaleFile {
  readonly path: string;
  readonly source: string;
}

/**
 * What `generate` gives: the files it writes, those of its kinds it takes out under `clean`, and,
 * without it, those under beadc's own header it leaves.
 */
export interface IPlan {
  readonly files: readonly IPlannedFile[];
  readonly stale: readonly IStaleFile[];
  readonly left: readonly IStaleFile[];
}

// constants

/** Where `generate` writes the editor's copy of Bead's options, beside `beadc.yaml`. */
export const EDITOR_COPY = '.beadc/include';

/** The folders the walk of an output's folder never enters: a build's, and a package manager's. */
export const UNWALKED: ReadonlySet<string> = new Set(['bin', 'obj', 'node_modules']);

// what a TypeScript output's folder holds of beadc's: its services, its route table, the procedures
// its transports take, its wiring, and its messages when it writes them
const SERVICES = /(?:_bead\.ts|(?:^|[\\/])bead_(?:http|served|wiring)\.ts)$/u;
const MESSAGES = /_pb\.ts$/u;

// a C# file, a Rust file, and the first line of a file beadc's targets write
const CSHARP = /\.cs$/u;
const RUST = /\.rs$/u;
const BEADC_HEADER = '// @generated by beadc ';
// ! protoc-gen-es writes the comments above a file's `syntax`, a licence among them, before its header
const PROTOC_GEN_ES_HEADER = /^(?:(?:\/\/.*)?\n)*?\/\/ @generated by protoc-gen-es /u;

// the source each generator's header names: beadc's, protoc-gen-es's, Buffa's
const BEADC_SOURCE = /^\/\/ @generated by beadc \S+ from (.+): \S+, spec \S+\.$/mu;
// ! read under protoc-gen-es's own line: the comments above it are the `.proto`'s, whatever they say
const PROTOC_GEN_ES_SOURCE =
  /^\/\/ @generated by protoc-gen-es .*\n\/\/ @generated from file (\S+)/mu;
const BUFFA_SOURCE = /^\/\/ source: (.+)$/mu;

// the namespace protoc's C# generator writes a file's types in
const PROTOC_CSHARP_NAMESPACE = /^namespace (\S+) \{$/mu;

// helpers

// a path as `beadc.yaml`'s folder sees it, with slashes
const slashed = (from: string, path: string): string => {
  return relative(from, path).split(sep).join('/');
};

// what a header names as each file's source
const sourcesOf = (config: IConfig, checked: IChecked): SourceNames => {
  const { source } = config;

  if ('blueprint' in source) {
    return { blueprint: slashed(config.folder, source.blueprint) };
  }

  return {
    proto: new Map(
      (checked.blueprint?.proto?.files ?? []).flatMap((file) => {
        const path = pathOnDisk(file.path, source.proto);

        return path === undefined ? [] : [[file.path, slashed(config.folder, path)] as const];
      })
    ),
  };
};

// every file under `folder`, by its full path, never inside a folder of UNWALKED, in their names'
// order; none when it is no folder
const filesUnder = (folder: string): string[] => {
  if (!existsSync(folder)) {
    return [];
  }

  // in their names' order, whatever order the system lists them in
  const entries = readdirSync(folder, { withFileTypes: true }).toSorted((a, b) => {
    return a.name < b.name ? -1 : Number(a.name > b.name);
  });

  return entries.flatMap((entry) => {
    const path = join(folder, entry.name);

    if (entry.isDirectory()) {
      return UNWALKED.has(entry.name) ? [] : filesUnder(path);
    }

    return entry.isFile() ? [path] : [];
  });
};

// the source a generated file's header names, or none it names
const sourceOf = (content: string): string | undefined => {
  return [BEADC_SOURCE, PROTOC_GEN_ES_SOURCE, PROTOC_CSHARP_SOURCE, BUFFA_SOURCE]
    .map((pattern) => {
      return pattern.exec(content)?.[1];
    })
    .find((found) => {
      return found !== undefined;
    });
};

/**
 * The document `config` asks of `blueprint`, the whole one's for `openapi.out`, a gateway's view of
 * it for an output: its routes' prefix, its title, its security scheme and its problem types.
 */
export const documentTextOf = (blueprint: IBlueprint, config: IConfig): string => {
  const { openapi } = config;

  return documentOf(blueprint, {
    prefix: config.http?.prefix ?? DEFAULT_PREFIX,
    ...(openapi?.title === undefined ? {} : { title: openapi.title }),
    ...(openapi?.security === undefined ? {} : { security: openapi.security }),
    ...(openapi?.problemTypes === undefined ? {} : { problemTypes: openapi.problemTypes }),
  });
};

// one output's files, under its folder, of what its sides select
const outputFilesOf = (
  output: Output,
  details: {
    readonly input: ITargetInput;
    readonly http: IHttpInput | undefined;
    readonly messageFiles?: ReadonlySet<string>;
  }
): readonly IGeneratedFile[] => {
  const { input, http } = details;
  const messages = input.set !== undefined && output.messages === Messages.GENERATE;
  const set = input.set;
  const messageOptions = {
    blueprint: input.blueprint,
    ...(details.messageFiles === undefined ? {} : { messageFiles: details.messageFiles }),
    ...(output.keepValidateOptions === true ? { keepValidateOptions: true } : {}),
    ...(output.keepHttpOptions === true ? { keepHttpOptions: true } : {}),
  };

  if (output.language === 'rust') {
    return [
      ...(set === undefined || !messages ? [] : generateRustMessages(set, messageOptions)),
      ...rustTarget.generate(input, {
        messages: output.messages,
        ...(details.messageFiles === undefined ? {} : { messageSelection: messageOptions }),
        ...(http === undefined ? {} : { http }),
      }),
    ];
  }

  if (output.language === 'csharp') {
    return [
      ...(set === undefined || !messages ? [] : generateCSharpMessages(set, messageOptions)),
      ...csharpTarget.generate(input, {
        ...(output.namespace === undefined ? {} : { namespace: output.namespace }),
        messages: output.messages,
        ...(http === undefined ? {} : { http }),
      }),
    ];
  }

  const messagesOut =
    output.messagesOut === undefined ? '' : slashed(output.out, output.messagesOut);

  return [
    ...(set === undefined || !messages
      ? []
      : generateMessages(set, {
          ...messageOptions,
          importExtension: output.importExtension,
        })),
    ...typescriptTarget.generate(input, {
      importExtension: output.importExtension,
      runtime: output.runtime,
      protoRuntime: output.protoRuntime,
      messages: output.messages,
      ...(messagesOut === '' ? {} : { messagesOut }),
      ...(http === undefined
        ? {}
        : { http: { ...http, runtime: output.gateway?.runtime ?? DEFAULT_HTTP_RUNTIME } }),
    }),
  ];
};

// whether `path`, a file of `output`'s folder, is of a kind beadc writes there, by its first lines
// in every target: beadc's header; or, where messages are generated, protoc-gen-es's on a `_pb.ts`,
// protoc's on a `.cs` at the path protoc gives its source, or Buffa's on a `.rs` under `messages/`
const isBeadcs = (
  path: string,
  details: { readonly output: Output; readonly messages: boolean }
) => {
  const { output, messages } = details;

  if (output.language === 'rust') {
    if (!RUST.test(path)) {
      return false;
    }

    const content = readFileSync(path, 'utf8').replaceAll('\r\n', '\n');

    return (
      content.startsWith(BEADC_HEADER) ||
      (messages &&
        slashed(output.out, path).startsWith(`${MESSAGES_FOLDER}/`) &&
        content.startsWith(BUFFA_HEADER))
    );
  }

  const typescript = output.language === 'typescript';

  if (typescript ? !(SERVICES.test(path) || MESSAGES.test(path)) : !CSHARP.test(path)) {
    return false;
  }

  const content = readFileSync(path, 'utf8').replaceAll('\r\n', '\n');

  if (content.startsWith(BEADC_HEADER)) {
    return SERVICES.test(path) || !typescript;
  }

  if (typescript) {
    return messages && MESSAGES.test(path) && PROTOC_GEN_ES_HEADER.test(content);
  }

  const source = PROTOC_CSHARP_SOURCE.exec(content)?.[1];

  if (!messages || !content.startsWith(PROTOC_CSHARP_HEADER) || source === undefined) {
    return false;
  }

  const namespace = PROTOC_CSHARP_NAMESPACE.exec(content)?.[1] ?? '';

  return slashed(output.out, path) === csharpPathOf(source, namespace);
};

// a file of an output's folder under beadc's own header, of its target's kind: beadc's alone, with
// `clean` or without
const isBeadcsOwn = (path: string, details: { readonly output: Output }) => {
  const { output } = details;
  const kind = { typescript: SERVICES, csharp: CSHARP, rust: RUST }[output.language];

  if (!kind.test(path)) {
    return false;
  }

  return readFileSync(path, 'utf8').replaceAll('\r\n', '\n').startsWith(BEADC_HEADER);
};

// the files of `files` at one path, as a system that folds case compares paths: the first two
const samePathOf = (
  files: readonly IPlannedFile[]
): readonly [IPlannedFile, IPlannedFile] | undefined => {
  const seen = new Map<string, IPlannedFile>();

  for (const file of files) {
    const key = file.path.toLowerCase();
    const first = seen.get(key);

    if (first !== undefined) {
      return [first, file];
    }

    seen.set(key, file);
  }

  return undefined;
};

// those of `left` that are no file of `files` on disk.
// ! Where a system folds case, a .proto or a folder renamed by its case alone leaves the file this run
// writes under its earlier name: taken out once written, it would be gone. The file's number tells it: a
// container gives a folder mounted from such a system the case it is asked, by its real path too
const unwrittenOf = (
  left: readonly IStaleFile[],
  files: readonly IPlannedFile[]
): readonly IStaleFile[] => {
  if (left.length === 0) {
    return left;
  }

  const foldedOf = (path: string): string => {
    return realpathSync(path).toLowerCase();
  };
  const inodeOf = (path: string): bigint => {
    return statSync(path, { bigint: true }).ino;
  };
  const written = new Map(
    files.flatMap(({ path }) => {
      return existsSync(path) ? [[foldedOf(path), path] as const] : [];
    })
  );

  return left.filter(({ path }) => {
    const file = written.get(foldedOf(path));

    return file === undefined || inodeOf(file) !== inodeOf(path);
  });
};

// the first line `actual` and `expected` differ at, from 1
const firstDifferenceOf = (actual: string, expected: string): number => {
  const actualLines = actual.split('\n');
  const expectedLines = expected.split('\n');
  const at = expectedLines.findIndex((line, index) => {
    return line !== actualLines[index];
  });

  return (at === -1 ? expectedLines.length : at) + 1;
};

// writes `content` beside `path` first, then moves it over: a failure never shortens the file
const writeWhole = (path: string, content: string): void => {
  const temporary = `${path}.tmp`;

  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(temporary, content);
  renameSync(temporary, path);
};

// definition

/**
 * What `generate` writes for `config`, from `checked`, its source checked without an error: the
 * blueprint for a `.proto` source that names one, then each output's files; and the files of its
 * kinds the outputs' folders hold that it would not write. Throws an {@link InputError} for a source
 * it cannot generate from, for a file it would write outside its output's folder, for two files it
 * would write at one path, and for protoc's refusal.
 */
export const planOf = (config: IConfig, checked: IChecked): IPlan => {
  checkDocumentOutputs(config);

  for (const [at, output] of (config.outputs ?? []).entries()) {
    checkOutputPath(config.folder, { target: output.out, key: `outputs[${String(at)}].out` });
  }

  for (const [key, target] of [
    ['blueprint', config.blueprint],
    ['openapi.out', config.openapi?.out],
  ] as const) {
    if (target !== undefined) {
      checkOutputPath(config.folder, { target, key });
    }
  }

  const { blueprint } = checked;

  if (blueprint === undefined) {
    throw new InputError('generate runs on a source check takes');
  }

  if (blueprint.services.some(bindsMessages) && checked.set === undefined) {
    throw new InputError(
      "a blueprint's proto bindings name messages only its .proto declares: name the .proto roots as the source"
    );
  }

  if (config.outputs === undefined && config.blueprint === undefined) {
    throw new InputError('beadc.yaml names no output: outputs, each a language and its folder');
  }

  const sources = sourcesOf(config, checked);
  const input: ITargetInput = {
    blueprint,
    ...(checked.set === undefined ? {} : { set: checked.set }),
    sources,
  };
  const configSource =
    'blueprint' in config.source
      ? slashed(config.folder, config.source.blueprint)
      : config.source.proto
          .map((root) => {
            return slashed(config.folder, root);
          })
          .join(', ');
  const files: IPlannedFile[] =
    config.blueprint === undefined
      ? []
      : [{ path: config.blueprint, content: formOf(blueprint), source: configSource }];
  // * the whole blueprint's document at `openapi.out`; each gateway embeds the document of what it
  // selects
  const httpOf = (cut: ICut): IHttpInput | undefined => {
    return cut.gateway === undefined
      ? undefined
      : {
          prefix: config.http?.prefix ?? DEFAULT_PREFIX,
          document: documentTextOf(cut.gateway, config),
          ...(config.openapi?.problemTypes === undefined
            ? {}
            : { problemTypes: config.openapi.problemTypes }),
        };
  };

  if (config.openapi?.out !== undefined) {
    files.push({
      path: config.openapi.out,
      content: documentTextOf(blueprint, config),
      source: configSource,
    });
  }
  const stale: IStaleFile[] = [];
  const left: IStaleFile[] = [];

  for (const output of config.outputs ?? []) {
    const messages = input.set !== undefined && output.messages === Messages.GENERATE;
    const cut = cutOf(blueprint, output);
    const selected =
      messages && namesProcedures(output)
        ? selectedMessagesOf(input.set, cut.blueprint)
        : undefined;
    const written = outputFilesOf(output, {
      input: { ...input, cut, ...(selected === undefined ? {} : { set: selected.set }) },
      ...(selected === undefined ? {} : { messageFiles: selected.files }),
      http: httpOf(cut),
    }).map((file) => {
      const path = join(output.out, ...file.name.split('/'));
      const source = sourceOf(file.content);

      // ! a name a blueprint gives, its `proto.file`, may climb out of the output: refused, as
      // protoc refuses a plugin's relative name, since nothing else holds a file under its folder
      if (!isInside(output.out, { target: path, path: nodePath })) {
        throw new InputError(
          `generate would write ${slashed(config.folder, path)}, outside its output ${slashed(config.folder, output.out)}: a service's proto.file in the blueprint names a path that climbs out of it; name one under it, without ..`
        );
      }

      return {
        path,
        content: file.content,
        source:
          source === undefined
            ? slashed(config.folder, path)
            : (('proto' in sources ? sources.proto.get(source) : undefined) ?? source),
      };
    });
    const paths = new Set(
      written.map((file) => {
        return file.path;
      })
    );

    files.push(...written);

    const staleOf = (path: string): IStaleFile => {
      const source = sourceOf(readFileSync(path, 'utf8').replaceAll('\r\n', '\n'));

      return {
        path,
        source:
          source === undefined
            ? configSource
            : (('proto' in sources ? sources.proto.get(source) : undefined) ?? source),
      };
    };
    const unwritten = filesUnder(output.out).filter((path) => {
      return !paths.has(path);
    });

    // * buf's opt-in: off, nothing is taken out; a file under beadc's own header is still named,
    // since nothing but beadc writes one, while protoc's are a project's own as much as beadc's
    if (config.clean === true) {
      stale.push(
        ...unwritten
          .filter((path) => {
            return isBeadcs(path, { output, messages });
          })
          .map(staleOf)
      );
    } else {
      left.push(
        ...unwritten
          .filter((path) => {
            return isBeadcsOwn(path, { output });
          })
          .map(staleOf)
      );
    }
  }

  const same = samePathOf(files);

  if (same !== undefined) {
    const [first, second] = same;

    throw new InputError(
      `generate would write ${slashed(config.folder, first.path)} from ${first.source} and ${slashed(config.folder, second.path)} from ${second.source}, one file where a system folds case: rename one of their sources, or give their outputs folders of their own`
    );
  }

  for (const { path } of [...files, ...stale]) {
    checkOutputPath(config.folder, { target: path, key: 'generate' });
  }

  return { files, left: unwrittenOf(left, files), stale: unwrittenOf(stale, files) };
};

/** What differs between `plan` and the files on disk: a file off, missing, or left over. */
export const differencesOf = (plan: IPlan): IFileDifference[] => {
  const differences: IFileDifference[] = [];

  for (const file of plan.files) {
    if (!existsSync(file.path)) {
      differences.push({ path: file.path, message: 'no such file; beadc generate writes it' });
      continue;
    }

    const actual = readFileSync(file.path, 'utf8').replaceAll('\r\n', '\n');

    if (actual !== file.content) {
      const line = firstDifferenceOf(actual, file.content);

      differences.push({
        path: file.path,
        line,
        message: `line ${String(line)} differs from what beadc generate writes`,
      });
    }
  }

  for (const { path, source } of plan.stale) {
    differences.push({
      path,
      message: `${source} no longer gives it: beadc generate takes it out, under clean`,
    });
  }

  for (const { path, source } of plan.left) {
    differences.push({
      path,
      message: `${source} no longer gives it: take it out, or set clean: true, under which beadc generate does`,
    });
  }

  return differences;
};

/**
 * Writes the editor's copy of Bead's options and of protovalidate's into `folder`, under
 * {@link EDITOR_COPY}, by their content: a copy of a file would carry its mode, which an image built
 * from a Windows checkout gives as 0755.
 */
export const writeEditorCopy = (folder: string): void => {
  for (const file of BEADC_FILES) {
    checkOutputPath(folder, { target: join(folder, EDITOR_COPY, file), key: EDITOR_COPY });
  }

  for (const file of BEADC_FILES) {
    const copy = join(folder, ...EDITOR_COPY.split('/'), ...file.split('/'));

    mkdirSync(dirname(copy), { recursive: true });
    writeFileSync(copy, readFileSync(join(OPTIONS_ROOT, ...file.split('/'))));
  }
};

// the routes one gateway serves that it cannot tell apart, or that take a path it keeps: two rules of
// one method that tie under 3.5's precedence, one template up to its variables' names
// (HTTP_ROUTE_OVERLAP); a rule at /openapi.json, at the HTTP transport's pathname, or at a default
// route's own template (HTTP_ROUTE_RESERVED)
const routeFindingsOf = (
  blueprint: IBlueprint,
  details: { readonly prefix: string; readonly placeOf: (pointer: string) => IPlace }
): IDiagnostic[] => {
  const diagnostics: IDiagnostic[] = [];
  const reserved = new Map<string, string>([
    [shapeOf(templateOf(DOCUMENT_PATH)), `${DOCUMENT_PATH}, where a gateway serves its document`],
    [
      shapeOf(templateOf(TRANSPORT_PATHNAME)),
      `${TRANSPORT_PATHNAME}, the HTTP transport's pathname`,
    ],
  ]);
  const seen = new Map<string, string>();

  for (const service of blueprint.services) {
    for (const procedure of service.procedures) {
      if (procedure.procedureKind !== 'command') {
        const template = defaultTemplateOf(service, { procedure, prefix: details.prefix });

        reserved.set(
          shapeOf(templateOf(template)),
          `${template}, ${service.serviceName}.${procedure.procedureName}'s default route`
        );
      }
    }
  }

  blueprint.services.forEach((service, serviceAt) => {
    service.procedures.forEach((procedure, procedureAt) => {
      if (procedure.procedureKind === 'command') {
        return;
      }

      (procedure.http?.rules ?? []).forEach((rule, at) => {
        const pointer = `/services/${String(serviceAt)}/procedures/${String(procedureAt)}/http/rules/${String(at)}/template`;
        const shape = shapeOf(templateOf(rule.template));
        const named = `${rule.method} ${rule.template} of ${service.serviceName}.${procedure.procedureName}`;
        const kept = reserved.get(shape);
        const tie = seen.get(`${rule.method} ${shape}`);

        if (kept !== undefined) {
          diagnostics.push(
            diagnosticOf('HTTP_ROUTE_RESERVED', {
              message: `${named} is at ${kept}, which a gateway keeps`,
              place: details.placeOf(pointer),
            })
          );
        } else if (tie !== undefined) {
          diagnostics.push(
            diagnosticOf('HTTP_ROUTE_OVERLAP', {
              message: `${named} ties ${tie}: one template up to its variables' names, which no precedence tells apart (transcoding 3.5)`,
              place: details.placeOf(pointer),
            })
          );
        } else {
          seen.set(`${rule.method} ${shape}`, named);
        }
      });
    });
  });

  return diagnostics;
};

// the service declarations that take one name only when this output writes both
const serviceTypeFindingsOf = (
  output: Output,
  details: { readonly key: string; readonly cut: ICut; readonly set: IChecked['set'] }
): IDiagnostic[] => {
  const { cut, set } = details;
  const language = { typescript: 'TypeScript', csharp: 'C#', rust: 'Rust' }[output.language];
  const files =
    output.language === 'csharp' && set !== undefined
      ? fromBinary(FileDescriptorSetSchema, set).file
      : [];
  const namespaces = new Map(
    files.map((file) => {
      return [file.name, namespaceOfFile(file)] as const;
    })
  );
  const packages = new Map(
    (cut.blueprint.proto?.files ?? []).map(({ path, package: name }) => {
      return [path, name] as const;
    })
  );
  const scopeOf = (service: IServiceEntry): string => {
    switch (output.language) {
      case 'typescript':
        return typescriptServiceFileOf(service);
      case 'rust':
        return rustPackageOf(service, packages);
      case 'csharp':
        return namespaces.get(service.proto?.file ?? '') ?? output.namespace ?? '';
    }
  };
  const services = new Map(
    cut.blueprint.services.map((service) => {
      return [service.serviceName, serviceModelOf(service, cut)] as const;
    })
  );
  const nameOf = (service: IServiceEntry): string => {
    return service.proto?.fullName.split('.').at(-1) ?? service.serviceName;
  };
  const collisionOf = (
    type: string,
    sides: { readonly first: IServiceEntry; readonly second: IServiceEntry }
  ): IDiagnostic => {
    return diagnosticOf('NAME_TARGET', {
      message: `${details.key}: ${language} declares ${type} for ${nameOf(sides.first)} and ${nameOf(sides.second)} in the same scope: rename one of the services`,
      place: { file: CONFIG_FILE },
    });
  };
  const findings: IDiagnostic[] = [];

  for (const { service, client } of services.values()) {
    const other = services.get(`${service.serviceName}Command`);

    if (
      client !== undefined &&
      client.commands.length > 0 &&
      other?.server !== undefined &&
      (output.language === 'typescript' || other.server.answered.length > 0) &&
      scopeOf(service) === scopeOf(other.service)
    ) {
      findings.push(
        collisionOf(`${service.serviceName}CommandResolvers`, {
          first: service,
          second: other.service,
        })
      );
    }
  }

  const gateway = cut.gateway;
  const lead = output.language === 'csharp' && gateway !== undefined ? leadOf(cut) : undefined;
  if (lead !== undefined && gateway !== undefined) {
    const namespace = scopeOf(lead);

    for (const service of gateway.services) {
      const other = services.get(`${service.serviceName}Http`);

      if (other?.client !== undefined && scopeOf(other.service) === namespace) {
        findings.push(
          collisionOf(`${service.serviceName}HttpClient`, { first: service, second: other.service })
        );
      }
    }
  }

  return findings;
};

// the messages and enums a C# output holds under the name of a type it declares in the namespace of
// its own files, HttpRoutes for its gateway and ServedProcedures for its server's transports
// (NAME_TARGET). ! One it holds alone: a contract whose outputs declare neither, or that writes the
// message in no file of theirs, keeps the name
const declaredTypeFindingsOf = (
  output: Output,
  details: { readonly key: string; readonly checked: IChecked; readonly cut: ICut }
): IDiagnostic[] => {
  const { blueprint, set } = details.checked;

  if (output.language !== 'csharp' || blueprint === undefined || set === undefined) {
    return [];
  }

  const { cut } = details;
  const declared = new Map<string, string>([
    ...(cut.gateway === undefined ? [] : [['HttpRoutes', "its gateway's route table"] as const]),
    ...(cut.transports === undefined
      ? []
      : [['ServedProcedures', "its server transports' procedures"] as const]),
  ]);
  const first = leadOf(cut)?.proto?.file;
  const place = fromBinary(FileDescriptorSetSchema, set).file.find(({ name }) => {
    return name === first;
  });

  if (declared.size === 0 || place === undefined) {
    return [];
  }

  const namespace = namespaceOfFile(place);
  const whole = output.messages === Messages.GENERATE && !namesProcedures(output);
  const selected = whole ? undefined : selectedMessagesOf(set, cut.blueprint);
  const held = fromBinary(FileDescriptorSetSchema, selected?.set ?? set);
  const files = messageFilesOf(held, {
    blueprint,
    ...(selected === undefined ? {} : { messageFiles: selected.files }),
  });

  return held.file
    .filter((file) => {
      return files.has(file.name) && namespaceOfFile(file) === namespace;
    })
    .flatMap((file) => {
      return [...file.messageType, ...file.enumType].flatMap(({ name }) => {
        const holder = declared.get(name);

        return holder === undefined
          ? []
          : [
              diagnosticOf('NAME_TARGET', {
                message: `${details.key}: ${name} of ${file.name} is the C# class of ${holder} in ${namespace}: rename it, or give its file another csharp_namespace`,
                place: { file: CONFIG_FILE },
              }),
            ];
      });
    });
};

/**
 * What `generate` holds `checked`'s blueprint to before a file is written: each feature it requires
 * that an output's target does not generate, a FEATURE_UNGENERATED, since a rule declared and played
 * by one side alone is never written (decision 0035); each output with a `gateway` whose target
 * writes no route table, an HTTP_UNGENERATED; each key of an output with `wiring` whose kind its
 * target does not wire, a WIRING_UNGENERATED, placed at the key (decision 0058); the routes one
 * gateway serves, HTTP_ROUTE_OVERLAP's
 * and HTTP_ROUTE_RESERVED's, held over the whole blueprint, as `openapi.out`'s document serves
 * every route (decision 0037); what each output's sides select, SELECTOR_UNMATCHED,
 * SELECTION_EMPTY and GATEWAY_EMPTY (decision 0048); and, once they select something, resolver and client type collisions, and each message a C# output holds under a generated name,
 * a NAME_TARGET.
 */
export const ungeneratedOf = (
  config: IConfig,
  options: {
    readonly checked: IChecked;
    readonly targets?: Readonly<
      Record<string, Pick<ITarget<unknown>, 'name' | 'features' | 'http' | 'wiring'>>
    >;
  }
): IDiagnostic[] => {
  const { blueprint, placeOf } = options.checked;
  const targets = options.targets ?? TARGETS;

  if (blueprint === undefined) {
    return [];
  }

  const features = (config.outputs ?? []).flatMap((output) => {
    const target = targets[output.language];

    return blueprint.requires.flatMap((feature, at) => {
      return target === undefined || target.features.has(feature)
        ? []
        : [
            diagnosticOf('FEATURE_UNGENERATED', {
              message: `the ${target.name} target generates no ${feature}, which the blueprint requires: an output of it would let through what the other sides refuse`,
              place: placeOf?.(`/requires/${String(at)}`) ?? { file: CONFIG_FILE },
            }),
          ];
    });
  });
  const http = (config.outputs ?? []).flatMap((output, at) => {
    const target = targets[output.language];

    return output.gateway === undefined || target === undefined || target.http
      ? []
      : [
          diagnosticOf('HTTP_UNGENERATED', {
            message: `outputs[${String(at)}] asks a gateway of the ${target.name} target, which writes no route table: take gateway out of it, or give it to an output whose target writes one`,
            place: { file: CONFIG_FILE },
          }),
        ];
  });
  const wired = (config.outputs ?? []).flatMap((output, at) => {
    const target = targets[output.language];

    if (output.wiring !== true || target === undefined) {
      return [];
    }

    return (['server', 'client'] as const).flatMap((side) => {
      return (output[side]?.transports ?? []).flatMap((transport) => {
        return transport.kind === undefined || target.wiring.has(transport.kind)
          ? []
          : [
              diagnosticOf('WIRING_UNGENERATED', {
                message: `outputs[${String(at)}].${side}.transports.${transport.key}: the ${target.name} target wires no ${transport.kind}, which the support matrix's row names (docs/support.md): take the key out, or give it to an output whose target wires it`,
                place: {
                  file: CONFIG_FILE,
                  pointer: `/outputs/${String(at)}/${side}/transports/${transport.key}`,
                },
              }),
            ];
      });
    });
  });
  const routes = routeFindingsOf(blueprint, {
    prefix: config.http?.prefix ?? DEFAULT_PREFIX,
    placeOf: (pointer) => {
      return placeOf?.(pointer) ?? { file: CONFIG_FILE, pointer };
    },
  });

  const selections = (config.outputs ?? []).flatMap((output, at) => {
    return selectionFindingsOf(blueprint, { sides: output, key: `outputs[${String(at)}]` }).map(
      (finding) => {
        return diagnosticOf(finding.rule, {
          message: finding.message,
          place: { file: CONFIG_FILE },
        });
      }
    );
  });

  // * a selection refused gives no cut to read the messages of
  const names =
    selections.length > 0
      ? []
      : (config.outputs ?? []).flatMap((output, at) => {
          const key = `outputs[${String(at)}]`;
          const cut = cutOf(blueprint, output);

          return [
            ...serviceTypeFindingsOf(output, { key, cut, set: options.checked.set }),
            ...declaredTypeFindingsOf(output, { key, checked: options.checked, cut }),
          ];
        });

  return [...features, ...http, ...wired, ...routes, ...selections, ...names];
};

/**
 * Writes `plan` for `config`: each file whose text differs, whole, then moved over; each file left
 * over taken out; and, for a `.proto` source, the editor's copy of Bead's options beside
 * `beadc.yaml`.
 */
export const writePlan = (plan: IPlan, config: IConfig): void => {
  for (const { path } of [...plan.files, ...plan.stale]) {
    checkOutputPath(config.folder, { target: path, key: 'generate' });
  }

  if ('proto' in config.source) {
    for (const file of BEADC_FILES) {
      checkOutputPath(config.folder, {
        target: join(config.folder, EDITOR_COPY, file),
        key: EDITOR_COPY,
      });
    }
  }

  for (const file of plan.files) {
    if (!existsSync(file.path) || readFileSync(file.path, 'utf8') !== file.content) {
      writeWhole(file.path, file.content);
    }
  }

  // * two outputs whose folders are one on disk give one leftover file two names
  for (const { path } of plan.stale) {
    rmSync(path, { force: true });
  }

  if ('proto' in config.source) {
    writeEditorCopy(config.folder);
  }
};
