// ── Slow relay ────────────────────────────────────────────────────────────────

// dependencies

import { once } from 'node:events';
import { type AddressInfo, createConnection, createServer, type Socket } from 'node:net';

// interfaces

/** A relay to a server that reads what it writes slowly: its port, and what lets it read freely. */
export interface ISlowRelay extends AsyncDisposable {
  readonly port: number;
  /** From now on, reads as fast as its server writes. */
  free(): void;
  /** From now on, reads nothing of what its server writes. */
  hold(): void;
}

// constants

// how often it reads its share of a second
const READ_MILLISECONDS = 50;

// definition

/**
 * A relay on 127.0.0.1 to `port` which reads what its server writes at `bytesPerSecond` until it is
 * freed: the socket of a client that reads all along, and slowly.
 */
export const createSlowRelay = async (
  port: number,
  { bytesPerSecond }: { bytesPerSecond: number }
): Promise<ISlowRelay> => {
  const share = Math.floor((bytesPerSecond * READ_MILLISECONDS) / 1_000);
  const sockets = new Set<Socket>();
  const timers = new Set<ReturnType<typeof setInterval>>();
  const freeing = new Set<() => void>();
  const relay = createServer((inward) => {
    const outward = createConnection({ host: '127.0.0.1', port });
    const reading = setInterval(() => {
      const chunk = (outward.read(Math.min(share, outward.readableLength)) ?? undefined) as
        | Buffer
        | undefined;

      if (chunk !== undefined) {
        inward.write(chunk);
      }
    }, READ_MILLISECONDS);
    const end = (): void => {
      clearInterval(reading);
      inward.destroy();
      outward.destroy();
    };

    timers.add(reading);
    freeing.add(() => {
      clearInterval(reading);
      outward.pipe(inward);
    });
    inward.pipe(outward);

    for (const socket of [inward, outward]) {
      sockets.add(socket);
      socket.on('error', end);
      socket.on('close', end);
    }
  });

  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');

  return {
    port: (relay.address() as AddressInfo).port,
    hold: () => {
      for (const timer of timers) {
        clearInterval(timer);
      }
    },
    free: () => {
      for (const free of freeing) {
        free();
      }
    },
    [Symbol.asyncDispose]: async () => {
      for (const timer of timers) {
        clearInterval(timer);
      }

      for (const socket of sockets) {
        socket.destroy();
      }

      relay.close();
      await once(relay, 'close');
    },
  };
};
