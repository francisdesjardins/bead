// ── Journal ───────────────────────────────────────────────────────────────────

// interfaces

/** What was added together, and how each addition is taken back. */
export interface IJournal {
  /** An addition made: `withdraw` takes it back, should what it is added with be refused. */
  added(withdraw: () => void): void;
  /**
   * Runs `run`, whose additions are kept together: when it throws, each is taken back, the last
   * first, and what it threw is thrown. One run within another is on its own: refused, it is taken
   * back alone, and taken, it stands whatever the other's end. What both would add stays the
   * other's, which added it first.
   */
  together(run: () => void): void;
}

// definition

/** A journal of additions, which keeps those made together all or none. */
export const createJournal = (): IJournal => {
  // what takes back each addition of what runs, none while nothing does
  let withdrawing: (() => void)[] | undefined;

  return {
    added: (withdraw) => {
      withdrawing?.push(withdraw);
    },
    together: (run) => {
      const around = withdrawing;
      const mine: (() => void)[] = [];

      withdrawing = mine;

      try {
        run();
      } catch (error) {
        for (const withdraw of mine.toReversed()) {
          withdraw();
        }

        throw error;
      } finally {
        withdrawing = around;
      }
    },
  };
};
