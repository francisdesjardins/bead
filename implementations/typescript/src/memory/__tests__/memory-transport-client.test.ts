import { expect, test } from '@playwright/test';
import { createRouterClient } from '../../router/router-client';
import { createRouterServer } from '../../router/router-server';
import { CredentialScheme } from '../../envelope/constants';
import { PAYLOAD_CODECS } from '../../envelope/payloads';
import { createServiceManager } from '../../service/service-manager';
import type { IProcedure } from '../../router/types';
import { createMemoryTransportServer } from '../memory-transport-server';
import type { MemoryTransportServer } from '../../transport/server-types';
import { createTestClock, sendRefusalOf } from '../../transport/__tests__/fixtures';
import {
  CancelError,
  ConnectError,
  DisconnectError,
  ProgrammerError,
  ReadyStateError,
  ReconnectError,
} from '../../transport/errors';
import type { IClock } from '../../runtime/clock';
import { getReadyStateName, ReadyState } from '../../transport/ready-state';
import type {
  ClientAddress,
  IMemoryAcceptOptions,
  IMemoryEndLike,
  IMemoryPeerLike,
  IMemoryTransportServerLike,
  ITransportMessage,
} from '../../transport/types';
import { createMemoryTransportClient } from '../memory-transport-client';
import { dispose } from '../../transport/client-symbols';
import type { ITransportServerInternal } from '../../transport/server-types';
import type { ITransportClientInternal } from '../../transport/client-types';
import {
  closesOf,
  countsOf,
  createRefusingClock,
  type IPlayed,
  playCancelledAsItOpens,
  playCrossing,
  playFirstEnd,
  playReconnectDisposed,
  playReconnectionEnded,
  playReconnectTold,
  playUnarmedConnect,
  toldOf,
  twoTurns,
} from '../../transport/__tests__/client-plays';

// constants

/** A procedure that answers the name of its call's session. */
const whoami: IProcedure = {
  procedureId: 1,
  procedureName: 'whoami',
  serviceId: 2,
  serviceRevision: 1,
};

// helpers

/** A turn of the event loop, past what each end handed on in a later one. */
const turn = (): Promise<void> => {
  return new Promise(setImmediate);
};

/** The bytes of a message as their numbers, and what came beside them. */
const recordOf = ({ clientAddress, credential, data, port }: ITransportMessage) => {
  return {
    bytes: [...new Uint8Array(data as ArrayBuffer)],
    clientAddress,
    credential,
    port,
  };
};

/** The bytes of a message as their numbers. */
const bytesOf = ({ data }: ITransportMessage): number[] => {
  return [...new Uint8Array(data as ArrayBuffer)];
};

/**
 * A server listening, a client connected to it, and what each end heard, in order: each message as
 * {@link recordOf} writes it, and each close.
 */
const connected = async () => {
  const server: MemoryTransportServer = createMemoryTransportServer();
  const client = createMemoryTransportClient();
  const atServer: unknown[][] = [];
  const atClient: unknown[][] = [];

  server.on('message', (message, connectionHandle) => {
    atServer.push(['message', recordOf(message), connectionHandle]);
  });
  server.on('close', (...params) => {
    atServer.push(['close', ...params]);
  });
  client.on('message', (message) => {
    atClient.push(['message', recordOf(message)]);
  });
  client.on('close', (...params) => {
    atClient.push(['close', ...params]);
  });
  await server.start();
  await client.connect({ server });

  const [{ connectionHandle } = { connectionHandle: undefined }] = server.clients;

  if (connectionHandle === undefined) {
    throw new Error('the server holds no connection');
  }

  return {
    atClient,
    atServer,
    client,
    connectionHandle,
    server,
    [Symbol.asyncDispose]: async () => {
      await client[Symbol.asyncDispose]();
      await server.stop();
    },
  };
};

/** A server listening and a client of it, on `clock`, for what every transport's client does. */
const startPlayed = async (clock?: IClock): Promise<IPlayed> => {
  const server = createMemoryTransportServer();
  const client = createMemoryTransportClient({ clock });
  const counts = countsOf(server);

  await server.start();

  return {
    client,
    connect: (options) => {
      return client.connect({ ...options, server });
    },
    counts,
    pass: twoTurns,
    [Symbol.asyncDispose]: async () => {
      await client[Symbol.asyncDispose]();
      await server.stop();
    },
  };
};

/**
 * A server of the test's own, which accepts each connect once the test resolves it: each peer it
 * met, the signal its connect handed it, each accept it holds, and each close its end was told,
 * clean or not.
 */
