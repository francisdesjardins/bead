// ── HTTP ──────────────────────────────────────────────────────────────────────

// What the TypeScript target prints for an output with a `gateway` (decision 0037): one
// `bead_http.ts` at the output's root, its route table as data, each procedure a client calls by
// its descriptor, its messages' schemas, which the transcoding layer reads their JSON by over
// protobuf-es's reflection, whether it is marked `NO_SIDE_EFFECTS`, its service's catalogue, and its
// routes in their order, default first; the OpenAPI document `generate` writes, embedded byte for
// byte as a string the gateway encodes once; the base of an application failure's problem type;
// and the contract with the runtime, 5. The same data the C# target writes, in this language.

// dependencies

import type { DescMessage } from '@bufbuild/protobuf';
import type { GeneratedFile, Printable } from '@bufbuild/protoplugin';

import type { IBinding, IBlueprint, IServiceEntry } from '../../model/blueprint.ts';
import { routeContractOf, routeTableOf } from '../../model/routes.ts';
import { deprecationOf, isMessage } from '../../model/service.ts';
import { upperFirst } from '../names.ts';
import type { IHttpInput } from '../target.ts';
import { CONTRACT_DIRECTIVE, deprecatedOf, literalOf } from './templates.ts';

// types

/** What a route table is printed with. */
export interface IHttpTemplateOptions {
  readonly blueprint: IBlueprint;
  readonly http: IHttpInput;
  /** The module the table imports its runtime from, as `f.import` takes it. */
  readonly runtime: string;
  /** The module each service's descriptors are imported from, as `f.import` takes it. */
  readonly serviceModuleOf: (service: IServiceEntry) => string;
  /** The descriptor of a message a `proto` binding names, by its full name. */
  readonly messageOf: (fullName: string) => DescMessage;
}

// constants

/** The file an output with a `gateway` writes its route table in, at its root. */
export const HTTP_FILE = 'bead_http.ts';

// the constants its routes share: a service's failures, and the statuses its contract gives them
const catalogueOf = (service: IServiceEntry): string => {
  return `failuresOf${service.serviceName}`;
};
const statusesOf = (service: IServiceEntry): string => {
  return `failureStatusesOf${service.serviceName}`;
};

const frozenOf = (members: readonly string[]): string => {
  return `Object.freeze({${members.length === 0 ? '' : ` ${members.join(', ')} `}})`;
};

// definition

