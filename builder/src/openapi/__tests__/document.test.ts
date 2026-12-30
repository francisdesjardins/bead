import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { expect, test } from '@playwright/test';
import { Ajv2020 } from 'ajv/dist/2020.js';

import { checkRoots } from '../../check.ts';
import { editionRoot, writeRoot } from '../../front-end/__tests__/derive.ts';
import { hasError } from '../../diagnostics.ts';
import type { AdmissionRule } from '../../model/admission.ts';
import type { IBlueprint } from '../../model/blueprint.ts';
import {
  comparePrecedence,
  type IServedRoute,
  matchesSegments,
  servedRoutesOf,
  templateOf,
} from '../../model/routes.ts';
import { cutOf } from '../../model/selection.ts';
import { documentOf, documentValueOf } from '../document.ts';
import { messageSchemaOf } from '../schemas.ts';

const SPEC = fileURLToPath(new URL('../../../../spec/', import.meta.url));
const TRANSCODING = new URL('../../../../spec/transcoding.json', import.meta.url);
const INTEROP = new URL('../../../../spec/interop-blueprint.json', import.meta.url);
// OpenAPI 3.1's own schema of a document, 2022-10-07, vendored and pinned by its sha256
const OAS_SCHEMA = new URL('../../../test/openapi/schema-2022-10-07.json', import.meta.url);
const OAS_SHA256 = 'da01ba28852cac0de53893797cb8d1942bc3b05084f526dcc216717dec314ed0';

// ! the readings of spec/transcoding.json that Bead's mapping takes beside the one form a schema
// states (transcoding 5.2 to 5.4, 11.9), each by its name: no schema of the document takes them,
// since each schema is the form Bead's proto JSON form writes
const BESIDE_THE_FORM: Readonly<Record<string, string>> = Object.freeze({
  'a field by its proto name': "a field's proto name",
  'a field of a JSON name of its own, by its proto name': "a field's proto name",
  'null leaves each field unset': 'null for a field, its default',
  "NULL_VALUE sets a oneof's NullValue": "a NullValue by its value's name",
  "a oneof's null member before its other": "null beside a oneof's member",
  "a oneof's null member after its other": "null beside a oneof's member",
  'an int32 as a string of an exponent': 'a 32-bit integer as a string',
  'an int32 as a string of a fraction of zero': 'a 32-bit integer as a string',
  'an int32 of 0 as a string of an exponent past 2^63': 'a 32-bit integer as a string',
  'an sint32 as a string': 'a 32-bit integer as a string',
  'an sfixed32 at its least, as a string': 'a 32-bit integer as a string',
  'a fixed32 as a string of an exponent': 'a 32-bit integer as a string',
  'an int64 past 2^53 as a number, read exactly': 'a 64-bit integer as a number',
  'an int64 at its largest as a number, read exactly': 'a 64-bit integer as a number',
  'an int64 written 1.0': 'a 64-bit integer as a number',
  'an int64 written 1e2': 'a 64-bit integer as a number',
  'a UInt64Value at its largest as a number, read exactly': 'a 64-bit integer as a number',
  'an sfixed64 past 2^53 as a number, read exactly': 'a 64-bit integer as a number',
  'a float as a string': 'a float as a string',
  'a double as a string of an exponent': 'a double as a string',
  'a body of every kind of field': 'a 64-bit integer as a number',
});

// a step of an exchange of spec/transcoding.json: a request sent, the rest of a body, or a response
// expected
interface IStep {
  readonly on?: string;
  readonly send?: { readonly head?: string };
  readonly behind?: readonly { readonly head: string }[];
  readonly expect?: {
    readonly status: number;
    readonly fields?: Readonly<Record<string, string | null>>;
    readonly body?: string;
  };
}

interface IBody {
  readonly name: string;
  readonly message: string;
  readonly body?: string;
  readonly payload?: string;
  readonly refused?: string;
}

const transcoding = (): {
  readonly readings: IBody[];
  readonly writings: IBody[];
  readonly exchanges: { readonly name: string; readonly steps: IStep[] }[];
} => {
  return JSON.parse(readFileSync(TRANSCODING, 'utf8')) as {
    readings: IBody[];
    writings: IBody[];
    exchanges: { name: string; steps: IStep[] }[];
  };
};

