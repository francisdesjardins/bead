"""Writes spec/vectors.json: Bead's conformance vectors, the one source every implementation's tests read."""
import base64
import datetime
import hashlib
import json
import math
import re
import string

import amqp_messages
from conformance import hexadecimal, nested, text, word, write_json
from details import escaped
from jws import base64url, compact, part, signed, unbase64url
from mqtt_packets import (LARGEST_PACKET, MAXIMUM_PACKET_SIZE, largest_payload, publish_bytes, remaining_length,
                          width)
from spec_version import spec_version

TOKEN_BYTES = '00 01 02 03 04 05 06 07 08 09 0A 0B 0C 0D 0E 0F'
ZEROS = '00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00'

MALFORMED = 1
LAYOUT_UNSUPPORTED = 2
KIND_UNSUPPORTED = 3
ENVELOPE_TOO_LARGE = 4


# ── The CREDENTIAL block ────────────────────────────────────────────────────────────────────────

NONE, OPAQUE, JWT, ELSEWHERE = 0, 1, 2, 3


def block(scheme, data=b''):
    """A CREDENTIAL block: its scheme and its length, 2 bytes each, its credential's bytes, then zero
    bytes to the next word."""
    parts = (hexadecimal(scheme.to_bytes(2, 'big') + len(data).to_bytes(2, 'big')), hexadecimal(data),
             hexadecimal(bytes(-len(data) % 4)))
    return '  '.join(part for part in parts if part)


def header_of(kind, flags, call_id, *parts, words=None):
    """A header, its parts after the prefix in their order, byte 3 counting them, or the words given."""
    length = 8 + sum(len(part.split()) for part in parts)
    words = length // 4 if words is None else words
    return '  '.join([f'A1 {kind:02X} {flags:02X} {words:02X}', hexadecimal(call_id.to_bytes(4, 'big')), *parts])


def parted(data, at):
    """Bytes with the bar after the header byte 3 counts, `at` bytes from the start."""
    start = [found.start() for found in re.finditer(r'[0-9A-F]{2}', data)][at]
    return data[:start].rstrip() + ' | ' + data[start:]


def jws_of(length):
    """A token of `length` characters, shaped as JWS Compact Serialization writes one: a protected
    header, {"alg":"HS256"}, a payload of filler, and a signature of HS256's 43 characters."""
    return 'eyJhbGciOiJIUzI1NiJ9.' + 'A' * (length - 65) + '.' + 'B' * 43


# the JWS of RFC 7515, appendix A.1: 179 characters, padded with one zero byte
RFC_7515_JWS = ('eyJ0eXAiOiJKV1QiLA0KICJhbGciOiJIUzI1NiJ9'
                '.eyJpc3MiOiJqb2UiLA0KICJleHAiOjEzMDA4MTkzODAsDQogImh0dHA6Ly9leGFtcGxlLmNvbS9pc19yb290Ijp0cnVlfQ'
                '.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')

# what a header leaves a credential: its 1,020 bytes less a request's 12 and its block's head of 4;
# behind a destination and a total, 12 more
MOST_JWT, MOST_JWT_BEHIND_BLOCKS = 1004, 992

OPAQUE_BLOCK = block(OPAQUE, bytes(range(16)))
SESSION = {'scheme': 'OPAQUE', 'bytes': TOKEN_BYTES}
ENDED = {'scheme': 'NONE'}


headers = [
    ('a request', ['2.1', '3.1.1'], 'A1 10 00 03  00 00 00 03  00 02 00 01', {'callId': 3, 'kind': 16, 'procedureId': 1, 'serviceId': 2}),
    ('a result', ['2.1', '3.1.2'], 'A1 11 00 02  00 00 00 03', {'callId': 3, 'kind': 17}),
    ('a failure', ['2.1', '3.1.3'], 'A1 12 00 02  00 00 00 03', {'callId': 3, 'kind': 18}),
    ('a notification', ['2.1', '3.1.4'], 'A1 13 00 02  00 00 00 0D', {'callId': 13, 'kind': 19}),
    ('a cancel', ['2.1', '3.1.7'], 'A1 16 00 02  00 00 00 05', {'callId': 5, 'kind': 22}),
    ('a request with a destination', ['4.1', '4.5'], 'A1 10 02 04  00 00 00 09  00 02 00 07  00 00 00 05',
     {'callId': 9, 'destinationId': 5, 'kind': 16, 'procedureId': 7, 'serviceId': 2}),
    # the CREDENTIAL block, the last: a credential of each scheme on the kinds that take it
    ('a request presenting an opaque token', ['4.1', '4.4', '4.4.2'], f'A1 10 08 08  00 00 00 03  00 02 00 01  {OPAQUE_BLOCK}',
     {'callId': 3, 'credential': SESSION, 'kind': 16, 'procedureId': 1, 'serviceId': 2}),
    ('a result announcing a session', ['4.1', '4.2.2', '4.4.2', '13.3'], f'A1 11 08 07  00 00 00 03  {OPAQUE_BLOCK}',
     {'callId': 3, 'credential': SESSION, 'kind': 17}),
    ('a result announcing that its session ended', ['4.4.1', '13.3'], 'A1 11 08 03  00 00 00 03  00 00 00 00',
     {'callId': 3, 'credential': ENDED, 'kind': 17}),
    ('a failure announcing a session', ['4.2.3', '4.4.2'], f'A1 12 08 07  00 00 00 03  {OPAQUE_BLOCK}',
     {'callId': 3, 'credential': SESSION, 'kind': 18}),
    ('a failure announcing that its session ended', ['4.2.3', '4.4.1'], 'A1 12 08 03  00 00 00 03  00 00 00 00',
     {'callId': 3, 'credential': ENDED, 'kind': 18}),
    ('a request with a destination, presenting an opaque token after it', ['4.1', '4.4.2', '4.5'],
     f'A1 10 0A 09  00 00 00 07  00 02 00 01  00 00 00 0C  {OPAQUE_BLOCK}',
     {'callId': 7, 'credential': SESSION, 'destinationId': 12, 'kind': 16, 'procedureId': 1, 'serviceId': 2}),
    ('a request presenting a JWT, padded with one zero byte to its word', ['4.4', '4.4.3'],
     header_of(0x10, 0x08, 3, '00 02 00 01', block(JWT, RFC_7515_JWS.encode('ascii'))),
     {'callId': 3, 'credential': {'scheme': 'JWT', 'token': RFC_7515_JWS}, 'kind': 16, 'procedureId': 1, 'serviceId': 2}),
    ('a request presenting a JWT of one byte, the least, padded with three', ['4.4', '4.4.3'],
     'A1 10 08 05  00 00 00 03  00 02 00 01  00 02 00 01  61  00 00 00',
     {'callId': 3, 'credential': {'scheme': 'JWT', 'token': 'a'}, 'kind': 16, 'procedureId': 1, 'serviceId': 2}),
    ('a request presenting a JWT of 1,004 bytes, the most its header leaves', ['4.3', '4.4', '4.4.3'],
     header_of(0x10, 0x08, 3, '00 02 00 01', block(JWT, jws_of(MOST_JWT).encode('ascii'))),
     {'callId': 3, 'credential': {'scheme': 'JWT', 'token': jws_of(MOST_JWT)}, 'kind': 16, 'procedureId': 1, 'serviceId': 2}),
    ('a request with a destination and a total, presenting a JWT after them', ['4.1', '4.4.3', '4.5', '4.6'],
     header_of(0x10, 0x0E, 9, '00 02 00 07', '00 00 00 05', '00 00 00 00 00 00 10 00', block(JWT, RFC_7515_JWS.encode('ascii'))),
     {'callId': 9, 'credential': {'scheme': 'JWT', 'token': RFC_7515_JWS}, 'destinationId': 5, 'kind': 16, 'procedureId': 7,
      'serviceId': 2, 'total': 4096}),
    ('a request with a destination and a total, presenting a JWT of 992 bytes, the most its header leaves', ['4.3', '4.4', '4.4.3'],
     header_of(0x10, 0x0E, 9, '00 02 00 07', '00 00 00 05', '00 00 00 00 00 00 10 00',
               block(JWT, jws_of(MOST_JWT_BEHIND_BLOCKS).encode('ascii'))),
     {'callId': 9, 'credential': {'scheme': 'JWT', 'token': jws_of(MOST_JWT_BEHIND_BLOCKS)}, 'destinationId': 5, 'kind': 16,
      'procedureId': 7, 'serviceId': 2, 'total': 4096}),
    ('a request presenting ELSEWHERE, nothing in its block', ['4.4.4'], 'A1 10 08 04  00 00 00 03  00 02 00 01  00 03 00 00',
     {'callId': 3, 'credential': {'scheme': 'ELSEWHERE'}, 'kind': 16, 'procedureId': 1, 'serviceId': 2}),
    ('a request presenting a scheme to come, read whole and padded with two', ['4.4.5'],
     'A1 10 08 06  00 00 00 03  00 02 00 01  00 04 00 06  01 02 03 04 05 06  00 00',
     {'callId': 3, 'credential': {'scheme': 4, 'bytes': '01 02 03 04 05 06'}, 'kind': 16, 'procedureId': 1, 'serviceId': 2}),
    ('a request presenting the last scheme to come, with no byte', ['1.1', '4.4.5'], 'A1 10 08 04  00 00 00 03  00 02 00 01  FF FF 00 00',
     {'callId': 3, 'credential': {'scheme': 65535, 'bytes': ''}, 'kind': 16, 'procedureId': 1, 'serviceId': 2}),
    ('a request that opens a subscription', ['4.1', '4.8'], 'A1 10 10 03  00 00 00 03  00 02 00 01',
     {'callId': 3, 'kind': 16, 'opensSubscription': True, 'procedureId': 1, 'serviceId': 2}),
    ('a request that opens a subscription, paced', ['4.8'], 'A1 10 30 03  00 00 00 05  00 02 00 01',
     {'callId': 5, 'kind': 16, 'opensSubscription': True, 'paced': True, 'procedureId': 1, 'serviceId': 2}),
    ('a request that opens a subscription, with a destination, presenting an opaque token', ['4.1', '4.4.2', '4.5', '4.8'],
     f'A1 10 1A 09  00 00 00 07  00 02 00 01  00 00 00 0C  {OPAQUE_BLOCK}',
     {'callId': 7, 'credential': SESSION, 'destinationId': 12, 'kind': 16, 'opensSubscription': True, 'procedureId': 1, 'serviceId': 2}),
    ('a request that opens a transfer', ['4.6'], 'A1 10 04 05  00 00 00 07  00 02 00 05  00 00 00 00 01 40 00 00',
     {'callId': 7, 'kind': 16, 'procedureId': 5, 'serviceId': 2, 'total': 20971520}),
    ('a request with a destination that opens a transfer of nothing', ['4.1', '4.5', '4.6'],
     'A1 10 06 06  00 00 00 09  00 02 00 07  00 00 00 05  00 00 00 00 00 00 00 00',
     {'callId': 9, 'destinationId': 5, 'kind': 16, 'procedureId': 7, 'serviceId': 2, 'total': 0}),
    ('a result that opens a transfer, announcing a session after its total', ['4.1', '4.4.2', '4.6'],
     f'A1 11 0C 09  00 00 00 03  00 00 00 00 00 00 10 00  {OPAQUE_BLOCK}',
     {'callId': 3, 'credential': SESSION, 'kind': 17, 'total': 4096}),
    ('a chunk with more to come', ['3.1.5', '4.9'], 'A1 14 40 04  00 00 00 07  00 00 00 00 00 0F FF EC',
     {'callId': 7, 'isLast': False, 'kind': 20, 'offset': 1048556}),
    ('the last chunk', ['3.1.5', '4.9'], 'A1 14 00 04  00 00 00 07  00 00 00 00 01 3F FE BC',
     {'callId': 7, 'isLast': True, 'kind': 20, 'offset': 20971196}),
    ('a credit', ['3.1.6'], 'A1 15 00 04  00 00 00 07  00 00 00 00 00 4F FF EC', {'callId': 7, 'creditEnd': 5242860, 'kind': 21}),
    ('an authentication, to the protocol\'s own service', ['4.7', '4.10', '16.3.1'], 'A1 10 00 03  00 00 00 03  00 00 00 01',
     {'callId': 3, 'kind': 16, 'procedureId': 1, 'serviceId': 0}),
    ('a credit of notifications', ['3.1.6', '4.8'], 'A1 15 20 04  00 00 00 05  00 00 00 00 00 00 00 03',
     {'callId': 5, 'creditEnd': 3, 'kind': 21, 'paced': True}),
    # the call ids past 2^31, unsigned, and the largest of each 64-bit field
    ('a result on the last call id', ['1.1', '3.5'], 'A1 11 00 02  FF FF FF FF', {'callId': 4294967295, 'kind': 17}),
    ('a request at the last of every range', ['1.1', '4.5'], 'A1 10 02 04  FF FF FF FF  FF FF FF FF  FF FF FF FF',
     {'callId': 4294967295, 'destinationId': 4294967295, 'kind': 16, 'procedureId': 65535, 'serviceId': 65535}),
    ('a credit at 2^53 - 1, the largest end', ['1.2'], 'A1 15 00 04  00 00 00 07  00 1F FF FF FF FF FF FF',
     {'callId': 7, 'creditEnd': 9007199254740991, 'kind': 21}),
    ('a credit past 2^32, its high word first', ['1.1', '1.2'], 'A1 15 00 04  00 00 00 01  00 00 00 01 00 00 00 05',
     {'callId': 1, 'creditEnd': 4294967301, 'kind': 21}),
]

# headers a reader takes, which a writer need not write: what it reads, or null for a kind skipped
reads = [
    ('a request opening a transfer of 40 MiB', ['4.6'], 'server', 'A1 10 04 05  00 00 00 03  00 02 00 01  00 00 00 00 02 80 00 00',
     {'callId': 3, 'kind': 16, 'procedureId': 1, 'serviceId': 2, 'total': 41943040}),
    ('a result opening a transfer of nothing, read by a client', ['4.6'], 'client', 'A1 11 04 04  00 00 00 02  00 00 00 00 00 00 00 00',
     {'callId': 2, 'kind': 17, 'total': 0}),
    ('a request to a procedure of service 0 no section defines, for routing to refuse', ['4.7', '4.10'], 'server',
     'A1 10 00 03  00 00 00 03  00 00 00 02', {'callId': 3, 'kind': 16, 'procedureId': 2, 'serviceId': 0}),
    ('an advisory kind, skipped', ['3.4', '5.1.4'], 'server', 'A1 80 00 02  00 00 00 03', None),
    ('the last advisory kind, skipped whatever follows', ['3.4', '5.1', '5.1.4'], 'server', 'A1 FF FF FF  00 00 00 00', None),
]

# the first 8 bytes, read by every layout, even one to come
prefixes = [
    ('the prefix of a layout to come', ['2.1', '2.4'], 'AF 7E 55 00  80 00 00 01', {'callId': 2147483649, 'kind': 126, 'layout': 175}),
]

prefix_refusals = [
    ('no byte at all', ['2.2', '5.1.1'], ''),
    ('7 bytes', ['2.2', '5.1.1'], 'A1 10 00 03  00 00 00'),
    ('a first byte of 0x0A', ['2.2', '5.1.1'], '0A 10 00 03  00 00 00 03'),
    ('a first byte of 0x00', ['2.2', '5.1.1'], '00 10 00 03  00 00 00 03'),
    ('a first byte of 0xA0', ['2.2', '5.1.1'], 'A0 10 00 03  00 00 00 03'),
    ('a first byte of 0xB0', ['2.2', '5.1.1'], 'B0 10 00 03  00 00 00 03'),
]

