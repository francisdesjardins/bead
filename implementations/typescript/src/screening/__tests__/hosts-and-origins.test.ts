import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { ProgrammerError } from '../../transport/errors';
import {
  assertHosts,
  assertListeningAddress,
  assertOrigins,
  credentialOf,
  hasTakenFields,
  HOST_REFUSAL,
  isCountedLength,
  isIPAddress,
  isOpaqueField,
  isTakenField,
  isIPv4Address,
  isListedOrigin,
  isTakenHost,
  isTakenOrigin,
  isTransferEncodingFramed,
  isVisibleField,
  isVisibleTarget,
  READ_FIELDS,
  isWellFormedHost,
  ORIGIN_REFUSAL,
  originOf,
  ownAuthorityOf,
  requestTargetOf,
} from '../hosts-and-origins';
import {
  LISTENING_ADDRESSES,
  LISTENING_NAMES,
  NO_LISTENING_ADDRESSES,
} from '../../net/__tests__/addresses';

test('takes custom origin schemes with digits and punctuation and refuses invalid scheme characters', () => {
  for (const scheme of ['demo+1', 'demo-1', 'demo.1', 'a0+-.']) {
    const origin = `${scheme}://Example.COM:80`;
    expect(() => {
      assertOrigins([origin]);
    }).not.toThrow();
    expect(isTakenOrigin(origin, { host: 'localhost', origins: [origin] })).toBe(true);
    expect(isTakenOrigin(origin, { host: 'localhost', origins: [] })).toBe(false);
    expect(requestTargetOf(`${scheme}://bead.example/path`)).toBeUndefined();
  }
  for (const scheme of ['1demo', 'Demo', 'demo_1', 'demo^1']) {
    expect(() => {
      assertOrigins([`${scheme}://bead.example`]);
    }).toThrow(ProgrammerError);
  }
});

// constants

// the rows the C# side judges alike: what every server takes, by its host on any port
const EVERY_SERVERS = [
  'localhost',
  'LocalHost:8080',
  'bead.localhost',
  'a.b.LOCALHOST:80',
  '127.0.0.1',
  '127.0.0.1:8080',
  '192.0.2.1:80',
  '0.0.0.0',
  '255.255.255.255',
  '[::1]',
  '[::1]:8443',
  '[2001:db8::7]:80',
  'localhost:80',
  'Bead.LocalHost:8443',
  'a.b.localhost',
  '.localhost',
  '[2001:db8::7]',
  '[::ffff:127.0.0.1]:8080',
];
// and what a server takes only where it is listed: an empty host, none, a name that only looks
// like one of those, a final dot, and what a platform's parser reads as an IPv4 address
const NO_SERVERS = [
  undefined,
  '',
  'elsewhere.test',
  'localhost.',
  'localhost.example',
  'localhost.example:8080',
  'notlocalhost',
  '127.1',
  '0177.0.0.1',
  '127.0.0.1.example',
  '256.0.0.1',
  'xn--a',
  'rebind.example:8080',
  'localhost.:8080',
  'bead-localhost',
  'localhost.localhost.example',
  '0x7f.0.0.1',
  '2130706433',
  '127.0.0.01',
  '1.2.3.4.5',
];

// the hosts given, and the rows they take and refuse, in any ASCII case, on any port
const HOSTS = ['bead.test', 'xn--bad-bma.test', 'Elsewhere.Example'];
const TAKEN_HOSTS = [
  'bead.test',
  'Bead.Test',
  'BEAD.TEST:8443',
  'bead.test:80',
  'XN--BAD-BMA.test',
  'elsewhere.example:1',
  'bead.test:443',
  'XN--BAD-BMA.test:8080',
];
const OTHER_HOSTS = [
  undefined,
  '',
  'sub.bead.test',
  'bead.test.',
  'bead.testx',
  'béad.test',
  'xn--a.test',
  'elsewhere.test',
  'bead.testing',
];
const ORIGINS = ['https://bead.example'];

