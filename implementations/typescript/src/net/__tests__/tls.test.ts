import { checkServerIdentity } from 'node:tls';
import { createPrivateKey, X509Certificate } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { ProgrammerError } from '../../transport/errors';
import { assertTls, builtinOf, isNode, nodeTlsOf, tlsOf } from '../tls';
import { PKI } from './tls-front';

// constants

const NOT_PAIRED = 'a TLS client certificate is given with its key, and a key with its certificate';

// the client's key, encrypted under a passphrase: in PKCS #8, and in OpenSSL's legacy SEC1
const ENCRYPTED = [
  createPrivateKey(PKI.clientKey).export({
    cipher: 'aes-256-cbc',
    format: 'pem',
    passphrase: 'passphrase',
    type: 'pkcs8',
  }) as string,
  createPrivateKey(PKI.clientKey).export({
    cipher: 'aes-256-cbc',
    format: 'pem',
    passphrase: 'passphrase',
    type: 'sec1',
  }) as string,
];

// helpers

/** The refusal `assertTls` throws for `tls`, which must be a {@link ProgrammerError}. */
const refusalOf = (tls: Parameters<typeof assertTls>[0]): string => {
  try {
    assertTls(tls);
  } catch (error) {
    expect(error).toBeInstanceOf(ProgrammerError);

    return (error as Error).message;
  }

  return 'taken';
};

// definition

test.describe('assertTls', () => {
  test('takes a server name from its common name and from a wildcard inside a label', () => {
    const certificates = [
      `-----BEGIN CERTIFICATE-----
MIIBmzCCAUGgAwIBAgIEALjL0TAKBggqhkjOPQQDAjAZMRcwFQYDVQQDDA5CZWFk
IHRlc3Qgcm9vdDAeFw0yNjEyMTQxMDA0MDFaFw0zNjEyMTExMDA0MDFaMBsxGTAX
BgNVBAMMEGFkYS5leGFtcGxlLnRlc3QwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNC
AATp8IUW/H8Yxu9aQ/RQdjtKBCFrIx2HlYGWwMwscTKAtWnFUpm/lx6po2OB+eNK
OIMHU/dl+2VPsrs/KbvPRe9To3UwczAMBgNVHRMBAf8EAjAAMA4GA1UdDwEB/wQE
AwIHgDATBgNVHSUEDDAKBggrBgEFBQcDATAdBgNVHQ4EFgQUl+g00YrLBfMD1IxY
QVDLZB12VVIwHwYDVR0jBBgwFoAU1zmCHBlwVbJLEflsf44Gb4V1WP0wCgYIKoZI
zj0EAwIDSAAwRQIgIpJL6vBRFX6RJmGEnFAnBlIFDRFzNOTr9I0f2HWdzRoCIQDX
arGIO7cP9LNke8HNQMXUqMWl80YEy2h8infWeRi1LA==
-----END CERTIFICATE-----`,
      `-----BEGIN CERTIFICATE-----
MIIBwDCCAWWgAwIBAgIEALjL0jAKBggqhkjOPQQDAjAZMRcwFQYDVQQDDA5CZWFk
IHRlc3Qgcm9vdDAeFw0yNjEyMTQxMDA4MTJaFw0zNjEyMTExMDA4MTJaMCExHzAd
BgNVBAMMFnVucmVsYXRlZC5leGFtcGxlLnRlc3QwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAATp8IUW/H8Yxu9aQ/RQdjtKBCFrIx2HlYGWwMwscTKAtWnFUpm/lx6p
o2OB+eNKOIMHU/dl+2VPsrs/KbvPRe9To4GSMIGPMAwGA1UdEwEB/wQCMAAwDgYD
VR0PAQH/BAQDAgeAMBMGA1UdJQQMMAoGCCsGAQUFBwMBMBoGA1UdEQQTMBGCD2Eq
LmV4YW1wbGUudGVzdDAdBgNVHQ4EFgQUl+g00YrLBfMD1IxYQVDLZB12VVIwHwYD
VR0jBBgwFoAU1zmCHBlwVbJLEflsf44Gb4V1WP0wCgYIKoZIzj0EAwIDSQAwRgIh
AIlc8TstdqeJehGqr76Ul79e6+211ZX64lBNZ5lOAN97AiEA3UHkisTqoCQCOdR0
eOg1Q62YKE2ryVG1aE6CEx/i7ts=
-----END CERTIFICATE-----`,
    ];
    for (const pem of certificates) {
      const certificate = new X509Certificate(pem).toLegacyObject();
      expect(checkServerIdentity('ada.example.test', certificate)).toBeUndefined();
      expect(checkServerIdentity('other.example.test', certificate)).toBeInstanceOf(Error);
    }
  });

  test('refuses a TLS private key whose PEM label is valid and whose DER is not', () => {
    for (const label of ['PRIVATE KEY', 'EC PRIVATE KEY', 'RSA PRIVATE KEY']) {
      expect(
        refusalOf({
          certificate: PKI.clientChain,
          key: `-----BEGIN ${label}-----\nAAAA\n-----END ${label}-----\n`,
        })
      ).toBe('key reads as no key');
    }
  });

  // spec 15.39
  test('refuses as it is built a certificate without its key or a key without its certificate, a key of another, an encrypted one, and a certificate or authorities that read as no certificate', () => {
    expect(refusalOf({ certificate: PKI.clientChain })).toBe(NOT_PAIRED);
    expect(refusalOf({ authorities: PKI.root, key: PKI.clientKey })).toBe(NOT_PAIRED);
    expect(refusalOf({ certificate: PKI.clientChain, key: PKI.serverKey })).toBe(
      "the key is not the certificate's"
    );

    for (const key of ENCRYPTED) {
      expect(refusalOf({ certificate: PKI.clientChain, key })).toBe('key reads as no key');
    }

    expect(refusalOf({ certificate: PKI.clientChain, key: 'nope' })).toBe('key reads as no key');
    expect(refusalOf({ certificate: PKI.clientChain, key: PKI.client })).toBe(
      'key reads as no key'
    );

    for (const pem of [
      'nope',
      PKI.clientKey,
      '-----BEGIN CERTIFICATE-----\nnope\n-----END CERTIFICATE-----',
    ]) {
      expect(refusalOf({ authorities: pem })).toBe('authorities reads as no certificate');
      expect(refusalOf({ certificate: pem, key: PKI.clientKey })).toBe(
        'certificate reads as no certificate'
      );
    }

    // what reads: the chain under its key, in PKCS #8 and in SEC1, beside the authorities
    const sec1 = createPrivateKey(PKI.clientKey).export({ format: 'pem', type: 'sec1' }) as string;

    for (const key of [PKI.clientKey, sec1]) {
      expect(refusalOf({ authorities: PKI.root, certificate: PKI.clientChain, key })).toBe('taken');
    }
  });

  test("gives Node's TLS each member given alone, and takes a tls of no member as none", () => {
    expect(isNode()).toBe(true);
    expect(tlsOf(undefined)).toBeUndefined();
    expect(tlsOf({})).toBeUndefined();
    expect(
      tlsOf({ authorities: undefined, certificate: undefined, key: undefined })
    ).toBeUndefined();
    expect(nodeTlsOf({ authorities: PKI.root })).toEqual({ ca: PKI.root });
    expect(nodeTlsOf({ certificate: PKI.clientChain, key: PKI.clientKey })).toEqual({
      cert: PKI.clientChain,
      key: PKI.clientKey,
    });
    expect(nodeTlsOf(undefined)).toEqual({});
  });
});

