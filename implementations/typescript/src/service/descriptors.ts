// ── Descriptors ───────────────────────────────────────────────────────────────

// A service's procedures as typed descriptors, one object each: its procedure, how it is called, who
// may call it, the failures it answers and its payloads' codecs. Generated code writes them; the
// service layer serves and calls them, and its types read each callback's from them.

// dependencies

import { ProcedureKind } from '../envelope/constants';
import type { IPayloadCodec } from '../envelope/payloads';
import type { ConnectionHandle, IAdmissionRequest, IProcedure } from '../router/types';
import type { IJudged, IValidateOptions } from '../failures/violations';
import { ProgrammerError } from '../transport/errors';

// interfaces

/**
 * A hook: whether a call may reach its resolver, on its header and its call's session, present or
 * not.
 */
export interface IAdmissionHook<Handle extends string = ConnectionHandle> {
  /**
   * Synchronous; only `true` admits. One that throws answers PROCEDURE_FAILED, and is reported.
   */
  readonly admits: (request: IAdmissionRequest<Handle>) => boolean;
  /** The detail of the ACCESS_DENIED a call it refuses is answered with; none says nothing. */
  readonly detail?: string | undefined;
}

/** What every descriptor holds. */
export interface IDescriptorInit {
  readonly admission: AdmissionRule;
  /** The names of its service's catalogue it answers, each with its code; none, `{}`. */
  readonly failures: Readonly<Record<string, number>>;
  readonly procedure: IProcedure;
  readonly request: IPayloadCodec<unknown, never>;
  readonly result: IPayloadCodec<unknown, never>;
  /**
   * The request's rules beyond its encoding (spec 18), judged into the violations its detail
   * carries: the side that answers judges every request once it reads, before its resolver, and
   * answers one they refuse PAYLOAD_INVALID; a requester judges its value before it writes it, when
   * its options say so. beadc generates it from protovalidate's options; one that throws is its
   * side's own error, PROCEDURE_FAILED. None judges nothing.
   */
  readonly validate?: ((request: unknown, options?: IValidateOptions) => IJudged) | undefined;
}

/** A request's, `notification` given for a procedure that notifies. */
export interface IRequestInit extends IDescriptorInit {
  readonly notification?: IPayloadCodec<unknown, never> | undefined;
}

/** A descriptor of any kind, as the service layer takes one: its procedure's kind set. */
export interface IServiceDescriptor extends IRequestInit {
  readonly procedure: IProcedure & { readonly procedureKind: ProcedureKind };
}

// types

/**
 * Who may call a procedure: every call, a call with a session, a hook the side that answers is given
 * by name, or two rules or more, asked in their order.
 */
export type AdmissionRule<Hook extends string = string> =
  | 'none'
  | ListedAdmissionRule<Hook>
  | { readonly allOf: readonly ListedAdmissionRule<Hook>[]; readonly hook?: undefined };

/** One rule of an admission of several: a call with a session, or a hook by its name. */
export type ListedAdmissionRule<Hook extends string = string> =
  | 'session'
  | { readonly allOf?: undefined; readonly hook: Hook };

/** A command's descriptor: its procedure's kind `command`, and never a notification. */
export type CommandDescriptor<Init extends IDescriptorInit = IDescriptorInit> = Init & {
  readonly notification?: undefined;
  readonly procedure: { readonly procedureKind: typeof ProcedureKind.COMMAND };
};

/** A request's descriptor: its procedure's kind `notifies` where a notification is given. */
export type RequestDescriptor<Init extends IRequestInit = IRequestInit> = Init & {
  readonly procedure: { readonly procedureKind: RequestKindOf<Init> };
};

/** A service's procedures, by name: what the service layer is made of. */
export type ServiceProcedures = Readonly<Record<string, IServiceDescriptor>>;

/** The kind a request's descriptor sets. */
type RequestKindOf<Init> = Init extends { readonly notification: IPayloadCodec<unknown, never> }
  ? typeof ProcedureKind.NOTIFIES
  : typeof ProcedureKind.REQUEST;

