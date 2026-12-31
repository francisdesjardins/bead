import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { expect, test } from '@playwright/test';

import { checkRoots } from '../../check.ts';
import type { IBlueprint, IFailureEntry } from '../../model/blueprint.ts';
import { isFailureStatus } from '../../model/failure-statuses.ts';
import { documentTextOf } from '../../generate.ts';
import { documentValueOf } from '../document.ts';

const SPEC = fileURLToPath(new URL('../../../../spec/', import.meta.url));
const TRANSCODING = new URL('../../../../spec/transcoding.json', import.meta.url);

// a failure of spec/transcoding.json, its problem's text as its gateway writes it
interface IFailureCase {
  readonly name: string;
  readonly failure: { readonly code?: number; readonly scope?: string };
  readonly failureStatuses?: Readonly<Record<string, number>>;
  readonly problemTypes?: string | null;
  readonly problem: string;
}

interface IResponse {
  readonly description: string;
  readonly headers?: Readonly<Record<string, unknown>>;
  readonly content: Readonly<
    Record<
      string,
      {
        readonly schema: unknown;
        readonly examples?: Readonly<Record<string, { readonly value: unknown }>>;
      }
    >
  >;
}

type Responses = Readonly<Record<string, IResponse>>;

// helpers

const PROBLEM = 'application/problem+json';

const transcodingBlueprint = (): IBlueprint => {
  const { blueprint } = checkRoots([SPEC], { files: ['transcoding.proto'] });

  if (blueprint === undefined) {
    throw new Error('spec/transcoding.proto: no blueprint');
  }

  return blueprint;
};

// the contract, each failure as `edit` leaves it, `procedureName` listing them all
const listing = (
  procedureName: string,
  edit: (failure: IFailureEntry) => IFailureEntry
): IBlueprint => {
  const blueprint = transcodingBlueprint();

  return {
    ...blueprint,
    services: blueprint.services.map((service) => {
      return {
        ...service,
        failures: service.failures.map(edit),
        procedures: service.procedures.map((procedure) => {
          return procedure.procedureName === procedureName
            ? {
                ...procedure,
                failures: service.failures.map(({ failureName }) => {
                  return failureName;
                }),
              }
            : procedure;
        }),
      };
    }),
  };
};

const responsesOf = (document: unknown, procedureName: string): Responses => {
  const { paths } = document as {
    readonly paths: Readonly<Record<string, { readonly post?: { readonly responses: Responses } }>>;
  };

  return paths[`/api/Transcoding/${procedureName}`]?.post?.responses ?? {};
};

const examplesOf = (response: IResponse | undefined): Readonly<Record<string, unknown>> => {
  return Object.fromEntries(
    Object.entries(response?.content[PROBLEM]?.examples ?? {}).map(([name, { value }]) => {
      return [name, value];
    })
  );
};

const cases = (JSON.parse(readFileSync(TRANSCODING, 'utf8')) as { failures: IFailureCase[] })
  .failures;

// tests

test('gives a listed failure its status and its problem as an example, as spec/transcoding.json has its gateway write it, under its problem types and under none', () => {
  const problemTypes = 'https://example.com/problems/';
  const document = JSON.parse(
    documentTextOf(transcodingBlueprint(), {
      openapi: { problemTypes },
    } as unknown as Parameters<typeof documentTextOf>[1])
  ) as unknown;
  const typed = cases.find(({ failure }) => {
    return failure.scope === 'application' && failure.code === 1;
  });
  const { detail, ...problem } = JSON.parse(typed?.problem ?? '{}') as Record<string, unknown>;

  expect(detail).toBe('no');
  expect(examplesOf(responsesOf(document, 'fail')['409'])).toEqual({ REFUSED: problem });

  // * the statuses beadc gives alone: a gateway takes others, which the file plays too
  const mapped = cases.filter(({ failureStatuses }) => {
    return failureStatuses !== undefined && isFailureStatus(failureStatuses['1'] ?? 0);
  });

  expect(mapped).toHaveLength(11);

  for (const { failureStatuses, problem: text } of mapped) {
    const httpStatus = failureStatuses?.['1'] ?? 0;
    const blueprint = listing('fail', (failure) => {
      return failure.code === 1 ? { ...failure, httpStatus } : failure;
    });
    const response = responsesOf(documentValueOf(blueprint), 'fail')[String(httpStatus)];

    expect(examplesOf(response)['REFUSED']).toEqual(JSON.parse(text));
  }
});

test('names what else answers a status a failure takes from default, a failure of no status under 400, and Retry-After on 429 and 503', () => {
  const statuses: Readonly<Record<number, number>> = { 1: 503, 2: 404 };
  const responses = responsesOf(
    documentValueOf(
      listing('fail', ({ httpStatus: _, ...failure }) => {
        const httpStatus = statuses[failure.code];

        return httpStatus === undefined ? failure : { ...failure, httpStatus };
      })
    ),
    'fail'
  );

  expect(responses['400']?.description).toBe(
    "An application failure, its scope application: UNSTATED. PAYLOAD_UNDECODABLE: a request that does not read; or the gateway's own refusal, named by bead-refusal."
  );
  expect(examplesOf(responses['400'])).toMatchObject({ UNSTATED: { code: 3, status: 400 } });
  expect(responses['404']?.description).toBe(
    'An application failure, its scope application: COUNTED.'
  );
  expect(responses['404']).not.toHaveProperty('headers');
  expect(responses['503']?.description).toBe(
    "An application failure, its scope application: REFUSED. DESTINATION_UNREACHABLE; or the gateway's own refusal, named by bead-refusal."
  );
  expect(responses['503']?.headers).toHaveProperty('Retry-After');
  expect(responses).not.toHaveProperty('403');
  expect(responses).not.toHaveProperty('422');
});

test("gives 422 both schemas where the request's rules and a failure answer it, and 403 the admission's words beside a failure's", () => {
  const all = (httpStatus: number, procedureName: string) => {
    return responsesOf(
      documentValueOf(
        listing(procedureName, (failure) => {
          return { ...failure, httpStatus };
        })
      ),
      procedureName
    )[String(httpStatus)];
  };

  expect(all(422, 'judge')?.description).toBe(
    "An application failure, its scope application: REFUSED, COUNTED, UNSTATED. PAYLOAD_INVALID: its request's rules refused it."
  );
  expect(all(422, 'judge')?.content[PROBLEM]?.schema).toEqual({
    anyOf: [
      { $ref: '#/components/schemas/ValidationProblem' },
      { $ref: '#/components/schemas/Problem' },
    ],
  });
  expect(all(422, 'fail')?.content[PROBLEM]?.schema).toEqual({
    $ref: '#/components/schemas/Problem',
  });
  expect(all(403, 'whoAmI')?.description).toBe(
    "An application failure, its scope application: REFUSED, COUNTED, UNSTATED. ACCESS_DENIED: a call that is refused; or the gateway's own refusal, named by bead-refusal."
  );
});
