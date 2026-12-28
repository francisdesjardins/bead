import type { SessionIdentifier } from '../types';
import type {
  INotificationManager,
  IPresented,
  IRouterServer,
  IRouterServerInternal,
  IRouterServerTransportLike,
  ISessionManager,
  ISessionManagerInternal,
  ISessionManagerTimers,
} from '../server-types';

/**
 * What a call presented for the session `identifier` names: its credential's `end`, none when not
 * given, the session's too, its data `data`, and its request's `number`, the first by default.
 */
export const presentedOf = (
  identifier: SessionIdentifier,
  { data, end, number = 1 }: { data?: unknown; end?: number | undefined; number?: number } = {}
): IPresented => {
  return {
    by: 'issuer' in identifier ? 'jwt' : 'elsewhere',
    number,
    ownEnd: end,
    session: { data, end, identifier },
    sub: 'sub' in identifier ? identifier.sub : undefined,
  };
};

/** The subscriptions `router` keeps, which its public type leaves out. */
export const notificationsOf = <Transport extends IRouterServerTransportLike>(
  router: IRouterServer<Transport>
): INotificationManager => {
  return (router as IRouterServerInternal<Transport>).notifications;
};

/** The timers `sessions` keeps, which its public type leaves out. */
export const timersOf = <Data>(sessions: ISessionManager<Data>): ISessionManagerTimers => {
  return (sessions as ISessionManagerInternal<Data>).timers;
};
