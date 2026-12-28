// ── Fixtures ──────────────────────────────────────────────────────────────────

// A service of every kind of call, and a server in a worker's scope with a client to it, which the
// service layer's tests serve and call; a service with deprecated procedures, and the lint that
// finds their uses; and a text's rules, as generated code judges a message's.

// dependencies

import { expect } from '@playwright/test';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createClient } from '../../client';
import { createWorkerClient } from '../../worker/worker-client';
import { judgeRules } from '../../proto/validate';
import { notificationsOf } from '../../router/__tests__/server-fixtures';
import type { IMetricsRegistry } from '../../debug/metrics-registry';
import { PAYLOAD_CODECS } from '../../envelope/payloads';
import type { IJudged, IValidateOptions } from '../../failures/violations';
import { expectAtRest } from '../../__tests__/fixtures';
import { createServer } from '../../server';
import { createWorkerServer } from '../../worker/worker-server';
import { createMemoryTransportClient } from '../../memory/memory-transport-client';
import { createMemoryTransportServer } from '../../memory/memory-transport-server';
import type { TransportServerConnectionHandle } from '../../transport/server-types';
import { commandOf, requestOf } from '../descriptors';
import { failuresOf } from '../failures';
import { createServiceClient } from '../client';
import { createServiceServer } from '../server';

// constants

/** The worker's one connection, as its server names it. */
export const CONNECTION: TransportServerConnectionHandle = 'type=WORKER;ip=local;ordinal=1';

const { text } = PAYLOAD_CODECS;

/** The package's folder, where oxlint finds the `tsconfig.json` that types the uses. */
const PACKAGE = fileURLToPath(new URL('../../../', import.meta.url));

/** oxlint's entry, run through Node: the `.bin` entry is a shell shim. */
const OXLINT = fileURLToPath(new URL('../../../node_modules/oxlint/bin/oxlint', import.meta.url));

/** `typescript/no-deprecated` alone, type-aware. */
const NO_DEPRECATED = fileURLToPath(new URL('no-deprecated.oxlintrc.json', import.meta.url));

/** The directive a use the lint must flag carries. */
const DIRECTIVE = '// oxlint-disable-next-line typescript/no-deprecated --';

/** A text's one rule: a character at least, its violation the payload's own, at no path. */
export const NOT_EMPTY = Object.freeze({
  bounds: Object.freeze({ min_len: '1' }),
  message: 'must be at least 1 characters',
  ruleId: 'string.min_len',
});

/** The detail PAYLOAD_INVALID carries of an empty text, under {@link NOT_EMPTY}. */
export const NOT_EMPTY_DETAIL =
  '{"bounds":{"min_len":"1"},"message":"must be at least 1 characters","ruleId":"string.min_len"}\n{"more":0}';

/** A text's rules: {@link NOT_EMPTY}, judged as generated code judges a message's. */
export const notEmpty = (request: unknown, options?: IValidateOptions): IJudged => {
  return judgeRules((sink) => {
    return request === '' && sink.add(NOT_EMPTY, request);
  }, options);
};

/** The greeter's failures: service 7's catalogue. */
export const GreeterFailures = failuresOf(7, { NOBODY_TO_GREET: 1, TOO_LOUD: 2 });

/**
 * The greeter: a request, one that notifies, one in a session, one behind a hook, one that opens a
 * session, and two commands, one in a session.
 */
export const GreeterProcedures = Object.freeze({
  clock: commandOf({
    admission: 'none',
    failures: {},
    procedure: { procedureId: 9, procedureName: 'clock', serviceId: 7, serviceRevision: 1 },
    request: text,
    result: text,
  }),
  guarded: commandOf({
    admission: 'session',
    failures: {},
    procedure: { procedureId: 10, procedureName: 'guarded', serviceId: 7, serviceRevision: 1 },
    request: text,
    result: text,
  }),
  login: requestOf({
    admission: 'none',
    failures: {},
    procedure: { procedureId: 5, procedureName: 'login', serviceId: 7, serviceRevision: 1 },
    request: text,
    result: text,
  }),
  news: requestOf({
    admission: 'none',
    failures: {},
    notification: text,
    procedure: { procedureId: 2, procedureName: 'news', serviceId: 7, serviceRevision: 1 },
    request: text,
    result: text,
  }),
  sayHello: requestOf({
    admission: 'none',
    failures: { NOBODY_TO_GREET: 1 },
    procedure: { procedureId: 1, procedureName: 'sayHello', serviceId: 7, serviceRevision: 1 },
    request: text,
    result: text,
  }),
  shout: requestOf({
    admission: { hook: 'loud' },
    failures: {},
    procedure: { procedureId: 4, procedureName: 'shout', serviceId: 7, serviceRevision: 1 },
    request: text,
    result: text,
  }),
  whoami: requestOf({
    admission: 'session',
    failures: {},
    procedure: { procedureId: 3, procedureName: 'whoami', serviceId: 7, serviceRevision: 1 },
    request: text,
    result: text,
  }),
});