// a `Host` value HTTP takes, an authority of spec 15.12's grammar, and one it does not (RFC 9112
// §3.2): the rows the C# side judges alike
const WELL_FORMED_HOSTS = [
  'bead.test',
  'bead.test:8080',
  'BEAD.test:8080',
  'bead.test:0',
  'bead.test:080',
  'bead.test:65536',
  'BEAD.TEST',
  '',
  '127.0.0.1',
  '127.0.0.1:8080',
  '127.1',
  '[::1]',
  '[::1]:8080',
  '[2001:db8::7]',
  '[::ffff:127.0.0.1]',
  '[::ffff:192.0.2.1]',
  'xn--a',
  'xn---bad-cpa.test',
  'bead_test~',
  "!$&'()",
  "a-._~!$&'()b",
  ' bead.test\t',
];
const MALFORMED_HOSTS = [
  'bead.test:',
  'localhost:',
  '[::1]:',
  ':8080',
  ':0',
  'a%41.test',
  'bead%2Etest',
  'b%C3%A9ad.test',
  'a*b.test',
  'a+b.test',
  'a,b.test',
  'a;b=c',
  'a=b.test',
  "!$&'()*+,;=",
  '[v1.bead]',
  '[v1.fe80::a+en1]',
  '[abcd]',
  '[ffff]:0',
  '[:::::]',
  '[::1::2]',
  '[12345::1]',
  '[1:2:3:4:5:6:7:8:9]',
  '[::1.2.3]',
  '[::1.2.3.04]',
  '[::01.2.3.4]',
  'bad host',
  'user@bead.test',
  'bead/test',
  'bead.test/path',
  'bead.test?query',
  'bead.test#fragment',
  'bead.test:80x',
  'bead.test:80a',
  'bead.test:80:80',
  'bead.test:8080:1',
  'bead.test:-1',
  '[::1',
  '[::1]x',
  '[::1]:a',
  '[]',
  '[bead.test]',
  '[127.0.0.1]',
  '[::1%eth0]',
  '[::1%25eth0]',
  '[fe80::1%25eth0]',
  '[::1/64]',
  '[v.x]',
  '[v1.]',
  'bead%2test',
  '%zz.test',
  'bead.test%',
  'béad.test',
  '::1',
];

// a `hosts` that is built, and one that is refused as it is built
const BUILT_HOSTS = [
  undefined,
  [],
  ['*'],
  ['bead.test'],
  ['Bead.Test', '127.0.0.1', '[::1]', 'localhost', 'xn--a', 'bead.localhost'],
  ['Bead.Test', 'xn--bad-bma.test', '127.0.0.1', '[::1]', 'localhost'],
];
const REFUSED_HOSTS = [
  ['bead.test:8080'],
  ['bead.test', '127.0.0.1:8080'],
  ['[::1]:80'],
  ['localhost:'],
  [''],
  ['bead.test', ''],
  ['béad.test'],
  ['bad host'],
  ['a*b.test'],
  ['[v1.bead]'],
  ['bead.test/'],
  ['http://bead.test'],
  ['*', 'bead.test'],
  ['bead.test', '*'],
  ['*', '*'],
  ['bead.test:'],
  ['127.0.0.1:8080'],
  ['[::1]:8443'],
  [':8080'],
  ['*.bead.test'],
];

// an `origins` entry that is built, and one that is refused as it is built
const BUILT_ORIGINS = [
  'http://bead.test',
  'https://bead.test',
  'http://bead.test:8080',
  'https://bead.test:8443',
  'https://bead.test:80',
  'ws://bead.test:443',
  'http://127.0.0.1:8080',
  'http://[::1]:8080',
  'http://localhost:0',
  'https://xn--bad-bma.test',
  'chrome-extension://abcdefghijklmnop',
  'tauri://localhost',
  'app://Bead.Test',
];
const REFUSED_ORIGINS = [
  '*',
  'null',
  'http://*.bead.test',
  'https://bead.test/',
  'https://bead.test/path',
  'http://bead.test?query',
  'https://user@bead.test',
  'HTTPS://bead.test',
  'https://Bead.test',
  'https://bead.test:443',
  'http://bead.test:80',
  'ws://bead.test:80',
  'wss://bead.test:443',
  'https://bead.test:',
  'https://bead.test:0443',
  'http://bead.test:080',
  'https://bead.test:65536',
  'https://',
  'https://béad.test',
  'https://a*b.test',
  'https://[::1',
  'bead.test',
  '//bead.test',
  'http:bead.test',
  '1http://bead.test',
  ' http://bead.test',
  'Null',
  '',
  'http://bead.test/',
  'http://bead.test/path',
  'http://user@bead.test',
  'HTTP://bead.test',
  'http://Bead.Test',
  'http://bead.test:',
  'http://bead.test:65536',
  'http://',
  'http://béad.test',
  'http://a*b.test',
];

