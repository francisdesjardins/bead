// ── Recipients ────────────────────────────────────────────────────────────────

// The connections `to`, `toEach` and `toOthers` name, checked as each is called and read once: a
// service's server and a manager's resolver and requester give the same helpers.

// dependencies

import { ProgrammerError } from '../../transport/shared/errors';
import { writtenOf } from '../../transport/shared/written-of';
import type { ConnectionHandle, Recipients } from './types';

// types

/** The connections a list names. */
type Named<Handle extends string> = Extract<
  Recipients<Handle>,
  { readonly only: ReadonlySet<Handle> }
>;

/** Every connection but one. */
type Others<Handle extends string> = Extract<Recipients<Handle>, { readonly except: Handle }>;

// helpers

/** `connectionHandle`, one that is no string refused in the name of its `helper`. */
export const checkHandle = <Handle extends string>(
  connectionHandle: Handle,
  helper: 'to' | 'toEach' | 'toOthers'
): Handle => {
  if (typeof connectionHandle !== 'string') {
    throw new ProgrammerError(
      `${helper} takes a connection's handle, a string, not ${writtenOf(connectionHandle)}`
    );
  }

  return connectionHandle;
};

// definition

/** The one connection `to` names. */
export const recipientsTo = <Handle extends string = ConnectionHandle>(
  connectionHandle: Handle
): Named<Handle> => {
  return { only: new Set([checkHandle(connectionHandle, 'to')]) };
};

/** Each connection of the list `toEach` is given, read here: one that grows after names no more. */
export const recipientsToEach = <Handle extends string = ConnectionHandle>(
  connectionHandles: Iterable<Handle>
): Named<Handle> => {
  const given: unknown = connectionHandles;

  // ! a string iterates, and would name a connection a character
  if (typeof given !== 'object' || given === null || !(Symbol.iterator in given)) {
    throw new ProgrammerError(
      `toEach takes a list of connections' handles, not ${writtenOf(given)}`
    );
  }

  const only = new Set<Handle>();

  for (const connectionHandle of connectionHandles) {
    only.add(checkHandle(connectionHandle, 'toEach'));
  }

  return { only };
};

/** Every connection but the one `toOthers` names. */
export const recipientsToOthers = <Handle extends string = ConnectionHandle>(
  connectionHandle: Handle
): Others<Handle> => {
  return { except: checkHandle(connectionHandle, 'toOthers') };
};