const createHeldServer = () => {
  const accepts: { reject: (reason: Error) => void; resolve: (end: IMemoryEndLike) => void }[] = [];
  const closes: boolean[] = [];
  const peers: IMemoryPeerLike[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  const end: IMemoryEndLike = {
    close: (wasClean) => {
      closes.push(wasClean);
    },
    receive: () => {},
  };
  const server: IMemoryTransportServerLike = {
    accept: (peer, options?: IMemoryAcceptOptions) => {
      peers.push(peer);
      signals.push(options?.signal);

      return new Promise((resolve, reject) => {
        accepts.push({ reject, resolve });
      });
    },
  };

  return { accepts, closes, end, peers, server, signals };
};

// definition

test.describe('createMemoryTransportClient', () => {
  // spec 15.13
  // spec 15.15
  test('hands each envelope on whole, once and in order, in a later turn than its send', async () => {
    await using pair = await connected();
    const { atClient, atServer, client, connectionHandle, server } = pair;
    const first = new Uint8Array([1, 2, 3]);
    const second = new Uint8Array([4, 5]);
    const answer = new Uint8Array([8]);

    // a view on a larger buffer crosses as its own bytes alone
    const pooled = new Uint8Array([9, 6, 7, 9]).subarray(1, 3);

    const sends = [
      client.send({ data: first }),
      client.send({ data: second.buffer }),
      client.send({ data: pooled }),
      server.send({ data: answer }, connectionHandle),
    ];

    // nothing within the send; the sender's buffers its own once sent, both ways
    expect([atServer, atClient]).toEqual([[], []]);

    for (const bytes of [first, second, pooled, answer]) {
      bytes.fill(0);
    }

    await Promise.all(sends);
    await turn();

    expect(atServer).toEqual([
      [
        'message',
        { bytes: [1, 2, 3], clientAddress: undefined, credential: undefined, port: undefined },
        connectionHandle,
      ],
      [
        'message',
        { bytes: [4, 5], clientAddress: undefined, credential: undefined, port: undefined },
        connectionHandle,
      ],
      [
        'message',
        { bytes: [6, 7], clientAddress: undefined, credential: undefined, port: undefined },
        connectionHandle,
      ],
    ]);
    expect(atClient).toEqual([
      ['message', { bytes: [8], clientAddress: undefined, credential: undefined, port: undefined }],
    ]);

    await turn();

    expect([atServer.length, atClient.length]).toEqual([3, 1]);
  });

  // spec 15.13
  test('carries the credential a request presents beside it, and none toward its client', async () => {
    await using pair = await connected();
    const { atClient, atServer, client, connectionHandle, server } = pair;

    expect([
      client.carries('Bearer token'),
      client.carries('Basic a b'),
      client.carries(' Bearer'),
      client.carries('Bearer\n'),
      client.isSecure,
    ]).toEqual([true, true, false, false, true]);
    expect([server.carriesCredential(connectionHandle), server.isSecure(connectionHandle)]).toEqual(
      [false, true]
    );

    await client.send({ credential: 'Bearer token', data: new Uint8Array([1]) });
    await client.send({ data: new Uint8Array([2]) });
    // an empty field carries none
    await client.send({ credential: '', data: new Uint8Array([3]) });
    await expect(
      client.send({ credential: 'Bearer token ', data: new Uint8Array([4]) })
    ).rejects.toThrow('a credential holds visible ASCII, spaces and tabs alone');
    await server.send({ credential: 'Bearer back', data: new Uint8Array([5]) }, connectionHandle);
    await turn();

    expect(
      atServer.map(([, message]) => {
        return (message as { credential: unknown }).credential;
      })
    ).toEqual(['Bearer token', undefined, undefined]);
    expect(atClient).toEqual([
      ['message', { bytes: [5], clientAddress: undefined, credential: undefined, port: undefined }],
    ]);
    expect(client.isOpen()).toBe(true);

    // * through both routers: a call presenting ELSEWHERE stands for what came beside it
    const carried = 'Interop sub=ada';
    await using transport = createMemoryTransportServer();
    await using caller = createMemoryTransportClient();
    using router = createRouterServer(transport, {
      credentials: {
        verify: ({ carried: given }) => {
          return given === carried ? { data: 'ada', id: 'ada' } : undefined;
        },
      },
    });
    using routerClient = createRouterClient(caller, {
      credential: { carried, scheme: CredentialScheme.ELSEWHERE },
    });

    createServiceManager(router).getRequestResolver(whoami, { serializer: PAYLOAD_CODECS.text })(
      ({ session }, response) => {
        return response(String(session?.data));
      }
    );
    await transport.start();
    await caller.connect({ server: transport });

    await expect(
      createServiceManager(routerClient).getRequest(whoami, { serializer: PAYLOAD_CODECS.text })('')
    ).resolves.toBe('ada');
  });

  // spec 15.13
  test("tells the other end of a close in a later turn, the closer's clean", async () => {
    {
      await using pair = await connected();
      const { atClient, atServer, client, connectionHandle, server } = pair;

      const sending = client.send({ data: new Uint8Array([1]) });
      const disconnecting = client.disconnect();

      // the closer's close at once, clean; the other end's in a later turn, after what came first
      expect([atClient, atServer, client.isClosed()]).toEqual([[['close', true, false]], [], true]);

      await Promise.all([sending, disconnecting]);
      await turn();

      expect(atServer).toEqual([
        [
          'message',
          { bytes: [1], clientAddress: undefined, credential: undefined, port: undefined },
          connectionHandle,
        ],
        ['close', true, connectionHandle],
      ]);
      expect(server.clients).toEqual([]);
    }

    {
      await using pair = await connected();
      const { atClient, atServer, client, connectionHandle, server } = pair;

      const sending = server.send({ data: new Uint8Array([2]) }, connectionHandle);
      const closing = server.close(connectionHandle);

      // the closer's close in a later turn too, clean, settled once told; its client's after it
      expect([atServer, atClient, client.isOpen()]).toEqual([[], [], true]);
      expect(await Promise.all([sending, closing])).toEqual([undefined, true]);
      expect(atServer).toEqual([['close', true, connectionHandle]]);
      expect(await server.close(connectionHandle)).toBe(false);

      await turn();

      expect(atClient).toEqual([
        [
          'message',
          { bytes: [2], clientAddress: undefined, credential: undefined, port: undefined },
        ],
        ['close', false, false],
      ]);
      expect(client.isClosed()).toBe(true);
    }

    {
      await using pair = await connected();
      const { atClient, atServer, client, connectionHandle } = pair;

      // a close told unclean is told so at its server
      await client.disconnect({ isClean: false });
      await turn();

      expect([atClient, atServer]).toEqual([
        [['close', false, false]],
        [['close', false, connectionHandle]],
      ]);
    }

    {
      await using pair = await connected();
      const { atClient, atServer, client, connectionHandle } = pair;

      // dropped, as a socket is: no close at this end, and its server told of none clean
      (client as unknown as ITransportClientInternal)[dispose]();

      expect([atClient, atServer, client.isClosed()]).toEqual([[], [], true]);

      await turn();

      expect(atServer).toEqual([['close', false, connectionHandle]]);
    }
  });

  // spec 15.13
  test('hears what its server sent before the connection opened once it has, in its order', async () => {
    {
      const held = createHeldServer();
      await using client = createMemoryTransportClient();
      const heard: number[][] = [];

      client.on('message', (message) => {
        heard.push(bytesOf(message));
      });

      const connecting = client.connect({ server: held.server });

      await turn();
      held.peers[0]?.receive({ data: new Uint8Array([1]) });
      held.peers[0]?.receive({ data: new Uint8Array([2]) });
      expect(heard).toEqual([]);
      held.accepts[0]?.resolve(held.end);
      await connecting;

      expect([heard, client.isOpen()]).toEqual([[[1], [2]], true]);
    }

    {
      await using server = createMemoryTransportServer();
      await using client = createMemoryTransportClient();
      const heard: number[][] = [];

      // * sent in the turn its server draws it, before its client opened: heard once it has, in order
      server.on('connection', (...[, connectionHandle]) => {
        void server.send({ data: new Uint8Array([1]) }, connectionHandle);
        void server.send({ data: new Uint8Array([2]) }, connectionHandle);
      });
      client.on('message', (message) => {
        heard.push(bytesOf(message));
      });
      await server.start();
      await client.connect({ server });
      await turn();

      expect([heard, client.isOpen()]).toEqual([[[1], [2]], true]);
    }
  });

  // spec 15.13
  // spec 15.15
  test('fails a connect its server closed as it opened, what it sent before unheard', async () => {
    {
      const held = createHeldServer();
      await using client = createMemoryTransportClient();
      const heard: unknown[] = [];

      client.on('message', (message) => {
        heard.push(message);
      });
      client.on('close', (...params) => {
        heard.push(['close', ...params]);
      });

      const connecting = client.connect({ server: held.server });

      await turn();
      held.peers[0]?.close(false);
      held.peers[0]?.receive({ data: new Uint8Array([1]) });
      held.accepts[0]?.resolve(held.end);

      await expect(connecting).rejects.toThrow(
        new ConnectError('the in-memory transport server closed the connection as it opened')
      );
      expect([heard, client.isClosed()]).toEqual([[], true]);
    }

    {
      await using server = createMemoryTransportServer();
      await using client = createMemoryTransportClient();
      const heard: unknown[] = [];

      // * sent and closed in the turn its server draws it, before its client opened
      server.on('connection', (...[, connectionHandle]) => {
        void server.send({ data: new Uint8Array([1]) }, connectionHandle);
        void server.close(connectionHandle);
      });
      client.on('message', (message) => {
        heard.push(message);
      });
      client.on('close', (...params) => {
        heard.push(['close', ...params]);
      });
      await server.start();

      await expect(client.connect({ server })).rejects.toThrow(
        new ConnectError('the in-memory transport server closed the connection as it opened')
      );
      await turn();

      expect([heard, client.isClosed(), server.clients]).toEqual([[], true, []]);
    }
  });

  // spec 15.13
  // spec 15.15
  test('closes at once, unclean, a connection its server draws once a dispose gave up on its connect', async () => {
    {
      const held = createHeldServer();
      const client = createMemoryTransportClient();
      const heard: unknown[] = [];

      client.on('message', (message) => {
        heard.push(message);
      });

      const connecting = client.connect({ server: held.server });

      await turn();
      (client as unknown as ITransportClientInternal)[dispose]();
      await expect(connecting).rejects.toThrow(
        new ConnectError('the transport client was disposed as it connected')
      );
      expect(client.isClosed()).toBe(true);

      held.accepts[0]?.resolve(held.end);
      held.peers[0]?.receive({ data: new Uint8Array([1]) });
      await turn();

      expect([held.closes, heard]).toEqual([[false], []]);
    }

    {
      await using server = createMemoryTransportServer();
      const client = createMemoryTransportClient();
      const heard: unknown[] = [];
      const closedAtServer: boolean[] = [];

      // * its dispose in the turn its server draws the connection, before its client opened; what
      // its server sends after goes unheard
      server.on('connection', (...[, connectionHandle]) => {
        (client as unknown as ITransportClientInternal)[dispose]();
        void server.send({ data: new Uint8Array([1]) }, connectionHandle);
      });
      server.on('close', (wasClean) => {
        closedAtServer.push(wasClean);
      });
      client.on('message', (message) => {
        heard.push(message);
      });
      await server.start();

      await expect(client.connect({ server })).rejects.toThrow(
        new ConnectError('the transport client was disposed as it connected')
      );
      await turn();

      expect([client.isClosed(), closedAtServer, heard, server.clients]).toEqual([
        true,
        [false],
        [],
        [],
      ]);
    }
  });

  test('refuses a send or a disconnect unless open, and a send of what is no bytes', async () => {
    {
      await using client = createMemoryTransportClient();
      const unopened = { expected: ReadyState.OPEN, got: ReadyState.UNINITIALIZED };

      // * never connected: nothing to send on, nor to close
      await expect(client.send({ data: new Uint8Array([1]) })).rejects.toThrow(ReadyStateError);
      await expect(client.send({ data: new Uint8Array([1]) })).rejects.toMatchObject({
        ...unopened,
        message: 'the transport client is uninitialized, not open',
      });
      await expect(client.disconnect()).rejects.toThrow(ReadyStateError);
      await expect(client.disconnect()).rejects.toMatchObject({
        ...unopened,
        message: 'the transport client is uninitialized, not open',
      });
    }

    {
      await using pair = await connected();
      const { atServer, client } = pair;

      // the text judged ahead of its credential
      await expect(client.send({ credential: ' padded', data: 'text' })).rejects.toThrow(
        new ProgrammerError('an in-memory connection carries envelopes, as bytes')
      );
      await turn();

      expect([atServer, client.isOpen()]).toEqual([[], true]);

      // * closed: a send fails as a disconnection, a disconnect by its state (debugging 9.7)
      await client.disconnect();
      await expect(client.send({ data: new Uint8Array([1]) })).rejects.toThrow(
        new DisconnectError('the transport client is closed, not open')
      );
      await expect(client.disconnect()).rejects.toMatchObject({
        expected: ReadyState.OPEN,
        got: ReadyState.CLOSED,
        message: 'the transport client is closed, not open',
        name: 'ReadyStateError',
      });
    }
  });

  // debugging 9.7
  test('refuses a send by its ready state before the open and as a disconnection after it, in each state it holds', async () => {
    // * a server that holds each connect until the test draws or refuses it
    const held = createHeldServer();
    await using client = createMemoryTransportClient();
    const refusals: Awaited<ReturnType<typeof sendRefusalOf>>[] = [];

    // never connected
    refusals.push(await sendRefusalOf(client));

    // connecting, its server not yet accepting
    const connecting = client.connect({ server: held.server });

    await turn();
    refusals.push(await sendRefusalOf(client));
    held.accepts[0]?.resolve(held.end);
    await connecting;

    // open, the send going
    refusals.push(await sendRefusalOf(client));

    // closing left out: its disconnect is closing and closed within one turn
    await client.disconnect();
    refusals.push(await sendRefusalOf(client));

    // reconnecting, its attempt held by its server, then ended by its signal
    const ending = new AbortController();
    const reconnecting = client.reconnect({ signal: ending.signal });

    await turn();
    refusals.push(await sendRefusalOf(client));
    ending.abort();
    await expect(reconnecting).rejects.toBeInstanceOf(CancelError);

    // closed by a connect that started and failed: its server not started
    await using failed = createMemoryTransportClient();

    await expect(failed.connect({ server: createMemoryTransportServer() })).rejects.toBeInstanceOf(
      ConnectError
    );
    refusals.push(await sendRefusalOf(failed));

    // closed by a dispose: before any connect, as a connect is under way, during a reconnection,
    // each read as the dispose settles, then once what it interrupted ended, with no close told
    for (const phase of ['never connected', 'connecting', 'reconnecting'] as const) {
      const heldDispose = createHeldServer();
      const disposed = createMemoryTransportClient();
      let interrupted: Promise<unknown> | undefined;

      if (phase === 'reconnecting') {
        const opened = disposed.connect({ server: heldDispose.server });
        await turn();
        heldDispose.accepts.at(-1)?.resolve(heldDispose.end);
        await opened;
        interrupted = disposed.reconnect().catch((reason: unknown) => {
          return reason;
        });
        await turn();
      } else if (phase === 'connecting') {
        interrupted = disposed.connect({ server: heldDispose.server }).catch((reason: unknown) => {
          return reason;
        });
        await turn();
      }

      const closes: unknown[] = [];

      disposed.on('close', (...given) => {
        closes.push(given);
      });
      await disposed[Symbol.asyncDispose]();
      expect.soft(disposed.isClosed(), phase).toBe(true);
      refusals.push(await sendRefusalOf(disposed));

      if (interrupted !== undefined) {
        expect(await interrupted, phase).toBeInstanceOf(
          phase === 'connecting' ? ConnectError : CancelError
        );
      }
      await turn();
      expect.soft([disposed.isClosed(), closes], phase).toEqual([true, []]);
    }

    expect(refusals).toEqual([
      [
        'ReadyStateError',
        ReadyState.UNINITIALIZED,
        'the transport client is uninitialized, not open',
      ],
      ['ReadyStateError', ReadyState.CONNECTING, 'the transport client is connecting, not open'],
      'sent',
      ['DisconnectError', undefined, 'the transport client is closed, not open'],
      ['DisconnectError', undefined, 'the transport client is reconnecting, not open'],
      ['DisconnectError', undefined, 'the transport client is closed, not open'],
      ['DisconnectError', undefined, 'the transport client is closed, not open'],
      ['DisconnectError', undefined, 'the transport client is closed, not open'],
      ['DisconnectError', undefined, 'the transport client is closed, not open'],
    ]);
  });

  // spec 15.13
  test('refuses a reconnect never connected, and a connect unless closed, nothing changed', async () => {
    await using server = createMemoryTransportServer();
    await using client = createMemoryTransportClient();
    const aborted = AbortSignal.abort();

    // * never connected: nothing to connect again to
    await expect(client.reconnect()).rejects.toThrow(
      new ProgrammerError('the transport client was never connected')
    );

    // no server, which its type requires and a caller in JavaScript may still leave out
    // @ts-expect-error: an in-memory connect names the server it connects to
    await expect(client.connect()).rejects.toThrow(
      new ProgrammerError("an in-memory connect's server is an in-memory transport server")
    );
    expect(client.isUninitialized()).toBe(true);

    // its token, a signal on this side, aborted already, and a server not started: refused, the
    // first leaving its state and its target as they were
    await expect(client.connect({ server, signal: aborted })).rejects.toBeInstanceOf(CancelError);
    expect(client.isUninitialized()).toBe(true);
    await expect(client.reconnect()).rejects.toThrow(
      new ProgrammerError('the transport client was never connected')
    );
    await expect(client.connect({ server })).rejects.toThrow(
      new ConnectError('the in-memory transport server is uninitialized, not open')
    );
    expect(client.isClosed()).toBe(true);

    // open: a second connect refused, and a reconnection whose signal is aborted already leaves it
    // open
    await server.start();
    await client.connect({ server });
    await expect(client.connect({ server })).rejects.toThrow(
      new ProgrammerError('the transport client is already open')
    );
    await expect(client.reconnect({ signal: aborted })).rejects.toBeInstanceOf(CancelError);

    expect([client.isOpen(), server.clients.length]).toEqual([true, 1]);
  });

  // spec 1.4
  test('refuses a fixed delay out of bounds as reconnect is called, nothing changed', async () => {
    await using server = createMemoryTransportServer();
    await using client = createMemoryTransportClient();
    const aborted = AbortSignal.abort();
    const told: string[] = [];
    const refusalOf = (written: string): ProgrammerError => {
      return new ProgrammerError(
        `a delay is 0 for at once, or a number of milliseconds from 1 to 2147483647, not ${written}`
      );
    };

    await server.start();
    await client.connect({ server });
    client.on('reconnect', () => {
      told.push('reconnect');
    });
    client.on('close', () => {
      told.push('close');
    });

    // * refused as it is called: after its state's guards, before its signal
    for (const [delay, written] of [
      [0.4, '0.4'],
      [2 ** 31, '2147483648'],
      [Infinity, 'Infinity'],
    ] as const) {
      await expect(client.reconnect({ delay, signal: aborted }), written).rejects.toThrow(
        refusalOf(written)
      );
    }

    // nothing changed: open, its connection kept, no reconnect told and no close
    expect([client.isOpen(), server.clients.length, told]).toEqual([true, 1, []]);

    // its state's guards first: a client never connected says so
    await using never = createMemoryTransportClient();

    await expect(never.reconnect({ delay: Infinity })).rejects.toThrow(
      new ProgrammerError('the transport client was never connected')
    );
  });

  test('refuses a second connect or reconnect while one is pending', async () => {
    for (const isReconnect of [false, true]) {
      await using server = createMemoryTransportServer();
      const held = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let isHolding = !isReconnect;
      const accepting: IMemoryTransportServerLike = {
        accept: async (peer, options) => {
          if (isHolding) {
            held.resolve();
            await release.promise;
          }

          return server.accept(peer, options);
        },
      };
      await using client = createMemoryTransportClient();
      const drawn: string[] = [];
      const clientCloses: boolean[][] = [];
      const serverCloses: boolean[] = [];
      const errors: Error[] = [];
      let starts = 0;

      server.on('connection', (...[, handle]) => {
        drawn.push(handle);
      });
      server.on('close', (isClean) => {
        serverCloses.push(isClean);
      });
      server.on('error', (error) => {
        errors.push(error);
      });
      client.on('close', (...flags) => {
        clientCloses.push(flags);
      });
      client.on('error', (error) => {
        errors.push(error);
      });
      client.on('reconnect', () => {
        starts += 1;
      });
      await server.start();

      if (isReconnect) {
        await client.connect({ server: accepting });
        isHolding = true;
      }

      const pending = isReconnect
        ? client.reconnect({ maximumAttempts: 1 })
        : client.connect({ server: accepting });

      try {
        await held.promise;
        await turn();

        const state = isReconnect ? 'reconnecting' : 'connecting';

        await expect(client.connect({ server: accepting })).rejects.toThrow(
          new ProgrammerError(`the transport client is already ${state}`)
        );
        await expect(client.reconnect()).rejects.toThrow(
          new ProgrammerError(
            isReconnect
              ? 'the transport client is already reconnecting'
              : 'the transport client cannot reconnect while connecting'
          )
        );
        expect(client.isReconnecting()).toBe(isReconnect);
        expect(client.isConnecting()).toBe(!isReconnect);
        expect([starts, drawn.length, server.clients, clientCloses, serverCloses, errors]).toEqual([
          isReconnect ? 1 : 0,
          isReconnect ? 1 : 0,
          [],
          [],
          isReconnect ? [false] : [],
          [],
        ]);
      } finally {
        release.resolve();
        await pending;
      }

      await turn();
      expect(client.isOpen()).toBe(true);
      expect(server.clients).toHaveLength(1);
      expect(drawn).toHaveLength(isReconnect ? 2 : 1);
      expect(clientCloses).toEqual([]);
      await client.disconnect();
      await turn();
      expect([client.isClosed(), server.clients, clientCloses, serverCloses, errors]).toEqual([
        true,
        [],
        [[true, false]],
        isReconnect ? [false, true] : [true],
        [],
      ]);
    }
  });

  test('says whether it is open, through its connect, its reconnection and its close', async () => {
    await using server = createMemoryTransportServer();
    await using client = createMemoryTransportClient();
    await server.start();
    const reconnecting: boolean[] = [];
    client.on('reconnect', () => {
      reconnecting.push(client.isOpen());
    });

    expect(client.isOpen()).toBe(false);
    await client.connect({ server });
    expect(client.isOpen()).toBe(true);
    await client.reconnect();
    expect(client.isOpen()).toBe(true);
    expect(reconnecting).toEqual([false]);
    await client.disconnect();
    expect(client.isOpen()).toBe(false);
  });

  // spec 15.13
  test("reconnects with its last connect's options, replacing its connection without a close", async () => {
    await using server = createMemoryTransportServer();
    await using client = createMemoryTransportClient();
    const drawn: string[] = [];
    const closedAtServer: string[] = [];
    const closedAtClient: string[] = [];
    const reported: string[] = [];
    let starts = 0;

    server.on('connection', (...[, connectionHandle]) => {
      drawn.push(connectionHandle);
    });
    server.on('close', (wasClean, connectionHandle) => {
      closedAtServer.push(`${connectionHandle} ${String(wasClean)}`);
    });
    client.on('close', (isClean, isQuick) => {
      closedAtClient.push(`${String(isClean)} ${String(isQuick)}`);
    });
    client.on('error', (error) => {
      reported.push(error.message);
    });

    // * each listener of its start told, the one that throws reported, and the reconnection goes on
    client.on('reconnect', () => {
      starts += 1;
    });
    client.on('reconnect', () => {
      throw new Error('a listener broke');
    });

    await server.start();
    await client.connect({
      clientAddress: { address: '10.0.0.1', kind: 'ip' },
      port: 4_000,
      server,
    });
    await client.reconnect();
    await turn();

    expect([client.isOpen(), drawn, closedAtServer, closedAtClient, starts, reported]).toEqual([
      true,
      ['type=MEMORY;ip=10.0.0.1;ordinal=1', 'type=MEMORY;ip=10.0.0.1;ordinal=2'],
      ['type=MEMORY;ip=10.0.0.1;ordinal=1 false'],
      [],
      1,
      ['a listener broke'],
    ]);

    // its server gone: each attempt refused, until they run out, CLOSED with no close of its own
    await server.stop();
    await turn();
    expect(closedAtClient).toEqual(['false false']);

    const gaveUp = await client.reconnect({ maximumAttempts: 1 }).then(
      () => {
        throw new Error('the reconnection was taken');
      },
      (reason: unknown) => {
        return reason;
      }
    );

    expect(gaveUp).toBeInstanceOf(ReconnectError);
    expect((gaveUp as ReconnectError).cause).toBeInstanceOf(ConnectError);
    expect([client.isClosed(), closedAtClient.length]).toEqual([true, 1]);
  });

  test('cancels a reconnection before its first attempt when its start listener cancels', async () => {
    await using pair = await connected();
    const { atClient, atServer, client, connectionHandle, server } = pair;
    const cancelling = new AbortController();
    const reason = new Error('the caller cancels at the start');
    const drawn: string[] = [];
    const errors: Error[] = [];
    let starts = 0;

    server.on('connection', (...[, handle]) => {
      drawn.push(handle);
    });
    server.on('error', (error) => {
      errors.push(error);
    });
    client.on('error', (error) => {
      errors.push(error);
    });
    client.on('reconnect', () => {
      starts += 1;
      cancelling.abort(reason);
    });

    const cancelled: unknown = await client
      .reconnect({ maximumAttempts: 1, signal: cancelling.signal })
      .catch((error: unknown) => {
        return error;
      });

    await turn();
    expect(cancelled).toBeInstanceOf(CancelError);
    expect(cancelled).toMatchObject({ cause: reason, message: 'the reconnection was cancelled' });
    expect([starts, client.isClosed(), server.clients, drawn, atClient, atServer, errors]).toEqual([
      1,
      true,
      [],
      [],
      [],
      [['close', false, connectionHandle]],
      [],
    ]);
  });

  // spec 15.13
  test('closes a successful last attempt when its reconnection is cancelled after it opens', async () => {
    for (const closedBeforeCancel of [false, true]) {
      await using server = createMemoryTransportServer();
      await using client = createMemoryTransportClient();
      const cancelling = new AbortController();
      const closedAtClient: [boolean, boolean][] = [];
      const closedAtServer: boolean[] = [];
      const errors: Error[] = [];
      const sent: Promise<void>[] = [];
      const closing: Promise<void>[] = [];
      let opened = 0;

      await server.start();
      await client.connect({ server });
      client.on('close', (isClean, isQuick) => {
        closedAtClient.push([isClean, isQuick]);
      });
      server.on('close', (isClean) => {
        closedAtServer.push(isClean);
      });
      client.on('error', (reason) => {
        errors.push(reason);
      });
      server.on('error', (reason) => {
        errors.push(reason);
      });

      // ! an early message is delivered after Open, within the successful connect's own turn
      server.on('connection', (...[, connectionHandle]) => {
        sent.push(server.send({ data: Uint8Array.of(8) }, connectionHandle));
      });
      client.on('message', ({ data }) => {
        expect([...new Uint8Array(data as ArrayBuffer)]).toEqual([8]);
        expect(client.isOpen()).toBe(true);
        opened += 1;

        if (closedBeforeCancel) {
          closing.push(client.disconnect());
          expect(client.isClosed()).toBe(true);
        }

        cancelling.abort();
      });
      const cancelled: unknown = await client
        .reconnect({ signal: cancelling.signal, maximumAttempts: 1 })
        .catch((reason: unknown) => {
          return reason;
        });
      await Promise.all([...sent, ...closing]);
      await turn();

      expect(cancelled).toBeInstanceOf(CancelError);
      expect(cancelled).toHaveProperty('message', 'the reconnection was cancelled');
      expect((cancelled as CancelError).cause).toBe(cancelling.signal.reason);
      expect(opened).toBe(1);
      expect(client.isClosed()).toBe(true);
      expect(client.socket).toBeNull();
      expect(closedAtClient).toEqual([[true, false]]);
      expect(closedAtServer).toEqual([false, true]);
      expect(server.clients).toEqual([]);
      expect(errors).toEqual([]);
    }
  });

  test('closes what its last attempt opened as its reconnection was cancelled', async () => {
    await using server = createMemoryTransportServer();
    await using client = createMemoryTransportClient();
    const cancelling = new AbortController();
    const closedAtClient: string[] = [];
    const closedAtServer: boolean[] = [];

    await server.start();
    await client.connect({ server });
    client.on('close', (isClean, isQuick) => {
      closedAtClient.push(`${String(isClean)} ${String(isQuick)}`);
    });
    server.on('close', (wasClean) => {
      closedAtServer.push(wasClean);
    });

    // * the reconnection cancelled in the very turn its server draws the connection: the cancel
    // holds until its attempt's connect settles, which fails, what was drawn closed unclean and no
    // close told here
    server.on('connection', () => {
      cancelling.abort();
    });

    const cancelled = await client
      .reconnect({ signal: cancelling.signal })
      .catch((error: unknown) => {
        return error;
      });

    await turn();

    // * worded as the C# side words it, the reason its signal was aborted with its cause
    expect(cancelled).toBeInstanceOf(CancelError);
    expect(cancelled).toHaveProperty('message', 'the reconnection was cancelled');
    expect((cancelled as CancelError).cause).toBe(cancelling.signal.reason);
    expect([client.isClosed(), closedAtClient, closedAtServer, server.clients]).toEqual([
      true,
      [],
      [false, false],
      [],
    ]);
  });

  // spec 15.13
  // spec 15.15
  test('gives up a connect its dispose, its token or its clock ends before its server drew it', async () => {
    // * a server that holds each connect, as a peer that never answers; its token, on this side,
    // the connect's signal
    const held = createHeldServer();
    const clock = createTestClock();

    // its clock past its timeout
    {
      await using timed = createMemoryTransportClient({ clock });
      const timing = timed.connect({ server: held.server, timeout: 1_000 });
      const timedOut = expect(timing).rejects.toMatchObject({
        message: 'timed out after 1000ms',
        name: 'TimeoutError',
      });

      await turn();
      expect(held.peers).toHaveLength(1);
      await clock.tickAsync(1_000);
      await timedOut;
      expect(timed.isClosed()).toBe(true);
    }

    // its token cancelled
    {
      await using asked = createMemoryTransportClient();
      const cancelling = new AbortController();
      const asking = asked.connect({ server: held.server, signal: cancelling.signal });

      await turn();
      expect(held.peers).toHaveLength(2);
      cancelling.abort();
      await expect(asking).rejects.toBeInstanceOf(CancelError);
      expect(asked.isClosed()).toBe(true);
    }

    // its dispose
    {
      const disposed = createMemoryTransportClient();
      const disposing = disposed.connect({ server: held.server });

      await turn();
      expect(held.peers).toHaveLength(3);
      await disposed[Symbol.asyncDispose]();
      await expect(disposing).rejects.toThrow(
        new ConnectError('the transport client was disposed as it connected')
      );
      expect(disposed.isClosed()).toBe(true);
    }

    // each connect its server held told it was given up, so none is drawn for it
    expect(
      held.signals.map((signal) => {
        return signal?.aborted;
      })
    ).toEqual([true, true, true]);
  });

  // spec 15.13
  test('hears nothing once it let go of its connection, and tells one close at each end', async () => {
    await using pair = await connected();
    const { atClient, atServer, client, connectionHandle, server } = pair;

    // * its server sends and ends it as its client closes it, in one turn: none of it heard, one
    // close told at each end
    const sending = server.send({ data: new Uint8Array([8]) }, connectionHandle);
    const ending = server.close(connectionHandle);

    await client.disconnect();

    expect(await Promise.all([sending, ending])).toEqual([undefined, true]);

    await turn();

    expect([atClient, atServer]).toEqual([
      [['close', true, false]],
      [['close', true, connectionHandle]],
    ]);
  });
});

// spec 15.15
test("refuses what a connect is given in 15.15's order, the first that fails", async () => {
  const server = createMemoryTransportServer();
  const other = createMemoryTransportServer();
  const signal = AbortSignal.abort();
  const none = undefined as unknown as IMemoryTransportServerLike;
  const unnameable = { kind: 'broker', participantId: 'a b', transportType: 'MQTT' } as const;

  await Promise.all([server.start(), other.start()]);

  for (const [given, refusal] of [
    // its dispose before its timeout
    [
      { clientAddress: unnameable, port: 65_536, server: none, signal, timeout: 0 },
      'the transport client is disposed',
    ],
    // its timeout before its server
    [
      { clientAddress: unnameable, port: 65_536, server: none, signal, timeout: 0 },
      "a connect's timeout is a number of milliseconds from 1 to 2147483647, or Infinity for never, not 0",
    ],
    // its server before its client's address
    [
      { clientAddress: unnameable, port: 65_536, server: none, signal },
      "an in-memory connect's server is an in-memory transport server",
    ],
    // its client's address before its port
    [
      { clientAddress: unnameable, port: 65_536, server: other, signal },
      "an in-memory connect's client address is visible ASCII but ';', at least one character",
    ],
    // one that JavaScript may give: no object, or one of no form
    ...[null, '192.0.2.7', { address: '192.0.2.7' }, { kind: 'ip' }].map((given) => {
      return [
        { clientAddress: given as unknown as ClientAddress, server: other, signal },
        "an in-memory connect's client address is visible ASCII but ';', at least one character",
      ] as const;
    }),
    // its port before its state
    [
      { port: 65_536, server: other, signal },
      "an in-memory connect's port is a whole number from 0 to 65535",
    ],
    // its state before its signal
    [{ server: other, signal }, 'the transport client is already open'],
  ] as const) {
    const client = createMemoryTransportClient();

    await client.connect({ server });

    if (refusal === 'the transport client is disposed') {
      await client[Symbol.asyncDispose]();
    }

    await expect(client.connect(given), refusal).rejects.toThrow(new ProgrammerError(refusal));
    await client[Symbol.asyncDispose]();
  }

  // * its signal, on a client that connected before: its state and its kept target as they were
  await using client = createMemoryTransportClient();

  await client.connect({ server });
  await client.disconnect();
  await turn();
  await expect(client.connect({ server: other, signal })).rejects.toBeInstanceOf(CancelError);
  expect(client.isClosed()).toBe(true);
  await client.reconnect({ delay: 1 });
  expect([server.clients.length, other.clients.length]).toEqual([1, 0]);
  await Promise.all([server.stop(), other.stop()]);
});

test('refuses a second reconnection leaving the first alone', async () => {
  const clock = createTestClock();
  await using server = createMemoryTransportServer();
  await using client = createMemoryTransportClient({ clock });

  await expect(client.connect({ server })).rejects.toBeInstanceOf(ConnectError);

  const first = client.reconnect({ delay: 1_000, maximumAttempts: 2 });
  const failed = expect(first).rejects.toBeInstanceOf(ReconnectError);

  await turn();
  expect(clock.countTimers()).toBe(1);
  await expect(client.reconnect()).rejects.toThrow(
    new ProgrammerError('the transport client is already reconnecting')
  );
  expect(client.isReconnecting()).toBe(true);
  await clock.tickAsync(1_000);
  await failed;
  expect(client.isClosed()).toBe(true);
  expect(clock.countTimers()).toBe(0);
});

// spec 15.15
test('tells reconnect once its client is reconnecting: a send, a disconnect, a connect and a second reconnect its listener asks are refused, and no close is told', async () => {
  await playReconnectTold(startPlayed);
});

test('a dispose made by a listener of reconnect leaves its client closed, the reconnection cancelled', async () => {
  await playReconnectDisposed(startPlayed);
});

test('closes what the last attempt of a reconnection opened as it was ended, and nothing its client opened since', async () => {
  await playReconnectionEnded(startPlayed);

  // * within the attempt's own turn: a listener of its first message closes it, cancels the
  // reconnection and connects again, then keeps the thread for 5 ms
  for (let round = 0; round < 50; round += 1) {
    await using server = createMemoryTransportServer();
    await using client = createMemoryTransportClient();
    const cancelling = new AbortController();
    const heard = Promise.withResolvers<number[]>();
    const closes: unknown[] = [];
    let connecting: Promise<void> | undefined;

    await server.start();
    await client.connect({ server });
    server.once('connection', (...[, connectionHandle]) => {
      void server.send({ data: Uint8Array.of(8) }, connectionHandle);
    });
    server.on('message', (message) => {
      heard.resolve(bytesOf(message));
    });
    client.on('close', (...given) => {
      closes.push(given);
    });
    client.once('message', () => {
      void client.disconnect();
      cancelling.abort();
      connecting = client.connect({ server });

      const began = performance.now();

      while (performance.now() - began < 5) {
        /* it works */
      }
    });

    expect(await toldOf(client.reconnect({ signal: cancelling.signal }))).toEqual([
      'CancelError',
      'the reconnection was cancelled',
    ]);
    await connecting;
    expect([round, client.isOpen(), closes]).toEqual([round, true, [[true, false]]]);
    await client.send({ data: Uint8Array.of(7) });
    expect(await heard.promise).toEqual([7]);
  }
});

test('fails a connect whose timeout its clock cannot arm, its client closed, its server never reached', async () => {
  await playUnarmedConnect(startPlayed);
});

test('fails a connect by the first of its ends to come, cancelled, disposed or timed out', async () => {
  await playFirstEnd(startPlayed);
});

test('ends a reconnection at the attempt whose timeout its clock cannot arm, whatever its delay', async () => {
  for (const delay of [0, 1_000]) {
    const { clock, reason, refusing } = createRefusingClock();
    const tapped: number[] = [];

    refusing.isRefusing = false;
    await using played = await startPlayed(clock);
    const { client, counts } = played;

    await played.connect();
    await client.disconnect();
    refusing.isRefusing = true;
    await expect(
      client.reconnect({
        delay,
        tap: (wait) => {
          tapped.push(wait);
        },
      })
    ).rejects.toMatchObject({ cause: reason, message: reason.message, name: 'ProgrammerError' });
    expect([delay, refusing.asked, tapped, client.isClosed(), counts.drawn]).toEqual([
      delay,
      1,
      [],
      true,
      1,
    ]);
    refusing.isRefusing = false;
  }
});

test('keeps the refusal a connect already read when its client is disposed after it', async () => {
  const held = createHeldServer();
  const client = createMemoryTransportClient();
  const closes = closesOf(client);
  const connecting = client.connect({ server: held.server });
  const refusal = new ConnectError('the server holds its most connections');

  held.accepts[0]?.reject(refusal);
  // the refusal read, its connect not settled yet
  await Promise.resolve();
  expect(client.isConnecting()).toBe(true);
  await Promise.all([expect(connecting).rejects.toBe(refusal), client[Symbol.asyncDispose]()]);
  await twoTurns();
  expect([client.isClosed(), closes, held.closes]).toEqual([true, [], []]);
});

const crossing = (server: MemoryTransportServer) => {
  const client = createMemoryTransportClient();
  const heard: boolean[] = [];
  let draws = 0;
  const hear = (wasClean: boolean): void => {
    heard.push(wasClean);
  };

  (server as ITransportServerInternal & MemoryTransportServer).removeAllListeners('close');
  (server as ITransportServerInternal & MemoryTransportServer).removeAllListeners('connection');
  server.on('close', hear);
  server.on('connection', () => {
    draws += 1;
  });

  return Promise.resolve({
    // its server draws it by itself, in a microtask
    answer: () => {},
    clean: [true],
    cancelled: [false],
    isDrawn: () => {
      return draws > 0;
    },
    client,
    connect: (signal?: AbortSignal) => {
      return client.connect({ server, signal });
    },
    heard: () => {
      return heard;
    },
  });
};

test('a dispose as its connect opens leaves no connection open behind it', async () => {
  await using server = createMemoryTransportServer();

  await server.start();
  await playCrossing(() => {
    return crossing(server);
  });
});

test('fails a connect cancelled as it opens, its client closed, and never opens past its cancel', async () => {
  await using server = createMemoryTransportServer();

  await server.start();
  await playCancelledAsItOpens(() => {
    return crossing(server);
  });

  for (const end of ['cancel', 'dispose', 'server'] as const) {
    for (let depth = 0; depth <= 4; depth += 1) {
      await using server = createMemoryTransportServer();
      await using client = createMemoryTransportClient();
      const giving = new AbortController();
      const ended = Promise.withResolvers<void>();
      const cause = new Error('let go');

      server.on('connection', (...[, handle]) => {
        void server.close(handle);
      });
      const ending = async (): Promise<void> => {
        for (let hop = 0; hop < depth; hop += 1) {
          await Promise.resolve();
        }
        if (end === 'cancel') {
          giving.abort(cause);
        } else if (end === 'dispose') {
          await client[Symbol.asyncDispose]();
        }
        ended.resolve();
      };
      server.on('close', () => {
        void ending();
      });

      await server.start();
      const failed = await client
        .connect({ server, signal: giving.signal })
        .catch((reason: unknown) => {
          return reason;
        });

      await ended.promise;
      expect(client.isClosed()).toBe(true);
      if (end === 'cancel') {
        expect(failed).toMatchObject({
          name: 'CancelError',
          message: 'the connect was cancelled',
          cause,
        });
      } else {
        expect(failed).toMatchObject({
          name: 'ConnectError',
          message:
            end === 'dispose'
              ? 'the transport client was disposed as it connected'
              : 'the in-memory transport server closed the connection as it opened',
        });
      }
    }
  }
});

// decision 0063
test('reads closed as its server hears its close, never closing', async () => {
  await using played = await connected();
  const { client, server } = played;
  const states: string[] = [];
  const heard = Promise.withResolvers<void>();

  server.on('close', () => {
    states.push(getReadyStateName(client));
    heard.resolve();
  });
  client.on('close', () => {
    states.push(getReadyStateName(client));
  });

  const disconnecting = client.disconnect();

  states.push(getReadyStateName(client));
  await Promise.all([disconnecting, heard.promise]);
  states.push(getReadyStateName(client));
  expect(states).toEqual(['closed', 'closed', 'closed', 'closed']);
});