// the route a request line's method and path take among `routes`, by 3.5's precedence, a HEAD as
// its GET
const routeOf = (routes: readonly IServedRoute[], line: string): IServedRoute | undefined => {
  const [given = '', target = ''] = line.split(' ');
  const method = given === 'HEAD' ? 'GET' : given;
  const [path = ''] = target.split('?');
  const segments = path.slice(1).split('/');
  const last = segments.at(-1) ?? '';
  const colon = last.lastIndexOf(':');
  const split = {
    segments: colon === -1 ? segments : [...segments.slice(0, -1), last.slice(0, colon)],
    ...(colon === -1 ? {} : { verb: last.slice(colon + 1) }),
  };
  let best: IServedRoute | undefined;

  for (const route of routes) {
    const template = templateOf(route.template);

    if (
      route.method === method &&
      matchesSegments(template, split) &&
      (best === undefined ||
        comparePrecedence(template, {
          other: templateOf(best.template),
          count: split.segments.length,
        }) < 0)
    ) {
      best = route;
    }
  }

  return best;
};

const transcodingBlueprint = (): IBlueprint => {
  const checked = checkRoots([SPEC], { files: ['transcoding.proto'] });

  expect(hasError(checked.diagnostics)).toBe(false);

  if (checked.blueprint === undefined) {
    throw new Error('spec/transcoding.proto: no blueprint');
  }

  return checked.blueprint;
};

// OpenAPI 3.1's schema, its `$dynamicRef` to a schema object read as the reference it resolves to,
// which ajv's 2020 dialect follows from no dynamic scope here
const oasValidator = (): ReturnType<Ajv2020['compile']> => {
  const text = readFileSync(OAS_SCHEMA, 'utf8');

  expect(createHash('sha256').update(text).digest('hex')).toBe(OAS_SHA256);

  const schema = JSON.parse(
    text.replaceAll('"$dynamicRef": "#meta"', '"$ref": "#/$defs/schema"')
  ) as object;

  return new Ajv2020({ allErrors: true, strict: false, validateFormats: false }).compile(schema);
};

// the document's own schemas, `format` an annotation as OpenAPI 3.1's base dialect makes it
const schemasOf = (document: object): Ajv2020 => {
  const ajv = new Ajv2020({ allErrors: true, strict: false });

  for (const format of ['date-time', 'int64', 'uint64', 'float', 'double', 'uri-reference']) {
    ajv.addFormat(format, true);
  }

  ajv.addSchema(document, 'document.json');

  return ajv;
};

// transcoding 11.2: OpenAPI 3.1.1, its dialect, its info
test("spec/transcoding.proto's document is OpenAPI 3.1.1, by OpenAPI 3.1's own schema", () => {
  const document = documentValueOf(transcodingBlueprint(), { prefix: '/api' });
  const validate = oasValidator();

  expect(document).toMatchObject({
    openapi: '3.1.1',
    jsonSchemaDialect: 'https://spec.openapis.org/oas/3.1/dialect/base',
    info: { title: 'Transcoding', version: 'Transcoding.1' },
  });
  expect(validate(document), JSON.stringify(validate.errors?.slice(0, 3))).toBe(true);
});

// transcoding 11.7, 11.8 and 11.9: each schema the one form Bead writes, its patterns, what none
// carries
test('every body Bead writes is valid against the document, and every reading it takes in the form a schema states', () => {
  const document = documentValueOf(transcodingBlueprint(), { prefix: '/api' });
  const ajv = schemasOf(document);
  const { readings, writings } = transcoding();
  const beside: string[] = [];
  const valid = (each: IBody): boolean => {
    const validate = ajv.getSchema(`document.json#/components/schemas/${each.message}`);

    if (validate === undefined) {
      throw new Error(`${each.message}: no schema of the document`);
    }

    return validate(JSON.parse(each.body ?? 'null')) === true;
  };

  for (const writing of writings) {
    if (writing.body !== undefined) {
      expect(valid(writing), writing.name).toBe(true);
    }
  }

  for (const reading of readings) {
    if (reading.payload !== undefined && reading.body !== undefined && !valid(reading)) {
      beside.push(reading.name);
    }
  }

  expect(beside.sort()).toEqual(Object.keys(BESIDE_THE_FORM).sort());
});

