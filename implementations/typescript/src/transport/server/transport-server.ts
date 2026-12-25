// ── Transport server ──────────────────────────────────────────────────────────

export type { IProcedureAddress } from '../../router/shared/types';
export { LONGEST_TIMER, PLATFORM_CLOCK } from '../shared/clock';
export type { IClock, TimeoutId } from '../shared/clock';
export {
  CLOSE_EVENT,
  CONNECTION_EVENT,
  ERROR_EVENT,
  LISTEN_EVENT,
  MESSAGE_EVENT,
  REFUSAL_EVENT,
  TRANSPORT_HTTP,
  TRANSPORT_WEBSOCKET,
} from '../shared/constants';
export type { TRANSPORTS } from '../shared/constants';
export {
  CancelError,
  ConnectError,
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
export type { Data, IEventIteratorOptions, IGauges, ITransportMessage } from '../shared/types';
export type {
  ITransportServer,
  ITransportServerAddress,
  ITransportServerClient,
  ITransportServerClientAware,
  ITransportServerConnection,
  ITransportServerOptions,
  ITransportServerRefusal,
  ITransportServerStartOptions,
  TRANSPORT_SERVER_EVENTS,
  TransportServerConnectionHandle,
  TransportServerConnections,
  TransportServerEventMap,
  TransportServerOnCloseCallback,
  TransportServerOnConnectionCallback,
  TransportServerOnErrorCallback,
  TransportServerOnMessageCallback,
  TransportServerOnRefusalCallback,
  TransportServerResolvedStartOptions,
  TransportServerToldEvent,
} from './types';

// constants

/** The address a server listens on by default, both loopbacks (spec 15.12): never resolved. */
export const LOCALHOST = 'localhost';
