// ── Failure statuses ──────────────────────────────────────────────────────────

// The HTTP statuses a contract may give an application failure (transcoding 7.8), each with the phrase
// of its problem's title under `about:blank`. A gateway takes a wider range, so that one status more
// here is beadc's release alone; spec/schemas/bead-blueprint.schema.json lists the same.

// constants

/** Each status a failure may take, and its phrase. */
export const FAILURE_STATUS_PHRASES: Readonly<Record<number, string>> = Object.freeze({
  400: 'Bad Request',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  410: 'Gone',
  422: 'Unprocessable Content',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
});

/** The status of a failure its contract gives none. */
export const DEFAULT_FAILURE_STATUS = 400;

/** The statuses, as a message lists them. */
export const FAILURE_STATUSES_TEXT = Object.keys(FAILURE_STATUS_PHRASES)
  .join(', ')
  .replace(/, (\d+)$/u, ' or $1');

// definition

/** Whether a failure may take `status`. */
export const isFailureStatus = (status: number): boolean => {
  return Object.hasOwn(FAILURE_STATUS_PHRASES, status);
};