test('refuses TLS certificates with unreadable PEM or DER', () => {
  for (const contents of ['not-base64!', 'nope', 'AAAA']) {
    const pem = `-----BEGIN CERTIFICATE-----\n${contents}\n-----END CERTIFICATE-----\n`;
    expect(refusalOf({ authorities: pem })).toBe('authorities reads as no certificate');
    expect(refusalOf({ certificate: pem, key: PKI.clientKey })).toBe(
      'certificate reads as no certificate'
    );
  }
});

test('reports the cause when Node refuses to build a TLS context', () => {
  const original = process.getBuiltinModule;
  let reason = new Error('the context is unavailable');
  process.getBuiltinModule = (id: string) => {
    if (id === 'node:tls') {
      return {
        createSecureContext: () => {
          throw reason;
        },
      };
    }

    return original(id);
  };

  try {
    for (const { fields, message } of [
      { fields: { authorities: PKI.root }, message: 'authorities reads as no certificate' },
      {
        fields: { certificate: PKI.clientChain, key: PKI.clientKey },
        message: 'key reads as no key',
      },
    ]) {
      expect(() => {
        assertTls(fields);
      }).toThrow(expect.objectContaining({ cause: reason, message }));
    }

    reason = Object.assign(new Error('OpenSSL reports a mismatch'), {
      code: 'ERR_OSSL_X509_KEY_VALUES_MISMATCH',
    });
    expect(() => {
      assertTls({ certificate: PKI.clientChain, key: PKI.clientKey });
    }).toThrow(
      expect.objectContaining({ cause: reason, message: "the key is not the certificate's" })
    );
  } finally {
    process.getBuiltinModule = original;
  }
});

test('refuses a Node built-in on a platform without Node module loading', () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'process');
  expect(descriptor).toBeDefined();
  Object.defineProperty(globalThis, 'process', { configurable: true, value: undefined });

  try {
    expect(isNode()).toBe(false);
    expect(() => {
      return builtinOf('node:tls');
    }).toThrow(
      new ProgrammerError(
        "a page chooses no TLS client certificate, its browser does: node:tls is Node's"
      )
    );
  } finally {
    if (descriptor !== undefined) {
      Object.defineProperty(globalThis, 'process', descriptor);
    }
  }
});