header_refusals = [
    ('a layout to come, 0xA2', ['2.3', '5.1.3'], 'A2 10 00 03  00 00 00 03  00 02 00 01', LAYOUT_UNSUPPORTED, '0xA1'),
    ('a layout to come, 0xAF', ['2.3', '5.1.3'], 'AF 10 00 03  00 00 00 03  00 02 00 01', LAYOUT_UNSUPPORTED, '0xA1'),
    # the order a reader checks in: the layout, then the kind, then the call id; a vector that fails two
    # checks, refused by the first, cites 5.1 itself, which states that order
    ('a layout to come, before a kind that is never one and a call id of 0', ['2.3', '5.1', '5.1.3'], 'A2 00 00 02  00 00 00 00', LAYOUT_UNSUPPORTED, '0xA1'),
    ('a layout to come, before an advisory kind', ['2.3', '5.1', '5.1.3'], 'A2 80 00 02  00 00 00 03', LAYOUT_UNSUPPORTED, '0xA1'),
    ('a kind to come, before a call id of 0', ['3.3', '5.1', '5.1.6'], 'A1 17 00 02  00 00 00 00', KIND_UNSUPPORTED, None),
    ('a kind of 0x00, never one', ['3.2', '5.1.5'], 'A1 00 00 02  00 00 00 03', MALFORMED, None),
    ('a kind of 0x0F, never one', ['3.2', '5.1.5'], 'A1 0F 00 02  00 00 00 03', MALFORMED, None),
    ('a kind to come, 0x17', ['3.3', '5.1.6'], 'A1 17 00 02  00 00 00 03', KIND_UNSUPPORTED, None),
    ('a kind to come, 0x7F', ['3.3', '5.1.6'], 'A1 7F 00 02  00 00 00 03', KIND_UNSUPPORTED, None),
    ('a call id of 0', ['3.5', '5.1.7'], 'A1 11 00 02  00 00 00 00', MALFORMED, 'a call id is never 0'),
    # a kept bit, which 4.2 refuses on every kind, kept bits included
    ('the kept bit 0x01 on a request, 16 bytes after its procedure', ['4.1', '4.2', '4.2.1'], f'A1 10 01 07  00 00 00 03  00 02 00 01  {TOKEN_BYTES}',
     MALFORMED, 'a 0x10 envelope carries no flag 0x01'),
    ('the kept bit 0x01 on a result, 16 bytes after its prefix', ['4.1', '4.2', '4.2.2'], f'A1 11 01 06  00 00 00 03  {TOKEN_BYTES}',
     MALFORMED, 'a 0x11 envelope carries no flag 0x01'),
    ('the kept bit 0x01 on a failure, 16 bytes after its prefix', ['4.1', '4.2', '4.2.3'], f'A1 12 01 06  00 00 00 03  {TOKEN_BYTES}',
     MALFORMED, 'a 0x12 envelope carries no flag 0x01'),
    ('the bit 0x40 on a request', ['4.2.1'], 'A1 10 40 03  00 00 00 03  00 02 00 01', MALFORMED, 'a 0x10 envelope carries no flag 0x40'),
    ('the reserved bit 0x80 on a request', ['4.1', '4.2', '4.2.1'], 'A1 10 80 03  00 00 00 03  00 02 00 01', MALFORMED, 'a 0x10 envelope carries no flag 0x80'),
    ('a request paced that opens no subscription', ['4.8'], 'A1 10 20 03  00 00 00 03  00 02 00 01', MALFORMED,
     'a request paced opens a subscription'),
    ('a total of 2^53, no safe integer', ['1.2'], 'A1 11 04 04  00 00 00 02  00 20 00 00 00 00 00 00', MALFORMED, "a transfer's total is below 2⁵³"),
    ('a total not counted in the header length', ['4.3'], 'A1 10 04 03  00 00 00 03  00 02 00 01  00 00 00 00 00 00 00 00', MALFORMED, 'a 0x10 header of flags 0x04 is 20 bytes, not 12 of 20'),
    ('a total on a failure', ['4.2.3'], 'A1 12 04 04  00 00 00 03  00 00 00 00 00 00 00 00', MALFORMED, 'a 0x12 envelope carries no flag 0x04'),
    ('a total on a notification', ['4.2.4'], 'A1 13 04 04  00 00 00 03  00 00 00 00 00 00 00 00', MALFORMED, 'a 0x13 envelope carries no flag 0x04'),
    ('a destination on a result', ['4.2.2', '4.5'], 'A1 11 02 03  00 00 00 03  00 00 00 05', MALFORMED, 'a 0x11 envelope carries no flag 0x02'),
    ('a destination on a failure', ['4.2.3', '4.5'], 'A1 12 02 03  00 00 00 03  00 00 00 05', MALFORMED, 'a 0x12 envelope carries no flag 0x02'),
    ('a credential on a cancel', ['4.2.7'], f'A1 16 08 07  00 00 00 05  {OPAQUE_BLOCK}', MALFORMED, 'a 0x16 envelope carries no flag 0x08'),
    ('a destination on a cancel', ['4.2.7'], 'A1 16 02 03  00 00 00 05  00 00 00 07', MALFORMED, 'a 0x16 envelope carries no flag 0x02'),
    ('a total on a cancel', ['4.2.7'], 'A1 16 04 04  00 00 00 05  00 00 00 00 00 00 00 08', MALFORMED, 'a 0x16 envelope carries no flag 0x04'),
    ('an offset of 2^53', ['1.2'], 'A1 14 00 04  00 00 00 07  00 20 00 00 00 00 00 00', MALFORMED, "a chunk's offset is below 2⁵³"),
    ('an end of 2^64 - 1', ['1.2'], 'A1 15 00 04  00 00 00 07  FF FF FF FF FF FF FF FF', MALFORMED, "a credit's end is below 2⁵³"),
    ('a chunk on call 0', ['3.5'], 'A1 14 00 04  00 00 00 00  00 00 00 00 00 00 00 00', MALFORMED, 'a call id is never 0'),
    ('a credit on call 0', ['3.5'], 'A1 15 00 04  00 00 00 00  00 00 00 00 00 00 00 00', MALFORMED, 'a call id is never 0'),
    ('a credential on a chunk', ['4.2.5'], f'A1 14 08 09  00 00 00 07  00 00 00 00 00 00 00 00  {OPAQUE_BLOCK}',
     MALFORMED, 'a 0x14 envelope carries no flag 0x08'),
    ('a credential on a credit', ['4.2.6'], f'A1 15 08 09  00 00 00 07  00 00 00 00 00 00 00 00  {OPAQUE_BLOCK}',
     MALFORMED, 'a 0x15 envelope carries no flag 0x08'),
    ('a total on a credit', ['4.2.6'], 'A1 15 04 06  00 00 00 07  00 00 00 00 00 00 00 00  00 00 00 00 00 00 00 10', MALFORMED, 'a 0x15 envelope carries no flag 0x04'),
    ('MORE on a credit', ['4.2.6'], 'A1 15 40 04  00 00 00 07  00 00 00 00 00 00 00 00', MALFORMED, 'a 0x15 envelope carries no flag 0x40'),
    ('the kept bit 0x01 on a chunk', ['4.1', '4.2', '4.2.5'], 'A1 14 01 04  00 00 00 07  00 00 00 00 00 00 00 00',
     MALFORMED, 'a 0x14 envelope carries no flag 0x01'),
    ('PACED on a chunk', ['4.2.5'], 'A1 14 20 04  00 00 00 07  00 00 00 00 00 00 00 00', MALFORMED, 'a 0x14 envelope carries no flag 0x20'),
    ('SUBSCRIPTION on a credit', ['4.2.6'], 'A1 15 10 04  00 00 00 07  00 00 00 00 00 00 00 00', MALFORMED, 'a 0x15 envelope carries no flag 0x10'),
    ('MORE on a result', ['4.2.2'], 'A1 11 40 02  00 00 00 07', MALFORMED, 'a 0x11 envelope carries no flag 0x40'),
] + [
    (f'{flag_name} on a {kind_name}', [row], f'A1 {kind} {flag} 02  00 00 00 03', MALFORMED,
     f'a 0x{kind} envelope carries no flag 0x{flag}')
    for kind, kind_name, row in (('11', 'result', '4.2.2'), ('12', 'failure', '4.2.3'),
                                 ('13', 'notification', '4.2.4'), ('16', 'cancel', '4.2.7'))
    for flag, flag_name in (('10', 'SUBSCRIPTION'), ('20', 'PACED'))
] + [
    ('a credential on a notification', ['4.2.4'], f'A1 13 08 07  00 00 00 03  {OPAQUE_BLOCK}', MALFORMED, 'a 0x13 envelope carries no flag 0x08'),
    ('a destination on a notification', ['4.2.4'], 'A1 13 02 03  00 00 00 03  00 00 00 05', MALFORMED, 'a 0x13 envelope carries no flag 0x02'),
] + [
    (f'a header length of {words} words, not its blocks\'', ['4.3'], f'A1 10 00 {words}  00 00 00 03  00 02 00 01  00 00 00 00', MALFORMED,
     f'a 0x10 header of flags 0x00 is 12 bytes, not {int(words, 16) * 4} of 16')
    for words in ('00', '01', '02', '04')
] + [
    ('a header running past the message', ['4.3'], 'A1 10 00 03  00 00 00 03  00 02', MALFORMED,
     'a 0x10 header of 12 bytes runs past its message of 10'),
    ('a destination running past the message', ['4.3'], 'A1 10 02 04  00 00 00 03  00 02 00 01  00 00', MALFORMED,
     'a 0x10 header of 16 bytes runs past its message of 14'),
    ('a credential header running past the message', ['4.3'], 'A1 10 08 05  00 00 00 03  00 02 00 01  00 02 00 01', MALFORMED,
     'a 0x10 header of 20 bytes runs past its message of 16'),
    ('a destination of 0', ['4.5'], 'A1 10 02 04  00 00 00 03  00 02 00 01  00 00 00 00', MALFORMED, 'a destination id is never 0'),
    ('a procedure of 0', ['4.7'], 'A1 10 00 03  00 00 00 03  00 02 00 00', MALFORMED, 'a procedure id is never 0'),
    # the CREDENTIAL block: a scheme on a kind that does not take it
    ('NONE on a request', ['4.4', '4.4.1'], 'A1 10 08 04  00 00 00 03  00 02 00 01  00 00 00 00',
     MALFORMED, 'a request presents a credential, never NONE'),
    ('a JWT on a result', ['4.4.3'], 'A1 11 08 04  00 00 00 03  00 02 00 01  61  00 00 00', MALFORMED, 'an answer announces OPAQUE or NONE, not JWT'),
    ('a JWT on a failure', ['4.4.3'], 'A1 12 08 04  00 00 00 03  00 02 00 01  61  00 00 00',
     MALFORMED, 'an answer announces OPAQUE or NONE, not JWT'),
    ('ELSEWHERE on a result', ['4.4.4'], 'A1 11 08 03  00 00 00 03  00 03 00 00', MALFORMED, 'an answer announces OPAQUE or NONE, not ELSEWHERE'),
    ('ELSEWHERE on a failure', ['4.4.4'], 'A1 12 08 03  00 00 00 03  00 03 00 00', MALFORMED, 'an answer announces OPAQUE or NONE, not ELSEWHERE'),
    ('the first scheme to come on a result', ['4.4.5'], 'A1 11 08 03  00 00 00 03  00 04 00 00',
     MALFORMED, 'an answer announces OPAQUE or NONE, not scheme 4'),
    ('the last scheme to come on a failure, with bytes', ['4.4.5'], 'A1 12 08 04  00 00 00 03  FF FF 00 02  01 02  00 00',
     MALFORMED, 'an answer announces OPAQUE or NONE, not scheme 65535'),
    # a length that is not its scheme's, each block padded to its word
    ('an opaque token of 16 zero bytes on a request', ['4.4', '4.4.2', '13.2'], f'A1 10 08 08  00 00 00 03  00 02 00 01  00 01 00 10  {ZEROS}',
     MALFORMED, 'an OPAQUE token is never all zero'),
    ('an opaque token of 16 zero bytes on a result', ['4.4.2', '13.2'], f'A1 11 08 07  00 00 00 03  00 01 00 10  {ZEROS}',
     MALFORMED, 'an OPAQUE token is never all zero'),
    ('an opaque token of 15 bytes', ['4.4.2'], header_of(0x10, 0x08, 3, '00 02 00 01', block(OPAQUE, bytes(range(1, 16)))),
     MALFORMED, 'an OPAQUE token is 16 bytes, not 15'),
    ('an opaque token of 17 bytes', ['4.4.2'], header_of(0x10, 0x08, 3, '00 02 00 01', block(OPAQUE, bytes(range(1, 18)))),
     MALFORMED, 'an OPAQUE token is 16 bytes, not 17'),
    ('an opaque token of no byte, on a result', ['4.4.2'], 'A1 11 08 03  00 00 00 03  00 01 00 00', MALFORMED, 'an OPAQUE token is 16 bytes, not 0'),
    ('a JWT of no byte', ['4.4.3'], 'A1 10 08 04  00 00 00 03  00 02 00 01  00 02 00 00', MALFORMED, 'a JWT is 1 byte at least'),
    ('ELSEWHERE with 4 bytes', ['4.4.4'], 'A1 10 08 05  00 00 00 03  00 02 00 01  00 03 00 04  01 02 03 04',
     MALFORMED, 'ELSEWHERE holds no byte, not 4'),
    ('NONE with 4 bytes, on a result', ['4.4.1'], 'A1 11 08 04  00 00 00 03  00 00 00 04  00 00 00 00', MALFORMED, 'NONE holds no byte, not 4'),
    # padding that is not zero
    ('a JWT whose padding is not zero', ['4.4'], 'A1 10 08 05  00 00 00 03  00 02 00 01  00 02 00 01  61  00 00 01',
     MALFORMED, "a credential's padding is zero bytes"),
    ('a scheme to come whose padding is not zero', ['4.4'], 'A1 10 08 06  00 00 00 03  00 02 00 01  00 04 00 05  01 02 03 04 05  80 00 00',
     MALFORMED, "a credential's padding is zero bytes"),
    # two faults of one block, refused with the first in 4.4's order: its scheme, its length, then its padding
    ('an opaque token of 15 bytes whose padding is not zero, refused for its length', ['4.4', '7.6'],
     header_of(0x10, 0x08, 3, '00 02 00 01', '00 01 00 0F', hexadecimal(bytes(range(1, 16))), 'FF'),
     MALFORMED, 'an OPAQUE token is 16 bytes, not 15'),
    ('NONE of 1 byte on a request, whose padding is not zero, refused for its scheme', ['4.4', '7.6'],
     header_of(0x10, 0x08, 3, '00 02 00 01', '00 00 00 01', '01', 'FF FF FF'),
     MALFORMED, 'a request presents a credential, never NONE'),
    # a block past the header's length, which counts it to the end of its padding exactly
    ('CREDENTIAL on a request whose message ends before its block', ['4.3'], 'A1 10 08 03  00 00 00 03  00 02 00 01',
     MALFORMED, "a 0x10 header of flags 0x08 holds its credential's head: 16 bytes at least, not 12"),
    ("a block whose head the header's length does not hold, though the message does", ['4.3'],
     'A1 10 08 03  00 00 00 03  00 02 00 01 | 00 03 00 00',
     MALFORMED, "a 0x10 header of flags 0x08 holds its credential's head: 16 bytes at least, not 12"),
    ("a JWT running past the header's length and the message", ['4.3', '4.4'], 'A1 10 08 06  00 00 00 03  00 02 00 01  00 02 00 64  61 62 63 64  65 66 67 68',
     MALFORMED, 'a 0x10 header of flags 0x08 is 116 bytes, not 24 of 24'),
    ("a JWT running past the header's length, within the message", ['4.3', '4.4'],
     parted(header_of(0x10, 0x08, 3, '00 02 00 01', block(JWT, b'abcdefghijklmnopqrstuvwxyz012345'), words=6), 24),
     MALFORMED, 'a 0x10 header of flags 0x08 is 48 bytes, not 24 of 48'),
    ('a JWT past the 1,020 bytes a header holds', ['4.3', '4.4'],
     parted(header_of(0x10, 0x08, 3, '00 02 00 01', block(JWT, jws_of(MOST_JWT + 1).encode('ascii')), words=0xFF), 1020),
     MALFORMED, 'a 0x10 header of flags 0x08 is 1024 bytes, not 1020 of 1024'),
    ("a header a word longer than its block's padded end", ['4.3'],
     'A1 10 08 06  00 00 00 03  00 02 00 01  00 02 00 01  61  00 00 00  00 00 00 00',
     MALFORMED, 'a 0x10 header of flags 0x08 is 20 bytes, not 24 of 24'),
    ('a block whose stated length leaves byte 3 a word short', ['4.3'],
     'A1 10 08 05  00 00 00 03  00 02 00 01  00 02 00 05  61 62 63 64 | 65 00 00 00',
     MALFORMED, 'a 0x10 header of flags 0x08 is 24 bytes, not 20 of 24'),
    ('an announcement whose header is a word short of its block', ['4.3', '4.4.2'],
     parted(f'A1 11 08 06  00 00 00 03  {OPAQUE_BLOCK}', 24), MALFORMED, 'a 0x11 header of flags 0x08 is 28 bytes, not 24 of 28'),
]

envelopes = [
    ('a request, 14 bytes for 3/2/1 and "hi"', ['6.1'], f'A1 10 00 03  00 00 00 03  00 02 00 01 | {text("hi")}',
     {'kind': 16, 'header': {'callId': 3, 'kind': 16, 'procedureId': 1, 'serviceId': 2}, 'payload': text('hi')}),
    ('a result', ['6.1'], 'A1 11 00 02  00 00 00 03 | 01 02',
     {'kind': 17, 'header': {'callId': 3, 'kind': 17}, 'payload': '01 02'}),
    ('a notification with no payload', ['6.1'], 'A1 13 00 02  00 00 00 0D',
     {'kind': 19, 'header': {'callId': 13, 'kind': 19}, 'payload': ''}),
    ('a cancel, nothing after its header', ['6.4'], 'A1 16 00 02  00 00 00 05',
     {'kind': 22, 'header': {'callId': 5, 'kind': 22}}),
    ('a protocol failure, its record after the header', ['6.2', '7.1'],
     f'A1 12 00 02  00 00 00 03 | 00 13 00 00  {text("no procedure 1 in service 2")}',
     {'kind': 18, 'header': {'callId': 3, 'kind': 18},
      'failure': {'code': 19, 'detail': 'no procedure 1 in service 2', 'relays': 0, 'scope': 0}}),
    ('an application failure', ['6.2', '7.2'], f'A1 12 00 02  00 00 00 03 | 00 15 00 01  {text("out of range")}',
     {'kind': 18, 'header': {'callId': 3, 'kind': 18},
      'failure': {'code': 21, 'detail': 'out of range', 'relays': 0, 'scope': 1}}),
    ('the smallest failure, 12 bytes', ['6.2', '7.1'], 'A1 12 00 02  00 00 00 03 | 00 13 00 00',
     {'kind': 18, 'header': {'callId': 3, 'kind': 18}, 'failure': {'code': 19, 'detail': '', 'relays': 0, 'scope': 0}}),
    ('a request opening a transfer, its payload the first bytes', ['4.6', '6.1'],
     'A1 10 04 05  00 00 00 03  00 02 00 01  00 00 00 00 02 80 00 00 | 01',
     {'kind': 16, 'header': {'callId': 3, 'kind': 16, 'procedureId': 1, 'serviceId': 2, 'total': 41943040}, 'payload': '01'}),
    ('a result opening a transfer of nothing', ['4.6', '6.1'], 'A1 11 04 04  00 00 00 02  00 00 00 00 00 00 00 00',
     {'kind': 17, 'header': {'callId': 2, 'kind': 17, 'total': 0}, 'payload': ''}),
    ('a request presenting a JWT, its payload after the padding', ['4.4.3', '6.1'],
     f'A1 10 08 05  00 00 00 03  00 02 00 01  00 02 00 01  61  00 00 00 | {text("hi")}',
     {'kind': 16, 'header': {'callId': 3, 'credential': {'scheme': 'JWT', 'token': 'a'}, 'kind': 16, 'procedureId': 1, 'serviceId': 2},
      'payload': text('hi')}),
    ('a failure announcing that its session ended, its record after the block', ['4.4.1', '6.2'],
     f'A1 12 08 03  00 00 00 03  00 00 00 00 | 00 20 00 00  {text("no session")}',
     {'kind': 18, 'header': {'callId': 3, 'credential': ENDED, 'kind': 18},
      'failure': {'code': 32, 'detail': 'no session', 'relays': 0, 'scope': 0}}),
    ('a chunk with more to come', ['4.9', '6.3'], 'A1 14 40 04  00 00 00 07  00 00 00 00 00 00 00 05 | 01 02 03',
     {'kind': 20, 'header': {'callId': 7, 'isLast': False, 'kind': 20, 'offset': 5}, 'payload': '01 02 03'}),
    ('a credit, nothing after its header', ['6.4'], 'A1 15 00 04  00 00 00 07  00 00 00 00 00 00 00 0A',
     {'kind': 21, 'header': {'callId': 7, 'creditEnd': 10, 'kind': 21}}),
    # 12.2: a reader holds a request and a result to chunkBytes, and any other envelope to
    # maximumEnvelopeBytes, a chunk to chunkBytes within its transfer alone; each a byte past it here
    ('a chunk past chunkBytes reads, held to it within its transfer', ['12.2', '12.2.2', '12.6.1'],
     'A1 14 40 04  00 00 00 07  00 00 00 00 00 00 00 2C | 68 69',
     {'kind': 20, 'header': {'callId': 7, 'isLast': False, 'kind': 20, 'offset': 44}, 'payload': '68 69'}, 17),
    ('a notification past chunkBytes reads', ['12.2'], 'A1 13 00 02  00 00 00 04 | 68 69',
     {'kind': 19, 'header': {'callId': 4, 'kind': 19}, 'payload': '68 69'}, 9),
    ('a failure past chunkBytes reads', ['12.2'], 'A1 12 00 02  00 00 00 05 | 00 13 00 00',
     {'kind': 18, 'header': {'callId': 5, 'kind': 18}, 'failure': {'code': 19, 'detail': '', 'relays': 0, 'scope': 0}}, 11),
]

envelope_refusals = [
    ('a cancel with a byte after its header', ['6.4'], 'A1 16 00 02  00 00 00 05 | 00', None, None, MALFORMED,
     'a cancel carries no payload, not 1 byte'),
    ('a chunk without a byte', ['6.3'], 'A1 14 00 04  00 00 00 07  00 00 00 00 00 00 00 00', None, None, MALFORMED,
     'a chunk carries one byte at least'),
    ('a credit with a byte after its header', ['6.4'], 'A1 15 00 04  00 00 00 07  00 00 00 00 00 00 00 08 | 01', None, None, MALFORMED,
     'a credit carries no payload, not 1 byte'),
    # the bound on a whole envelope, checked once its first byte says it is one, before its layout; a
    # vector that fails two checks cites 5.1's order
    ('an envelope past its bound', ['5.1.2', '12.2.1'], f'A1 10 00 03  00 00 00 03  00 02 00 01 | {text("hi")}', 13, None,
     ENVELOPE_TOO_LARGE, 'an envelope is 13 bytes at most, not 14'),
    ('a layout to come past the bound, its length checked first', ['5.1', '5.1.2'], f'A2 10 00 03  00 00 00 03  00 02 00 01 | {text("hi")}', 13,
     None, ENVELOPE_TOO_LARGE, None),
    ('7 bytes past a bound of 4, short of a prefix first', ['5.1', '5.1.1'], 'A1 10 00 03  00 00 00', 4, None, MALFORMED, None),
    ('a first byte no layout is, past the bound', ['5.1', '5.1.1'], f'B0 10 00 03  00 00 00 03  00 02 00 01 | {text("hi")}', 13, None,
     MALFORMED, None),
    # 12.2: a request and a result, whole or an opening, held to chunkBytes by the kind byte 1 names,
    # whatever their layout; the detail names the kind whenever chunkBytes held it, even a chunkBytes
    # as large as the envelope's bound
    ('a request past chunkBytes', ['5.1.2', '12.2', '12.2.2'], f'A1 10 00 03  00 00 00 03  00 02 00 01 | {text("hi")}', None, 13,
     ENVELOPE_TOO_LARGE, 'a request is 13 bytes at most, not 14'),
    ("a request's opening past chunkBytes", ['5.1.2', '12.2', '12.2.2'],
     'A1 10 04 05  00 00 00 03  00 02 00 01  00 00 00 00 00 00 01 00 | 68', None, 20, ENVELOPE_TOO_LARGE,
     'a request is 20 bytes at most, not 21'),
    ('a result past chunkBytes', ['5.1.2', '12.2', '12.2.2'], 'A1 11 00 02  00 00 00 04 | 68 69 6A 6B 6C 6D', None, 13, ENVELOPE_TOO_LARGE,
     'a result is 13 bytes at most, not 14'),
    ("a result's opening past chunkBytes", ['5.1.2', '12.2', '12.2.2'], 'A1 11 04 04  00 00 00 04  00 00 00 00 00 00 01 00 | 68', None, 16,
     ENVELOPE_TOO_LARGE, 'a result is 16 bytes at most, not 17'),
    ("a request of a layout to come past chunkBytes, its kind's bound checked before its layout", ['5.1', '5.1.2', '12.2'],
     f'A2 10 00 03  00 00 00 03  00 02 00 01 | {text("hi")}', None, 13, ENVELOPE_TOO_LARGE, 'a request is 13 bytes at most, not 14'),
    ("a request past a chunkBytes as large as the envelope's bound names a request", ['5.1.2', '12.2'],
     f'A1 10 00 03  00 00 00 03  00 02 00 01 | {text("hi")}', 13, 13, ENVELOPE_TOO_LARGE, 'a request is 13 bytes at most, not 14'),
]

