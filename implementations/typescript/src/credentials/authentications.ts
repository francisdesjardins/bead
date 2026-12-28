// ── Authentications ───────────────────────────────────────────────────────────

// dependencies

import type { TransportServerConnectionHandle } from '../transport/server-types';
import type { IClock } from '../runtime/clock';
import { isSamePerson } from './call-session';
import { drawSessionToken } from '../envelope/identifiers';
import type { ICallSession, SessionToken } from '../router/types';
import type { IPresented } from '../router/server-types';

/** The session each connection authenticated, and the one identifier it may hold (spec 13.13). */
export interface IAuthentications {
  clear(connectionHandle: TransportServerConnectionHandle): void;
  /** Ends the sessions `isEnded` picks, each connection keeping its identifier. */
  end(isEnded: (presented: IPresented) => boolean): void;
  /** Ends the connection's session, which its timer says ended; the connection keeps its person. */
  ended(connectionHandle: TransportServerConnectionHandle): void;
  /** Whether the session a call ran in, which its connection authenticated, ended, another opened since or not. */
  hasEnded(session: ICallSession): boolean;
  /** Whether the connection authenticated once, its session holding still or not. */
  has(connectionHandle: TransportServerConnectionHandle): boolean;
  /** What the connection authenticated with, while its session holds. */
  held(connectionHandle: TransportServerConnectionHandle): IPresented | undefined;
  /** Whether the connection may authenticate with `presented`: its first, or its own person's. */
  isOf(connectionHandle: TransportServerConnectionHandle, presented: IPresented): boolean;
  /**
   * Takes what an authentication presented, unless one taken after it stands, and gives what the
   * connection stands for from then on: the first `sub` it learned with it, whatever `presented` holds.
   */
  take(presented: IPresented, connectionHandle: TransportServerConnectionHandle): IPresented;
  /** The token its session is announced under, while it holds. */
  tokenOf(connectionHandle: TransportServerConnectionHandle): SessionToken | undefined;
}

export const createAuthentications = ({ clock }: { clock: IClock }): IAuthentications => {
  const authenticated = new Map<
    TransportServerConnectionHandle,
    { isEnded: boolean; presented: IPresented; token: SessionToken }
  >();
  // the token each session a call runs in was opened under: one renewed keeps it, one opened anew has its own
  const openedAs = new WeakMap<
    ICallSession,
    { connectionHandle: TransportServerConnectionHandle; token: SessionToken }
  >();

  const holding = (connectionHandle: TransportServerConnectionHandle) => {
    const each = authenticated.get(connectionHandle);

    return each === undefined ||
      each.isEnded ||
      (each.presented.ownEnd ?? Infinity) <= Math.floor(clock.Date.now())
      ? undefined
      : each;
  };

  return {
    clear: (connectionHandle) => {
      authenticated.delete(connectionHandle);
    },
    end: (isEnded) => {
      for (const each of authenticated.values()) {
        each.isEnded ||= isEnded(each.presented);
      }
    },
    ended: (connectionHandle) => {
      const each = authenticated.get(connectionHandle);

      if (each !== undefined) {
        each.isEnded = true;
      }
    },
    hasEnded: (session) => {
      const opened = openedAs.get(session);

      return opened !== undefined && holding(opened.connectionHandle)?.token !== opened.token;
    },
    has: (connectionHandle) => {
      return authenticated.has(connectionHandle);
    },
    held: (connectionHandle) => {
      return holding(connectionHandle)?.presented;
    },
    isOf: (connectionHandle, presented) => {
      const each = authenticated.get(connectionHandle);

      return each === undefined || isSamePerson(presented, each.presented);
    },
    take: (given, connectionHandle) => {
      const each = authenticated.get(connectionHandle);
      // ! the first `sub` stays: a token that gives none would let the next name anyone (spec 13.13)
      const sub = each?.presented.sub ?? given.sub;

      if (each !== undefined && each.presented.number > given.number) {
        each.presented = { ...each.presented, sub };

        return each.presented;
      }

      const presented = { ...given, sub };

      // * renewed while it holds, it keeps its token; one opened after an end has its own
      const token =
        holding(connectionHandle)?.token ??
        drawSessionToken((drawn) => {
          return authenticated.values().some((other) => {
            return other.token === drawn;
          });
        });

      authenticated.set(connectionHandle, { isEnded: false, presented, token });
      openedAs.set(presented.session, { connectionHandle, token });

      return presented;
    },
    tokenOf: (connectionHandle) => {
      return holding(connectionHandle)?.token;
    },
  };
};