// transcoding 11.5 and 11.7: what a gateway answers, a result by its route's schema and a failure as
// its problem
test("every JSON body spec/transcoding.json's exchanges answer is valid against the document: a result its route's, a failure a Problem or a ValidationProblem", () => {
  const blueprint = transcodingBlueprint();
  const document = documentValueOf(blueprint, { prefix: '/api' });
  const ajv = schemasOf(document);
  const routes = servedRoutesOf(blueprint, { prefix: '/api' });
  let checked = 0;

  for (const exchange of transcoding().exchanges) {
    // * a socket's request lines in the order sent, a `behind`'s included: an expect of a status
    // reads the next response on its socket, so it answers the next of them
    const waiting = new Map<string, string[]>();
    const sent = new Map<string, string>();

    for (const step of exchange.steps) {
      const on = step.on ?? 'a';
      const queue = waiting.get(on) ?? [];

      waiting.set(on, queue);

      // a send of body alone is the rest of the request before it, no request of its own
      if (step.send?.head !== undefined) {
        queue.push(step.send.head.split('\r\n')[0] ?? '');
      }

      for (const request of step.behind ?? []) {
        queue.push(request.head.split('\r\n')[0] ?? '');
      }

      // ! an interim response answers no request: the response read after it is that request's
      const isInterim =
        step.expect !== undefined && step.expect.status < 200 && step.expect.status !== 101;

      if (step.expect !== undefined && !isInterim && queue.length > 0) {
        sent.set(on, queue.shift() ?? '');
      }

      const body = step.expect?.body;
      const type = step.expect?.fields?.['content-type'];

      // * a HEAD's body is none, and the gateway's own words and its document no schema of it
      if (
        body === undefined ||
        body === '' ||
        body.includes('{words}') ||
        body.includes('{document}')
      ) {
        continue;
      }

      const route = routeOf(routes, sent.get(on) ?? '');
      let schema: string | undefined;

      if (type === 'application/problem+json') {
        schema = body.includes('"errors"') ? 'ValidationProblem' : 'Problem';
      } else if (
        type === 'application/json' &&
        route !== undefined &&
        route.procedure.result.encoding === 'proto'
      ) {
        const result = route.procedure.result.message ?? '';
        const field = blueprint.proto?.messages
          .find((message) => {
            return message.fullName === result;
          })
          ?.fields?.find((each) => {
            return each.fieldName === route.responseBody;
          });

        schema =
          route.responseBody === undefined
            ? result
            : `${result}/properties/${field?.jsonName ?? ''}`;
      }

      if (schema === undefined) {
        continue;
      }

      // * a well-known result, google.protobuf.Empty's among them, is its own form, inline
      const validate =
        ajv.getSchema(`document.json#/components/schemas/${schema}`) ??
        ajv.compile(messageSchemaOf(schema));

      checked += 1;
      expect(validate(JSON.parse(body)), `${exchange.name}: ${body}`).toBe(true);
    }
  }

  expect(checked).toBeGreaterThan(20);
});

