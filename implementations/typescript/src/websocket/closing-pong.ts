// ── WebSocket closing pong ────────────────────────────────────────────────────

// dependencies

import { ReadyState } from '../transport/ready-state';

/** The raw socket methods that send a pong while `ws` is closing. */
export interface IClosingPongSocket {
  readonly writable?: boolean | undefined;
  readonly writableNeedDrain?: boolean | undefined;
  once?(event: 'drain', listener: () => void): unknown;
  write?(frame: Uint8Array): unknown;
}

interface IClosingPongOptions {
  readonly raw: IClosingPongSocket | undefined;
  readonly masks: boolean;
  readonly hasFailed?: (() => boolean) | undefined;
}

/** Answers a ping that `ws` reads in CLOSING (spec 15.3). */
export const closingPongOf = (
  socket: { readonly readyState: number },
  { raw, masks, hasFailed }: IClosingPongOptions
): ((payload: Uint8Array) => void) => {
  let owed: Uint8Array | undefined;
  let waiting = false;

  const write = (payload: Uint8Array): void => {
    if (raw?.writable !== true || hasFailed?.() === true) {
      return;
    }

    const maskBytes = masks ? 4 : 0;
    const frame = new Uint8Array(2 + maskBytes + payload.length);
    frame[0] = 0x8a;
    frame[1] = payload.length | (masks ? 0x80 : 0);
    frame.set(payload, 2 + maskBytes);
    if (masks) {
      const mask = crypto.getRandomValues(frame.subarray(2, 6));
      for (const [index, byte] of payload.entries()) {
        frame[6 + index] = byte ^ (mask[index % mask.length] ?? 0);
      }
    }

    raw.write?.(frame);
  };

  return (payload) => {
    // ! ws answers pings in OPEN itself. If it starts answering in CLOSING, this writes a second pong.
    if (
      socket.readyState !== ReadyState.CLOSING ||
      raw?.writable !== true ||
      hasFailed?.() === true
    ) {
      return;
    }

    if (raw.writableNeedDrain !== true || raw.once === undefined) {
      write(payload);
      return;
    }

    owed = payload.slice();
    if (waiting) {
      return;
    }

    waiting = true;
    // ! Node emits drain before write callbacks, including the close callback that ends the socket.
    raw.once('drain', () => {
      waiting = false;
      const latest = owed;
      owed = undefined;

      if (latest !== undefined) {
        write(latest);
      }
    });
  };
};