const madeAt = (serviceId: number, procedureId: number) => {
  return (procedureName: string) => {
    return {
      admission: 'none',
      failures: {},
      procedure: { procedureId, procedureName, serviceId, serviceRevision: 1 },
      request: text,
      result: text,
    } as const;
  };
};

/** A request, one that notifies and a command, each of the name given, at one address. */
export const at = (serviceId: number, procedureId: number) => {
  const made = madeAt(serviceId, procedureId);

  return {
    command: (procedureName: string) => {
      return commandOf(made(procedureName));
    },
    notifying: (procedureName: string) => {
      return requestOf({ ...made(procedureName), notification: text });
    },
    request: (procedureName: string) => {
      return requestOf(made(procedureName));
    },
  };
};

const greet = at(9, 1).request('greet');

/** Services two of whose procedures are at 9/1, each with the refusal it is given as it is built. */
export const SHARED_ADDRESSES = Object.freeze([
  {
    procedures: { greet, wave: at(9, 1).request('wave') },
    refusal: 'wave is at 9/1, where the service holds greet already',
  },
  {
    procedures: { greet, wave: at(9, 1).request('greet') },
    refusal: 'greet is at 9/1, where the service holds greet already',
  },
  {
    procedures: { greet, wave: greet },
    refusal: 'greet is at 9/1, where the service holds greet already',
  },
  {
    procedures: { greet, wave: at(9, 1).command('greet') },
    refusal: 'greet is at 9/1, where the service holds greet already',
  },
  {
    procedures: { greet: at(9, 1).notifying('greet'), wave: at(9, 1).notifying('wave') },
    refusal: 'wave is at 9/1, where the service holds greet already',
  },
]);

const revisedTo = (serviceRevision: number) => {
  const { procedure, ...made } = madeAt(9, 2)('unrevised');

  return requestOf({ ...made, procedure: { ...procedure, serviceRevision } });
};

const outOfItsRange = (named: string): string => {
  return `${named}, is out of its range: a service and a procedure are from 1 to 65535, a revision from 1 to 2147483647 (spec 16.2)`;
};

const offItsForm = (named: string): string => {
  return `${named} is off its form: a procedure's name is a lower-case ASCII letter, then up to 62 ASCII letters or digits (spec 16.4)`;
};

const ask = at(9, 1).request('ask');
const elsewhere = at(10, 1).request('report');

/**
 * Services that hold a second service id, or one name at two addresses, each with the refusal it is
 * given as it is built.
 */
export const REFUSED_LISTS = Object.freeze([
  // * the first of the list is named, whatever its address
  {
    procedures: { hello: at(9, 2).request('hello'), other: ask, report: elsewhere },
    refusal: 'report is at 10/1, where the service holds hello at 9/2: a service has one id',
  },
  {
    procedures: {
      first: at(9, 1).request('getHTTPStatus'),
      second: at(9, 2).request('getHttpStatus'),
    },
    refusal:
      'getHttpStatus is at 9/2, where the service holds getHTTPStatus at 9/1: a name has one address',
  },
  {
    procedures: { ask, askBack: at(9, 2).command('ask') },
    refusal: 'ask is at 9/2, where the service holds ask at 9/1: a name has one address',
  },
  // * its address, or its service's id, is told before its name
  {
    procedures: { ask, askToo: at(9, 2).request('ask'), other: elsewhere },
    refusal: 'ask is at 9/2, where the service holds ask at 9/1: a name has one address',
  },
  {
    procedures: { ask, other: at(9, 2).request('other'), again: at(9, 2).request('ask') },
    refusal: 'ask is at 9/2, where the service holds other already',
  },
  {
    procedures: { ask, askToo: at(10, 1).request('ask') },
    refusal: 'ask is at 10/1, where the service holds ask at 9/1: a service has one id',
  },
  // * a procedure whose own identity is at fault is told of that, the first one of the list
  {
    procedures: { ask, zero: at(0, 1).request('zero') },
    refusal: outOfItsRange('"zero" at 0/1, revision 1'),
  },
  {
    procedures: { zero: at(0, 1).request('zero'), ask },
    refusal: outOfItsRange('"zero" at 0/1, revision 1'),
  },
  {
    procedures: { ask, unrevised: revisedTo(0), zero: at(0, 1).request('zero') },
    refusal: outOfItsRange('"unrevised" at 9/2, revision 0'),
  },
  // * one after the procedure refused is not read
  {
    procedures: { ask, report: elsewhere, zero: at(0, 1).request('zero') },
    refusal: 'report is at 10/1, where the service holds ask at 9/1: a service has one id',
  },
  {
    procedures: { first: at(9, 1).request('Ask'), second: at(9, 2).request('ask') },
    refusal: offItsForm('"Ask" at 9/1'),
  },
  // past the types: an id that is no number, and names left out
  {
    procedures: { ask, typed: at('9' as unknown as number, 2).request('typed') },
    refusal: outOfItsRange('"typed" at 9/2, revision 1'),
  },
  {
    procedures: {
      first: at(9, 1).request(undefined as unknown as string),
      second: at(9, 2).request(undefined as unknown as string),
    },
    refusal: offItsForm('"undefined" at 9/1'),
  },
]);

