// ── Names ─────────────────────────────────────────────────────────────────────

// The names each official target generates or reserves, by target, which NAME_TARGET refuses on
// every blueprint whatever targets a project names (decision 0022): a name is refused, never
// escaped, so a procedure's key stays the name its metrics and filters read. builder/README.md lists
// them. Beside them, C#'s names as protoc's C# generator gives them, over strings, which the C#
// target and the `.proto` half of NAME_TARGET read; and the characters no C# documentation comment
// holds, which DESCRIPTION_TARGET refuses; and the casings every target and every check write a
// name in. This module imports nothing, so `check` loads no target.

// constants

/**
 * The types a service gives, after its name, in every official target: its descriptors, its
 * catalogue, its server and its options, its client and its options, its hooks and its windows;
 * the records of its resolvers and of its client's command resolvers; what its server sends; and the
 * classes C#'s server and client hold, a member a command, a procedure that notifies, or its
 * notification.
 */
export const CLASS_SUFFIXES: readonly string[] = Object.freeze([
  'Procedures',
  'Failures',
  'Server',
  'ServerOptions',
  'Client',
  'ClientOptions',
  'Resolvers',
  'CommandResolvers',
  'Admissions',
  'Windows',
  'Commands',
  'Notifiers',
  'Outbound',
  'Notifications',
  'HttpClient',
]);

/**
 * The prefix of the types C#'s wiring declares, in the namespace of an output's first service,
 * `BeadWiring.cs`'s: no message, enum or service class of a service's namespace takes it, wiring or
 * not (decision 0058).
 */
export const C_SHARP_WIRING_PREFIX = 'BeadWiring';

/**
 * The procedure names TypeScript's generated client refuses: its own members, `on` and
 * `notifications`; `then`, which would make it a thenable; and the seven of `Object.prototype` a
 * procedure's name can take, which a member would shadow, or, for `constructor`, not compile.
 */
export const TYPESCRIPT_PROCEDURE_NAMES: ReadonlySet<string> = new Set([
  'on',
  'notifications',
  'then',
  'constructor',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
  'toString',
  'valueOf',
]);

/**
 * The rpc names C#'s generated classes refuse: their own members, and `Code`, which the class of
 * failures a procedure that lists any holds, refused whatever it lists.
 */
export const C_SHARP_PROCEDURE_NAMES: ReadonlySet<string> = new Set([
  'All',
  'On',
  'Notifications',
  'Is',
  'Code',
]);

/** The members every C# object holds, which no generated member may take. */
export const C_SHARP_OBJECT_MEMBERS: ReadonlySet<string> = new Set([
  'Equals',
  'GetHashCode',
  'GetType',
  'ToString',
  'MemberwiseClone',
  'ReferenceEquals',
  'Finalize',
]);

/**
 * `new `, before a member of a C# class beadc writes that hides one of `object`'s, which CS0108
 * asks; empty before any other. A finalizer is no member a name hides, and `new` over it is CS0109.
 */
export const csharpHidingOf = (member: string): string => {
  return member !== 'Finalize' && C_SHARP_OBJECT_MEMBERS.has(member) ? 'new ' : '';
};

/**
 * The public types of the runtimes a generated class may not take: what `./service` exports on the
 * TypeScript side, and the public types of Bead.Core and its transports on the C# side.
 */
export const RUNTIME_TYPES: ReadonlySet<string> = new Set([
  // TypeScript, ./service
  'FailureError',
  'ProgrammerError',
  'ProcedureKind',
  // C#, Bead.Core and the transports
  'BeadHttpClient',
  'BeadHttpClientOptions',
  'BrokerTransportClient',
  'BrokerTransportClientOptions',
  'BrokerTransportServer',
  'BrokerTransportServerOptions',
  'CommandProcedure',
  'FailureCatalogue',
  'HttpServer',
  'HttpServerOptions',
  'HttpTransportClient',
  'HttpTransportClientOptions',
  'HttpTransportServer',
  'HttpTransportServerOptions',
  'IBeadServer',
  'IClient',
  'INotificationSerializerClient',
  'INotificationSerializerServer',
  'IRequestSerializerClient',
  'IRequestSerializerServer',
  'IServiceAdmissions',
  'IServiceClientOptions',
  'IServiceManagerClient',
  'IServiceManagerServer',
  'IServiceWindows',
  'JoinedTransportServer',
  'MemoryTransportClient',
  'MemoryTransportClientOptions',
  'MemoryTransportServer',
  'MemoryTransportServerOptions',
  'Procedure',
  'RequestProcedure',
  'RouterClient',
  'RouterClientOptions',
  'RouterServer',
  'RouterServerOptions',
  'Server',
  'ServerOptions',
  'ServiceClient',
  'ServiceClientOptions',
  'ServiceManager',
  'ServiceServer',
  'ServiceServerOptions',
  'SessionManager',
  'TransportServerClient',
  'WebSocketClient',
  'WebSocketClientOptions',
  'WebSocketServer',
  'WebSocketServerOptions',
  'WebSocketTransportClient',
  'WebSocketTransportClientOptions',
  'WebSocketTransportServer',
  'WebSocketTransportServerOptions',
]);

// definition