// transcoding 11.3, 11.4, 11.5 and 11.6: the operations, their parameters, bodies, responses and
// security
test("a path a route: a multi-segment variable written expanded, each * named by the literal before it, a ** one parameter; an operation's id, its kind, its security and its failures", () => {
  const blueprint = transcodingBlueprint();
  const document = documentValueOf(
    {
      ...blueprint,
      services: blueprint.services.map((service) => {
        const failures = service.failures.map((failure) => {
          return { ...failure, httpStatus: 422 };
        });

        return {
          ...service,
          failures,
          procedures: service.procedures.map((procedure) => {
            return procedure.procedureName === 'judge'
              ? {
                  ...procedure,
                  failures: failures.map(({ failureName }) => {
                    return failureName;
                  }),
                }
              : procedure;
          }),
        };
      }),
    },
    { prefix: '/api' }
  ) as { paths: Record<string, Record<string, Record<string, unknown>>> };
  const get = document.paths['/v1/shelves/{shelves}/books/{books}']?.['get'];
  const operation = document.paths['/v1/operations/{operations}']?.['get'];
  const whoAmI = document.paths['/api/Transcoding/whoAmI']?.['post'];
  const judge = document.paths['/api/Transcoding/judge']?.['post'];
  const ticks = document.paths['/api/Transcoding/ticks']?.['post'] as {
    responses: { '200': { content: Record<string, Record<string, unknown>> } };
  };

  expect(get).toMatchObject({
    operationId: 'Transcoding.getBook.http',
    'x-bead': { service: 'Transcoding', procedure: 'getBook', procedureKind: 'request' },
    security: [{}, { credential: [] }],
  });
  expect(((get?.['parameters'] ?? []) as unknown[]).slice(0, 2)).toEqual([
    {
      name: 'shelves',
      in: 'path',
      required: true,
      schema: { type: 'string' },
      'x-bead-variable': 'name',
    },
    {
      name: 'books',
      in: 'path',
      required: true,
      schema: { type: 'string' },
      'x-bead-variable': 'name',
    },
  ]);
  expect(((operation?.['parameters'] ?? []) as unknown[])[0]).toMatchObject({
    name: 'operations',
    in: 'path',
    'x-bead-segments': true,
  });
  expect(document.paths['/api/Transcoding/getBook']?.['post']?.['operationId']).toBe(
    'Transcoding.getBook'
  );
  expect(document.paths['/v1/books/{name}']?.['get']?.['operationId']).toBe(
    'Transcoding.getBook.http1'
  );
  expect(whoAmI).toMatchObject({ security: [{ credential: [] }], responses: { '401': {} } });
  expect(judge).toMatchObject({
    responses: {
      '422': {
        description: 'Application failure. PAYLOAD_INVALID also uses this status.',
        content: {
          'application/problem+json': {
            schema: {
              anyOf: [
                { $ref: '#/components/schemas/ValidationProblem' },
                { $ref: '#/components/schemas/Problem' },
              ],
            },
            examples: {
              REFUSED: {
                value: { code: 1, scope: 'application', status: 422 },
              },
              COUNTED: {
                value: { code: 2, scope: 'application', status: 422 },
              },
            },
          },
        },
      },
    },
  });
  expect(whoAmI?.['responses']).not.toHaveProperty('422');
  expect(Object.keys(ticks.responses['200'].content).sort()).toEqual([
    'application/json',
    'text/event-stream',
  ]);
  expect(ticks.responses['200'].content['text/event-stream']?.['x-bead-events']).toEqual({
    result: { $ref: '#/components/schemas/bead.transcoding.v1.TicksResponse' },
    message: { $ref: '#/components/schemas/bead.transcoding.v1.Tick' },
    failure: { $ref: '#/components/schemas/Problem' },
  });
});

test("one blueprint gives one sequence of bytes: members sorted, two spaces, a final line feed; a blueprint written by hand's native bindings described as they are", () => {
  const blueprint = JSON.parse(readFileSync(INTEROP, 'utf8')) as IBlueprint;
  const text = documentOf(blueprint, {
    title: 'Interop',
    security: { type: 'apiKey', in: 'header', name: 'x-key' },
  });
  const value = JSON.parse(text) as {
    info: unknown;
    paths: Record<string, Record<string, { requestBody?: unknown }>>;
    components: { securitySchemes: unknown };
  };

  expect(text.endsWith('}\n')).toBe(true);
  expect(text).toBe(`${JSON.stringify(value, null, 2)}\n`);
  expect(Object.keys(value)).toEqual([
    'components',
    'info',
    'jsonSchemaDialect',
    'openapi',
    'paths',
    'tags',
  ]);
  expect(value.info).toEqual({ title: 'Interop', version: 'Interop.3' });
  expect(value.components.securitySchemes).toEqual({
    credential: { type: 'apiKey', in: 'header', name: 'x-key' },
  });
  expect(value.paths['/api/Interop/echo']?.['post']?.requestBody).toEqual({
    required: true,
    content: {
      'application/json': {
        schema: { description: 'A JSON value, the payload as it is (spec 17.5).' },
      },
    },
  });
  // * a command is called by no HTTP client: no route
  expect(value.paths['/api/Interop/clock']).toBeUndefined();
  expect(oasValidator()(value)).toBe(true);
});

