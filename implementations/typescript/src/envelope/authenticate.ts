// ── Sign-in ───────────────────────────────────────────────────────────────────

// dependencies

import { LONGEST_TIMER } from '../runtime/clock';

// constants

/** The protocol's own service (spec 16.3). */
export const PROTOCOL_SERVICE = 0;

/**
 * The protocol's sign-in (spec 13.13): its request's payload is a credential as an `Authorization`
 * field writes one, its answer's the time its session has left.
 */
export const AUTHENTICATE = Object.freeze({
  maximumPayloadBytes: 65_535,
  procedureId: 1,
  procedureName: 'authenticate',
  serviceId: PROTOCOL_SERVICE,
  serviceRevision: 1,
});

const TOKEN = /^[A-Za-z0-9._~+/-]+=*$/u;
const DECODER = new TextDecoder('ascii');
const ENCODER = new TextEncoder();
const LEFT_BYTES = 4;

// helpers

/** Whether `token` is a bearer token's, by RFC 6750's `b64token`. */
export const isAccessToken = (token: unknown): token is string => {
  return typeof token === 'string' && TOKEN.test(token);
};

/** A sign-in's request's payload for a bearer token. */
export const authenticationOf = (token: string): Uint8Array => {
  return ENCODER.encode(`Bearer ${token}`);
};

const BEARER_PREFIX = 'Bearer ';

/** The access token an authentication's payload holds; none for bytes that are no `Bearer` credential. */
export const accessTokenOf = (payload: Uint8Array): string | undefined => {
  const value = DECODER.decode(payload);
  const token = value.slice(BEARER_PREFIX.length);

  return value.slice(0, BEARER_PREFIX.length).toLowerCase() === 'bearer ' && isAccessToken(token)
    ? token
    : undefined;
};

/** A sign-in's answer's payload: the milliseconds left to `end`, 2³¹ − 1 at most; none without an end. */
export const timeLeftBytesOf = (end: number, now: number): Uint8Array => {
  const payload = new Uint8Array(LEFT_BYTES);

  new DataView(payload.buffer).setUint32(0, Math.min(Math.max(end - now, 0), LONGEST_TIMER));

  return payload;
};

/** The milliseconds an answer says are left; none for any other bytes. */
export const timeLeftOf = (payload: Uint8Array): number | undefined => {
  if (payload.length !== LEFT_BYTES) {
    return undefined;
  }

  const left = new DataView(payload.buffer, payload.byteOffset, LEFT_BYTES).getUint32(0);

  return left > LONGEST_TIMER ? undefined : left;
};
