// ── Transport client ──────────────────────────────────────────────────────────

// dependencies

import type {
  ITransportClientDisconnectOptions,
  ITransportClientOptions,
  ITransportClientReconnectOptions,
} from './types';

export { LONGEST_TIMER, PLATFORM_CLOCK } from '../shared/clock';
export type { IClock, TimeoutId } from '../shared/clock';
export { CLOSE_EVENT, ERROR_EVENT, MESSAGE_EVENT } from '../shared/constants';
export {
  CancelError,
  ConnectError,
  DisconnectError,
  GenericError,
  ProgrammerError,
  ReadyStateError,
  ReconnectError,
  TimeoutError,
} from '../shared/errors';
export {
  isReadyStateUninitialized,
  ReadyState,
  setReadyStateUninitialized,
} from '../shared/ready-state';
export type { Data, IEventIteratorOptions, ITransportMessage } from '../shared/types';
export type {
  ConnectParameters,
  ITransportClient,
  ITransportClientAddressOptions,
  ITransportClientConnectOptions,
  ITransportClientDisconnectOptions,
  ITransportClientOptions,
  ITransportClientReconnectOptions,
  TRANSPORT_CLIENT_EVENTS,
  TransportClientEventMap,
  TransportClientOnCloseCallback,
  TransportClientOnErrorCallback,
  TransportClientOnMessageCallback,
  TransportClientReconnectDelay,
  TransportClientReconnectDelayResolver,
  TransportClientReconnectTapCallback,
  TransportClientToldEvent,
} from './types';

// types

export type DEFAULTS = typeof DEFAULTS;
export type DISCONNECT_DEFAULTS = typeof DISCONNECT_DEFAULTS;
export type RECONNECT_DEFAULTS = typeof RECONNECT_DEFAULTS;

// constants

/**
 * What an omitted transport option resolves to: none of its own, its `clock` its transport's
 * platform clock, which each transport resolves where it starts.
 */
export const DEFAULTS = (): ITransportClientOptions => {
  return {};
};

/** What an omitted disconnect option resolves to. */
export const DISCONNECT_DEFAULTS = Object.freeze({
  isClean: true,
  isQuick: false,
} satisfies ITransportClientDisconnectOptions);

/** What an omitted reconnect option resolves to. */
export const RECONNECT_DEFAULTS = Object.freeze({
  delay: 1_000,
  maximumAttempts: 5,
} satisfies ITransportClientReconnectOptions);

// a field's value, and so a credential an `Authorization` carries (RFC 9110 §5.5): visible ASCII,
// spaces and tabs alone, none first or last, which a field cannot keep
const FIELD_VALUE = /^(?:[!-~](?:[\t -~]*[!-~])?)?$/u;

// helpers

/**
 * Whether `value` is a field value (RFC 9110 §5.5), as a credential every client writes must be
 * (spec 15.5): visible ASCII, spaces and tabs alone, none first or last, which a field cannot keep
 * and a server would read trimmed.
 */
export const isFieldValue = (value: string): boolean => {
  return FIELD_VALUE.test(value);
};