failures = [
    ('the relays as they came, and no detail as empty', ['7.1', '7.5'], '00 12 03 00', None, {'code': 18, 'detail': '', 'relays': 3, 'scope': 0}),
    ('the last code, of the application', ['7.2'], 'FF FF 00 01', None, {'code': 65535, 'detail': '', 'relays': 0, 'scope': 1}),
    ('a detail cut at 5 bytes, back to the start of the character cut', ['7.3'], f'00 13 00 00  {text("abcdéf")}', 5,
     {'code': 19, 'detail': 'abcd', 'relays': 0, 'scope': 0}),
    ('a detail cut at 3 bytes, on a character boundary', ['7.3'], f'00 13 00 00  {text("abcdéf")}', 3,
     {'code': 19, 'detail': 'abc', 'relays': 0, 'scope': 0}),
    # the cut steps back over one character at most, to a lead byte three bytes back at most whose
    # sequence crosses it; a cut that falls on a stray continuation byte stays where it fell
    ('a stray continuation byte at the cut, the character before it kept whole', ['7.3'], '00 13 00 00  E2 82 AC 80 61', 3,
     {'code': 19, 'detail': '€', 'relays': 0, 'scope': 0}),
    ('continuation bytes past three before the cut, read as U+FFFD each, the cut kept', ['7.3'], '00 13 00 00  61 80 80 80 80 80', 5,
     {'code': 19, 'detail': 'a����', 'relays': 0, 'scope': 0}),
    ('a leading U+FEFF kept', ['7.3'], '00 13 00 00  EF BB BF 61', None, {'code': 19, 'detail': '\ufeffa', 'relays': 0, 'scope': 0}),
    ('a byte that is not UTF-8, read as U+FFFD', ['7.3'], '00 13 00 00  61 FF', None, {'code': 19, 'detail': 'a\ufffd', 'relays': 0, 'scope': 0}),
    # the maximal subparts of the WHATWG decoder: one U+FFFD for each run that could have begun a character
    ('a detail ending inside a character, one U+FFFD', ['7.3'], '00 13 00 00  61 E2 82', None,
     {'code': 19, 'detail': 'a\ufffd', 'relays': 0, 'scope': 0}),
    ('a character cut short by another, one U+FFFD before it', ['7.3'], '00 13 00 00  F0 9F 98 41', None,
     {'code': 19, 'detail': '\ufffdA', 'relays': 0, 'scope': 0}),
    ('a surrogate spelled in UTF-8, one U+FFFD a byte', ['7.3'], '00 13 00 00  ED A0 80', None,
     {'code': 19, 'detail': '\ufffd\ufffd\ufffd', 'relays': 0, 'scope': 0}),
]

failure_refusals = [
    ('no byte at all', ['7.1', '7.2'], '', "a failure's record is 4 bytes at least, not 0"),
    ('3 bytes, fewer than a record', ['7.1', '7.2'], '00 13 00', "a failure's record is 4 bytes at least, not 3"),
    ('a code of 0', ['7.2'], '00 00 00 00', "a failure's code is never 0"),
    ('the flag 0x02', ['7.2'], '00 13 00 02', "a failure's record carries no flag 0x02"),
    ('the flag 0x04', ['7.2'], '00 13 00 04', "a failure's record carries no flag 0x04"),
    ('the flag 0x80', ['7.2'], '00 13 00 80', "a failure's record carries no flag 0x80"),
    ('the flags 0x03', ['7.2'], '00 13 00 03', "a failure's record carries no flag 0x02"),
]

# a failure's detail as 7.7 writes it into its error's message, each in an application failure 7's record
escaped_details = [
    ('the five controls JSON writes short, escaped short', '\b\t\n\f\r'),
    ('the rest of C0, as \\u and four lower-case digits', '\x00\x01\x1b\x1f'),
    ('DEL and C1, as \\u and four lower-case digits', '\x7f\x80\x85\x9f'),
    ('the line and paragraph separators, escaped', '  '),
    # the vector under test
    # nosemgrep: generic.unicode.security.bidi.contains-bidirectional-characters
    ("UAX #9's explicit formatting characters, escaped", '‪‫‬‭‮⁦⁧⁨⁩'),
    ('a forged report line, kept on one line',
     'late\nFORGED;ip=10.9.8.7: local server protocol failure 33 ACCESS_DENIED: forged line\r\x1b[2K\x1b[31mred\x1b[0m'
     # nosemgrep: generic.unicode.security.bidi.contains-bidirectional-characters
     ' ‮evil'),
    # 18.6's example
    ("a PAYLOAD_INVALID detail's lines, joined by an escaped line feed, their quotation marks escaped",
     '{"bounds":{"lte":10},"fieldPath":"from","message":"must be less than or equal to 10","ruleId":"int32.lte"}\n'
     '{"more":0}'),
    ('a quotation mark and a backslash, escaped as JSON writes them', 'a\\b"c'),
    ('a text that reads as escaped, escaped again so that it reads back', '\\u001b[31m\\n'),
    ('the neighbours of each range, and the implicit marks, as they are',
     ' ~\xa0‧ ⁥⁪‎‏؜\xe9�\U0001f600'),
]

# ! the escaped detail is a JSON string's body: between quotation marks, a JSON reader reads the detail back
for _, detail in escaped_details:
    assert json.loads(f'"{escaped(detail)}"') == detail, detail


# ── A transport's path (section 15.40) ──────────────────────────────────────────────────────────

# a transport's pathname and the path 15.40 writes of it, written once by the URL Standard's pathname setter,
# Node's, then each `[`, `]`, `|` and `%` that opens no escape percent-encoded, and kept here
pathnames = [
    ('an empty pathname, written as the root', '', '/'),
    ('the root', '/', '/'),
    ('a segment with no slash before it, which one starts', 'bead', '/bead'),
    ('a segment after its slash', '/bead', '/bead'),
    ('a space, percent-encoded', 'bead path', '/bead%20path'),
    ('a space after a first slash, percent-encoded', '/bead path', '/bead%20path'),
    ('two spaces, each percent-encoded', 'bead  path', '/bead%20%20path'),
    ('a leading space, path data', ' bead path', '/%20bead%20path'),
    ('a trailing space, path data', 'bead path ', '/bead%20path%20'),
    ('the escape of a space, kept as given', 'bead%20path', '/bead%20path'),
    ('the escape of a percent sign, kept as given and never decoded', 'bead%2520path', '/bead%2520path'),
    ('the escape of an unreserved letter, kept as given', 'bead%41path', '/bead%41path'),
    ('an escape in lower case, kept as given', 'bead%7epath', '/bead%7epath'),
    ('a percent sign before no hex digits, percent-encoded', 'bead%zzpath', '/bead%25zzpath'),
    ('a final percent sign, percent-encoded', 'bead%', '/bead%25'),
    ('a percent sign before one hex digit alone, percent-encoded', 'a%2', '/a%252'),
    ('a percent sign before one hex digit and a letter past f, percent-encoded', 'a%fg', '/a%25fg'),
    ('a percent sign before two full-width digits, percent-encoded, which are no hex digits', 'a%２５', '/a%25%EF%BC%92%EF%BC%95'),
    ('a percent sign before a square bracket, each percent-encoded', 'a%[41', '/a%25%5B41'),
    ('a percent sign before an escape, percent-encoded, the escape kept as given', 'a%%41', '/a%25%41'),
    ('a percent sign whose second hex digit is past a slash, percent-encoded', 'a%2/5', '/a%252/5'),
    ('a tab inside an escape, removed before the escape is read', 'a%\t41', '/a%41'),
    ('a quotation mark, percent-encoded', 'bead"path', '/bead%22path'),
    ('angle brackets, percent-encoded', 'bead<path>', '/bead%3Cpath%3E'),
    ('a grave accent, percent-encoded', 'bead`path', '/bead%60path'),
    ('a circumflex accent, percent-encoded', 'bead^path', '/bead%5Epath'),
    ('curly brackets, percent-encoded', 'bead{path}', '/bead%7Bpath%7D'),
    ('a vertical line, written %7C as a Chromium page writes it', 'bead|path', '/bead%7Cpath'),
    ('a vertical line between two letters, written %7C', 'a|b', '/a%7Cb'),
    ('a vertical line alone, written %7C after the slash put first', '|', '/%7C'),
    ('a vertical line as a whole segment, written %7C', 'a/|', '/a/%7C'),
    ('a letter and a vertical line, which a special URL reads as no drive letter, written %7C', 'C|/b', '/C%7C/b'),
    ('the escape of a vertical line, kept as given', 'bead%7cpath', '/bead%7cpath'),
    ('square brackets, percent-encoded', 'bead[path]', '/bead%5Bpath%5D'),
    ('the escapes of square brackets, kept as given', 'bead%5Bpath%5d', '/bead%5Bpath%5d'),
    ('a C0 control, percent-encoded', 'bead\x01path', '/bead%01path'),
    ('the last C0 control, percent-encoded in upper case', 'bead\x1fpath', '/bead%1Fpath'),
    ('DEL, percent-encoded', 'bead\x7fpath', '/bead%7Fpath'),
    ('the escape of a percent sign before 00, kept as given, which holds no %00', 'bead%2500path', '/bead%2500path'),
    ('a final C0 control, percent-encoded', 'bead\x01', '/bead%01'),
    ('a final DEL, percent-encoded', 'bead\x7f', '/bead%7F'),
    ('a final C0 control and a final space, each percent-encoded', 'bead\x01 ', '/bead%01%20'),
    ('a tab, removed', 'bead\tpath', '/beadpath'),
    ('a line feed, removed', 'bead\npath', '/beadpath'),
    ('a carriage return, removed', 'bead\rpath', '/beadpath'),
    ('a leading tab, removed', '\tbead', '/bead'),
    ('a final CR LF, removed', 'bead\r\n', '/bead'),
    ('a question mark, path data, percent-encoded', 'bead?path', '/bead%3Fpath'),
    ('a number sign, path data, percent-encoded', 'bead#path', '/bead%23path'),
    ('a code point past ~, its UTF-8 octets percent-encoded', 'beadépath', '/bead%C3%A9path'),
    ('a code point past the Basic Multilingual Plane, its four UTF-8 octets percent-encoded', 'bead😀path', '/bead%F0%9F%98%80path'),
    ('a no-break space, its UTF-8 octets percent-encoded', 'bead\xa0path', '/bead%C2%A0path'),
    ('a backslash, read as a slash', 'bead\\path', '/bead/path'),
    ('a first backslash, which starts the path', '\\bead', '/bead'),
    ('a double-dot segment, resolved', 'a/../bead', '/bead'),
    ('a first single-dot segment, resolved', './bead', '/bead'),
    ('a double-dot segment spelled %2e%2e, resolved', 'a/%2e%2e/bead', '/bead'),
    ('a double-dot segment spelled .%2E, resolved', 'a/.%2E/bead', '/bead'),
    ('a final single-dot segment, which leaves a final slash', 'bead/.', '/bead/'),
    ('a final double-dot segment, which leaves a final slash', 'bead/..', '/'),
    ('a single-dot segment between two, resolved', 'a/./b', '/a/b'),
    ('two first slashes, the second kept as an empty segment', '//bead', '//bead'),
    ('a final slash, kept', 'bead/', '/bead/'),
    ('the sub-delimiters, a colon and a commercial at, kept', "bead!$&'()*+,;=:@x", "/bead!$&'()*+,;=:@x"),
    ('a tab inside a double-dot segment, removed before the segment is read', 'a/.\t./b', '/b'),
    ('a tab inside a %2e, removed before the segment is read', 'a/%2\te/b', '/a/b'),
    ('three dots, a segment of its own', 'a/.../b', '/a/.../b'),
    ('a double-dot segment spelled %2e., resolved', 'a/%2e./b', '/b'),
    ('a single-dot segment spelled %2e, resolved', 'a/%2e/b', '/a/b'),
    ('a double-dot segment above the root, dropped', '../b', '/b'),
    ('a double-dot segment at the root, which leaves the root', '/..', '/'),
    ('a NUL that a double-dot segment removes, gone from the path', '\x00/..', '/'),
    ('the escape of NUL in a segment that a double-dot segment removes, gone from the path', 'a/%00/..', '/a/'),
]

# a pathname whose written path holds %00, which every side refuses (15.40)
pathname_refusals = [
    ('a NUL, written %00', 'bead\x00path'),
    ('the escape of NUL, kept as given', 'bead%00path'),
    ('the escape of NUL alone', '%00'),
    ('the escape of NUL in a segment that a later double-dot segment leaves', 'bead/%00/a/..'),
]

# ! a written path holds %00 exactly where its pathname is refused
assert not [given for _, given, path in pathnames if '%00' in path]

# RFC 3986 §3.3's path and §3.4's query, what every written target holds and nothing else
PCHAR = r"(?:[A-Za-z0-9\-._~!$&'()*+,;=:@]|%[0-9A-Fa-f]{2})"
WRITTEN_PATH = re.compile(rf'(?:/{PCHAR}*)+')
WRITTEN_TARGET = re.compile(rf'(?:/{PCHAR}*)+(?:\?(?:{PCHAR}|[/?])*)?')

assert all(WRITTEN_PATH.fullmatch(path) for _, _, path in pathnames)

# ── The target of a broker's WebSocket (section 15.26) ──────────────────────────────────────────

# a broker's URL and the target its link's upgrade asks
broker_targets = [
    ('a URL with no path, its target the root', 'ws://broker.test', '/'),
    ('a path and a query, as they are', 'ws://broker.test/mqtt?token=x', '/mqtt?token=x'),
    ('a path past an IPv6 address and its port', 'wss://[::1]:8443/mqtt?token=x', '/mqtt?token=x'),
    ('two first slashes, the second kept as an empty segment', 'ws://broker.test//mqtt', '//mqtt'),
    ('a query with no path before it, put after the root', 'ws://broker.test?token=x', '/?token=x'),
    ('an empty query, its question mark kept', 'ws://broker.test/mqtt?', '/mqtt?'),
    ('a fragment, left out, a question mark in it no query', 'ws://broker.test/mqtt#f?token=x', '/mqtt'),
    ('a fragment that holds a number sign, left out from the first', 'ws://broker.test/mqtt#a#b', '/mqtt'),
    ('a fragment past a query, left out', 'ws://broker.test/mqtt?token=x#f', '/mqtt?token=x'),
    ('an empty query before a fragment, its question mark kept', 'ws://broker.test/mqtt?#f', '/mqtt?'),
    ('square brackets and a vertical line, percent-encoded in a path and in a query', 'ws://broker.test/[a]|?[b]|', '/%5Ba%5D%7C?%5Bb%5D%7C'),
    ('a circumflex accent, a grave accent and curly brackets, percent-encoded in a path and in a query', 'ws://broker.test/^`{}?^`{}', '/%5E%60%7B%7D?%5E%60%7B%7D'),
    ('a quotation mark, angle brackets and a space, percent-encoded in a path and in a query', 'ws://broker.test/"< >?"< >', '/%22%3C%20%3E?%22%3C%20%3E'),
    ('an apostrophe, kept in a path and percent-encoded in a query', "ws://broker.test/a'b?a'b", "/a'b?a%27b"),
    ('the other sub-delimiters, a colon and a commercial at, kept', 'ws://broker.test/!$&()*+,;=:@?!$&()*+,;=:@', '/!$&()*+,;=:@?!$&()*+,;=:@'),
    ('a slash and a question mark in a query, kept', 'ws://broker.test/mqtt?a/b?c', '/mqtt?a/b?c'),
    ('a code point past ~, its UTF-8 octets percent-encoded in a path and in a query', 'ws://broker.test/é?😀', '/%C3%A9?%F0%9F%98%80'),
    ('C0 controls and DEL, percent-encoded in a path and in a query', 'ws://broker.test/\x01a\x7f?\x1fb\x7f', '/%01a%7F?%1Fb%7F'),
    ('escapes, kept as given in a path and in a query', 'ws://broker.test/a%2fb/%41?t=%7e%2D%41%2f%5b', '/a%2fb/%41?t=%7e%2D%41%2f%5b'),
    ('percent signs that open no escape, percent-encoded in a path and in a query', 'ws://broker.test/a%zz/b%?t=%zz%', '/a%25zz/b%25?t=%25zz%25'),
    ('a percent sign before one hex digit and one before two full-width digits, percent-encoded in a query', 'ws://broker.test/?a%2&b%２５', '/?a%252&b%25%EF%BC%92%EF%BC%95'),
    ('a percent sign whose second hex digit is past the question mark, percent-encoded', 'ws://broker.test/a%2?5', '/a%252?5'),
    ('dot segments, resolved in a path and kept in a query', 'ws://broker.test/a/../b/./c/%2e%2e/d?x=/../y', '/b/d?x=/../y'),
    ('the escape of NUL, kept as given in a path and in a query', 'ws://broker.test/a%00b?%00', '/a%00b?%00'),
    ('a NUL, percent-encoded in a path and in a query', 'ws://broker.test/a\x00b?a\x00b', '/a%00b?a%00b'),
    ('tabs and line breaks, removed before an escape or a segment is read', 'ws://broker.test/a/.\t./%4\r1?%4\n1', '/%41?%41'),
    ('the C0 controls and spaces at either end of its URL, set aside', ' \x01ws://broker.test/a?b \x1f', '/a?b'),
]

assert all(WRITTEN_TARGET.fullmatch(target) for _, _, target in broker_targets)


# ── A connect's target (sections 13.4 and 15.15) ────────────────────────────────────────────────

# the rows of docs/support.md a connect's target crosses
PORT_ROW = 'A port outside 1 to 65,535, or not a whole number'
IDNA_ROW = "A host's IDNA reading"

subprotocol_lists = [
    ('no subprotocol', [], True),
    ('one token', ['echo'], True),
    ('two tokens, in the order given', ['v2.echo', 'echo'], True),
    ('a token of every mark a token holds', ["!#$%&'*+-.^_`|~"], True),
    ('an empty subprotocol', [''], False),
    ('a subprotocol that holds a space', ['a b'], False),
    ('a subprotocol that holds a comma', ['a,b'], False),
    ('a subprotocol that holds a slash', ['a/b'], False),
    ('a subprotocol past ASCII', ['é'], False),
    ('a subprotocol that holds a line break', ['a\r\nb'], False),
    ('two equal subprotocols', ['a', 'a'], False),
    ('two subprotocols that part on case alone', ['a', 'A'], False),
    ('a list whose last subprotocol alone is no token', ['a', 'b c'], False),
]

# what the URL parser reads around a host, where the host parser refuses it: no host read holds one
AROUND_A_HOST = '\t\n\r/?#\\@'

# a host name, which every client holds the host it read to (13.4): an IPv6 address in brackets,
# or labels of letters, digits, `-` and `_`, 1 to 63 octets, no `-` at either end, in at most
# 253 octets without the final dot; a label in xn-- decodes to one with no `-` at either end.
# UTS #46's statuses, which the players hold, are not checked here
HOST_LABEL = re.compile(r'[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?', re.ASCII | re.IGNORECASE)


def is_host_name(read):
    """Whether a host read is a host name, UTS #46's statuses aside."""
    if read.startswith('['):
        return True
    body = read[:-1] if read.endswith('.') else read
    labels = body.split('.')
    if not 0 < len(body) <= 253 or not all(HOST_LABEL.fullmatch(label) for label in labels):
        return False
    for label in labels:
        if label.lower().startswith('xn--'):
            try:
                decoded = label[4:].encode('ascii').decode('punycode')
            except UnicodeError:
                return False
            if decoded.startswith('-') or decoded.endswith('-'):
                return False
    return True