// the blueprint of a root, which no error refuses
const blueprintOf = (root: string): IBlueprint => {
  const checked = checkRoots([root]);

  expect(hasError(checked.diagnostics), JSON.stringify(checked.diagnostics)).toBe(false);

  if (checked.blueprint === undefined) {
    throw new Error(`${root}: no blueprint`);
  }

  return checked.blueprint;
};

const REQUIRED = 'features.field_presence = LEGACY_REQUIRED';

// transcoding 11.4: a query's parameter required where protobuf requires its field, down a path of
// fields required or held present by a variable
test('requires a query parameter whose field is required on a path required or held present by a variable', () => {
  const root = editionRoot('required-parameters', {
    imports: ['google/protobuf/field_mask.proto'],
    messages: [
      '// Deep.',
      'message Deep {',
      `  int32 level = 1 [${REQUIRED}];`,
      '}',
      '',
      '// Inner.',
      'message Inner {',
      '  string name = 1;',
      `  int32 count = 2 [${REQUIRED}];`,
      '  Deep deep = 3;',
      '}',
      '',
      '// Outer.',
      'message Outer {',
      `  string id = 1 [${REQUIRED}];`,
      `  int32 size = 2 [${REQUIRED}];`,
      '  Inner inner = 3;',
      '  Inner held = 4;',
      `  Inner kept = 5 [${REQUIRED}];`,
      `  google.protobuf.FieldMask update_mask = 6 [${REQUIRED}];`,
      '}',
    ],
    rpcs: [
      ['Get', 'Outer', 'get: "/v1/outers/{held.name}"'],
      ['Update', 'Outer', 'patch: "/v1/outers/{id}" body: "inner"'],
    ],
  });
  const document = documentValueOf(blueprintOf(root), { prefix: '/api' }) as {
    paths: Record<string, Record<string, { parameters: Record<string, unknown>[] }>>;
  };
  const queryOf = (path: string, method: string): Record<string, boolean> => {
    return Object.fromEntries(
      (document.paths[path]?.[method]?.parameters ?? [])
        .filter((parameter) => {
          return parameter['in'] === 'query';
        })
        .map((parameter) => {
          return [String(parameter['name']), parameter['required'] === true];
        })
    );
  };

  // * held present by its variable, held's count is required; inner's, of a field neither required
  // nor held, is not, nor is a level below a deep no path requires
  expect(queryOf('/v1/outers/{held.name}', 'get')).toEqual({
    id: true,
    size: true,
    'inner.name': false,
    'inner.count': false,
    'inner.deep.level': false,
    'held.count': true,
    'held.deep.level': false,
    'kept.name': false,
    'kept.count': true,
    'kept.deep.level': false,
    updateMask: true,
  });
  // * a PATCH derives its update_mask from its body (transcoding 4.5): no caller need send it
  expect(queryOf('/v1/outers/{id}', 'patch')).toEqual({
    size: true,
    'held.name': false,
    'held.count': false,
    'held.deep.level': false,
    'kept.name': false,
    'kept.count': true,
    'kept.deep.level': false,
    updateMask: false,
  });
  expect(
    document.paths['/v1/outers/{held.name}']?.['get']?.parameters.find((parameter) => {
      return parameter['name'] === 'updateMask';
    })
  ).toMatchObject({
    in: 'query',
    required: true,
    description: expect.stringContaining('update_mask'),
  });
});

