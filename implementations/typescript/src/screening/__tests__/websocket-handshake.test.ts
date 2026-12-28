import { expect, test } from '@playwright/test';
import { VECTORS } from '../../envelope/__tests__/vectors';
import {
  isOfferedList,
  refusalOfHandshake,
  toldOfHandshake,
  WEBSOCKET_REFUSALS,
  type IHandshakeRequestLike,
} from '../websocket-handshake';

// constants

const KEY = 'dGhlIHNhbXBsZSBub25jZQ==';

// RFC 6455 §1.3's handshake, from a host and an origin the server takes
const HANDSHAKE: readonly (readonly [string, string])[] = [
  ['Host', 'bead.test'],
  ['Upgrade', 'websocket'],
  ['Connection', 'Upgrade'],
  ['Sec-WebSocket-Key', KEY],
  ['Sec-WebSocket-Version', '13'],
];

const TAKEN = { hosts: ['bead.test'], origins: ['https://bead.example'] };

// helpers

/**
 * A request: the handshake's fields but those `without` names, then `fields`, in a request of
 * `method` and `httpVersion`, `GET` and `1.1` unless they say, at `url`, none unless it says.
 */
const requestOf = (
  fields: readonly (readonly [string, string])[] = [],
  {
    httpVersion = '1.1',
    method = 'GET',
    url,
    without = [],
  }: { httpVersion?: string; method?: string; url?: string; without?: readonly string[] } = {}
): IHandshakeRequestLike => {
  const kept = HANDSHAKE.filter(([name]) => {
    return !without.includes(name.toLowerCase());
  });

  return {
    httpVersion,
    method,
    rawHeaders: [...kept, ...fields].flat(),
    url,
  };
};

// the status and the mark the judgement answers `request` with; none for an upgrade it takes
const answerOf = (request: IHandshakeRequestLike) => {
  const refusal = refusalOfHandshake(request, TAKEN);

  return refusal === undefined ? 'taken' : [refusal.status, refusal.refusal];
};

const HOST = [400, undefined];
const HOST_REFUSED = [403, WEBSOCKET_REFUSALS.HOST];
const METHOD = [405, WEBSOCKET_REFUSALS.METHOD];
const UPGRADE = [426, WEBSOCKET_REFUSALS.UPGRADE];
const VERSION = [426, WEBSOCKET_REFUSALS.VERSION];
const MALFORMED = [400, WEBSOCKET_REFUSALS.MALFORMED];
const ORIGIN = [403, WEBSOCKET_REFUSALS.ORIGIN];

// definition

test('the subprotocol lists', () => {
  for (const { name, protocols, taken } of VECTORS.subprotocolLists) {
    expect(isOfferedList(protocols), name).toBe(taken);
  }

  expect(isOfferedList(undefined)).toBe(true);
  expect(isOfferedList(null)).toBe(false);
  expect(isOfferedList('echo')).toBe(false);
  expect(isOfferedList([null])).toBe(false);
  expect(isOfferedList(Array.from({ length: 1 }))).toBe(false);
});

