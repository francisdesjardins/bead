// ── Transcoding ───────────────────────────────────────────────────────────────

// Bead's HTTP/JSON transcoding, `spec/transcoding.json`, played against the TypeScript side's
// entry, `./transcoding`, and its exchanges against its gateway over a real socket, in process with
// a server of the `Transcoding` service, joined. The C# side plays the same file.

// dependencies

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { connect, Socket } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import { type DescMessage, fromBinary, type Message } from '@bufbuild/protobuf';
import { reflect, type ReflectMessage } from '@bufbuild/protobuf/reflect';
import { expect, test } from '@playwright/test';
import { protoCodecOf } from '../../proto/codec';
import { fromHexadecimal } from '../../envelope/__tests__/vectors';
import { createTestClock } from '../../transport/__tests__/fixtures';
import { createEventStream, EVENT_STREAM_MEDIA_TYPE, HEARTBEAT } from '../events';
import { type Arose, type OwnFailure, problemOfFailure, problemOfOwn } from '../problems';
import {
  isTie,
  parseTemplate,
  rawPathOf,
  routeIndexOf,
  templateOf,
  variablesOf,
} from '../templates';
import {
  createHTTPBinding,
  createJsonForm,
  type Encoding,
  JsonFormError,
  type RequestPlace,
} from '../transcoding';
import { HTTP_ROUTES, OPENAPI_DOCUMENT } from './generated/bead_http';
import { EdgesSchema, EverythingSchema, RequiringSchema } from './generated/transcoding_pb';
import { NeedsSchema } from './generated/transcoding-required_pb';
import { startTranscoding } from './transcoding-service';

// interfaces

interface IEntry {
  clauses: string[];
  name: string;
}

interface ITemplatesEntry extends IEntry {
  paths?: {
    path: string;
    refused?: string;
    route: number | null;
    variables?: Record<string, string>;
    verb?: string;
  }[];
  refused?: string;
  templates: string[];
  tie?: boolean;
}

interface IReadingEntry extends IEntry {
  body?: string;
  bodyBytes?: string;
  message: string;
  payload?: string;
  pointer?: string;
  refused?: string;
}

interface IWritingEntry extends IEntry {
  body?: string;
  message: string;
  payload: string;
  refused?: string;
}

interface IBindingEntry extends IEntry {
  body?: string;
  parameter?: string;
  payload?: string;
  pointer?: string;
  procedure: string;
  refused?: string;
  route: { body?: string; method: string; template: string };
  target: string;
}

interface IFailureEntry extends IEntry {
  failure: {
    arose?: Arose;
    challenge?: string;
    code?: number;
    credential?: true;
    detail?: string;
    encoding?: Encoding;
    own?: OwnFailure;
    parameter?: string;
    pointer?: string;
    scope?: 'application' | 'protocol';
  };
  failureStatuses?: Record<string, number>;
  fields: Record<string, string>;
  problem: string;
  problemTypes?: string | null;
  procedure?: string;
  route?: { body?: string; method: string; template: string };
  status: number;
}

/** An event's data as the file writes it: a JSON text, a text, or bytes in hexadecimal. */
type EventData = string | { raw: string } | { text: string };

interface IEventsEntry extends IEntry {
  body: string;
  contentType: string;
  status: number;
  steps: {
    failure?: { problem: string; status: number };
    heartbeat?: true;
    notification?: EventData;
    result?: EventData;
  }[];
}

/** A response's field as an exchange expects it: its value, absent, or an entity tag's shape. */
type ExpectedField = string | null | { capture?: string; shape: 'etag' };

