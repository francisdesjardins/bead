// ── Routes ────────────────────────────────────────────────────────────────────

// A gateway's route table, as beadc writes it into an output with a `gateway` (decision 0037,
// spec/transcoding.md 3): data alone, each procedure's descriptor, messages and routes, its default
// ones first, then its rules.

// dependencies

import type { DescMessage } from '@bufbuild/protobuf';
import type { IServiceDescriptor } from '../service/descriptors';
import { ProgrammerError } from '../transport/errors';

// types

/** A payload as a route reads and writes its JSON: a message's schema, or an encoding of Bead's. */
export type HttpPayload = DescMessage | 'json' | 'raw' | 'text';

/** The methods a rule's pattern names (transcoding 3.4), `custom` refused by the builder. */
export type HttpMethod = 'DELETE' | 'GET' | 'PATCH' | 'POST' | 'PUT';

// interfaces

/** One route of a procedure: its method, its template, its body and its response body. */
export interface IHttpRouteTemplate {
  /** `*`, its request whole less what its variables bind, or a top-level field's name; none, no body. */
  readonly body?: string | undefined;
  readonly method: HttpMethod;
  /** A top-level field of its result, whose JSON is the body it answers (transcoding 5.8). */
  readonly responseBody?: string | undefined;
  /** `http.proto`'s path template, its verb after a `:` where it has one. */
  readonly template: string;
}

/** A procedure a client calls, as its route table holds it. */
export interface IHttpRouteInit {
  /** Its service's catalogue, each failure's name and code. */
  readonly failures: Readonly<Record<string, number>>;
  /** The HTTP status of each failure its service's definitions give one, by code (transcoding 7.8). */
  readonly failureStatuses?: Readonly<Record<number, number>> | undefined;
  /** Whether its method is marked `NO_SIDE_EFFECTS`. */
  readonly noSideEffects?: true | undefined;
  /** Its notification's payload, for a procedure that notifies. */
  readonly notification?: HttpPayload | undefined;
  /** Its descriptor, its service's `<Service>Procedures` member. */
  readonly procedure: IServiceDescriptor;
  readonly request: HttpPayload;
  readonly result: HttpPayload;
  /** Its routes, its default ones first, then its rules in their order. */
  readonly routes: readonly IHttpRouteTemplate[];
}

// constants

/**
 * The contract 5 (decision 0037): a route table's, `routeOf` and the transcoding layer that reads it,
 * beside the contracts 8, 11 and 12 of `./service`, all that a project with no route table needs; a
 * route table holds descriptors and calls no codec, so it stays at 5.
 *
 * @example
 * import { GENERATED_CODE_SUPPORTS_VERSION_5 } from '@francisdesjardins/bead/transcoding';
 *
 * // oxlint-disable-next-line typescript/no-meaningless-void-operator
 * void GENERATED_CODE_SUPPORTS_VERSION_5;
 */
export const GENERATED_CODE_SUPPORTS_VERSION_5 = true;

/**
 * The contract 15 (decision 0018): the contract 5, and the status a route gives a failure,
 * `failureStatuses`. A route table that gives none keeps to 5.
 *
 * @example
 * import { GENERATED_CODE_SUPPORTS_VERSION_15 } from '@francisdesjardins/bead/transcoding';
 *
 * // oxlint-disable-next-line typescript/no-meaningless-void-operator
 * void GENERATED_CODE_SUPPORTS_VERSION_15;
 */
export const GENERATED_CODE_SUPPORTS_VERSION_15 = true;

// the statuses an application failure never takes (transcoding 7.8): 401, 405, 407 and 426 need a
// field the gateway does not write, and a client may resend of itself on 408, 417, 421 and 425
const REFUSED_STATUSES: ReadonlySet<number> = new Set([401, 405, 407, 408, 417, 421, 425, 426]);

const METHODS: ReadonlySet<string> = new Set(['DELETE', 'GET', 'PATCH', 'POST', 'PUT']);

const ENCODINGS: ReadonlySet<unknown> = new Set(['json', 'raw', 'text']);

// helpers

// whether a payload is a message's schema or one of Bead's encodings
const isPayload = (payload: unknown): boolean => {
  return (
    ENCODINGS.has(payload) ||
    (typeof payload === 'object' &&
      payload !== null &&
      (payload as { kind?: unknown }).kind === 'message')
  );
};

// whether a failure may take a status: any of 400 to 599 but those refused
const isFailureStatus = (status: number): boolean => {
  return (
    Number.isInteger(status) && status >= 400 && status <= 599 && !REFUSED_STATUSES.has(status)
  );
};

// definition

/**
 * A route of the table, frozen, as beadc writes it: a payload that is neither a message's schema
 * nor `json`, `text` or `raw`, a procedure that notifies without its notification's, a route of no
 * method or no template, or a failure's status transcoding 7.8 refuses, is a
 * {@link ProgrammerError}. What a template means is the gateway's to
 * judge, as it reads the table.
 *
 * @example
 * import { routeOf } from '@francisdesjardins/bead/transcoding';
 *
 * const sayHello = routeOf({
 *   failures: { NAMELESS: 1 },
 *   procedure: HelloProcedures.sayHello,
 *   request: SayHelloRequestSchema,
 *   result: SayHelloResponseSchema,
 *   routes: [{ body: '*', method: 'POST', template: '/api/Hello/sayHello' }],
 * });
 */
export const routeOf = <const Init extends IHttpRouteInit>(init: Init): Init => {
  const { failureStatuses, notification, procedure, request, result, routes } = init;
  const name = procedure.procedure.procedureName;

  if (!isPayload(request) || !isPayload(result)) {
    throw new ProgrammerError(
      `${name}'s request and result are a message's schema, json, text or raw`
    );
  }

  if ((procedure.notification === undefined) !== (notification === undefined)) {
    throw new ProgrammerError(`${name}'s notification is its route's exactly where it notifies`);
  }

  if (notification !== undefined && !isPayload(notification)) {
    throw new ProgrammerError(`${name}'s notification is a message's schema, json, text or raw`);
  }

  for (const route of routes) {
    if (!METHODS.has(route.method) || typeof route.template !== 'string') {
      throw new ProgrammerError(`${name}'s route is a method of http.proto's and a template`);
    }
  }

  for (const [code, status] of Object.entries(failureStatuses ?? {})) {
    const number = Number(code);

    if (
      String(number) !== code ||
      !Object.values(init.failures).includes(number) ||
      !isFailureStatus(status)
    ) {
      throw new ProgrammerError(
        `${name}'s failure statuses take a code of its catalogue and a status of 400 to 599 but 401, 405, 407, 408, 417, 421, 425 and 426: ${code} is given ${String(status)}`
      );
    }
  }

  return Object.freeze({
    ...init,
    ...(failureStatuses === undefined
      ? {}
      : { failureStatuses: Object.freeze({ ...failureStatuses }) }),
    routes: Object.freeze(
      routes.map((route) => {
        return Object.freeze({ ...route });
      })
    ),
  });
};
