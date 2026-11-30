// ── The joined transport server, stood in for ─────────────────────────────────

// The transports joined, which the server's dispose stops each of.

// definition

export const joinTransports = <Transport>(
  transports: readonly Transport[]
): { readonly transports: readonly Transport[] } => {
  return { transports };
};
