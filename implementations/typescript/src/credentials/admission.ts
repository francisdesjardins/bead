// ── Admission ─────────────────────────────────────────────────────────────────

// dependencies

import { handedHeaderOf } from './call-session';
import { FailureScope } from '../envelope/constants';
import { ProgrammerError } from '../transport/errors';
import type {
  AdmissionFailure,
  IAdmissionRequest,
  IBeforeRequest,
  IFailure,
  IRouterFailures,
} from '../router/types';

// types

/**
 * What an access refused tells of the admission that refused it (spec 13.12): the name of the one
 * this package gives, or the name its procedure's contract gives a hook of the application's.
 */
type AdmissionTold = { readonly hook: string } | { readonly reason: string };

// constants

/** The refusal of a call that requires a session and runs in none. */
export const CALL_IN_NO_SESSION = 'the call runs in no session';

/** The relay's default admission requires a credential it forwards. */
export const RELAY_ADMITS_CREDENTIALS_ALONE =
  'a relay admits by default only a credential it forwards';

// what an access refused tells of each admission (spec 13.12), one given by hand telling nothing
const TOLD_OF = new WeakMap<object, AdmissionTold>();

// the rules an admission of several asks, in their order
const RULES_OF = new WeakMap<object, readonly IBeforeRequest<never>[]>();

// what is told of the admission that refused a request, by the very header it was asked on
const REFUSED_BY = new WeakMap<object, AdmissionTold>();

// helpers

/** `admission`, named `name` as one this package gives, which an access it refuses tells. */
export const namedAdmissionOf = <Admission extends object>(
  name: string,
  admission: Admission
): Admission => {
  TOLD_OF.set(admission, { reason: name });

  return admission;
};

/** `admission`, made of the hook its procedure's contract names `hook`, which a refusal tells. */
export const hookAdmissionOf = <Admission extends object>(
  hook: string,
  admission: Admission
): Admission => {
  TOLD_OF.set(admission, { hook });

  return admission;
};

/**
 * One admission of `rules`, asked in their order: the first that refuses answers, with its own
 * failure and its own detail, the first that throws throws, and none after it is asked (spec 9.2,
 * step 6). {@link admissionOf} asks them; called by hand, it admits nothing. No rule at all is a
 * {@link ProgrammerError}: it would admit every call.
 */
export const inOrder = <Handle extends string>(
  rules: readonly IBeforeRequest<Handle>[]
): IBeforeRequest<Handle> => {
  if (rules.length === 0) {
    throw new ProgrammerError('an admission of several rules asks one at least');
  }

  const several: IBeforeRequest<Handle> = () => {
    return false;
  };

  RULES_OF.set(several, rules);

  return several;
};

/** Says that the admission this package gives named `name` refused the request of `header`. */
export const refusedBy = (header: object, name: string): void => {
  REFUSED_BY.set(header, { reason: name });
};

/**
 * What is told of the admission that refused the request of `header`: `reason`, the name of the one
 * this package gives, or `hook`, the name a hook has in its procedure's contract; neither when an
 * application gave its admission by hand.
 */
export const toldOfAdmission = (
  header: object
): { readonly hook?: string; readonly reason?: string } => {
  return REFUSED_BY.get(header) ?? {};
};

// definition

/** Whether `failure` refuses admission: one of the two of `failures`' table, of its own side. */
export const isAdmissionFailure = (failure: unknown, failures: IRouterFailures): boolean => {
  if (typeof failure !== 'object' || failure === null) {
    return false;
  }

  const { code, scope, side } = failure as Partial<IFailure & { side: unknown }>;

  return (
    scope === FailureScope.PROTOCOL &&
    (code === failures.sessionRequired.code || code === failures.accessDenied.code) &&
    side === failures.side
  );
};

/**
 * The admission `beforeRequest` makes of a request, on its connection, its client's address, its
 * header and its call's session alone, never a bearer credential its call came with: a `JWT` its
 * header presents says its scheme alone (spec 13.1). `undefined` admits it, and only `true` does — a composition that loses
 * its refusal, or a caller without types that returns nothing or a failure, is refused all the same,
 * with its `refusal` as it is, or `failures`' access denied. Its router answers a SESSION_REQUIRED
 * of a call whose header presents a credential ACCESS_DENIED, as it does every handler's (spec 9.2,
 * step 6). A `beforeRequest` that throws throws. One of {@link inOrder}'s asks its rules in turn.
 */
export const admissionOf = <Handle extends string>(
  beforeRequest: IBeforeRequest<Handle>,
  failures: IRouterFailures
): ((request: IAdmissionRequest<Handle>) => AdmissionFailure | undefined) => {
  const rules = RULES_OF.get(beforeRequest) as readonly IBeforeRequest<Handle>[] | undefined;

  if (rules !== undefined) {
    const asked = rules.map((rule) => {
      return admissionOf(rule, failures);
    });

    return (request) => {
      for (const ask of asked) {
        const refusal = ask(request);

        if (refusal !== undefined) {
          return refusal;
        }
      }

      return undefined;
    };
  }

  return ({ clientAddress, connectionHandle, header, session }) => {
    const admission: unknown = beforeRequest({
      ...(clientAddress === undefined ? {} : { clientAddress }),
      connectionHandle,
      header: handedHeaderOf(header),
      session,
    });

    if (admission === true) {
      return undefined;
    }

    const told = TOLD_OF.get(beforeRequest);

    if (told !== undefined) {
      REFUSED_BY.set(header, told);
    }

    return beforeRequest.refusal ?? failures.accessDenied;
  };
};
