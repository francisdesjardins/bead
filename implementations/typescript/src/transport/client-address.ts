// ── Client address ────────────────────────────────────────────────────────────

// dependencies

import type { ClientAddress } from './types';

// definition

/**
 * A client's address in one text, which an access refused tells and an in-memory connection's handle
 * says: its IP, or its participant's id.
 */
export const clientAddressTextOf = (clientAddress: ClientAddress): string => {
  return clientAddress.kind === 'ip' ? clientAddress.address : clientAddress.participantId;
};
