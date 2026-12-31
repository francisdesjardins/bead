// ── Options ───────────────────────────────────────────────────────────────────

// Bead's options as a `.proto` states them, read through protoc-gen-es's code for
// bead/options.proto: `(bead.file)`, `(bead.service)` and `(bead.procedure)`. A `oneof`'s case gives
// a procedure's kind and an admission's rule.

// dependencies

import {
  type DescEnumValue,
  type DescFile,
  type DescMethod,
  type DescService,
  getOption,
  hasOption,
} from '@bufbuild/protobuf';

import {
  type Admission,
  type Admission_AllOf_Rule,
  type Failure,
  failure as failureOption,
  type File,
  file as fileOption,
  type Procedure,
  procedure as procedureOption,
  type Service,
  service as serviceOption,
} from '../generated/bead/options_pb.ts';
import {
  type AdmissionRule,
  type ListedAdmissionRule,
  repeatedRulesOf,
} from '../model/admission.ts';
import { OPTIONS_NUMBER } from '../version.ts';

// constants

/** The fields of descriptor.proto that hold a declaration's options, by their numbers. */
export const OPTIONS_FIELD = Object.freeze({ FILE: 8, SERVICE: 3, METHOD: 4 } as const);

/** The fields of Bead's options, by their numbers, for a finding's place. */
export const FIELD = Object.freeze({
  FILE_ADMISSION: 1,
  FILE_RESERVED_SERVICES: 2,
  FILE_RESERVED_SERVICE_NAMES: 3,
  SERVICE_ID: 1,
  SERVICE_REVISION: 2,
  SERVICE_ADMISSION: 3,
  SERVICE_FAILURES: 4,
  SERVICE_DEPRECATION_MESSAGE: 5,
  SERVICE_RESERVED_IDS: 6,
  SERVICE_RESERVED_NAMES: 7,
  PROCEDURE_ID: 1,
  PROCEDURE_NOTIFIES: 2,
  PROCEDURE_COMMAND: 3,
  PROCEDURE_ADMISSION: 4,
  PROCEDURE_MAXIMUM_PAYLOAD_BYTES: 5,
  PROCEDURE_DEPRECATION_MESSAGE: 6,
  PROCEDURE_FAILURES: 7,
  ADMISSION_ALL_OF: 4,
  ALL_OF_RULES: 1,
} as const);

// types

/** An admission as a blueprint writes it, or `empty` for one that states no rule, or holds one that does. */
export type AdmissionOf = AdmissionRule | 'empty';

/** What is wrong in an admission as it is written: its rule, its place under the admission, its words. */
export interface IAdmissionFault {
  readonly rule: 'ADMISSION_EMPTY' | 'ADMISSION_UNIQUE';
  readonly fields: readonly number[];
  readonly message: string;
}

// definition

/** `(bead.file)`, when the file states it. */
export const fileOptionsOf = (desc: DescFile): File | undefined => {
  return hasOption(desc, fileOption) ? getOption(desc, fileOption) : undefined;
};

/** `(bead.service)`, when the service states it: a Bead service. */
export const serviceOptionsOf = (desc: DescService): Service | undefined => {
  return hasOption(desc, serviceOption) ? getOption(desc, serviceOption) : undefined;
};

/** `(bead.procedure)`, when the rpc states it. */
export const procedureOptionsOf = (desc: DescMethod): Procedure | undefined => {
  return hasOption(desc, procedureOption) ? getOption(desc, procedureOption) : undefined;
};

/** `(bead.failure)`, when the enum value states it. */
const failureOptionsOf = (desc: DescEnumValue): Failure | undefined => {
  return hasOption(desc, failureOption) ? getOption(desc, failureOption) : undefined;
};

/** `(bead.failure).http_status`, when the enum value states one but 0. */
export const httpStatusOf = (desc: DescEnumValue): number | undefined => {
  const status = failureOptionsOf(desc)?.httpStatus ?? 0;

  return status === 0 ? undefined : status;
};

// one rule of an `all_of`, by its `oneof`'s case; none where it states nothing
const listedOf = (rule: Admission_AllOf_Rule): ListedAdmissionRule | undefined => {
  switch (rule.rule.case) {
    case 'session': {
      return 'session';
    }
    case 'hook': {
      return { hook: rule.rule.value };
    }
    case undefined: {
      return undefined;
    }
  }
};

/** An admission's rule, by its `oneof`'s case: an `all_of` of one rule is that rule. */
export const admissionOf = (admission: Admission): AdmissionOf => {
  switch (admission.rule.case) {
    case 'none': {
      return 'none';
    }
    case 'session': {
      return 'session';
    }
    case 'hook': {
      return { hook: admission.rule.value };
    }
    case 'allOf': {
      const rules = admission.rule.value.rules.map(listedOf).filter((rule) => {
        return rule !== undefined;
      });
      const [first] = rules;

      if (first === undefined || rules.length < admission.rule.value.rules.length) {
        return 'empty';
      }

      return rules.length === 1 ? first : { allOf: rules };
    }
    case undefined: {
      return 'empty';
    }
  }
};

/** What is wrong in `admission`, a rule named by its rank, since buf places no rule past the first. */
export const admissionFaultsOf = (admission: Admission): readonly IAdmissionFault[] => {
  if (admission.rule.case === undefined) {
    return [
      {
        rule: 'ADMISSION_EMPTY',
        fields: [],
        message: 'an admission that states no rule: none, session, a hook, or an all_of of several',
      },
    ];
  }

  if (admission.rule.case !== 'allOf') {
    return [];
  }

  const rules = admission.rule.value.rules.map(listedOf);

  if (rules.length === 0) {
    return [
      {
        rule: 'ADMISSION_EMPTY',
        fields: [FIELD.ADMISSION_ALL_OF],
        message: 'an all_of that states no rule: session or a hook, two at least',
      },
    ];
  }

  const fieldsOf = (index: number): readonly number[] => {
    return [FIELD.ADMISSION_ALL_OF, FIELD.ALL_OF_RULES, index];
  };
  const empty = rules.flatMap((rule, index): readonly IAdmissionFault[] => {
    return rule === undefined
      ? [
          {
            rule: 'ADMISSION_EMPTY',
            fields: fieldsOf(index),
            message: `rule ${String(index + 1)} of its all_of states nothing: session or a hook`,
          },
        ]
      : [];
  });

  if (empty.length > 0) {
    return empty;
  }

  return repeatedRulesOf(
    rules.filter((rule) => {
      return rule !== undefined;
    })
  ).map(({ text, first, again }) => {
    return {
      rule: 'ADMISSION_UNIQUE',
      fields: fieldsOf(again),
      message: `${text} stands twice in its all_of, at ${String(first + 1)} and ${String(again + 1)}`,
    };
  });
};

/** The source info path of a declaration's Bead option, then of `fields` within it. */
export const optionPathOf = (
  declaration: readonly number[],
  details: { readonly options: number; readonly fields?: readonly number[] }
): number[] => {
  return [...declaration, details.options, OPTIONS_NUMBER, ...(details.fields ?? [])];
};