/** Prints `bead_http.ts`: the route table, the document, the problem types and the contract. */
export const printHttp = (f: GeneratedFile, options: IHttpTemplateOptions): void => {
  const { blueprint, http, runtime, messageOf } = options;
  const table = routeTableOf(blueprint, http.prefix);
  const payloadOf = (binding: IBinding): Printable => {
    return isMessage(binding)
      ? f.importSchema(messageOf(binding.message))
      : `'${binding.encoding}'`;
  };
  const services = blueprint.services
    .map((service) => {
      return service.serviceName;
    })
    .join(', ');

  for (const { service, entries, failureStatuses } of table) {
    if (entries.length === 0) {
      continue;
    }

    const catalogue = service.failures.map((failure) => {
      return `${failure.failureName}: ${String(failure.code)}`;
    });

    f.print(`const ${catalogueOf(service)} = `, frozenOf(catalogue), ';');

    if (failureStatuses.length > 0) {
      const statuses = failureStatuses.map(({ code, httpStatus }) => {
        return `${String(code)}: ${String(httpStatus)}`;
      });

      f.print(`const ${statusesOf(service)} = `, frozenOf(statuses), ';');
    }

    f.print();
  }

  f.print(
    f.jsDoc(
      `The HTTP routes of ${services}, a gateway's table (decision 0037): each procedure a client calls, by its descriptor, its messages, which a gateway reads and writes their JSON by, whether it is marked NO_SIDE_EFFECTS, its service's catalogue, and its routes, its default ones first, then its google.api.http rules in their order.`
    )
  );
  f.print(f.export('const', 'HTTP_ROUTES'), ' = Object.freeze([');

  for (const { service, entries, failureStatuses } of table) {
    for (const { procedure, routes, noSideEffects } of entries) {
      f.print('  ', f.import('routeOf', runtime), '({');
      f.print(
        '    procedure: ',
        f.import(`${service.serviceName}Procedures`, options.serviceModuleOf(service)),
        `.${procedure.procedureName},`
      );
      f.print('    request: ', payloadOf(procedure.request), ',');
      f.print('    result: ', payloadOf(procedure.result), ',');

      if (procedure.notification !== undefined) {
        f.print('    notification: ', payloadOf(procedure.notification), ',');
      }

      if (noSideEffects) {
        f.print('    noSideEffects: true,');
      }

      f.print(`    failures: ${catalogueOf(service)},`);

      if (failureStatuses.length > 0) {
        f.print(`    failureStatuses: ${statusesOf(service)},`);
      }

      f.print('    routes: [');

      for (const route of routes) {
        const members = [
          `method: ${literalOf(route.method)}`,
          `template: ${literalOf(route.template)}`,
          ...(route.body === undefined ? [] : [`body: ${literalOf(route.body)}`]),
          ...(route.responseBody === undefined
            ? []
            : [`responseBody: ${literalOf(route.responseBody)}`]),
        ];

        f.print(`      { ${members.join(', ')} },`);
      }

      f.print('    ],');
      f.print('  }),');
    }
  }

  f.print('] as const);');
  f.print();

  for (const { service, entries } of table) {
    f.print(
      f.jsDoc(
        `The HTTP client of ${service.serviceName}, over fetch, on its default routes.${deprecatedOf(service.deprecation)}`
      )
    );
    f.print(f.export('class', `${service.serviceName}HttpClient`), ' {');

    for (const { procedure, index } of entries) {
      f.print(
        f.jsDoc(
          `Calls ${procedure.procedureName} on its default route.${deprecatedOf(deprecationOf(service, procedure))}`,
          '  '
        )
      );
      f.print(
        '  public readonly ',
        procedure.procedureName,
        ': ',
        f.import('IHTTPRequester', runtime, true),
        '<typeof HTTP_ROUTES[',
        String(index),
        ']>;'
      );

      if (procedure.notification !== undefined) {
        f.print(
          f.jsDoc(
            `Reads the result and notifications of ${procedure.procedureName}; it never reconnects.${deprecatedOf(deprecationOf(service, procedure))}`,
            '  '
          )
        );
        f.print(
          '  public readonly subscribe',
          upperFirst(procedure.procedureName),
          ': ',
          f.import('IHTTPSubscriber', runtime, true),
          '<typeof HTTP_ROUTES[',
          String(index),
          ']>;'
        );
      }
    }

    f.print(
      f.jsDoc(
        'Its gateway URL, fetch and default authorization; each call may give its own or omit it.',
        '  '
      )
    );
    f.print(
      '  public constructor(url: string, options: ',
      f.import('IHTTPCallerOptions', runtime, true),
      ' = {}) {'
    );
    // * with no procedure answered, the caller is made for its checks of the URL and the options alone
    f.print(
      entries.length === 0 ? '    ' : '    const caller = ',
      f.import('createHTTPCaller', runtime),
      '(HTTP_ROUTES, url, options);'
    );

    for (const { procedure, index } of entries) {
      f.print(
        '    this.',
        procedure.procedureName,
        ' = ',
        f.import('httpRequesterOf', runtime),
        '(HTTP_ROUTES[',
        String(index),
        '], caller);'
      );

      if (procedure.notification !== undefined) {
        f.print(
          '    this.subscribe',
          upperFirst(procedure.procedureName),
          ' = ',
          f.import('httpSubscriberOf', runtime),
          '(HTTP_ROUTES[',
          String(index),
          '], caller);'
        );
      }
    }

    f.print('  }');
    f.print('}');
    f.print();
  }

  f.print(
    f.jsDoc(
      'The OpenAPI document beadc wrote of the blueprint, byte for byte, which a gateway serves at /openapi.json (transcoding 11.1).'
    )
  );
  f.print(f.export('const', 'OPENAPI_DOCUMENT'), ' = ', JSON.stringify(http.document), ';');
  f.print();
  f.print(
    f.jsDoc(
      "The base of an application failure's problem type, which its name follows (transcoding 7.3); none where beadc.yaml gives none."
    )
  );
  f.print(
    f.export('const', 'HTTP_PROBLEM_TYPES'),
    ' = ',
    http.problemTypes === undefined ? 'undefined' : literalOf(http.problemTypes),
    ';'
  );
  f.print();
  f.print(
    '// the contract with the runtime this file needs: an older runtime lacks the constant, and fails here'
  );
  f.print(CONTRACT_DIRECTIVE);
  f.print(
    'void ',
    f.import(`GENERATED_CODE_SUPPORTS_VERSION_${String(routeContractOf(table))}`, runtime),
    ';'
  );
};
