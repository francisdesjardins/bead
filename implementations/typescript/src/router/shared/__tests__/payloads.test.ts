import { randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { ProgrammerError } from '../../../transport/shared/errors';
import { namesOnce, PAYLOAD_CODECS, payloadCodecOf } from '../payloads';

// helpers

const BACKSLASH = String.fromCharCode(0x5c);
const ENCODER = new TextEncoder();

/** `text`'s bytes in UTF-8. */
const utf8 = (text: string): Uint8Array => {
  return ENCODER.encode(text);
};

/** What `act` throws, by its class and its message, its reason; none when it returns. */
const refusalOf = (act: () => unknown): [string, string] | undefined => {
  try {
    act();
  } catch (error) {
    return [(error as Error).name, (error as Error).message];
  }

  return undefined;
};

/** What `act` throws; none when it returns. */
const thrownBy = (act: () => unknown): Error | undefined => {
  try {
    act();
  } catch (error) {
    return error as Error;
  }

  return undefined;
};

/** `value` written by the `json` codec, as text. */
const written = (value: unknown): string => {
  return new TextDecoder().decode(PAYLOAD_CODECS.json.encode(value));
};

class Thing {
  readonly a = 1;
}

// definition

test('writes an integer past 2 to the 53 from its digits as the double nearest them', () => {
  const value = PAYLOAD_CODECS.json.decode(utf8('9007199254740993'));

  expect(written(value)).toBe('9007199254740992');
});

test('writes a string as written when it holds no escape and is UTF-8, and from its characters otherwise', () => {
  for (const [text, expected] of [
    ['"é<\u007f"', '"é<\u007f"'],
    ['"\\u0041\\u003e"', '"A>"'],
  ]) {
    expect(written(PAYLOAD_CODECS.json.decode(utf8(text!)))).toBe(expected);
  }

  expect(
    refusalOf(() => {
      return PAYLOAD_CODECS.json.decode(Uint8Array.of(0x22, 0xff, 0x22));
    })
  ).toEqual(['SyntaxError', 'not UTF-8']);
});

test('refuses a number past the largest double that an element parsed leniently holds as it is written', () => {
  for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    expect(
      refusalOf(() => {
        return PAYLOAD_CODECS.json.encode(value);
      })
    ).toEqual(['TypeError', 'not a finite number']);
  }

  expect(
    refusalOf(() => {
      return PAYLOAD_CODECS.json.decode(utf8('[1E400]'));
    })
  ).toEqual(['SyntaxError', 'a number past a double']);
});

test("gives spec 17's codecs by their encoding's name", () => {
  const raw = PAYLOAD_CODECS.raw.decode(new Uint8Array([1, 2]));

  expect(PAYLOAD_CODECS.raw.encode(raw)).toEqual(new Uint8Array([1, 2]));
  expect(PAYLOAD_CODECS.text.decode(utf8('Josée'))).toBe('Josée');
  expect(() => {
    return PAYLOAD_CODECS.text.decode(new Uint8Array([0xff]));
  }).toThrow();
  expect(PAYLOAD_CODECS.json.encode(PAYLOAD_CODECS.json.decode(utf8('{"b":2,"a":1}')))).toEqual(
    utf8('{"a":1,"b":2}')
  );
  expect(() => {
    return PAYLOAD_CODECS.json.decode(utf8('{"a":1,"a":2}'));
  }).toThrow('a name twice');
});

test("hands on the document it read when canonical, and the canonical form's otherwise", () => {
  for (const [text, canonical] of [
    ['{"a":1,"b":[-1.5,"x"]}', '{"a":1,"b":[-1.5,"x"]}'],
    ['1.0', '1'],
    ['-0', '0'],
    ['[-0,{"a":-0}]', '[0,{"a":0}]'],
    ['12345678901234567890', '12345678901234567000'],
    [
      '{"__prot\\u006f__":{"a":[1,-0,1E2,"\\n",true,null]},"2":false,"1":0}',
      '{"1":0,"2":false,"__proto__":{"a":[1,0,100,"\\n",true,null]}}',
    ],
  ]) {
    const read = PAYLOAD_CODECS.json.decode(utf8(text!));

    expect(written(read)).toBe(canonical);
  }

  expect(PAYLOAD_CODECS.json.decode(utf8('1.0'))).toBe(1);
});