/**
 * The room: `join`, which notifies what is said there, and `askName`, a command. `encoded` holds each
 * notification its codec writes.
 */
export const roomOf = (encoded: string[] = []) => {
  return Object.freeze({
    askName: commandOf(madeAt(9, 3)('askName')),
    join: requestOf({
      ...madeAt(9, 1)('join'),
      notification: {
        ...text,
        encode: (value: string) => {
          encoded.push(value);

          return text.encode(value);
        },
      },
    }),
  });
};

/** A connection's handle, of the room's transport, that no connection has. */
export const NOBODY: TransportServerConnectionHandle = 'type=MEMORY;ip=local;ordinal=99';

// ! the archive's literal stands apart from its freeze: one written inside `Object.freeze` is a use
// of each of its members to the lint, @deprecated or not
const archive = {
  fetch: requestOf({
    admission: 'none',
    failures: {},
    procedure: { procedureId: 1, procedureName: 'fetch', serviceId: 8, serviceRevision: 1 },
    request: text,
    result: text,
  }),
  /** @deprecated Use fetch. */
  fetchAll: requestOf({
    admission: 'none',
    failures: {},
    procedure: { procedureId: 2, procedureName: 'fetchAll', serviceId: 8, serviceRevision: 1 },
    request: text,
    result: text,
  }),
  follow: requestOf({
    admission: 'none',
    failures: {},
    notification: text,
    procedure: { procedureId: 3, procedureName: 'follow', serviceId: 8, serviceRevision: 1 },
    request: text,
    result: text,
  }),
  /** @deprecated Use follow. */
  watch: requestOf({
    admission: 'none',
    failures: {},
    notification: text,
    procedure: { procedureId: 4, procedureName: 'watch', serviceId: 8, serviceRevision: 1 },
    request: text,
    result: text,
  }),
  ping: commandOf({
    admission: 'none',
    failures: {},
    procedure: { procedureId: 5, procedureName: 'ping', serviceId: 8, serviceRevision: 1 },
    request: text,
    result: text,
  }),
  /** @deprecated */
  poke: commandOf({
    admission: 'none',
    failures: {},
    procedure: { procedureId: 6, procedureName: 'poke', serviceId: 8, serviceRevision: 1 },
    request: text,
    result: text,
  }),
};

/**
 * The archive: a request, one that notifies and a command, each beside its deprecated twin, which
 * names its replacement or none. Only the lint reads it: `deprecated-client-uses.ts` and
 * `deprecated-server-uses.ts` use it through the service layer.
 */
export const ArchiveProcedures = Object.freeze(archive);

// definition

/**
 * What `typescript/no-deprecated`, alone and type-aware, reports in `fixture`, a file of this
 * folder, every disable directive bound to be used: none, when the uses its directives mark are
 * the deprecated ones, each and no other. With the directives the file holds and the files linted,
 * so that a lint of nothing never reads as clean.
 */
