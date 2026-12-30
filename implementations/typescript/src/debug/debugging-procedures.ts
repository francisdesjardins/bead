// ── Debugging procedures ──────────────────────────────────────────────────────

// What a debugging point and the tools that read it share (debugging 14.7; decision 0065): the
// service's procedures and its failures. A browser's code imports it, the panel's source among it.

// dependencies

import { PAYLOAD_CODECS } from '../envelope/payloads';
import { requestOf } from '../service/descriptors';
import { failuresOf } from '../service/failures';

// constants

const SERVICE_ID = 0xffff;
const SERVICE_REVISION = 1;

/** The protocol of what a pull gives: a change its readers would misread moves it. */
export const DEBUGGING_PROTOCOL = 1;

/** The failures of the debugging service. */
export const DebuggingFailures = failuresOf(SERVICE_ID, { TOO_MANY_WATCHES: 1 });

/** The debugging service's procedures: JSON both ways, each asking for a session. */
export const DebuggingProcedures = Object.freeze({
  exposition: requestOf({
    admission: 'session',
    failures: {},
    procedure: {
      procedureId: 2,
      procedureName: 'exposition',
      serviceId: SERVICE_ID,
      serviceRevision: SERVICE_REVISION,
    },
    request: PAYLOAD_CODECS.json,
    result: PAYLOAD_CODECS.json,
  }),
  pull: requestOf({
    admission: 'session',
    failures: { TOO_MANY_WATCHES: DebuggingFailures.codes.TOO_MANY_WATCHES },
    procedure: {
      procedureId: 1,
      procedureName: 'pull',
      serviceId: SERVICE_ID,
      serviceRevision: SERVICE_REVISION,
    },
    request: PAYLOAD_CODECS.json,
    result: PAYLOAD_CODECS.json,
  }),
});
