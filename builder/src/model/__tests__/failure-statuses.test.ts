import { readFileSync } from 'node:fs';

import { expect, test } from '@playwright/test';

import {
  DEFAULT_FAILURE_STATUS,
  FAILURE_STATUS_PHRASES,
  FAILURE_STATUSES_TEXT,
  isFailureStatus,
} from '../failure-statuses.ts';

const SCHEMA = new URL('../../../../spec/schemas/bead-blueprint.schema.json', import.meta.url);

test("lists the statuses the blueprint's schema lists, their default among them", () => {
  const listed = /"httpStatus": \{\s*"type": "integer",\s*"enum": (\[[\d, ]+\])/u.exec(
    readFileSync(SCHEMA, 'utf8')
  )?.[1];

  expect(Object.keys(FAILURE_STATUS_PHRASES).map(Number)).toEqual(JSON.parse(listed ?? 'null'));
  expect(isFailureStatus(DEFAULT_FAILURE_STATUS)).toBe(true);
  expect(isFailureStatus(401)).toBe(false);
  expect(FAILURE_STATUSES_TEXT).toBe('400, 403, 404, 409, 410, 422, 429, 500, 502, 503 or 504');
});