// transcoding 11.5: a body less what its variables bind keeps each rule of what remains
test('keeps the rules of a body a variable binds into', () => {
  const root = editionRoot('body-rules', {
    imports: ['buf/validate/validate.proto'],
    messages: [
      '// A book.',
      'message Book {',
      '  string name = 1;',
      '  int32 pages = 2 [(buf.validate.field).int32.gt = 0];',
      '  string title = 3 [(buf.validate.field).required = true];',
      '}',
      '',
      '// An update of a book.',
      'message UpdateBookRequest {',
      '  Book book = 1;',
      '  string reason = 2 [(buf.validate.field).string.min_len = 1];',
      '}',
    ],
    rpcs: [
      ['UpdateBook', 'UpdateBookRequest', 'patch: "/v1/{book.name}" body: "book"'],
      ['RenameBook', 'UpdateBookRequest', 'post: "/v1/{book.name}:rename" body: "*"'],
    ],
  });
  const document = documentValueOf(blueprintOf(root), { prefix: '/api' }) as {
    paths: Record<string, Record<string, Record<string, unknown>>>;
    components: { schemas: Record<string, { properties: Record<string, unknown> }> };
  };
  const bodyOf = (path: string, method: string): Record<string, unknown> => {
    const body = document.paths[path]?.[method]?.['requestBody'] as {
      content: { 'application/json': { schema: Record<string, unknown> } };
    };

    return body.content['application/json'].schema;
  };
  const book = document.components.schemas['x.v1.Book'];
  const request = document.components.schemas['x.v1.UpdateBookRequest'];
  const inline = {
    type: 'object',
    properties: { pages: book?.properties['pages'], title: book?.properties['title'] },
    additionalProperties: false,
    required: ['title'],
    description: "x.v1.Book. Bead's mapping reads each field by its proto name too.",
  };

  // * each field left to the body keeps its rules, the message's component's own
  expect(book?.properties['pages']).toMatchObject({ allOf: [{ type: 'integer' }, {}] });
  expect(bodyOf('/v1/{book.name}', 'patch')).toEqual(inline);
  expect(bodyOf('/v1/{book.name}:rename', 'post')).toEqual({
    type: 'object',
    properties: { book: inline, reason: request?.properties['reason'] },
    additionalProperties: false,
    description: "x.v1.UpdateBookRequest. Bead's mapping reads each field by its proto name too.",
  });
});

// transcoding 11.5 and 11.6: what an admission's rules give an operation
test('lists a 401 on every operation, a 403 where the admission holds a hook, and requires a credential where it holds session', () => {
  const UNAUTHORIZED =
    'SESSION_REQUIRED: a call that needs a session and has none, or a credential that does not hold.';
  const FORBIDDEN =
    "ACCESS_DENIED: a call that is refused; or the gateway's own refusal, named by bead-refusal.";
  const admissions: readonly (readonly [AdmissionRule, boolean, boolean])[] = [
    ['none', false, false],
    ['session', false, true],
    [{ hook: 'staff' }, true, false],
    [{ allOf: ['session', { hook: 'staff' }] }, true, true],
    [{ allOf: [{ hook: 'staff' }, 'session'] }, true, true],
    [{ allOf: [{ hook: 'staff' }, { hook: 'clerk' }] }, true, false],
  ];
  const blueprint = transcodingBlueprint();
  const [service] = blueprint.services;
  const echo = service?.procedures.find((procedure) => {
    return procedure.procedureName === 'echo';
  });

  if (service === undefined || echo === undefined) {
    throw new Error('spec/transcoding.proto declares echo');
  }

  for (const [admission, forbids, requires] of admissions) {
    const document = documentValueOf({
      ...blueprint,
      services: [{ ...service, procedures: [{ ...echo, admission }] }],
    }) as {
      paths: Record<
        string,
        Record<string, { responses: Record<string, { description: string }>; security: unknown }>
      >;
    };
    const [path] = Object.values(document.paths);
    const operation = path?.['post'];
    const named = JSON.stringify(admission);

    expect(operation?.responses['401'], named).toMatchObject({
      description: UNAUTHORIZED,
      headers: { 'WWW-Authenticate': {} },
    });
    expect(operation?.responses['403']?.description, named).toBe(forbids ? FORBIDDEN : undefined);
    expect(operation?.security, named).toEqual([...(requires ? [] : [{}]), { credential: [] }]);
  }
});

