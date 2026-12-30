// ── Debug sources ─────────────────────────────────────────────────────────────

// What a debugging point has to show (debugging 14.2; decision 0065): the servers, the clients and
// the participants an application registers, each listened to only while a tool watches.

// dependencies

import type { IBrokerParticipant } from '../broker/broker-participant';
import type { IClient } from '../client-types';
import { SERVER_CONNECTION_HANDLE } from '../envelope/constants';
import type { IClock } from '../runtime/clock';
import type { IParticipantDebugEvent } from './participant';
import type { IDebugEvent } from '../router/types';
import type { IServer } from '../server-types';
import type { DebugTold, ITracedEnvelope } from './debug-records';

// brands

declare const debugSourceBrand: unique symbol;
declare const debugSourcesBrand: unique symbol;

// types

/** What a source is of. */
export type DebugSide = 'client' | 'participant' | 'server';

// interfaces

/** A part of an application that a debugging point shows, which it registers and reads nothing of. */
export interface IDebugSource {
  /** A server's, a client's or a participant's source gives it, never an application. */
  readonly [debugSourceBrand]: 'DebugSource';
}

/** A source as its watches and its service read it. */
export interface IDebugSourceInternal extends IDebugSource {
  readonly name: string;
  readonly side: DebugSide;
  /** Its registry's exposition, or none. */
  exposition(): string | undefined;
  /** Listens to its events; what it returns stops listening. */
  watch(listener: (told: DebugTold) => void): () => void;
}

/** What a source of a server or a client is given beside it. */
export interface IDebugSourceOptions {
  /**
   * What a tool reads as its metrics: its registry's exposition, or that text with the application's
   * own families in it. None when not given.
   */
  exposition?: (() => string | undefined) | undefined;
  /** What a tool calls it. */
  name: string;
}

/** A source registered, by the number its records carry. */
export interface IRegisteredSource {
  readonly id: number;
  readonly source: IDebugSourceInternal;
}

/** What hears of the sources: each registered, those already there first, and each withdrawn. */
export interface IDebugSourcesListener {
  registered(registered: IRegisteredSource): void;
  withdrawn(id: number): void;
}

/** The sources of one process, for one debugging point or several. */
export interface IDebugSources {
  /** {@link createDebugSources} gives it, never an application. */
  readonly [debugSourcesBrand]: 'DebugSources';
  /** Registers a source; what it returns withdraws it. */
  register(source: IDebugSource): () => void;
}

/** The sources as a point's watches and its service read them. */
export interface IDebugSourcesInternal extends IDebugSources {
  /** Tells `listener` every source, now and later; what it returns stops telling it. */
  follow(listener: IDebugSourcesListener): () => void;
  /** The sources registered, in the order they were. */
  list(): readonly IRegisteredSource[];
}

/** The layers of either side a source listens to. */
interface ILayers {
  readonly router: {
    readonly clock: IClock;
    off(event: 'debug', listener: (info: ITracedEnvelope) => void): unknown;
    on(event: 'debug', listener: (info: ITracedEnvelope) => void): unknown;
  };
  readonly services: {
    off(event: 'debug', listener: (error: unknown, event: IDebugEvent) => void): unknown;
    on(event: 'debug', listener: (error: unknown, event: IDebugEvent) => void): unknown;
  };
}

// helpers

const sourceOf = (source: Omit<IDebugSourceInternal, typeof debugSourceBrand>): IDebugSource => {
  return Object.freeze(source) as IDebugSourceInternal;
};

/** Listens to the calls and the envelopes of either side; what it returns stops listening. */
const watchLayers = (
  { router, services }: ILayers,
  listener: (told: DebugTold) => void
): (() => void) => {
  // listeners of its own each watch, so a stop takes away its own and no other watch's
  const call = (error: unknown, event: IDebugEvent): void => {
    listener({ error, event, kind: 'call' });
  };
  const envelope = (info: ITracedEnvelope): void => {
    listener({ at: router.clock.Date.now(), info, kind: 'envelope' });
  };

  services.on('debug', call);
  router.on('debug', envelope);

  return () => {
    services.off('debug', call);
    router.off('debug', envelope);
  };
};

