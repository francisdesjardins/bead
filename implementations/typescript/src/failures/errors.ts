// dependencies

import { GenericError } from '../transport/errors';
import { FailureScope, ProtocolCode } from '../envelope/constants';
import { escapedOf } from './escaped';
import { type IReadViolations, type IViolation, violationsOf } from './violations';
import type {
  Credential,
  DestinationId,
  EnvelopeHeader,
  FailureOrigin,
  IFailure,
  IFailureHeader,
  IProcedure,
  IProcedureAddress,
  IReceivedFailure,
  IRouterFailures,
  RedactedHeader,
  RouterSide,
} from '../router/types';

export { DisconnectError } from '../transport/errors';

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

// helpers

/** A violation as a failure's message writes it: its field, its words, then its rule in parentheses. */
const violationLineOf = ({ fieldPath, forKey, message, ruleId }: IViolation): string => {
  const path = fieldPath === undefined ? [] : [escapedOf(fieldPath)];
  const field = forKey === true ? [['key', ...path].join(' of ')] : path;
  const words = message === undefined ? [] : [escapedOf(message)];
  const said = [...field, ...words].join(': ');

  const rule = ruleId === '' ? '' : `(${escapedOf(ruleId)})`;

  return said === '' ? rule || '()' : [said, rule].filter(Boolean).join(' ');
};

/** What ends the violations' line: how many were left out, that their side stopped, or no count given. */
const endingOf = ({ more, stopped }: IReadViolations): string => {
  if (stopped === true) {
    return ', then stopped';
  }

  if (more === undefined) {
    return ', the count not given';
  }

  return more > 0 ? `, and ${String(more)} more` : '';
};

/** What a closing line alone says: none written, and how many were left out, or that its side stopped. */
const noneOf = ({ more = 0, stopped }: IReadViolations): string => {
  if (stopped === true) {
    return 'no violation written, stopped at the first';
  }

  return more > 0 ? `no violation written, ${String(more)} left out` : 'no violation written';
};

/**
 * A failure's detail as its message writes it (spec 7.7): the violations it gives (spec 7.8), or its
 * text escaped, whole where a text follows the closing line, which no reader gives.
 */
const shownDetailOf = (failure: { code: number; detail: string; scope: FailureScope }): string => {
  const read = violationsOf(failure);
  const isCounted = read.more !== undefined || read.stopped === true;

  // * each violation is a line, and the closing one: a single line feed after it is no text
  if (
    isCounted &&
    failure.detail.replace(/\n$/u, '').split('\n').length > read.violations.length + 1
  ) {
    return escapedOf(failure.detail);
  }

  if (read.violations.length > 0) {
    return `${read.violations.map(violationLineOf).join('; ')}${endingOf(read)}`;
  }

  return isCounted ? noneOf(read) : escapedOf(failure.detail);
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
    detail === '' ? '' : `: ${shownDetailOf({ code, detail, scope })}`,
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
 * A registration of a notification that is subscribed, or being subscribed, and not by its request:
 * refused here, before anything is sent. The subscription goes on for those registered on it. Take
 * their callbacks away first, or register with `joinExisting` to hear what that subscription hears.
 */
export class DifferentRequestError extends GenericError {
  public override readonly name: string = 'DifferentRequestError';

  /** The notification's procedure. */
  public readonly procedure: IProcedure;

  public constructor(procedure: IProcedure) {
    super(
      `${procedure.procedureName} is subscribed, or being subscribed, and not by this request: leave that subscription first, or join it as it is`
    );

    this.procedure = procedure;
  }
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
  /** The detail as it was read, raw: the message writes it escaped (spec 7.7, 7.8). */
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
