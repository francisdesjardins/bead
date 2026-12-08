// dependencies

import { GenericError } from '../../transport/shared/errors';
import { FailureScope, ProtocolCode } from './constants';
import type {
  Credential,
  DestinationId,
  EnvelopeHeader,
  FailureOrigin,
  IFailure,
  IFailureHeader,
  IProcedureAddress,
  IReceivedFailure,
  IRouterFailures,
  RedactedHeader,
  RouterSide,
} from './types';

export { DisconnectError } from '../../transport/shared/errors';

// interfaces

/** Where a failure belongs, besides what it says: the call it failed and the envelope that said it. */
interface IFailureErrorOptions extends ErrorOptions {
  destinationId?: DestinationId | undefined;
  /** Kept redacted: a copy, without its credential. */
  header?: EnvelopeHeader | undefined;
  procedureAddress?: IProcedureAddress | undefined;
}

// constants

// each protocol code's name, for a message
const CODE_NAMES: ReadonlyMap<number, string> = new Map(
  Object.entries(ProtocolCode).map(([name, code]) => {
    return [code, name];
  })
);

// the characters JSON writes short, by their UTF-16 unit
const SHORT_ESCAPES: ReadonlyMap<number, string> = new Map([
  [0x08, '\\b'],
  [0x09, '\\t'],
  [0x0a, '\\n'],
  [0x0c, '\\f'],
  [0x0d, '\\r'],
  [0x22, '\\"'],
  [0x5c, '\\\\'],
]);

// helpers

/**
 * Whether a UTF-16 unit is written `\u` and four digits: C0, DEL, C1, the line and paragraph
 * separators and UAX #9's explicit formatting characters (spec 7.7).
 */
const isEscaped = (unit: number): boolean => {
  return (
    unit <= 0x1f ||
    (unit >= 0x7f && unit <= 0x9f) ||
    (unit >= 0x2028 && unit <= 0x202e) ||
    (unit >= 0x2066 && unit <= 0x2069)
  );
};

/**
 * `text` escaped as a failure's message writes its detail (spec 7.7). `"` and `\` take a backslash,
 * and the five controls JSON writes short are written so. The rest of C0, DEL, C1, U+2028, U+2029,
 * U+202A to U+202E and U+2066 to U+2069 are written `\u` and four lower-case hexadecimal digits.
 * Between quotation marks, the result reads back as a JSON string's body. A surrogate alone passes
 * as it is, and a UTF-8 writer writes it as U+FFFD.
 */
export const escapedOf = (text: string): string => {
  let escaped = '';
  let from = 0;

  // every escaped code point is in the BMP, so a UTF-16 unit is enough
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    const written =
      SHORT_ESCAPES.get(unit) ??
      (isEscaped(unit) ? `\\u${unit.toString(16).padStart(4, '0')}` : undefined);

    if (written !== undefined) {
      escaped += text.slice(from, index) + written;
      from = index + 1;
    }
  }

  return from === 0 ? text : escaped + text.slice(from);
};

/** What a failure says of itself, as its error's message. */
const messageOf = ({
  code,
  detail,
  origin,
  procedureAddress,
  relays,
  scope,
  side,
}: {
  code: number;
  detail: string;
  origin: FailureOrigin;
  procedureAddress: IProcedureAddress | undefined;
  relays: number;
  scope: FailureScope;
  side: RouterSide | undefined;
}): string => {
  const isProtocol = scope === FailureScope.PROTOCOL;
  const name = isProtocol ? CODE_NAMES.get(code) : undefined;

  return [
    origin === 'local' ? 'local ' : '',
    `${side ?? 'unknown side'} ${isProtocol ? 'protocol' : 'application'} failure ${String(code)}`,
    name === undefined ? '' : ` ${name}`,
    isProtocol || procedureAddress === undefined
      ? ''
      : ` (service ${String(procedureAddress.serviceId)}, procedure ${String(procedureAddress.procedureId)})`,
    relays > 0 ? `, through ${String(relays)} ${relays === 1 ? 'relay' : 'relays'}` : '',
    detail === '' ? '' : `: ${escapedOf(detail)}`,
  ].join('');
};

/**
 * `header` fit to be traced or thrown: a copy without its credential, saying its scheme alone when it
 * had one.
 */
export const redactHeader = (header: EnvelopeHeader): RedactedHeader => {
  const { credential, ...rest } = header as EnvelopeHeader & { credential?: Credential };

  return {
    ...rest,
    ...(credential === undefined ? {} : { credentialScheme: credential.scheme }),
  };
};

// definition

