// ── Demo counter ─────────────────────────────────────────────────────────────

// interfaces

/** A count, and whom to tell as it changes. */
export interface ICounter {
  /** Has `tell` told each value the count takes from now on, as text. */
  follow: (tell: (value: string) => Promise<void>) => void;
  /** Adds one, and tells every follower at once; resolves once each was told. */
  increment: () => Promise<void>;
  /** The count, as text. */
  read: () => string;
}

// definition

/** A counter at 0, followed by nobody. */
export const createCounter = (): ICounter => {
  const followers: ((value: string) => Promise<void>)[] = [];
  let count = 0;

  const read = (): string => {
    return String(count);
  };

  return Object.freeze({
    follow: (tell: (value: string) => Promise<void>) => {
      followers.push(tell);
    },
    increment: async () => {
      count += 1;

      await Promise.all(
        followers.map((tell) => {
          return tell(read());
        })
      );
    },
    read,
  });
};
