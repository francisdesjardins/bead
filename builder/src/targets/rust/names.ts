// ── Names ─────────────────────────────────────────────────────────────────────

// The Rust target's names, as Buffa 0.10.0 gives them (decision 0051), repeated here for the paths
// beadc writes beside Buffa's tree and for the tree's root it writes itself: snake case, Buffa's
// `to_snake_case` (`oneof.rs`, the Rust API Guidelines' C-CASE, an acronym one word); a keyword
// as a raw identifier, `r#type`, or with Buffa's `_` where Rust holds no raw one, `self_`
// (`idents.rs`, `escape_mod_ident` and `make_field_ident`); a message's or an enum's type, a
// keyword or a primitive generated code names with `_` after it, `bool_` (`escape_type_name`); a
// package's file and its module root's file (`lib.rs`, `package_to_filename` and
// `package_to_mod_filename`); and the module a message's nested types live in, deconflicted
// against the names its scope holds (`context.rs`). A rendering keeps its key: the descriptor's
// name never moves (decision 0022). The
// goldens, compiled against Buffa's own output, hold these to Buffa's. This module imports nothing,
// so `config.ts` reads it without loading the target.

// constants

/** The module Buffa names the unnamed package's files after, and its ancillary trees. */
export const SENTINEL_MOD = '__buffa';

// ! Buffa's `is_rust_keyword`, every edition's strict and reserved keywords up to 2024's `gen`
const KEYWORDS: ReadonlySet<string> = new Set([
  'as',
  'break',
  'const',
  'continue',
  'crate',
  'else',
  'enum',
  'extern',
  'false',
  'fn',
  'for',
  'if',
  'impl',
  'in',
  'let',
  'loop',
  'match',
  'mod',
  'move',
  'mut',
  'pub',
  'ref',
  'return',
  'self',
  'Self',
  'static',
  'struct',
  'super',
  'trait',
  'true',
  'type',
  'unsafe',
  'use',
  'where',
  'while',
  'async',
  'await',
  'dyn',
  'gen',
  'abstract',
  'become',
  'box',
  'do',
  'final',
  'macro',
  'override',
  'priv',
  'try',
  'typeof',
  'unsized',
  'virtual',
  'yield',
]);

// the keywords a path holds, which no raw identifier takes
const PATH_KEYWORDS: ReadonlySet<string> = new Set(['self', 'super', 'Self', 'crate']);

// ! Buffa's `is_generated_primitive`: the primitives generated code names without a path, which a
// type of the same name would hide
const GENERATED_PRIMITIVES: ReadonlySet<string> = new Set([
  'bool',
  'str',
  'u8',
  'usize',
  'i32',
  'i64',
  'u32',
  'u64',
  'f32',
  'f64',
]);

// ! Buffa's `RESERVED_MODULE_NAMES`, which no scope's nested module takes: three a path holds, and
// the one `derive(Arbitrary)`'s paths start with
const RESERVED_MODULES: ReadonlySet<string> = new Set(['self', 'super', 'crate', 'arbitrary']);

// Buffa's `PACKAGE_RESERVED_MODULE_NAME`, the root of a package's `__buffa::view::oneof` tree
const PACKAGE_RESERVED_MODULE = 'oneof';

// helpers

const isUpper = (character: string): boolean => {
  return character !== character.toLowerCase() && character === character.toUpperCase();
};

const isLower = (character: string): boolean => {
  return character !== character.toUpperCase() && character === character.toLowerCase();
};

// definition

/** Whether `name` is a Rust keyword, strict or reserved, in any edition up to 2024. */
export const isRustKeyword = (name: string): boolean => {
  return KEYWORDS.has(name);
};

/**
 * `name` in snake case, as Buffa's `to_snake_case` writes it: `_` before an upper-case letter that
 * follows a lower-case one, and before the last of a run of capitals a lower-case letter follows,
 * every letter lowered: `getHTTPStatus2` → `get_http_status2`, `XMLHttp` → `xml_http`.
 */
export const toSnakeCase = (name: string): string => {
  const characters = Array.from(name);

  return characters
    .map((character, at) => {
      const previous = characters[at - 1];
      const next = characters[at + 1];
      const breaks =
        at > 0 &&
        isUpper(character) &&
        previous !== undefined &&
        (isLower(previous) || (isUpper(previous) && next !== undefined && isLower(next)));

      return `${breaks ? '_' : ''}${character.toLowerCase()}`;
    })
    .join('');
};