interface IExchangeEntry extends IEntry {
  differs?: { language: string; row: string }[];
  options?: Record<string, unknown>;
  realTime?: true;
  steps: {
    /** Requests written in one write on the socket of the exchange named, behind what it carried. */
    behind?: { body?: string; head: string }[];
    close?: string;
    /** A response, or the end of the exchange's socket, nothing more on it, `{ end: true }`. */
    expect?:
      | {
          body?: string;
          bodyBytes?: string;
          fields: Record<string, ExpectedField>;
          status: number;
          stream?: string;
        }
      | { end: true };
    on?: string;
    /** A request on a socket of its own; or, with no head, the rest of a body its head declared. */
    send?: { body?: string; head?: string };
    until?: Record<string, number>;
    /** Milliseconds waited on the real clock, in an exchange marked realTime. */
    wait?: number;
  }[];
}

interface ITranscodingFile {
  bindings: IBindingEntry[];
  exchanges: IExchangeEntry[];
  events: IEventsEntry[];
  defaults: Record<string, unknown> & { challenge: string; problemTypes: string | null };
  failures: IFailureEntry[];
  readings: IReadingEntry[];
  templates: ITemplatesEntry[];
  transcodingVersion: string;
  writings: IWritingEntry[];
}

// constants

const FILE = JSON.parse(
  readFileSync(new URL('../../../../../spec/transcoding.json', import.meta.url), 'utf8')
) as ITranscodingFile;

/** The companion's version, as `spec/transcoding.md` states it. */
const COMPANION_VERSION = /\*\*Version: ([0-9]+\.[0-9]+\.[0-9]+)\*\*/.exec(
  readFileSync(new URL('../../../../../spec/transcoding.md', import.meta.url), 'utf8')
)?.[1];

const MESSAGES: Readonly<Record<string, DescMessage>> = Object.freeze({
  [EdgesSchema.typeName]: EdgesSchema,
  [EverythingSchema.typeName]: EverythingSchema,
  [NeedsSchema.typeName]: NeedsSchema,
  [RequiringSchema.typeName]: RequiringSchema,
});

const SCHEMAS = [
  ...Object.values(MESSAGES),
  ...HTTP_ROUTES.flatMap((route) => {
    return [route.request, route.result].filter((payload) => {
      return typeof payload === 'object';
    });
  }),
];

const FORM = createJsonForm(SCHEMAS);

const ENCODER = new TextEncoder();

// the Transcoding service's catalogue, as its route table holds it
const { failures: CATALOGUE, failureStatuses: FAILURE_STATUSES } = HTTP_ROUTES[0];

// helpers

/** The request's message of the procedure `name`, as the route table holds it. */
const requestOf = (name: string): DescMessage => {
  const route = HTTP_ROUTES.find((candidate) => {
    return candidate.procedure.procedure.procedureName === name;
  });

  if (route === undefined || typeof route.request !== 'object') {
    throw new Error(`${name} is no procedure of a proto request`);
  }

  return route.request;
};

/** A scalar number's bits, including its zero sign and NaN representation. */
const scalarOf = (value: unknown): unknown => {
  if (typeof value !== 'number') {
    return value;
  }

  const bits = Buffer.alloc(8);

  bits.writeDoubleLE(value);

  return bits;
};

/** A message's set fields, with presence, signed zeros, NaNs and unknown fields intact. */
const comparableOf = (message: ReflectMessage): unknown => {
  const fields = new Map<number, unknown>();

  for (const field of message.fields) {
    if (!message.isSet(field)) {
      continue;
    }

    switch (field.fieldKind) {
      case 'message': {
        fields.set(field.number, comparableOf(message.get(field)));
        break;
      }
      case 'list': {
        fields.set(
          field.number,
          [...message.get(field)].map((value) => {
            return field.listKind === 'message'
              ? comparableOf(value as ReflectMessage)
              : scalarOf(value);
          })
        );
        break;
      }
      case 'map': {
        fields.set(
          field.number,
          new Map(
            [...message.get(field)].map(([key, value]) => {
              return [
                key,
                field.mapKind === 'message'
                  ? comparableOf(value as ReflectMessage)
                  : scalarOf(value),
              ];
            })
          )
        );
        break;
      }
      case 'enum':
      case 'scalar': {
        fields.set(field.number, scalarOf(message.get(field)));
        break;
      }
    }
  }

  return { fields, unknown: message.getUnknown() ?? [] };
};