// a blueprint of `x/v1/x.proto`, its messages and its services in `body`, of an admission of none
const contractOf = (root: string, body: string): IBlueprint => {
  return blueprintOf(
    writeRoot('x/v1/x.proto', {
      root,
      text: `syntax = "proto3";

package x.v1;

import "bead/options.proto";
import "google/api/annotations.proto";
import "google/protobuf/any.proto";

option (bead.file) = {
  admission: {
    none: {}
  }
};
${body}`,
    })
  );
};

// the document of a gateway that selects `include`, every procedure where it names none
const gatewayDocumentOf = (blueprint: IBlueprint, include?: readonly string[]): string => {
  const { gateway } = cutOf(blueprint, {
    gateway: include === undefined ? {} : { procedures: [{ include }] },
  });

  if (gateway === undefined) {
    throw new Error('the cut holds no gateway');
  }

  return documentOf(gateway);
};

// the names of a document's schemas, and of those its references name
const schemaNamesOf = (text: string): { readonly held: string[]; readonly named: string[] } => {
  const document = JSON.parse(text) as { components: { schemas: Record<string, unknown> } };
  const named = [...text.matchAll(/"\$ref": "#\/components\/schemas\/([^"]+)"/gu)].map((found) => {
    return found[1] ?? '';
  });

  return {
    held: Object.keys(document.components.schemas),
    named: [...new Set(named)].sort(),
  };
};

// transcoding 11.7: a schema only where an operation reaches it, wherever it names it from
test('holds the schemas its operations reach, wherever they name one, and no other', () => {
  const blueprint = contractOf(
    'reached',
    `
enum InQuery { IN_QUERY_NONE = 0; }
enum InPath { IN_PATH_NONE = 0; }
enum InMap { IN_MAP_NONE = 0; }
enum InOneof { IN_ONEOF_NONE = 0; }
enum InCommand { IN_COMMAND_NONE = 0; }

message FindRequest { InQuery query = 1; InPath path = 2; }
message Tree {
  Tree left = 1;
  repeated Branch branches = 2;
  map<string, Leaf> leaves = 3;
  oneof kind { Choice choice = 4; InOneof other = 5; }
}
message Branch { string id = 1; }
message Leaf { InMap at = 1; }
message Choice { string id = 1; }

message BindRequest { Bound bound = 1; }
message Bound { string name = 1; Deep deep = 2; }
message Deep { string id = 1; }
message BindResponse { Part part = 1; Aside aside = 2; }
message Part { string id = 1; }
message Aside { string id = 1; }

message WatchRequest { string ref = 1 [json_name = "$ref"]; }
message WatchResponse { string id = 1; }
message Beat { Pulse pulse = 1; }
message Pulse { string id = 1; }

message PackRequest { Envelope envelope = 1; }
message Envelope {
  // What it carries.
  google.protobuf.Any detail = 1;
}
message PackResponse { string id = 1; }

message ObeyRequest { InCommand at = 1; }
message ObeyResponse { string id = 1; }

// Answers.
service XService {
  option (bead.service) = { id: 1 revision: 1 };
  // Finds.
  rpc Find(FindRequest) returns (Tree) {
    option idempotency_level = NO_SIDE_EFFECTS;
    option (bead.procedure) = { id: 1 };
    option (google.api.http) = { get: "/v1/find/{path}" };
  }
  // Binds.
  rpc Bind(BindRequest) returns (BindResponse) {
    option (bead.procedure) = { id: 2 };
    option (google.api.http) = { post: "/v1/bind/{bound.name}" body: "*" response_body: "part" };
  }
  // Watches.
  rpc Watch(WatchRequest) returns (WatchResponse) {
    option (bead.procedure) = { id: 3 notifies: { message: "Beat" } };
  }
  // Packs.
  rpc Pack(PackRequest) returns (PackResponse) { option (bead.procedure) = { id: 4 }; }
  // Obeys.
  rpc Obey(ObeyRequest) returns (ObeyResponse) { option (bead.procedure) = { id: 5 command: {} }; }
}
`
  );
  const whole = schemaNamesOf(documentOf(blueprint));
  const reachedBy = (procedure: string): string[] => {
    const { held, named } = schemaNamesOf(gatewayDocumentOf(blueprint, [`X/${procedure}`]));

    expect(named, procedure).toEqual(held);

    return held;
  };
  const ofTree = ['Branch', 'Choice', 'InMap', 'InOneof', 'Leaf'];
  const xs = (names: readonly string[]): string[] => {
    return [
      'Problem',
      ...names.map((name) => {
        return `x.v1.${name}`;
      }),
    ].sort();
  };

  expect(reachedBy('find')).toEqual(xs(['FindRequest', 'InPath', 'InQuery', 'Tree', ...ofTree]));
  // * its default route answers its whole result, its rule its `part` alone
  expect(reachedBy('bind')).toEqual(
    xs(['Aside', 'BindRequest', 'BindResponse', 'Bound', 'Deep', 'Part'])
  );
  expect(reachedBy('watch')).toEqual(xs(['Beat', 'Pulse', 'WatchRequest', 'WatchResponse']));
  // * an Any keeps no other message: what one packs is named at run time alone (5.4, item 6)
  expect(reachedBy('pack')).toEqual(xs(['Envelope', 'PackRequest', 'PackResponse']));

  // * the whole document's are theirs together, a command's in none
  expect(whole.named).toEqual(whole.held);
  expect(whole.held).toEqual(
    [
      ...new Set(
        ['find', 'bind', 'watch', 'pack'].flatMap((procedure) => {
          return reachedBy(procedure);
        })
      ),
    ].sort()
  );
});