// an origin, and the Host of a request that comes from it: the server's own, `http://` or
// `https://` followed by its Host, in any ASCII case, as a browser writes both from one URL first
const OWN: [origin: string, host: string][] = [
  ['http://bead.test', 'bead.test'],
  ['https://bead.test', 'bead.test'],
  ['http://bead.test:8080', 'bead.test:8080'],
  ['https://bead.test:8443', 'bead.test:8443'],
  ['http://127.0.0.1:8080', '127.0.0.1:8080'],
  ['http://[::1]:8080', '[::1]:8080'],
  ['http://localhost:8080', 'localhost:8080'],
  ['http://xn--bad-bma.test', 'xn--bad-bma.test'],
  ['https://xn--bad-bma.test:8443', 'xn--bad-bma.test:8443'],
  ['http://bead.test', 'Bead.Test'],
  ['HTTPS://BEAD.test', 'bead.test'],
  ['http://XN--BAD-BMA.test', 'xn--bad-bma.test'],
  ['http://xn--a.test', 'xn--a.test'],
  ['http://bead.test:80', 'bead.test:80'],
  ['http://bead.test.', 'bead.test.'],
];
const NOT_OWN: [origin: string, host: string | undefined][] = [
  ['http://bead.test', 'bead.test:8080'],
  ['http://bead.test:8080', 'bead.test'],
  ['https://elsewhere.test', 'bead.test'],
  ['http://bead.test', undefined],
  ['http://', ''],
  ['null', 'bead.test'],
  ['not an origin', 'bead.test'],
  // the same origin written otherwise than the Host, which no browser sends: a default port on
  // one side alone, a host not in its canonical form, a path, a userinfo, a space
  ['http://bead.test:80', 'bead.test'],
  ['https://bead.test:443', 'bead.test'],
  ['http://bead.test', 'bead.test:80'],
  ['https://bead.test:80', 'bead.test'],
  ['http://127.1', '127.0.0.1'],
  ['http://[0:0::1]:8080', '[::1]:8080'],
  ['http://béad.test', 'xn--bad-bma.test'],
  ['http://bead%2Etest', 'bead.test'],
  ['http://bead.test.', 'bead.test'],
  ['http://bead.test:', 'bead.test'],
  ['http:bead.test', 'bead.test'],
  ['http://bead.test/', 'bead.test'],
  ['http://bead.test/path?query#fragment', 'bead.test'],
  ['http://user@bead.test', 'bead.test'],
  [' http://bead.test', 'bead.test'],
  ['http://bead.test:8080x', 'bead.test:8080'],
  ['http://[::1]x', '[::1]'],
  // any scheme but http and https, whatever host it names
  ['ws://bead.test', 'bead.test'],
  ['wss://bead.test', 'bead.test'],
  ['ftp://bead.test', 'bead.test'],
  ['file://bead.test', 'bead.test'],
  ['foo://bead.test', 'bead.test'],
  ['chrome-extension://bead.test', 'bead.test'],
  ['blob:http://bead.test', 'bead.test'],
];

// definition

// spec 15.1
test('trims only spaces and tabs around a carried credential and keeps its scheme and inner whitespace', () => {
  for (const [lines, carried] of [
    [[], undefined],
    [[''], undefined],
    [[' \t \t'], undefined],
    [['Bearer token'], 'Bearer token'],
    [[' \tBearer token\t '], 'Bearer token'],
    [['\tBasic a \t b\t'], 'Basic a \t b'],
    [['\u00a0Bearer token\u00a0'], '\u00a0Bearer token\u00a0'],
  ] as const) {
    expect(credentialOf(lines)).toBe(carried);
  }
});