// definition

/** An empty set of sources, for one debugging point or several. */
export const createDebugSources = (): IDebugSources => {
  const held = new Map<number, IRegisteredSource>();
  const listeners = new Set<IDebugSourcesListener>();
  let last = 0;

  const sources: Omit<IDebugSourcesInternal, typeof debugSourcesBrand> = {
    follow: (listener: IDebugSourcesListener) => {
      listeners.add(listener);
      // a copy: a source registered by one of these as it is told reaches the listener on its own
      [...held.values()].forEach((registered) => {
        listener.registered(registered);
      });

      return () => {
        listeners.delete(listener);
      };
    },
    list: () => {
      return [...held.values()];
    },
    register: (source: IDebugSource) => {
      last += 1;

      const registered = Object.freeze({ id: last, source: source as IDebugSourceInternal });

      held.set(registered.id, registered);
      listeners.forEach((listener) => {
        listener.registered(registered);
      });

      return () => {
        if (held.delete(registered.id)) {
          listeners.forEach((listener) => {
            listener.withdrawn(registered.id);
          });
        }
      };
    },
  };

  return Object.freeze(sources) as IDebugSourcesInternal;
};

/** A server, as a source: its calls, its envelopes and its connections. */
export const serverDebugSourceOf = (
  server: Pick<IServer, 'router' | 'services' | 'transport'>,
  options: IDebugSourceOptions
): IDebugSource => {
  const { transport } = server;

  return sourceOf({
    exposition: () => {
      return options.exposition?.();
    },
    name: options.name,
    side: 'server',
    watch: (listener) => {
      const tell = (connectionHandle: string, isOpen: boolean): void => {
        const at = server.router.clock.Date.now();

        listener({ at, connectionHandle, isOpen, kind: 'connection' });
      };
      const opened = (_: unknown, connectionHandle: string): void => {
        tell(connectionHandle, true);
      };
      const closed = (_: boolean, connectionHandle: string): void => {
        tell(connectionHandle, false);
      };
      const stop = watchLayers(server, listener);

      transport.on('connection', opened);
      transport.on('close', closed);

      return () => {
        stop();
        transport.off('connection', opened);
        transport.off('close', closed);
      };
    },
  });
};

/** A client, as a source: its calls, its envelopes and its connection's end. */
export const clientDebugSourceOf = (
  client: Pick<IClient, 'router' | 'services' | 'transport'>,
  options: IDebugSourceOptions
): IDebugSource => {
  const { transport } = client;

  return sourceOf({
    exposition: () => {
      return options.exposition?.();
    },
    name: options.name,
    side: 'client',
    watch: (listener) => {
      const closed = (): void => {
        listener({
          at: client.router.clock.Date.now(),
          connectionHandle: SERVER_CONNECTION_HANDLE,
          isOpen: false,
          kind: 'connection',
        });
      };
      const stop = watchLayers(client, listener);

      transport.on('close', closed);
      transport.on('reconnect', closed);

      return () => {
        stop();
        transport.off('close', closed);
        transport.off('reconnect', closed);
      };
    },
  });
};

/** A broker's participant, as a source: its own events, and no exposition. */
export const participantDebugSourceOf = (
  participant: Pick<IBrokerParticipant, 'clock' | 'off' | 'on'>,
  { name }: Pick<IDebugSourceOptions, 'name'>
): IDebugSource => {
  return sourceOf({
    exposition: () => {
      return undefined;
    },
    name,
    side: 'participant',
    watch: (listener) => {
      const heard = (event: IParticipantDebugEvent): void => {
        listener({ at: participant.clock.Date.now(), event, kind: 'participant' });
      };

      participant.on('debug', heard);

      return () => {
        participant.off('debug', heard);
      };
    },
  });
};