export const deprecationsIn = async (
  fixture: string
): Promise<{ directives: number; files: number; reports: readonly string[] }> => {
  const file = fileURLToPath(new URL(fixture, import.meta.url));
  const args = [
    OXLINT,
    '--type-aware',
    '-c',
    NO_DEPRECATED,
    '--disable-nested-config',
    '--report-unused-disable-directives-severity=error',
    '-f',
    'json',
    file,
  ];
  // ! oxlint exits 1 on what it reports, so a failed run is read too; one that never started throws
  const output = await promisify(execFile)(process.execPath, args, { cwd: PACKAGE }).then(
    ({ stdout }) => {
      return stdout;
    },
    (error: unknown) => {
      const { code, stdout } = error as { code?: unknown; stdout?: string };

      if (typeof code !== 'number' || stdout === undefined) {
        throw error as Error;
      }

      return stdout;
    }
  );
  const report = JSON.parse(output.slice(output.indexOf('{'))) as {
    diagnostics: readonly {
      labels?: readonly { span: { line: number } }[];
      message: string;
    }[];
    number_of_files: number;
  };

  return {
    directives: readFileSync(file, 'utf8').split(DIRECTIVE).length - 1,
    files: report.number_of_files,
    reports: report.diagnostics.map(({ labels, message }) => {
      return `${String(labels?.[0]?.span.line)}: ${message}`;
    }),
  };
};

/**
 * A server in a worker's scope — a port of a `MessageChannel` — of `string` sessions, and a client
 * to it through the other end, both started; `await using` takes them apart once the server keeps
 * nothing.
 */
export const connectWorker = async (
  options: { clientMetricsRegistry?: IMetricsRegistry; metricsRegistry?: IMetricsRegistry } = {}
) => {
  const scope = new MessageChannel();
  const server = createWorkerServer<string>({
    metricsRegistry: options.metricsRegistry,
    transport: { scope: scope.port1 },
  });
  const client = createWorkerClient({
    metricsRegistry: options.clientMetricsRegistry,
    transport: {
      worker: {
        postMessage: (message, transfer) => {
          scope.port2.postMessage(message, transfer as Transferable[]);
        },
      },
    },
  });

  scope.port1.start();
  await server.transport.start();
  await client.connect({});

  return {
    client,
    server,
    [Symbol.asyncDispose]: async () => {
      await client[Symbol.asyncDispose]();
      await expectAtRest(server);
      await server[Symbol.asyncDispose]();
      scope.port1.close();
      scope.port2.close();
    },
  };
};

/**
 * The room, served in memory to ada, bob and eve, each of whom joined it and answers `askName` by her
 * name. `handles` holds their connections, by name, and `reached` who heard what `send` notified, in
 * the order of their names: what is notified to everyone after it, last on each connection, proves
 * that nobody else hears it.
 */
export const openRoom = async () => {
  const encoded: string[] = [];
  const procedures = roomOf(encoded);
  const transport = createMemoryTransportServer();
  const server = createServer({ transport });
  const room = createServiceServer(procedures);
  const heard: [name: string, said: string][] = [];
  const handles = new Map<string, TransportServerConnectionHandle>();

  room.on('join', ({ connectionHandle, payload }, response) => {
    handles.set(payload, connectionHandle);

    return response('joined');
  });
  room.offer(server);
  await transport.start();

  const members = new Map(
    await Promise.all(
      ['ada', 'bob', 'eve'].map(async (name) => {
        const client = createClient({ transport: createMemoryTransportClient() });

        await client.connect({ server: transport });

        const calls = createServiceClient(procedures, client);

        calls.on('askName', (_request, response) => {
          return response(name);
        });
        await calls.notifications.join(name, (said) => {
          heard.push([name, said]);
        });

        return [name, client] as const;
      })
    )
  );
  const handleOf = (name: string): TransportServerConnectionHandle => {
    const handle = handles.get(name);

    if (handle === undefined) {
      throw new Error(`nobody named ${name} joined`);
    }

    return handle;
  };

  return {
    ada: handleOf('ada'),
    bob: handleOf('bob'),
    encoded,
    eve: handleOf('eve'),
    room,
    server,
    transport,

    /** Ends `name`'s connection, and settles once the server let go of its subscription. */
    leave: async (name: string): Promise<void> => {
      await members.get(name)?.[Symbol.asyncDispose]();
      members.delete(name);
      await expect
        .poll(() => {
          return notificationsOf(server.router).subscriptions().length;
        })
        .toBe(members.size);
    },
    reached: async (send: () => Promise<void>): Promise<string[]> => {
      heard.length = 0;
      await send();
      await room.notify.join('last');
      await expect
        .poll(() => {
          return heard.filter(([, said]) => {
            return said === 'last';
          }).length;
        })
        .toBe(members.size);

      return heard
        .filter(([, said]) => {
          return said !== 'last';
        })
        .map(([name]) => {
          return name;
        })
        .toSorted();
    },
    [Symbol.asyncDispose]: async () => {
      for (const client of members.values()) {
        await client[Symbol.asyncDispose]();
      }

      await server[Symbol.asyncDispose]();
    },
  };
};
