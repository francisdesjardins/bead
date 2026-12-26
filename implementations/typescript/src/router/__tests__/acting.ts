import type { IClientTransportLike } from '../../client-types';
import type { IServerTransportLike } from '../../server-types';
import type {
  ITransportServerConnection,
  TransportServerConnectionHandle,
} from '../../transport/server-types';
import type { IClock } from '../../runtime/clock';
import { createEmitter } from '../../runtime/emitter';
import type {
  Data,
  EmitterEventMap,
  EmitterListener,
  ITransportMessage,
} from '../../transport/types';
import { createTestClock } from '../../transport/__tests__/fixtures';
import { EnvelopeKind } from '../../envelope/constants';
import type { CallId, IProcedure, IRouterRequest } from '../types';
import { envelopeOf } from './fixtures';

// A transport of each side that acts as its test tells it, on a clock whose clearing throws from the
// point its test chooses: what the dispose of a server, of a client and of their routers meets of its
// application's.

// constants

/** What a transport throws as a listener is taken off it. */
export const ITS_OWN = 'its own';

/** What it throws from the second time on. */
export const NEXT_ONE = 'the next one';

/** What the clock throws as it is asked to clear a timer. */
export const UNCLEARED = 'the clock would not clear';

/** What a call the dispose found waiting fails with. */
export const UNANSWERED = 'the router was disposed before the answer';

/** What a call nothing of went fails with. */
export const UNSENT = 'the router was disposed';

const HOUR = 3_600_000;
const PATIENCE = 3_000;

/** The procedure a client asks its server for. */
export const ECHO: IProcedure = Object.freeze({
  procedureId: 2,
  procedureName: 'echo',
  serviceId: 1,
  serviceRevision: 1,
});

/** The command a server asks its client for. */
export const REFRESH: IProcedure = Object.freeze({
  procedureId: 9,
  procedureKind: 'command',
  procedureName: 'refresh',
  serviceId: 1,
  serviceRevision: 1,
});

// helpers

const createActing = <E extends EmitterEventMap<E>>() => {
  const clock = createTestClock();
  const emitter = createEmitter<E>();
  const control = {
    /** How many times its dispose, or its stop, was asked. */
    asked: 0,
    /** What its dispose, or its stop, waits on. */
    ending: undefined as (() => Promise<void>) | undefined,
    pausing: undefined as (() => void) | undefined,
    /** Each event a listener was to be taken off, in order. */
    removals: [] as (keyof E)[],
    removing: undefined as (() => void) | undefined,
    resuming: undefined as (() => void) | undefined,
    sent: 0,
    /** How many more timers the clock refuses to clear. */
    uncleared: 0,
  };
  const beneath: IClock = clock;
  const acting: IClock = {
    get Date() {
      return beneath.Date;
    },
    get performance() {
      return beneath.performance;
    },
    clearInterval: (timer) => {
      beneath.clearInterval(timer);
    },
    clearTimeout: (timer) => {
      if (timer !== undefined && control.uncleared > 0) {
        control.uncleared -= 1;

        throw new Error(UNCLEARED);
      }

      beneath.clearTimeout(timer);
    },
    setInterval: (callback, delay) => {
      return beneath.setInterval(callback, delay);
    },
    setTimeout: (callback, delay) => {
      return beneath.setTimeout(callback, delay);
    },
  };

  return {
    clock,
    control,
    emitter,

    /** How many listeners each of `events` has, those with none left out. */
    listeners: (events: readonly (keyof E)[]) => {
      return events.flatMap((event) => {
        const count = emitter.listenerCount(event);

        return count === 0 ? [] : [[event, count]];
      });
    },
    /** Throws as a listener is taken off it, each time or `times` alone: {@link ITS_OWN}, then {@link NEXT_ONE}. */
    refuse: (times = Infinity) => {
      let thrown = 0;

      control.removing = () => {
        if (thrown < times) {
          thrown += 1;

          throw new Error(thrown === 1 ? ITS_OWN : NEXT_ONE);
        }
      };
    },
    /** What its transport is made of, whichever side it is on. */
    shared: {
      clock: acting,
      off: <K extends keyof E>(event: K, listener: EmitterListener<E[K]>) => {
        control.removals.push(event);
        control.removing?.();
        emitter.off(event, listener);
      },
      on: <K extends keyof E>(event: K, listener: EmitterListener<E[K]>) => {
        emitter.on(event, listener);
      },
      pause: () => {
        control.pausing?.();
      },
      resume: () => {
        control.resuming?.();
      },
      send: () => {
        control.sent += 1;

        return Promise.resolve();
      },
      [Symbol.asyncDispose]: async () => {
        control.asked += 1;
        await control.ending?.();
      },
    },
  };
};

// definition

