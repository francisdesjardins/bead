// ── The wiring's stand-ins, their record ──────────────────────────────────────

// What the wiring's stand-ins share: each dispose they are asked, in its order, and the parts a
// test has refuse theirs; the listeners, which a test makes, each holding a real port of the
// loopback while it listens, so the test reads which port is free; and a client that refuses its
// connect, and its disconnect unless it is open, as the runtime's clients do. Each part is named by
// its options' `label`, which a test hands the wiring as it hands the runtime's options.

// types

/** What a part is named by in the record: its options' label. */
export interface ILabelled {
  readonly label?: string;
}

/** Where a listener listens. */
export interface IListening {
  readonly address: string;
  readonly port: number;
}

/** A listener: its start holds its port, and its stop lets it go. */
export interface IListener {
  readonly start: (options: IListening) => Promise<IListening>;
  readonly stop: () => Promise<void>;
}

// constants

/** Each dispose asked, by its part's label, in its order. */
export const disposed: string[] = [];

/** The labels of the parts whose dispose refuses, each with an error of its own. */
export const refusing = new Set<string>();

/** What makes each listener, which a test gives: the platform's sockets are the test's. */
export const listeners: { make?: () => IListener } = {};

/** The complete options given to the server's factory. */
export const serverOptions: { received: unknown } = { received: undefined };

// definition

/** Clears the record, between two tests. */
export const reset = (): void => {
  disposed.length = 0;
  refusing.clear();
  serverOptions.received = undefined;
};

/** A part's dispose: recorded, then refused where a test has it refuse. */
export const disposeOf = (label: string): (() => Promise<void>) => {
  return () => {
    disposed.push(label);

    return refusing.has(label)
      ? Promise.reject(new Error(`${label} refused its dispose`))
      : Promise.resolve();
  };
};

/** A listener, as the test makes it. */
export const listenerOf = (): IListener => {
  const { make } = listeners;

  if (make === undefined) {
    throw new Error('a test makes the listeners');
  }

  return make();
};

/** A client that never opens: its connect refuses, and so does its disconnect, as the runtime's. */
export const clientOf = (
  label: string
): {
  readonly connect: () => Promise<void>;
  readonly disconnect: () => Promise<void>;
  readonly [Symbol.asyncDispose]: () => Promise<void>;
} => {
  return {
    connect: () => {
      return Promise.reject(new Error(`${label}: nothing listens`));
    },
    disconnect: () => {
      return Promise.reject(new Error(`${label} is not open`));
    },
    [Symbol.asyncDispose]: disposeOf(label),
  };
};
