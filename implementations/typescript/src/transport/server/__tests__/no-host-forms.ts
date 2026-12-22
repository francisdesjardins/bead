interface INoHostForm {
  readonly authority: string | null;
  readonly fields: readonly (readonly [string, string])[];
}

/** The requests that name no host over HTTP/2 (spec 15.12), in the order the reset twins send them. */
export const NO_HOST_FORMS: readonly INoHostForm[] = Object.freeze([
  // an authority alone, then an empty one beside an empty host
  ...[
    'a%41.test',
    'a*b.test',
    'a;b=c',
    'a+b.test',
    '[v1.bead]',
    '[abcd]',
    '[::1.2.3]',
    '[::1.2.3.04]',
    'localhost:',
    '[::1]:',
    'bad host',
    ':8080',
    ':0',
    '',
  ].map((authority) => {
    return { authority, fields: [] };
  }),
  { authority: '', fields: [['host', '']] },
  // a host alone, then in two lines, then neither
  { authority: null, fields: [['host', 'a*b.test']] },
  { authority: null, fields: [['host', '']] },
  {
    authority: null,
    fields: [
      ['host', 'localhost'],
      ['host', 'localhost'],
    ],
  },
  {
    authority: null,
    fields: [
      ['host', 'localhost'],
      ['host', ''],
    ],
  },
  { authority: null, fields: [] },
  // beside an Expect it does not meet
  { authority: '', fields: [['expect', 'foo']] },
  {
    authority: null,
    fields: [
      ['host', ''],
      ['expect', 'foo'],
    ],
  },
  { authority: null, fields: [['expect', 'foo']] },
]);
