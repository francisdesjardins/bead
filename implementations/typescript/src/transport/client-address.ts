// ── Client address ────────────────────────────────────────────────────────────

// dependencies

import type { ClientAddress } from './types';

// constants

// RFC 3986's `IPv4address`: four `dec-octet`, none with a leading zero
const DEC_OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]\\d|\\d)';
const IPV4_ADDRESS = new RegExp(`^${DEC_OCTET}(?:\\.${DEC_OCTET}){3}$`, 'u');

/**
 * An IPv4-mapped address (RFC 4291 §2.5.5.2) as the URL Standard serializes it, its IPv4 address in
 * two hexadecimal pieces; `::ffff:a`, one piece alone, is another address.
 */
export const IPV4_MAPPED_PIECES = /^::ffff:(?<high>[\da-f]{1,4}):(?<low>[\da-f]{1,4})$/u;

// the addresses made here, so that a router reads a connection's once and not at each envelope
const HELD = new WeakSet<ClientAddress>();

// definition

/**
 * Whether `value` is RFC 3986's `IPv4address`, four `dec-octet` with no leading zero: by the
 * grammar alone, never as a platform's parser reads one, which takes `127.1` or `0177.0.0.1`.
 */
export const isIPv4Address = (value: string): boolean => {
  return IPV4_ADDRESS.test(value);
};

// The URL Standard writes IPv6 in RFC 5952 §4's form. Check the alphabet before putting the
// address in a URL so the URL parser cannot remove whitespace or read surrounding syntax.
export const ipv6TextOf = (address: string): string | undefined => {
  return /^[\da-f:.]+$/iu.test(address)
    ? URL.parse(`http://[${address}]/`)?.hostname.slice(1, -1)
    : undefined;
};

// the dotted form of four octets, from the 32 bits an IPv4 address holds
export const ipv4TextOf = (bits: number): string => {
  return [24, 16, 8, 0]
    .map((shift) => {
      return String((bits >>> shift) & 0xff);
    })
    .join('.');
};

/**
 * A bare IP address in the one form of spec 15.12. An IPv4-mapped address becomes its IPv4
 * address. Other IPv6 addresses use hexadecimal. A value outside RFC 3986's IP grammar gives none.
 */
export const ipAddressTextOf = (address: string): string | undefined => {
  if (isIPv4Address(address)) {
    return address;
  }

  const text = ipv6TextOf(address);
  const { high, low } = text === undefined ? {} : (IPV4_MAPPED_PIECES.exec(text)?.groups ?? {});

  return high === undefined || low === undefined
    ? text
    : ipv4TextOf((Number.parseInt(high, 16) << 16) | Number.parseInt(low, 16));
};

/** An IP address already in the one form of spec 15.12, as the address a transport hands on. */
export const ipClientAddressOf = (address: string): ClientAddress => {
  const held: ClientAddress = Object.freeze({ address, kind: 'ip' });

  HELD.add(held);

  return held;
};

/** The address a transport hands on, its IP in one form, or none when it gives no address. */
export const heldClientAddressOf = (
  clientAddress: ClientAddress | undefined
): ClientAddress | undefined => {
  if (clientAddress?.kind === 'broker' || (clientAddress && HELD.has(clientAddress))) {
    return clientAddress;
  }

  if (clientAddress?.kind !== 'ip' || typeof clientAddress.address !== 'string') {
    return undefined;
  }

  const address = ipAddressTextOf(clientAddress.address);

  return address === undefined ? undefined : ipClientAddressOf(address);
};

/**
 * A client's address in one text, which an access refused tells and an in-memory connection's handle
 * says: its IP, or its participant's id.
 */
export const clientAddressTextOf = (clientAddress: ClientAddress): string => {
  return clientAddress.kind === 'ip' ? clientAddress.address : clientAddress.participantId;
};
