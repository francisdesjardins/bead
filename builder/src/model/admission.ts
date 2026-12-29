// ── Admission ─────────────────────────────────────────────────────────────────

// Who may call a procedure, as a blueprint says it, and the one way every reader goes through its
// rules: none, one, or several in their order.

// types

/** One rule of an admission of several: a call with a session, or a hook by its name. */
export type ListedAdmissionRule = 'session' | { readonly hook: string };

/** Who may call a procedure: every call, a call with a session, a named hook, or several of the last two. */
export type AdmissionRule =
  | 'none'
  | ListedAdmissionRule
  | { readonly allOf: readonly ListedAdmissionRule[] };

// definition

/** The rules a call is asked, in their order: none where every call is admitted. */
export const rulesOf = (admission: AdmissionRule): readonly ListedAdmissionRule[] => {
  if (admission === 'none') {
    return [];
  }

  return typeof admission === 'object' && 'allOf' in admission ? admission.allOf : [admission];
};

/** Whether `admission` holds several rules. */
export const holdsSeveral = (admission: AdmissionRule): boolean => {
  return rulesOf(admission).length > 1;
};

/** The hooks `admission` names, in its rules' order. */
export const hooksIn = (admission: AdmissionRule): readonly string[] => {
  return rulesOf(admission).flatMap((rule) => {
    return typeof rule === 'object' ? [rule.hook] : [];
  });
};

/** A rule as a finding names it: `session`, or `the hook staff`. */
export const ruleTextOf = (rule: ListedAdmissionRule): string => {
  return typeof rule === 'object' ? `the hook ${rule.hook}` : rule;
};

/** An admission as a finding names it: `none`, or its rules in their order. */
export const admissionTextOf = (admission: AdmissionRule): string => {
  return rulesOf(admission).map(ruleTextOf).join(', then ') || 'none';
};

/** Each rule of `rules` that repeats an earlier one, with the place each stands at, from 0. */
export const repeatedRulesOf = (
  rules: readonly ListedAdmissionRule[]
): readonly { readonly text: string; readonly first: number; readonly again: number }[] => {
  const texts = rules.map(ruleTextOf);

  return texts.flatMap((text, again) => {
    const first = texts.indexOf(text);

    return first === again ? [] : [{ text, first, again }];
  });
};
