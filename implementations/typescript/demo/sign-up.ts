// ── Demo sign-up ──────────────────────────────────────────────────────────────

// The sign-up form, over the service beadc generated from proto/demo/v1/sign_up.proto: its request
// held to the rules of its .proto, by the server before its resolver, or by the client before it
// goes when the form asks it to. A refusal, PAYLOAD_INVALID, is read by the runtime's reader, and
// each violation it carries is bound to the field its path names; one of no field is shown above
// the form. The guests are a repeated field, one email a line of their box.

// dependencies

import type { IClient } from '../src/client-types';
import { CredentialScheme, FailureError } from '../src/websocket/websocket-client';
import { type IReadViolations, type IViolation, violationsOf } from '../src/service/service';
import { SignUpClient } from './generated/demo/v1/sign_up_bead';
import { curlOf, openApiDocument, refusedOf, welcomedOf } from './over-http';

// interfaces

/** A field of the form: its input, its hint, and where its violations are written. */
interface IField {
  hint: HTMLElement;
  input: HTMLInputElement | HTMLTextAreaElement;
  messages: HTMLElement;
}

/** What the form is given besides its client: how the page says why a call failed. */
interface ISignUpOptions {
  reasonOf: (reason: unknown) => string;
}

// types

/** The form's fields, in the order of their numbers in the .proto, which a refusal keeps. */
type FieldName = (typeof FIELDS)[number];

/** What the form holds, as its inputs hold it: text, the guests one a line. */
type Filled = Readonly<Record<FieldName, string>>;

// constants

const FIELDS = Object.freeze(['name', 'seats', 'email', 'phone', 'guests'] as const);

/** A sign-up its rules take: a name, two seats, and an email alone. */
const VALID: Filled = Object.freeze({
  email: 'ada@example.org',
  guests: '',
  name: 'ada',
  phone: '',
  seats: '2',
});

/**
 * A sign-up every field of which breaks a rule: a name off its pattern, seats past 10, an email with
 * no dot in its domain, a phone with no +, and both an email and a phone, which the message's own
 * rule refuses, of no field.
 */
const BROKEN: Filled = Object.freeze({
  email: 'ada@example',
  guests: '',
  name: '9 Lives!',
  phone: '555-0100',
  seats: '12',
});

/**
 * The broken sign-up with twelve guests, past their 8, none an email: 18 violations, more than the
 * server's detail of 1,024 bytes holds, so its closing line counts the rest (spec 18.6).
 */
const PAST_BOUND: Filled = Object.freeze({
  ...BROKEN,
  guests: Array.from({ length: 12 }, (_, index) => {
    return `guest${String(index + 1)}@example`;
  }).join('\n'),
});

// what an int32 holds
const INT32_LOWEST = -(2 ** 31);
const INT32_HIGHEST = 2 ** 31 - 1;

const WHOLE = /^[+-]?\d+$/u;

/** A call the form makes presents no credential: the procedure admits every call. */
const PUBLIC = Object.freeze({ credential: { scheme: CredentialScheme.NONE }, timeout: 5_000 });

// helpers

const elementOf = (id: string): HTMLElement => {
  const element = document.getElementById(id);

  if (element === null) {
    throw new Error(`the page has no #${id}`);
  }

  return element;
};

const isField = (name: string): name is FieldName => {
  return (FIELDS as readonly string[]).includes(name);
};

/**
 * The seats, as an int32 holds them: a whole number, held within the type, where the rules judge
 * it; anything else 0, which they refuse too.
 */
const seatsOf = (text: string): number => {
  const trimmed = text.trim();

  return WHOLE.test(trimmed) ? Math.min(Math.max(Number(trimmed), INT32_LOWEST), INT32_HIGHEST) : 0;
};