def punycode_of(domain):
    """A domain as UTS #46 writes it for a name already mapped: each label outside ASCII as xn-- and
    its Punycode (RFC 3492), the rest as given."""
    return '.'.join(label if label.isascii() else 'xn--' + label.encode('punycode').decode('ascii')
                    for label in domain.split('.'))


# a connect's host and port, the host as its URL writes it, IPv6 in brackets, and whether 13.4 judges
# it on the loopback without TLS and connects it by its localhost name; port 8080 unless given
connect_targets = [
    ('localhost, read as given', ['13.4.1'], 'localhost', 8080, 'localhost', True, True),
    ('localhost in upper case, read in lower case', ['13.4.1'], 'LOCALHOST', 8080, 'localhost', True, True),
    ('a name under .localhost', ['13.4.1'], 'dev.localhost', 8080, 'dev.localhost', True, True),
    ('127.1, read as 127.0.0.1', ['13.4.1'], '127.1', 8080, '127.0.0.1', True, False),
    ('127.0.0.1 with a final dot, read as 127.0.0.1', ['13.4.1'], '127.0.0.1.', 8080, '127.0.0.1', True, False),
    ('an IPv4 address with a hexadecimal part, read as 127.0.0.1', ['13.4.1'], '0x7f.1', 8080, '127.0.0.1', True,
     False),
    ('a percent-escaped letter, decoded to localhost', ['13.4.1'], '%6Cocalhost', 8080, 'localhost', True, True),
    ('the IPv6 loopback without brackets, read in brackets', ['13.4.1'], '::1', 8080, '[::1]', True, False),
    ('the IPv6 loopback in brackets', ['13.4.1'], '[::1]', 8080, '[::1]', True, False),
    ('the IPv6 loopback written whole, read compressed', ['13.4.1'], '[0:0:0:0:0:0:0:1]', 8080, '[::1]', True, False),
    ('the IPv6 address that maps 127.0.0.1, off the loopback', ['13.4.1'], '[::ffff:7f00:1]', 8080, '[::ffff:7f00:1]',
     False, False),
    ('localhost with a final dot, kept and off the loopback', ['13.4.1'], 'localhost.', 8080, 'localhost.', False,
     False),
    ('a name under .localhost with a final dot, kept and off the loopback', ['13.4.1'], 'dev.localhost.', 8080,
     'dev.localhost.', False, False),
    ('a name off the machine', ['13.4.1'], 'evil.example', 8080, 'evil.example', False, False),
    ('a label in xn-- in upper case, read in lower case as UTS #46 maps it', ['13.4.1'], 'XN--LS8H.LOCALHOST', 8080,
     'xn--ls8h.localhost', True, True),
    ('localhost in fullwidth letters, mapped to localhost', ['13.4.1'],
     'ｌｏｃａｌｈｏｓｔ', 8080, 'localhost', True, True),
    ('a label outside ASCII under .localhost, written in Punycode', ['13.4.1'], 'bücher.localhost', 8080,
     'xn--bcher-kva.localhost', True, True),
    ('port 1, the lowest', ['15.15'], 'localhost', 1, 'localhost', True, True),
    ('port 65535, the highest', ['15.15'], 'localhost', 65535, 'localhost', True, True),
    ('an underscore that opens a label, kept', ['13.4.1'], '_a.localhost', 8080, '_a.localhost', True, True),
    ('a label of 63 octets, the longest', ['13.4.1'], 'a' * 63 + '.localhost', 8080, 'a' * 63 + '.localhost', True,
     True),
    ('a name of 253 octets, the longest', ['13.4.1'], 'a.' * 122 + 'localhost', 8080, 'a.' * 122 + 'localhost', True,
     True),
    # a final dot leaves the loopback (13.4)
    ('a name of 253 octets and a final dot, the longest with one', ['13.4.1'], 'a.' * 122 + 'localhost.', 8080,
     'a.' * 122 + 'localhost.', False, False),
]

# the TLS server name a client sends for a host read, and checks its certificate against (13.4,
# 15.39): none for an address, else the domain without its final dot (RFC 6066 §3)
def tls_server_name_of(read):
    """The TLS server name of a host read, None for an IP address."""
    if read.startswith('[') or ':' in read or re.fullmatch(r'\d+\.\d+\.\d+\.\d+', read):
        return None
    return read[:-1] if read.endswith('.') else read


def connect_target(name, clauses, host, port, read, loopback, localhost_name):
    """An entry of connectTargets."""
    return {'name': name, 'clauses': clauses, 'host': host, 'port': port, 'read': read, 'loopback': loopback,
            'localhostName': localhost_name, 'tlsServerName': tls_server_name_of(read)}


# a host the host parser fails on, which every transport client refuses at its connect
connect_target_refusals = [
    ('a name followed by a path', 'dev.localhost/x'),
    ('a name followed by a query', 'dev.localhost?x'),
    ('a name followed by a fragment', 'dev.localhost#x'),
    ('a name followed by a backslash', 'dev.localhost\\x'),
    ('a tab inside a name', 'local\thost'),
    ('localhost followed by a path', 'localhost/x'),
    ('127.0.0.1 followed by a path', '127.0.0.1/x'),
    ('user information before localhost', 'a@localhost'),
    ('localhost as user information before a name off the machine', 'localhost@evil.example'),
    ('a name off the machine followed by a path', 'evil.example/x'),
    ('the IPv6 loopback followed by a port', '[::1]:80'),
    ('a space inside a name', 'x y'),
    ('a name whose last label is a number and no IPv4 address', 'foo.123'),
    ('user information before 127.0.0.1', 'user@127.0.0.1'),
    ('user information with a password before 127.0.0.1', 'user:pw@127.0.0.1'),
    ('a percent-escaped space inside a label', 'x%20.localhost'),
    ('a percent-escaped slash after a name', 'dev.localhost%2Fx'),
    ('localhost followed by a port, read as an IPv6 address', 'localhost:80'),
    ('the IPv6 loopback followed by a colon', '[::1]:'),
    ('the IPv6 loopback without its closing bracket', '[::1'),
    ('a line feed inside a name', 'local\nhost'),
    ('a carriage return inside a name', 'local\rhost'),
    ('the empty host', ''),
    ('localhost followed by a space', 'localhost '),
    ('an IPv6 address with a zone', 'fe80::1%25eth0'),
]

# a host the host parser reads and a host name refuses (13.4), refused at the connect by every side:
# the sixteen printable ASCII marks the URL Standard keeps in a domain and a host name leaves out,
# an empty label, and the grammar's edges
connect_target_host_name_refusals = [
    ('an empty label under .localhost', 'a..localhost'),
    ('an exclamation mark in a label under .localhost', 'a!b.localhost'),
    ('a quotation mark in a label under .localhost', 'a"b.localhost'),
    ('a dollar sign in a label under .localhost', 'a$b.localhost'),
    ('an ampersand in a label under .localhost', 'a&b.localhost'),
    ("an apostrophe in a label under .localhost", "a'b.localhost"),
    ('a left parenthesis in a label under .localhost', 'a(b.localhost'),
    ('a right parenthesis in a label under .localhost', 'a)b.localhost'),
    ('an asterisk in a label under .localhost', 'a*b.localhost'),
    ('a plus sign in a label under .localhost', 'a+b.localhost'),
    ('a comma in a label under .localhost', 'a,b.localhost'),
    ('a semicolon in a label under .localhost', 'a;b.localhost'),
    ('an equals sign in a label under .localhost', 'a=b.localhost'),
    ('a grave accent in a label under .localhost', 'a`b.localhost'),
    ('a left curly bracket in a label under .localhost', 'a{b.localhost'),
    ('a right curly bracket in a label under .localhost', 'a}b.localhost'),
    ('a tilde in a label under .localhost', 'a~b.localhost'),
    ('a percent-escaped asterisk in a label, decoded to an asterisk', 'a%2Ab.localhost'),
    ('a fullwidth asterisk in a label, mapped to an asterisk', 'a\uFF0Ab.localhost'),
    ('a label that opens with a hyphen', '-a.localhost'),
    ('a label that ends with a hyphen', 'a-.localhost'),
    ('a label of 64 octets, past 63', 'a' * 64 + '.localhost'),
    ('a name of 254 octets, past 253', 'a.' * 122 + 'alocalhost'),
    ('a name of 254 octets and a final dot, past 253', 'a.' * 122 + 'alocalhost.'),
]

# * the IDNA candidates a host name refuses, each read under the URL Standard's flags, CheckHyphens
# false, CheckBidi true, CheckJoiners true, UseSTD3ASCIIRules false, Transitional_Processing false
# and VerifyDnsLength false, by the line of Unicode's IdnaTestV2.txt 16.0.0, as idna 1.1.0 ships it,
# whose status holds for it; the file's lines 75-79 set A4_1 and A4_2 aside without
# VerifyDnsLength, V2 and V3 without CheckHyphens, and .localhost adds no status. Read, then outside
# a host name: refused on every side
#   é then 63 a          209, a label past 63 octets, [A4_2], set aside
#   250 a then é         382, a domain past 253 octets, [A4_1], set aside, its label past 63
#                        octets as line 209's, [A4_2], set aside
#   -aé                  2515, -3.xn--fbf115j, [V3], set aside
#   aé-                  426, ä.b-.c, [V3], set aside
#   é. (an empty label)  537, a..b, [A4_2], set aside
# The URL Standard reads an ASCII label in xn-- as written (url.spec.whatwg.org, the domain parser,
# "If domain is an ASCII string"), and a host name refuses each of these, since its Punycode decodes
# to no label the parser reads back as it is:
#   xn--a          303, xn--a.pt, [V7]
#   xn--           550, xn--, [P4, A4_1, A4_2], P4 kept
#   xn--ab--c      302, xn--0.pt, [P4], a Punycode RFC 3492's decoder fails on
#   xn---a-cja     the Punycode of -aé, a label that opens with a hyphen
#   xn--8i7caa     the URL Standard's own example, under "If domain is an ASCII string": fullwidth
#                  letters, which UTS #46 maps
idna_host_name_refusals = [
    ('a label past 63 octets, which the URL Standard does not hold to 63', 'é' + 'a' * 63 + '.localhost'),
    ('a domain past 253 octets, which the URL Standard does not hold to 253', 'a' * 250 + 'é.localhost'),
    ('a label outside ASCII that opens with a hyphen', '-aé.localhost'),
    ('a label outside ASCII that ends with a hyphen', 'aé-.localhost'),
    ('a label outside ASCII before an empty label', 'é..localhost'),
    ('a label in xn-- whose Punycode decodes to a code point UTS #46 disallows', 'xn--a.localhost'),
    ('a label in xn-- with no Punycode after it', 'xn--.localhost'),
    ('a label in xn-- whose Punycode does not decode', 'xn--ab--c.localhost'),
    ('a label in xn-- whose Punycode decodes to a label that opens with a hyphen', 'xn---a-cja.localhost'),
    ('a label in xn-- whose Punycode decodes to code points UTS #46 maps', 'xn--8i7caa.localhost'),
]

# * the IDNA candidate refused that a host name takes, by the line of IdnaTestV2.txt 16.0.0 whose
# status holds, as above; it crosses the open row of the side whose reader does not check bidi:
#   \u05D0a        refused  479, \u05D0t\u05EA, [B2], RFC 5893 §2 rule 2                 C#
idna_refusals = [
    ('a label that opens with a right-to-left letter and holds a left-to-right one', 'אa.localhost', 'C#'),
]

# ! xn--ab--c is no Punycode RFC 3492 decodes
try:
    b'ab--c'.decode('punycode')
except UnicodeError:
    pass
else:
    raise AssertionError('xn--ab--c decodes')

# a connect's port outside 1 to 65,535 or no whole number, refused as its timeout is (15.15); the
# last, of a host refused too, refused for its port, which comes first
connect_port_refusals = [
    ('port 0', 'localhost', 0, []),
    ('a port under 0', 'localhost', -1, ['Rust']),
    ('a port past 65535', 'localhost', 65536, ['Rust']),
    ('a port that is no whole number', 'localhost', 1.5, ['C#', 'Rust']),
    ('a port past 65535 with a host refused too, refused for its port', 'x y', 65536, ['Rust']),
]

# ! no host read holds what the URL parser reads around a host
assert not [host for _, _, host, *_ in connect_targets if any(character in host for character in AROUND_A_HOST)]

# ! every host read is a host name, and every host refused for its name reads outside one, but the
# two whose fault only UTS #46's table shows: U+0080, disallowed, and fullwidth letters, mapped
assert all(is_host_name(read) for _, _, _, _, read, *_ in connect_targets)
assert not any(is_host_name(punycode_of(host)) for _, host in idna_host_name_refusals
               if host not in ('xn--a.localhost', 'xn--8i7caa.localhost'))

# ! a port refused for itself, but the one that shows the port before the host, goes with a host read
assert {host for _, host, _, _ in connect_port_refusals} - {'x y'} <= {host for _, _, host, *_ in connect_targets}
assert 'x y' in [host for _, host in connect_target_refusals]


# ── The verdicts of JWTs (section 13.8) ─────────────────────────────────────────────────────────


def thumbprint(jwk):
    """A JWK's thumbprint (RFC 7638): SHA-256 over its required members, in their order, no space."""
    required = ('crv', 'kty', 'x', 'y') if jwk['kty'] == 'EC' else ('k', 'kty')
    return base64url(hashlib.sha256(compact({name: jwk[name] for name in required})).digest())


# the published test keys, their public halves alone, but the HMAC key's: RFC 7515's A.1 and A.3, and
# RFC 7517's A.1, a key set's encryption key; spec/check.py keeps them out of every file but spec/'s,
# the tests' and the interop service's
HMAC_KEY = {'kty': 'oct', 'k': 'AyM1SysPpbyDfgZld3umj1qzKObwVMkoqQ-EstJQLr_T-1qS0gZH75aKtMN3Yj0iPS4hcgUuTwjAzZr1Z9CAow'}
EC_KEY = {'kty': 'EC', 'crv': 'P-256', 'x': 'f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU',
          'y': 'x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0'}
ENCRYPTION_KEY = {'kty': 'EC', 'crv': 'P-256', 'x': 'MKBCTNIcKUSDii11ySs3526iDZ8AiTo7Tu6KPAqv7D4',
                  'y': '4Etl6SRW2YiLUrN5vfvVHuhp7x8PxltmWWlbbM4IFyM', 'use': 'enc', 'kid': '1'}

# the EC key's public bytes as a library takes them: SubjectPublicKeyInfo's DER (RFC 5480), whose head
# names P-256, then the point uncompressed; its PEM (RFC 7468); its JWK's JSON
EC_DER = (bytes.fromhex('3059301306072a8648ce3d020106082a8648ce3d030107034200') + b'\x04'
          + unbase64url(EC_KEY['x']) + unbase64url(EC_KEY['y']))
EC_PEM = ('-----BEGIN PUBLIC KEY-----\n' + base64.b64encode(EC_DER).decode('ascii')
          + '\n-----END PUBLIC KEY-----\n').encode('ascii')
EC_JSON = compact(EC_KEY)

ISSUER, TRUST, OTHER = 'https://issuer.example', 'https://trust.example', 'https://other.example'
AUDIENCE = 'https://bead.example'

# 2026-10-03T12:00:00Z, and an hour later
IAT = 1791028800
EXP = IAT + 3600

LEEWAY = 60_000
LARGEST = 2 ** 53 - 1

# the ES256 tokens are constants, by choice: signed once under RFC 7515's A.3 key, the EC key, or RFC
# 7517's encryption key, each verified by both platforms before it was written here, which RFC 6979's
# deterministic ECDSA would also let this generator sign itself; and an RS256 one, under RFC 7515's
# A.2 key. Their claims: an ID token's (OpenID Connect Core 1.0 §2), or an access token's (RFC 9068
# §2.2), from ISSUER, for AUDIENCE, issued at IAT and expiring at EXP
ES256_ID_TOKEN = (
    'eyJhbGciOiJFUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJodHRwczovL2lzc3Vlci5leGFtcGxlIiwic3ViIjoiYWxpY2UiLCJhdWQiOiJodHRwczovL2JlYWQ'
    'uZXhhbXBsZSIsImV4cCI6MTc5MTAzMjQwMCwiaWF0IjoxNzkxMDI4ODAwLCJhdXRoX3RpbWUiOjE3OTEwMjg3NDAsIm5vbmNlIjoibi0wUzZfV3pBMk1qIn0.'
    'afdHHFBG13xzIyaj7YYD8hRyhoiOC5dYkgTJmuEGGgiNBiXgVoNSKtF0kH4PSrFUQGf9m31rY0yO-1IhmwXWDA')
ES256_ID_TOKEN_TWIN = (
    'eyJhbGciOiJFUzI1NiIsInR5cCI6ImF0K2p3dCJ9.eyJpc3MiOiJodHRwczovL2lzc3Vlci5leGFtcGxlIiwic3ViIjoiYWxpY2UiLCJhdWQiOiJodHRwczovL2J'
    'lYWQuZXhhbXBsZSIsImV4cCI6MTc5MTAzMjQwMCwiaWF0IjoxNzkxMDI4ODAwLCJhdXRoX3RpbWUiOjE3OTEwMjg3NDAsIm5vbmNlIjoibi0wUzZfV3pBMk1qIn0.'
    'EnvKoA_KfmlqnXT-sR3E-WbhRWZ_JIOLD5fsQNz1DOjjsrjezokrClVqBoqytK0Rjcg68wvAFG3tKvI-KEyybw')
ES256_BY_THUMBPRINT = (
    'eyJhbGciOiJFUzI1NiIsInR5cCI6ImF0K2p3dCIsImtpZCI6Im9LSXl3dkdVcFRWVHl4TVEzYndJSWVRVXVkZnJfQ2tMTWpDRTE5RUNELVUifQ.eyJpc3MiOiJod'
    'HRwczovL2lzc3Vlci5leGFtcGxlIiwic3ViIjoiYWxpY2UiLCJhdWQiOiJodHRwczovL2JlYWQuZXhhbXBsZSIsImV4cCI6MTc5MTAzMjQwMCwiaWF0IjoxNzkxMD'
    'I4ODAwLCJqdGkiOiJhdC0wMDAxIiwiY2xpZW50X2lkIjoiYmVhZC1jbGllbnQifQ.'
    'WiY3sfvUEgIK1ZLd-SQn5jTcqNyDDNFSDihxQnJtkt7GslcL3JPGN05kUz-mmcvDhj1yfBVmCd5ZoBSbS3Bliw')
ES256_OWN_JWK = (
    'eyJhbGciOiJFUzI1NiIsInR5cCI6ImF0K2p3dCIsImp3ayI6eyJrdHkiOiJFQyIsImNydiI6IlAtMjU2IiwieCI6Ik1LQkNUTkljS1VTRGlpMTF5U3MzNTI2aURa'
    'OEFpVG83VHU2S1BBcXY3RDQiLCJ5IjoiNEV0bDZTUlcyWWlMVXJONXZmdlZIdWhwN3g4UHhsdG1XV2xiYk00SUZ5TSJ9fQ.eyJpc3MiOiJodHRwczovL2lzc3Vlc'
    'i5leGFtcGxlIiwic3ViIjoiYWxpY2UiLCJhdWQiOiJodHRwczovL2JlYWQuZXhhbXBsZSIsImV4cCI6MTc5MTAzMjQwMCwiaWF0IjoxNzkxMDI4ODAwLCJqdGkiOi'
    'JhdC0wMDAxIiwiY2xpZW50X2lkIjoiYmVhZC1jbGllbnQifQ.'
    'cRVKc-oghK1S2kelPyrGpIOweCc8_FfZU2o79-fgbJIYlVqp-wZvevmBj2yPEWDLYbhPFcgZ7RHk-hgBrznv2w')