test.describe('refusalOfHandshake', () => {
  test('names each refusal of its own as spec 15.6 marks it', () => {
    expect(WEBSOCKET_REFUSALS).toEqual({
      BUSY: 'busy',
      HOST: 'host-refused',
      MALFORMED: 'malformed',
      METHOD: 'method-refused',
      ORIGIN: 'origin-refused',
      UPGRADE: 'upgrade-required',
      VERSION: 'version-refused',
    });
    expect(Object.isFrozen(WEBSOCKET_REFUSALS)).toBe(true);
  });

  test("writes each answer whole: marked, never stored nor sniffed, empty, its connection closed, and HTTP's own unmarked", () => {
    const marked = (refusal: string, fields: Record<string, string> = {}) => {
      return {
        'bead-refusal': refusal,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        ...fields,
        'content-length': '0',
        connection: 'upgrade' in fields ? 'upgrade, close' : 'close',
      };
    };
    const whole = (request: IHandshakeRequestLike) => {
      const refusal = refusalOfHandshake(request, TAKEN);

      return refusal === undefined
        ? undefined
        : { fields: { ...refusal.fields }, refusal: refusal.refusal, status: refusal.status };
    };

    expect([
      whole(requestOf([], { without: ['host'] })),
      whole(requestOf([['Host', 'elsewhere.test']], { without: ['host'] })),
      whole(requestOf([], { method: 'POST' })),
      whole(requestOf([], { without: ['upgrade'] })),
      whole(requestOf([['Sec-WebSocket-Version', '8']], { without: ['sec-websocket-version'] })),
      whole(requestOf([], { without: ['sec-websocket-key'] })),
      whole(requestOf([['Origin', 'https://elsewhere.test']])),
    ]).toEqual([
      {
        fields: { 'content-length': '0', connection: 'close' },
        refusal: undefined,
        status: 400,
      },
      { fields: marked('host-refused'), refusal: 'host-refused', status: 403 },
      {
        fields: marked('method-refused', { allow: 'GET, HEAD' }),
        refusal: 'method-refused',
        status: 405,
      },
      {
        fields: marked('upgrade-required', { upgrade: 'websocket' }),
        refusal: 'upgrade-required',
        status: 426,
      },
      {
        fields: marked('version-refused', {
          upgrade: 'websocket',
          'sec-websocket-version': '13',
        }),
        refusal: 'version-refused',
        status: 426,
      },
      { fields: marked('malformed'), refusal: 'malformed', status: 400 },
      { fields: marked('origin-refused'), refusal: 'origin-refused', status: 403 },
    ]);
  });

  test('takes a handshake well formed, its fields read as lists in any ASCII case, without the whitespace around them', () => {
    expect(
      [
        requestOf(),
        requestOf([['Upgrade', 'WebSocket']], { without: ['upgrade'] }),
        requestOf([['Upgrade', 'h2c, websocket']], { without: ['upgrade'] }),
        requestOf(
          [
            ['Upgrade', 'h2c'],
            ['Upgrade', 'websocket'],
          ],
          { without: ['upgrade'] }
        ),
        requestOf([['Connection', 'keep-alive, UPGRADE']], { without: ['connection'] }),
        requestOf(
          [
            ['Connection', 'keep-alive'],
            ['Connection', 'upgrade'],
          ],
          { without: ['connection'] }
        ),
        requestOf([['Content-Length', '0']]),
        requestOf([['Content-Length', '00']]),
        requestOf([['Sec-WebSocket-Key', 'AAAAAAAAAAAAAAAAAAAAAA==']], {
          without: ['sec-websocket-key'],
        }),
        requestOf([['Upgrade', 'h2c ,\twebsocket']], { without: ['upgrade'] }),
        requestOf([['Sec-WebSocket-Key', 'abcdefghijklmnopqrstuw==']], {
          without: ['sec-websocket-key'],
        }),
        requestOf([['Connection', 'keep-alive\t, upgrade']], { without: ['connection'] }),
        requestOf([['Sec-WebSocket-Protocol', 'bead, chat']]),
        requestOf([
          ['Sec-WebSocket-Protocol', 'bead'],
          ['Sec-WebSocket-Protocol', 'chat'],
        ]),
        requestOf([['Sec-WebSocket-Extensions', ';;;']]),
        requestOf([['Origin', 'http://bead.test']]),
        requestOf([['Origin', 'https://bead.example']]),
        requestOf([['host', 'BEAD.test']], { without: ['host'] }),
      ].map(answerOf)
    ).toEqual(
      Array.from({ length: 18 }, () => {
        return 'taken';
      })
    );
  });

  test('refuses what HTTP refuses of its own first, a Host missing, repeated or no host, unmarked', () => {
    expect(
      [
        requestOf([], { without: ['host'] }),
        requestOf([['Host', 'bead.test']]),
        requestOf([['Host', 'bead.test']], { method: 'POST' }),
        requestOf([['Host', 'bad host']], { method: 'POST', without: ['host'] }),
        requestOf([['Host', 'bead.test:80x']], { without: ['host'] }),
        requestOf([['Host', '[::1%25eth0]']], { without: ['host'] }),
        requestOf([['Host', 'bead.test']], { httpVersion: '1.0' }),
      ].map(answerOf)
    ).toEqual([HOST, HOST, HOST, HOST, HOST, HOST, HOST]);

    // an HTTP/1.0 request may name none, which names no host taken, and asks no WebSocket
    expect(answerOf(requestOf([], { httpVersion: '1.0', without: ['host'] }))).toEqual(
      HOST_REFUSED
    );
    expect(
      refusalOfHandshake(requestOf([], { httpVersion: '1.0', without: ['host'] }), {
        hosts: ['*'],
        origins: [],
      })?.refusal
    ).toBe(WEBSOCKET_REFUSALS.UPGRADE);
  });

  test('refuses first, unmarked, a field holding a control character but a tab or an octet past ASCII, or whose value starts or ends with a space or a tab, whatever else the request holds', () => {
    // in Origin, in a field it never reads, in its Host; from a host it does not take, under
    // another method, with no upgrade
    expect(
      [
        requestOf([['Origin', 'http://café.example']]),
        requestOf([['X-Other', 'café']]),
        requestOf([['X-Other', 'a\u0007b']]),
        requestOf([['X-Other', 'a\u007Fb']]),
        requestOf(
          [
            ['Host', 'béad.test'],
            ['Origin', 'https://elsewhere.test'],
          ],
          { without: ['host'] }
        ),
        requestOf([['X-Other', 'café']], { method: 'POST', without: ['upgrade'] }),
        // padded, which HTTP/1.1's parser strips before any request reaches the transport
        requestOf([['Sec-WebSocket-Key', `  ${KEY}\t`]], { without: ['sec-websocket-key'] }),
        requestOf([['Sec-WebSocket-Version', ' 13 ']], { without: ['sec-websocket-version'] }),
      ].map(answerOf)
    ).toEqual(
      Array.from({ length: 8 }, () => {
        return HOST;
      })
    );
    // a tab is taken, and the origin judged as any other
    expect(answerOf(requestOf([['Origin', 'http://a.example\tb']]))).toEqual(ORIGIN);
  });

  test('refuses first, unmarked, a target holding an octet other than visible ASCII or a path whose percent-decoding holds NUL, whatever else the request holds, over HTTP/2 among it, and takes one percent-encoded', () => {
    // in its path or its query, in absolute-form; from a host it does not take, under another
    // method, with no upgrade, over HTTP/2
    expect(
      [
        requestOf([], { url: '/?a\u0001b' }),
        requestOf([], { url: '/\u007F' }),
        requestOf([], { url: '/a\tb' }),
        requestOf([], { url: '/é' }),
        requestOf([], { url: '/%00' }),
        requestOf([], { url: 'http://bead.test/a\u0001b' }),
        requestOf([['Host', 'elsewhere.test']], { url: '/\u0001', without: ['host'] }),
        requestOf([], { method: 'POST', url: '/\u0001', without: ['upgrade'] }),
        requestOf([], { httpVersion: '2.0', url: '/\u0001' }),
      ].map(answerOf)
    ).toEqual(
      Array.from({ length: 9 }, () => {
        return HOST;
      })
    );
    // what a target percent-encodes is no octet of it, NUL in a query among them
    expect(answerOf(requestOf([], { url: '/?a%01%00' }))).toBe('taken');
  });

  test('refuses first, unmarked, a Content-Length other than one line of digits alone, in a request with no Transfer-Encoding, whatever else the request holds', () => {
    // a word, nothing, a sign, a space, a list, one number twice in one line or in two, two numbers;
    // from a host it does not take, under another method, with no upgrade
    expect(
      [
        requestOf([['Content-Length', 'abc']]),
        requestOf([['Content-Length', '']]),
        requestOf([['Content-Length', '+0']]),
        requestOf([['Content-Length', '-0']]),
        requestOf([['Content-Length', '0 0']]),
        requestOf([['Content-Length', '0, 0']]),
        requestOf([['Content-Length', '0, 1']]),
        requestOf([
          ['Content-Length', '0'],
          ['Content-Length', '0'],
        ]),
        requestOf([
          ['Content-Length', '0'],
          ['Content-Length', '00'],
        ]),
        requestOf([
          ['Content-Length', '0'],
          ['Content-Length', '5'],
        ]),
        requestOf(
          [
            ['Host', 'elsewhere.test'],
            ['Content-Length', 'abc'],
          ],
          { without: ['host'] }
        ),
        requestOf([['Content-Length', 'abc']], { method: 'POST', without: ['upgrade'] }),
      ].map(answerOf)
    ).toEqual(
      Array.from({ length: 12 }, () => {
        return HOST;
      })
    );
    // one line of digits alone is a length, read as the number it is
    expect(
      [requestOf([['Content-Length', '000']]), requestOf([['Content-Length', '7']])].map(answerOf)
    ).toEqual(['taken', MALFORMED]);
  });

  // spec 15.2, 15.12; RFC 9110 §8.6
  test('refuses first, unmarked, a Content-Length whose number passes 2⁶³ − 1, leading zeros read by value, whatever else the request holds', () => {
    const lengthOf = (value: string) => {
      return [
        requestOf([['Content-Length', value]]),
        requestOf(
          [
            ['Host', 'elsewhere.test'],
            ['Content-Length', value],
          ],
          { without: ['host'] }
        ),
        requestOf([['Content-Length', value]], { method: 'POST', without: ['upgrade'] }),
      ];
    };

    // 2⁶³, in 19 digits and in 23; 19 nines; 2⁶⁴ − 1 and 2⁶⁴, which Node's parser hands on and
    // answers itself; 23 nines; each as it is, from a host it does not take and under another method
    expect(
      [
        '9223372036854775808',
        '00009223372036854775808',
        '9'.repeat(19),
        '18446744073709551615',
        '18446744073709551616',
        '9'.repeat(23),
      ]
        .flatMap(lengthOf)
        .map(answerOf)
    ).toEqual(
      Array.from({ length: 18 }, () => {
        return HOST;
      })
    );
    // 2⁶³ − 1, in 19 digits and in 23, is a length: the content it declares is malformed, after its
    // host; and 0 at any width is none
    expect(
      ['9223372036854775807', '00009223372036854775807', '0'.repeat(40)].map((value) => {
        return answerOf(requestOf([['Content-Length', value]]));
      })
    ).toEqual([MALFORMED, MALFORMED, 'taken']);
    expect(
      answerOf(
        requestOf(
          [
            ['Host', 'elsewhere.test'],
            ['Content-Length', '9223372036854775807'],
          ],
          { without: ['host'] }
        )
      )
    ).toEqual(HOST_REFUSED);
  });

  test('refuses first, unmarked, a Content-Length beside a Transfer-Encoding, in either order, whatever either holds, or a Transfer-Encoding whose final coding is not chunked, that lists anything after its first chunked, or that an HTTP/1.0 request carries, whatever else the request holds', () => {
    // the pair in either order, a Content-Length of no number among it; a final coding but chunked,
    // across two lines among it, or none; anything after the first chunked, an empty element among
    // it; HTTP/1.0's; from a host it does not take, under another method
    expect(
      [
        requestOf([
          ['Transfer-Encoding', 'chunked'],
          ['Content-Length', '0'],
        ]),
        requestOf([
          ['Content-Length', '0'],
          ['Transfer-Encoding', 'chunked'],
        ]),
        requestOf([
          ['Transfer-Encoding', 'chunked'],
          ['Content-Length', 'abc'],
        ]),
        requestOf([
          ['Transfer-Encoding', 'gzip, chunked'],
          ['Content-Length', '0'],
        ]),
        requestOf([['Transfer-Encoding', 'gzip']]),
        requestOf([['Transfer-Encoding', 'identity']]),
        requestOf([['Transfer-Encoding', 'chunked, gzip']]),
        requestOf([
          ['Transfer-Encoding', 'chunked'],
          ['Transfer-Encoding', 'gzip'],
        ]),
        requestOf([['Transfer-Encoding', ',']]),
        requestOf([['Transfer-Encoding', 'chunked, chunked']]),
        requestOf([
          ['Transfer-Encoding', 'chunked'],
          ['Transfer-Encoding', 'chunked'],
        ]),
        requestOf([['Transfer-Encoding', 'Chunked, CHUNKED']]),
        requestOf([['Transfer-Encoding', 'chunked, gzip, chunked']]),
        requestOf([['Transfer-Encoding', 'chunked, , chunked']]),
        requestOf([['Transfer-Encoding', 'chunked,']]),
        requestOf([['Transfer-Encoding', 'chunked ,  ']]),
        requestOf([['Transfer-Encoding', 'chunked']], { httpVersion: '1.0' }),
        requestOf(
          [
            ['Host', 'elsewhere.test'],
            ['Transfer-Encoding', 'chunked'],
            ['Content-Length', '0'],
          ],
          { without: ['host'] }
        ),
        requestOf(
          [
            ['Host', 'elsewhere.test'],
            ['Transfer-Encoding', 'gzip'],
          ],
          { without: ['host'] }
        ),
        requestOf(
          [
            ['Host', 'elsewhere.test'],
            ['Transfer-Encoding', 'chunked, chunked'],
          ],
          { without: ['host'] }
        ),
        requestOf(
          [
            ['Host', 'elsewhere.test'],
            ['Transfer-Encoding', 'chunked'],
          ],
          { httpVersion: '1.0', without: ['host'] }
        ),
        requestOf([['Transfer-Encoding', 'gzip']], { method: 'POST', without: ['upgrade'] }),
      ].map(answerOf)
    ).toEqual(
      Array.from({ length: 22 }, () => {
        return HOST;
      })
    );
    // chunked as the one coding, in any case, an empty element before it ignored, is content, at
    // step 6
    expect(
      [
        requestOf([['Transfer-Encoding', 'Chunked']]),
        requestOf([['Transfer-Encoding', ', chunked']]),
      ].map(answerOf)
    ).toEqual(
      Array.from({ length: 2 }, () => {
        return MALFORMED;
      })
    );
  });

  // spec 15.2, 15.12; RFC 9112 §6.1
  test('refuses first, unmarked, a Transfer-Encoding that lists a coding before its chunked, in one line or two, whatever else the request holds, and takes an empty element before it', () => {
    const codingsOf = (lines: readonly string[]) => {
      const fields = lines.map((line) => {
        return ['Transfer-Encoding', line] as const;
      });

      return [
        requestOf(fields),
        requestOf([['Host', 'elsewhere.test'], ...fields], { without: ['host'] }),
        requestOf(fields, { method: 'POST', without: ['upgrade'] }),
      ];
    };

    // a coding before chunked, an empty element among it, in one line or two; each as it is, from
    // a host it does not take and under another method
    expect(
      [['gzip, chunked'], ['x-unknown, chunked'], ['gzip, , chunked'], ['gzip', 'chunked']]
        .flatMap(codingsOf)
        .map(answerOf)
    ).toEqual(
      Array.from({ length: 12 }, () => {
        return HOST;
      })
    );
    // an empty element before chunked is no coding: the content it frames is malformed, after its
    // host
    expect(answerOf(requestOf([['Transfer-Encoding', ', chunked']]))).toEqual(MALFORMED);
    expect(
      answerOf(
        requestOf(
          [
            ['Host', 'elsewhere.test'],
            ['Transfer-Encoding', ', chunked'],
          ],
          { without: ['host'] }
        )
      )
    ).toEqual(HOST_REFUSED);
  });

  test('refuses a host it does not take before anything else of the request is read', () => {
    const elsewhere = [['Host', 'elsewhere.test']] as const;

    expect(
      [
        requestOf(elsewhere, { without: ['host'] }),
        requestOf(elsewhere, { method: 'POST', without: ['host'] }),
        requestOf(elsewhere, { method: 'CONNECT', without: ['host'] }),
        requestOf(elsewhere, { method: 'HEAD', without: ['host'] }),
        requestOf(elsewhere, { without: ['host', 'upgrade', 'connection'] }),
        requestOf(elsewhere, { httpVersion: '1.0', without: ['host'] }),
        requestOf([...elsewhere, ['Sec-WebSocket-Version', '8']], {
          without: ['host', 'sec-websocket-version'],
        }),
        requestOf([...elsewhere, ['Sec-WebSocket-Key', 'dGVzdA==']], {
          without: ['host', 'sec-websocket-key'],
        }),
        requestOf([...elsewhere, ['Origin', 'https://elsewhere.test']], { without: ['host'] }),
        requestOf([['Host', '']], { without: ['host'] }),
        requestOf([['Host', 'bead.test.']], { without: ['host'] }),
      ].map(answerOf)
    ).toEqual(
      Array.from({ length: 11 }, () => {
        return HOST_REFUSED;
      })
    );
  });

  test('refuses a method but GET or HEAD 405, before its upgrade is read', () => {
    expect(
      [
        requestOf([], { method: 'POST' }),
        requestOf([], { method: 'PUT' }),
        requestOf([], { method: 'OPTIONS' }),
        requestOf([], { method: 'CONNECT' }),
        requestOf([], { method: 'DELETE', without: ['upgrade', 'connection'] }),
        requestOf([['Sec-WebSocket-Version', '8']], {
          method: 'POST',
          without: ['sec-websocket-version'],
        }),
        requestOf([], { httpVersion: '1.0', method: 'POST' }),
        requestOf([], { method: 'get' }),
        requestOf([], { method: 'TRACE' }),
      ].map(answerOf)
    ).toEqual(
      Array.from({ length: 9 }, () => {
        return METHOD;
      })
    );
  });

  test('answers a request that asks no WebSocket 426, whatever its version or its form', () => {
    expect(
      [
        requestOf([], { without: ['upgrade', 'connection'] }),
        requestOf([], { without: ['upgrade'] }),
        requestOf([['Upgrade', 'h2c']], { without: ['upgrade'] }),
        requestOf([['Upgrade', 'websocket/13']], { without: ['upgrade'] }),
        requestOf([['Upgrade', 'web socket']], { without: ['upgrade'] }),
        requestOf([], { without: ['connection'] }),
        requestOf([['Connection', 'keep-alive']], { without: ['connection'] }),
        requestOf([['Connection', 'upgraded']], { without: ['connection'] }),
        requestOf(
          [
            ['Upgrade', 'h2c'],
            ['Sec-WebSocket-Version', '8'],
          ],
          {
            without: ['upgrade', 'sec-websocket-version'],
          }
        ),
        requestOf([], { method: 'HEAD' }),
        requestOf([['Sec-WebSocket-Version', '8']], {
          method: 'HEAD',
          without: ['sec-websocket-version'],
        }),
        requestOf([], { method: 'HEAD', without: ['upgrade', 'connection'] }),
        requestOf([], { httpVersion: '1.0' }),
        requestOf([['Upgrade', 'websocket, h2c']], { httpVersion: '1.0', without: ['upgrade'] }),
        requestOf([], { httpVersion: '1.0', without: ['upgrade', 'connection'] }),
        requestOf([['Sec-WebSocket-Key', 'dGVzdA==']], {
          without: ['upgrade', 'sec-websocket-key'],
        }),
      ].map(answerOf)
    ).toEqual(
      Array.from({ length: 16 }, () => {
        return UPGRADE;
      })
    );
  });

  test('refuses a version in two field lines as malformed, and answers any other but 13, or none, 426 before its key and its origin', () => {
    const versioned = (version: string, fields: readonly (readonly [string, string])[] = []) => {
      return requestOf([['Sec-WebSocket-Version', version], ...fields], {
        without: ['sec-websocket-version', 'sec-websocket-key'],
      });
    };

    expect(
      [
        requestOf([['Sec-WebSocket-Version', '13']]),
        requestOf([['Sec-WebSocket-Version', '8']]),
      ].map(answerOf)
    ).toEqual([MALFORMED, MALFORMED]);
    expect(
      [
        versioned('8', [['Sec-WebSocket-Key', KEY]]),
        versioned('7', [['Sec-WebSocket-Key', KEY]]),
        versioned('14', [['Sec-WebSocket-Key', KEY]]),
        versioned('013', [['Sec-WebSocket-Key', KEY]]),
        versioned('13, 8', [['Sec-WebSocket-Key', KEY]]),
        versioned('8, 13', [['Sec-WebSocket-Key', KEY]]),
        versioned(''),
        versioned('8', [['Sec-WebSocket-Key', 'dGVzdA==']]),
        versioned('8', [
          ['Sec-WebSocket-Key', KEY],
          ['Origin', 'https://elsewhere.test'],
        ]),
        versioned('8', [
          ['Sec-WebSocket-Key', KEY],
          ['Content-Length', '5'],
        ]),
        requestOf([], { without: ['sec-websocket-version'] }),
      ].map(answerOf)
    ).toEqual(
      Array.from({ length: 11 }, () => {
        return VERSION;
      })
    );
  });

  test('refuses an upgrade of version 13 malformed 400 by its key, its subprotocols or its content, before its origin', () => {
    const keyed = (keys: readonly string[]) => {
      return requestOf(
        keys.map((key) => {
          return ['Sec-WebSocket-Key', key] as const;
        }),
        { without: ['sec-websocket-key'] }
      );
    };

    expect(
      [
        keyed([]),
        keyed(['not a key at all!!!!!==']),
        keyed(['dGVzdA==']),
        keyed(['dGhlIHNhbXBsZSBub25jZQ']),
        keyed(['dGhlIHNhbXBsZSBub25jZSE=']),
        keyed(['AAAAAAAAAAAAAAAAAAAAAAA=']),
        keyed([KEY, KEY]),
        keyed(['']),
        keyed(['dGhlIHNhbXBs ZSBub25jZQ==']),
        requestOf([['Sec-WebSocket-Protocol', 'a b']]),
        requestOf([['Sec-WebSocket-Protocol', 'bead, bead']]),
        requestOf([
          ['Sec-WebSocket-Protocol', 'bead'],
          ['Sec-WebSocket-Protocol', 'bead'],
        ]),
        requestOf([['Sec-WebSocket-Protocol', 'bead,,chat']]),
        requestOf([['Sec-WebSocket-Protocol', 'bead,']]),
        requestOf([['Sec-WebSocket-Protocol', '']]),
        requestOf([['Sec-WebSocket-Protocol', 'bead/1']]),
        requestOf([['Content-Length', '5']]),
        requestOf([['Transfer-Encoding', 'chunked']]),
        requestOf(
          [
            ['Sec-WebSocket-Key', 'dGVzdA=='],
            ['Origin', 'https://elsewhere.test'],
          ],
          { without: ['sec-websocket-key'] }
        ),
      ].map(answerOf)
    ).toEqual(
      Array.from({ length: 19 }, () => {
        return MALFORMED;
      })
    );
  });

  test('refuses an Origin neither its own nor among those it takes last, 403', () => {
    expect(
      [
        requestOf([['Origin', 'https://elsewhere.test']]),
        requestOf([['Origin', 'http://bead.test:80']]),
        requestOf([['Origin', 'null']]),
        requestOf([
          ['Origin', 'http://bead.test'],
          ['Origin', 'http://bead.test'],
        ]),
      ].map(answerOf)
    ).toEqual([ORIGIN, ORIGIN, ORIGIN, ORIGIN]);
  });

  // spec 15.12
  test('takes whatever its hosts the hosts every server takes and any page of its own by a host it takes by name, and refuses 403 any other host, an empty one and none, before its method and its upgrade', () => {
    const answerGiven = (hosts: readonly string[] | undefined) => {
      return (request: IHandshakeRequestLike) => {
        const refusal = refusalOfHandshake(request, { hosts, origins: [] });

        return refusal === undefined ? 'taken' : [refusal.status, refusal.refusal];
      };
    };
    // a request naming `host`, with `fields` besides
    const naming = (
      host: string,
      fields: readonly (readonly [string, string])[] = [],
      {
        method,
        url,
        without = [],
      }: { method?: string; url?: string; without?: readonly string[] } = {}
    ) => {
      return requestOf([['Host', host], ...fields], {
        ...(method === undefined ? {} : { method }),
        ...(url === undefined ? {} : { url }),
        without: ['host', ...without],
      });
    };

    for (const hosts of [undefined, [], ['bead.test']]) {
      expect(
        [
          naming('localhost'),
          naming('a.localhost:8080', [['Origin', 'http://a.localhost:8080']]),
          naming('127.0.0.1:8080', [['Origin', 'https://127.0.0.1:8080']]),
          naming('[::1]'),
          // a target in absolute-form names the authority, its Host ignored but for being one
          requestOf([['Origin', 'http://127.0.0.1:8080']], { url: 'http://127.0.0.1:8080/' }),
          naming('bad host', [], { url: 'http://localhost/' }),
          // its scheme read in any case
          requestOf([], { url: 'HTTP://127.0.0.1/' }),
          // and %23, a character of its query
          naming('localhost', [], { url: '/?a%23b' }),
          naming('rebind.example:8080', [['Origin', 'http://rebind.example:8080']]),
          naming('rebind.example', [], { method: 'POST' }),
          naming('rebind.example', [], { without: ['upgrade'] }),
          naming('localhost.'),
          naming(''),
          requestOf([], { httpVersion: '1.0', without: ['host'] }),
          naming('127.0.0.1', [], { url: 'http://rebind.example/' }),
          // what HTTP refuses of its own, first
          naming('a*b.test'),
          requestOf([], { url: 'http://a%41.test/' }),
          requestOf([], { url: 'http:///' }),
          requestOf([], { url: 'ftp://127.0.0.1/' }),
          requestOf([], { url: 'http://localhost:/' }),
          requestOf([], { url: 'http://user@localhost/' }),
          // and a target holding what a page's browser always percent-encodes where it stands, a #
          // anywhere among it
          requestOf([], { url: '/be<ad' }),
          requestOf([], { url: '/?a"b' }),
          requestOf([], { url: 'hTtPs://127.0.0.1/#{}' }),
          requestOf([], { url: '/#x' }),
          requestOf([], { url: '/#<"' }),
          naming('elsewhere.test', [], { url: '/?a#b' }),
        ].map(answerGiven(hosts)),
        String(hosts)
      ).toEqual([
        ...Array.from({ length: 8 }, () => {
          return 'taken';
        }),
        ...Array.from({ length: 7 }, () => {
          return HOST_REFUSED;
        }),
        ...Array.from({ length: 12 }, () => {
          return HOST;
        }),
      ]);
      expect(
        [
          naming('localhost:8080'),
          naming('A.LocalHost'),
          naming('localhost:8080', [['Origin', 'http://localhost:8080']]),
          naming('localhost:8080', [['Origin', 'https://bead.example']]),
          naming('elsewhere.test', [['Origin', 'http://elsewhere.test']]),
          naming('elsewhere.test', [], { method: 'POST', without: ['upgrade', 'connection'] }),
          requestOf([], { httpVersion: '2.0', method: 'POST', without: ['host'] }),
          naming(':8080'),
          requestOf([], { without: ['host'] }),
          naming('[::1'),
        ].map(answerGiven(hosts))
      ).toEqual([
        'taken',
        'taken',
        'taken',
        ORIGIN,
        HOST_REFUSED,
        HOST_REFUSED,
        HOST_REFUSED,
        HOST,
        HOST,
        HOST,
      ]);
    }

    // no Host beside a target in absolute-form, as an HTTP/1.0 request may send it, its target
    // naming the host, and its version asking no WebSocket
    expect(
      [
        requestOf([], { httpVersion: '1.0', url: 'http://127.0.0.1/', without: ['host'] }),
        requestOf([], { httpVersion: '1.0', url: 'http://rebind.example/', without: ['host'] }),
      ].map(answerGiven(undefined))
    ).toEqual([UPGRADE, HOST_REFUSED]);

    // every host under *, an empty one and none, which asks no WebSocket; a page of its own by a
    // host every server takes, and none by a host * alone takes: the page that rebinds its name
    expect(
      [
        naming('rebind.example:8080'),
        naming('a.localhost:8080', [['Origin', 'http://a.localhost:8080']]),
        naming('rebind.example:8080', [['Origin', 'http://rebind.example:8080']]),
        naming(''),
        requestOf([], { httpVersion: '1.0', without: ['host'] }),
        naming('[::1', [], { method: 'POST' }),
      ].map(answerGiven(['*']))
    ).toEqual(['taken', 'taken', ORIGIN, 'taken', UPGRADE, HOST]);
    expect(
      [
        naming('xn---bad-cpa.test', [['Origin', 'http://xn---bad-cpa.test']]),
        naming(':8080'),
        naming('elsewhere.test', [['Origin', 'https://bead.example']]),
        requestOf([], { httpVersion: '2.0', method: 'POST', without: ['host'] }),
        requestOf([], { without: ['host'] }),
      ].map(answerGiven(['*']))
    ).toEqual([ORIGIN, HOST, ORIGIN, METHOD, HOST]);
  });
});

test.describe('toldOfHandshake', () => {
  test("tells a request's authority, its port included, and its Origin, its lines joined by a comma and a space, as the judgement reads them, or none", () => {
    expect(
      [
        requestOf([
          ['Origin', 'http://rebind.example:8080'],
          ['Origin', 'null'],
        ]),
        requestOf([['Host', 'rebind.example:8080']], { without: ['host'] }),
        requestOf([], { url: 'http://elsewhere.test:81/' }),
        requestOf([['Host', '']], { without: ['host'] }),
        requestOf([], { httpVersion: '1.0', without: ['host'] }),
        requestOf([], { without: ['host'] }),
      ].map(toldOfHandshake)
    ).toEqual([
      { authority: 'bead.test', origin: 'http://rebind.example:8080, null' },
      { authority: 'rebind.example:8080', origin: undefined },
      { authority: 'elsewhere.test:81', origin: undefined },
      { authority: '', origin: undefined },
      { authority: undefined, origin: undefined },
      // what HTTP refuses of its own, which nothing tells
      { authority: undefined, origin: undefined },
    ]);
  });
});
