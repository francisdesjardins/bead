// ── Transport client ──────────────────────────────────────────────────────────

// dependencies

import type {
  ITransportClientDisconnectOptions,
  ITransportClientOptions,
  ITransportClientReconnectOptions,
} from './client-types';

export { LONGEST_TIMER, PLATFORM_CLOCK } from '../runtime/clock';
export type { IClock, TimeoutId } from '../runtime/clock';
export { CLOSE_EVENT, ERROR_EVENT, MESSAGE_EVENT } from './constants';
export {
  CancelError,
  ConnectError,
  DisconnectError,
  GenericError,
  ProgrammerError,
  ReadyStateError,
  ReconnectError,
  TimeoutError,
} from './errors';
export { ReadyState } from './ready-state';
export type { ClientAddress, Data, IEventIteratorOptions, ITransportMessage } from './types';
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
} from './client-types';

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
