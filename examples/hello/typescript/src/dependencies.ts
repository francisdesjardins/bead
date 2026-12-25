// ── Dependencies ─────────────────────────────────────────────────────────────

// interfaces

/** What the resolvers are given, made in `serving.ts`. */
export interface IDependencies {
  /** The connections `sayHello` greeted, each until it closes. */
  readonly greeted: Set<string>;
}

/** What the commands' resolvers are given, made in `calling.ts`. */
export interface ICommandDependencies {
  /** The names `askName` answers, one each time it is asked; none left, an empty one. */
  readonly names: string[];
}