// transcoding 11.7 and 11.5: a ValidationProblem only where a request holds rules
test('holds a ValidationProblem where an operation answers 422, and none elsewhere', () => {
  const root = editionRoot('ruled', {
    imports: ['buf/validate/validate.proto'],
    messages: [
      '// Ruled.',
      'message Ruled {',
      '  string name = 1 [(buf.validate.field).string.min_len = 1];',
      '}',
      '',
      '// Free.',
      'message Free {',
      '  string name = 1;',
      '}',
    ],
    rpcs: [
      ['Judge', 'Ruled', 'post: "/v1/judge" body: "*"'],
      ['Take', 'Free', 'post: "/v1/take" body: "*"'],
    ],
  });
  const blueprint = blueprintOf(root);

  expect(schemaNamesOf(gatewayDocumentOf(blueprint, ['X/judge'])).held).toEqual([
    'Problem',
    'ValidationProblem',
    'x.v1.Response',
    'x.v1.Ruled',
  ]);
  expect(schemaNamesOf(gatewayDocumentOf(blueprint, ['X/take'])).held).toEqual([
    'Problem',
    'x.v1.Free',
    'x.v1.Response',
  ]);
});

// transcoding 11.2: the services of its info and its tags
test("names no service of commands alone, so the blueprint's document is byte for byte a gateway's of every procedure; one of no route names its services", () => {
  const orders = `
// Orders.
service OrdersService {
  option (bead.service) = { id: 2 revision: 4 };
  // Obeys.
  rpc Obey(Thing) returns (Thing) { option (bead.procedure) = { id: 1 command: {} }; }
}
`;
  const thing = `
message Thing { string id = 1; }
`;
  const blueprint = contractOf(
    'commands-beside',
    `${thing}
// Answers.
service AlphaService {
  option (bead.service) = { id: 1 revision: 1 };
  // Reads.
  rpc Read(Thing) returns (Thing) { option (bead.procedure) = { id: 1 }; }
}
${orders}`
  );
  const alone = documentValueOf(contractOf('commands-alone', `${thing}${orders}`));

  expect(documentValueOf(blueprint)).toMatchObject({
    info: { title: 'Alpha', version: 'Alpha.1' },
    tags: [{ name: 'Alpha' }],
  });
  expect(documentOf(blueprint)).toBe(gatewayDocumentOf(blueprint));
  expect(alone).toMatchObject({
    info: { title: 'Orders', version: 'Orders.4' },
    tags: [{ name: 'Orders' }],
    paths: {},
    components: { schemas: {} },
  });
  expect(oasValidator()(alone)).toBe(true);
});
