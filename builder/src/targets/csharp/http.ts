// ── HTTP ──────────────────────────────────────────────────────────────────────

// What the C# target prints for an output with a `gateway` (decision 0037): one `BeadHttp.cs`,
// beside the first service's `*Bead.cs`, in its namespace, a static class `HttpRoutes`: `All`, the
// route table as data, each procedure a client calls by its descriptor's `Procedure`, its messages'
// `Descriptor`s, which the transcoding layer reads their JSON by, whether it is marked
// `NO_SIDE_EFFECTS`, its service's catalogue, and its routes in their order, default first;
// `OpenApiDocument`, the document `generate` writes, embedded byte for byte as a UTF-8 literal;
// `ProblemTypes`, the base of an application failure's problem type; and the contract with the
// runtime, 5. The same data the TypeScript target writes, in this language: every body a block,
// every type qualified from `global::`.

// dependencies

import type { IBinding, IBlueprint, IServiceEntry } from '../../model/blueprint.ts';
import { routeContractOf, routeTableOf } from '../../model/routes.ts';
import { deprecationOf, isMessage } from '../../model/service.ts';
import { INDENT } from '../lines.ts';
import { upperFirst } from '../names.ts';
import { DEPRECATION_ID, type IHttpInput } from '../target.ts';
import { bindingTypeOf, literalOf, obsoleteOf } from './templates.ts';

// types

/** What a route table is printed with. */
export interface ICSharpHttpOptions {
  readonly blueprint: IBlueprint;
  readonly http: IHttpInput;
  /** The namespace the file is written in. */
  readonly namespace: string;
  /** The namespace of each service's descriptors. */
  readonly namespaceOf: (service: IServiceEntry) => string;
  /** The C# type of a message a `proto` binding names, by its full name, qualified. */
  readonly messageOf: (fullName: string) => string;
}

// constants

/** The file an output with a `gateway` writes its route table in. */
export const HTTP_FILE = 'BeadHttp.cs';

const TRANSCODING = 'global::Bead.Transcoding';
const CATALOGUE = 'global::System.Collections.Generic.Dictionary<string, int>';
const STATUSES = 'global::System.Collections.Generic.Dictionary<ushort, int>';

// the fields its routes share: a service's failures, and the statuses its contract gives them
const catalogueOf = (service: IServiceEntry): string => {
  return `FailuresOf${service.serviceName}`;
};
const statusesOf = (service: IServiceEntry): string => {
  return `FailureStatusesOf${service.serviceName}`;
};

// definition