/** Whole messages, including unknown fields, with floating values compared as the C# player does. */
const isSame = (schema: DescMessage, { one, other }: { one: Message; other: Message }): boolean => {
  return (
    one.$typeName === schema.typeName &&
    other.$typeName === schema.typeName &&
    isDeepStrictEqual(comparableOf(reflect(schema, one)), comparableOf(reflect(schema, other)))
  );
};

/** An event's data, as a stream writes it of its payload. */
const dataOf = (data: EventData): string => {
  if (typeof data === 'string') {
    return data;
  }

  return 'text' in data
    ? FORM.eventDataOf('text', ENCODER.encode(data.text))
    : FORM.eventDataOf('raw', fromHexadecimal(data.raw));
};

const messageOf = (name: string): DescMessage => {
  const schema = MESSAGES[name];

  if (schema === undefined) {
    throw new Error(`${name} is no message the file plays`);
  }

  return schema;
};

/** The refusal `act` throws, a {@link JsonFormError}; none where it throws none. */
const refusalOf = (act: () => unknown): JsonFormError | undefined => {
  try {
    act();
  } catch (error) {
    return error instanceof JsonFormError ? error : undefined;
  }

  return undefined;
};

/** The reason `act` is refused for, in the words of transcoding 5. */
const reasonOf = (act: () => unknown): string | undefined => {
  return refusalOf(act)?.reason;
};

/** Where a request carried what its reading refused, as an entry writes it (7.4). */
const placeOf = (entry: { parameter?: string; pointer?: string }): RequestPlace | undefined => {
  if (entry.parameter !== undefined) {
    return { parameter: entry.parameter };
  }

  return entry.pointer === undefined ? undefined : { pointer: entry.pointer };
};

/** A socket of an exchange, and what came on it so far. */
interface IPeer {
  readonly method: string;
  readonly received: Buffer[];
  readonly socket: Socket;
  /** Settles once more came, or the socket ended. */
  next: () => Promise<void>;
  isEnded: boolean;
  taken: number;
}

/** A response as a peer read it: its status, its fields by lower-case name, and its body. */
interface IRead {
  body: Buffer;
  fields: Map<string, string>;
  status: number;
}

// how long an exchange waits for what it expects, on the real clock
const PATIENCE = 5_000;

// ! every key of an exchange's step this harness reads, and the one that names its exchange rather
// than act: a key it does not know fails the step, rather than pass it unplayed
const EXCHANGE_STEP_KEYS: ReadonlySet<string> = new Set([
  'behind',
  'close',
  'expect',
  'on',
  'send',
  'until',
  'wait',
]);

const HEAD_END = Buffer.from('\r\n\r\n');

/** Opens a socket to the gateway, and writes `head` and `body` on it. */
const openPeer = (port: number, { body, head }: { body: Uint8Array; head: string }): IPeer => {
  const socket = connect({ host: '127.0.0.1', port });
  const received: Buffer[] = [];
  let wake: (() => void) | undefined;
  const peer: IPeer = {
    isEnded: false,
    taken: 0,
    method: head.split(' ')[0] ?? '',
    next: () => {
      return new Promise((resolve) => {
        wake = resolve;
      });
    },
    received,
    socket,
  };
  const woken = (): void => {
    const waking = wake;

    wake = undefined;
    waking?.();
  };

  socket.on('data', (bytes) => {
    received.push(bytes);
    woken();
  });
  socket.on('close', () => {
    peer.isEnded = true;
    woken();
  });
  socket.on('error', () => {
    peer.isEnded = true;
    woken();
  });
  socket.write(Buffer.concat([Buffer.from(head, 'latin1'), body]));

  return peer;
};