const TYPESCRIPT_KEYWORDS: ReadonlySet<string> = new Set([
  'arguments',
  'as',
  'asserts',
  'async',
  'await',
  'any',
  'boolean',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'declare',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'eval',
  'export',
  'extends',
  'false',
  'finally',
  'for',
  'from',
  'function',
  'get',
  'if',
  'implements',
  'import',
  'in',
  'infer',
  'instanceof',
  'interface',
  'is',
  'keyof',
  'let',
  'module',
  'namespace',
  'never',
  'new',
  'null',
  'number',
  'object',
  'of',
  'package',
  'private',
  'protected',
  'public',
  'readonly',
  'require',
  'return',
  'satisfies',
  'set',
  'static',
  'string',
  'super',
  'switch',
  'symbol',
  'this',
  'throw',
  'true',
  'try',
  'type',
  'typeof',
  'undefined',
  'unique',
  'unknown',
  'var',
  'void',
  'while',
  'with',
  'yield',
]);

/** A TypeScript binding, with `_` after a reserved or contextual word. */
export const typescriptIdentifierOf = (name: string): string => {
  return TYPESCRIPT_KEYWORDS.has(name) ? `${name}_` : name;
};

/** A service's TypeScript wiring key, clear of the client's own fields. */
export const typescriptServiceKeyOf = (name: string): string => {
  const key = lowerFirst(name);

  return key === 'client' || key === 'transport' ? `${key}_` : typescriptIdentifierOf(key);
};

/** A C# identifier, verbatim so a reserved or contextual word stays a binding. */
export const csharpIdentifierOf = (name: string): string => {
  return `@${name}`;
};

/** A service's C# client member, clear of the client's own members. */
export const csharpClientMemberOf = (name: string): string => {
  return name === 'Client' || name === 'Transport' ? `${name}_` : name;
};

/**
 * Names what a function binds on a side for a key or a service: its parts run together, with `_`
 * after them while `taken` or others hold the name. One side's same parts always give one name.
 *
 * Two pairs of a key and a service may spell one name, `main` and `Audit` beside the service
 * `MainAudit`, and a key alone may spell one the function already binds.
 */
export const localsOf = (details: {
  readonly separator: '' | '_';
  readonly taken: readonly string[];
}): ((side: 'server' | 'client', parts: readonly string[]) => string) => {
  const held = new Set(details.taken);
  const names = new Map<string, string>();

  return (side, parts) => {
    const owner = [side, ...parts].join(' ');
    let name = names.get(owner);

    if (name === undefined) {
      name = parts.join(details.separator);

      while (held.has(name)) {
        name = `${name}_`;
      }

      held.add(name);
      names.set(owner, name);
    }

    return name;
  };
};

/** `name` with its first character raised: `getBook` gives `GetBook`. */
export const upperFirst = (name: string): string => {
  return `${name.slice(0, 1).toUpperCase()}${name.slice(1)}`;
};

/** `name` with its first character lowered: `GetBook` gives `getBook`. */
export const lowerFirst = (name: string): string => {
  return `${name.slice(0, 1).toLowerCase()}${name.slice(1)}`;
};

/**
 * A snake case name in Pascal case, each part between underscores its first character raised:
 * `hello_world` gives `HelloWorld`, as Buffa's `to_pascal_case` writes a oneof's variant.
 */
export const pascalOfSnake = (name: string): string => {
  return name
    .split('_')
    .map((part) => {
      return upperFirst(part);
    })
    .join('');
};

/** The classes a service named `serviceName` gives, in every official target. */
export const classNamesOf = (serviceName: string): readonly string[] => {
  return CLASS_SUFFIXES.map((suffix) => {
    return `${serviceName}${suffix}`;
  });
};

/** A failure's C# name: its words, each its first letter kept and the others lowered, `ON_PURPOSE` `OnPurpose`. */
export const csharpNameOfFailure = (failureName: string): string => {
  return failureName
    .split('_')
    .map((word) => {
      return `${word.slice(0, 1)}${word.slice(1).toLowerCase()}`;
    })
    .join('');
};

/**
 * A name in Pascal case as protoc's C# generator writes one, its `UnderscoresToCamelCase` with the
 * first letter raised: each ASCII letter after an underscore, a digit or any other character raised,
 * a capital first letter kept, every character but a letter or a digit dropped, and a dot kept when
 * `periods` holds.
 */
export const pascalOf = (input: string, options: { readonly periods?: boolean } = {}): string => {
  let result = '';
  let raise = true;

  for (const character of input) {
    if (character >= 'a' && character <= 'z') {
      result += raise ? character.toUpperCase() : character;
      raise = false;
    } else if (character >= 'A' && character <= 'Z') {
      result += character;
      raise = false;
    } else if (character >= '0' && character <= '9') {
      result += character;
      raise = true;
    } else {
      raise = true;

      if (character === '.' && options.periods === true) {
        result += '.';
      }
    }
  }

  return result;
};

/**
 * A `.proto` file's C# namespace, as protoc's C# generator gives it: its `csharp_namespace` when it
 * states one, else its package in Pascal case, each part raised, `bead.messages.v1` giving
 * `Bead.Messages.V1`.
 */
export const csharpNamespaceOf = (packageName: string, csharpNamespace?: string): string => {
  return csharpNamespace === undefined || csharpNamespace === ''
    ? pascalOf(packageName, { periods: true })
    : csharpNamespace;
};

/**
 * The first character of `text` no XML document holds, raw or by reference, as XML 1.0's `Char`
 * production leaves them out: C0's controls but tab, line feed and carriage return, and U+FFFE and
 * U+FFFF. C# reads every documentation comment as XML, so no escape writes one (CS1570).
 */
export const xmlExcludedOf = (text: string): string | undefined => {
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;

    if (
      (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
      code === 0xfffe ||
      code === 0xffff
    ) {
      return character;
    }
  }

  return undefined;
};