ES256_UNDER_ENCRYPTION_KEY = (
    'eyJhbGciOiJFUzI1NiIsInR5cCI6ImF0K2p3dCIsImtpZCI6IjEifQ.eyJpc3MiOiJodHRwczovL2lzc3Vlci5leGFtcGxlIiwic3ViIjoiYWxpY2UiLCJhdWQiOi'
    'JodHRwczovL2JlYWQuZXhhbXBsZSIsImV4cCI6MTc5MTAzMjQwMCwiaWF0IjoxNzkxMDI4ODAwLCJqdGkiOiJhdC0wMDAxIiwiY2xpZW50X2lkIjoiYmVhZC1jbGll'
    'bnQifQ.hq3cHkJJ-joFclVGnVCxbJCqzlW9eg8TuU6voNQnWI_2Rb0bfuYVMFjz9FVSZZ-BGTz-MPYA1247frXhTwrjIQ')
ES256_UNNAMED_KID = (
    'eyJhbGciOiJFUzI1NiIsInR5cCI6ImF0K2p3dCIsImtpZCI6IjIwMjYtMTAifQ.eyJpc3MiOiJodHRwczovL2lzc3Vlci5leGFtcGxlIiwic3ViIjoiYWxpY2UiLC'
    'JhdWQiOiJodHRwczovL2JlYWQuZXhhbXBsZSIsImV4cCI6MTc5MTAzMjQwMCwiaWF0IjoxNzkxMDI4ODAwLCJqdGkiOiJhdC0wMDAxIiwiY2xpZW50X2lkIjoiYmVh'
    'ZC1jbGllbnQifQ.FRMoxYau2SZ6eYewa4qhAoI1bLnoXuDDlbAWFvg11jFxoiu23ff1agki1OkJzOAntiXBmI2LpFA4CxRbLiiv-g')
RS256_TOKEN = (
    'eyJhbGciOiJSUzI1NiIsInR5cCI6ImF0K2p3dCJ9.eyJpc3MiOiJodHRwczovL2lzc3Vlci5leGFtcGxlIiwic3ViIjoiYWxpY2UiLCJhdWQiOiJodHRwczovL2J'
    'lYWQuZXhhbXBsZSIsImV4cCI6MTc5MTAzMjQwMCwiaWF0IjoxNzkxMDI4ODAwLCJqdGkiOiJhdC0wMDAxIiwiY2xpZW50X2lkIjoiYmVhZC1jbGllbnQifQ.'
    'BdUqfQft_6sxQFjVnnTMpSC41R61RM90O2KtrtRfZiD_DKySmzsYRvN70gCzsykaWJkxVzybNFn6LPmxXd6VR_LG-uFH7-Lr7VWhylDBgpxMzAQBBwn01WpqL_bb9'
    'SDEOfuIlE0Dy94Kcgb6MfxJ-BDghGtaN5Qsp2uLd3dp_V1jpMkcF9f-OlO2aTD4x0wQ4vVmiA7bvVG8Q5ltmi3zDjMCWLGoR6cul2q-aJyKsGm6gyV1L-pPZteC'
    'Wq47cdr7EpBCllLeh0abrhCd12yawTpflkj-u4JzDcZ127BATNOZZZwEFZ7wdjYKtnJYF_-sKydyNFqJTWumdJ3O5j8xAg')

# the steps of section 13.8, each an item of its list, in their order
TOKEN, CRIT, TYP, KID, ALG, KEY, SIGNATURE, ISS, EXP_STEP, NBF, AUD, SID, SUB = range(1, 14)
REASONS = {TOKEN: 'token', CRIT: 'crit', TYP: 'typ', KID: 'kid', ALG: 'alg', KEY: 'key', SIGNATURE: 'signature',
           ISS: 'iss', EXP_STEP: 'exp', NBF: 'nbf', AUD: 'aud', SID: 'sid', SUB: 'sub'}


def instant(milliseconds):
    """The wall clock's reading as an RFC 3339 instant, to the millisecond, in UTC."""
    seconds, fraction = divmod(milliseconds, 1000)
    moment = datetime.datetime.fromtimestamp(seconds, datetime.timezone.utc)
    return moment.strftime('%Y-%m-%dT%H:%M:%S') + f'.{fraction:03d}Z'


NOW = IAT * 1000 + 60_000


def key(issuer, algorithm, jwk):
    return {'issuer': issuer, 'algorithm': algorithm, 'jwk': jwk}


ES = key(ISSUER, 'ES256', EC_KEY)
ES_BY_THUMBPRINT = key(ISSUER, 'ES256', {**EC_KEY, 'kid': thumbprint(EC_KEY)})
HS = key(TRUST, 'HS256', HMAC_KEY)
HS_BY_THUMBPRINT = key(TRUST, 'HS256', {**HMAC_KEY, 'kid': thumbprint(HMAC_KEY)})


def hs256(header, claims, secret=unbase64url(HMAC_KEY['k'])):
    """A JWS signed with HMAC-SHA256 (RFC 7518 §3.2), with Python's own hmac."""
    return signed(header, claims, secret)


def access(issuer=TRUST, **claims):
    """An access token's claims (RFC 9068 §2.2), changed or, by None, left out."""
    written = {'iss': issuer, 'sub': 'bob', 'aud': AUDIENCE, 'exp': EXP, 'iat': IAT, 'jti': 'at-0002', 'client_id': 'bead-client'}
    written.update(claims)
    return {name: value for name, value in written.items() if value is not None}


AT_JWT = {'alg': 'HS256', 'typ': 'at+jwt'}


def with_signature(token, signature):
    return token.rsplit('.', 1)[0] + '.' + base64url(signature)


def flipped(token):
    """The token with its signature's first byte changed."""
    signature = bytearray(unbase64url(token.rsplit('.', 1)[1]))
    signature[0] ^= 0x01
    return with_signature(token, bytes(signature))


def der_of(token):
    """The token with its ES256 signature, R then S, written as DER's ECDSA-Sig-Value (RFC 3279)."""
    signature = unbase64url(token.rsplit('.', 1)[1])

    def integer(value):
        value = value.lstrip(b'\x00') or b'\x00'
        value = b'\x00' + value if value[0] & 0x80 else value
        return b'\x02' + bytes([len(value)]) + value

    body = integer(signature[:32]) + integer(signature[32:])
    return with_signature(token, b'\x30' + bytes([len(body)]) + body)


def past_its_bytes(token):
    """The token with a bit set past its signature's last byte, in its last character's unused bits."""
    alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
    last = alphabet.index(token[-1])
    assert last & 1 == 0, 'a last character whose unused bits are zero'
    return token[:-1] + alphabet[last | 1]


def holds(token, issuer, end, **named):
    """A verdict that holds: its session's identifier, its claims set as the token carries it, its end."""
    claims = json.loads(unbase64url(token.split('.')[1]))
    return {'holds': True, 'identifier': {'issuer': issuer, **named}, 'claims': claims, 'end': end}


def refused(step):
    return {'holds': False, 'reason': REASONS[step]}


# the fraction of exp that a floor would lose: the token holds a millisecond past what floor allows
FRACTIONAL_EXP = EXP + 0.0005
assert math.floor(FRACTIONAL_EXP * 1000) == EXP * 1000 and math.ceil(FRACTIONAL_EXP * 1000) == EXP * 1000 + 1

# the last whole second of exp whose end is 2^53 - 1 at most, and the one after it
LAST_EXP = (LARGEST - LEEWAY) // 1000
assert LAST_EXP * 1000 + LEEWAY <= LARGEST < (LAST_EXP + 1) * 1000 + LEEWAY

TWIN_END = EXP * 1000 + LEEWAY
HS_TOKEN = hs256(AT_JWT, access())

# an exp that rounds past the largest finite double, written by hand, since JSON has no infinity
PAST_A_DOUBLE = compact(access()).replace(f'"exp":{EXP}'.encode('ascii'), b'"exp":1e400')
assert b'"exp":1e400' in PAST_A_DOUBLE and float('1e400') == math.inf


