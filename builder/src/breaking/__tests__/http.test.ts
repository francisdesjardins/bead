import { readFileSync } from 'node:fs';

import { expect, test } from '@playwright/test';

import type { IBlueprint, IHttpEntry } from '../../model/blueprint.ts';
import { Category } from '../../rules.ts';
import { bufConfigOf } from '../buf.ts';
import { holdsHttp, httpBreakingOf } from '../http.ts';

const INTEROP = new URL('../../../../spec/interop-blueprint.json', import.meta.url);

// the interop's blueprint, its procedure `at` given `http`
const withHttp = (entries: readonly (readonly [number, IHttpEntry])[]): IBlueprint => {
  const blueprint = JSON.parse(readFileSync(INTEROP, 'utf8')) as {
    services: { procedures: Record<string, unknown>[] }[];
  };

  for (const [at, http] of entries) {
    const procedure = blueprint.services[0]?.procedures[at];

    if (procedure !== undefined) {
      procedure['http'] = http;
    }
  }

  return blueprint as unknown as IBlueprint;
};

// the interop's blueprint, its first failure given `httpStatus`, its procedures as `edit` leaves them
const withStatus = (
  httpStatus: number | undefined,
  edit: (blueprint: IBlueprint) => IBlueprint = (blueprint) => {
    return blueprint;
  }
): IBlueprint => {
  const blueprint = withHttp([]);

  return edit({
    ...blueprint,
    services: blueprint.services.map((service) => {
      return {
        ...service,
        failures: service.failures.map((failure, at) => {
          return at === 0 && httpStatus !== undefined ? { ...failure, httpStatus } : failure;
        }),
      };
    }),
  });
};

const STARS: IHttpEntry = { rules: [{ method: 'POST', template: '/api/**', body: '*' }] };

test("holds the category HTTP where the earlier states an HTTP member, and buf's WIRE_JSON under WIRE with it", () => {
  expect(holdsHttp(withHttp([]))).toBe(false);
  expect(holdsHttp(withHttp([[0, { idempotencyLevel: 'IDEMPOTENT', rules: [] }]]))).toBe(true);
  expect(holdsHttp(withStatus(404))).toBe(true);
  expect(bufConfigOf(Category.WIRE, { json: true })).toMatchObject({
    breaking: { use: ['WIRE_JSON'] },
  });
  expect(bufConfigOf(Category.API, { json: true })).toMatchObject({ breaking: { use: ['FILE'] } });
  expect(bufConfigOf(Category.WIRE)).toMatchObject({ breaking: { use: ['WIRE'] } });
});

test("a rule gone or moved, a default GET gone, and a route that takes a path an earlier one answered, each at the current's procedure", () => {
  const earlier = withHttp([
    [0, STARS],
    [1, { rules: [{ method: 'POST', template: '/v1/fail', body: '*' }] }],
  ]);
  const current = withHttp([
    [0, STARS],
    [1, { rules: [{ method: 'POST', template: '/v2/fail', body: '*' }] }],
    [2, { rules: [{ method: 'POST', template: '/api/Interop/new', body: '*' }] }],
  ]);
  const findings = httpBreakingOf(current, { earlier, prefix: '/api' });

  expect(
    findings.map((finding) => {
      return [finding.rule, finding.pointer, finding.subject];
    })
  ).toEqual([
    ['HTTP_ROUTE_NO_DELETE', '/services/0/procedures/1/http', 'service:1/procedure:2'],
    ['HTTP_ROUTE_SHADOWED', '/services/0/procedures/2/http/rules/0', 'service:1/procedure:3'],
  ]);
  expect(findings[1]?.message).toBe(
    "Interop.slow's POST /api/Interop/new takes, by 3.5's precedence, a path Interop.echo's POST /api/** answered: a client of the earlier's is answered by another procedure"
  );
  // * against itself, nothing
  expect(httpBreakingOf(earlier, { earlier, prefix: '/api' })).toEqual([]);
});

test("a failure's status moved, 400 where it states none, and nothing of a service of commands alone", () => {
  const between = (earlier: IBlueprint, current: IBlueprint) => {
    return httpBreakingOf(current, { earlier, prefix: '/api' }).map(
      ({ rule, message, subject }) => {
        return [rule, subject, message];
      }
    );
  };
  const moved = (before: number, after: number) => {
    return [
      [
        'HTTP_FAILURE_SAME_STATUS',
        'service:1/failure:7',
        `failure 7 ON_PURPOSE of Interop was answered ${String(before)}, and is answered ${String(after)} now: an HTTP client that reads the status takes it for another`,
      ],
    ];
  };
  const commandsAlone = (blueprint: IBlueprint): IBlueprint => {
    return {
      ...blueprint,
      services: blueprint.services.map((service) => {
        return {
          ...service,
          procedures: service.procedures.filter(({ procedureKind }) => {
            return procedureKind === 'command';
          }),
        };
      }),
    };
  };

  expect(between(withStatus(404), withStatus(409))).toEqual(moved(404, 409));
  expect(between(withStatus(503), withStatus(undefined))).toEqual(moved(503, 400));
  expect(between(withStatus(undefined), withStatus(410))).toEqual(moved(400, 410));
  expect(between(withStatus(400), withStatus(undefined))).toEqual([]);
  expect(between(withStatus(404, commandsAlone), withStatus(409, commandsAlone))).toEqual([]);
});