/** A chunked body's bytes so far, and whether its last chunk came. */
const dechunk = (bytes: Buffer): { body: Buffer; isWhole: boolean; taken: number } => {
  const parts: Buffer[] = [];
  let at = 0;

  for (;;) {
    const end = bytes.indexOf('\r\n', at);

    if (end === -1) {
      return { body: Buffer.concat(parts), isWhole: false, taken: at };
    }

    const size = Number.parseInt(bytes.subarray(at, end).toString('latin1'), 16);

    if (size === 0) {
      let trailer = end + 2;

      for (;;) {
        const lineEnd = bytes.indexOf('\r\n', trailer);

        if (lineEnd === -1) {
          return { body: Buffer.concat(parts), isWhole: false, taken: at };
        }

        if (lineEnd === trailer) {
          return { body: Buffer.concat(parts), isWhole: true, taken: lineEnd + 2 };
        }

        trailer = lineEnd + 2;
      }
    }

    if (bytes.length < end + 2 + size + 2) {
      parts.push(bytes.subarray(end + 2));

      return { body: Buffer.concat(parts), isWhole: false, taken: at };
    }

    parts.push(bytes.subarray(end + 2, end + 2 + size));
    at = end + 2 + size + 2;
  }
};

const sleep = (milliseconds: number): Promise<void> => {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
};

/**
 * What came on `peer` as one response: its head, then its body by its length, de-chunked to its
 * end, or to its socket's end; for a stream, as soon as its body begins with `stream`.
 */
const readOn = async (peer: IPeer, { stream }: { stream?: string | undefined }): Promise<IRead> => {
  const deadline = performance.now() + PATIENCE;

  for (;;) {
    const bytes = Buffer.concat(peer.received).subarray(peer.taken);
    const at = bytes.indexOf(HEAD_END);

    if (at !== -1) {
      const [statusLine = '', ...lines] = bytes.subarray(0, at).toString('latin1').split('\r\n');
      const status = Number(statusLine.split(' ')[1]);
      const fields = new Map<string, string>();

      for (const line of lines) {
        const colon = line.indexOf(':');

        // * a field given twice is one, its values joined (RFC 9110 5.3), as the C# side reads it
        const name = line.slice(0, colon).trim().toLowerCase();
        const value = line.slice(colon + 1).trim();
        const before = fields.get(name);

        fields.set(name, before === undefined ? value : `${before}, ${value}`);
      }

      const rest = bytes.subarray(at + HEAD_END.length);
      const length = fields.get('content-length');
      const isChunked = fields.get('transfer-encoding') === 'chunked';

      if (
        peer.method === 'HEAD' ||
        (status >= 100 && status < 200) ||
        status === 204 ||
        status === 304
      ) {
        peer.taken += at + HEAD_END.length;

        return { body: Buffer.alloc(0), fields, status };
      }

      if (!isChunked && length !== undefined && rest.length >= Number(length)) {
        peer.taken += at + HEAD_END.length + Number(length);

        return { body: rest.subarray(0, Number(length)), fields, status };
      }

      if (isChunked) {
        const { body, isWhole, taken } = dechunk(rest);

        if (
          isWhole ||
          (taken > 0 && stream !== undefined && body.toString('utf8').startsWith(stream))
        ) {
          peer.taken += at + HEAD_END.length + taken;

          return { body, fields, status };
        }
      }

      if (length === undefined && !isChunked && peer.isEnded) {
        peer.taken += bytes.length;

        return { body: rest, fields, status };
      }
    }

    if (peer.isEnded && at === -1) {
      throw new Error('the socket ended before a response came');
    }

    if (performance.now() > deadline) {
      throw new Error(`no whole response within ${String(PATIENCE)} ms`);
    }

    await Promise.race([peer.next(), sleep(50)]);
  }
};

/** A gateway's options of the file's defaults and an exchange's own, by the gateway's names. */
const gatewayOptionsOf = (entry: IExchangeEntry): Record<string, unknown> => {
  const { document, problemTypes, ...rest } = { ...FILE.defaults, ...entry.options };

  return {
    ...rest,
    ...(document === false ? { document: undefined } : {}),
    problemTypes: problemTypes ?? undefined,
  };
};

