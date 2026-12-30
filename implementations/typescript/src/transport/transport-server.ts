// ── Transport server ──────────────────────────────────────────────────────────

export type { IProcedureAddress } from '../router/types';
export { LONGEST_TIMER, PLATFORM_CLOCK } from '../runtime/clock';
export type { IClock, TimeoutId } from '../runtime/clock';
export {
  CLOSE_EVENT,
  CONNECTION_EVENT,
  ERROR_EVENT,
  LISTEN_EVENT,
  MESSAGE_EVENT,
  REFUSAL_EVENT,
  TRANSPORT_HTTP,
  TRANSPORT_WEBSOCKET,
} from './constants';
export type { TRANSPORTS } from './constants';
export {
  CancelError,
  ConnectError,
  GenericError,
  ProgrammerError,
  ReadyStateError,
  ReconnectError,
  TimeoutError,
} from './errors';
export { ReadyState } from './ready-state';
export type {
  ClientAddress,
  Data,
  IEventIteratorOptions,
  IGauges,
  ITransportMessage,
} from './types';
export type {
  ITransportServer,
  ITransportServerAddress,
  ITransportServerClient,
  ITransportServerConnection,
  ITransportServerOptions,
  ITransportServerRefusal,
  ITransportServerStartOptions,
  TRANSPORT_SERVER_EVENTS,
  TransportServerConnectionHandle,
  TransportServerEventMap,
  TransportServerOnCloseCallback,
  TransportServerOnConnectionCallback,
  TransportServerOnErrorCallback,
  TransportServerOnMessageCallback,
  TransportServerOnRefusalCallback,
} from './server-types';

// constants

/** The address a server listens on by default, both loopbacks (spec 15.12): never resolved. */
export const LOCALHOST = 'localhost';
