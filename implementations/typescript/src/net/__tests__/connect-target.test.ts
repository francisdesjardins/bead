import { expect, test } from '@playwright/test';
import { VECTORS } from '../../envelope/__tests__/vectors';
import { connectTargetOf } from '../connect-target';
import { ConnectError, ProgrammerError } from '../../transport/errors';
import { tlsServerNameOf } from '../security';

// constants

// the words of every host's refusal (spec 13.4)
const NO_HOST = 'the host given is no host name a client dials';

// helpers

/** Whether an entry's `differs` excuses this side, whose player then plays what its row states. */
const isExcused = ({ differs }: { differs?: { language: string }[] }): boolean => {
  return (
    differs?.some(({ language }) => {
      return language === 'TypeScript';
    }) === true
  );
};

/** What `connectTargetOf` throws for `host` and `port`, or none. */
const refusalOf = (host: string, port: number): Error | undefined => {
  try {
    connectTargetOf(host, port);
  } catch (reason) {
    return reason as Error;
  }

  return undefined;
};

/** The words of a port's refusal, the port written as this side writes a number. */
const portWordsOf = (port: number): string => {
  return `a connect's port is a whole number from 1 to 65535, not ${String(port)}`;
};

// definition

// spec 13.4, 15.15
test('the connect targets', () => {
  for (const entry of VECTORS.connectTargets.filter((given) => {
    return !isExcused(given);
  })) {
    const { host, localhostName, loopback, name, port, read, tlsServerName } = entry;

    expect([connectTargetOf(host, port), tlsServerNameOf(read) ?? null], name).toEqual([
      {
        bare: read.startsWith('[') ? read.slice(1, -1) : read,
        host: read,
        isLocalhostName: localhostName,
        isLoopback: loopback,
        port,
      },
      tlsServerName,
    ]);
  }
});

test('the connect target refusals', () => {
  for (const entry of VECTORS.connectTargetRefusals.filter((given) => {
    return !isExcused(given);
  })) {
    const { host, name, port, refused } = entry;
    const reason = refusalOf(host, port);

    // * a host's refusal names nothing of it, and carries no reading of it as its cause
    expect([reason?.constructor, reason?.message, reason?.cause], name).toEqual(
      refused === 'port'
        ? [ProgrammerError, portWordsOf(port), undefined]
        : [ConnectError, NO_HOST, undefined]
    );
  }
});

test("refuses a port outside 1 to 65,535 or not a whole number, in the port's words", () => {
  for (const port of [-1, 0, 65_536, 1.5, Number.NaN, Infinity, -Infinity]) {
    const reason = refusalOf('localhost', port);

    expect([reason instanceof ProgrammerError, reason?.message]).toEqual([true, portWordsOf(port)]);
  }

  // * the port before the host
  expect(refusalOf('x y', Number.NaN)?.message).toBe(
    "a connect's port is a whole number from 1 to 65535, not NaN"
  );
});

// docs/support.md; RFC 5893 §2: a label with a letter written right to left opens with a letter
test('reads a name that breaks the Bidi rule off the loopback as its platform does', () => {
  // ! each release of Node reads by its own ada: 3.2.7, Node 24.9's, reads both names as the C# side
  // does, 4.0.0 refuses the first, and 4.1.1, Node 26.15.1's, refuses both, as the Rust side does
  if (URL.canParse('http://x.a\u05BE/')) {
    expect(connectTargetOf('x.a\u05BE', 8_080).host).toBe('x.xn--a-zgc');
  } else {
    expect(refusalOf('x.a\u05BE', 8_080)?.message).toBe(NO_HOST);
  }

  // * `URL` reads an ASCII name as it came: the rule meets this one decoded, `0.` and U+05D0
  if (URL.canParse('http://0.\u05D0/')) {
    expect(connectTargetOf('0.xn--4db', 8_080)).toMatchObject({
      host: '0.xn--4db',
      isLoopback: false,
    });
  } else {
    expect(refusalOf('0.xn--4db', 8_080)?.message).toBe(NO_HOST);
  }
});

// * a page reads its host by its browser's `URL`, which Chromium 159 percent-encodes where the URL
// Standard writes no domain: its readings given here to Node's, for the test's length
test("refuses a host a page's browser reads outside a host name, as Chromium 159 reads x y and a*b.localhost", () => {
  const PlatformUrl = globalThis.URL;
  const CHROMIUM = new Map([
    ['x y', 'x%20y'],
    ['a*b.localhost', 'a%2Ab.localhost'],
  ]);

  // ! Node's `URL` throws on `x y` as it is built, so a Chromium reading is built from a host Node
  // takes
  class ChromiumUrl extends PlatformUrl {
    readonly #hostname: string | undefined;

    public constructor(url: string | URL, base?: string | URL) {
      const given = /^http:\/\/(?<host>.*)\/$/su.exec(String(url))?.groups?.['host'];
      const hostname = given === undefined ? undefined : CHROMIUM.get(given);

      super(hostname === undefined ? url : 'http://chromium.invalid/', base);
      this.#hostname = hostname;
    }

    public override get hostname(): string {
      return this.#hostname ?? super.hostname;
    }
  }

  // Node reads a*b.localhost as the URL Standard does, outside a host name all the same
  const read = refusalOf('a*b.localhost', 8_080);

  expect([read instanceof ConnectError, read?.message, read?.cause]).toEqual([
    true,
    NO_HOST,
    undefined,
  ]);

  globalThis.URL = ChromiumUrl;

  try {
    for (const host of CHROMIUM.keys()) {
      const reason = refusalOf(host, 8_080);

      expect([reason instanceof ConnectError, reason?.message, reason?.cause], host).toEqual([
        true,
        NO_HOST,
        undefined,
      ]);
    }

    // a host it reads as Node does is read alike
    expect(connectTargetOf('dev.localhost', 8_080).host).toBe('dev.localhost');
  } finally {
    globalThis.URL = PlatformUrl;
  }
});