test.describe('hosts and origins', () => {
  test('takes a Host HTTP takes: one line, none in a request that needs none, its value uri-host and an optional port without the whitespace around it, and none of a percent-encoded octet, *+,;= in a name, an IPvFuture literal, an empty name before a port or a colon with no port', () => {
    for (const isRequired of [false, true]) {
      expect(
        WELL_FORMED_HOSTS.filter((host) => {
          return isWellFormedHost([host], { isRequired });
        })
      ).toEqual(WELL_FORMED_HOSTS);
      expect(
        MALFORMED_HOSTS.filter((host) => {
          return isWellFormedHost([host], { isRequired });
        })
      ).toEqual([]);
    }

    // none, where HTTP/1.1 asks one and HTTP/1.0 does not; two, whatever they name
    expect([
      isWellFormedHost([], { isRequired: true }),
      isWellFormedHost([], { isRequired: false }),
      isWellFormedHost(['bead.test', 'bead.test'], { isRequired: true }),
      isWellFormedHost(['bead.test', 'elsewhere.test'], { isRequired: false }),
    ]).toEqual([false, true, false, false]);
  });

  test('takes whatever its hosts localhost, the names under .localhost and IP literals, each by its host on any port, and no other host, nor an empty one, nor none, but under *', () => {
    for (const hosts of [undefined, [], ['bead.test'], ['xn--bad-bma.test', 'elsewhere.example']]) {
      expect(
        EVERY_SERVERS.filter((host) => {
          return isTakenHost(host, hosts);
        }),
        String(hosts)
      ).toEqual(EVERY_SERVERS);
      expect(
        NO_SERVERS.filter((host) => {
          return isTakenHost(host, hosts);
        }),
        String(hosts)
      ).toEqual([]);
    }

    expect(
      [...EVERY_SERVERS, ...NO_SERVERS].filter((host) => {
        return isTakenHost(host, ['*']);
      })
    ).toEqual([...EVERY_SERVERS, ...NO_SERVERS]);
    expect([HOST_REFUSAL, ORIGIN_REFUSAL]).toEqual(['host-refused', 'origin-refused']);
  });

  test('takes the hosts given besides, each by its host on any port in any ASCII case, and every host and none under *', () => {
    expect(
      TAKEN_HOSTS.filter((host) => {
        return isTakenHost(host, HOSTS);
      })
    ).toEqual(TAKEN_HOSTS);
    expect(
      OTHER_HOSTS.filter((host) => {
        return isTakenHost(host, HOSTS);
      })
    ).toEqual([]);
    expect(
      [...OTHER_HOSTS, 'rebind.example:8080', 'xn--a'].filter((host) => {
        return isTakenHost(host, ['*']);
      })
    ).toEqual([...OTHER_HOSTS, 'rebind.example:8080', 'xn--a']);
  });

  test('refuses a hosts entry with a port, an empty one, one that is no host, and * beside another', () => {
    for (const hosts of BUILT_HOSTS) {
      expect(() => {
        assertHosts(hosts);
      }, String(hosts)).not.toThrow();
    }

    for (const hosts of REFUSED_HOSTS) {
      expect(() => {
        assertHosts(hosts);
      }, String(hosts)).toThrow(ProgrammerError);
      expect(() => {
        assertHosts(hosts);
      }).toThrow('hosts');
      expect(() => {
        assertHosts(hosts);
      }).toThrow(hosts.includes('*') ? '*' : hosts.at(-1) || 'empty');
    }

    // the message names what to write instead
    expect(() => {
      assertHosts(['bead.test:8080']);
    }).toThrow(/bead\.test, not bead\.test:8080/u);
  });

  // spec 15.12
  test('refuses an origins entry that is * or null, or not an origin as RFC 6454 serializes it', () => {
    expect(() => {
      assertOrigins(undefined);
      assertOrigins([]);
      assertOrigins(BUILT_ORIGINS);
    }).not.toThrow();

    for (const origin of REFUSED_ORIGINS) {
      for (const origins of [[origin], ['https://bead.example', origin]]) {
        expect(() => {
          assertOrigins(origins);
        }, origin).toThrow(ProgrammerError);
        expect(() => {
          assertOrigins(origins);
        }).toThrow('origins');
        expect
          .soft(() => {
            assertOrigins(origins);
          })
          .toThrow(origin);
      }
    }

    expect(() => {
      assertOrigins(['*']);
    }).toThrow(/no wildcard/u);
    // null names every page with no origin of its own, and the message the better path
    expect(() => {
      assertOrigins(['https://bead.example', 'null']);
    }).toThrow(/does not take null: .* serve the page from an origin, and name that one$/u);
  });

  test("reads an IPv4 address by RFC 3986's grammar, never as the platform's parser reads one", () => {
    const addresses = [
      '0.0.0.0',
      '127.0.0.1',
      '10.0.0.10',
      '192.0.2.1',
      '255.255.255.255',
      '10.0.0.255',
      '1.22.199.249',
    ];
    // a short form, octal, hexadecimal, one number, an octet past 255, a leading zero, a final
    // dot, a fifth octet, a space, a port
    const others = [
      '127.1',
      '0177.0.0.1',
      '0x7f.0.0.1',
      '2130706433',
      '256.0.0.1',
      '127.0.0.01',
      '127.0.0.1.',
      '1.2.3.4.5',
      ' 127.0.0.1',
      '127.0.0.1:80',
      '127.0.1',
      '00.0.0.0',
      '1.2.3.',
      '.1.2.3',
      '1..2.3',
      '+1.2.3.4',
      '1.2.3.4 ',
      '',
      'localhost',
    ];

    expect(addresses.filter(isIPv4Address)).toEqual(addresses);
    expect(others.filter(isIPv4Address)).toEqual([]);
    // and so what every server takes: none of the others but the one with a port, by its host
    expect(
      [...addresses, ...others].filter((host) => {
        return isTakenHost(host, []);
      })
    ).toEqual([...addresses, '127.0.0.1:80', 'localhost']);
    expect(URL.parse('http://127.1')?.hostname).toBe('127.0.0.1');
  });

  test("takes a request with no Origin, one among those given, and the server's own: http:// or https:// followed by its Host, in any ASCII case, nothing parsed", () => {
    // no page, or one among those given, exactly
    expect(
      [undefined, 'https://bead.example', 'null', 'https://Bead.Example'].map((origin) => {
        return isTakenOrigin(origin, { host: 'bead.test', origins: ORIGINS });
      })
    ).toEqual([true, true, false, false]);

    expect(
      OWN.filter(([origin, host]) => {
        return isTakenOrigin(origin, { host, origins: [] });
      })
    ).toEqual(OWN);
    expect(
      NOT_OWN.filter(([origin, host]) => {
        return isTakenOrigin(origin, { host, origins: [] });
      })
    ).toEqual([]);
  });

  // spec 15.12
  test("ownAuthorityOf gives the authority of a host taken by name, every server's or one listed, and none of one only * takes", () => {
    const authorities = [
      'localhost:8080',
      '127.0.0.1:8080',
      '[::1]:8080',
      'Bead.Test:8443',
      'rebind.example:8080',
      '',
      undefined,
    ];

    // by name, every server's or one listed, whether * is there or not
    expect(
      authorities.map((authority) => {
        return ownAuthorityOf(authority, ['bead.test']);
      })
    ).toEqual([
      'localhost:8080',
      '127.0.0.1:8080',
      '[::1]:8080',
      'Bead.Test:8443',
      undefined,
      undefined,
      undefined,
    ]);
    // * takes every host, and vouches for none of them: the rebound page names its own Host
    expect(
      authorities.map((authority) => {
        return ownAuthorityOf(authority, ['*']);
      })
    ).toEqual([
      'localhost:8080',
      '127.0.0.1:8080',
      '[::1]:8080',
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(ownAuthorityOf('bead.test', undefined)).toBeUndefined();
    // and so the rebound page is none of the server's own under *, though * took its host
    expect(isTakenHost('rebind.example:8080', ['*'])).toBe(true);
    expect(
      isTakenOrigin('http://rebind.example:8080', {
        host: ownAuthorityOf('rebind.example:8080', ['*']),
        origins: [],
      })
    ).toBe(false);
  });

  // spec 15.12
  test("isListedOrigin takes an Origin that origins names exactly, the server's own only when named, and never none", () => {
    // ORIGINS names a page; the server's own is bead.test's
    expect(
      [
        'https://bead.example',
        'null',
        'https://Bead.Example',
        'https://bead.example:443',
        'http://bead.example',
        'https://bead.test',
        'Null',
        undefined,
      ].map((origin) => {
        return isListedOrigin(origin, ORIGINS);
      })
    ).toEqual([true, false, false, false, false, false, false, false]);
    // the server's own, named
    expect(isListedOrigin('https://bead.test', ['https://bead.test'])).toBe(true);
    // none, whatever is named
    expect([
      isListedOrigin(undefined, []),
      isListedOrigin('null', []),
      isListedOrigin(undefined, ['null']),
    ]).toEqual([false, false, false]);
    for (const [origin] of OWN) {
      expect(isListedOrigin(origin, [])).toBe(false);
      expect(isListedOrigin(origin, [origin])).toBe(true);
    }
  });

  test("isIPAddress takes a bare IP address by RFC 3986's grammar, and refuses a name, every other form, brackets, a zone and an IPv4-mapped address", () => {
    expect(LISTENING_ADDRESSES.filter(isIPAddress)).toEqual(LISTENING_ADDRESSES);
    expect(NO_LISTENING_ADDRESSES.filter(isIPAddress)).toEqual([]);
    // the long forms of an IPv6 address are its own, and a mapped one is refused in any of them
    expect(
      ['0:0:0:0:0:0:0:1', 'FE80::A', '::ffff:7f00:1', '0:0:0:0:0:ffff:127.0.0.1', '::1:'].map(
        isIPAddress
      )
    ).toEqual([true, true, false, false, false]);
    // an address is mapped by its 80 leading zero bits, which ::ffff:a and ::ffff:0:c000:201 lack
    expect(
      ['::ffff:a', '::ffff:0:192.0.2.1', '::ffff:0:a', '::ffff:0.0.0.10'].map(isIPAddress)
    ).toEqual([true, true, false, false]);
  });

  test('refuses to listen on an address that is no bare IP address nor localhost, naming it, and tells a bracketed one how to write itself', () => {
    // localhost, exactly, both loopbacks
    for (const address of [...LISTENING_ADDRESSES, ...LISTENING_NAMES]) {
      expect(() => {
        assertListeningAddress(address);
      }).not.toThrow();
    }

    for (const address of NO_LISTENING_ADDRESSES) {
      expect(() => {
        assertListeningAddress(address);
      }, address).toThrow(ProgrammerError);
    }

    expect(() => {
      assertListeningAddress('LOCALHOST');
    }).toThrow(
      new ProgrammerError(
        'a server listens on an IP address, or on localhost, both loopbacks, not "LOCALHOST"'
      )
    );
    expect(() => {
      assertListeningAddress('[::1]');
    }).toThrow(
      new ProgrammerError(
        'a server listens on an IP address, or on localhost, both loopbacks, not "[::1]": write ::1, not [::1]'
      )
    );
  });

  test('isVisibleField takes HTAB, SP and visible ASCII, and refuses each other control character, DEL and 0x80 to 0xFF, none at either end', () => {
    const visible = Array.from({ length: 0x7f - 0x20 }, (_, index) => {
      return String.fromCodePoint(0x20 + index);
    });
    const others = [
      ...Array.from({ length: 0x20 }, (_, code) => {
        return String.fromCodePoint(code);
      }).filter((character) => {
        return character !== '\t';
      }),
      ...Array.from({ length: 0x100 - 0x7f }, (_, index) => {
        return String.fromCodePoint(0x7f + index);
      }),
    ];

    expect(isVisibleField(`a\t${visible.join('')}`)).toBe(true);
    expect(isVisibleField('')).toBe(true);
    expect(isVisibleField('x \ty')).toBe(true);
    // a space or a tab at either end, which HTTP/2 calls malformed (RFC 9113 §8.2.1)
    expect(
      [' x', 'x ', '\tx', 'x\t', ' ', '\t', ' \t '].filter((value) => {
        return isVisibleField(value);
      })
    ).toEqual([]);
    expect(
      others.filter((character) => {
        return isVisibleField(`a${character}b`);
      })
    ).toEqual([]);
    expect(others).toHaveLength(31 + 129);
  });

  test('isVisibleTarget takes visible ASCII and a percent-encoded octet, NUL in a query and an encoded # among them, and refuses each control character, SP, DEL and 0x80 to 0xFF, a # anywhere, a character a browser always encodes where it stands, and NUL percent-encoded in a path', () => {
    const visible = Array.from({ length: 0x7f - 0x21 }, (_, index) => {
      return String.fromCodePoint(0x21 + index);
    }).join('');
    const others = [
      ...Array.from({ length: 0x21 }, (_, code) => {
        return String.fromCodePoint(code);
      }),
      ...Array.from({ length: 0x100 - 0x7f }, (_, index) => {
        return String.fromCodePoint(0x7f + index);
      }),
    ];
    const controls = others.filter((character) => {
      return character < ' ' || character === '\u007F';
    });
    // what a page's browser always percent-encodes in a path, and in a query, a # in both
    const encodedInPath = ['"', '#', '<', '>', '^', '`', '{', '}'];
    const encodedInQuery = ['"', '#', '<', '>'];
    const without = (left: readonly string[]) => {
      return Array.from(visible)
        .filter((character) => {
          return !left.includes(character);
        })
        .join('');
    };

    // * the other visible characters a URI leaves out are taken as they came, and %23 is no #
    expect(isVisibleTarget(`/${without(encodedInPath)}`)).toBe(true);
    expect(isVisibleTarget(`/bead?${without(encodedInQuery)}`)).toBe(true);
    expect(
      isVisibleTarget(`http://127.0.0.1/${without(encodedInPath)}?${without(encodedInQuery)}`)
    ).toBe(true);
    expect(isVisibleTarget('/be\\ad|x?a\\b|c^d`e{}f')).toBe(true);
    expect(isVisibleTarget(undefined)).toBe(true);
    expect(isVisibleTarget('/a%01b%7F%FF?x=%00')).toBe(true);
    expect(isVisibleTarget('http://127.0.0.1/a%01?%00')).toBe(true);
    expect(isVisibleTarget('/bead%23?a%23b')).toBe(true);
    // a # anywhere, since no form of a request-target carries a fragment: in its path, in its query
    // and in an absolute-form's authority, whatever follows it, nothing too
    expect(
      [
        '/bead#',
        '/bead#x',
        `/bead#${visible}`,
        '/bead#a b',
        '/bead#\u00E9',
        '/a#%00?x',
        '/bead?x#y',
        '/bead?x#<"',
        'http://127.0.0.1/#{}',
        'http://127.0.0.1#/bead',
        'http://#x/',
      ].filter((target) => {
        return isVisibleTarget(target);
      })
    ).toEqual([]);
    expect(
      others.filter((character) => {
        return [`/a${character}b`, `/bead?a${character}b`, `http://127.0.0.1/a${character}b`].some(
          (target) => {
            return isVisibleTarget(target);
          }
        );
      })
    ).toEqual([]);
    expect(others).toHaveLength(33 + 129);
    // a control character is the request-line's, beside a # too
    expect(
      controls.filter((character) => {
        return [`/bead#a${character}b`, `/bead?x#${character}`].some((target) => {
          return isVisibleTarget(target);
        });
      })
    ).toEqual([]);
    expect(controls).toHaveLength(32 + 1);
    // a character a browser always encodes where it stands, in origin-form or absolute-form, and
    // those it sends unencoded in a query
    expect(
      encodedInPath.filter((character) => {
        return [`/a${character}b`, `http://127.0.0.1/a${character}b`].some((target) => {
          return isVisibleTarget(target);
        });
      })
    ).toEqual([]);
    expect(
      encodedInQuery.filter((character) => {
        return [`/bead?a${character}b`, `http://127.0.0.1/?a${character}b`].some((target) => {
          return isVisibleTarget(target);
        });
      })
    ).toEqual([]);
    expect(
      ['^', '`', '{', '}', '\\', '|'].filter((character) => {
        return !isVisibleTarget(`/bead?a${character}b`);
      })
    ).toEqual([]);
    // a path whose percent-decoding holds NUL, in origin-form or absolute-form
    expect(
      ['/%00', '/be%00ad', 'http://127.0.0.1/a%00b?x=1'].filter((target) => {
        return isVisibleTarget(target);
      })
    ).toEqual([]);
  });

  test("tells a request's Origin as it came, its field lines joined by a comma and a space, and none when it sends none", () => {
    expect([originOf([]), originOf(['null']), originOf(['https://a.test', 'null'])]).toEqual([
      undefined,
      'null',
      'https://a.test, null',
    ]);
  });

  // spec 15.12; RFC 9110 §8.6
  test('isCountedLength takes digits alone whose number is 2⁶³ − 1 at most, leading zeros read by value, and refuses any other', () => {
    // 0, at any width; 1 led by 39 zeros; 2⁶³ − 1, in 19 digits and in 23
    expect(
      [
        '0',
        '0'.repeat(40),
        `${'0'.repeat(39)}1`,
        '9223372036854775807',
        '00009223372036854775807',
      ].filter((value) => {
        return !isCountedLength(value);
      })
    ).toEqual([]);
    // 2⁶³, in 19 digits and in 23; 19 nines; 2⁶⁴; 23 nines; and what is no digits alone
    expect(
      [
        '9223372036854775808',
        '00009223372036854775808',
        '9'.repeat(19),
        '18446744073709551616',
        '9'.repeat(23),
        '',
        '+1',
        '-0',
        'abc',
        '1 2',
      ].filter((value) => {
        return isCountedLength(value);
      })
    ).toEqual([]);
  });

  test('isTransferEncodingFramed takes chunked as its one coding, in any case, over HTTP/1.1, an empty element before it ignored, and refuses a coding before it, anything after it and one an HTTP/1.0 request carries', () => {
    // none at all, over either version
    expect(isTransferEncodingFramed('1.1', [])).toBe(true);
    expect(isTransferEncodingFramed('1.0', [])).toBe(true);
    // chunked as the one coding, in any case, an empty element before it in one line or two
    expect(
      [['chunked'], ['Chunked'], [', chunked'], [',  , chunked'], ['', 'chunked']].filter(
        (lines) => {
          return !isTransferEncodingFramed('1.1', lines);
        }
      )
    ).toEqual([]);
    // a coding before chunked, in one line or two; a final coding other than chunked; anything
    // after the first chunked; and chunked with a parameter
    expect(
      [
        ['gzip, chunked'],
        ['x-unknown, chunked'],
        ['identity, chunked'],
        ['gzip, , chunked'],
        ['gzip', 'chunked'],
        ['gzip'],
        ['chunked, gzip'],
        ['chunked,'],
        ['chunked, chunked'],
        ['chunked;q=1'],
      ].filter((lines) => {
        return isTransferEncodingFramed('1.1', lines);
      })
    ).toEqual([]);
    // chunked alone, over HTTP/1.0
    expect(isTransferEncodingFramed('1.0', ['chunked'])).toBe(false);
  });

  test('folds ASCII alone: a host that differs past ASCII is another', () => {
    // the Kelvin sign and a dotted capital I, which a fold past ASCII would take for a k and an i;
    // an i without its dot and an É, which it would take for an I and an é
    expect(isTakenHost('Key.test', ['key.test'])).toBe(false);
    expect(isTakenHost('İtem.test', ['item.test'])).toBe(false);
    expect(isTakenHost('bead.ıo', ['bead.io'])).toBe(false);
    expect(isTakenHost('bÉad.test', ['béad.test'])).toBe(false);
    expect(isTakenHost('BéAD.test', ['béad.test'])).toBe(true);
    expect(isTakenHost('LOCALHOST', [])).toBe(true);
    expect(isTakenOrigin('http://key.test', { host: 'Key.test', origins: [] })).toBe(false);
    expect(isTakenOrigin('http://item.test', { host: 'İtem.test', origins: [] })).toBe(false);
    expect(isTakenOrigin('http://bead.io', { host: 'BEAD.ıO', origins: [] })).toBe(false);
  });

  test("reads an absolute-form target's scheme in any case, HTTP:// as http://, cuts nothing at a #, and refuses one without an authority", () => {
    // a # in an authority is no host's
    for (const target of [
      'http:///',
      'HTTP:///',
      'http://#x/',
      'http://127.0.0.1#/bead',
      'ftp://127.0.0.1/',
    ]) {
      expect(requestTargetOf(target), target).toBeUndefined();
    }
    expect(
      ['HTTP://127.0.0.1/bead?x=1', 'hTtP://127.0.0.1/bead?x=1', 'HTTPS://127.0.0.1/bead?x=1'].map(
        (target) => {
          return requestTargetOf(target);
        }
      )
    ).toEqual(
      Array.from({ length: 3 }, () => {
        return { authority: '127.0.0.1', path: '/bead', query: 'x=1' };
      })
    );
    // * a target is read as it came, a # in it among it, which isVisibleTarget refuses
    expect(
      ['/bead#x', '/bead?x=1#y?z', 'http://127.0.0.1/bead#x', '/bead#', 'http://bead.test?x'].map(
        (target) => {
          return requestTargetOf(target);
        }
      )
    ).toEqual([
      { authority: undefined, path: '/bead#x', query: '' },
      { authority: undefined, path: '/bead', query: 'x=1#y?z' },
      { authority: '127.0.0.1', path: '/bead#x', query: '' },
      { authority: undefined, path: '/bead#', query: '' },
      { authority: 'bead.test', path: '/', query: 'x' },
    ]);
  });

  test('names the fields it reads as spec/transports.json does', () => {
    const cases: unknown = JSON.parse(
      readFileSync(new URL('../../../../../spec/transports.json', import.meta.url), 'utf8')
    );

    expect(cases).toMatchObject({ readFields: { names: READ_FIELDS, prefixes: ['bead-'] } });
  });

  test('isOpaqueField takes HTAB, SP, visible ASCII and what is past it, and refuses each other control character and DEL, and a space or a tab at either end', () => {
    const controls = [
      ...Array.from({ length: 0x20 }, (_, code) => {
        return code;
      }).filter((code) => {
        return code !== 9;
      }),
      0x7f,
    ];

    expect(
      Array.from({ length: 0x100 }, (_, code) => {
        return code;
      }).filter((code) => {
        return !isOpaqueField(`a${String.fromCodePoint(code)}b`);
      })
    ).toEqual(controls);
    expect(isOpaqueField('')).toBe(true);
    expect(isOpaqueField('é')).toBe(true);
    expect(
      [' é', 'é ', '\té', 'é\t', ' ', '\t'].filter((value) => {
        return isOpaqueField(value);
      })
    ).toEqual([]);
  });

  test('isTakenField refuses an octet past ASCII in a field a server reads and takes it in any other, their names in any case', () => {
    for (const name of [...READ_FIELDS, 'bead-listen', 'bead-of-no-one', 'Origin', 'BEAD-After']) {
      expect([name, isTakenField(name, 'a'), isTakenField(name, 'é')]).toEqual([name, true, false]);
    }

    // a name that only starts or ends as one read does
    for (const name of ['cookie', 'User-Agent', 'x-origin', 'accept-language', 'bead']) {
      expect([name, isTakenField(name, 'é'), isTakenField(name, 'a\u0007b')]).toEqual([
        name,
        true,
        false,
      ]);
    }

    // `rawHeaders` holds a pseudo-header of HTTP/2 among the fields
    expect(isTakenField(':scheme', 'é')).toBe(false);
    // a request's fields as they came, each name before its value
    expect(hasTakenFields(['Host', 'bead.test', 'Cookie', 'city=Montréal'])).toBe(true);
    expect(hasTakenFields(['Host', 'bead.test', 'Origin', 'http://a.example\tb'])).toBe(true);
    expect(hasTakenFields(['Cookie', 'city=Montréal', 'Origin', 'http://é.example'])).toBe(false);
    expect(hasTakenFields(['Host', 'bead.test', 'x-other', 'a\u0007b'])).toBe(false);
    expect(hasTakenFields(['Host', 'bead.test', 'bead-after', '0 '])).toBe(false);
  });
});
