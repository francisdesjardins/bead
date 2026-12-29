// ── Listened ──────────────────────────────────────────────────────────────────

// An emitter of a library whose types take any event name, listened to by the names it tells alone.
// Types only: nothing of it runs.

// dependencies

import type { EmitterEventMap, EmitterListener } from '../transport/types';

// interfaces

interface IListens<E extends EmitterEventMap<E>> {
  addListener<K extends keyof E>(event: K, listener: EmitterListener<E[K]>): this;
  off<K extends keyof E>(event: K, listener: EmitterListener<E[K]>): this;
  on<K extends keyof E>(event: K, listener: EmitterListener<E[K]>): this;
  once<K extends keyof E>(event: K, listener: EmitterListener<E[K]>): this;
  removeListener<K extends keyof E>(event: K, listener: EmitterListener<E[K]>): this;
}

// definition

/**
 * `Emitter` as its library types it, its listeners taken for the events of `E` alone, so a name it
 * never tells does not compile. `Omit` would drop every named member of a type that has an index
 * signature, as rhea's have.
 */
export type Listened<Emitter, E extends EmitterEventMap<E>> = IListens<E> & {
  [Member in keyof Emitter as Member extends keyof IListens<E> ? never : Member]: Emitter[Member];
};
