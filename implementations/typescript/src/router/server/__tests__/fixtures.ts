import type { SessionIdentifier } from '../../shared/types';
import type { IPresented } from '../types';

/**
 * What a call presented for the session `identifier` names: its credential's `end`, none when not
 * given, the session's too, its data `data`, and its request's `number`, the first by default.
 */
export const presentedOf = (
  identifier: SessionIdentifier,
  { data, end, number = 1 }: { data?: unknown; end?: number | undefined; number?: number } = {}
): IPresented => {
  return { number, ownEnd: end, session: { data, end, identifier } };
};
