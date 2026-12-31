// ── An operation's failures ───────────────────────────────────────────────────

// The responses a document states of an operation's failures beside its 401 and its `default`
// (transcoding 11.5): 403 where its admission holds a hook, 422 where its request holds rules, and
// each status its procedure's listed failures answer (7.8), 400 for one that has none, an example a
// failure, as the gateway of the same run writes its problem. A status says what else answers it,
// since a listed one takes it away from `default`.

// dependencies

import { hooksIn } from '../model/admission.ts';
import type { IFailureEntry, IProcedureEntry, IServiceEntry } from '../model/blueprint.ts';
import { DEFAULT_FAILURE_STATUS, FAILURE_STATUS_PHRASES } from '../model/failure-statuses.ts';
import type { Schema } from './rules.ts';
import { refOf } from './schemas.ts';

// types

/** What an operation's failures are read from beside its service. */
export interface IFailureResponseOptions {
  readonly procedure: IProcedureEntry;
  /** Whether its request holds rules. */
  readonly judged: boolean;
  /** The base of an application failure's problem type; none, `about:blank`. */
  readonly problemTypes?: string;
}

// constants

/** A failure's media type, RFC 9457's. */
export const PROBLEM = 'application/problem+json';

// what the protocol or the gateway answers at each status, beside an application's failures (7.6, 7.7)
const SHARED: Readonly<Record<number, string>> = Object.freeze({
  400: "PAYLOAD_UNDECODABLE: a request that does not read; or the gateway's own refusal, named by bead-refusal.",
  403: "ACCESS_DENIED: a call that is refused; or the gateway's own refusal, named by bead-refusal.",
  422: "PAYLOAD_INVALID: its request's rules refused it.",
  429: 'CAPACITY_EXCEEDED: its server is at its capacity.',
  500: "PROCEDURE_FAILED, or a failure of the gateway's own.",
  502: "An answer the gateway could not take, or a failure of the gateway's own.",
  503: "DESTINATION_UNREACHABLE; or the gateway's own refusal, named by bead-refusal.",
  504: "TRANSFER_STALLED, or a call past the gateway's timeout.",
});

// what the protocol's and the gateway's own answers at these two carry
const RETRY_AFTER: Schema = {
  'Retry-After': {
    description: "The seconds to wait, on the protocol's and the gateway's own alone.",
    schema: { type: 'integer' },
  },
};

// helpers

const statusOf = (failure: IFailureEntry): number => {
  return failure.httpStatus ?? DEFAULT_FAILURE_STATUS;
};

// a failure's problem as its gateway writes it (transcoding 7.3), its detail its call's
const problemOf = (
  { code, failureName, httpStatus = DEFAULT_FAILURE_STATUS }: IFailureEntry,
  problemTypes: string | undefined
): Schema => {
  return {
    code,
    scope: 'application',
    status: httpStatus,
    title: problemTypes === undefined ? FAILURE_STATUS_PHRASES[httpStatus] : failureName,
    type: problemTypes === undefined ? 'about:blank' : `${problemTypes}${failureName}`,
  };
};

// definition

/** The responses of an operation of `service` for its failures, by their status. */
export const failureResponsesOf = (
  service: IServiceEntry,
  { procedure, judged, problemTypes }: IFailureResponseOptions
): Readonly<Record<string, Schema>> => {
  const listed = service.failures.filter((failure) => {
    return procedure.failures.includes(failure.failureName);
  });
  const statuses = new Set([
    ...(hooksIn(procedure.admission).length > 0 ? [403] : []),
    ...(judged ? [422] : []),
    ...listed.map(statusOf),
  ]);

  return Object.fromEntries(
    Array.from(statuses, (status) => {
      const failures = listed.filter((failure) => {
        return statusOf(failure) === status;
      });
      const shared = status === 422 && !judged ? undefined : SHARED[status];
      const application =
        failures.length === 0
          ? []
          : [
              `An application failure, its scope application: ${failures
                .map(({ failureName }) => {
                  return failureName;
                })
                .join(', ')}.`,
            ];
      const validation = refOf('ValidationProblem');
      const schema =
        status !== 422 || !judged
          ? refOf('Problem')
          : failures.length === 0
            ? validation
            : { anyOf: [validation, refOf('Problem')] };

      return [
        String(status),
        {
          description: [...application, ...(shared === undefined ? [] : [shared])].join(' '),
          ...(status === 429 || status === 503 ? { headers: RETRY_AFTER } : {}),
          content: {
            [PROBLEM]: {
              schema,
              ...(failures.length === 0
                ? {}
                : {
                    examples: Object.fromEntries(
                      failures.map((failure) => {
                        return [failure.failureName, { value: problemOf(failure, problemTypes) }];
                      })
                    ),
                  }),
            },
          },
        },
      ];
    })
  );
};