// an exchange a row of the support matrix excuses this side from, which it does not play
const isExcused = ({ differs }: IExchangeEntry): boolean => {
  return (
    differs?.some(({ language }) => {
      return language === 'TypeScript';
    }) === true
  );
};

// tests

test('compares payload signed zeros, NaNs and unknown fields', () => {
  const cases: [string, string, boolean][] = [
    ['C1 01 00 00 00 00 00 00 00 80', 'C1 01 00 00 00 00 00 00 00 00', false],
    ['3A 05 0D 00 00 00 80', '3A 05 0D 00 00 00 00', false],
    ['BA 01 0A C1 01 00 00 00 00 00 00 00 80', 'BA 01 0A C1 01 00 00 00 00 00 00 00 00', false],
    ['C1 01 00 00 00 00 00 00 F8 7F', 'C1 01 00 00 00 00 00 00 F8 7F', true],
    ['C1 01 00 00 00 00 00 00 F8 7F', 'C1 01 01 00 00 00 00 00 F8 7F', false],
    [
      '5A 05 08 01 12 01 61 5A 05 08 02 12 01 62',
      '5A 05 08 02 12 01 62 5A 05 08 01 12 01 61',
      true,
    ],
    ['', 'A0 06 01', false],
    ['A0 06 01', 'A0 06 01', true],
    ['A0 06 01', 'A0 06 02', false],
  ];

  for (const [one, other, expected] of cases) {
    expect(
      isSame(EdgesSchema, {
        one: fromBinary(EdgesSchema, fromHexadecimal(one)),
        other: fromBinary(EdgesSchema, fromHexadecimal(other)),
      }),
      `${one} / ${other}`
    ).toBe(expected);
  }
});

test('reads consecutive responses from their own bytes', async () => {
  // ! both responses and the next head arrive together; no read may replay or eat its neighbour
  const socket = new Socket();
  const peer: IPeer = {
    method: 'GET',
    socket,
    received: [
      Buffer.from(
        'HTTP/1.1 100 Continue\r\n\r\n' +
          'HTTP/1.1 200 OK\r\ncontent-length: 3\r\n\r\none' +
          'HTTP/1.1 201 Created\r\ntransfer-encoding: chunked\r\n\r\n3\r\ntwo\r\n0\r\nx-end: yes\r\n\r\n' +
          'HTTP/1.1 204 No Content\r\n\r\n',
        'latin1'
      ),
    ],
    isEnded: true,
    taken: 0,
    next: () => {
      return Promise.resolve();
    },
  };

  try {
    const interim = await readOn(peer, {});
    const first = await readOn(peer, {});
    const second = await readOn(peer, {});
    const third = await readOn(peer, {});

    // * a 100 is a head with no content, the response after it read on the same socket
    expect([interim.status, interim.body.toString()]).toEqual([100, '']);
    expect([first.status, first.body.toString()]).toEqual([200, 'one']);
    expect([second.status, second.body.toString()]).toEqual([201, 'two']);
    expect([third.status, third.body.toString()]).toEqual([204, '']);
    expect(peer.taken).toBe(Buffer.concat(peer.received).length);
  } finally {
    socket.destroy();
  }
});

