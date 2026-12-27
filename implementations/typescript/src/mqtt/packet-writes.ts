// ── MQTT packet writes ────────────────────────────────────────────────────────

// interfaces

/** What a Node `Writable` hands its own writes. */
type Written = (error?: Error | null) => void;

/** A chunk its library wrote, as a `Writable` keeps it. */
interface IWrittenChunk {
  chunk: Uint8Array | string;
  encoding: BufferEncoding;
}

/** A stream whose writes go through its own `_write` and `_writev`, as a Node `Writable`'s do. */
export interface IWatchedStream {
  readonly writableLength: number;
  readonly writableObjectMode?: boolean | undefined;
  // oxlint-disable-next-line max-params, bead/options-last -- Node's own method, whatever it takes
  _write(chunk: Uint8Array | string, encoding: BufferEncoding, callback: Written): void;
  _writev?: ((chunks: IWrittenChunk[], callback: Written) => void) | null | undefined;
}

/** What a link's stream wrote. */
export interface IPacketWrites {
  /**
   * Tells the packet its library is about to write: its first byte is the next one asked. It goes in
   * a write of its own, begun once the one before it is written.
   */
  begin: () => void;
  /** Calls `written` once every byte asked so far is written, or never where its stream ends first. */
  onceWritten: (written: () => void) => void;
}

// helpers

const isFailure = (error: Error | null | undefined): error is Error => {
  return error !== null && error !== undefined;
};

// definition

/**
 * `stream`, its writes told as each ends. A `Writable` hands on at once all that waits behind a
 * write, and tells the end of it alone. Each packet told by `begin` goes in a write of its own, so
 * that at its stream's end one packet at most may have gone in part.
 */
export const watchWrites = (stream: IWatchedStream): IPacketWrites => {
  const write = stream._write.bind(stream);
  const writev = stream._writev?.bind(stream);
  // * counted as `writableLength` counts: a string by its characters, a chunk as 1 in object mode
  const lengthOf = (chunk: Uint8Array | string): number => {
    return stream.writableObjectMode === true ? 1 : chunk.length;
  };
  // where each packet told and not begun to be written starts, and what waits for a write's end
  const starts = new Set<number>();
  const waiting = new Map<number, (() => void)[]>();
  // what its stream was told written, which `writableLength` no longer counts
  let told = 0;

  const asked = (): number => {
    return told + stream.writableLength;
  };
  // ! before its stream is called back, which begins the write behind this one at once
  const wrote = (through: number): void => {
    for (const [position, calls] of waiting) {
      if (position > through) {
        break;
      }

      waiting.delete(position);

      for (const written of calls) {
        written();
      }
    }
  };
  // * the chunks from `from` to the next packet's start, and where they end
  const nextOf = (
    chunks: readonly IWrittenChunk[],
    { at, from }: { at: number; from: number }
  ): { through: number; to: number } => {
    let through = at;
    let to = from;

    starts.delete(at);

    for (; to < chunks.length && !starts.has(through); to += 1) {
      through += lengthOf((chunks[to] as IWrittenChunk).chunk);
    }

    return { through, to };
  };

  // oxlint-disable-next-line max-params, bead/options-last -- Node's own method, whatever it takes
  stream._write = (chunk, encoding, callback) => {
    const through = told + lengthOf(chunk);

    starts.delete(told);
    write(chunk, encoding, (error) => {
      if (isFailure(error)) {
        callback(error);

        return;
      }

      told = through;
      wrote(through);
      callback();
    });
  };

  // ! left out where its stream has none: a `Writable` then writes a chunk at a time
  if (writev !== undefined) {
    stream._writev = (chunks, callback) => {
      let from = 0;
      let through = told;

      const run = (): void => {
        let isWithin = true;
        let isNext = true;

        while (isNext) {
          isNext = false;
          isWithin = true;

          const next = nextOf(chunks, { at: through, from });
          const group = chunks.slice(from, next.to);

          ({ through } = next);
          from = next.to;

          writev(group, (error) => {
            if (isFailure(error)) {
              callback(error);

              return;
            }

            if (from === chunks.length) {
              told = through;
              wrote(through);
              callback();

              return;
            }

            wrote(through);

            // ! a socket may tell a write within its own call: gone round then, never deeper
            if (isWithin) {
              isNext = true;
            } else {
              run();
            }
          });
          isWithin = false;
        }
      };

      run();
    };
  }

  return {
    begin: () => {
      starts.add(asked());
    },
    onceWritten: (written) => {
      const position = asked();
      const calls = waiting.get(position);

      if (calls === undefined) {
        waiting.set(position, [written]);
      } else {
        calls.push(written);
      }
    },
  };
};

/**
 * The writes of `stream`, which hands `inner` each chunk it takes and calls it written as `inner`
 * has room for more: told written once `inner` wrote it.
 */
export const watchThrough = (stream: IWatchedStream, inner: IWatchedStream): IPacketWrites => {
  const { begin, onceWritten } = watchWrites(stream);
  const given = watchWrites(inner);

  return {
    begin,
    onceWritten: (written) => {
      onceWritten(() => {
        if (inner.writableLength === 0) {
          written();
        } else {
          given.onceWritten(written);
        }
      });
    },
  };
};