test.describe('the json codec', () => {
  // spec 17.2
  test('refuses what it does not read, each in its own words, with a SyntaxError', () => {
    const refusals: [bytes: Uint8Array, words: string][] = [
      [new Uint8Array([0x22, 0xff, 0x22]), 'not UTF-8'],
      [new Uint8Array([0xef, 0xbb, 0xbf, 0x31]), 'a byte order mark'],
      [utf8(`${'['.repeat(65)}${']'.repeat(65)}`), 'nested past 64'],
      [utf8('{"a":1,"a":2}'), 'a name twice'],
      [utf8(`"${BACKSLASH}ud800"`), 'a surrogate alone'],
      [utf8(`{"${BACKSLASH}udc00":1}`), 'a surrogate alone'],
      [utf8('1E400'), 'a number past a double'],
    ];

    for (const [bytes, words] of refusals) {
      expect(
        refusalOf(() => {
          return PAYLOAD_CODECS.json.decode(bytes);
        }),
        words
      ).toEqual(['SyntaxError', words]);
    }

    // * the rest not JSON, JSON.parse's words in its cause
    for (const text of ['', '[1,]']) {
      const thrown = thrownBy(() => {
        return PAYLOAD_CODECS.json.decode(utf8(text));
      });

      expect([thrown?.name, thrown?.message], text).toEqual(['SyntaxError', 'not JSON']);
      expect(thrown?.cause, text).toBeInstanceOf(SyntaxError);
    }
  });

  test('refuses a string never closed as not JSON, its scan bounded by the text', () => {
    expect(
      refusalOf(() => {
        return PAYLOAD_CODECS.json.decode(utf8(`"${'x'.repeat(1_000)}`));
      })?.[1]
    ).toBe('not JSON');
  });

  test('refuses 16 MiB of nested arrays within a second, building nothing past 64', () => {
    const half = 8 * 1024 * 1024;
    const bytes = utf8(`${'['.repeat(half)}${']'.repeat(half)}`);
    const started = performance.now();

    expect(
      refusalOf(() => {
        return PAYLOAD_CODECS.json.decode(bytes);
      })
    ).toEqual(['SyntaxError', 'nested past 64']);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test('reads −0 as 0 at every depth, and a member named __proto__ as a member', () => {
    expect(PAYLOAD_CODECS.json.decode(utf8('[-0,{"a":-0}]'))).toStrictEqual([0, { a: 0 }]);

    const read = PAYLOAD_CODECS.json.decode(utf8('{"__proto__":{"a":1},"b":2}')) as object;

    expect(Object.hasOwn(read, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(read)).toBe(Object.prototype);
    expect(written(read)).toBe('{"__proto__":{"a":1},"b":2}');
  });

  test('normalizes negative zero before a JSON payload is given to its type', () => {
    // * this side's type is the JSON value read: each spelling of −0 reaches it as 0
    for (const text of ['-0', '-0.0', '-0e0']) {
      expect(Object.is(PAYLOAD_CODECS.json.decode(utf8(text)), 0)).toBe(true);
    }

    const read = PAYLOAD_CODECS.json.decode(utf8('[-0,-0.0,-0e0]')) as unknown[];

    expect(
      read.map((value) => {
        return Object.is(value, 0);
      })
    ).toEqual([true, true, true]);
  });

  test('reads a name that holds an escape as its escapes say, whatever an object of its shape held before', () => {
    // * a name drawn per run, so that no object read before in this process has its shape
    const first = `onTheLedge${randomBytes(8).toString('hex')}`;
    const namesOf = (text: string): string[] => {
      return Object.keys(PAYLOAD_CODECS.json.decode(utf8(text)) as object);
    };

    // V8 reads the second name as the first, each of two characters once read, the first holding a
    // backslash
    expect(namesOf(`{"${first}":1,"q${BACKSLASH}${BACKSLASH}":1}`)).toEqual([
      first,
      `q${BACKSLASH}`,
    ]);
    expect(namesOf(`{"${first}":2,"q${BACKSLASH}"":2}`)).toEqual([first, 'q"']);
    expect(namesOf(`{"${first}":3,"${BACKSLASH}u0071${BACKSLASH}"":3}`)).toEqual([first, 'q"']);
  });

  test('builds a payload whose name holds an escape as JSON.parse builds one, a member named __proto__ its own', () => {
    const read = PAYLOAD_CODECS.json.decode(
      utf8(
        `{"__prot${BACKSLASH}u006f__":{"a":[1,-0,1E2,"${BACKSLASH}n",true,null]},"2":false,"1":0}`
      )
    ) as object;

    expect(Object.hasOwn(read, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(read)).toBe(Object.prototype);
    expect(Object.keys(read)).toEqual(['1', '2', '__proto__']);
    expect(written(read)).toBe(
      `{"1":0,"2":false,"__proto__":{"a":[1,0,100,"${BACKSLASH}n",true,null]}}`
    );
  });

  // spec 17.2
  test('refuses what JSON has no value for, each in its own words, with a TypeError', () => {
    const holed: unknown[] = [];

    holed[1] = 2;

    const refusals: [value: unknown, words: string][] = [
      [undefined, 'undefined'],
      [{ a: undefined }, 'undefined'],
      [() => {}, 'function'],
      [1n, 'bigint'],
      [Symbol('a'), 'symbol'],
      [new Date(0), 'an object of Date'],
      [new Map(), 'an object of Map'],
      [new Thing(), 'an object of Thing'],
      [holed, 'an array with a hole'],
    ];

    for (const [value, what] of refusals) {
      const thrown = thrownBy(() => {
        return PAYLOAD_CODECS.json.encode(value);
      });

      expect([thrown?.name, thrown?.message], what).toEqual(['TypeError', 'no JSON value']);
      expect((thrown?.cause as Error | undefined)?.message, what).toBe(
        `a json value holds what JSON has no value for, ${what}`
      );
    }

    for (const [value, words] of [
      [Number.NaN, 'not a finite number'],
      [[-Infinity], 'not a finite number'],
      [`a${String.fromCharCode(0xdc00)}`, 'a surrogate alone'],
      [{ [String.fromCharCode(0xd800)]: 1 }, 'a surrogate alone'],
    ] as const) {
      expect(
        refusalOf(() => {
          return PAYLOAD_CODECS.json.encode(value);
        }),
        words
      ).toEqual(['TypeError', words]);
    }
  });

  test('refuses a value nested deeper than 64, a cycle among them', () => {
    const cycle: unknown[] = [];

    cycle.push(cycle);

    expect(
      refusalOf(() => {
        return PAYLOAD_CODECS.json.encode(cycle);
      })
    ).toEqual(['TypeError', 'nested past 64']);
  });

  test('refuses what does not write within an object one of whose names may be an array index', () => {
    for (const value of [{ 1: Number.NaN }, { 1: undefined }, { 1: 1, a: new Date(0) }]) {
      expect(
        refusalOf(() => {
          return PAYLOAD_CODECS.json.encode(value);
        })?.[0],
        String(Object.values(value))
      ).toBe('TypeError');
    }
  });

  test("writes each object's names sorted by their UTF-16 code units, an array index's among them", () => {
    expect(written({ b: 1, 10: 2, 9: 3, '1a': 4 })).toBe('{"10":2,"1a":4,"9":3,"b":1}');
    expect(written({ z: [{ b: 1, a: 2 }], a: null })).toBe('{"a":null,"z":[{"a":2,"b":1}]}');
  });

  test('writes an object of no prototype, and a member named __proto__ as a member', () => {
    const value = Object.create(null) as Record<string, unknown>;

    value['b'] = true;
    Object.defineProperty(value, '__proto__', { enumerable: true, value: 'x' });

    expect(written(value)).toBe('{"__proto__":"x","b":true}');
  });
});

test.describe('the text codec', () => {
  test('reads UTF-8 strictly, a leading U+FEFF kept, and writes a string', () => {
    expect(
      refusalOf(() => {
        return PAYLOAD_CODECS.text.decode(new Uint8Array([0xc3]));
      })
    ).toEqual(['SyntaxError', 'not UTF-8']);
    expect(PAYLOAD_CODECS.text.decode(new Uint8Array([0xef, 0xbb, 0xbf, 0x31]))).toBe(
      `${String.fromCharCode(0xfeff)}1`
    );
    expect([...PAYLOAD_CODECS.text.encode('ok')]).toEqual([0x6f, 0x6b]);
  });

  test("refuses a string holding a surrogate alone with a TypeError, and takes what is not a string for its caller's error", () => {
    expect(
      refusalOf(() => {
        return PAYLOAD_CODECS.text.encode(String.fromCharCode(0xd800));
      })
    ).toEqual(['TypeError', 'a surrogate alone']);
    // * no refusal: a value no string is its caller's, as the C# side's ArgumentNullException is
    expect(
      refusalOf(() => {
        return PAYLOAD_CODECS.text.encode(1 as unknown as string);
      })
    ).toEqual(['ProgrammerError', 'a text payload is a string, not number']);
  });
});

test.describe('the raw codec', () => {
  test('reads and writes its bytes as they are', () => {
    const bytes = new Uint8Array([0xff, 0x00]);

    expect(PAYLOAD_CODECS.raw.decode(bytes)).toBe(bytes);
    expect(PAYLOAD_CODECS.raw.encode(bytes)).toBe(bytes);
  });
});

test.describe('payloadCodecOf', () => {
  test('payloadCodecOf freezes a codec of two functions, and refuses one that is not', () => {
    const decode = (bytes: Uint8Array): number => {
      return bytes.length;
    };
    const encode = (value: number): Uint8Array => {
      return new Uint8Array(value);
    };
    const codec = payloadCodecOf({ decode, encode });

    expect(Object.isFrozen(codec)).toBe(true);
    expect(codec.decode(new Uint8Array(3))).toBe(3);
    expect(codec.encode(2)).toEqual(new Uint8Array(2));

    for (const given of [undefined, null, {}, { decode }, { encode }, { decode, encode: 'x' }]) {
      expect(() => {
        return payloadCodecOf(given as never);
      }, JSON.stringify(given)).toThrow(ProgrammerError);
    }
  });
});

test.describe('namesOnce', () => {
  test('tells whether each object names each member once, by a well-formed name, its escapes read', () => {
    expect(namesOnce('[{"a":1},{"a":{"a":2}},"a","a"]')).toBe(true);
    expect(namesOnce('{"a":1,"b":{"c":1,"c":2}}')).toBe(false);
    expect(namesOnce(`{"a":1,"${BACKSLASH}u0061":2}`)).toBe(false);
    expect(namesOnce(`{"${BACKSLASH}ud800":1}`)).toBe(false);
  });
});

test('carries raw bytes as they are, and text in UTF-8 read strictly, its byte order mark kept', () => {
  const bytes = new Uint8Array([0, 255, 7]);

  expect(PAYLOAD_CODECS.raw.decode(bytes)).toEqual(bytes);
  expect(PAYLOAD_CODECS.raw.encode(bytes)).toEqual(bytes);
  expect(PAYLOAD_CODECS.text.decode(utf8('\uFEFFhé'))).toBe('\uFEFFhé');

  for (const refused of [new Uint8Array([0x68, 0xc3]), new Uint8Array([0xed, 0xa0, 0x80])]) {
    expect(() => {
      return PAYLOAD_CODECS.text.decode(refused);
    }).toThrow();
  }
});

test('writes a JSON value in its canonical form and a type through it', () => {
  const value = { b: 1, a: [true, null, 'x'] };

  expect(written(value)).toBe('{"a":[true,null,"x"],"b":1}');
  expect(PAYLOAD_CODECS.json.decode(PAYLOAD_CODECS.json.encode(value))).toEqual(value);

  const reading: { name: string; value: number } = { name: 't', value: 0.5 };
  const bytes = PAYLOAD_CODECS.json.encode(reading);

  expect(new TextDecoder().decode(bytes)).toBe('{"name":"t","value":0.5}');
  expect(PAYLOAD_CODECS.json.decode(bytes)).toEqual(reading);
});

test('refuses what a JSON payload does not read in its own words', () => {
  const cases: [Uint8Array, string][] = [
    [Uint8Array.of(0x22, 0xff, 0x22), 'not UTF-8'],
    [Uint8Array.of(0xef, 0xbb, 0xbf, 0x31), 'a byte order mark'],
    [new Uint8Array(), 'not JSON'],
    [utf8('[1,]'), 'not JSON'],
    [utf8('{"a":1,"a":2}'), 'a name twice'],
    [utf8('"abc'), 'not JSON'],
    [utf8(`"${BACKSLASH}ud800"`), 'a surrogate alone'],
    [utf8(`{"${BACKSLASH}udc00":1}`), 'a surrogate alone'],
    [utf8('1E400'), 'a number past a double'],
    [utf8(`[null,[true],"${BACKSLASH}u00e9",{"b":false},1E400]`), 'a number past a double'],
    [utf8(`${'['.repeat(65)}${']'.repeat(65)}`), 'nested past 64'],
  ];

  for (const [bytes, words] of cases) {
    expect(
      refusalOf(() => {
        return PAYLOAD_CODECS.json.decode(bytes);
      })
    ).toEqual(['SyntaxError', words]);
  }
});

test('refuses a JSON value that does not write and a text either way in its own words', () => {
  let deep: unknown = [];

  for (let depth = 1; depth < 65; depth += 1) {
    deep = [deep];
  }

  expect(
    refusalOf(() => {
      return PAYLOAD_CODECS.json.encode(deep);
    })
  ).toEqual(['TypeError', 'nested past 64']);
  expect(
    refusalOf(() => {
      return PAYLOAD_CODECS.text.decode(Uint8Array.of(0xc3));
    })
  ).toEqual(['SyntaxError', 'not UTF-8']);
});