/**
 * `name` as a Rust identifier, as Buffa's `escape_mod_ident` and `make_field_ident` write one: a
 * keyword raw, `r#type`, or, where Rust holds no raw form, `self`, `super`, `Self` and `crate`,
 * with `_` after it, `self_`; any other name as it is.
 */
export const identifierOf = (name: string): string => {
  if (!isRustKeyword(name)) {
    return name;
  }

  return PATH_KEYWORDS.has(name) ? `${name}_` : `r#${name}`;
};

/**
 * A message's or an enum's Rust type, as Buffa's `escape_type_name` writes it: a keyword, or a
 * primitive generated code names, with `_` after it, `type_`, `bool_`; any other name as it is.
 */
export const typeNameOf = (name: string): string => {
  return isRustKeyword(name) || GENERATED_PRIMITIVES.has(name) ? `${name}_` : name;
};

/** The field, method part or module a name of Bead's takes: its snake case, as an identifier. */
export const snakeIdentifierOf = (name: string): string => {
  return identifierOf(toSnakeCase(name));
};

/** A service's wiring field, clear of the client's own fields, then escaped for Rust. */
export const serviceFieldOf = (name: string): string => {
  const field = toSnakeCase(name);

  return identifierOf(field === 'client' || field === 'transport' ? `${field}_` : field);
};

/** A package's file, as Buffa's `package_to_filename` names it: `hello.v1.rs`, `__buffa.rs`. */
export const packageToFilename = (packageName: string): string => {
  return packageName === '' ? `${SENTINEL_MOD}.rs` : `${packageName}.rs`;
};

/** A package's module root, as Buffa's `package_to_mod_filename` names it: `hello.v1.mod.rs`. */
export const packageToModFilename = (packageName: string): string => {
  return packageName === '' ? `${SENTINEL_MOD}.mod.rs` : `${packageName}.mod.rs`;
};

/**
 * The module of each message of one scope, a package's top-level messages or the messages nested
 * in one message, as Buffa's `deconflict_modules` names it: its snake case, or, where that is
 * reserved (`self`, `super`, `crate`, `arbitrary`) or `occupied` holds it, `_` after it until
 * neither `occupied`, a message's own snake case, `__buffa` nor a name given before takes it, the
 * colliding messages given theirs in the order of their snake cases, then of their names.
 */
export const nestedModulesOf = (
  messages: readonly string[],
  occupied: ReadonlySet<string>
): string[] => {
  const bases = messages.map(toSnakeCase);
  const isOccupied = (base: string): boolean => {
    return RESERVED_MODULES.has(base) || occupied.has(base);
  };
  const taken = new Set([...occupied, SENTINEL_MOD, ...bases]);
  const modules = [...bases];
  const byteOrder = (one: string, other: string): number => {
    return one < other ? -1 : Number(one > other);
  };
  const order = bases
    .map((base, at) => {
      return { base, name: messages[at] ?? '', at };
    })
    .toSorted((one, other) => {
      return byteOrder(one.base, other.base) || byteOrder(one.name, other.name);
    });

  for (const { base, at } of order) {
    if (isOccupied(base)) {
      let candidate = `${base}_`;

      while (taken.has(candidate)) {
        candidate = `${candidate}_`;
      }

      taken.add(candidate);
      modules[at] = candidate;
    }
  }

  return modules;
};

/**
 * What a package's scope holds that its top-level messages' modules cannot take, as Buffa's
 * context gathers it: its sub-packages' segments, each of `self`, `super` and `crate` also as its
 * module, `self_`; `oneof`; and its top-level messages' and enums' types.
 */
export const packageScopeOf = (
  children: ReadonlySet<string>,
  types: Iterable<string>
): ReadonlySet<string> => {
  const occupied = new Set(children);

  for (const keyword of ['self', 'super', 'crate']) {
    if (children.has(keyword)) {
      occupied.add(`${keyword}_`);
    }
  }

  occupied.add(PACKAGE_RESERVED_MODULE);

  for (const type of types) {
    occupied.add(type);
  }

  return occupied;
};

/**
 * Each segment of the packages a set holds directly under `packageName`, which share its module's
 * scope with its messages' modules, as Buffa's `child_package_segments` gathers them.
 */
export const childSegmentsOf = (
  packageName: string,
  packages: Iterable<string>
): ReadonlySet<string> => {
  const prefix = packageName === '' ? '' : `${packageName}.`;
  const children = new Set<string>();

  for (const each of packages) {
    if (each.startsWith(prefix) && each.length > prefix.length) {
      children.add(each.slice(prefix.length).split('.')[0] ?? '');
    }
  }

  return children;
};