/** The lines of `BeadHttp.cs` below its header: the namespace, `HttpRoutes`, the contract. */
export const printCSharpHttp = (options: ICSharpHttpOptions): string[] => {
  const { blueprint, http, messageOf } = options;
  const table = routeTableOf(blueprint, http.prefix);
  const payloadOf = (binding: IBinding): string => {
    return isMessage(binding)
      ? `${TRANSCODING}.HttpPayload.Of(${messageOf(binding.message)}.Descriptor)`
      : `${TRANSCODING}.HttpPayload.${upperFirst(binding.encoding)}`;
  };
  const services = blueprint.services
    .map((service) => {
      return service.serviceName;
    })
    .join(', ');
  const routed = table.filter(({ entries }) => {
    return entries.length > 0;
  });
  // ! before `All`, which reads them: a class's static fields are given in the order it writes them
  const failures = routed.flatMap(({ service, failureStatuses }) => {
    return [
      `${INDENT}private static readonly ${CATALOGUE} ${catalogueOf(service)} = new()`,
      `${INDENT}{`,
      ...service.failures.map((failure) => {
        return `${INDENT.repeat(2)}[${literalOf(failure.failureName)}] = ${String(failure.code)},`;
      }),
      `${INDENT}};`,
      '',
      ...(failureStatuses.length === 0
        ? []
        : [
            `${INDENT}private static readonly ${STATUSES} ${statusesOf(service)} = new()`,
            `${INDENT}{`,
            ...failureStatuses.map(({ code, httpStatus }) => {
              return `${INDENT.repeat(2)}[${String(code)}] = ${String(httpStatus)},`;
            }),
            `${INDENT}};`,
            '',
          ]),
    ];
  });
  const rows = table.flatMap(({ service, entries, failureStatuses }) => {
    const qualified = options.namespaceOf(service);
    const holder = `global::${qualified === '' ? '' : `${qualified}.`}${service.serviceName}Procedures`;

    return entries.flatMap(({ procedure, routes, noSideEffects }) => {
      const at = INDENT.repeat(3);

      return [
        `${INDENT.repeat(2)}new ${TRANSCODING}.HttpRoute`,
        `${INDENT.repeat(2)}{`,
        `${at}Procedure = ${holder}.${upperFirst(procedure.procedureName)}.Procedure,`,
        `${at}Request = ${payloadOf(procedure.request)},`,
        `${at}Result = ${payloadOf(procedure.result)},`,
        ...(procedure.notification === undefined
          ? []
          : [`${at}Notification = ${payloadOf(procedure.notification)},`]),
        ...(noSideEffects ? [`${at}NoSideEffects = true,`] : []),
        `${at}Failures = ${catalogueOf(service)},`,
        ...(failureStatuses.length === 0 ? [] : [`${at}FailureStatuses = ${statusesOf(service)},`]),
        `${at}Routes =`,
        `${at}[`,
        ...routes.map((route) => {
          const members = [
            `Method = ${literalOf(route.method)}`,
            `Template = ${literalOf(route.template)}`,
            ...(route.body === undefined ? [] : [`Body = ${literalOf(route.body)}`]),
            ...(route.responseBody === undefined
              ? []
              : [`ResponseBody = ${literalOf(route.responseBody)}`]),
          ];

          return `${at}${INDENT}new ${TRANSCODING}.HttpRouteTemplate { ${members.join(', ')} },`;
        }),
        `${at}],`,
        `${INDENT.repeat(2)}},`,
      ];
    });
  });

  const typeOf = bindingTypeOf(messageOf);
  const clients = table.flatMap(({ service, entries }) => {
    const name = `${service.serviceName}HttpClient`;
    // an rpc HttpRoutes is a method of the client, which hides the class of that name
    const routes = entries.some(({ procedure }) => {
      return upperFirst(procedure.procedureName) === 'HttpRoutes';
    })
      ? `global::${options.namespace === '' ? '' : `${options.namespace}.`}HttpRoutes`
      : 'HttpRoutes';
    const methods = entries.flatMap(({ procedure, index }) => {
      const route = `${routes}.All[${String(index)}]`;
      const request = typeOf(procedure.request);
      const result = typeOf(procedure.result);
      const rpc = upperFirst(procedure.procedureName);

      return [
        '',
        `    /// <summary>Calls ${procedure.procedureName} on its default HTTP route.</summary>`,
        ...obsoleteOf(deprecationOf(service, procedure), INDENT),
        `    public global::System.Threading.Tasks.Task<${result}> ${rpc}(${request} request, ${TRANSCODING}.HttpCallOptions? options = null)`,
        '    {',
        `        return _caller.Call<${result}>(${route}, request, options);`,
        '    }',
        ...(procedure.notification === undefined
          ? []
          : [
              '',
              `    /// <summary>Reads the result and notifications of ${procedure.procedureName}; it never reconnects.</summary>`,
              ...obsoleteOf(deprecationOf(service, procedure), INDENT),
              `    public global::System.Collections.Generic.IAsyncEnumerable<${TRANSCODING}.HttpEvent<${result}, ${typeOf(procedure.notification)}>> Subscribe${rpc}(${request} request, ${TRANSCODING}.HttpCallOptions? options = null)`,
              '    {',
              `        return _caller.Subscribe<${result}, ${typeOf(procedure.notification)}>(${route}, request, options);`,
              '    }',
            ]),
      ];
    });

    return [
      `/// <summary>The HTTP client of ${service.serviceName}, over HttpClient, on its default routes.</summary>`,
      ...obsoleteOf(service.deprecation, ''),
      `public sealed class ${name} : global::System.IDisposable`,
      '{',
      `    private readonly ${TRANSCODING}.HttpCaller _caller;`,
      '',
      '    /// <summary>Its gateway URL, handler and default authorization.</summary>',
      `    public ${name}(global::System.Uri url, ${TRANSCODING}.HttpCallerOptions? options = null)`,
      '    {',
      `        _caller = new ${TRANSCODING}.HttpCaller(${routes}.All, url, options);`,
      '    }',
      ...methods,
      '',
      '    /// <summary>Releases its HTTP client and handler.</summary>',
      '    public void Dispose()',
      '    {',
      '        _caller.Dispose();',
      '    }',
      '}',
      '',
    ];
  });

  return [
    '#nullable enable',
    // ! the route table names each procedure's descriptor, a deprecated one's among them
    `#pragma warning disable CS0612, CS0618, ${DEPRECATION_ID} // a deprecated member, protobuf's or Bead's, is named by its own file`,
    ...(options.namespace === '' ? [] : ['', `namespace ${options.namespace};`]),
    '',
    `/// <summary>The HTTP routes of ${services}, a gateway's table, its document and its problem types (decision 0037).</summary>`,
    'public static class HttpRoutes',
    '{',
    ...failures,
    `${INDENT}/// <summary>Each procedure a client calls, by its descriptor, its messages, which a gateway reads and writes their JSON by, whether it is marked NO_SIDE_EFFECTS, its service's catalogue, and its routes, its default ones first, then its google.api.http rules in their order.</summary>`,
    `${INDENT}public static global::System.Collections.Generic.IReadOnlyList<${TRANSCODING}.HttpRoute> All { get; } =`,
    `${INDENT}[`,
    ...rows,
    `${INDENT}];`,
    '',
    `${INDENT}/// <summary>The OpenAPI document beadc wrote of the blueprint, byte for byte, which a gateway serves at /openapi.json (transcoding 11.1).</summary>`,
    `${INDENT}public static global::System.ReadOnlySpan<byte> OpenApiDocument`,
    `${INDENT}{`,
    `${INDENT.repeat(2)}get`,
    `${INDENT.repeat(2)}{`,
    `${INDENT.repeat(3)}return ${literalOf(http.document)}u8;`,
    `${INDENT.repeat(2)}}`,
    `${INDENT}}`,
    '',
    `${INDENT}/// <summary>The base of an application failure's problem type, which its name follows (transcoding 7.3); none where beadc.yaml gives none.</summary>`,
    `${INDENT}public static string? ProblemTypes`,
    `${INDENT}{`,
    `${INDENT.repeat(2)}get`,
    `${INDENT.repeat(2)}{`,
    `${INDENT.repeat(3)}return ${http.problemTypes === undefined ? 'null' : literalOf(http.problemTypes)};`,
    `${INDENT.repeat(2)}}`,
    `${INDENT}}`,
    '}',
    '',
    ...clients,
    '// the contract with the runtime this file needs: an older runtime lacks the constant, and fails here',
    'file static class GeneratedCodeContract',
    '{',
    `${INDENT}private const bool Supported = global::Bead.GeneratedCode.SupportsVersion${String(routeContractOf(table))};`,
    '}',
    '',
  ];
};