test.describe('plays transcoding.json', () => {
  test("its version is the companion's", () => {
    expect(FILE.transcodingVersion).toBe(COMPANION_VERSION);
  });

  for (const entry of FILE.templates) {
    test(`templates: ${entry.name}`, () => {
      if (entry.tie !== undefined) {
        const [one = '', other = ''] = entry.templates;

        expect(isTie(templateOf(one), templateOf(other))).toBe(entry.tie);

        return;
      }

      if (entry.paths === undefined) {
        expect(parseTemplate(entry.templates[0] ?? '').reason).toBe(entry.refused);

        return;
      }

      const templates = entry.templates.map(templateOf);

      for (const expected of entry.paths) {
        const path = rawPathOf(expected.path);
        const index = path === undefined ? undefined : routeIndexOf(templates, path);

        expect(index ?? null, expected.path).toBe(expected.route);

        const template = index === undefined ? undefined : templates[index];

        if (template === undefined || path === undefined) {
          continue;
        }

        const read = variablesOf(template, path);

        if (expected.refused === undefined) {
          expect(read.variables, expected.path).toEqual(expected.variables ?? {});
          expect(path.verb, expected.path).toBe(expected.verb);
        } else {
          expect(read.reason, expected.path).toBe(expected.refused);
        }
      }
    });
  }

  for (const entry of FILE.readings) {
    test(`readings: ${entry.name}`, () => {
      const schema = messageOf(entry.message);
      const bytes =
        entry.bodyBytes === undefined
          ? ENCODER.encode(entry.body ?? '')
          : fromHexadecimal(entry.bodyBytes);
      const read = (): Message => {
        return FORM.read(schema, bytes);
      };

      if (entry.payload === undefined) {
        expect(read).toThrow(JsonFormError);
        expect(reasonOf(read)).toBe(entry.refused);
        expect(refusalOf(read)?.pointer).toBe(entry.pointer);

        return;
      }

      const expected = fromBinary(schema, fromHexadecimal(entry.payload), { recursionLimit: 101 });

      expect(isSame(schema, { one: read(), other: expected })).toBe(true);
    });
  }

  for (const entry of FILE.bindings) {
    test(`bindings: ${entry.name}`, () => {
      const schema = requestOf(entry.procedure);
      const template = templateOf(entry.route.template);
      const [pathText = '', ...queries] = entry.target.split('?');
      const path = rawPathOf(pathText);

      if (path === undefined) {
        throw new Error(`${entry.target} matches no route`);
      }

      // * a target its template matches, as the C# side requires it
      expect(routeIndexOf([template], path), entry.target).toBe(0);

      const decoded = variablesOf(template, path);
      const bind = (): Message => {
        // * as its gateway binds it: a value that does not decode refused at its own variable
        if (decoded.variables === undefined) {
          throw new JsonFormError(decoded.reason, { place: { parameter: decoded.fieldPath } });
        }

        return createHTTPBinding(SCHEMAS).bind(schema, {
          ...(entry.body === undefined ? {} : { body: ENCODER.encode(entry.body) }),
          isPatch: entry.route.method === 'PATCH',
          ...(queries.length === 0 ? {} : { query: queries.join('?') }),
          routeBody: entry.route.body,
          variables: decoded.variables,
        });
      };

      if (entry.payload === undefined) {
        expect(bind).toThrow(JsonFormError);
        expect(reasonOf(bind)).toBe(entry.refused);
        expect(refusalOf(bind)?.place).toEqual(placeOf(entry));

        return;
      }

      const expected = fromBinary(schema, fromHexadecimal(entry.payload));

      expect(isSame(schema, { one: bind(), other: expected })).toBe(true);
    });
  }

  for (const entry of FILE.failures) {
    test(`failures: ${entry.name}`, () => {
      const { failure } = entry;
      const problemTypes =
        entry.problemTypes === undefined ? FILE.defaults.problemTypes : entry.problemTypes;
      const route =
        entry.procedure === undefined || entry.route === undefined
          ? undefined
          : {
              body: entry.route.body,
              request: requestOf(entry.procedure),
              variables: templateOf(entry.route.template).variables.map(({ fieldPath }) => {
                return fieldPath;
              }),
            };
      const problem =
        failure.own === undefined
          ? problemOfFailure(
              {
                arose: failure.arose ?? 'server',
                code: failure.code ?? 0,
                credential: failure.credential,
                detail: failure.detail,
                encoding: failure.encoding,
                place: placeOf(failure),
                scope: failure.scope ?? 'protocol',
              },
              {
                catalogue: CATALOGUE,
                challenge: failure.challenge ?? FILE.defaults.challenge,
                failureStatuses: entry.failureStatuses ?? FAILURE_STATUSES,
                problemTypes: problemTypes ?? undefined,
                route,
              }
            )
          : problemOfOwn(failure.own, failure.detail ?? '');

      expect(problem.status).toBe(entry.status);
      expect(problem.fields).toEqual(entry.fields);
      expect(problem.body).toBe(entry.problem);
    });
  }

  for (const entry of FILE.events) {
    test(`events: ${entry.name}`, async () => {
      const clock = createTestClock();
      const response = { body: '', contentType: '', status: 0 };
      const stream = createEventStream(
        {
          answer: ({ body, status }) => {
            Object.assign(response, { body, contentType: 'application/problem+json', status });
          },
          end: () => {},
          open: () => {
            Object.assign(response, { contentType: EVENT_STREAM_MEDIA_TYPE, status: 200 });
          },
          write: (text) => {
            response.body += text;

            return Promise.resolve();
          },
        },
        { clock, heartbeat: HEARTBEAT }
      );

      for (const step of entry.steps) {
        if (step.result !== undefined) {
          stream.result(dataOf(step.result));
        } else if (step.notification !== undefined) {
          void stream.notification(dataOf(step.notification));
        } else if (step.failure !== undefined) {
          stream.failure({ body: step.failure.problem, fields: {}, status: step.failure.status });
        } else {
          await clock.tickAsync(HEARTBEAT);
        }
      }

      stream.close();
      expect(response).toEqual({
        body: entry.body,
        contentType: entry.contentType,
        status: entry.status,
      });
    });
  }

  for (const entry of FILE.exchanges) {
    if (isExcused(entry)) {
      continue;
    }

    test(`exchanges: ${entry.name}`, async () => {
      await using fixture = await startTranscoding(gatewayOptionsOf(entry));
      const peers = new Map<string, IPeer>();
      const captured = new Map<string, string>();
      const etag = `"${createHash('sha256').update(OPENAPI_DOCUMENT).digest('hex')}"`;

      // a head as written, its host and each value captured put in
      const headOf = (head: string): string => {
        let filled = head.replaceAll('{host}', `127.0.0.1:${String(fixture.port)}`);

        for (const [name, value] of captured) {
          filled = filled.replaceAll(`{${name}}`, value);
        }

        return filled;
      };

      try {
        for (const [index, step] of entry.steps.entries()) {
          const keys = Object.keys(step);

          expect(
            keys.filter((key) => {
              return !EXCHANGE_STEP_KEYS.has(key);
            }),
            `step ${String(index + 1)}: the keys this harness does not read`
          ).toEqual([]);
          // a step is one act, on the exchange it may name
          expect(
            keys.filter((key) => {
              return key !== 'on';
            }),
            `step ${String(index + 1)}: the acts it holds`
          ).toHaveLength(1);

          if (step.send?.head !== undefined && step.on !== undefined) {
            peers.set(
              step.on,
              openPeer(fixture.port, {
                body: fromHexadecimal(step.send.body ?? ''),
                head: headOf(step.send.head),
              })
            );
          } else if (step.send !== undefined && step.on !== undefined) {
            const peer = peers.get(step.on);
            const rest = fromHexadecimal(step.send.body ?? '');

            if (peer === undefined) {
              throw new Error(`no exchange ${step.on}`);
            }

            // * the rest of a body its head declared: awaited, a write its socket refuses failing it
            await new Promise<void>((resolve, reject) => {
              if (!peer.socket.writable) {
                return (
                  reject(new Error(`${step.on}: its socket takes no more writes`)), undefined
                );
              }

              peer.socket.write(rest, (error) => {
                if (error === undefined || error === null) {
                  resolve();
                } else {
                  reject(error);
                }
              });

              return undefined;
            });
          } else if (step.behind !== undefined && step.on !== undefined) {
            const peer = peers.get(step.on);

            if (peer === undefined) {
              throw new Error(`no exchange ${step.on}`);
            }

            // * never awaited, and a write refused, on a socket its gateway ended, fails nothing
            if (peer.socket.writable) {
              peer.socket.write(
                Buffer.concat(
                  step.behind.map(({ body = '', head }) => {
                    return Buffer.concat([
                      Buffer.from(headOf(head), 'latin1'),
                      fromHexadecimal(body),
                    ]);
                  })
                )
              );
            }
          } else if (step.expect !== undefined && 'end' in step.expect && step.on !== undefined) {
            const peer = peers.get(step.on);

            if (peer === undefined) {
              throw new Error(`no exchange ${step.on}`);
            }

            // * its socket read to its end, as the transports player reads one: nothing past the
            // responses read
            const deadline = performance.now() + PATIENCE;

            while (!peer.isEnded) {
              if (performance.now() > deadline) {
                throw new Error(`${step.on}: its socket did not end within ${String(PATIENCE)} ms`);
              }

              await Promise.race([peer.next(), sleep(50)]);
            }

            expect(
              Buffer.concat(peer.received).length - peer.taken,
              `${step.on}: the octets past the responses`
            ).toBe(0);
          } else if (
            step.expect !== undefined &&
            !('end' in step.expect) &&
            step.on !== undefined
          ) {
            const peer = peers.get(step.on);

            if (peer === undefined) {
              throw new Error(`no exchange ${step.on}`);
            }

            const read = await readOn(peer, { stream: step.expect.stream });

            expect(read.status, step.on).toBe(step.expect.status);

            for (const [name, value] of Object.entries(step.expect.fields)) {
              const held = read.fields.get(name.toLowerCase());

              if (value === null) {
                expect(held, name).toBeUndefined();
              } else if (typeof value === 'string') {
                expect(held, name).toBe(value);
              } else {
                expect(held, name).toBe(etag);

                if (value.capture !== undefined && held !== undefined) {
                  captured.set(value.capture, held);
                }
              }
            }

            if (step.expect.bodyBytes !== undefined) {
              expect([...read.body]).toEqual([...fromHexadecimal(step.expect.bodyBytes)]);
            } else if (step.expect.stream !== undefined) {
              expect(read.body.toString('utf8').startsWith(step.expect.stream)).toBe(true);
            } else {
              expect(read.body.toString('utf8')).toBe(
                (step.expect.body ?? '').replaceAll('{document}', OPENAPI_DOCUMENT)
              );
            }
          } else if (step.close !== undefined) {
            peers.get(step.close)?.socket.destroy();
          } else if (step.wait !== undefined) {
            // on the real clock, which an exchange marked realTime plays on
            await sleep(step.wait);
          } else if (step.until !== undefined) {
            const deadline = performance.now() + PATIENCE;

            for (const [name, value] of Object.entries(step.until)) {
              while ((fixture.counts as Record<string, number>)[name] !== value) {
                if (performance.now() > deadline) {
                  throw new Error(`${name} never reached ${String(value)}`);
                }

                await sleep(10);
              }
            }
          }
        }
      } finally {
        for (const peer of peers.values()) {
          peer.socket.destroy();
        }
      }
    });
  }

  for (const entry of FILE.writings) {
    test(`writings: ${entry.name}`, () => {
      const schema = messageOf(entry.message);
      // * read through the runtime's reader, as the gateway reads a result
      const message = protoCodecOf(schema).decode(fromHexadecimal(entry.payload));
      const write = (): string => {
        return FORM.write(schema, message);
      };

      if (entry.body === undefined) {
        expect(write).toThrow(JsonFormError);
        expect(reasonOf(write)).toBe(entry.refused);
      } else {
        expect(write()).toBe(entry.body);
      }
    });
  }
});