/** The kind a descriptor's procedure states. */
type ProcedureKindOf<Descriptor> = Descriptor extends {
  readonly procedure: { readonly procedureKind: infer Kind };
}
  ? Kind
  : never;

/** The names of a service's procedures whose kind is one of `Kind`. */
type NameOfKind<S extends ServiceProcedures, Kind extends ProcedureKind> = {
  [Name in keyof S]: [ProcedureKindOf<S[Name]>] extends [Kind] ? Name : never;
}[keyof S] &
  string;

/** The procedures a server answers and a client requests: its requests, never its commands. */
export type AnsweredName<S extends ServiceProcedures> = NameOfKind<
  S,
  typeof ProcedureKind.NOTIFIES | typeof ProcedureKind.REQUEST
>;

/** The procedures a server asks a client to run. */
export type CommandName<S extends ServiceProcedures> = NameOfKind<S, typeof ProcedureKind.COMMAND>;

/** The procedures that notify. */
export type NotifyingName<S extends ServiceProcedures> = NameOfKind<
  S,
  typeof ProcedureKind.NOTIFIES
>;

/** The hooks a rule names, those of each rule of an `allOf` among them. */
type HookOf<Rule> = Rule extends { readonly allOf: readonly (infer Listed)[] }
  ? HookOf<Listed>
  : Rule extends { readonly hook: infer Hook }
    ? Hook
    : never;

/** The hooks a service's procedures name. */
export type HookName<S extends ServiceProcedures> = {
  [Name in keyof S]: HookOf<S[Name]['admission']>;
}[keyof S] &
  string;

/** The names a descriptor's procedure answers of its catalogue. */
export type FailureNameOf<Descriptor extends IDescriptorInit> = keyof Descriptor['failures'] &
  string;

/** What a codec's writer takes. */
export type GivenOf<Codec> = Codec extends IPayloadCodec<unknown, infer Given> ? Given : never;

/** What a codec's reader gives. */
export type ValueOf<Codec> = Codec extends IPayloadCodec<infer Value, never> ? Value : never;

// helpers

/** Whether `codec` reads and writes: its two members, functions. */
const isCodec = (codec: unknown): boolean => {
  const { decode, encode } = (typeof codec === 'object' && codec !== null ? codec : {}) as Partial<
    Record<'decode' | 'encode', unknown>
  >;

  return typeof decode === 'function' && typeof encode === 'function';
};

/** The name of the hook `rule` asks, `''` for `session`; `undefined` when it is neither. */
const listedNameOf = (rule: unknown): string | undefined => {
  if (rule === 'session') {
    return '';
  }

  const { allOf, hook } = (rule ?? {}) as { allOf?: unknown; hook?: unknown };

  return allOf === undefined && typeof hook === 'string' && hook !== '' ? hook : undefined;
};

/** Whether `admission` is a rule: `none`, `session`, a hook by a name, or an `allOf` of two rules
 * at least, each once. */
const isAdmissionRule = (admission: unknown): boolean => {
  const { allOf, hook } = (admission ?? {}) as { allOf?: unknown; hook?: unknown };

  if (allOf === undefined) {
    return admission === 'none' || listedNameOf(admission) !== undefined;
  }

  const names = Array.isArray(allOf) ? allOf.map(listedNameOf) : [];

  return (
    hook === undefined &&
    names.length > 1 &&
    !names.includes(undefined) &&
    new Set(names).size === names.length
  );
};

/**
 * Refuses, with a {@link ProgrammerError}, an admission that is no rule: a caller without types, or
 * a descriptor made by hand, may give anything, and a rule passed over would admit every call.
 */
export const assertAdmission = ({
  admission,
  procedure,
}: Pick<IDescriptorInit, 'admission' | 'procedure'>): void => {
  if (!isAdmissionRule(admission)) {
    throw new ProgrammerError(
      `${procedure.procedureName}'s admission is none, session, a hook by name, or an allOf of two or more of the last two, each once`
    );
  }
};

/** The rules `admission` asks, in their order; none for `none`. */
export const rulesOf = (admission: AdmissionRule): readonly ListedAdmissionRule[] => {
  if (admission === 'none') {
    return [];
  }

  return typeof admission === 'object' && admission.allOf !== undefined
    ? admission.allOf
    : [admission];
};