/** The field a violation's path names: its first element (spec 18.4), none for the message's own. */
const fieldOf = ({ fieldPath }: IViolation): FieldName | undefined => {
  const [first = ''] = (fieldPath ?? '').split(/[.[]/u);

  return isField(first) ? first : undefined;
};

/** The guests, as their box holds them: one a line, a blank line none. */
const guestsOf = (text: string): string[] => {
  return text
    .split('\n')
    .map((line) => {
      return line.trim();
    })
    .filter((line) => {
      return line !== '';
    });
};

/**
 * A violation's words, as the reader gave them, else its rule's id. A path that is not a field's
 * name alone is said with them: an item's `guests[1]`, or a path the form holds no field of.
 */
const wordsOf = (violation: IViolation): string => {
  const words = violation.message ?? violation.ruleId;
  const { fieldPath } = violation;

  return fieldPath === undefined || isField(fieldPath) ? words : `${fieldPath}: ${words}`;
};

const plural = (count: number, word: string): string => {
  return `${String(count)} ${word}${count === 1 ? '' : 's'}`;
};

/**
 * What the closing line said of the violations the detail left out: none, `and N more`, or a stop;
 * and, where the detail holds no closing line, that its reader's bound cut it, what it left out
 * uncounted (spec 18.7): a server's whole detail read under the client's 256 bytes
 */
const closingOf = ({ more, stopped }: IReadViolations): string => {
  if (stopped === true) {
    return ', stopped at the first';
  }

  if (more === undefined) {
    return ", and more the detail's bound cut, uncounted";
  }

  return more === 0 ? '' : `, and ${String(more)} more`;
};

// definition

/**
 * The sign-up form, on `client`: filled with a sign-up its rules take, sent by its own requester,
 * which judges it first when "Validate before sending" is checked.
 */
export const mountSignUp = (client: IClient, { reasonOf }: ISignUpOptions): void => {
  // a form and its judging options, as the page declares them
  const form = elementOf('sign-up') as HTMLFormElement;
  const validates = elementOf('sign-up-validates') as HTMLInputElement;
  const failFast = elementOf('sign-up-fail-fast') as HTMLInputElement;
  const shortDetail = elementOf('sign-up-short-detail') as HTMLInputElement;
  // * an alert holding a list, so the list keeps its semantics
  const unbound = elementOf('sign-up-unbound');
  const unboundList = elementOf('sign-up-unbound-list');
  const status = elementOf('sign-up-status');
  const fields = Object.fromEntries(
    FIELDS.map((name) => {
      return [
        name,
        {
          hint: elementOf(`sign-up-${name}-hint`),
          input: elementOf(`sign-up-${name}`) as HTMLInputElement | HTMLTextAreaElement,
          messages: elementOf(`sign-up-${name}-messages`),
        },
      ];
    })
  ) as Record<FieldName, IField>;
  // * one client side a way of sending: `validates` is each's, as it is built
  const sent = new SignUpClient(client);
  const judged = new SignUpClient(client, { validates: true });
  const firstJudged = new SignUpClient(client, { failFast: true, validates: true });

  // * the detail's bound is the client's, built as the page loads (page.ts reads `?detail=short`):
  // the box says which the page runs under, and a change reloads it under the other, on this tab
  const url = new URL(location.href);
  shortDetail.checked = url.searchParams.get('detail') === 'short';
  shortDetail.addEventListener('change', () => {
    if (shortDetail.checked) {
      url.searchParams.set('detail', 'short');
    } else {
      url.searchParams.delete('detail');
    }

    url.hash = 'rules';
    location.assign(url);
  });

  // a field as it was before any refusal: described by its hint alone
  const clearField = ({ hint, input, messages }: IField): void => {
    input.removeAttribute('aria-invalid');
    input.setAttribute('aria-describedby', hint.id);
    messages.replaceChildren();
    messages.hidden = true;
  };

  const clearAll = (): void => {
    for (const field of Object.values(fields)) {
      clearField(field);
    }

    unboundList.replaceChildren();
    unbound.hidden = true;
  };

  // * the page's own origin where its server is one, the internal demo's where it is a worker
  const origin = document.body.dataset['beadTransport'] === 'worker' ? undefined : location.origin;
  const httpRequest = elementOf('sign-up-http-request');
  const httpAnswer = elementOf('sign-up-http-answer');

  elementOf('sign-up-openapi-document').textContent = openApiDocument();

  const requestOf = () => {
    return {
      email: fields.email.input.value,
      guests: guestsOf(fields.guests.input.value),
      name: fields.name.input.value,
      phone: fields.phone.input.value,
      seats: seatsOf(fields.seats.input.value),
    };
  };

  const showRequest = (): void => {
    httpRequest.textContent = curlOf(requestOf(), { origin });
  };

  const fill = (filled: Filled): void => {
    clearAll();

    for (const name of FIELDS) {
      fields[name].input.value = filled[name];
    }

    status.textContent = '—';
    showRequest();
  };

  const itemOf = (text: string): HTMLLIElement => {
    const item = document.createElement('li');

    item.textContent = text;

    return item;
  };

  // * each violation under the input its path names, the input marked and described by them; one of
  // no field above the form; then the first field refused takes the focus, in the order of the form
  const showRefusal = (read: IReadViolations): void => {
    const bound = new Map<FieldName, IViolation[]>();
    const left: IViolation[] = [];

    for (const violation of read.violations) {
      const name = fieldOf(violation);

      if (name === undefined) {
        left.push(violation);
      } else {
        bound.set(name, [...(bound.get(name) ?? []), violation]);
      }
    }

    for (const [name, violations] of bound) {
      const { hint, input, messages } = fields[name];

      messages.replaceChildren(
        ...violations.map((violation) => {
          return itemOf(wordsOf(violation));
        })
      );
      messages.hidden = false;
      input.setAttribute('aria-invalid', 'true');
      input.setAttribute('aria-describedby', `${messages.id} ${hint.id}`);
    }

    unboundList.replaceChildren(
      ...left.map((violation) => {
        return itemOf(wordsOf(violation));
      })
    );
    unbound.hidden = left.length === 0;

    const first = FIELDS.find((name) => {
      return bound.has(name);
    });

    (first === undefined ? unbound : fields[first].input).focus();
  };

  const send = async (): Promise<void> => {
    const isJudged = validates.checked;
    const requester = isJudged ? (failFast.checked ? firstJudged : judged) : sent;

    clearAll();
    status.textContent = isJudged ? 'judging, then sending…' : 'sending…';

    showRequest();

    try {
      const { welcome } = await requester.signUp(requestOf(), PUBLIC);

      status.textContent = `signed up: ${welcome}`;
      httpAnswer.textContent = welcomedOf(welcome);
    } catch (reason) {
      // * over HTTP the gateway's server judges it by the same rules, whichever side judged it here
      if (reason instanceof FailureError) {
        httpAnswer.textContent = refusedOf(reason);
      }

      const read =
        reason instanceof FailureError ? violationsOf(reason) : { violations: [] as IViolation[] };

      if (read.violations.length === 0) {
        status.textContent = `refused: ${reasonOf(reason)}`;

        return;
      }

      // * a refusal raised here never left: the client judged it, and nothing went on the wire
      const where =
        reason instanceof FailureError && reason.origin === 'local'
          ? 'refused by the client before it went, nothing on the wire'
          : 'refused by the server before its resolver';

      status.textContent = `${where}: PAYLOAD_INVALID, ${plural(read.violations.length, 'violation')}${closingOf(read)}`;
      showRefusal(read);
    }
  };

  // a field changed is judged anew when sent: its messages go
  for (const field of Object.values(fields)) {
    const input: HTMLElement = field.input;

    input.addEventListener('input', () => {
      clearField(field);
      showRequest();
    });
  }

  validates.addEventListener('change', () => {
    failFast.disabled = !validates.checked;
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void send();
  });
  elementOf('sign-up-valid').addEventListener('click', () => {
    fill(VALID);
  });
  elementOf('sign-up-broken').addEventListener('click', () => {
    fill(BROKEN);
  });
  elementOf('sign-up-past-bound').addEventListener('click', () => {
    fill(PAST_BOUND);
  });
  fill(VALID);
};