jwt_verdicts = [
    # typ: an ID token of the same issuer, under the same key, refused; its twin taken
    ('an ID token, typed JWT by its issuer', [TYP], ES256_ID_TOKEN, [ES], NOW, refused(TYP)),
    ('its twin, typed at+jwt', ['13.8', TYP], ES256_ID_TOKEN_TWIN, [ES], NOW,
     holds(ES256_ID_TOKEN_TWIN, ISSUER, TWIN_END, sub='alice')),
    ('typed application/at+jwt, its media type written whole', [TYP], hs256({**AT_JWT, 'typ': 'application/at+jwt'}, access()), [HS],
     NOW, holds(hs256({**AT_JWT, 'typ': 'application/at+jwt'}, access()), TRUST, TWIN_END, sub='bob')),
    ('typed AT+JWT, a value RFC 9068 does not name', [TYP], hs256({**AT_JWT, 'typ': 'AT+JWT'}, access()), [HS], NOW, refused(TYP)),
    ('with no typ', [TYP], hs256({'alg': 'HS256'}, access()), [HS], NOW, refused(TYP)),
    # the key: found by kid among the keys alone, never by what the token carries
    ('an ES256 token found by its kid, its key\'s thumbprint', ['13.8', KID], ES256_BY_THUMBPRINT, [HS, ES_BY_THUMBPRINT], NOW,
     holds(ES256_BY_THUMBPRINT, ISSUER, TWIN_END, sub='alice')),
    ('an HS256 token found by its kid, among two issuers\' keys', ['13.8', KID],
     hs256({**AT_JWT, 'kid': thumbprint(HMAC_KEY)}, access()), [ES, HS_BY_THUMBPRINT], NOW,
     holds(hs256({**AT_JWT, 'kid': thumbprint(HMAC_KEY)}, access()), TRUST, TWIN_END, sub='bob')),
    ('two issuers\' keys under one kid, the token\'s issuer\'s taken', [KID], hs256({**AT_JWT, 'kid': 'k1'}, access()),
     [key(ISSUER, 'ES256', {**EC_KEY, 'kid': 'k1'}), key(TRUST, 'HS256', {**HMAC_KEY, 'kid': 'k1'})], NOW,
     holds(hs256({**AT_JWT, 'kid': 'k1'}, access()), TRUST, TWIN_END, sub='bob')),
    # keys of one issuer and one material, by their thumbprint (RFC 7638), are one key, the first in the
    # order searched, which the key step reads alone
    ('two keys of one issuer under one kid, of one material, the first taken', ['13.8', KID],
     hs256({**AT_JWT, 'kid': 'k1'}, access()),
     [key(TRUST, 'HS256', {**HMAC_KEY, 'kid': 'k1'}), key(TRUST, 'HS256', {**HMAC_KEY, 'kid': 'k1', 'alg': 'HS256'})], NOW,
     holds(hs256({**AT_JWT, 'kid': 'k1'}, access()), TRUST, TWIN_END, sub='bob')),
    ('two keys of one issuer under one kid, of two materials', [KID], hs256({**AT_JWT, 'kid': 'k1'}, access()),
     [key(TRUST, 'HS256', {**HMAC_KEY, 'kid': 'k1'}), key(TRUST, 'ES256', {**EC_KEY, 'kid': 'k1'})], NOW, refused(KID)),
    ('two keys of one issuer under one kid, of one material, the first of which does not serve', ['13.8', KID, KEY],
     hs256({**AT_JWT, 'kid': 'k1'}, access()),
     [key(TRUST, 'HS256', {**HMAC_KEY, 'kid': 'k1', 'use': 'enc'}), key(TRUST, 'HS256', {**HMAC_KEY, 'kid': 'k1'})], NOW,
     refused(KEY)),
    ('two keys of one issuer under one kid, of one material, the second of which does not serve', ['13.8', KID, KEY],
     hs256({**AT_JWT, 'kid': 'k1'}, access()),
     [key(TRUST, 'HS256', {**HMAC_KEY, 'kid': 'k1'}), key(TRUST, 'HS256', {**HMAC_KEY, 'kid': 'k1', 'use': 'enc'})], NOW,
     holds(hs256({**AT_JWT, 'kid': 'k1'}, access()), TRUST, TWIN_END, sub='bob')),
    ('a kid that names no key, while the issuer\'s one key would verify', [KID], ES256_UNNAMED_KID, [ES], NOW, refused(KID)),
    ('a token without a kid, whose issuer has keys of two materials', [KID], HS_TOKEN, [HS, key(TRUST, 'ES256', EC_KEY)], NOW,
     refused(KID)),
    ('a token without a kid, whose issuer\'s two keys are of one material, the first taken', ['13.8', KID], HS_TOKEN,
     [HS, HS_BY_THUMBPRINT], NOW, holds(HS_TOKEN, TRUST, TWIN_END, sub='bob')),
    ('a token carrying its own key in jwk, which is never read', [CRIT, SIGNATURE], ES256_OWN_JWK, [ES], NOW, refused(SIGNATURE)),
    ('a token with crit', [CRIT], hs256({**AT_JWT, 'crit': ['urn:example:bound'], 'urn:example:bound': True}, access()), [HS], NOW,
     refused(CRIT)),
    # alg: its key's, whatever the token says
    ('an ES256 token met by an HS256 key', [ALG], ES256_ID_TOKEN_TWIN, [key(ISSUER, 'HS256', HMAC_KEY)], NOW, refused(ALG)),
    ('an HS256 token met by an ES256 key', [ALG], hs256(AT_JWT, access(ISSUER)), [ES], NOW, refused(ALG)),
    ('an HS256 token keyed with an ES256 key\'s public bytes, its PEM', [ALG], hs256(AT_JWT, access(ISSUER), EC_PEM), [ES], NOW,
     refused(ALG)),
    ('an HS256 token keyed with an ES256 key\'s public bytes, its DER', [ALG], hs256(AT_JWT, access(ISSUER), EC_DER), [ES], NOW,
     refused(ALG)),
    ('an HS256 token keyed with an ES256 key\'s public bytes, its JWK\'s JSON', [ALG], hs256(AT_JWT, access(ISSUER), EC_JSON), [ES], NOW,
     refused(ALG)),
    ('an RS256 token', [ALG], RS256_TOKEN, [ES], NOW, refused(ALG)),
    ('alg none, with no signature', [ALG], part({'alg': 'none', 'typ': 'at+jwt'}) + '.' + part(access()) + '.', [HS], NOW, refused(ALG)),
    # the key serves by its JWK's alg, use and key_ops
    ('a key whose JWK names its algorithm, its use and its key_ops', ['13.8', KEY], HS_TOKEN,
     [key(TRUST, 'HS256', {**HMAC_KEY, 'alg': 'HS256', 'use': 'sig', 'key_ops': ['verify']})], NOW,
     holds(HS_TOKEN, TRUST, TWIN_END, sub='bob')),
    ('a token under a key set\'s encryption key', [KEY], ES256_UNDER_ENCRYPTION_KEY, [key(ISSUER, 'ES256', ENCRYPTION_KEY)], NOW,
     refused(KEY)),
    ('a key whose key_ops leave verify out', [KEY], HS_TOKEN, [key(TRUST, 'HS256', {**HMAC_KEY, 'key_ops': ['sign']})], NOW,
     refused(KEY)),
    ('a key whose JWK names another algorithm', [KEY], HS_TOKEN, [key(TRUST, 'HS256', {**HMAC_KEY, 'alg': 'HS512'})], NOW, refused(KEY)),
    # the signature, over the token's first two parts as they came
    ('an ES256 signature with a byte changed', [SIGNATURE], flipped(ES256_ID_TOKEN_TWIN), [ES], NOW, refused(SIGNATURE)),
    ('an ES256 signature written in DER, never converted', [SIGNATURE], der_of(ES256_ID_TOKEN_TWIN), [ES], NOW, refused(SIGNATURE)),
    ('an HS256 signature with a byte changed', [SIGNATURE], flipped(HS_TOKEN), [HS], NOW, refused(SIGNATURE)),
    # iss: its key's issuer, octet for octet
    ('the right key and audience under a foreign iss', [ISS], hs256({**AT_JWT, 'kid': thumbprint(HMAC_KEY)}, access(ISSUER)),
     [ES, HS_BY_THUMBPRINT], NOW, refused(ISS)),
    ('no iss, its key found by its kid', [ISS], hs256({**AT_JWT, 'kid': thumbprint(HMAC_KEY)}, access(None)), [HS_BY_THUMBPRINT], NOW,
     refused(ISS)),
    # exp and nbf, each a millisecond either side of its leeway
    ('exp plus 60,000 less 1, the last millisecond it holds', ['13.8', EXP_STEP], HS_TOKEN, [HS], EXP * 1000 + LEEWAY - 1,
     holds(HS_TOKEN, TRUST, TWIN_END, sub='bob')),
    ('exp plus 60,000, the first millisecond it does not hold', [EXP_STEP], HS_TOKEN, [HS], EXP * 1000 + LEEWAY, refused(EXP_STEP)),
    ('nbf less 60,000, the first millisecond it holds', ['13.8', NBF], hs256(AT_JWT, access(nbf=IAT)), [HS], IAT * 1000 - LEEWAY,
     holds(hs256(AT_JWT, access(nbf=IAT)), TRUST, TWIN_END, sub='bob')),
    ('nbf less 60,001, the last millisecond it does not hold', [NBF], hs256(AT_JWT, access(nbf=IAT)), [HS], IAT * 1000 - LEEWAY - 1,
     refused(NBF)),
    ('a fraction of exp, rounded up to its millisecond', ['13.8', EXP_STEP], hs256(AT_JWT, access(exp=FRACTIONAL_EXP)), [HS],
     EXP * 1000 + LEEWAY, holds(hs256(AT_JWT, access(exp=FRACTIONAL_EXP)), TRUST, EXP * 1000 + 1 + LEEWAY, sub='bob')),
    ('no exp', [EXP_STEP], hs256(AT_JWT, access(exp=None)), [HS], NOW, refused(EXP_STEP)),
    ('exp a string', [EXP_STEP], hs256(AT_JWT, access(exp=str(EXP))), [HS], NOW, refused(EXP_STEP)),
    ('an exp whose end is 2^53 - 1 at most', ['13.8', EXP_STEP], hs256(AT_JWT, access(exp=LAST_EXP)), [HS], NOW,
     holds(hs256(AT_JWT, access(exp=LAST_EXP)), TRUST, LAST_EXP * 1000 + LEEWAY, sub='bob')),
    ('an exp a second later, whose end passes 2^53 - 1', [EXP_STEP], hs256(AT_JWT, access(exp=LAST_EXP + 1)), [HS], NOW,
     refused(EXP_STEP)),
    ('nbf a string', [NBF], hs256(AT_JWT, access(nbf=str(IAT))), [HS], NOW, refused(NBF)),
    ('an nbf whose milliseconds pass -(2^53 - 1)', [NBF], hs256(AT_JWT, access(nbf=-(LARGEST // 1000 + 1))), [HS], NOW, refused(NBF)),
    # aud: a string, or an array of strings, that names the audience
    ('aud an array naming the audience among others', ['13.8', AUD], hs256(AT_JWT, access(aud=[OTHER, AUDIENCE])), [HS], NOW,
     holds(hs256(AT_JWT, access(aud=[OTHER, AUDIENCE])), TRUST, TWIN_END, sub='bob')),
    ('aud naming another audience', [AUD], hs256(AT_JWT, access(aud=OTHER)), [HS], NOW, refused(AUD)),
    ('no aud', [AUD], hs256(AT_JWT, access(aud=None)), [HS], NOW, refused(AUD)),
    ('aud an array holding a number beside the audience', [AUD], hs256(AT_JWT, access(aud=[AUDIENCE, 7])), [HS], NOW, refused(AUD)),
    ('aud holding a lone surrogate after the audience, which names nothing', [AUD], hs256(AT_JWT, access(aud=AUDIENCE + '\ud800')),
     [HS], NOW, refused(AUD)),
    ('aud an array holding a lone surrogate beside the audience, which is no array of strings', [AUD],
     hs256(AT_JWT, access(aud=[AUDIENCE + '\ud800', AUDIENCE])), [HS], NOW, refused(AUD)),
    # the session's identifier: iss with sid, else with sub
    ('sid against sub, named by sid', ['13.8', SID], hs256(AT_JWT, access(sid='s-2026')), [HS], NOW,
     holds(hs256(AT_JWT, access(sid='s-2026')), TRUST, TWIN_END, sid='s-2026')),
    ('sub alone, named by sub', ['13.8', SUB], HS_TOKEN, [HS], NOW, holds(HS_TOKEN, TRUST, TWIN_END, sub='bob')),
    ('sid a number', [SID], hs256(AT_JWT, access(sid=7)), [HS], NOW, refused(SID)),
    ('neither sid nor sub', [SUB], hs256(AT_JWT, access(sub=None)), [HS], NOW, refused(SUB)),
    ('a sub holding a lone surrogate, which names nothing', [SUB], hs256(AT_JWT, access(sub='\ud800')), [HS], NOW, refused(SUB)),
    # the token's form: three parts of base64url, a header and a claims set each a JSON object
    ('a token of two parts', [TOKEN], HS_TOKEN.rsplit('.', 1)[0], [HS], NOW, refused(TOKEN)),
    ('a signature padded as base64 is', [TOKEN], HS_TOKEN + '=', [HS], NOW, refused(TOKEN)),
    ('a signature whose last character sets a bit past its bytes', [TOKEN], past_its_bytes(HS_TOKEN), [HS], NOW, refused(TOKEN)),
    ('a header opening with a byte order mark', [TOKEN], hs256(b'\xef\xbb\xbf' + compact(AT_JWT), access()), [HS], NOW,
     refused(TOKEN)),
    ('a claims set holding a byte that is not UTF-8', [TOKEN], hs256(AT_JWT, compact(access(jti='at-\xff')).replace(b'\\u00ff', b'\xff')),
     [HS], NOW, refused(TOKEN)),
    ('a claims set that is an array', [TOKEN], hs256(AT_JWT, [access()]), [HS], NOW, refused(TOKEN)),
    ('a claims set naming aud twice', [TOKEN],
     hs256(AT_JWT, compact(access(aud=OTHER))[:-1] + b',"aud":' + compact(AUDIENCE) + b'}'), [HS], NOW, refused(TOKEN)),
    ('a header naming alg twice, once escaped', [TOKEN], hs256(b'{"alg":"none","typ":"at+jwt","\\u0061lg":"HS256"}', access()), [HS],
     NOW, refused(TOKEN)),
    ('a claims set naming a member by a lone surrogate', [TOKEN], hs256(AT_JWT, access(**{'\udc00': 1})), [HS], NOW, refused(TOKEN)),
    # its parts bounded as section 17.5's items 6 and 7 bound a payload, before its signature is
    # reached: no number past a double (RFC 7493 §2.2), 64 deep at most, the claims set at depth 1
    ('exp past the largest double', [TOKEN], hs256(AT_JWT, PAST_A_DOUBLE), [HS], NOW, refused(TOKEN)),
    ('a claim nested 65 deep, which no step reads', [TOKEN], hs256(AT_JWT, access(deep=nested(64))), [HS], NOW,
     refused(TOKEN)),
    ('a claim nested 64 deep', ['13.8', TOKEN], hs256(AT_JWT, access(deep=nested(63))), [HS], NOW,
     holds(hs256(AT_JWT, access(deep=nested(63))), TRUST, TWIN_END, sub='bob')),
]

# aud against a set of audiences, as a relay that verifies holds those its destinations were
# registered with (section 14.3): the token names one of them, or none
AUDIENCES = [AUDIENCE, OTHER]
THIRD = 'https://third.example'

jwt_verdicts_against_a_set = [
    ('aud an array naming one of a set of audiences', ['13.8', AUD], hs256(AT_JWT, access(aud=[THIRD, OTHER])), [HS], NOW,
     holds(hs256(AT_JWT, access(aud=[THIRD, OTHER])), TRUST, TWIN_END, sub='bob')),
    ('aud naming none of a set of audiences', [AUD], hs256(AT_JWT, access(aud=THIRD)), [HS], NOW, refused(AUD)),
]


# ── A credential refused, told (section 13.12) ─────────────────────────────────────────────────

SESSION_REQUIRED, CREDENTIAL_UNSUPPORTED = 32, 36

# each credential a server refuses as it resolves, but a JWT's verdicts, which jwtVerdicts give: the
# scheme it presents, the situation both sides' tests set up, the code answered, and the one word an
# access refused is told with
ACCESS_DENIED = 33

credential_refusals = [
    ('an OPAQUE of a session another connection holds', ['9.2.6', '13.2', '13.12'], 'OPAQUE', 'another-connections-session',
     SESSION_REQUIRED, 'session'),
    ('an OPAQUE no session holds', ['9.2.6', '13.12'], 'OPAQUE', 'no-session', SESSION_REQUIRED, 'session'),
    ('an ELSEWHERE whose transport carried nothing', ['9.2.6', '13.12', '15.1'], 'ELSEWHERE', 'nothing-carried',
     SESSION_REQUIRED, 'nothing-carried'),
    ('an ELSEWHERE its verifier makes no session of', ['13.11', '13.12'], 'ELSEWHERE', 'verifier-makes-none',
     SESSION_REQUIRED, 'verifier'),
    ('an ELSEWHERE whose end the wall clock has reached as its verifier settles', ['13.10.4', '13.11', '13.12'], 'ELSEWHERE',
     'end-come', SESSION_REQUIRED, 'end'),
    ('a credential scheme to come', ['9.2.6', '13.12'], 4, 'scheme-to-come', CREDENTIAL_UNSUPPORTED, 'scheme'),
    ('an ELSEWHERE to a server given no verifier', ['9.2.6', '13.11', '13.12'], 'ELSEWHERE', 'no-verifier',
     CREDENTIAL_UNSUPPORTED, 'scheme'),
    ('a JWT to a server given no keys', ['9.2.6', '13.12'], 'JWT', 'no-keys', CREDENTIAL_UNSUPPORTED, 'scheme'),
    ('an authentication its verifier makes no session of', ['13.12', '13.13.1'], 'NONE', 'authentication-makes-none',
     SESSION_REQUIRED, 'verifier'),
    ('an authentication whose end the wall clock has reached as its verifier settles', ['13.12', '13.13.1'], 'NONE',
     'authentication-end-come', SESSION_REQUIRED, 'end'),
    ('an authentication of another person than its connection\'s', ['13.12', '13.13.2'], 'NONE', 'authentication-as-another',
     ACCESS_DENIED, 'identifier'),
    ('an authentication of another audience than its server\'s', ['13.11', '13.12', '13.13.1'], 'NONE', 'authentication-other-audience',
     SESSION_REQUIRED, 'audience'),
    ('an authentication on a connection its application gave a session', ['13.12', '13.13.2'], 'NONE', 'authentication-application-session',
     ACCESS_DENIED, 'session'),
]

# an authentication's payload read to its token, null for no bearer token, and written back (13.13)
# but where it is read alone; the tokens are RFC 6750's and RFC 7628's own
authentications = [
    ('RFC 6750\'s own token', 'Bearer mF_9.B5f-4.1JqM', 'mF_9.B5f-4.1JqM', True),
    ('RFC 7628\'s own token, padded', 'Bearer vF9dft4qmTc2Nvb3RlckBhbHRhdmlzdGEuY29tCg==', 'vF9dft4qmTc2Nvb3RlckBhbHRhdmlzdGEuY29tCg==', True),
    ('its scheme in another case, read alone', 'bEARER x', 'x', False),
]
authentications_refused = [
    ('nothing', b''), ('no token', b'Bearer '), ('no space', b'Bearer'), ('two spaces', b'Bearer  x'), ('a space last', b'Bearer x '),
    ('a space first', b' Bearer x'), ('a line break', b'Bearer x\r\ny'), ('a NUL', b'Bearer x\0'), ('an octet past ASCII', b'Bearer \xC3\xA9'),
    ('padding alone', b'Bearer =='), ('padding within', b'Bearer x=y'), ('another scheme', b'Interop sub=ada'),
]

# an authentication's answer: the milliseconds its session has left, by its end and the wall clock's reading
MOST_LEFT = 2 ** 31 - 1
authentication_answers = [
    ('an hour left', 3_600_000, 3_600_000), ('a millisecond left', 1, 1), ('an end reached as it is answered', 0, 0),
    ('an end passed as it is answered', -5, 0), ('the most a timer holds', MOST_LEFT, MOST_LEFT),
    ('past the most a timer holds', MOST_LEFT + 1, MOST_LEFT),
]
# an access token's claims, as its verifier gives them, read to a session, on a side given an audience or
# none, its end not judged (13.11)
ACCESS = 'https://issuer.example'
def claims_of(**changed):
    whole = {'iss': ACCESS, 'sub': 'ada', 'exp': 1_800_000_000, **changed}
    return {name: value for name, value in whole.items() if value is not ...}
def read_as(end=1_800_000_000_000, **claim):
    return {'identifier': {'issuer': ACCESS, **(claim or {'sub': 'ada'})}, 'end': end}
AUDIENCE_REFUSED, FAILS = {'refused': 'audience'}, {'fails': True}
access_token_claims = [
    ('its issuer and its sub', ['13.11.1'], claims_of(), None, read_as()),
    ('its sid before its sub', ['13.11.1'], claims_of(sid='s1'), None, read_as(sid='s1')),
    ('its sid alone', ['13.11.1'], claims_of(sid='s1', sub=...), None, read_as(sid='s1')),
    ('an exp with a fraction, rounded up to a millisecond', ['13.11.2'], claims_of(exp=1_800_000_000.0005), None, read_as(1_800_000_000_001)),
    ('an aud that names the side', ['13.11.3'], claims_of(aud='api'), ['api'], read_as()),
    ('an aud of several, the side among them', ['13.11.3'], claims_of(aud=['other', 'api']), ['api'], read_as()),
    ('an aud of the side\'s second audience', ['13.11.3'], claims_of(aud='reports'), ['api', 'reports'], read_as()),
    ('no aud, on a side given an audience', ['13.11.3'], claims_of(), ['api'], read_as()),
    ('an aud of another', ['13.11.3'], claims_of(aud='other'), ['api'], AUDIENCE_REFUSED),
    ('an aud of others', ['13.11.3'], claims_of(aud=['other', 'another']), ['api'], AUDIENCE_REFUSED),
    ('an aud that differs by its case', ['13.11.3'], claims_of(aud='API'), ['api'], AUDIENCE_REFUSED),
    ('an aud of another type', ['13.11.3'], claims_of(aud=7), ['api'], AUDIENCE_REFUSED),
    ('an aud, on a side given none', ['13.11.3', '13.11.4'], claims_of(aud='api'), None, FAILS),
    ('no iss', ['13.11.4'], claims_of(iss=...), None, FAILS),
    ('neither a sid nor a sub', ['13.11.4'], claims_of(sub=...), None, FAILS),
    ('a sid of another type, beside a sub', ['13.11.4'], claims_of(sid=7), None, FAILS),
    ('a sub of another type, beside a sid', ['13.11.4'], claims_of(sid='s1', sub=7), None, read_as(sid='s1')),
    ('no exp', ['13.11.4'], claims_of(exp=...), None, FAILS),
    ('an exp that is a string', ['13.11.4'], claims_of(exp='1800000000'), None, FAILS),
    ('an exp past 2⁵³ − 1 milliseconds', ['13.11.4'], claims_of(exp=9_007_199_254_741), None, FAILS),
]
# what a client reads no time left of, which no server writes
authentication_answers_refused = [
    ('no byte', ''), ('one byte', '00'), ('five bytes', '00 00 00 00 01'), ('past 2³¹ − 1', word(MOST_LEFT + 1, 4)),
]


# ── A broker's parcels (section 15.17) ──────────────────────────────────────────────────────────

# a parcel's kinds, each a row of 15.17's table, and its flags
OPEN, ACCEPT, REFUSE, DATA, PING, PONG, CLOSE, RESET, GONE = range(1, 10)
ROW = {kind: f'15.17.{kind}' for kind in range(1, 10)}
MORE, CARRIES_CREDENTIAL, SECURE = 0x01, 0x02, 0x04
PARCEL_LAYOUT, LAYOUT_TO_COME = 0xB1, 0xB2

# the halves of a connection, its opener's and its acceptor's, a participant's incarnation, its id, and
# an id of 64 characters, the longest token, base64url's alphabet whole (RFC 4648 §5)
OPENER = '11 12 13 14 15 16 17 18'
ACCEPTOR = '21 22 23 24 25 26 27 28'
NO_HALF = '00 00 00 00 00 00 00 00'
INCARNATION = hexadecimal(bytes(range(0x31, 0x41)))
PARTICIPANT = 'peer'
LONGEST_ID = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_'
assert len(LONGEST_ID) == 64

# what a DATA carries: an envelope of vectors' own, whole, or cut in two parts
CARRIED = f'A1 10 00 03  00 00 00 03  00 02 00 01 | {text("hi")}'
FIRST_PART, LAST_PART = 'A1 10 00 03  00 00 00 03', '00 02 00 01  68 69'
CREDENTIAL = 'Interop sub=ada'


def parcel_of(kind, sequence, body='', *, flags=0, opener=OPENER, acceptor=ACCEPTOR, layout=PARCEL_LAYOUT, kept=0):
    """A parcel's bytes: its 28 bytes of prefix, a bar, then its body."""
    head = f'{layout:02X} {kind:02X} {flags:02X} {kept:02X}  {opener}  {acceptor}  {hexadecimal(sequence.to_bytes(8, "big"))}'
    # the one bar parts the prefix from the body, an envelope's own bar within it a space
    return head + (f' | {body.replace(" | ", "  ")}' if body else '')


def identity_of(identifier, incarnation=INCARNATION, bound=None):
    """An OPEN's or an ACCEPT's body: its id's length and its id, its incarnation, its receive bound;
    a GONE's, its incarnation then its id, when bound is None."""
    named = f'{len(identifier):02X}' + (f' {text(identifier)}' if identifier else '')
    return f'{named}  {incarnation}  {hexadecimal(bound.to_bytes(4, "big"))}' if bound is not None else f'{incarnation}  {named}'


def fields_of(kind, sequence, *, flags=0, opener=OPENER, acceptor=ACCEPTOR, layout=PARCEL_LAYOUT, **body):
    return {'layout': layout, 'kind': kind, 'flags': flags, 'opener': opener, 'acceptor': acceptor, 'sequence': sequence,
            **body}


def credential_of(credential):
    return f'{hexadecimal(len(credential).to_bytes(2, "big"))}  {text(credential)}'


# each kind, read to its fields and written back to its bytes; written false for one a reader reads and
# no writer writes: an advisory kind, a layout to come, and what its acceptor refuses
parcels = [
    ('an OPEN marked secure', ['15.17', ROW[OPEN], '15.18'],
     parcel_of(OPEN, 1, identity_of(PARTICIPANT, bound=65_536), flags=SECURE, acceptor=NO_HALF),
     fields_of(OPEN, 1, flags=SECURE, acceptor=NO_HALF, id=PARTICIPANT, incarnation=INCARNATION, bound=65_536), True),
    ('an OPEN not marked secure, its id of one character and its receive bound the least', ['15.17', ROW[OPEN], '15.18'],
     parcel_of(OPEN, 1, identity_of('p', bound=1_024), acceptor=NO_HALF),
     fields_of(OPEN, 1, acceptor=NO_HALF, id='p', incarnation=INCARNATION, bound=1_024), True),
    ('an ACCEPT marked secure, its id the longest token and its receive bound the largest', ['15.17', ROW[ACCEPT], '15.18'],
     parcel_of(ACCEPT, 1, identity_of(LONGEST_ID, bound=2 ** 32 - 1), flags=SECURE),
     fields_of(ACCEPT, 1, flags=SECURE, id=LONGEST_ID, incarnation=INCARNATION, bound=2 ** 32 - 1), True),
    ('a REFUSE 400 malformed', ['15.17', ROW[REFUSE]], parcel_of(REFUSE, 1, '01 90', acceptor=NO_HALF),
     fields_of(REFUSE, 1, acceptor=NO_HALF, status=400), True),
    ('a REFUSE 426 layout-refused, naming the layouts it reads', ['15.17', ROW[REFUSE]],
     parcel_of(REFUSE, 1, '01 AA  B1', acceptor=NO_HALF), fields_of(REFUSE, 1, acceptor=NO_HALF, status=426, layouts=[0xB1]),
     True),
    ('a REFUSE 426 layout-refused, naming two layouts', ['15.17', ROW[REFUSE]],
     parcel_of(REFUSE, 1, '01 AA  B1 B2', acceptor=NO_HALF),
     fields_of(REFUSE, 1, acceptor=NO_HALF, status=426, layouts=[0xB1, 0xB2]), True),
    ('a REFUSE 503 busy', ['15.17', ROW[REFUSE]], parcel_of(REFUSE, 1, '01 F7', acceptor=NO_HALF),
     fields_of(REFUSE, 1, acceptor=NO_HALF, status=503), True),
    ('a DATA carrying an envelope', ['15.17', ROW[DATA]], parcel_of(DATA, 3, CARRIED), fields_of(DATA, 3, carried=CARRIED),
     True),
    ('a DATA carrying a credential beside an envelope', ['15.17', ROW[DATA], '15.22'],
     parcel_of(DATA, 3, f'{credential_of(CREDENTIAL)}  {CARRIED}', flags=CARRIES_CREDENTIAL),
     fields_of(DATA, 3, flags=CARRIES_CREDENTIAL, credential=CREDENTIAL, carried=CARRIED), True),
    ('a DATA carrying a credential and the first part of an envelope, more to come', ['15.17', ROW[DATA], '15.20'],
     parcel_of(DATA, 3, f'{credential_of(CREDENTIAL)}  {FIRST_PART}', flags=MORE | CARRIES_CREDENTIAL),
     fields_of(DATA, 3, flags=MORE | CARRIES_CREDENTIAL, credential=CREDENTIAL, carried=FIRST_PART), True),
    ('a DATA carrying a part with more to come, and no credential', ['15.17', ROW[DATA], '15.20'],
     parcel_of(DATA, 4, FIRST_PART, flags=MORE), fields_of(DATA, 4, flags=MORE, carried=FIRST_PART), True),
    ('a DATA carrying the last part of an envelope', ['15.17', ROW[DATA], '15.20'], parcel_of(DATA, 5, LAST_PART),
     fields_of(DATA, 5, carried=LAST_PART), True),
    ('a DATA of the largest sequence', ['1.2', '15.17', ROW[DATA]], parcel_of(DATA, 2 ** 53 - 1, CARRIED),
     fields_of(DATA, 2 ** 53 - 1, carried=CARRIED), True),
    ('a PING', ['15.17', ROW[PING]], parcel_of(PING, 2), fields_of(PING, 2), True),
    ('a PONG answering the PING of sequence 2', ['15.17', ROW[PONG]], parcel_of(PONG, 2, '00 00 00 00 00 00 00 02'),
     fields_of(PONG, 2, answers=2), True),
    *[(f'a CLOSE of {code}', ['15.17', ROW[CLOSE]], parcel_of(CLOSE, 4, hexadecimal(code.to_bytes(2, 'big'))),
       fields_of(CLOSE, 4, code=code), True) for code in (1000, 1001, 1002, 1009, 4000, 4001)],
    ('a RESET, its sequence 0', ['15.17', ROW[RESET]], parcel_of(RESET, 0), fields_of(RESET, 0), True),
    ('a GONE, its halves zero and its sequence 0', ['15.17', ROW[GONE]],
     parcel_of(GONE, 0, identity_of(PARTICIPANT), opener=NO_HALF, acceptor=NO_HALF),
     fields_of(GONE, 0, opener=NO_HALF, acceptor=NO_HALF, incarnation=INCARNATION, id=PARTICIPANT), True),
    # an advisory kind is taken in its order and skipped, whatever its flags, its kept byte and its
    # body: a reader reads its prefix alone
    ('an advisory kind, 0x80, read to its prefix', ['15.17'], parcel_of(0x80, 3, '01 02 03'),
     {'layout': PARCEL_LAYOUT, 'kind': 0x80, 'opener': OPENER, 'acceptor': ACCEPTOR, 'sequence': 3}, False),
    ('the last advisory kind, read to its prefix whatever its flags and its kept byte', ['15.17'],
     parcel_of(0xFF, 3, flags=0xFF, kept=0xFF), {'layout': PARCEL_LAYOUT, 'kind': 0xFF, 'opener': OPENER,
                                                 'acceptor': ACCEPTOR, 'sequence': 3}, False),
    # every layout keeps a parcel's 28 bytes of prefix, an OPEN's id at the head of its body, and a
    # REFUSE whole: the OPEN its acceptor refuses 426, and the REFUSE an opener reads of it
    ('an OPEN of a layout to come, 0xB2, read to its prefix and its id', ['15.17', ROW[OPEN], '15.18'],
     parcel_of(OPEN, 1, f'{identity_of(PARTICIPANT, bound=65_536)}  01 02 03 04', flags=0x80, acceptor=NO_HALF,
               layout=LAYOUT_TO_COME),
     {'layout': LAYOUT_TO_COME, 'kind': OPEN, 'opener': OPENER, 'acceptor': NO_HALF, 'sequence': 1, 'id': PARTICIPANT},
     False),
    ('a REFUSE of a layout to come, 0xB2, read whole', ['15.17', ROW[REFUSE]],
     parcel_of(REFUSE, 1, '01 AA  B2', acceptor=NO_HALF, layout=LAYOUT_TO_COME),
     fields_of(REFUSE, 1, acceptor=NO_HALF, layout=LAYOUT_TO_COME, status=426, layouts=[0xB2]), False),
    # what an OPEN's acceptor refuses 400 malformed (spec 15.18) reads, and no participant writes it
    ('an OPEN whose receive bound is under 1,024 bytes, read for its acceptor to refuse', ['15.17', ROW[OPEN], '15.18'],
     parcel_of(OPEN, 1, identity_of(PARTICIPANT, bound=1_023), flags=SECURE, acceptor=NO_HALF),
     fields_of(OPEN, 1, flags=SECURE, acceptor=NO_HALF, id=PARTICIPANT, incarnation=INCARNATION, bound=1_023), False),
]

NO_PARCEL, DOES_NOT_READ = 'no-parcel', 'does-not-read'

# what a side refuses of a message: no parcel, which it drops in silence and reports, or a parcel that
# does not read, which closes its connection with 1002, but an OPEN, which names no connection and is
# dropped and reported (spec 15.17)
parcel_refusals = [
    ('no byte at all', ['15.17'], '', NO_PARCEL),
    ('27 bytes, one short of a prefix', ['15.17'], ' '.join(parcel_of(PING, 2).split()[:27]), NO_PARCEL),
    ('a first byte of 0xB0', ['15.17'], parcel_of(PING, 2, layout=0xB0), NO_PARCEL),
    ('a first byte of 0xC0', ['15.17'], parcel_of(PING, 2, layout=0xC0), NO_PARCEL),
    ('an envelope of 28 bytes, its first byte 0xA1', ['15.17'],
     f'A1 10 00 03  00 00 00 03  00 02 00 01 | {text("0123456789abcdef")}', NO_PARCEL),
    ('a kind of 0x00, never one', ['15.17'], parcel_of(0x00, 3), DOES_NOT_READ),
    ('a kind to come, 0x0A', ['15.17'], parcel_of(0x0A, 3), DOES_NOT_READ),
    ('a kind to come, 0x7F', ['15.17'], parcel_of(0x7F, 3), DOES_NOT_READ),
    ('a DATA marked SECURE, a flag its kind does not take', ['15.17', ROW[DATA]], parcel_of(DATA, 3, CARRIED, flags=SECURE),
     DOES_NOT_READ),
    ('a DATA marked 0x08, a flag no kind takes', ['15.17', ROW[DATA]], parcel_of(DATA, 3, CARRIED, flags=0x08), DOES_NOT_READ),
    ('an OPEN marked MORE', ['15.17', ROW[OPEN]],
     parcel_of(OPEN, 1, identity_of(PARTICIPANT, bound=65_536), flags=MORE | SECURE, acceptor=NO_HALF), DOES_NOT_READ),
    ('a PING marked SECURE', ['15.17', ROW[PING]], parcel_of(PING, 2, flags=SECURE), DOES_NOT_READ),
    ('a kept byte of 0x01', ['15.17'], parcel_of(PING, 2, kept=0x01), DOES_NOT_READ),
    ('an OPEN whose opener\'s half is all zero', ['15.17', ROW[OPEN]],
     parcel_of(OPEN, 1, identity_of(PARTICIPANT, bound=65_536), opener=NO_HALF, acceptor=NO_HALF), DOES_NOT_READ),
    ('an OPEN naming an acceptor\'s half', ['15.17', ROW[OPEN]], parcel_of(OPEN, 1, identity_of(PARTICIPANT, bound=65_536)),
     DOES_NOT_READ),
    ('a REFUSE naming an acceptor\'s half', ['15.17', ROW[REFUSE]], parcel_of(REFUSE, 1, '01 F7'), DOES_NOT_READ),
    ('an ACCEPT whose acceptor\'s half is all zero', ['15.17', ROW[ACCEPT]],
     parcel_of(ACCEPT, 1, identity_of(PARTICIPANT, bound=65_536), acceptor=NO_HALF), DOES_NOT_READ),
    ('a DATA whose acceptor\'s half is all zero', ['15.17', ROW[DATA]], parcel_of(DATA, 3, CARRIED, acceptor=NO_HALF),
     DOES_NOT_READ),
    ('a GONE naming a half', ['15.17', ROW[GONE]], parcel_of(GONE, 0, identity_of(PARTICIPANT), acceptor=NO_HALF),
     DOES_NOT_READ),
    ('a sequence past 2⁵³ − 1', ['1.2', '15.17'], parcel_of(DATA, 2 ** 53, CARRIED), DOES_NOT_READ),
    ('a DATA of sequence 0', ['15.17', ROW[DATA]], parcel_of(DATA, 0, CARRIED), DOES_NOT_READ),
    ('a RESET with a sequence', ['15.17', ROW[RESET]], parcel_of(RESET, 3), DOES_NOT_READ),
    ('a GONE with a sequence', ['15.17', ROW[GONE]],
     parcel_of(GONE, 1, identity_of(PARTICIPANT), opener=NO_HALF, acceptor=NO_HALF), DOES_NOT_READ),
    ('an OPEN cut short of its receive bound', ['15.17', ROW[OPEN]],
     ' '.join(parcel_of(OPEN, 1, identity_of(PARTICIPANT, bound=65_536), acceptor=NO_HALF).split()[:-1]), DOES_NOT_READ),
    ('an OPEN with a byte past its receive bound', ['15.17', ROW[OPEN]],
     parcel_of(OPEN, 1, f'{identity_of(PARTICIPANT, bound=65_536)}  00', acceptor=NO_HALF), DOES_NOT_READ),
    # an OPEN's id is judged as an ACCEPT's and a GONE's are, at its layout and at one to come, its
    # length byte written by hand where a character is not one byte
    ('an OPEN whose id is no token', ['15.17', ROW[OPEN]],
     parcel_of(OPEN, 1, identity_of('a/b', bound=65_536), flags=SECURE, acceptor=NO_HALF), DOES_NOT_READ),
    ('an OPEN whose id is empty', ['15.17', ROW[OPEN]],
     parcel_of(OPEN, 1, identity_of('', bound=65_536), flags=SECURE, acceptor=NO_HALF), DOES_NOT_READ),
    ('an OPEN whose id is past the longest token', ['15.17', ROW[OPEN]],
     parcel_of(OPEN, 1, identity_of(LONGEST_ID + 'a', bound=65_536), flags=SECURE, acceptor=NO_HALF), DOES_NOT_READ),
    ('an OPEN whose id holds a byte past ASCII', ['15.17', ROW[OPEN]],
     parcel_of(OPEN, 1, f'01 E9  {INCARNATION}  {hexadecimal((65_536).to_bytes(4, "big"))}', flags=SECURE,
               acceptor=NO_HALF), DOES_NOT_READ),
    ('an OPEN of a layout to come whose id is no token', ['15.17', ROW[OPEN]],
     parcel_of(OPEN, 1, f'{identity_of("a/b", bound=65_536)}  01 02 03 04', flags=0x80, acceptor=NO_HALF,
               layout=LAYOUT_TO_COME), DOES_NOT_READ),
    ('an ACCEPT whose id is no token', ['15.17', ROW[ACCEPT]], parcel_of(ACCEPT, 1, identity_of('a/b', bound=65_536)),
     DOES_NOT_READ),
    ('an ACCEPT whose id is empty', ['15.17', ROW[ACCEPT]], parcel_of(ACCEPT, 1, identity_of('', bound=65_536)),
     DOES_NOT_READ),
    ('an ACCEPT whose id is past the longest token', ['15.17', ROW[ACCEPT]],
     parcel_of(ACCEPT, 1, identity_of(LONGEST_ID + 'a', bound=65_536)), DOES_NOT_READ),
    ('an ACCEPT whose receive bound is under 1,024 bytes', ['15.17', ROW[ACCEPT], '15.18'],
     parcel_of(ACCEPT, 1, identity_of(PARTICIPANT, bound=1_023)), DOES_NOT_READ),
    ('a GONE whose id is no token', ['15.17', ROW[GONE]],
     parcel_of(GONE, 0, identity_of('a b'), opener=NO_HALF, acceptor=NO_HALF), DOES_NOT_READ),
    ('a GONE cut short of its id', ['15.17', ROW[GONE]],
     ' '.join(parcel_of(GONE, 0, identity_of(PARTICIPANT), opener=NO_HALF, acceptor=NO_HALF).split()[:-1]), DOES_NOT_READ),
    ('a PING with a body', ['15.17', ROW[PING]], parcel_of(PING, 2, '00'), DOES_NOT_READ),
    ('a PONG cut short', ['15.17', ROW[PONG]], parcel_of(PONG, 2, '00 00 00 00 00 00 02'), DOES_NOT_READ),
    ('a RESET with a body', ['15.17', ROW[RESET]], parcel_of(RESET, 0, '00'), DOES_NOT_READ),
    ('a CLOSE of 1003, a code it does not name', ['15.17', ROW[CLOSE]], parcel_of(CLOSE, 4, '03 EB'), DOES_NOT_READ),
    ('a CLOSE cut short', ['15.17', ROW[CLOSE]], parcel_of(CLOSE, 4, '03'), DOES_NOT_READ),
    ('a REFUSE of 404, a status it does not name', ['15.17', ROW[REFUSE]], parcel_of(REFUSE, 1, '01 94', acceptor=NO_HALF),
     DOES_NOT_READ),
    ('a REFUSE 426 naming no layout', ['15.17', ROW[REFUSE]], parcel_of(REFUSE, 1, '01 AA', acceptor=NO_HALF),
     DOES_NOT_READ),
    ('a REFUSE 503 with a byte after its status', ['15.17', ROW[REFUSE]],
     parcel_of(REFUSE, 1, '01 F7  00', acceptor=NO_HALF), DOES_NOT_READ),
    ('a DATA marked CREDENTIAL whose credential runs past its bytes', ['15.17', ROW[DATA]],
     parcel_of(DATA, 3, f'00 40  {text("Interop")}', flags=CARRIES_CREDENTIAL), DOES_NOT_READ),
    ('a DATA marked CREDENTIAL whose credential is empty', ['15.17', ROW[DATA]],
     parcel_of(DATA, 3, f'00 00  {CARRIED}', flags=CARRIES_CREDENTIAL), DOES_NOT_READ),
    ('a DATA carrying nothing', ['15.17', ROW[DATA]], parcel_of(DATA, 3), DOES_NOT_READ),
    ('a DATA marked CREDENTIAL carrying nothing past its credential', ['15.17', ROW[DATA]],
     parcel_of(DATA, 3, credential_of(CREDENTIAL), flags=CARRIES_CREDENTIAL), DOES_NOT_READ),
]


# ── An MQTT 5 PUBLISH's bytes (section 15.30) ────────────────────────────────────────────────────

# an inbox of the server, and one of a 64-character id, the longest token (section 15.16): base64url's
# whole alphabet
SERVER_INBOX = 'bead/i/server'
LONGEST_INBOX = 'bead/i/' + string.ascii_uppercase + string.ascii_lowercase + string.digits + '-_'
assert len(LONGEST_INBOX) == len('bead/i/') + 64


def bound_of(remaining):
    """The bound whose largest packet has that Remaining Length: its every byte."""
    return 1 + width(remaining) + remaining


# the bounds a count is held at: each side of each width of a Remaining Length, then a participant's
# least receive bound and its broker's, its own maximumPacketSize by default, and the protocol's largest
# packet, which a CONNACK that names none leaves
PUBLISH_BOUNDS = [*[bound_of(remaining) for remaining in (127, 128, 16_383, 16_384, 2_097_151, 2_097_152)],
                  1_052, 4_096, MAXIMUM_PACKET_SIZE, LARGEST_PACKET]
assert PUBLISH_BOUNDS[:6] == [129, 131, 16_386, 16_388, 2_097_155, 2_097_157]


def topic_named(topic):
    return topic if topic == SERVER_INBOX else 'an inbox of a 64-character id'


def publish_bound(topic, maximum, qos, expiry):
    largest = largest_payload(topic, maximum, qos=qos, expiry=expiry)
    packet = None if largest is None else publish_bytes(len(topic.encode('utf-8')), largest, qos=qos, expiry=expiry)
    remaining = None if largest is None else remaining_length(len(topic.encode('utf-8')), largest, qos=qos, expiry=expiry)
    assert packet is None or packet <= maximum
    life = 'with a life' if expiry else 'without a life'
    named = f'{topic_named(topic)} at QoS {qos} {life}, under {maximum:,} bytes'
    return (named + ('' if remaining is None else f': a Remaining Length of {remaining:,}'), ['15.30'], topic, maximum,
            qos, expiry, largest, packet)


mqtt_publish_bounds = [publish_bound(topic, maximum, qos, expiry)
                       for topic in (SERVER_INBOX, LONGEST_INBOX) for qos in (1, 0) for expiry in (True, False)
                       for maximum in PUBLISH_BOUNDS]
# ! an empty PUBLISH to the server's inbox at QoS 1 with a life is 25 bytes: under 24 none fits
mqtt_publish_bounds.append(('no payload fits: ' + publish_bound(SERVER_INBOX, 24, 1, True)[0], ['15.30'],
                            SERVER_INBOX, 24, 1, True, None, None))
assert mqtt_publish_bounds[-1][6] is None and publish_bytes(len(SERVER_INBOX), 0, qos=1, expiry=True) == 25


# ── An MQTT 5 packet's first byte (section 15.29) ───────────────────────────────────────────────

# each packet type of MQTT 5.0 Table 2-1, as a refusal names it, and the flags, its first byte's low
# four bits, a client reads it under: none for a type no broker sends one; a PUBLISH's QoS 0, 1 or 2,
# RETAIN either and DUP at QoS 1 and 2 alone ([MQTT-3.3.1-2], [MQTT-3.3.1-4]); 0 for every other
# ([MQTT-2.1.3-1]), a PUBREL's 2 ([MQTT-3.6.1-1]). ! A PUBLISH of QoS 2 and its PUBREL are read: its
# client drops that message, its exchange completed and its link kept
MQTT_NO_FLAGS = [0]
MQTT_PUBLISH_FLAGS = [dup << 3 | qos << 1 | retain
                      for dup, qos, retain in ((0, 0, 0), (0, 0, 1), (0, 1, 0), (0, 1, 1), (0, 2, 0), (0, 2, 1),
                                               (1, 1, 0), (1, 1, 1), (1, 2, 0), (1, 2, 1))]
MQTT_PACKETS = [('a packet of the reserved type 0', []), ('a CONNECT', []), ('a CONNACK', MQTT_NO_FLAGS),
                ('a PUBLISH', MQTT_PUBLISH_FLAGS), ('a PUBACK', MQTT_NO_FLAGS), ('a PUBREC', []), ('a PUBREL', [2]),
                ('a PUBCOMP', []), ('a SUBSCRIBE', []), ('a SUBACK', MQTT_NO_FLAGS), ('an UNSUBSCRIBE', []),
                ('an UNSUBACK', MQTT_NO_FLAGS), ('a PINGREQ', []), ('a PINGRESP', MQTT_NO_FLAGS),
                ('a DISCONNECT', MQTT_NO_FLAGS), ('an AUTH', [])]
mqtt_first_bytes = [(f'{packet}, type {kind}: ' + ('read under no flags' if not flags
                                                   else f'read under {", ".join(f"{kind << 4 | each:02X}" for each in flags)}'),
                     ['15.29'], packet, kind, flags)
                    for kind, (packet, flags) in enumerate(MQTT_PACKETS)]
assert len(mqtt_first_bytes) == 16
assert bytes(kind << 4 | each for *_, kind, flags in mqtt_first_bytes for each in flags) == bytes.fromhex(
    '20 30 31 32 33 34 35 3A 3B 3C 3D 40 62 90 B0 D0 E0')


# ── An MQTT 5 packet of no Packet Identifier it can be of (section 15.29) ───────────────────────

# the topic its PUBLISHes go to: a participant's inbox
MQTT_INBOX = b'\x00\x0abead/i/ada'
# each packet too short for its Packet Identifier, or of one of 0 ([MQTT-2.2.1-3], [MQTT-2.2.1-4], §4.13.1)
mqtt_malformed = [(name, ['15.29'], bytes([first, len(body)]) + body) for name, first, body in (
    ('a PUBACK of no byte', 0x40, b''),
    ('a PUBACK of one byte', 0x40, b'\x00'),
    ('a PUBACK of a Packet Identifier of 0 and no Reason Code', 0x40, b'\x00\x00'),
    ('a PUBACK of a Packet Identifier of 0 that takes', 0x40, b'\x00\x00\x00'),
    ('a PUBACK of a Packet Identifier of 0 that refuses', 0x40, b'\x00\x00\x87\x00'),
    ('a SUBACK of one byte', 0x90, b'\x00'),
    ('a SUBACK of a Packet Identifier of 0', 0x90, b'\x00\x00\x00\x01'),
    ('an UNSUBACK of one byte', 0xB0, b'\x00'),
    ('an UNSUBACK of a Packet Identifier of 0', 0xB0, b'\x00\x00\x00\x00'),
    ('a PUBREL of no byte', 0x62, b''),
    ('a PUBREL of one byte', 0x62, b'\x00'),
    ('a PUBREL of a Packet Identifier of 0', 0x62, b'\x00\x00'),
    ('a PUBLISH of QoS 1 that ends at its topic', 0x32, MQTT_INBOX),
    ('a PUBLISH of QoS 1 that ends a byte past its topic', 0x32, MQTT_INBOX + b'\x00'),
    ('a PUBLISH of QoS 1 of a Packet Identifier of 0', 0x32, MQTT_INBOX + b'\x00\x00\x00\x07'),
)]


# ── An MQTT 5 acknowledgement's Reason Codes (sections 15.27 to 15.29) ──────────────────────────

# each acknowledgement a participant reads, by its fixed header's packet type, and the Reason Codes its
# table names (MQTT 5.0 §3.4.2.1, §3.9.3 and §3.11.3): a code it names is read as named, one of 0x80 or
# more it does not name refuses its request all the same (§2.4, §4.13.2), and one under 0x80 it does
# not name is a Protocol Error, a packet its client cannot read ([MQTT-3.4.2-1], [MQTT-3.9.3-2],
# [MQTT-3.11.3-2])
mqtt_acknowledgement_codes = [
    ("a PUBACK's Reason Codes, its table's", ['15.28', '15.29'], 'PUBACK', 4,
     [0x00, 0x10, 0x80, 0x83, 0x87, 0x90, 0x91, 0x97, 0x99]),
    ("a SUBACK's Reason Codes, its table's", ['15.27', '15.29'], 'SUBACK', 9,
     [0x00, 0x01, 0x02, 0x80, 0x83, 0x87, 0x8F, 0x91, 0x97, 0x9E, 0xA1, 0xA2]),
    ("an UNSUBACK's Reason Codes, its table's", ['15.27', '15.29'], 'UNSUBACK', 11,
     [0x00, 0x11, 0x80, 0x83, 0x87, 0x8F, 0x91]),
]
# ! every table names its every refusal from 0x80, and 0x95 none: Mosquitto 2.1.4's PUBACK past its
# message_size_limit is a refusal no table names
assert all(0x80 in named and 0x95 not in named and named == sorted(set(named))
           for _, _, _, _, named in mqtt_acknowledgement_codes)


# ── An AMQP 1.0 message's bytes (sections 15.35 and 15.37) ──────────────────────────────────────

# the addresses a parcel is written to: the inbox of a peer, a name a server's participants serve in
# a group, and the longest, a root and an id of 64 characters each (section 15.16)
PEER_ADDRESS = amqp_messages.address_of('bead', 'bead.i.peer')
NAME_ADDRESS = amqp_messages.address_of('bead', 'bead.s.interop-both')
SERVER_ADDRESS = amqp_messages.address_of('bead', 'bead.i.server')
LONGEST_ADDRESS = amqp_messages.address_of('r' * 64, 'r' * 64 + '.i.' + 't' * 64)
assert [len(each) for each in (PEER_ADDRESS, NAME_ADDRESS, SERVER_ADDRESS, LONGEST_ADDRESS)] == [27, 35, 29, 207]
# every payload byte of a vector, as AMQPNetLite 2.5.4's rows were written
PAYLOAD_BYTE = 0x5A


def address_named(address):
    return {PEER_ADDRESS: "a peer's inbox", NAME_ADDRESS: 'a name', SERVER_ADDRESS: "the server's inbox",
            LONGEST_ADDRESS: 'the longest address'}[address]


def life_named(ttl):
    return 'without a life' if ttl is None else f'of a life of {ttl:,} ms'


# each address with each width of a payload and of a ttl: a payload empty, of one byte, at vbin8's
# edge and past it; no life, then a ttl of each width a life takes, smalluint's edges and uint's,
# whose 1 at least leaves uint0 unwritten (section 15.35)
AMQP_MESSAGES = [(0, None), (1, None), (255, None), (256, None), (0, 1), (1, 255), (255, 256), (256, 4_294_967_295)]


def amqp_message(address, payload, ttl):
    data = amqp_messages.encode(address, bytes([PAYLOAD_BYTE]) * payload, ttl)
    payload_named = ('an empty payload' if payload == 0 else 'a payload of 1 byte' if payload == 1
                     else f'a payload of {payload:,} bytes')
    return (f'{address_named(address)}, {payload_named}, {life_named(ttl)}: {len(data):,} bytes',
            ['15.35'], address, payload, ttl, hexadecimal(data))


amqp_message_vectors = [amqp_message(address, payload, ttl)
                        for address in (PEER_ADDRESS, NAME_ADDRESS, LONGEST_ADDRESS) for payload, ttl in AMQP_MESSAGES]


def amqp_bounds_of(address):
    """The bounds a count is held at for an address: under an empty message, at it, a byte past it; at
    vbin8's last payload, a byte past it, and the last bound it holds; at vbin32's first, a byte past
    it; at a receive bound of 1,024 and a byte under it; the brokers' cases' max-message-size and a byte
    past it; an adapter's maximumMessageSize by default; and 4,294,967,295, a sender's ATTACH that
    names none."""
    d = len(address.encode('utf-8'))
    empty = amqp_messages.message_bytes(d, 0, life=True)
    last_small = amqp_messages.message_bytes(d, 255, life=True)
    first_large = amqp_messages.message_bytes(d, 256, life=True)
    least = amqp_messages.message_bytes(d, 1_024, life=True)
    return [empty - 1, empty, empty + 1, last_small, last_small + 1, first_large - 1, first_large, first_large + 1,
            least - 1, least, 4_096, 4_097, amqp_messages.MAXIMUM_MESSAGE_SIZE, amqp_messages.LARGEST_UINT]


def amqp_publish_bound(address, maximum):
    largest = amqp_messages.largest_payload(address, maximum)
    size = None if largest is None else amqp_messages.message_bytes(len(address.encode('utf-8')), largest, life=True)
    assert size is None or size <= maximum
    named = f'{address_named(address)} under {maximum:,} bytes'
    return ((f'no payload fits: {named}' if size is None else f'{named}: a message of {size:,}'), ['15.37'], address,
            maximum, largest, size)


amqp_publish_bounds = [amqp_publish_bound(address, maximum)
                       for address in (SERVER_ADDRESS, PEER_ADDRESS, LONGEST_ADDRESS) for maximum in amqp_bounds_of(address)]
# ! a message under 4,294,967,295 bytes carries at most 4,294,967,264 to the server's inbox: the cap of
# a payload binds no bound a sender's ATTACH names, as a uint holds the largest
assert amqp_messages.largest_payload(SERVER_ADDRESS, amqp_messages.LARGEST_UINT) == 4_294_967_295 - 13 - 10 - 29 - 3 - 5
assert amqp_messages.receive_bound('bead', 'server') in [largest for *_, largest, _ in amqp_publish_bounds]


def entry(**fields):
    return {key: value for key, value in fields.items() if value is not None}



def step_seven(clauses, code, detail):
    """A header refused ENVELOPE_MALFORMED past step 5 whose detail says which check failed plays 5.2
    besides its own units: within step 7, the detail says which check refused it."""
    return [*clauses, '5.2'] if code == MALFORMED and '5.1.5' not in clauses and detail is not None else clauses


# ! every header refusal of step 7 gives the detail that says which check failed (5.2)
for name, clauses, _, code, detail in header_refusals:
    assert code != MALFORMED or '5.1.5' in clauses or detail is not None, name


# The CONNECT fixture pins the properties present, in any order, and its raw flags (spec 15.26).
mqtt_connect = [
    {
        'name': 'a CONNECT with its will: the properties whose value is 0 left out',
        'clauses': ['15.26'],
        'id': 'ada',
        'keepAlive': 30,
        'maximumPacketSize': 2048,
        'will': {'topic': 'bead/d/ada', 'payload': '07'},
        'fixedHeader': '102d',
        'connectFlags': '8e',
        'properties': {'21': 'ffff', '27': '00000800'},
        'willProperties': '',
    },
    {
        'name': 'a CONNECT without a will: no will property length',
        'clauses': ['15.26'],
        'id': 'ada',
        'keepAlive': 30,
        'maximumPacketSize': 2048,
        'fixedHeader': '101d',
        'connectFlags': '82',
        'properties': {'21': 'ffff', '27': '00000800'},
    },
]

document = {
    '$schema': 'schemas/vectors.schema.json',
    '$comment': [
        "Bead's conformance vectors: the bytes of envelopes and what they say, written once and read by every implementation's tests.",
        'Bytes are hexadecimal, spaces aside; a bar parts a header from what follows it.',
        "A header is the fields an envelope's header carries. credential is its CREDENTIAL block: its scheme, NONE, OPAQUE, JWT or ELSEWHERE by name, a scheme to come by its number; OPAQUE's bytes and a scheme to come's in bytes, in hexadecimal, a JWT's in token, a character a byte.",
        'kind: REQUEST 16, RESULT 17, FAILURE 18, NOTIFICATION 19, CHUNK 20, CREDIT 21, CANCEL 22. scope: PROTOCOL 0, APPLICATION 1.',
        "A refusal names the protocol code a reader answers with; its detail, where given, is the detail every side writes, compared (spec 7.6).",
        "maximumEnvelopeBytes, chunkBytes and maximumDetailBytes, where given, are the reader's bounds, chunkBytes the one it holds a request and a result to (spec 12.2); where not, the vector is within any bound. A bound may sit below section 12.2's floor, to keep the bytes short: these entries drive the envelope reader, which takes any bound, and no router is built with them.",
        "side is the side that reads: a failure says which side raised it.",
        "An escaped detail is what a side writes of a failure's detail into the message of the error that is that failure: record its failure, escaped its detail as section 7.7 writes it.",
        "A pathname is what an application gives a transport's client or its HTTP server, and path the path section 15.40 writes of it, which a client sends and a server answers at; a pathname refusal is one whose written path holds %00, which a client refuses at its connect and a server as it is built, in the words: the pathname \"<pathname escaped as section 7.7 escapes it>\" writes a path that holds %00, which no Bead server takes.",
        "A broker target is the URL an application gives an MQTT 5 broker's adapter, and target the request target its link's upgrade asks over a WebSocket (section 15.26).",
        "A connect target is the host and the port an application gives a transport client over HTTP or over a WebSocket, read once as section 13.4 reads a host: read, the host as its URL writes it, an IPv6 one in brackets, which the client judges, connects, names and hands on; loopback, whether 13.4 judges it on the loopback without TLS; and localhostName, whether the client connects it by its localhost name, asking no resolver; and tlsServerName, the name the client sends under TLS and checks its server's certificate against, the domain read without its final dot, null for an IP address.",
        "A connect target refusal is one a transport client refuses before anything of its connect moves, in section 15.15's order: refused host, a host the host parser fails on or reads outside a host name (section 13.4), a connect refusal in the words: the host given is no host name a client dials; refused port, a port outside 1 to 65,535 or no whole number, refused as its timeout is, in the words: a connect's port is a whole number from 1 to 65535, not <port>, the port written as the side writes a number.",
        "An entry's differs names the rows of docs/support.md it crosses, each with the side it excuses: that side's player plays what its row states.",
        'clauses are the units of spec.md an entry checks: a clause, 9.2; an item of its numbered list, 9.2.5; a row of its table, counted from 1, 15.6.8.',
        "A JWT verdict gives a token, the keys, each a JWK with its issuer and its algorithm, the receiver's audience, or the set of them a relay that verifies holds, an array, any of which aud may name, and now, the wall clock's reading, which a test gives as W; then whether the token holds, with its session's identifier, its claims set and its end, in milliseconds since the epoch, or why it does not: the step of section 13.8 that refused it.",
        "A credential refusal gives the scheme a request presents, by its name or, to come, its number, and the situation a test sets up on a server of its own before it: another-connections-session, an OPAQUE of the session another connection holds; no-session, an OPAQUE no session holds; nothing-carried, an ELSEWHERE whose transport carried nothing; verifier-makes-none, an ELSEWHERE its verifier settles with no session of; end-come, an ELSEWHERE whose end the wall clock has reached as its verifier settles; scheme-to-come; no-verifier, an ELSEWHERE to a server given no verifier; no-keys, a JWT to a server given no keys and no key set; authentication-makes-none, authentication-end-come, authentication-other-audience and authentication-as-another, an authentication its verifier settles with no claims of, or with claims whose exp the wall clock has reached, whose aud names another audience, or of another person than its connection's; authentication-application-session, one on a connection its application gave a session. Then the code the request is answered with, and the one word the server tells the access it refused with (section 13.12); a JWT's reasons are its verdicts', the step of section 13.8 that refused it.",
        "An authentication is the payload of the protocol's authenticate (section 13.13): bytes, and the token a server reads of them, which a client writes back unless written is false, null where they are no bearer token; its answer, bytes for a session that ends endsIn milliseconds past the wall clock's reading, or bytes marked refused, which are no time left to a client.",
        "An access token's claims are what a server's verifier gives, and what the server reads of them, given its audiences or none: a session's identifier and its end, the one word it refuses them with, or fails, where it holds that the verifier failed (section 13.11).",
        "A parcel is a broker's message, read to its fields and written back to its bytes (section 15.17): its layout, 177 for 0xB1; its kind, OPEN 1, ACCEPT 2, REFUSE 3, DATA 4, PING 5, PONG 6, CLOSE 7, RESET 8, GONE 9, 128 to 255 advisory; its flags, MORE 1, CREDENTIAL 2 and SECURE 4 together; its opener's half and its acceptor's, 8 bytes each in hexadecimal; its sequence; then its body's fields: an OPEN's and an ACCEPT's id, a character a byte, incarnation, in hexadecimal, and bound, its receive bound; a REFUSE's status, and layouts, those it reads, on a 426; a DATA's credential, a character a byte, where it carries one, and carried, the envelope or the part it carries, in hexadecimal; a PONG's answers, the sequence of the PING it answers; a CLOSE's code; a GONE's incarnation and id. A field a parcel's kind has no part for is left out.",
        "written false marks a parcel a reader reads and no writer writes, which a side reads alone: an advisory kind, read to its prefix — layout, kind, halves and sequence — whatever its flags, its kept byte and its body, to be taken in its order and skipped; an OPEN of a layout to come, read to its prefix and its id, which its acceptor refuses 426; a REFUSE of a layout to come, read whole, which every layout keeps; and an OPEN whose receive bound is under 1,024, which its acceptor refuses 400 (section 15.18).",
        "A parcel refusal is what a side makes of a message that does not read as a parcel: no-parcel, under 28 bytes or of a first byte outside 0xB1 to 0xBF, which it drops in silence and reports; or does-not-read, a parcel that does not read, of layout 0xB1 or, for an OPEN's id, of any layout, which closes its connection with 1002, reported; an OPEN that does not read names no connection, and is dropped and reported (section 15.17).",
        "An MQTT 5 publish bound is section 15.30's count with no broker: a PUBLISH to topic, its UTF-8 bytes, at qos, 1 or 0, with a Message Expiry Interval where expiry is true; largestPayload, the largest payload whose packet is within maximumPacketSize and whose Remaining Length is at most 268,435,455, null where an empty one does not fit; and packetBytes, that packet's every byte, null alike.",
        "An MQTT 5 acknowledgement's codes are a PUBACK's, a SUBACK's or an UNSUBACK's, by packet and by type, its fixed header's packet type, 4, 9 or 11, and named, the Reason Codes its table names (sections 15.27 to 15.29): a side plays every code from 0x00 to 0xFF of each, read as its table names it where named holds it, a refusal of its request where it is 0x80 or more, and otherwise a packet its client cannot read.",
        "An MQTT 5 malformed packet is a packet, whole, too short for its Packet Identifier or of one of 0 (section 15.29): a side whose link reads it loses that link, with no DISCONNECT, and hands on nothing that came behind it.",
        "An AMQP 1.0 message is section 15.35's profile: a message to the address to, its UTF-8 bytes, of payloadLength bytes each payloadByte, with a header whose ttl is ttl, in milliseconds, where ttl is given, and none where it is not; bytes is the whole message, which a side's writer writes to its every byte.",
        "An AMQP 1.0 publish bound is section 15.37's count with no broker: a message to address, its UTF-8 bytes, a life counted whatever the message; largestPayload, the largest payload whose message is within maximumMessageSize, at most 4,294,967,295, null where an empty one does not fit; and messageBytes, that message's every byte, null alike.",
    ],
    'specVersion': spec_version(),
    'headers': [entry(name=name, clauses=clauses, bytes=data, header=header) for name, clauses, data, header in headers],
    'reads': [{'name': name, 'clauses': clauses, 'side': side, 'bytes': data, 'header': header}
              for name, clauses, side, data, header in reads],
    'prefixes': [entry(name=name, clauses=clauses, bytes=data, prefix=prefix) for name, clauses, data, prefix in prefixes],
    'prefixRefusals': [entry(name=name, clauses=clauses, bytes=data, code=MALFORMED) for name, clauses, data in prefix_refusals],
    'headerRefusals': [entry(name=name, clauses=step_seven(clauses, code, detail), bytes=data, code=code, detail=detail)
                       for name, clauses, data, code, detail in header_refusals],
    'envelopes': [entry(name=name, clauses=clauses, bytes=data, chunkBytes=chunk[0] if chunk else None, envelope=envelope)
                  for name, clauses, data, envelope, *chunk in envelopes],
    'envelopeRefusals': [entry(name=name, clauses=clauses, bytes=data, maximumEnvelopeBytes=maximum, chunkBytes=chunk, code=code,
                               detail=detail)
                         for name, clauses, data, maximum, chunk, code, detail in envelope_refusals],
    'failures': [entry(name=name, clauses=clauses, record=record, maximumDetailBytes=maximum, failure=failure)
                 for name, clauses, record, maximum, failure in failures],
    'failureRefusals': [entry(name=name, clauses=clauses, record=record, code=MALFORMED, detail=detail)
                        for name, clauses, record, detail in failure_refusals],
    'escapedDetails': [{'name': name, 'clauses': ['7.7'], 'record': f'00 07 00 01  {text(detail)}', 'escaped': escaped(detail)}
                       for name, detail in escaped_details],
    'pathnames': [{'name': name, 'clauses': ['15.40'], 'pathname': pathname, 'path': path} for name, pathname, path in pathnames],
    'pathnameRefusals': [{'name': name, 'clauses': ['15.40'], 'pathname': pathname} for name, pathname in pathname_refusals],
    'brokerTargets': [{'name': name, 'clauses': ['15.26'], 'url': url, 'target': target} for name, url, target in broker_targets],
    'connectTargets': [connect_target(*target) for target in connect_targets],
    'connectTargetRefusals': [
        *[{'name': name, 'clauses': ['13.4.1'], 'host': host, 'port': 8080, 'refused': 'host'}
          for name, host in connect_target_refusals + connect_target_host_name_refusals + idna_host_name_refusals],
        *[{'name': name, 'clauses': ['13.4.1'], 'host': host, 'port': 8080, 'refused': 'host',
           'differs': [{'row': IDNA_ROW, 'language': language}]}
          for name, host, language in idna_refusals],
        *[{'name': name, 'clauses': ['15.15'], 'host': host, 'port': port, 'refused': 'port',
           **({'differs': [{'row': PORT_ROW, 'language': language} for language in languages]} if languages else {})}
          for name, host, port, languages in connect_port_refusals],
    ],
    'subprotocolLists': [{'name': name, 'clauses': ['15.2', '15.15'], 'protocols': protocols, 'taken': taken}
                         for name, protocols, taken in subprotocol_lists],
    'jwtVerdicts': [{'name': name, 'clauses': [unit if isinstance(unit, str) else f'13.8.{unit}' for unit in units], 'token': token,
                     'keys': keys, 'audience': audience, 'now': instant(now), 'verdict': verdict}
                    for audience, verdicts in ((AUDIENCE, jwt_verdicts), (AUDIENCES, jwt_verdicts_against_a_set))
                    for name, units, token, keys, now, verdict in verdicts],
    'credentialRefusals': [{'name': name, 'clauses': clauses, 'scheme': scheme, 'situation': situation, 'code': code,
                            'reason': reason}
                           for name, clauses, scheme, situation, code, reason in credential_refusals],
    'authentications': [*[{'name': name, 'clauses': ['13.13', '13.13.1'], 'bytes': text(payload), 'token': token,
                           **({} if written else {'written': False})} for name, payload, token, written in authentications],
                        *[{'name': f'no bearer token: {name}', 'clauses': ['13.13.1'], 'bytes': hexadecimal(data), 'token': None}
                          for name, data in authentications_refused]],
    'accessTokenClaims': [{'name': name, 'clauses': clauses, 'claims': claims, **({} if side is None else {'audiences': side}), **read}
                          for name, clauses, claims, side, read in access_token_claims],
    'authenticationAnswers': [*[{'name': name, 'clauses': ['13.13.4'], 'endsIn': ends, 'bytes': word(left, 4)}
                                for name, ends, left in authentication_answers],
                              *[{'name': f'no time left: {name}', 'clauses': ['13.13.4'], 'bytes': data, 'refused': True}
                                for name, data in authentication_answers_refused]],
    'parcels': [{'name': name, 'clauses': clauses, 'bytes': data, 'parcel': parcel, **({} if written else {'written': False})}
                for name, clauses, data, parcel, written in parcels],
    'parcelRefusals': [{'name': name, 'clauses': clauses, 'bytes': data, 'refused': refused}
                       for name, clauses, data, refused in parcel_refusals],
    'mqttPublishBounds': [{'name': name, 'clauses': clauses, 'topic': topic, 'maximumPacketSize': maximum, 'qos': qos,
                           'expiry': expiry, 'largestPayload': largest, 'packetBytes': packet}
                          for name, clauses, topic, maximum, qos, expiry, largest, packet in mqtt_publish_bounds],
    'mqttFirstBytes': [{'name': name, 'clauses': clauses, 'packet': packet, 'type': kind, 'flags': flags}
                       for name, clauses, packet, kind, flags in mqtt_first_bytes],
    'mqttAcknowledgementCodes': [{'name': name, 'clauses': clauses, 'packet': packet, 'type': kind, 'named': named}
                                 for name, clauses, packet, kind, named in mqtt_acknowledgement_codes],
    'mqttMalformed': [entry(name=name, clauses=clauses, bytes=hexadecimal(data)) for name, clauses, data in mqtt_malformed],
    'mqttConnect': mqtt_connect,
    'amqpMessages': [entry(name=name, clauses=clauses, to=to, payloadLength=payload, payloadByte=PAYLOAD_BYTE, ttl=ttl,
                           bytes=data)
                     for name, clauses, to, payload, ttl, data in amqp_message_vectors],
    'amqpPublishBounds': [{'name': name, 'clauses': clauses, 'address': address, 'maximumMessageSize': maximum,
                           'largestPayload': largest, 'messageBytes': size}
                          for name, clauses, address, maximum, largest, size in amqp_publish_bounds],
}

write_json('vectors.json', document, unseen_escaped=True)

print({key: len(value) for key, value in document.items() if isinstance(value, list) and key != '$comment'})