/**
 * A call a bound of the side's own refuses as its credential resolves (spec 8.2): its router answers
 * it `CAPACITY_EXCEEDED`, its message for detail, and reports nothing, since nothing failed and its
 * requester withdraws nothing. Only the side's own resolver raises it: a key set's bound on the calls
 * that wait for an issuer's deadline (spec 13.9.6).
 */
export class CapacityError extends GenericError {
  public override readonly name: string = 'CapacityError';
}

/**
 * A failure, thrown: whose code it is, the code, why, and — deduced, never sent — which side raised
 * it and where. Raised here, it is `local`, of this router's side; received through no relay, it is
 * the peer's; received through a relay, whose side raised it is not known.
 */
export class FailureError extends GenericError {
  public override readonly name: string = 'FailureError';

  public readonly code: number;
  /** What the call went to behind the peer, as the call named it: no answer names one. */
  public readonly destinationId: DestinationId | undefined;
  /** The detail as it was read, raw: the message writes it through `escapedOf` (spec 7.7). */
  public readonly detail: string;
  /** The envelope that said it, redacted; none for a failure raised before any envelope. */
  public readonly header: RedactedHeader | undefined;
  /**
   * Whether it came by a way that keeps no order with the call's own answer, which it may overtake:
   * over HTTP, a listen's batch (spec 15.9). Such a failure ends a subscription its server had
   * answered, and withdraws no credential (spec 13.4).
   */
  public readonly mayOvertake: boolean;
  public readonly origin: FailureOrigin;
  /** The procedure the call asked for, which a failure envelope does not repeat. */
  public readonly procedureAddress: IProcedureAddress | undefined;
  /** The relays it crossed: 0 when the peer raised it. */
  public readonly relays: number;
  public readonly scope: FailureScope;
  public readonly side: RouterSide | undefined;

  public constructor(
    failure: IFailure & {
      mayOvertake?: boolean | undefined;
      origin?: FailureOrigin | undefined;
      relays?: number | undefined;
      side?: RouterSide | undefined;
    },
    options?: IFailureErrorOptions
  ) {
    const {
      code,
      detail = '',
      mayOvertake = false,
      origin = 'local',
      relays = 0,
      scope,
      side,
    } = failure;
    const { destinationId, header, procedureAddress, ...errorOptions } = options ?? {};
    const address =
      procedureAddress === undefined
        ? undefined
        : { procedureId: procedureAddress.procedureId, serviceId: procedureAddress.serviceId };

    super(
      messageOf({ code, detail, origin, procedureAddress: address, relays, scope, side }),
      errorOptions
    );

    this.code = code;
    this.destinationId = destinationId;
    this.detail = detail;
    this.header = header === undefined ? undefined : redactHeader(header);
    this.mayOvertake = mayOvertake;
    this.origin = origin;
    this.procedureAddress = address;
    this.relays = relays;
    this.scope = scope;
    this.side = side;
  }

  /** Whether this is the procedure's own failure — one of `codes`, when given. */
  public isApplication(codes?: number | readonly number[]): boolean {
    return (
      this.scope === FailureScope.APPLICATION &&
      (codes === undefined || (typeof codes === 'number' ? [codes] : codes).includes(this.code))
    );
  }

  /**
   * Whether this is one of the protocol's `codes` — raised by the peer, here, or behind a relay —
   * and by `side`, when given. A failure through a relay has no side known, so it never passes
   * with one: its scope, which travels, is what tells the protocol's codes from a procedure's.
   */
  public isProtocol(codes: ProtocolCode | readonly ProtocolCode[], side?: RouterSide): boolean {
    return (
      this.scope === FailureScope.PROTOCOL &&
      (typeof codes === 'number' ? [codes] : codes).includes(this.code as ProtocolCode) &&
      (side === undefined || side === this.side)
    );
  }
}

/**
 * The error a failure received from the peer of a router with `failures` stands for: through no
 * relay, the peer's, of the other side; through a relay, of no known side. Where it came from is
 * where the call went.
 */
export const failureErrorOf = (
  received: IReceivedFailure,
  {
    destinationId,
    failures,
    header,
    mayOvertake,
    procedureAddress,
  }: {
    destinationId?: DestinationId | undefined;
    failures: Pick<IRouterFailures, 'side'>;
    header: IFailureHeader;
    mayOvertake?: boolean | undefined;
    procedureAddress?: IProcedureAddress | undefined;
  }
): FailureError => {
  const isRelayed = received.relays > 0;

  return new FailureError(
    {
      ...received,
      mayOvertake,
      origin: isRelayed ? 'relayed' : 'peer',
      side: isRelayed ? undefined : failures.side === 'client' ? 'server' : 'client',
    },
    { destinationId, header, procedureAddress }
  );
};