/** A server's transport that acts as its test tells it, `closed` holding what it was asked to close. */
export const createActingServer = () => {
  const { emitter, listeners, shared, ...acting } = createActing<{
    close: [wasClean: boolean, connectionHandle: TransportServerConnectionHandle];
    connection: [
      connection: ITransportServerConnection,
      connectionHandle: TransportServerConnectionHandle,
    ];
    listen: [isHeld: boolean, connectionHandle: TransportServerConnectionHandle];
    message: [message: ITransportMessage, connectionHandle: TransportServerConnectionHandle];
  }>();
  const closed: TransportServerConnectionHandle[] = [];
  const transport: AsyncDisposable & IServerTransportLike = {
    ...shared,
    close: (connectionHandle) => {
      closed.push(connectionHandle);

      return Promise.resolve(true);
    },
    stop: shared[Symbol.asyncDispose],
  };

  return {
    ...acting,
    closed,
    transport,

    close: (connectionHandle: TransportServerConnectionHandle) => {
      emitter.emit('close', false, connectionHandle);
    },
    deliver: (data: Data, connectionHandle: TransportServerConnectionHandle) => {
      emitter.emit('message', { data }, connectionHandle);
    },
    listen: (connectionHandle: TransportServerConnectionHandle, isHeld: boolean) => {
      emitter.emit('listen', isHeld, connectionHandle);
    },
    listeners: () => {
      return listeners(['close', 'connection', 'listen', 'message']);
    },
    open: (connectionHandle: TransportServerConnectionHandle) => {
      emitter.emit('connection', { request: {}, socket: {} }, connectionHandle);
    },
  };
};

/** A client's transport that acts as its test tells it. */
export const createActingClient = () => {
  const { emitter, listeners, shared, ...acting } = createActing<{
    close: [wasClean: boolean, wasQuick: boolean];
    message: [message: ITransportMessage];
    reconnect: [];
  }>();
  const settled = (): Promise<void> => {
    return Promise.resolve();
  };
  const transport: IClientTransportLike = {
    ...shared,
    isOpen: () => {
      return true;
    },
    isClosing: () => {
      return false;
    },
    connect: settled,
    disconnect: settled,
    reconnect: settled,
  };

  return {
    ...acting,
    transport,

    close: () => {
      emitter.emit('close', false, false);
    },
    deliver: (data: Data) => {
      emitter.emit('message', { data });
    },
    listeners: () => {
      return listeners(['close', 'message', 'reconnect']);
    },
  };
};

/** A request of `procedure`, the echo's when none is given, as its bytes. */
export const requestOf = (
  callId: number,
  { opensSubscription, procedure = ECHO }: { opensSubscription?: true; procedure?: IProcedure } = {}
): Uint8Array => {
  return envelopeOf({
    header: {
      callId,
      kind: EnvelopeKind.REQUEST,
      opensSubscription,
      procedureId: procedure.procedureId,
      serviceId: procedure.serviceId,
    },
    kind: EnvelopeKind.REQUEST,
    payload: Uint8Array.of(1),
  });
};

/** The answer of a call, as its bytes. */
export const resultOf = (callId: number): Uint8Array => {
  return envelopeOf({
    header: { callId, kind: EnvelopeKind.RESULT },
    kind: EnvelopeKind.RESULT,
    payload: Uint8Array.of(1),
  });
};

/** How a promise settled: `settled`, or its failure's words; `never`, past three seconds. */
export const outcomeOf = async (promise: Promise<unknown> | undefined): Promise<string> => {
  const late = Promise.withResolvers<string>();
  const timer = setTimeout(() => {
    late.resolve('never');
  }, PATIENCE);

  try {
    return await Promise.race([
      Promise.resolve(promise).then(
        () => {
          return 'settled';
        },
        (reason: unknown) => {
          return (reason as Error).message;
        }
      ),
      late.promise,
    ]);
  } finally {
    clearTimeout(timer);
  }
};

/** What `act` throws, its words, or `returned`. */
export const thrownBy = (act: () => void): string => {
  try {
    act();

    return 'returned';
  } catch (reason) {
    return (reason as Error).message;
  }
};

/** A call of `procedure` through a router of either side, its id told to `ids`: how it settles. */
export const callOf = (
  router: { request: (payload: Uint8Array, request: IRouterRequest) => Promise<unknown> },
  {
    connectionHandle,
    ids = [],
    timeout = HOUR,
  }: {
    connectionHandle?: TransportServerConnectionHandle;
    ids?: CallId[];
    timeout?: number;
  } = {}
): Promise<string> => {
  return outcomeOf(
    router.request(new Uint8Array(1), {
      onCallId: (callId) => {
        ids.push(callId);
      },
      options: { connectionHandle, timeout },
      procedure: connectionHandle === undefined ? ECHO : REFRESH,
    })
  );
};

/** What a router's `error` hears from here: each failure's words, and the connection it names. */
export const heardBy = (router: {
  on: (event: 'error', listener: (error: Error, connectionHandle?: string) => void) => unknown;
}): [message: string, connectionHandle: string | undefined][] => {
  const heard: [string, string | undefined][] = [];

  router.on('error', (error, connectionHandle) => {
    heard.push([error.message, connectionHandle]);
  });

  return heard;
};
