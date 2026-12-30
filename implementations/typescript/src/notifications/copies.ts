// ── Copies ────────────────────────────────────────────────────────────────────

// A notification asked for by several codecs has a handle for each, and is one to its router.

// dependencies

import type { INotificationLike } from '../router/types';

// constants

const held = new WeakMap<INotificationLike, INotificationLike>();

// definition

/** Has a router take `copy` for `notification`, which it holds for every copy of it. */
export const markCopy = (copy: INotificationLike, notification: INotificationLike): void => {
  held.set(copy, notification);
};

/** What a router holds of `notification`: the one it is a copy of, or itself. */
export const heldOf = (notification: INotificationLike): INotificationLike => {
  return held.get(notification) ?? notification;
};