/** `admission`, the list of an `allOf` a frozen copy: the caller's stays its own. */
const frozenAdmissionOf = (admission: AdmissionRule): AdmissionRule => {
  return typeof admission === 'object' && admission.allOf !== undefined
    ? Object.freeze({ allOf: Object.freeze([...admission.allOf]) })
    : admission;
};

/**
 * `init`, frozen, its procedure's kind set to `procedureKind`: a procedure that states another, a
 * codec missing, a rule no rule, or a `validate` that is no function, is a {@link ProgrammerError}.
 */
const describe = <Init extends IRequestInit>(init: Init, procedureKind: ProcedureKind): Init => {
  const { admission, procedure, validate } = init;

  // a caller without types may give anything
  if (typeof procedure !== 'object' || (procedure as IProcedure | null) === null) {
    throw new ProgrammerError('a descriptor holds its procedure');
  }

  const name = procedure.procedureName;
  const stated = procedure.procedureKind;
  const members =
    procedureKind === ProcedureKind.NOTIFIES
      ? (['request', 'result', 'notification'] as const)
      : (['request', 'result'] as const);

  if (stated !== undefined && stated !== procedureKind) {
    throw new ProgrammerError(`${name} is of kind ${stated}, not ${procedureKind}`);
  }

  for (const member of members) {
    if (!isCodec(init[member])) {
      throw new ProgrammerError(`${name} has no ${member} codec, decode and encode`);
    }
  }

  if (procedureKind === ProcedureKind.COMMAND && init.notification !== undefined) {
    throw new ProgrammerError(`${name} is a command, and a command never notifies`);
  }

  assertAdmission(init);

  if (validate !== undefined && typeof validate !== 'function') {
    throw new ProgrammerError(`${name}'s validate is a function`);
  }

  return Object.freeze({
    ...init,
    admission: frozenAdmissionOf(admission),
    procedure: Object.freeze({ ...procedure, procedureKind }),
  });
};

// definition

/**
 * A request's descriptor, frozen, its procedure's kind set: `notifies` when `notification` is
 * given, `request` otherwise. A procedure that states another kind, or a codec missing, is a
 * {@link ProgrammerError}. A descriptor declares nothing: its identity and its kind are checked as
 * the service layer declares it (spec 16.10).
 *
 * @example
 * import { PAYLOAD_CODECS, requestOf } from '@francisdesjardins/bead/service';
 *
 * const sayHello = requestOf({
 *   admission: 'none',
 *   failures: { NOBODY_TO_GREET: 1 },
 *   procedure: { procedureId: 1, procedureName: 'sayHello', serviceId: 1, serviceRevision: 1 },
 *   request: PAYLOAD_CODECS.text,
 *   result: PAYLOAD_CODECS.text,
 * });
 */
export const requestOf = <const Init extends IRequestInit>(init: Init): RequestDescriptor<Init> => {
  const procedureKind =
    (init as IRequestInit).notification === undefined
      ? ProcedureKind.REQUEST
      : ProcedureKind.NOTIFIES;

  return describe(init, procedureKind) as RequestDescriptor<Init>;
};

/**
 * A command's descriptor, frozen, its procedure's kind set to `command`: a procedure that states
 * another kind, a codec missing, or a notification given, is a {@link ProgrammerError}.
 *
 * @example
 * import { commandOf, PAYLOAD_CODECS } from '@francisdesjardins/bead/service';
 *
 * const clock = commandOf({
 *   admission: 'none',
 *   failures: {},
 *   procedure: { procedureId: 9, procedureName: 'clock', serviceId: 1, serviceRevision: 1 },
 *   request: PAYLOAD_CODECS.json,
 *   result: PAYLOAD_CODECS.json,
 * });
 */
export const commandOf = <const Init extends IDescriptorInit>(
  init: Init
): CommandDescriptor<Init> => {
  return describe(init, ProcedureKind.COMMAND) as CommandDescriptor<Init>;
};
