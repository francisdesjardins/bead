// ── Dependencies ─────────────────────────────────────────────────────────────

// interfaces

/** What the resolvers are given. */
export interface IDependencies {
  /** The connections `sayHello` greeted, each until it closes. */
  readonly greeted: Set<string>;
}

/** What the commands' resolvers are given. */
export interface ICommandDependencies {
  /** The names `askName` answers, one each time it is asked; none left, an empty one. */
  readonly names: string[];
}
