"""Writes spec/conversations.json: what a server of the interop service does with what a client sends."""
import itertools
import json
import re
from datetime import datetime

from conformance import (ESCAPED_NAME, ROOT, SILL, advance, armed, citing_no_detail, detail_by_default, hexadecimal, text,
                         word, write_json)
from details import detail_of as violations_detail, judged, violation
from interop import API, PROCEDURES, SERVICE_ID
from jws import compact, signed, unbase64url
from make_codecs import payload_outcome
from make_durations import document as durations
from refusals import (
    ANOTHER_AUDIENCE, NO_AUDIENCE, TRANSPORT_CARRIES_NO_CREDENTIAL, TRANSPORT_IN_CLEAR, payload_past,
    ADMITS_NOBODY, CALL_IN_NO_SESSION, CONNECTION_SESSION_ENDED, CREDENTIAL_ALONE, CREDENTIAL_SESSION_ENDED,
    DOES_NOT_HOLD, ENDS_NO_CONNECTIONS, FAILS_ON_PURPOSE, KNOWS_NOBODY, NO_CREDENTIAL, REGISTERED, WRITERS_ALONE,
    APPLICATIONS_SESSION, AUTHENTICATED_AS_ANOTHER, NOT_A_BEARER_TOKEN, SCHEMES_TAKEN, CARRIES_NO_REQUEST, CONNECTION_CLOSED, NO_RELAYED_SUBSCRIPTION, NO_TRANSFER,
    OFFSET_BELOW, NO_OPENING_BYTE, TOTAL_NOT_ZERO, no_service, no_procedure,
    off_chunks, no_flag, envelope_past, cut, relays_nothing,
    no_destination, unreachable, queue_past, issuer_waits, answered_at_once,
    answered_and_outlived, transfers_at_once, transfers_and_outlived, budget_waited, not_full,
    last_past_full, says_more, overlaps, holds_whole, opening_carries,
    credit_past, nothing_came, no_credit, lost,
)
from spec_version import spec_version

SERVICE = json.load(open(ROOT + 'interop-service.json', encoding='utf8'))
# each procedure's request's encoding, which reads its payload
ENCODINGS = {procedure['procedureName']: procedure['request']['encoding'] for procedure in API['procedures']}
# the interop's own failures, by their names in its blueprint's catalogue: a code renumbered there moves here
FAILURES = {failure['failureName']: failure['code'] for failure in API['failures']}
ON_PURPOSE, REGISTERED_ALREADY = FAILURES['ON_PURPOSE'], FAILURES['REGISTERED_ALREADY']

MALFORMED, LAYOUT_UNSUPPORTED, KIND_UNSUPPORTED, TOO_LARGE = 1, 2, 3, 4
DESTINATION_UNKNOWN, SERVICE_UNKNOWN, PROCEDURE_UNKNOWN, CALL_UNKNOWN = 16, 18, 19, 20
ACCESS_DENIED, PAYLOAD_TOO_LARGE = 33, 34
PAYLOAD_UNDECODABLE, PAYLOAD_INVALID, PROCEDURE_FAILED = 50, 52, 64
REQUEST, RESULT, FAILURE, NOTIFICATION, CANCEL = 16, 17, 18, 19, 22
CAPACITY_EXCEEDED = 35
PROTOCOL, APPLICATION = 0, 1

SLOW = '{"milliseconds":3600000}'
# a slow deaf to its signal, which settles on its timer alone, and one that answers at once, then works
# on deaf until its timer (interop-service.json): each a resolver that outlives its call (9.2, step 3)
DEAF = '{"milliseconds":1000,"heeds":false}'
FIRST_DEAF = '{"milliseconds":1000,"heeds":false,"answersFirst":true}'

# login's and register's timeouts, each held as section 1.4 holds a duration, take the outcomes of a
# timeout's place of the durations, and slow's milliseconds, a pause, those of a pause's place.
# make_durations.py's module gives them, read back through JSON as durations.json holds them, so one
# regeneration in any order writes both files alike
DURATIONS = json.loads(json.dumps(durations))
TIMEOUT = next(place for place in DURATIONS['places'] if place['id'] == 'router.transferInactivityTimeout')
assert TIMEOUT['kind'] == 'timeout' and TIMEOUT['observed'] == 'held', TIMEOUT['id']

# the inputs JSON writes, as a number of milliseconds or as a value; its differs are left out, since
# the fixture reads a JSON number, which every side holds as given
WRITTEN = [each for each in DURATIONS['inputs'] if 'milliseconds' in each or 'json' in each]


def held_at(place):
    """What a place makes of each input JSON writes: its outcome, and the milliseconds it holds."""
    outcomes = {outcome['input']: outcome for outcome in place['outcomes']}
    return [(outcomes[each['name']]['outcome'], outcomes[each['name']].get('held')) for each in WRITTEN]


# ! every timeout's place observed held makes of them what the one taken makes: a place observed by its
# refusal writes taken where it writes held, and two of those refuse the ceiling, their own being lower
for place in DURATIONS['places']:
    if place['kind'] == 'timeout' and place['observed'] == 'held':
        assert held_at(place) == held_at(TIMEOUT), f'{place["id"]} holds otherwise than {TIMEOUT["id"]}'

assert {outcome for outcome, _ in held_at(TIMEOUT)} == {'held', 'refused'}

# a pause takes 0 at once, where a timeout refuses it
PAUSE = next(place for place in DURATIONS['places'] if place['id'] == 'httpTransportClient.pause')
assert PAUSE['kind'] == 'delay' and PAUSE['observed'] == 'held', PAUSE['id']
assert {outcome for outcome, _ in held_at(PAUSE)} == {'at once', 'held', 'refused'}

# the member left out; then the extras, each with its outcome and what it holds, dropped once the table
# holds it: under a millisecond by a hair, a half that is not one, a number a double holds past every
# bound, and null
LEFT_OUT = None
EXTRAS = [(json.dumps(0.9999999999), 'refused', None), (json.dumps(1.4999999), 'held', 1),
          (json.dumps(1e300), 'refused', None), ('null', 'refused', None)]


def milliseconds_at(place):
    """Each number of milliseconds as a request writes it, its outcome at a place and the milliseconds it
    holds there, then each extra the table lacks."""
    written = [(json.dumps(each['milliseconds'] if 'milliseconds' in each else each['json']), outcome, held)
               for each, (outcome, held) in zip(WRITTEN, held_at(place))]
    return written + [extra for extra in EXTRAS if extra[0] not in {each for each, _, _ in written}]


# what register holds in no destination, then in no audience: each value a text of its JSON
REGISTERS_REFUSED = [
    '{}', *['{"destination":%s}' % written for written in ['0', '-1', '12.5', '4294967296', 'null', '"12"', 'true']],
    *['{"audience":%s,"destination":12}' % written for written in ['null', '7']]]

# a member left out is no timeout, which login and register take as none
TIMEOUTS_REFUSED = [written for written, outcome, _ in milliseconds_at(TIMEOUT) if outcome == 'refused']
TIMEOUTS_HELD = [(written, held) for written, outcome, held in milliseconds_at(TIMEOUT) if outcome == 'held']
PAUSES_REFUSED = [written for written, outcome, _ in milliseconds_at(PAUSE) if outcome == 'refused']
PAUSES_HELD = [(written, held) for written, outcome, held in milliseconds_at(PAUSE) if outcome == 'held']
# ! the fixture refuses what a pause takes at once, its 0, and a number left out: slow's own refusals
PAUSES_AT_ONCE = [written for written, outcome, _ in milliseconds_at(PAUSE) if outcome == 'at once']
assert PAUSES_AT_ONCE == ['0'], PAUSES_AT_ONCE

# the longest string bytes answers: its JSON answer, its length and two quotation marks, is what a
# server's maximumPayloadBytes takes by default, 16,777,216 (12.2)
MOST_LETTERS = 16_777_214

# a backslash, which opens a JSON escape, and a JSON string outside ASCII with what a lenient writer escapes
BACKSLASH = chr(92)
OUTSIDE_ASCII = '"Jos' + chr(0xE9) + ' a+b <x>"'


def request(call_id, procedure, payload, *, service_id=SERVICE_ID, flags=0, words=3, tail=''):
    procedure_id = PROCEDURES[procedure] if isinstance(procedure, str) else procedure
    head = f'A1 10 {flags:02X} {words:02X}  {word(call_id, 4)}  {word(service_id, 2)} {word(procedure_id, 2)}'
    head += f'  {tail}' if tail else ''
    return {'send': head + (f' | {payload}' if payload else '')}


def json_request(call_id, procedure, value, **options):
    return request(call_id, procedure, text(value), **options)


def cancel(call_id):
    return {'send': f'A1 16 00 02  {word(call_id, 4)}'}


def raw(data):
    return {'send': data}


def result(call_id, value, credential=None):
    return {'expect': {'kind': RESULT, 'callId': call_id, 'payload': text(value),
                    **({'credential': credential} if credential else {})}}


def failure(call_id, code, scope=PROTOCOL, credential=None, relays=0, detail=None):
    detail = detail_by_default(code, scope, detail)
    if detail is None:
        raise ValueError(f'failure code {code} requires its detail')
    return {'expect': {'kind': FAILURE, 'callId': call_id,
                       'failure': {'code': code, 'scope': scope, 'relays': relays,
                                   **({'detail': detail} if detail is not None else {})},
                       **({'credential': credential} if credential else {})}}


def undecodable(call_id, procedure, payload):
    """A request whose payload does not read, and its PAYLOAD_UNDECODABLE, its detail the reason its
    codec refuses it for, as spec/codecs.json derives it (17.2, item 1)."""
    reason = payload_outcome(ENCODINGS[procedure], bytes.fromhex(payload))['refused']
    return [request(call_id, procedure, payload), failure(call_id, PAYLOAD_UNDECODABLE, detail=reason)]


def report(code):
    return {'report': code}


def command(call_id, procedure, value):
    return {'expect': {'kind': REQUEST, 'callId': call_id, 'flags': 0, 'serviceId': SERVICE_ID,
                    'procedureId': PROCEDURES[procedure], 'payload': text(value)}}


def cancelled(call_id):
    return {'expect': {'kind': CANCEL, 'callId': call_id}}


def answer(call_id, value):
    return {'send': f'A1 11 00 02  {word(call_id, 4)} | {text(value)}'}


def on(step, connection):
    return {**step, 'on': connection}


def opened(connection, two_way=True):
    return {'open': connection, **({} if two_way else {'twoWay': False})}


def closed(connection):
    return {'close': True, 'on': connection}


def server_closes(connection=None):
    """The server closes the connection itself (9.2, step 3)."""
    return {'closed': True, **({'on': connection} if connection else {})}


def opened_as(connection, procedures=None, **declared):
    """A connection opened as it declares: carries and secure, and procedures, the addresses its
    transport takes (9.11), each a service id and a procedure id; absent, every one; empty, none."""
    taken = {} if procedures is None else {
        'procedures': [{'serviceId': service_id, 'procedureId': procedure_id} for service_id, procedure_id in procedures]}
    return {'open': connection, **declared, **taken}


def refusal(call_id, code, scope=PROTOCOL, detail=''):
    return {'send': f'A1 12 00 02  {word(call_id, 4)} | {word(code, 2)} 00 {scope:02X} {text(detail)}'}


QUESTION = '"What time is it where you are?"'

# the listener a conversation's server's application attaches, by its name: on the first telling of
# its kind on a connection, it calls a command of the interop service's on that connection once
LISTENERS = {}


def with_listener(telling, conversation):
    # a conversation whose server's application calls clock, the command, from within that telling:
    # report, a report heard with a connection; read, its debug listener hearing an envelope read
    LISTENERS[conversation[0]] = {'telling': telling, 'command': 'clock'}
    return conversation


def subscribe(call_id, *, paced=False, hold=None, fail=False):
    payload = 'null' if hold is None else ('{"hold":%d,"fail":true}' % hold if fail else '{"hold":%d}' % hold)
    return json_request(call_id, 'ticks', payload, flags=0x30 if paced else 0x10)


def tick(call_id, value, key=None):
    payload = '{"value":%s}' % value if key is None else '{"value":%s,"key":"%s"}' % (value, key)
    return json_request(call_id, 'tick', payload)


def tick_role(call_id, value, role):
    # notifies the subscriptions whose session names the role, whatever the tick's own session
    return json_request(call_id, 'tick', '{"value":%s,"role":"%s"}' % (value, role))


def notification(call_id, value):
    return {'expect': {'kind': NOTIFICATION, 'callId': call_id, 'payload': text(value)}}


def credit(call_id, end):
    return {'send': f'A1 15 20 04  {word(call_id, 4)}  {word(end, 8)}'}


QUEUE_OF_TWO = {'maximumQueuedNotifications': 2}

SESSION_REQUIRED, CREDENTIAL_UNSUPPORTED = 32, 36

# a token no session holds: the server draws its own from a cryptographic source (13.2)
TOKEN_BYTES = '00 01 02 03 04 05 06 07 08 09 0A 0B 0C 0D 0E 0F'

# what an answer announces, by the scheme of its CREDENTIAL block: a session's token, or its end
OPENED, ENDED = 'OPAQUE', 'NONE'

# the bound of a failure's detail, maximumDetailBytes by default (7.3, 7.4)
DETAIL_BYTES = 1024


def checked_detail(names):
    """The detail checked's rules give its names, as interop-service.json states them, or a request of
    another shape, None: its violations in 18.5's order, written as 18.6 writes them."""
    if names is None:
        found = [violation('names', 'required', None, 'value is required')]
    else:
        found = [violation('names', 'repeated.max_items', {'max_items': '50'}, 'must contain no more than 50 item(s)')
                 ] if len(names) > 50 else []

        for index, name in enumerate(names):
            if len(name) < 1:
                found.append(violation(f'names[{index}]', 'string.min_len', {'min_len': '1'}, 'must be at least 1 characters'))
            if len(name) > 3:
                found.append(violation(f'names[{index}]', 'string.max_len', {'max_len': '3'}, 'must be at most 3 characters'))

    return violations_detail(judged(found, maximum=DETAIL_BYTES), DETAIL_BYTES)


def presenting(call_id, procedure, value, block):
    # a request whose CREDENTIAL block, the last, follows its procedure; a token named between angle
    # brackets stands for its 16 bytes
    length = sum(16 if part.startswith('<') else 1 for part in block.split())
    return json_request(call_id, procedure, value, flags=0x08, words=3 + length // 4, tail=block)


def opaque(token):
    # an OPAQUE block: the scheme 1, the length 16, then the token, its bytes or its name
    return f'00 01 00 10  {token}'


def named(step, token):
    # an answer that announced OPAQUE, whose token a later send presents as <token>
    return {**step, 'token': token}


def login(call_id, name):
    return json_request(call_id, 'login', '{"name":"%s"}' % name)


SMALL = {'maximumEnvelopeBytes': 64, 'chunkBytes': 64, 'windowBytes': 128}

# transfers in chunks of 64 bytes: an opening of a request carries 44 bytes of its payload, one of a
# result 28 — the 20 bytes of an announcement counted — and a chunk 48
CHUNKED = {'chunkBytes': 64, 'windowBytes': 128}
CHUNK, CREDIT = 20, 21
CHUNK_INVALID, CREDIT_EXCEEDED, TRANSFER_STALLED = 48, 49, 51


def json_string(length):
    # a JSON string of `length` bytes, quotes included, which echo answers byte for byte
    return '"' + ''.join(chr(ord('a') + index % 26) for index in range(length - 2)) + '"'


def opening(call_id, procedure, data, total):
    # a request that opens a transfer: TRANSFER, the total on 8 bytes, its first bytes
    return request(call_id, procedure, hexadecimal(data), flags=0x04, words=5, tail=word(total, 8))


def chunk_in(call_id, offset, data, last):
    return {'send': f'A1 14 {0x00 if last else 0x40:02X} 04  {word(call_id, 4)}  {word(offset, 8)} | {hexadecimal(data)}'}


def credit_in(call_id, end):
    return {'send': f'A1 15 00 04  {word(call_id, 4)}  {word(end, 8)}'}


def credited(call_id, end):
    # a server credits the bytes of a transfer it receives, never notifications: PACED is clear
    return {'expect': {'kind': CREDIT, 'callId': call_id, 'paced': False, 'creditEnd': end}}


def result_opening(call_id, data, total):
    return {'expect': {'kind': RESULT, 'callId': call_id, 'payload': hexadecimal(data), 'total': total}}


def result_opening_in(call_id, data, total):
    # a result the client sends that opens a transfer, as answer to a command: TRANSFER, the total on
    # 8 bytes, its first bytes
    return {'send': f'A1 11 04 04  {word(call_id, 4)}  {word(total, 8)} | {hexadecimal(data)}'}


def chunk_out(call_id, offset, data, last):
    return {'expect': {'kind': CHUNK, 'callId': call_id, 'offset': offset, 'isLast': last, 'payload': hexadecimal(data)}}


ECHOED = json_string(100).encode('utf-8')
LONG = json_string(300).encode('utf-8')
# a command's answer that comes whole in 64 bytes, its result's header the 8 others
ANSWER_56 = json_string(56).encode('utf-8')
# a payload of 176 bytes: an opening of 44 under chunks of 64, then two full chunks and the last 36
ECHOED_176 = json_string(176).encode('utf-8')
# the result bytes answers to a length of 35: 37 bytes, past what an envelope of 64 holds behind a
# result's header and an announcement's 20 bytes
RESULT_37 = ('"' + 'x' * 35 + '"').encode('utf-8')
# the result bytes answers to a length of 98, 100 bytes, which goes as a transfer under chunks of 64
# while its request goes whole
RESULT_100 = ('"' + 'x' * 98 + '"').encode('utf-8')

# ── 13.8 to 13.10: a JWT's session, its key set, and its end ────────────────────────────────────

# where the server's wall clock starts, and the second it is
WALL_CLOCK = '2026-01-01T00:00:00Z'
START = int(datetime.fromisoformat(WALL_CLOCK.replace('Z', '+00:00')).timestamp())

# what the interop server verifies a JWT with, its test keys among it
CREDENTIALS = SERVICE['credentials']['jwt']
AUDIENCE = CREDENTIALS['audience']
ISSUERS = {key['algorithm']: key['issuer'] for key in CREDENTIALS['keys']}
HS_KEY = next(key['jwk'] for key in CREDENTIALS['keys'] if key['algorithm'] == 'HS256')
KEY_SET = CREDENTIALS['keySet']
# the issuers the key set answers for: one that answers its key at every ask, one that answers it at
# the first ask alone, under the first one's kid, one whose ask never settles, and one whose one key
# carries no kid
SET, ROTATED, STALLED, KIDLESS = KEY_SET['issuers']
SET_KEY = SET['keys'][0]['jwk']
ROTATED_KEY = ROTATED['keys'][0]['jwk']
KIDLESS_KEY = KIDLESS['keys'][0]['jwk']
assert ROTATED_KEY['kid'] == SET_KEY['kid'] and ROTATED_KEY['k'] != SET_KEY['k'] and STALLED['keys'] == []
assert len(KIDLESS['keys']) == 1 and 'kid' not in KIDLESS_KEY

# the most calls that wait for one issuer's deadline at once (13.9): the conversation that passes them
# plays two waiting, each on a connection of its own, and a third on another
WAITING_CALLS = KEY_SET['maximumWaitingCalls']
assert WAITING_CALLS == 2

# how long the key set takes to answer, on the server's clock, as its words say; an ask's deadline,
# a minute after it went; and how long the keys an answer gave are held, ten minutes from it (13.9)
KEY_SET_WAIT = 1_000
KEY_SET_DEADLINE = 60_000
KEYS_HELD = 600_000

LEEWAY = 60_000
HOUR, DAY = 3_600, 86_400


def access(issuer=ISSUERS['HS256'], *, exp=START + HOUR, iat=START, jti, aud=AUDIENCE, sub='grace'):
    """An access token's claims (RFC 9068 §2.2), exp and iat in seconds since the epoch."""
    return {'iss': issuer, 'sub': sub, 'aud': aud, 'exp': exp, 'iat': iat, 'jti': jti, 'client_id': 'bead-interop-client'}


def hs256(claims, jwk=HS_KEY):
    """A JWS signed with HMAC-SHA256 (RFC 7518 §3.2), with Python's own hmac, typed at+jwt, and named
    by its key's kid when the key has one; its claims a JSON value, or their bytes as given."""
    header = {'alg': 'HS256', 'typ': 'at+jwt', **({'kid': jwk['kid']} if 'kid' in jwk else {})}
    return signed(header, claims, unbase64url(jwk['k']))


def jwt(token):
    # a JWT block: the scheme 2, the token's length, its characters, then zero bytes to the next word
    data = token.encode('ascii')
    return f'00 02 {word(len(data), 2)}  {hexadecimal(data + bytes(-len(data) % 4))}'


def subscribing(call_id, block, *, hold=None):
    # a request to ticks that opens a subscription, presenting a credential: SUBSCRIPTION and CREDENTIAL
    return json_request(call_id, 'ticks', 'null' if hold is None else '{"hold":%d}' % hold, flags=0x18, words=3 + len(block.split()) // 4, tail=block)


def ticked(call_id, value, block):
    return presenting(call_id, 'tick', '{"value":%d}' % value, block)


def wall(milliseconds):
    return {'wall': milliseconds}


# an ES256 token is a constant, by choice: signed once under RFC 7515's A.3 key, verified with its
# public half before it was written here. Its claims: the ES256 issuer's, for grace, issued at the wall
# clock's start, expiring an hour later
ES_GRACE = (
    'eyJhbGciOiJFUzI1NiIsInR5cCI6ImF0K2p3dCJ9.eyJpc3MiOiJodHRwczovL2VzMjU2LmludGVyb3AuYmVhZC5leGFtcGxlIiwic3ViIjoiZ3JhY2UiLC'
    'JhdWQiOiJiZWFkLWludGVyb3AiLCJleHAiOjE3NjcyMjkyMDAsImlhdCI6MTc2NzIyNTYwMCwianRpIjoiYXQtZXMyNTYtMDAwMSIsImNsaWVudF9pZCI6ImJlYW'
    'QtaW50ZXJvcC1jbGllbnQifQ.6NqV2v1wyZaEZsGSXU7imZm9zUu5Gsz21sxFIERvcEVzVJqKM9itRJcY5TgeSoaQrZgk25S-8pie9bxFcudB8g')
assert json.loads(unbase64url(ES_GRACE.split('.')[1])) == access(ISSUERS['ES256'], jti='at-es256-0001')

# the HS256 issuer's tokens for grace: one ending an hour after the wall clock's start, one two hours
# after, one at the start, one 30 days after, and one for another audience
HS_GRACE = hs256(access(jti='at-hs256-0001'))
HS_RENEWED = hs256(access(exp=START + 2 * HOUR, jti='at-hs256-0002'))
HS_AT_START = hs256(access(exp=START, iat=START - HOUR, jti='at-hs256-0003'))
HS_30_DAYS = hs256(access(exp=START + 30 * DAY, jti='at-hs256-0004'))
HS_OTHER_AUDIENCE = hs256(access(aud='bead-other', jti='at-hs256-0005'))

# the HS256 issuer's token for carol, another session of that issuer than grace's
HS_CAROL = hs256(access(sub='carol', jti='at-hs256-0007'))


def of_role(claims):
    """An access token's claims with the role a tick by role names (RFC 9068 §2.2.3.1)."""
    return {**claims, 'roles': ['admin']}


# the HS256 issuer's tokens for grace again: with the role and an hour to live, without it and two
# hours, with it and half an hour, and two of one end, without it and with it
HS_ROLE = hs256(of_role(access(jti='at-hs256-0008')))
HS_NO_ROLE = hs256(access(exp=START + 2 * HOUR, jti='at-hs256-0009'))
HS_ROLE_SOON = hs256(of_role(access(exp=START + HOUR // 2, jti='at-hs256-0010')))
HS_TIE = hs256(access(jti='at-hs256-0011'))
HS_TIE_ROLE = hs256(of_role(access(jti='at-hs256-0012')))

# the key set's first issuer's tokens, under its one key: one its kid names, and one whose kid no key
# names, which that key would verify
SET_GRACE = hs256(access(SET['issuer'], jti='at-keys-0001'), SET_KEY)
SET_UNNAMED = hs256(access(SET['issuer'], jti='at-keys-0002'), {**SET_KEY, 'kid': '2026-01'})

# the rotated issuer's tokens, under its key: one whose kid the first issuer's key names too, and one
# whose kid no key names
ROTATED_GRACE = hs256(access(ROTATED['issuer'], jti='at-rotated-0001'), ROTATED_KEY)
ROTATED_UNNAMED = hs256(access(ROTATED['issuer'], jti='at-rotated-0002'), {**ROTATED_KEY, 'kid': '2026-01'})

# the kid-less issuer's token, under its one key, which carries no kid
KIDLESS_GRACE = hs256(access(KIDLESS['issuer'], jti='at-kidless-0001'), KIDLESS_KEY)
assert 'kid' not in json.loads(unbase64url(KIDLESS_GRACE.split('.')[0]))

# the stalled issuer's token, whose kid no key names: its signature is never reached
STALLED_GRACE = hs256(access(STALLED['issuer'], jti='at-stalled-0001'), {**SET_KEY, 'kid': '2026-01'})

# tokens of issuers the key set does not name, whose kid no key names: one of an issuer nothing names,
# and one of the HS256 issuer, whose key the application gave
UNNAMED_ISSUER = 'https://unnamed.interop.bead.example'
assert UNNAMED_ISSUER not in {*ISSUERS.values(), *(entry['issuer'] for entry in KEY_SET['issuers'])}
UNNAMED_GRACE = hs256(access(UNNAMED_ISSUER, jti='at-unnamed-0001'), {**SET_KEY, 'kid': '2026-01'})
HS_UNNAMED = hs256(access(jti='at-hs256-0006'), {**HS_KEY, 'kid': '2026-01'})

# the ends these tokens give their sessions, from the wall clock's start, in milliseconds
HOUR_END = HOUR * 1000 + LEEWAY
assert HOUR_END == 3_660_000
assert 30 * DAY * 1000 + LEEWAY - (2 ** 31 - 1) == 444_576_353

# the identifier HS_GRACE resolves to, which endSession ends, and its issuer, which endSessionsOf
# ends every session of
GRACE = '{"issuer":"%s","sub":"grace"}' % ISSUERS['HS256']
HS_ISSUER = '{"issuer":"%s"}' % ISSUERS['HS256']


def slow(call_id, milliseconds):
    """slow, which answers once that many milliseconds passed on the server's clock: a way to move it
    past an instant no timer of the side's own is sure to be armed for."""
    return [json_request(call_id, 'slow', '{"milliseconds":%d}' % milliseconds), armed(milliseconds),
            advance(milliseconds), result(call_id, str(milliseconds))]


def jwt_conversations():
    """A JWT taken and refused, its session kept while it bounds a subscription, timed to its end,
    renewed, ended by its identifier or its issuer, and its key found through the key set, for as
    many calls at once as it lets wait."""
    return [
        ('a request presenting a JWT that verifies runs in its credential\'s session, never its connection\'s',
         ['9.2.6', '13.1', '13.5', '13.8'], None, [
             login(1, 'ada'), result(1, '"ada"', OPENED),
             presenting(3, 'whoami', 'null', jwt(HS_GRACE)), result(3, '"grace"'),
             presenting(5, 'whoami', 'null', jwt(ES_GRACE)), result(5, '"grace"'),
             json_request(7, 'whoami', 'null'), result(7, '"ada"')]),
        # its exp at the wall clock's start: it holds 60 s past it, and not a millisecond more; echo admits
        # anyone, so its refusal is the credential's
        ('a JWT holds while the server\'s wall clock is before its exp plus 60 s, a millisecond either side',
         ['9.2.6', '13.8.9', '13.10.1'], None, [
             presenting(1, 'whoami', 'null', jwt(HS_AT_START)), result(1, '"grace"'),
             wall(LEEWAY - 1),
             presenting(3, 'whoami', 'null', jwt(HS_AT_START)), result(3, '"grace"'),
             wall(1),
             presenting(5, 'echo', '"x"', jwt(HS_AT_START)), failure(5, SESSION_REQUIRED, detail=DOES_NOT_HOLD)]),
        ('a JWT for another audience is refused SESSION_REQUIRED, whatever its procedure requires', ['9.2.6', '13.8.11'], None, [
            presenting(1, 'echo', '"x"', jwt(HS_OTHER_AUDIENCE)), failure(1, SESSION_REQUIRED, detail=DOES_NOT_HOLD),
            presenting(3, 'echo', '"y"', jwt(HS_GRACE)), result(3, '"y"')]),
        ('logout, in a credential\'s session, is refused ACCESS_DENIED, and its connection\'s session stays',
         ['9.2.6', '13.5'], None, [
             login(1, 'ada'), result(1, '"ada"', OPENED),
             presenting(3, 'logout', 'null', jwt(HS_GRACE)), failure(3, ACCESS_DENIED, detail=ENDS_NO_CONNECTIONS),
             json_request(5, 'whoami', 'null'), result(5, '"ada"')]),
        # one subscription per procedure and per session: none, two issuers' sessions, and a later request
        # of one of them, which holds nothing
        ('sessions of one connection subscribing to one procedure each hold their own: its connection\'s, and each credential\'s',
         ['11.3', '13.10'], None, [
             subscribe(1), result(1, 'null'),
             subscribing(3, jwt(HS_GRACE)), result(3, 'null'),
             subscribing(5, jwt(ES_GRACE)), result(5, 'null'),
             subscribing(7, jwt(HS_GRACE)), result(7, 'null'),
             tick(9, 1), notification(1, '1'), result(9, 'null'),
             ticked(11, 2, jwt(HS_GRACE)), notification(3, '2'), result(11, 'null'),
             ticked(13, 3, jwt(ES_GRACE)), notification(5, '3'), result(13, 'null')]),
        # one sub under two issuers names two sessions: the second, ending later, moves nothing of the
        # first's end, and its tick reaches no subscription of the first's
        ('two issuers presenting one sub are two sessions: the second moves nothing of the first\'s subscription',
         ['11.3', '13.10'], None, [
             subscribing(1, jwt(ES_GRACE)), result(1, 'null'),
             presenting(3, 'whoami', 'null', jwt(HS_RENEWED)), result(3, '"grace"'),
             ticked(5, 1, jwt(HS_RENEWED)), result(5, 'null'),
             ticked(7, 2, jwt(ES_GRACE)), notification(1, '2'), result(7, 'null'),
             armed(HOUR_END), advance(HOUR_END), failure(1, SESSION_REQUIRED, detail=CREDENTIAL_SESSION_ENDED)]),
        # renewed by whoami under the same identifier, its end moves to the later token's, its timer armed
        # anew from a fresh reading: the first token no longer holds, and its subscription does
        ('a JWT renewed under a subscription keeps it past the first token\'s end, until the renewed one\'s',
         ['11.3', '13.6', '13.10', '13.10.3'], None, [
             subscribing(1, jwt(HS_GRACE)), result(1, 'null'),
             armed(HOUR_END),
             presenting(3, 'whoami', 'null', jwt(HS_RENEWED)), result(3, '"grace"'),
             armed(HOUR_END + HOUR * 1000), advance(HOUR_END),
             presenting(5, 'whoami', 'null', jwt(HS_GRACE)), failure(5, SESSION_REQUIRED, detail=DOES_NOT_HOLD),
             ticked(7, 1, jwt(HS_RENEWED)), notification(1, '1'), result(7, 'null'),
             armed(HOUR * 1000), advance(HOUR * 1000), failure(1, SESSION_REQUIRED, detail=CREDENTIAL_SESSION_ENDED)]),
        ('a credential\'s session whose end lies past a timer\'s ceiling is timed in two steps, the wall clock read again at each',
         ['13.10', '13.10.3'], None, [
             subscribing(1, jwt(HS_30_DAYS)), result(1, 'null'),
             armed(2 ** 31 - 1), advance(2 ** 31 - 1),
             ticked(3, 1, jwt(HS_30_DAYS)), notification(1, '1'), result(3, 'null'),
             armed(444_576_353), advance(444_576_353), failure(1, SESSION_REQUIRED, detail=CREDENTIAL_SESSION_ENDED)]),
        # the wall clock set back takes effect at the next due, which reads it again and arms what is left
        ('a wall clock set by hand takes effect at the next due: a credential\'s session\'s end is read again, never counted down',
         ['13.10.2', '13.10.3'], None, [
             subscribing(1, jwt(HS_GRACE)), result(1, 'null'),
             armed(HOUR_END), wall(-1_000_000), advance(HOUR_END),
             armed(1_000_000), advance(1_000_000), failure(1, SESSION_REQUIRED, detail=CREDENTIAL_SESSION_ENDED)]),
        # endSession, on a connection of its own, ends grace's session under the HS256 issuer on both
        # connections that keep it, and nothing of the ES256 issuer's; the token still holds, and opens
        # it anew, since ending a session refuses no credential
        ('a credential\'s session ended by its identifier ends on every connection that keeps it, and a credential that still holds opens it anew',
         ['13.6', '13.10'], None, [
             opened('client'), opened('other'), opened('admin'),
             on(subscribing(1, jwt(HS_GRACE)), 'client'), on(result(1, 'null'), 'client'),
             on(subscribing(3, jwt(ES_GRACE)), 'client'), on(result(3, 'null'), 'client'),
             on(subscribing(1, jwt(HS_GRACE)), 'other'), on(result(1, 'null'), 'other'),
             on(json_request(1, 'endSession', GRACE), 'admin'), on(result(1, 'null'), 'admin'),
             on(failure(1, SESSION_REQUIRED, detail=CREDENTIAL_SESSION_ENDED), 'client'), on(failure(1, SESSION_REQUIRED, detail=CREDENTIAL_SESSION_ENDED), 'other'),
             on(ticked(5, 1, jwt(HS_GRACE)), 'client'), on(result(5, 'null'), 'client'),
             on(subscribing(7, jwt(HS_GRACE)), 'client'), on(result(7, 'null'), 'client'),
             on(ticked(9, 2, jwt(HS_GRACE)), 'client'), on(notification(7, '2'), 'client'), on(result(9, 'null'), 'client'),
             on(ticked(11, 3, jwt(ES_GRACE)), 'client'), on(notification(3, '3'), 'client'), on(result(11, 'null'), 'client')]),
        ('a call that subscribes, answered once its credential\'s session ended, opens it anew: the credential still holds',
         ['13.6', '13.10'], None, [
             opened('client'), opened('admin'),
             on(subscribing(1, jwt(HS_GRACE), hold=1), 'client'),
             on(json_request(1, 'endSession', GRACE), 'admin'), on(result(1, 'null'), 'admin'),
             on(ticked(3, 1, jwt(HS_GRACE)), 'client'), on(notification(1, '1'), 'client'), on(result(1, 'null'), 'client'), on(result(3, 'null'), 'client'),
             on(ticked(5, 2, jwt(HS_GRACE)), 'client'), on(notification(1, '2'), 'client'), on(result(5, 'null'), 'client')]),
        # endSessionsOf, on a connection of its own, ends every session of the HS256 issuer on every
        # connection that keeps one, grace's and carol's, and nothing of the ES256 issuer's under the
        # same sub; grace's token still holds, and its tick runs in a session no longer kept
        ('every credential\'s session of an issuer, ended by that issuer, ends on every connection that keeps one, and nothing of another issuer\'s, whatever its sub',
         ['13.6', '13.10'], None, [
             opened('client'), opened('other'), opened('admin'),
             on(subscribing(1, jwt(HS_GRACE)), 'client'), on(result(1, 'null'), 'client'),
             on(subscribing(3, jwt(ES_GRACE)), 'client'), on(result(3, 'null'), 'client'),
             on(subscribing(1, jwt(HS_CAROL)), 'other'), on(result(1, 'null'), 'other'),
             on(json_request(1, 'endSessionsOf', HS_ISSUER), 'admin'), on(result(1, 'null'), 'admin'),
             on(failure(1, SESSION_REQUIRED, detail=CREDENTIAL_SESSION_ENDED), 'client'), on(failure(1, SESSION_REQUIRED, detail=CREDENTIAL_SESSION_ENDED), 'other'),
             on(ticked(5, 1, jwt(ES_GRACE)), 'client'), on(notification(3, '1'), 'client'), on(result(5, 'null'), 'client'),
             on(ticked(7, 2, jwt(HS_GRACE)), 'client'), on(result(7, 'null'), 'client'),
             on(ticked(3, 3, jwt(HS_CAROL)), 'other'), on(result(3, 'null'), 'other')]),
        # a session's data, as a notification to a role reads it: the answer to a tick goes after its
        # notifications, so an answer with none before it shows that the role reached nobody
        ('a notification to a role reaches the sessions whose data holds it, and neither one without it nor a subscription in no session',
         ['11.3', '13.6', '13.10'], None, [
             subscribe(1), result(1, 'null'),
             subscribing(3, jwt(HS_ROLE)), result(3, 'null'),
             subscribing(5, jwt(HS_CAROL)), result(5, 'null'),
             tick_role(7, 1, 'admin'), notification(3, '1'), result(7, 'null')]),
        # the second token's end is the later: the session keeps its data, whichever comes last
        ('a JWT renewed without a role is no longer reached by it, though the first token is presented again after',
         ['13.10'], None, [
             subscribing(1, jwt(HS_ROLE)), result(1, 'null'),
             tick_role(3, 1, 'admin'), notification(1, '1'), result(3, 'null'),
             presenting(5, 'whoami', 'null', jwt(HS_NO_ROLE)), result(5, '"grace"'),
             presenting(7, 'whoami', 'null', jwt(HS_ROLE)), result(7, '"grace"'),
             tick_role(9, 2, 'admin'), result(9, 'null')]),
        ('a JWT that ends sooner than its session gives it no data, though it comes last',
         ['13.10'], None, [
             subscribing(1, jwt(HS_NO_ROLE)), result(1, 'null'),
             presenting(3, 'whoami', 'null', jwt(HS_ROLE_SOON)), result(3, '"grace"'),
             tick_role(5, 1, 'admin'), result(5, 'null')]),
        ('of two JWTs that end together, the one presented last gives its session\'s data',
         ['13.10'], None, [
             subscribing(1, jwt(HS_TIE_ROLE)), result(1, 'null'),
             presenting(3, 'whoami', 'null', jwt(HS_TIE)), result(3, '"grace"'),
             tick_role(5, 1, 'admin'), result(5, 'null'),
             presenting(7, 'whoami', 'null', jwt(HS_TIE_ROLE)), result(7, '"grace"'),
             tick_role(9, 2, 'admin'), notification(1, '2'), result(9, 'null')]),
        ('a subscription held in its connection\'s session is reached by what the session holds as the notification goes',
         ['11.3', '13.6'], None, [
             login(1, 'ada'), result(1, '"ada"', OPENED), subscribe(3), result(3, 'null'),
             login(5, 'bob'), result(5, '"bob"', OPENED),
             tick_role(7, 1, 'ada'), result(7, 'null'),
             tick_role(9, 2, 'bob'), notification(3, '2'), result(9, 'null')]),
        # the key set answers on the server's clock: a call presenting none, sent meanwhile, is answered first
        ('a call presenting none, sent while a JWT call resolves, is answered first', ['9.2'], None, [
            presenting(1, 'whoami', 'null', jwt(SET_GRACE)),
            json_request(3, 'echo', '"x"'), result(3, '"x"'),
            armed(KEY_SET_WAIT), advance(KEY_SET_WAIT), result(1, '"grace"')]),
        # each ask waits on the server's clock, and the rotated issuer answers its key at its first ask
        # alone, so a second ask would leave its token no key: a call whose kid the keys held name is
        # answered at once, inside each wait, which shows that no ask went before the minute's end. A
        # kid none names, a second after the first ask answered, waits for that ask's deadline, 59 s
        # on, then for the ask that goes then, its own
        ('a key set is asked once a minute at most for an issuer: a kid only it names is taken from its answer, then from the keys held; a kid none names within the minute waits for its end and the ask then, no ask going before, and is refused once that ask\'s answer does not name it',
         ['13.8.4', '13.9', '13.9.2', '13.9.4', '13.9.5'], None, [
             presenting(1, 'whoami', 'null', jwt(ROTATED_GRACE)),
             json_request(3, 'echo', '"x"'), result(3, '"x"'),
             armed(KEY_SET_WAIT), advance(KEY_SET_WAIT), result(1, '"grace"'),
             presenting(5, 'whoami', 'null', jwt(ROTATED_GRACE)), result(5, '"grace"'),
             presenting(7, 'echo', '"y"', jwt(ROTATED_UNNAMED)), armed(KEY_SET_DEADLINE - KEY_SET_WAIT),
             advance(KEY_SET_DEADLINE // 2 - KEY_SET_WAIT),
             presenting(9, 'whoami', 'null', jwt(ROTATED_GRACE)), result(9, '"grace"'),
             armed(KEY_SET_DEADLINE // 2), advance(KEY_SET_DEADLINE // 2),
             presenting(11, 'whoami', 'null', jwt(ROTATED_GRACE)), result(11, '"grace"'),
             armed(KEY_SET_WAIT), advance(KEY_SET_WAIT),
             failure(7, SESSION_REQUIRED, detail=DOES_NOT_HOLD)]),
        # the call cancelled waited for the deadline, which no call waits for once it left: no ask goes
        # then, so the next kid none names, past it, asks at once, and is refused on that ask's answer.
        # A side that asked at that deadline would find call 11 waiting on an ask that went before it
        # came, and hold it for the next deadline; one that asked within the minute would leave call 7
        # no key
        ('a call waiting for its issuer\'s minute to end leaves on its cancel, answered nothing, and no ask goes at a deadline no call waits for',
         ['10.2', '13.9', '13.9.5', '13.9.7'], None, [
             presenting(1, 'whoami', 'null', jwt(ROTATED_GRACE)),
             json_request(3, 'echo', '"x"'), result(3, '"x"'),
             armed(KEY_SET_WAIT), advance(KEY_SET_WAIT), result(1, '"grace"'),
             presenting(5, 'echo', '"y"', jwt(ROTATED_UNNAMED)), armed(KEY_SET_DEADLINE - KEY_SET_WAIT),
             advance(KEY_SET_DEADLINE // 2 - KEY_SET_WAIT),
             presenting(7, 'whoami', 'null', jwt(ROTATED_GRACE)), result(7, '"grace"'),
             cancel(5),
             presenting(5, 'whoami', 'null', jwt(ROTATED_GRACE)), result(5, '"grace"'),
             *slow(9, KEY_SET_DEADLINE // 2),
             presenting(11, 'echo', '"z"', jwt(ROTATED_UNNAMED)), armed(KEY_SET_WAIT), advance(KEY_SET_WAIT),
             failure(11, SESSION_REQUIRED, detail=DOES_NOT_HOLD)]),
        # the key set fails at once when asked for an issuer it does not name, so an ask would show as
        # PROCEDURE_FAILED; none goes, and nothing waits on the server's clock
        ('a key set is asked for the issuers it names alone: a token of another, whose kid no key names, is refused at once, asking nothing, the application\'s own issuers among them',
         ['9.2.6', '13.8.4', '13.9', '13.9.1'], None, [
             presenting(1, 'echo', '"x"', jwt(UNNAMED_GRACE)), failure(1, SESSION_REQUIRED, detail=DOES_NOT_HOLD),
             presenting(3, 'echo', '"y"', jwt(HS_UNNAMED)), failure(3, SESSION_REQUIRED, detail=DOES_NOT_HOLD),
             presenting(5, 'whoami', 'null', jwt(HS_GRACE)), result(5, '"grace"')]),
        # the stalled issuer's ask never settles: it fails at its deadline, for the call that waits on
        # it; a call that came meanwhile and cancelled left its own wait alone; past the deadline, the
        # next ask goes at once, with a deadline of its own
        ('a key set\'s ask that never settles fails at its deadline, a minute after it went, for the calls that wait on it, and the next ask goes',
         ['9.2.6', '10.2', '13.9', '13.9.2', '13.9.3'], None, [
             presenting(1, 'whoami', 'null', jwt(STALLED_GRACE)), armed(KEY_SET_DEADLINE), advance(KEY_SET_DEADLINE // 2),
             presenting(3, 'whoami', 'null', jwt(STALLED_GRACE)), cancel(3),
             armed(KEY_SET_DEADLINE // 2), advance(KEY_SET_DEADLINE // 2),
             failure(1, PROCEDURE_FAILED), report('exception'),
             presenting(5, 'whoami', 'null', jwt(STALLED_GRACE)), armed(KEY_SET_DEADLINE), advance(KEY_SET_DEADLINE),
             failure(5, PROCEDURE_FAILED), report('exception')]),
        # the rotated issuer's kid is the first issuer's too: its ask goes all the same, and its key
        # is held beside the first issuer's, which still serves
        ('a kid that another issuer\'s key names asks the key set for the token\'s own issuer, whose answer verifies it',
         ['13.8.4', '13.9', '13.9.5'], None, [
             presenting(1, 'whoami', 'null', jwt(SET_GRACE)), armed(KEY_SET_WAIT), advance(KEY_SET_WAIT), result(1, '"grace"'),
             presenting(3, 'whoami', 'null', jwt(ROTATED_GRACE)), armed(KEY_SET_WAIT), advance(KEY_SET_WAIT), result(3, '"grace"'),
             presenting(5, 'whoami', 'null', jwt(SET_GRACE)), result(5, '"grace"')]),
        # the rotated issuer answers its key at the first ask alone: held from its answer, a second in,
        # it serves until ten minutes past that answer, and a millisecond short of them; at them, the
        # token waits on a new ask, whose answer no longer names its kid
        ('a key set\'s keys are held ten minutes from its answer, a millisecond either side: past them, a token they would serve waits on a new ask, whose answer replaces them, a key it no longer answers refused',
         ['13.8.4', '13.9', '13.9.4', '13.9.5'], None, [
             presenting(1, 'whoami', 'null', jwt(ROTATED_GRACE)), armed(KEY_SET_WAIT), advance(KEY_SET_WAIT), result(1, '"grace"'),
             *slow(3, KEYS_HELD - 1),
             presenting(5, 'whoami', 'null', jwt(ROTATED_GRACE)), result(5, '"grace"'),
             *slow(7, 1),
             presenting(9, 'echo', '"x"', jwt(ROTATED_GRACE)), armed(KEY_SET_WAIT), advance(KEY_SET_WAIT),
             failure(9, SESSION_REQUIRED, detail=DOES_NOT_HOLD)]),
        # the kid-less issuer's key and tokens carry no kid: at a cold start no key of its issuer serves,
        # so its token asks, and is verified by the answer; held ten minutes from it, a second in, they
        # serve until then, and past them the token asks again
        ('a token without a kid, of an issuer the key set names, waits on that issuer\'s keys while none of them serve: at a cold start it asks, and once the keys answered are past their ten minutes it asks again',
         ['13.8.4', '13.9', '13.9.4', '13.9.5'], None, [
             presenting(1, 'whoami', 'null', jwt(KIDLESS_GRACE)),
             json_request(3, 'echo', '"x"'), result(3, '"x"'),
             armed(KEY_SET_WAIT), advance(KEY_SET_WAIT), result(1, '"grace"'),
             presenting(5, 'whoami', 'null', jwt(KIDLESS_GRACE)), result(5, '"grace"'),
             *slow(7, KEYS_HELD),
             presenting(9, 'whoami', 'null', jwt(KIDLESS_GRACE)), armed(KEY_SET_WAIT), advance(KEY_SET_WAIT),
             result(9, '"grace"')]),
        # the interop key set lets two calls wait for one issuer's deadline at once, and counts no call
        # that waits on its ask. At a cold start three wait on the one ask, none refused. Within the
        # minute two wait for the deadline and a third is refused at once, unreported; a call whose key
        # serves waits for nothing, and a call that leaves frees its place. At the deadline the two wait
        # on the ask then, holding no place, and three more come while it is under way: its answer
        # refuses the two, which it judges, and moves the three onto the deadline, the first two taking
        # the places and the third refused as it moves, as a call that comes after them is. The calls
        # answered at one instant are each on a connection of their own, so that each is expected on
        # its own
        ('a key set lets maximumWaitingCalls calls wait for an issuer\'s deadline at once, a call that waits on its ask never counted: however many wait on an ask, none is refused; one more for the deadline is refused CAPACITY_EXCEEDED at once, and one an answer moves onto a deadline that holds them as it moves, neither reported, while a call whose key serves and a call that comes once one left are not',
         ['8.2', '9.2.6', '13.9', '13.9.6'], None, [
             opened('a'), opened('b'), opened('c'), opened('d'),
             on(presenting(1, 'whoami', 'null', jwt(SET_GRACE)), 'a'), armed(KEY_SET_WAIT),
             on(presenting(1, 'whoami', 'null', jwt(SET_GRACE)), 'b'),
             on(presenting(1, 'whoami', 'null', jwt(SET_GRACE)), 'c'),
             armed(KEY_SET_WAIT), advance(KEY_SET_WAIT),
             on(result(1, '"grace"'), 'a'), on(result(1, '"grace"'), 'b'), on(result(1, '"grace"'), 'c'),
             on(presenting(3, 'echo', '"x"', jwt(SET_UNNAMED)), 'a'), armed(KEY_SET_DEADLINE - KEY_SET_WAIT),
             on(presenting(3, 'echo', '"y"', jwt(SET_UNNAMED)), 'b'),
             on(presenting(3, 'echo', '"z"', jwt(SET_UNNAMED)), 'c'), on(failure(3, CAPACITY_EXCEEDED, detail=issuer_waits(SET['issuer'])), 'c'),
             on(presenting(5, 'whoami', 'null', jwt(SET_GRACE)), 'c'), on(result(5, '"grace"'), 'c'),
             on(cancel(3), 'a'),
             on(presenting(7, 'echo', '"z"', jwt(SET_UNNAMED)), 'c'),
             armed(KEY_SET_DEADLINE - KEY_SET_WAIT), advance(KEY_SET_DEADLINE - KEY_SET_WAIT), armed(KEY_SET_WAIT),
             on(presenting(5, 'echo', '"x"', jwt(SET_UNNAMED)), 'a'),
             on(presenting(1, 'echo', '"w"', jwt(SET_UNNAMED)), 'd'),
             on(presenting(3, 'echo', '"w"', jwt(SET_UNNAMED)), 'd'),
             armed(KEY_SET_WAIT), advance(KEY_SET_WAIT),
             on(failure(3, SESSION_REQUIRED, detail=DOES_NOT_HOLD), 'b'),
             on(failure(7, SESSION_REQUIRED, detail=DOES_NOT_HOLD), 'c'),
             on(failure(3, CAPACITY_EXCEEDED, detail=issuer_waits(SET['issuer'])), 'd'),
             on(presenting(9, 'echo', '"z"', jwt(SET_UNNAMED)), 'c'), on(failure(9, CAPACITY_EXCEEDED, detail=issuer_waits(SET['issuer'])), 'c'),
             armed(KEY_SET_DEADLINE - KEY_SET_WAIT), advance(KEY_SET_DEADLINE - KEY_SET_WAIT),
             armed(KEY_SET_WAIT), advance(KEY_SET_WAIT),
             on(failure(5, SESSION_REQUIRED, detail=DOES_NOT_HOLD), 'a'),
             on(failure(1, SESSION_REQUIRED, detail=DOES_NOT_HOLD), 'd')]),
    ]


# the wall clock's start in milliseconds since the epoch, which an ELSEWHERE's end is written against
EPOCH = START * 1000

# an ELSEWHERE's block: the scheme 3 and no bytes, its credential what its transport carried
ELSEWHERE_BLOCK = '00 03 00 00'


def elsewhere(call_id, procedure, value, carried=None):
    return {**presenting(call_id, procedure, value, ELSEWHERE_BLOCK), **({'carried': carried} if carried else {})}


def carrying(step, carried):
    # a send beside which its transport carried a credential, whatever its envelope presents
    return {**step, 'carried': carried}


def elsewhere_opening(call_id, procedure, data, total, carried):
    # a request that opens a transfer and presents ELSEWHERE: TRANSFER, the total on 8 bytes, then the
    # CREDENTIAL block, the last; its first bytes after
    return carrying(request(call_id, procedure, hexadecimal(data), flags=0x0C, words=6,
                            tail=f'{word(total, 8)}  {ELSEWHERE_BLOCK}'), carried)


def elsewhere_conversations():
    """9.2, step 6, 10.2 and 13.10: an ELSEWHERE, which the interop server's verifier resolves from what
    its transport carried (interop-service.json, credentials.elsewhere): at once, or once the timer a
    value asks for fires on the server's clock, whatever its call's signal, so that a settling can
    come once its call ended. None subscribes, so no credential's session is kept past its call."""
    return [
        # an auth-scheme is compared case-insensitively (RFC 9110 §11.1), and a call presenting none
        # runs in its connection's session, whatever its transport carried
        ('an ELSEWHERE is resolved by the server\'s verifier from what its transport carried, and its call runs in that credential\'s session, never announced: whoami answers the sub it names',
         ['9.2.6', '13.1', '13.11', '15.1'], None, [
             elsewhere(1, 'whoami', 'null', 'Interop sub=ada'), result(1, '"ada"'),
             elsewhere(3, 'whoami', 'null', 'interop sub=bob'), result(3, '"bob"'),
             carrying(json_request(5, 'whoami', 'null'), 'Interop sub=ada'), failure(5, SESSION_REQUIRED, detail=CALL_IN_NO_SESSION)]),
        # echo admits anyone: a credential that does not hold is refused all the same. The first is a
        # bearer token, RFC 6750's own example, of which the verifier's grammar holds nothing
        ('an ELSEWHERE its verifier does not hold is refused SESSION_REQUIRED, whatever its procedure requires, its detail saying the credential does not hold',
         ['9.2.6', '13.5', '13.11'], None, [
             elsewhere(1, 'echo', '"x"', 'Bearer mF_9.B5f-4.1JqM'), failure(1, SESSION_REQUIRED, detail=DOES_NOT_HOLD),
             elsewhere(3, 'echo', '"y"', 'Interop sub=Ada'), failure(3, SESSION_REQUIRED, detail=DOES_NOT_HOLD)]),
        ('an ELSEWHERE whose verifier fails is answered PROCEDURE_FAILED, and reported, never SESSION_REQUIRED',
         ['9.2.6', '13.11'], None, [
             elsewhere(1, 'whoami', 'null', 'Interop fail=true'), failure(1, PROCEDURE_FAILED), report('exception')]),
        # the first timer is armed before the cancel goes, so its verifier was asked; the second call on
        # call id 1 still resolves when the first one's settling comes, which must not answer it
        ('a verifier that settles late, its call cancelled meanwhile: the call is answered nothing, its call id is free again at once, and the late settling is dropped in silence',
         ['9.4', '10.2', '13.11'], None, [
             elsewhere(1, 'whoami', 'null', 'Interop sub=ada, after=1000'), armed(1000), cancel(1),
             elsewhere(1, 'whoami', 'null', 'Interop sub=bob, after=2000'), armed(2000), advance(1000),
             armed(1000), advance(1000), result(1, '"bob"')]),
        ('a verifier that fails late, its call cancelled meanwhile, is dropped in silence: neither answered nor reported',
         ['10.2'], None, [
             elsewhere(1, 'whoami', 'null', 'Interop fail=true, after=1000'), armed(1000), cancel(1),
             armed(1000), advance(1000), json_request(3, 'echo', '"y"'), result(3, '"y"')]),
        ('a connection that closes while a credential resolves ends its call, and its verifier\'s late failure is dropped in silence',
         ['9.10'], None, [
             elsewhere(1, 'whoami', 'null', 'Interop fail=true, after=1000'), armed(1000), {'close': True},
             advance(1000)]),
        # 9.2: a resolution holds back no other call of its connection
        ('a call presenting none, sent while an ELSEWHERE call resolves, is answered first', ['9.2'], None, [
            elsewhere(1, 'whoami', 'null', 'Interop sub=ada, after=1000'), armed(1000),
            json_request(3, 'echo', '"y"'), result(3, '"y"'),
            armed(1000), advance(1000), result(1, '"ada"')]),
        # an opening of 64 bytes carries 40 of its payload behind 24 of header; nothing goes out before
        # the echo's answer, no credit among it
        ('a transfer\'s opening presenting ELSEWHERE gets no credit until its verifier settles', ['12.3', '12.3.1'], CHUNKED, [
            elsewhere_opening(1, 'echo', ECHOED[:40], 100, 'Interop sub=ada, after=1000'), armed(1000),
            json_request(3, 'echo', '"y"'), result(3, '"y"'),
            armed(1000), advance(1000), credited(1, 100),
            chunk_in(1, 40, ECHOED[40:88], False), chunk_in(1, 88, ECHOED[88:], True),
            result_opening(1, ECHOED[:28], 100),
            credit_in(1, 100), chunk_out(1, 28, ECHOED[28:76], False), chunk_out(1, 76, ECHOED[76:], True)]),
        # the second comes while its end lies a second ahead, and settles as the wall clock reaches it
        ('an ELSEWHERE whose end the wall clock has reached as its verifier settles does not hold, and one a millisecond short of it holds',
         ['13.10.4', '13.11'], None, [
             elsewhere(1, 'whoami', 'null', f'Interop sub=ada, after=1000, end={EPOCH + 1001}'), armed(1000),
             advance(1000), result(1, '"ada"'),
             elsewhere(3, 'whoami', 'null', f'Interop sub=bob, after=1000, end={EPOCH + 2000}'), armed(1000),
             advance(1000), failure(3, SESSION_REQUIRED, detail=DOES_NOT_HOLD)]),
    ]

# the protocol's own service and its one procedure (13.13, 16.3)
PROTOCOL_SERVICE, AUTHENTICATE = 0, 1
# the end of an access token whose verifier's grammar gives none: an hour
AN_HOUR = 3_600_000


def authenticate(call_id, token, **options):
    # its payload is Bearer, a space and the token, never quoted: no JSON; bytes go as they are
    payload = token if isinstance(token, bytes) else f'Bearer {token}'.encode('ascii')
    return request(call_id, AUTHENTICATE, hexadecimal(payload), service_id=PROTOCOL_SERVICE, **options)


def authenticated(call_id, left=AN_HOUR, name=None):
    # its answer: the milliseconds its session has left, on 4 bytes; one that opens a session announces
    # it, its token named, and so does one that renews it, changed or not (13.3)
    step = {'expect': {'kind': RESULT, 'callId': call_id, 'payload': word(left, 4), 'credential': OPENED}}
    return step if name is None else named(step, name)


def expiring(seconds, sub='ada'):
    return f'{sub}.exp-{START + seconds}'


def under_sid(sid, seconds=HOUR):
    # grace's JWT of the HS256 issuer, under a session of her own
    return jwt(hs256({**access(jti=f'at-sid-{sid}', exp=START + seconds), 'sid': sid}))


def as_session(call_id, procedure, value, name='ada'):
    return presenting(call_id, procedure, value, opaque(f'<{name}>'))


def subscribe_in_session(call_id, name='ada'):
    return json_request(call_id, 'ticks', 'null', flags=0x18, words=8, tail=opaque(f'<{name}>'))


def authenticated_conversations():
    """13.13 and 16.3: a connection authenticated by the protocol's own procedure, its token resolved by
    the interop server's verifier of access tokens. The token is in the payload, whatever the transport
    carries, so each plays over every one."""
    no_session = {'detail': CALL_IN_NO_SESSION}
    refused = {'detail': DOES_NOT_HOLD}

    return [
        # the calls after it arm nothing: the verifier was asked once
        ('a connection authenticates once: its calls presenting OPAQUE, or none, run in the session its token resolved to, its verifier asked once',
         ['9.2.6', '13.1', '13.3', '13.13', '13.13.1', '16.3.1'], None, [
             authenticate(1, 'ada.after-1000'), armed(1000), advance(1000), authenticated(1, name='ada'),
             as_session(3, 'whoami', 'null'), result(3, '"ada"'),
             as_session(5, 'whoami', 'null'), result(5, '"ada"'),
             json_request(7, 'whoami', 'null'), result(7, '"ada"')]),
        # 60,000 ms left, a second later 59,000, then past what a timer holds
        ('an authentication is answered the milliseconds its session has left on the wall clock, 2³¹ − 1 at most',
         ['13.13.4'], None, [
             authenticate(1, expiring(60)), authenticated(1, 60_000, 'ada'),
             authenticate(3, f'ada.after-1000.exp-{START + 60}'), armed(1000), advance(1000),
             authenticated(3, 59_000),
             authenticate(5, expiring(2 ** 31 // 1000 + 60)), authenticated(5, 2 ** 31 - 1)]),
        # RFC 6750's own token, one whose end has come, one of another audience, then a verifier that fails
        ('a token that does not hold, of another audience, whose end has come, or whose verifier fails, is refused, and its connection stays as it was',
         ['9.0', '13.11', '13.13.1'], None, [
             authenticate(1, 'mF_9.B5f-4.1JqM'), failure(1, SESSION_REQUIRED, **refused),
             authenticate(3, 'ada'), authenticated(3, name='ada'),
             authenticate(5, 'mF_9.B5f-4.1JqM'), failure(5, SESSION_REQUIRED, **refused),
             authenticate(7, expiring(0)), failure(7, SESSION_REQUIRED, **refused),
             authenticate(9, 'ada.aud-other'), failure(9, SESSION_REQUIRED, **refused),
             authenticate(11, 'FAIL'), failure(11, PROCEDURE_FAILED), report('exception'),
             as_session(13, 'whoami', 'null'), result(13, '"ada"')]),
        # empty, no token, a space last, a line break, an octet past ASCII, and another auth-scheme, which
        # the server's ELSEWHERE verifier would take
        ('an authentication whose payload is no bearer token is answered PAYLOAD_UNDECODABLE, no verifier asked',
         ['13.13.1'], None, [
             step for index, payload in enumerate((b'', b'Bearer ', b'Bearer ada ', b'Bearer ada\r\n', b'Bearer ad\xC3\xA9', b'Interop sub=ada'))
             for step in (authenticate(2 * index + 1, payload),
                          failure(2 * index + 1, PAYLOAD_UNDECODABLE, detail=NOT_A_BEARER_TOKEN))]),
        # while its session holds, then once it ended, which an answer told
        ('a token of another person than the one a connection authenticated as is refused ACCESS_DENIED, its session ended or not',
         ['13.13.2'], None, [
             authenticate(1, expiring(1)), authenticated(1, 1000, 'ada'),
             authenticate(3, 'bob'), failure(3, ACCESS_DENIED, detail=AUTHENTICATED_AS_ANOTHER),
             as_session(5, 'whoami', 'null'), result(5, '"ada"'),
             json_request(7, 'slow', '{"milliseconds":1000}'), armed(1000), advance(1000), result(7, '1000', ENDED),
             authenticate(9, 'bob'), failure(9, ACCESS_DENIED, detail=AUTHENTICATED_AS_ANOTHER)]),
        ('a connection its application gave a session keeps it, and refuses an authentication ACCESS_DENIED',
         ['13.13.2'], None, [
             login(1, 'carol'), named(result(1, '"carol"', OPENED), 'carol'),
             authenticate(3, 'ada'), failure(3, ACCESS_DENIED, detail=APPLICATIONS_SESSION),
             as_session(5, 'whoami', 'null', 'carol'), result(5, '"carol"')]),
        # none runs in none, its token is refused, and what is opened anew has a token of its own
        ('past the end of the session a connection authenticated, its token is refused and a call presenting none runs in none, until it authenticates again under a token drawn anew',
         ['9.2.6', '13.2', '13.13.3', '13.13.5'], None, [
             authenticate(1, expiring(1)), authenticated(1, 1000, 'ada'),
             json_request(3, 'slow', '{"milliseconds":1000}'), armed(1000), advance(1000), result(3, '1000', ENDED),
             as_session(5, 'echo', '"x"'), failure(5, SESSION_REQUIRED, **refused),
             json_request(7, 'whoami', 'null'), failure(7, SESSION_REQUIRED, **no_session),
             authenticate(9, 'ada'), authenticated(9, name='again'),
             as_session(11, 'whoami', 'null'), failure(11, SESSION_REQUIRED, **refused),
             as_session(13, 'whoami', 'null', 'again'), result(13, '"ada"')]),
        # while its session holds, then once it ended, which an answer told
        ('an application sets no session on a connection that authenticated, its session ended or not',
         ['13.13.5'], None, [
             authenticate(1, expiring(1)), authenticated(1, 1000, 'ada'),
             login(3, 'carol'), failure(3, PROCEDURE_FAILED, detail=''), report('exception'),
             json_request(5, 'whoami', 'null'), result(5, '"ada"'),
             json_request(7, 'slow', '{"milliseconds":1000}'), armed(1000), advance(1000), result(7, '1000', ENDED),
             login(9, 'carol'), failure(9, PROCEDURE_FAILED, detail=''), report('exception'),
             json_request(11, 'whoami', 'null'), failure(11, SESSION_REQUIRED, **no_session)]),
        # the call runs with its own end, and the session authenticated keeps the one it had
        ('a call that presents a token of the same person moves nothing of the session its connection authenticated',
         ['13.10', '13.13.5'], None, [
             authenticate(1, expiring(2)), authenticated(1, 2000, 'ada'),
             subscribe_in_session(3), result(3, 'null'), armed(2000),
             elsewhere(5, 'whoami', 'null', 'Bearer ada'), result(5, '"ada"'),
             armed(2000), advance(2000), failure(3, SESSION_REQUIRED, credential=ENDED, detail=CREDENTIAL_SESSION_ENDED)]),
        # one held as nobody, then one made once that session ended: the connection's, each reads and
        # ends with the session it holds, and a call in that session holds no second one
        ('a subscription made before its connection authenticated, or between two of its sessions, is heard in the next and ends with it',
         ['11.3', '13.6', '13.13.5'], None, [
             subscribe(1), result(1, 'null'),
             authenticate(3, expiring(1) + '.role-admin'), authenticated(3, 1000, 'ada'),
             tick_role(5, 1, 'admin'), notification(1, '1'), result(5, 'null'),
             subscribe_in_session(7), result(7, 'null'),
             as_session(9, 'tick', '{"value":2}'), notification(1, '2'), result(9, 'null'),
             armed(1000), advance(1000), failure(1, SESSION_REQUIRED, credential=ENDED, detail=CREDENTIAL_SESSION_ENDED),
             subscribe(11), result(11, 'null'), tick_role(13, 3, 'admin'), result(13, 'null'),
             authenticate(15, expiring(3) + '.role-admin'), authenticated(15, 2000, 'again'),
             tick_role(17, 4, 'admin'), notification(11, '4'), result(17, 'null'),
             armed(2000), advance(2000), failure(11, SESSION_REQUIRED, credential=ENDED, detail=CREDENTIAL_SESSION_ENDED)]),
        # the sooner end's request came last, and gives the session nothing, before its own end or past it
        ('a session two access tokens of one identifier share has the data of the one whose end it keeps',
         ['13.10'], None, [
             carrying(json_request(1, 'ticks', 'null', flags=0x18, words=4, tail=ELSEWHERE_BLOCK), f'Bearer {expiring(3)}.role-admin'),
             result(1, 'null'), armed(3000),
             elsewhere(3, 'whoami', 'null', f'Bearer {expiring(1)}.role-reader'), result(3, '"ada"'),
             tick_role(5, 1, 'reader'), result(5, 'null'),
             tick_role(7, 2, 'admin'), notification(1, '2'), result(7, 'null'),
             *slow(9, 1000), tick_role(11, 3, 'admin'), notification(1, '3'), result(11, 'null')]),
        # each token an issuer gives may name a session of its own; endSession names the person alone
        ('an authentication renewed under another sid of the same person keeps its subscriptions, and ends by the person\'s sub',
         ['13.10', '13.13.2', '13.13.3'], None, [
             opened('client'), opened('admin'),
             on(authenticate(1, expiring(1) + '.sid-phone'), 'client'), on(authenticated(1, 1000, 'ada'), 'client'),
             on(subscribe_in_session(3), 'client'), on(result(3, 'null'), 'client'), armed(1000),
             on(authenticate(5, expiring(3) + '.sid-laptop'), 'client'), on(authenticated(5, 3000), 'client'), armed(3000),
             on(json_request(1, 'endSession', '{"issuer":"%s","sub":"ada"}' % ACCESS_ISSUER), 'admin'), on(result(1, 'null'), 'admin'),
             on(failure(3, SESSION_REQUIRED, credential=ENDED, detail=CREDENTIAL_SESSION_ENDED), 'client')]),
        ('a sid ends its session alone, and a sub every session of its person, whatever its sid',
         ['13.10'], None, [
             opened('client'), opened('other'), opened('admin'),
             on(subscribing(1, under_sid('phone')), 'client'), on(result(1, 'null'), 'client'),
             on(subscribing(1, under_sid('laptop')), 'other'), on(result(1, 'null'), 'other'),
             on(subscribing(3, jwt(HS_GRACE)), 'other'), on(result(3, 'null'), 'other'),
             on(json_request(1, 'endSession', '{"issuer":"%s","sid":"phone"}' % ISSUERS['HS256']), 'admin'), on(result(1, 'null'), 'admin'),
             on(failure(1, SESSION_REQUIRED, detail=CREDENTIAL_SESSION_ENDED), 'client'),
             on(json_request(3, 'endSession', GRACE), 'admin'), on(result(3, 'null'), 'admin'),
             on(failure(1, SESSION_REQUIRED, detail=CREDENTIAL_SESSION_ENDED), 'other'),
             on(failure(3, SESSION_REQUIRED, detail=CREDENTIAL_SESSION_ENDED), 'other')]),
        # the subscription's timer is armed for the end it is first kept with, then again as it moves
        ('an authentication renewed keeps its session\'s token and its subscriptions, their end moved later',
         ['13.3', '13.10', '13.13.3', '13.13.4'], None, [
             authenticate(1, expiring(1)), authenticated(1, 1000, 'ada'),
             subscribe_in_session(3), result(3, 'null'), armed(1000),
             authenticate(5, expiring(3)), authenticated(5, 3000), armed(3000),
             advance(1000), as_session(7, 'tick', '{"value":1}'), notification(3, '1'), result(7, 'null'),
             armed(2000), advance(2000), failure(3, SESSION_REQUIRED, credential=ENDED, detail=CREDENTIAL_SESSION_ENDED),
             as_session(9, 'whoami', 'null'), failure(9, SESSION_REQUIRED, **refused)]),
        ('an authentication renewed with a sooner end ends its connection\'s subscriptions at that end',
         ['13.10', '13.13.3'], None, [
             authenticate(1, expiring(3)), authenticated(1, 3000, 'ada'),
             subscribe_in_session(3), result(3, 'null'), armed(3000),
             authenticate(5, expiring(1)), authenticated(5, 1000), armed(1000),
             advance(1000), failure(3, SESSION_REQUIRED, credential=ENDED, detail=CREDENTIAL_SESSION_ENDED)]),
        # the first settles last, and must not take the later one's place
        ('of two authentications that settle in the other order than they came, the one that came last counts',
         ['13.13.3'], None, [
             authenticate(1, f'ada.after-2000.exp-{START + 3}'), armed(2000),
             authenticate(3, f'ada.after-1000.exp-{START + 60}'), armed(1000), advance(1000), authenticated(3, 59_000, 'ada'),
             armed(1000), advance(1000), authenticated(1, 58_000),
             *slow(5, 1000), as_session(7, 'whoami', 'null'), result(7, '"ada"')]),
        # its first chunk opened it, before the other came: the other's end counts, whatever comes last
        ('an authentication that comes as a transfer takes its place as it opens, not as it is whole',
         ['12.1', '13.13.3'], CHUNKED, [
             authentication_opening(1, SOONER_TOKEN[:44], len(SOONER_TOKEN)), credited(1, len(SOONER_TOKEN)),
             authenticate(3, 'a' * 32), authenticated(3, name='a'),
             chunk_in(1, 44, SOONER_TOKEN[44:], True), authenticated(1)]),
        ('an authentication cancelled while its verifier waits leaves its connection as it was', ['10.2', '13.13.1'], None, [
            authenticate(1, 'ada.after-1000'), armed(1000), cancel(1), armed(1000), advance(1000),
            json_request(3, 'whoami', 'null'), failure(3, SESSION_REQUIRED, **no_session)]),
        # an opening of 64 bytes holds 44 of its payload, 50 long
        ('an authentication past chunkBytes comes as a transfer', ['12.1', '13.13'], CHUNKED, [
            authentication_opening(1, LONG_TOKEN[:44], len(LONG_TOKEN)), credited(1, len(LONG_TOKEN)),
            chunk_in(1, 44, LONG_TOKEN[44:], True), armed(1000), advance(1000), authenticated(1, name='a'),
            as_session(3, 'whoami', 'null', 'a'), result(3, '"%s"' % ('a' * 32))]),
        ('a transport that takes procedures of its own list takes an authentication all the same', ['9.11', '16.3'], None, [
            opened_as('client', [(SERVICE_ID, PROCEDURES['whoami'])]),
            on(authenticate(1, 'ada'), 'client'), on(authenticated(1, name='ada'), 'client'),
            on(as_session(3, 'whoami', 'null'), 'client'), on(result(3, '"ada"'), 'client')]),
        ('an ELSEWHERE whose transport carried a bearer token runs in the session the verifier of access tokens makes of it',
         ['9.2.6', '13.11'], None, [
             elsewhere(1, 'whoami', 'null', 'Bearer ada'), result(1, '"ada"'),
             elsewhere(3, 'whoami', 'null', 'bearer bob'), result(3, '"bob"'),
             elsewhere(5, 'whoami', 'null', 'Bearer mF_9.B5f-4.1JqM'), failure(5, SESSION_REQUIRED, **refused)]),
        # one identifier, whichever way the token came: two connections, one that authenticated and one
        # whose transport carried the token, each a subscription
        ('a person\'s sessions end by one identifier, the one a connection authenticated and the one an ELSEWHERE opened alike',
         ['13.10', '13.11', '13.13.5'], None, [
             opened('client'), opened('other'), opened('admin'),
             on(authenticate(1, 'ada'), 'client'), on(authenticated(1, name='ada'), 'client'),
             on(subscribe_in_session(3), 'client'), on(result(3, 'null'), 'client'), armed(AN_HOUR),
             on(carrying(json_request(1, 'ticks', 'null', flags=0x18, words=4, tail=ELSEWHERE_BLOCK), 'Bearer ada'), 'other'),
             on(result(1, 'null'), 'other'), armed(AN_HOUR),
             on(json_request(1, 'endSession', '{"issuer":"%s","sub":"ada"}' % ACCESS_ISSUER), 'admin'), on(result(1, 'null'), 'admin'),
             on(failure(3, SESSION_REQUIRED, credential=ENDED, detail=CREDENTIAL_SESSION_ENDED), 'client'),
             on(failure(1, SESSION_REQUIRED, detail=CREDENTIAL_SESSION_ENDED), 'other')]),
        ('the sessions of an access token\'s issuer end by that issuer, what each connection authenticated among them, and a token that still holds opens one anew',
         ['13.10', '13.13.5'], None, [
             opened('client'), opened('admin'),
             on(authenticate(1, 'ada'), 'client'), on(authenticated(1, name='ada'), 'client'),
             on(json_request(1, 'endSessionsOf', '{"issuer":"%s"}' % ACCESS_ISSUER), 'admin'), on(result(1, 'null'), 'admin'),
             on(as_session(3, 'whoami', 'null'), 'client'), on(failure(3, SESSION_REQUIRED, credential=ENDED, **refused), 'client'),
             on(authenticate(5, 'ada'), 'client'), on(authenticated(5, name='again'), 'client'),
             on(as_session(7, 'whoami', 'null', 'again'), 'client'), on(result(7, '"ada"'), 'client')]),
    ]



# a payload of 50 bytes, its sub of 32, the longest the verifier's grammar holds
LONG_TOKEN = b'Bearer ' + b'a' * 32 + b'.after-1000'
# the same person's, its end three seconds past the wall clock's start
SOONER_TOKEN = b'Bearer ' + b'a' * 32 + b'.exp-%d' % (START + 3)


def authentication_opening(call_id, data, total):
    # an authentication that opens a transfer: TRANSFER, the total on 8 bytes
    return authenticate(call_id, data, flags=0x04, words=5, tail=word(total, 8))


ACCESS_ISSUER = SERVICE['credentials']['accessToken']['issuer']


TWO_CALLS = {'maximumAnsweringCalls': 2}
ONE_CALL = {'maximumAnsweringCalls': 1}

# a slow deaf to its signal, padded by a member it ignores to 100 bytes, which comes as a transfer under
# chunks of 64: its opening carries 44 bytes, then a chunk 48, then the last 8
PADDED_DEAF = (DEAF[:-1] + ',"pad":"' + 'a' * 56 + '"}').encode('utf-8')
assert len(PADDED_DEAF) == 100


def deaf_transfer(call_id):
    # a request to slow, deaf to its signal, that comes as a transfer, credited to its total and whole
    return [opening(call_id, 'slow', PADDED_DEAF[:44], 100), credited(call_id, 100),
            chunk_in(call_id, 44, PADDED_DEAF[44:92], False), chunk_in(call_id, 92, PADDED_DEAF[92:], True)]


def echoed_transfer(call_id):
    # a request to echo that comes as a transfer, credited, whole, and answered by a transfer its client
    # credits to its last chunk
    return [opening(call_id, 'echo', ECHOED[:44], 100), credited(call_id, 100),
            chunk_in(call_id, 44, ECHOED[44:92], False), chunk_in(call_id, 92, ECHOED[92:], True),
            result_opening(call_id, ECHOED[:28], 100),
            credit_in(call_id, 100), chunk_out(call_id, 28, ECHOED[28:76], False), chunk_out(call_id, 76, ECHOED[76:], True)]


def answering_calls_conversations():
    """9.2, step 3, and 9.1: the calls a connection has its side answer at once, two here, which a
    request past them is refused for before anything else of it is read, and which the side's own
    commands to its client keep to before they go."""
    return [
        # each slow answers on the server's clock; the second's timer is due a second after the first's
        ('past the calls its peer has it answer on a connection, a request is answered CAPACITY_EXCEEDED, the calls it answers untouched, and one is taken once a call ends',
         ['8.2', '9.2.3', '12.2.10'], TWO_CALLS, [
             json_request(1, 'slow', '{"milliseconds":1000}'), armed(1000),
             json_request(3, 'slow', '{"milliseconds":2000}'), armed(2000),
             json_request(5, 'echo', '"x"'), failure(5, CAPACITY_EXCEEDED, detail=answered_at_once(2)),
             armed(1000), advance(1000), result(1, '1000'),
             json_request(7, 'echo', '"y"'), result(7, '"y"'),
             armed(1000), advance(1000), result(3, '2000')]),
        ('a cancel frees its call\'s place at once', ['9.2.3', '10.2'], TWO_CALLS, [
            json_request(1, 'slow', SLOW), json_request(3, 'slow', SLOW),
            json_request(5, 'echo', '"x"'), failure(5, CAPACITY_EXCEEDED, detail=answered_at_once(2)),
            cancel(1), json_request(7, 'echo', '"y"'), result(7, '"y"'), cancel(3)]),
        # the key set answers on the server's clock, a second after it is asked
        ('a call whose credential still resolves holds its place', ['9.2.3', '9.2.6', '13.9'], TWO_CALLS, [
            presenting(1, 'whoami', 'null', jwt(SET_GRACE)), armed(KEY_SET_WAIT),
            json_request(3, 'slow', SLOW),
            json_request(5, 'echo', '"x"'), failure(5, CAPACITY_EXCEEDED, detail=answered_at_once(2)),
            armed(KEY_SET_WAIT), advance(KEY_SET_WAIT), result(1, '"grace"'),
            json_request(7, 'echo', '"y"'), result(7, '"y"'), cancel(3)]),
        # the result goes as a transfer of 100 bytes, its opening and two chunks, each sent as a credit
        # lets it
        ('a result that goes as a transfer holds its call\'s place until its last chunk', ['9.2.3', '12.1', '12.5'],
         {**CHUNKED, **TWO_CALLS}, [
             json_request(1, 'bytes', '{"length":98}'), result_opening(1, RESULT_100[:28], 100),
             json_request(3, 'slow', SLOW),
             json_request(5, 'echo', '"x"'), failure(5, CAPACITY_EXCEEDED, detail=answered_at_once(2)),
             credit_in(1, 76), chunk_out(1, 28, RESULT_100[28:76], False),
             json_request(7, 'echo', '"y"'), failure(7, CAPACITY_EXCEEDED, detail=answered_at_once(2)),
             credit_in(1, 100), chunk_out(1, 76, RESULT_100[76:], True),
             json_request(9, 'echo', '"z"'), result(9, '"z"'), cancel(3)]),
        ('a subscription once answered holds no place', ['9.2.3', '11.3'], TWO_CALLS, [
            subscribe(1), result(1, 'null'),
            json_request(3, 'slow', SLOW),
            tick(5, 1), notification(1, '1'), result(5, 'null'),
            json_request(7, 'slow', SLOW),
            json_request(9, 'echo', '"x"'), failure(9, CAPACITY_EXCEEDED, detail=answered_at_once(2)), cancel(3), cancel(7)]),
        ('a request past the bound is refused before its route, its credential or its transfer', ['9.2.3', '12.3'],
         {**CHUNKED, **TWO_CALLS}, [
             json_request(1, 'slow', SLOW), json_request(3, 'slow', SLOW),
             json_request(5, 1, '{}', service_id=9), failure(5, CAPACITY_EXCEEDED, detail=answered_at_once(2)),
             json_request(7, 'echo', 'null', flags=0x02, words=4, tail='00 00 00 05'), failure(7, CAPACITY_EXCEEDED, detail=answered_at_once(2)),
             presenting(9, 'echo', '"x"', '00 04 00 00'), failure(9, CAPACITY_EXCEEDED, detail=answered_at_once(2)),
             opening(11, 'echo', LONG[:44], 300), failure(11, CAPACITY_EXCEEDED, detail=answered_at_once(2)), cancel(1), cancel(3)]),
        ('a request on a call id open is reported, never answered for the bound', ['9.2.2', '9.2.3'], TWO_CALLS, [
            json_request(1, 'slow', SLOW), json_request(3, 'slow', SLOW),
            json_request(1, 'echo', '"again"'), report(MALFORMED), cancel(1), cancel(3)]),
        # ask's command waits on with its call cancelled, so the server's commands outnumber the calls
        # it answers; the third fails before it goes, drawing no call id, and the next goes on 6
        ('the server\'s commands past the calls its client answers at once fail before they go, and go once one is answered',
         ['9.1', '12.2.10'], TWO_CALLS, [
             json_request(1, 'ask', 'null'), command(2, 'clock', QUESTION),
             json_request(3, 'ask', 'null'), command(4, 'clock', QUESTION), cancel(1),
             json_request(5, 'ask', 'null'), failure(5, PROCEDURE_FAILED), report(CAPACITY_EXCEEDED),
             answer(2, '"noon"'),
             json_request(7, 'ask', 'null'), command(6, 'clock', QUESTION),
             answer(4, '"noon"'), result(3, '"noon"'), answer(6, '"noon"'), result(7, '"noon"')]),
        # 12.2: a request, whole or an opening, held to chunkBytes, of 64 here, and a request of 64 taken
        ('a request that came whole past chunkBytes is answered ENVELOPE_TOO_LARGE, and nothing of it is held',
         ['9.6.2', '12.1', '12.2'], CHUNKED, [
             json_request(1, 'echo', json_string(53)), failure(1, TOO_LARGE, detail=envelope_past(64, 65)),
             json_request(1, 'echo', '"y"'), result(1, '"y"'),
             opening(3, 'echo', LONG[:45], 300), failure(3, TOO_LARGE, detail=envelope_past(64, 65)),
             json_request(5, 'cancellations', json_string(52)), result(5, '0')]),
        # 9.2, step 3: a resolver that outlives its call keeps a place on its connection until it
        # settles, beside the calls answered, both within twice maximumAnsweringCalls; each slow's timer
        # is armed at the same reading, due a second from it, and settles at the one advance
        ('a call whose resolver outlives its cancel keeps a place until it settles: a request that comes while the calls answered and those outlived number twice the bound is answered CAPACITY_EXCEEDED',
         ['9.2.3', '10.2'], ONE_CALL, [
             json_request(1, 'slow', DEAF), armed(1000), cancel(1),
             json_request(3, 'echo', '"x"'), result(3, '"x"'),
             json_request(5, 'slow', DEAF), armed(1000), cancel(5),
             json_request(7, 'echo', '"y"'), failure(7, CAPACITY_EXCEEDED, detail=answered_and_outlived(2)),
             armed(1000), advance(1000),
             json_request(9, 'echo', '"z"'), result(9, '"z"')]),
        ('a resolver that outlives its answer keeps its call\'s place until it settles', ['9.2.3'], ONE_CALL, [
            json_request(1, 'slow', FIRST_DEAF), result(1, '1000'), armed(1000),
            json_request(3, 'slow', FIRST_DEAF), result(3, '1000'), armed(1000),
            json_request(5, 'echo', '"x"'), failure(5, CAPACITY_EXCEEDED, detail=answered_and_outlived(2)),
            armed(1000), advance(1000),
            json_request(7, 'echo', '"y"'), result(7, '"y"')]),
        # the verifier settles on the server's clock whatever its signal, and what it settles to is dropped
        ('a call cancelled while its ELSEWHERE verifier resolves keeps a place until its verifier settles',
         ['9.2.3', '10.2', '13.11'], ONE_CALL, [
             elsewhere(1, 'whoami', 'null', 'Interop sub=ada, after=1000'), armed(1000), cancel(1),
             elsewhere(3, 'whoami', 'null', 'Interop sub=bob, after=1000'), armed(1000), cancel(3),
             json_request(5, 'echo', '"x"'), failure(5, CAPACITY_EXCEEDED, detail=answered_and_outlived(2)),
             armed(1000), advance(1000),
             json_request(7, 'echo', '"y"'), result(7, '"y"')]),
        # 5 is taken at none answered and 2 outlived, 7 at 1 and 2; the cancel of 9 is for no call
        ('a peer that cancels each request it sends has no more resolvers run than twice the calls it has answered at once',
         ['9.2.3', '10.2'], TWO_CALLS, [
             json_request(1, 'slow', DEAF), json_request(3, 'slow', DEAF), armed(1000), cancel(1), cancel(3),
             json_request(5, 'slow', DEAF), json_request(7, 'slow', DEAF), armed(1000), cancel(5), cancel(7),
             json_request(9, 'slow', DEAF), failure(9, CAPACITY_EXCEEDED, detail=answered_and_outlived(4)), cancel(9),
             armed(1000), advance(1000),
             json_request(11, 'echo', '"z"'), result(11, '"z"')]),
        # twice maximumAnsweringCalls refusals in a row past the second count, nothing settling between,
        # close the connection once the last goes; the resolvers then settle, their answers going nowhere
        ('a connection refused twice maximumAnsweringCalls requests in a row past the resolvers that outlive its calls is closed, and the close reported',
         ['9.2.3'], ONE_CALL, [
             json_request(1, 'slow', DEAF), armed(1000), cancel(1),
             json_request(3, 'slow', DEAF), armed(1000), cancel(3),
             json_request(5, 'echo', '"x"'), failure(5, CAPACITY_EXCEEDED, detail=answered_and_outlived(2)),
             json_request(7, 'echo', '"y"'), failure(7, CAPACITY_EXCEEDED, detail=answered_and_outlived(2)),
             report(CAPACITY_EXCEEDED), server_closes(),
             armed(1000), advance(1000)]),
        # 12.3, item 3: a received transfer whose call's resolver outlives it keeps its place among twice
        # maximumTransfers, one here; the calls answered and those outlived stay under four
        ('a transfer received for a call whose resolver outlives it keeps a place among twice maximumTransfers until it settles',
         ['9.2.3', '10.2', '12.2.6', '12.3.3'], {**CHUNKED, 'maximumTransfers': 1, **TWO_CALLS}, [
             *deaf_transfer(1), armed(1000), cancel(1),
             *echoed_transfer(3),
             *deaf_transfer(5), armed(1000), cancel(5),
             opening(7, 'echo', ECHOED[:44], 100), failure(7, CAPACITY_EXCEEDED, detail=transfers_and_outlived(2)),
             armed(1000), advance(1000),
             opening(9, 'echo', ECHOED[:44], 100), credited(9, 100), cancel(9)]),
    ]


def refused_by_its_resolver(call_id, procedure, value):
    # a number the interop service cannot hold fails its procedure by a throw in its resolver
    # (decision 0004): PROCEDURE_FAILED with no detail, and reported (9.5)
    return [json_request(call_id, procedure, value), failure(call_id, PROCEDURE_FAILED, detail=''), report('exception')]


def slow_of(written, besides=''):
    return '{}' if written is LEFT_OUT else '{"milliseconds":%s%s}' % (written, besides)


def slow_refused():
    # each number a pause's place refuses, then three with both switches besides: none answers before the check
    payloads = [slow_of(written) for written in PAUSES_REFUSED] + [
        slow_of(written, ',"answersFirst":true,"heeds":false')
        for written in [json.dumps(0.9999999999), json.dumps(2147483647.4), '"1000"']]
    return [step for index, payload in enumerate(payloads)
            for step in refused_by_its_resolver(1 + 2 * index, 'slow', payload)]


def slow_refused_its_own():
    # what 1.4 takes at once, with both switches besides, then a number left out
    payloads = [slow_of(written) for written in PAUSES_AT_ONCE] + [
        slow_of(written, ',"answersFirst":true,"heeds":false') for written in PAUSES_AT_ONCE] + [
        slow_of(LEFT_OUT)]
    return [step for index, payload in enumerate(payloads)
            for step in refused_by_its_resolver(1 + 2 * index, 'slow', payload)]


def slow_held():
    # the test clock steps to the due at once, the ceiling's among them
    return [step for index, (written, held) in enumerate(PAUSES_HELD)
            for step in (json_request(1 + 2 * index, 'slow', slow_of(written)), armed(held), advance(held),
                         result(1 + 2 * index, str(held)))]


def bytes_refused():
    # under CHUNKED maximumPayloadBytes keeps its default: a side without the bound would report
    # PAYLOAD_TOO_LARGE for MOST_LETTERS + 1, never exception
    payloads = ['{"length":-1}', '{"length":0.5}', '{"length":%d}' % (MOST_LETTERS + 1), '{"length":1e300}',
                '{"length":"3"}', '{"length":true}', '{"length":null}', '{}']
    return [step for index, payload in enumerate(payloads)
            for step in refused_by_its_resolver(1 + 2 * index, 'bytes', payload)]


def register_refused(first):
    return [step for index, payload in enumerate(REGISTERS_REFUSED)
            for step in refused_by_its_resolver(first + 2 * index, 'register', payload)]


def login_timeouts():
    calls = itertools.count(1, 2)
    # null is refused all the same
    steps = [step for written in TIMEOUTS_REFUSED
             for step in refused_by_its_resolver(next(calls), 'login', '{"name":"ada","sessionTimeout":%s}' % written)]
    steps += [step for written in TIMEOUTS_REFUSED
              for step in refused_by_its_resolver(next(calls), 'login', '{"name":"ada","connectionTimeout":%s}' % written)]
    whoami = next(calls)
    steps += [json_request(whoami, 'whoami', 'null'), failure(whoami, SESSION_REQUIRED, detail=CALL_IN_NO_SESSION)]

    # each held timeout's timer fires, ending its session, so the next login arms its own
    for written, held in TIMEOUTS_HELD:
        call_id = next(calls)
        steps += [json_request(call_id, 'login', '{"name":"ada","sessionTimeout":%s}' % written),
                  result(call_id, '"ada"', OPENED), armed(held), advance(held)]

    # the timer that fires is the session's: it ends the session and its subscription
    call_id, subscription, after = next(calls), next(calls), next(calls)
    return steps + [
        json_request(call_id, 'login', '{"name":"ada","sessionTimeout":%s}' % json.dumps(1.4999999)),
        result(call_id, '"ada"', OPENED), subscribe(subscription), result(subscription, 'null'), armed(1), advance(1),
        failure(subscription, SESSION_REQUIRED, credential=ENDED, detail=CONNECTION_SESSION_ENDED),
        json_request(after, 'whoami', 'null'), failure(after, SESSION_REQUIRED, detail=CALL_IN_NO_SESSION)]


conversations = [
    # 9.2: a request routed, admitted and answered
    ('echo answers with its request\'s payload', ['9.2.9', '9.3'], None, [
        json_request(1, 'echo', '{"a":1}'), result(1, '{"a":1}')]),
    ('fail answers with its own failure, of the application', ['9.5'], None, [
        json_request(3, 'fail', 'null'), failure(3, ON_PURPOSE, APPLICATION, detail=FAILS_ON_PURPOSE)]),
    ('a service unknown is answered SERVICE_UNKNOWN', ['9.2.5'], None, [
        json_request(1, 1, '{}', service_id=9), failure(1, SERVICE_UNKNOWN, detail=no_service(9))]),
    ('a request to a procedure of service 0 that is not defined is read, and answered PROCEDURE_UNKNOWN by routing', ['4.7', '9.2.5', '16.3'], None, [
        json_request(1, 2, '{}', service_id=0), failure(1, PROCEDURE_UNKNOWN, detail=no_procedure(2, 0))]),
    ('a procedure unknown, in a service known, is answered PROCEDURE_UNKNOWN', ['9.2.5'], None, [
        json_request(1, 99, '{}'), failure(1, PROCEDURE_UNKNOWN, detail=no_procedure(99))]),
    ('an admission that refuses is answered with its refusal', ['9.2.6'], None, [
        json_request(1, 'denied', 'null'), failure(1, ACCESS_DENIED, detail=ADMITS_NOBODY)]),
    # an admission of several rules, guarded's and barred's: a connection for each name, so that every
    # call is answered by its own session's rules
    ('an admission of several rules is asked in the order written: the first that refuses answers, with its own code and detail',
     ['9.2.6'], None, [
         opened('nameless'), opened('stranger'), opened('reader'), opened('writer'),
         on(json_request(1, 'guarded', '"x"'), 'nameless'),
         on(failure(1, SESSION_REQUIRED, detail=CALL_IN_NO_SESSION), 'nameless'),
         on(login(1, 'eve'), 'stranger'), on(result(1, '"eve"', OPENED), 'stranger'),
         on(json_request(3, 'guarded', '"x"'), 'stranger'),
         on(failure(3, ACCESS_DENIED, detail=KNOWS_NOBODY), 'stranger'),
         on(login(1, 'grace'), 'reader'), on(result(1, '"grace"', OPENED), 'reader'),
         on(json_request(3, 'guarded', '"x"'), 'reader'),
         on(failure(3, ACCESS_DENIED, detail=WRITERS_ALONE), 'reader'),
         on(login(1, 'ada'), 'writer'), on(result(1, '"ada"', OPENED), 'writer'),
         on(json_request(3, 'guarded', '"x"'), 'writer'), on(result(3, '"x"'), 'writer')]),
    ('a hook written before session refuses a call in no session ACCESS_DENIED, which session after it would refuse SESSION_REQUIRED',
     ['9.2.6'], None, [
         json_request(1, 'barred', 'null'), failure(1, ACCESS_DENIED, detail=ADMITS_NOBODY)]),
    ('an admission of several rules is asked before the payload is read, and one of them that throws ends it: PROCEDURE_FAILED, reported',
     ['9.0', '9.2.6'], None, [
         login(1, 'breaks'), result(1, '"breaks"', OPENED),
         request(3, 'guarded', 'FF'), failure(3, PROCEDURE_FAILED, detail=''), report('exception')]),
    ('a request with a destination, to a server that relays nothing, is answered DESTINATION_UNKNOWN', ['9.2.4', '14.1'], None, [
        json_request(1, 'echo', 'null', flags=0x02, words=4, tail='00 00 00 05'), failure(1, DESTINATION_UNKNOWN, detail=relays_nothing(5))]),
    ('a request that opens a transfer, to a server that takes none, is answered PAYLOAD_TOO_LARGE', ['9.2.8', '12.2.6'],
     {'maximumTransfers': 0}, [
         json_request(1, 'echo', '"', flags=0x04, words=5, tail='00 00 00 00 00 00 01 00'),
         failure(1, PAYLOAD_TOO_LARGE, detail=NO_TRANSFER)]),
    ('a request that opens a subscription to a procedure that notifies nothing is answered, and holds nothing', ['11.2'], None, [
        json_request(1, 'echo', '"x"', flags=0x10), result(1, '"x"'),
        json_request(1, 'echo', '"y"'), result(1, '"y"')]),
    # 9.5: what the resolver fails at; a failure answered for an error of the side's own carries no
    # detail of it (9.0)
    ('a resolver that throws before it answers is answered PROCEDURE_FAILED, and reported', ['9.0', '9.5'], None, [
        json_request(1, 'broken', 'null'), failure(1, PROCEDURE_FAILED, detail=''), report('exception')]),
    # slow checks its number before it answers or arms a timer. It holds that number as 1.4 holds a pause,
    # but refuses its 0 and a number left out, its own refusals, as the ELSEWHERE verifier's after leaves
    # 0 out. bytes checks its length before it builds its answer (decision 0004)
    ('slow refuses a number of milliseconds that, as given, is under 1 but not 0, or past 2³¹ − 1, or no number, before it answers: PROCEDURE_FAILED, reported',
     ['1.4', '9.0', '9.5'], None, slow_refused()),
    ('slow refuses 0 milliseconds, or none, before it answers: PROCEDURE_FAILED, reported',
     ['9.0', '9.5'], None, slow_refused_its_own()),
    ('slow holds its milliseconds as login holds its timeouts, rounded once to the nearest, a half up, and answers what it held',
     ['1.4'], None, slow_held()),
    ('bytes refuses a length that is no whole number from 0 to 16,777,214 before it builds its answer: PROCEDURE_FAILED, reported',
     ['9.0', '9.5', '12.2'], CHUNKED, bytes_refused()),
    # 9.0: a call the server's application makes from its report listener goes behind what the
    # reporting turn answers
    with_listener('report', ('a call the report listener makes goes behind what the reporting turn answers', ['9.0'], None, [
        json_request(1, 'broken', 'null'), failure(1, PROCEDURE_FAILED, detail=''),
        command(2, 'clock', QUESTION), report('exception'), answer(2, '"noon"')])),
    # 9.0: a call the server's application makes as a message moves its session's activity goes
    # behind what that message's turn answers
    with_listener('activity', ('a call a session\'s listener makes as a message comes goes behind what that message\'s turn answers', ['9.0', '13.7'], None, [
        login(1, 'ada'), result(1, '"ada"', OPENED),
        wall(1), json_request(3, 99, '{}'), failure(3, PROCEDURE_UNKNOWN, detail=no_procedure(99)),
        command(2, 'clock', QUESTION), answer(2, '"noon"')])),
    # 9.0: and among what that turn defers, ahead of the refusal deferred after it
    with_listener('activity', ('a call a session\'s listener makes as a message comes goes before the refusal its turn defers', ['9.0', '13.7', '15.1'], None, [
        login(1, 'ada'), result(1, '"ada"', OPENED),
        wall(1), elsewhere(3, 'echo', '"x"'), command(2, 'clock', QUESTION),
        failure(3, SESSION_REQUIRED, detail=NO_CREDENTIAL), answer(2, '"noon"')])),
    ('a payload that is not JSON is answered PAYLOAD_UNDECODABLE', ['9.5'], None, [
        *undecodable(1, 'echo', 'FF')]),
    # 18: checked's rules, which each server gives its descriptor by hand, judged once its payload
    # reads and before its resolver, its violations in the detail of the PAYLOAD_INVALID it answers
    ('a request its rules refuse is answered PAYLOAD_INVALID, its violations in its detail', ['9.5', '17.2.1', '18.2', '18.6'], None, [
        json_request(1, 'checked', '{"names":["","abcd","ab"]}'),
        failure(1, PAYLOAD_INVALID, detail=checked_detail(['', 'abcd', 'ab']))]),
    ('a detail holds the first violations whole, and counts the rest', ['18.2', '18.6'], None, [
        json_request(1, 'checked', '{"names":[' + ','.join(['""'] * 51) + ']}'),
        failure(1, PAYLOAD_INVALID, detail=checked_detail([''] * 51))]),
    ('a request its rules take reaches its resolver', ['18.2'], None, [
        json_request(1, 'checked', '{"names":["a","bcd"]}'), result(1, '2')]),
    ('a request of checked that is not JSON is answered PAYLOAD_UNDECODABLE', ['9.2.9', '9.5'], None, [
        *undecodable(1, 'checked', 'FF')]),
    ('a request of checked of another shape breaks required at names', ['18.2', '18.3'], None, [
        json_request(1, 'checked', '{"names":3}'), failure(1, PAYLOAD_INVALID, detail=checked_detail(None))]),
    # 17: a json payload read as section 17.5 reads it, and written in its canonical form, whichever side
    # answers; each of these reaches another outcome on a side that reads and writes as its platform does
    ('a payload outside ASCII is answered in its own characters, none escaped', ['17.7.3'], None, [
        json_request(1, 'echo', OUTSIDE_ASCII), result(1, OUTSIDE_ASCII)]),
    ('a payload is answered in its canonical form, whatever form it came in', ['17.8'], None, [
        json_request(1, 'echo', '{ "b" : "Jos' + BACKSLASH + 'u00e9", "a" : 1.0 }'),
        result(1, '{"a":1,"b":"Jos' + chr(0xE9) + '"}')]),
    # ! a shape no other entry reads, which the check below holds: V8's JSON.parse reads the second
    # name as the first, both of two characters once read, the first holding a backslash
    (ESCAPED_NAME, ['17.6', '17.8'], None, [
        opened('first'), opened('second'),
        on(json_request(1, 'echo', '{"' + SILL + '":1,"x' + BACKSLASH * 2 + '":1}'), 'first'),
        on(result(1, '{"' + SILL + '":1,"x' + BACKSLASH * 2 + '":1}'), 'first'),
        on(json_request(1, 'echo', '{"' + SILL + '":2,"x' + BACKSLASH + '"":2}'), 'second'),
        on(result(1, '{"' + SILL + '":2,"x' + BACKSLASH + '"":2}'), 'second')]),
    ('a payload that starts with a byte order mark is answered PAYLOAD_UNDECODABLE', ['17.2.1', '17.5.2'], None, [
        *undecodable(1, 'echo', 'EF BB BF 31')]),
    ('a payload that names a member twice is answered PAYLOAD_UNDECODABLE', ['17.2.1', '17.5.4'], None, [
        *undecodable(1, 'echo', text('{"a":1,"a":2}'))]),
    ('a payload whose string holds a byte that is not UTF-8 is answered PAYLOAD_UNDECODABLE', ['17.2.1', '17.5.1'], None, [
        *undecodable(1, 'echo', '22 FF 22')]),
    ('a payload whose string holds a surrogate alone is answered PAYLOAD_UNDECODABLE', ['17.2.1', '17.5.5'], None, [
        *undecodable(1, 'echo', text('"' + BACKSLASH + 'uD800"'))]),
    ('a payload nested past 64 is answered PAYLOAD_UNDECODABLE', ['17.2.1', '17.5.7'], None, [
        *undecodable(1, 'echo', text('[' * 65 + ']' * 65))]),
    ('a payload whose number is past a double is answered PAYLOAD_UNDECODABLE', ['17.2.1', '17.5.6'], None, [
        *undecodable(1, 'echo', text('1E400'))]),
    # 17.5's order on the wire: of two faults past the grammar, the one the text meets first; and the
    # depth counted from the text's start, free to fall below 0
    ('a payload that names a member twice, the first holding a number past a double, is answered PAYLOAD_UNDECODABLE for the number',
     ['17.2.1', '17.5', '17.5.4', '17.5.6'], None, [
         *undecodable(1, 'echo', text('{"a":1e400,"a":2}'))]),
    ('a payload that closes an array before any opens, then opens 65, is answered PAYLOAD_UNDECODABLE as not JSON',
     ['17.2.1', '17.5', '17.5.3', '17.5.7'], None, [
         *undecodable(1, 'echo', text(']' + '[' * 65))]),
    ('an admission is asked before the payload is read: one that is not JSON is refused by it, not undecodable', ['9.2.6'], None, [
        request(1, 'denied', 'FF'), failure(1, ACCESS_DENIED, detail=ADMITS_NOBODY),
        request(3, 'whoami', 'FF'), failure(3, SESSION_REQUIRED, detail=CALL_IN_NO_SESSION)]),
    ('an answer too large for one envelope, from a server that sends no transfer, is answered PROCEDURE_FAILED, and reported PAYLOAD_TOO_LARGE', ['9.0', '12.1'],
     {**SMALL, 'maximumTransfers': 0}, [
         json_request(1, 'bytes', '{"length":60}'), failure(1, PROCEDURE_FAILED, detail=''), report(PAYLOAD_TOO_LARGE)]),
    # 8 bytes of prefix, 20 of an announcement and 36 of payload fill an envelope of 64; 37 do not
    ('a result is counted with the 20 bytes of an announcement: one that fits only without them is refused as one that does not',
     ['9.0', '12.1'], {**SMALL, 'maximumTransfers': 0}, [
         json_request(1, 'bytes', '{"length":34}'), result(1, '"' + 'x' * 34 + '"'),
         json_request(3, 'bytes', '{"length":35}'), failure(3, PROCEDURE_FAILED, detail=''), report(PAYLOAD_TOO_LARGE)]),
    # 11.6: the result of a request that opens a subscription goes whole, whatever its procedure
    # notifies, from a side that sends transfers too; 8 + 20 + 37 bytes pass chunkBytes, 64
    ('the result of a request that opens a subscription, too large for one envelope, is answered PROCEDURE_FAILED, and reported PAYLOAD_TOO_LARGE, where the same result without SUBSCRIPTION goes as a transfer',
     ['9.0', '11.6', '12.1'], CHUNKED, [
         json_request(1, 'bytes', '{"length":35}', flags=0x10), failure(1, PROCEDURE_FAILED, detail=''),
         report(PAYLOAD_TOO_LARGE),
         json_request(3, 'bytes', '{"length":35}'), result_opening(3, RESULT_37[:28], 37),
         credit_in(3, 37), chunk_out(3, 28, RESULT_37[28:], True)]),
    # 9.1: a server opens calls of its own, a command to its client, on its even call ids
    ('the server asks its client a command, and answers with what the client answered', ['9.1'], None, [
        json_request(1, 'ask', 'null'), command(2, 'clock', QUESTION), answer(2, '"noon"'), result(1, '"noon"')]),
    ('a command the client fails fails the call that asked it, which is reported', ['9.1'], None, [
        json_request(1, 'ask', 'null'), command(2, 'clock', QUESTION), refusal(2, ON_PURPOSE, APPLICATION, detail=FAILS_ON_PURPOSE),
        failure(1, PROCEDURE_FAILED), report(ON_PURPOSE)]),
    # 9.6, steps 3 and 5: an answer that does not read ends its call, cancelled; a late one is dropped
    ('an answer to a command that does not read ends the command and cancels it, and a late one is dropped in silence', ['9.6', '9.6.3', '9.6.5'], None, [
        json_request(1, 'ask', 'null'), command(2, 'clock', QUESTION), raw('A1 11 40 02  00 00 00 02'),
        cancelled(2), failure(1, PROCEDURE_FAILED), report(MALFORMED), answer(2, '"late"')]),
    # 10.3: a command past its time is cancelled and its call id reserved as long as the command was
    # given, 10 s; an answer within is late, and dropped in silence, one after is for no call
    ('a command past its time is cancelled and its call id reserved as long: an answer within is dropped in silence, one after is reported CALL_UNKNOWN',
     ['9.7', '9.9', '10.1', '10.3'], None, [
         json_request(1, 'ask', 'null'), command(2, 'clock', QUESTION), armed(10_000), advance(10_000),
         cancelled(2), failure(1, PROCEDURE_FAILED), report('exception'), answer(2, '"late"'),
         armed(10_000), advance(10_000), answer(2, '"late"'), report(CALL_UNKNOWN)]),
    # 11: subscriptions, one per procedure and connection, on the call id that took it first
    ('a request that opens a subscription to ticks is answered, and each tick notifies it on its call id', ['11.1', '11.2'], None, [
        subscribe(1), result(1, 'null'), tick(3, 1), notification(1, '1'), result(3, 'null')]),
    ('a request to ticks that opens no subscription subscribes nothing', ['11.2'], None, [
        json_request(1, 'ticks', 'null'), result(1, 'null'), tick(3, 1), result(3, 'null')]),
    ('a call id a subscription holds is in use: a request on it is reported, never answered', ['9.2.2', '11.5'], None, [
        subscribe(1), result(1, 'null'), json_request(1, 'echo', '"again"'), report(MALFORMED),
        tick(3, 1), notification(1, '1'), result(3, 'null')]),
    ('a cancel ends a subscription, and nothing more goes on its call id', ['11.7.1'], None, [
        subscribe(1), result(1, 'null'), cancel(1), tick(3, 1), result(3, 'null')]),
    ('a later subscription to the same procedure is answered and holds nothing: the first keeps it', ['11.3'], None, [
        subscribe(1), result(1, 'null'), subscribe(3), result(3, 'null'), tick(5, 1), notification(1, '1'),
        result(5, 'null')]),
    ('a notification may come before the answer of the call it travels on', ['11.4'], None, [
        subscribe(1, hold=1), tick(3, 1), notification(1, '1'), result(1, 'null'), result(3, 'null')]),
    ('a call answered while the first is unanswered waits, and takes the place when the first is cancelled', ['11.3'], None, [
        subscribe(1, hold=1), subscribe(3), result(3, 'null'), cancel(1), tick(5, 1), notification(3, '1'),
        result(5, 'null')]),
    ('a call answered while the first is unanswered waits, and takes the place when the first fails', ['11.3'], None, [
        subscribe(1, hold=1, fail=True), subscribe(3), result(3, 'null'), tick(5, 1), notification(1, '1'),
        failure(1, ON_PURPOSE, APPLICATION, detail=FAILS_ON_PURPOSE), result(5, 'null'), tick(7, 2), notification(3, '2'),
        result(7, 'null')]),
    # 11.8 to 11.10: pacing
    ('a paced subscription is sent a notification per credit, the first credited by its request', ['11.8'], None, [
        subscribe(1, paced=True), result(1, 'null'), tick(3, 1), notification(1, '1'), result(3, 'null'),
        tick(5, 2), result(5, 'null'), credit(1, 2), notification(1, '2')]),
    ('a keyed notification replaces the one of its key waiting, in its place', ['11.9'], None, [
        subscribe(1, paced=True), result(1, 'null'), tick(3, 1), notification(1, '1'), result(3, 'null'),
        tick(5, 2, 'a'), result(5, 'null'), tick(7, 3), result(7, 'null'), tick(9, 4, 'a'), result(9, 'null'),
        credit(1, 3), notification(1, '4'), notification(1, '3')]),
    ('a credit no higher than the last grants nothing', ['11.8'], None, [
        subscribe(1, paced=True), result(1, 'null'), tick(3, 1), notification(1, '1'), result(3, 'null'),
        tick(5, 2), result(5, 'null'), credit(1, 1), credit(1, 2), notification(1, '2')]),
    ('a credit lower than the last takes nothing back: the highest stands', ['11.8'], None, [
        subscribe(1, paced=True), result(1, 'null'), tick(3, 1), notification(1, '1'), result(3, 'null'),
        credit(1, 3), credit(1, 2), tick(5, 2), notification(1, '2'), result(5, 'null'), tick(7, 3),
        notification(1, '3'), result(7, 'null'), tick(9, 4), result(9, 'null')]),
    ('a queue past its bounds ends an answered subscription with a failure on its call id', ['11.10'], None, QUEUE_OF_TWO, [
        subscribe(1, paced=True), result(1, 'null'), tick(3, 1), notification(1, '1'), result(3, 'null'),
        tick(5, 2), result(5, 'null'), tick(7, 3), result(7, 'null'), tick(9, 4), failure(1, CAPACITY_EXCEEDED, detail=queue_past(1)),
        result(9, 'null'), tick(11, 5), result(11, 'null')]),
    ('a queue past its bounds while its call is unanswered is that call\'s answer', ['11.10'], None, QUEUE_OF_TWO, [
        subscribe(1, paced=True, hold=4), tick(3, 1), notification(1, '1'), result(3, 'null'), tick(5, 2),
        result(5, 'null'), tick(7, 3), result(7, 'null'), tick(9, 4), failure(1, CAPACITY_EXCEEDED, detail=queue_past(1)),
        result(9, 'null')]),
    # 13: sessions, announced by the next answer after they change, and only by it
    ('a procedure that requires a session refuses a call in none with SESSION_REQUIRED', ['13.5'], None, [
        json_request(1, 'whoami', 'null'), failure(1, SESSION_REQUIRED, detail=CALL_IN_NO_SESSION)]),
    ('a session opened is announced by the next answer, and only by it', ['13.3'], None, [
        login(1, 'ada'), result(1, '"ada"', OPENED), json_request(3, 'whoami', 'null'), result(3, '"ada"')]),
    ('a session ended is announced by the next answer, and only by it', ['13.3', '13.5'], None, [
        login(1, 'ada'), result(1, '"ada"', OPENED), json_request(3, 'logout', 'null'),
        result(3, 'null', ENDED), json_request(5, 'whoami', 'null'), failure(5, SESSION_REQUIRED, detail=CALL_IN_NO_SESSION)]),
    ('a session opened again is announced again, its token drawn anew', ['13.2', '13.3'], None, [
        login(1, 'ada'), result(1, '"ada"', OPENED), login(3, 'bob'), result(3, '"bob"', OPENED)]),
    ('login holds its timeouts as section 1.4 holds a timeout: one refused opens no session, and one held arms its timer rounded once',
     ['1.4', '13.7'], None, login_timeouts()),
    ('login holds its connection timeout as section 1.4 holds a timeout, rounded once, and the connection silent past it is closed',
     ['1.4', '13.7'], None, [
         json_request(1, 'login', '{"name":"ada","connectionTimeout":%s}' % json.dumps(1.4999999)),
         result(1, '"ada"', OPENED), armed(1), advance(1), server_closes()]),
    ('a session that ends ends its connection\'s subscriptions, the first answer to go out announcing it', ['13.6'], None, [
        login(1, 'ada'), result(1, '"ada"', OPENED), subscribe(3), result(3, 'null'),
        json_request(5, 'logout', 'null'), failure(3, SESSION_REQUIRED, credential=ENDED, detail=CONNECTION_SESSION_ENDED), result(5, 'null'),
        tick(7, 1), result(7, 'null')]),
    # the tick releases the subscribing call held, in flight until then: its answer goes, and its end
    ('a call that subscribes, answered once its connection\'s session ended, is ended right behind its answer', ['13.6'], None, [
        login(1, 'ada'), result(1, '"ada"', OPENED), subscribe(3, hold=1),
        json_request(5, 'logout', 'null'), result(5, 'null', ENDED),
        tick(7, 1), notification(3, '1'), result(3, 'null'), failure(3, SESSION_REQUIRED, detail=CONNECTION_SESSION_ENDED), result(7, 'null'),
        tick(9, 2), result(9, 'null')]),
    ('a call that subscribes, answered once its connection\'s session ended, leaves its place to the one the next session\'s call took meanwhile',
     ['11.3', '13.6'], None, [
         login(1, 'ada'), result(1, '"ada"', OPENED), subscribe(3, hold=1),
         json_request(5, 'logout', 'null'), result(5, 'null', ENDED),
         login(7, 'bob'), result(7, '"bob"', OPENED), subscribe(9), result(9, 'null'),
         tick(11, 1), notification(3, '1'), result(3, 'null'), failure(3, SESSION_REQUIRED, detail=CONNECTION_SESSION_ENDED), result(11, 'null'),
         tick(13, 2), notification(9, '2'), result(13, 'null')]),
    # 13.8 and 13.10: a JWT's session, kept while it bounds a subscription, and its end
    *jwt_conversations(),
    # 9.2, step 6: a request's credential resolves to its call's session, which its admission reads
    ('a request presenting its connection\'s OPAQUE is taken, and runs in that session', ['9.2.6', '13.1', '13.4'], None, [
        login(1, 'ada'), named(result(1, '"ada"', OPENED), 'ada'),
        presenting(3, 'whoami', 'null', opaque('<ada>')), result(3, '"ada"'),
        presenting(5, 'logout', 'null', opaque('<ada>')), result(5, 'null', ENDED)]),
    # echo admits anyone: a credential that does not hold is refused all the same
    ('a request presenting an OPAQUE no session holds is refused SESSION_REQUIRED, whatever its procedure requires, and its connection\'s session stays',
     ['9.2.6', '13.5'], None, [
         presenting(1, 'echo', '"x"', opaque(TOKEN_BYTES)), failure(1, SESSION_REQUIRED, detail=DOES_NOT_HOLD),
         login(3, 'ada'), result(3, '"ada"', OPENED),
         presenting(5, 'echo', '"y"', opaque(TOKEN_BYTES)), failure(5, SESSION_REQUIRED, detail=DOES_NOT_HOLD),
         json_request(7, 'whoami', 'null'), result(7, '"ada"')]),
    ('a request presenting another connection\'s OPAQUE is refused SESSION_REQUIRED: a token holds on its own connection alone',
     ['9.2.6', '13.2'], None, [
         opened('client'), opened('other'),
         on(login(1, 'ada'), 'client'), on(named(result(1, '"ada"', OPENED), 'ada'), 'client'),
         on(login(1, 'bob'), 'other'), on(named(result(1, '"bob"', OPENED), 'bob'), 'other'),
         on(presenting(3, 'whoami', 'null', opaque('<ada>')), 'other'), on(failure(3, SESSION_REQUIRED, detail=DOES_NOT_HOLD), 'other'),
         on(presenting(5, 'whoami', 'null', opaque('<bob>')), 'other'), on(result(5, '"bob"'), 'other'),
         on(presenting(3, 'whoami', 'null', opaque('<ada>')), 'client'), on(result(3, '"ada"'), 'client')]),
    ('a request presenting the OPAQUE of a session ended is refused SESSION_REQUIRED', ['9.2.6', '13.4'], None, [
        login(1, 'ada'), named(result(1, '"ada"', OPENED), 'ada'),
        json_request(3, 'logout', 'null'), result(3, 'null', ENDED),
        presenting(5, 'echo', '"x"', opaque('<ada>')), failure(5, SESSION_REQUIRED, detail=DOES_NOT_HOLD),
        json_request(7, 'echo', '"y"'), result(7, '"y"')]),
    # login opens its connection's session whatever its call presents, under a token drawn anew
    ('a request presenting the OPAQUE of a session opened anew under a new token is refused SESSION_REQUIRED',
     ['9.2.6', '13.2', '13.4'], None, [
         login(1, 'ada'), named(result(1, '"ada"', OPENED), 'ada'),
         presenting(3, 'login', '{"name":"bob"}', opaque('<ada>')), named(result(3, '"bob"', OPENED), 'bob'),
         presenting(5, 'whoami', 'null', opaque('<ada>')), failure(5, SESSION_REQUIRED, detail=DOES_NOT_HOLD),
         presenting(7, 'whoami', 'null', opaque('<bob>')), result(7, '"bob"')]),
    # a scheme the server takes none of is refused after its procedure is known and before its
    # admission, whatever its length
    ('a credential scheme to come is answered CREDENTIAL_UNSUPPORTED, its detail naming the schemes the server takes, before its admission',
     ['9.2.5', '9.2.6'], None, [
         presenting(1, 'echo', '"x"', '00 04 00 00'), failure(1, CREDENTIAL_UNSUPPORTED, detail=SCHEMES_TAKEN),
         presenting(3, 'whoami', 'null', 'FF FF 00 02  01 02  00 00'),
         failure(3, CREDENTIAL_UNSUPPORTED, detail=SCHEMES_TAKEN),
         presenting(5, 99, '{}', '00 07 00 00'), failure(5, PROCEDURE_UNKNOWN, detail=no_procedure(99))]),
    # a.b.c reads as no token (13.8, step 1): a credential that came and does not hold
    ('a JWT that does not verify is refused SESSION_REQUIRED, whatever its procedure requires, its detail saying one came and did not hold',
     ['9.2.6', '13.8.1'], None, [
         presenting(1, 'echo', '"x"', '00 02 00 05  61 2E 62 2E 63  00 00 00'),
         failure(1, SESSION_REQUIRED, detail=DOES_NOT_HOLD)]),
    # echo admits anyone: an ELSEWHERE that carried nothing is refused all the same, and its verifier
    # is never asked
    ('an ELSEWHERE whose transport carried nothing is refused SESSION_REQUIRED, whatever its procedure requires, its detail saying no credential came',
     ['9.2.6', '15.1'], None, [
         elsewhere(1, 'echo', '"x"'), failure(1, SESSION_REQUIRED, detail=NO_CREDENTIAL)]),
    # 9.0: a call the server's application makes as it reads a request goes before what that turn
    # defers after it
    with_listener('read', ('a call made as a request is read goes before the refusal its turn defers', ['9.0', '15.1'], None, [
        elsewhere(1, 'echo', '"x"'), command(2, 'clock', QUESTION),
        failure(1, SESSION_REQUIRED, detail=NO_CREDENTIAL), answer(2, '"noon"')])),
    *elsewhere_conversations(),
    *authenticated_conversations(),
    # 9.2, steps 1 and 2: what would answer another call
    ('a request on the server\'s own parity is reported, never answered', ['9.2.1'], None, [
        json_request(2, 'echo', 'null'), report(MALFORMED)]),
    ('a request on a call id still open is reported, never answered', ['9.2.2'], None, [
        json_request(1, 'slow', SLOW), json_request(1, 'echo', '"again"'), report(MALFORMED),
        cancel(1), json_request(3, 'cancellations', 'null'), result(3, '1')]),
    # 9.2, step 3: the calls a connection has answered at once
    *answering_calls_conversations(),
    # 9.4 and 10: the cancel, and the answer that goes out only while its call is open
    ('a cancel ends its call, and the answer its resolver gives after goes nowhere', ['9.4', '10.2'], None, [
        json_request(1, 'slow', SLOW), cancel(1), json_request(3, 'cancellations', 'null'), result(3, '1')]),
    ('a call id cancelled is opened again, and the first call\'s answer does not answer the second', ['9.4'], None, [
        json_request(1, 'slow', SLOW), cancel(1), json_request(1, 'echo', '"again"'), result(1, '"again"'),
        json_request(3, 'cancellations', 'null'), result(3, '1')]),
    ('a connection that closes ends its calls, and their answers go nowhere', ['9.10'], None, [
        json_request(1, 'slow', SLOW), {'close': True}]),
    ('a cancel on the server\'s own parity is reported', ['10.2'], None, [cancel(2), report(MALFORMED)]),
    ('a cancel for no call crossed its answer, and is dropped in silence', ['10.2'], None, [cancel(5)]),
    ('a cancel that crossed its answer is dropped, nothing reported', ['10.2', '12.9.6'], None, [
        json_request(1, 'echo', '"x"'), result(1, '"x"'), cancel(1), json_request(3, 'echo', '"y"'), result(3, '"y"')]),
    # 9.6: the gate
    ('a message shorter than a prefix is reported', ['2.2', '9.6', '9.6.1'], None, [raw('A1 10 00'), report(MALFORMED)]),
    ('a first byte no layout is, is reported', ['9.6', '9.6.1'], None, [
        raw('0A 10 00 03  00 00 00 03  00 01 00 01'), report(MALFORMED)]),
    ('a request of a layout to come is answered LAYOUT_UNSUPPORTED, on its call id', ['2.3', '9.6', '9.6.2'], None, [
        raw('A2 10 00 03  00 00 00 07  00 01 00 01'), failure(7, LAYOUT_UNSUPPORTED, detail='0xA1')]),
    ('a request of a layout to come, on the server\'s own parity, is reported', ['9.6', '9.6.6'], None, [
        raw('A2 10 00 03  00 00 00 08  00 01 00 01'), report(LAYOUT_UNSUPPORTED)]),
    ('a malformed request is answered ENVELOPE_MALFORMED, on its call id', ['9.6', '9.6.2'], None, [
        raw('A1 10 01 03  00 00 00 09  00 01 00 01'), failure(9, MALFORMED, detail=no_flag(REQUEST, 1))]),
    ('a malformed request on a call id still open is reported, never answered', ['9.6', '9.6.6'], None, [
        json_request(1, 'slow', SLOW), raw('A1 10 01 03  00 00 00 01  00 01 00 01'), report(MALFORMED),
        cancel(1)]),
    ('a request past the envelope\'s bound is answered ENVELOPE_TOO_LARGE, on its call id', ['9.6', '9.6.2'], SMALL, [
        json_request(1, 'echo', '"' + 'x' * 60 + '"'), failure(1, TOO_LARGE, detail=cut(envelope_past(64, 74), 64))]),
    ('a kind to come is reported KIND_UNSUPPORTED', ['3.3', '9.6', '9.6.6'], None, [raw('A1 17 00 02  00 00 00 05'), report(KIND_UNSUPPORTED)]),
    ('an advisory kind is skipped', ['3.4'], None, [raw('A1 80 00 02  00 00 00 03')]),
    ('a result for no call is reported CALL_UNKNOWN', ['9.7'], None, [raw('A1 11 00 02  00 00 00 04'), report(CALL_UNKNOWN)]),
    ('a failure for no call is reported CALL_UNKNOWN', ['9.7'], None, [
        raw('A1 12 00 02  00 00 00 06 | 00 13 00 00'), report(CALL_UNKNOWN)]),
    ('a notification is reported KIND_UNSUPPORTED by a server, which takes none', ['9.8'], None, [
        raw('A1 13 00 02  00 00 00 03'), report(KIND_UNSUPPORTED)]),
    ('a chunk for no call is reported CALL_UNKNOWN', ['12.9.4'], None, [
        raw('A1 14 00 04  00 00 00 03  00 00 00 00 00 00 00 00 | 01'), report(CALL_UNKNOWN)]),
    # 12.2: a chunk is held to chunkBytes within its transfer; one for no transfer under way, of any
    # size, is judged as 12.9's table says, 65 bytes here past chunkBytes of 64
    ('a chunk past chunkBytes for no call is reported CALL_UNKNOWN', ['12.2', '12.9.4'], CHUNKED, [
        chunk_in(3, 0, LONG[:49], False), report(CALL_UNKNOWN)]),
    ('a chunk on a call open without a transfer is reported ENVELOPE_MALFORMED', ['12.9.4'], None, [
        json_request(1, 'slow', SLOW), raw('A1 14 00 04  00 00 00 01  00 00 00 00 00 00 00 00 | 01'),
        report(MALFORMED), cancel(1)]),
    # 9.8: the credits that find nothing
    ('a credit of notifications, for no subscription, is dropped in silence by a server, which sends them', ['9.8'], None, [
        raw('A1 15 20 04  00 00 00 03  00 00 00 00 00 00 00 01')]),
    ('a credit of bytes, for no transfer, is dropped in silence', ['9.8'], None, [
        raw('A1 15 00 04  00 00 00 03  00 00 00 00 00 00 00 10')]),
    # 12: transfers
    ('a request that comes as a transfer is credited to its total, then answered by a transfer its client credits', ['12.3', '12.4', '12.5', '12.6'], CHUNKED, [
        opening(1, 'echo', ECHOED[:44], 100), credited(1, 100),
        chunk_in(1, 44, ECHOED[44:92], False), chunk_in(1, 92, ECHOED[92:], True),
        result_opening(1, ECHOED[:28], 100),
        credit_in(1, 100), chunk_out(1, 28, ECHOED[28:76], False), chunk_out(1, 76, ECHOED[76:], True)]),
    ('a transfer is credited a window past the bytes received from the start, once half a window can go', ['12.4', '12.6'], CHUNKED, [
        opening(1, 'echo', LONG[:44], 300), credited(1, 172),
        chunk_in(1, 44, LONG[44:92], False), chunk_in(1, 92, LONG[92:140], False), credited(1, 268),
        chunk_in(1, 188, LONG[188:236], False), chunk_in(1, 140, LONG[140:188], False), credited(1, 300),
        cancel(1)]),
    ('a result is sent as far as its credit, a full chunk at a time, and a credit lower than the last grants nothing', ['12.4', '12.5'], CHUNKED, [
        json_request(1, 'bytes', '{"length":98}'), result_opening(1, RESULT_100[:28], 100),
        credit_in(1, 75), credit_in(1, 76), chunk_out(1, 28, RESULT_100[28:76], False),
        credit_in(1, 60), credit_in(1, 100), chunk_out(1, 76, RESULT_100[76:], True)]),
    ('a chunk past its credit is answered CREDIT_EXCEEDED, and a late one under it is dropped in silence', ['12.6.2', '12.9.4'], CHUNKED, [
        opening(1, 'echo', LONG[:44], 300), credited(1, 172),
        chunk_in(1, 172, LONG[172:220], False), failure(1, CREDIT_EXCEEDED, detail=credit_past(172, 172)),
        chunk_in(1, 44, LONG[44:92], False),
        chunk_in(1, 172, LONG[172:220], False), report(CREDIT_EXCEEDED)]),
    # the second chunk 65 bytes, 49 of its payload from 140, running to 189 past the credit of 172
    ('a chunk past chunkBytes on a call abandoned, past its credit, is reported CREDIT_EXCEEDED', ['12.2', '12.9.4'], CHUNKED, [
        opening(1, 'echo', LONG[:44], 300), credited(1, 172),
        chunk_in(1, 172, LONG[172:220], False), failure(1, CREDIT_EXCEEDED, detail=credit_past(172, 172)),
        chunk_in(1, 140, LONG[140:189], False), report(CREDIT_EXCEEDED)]),
    ('a chunk before the last that is not full is answered CHUNK_INVALID', ['12.6.1'], CHUNKED, [
        opening(1, 'echo', LONG[:44], 300), credited(1, 172),
        chunk_in(1, 44, LONG[44:60], False), failure(1, CHUNK_INVALID, detail=not_full(48, 16))]),
    ('a chunk before the last one byte past full is answered CHUNK_INVALID', ['12.5', '12.6.1'], CHUNKED, [
        opening(1, 'echo', LONG[:44], 300), credited(1, 172),
        chunk_in(1, 44, LONG[44:93], False), failure(1, CHUNK_INVALID, detail=not_full(48, 49))]),
    ('a last chunk past full is answered CHUNK_INVALID, though it reaches the total', ['12.5', '12.6.1'], CHUNKED, [
        opening(1, 'echo', ECHOED[:44], 100), credited(1, 100),
        chunk_in(1, 44, ECHOED[44:], True), failure(1, CHUNK_INVALID, detail=last_past_full(48, 56))]),
    ('a chunk that says more follow though it reaches the total is answered CHUNK_INVALID', ['12.6.1'], CHUNKED, [
        opening(1, 'echo', ECHOED[:44], 100), credited(1, 100),
        chunk_in(1, 44, ECHOED[44:92], False), chunk_in(1, 92, ECHOED[92:], False), failure(1, CHUNK_INVALID, detail=says_more(92))]),
    ('a chunk over bytes received in part is answered CHUNK_INVALID, and one received whole is dropped in silence', ['12.6.3', '12.6.4'], CHUNKED, [
        opening(1, 'echo', LONG[:44], 300), credited(1, 172),
        chunk_in(1, 44, LONG[44:92], False), chunk_in(1, 44, LONG[44:92], False),
        chunk_in(1, 68, LONG[68:116], False), failure(1, CHUNK_INVALID, detail=overlaps(68))]),
    # 12.5, 12.6.4: a chunk starts where the opening's bytes end, 44 here, or a whole number of full
    # chunks of 48 past that; one byte off, a full chunk with MORE and the last are refused, though
    # each is within its credit and clear of every byte received
    ('a chunk off its transfer\'s chunks is answered CHUNK_INVALID, a full one or the last', ['12.5', '12.6.4'], CHUNKED, [
        opening(1, 'echo', LONG[:44], 300), credited(1, 172),
        chunk_in(1, 45, LONG[45:93], False), failure(1, CHUNK_INVALID, detail=off_chunks(45, 44, CHUNKED['chunkBytes'] - 16)),
        opening(3, 'echo', ECHOED[:44], 100), credited(3, 100),
        chunk_in(3, 44, ECHOED[44:92], False),
        chunk_in(3, 93, ECHOED[93:], True), failure(3, CHUNK_INVALID, detail=off_chunks(93, 44, CHUNKED['chunkBytes'] - 16))]),
    ('a chunk that does not read ends its transfer as CHUNK_INVALID', ['9.6', '9.6.4'], CHUNKED, [
        opening(1, 'echo', LONG[:44], 300), credited(1, 172),
        raw('A1 14 40 04  00 00 00 01  00 20 00 00 00 00 00 00 | 01'), failure(1, CHUNK_INVALID, detail=OFFSET_BELOW)]),
    ('an opening that holds its whole total is answered CHUNK_INVALID', ['12.3.3'], CHUNKED, [
        opening(1, 'echo', b'"ab"', 4), failure(1, CHUNK_INVALID, detail=holds_whole(4, 4))]),
    ('an opening that carries no byte of its payload is answered CHUNK_INVALID', ['12.3', '12.3.3'], CHUNKED, [
        opening(1, 'echo', b'', 100), failure(1, CHUNK_INVALID, detail=NO_OPENING_BYTE)]),
    # 12.3.3: an opening carries what its sender places in it, 44 bytes here, and a result's 28, the
    # 20 bytes of an announcement counted
    ('an opening that carries other than its sender places in it is answered CHUNK_INVALID', ['12.3', '12.3.3'], CHUNKED, [
        opening(1, 'echo', LONG[:43], 300), failure(1, CHUNK_INVALID, detail=opening_carries(44, 43)),
        opening(3, 'echo', LONG[:44], 300), credited(3, 172), cancel(3)]),
    ('a result\'s opening that carries other than its sender places in it ends the command CHUNK_INVALID, and cancels it', ['12.3', '12.3.3', '12.7'], CHUNKED, [
        json_request(1, 'ask', 'null'), command(2, 'clock', QUESTION),
        result_opening_in(2, LONG[:27], 300), cancelled(2), failure(1, PROCEDURE_FAILED), report(CHUNK_INVALID)]),
    ('a result\'s chunk that does not read ends the command CHUNK_INVALID, and cancels it', ['9.6', '9.6.4'], CHUNKED, [
        json_request(1, 'ask', 'null'), command(2, 'clock', QUESTION),
        result_opening_in(2, LONG[:28], 300), credited(2, 156),
        raw('A1 14 40 04  00 00 00 02  00 20 00 00 00 00 00 00 | 01'),
        cancelled(2), failure(1, PROCEDURE_FAILED), report(CHUNK_INVALID)]),
    ('a result\'s chunk off its transfer\'s chunks ends the command CHUNK_INVALID, and cancels it', ['12.5', '12.6.4', '12.7'], CHUNKED, [
        json_request(1, 'ask', 'null'), command(2, 'clock', QUESTION),
        result_opening_in(2, LONG[:28], 300), credited(2, 156),
        chunk_in(2, 29, LONG[29:77], False),
        cancelled(2), failure(1, PROCEDURE_FAILED), report(CHUNK_INVALID)]),
    # 12.2: a result, whole or an opening, held to chunkBytes, of 64 here, and one of 64 taken: its 56
    # bytes go back to ask's caller as a transfer, past what a result's header and an announcement's 20
    # bytes leave whole
    ('a result past chunkBytes ends the command ENVELOPE_TOO_LARGE, and cancels it, where one of chunkBytes is taken', ['9.6.3', '12.2'], CHUNKED, [
        json_request(1, 'ask', 'null'), command(2, 'clock', QUESTION),
        answer(2, json_string(56)), result_opening(1, ANSWER_56[:28], 56),
        credit_in(1, 56), chunk_out(1, 28, ANSWER_56[28:], True),
        json_request(3, 'ask', 'null'), command(4, 'clock', QUESTION),
        answer(4, json_string(57)), cancelled(4), failure(3, PROCEDURE_FAILED), report(TOO_LARGE)]),
    ('a result\'s opening past chunkBytes ends the command ENVELOPE_TOO_LARGE, and cancels it', ['9.6.3', '12.2', '12.3'], CHUNKED, [
        json_request(1, 'ask', 'null'), command(2, 'clock', QUESTION),
        result_opening_in(2, LONG[:49], 300), cancelled(2), failure(1, PROCEDURE_FAILED), report(TOO_LARGE)]),
    ('an opening that declares a total of 0 is answered PAYLOAD_TOO_LARGE', ['12.3.3'], CHUNKED, [
        opening(1, 'echo', b'', 0), failure(1, PAYLOAD_TOO_LARGE, detail=TOTAL_NOT_ZERO)]),
    ('a transfer past those a connection receives at once is answered CAPACITY_EXCEEDED', ['12.3.3'], {**CHUNKED, 'maximumTransfers': 1}, [
        opening(1, 'echo', LONG[:44], 300), credited(1, 172),
        opening(3, 'echo', LONG[:44], 300), failure(3, CAPACITY_EXCEEDED, detail=transfers_at_once(1)), cancel(1)]),
    ('an opening refused for two reasons is answered with the first of 12.3.3\'s order', ['12.3.3'], {**CHUNKED, 'maximumTransfers': 1}, [
        opening(1, 'echo', LONG[:44], 300), credited(1, 172),
        opening(3, 'echo', b'', 0), failure(3, PAYLOAD_TOO_LARGE, detail=TOTAL_NOT_ZERO),
        opening(5, 'echo', b'"ab"', 4), failure(5, CAPACITY_EXCEEDED, detail=transfers_at_once(1)), cancel(1)]),
    # 12.4: the budget, of 256 here, admits a transfer by its total, the openings in their order on
    # any connection; one waits half the transfer's inactivity at most, holding none of it
    ('an opening the budget left cannot hold waits, one after it waits behind it though it fits, and both are admitted in their turn once the budget frees', ['12.3.3', '12.4'], {
        **CHUNKED, 'bufferedBytesBudget': 256, 'maximumPayloadBytes': 256}, [
        opening(1, 'echo', LONG[:44], 200), credited(1, 172),
        opening(3, 'echo', LONG[:44], 200),
        opening(5, 'echo', LONG[:44], 56),
        cancel(1), credited(3, 172), credited(5, 56), cancel(3), cancel(5)]),
    ('an opening still waiting for the budget at half the transfer\'s inactivity is answered CAPACITY_EXCEEDED, and the one behind it is admitted', ['12.2.8', '12.4'], {
        **CHUNKED, 'bufferedBytesBudget': 256, 'maximumPayloadBytes': 256, 'transferInactivityTimeout': 20_000}, [
        opening(1, 'echo', LONG[:44], 200), credited(1, 172),
        opening(3, 'echo', LONG[:44], 200), armed(10_000), advance(5_000),
        opening(5, 'echo', LONG[:44], 56), armed(10_000), advance(5_000),
        failure(3, CAPACITY_EXCEEDED, detail=budget_waited(200, 10_000)), credited(5, 56), cancel(1), cancel(5)]),
    ('two transfers whose totals pass the budget together both complete: the second waits, holding none of it, and is admitted as the first\'s payload is whole, its credit setting its inactivity going', ['12.4', '12.8'], {
        **CHUNKED, 'bufferedBytesBudget': 280, 'maximumPayloadBytes': 176}, [
        opening(1, 'echo', ECHOED_176[:44], 176), credited(1, 172),
        opening(3, 'echo', ECHOED_176[:44], 176),
        chunk_in(1, 44, ECHOED_176[44:92], False), credited(1, 176),
        chunk_in(1, 92, ECHOED_176[92:140], False), chunk_in(1, 140, ECHOED_176[140:], True),
        credited(3, 172), armed(30_000),
        result_opening(1, ECHOED_176[:28], 176), credit_in(1, 176),
        chunk_out(1, 28, ECHOED_176[28:76], False), chunk_out(1, 76, ECHOED_176[76:124], False),
        chunk_out(1, 124, ECHOED_176[124:172], False), chunk_out(1, 172, ECHOED_176[172:], True),
        chunk_in(3, 44, ECHOED_176[44:92], False), credited(3, 176),
        chunk_in(3, 92, ECHOED_176[92:140], False), chunk_in(3, 140, ECHOED_176[140:], True),
        result_opening(3, ECHOED_176[:28], 176), credit_in(3, 176),
        chunk_out(3, 28, ECHOED_176[28:76], False), chunk_out(3, 76, ECHOED_176[76:124], False),
        chunk_out(3, 124, ECHOED_176[124:172], False), chunk_out(3, 172, ECHOED_176[172:], True)]),
    ("a connection that closes ends its transfers, and the budget they reserved admits another connection's opening that waited for it", ['12.4', '12.10'], {
        **CHUNKED, 'bufferedBytesBudget': 256, 'maximumPayloadBytes': 256}, [
        opened('first'), opened('second'),
        on(opening(1, 'echo', LONG[:44], 200), 'first'), on(credited(1, 172), 'first'),
        on(opening(1, 'echo', LONG[:44], 200), 'second'),
        closed('first'), on(credited(1, 172), 'second')]),
    # a result's opening waits as a request's does, its wait of 15 s, half the 30 s by default, taking
    # over from the command's own 10 s; a timer due in 15 s is the wait's alone
    ('a result\'s opening that waits for the budget past half its call\'s inactivity ends the command CAPACITY_EXCEEDED, and cancels it', ['8.2', '12.4'], {
        **CHUNKED, 'bufferedBytesBudget': 256, 'maximumPayloadBytes': 256}, [
        opening(1, 'echo', LONG[:44], 200), credited(1, 172),
        json_request(3, 'ask', 'null'), command(2, 'clock', QUESTION),
        result_opening_in(2, LONG[:28], 100), armed(15_000), advance(15_000),
        cancelled(2), failure(3, PROCEDURE_FAILED), report(CAPACITY_EXCEEDED), cancel(1)]),
    ('a result\'s opening that waits for the budget is credited once it frees, the credit setting its call\'s inactivity going again', ['12.4', '12.8'], {
        **CHUNKED, 'bufferedBytesBudget': 256, 'maximumPayloadBytes': 256}, [
        opening(1, 'echo', LONG[:44], 200), credited(1, 172),
        json_request(3, 'ask', 'null'), command(2, 'clock', QUESTION),
        result_opening_in(2, LONG[:28], 100), armed(15_000), advance(5_000),
        cancel(1), credited(2, 100),
        armed(30_000), advance(27_000), chunk_in(2, 28, LONG[28:76], False),
        armed(30_000), advance(30_000), cancelled(2), failure(3, PROCEDURE_FAILED), report('exception')]),
    ('a cancel ends the transfer of a result, and a credit after it is dropped in silence', ['12.7', '12.9.5'], CHUNKED, [
        json_request(1, 'bytes', '{"length":98}'), result_opening(1, RESULT_100[:28], 100),
        cancel(1), credit_in(1, 100)]),
    # 17.6: a reader hands its resolver the value, so -0 is the whole number 0 and 3.0 is 3; the longest
    # answer opens its transfer, 28 bytes of it, and announces its whole total, which no step carries
    ('bytes answers a whole length however written, up to 16,777,214, whose answer of 16,777,216 bytes goes as a transfer',
     ['12.2', '12.3', '17.6'], CHUNKED, [
         json_request(1, 'bytes', '{"length":0}'), result(1, '""'),
         json_request(3, 'bytes', '{"length":-0}'), result(3, '""'),
         json_request(5, 'bytes', '{"length":3}'), result(5, '"xxx"'),
         json_request(7, 'bytes', '{"length":3.0}'), result(7, '"xxx"'),
         json_request(9, 'bytes', '{"length":3e0}'), result(9, '"xxx"'),
         json_request(11, 'bytes', '{"length":%d}' % MOST_LETTERS),
         result_opening(11, ('"' + 'x' * 27).encode('utf-8'), MOST_LETTERS + 2), cancel(11)]),
    # 12.7 to 12.9: a transfer's inactivity, on the server's clock. A restart shows by an advance past
    # the first due and short of the second, then a send, before which nothing more went. The first
    # keeps the 30 s by default; the others set their own, apart from every other timer they arm
    ('a request whose transfer goes silent is answered TRANSFER_STALLED, each chunk placed setting it going again, its call then held abandoned as long',
     ['12.2.8', '12.7', '12.8', '12.9', '12.9.4'], CHUNKED, [
         opening(1, 'echo', LONG[:44], 300), credited(1, 172),
         armed(30_000), advance(20_000), chunk_in(1, 44, LONG[44:92], False),
         armed(30_000), advance(10_000), json_request(3, 'echo', '"y"'), result(3, '"y"'),
         armed(20_000), advance(20_000), failure(1, TRANSFER_STALLED, detail=nothing_came(30_000)),
         chunk_in(1, 92, LONG[92:140], False),
         armed(30_000), advance(30_000), chunk_in(1, 92, LONG[92:140], False), report(CALL_UNKNOWN)]),
    # the command ask gives 10 s, which the transfer's 20 s takes over from
    ('a command whose result comes as a transfer waits on the transfer\'s inactivity, not its own time; gone silent it ends as timed out, its call id reserved as long',
     ['9.9', '10.3', '12.7', '12.8', '12.9', '12.9.1', '12.9.4'], {**CHUNKED, 'transferInactivityTimeout': 20_000}, [
         json_request(1, 'ask', 'null'), command(2, 'clock', QUESTION),
         result_opening_in(2, LONG[:28], 300), credited(2, 156),
         armed(20_000), advance(10_000), chunk_in(2, 28, LONG[28:76], False),
         armed(20_000), advance(20_000), cancelled(2), failure(1, PROCEDURE_FAILED), report('exception'),
         chunk_in(2, 76, LONG[76:124], False), answer(2, '"late"'),
         armed(20_000), advance(20_000), chunk_in(2, 76, LONG[76:124], False), report(CALL_UNKNOWN)]),
    ('a result that gets no credit is ended TRANSFER_STALLED, a credit that grants setting it going again, one that grants nothing not',
     ['12.7', '12.8'], {**CHUNKED, 'transferInactivityTimeout': 15_000}, [
         json_request(1, 'bytes', '{"length":98}'), result_opening(1, RESULT_100[:28], 100),
         armed(15_000), advance(5_000), credit_in(1, 76), chunk_out(1, 28, RESULT_100[28:76], False),
         armed(15_000), advance(12_000), credit_in(1, 60),
         armed(3_000), advance(3_000), failure(1, TRANSFER_STALLED, detail=no_credit(15_000)), report(TRANSFER_STALLED)]),
]

# 14: relays, across a conversation's connections: a client, and a device the server relays to, which
# registers its own connection as a destination on the wire
DESTINATION_UNREACHABLE, SUBSCRIPTION_UNSUPPORTED, DESTINATION_LOST = 17, 22, 65
DEVICE = 12


def relayed(call_id, procedure, value, destination=DEVICE, flags=0x02):
    # a request that names a destination: its 4 bytes after the procedure
    return json_request(call_id, procedure, value, flags=flags, words=4, tail=word(destination, 4))


def relayed_presenting(call_id, procedure, value, block, destination=DEVICE):
    # a request that names a destination, then presents a credential: its DESTINATION block, then its
    # CREDENTIAL block, the last; a token named between angle brackets stands for its 16 bytes
    length = sum(16 if piece.startswith('<') else 1 for piece in block.split())
    return json_request(call_id, procedure, value, flags=0x0A, words=4 + length // 4,
                        tail=f'{word(destination, 4)}  {block}')


def registered(call_id=1, destination=DEVICE):
    return [on(json_request(call_id, 'register', '{"destination":%d}' % destination), 'device'),
            on(result(call_id, str(destination)), 'device')]


def logged_in(call_id=1):
    return [on(login(call_id, 'ada'), 'client'), on(result(call_id, '"ada"', OPENED), 'client')]


def leg_b(call_id, procedure, value):
    return on(command(call_id, procedure, value), 'device')


# the relay's options a conversation sets, by its name
RELAY_OPTIONS = {}


def with_relay(options, conversation):
    # a conversation whose server's relay takes these options
    RELAY_OPTIONS[conversation[0]] = options
    return conversation


def sharing_leg_b(conversation):
    # a conversation whose requester presents none through the relay, in a session of leg A's: its
    # relay admits by shareLegBSession, since what it plays is the relay's, not its admission's
    return with_relay({'beforeRoute': 'shareLegBSession'}, conversation)


conversations += [
    sharing_leg_b(('a destination registered on the wire takes a request relayed, and its result crosses back',
     ['14.1', '14.2', '14.5.1'], None, [
         opened('client'), opened('device'), *logged_in(), *registered(),
         on(relayed(3, 'echo', '"x"'), 'client'), leg_b(2, 'echo', '"x"'),
         on(answer(2, '"x"'), 'device'), on(result(3, '"x"'), 'client')])),
    sharing_leg_b(('a failure of the destination\'s crosses one relay more', ['14.5.2', '14.6'], None, [
        opened('client'), opened('device'), *logged_in(), *registered(),
        on(relayed(3, 'fail', 'null'), 'client'), leg_b(2, 'fail', 'null'),
        on(refusal(2, ON_PURPOSE, APPLICATION, detail=FAILS_ON_PURPOSE), 'device'), on(failure(3, ON_PURPOSE, APPLICATION, relays=1, detail=FAILS_ON_PURPOSE), 'client')])),
    sharing_leg_b(('a failure that crossed 255 relays crosses at 255', ['7.5', '14.6'], None, [
        opened('client'), opened('device'), *logged_in(), *registered(),
        on(relayed(3, 'fail', 'null'), 'client'), leg_b(2, 'fail', 'null'),
        on({'send': 'A1 12 00 02  00 00 00 02 | 00 07 FF 01 ' + text(FAILS_ON_PURPOSE)}, 'device'),
        on(failure(3, ON_PURPOSE, APPLICATION, relays=255, detail=FAILS_ON_PURPOSE), 'client')])),
    ('a server\'s relay admits by default a credential it forwards alone: a call presenting none or OPAQUE is refused ACCESS_DENIED, its detail naming the default, in leg A\'s connection\'s session or in none, before its destination is looked up, and its own failure crosses no relay',
     ['13.5', '14.3.1', '14.6', '14.7'], None, [
         opened('client'), opened('device'), *registered(),
         on(relayed(1, 'echo', '"x"'), 'client'), on(failure(1, ACCESS_DENIED, detail=CREDENTIAL_ALONE), 'client'),
         on(login(3, 'ada'), 'client'), on(named(result(3, '"ada"', OPENED), 'ada'), 'client'),
         on(relayed(5, 'echo', '"x"'), 'client'), on(failure(5, ACCESS_DENIED, detail=CREDENTIAL_ALONE), 'client'),
         on(relayed_presenting(7, 'echo', '"x"', opaque('<ada>')), 'client'),
         on(failure(7, ACCESS_DENIED, detail=CREDENTIAL_ALONE), 'client'),
         on(relayed_presenting(9, 'echo', '"x"', opaque('<ada>'), destination=99), 'client'),
         on(failure(9, ACCESS_DENIED, detail=CREDENTIAL_ALONE), 'client')]),
    sharing_leg_b(('a destination not registered, to a requester admitted, is answered DESTINATION_UNKNOWN', ['14.3.2'], None, [
        opened('client'), opened('device'), *logged_in(), *registered(),
        on(relayed(3, 'echo', '"x"', destination=99), 'client'), on(failure(3, DESTINATION_UNKNOWN, detail=no_destination(99)), 'client')])),
    sharing_leg_b(('a request that opens a subscription through a relay is answered SUBSCRIPTION_UNSUPPORTED', ['14.3.3'], None, [
        opened('client'), opened('device'), *logged_in(), *registered(),
        on(relayed(3, 'ticks', 'null', flags=0x12), 'client'), on(failure(3, SUBSCRIPTION_UNSUPPORTED, detail=NO_RELAYED_SUBSCRIPTION), 'client')])),
    sharing_leg_b(('a destination whose connection carries nothing back is answered DESTINATION_UNREACHABLE', ['14.3.4'], None, [
        opened('client'), opened('device', two_way=False), *logged_in(), *registered(),
        on(relayed(3, 'echo', '"x"'), 'client'), on(failure(3, DESTINATION_UNREACHABLE, detail=unreachable(DEVICE, CARRIES_NO_REQUEST)), 'client')])),
    # a connection opened again is a new connection, under a handle its transport never gave
    # (15.1): the destination stays dead on it until it registers the destination anew
    sharing_leg_b(('a destination stays registered while its connection is open, dies with it, and lives again once a connection opened since registers it anew',
     ['14.1', '14.3.4', '14.4'], None, [
         opened('client'), opened('device'), opened('device2'), *logged_in(), *registered(),
         on(json_request(1, 'register', '{"destination":%d}' % DEVICE), 'device2'),
         on(failure(1, REGISTERED_ALREADY, APPLICATION, detail=REGISTERED), 'device2'),
         closed('device'),
         on(relayed(3, 'echo', '"x"'), 'client'), on(failure(3, DESTINATION_UNREACHABLE, detail=unreachable(DEVICE, CONNECTION_CLOSED)), 'client'),
         opened('device'), on(relayed(5, 'echo', '"y"'), 'client'), on(failure(5, DESTINATION_UNREACHABLE, detail=unreachable(DEVICE, CONNECTION_CLOSED)), 'client'),
         *registered(), on(relayed(7, 'echo', '"z"'), 'client'), leg_b(2, 'echo', '"z"'),
         on(answer(2, '"z"'), 'device'), on(result(7, '"z"'), 'client')])),
    sharing_leg_b(('a destination taken out is answered DESTINATION_UNKNOWN', ['14.1'], None, [
        opened('client'), opened('device'), *logged_in(), *registered(),
        on(json_request(3, 'unregister', 'null'), 'device'), on(result(3, 'true'), 'device'),
        on(relayed(3, 'echo', '"x"'), 'client'), on(failure(3, DESTINATION_UNKNOWN, detail=relays_nothing(DEVICE)), 'client')])),
    sharing_leg_b(('a cancel on leg A cancels leg B, and leg A is answered nothing', ['14.4', '14.5.6'], None, [
        opened('client'), opened('device'), *logged_in(), *registered(),
        on(relayed(3, 'echo', '"x"'), 'client'), leg_b(2, 'echo', '"x"'),
        on(cancel(3), 'client'), on(cancelled(2), 'device'), on(answer(2, '"late"'), 'device')])),
    sharing_leg_b(('leg A\'s connection gone cancels leg B', ['14.4'], None, [
        opened('client'), opened('device'), *logged_in(), *registered(),
        on(relayed(3, 'echo', '"x"'), 'client'), leg_b(2, 'echo', '"x"'),
        closed('client'), on(cancelled(2), 'device')])),
    sharing_leg_b(('leg B\'s connection gone once it had the request is answered DESTINATION_LOST, and reported with leg A\'s connection',
     ['14.5.5', '14.6'], None, [
         opened('client'), opened('device'), *logged_in(), *registered(),
         on(relayed(3, 'echo', '"x"'), 'client'), leg_b(2, 'echo', '"x"'),
         closed('device'), on(failure(3, DESTINATION_LOST, detail=lost(DEVICE)), 'client'), on(report('exception'), 'client')])),
    sharing_leg_b(('leg B past its destination\'s timeout is cancelled, and leg A answered DESTINATION_LOST', ['14.4', '14.5.5'], None, [
        opened('client'), opened('device'), *logged_in(),
        on(json_request(1, 'register', '{"destination":%d,"timeout":2000}' % DEVICE), 'device'),
        on(result(1, str(DEVICE)), 'device'),
        on(relayed(3, 'echo', '"x"'), 'client'), leg_b(2, 'echo', '"x"'),
        armed(2_000), advance(2_000),
        on(cancelled(2), 'device'), on(failure(3, DESTINATION_LOST, detail=lost(DEVICE)), 'client'), on(report('exception'), 'client')])),
    # a refused register registers nothing: had one registered the destination, the one held would fail
    # REGISTERED_ALREADY
    sharing_leg_b(('register holds its timeout as section 1.4 holds a timeout: one refused registers nothing, and leg B waits the one held, rounded once',
     ['1.4', '14.4', '14.5.5'], None, [
         opened('client'), opened('device'), *logged_in(),
         *[on(step, 'device') for index, written in enumerate(TIMEOUTS_REFUSED) for step in refused_by_its_resolver(
             1 + 2 * index, 'register', '{"destination":%d,"timeout":%s}' % (DEVICE, written))],
         on(json_request(1 + 2 * len(TIMEOUTS_REFUSED), 'register',
                         '{"destination":%d,"timeout":%s}' % (DEVICE, json.dumps(1.4999999))), 'device'),
         on(result(1 + 2 * len(TIMEOUTS_REFUSED), str(DEVICE)), 'device'),
         on(relayed(3, 'echo', '"x"'), 'client'), leg_b(2, 'echo', '"x"'),
         armed(1), advance(1),
         on(cancelled(2), 'device'), on(failure(3, DESTINATION_LOST, detail=lost(DEVICE)), 'client'), on(report('exception'), 'client')])),
    # 14.1: a destination and an audience register cannot hold, each no registration, then the same
    # destination registered as 12.0 writes 12 (RFC 8259 §6), and refused still while it stands
    ('register holds its destination and its audience: one refused registers nothing, and an integer is taken however its JSON writes it',
     ['14.1'], None, [
         *register_refused(1),
         json_request(1 + 2 * len(REGISTERS_REFUSED), 'register', '{"audience":"a","destination":%d.0}' % DEVICE),
         result(1 + 2 * len(REGISTERS_REFUSED), str(DEVICE)),
         *refused_by_its_resolver(3 + 2 * len(REGISTERS_REFUSED), 'register', REGISTERS_REFUSED[-1])]),
    # 14.5: a result leg B brings as a transfer waits for the relay's budget, which the client's upload
    # holds, as any result's does; past half its inactivity leg B ends once its transport had it
    sharing_leg_b(('a result leg B brings that the relay\'s budget does not admit within its wait ends leg B, cancelled, and leg A is answered DESTINATION_LOST',
     ['12.4', '14.5.5'], {**CHUNKED, 'bufferedBytesBudget': 256, 'maximumPayloadBytes': 256, 'transferInactivityTimeout': 20_000}, [
         opened('client'), opened('device'), *logged_in(), *registered(),
         on(opening(3, 'echo', LONG[:44], 200), 'client'), on(credited(3, 172), 'client'),
         on(relayed(5, 'echo', '"x"'), 'client'), leg_b(2, 'echo', '"x"'),
         on(result_opening_in(2, LONG[:28], 100), 'device'), armed(10_000), advance(10_000),
         on(cancelled(2), 'device'), on(failure(5, DESTINATION_LOST, detail=lost(DEVICE)), 'client'),
         on(report(CAPACITY_EXCEEDED), 'client'), on(cancel(3), 'client')])),
    # 14.5: a result leg B brought whole, 8 + 36 bytes, goes back to leg A counted with the 20 bytes of an
    # announcement: 64 fit chunkBytes; one byte more needs a transfer, which this server sends none of,
    # and is answered as section 12.1 answers a result its side cannot send, its reason reported with
    # leg A's connection
    sharing_leg_b(('a relayed result too large for leg A is answered PROCEDURE_FAILED, and reported PAYLOAD_TOO_LARGE',
     ['9.0', '12.1', '14.6'], {**CHUNKED, 'maximumTransfers': 0}, [
         opened('client'), opened('device'), *logged_in(), *registered(),
         on(relayed(3, 'echo', '"x"'), 'client'), leg_b(2, 'echo', '"x"'),
         on(answer(2, json_string(36)), 'device'), on(result(3, json_string(36)), 'client'),
         on(relayed(5, 'echo', '"y"'), 'client'), leg_b(4, 'echo', '"y"'),
         on(answer(4, json_string(37)), 'device'), on(failure(5, PROCEDURE_FAILED, detail=''), 'client'),
         on(report(PAYLOAD_TOO_LARGE), 'client')])),
]


def credentials_through_a_relay():
    """14: what a relay does with the credential a request presents — its table, its first step, the
    route it cannot carry, and leg B's header — with the interop service's HS256 issuer and audience."""
    # the interop service's audience, and another a destination may be registered with, which no
    # credential names
    audience, other = AUDIENCE, 'bead-other'
    taken = SCHEMES_TAKEN
    # a credential its transport carried: RFC 6750's own example, its auth-scheme included
    bearer = 'Bearer mF_9.B5f-4.1JqM'
    elsewhere = '00 03 00 00'

    def as_jwt(token):
        return {'scheme': 'JWT', 'token': token}

    as_elsewhere = {'scheme': 'ELSEWHERE'}

    def to(call_id, value, block, destination=DEVICE, carried=None, procedure='echo'):
        # a request that names a destination, then presents a credential, on the client's connection
        step = relayed_presenting(call_id, procedure, value, block, destination)
        return on({**step, **({'carried': carried} if carried else {})}, 'client')

    def leg_b_presenting(call_id, value, credential=None, carried=None, connection='device', procedure='echo'):
        # the request leg B sends: what it presents in its CREDENTIAL block, and what its transport
        # carried beside it
        step = command(call_id, procedure, value)
        step['expect'].update({'flags': 0x08, 'credential': credential} if credential else {})
        return {**on(step, connection), **({'carried': carried} if carried else {})}

    def crosses(call_id, leg_b_call_id, value, *leg_b, connection='device', answer_value=None):
        # leg B's request expected, then answered by its destination, and that answer crossing back
        answered = value if answer_value is None else answer_value
        return [*leg_b, on(answer(leg_b_call_id, answered), connection), on(result(call_id, answered), 'client')]

    def registered_as(destination, audience_=None, connection='device', call_id=1):
        value = json.dumps({'destination': destination, **({'audience': audience_} if audience_ else {})},
                           separators=(',', ':'))
        return [on(json_request(call_id, 'register', value), connection), on(result(call_id, str(destination)), connection)]

    def logged_in_as_ada(call_id=1):
        return [on(login(call_id, 'ada'), 'client'), on(named(result(call_id, '"ada"', OPENED), 'ada'), 'client')]

    def refused_with(call_id, code, detail=None):
        return on(failure(call_id, code, detail=detail), 'client')

    # the HS256 issuer's tokens for carol: one that holds, and one an hour expired
    token = hs256(access(sub='carol', jti='at-relay-0001'))
    expired = hs256(access(sub='carol', exp=START - HOUR, iat=START - 2 * HOUR, jti='at-relay-0002'))
    # one for the other audience alone, with the role and two hours to live, then two for both
    # audiences: an hour to live without the role, and two hours with it
    theirs = hs256(of_role(access(sub='carol', aud=other, exp=START + 2 * HOUR, jti='at-relay-0007')))
    both = hs256(access(sub='carol', aud=[audience, other], jti='at-relay-0008'))
    both_longer = hs256(of_role(access(sub='carol', aud=[audience, other], exp=START + 2 * HOUR, jti='at-relay-0009')))
    # a JWT whose aud holds a lone surrogate after the destination's audience, which names nothing,
    # and one whose aud array holds that string beside the audience, which is no array of strings
    lone = hs256(access(sub='carol', aud=audience + '\ud800', jti='at-relay-0003'))
    beside = hs256(access(sub='carol', aud=[audience + '\ud800', audience], jti='at-relay-0004'))
    # a JWT whose claims set section 17.5 does not let read, its aud its destination's audience: its
    # exp past the largest double, written by hand since JSON has no infinity, and a claim nested 65
    # deep, the claims set at depth 1
    exp_past_a_double = compact(access(sub='carol', jti='at-relay-0005')).replace(
        b'"exp":%d' % (START + HOUR), b'"exp":1e400')
    assert b'"exp":1e400' in exp_past_a_double
    past_a_double = hs256(exp_past_a_double)
    too_deep = hs256({**access(sub='carol', jti='at-relay-0006'), 'deep': json.loads('[' * 64 + ']' * 64)})
    # a JWT whose parts do not read: its aud names nothing
    unreadable = '00 02 00 05  61 2E 62 2E 63  00 00 00'
    no_credential_came, does_not_hold = NO_CREDENTIAL, DOES_NOT_HOLD

    # the legs' payload limit, which leg A's request presenting this token, its destination and its
    # CREDENTIAL block before it, holds a byte past within an envelope of 1,024 bytes
    limit = 512
    leg_a_header = 12 + 4 + 4 + len(token) + -len(token) % 4
    assert leg_a_header + limit + 1 <= 1024, 'a payload a byte past the limit comes whole within chunkBytes'

    relayed_conversations = [
        # 14.2's table, row by row
        sharing_leg_b(('a call presenting none or OPAQUE crosses a relay to leg B presenting none, over any leg B, what its transport carried staying at the relay',
         ['14.2.1', '14.3.1', '14.7'], None, [
             opened('client'), opened('device'), opened_as('plain', carries=False, secure=False),
             *registered_as(DEVICE), *registered_as(13, connection='plain'),
             on(relayed(1, 'echo', '"x"'), 'client'), refused_with(1, SESSION_REQUIRED, CALL_IN_NO_SESSION), *logged_in_as_ada(3),
             on({**relayed(5, 'echo', '"x"'), 'carried': bearer}, 'client'),
             *crosses(5, 2, '"x"', leg_b_presenting(2, '"x"')),
             to(7, '"y"', opaque('<ada>')), *crosses(7, 4, '"y"', leg_b_presenting(4, '"y"')),
             on(relayed(9, 'echo', '"z"', destination=13), 'client'),
             *crosses(9, 6, '"z"', leg_b_presenting(6, '"z"', connection='plain'), connection='plain')])),
        ('an OPAQUE no session holds is answered SESSION_REQUIRED at a relay\'s first step, before its destination is looked up',
         ['14.3.1'], None, [
             opened('client'), opened('device'), *logged_in_as_ada(), *registered_as(DEVICE),
             to(3, '"x"', opaque(TOKEN_BYTES)), refused_with(3, SESSION_REQUIRED, does_not_hold),
             to(5, '"x"', opaque(TOKEN_BYTES), destination=99), refused_with(5, SESSION_REQUIRED, does_not_hold)]),
        ('a JWT crosses a relay, its same bytes, to a destination whose audience its aud names, read without verifying it: one expired crosses too, for its destination to verify',
         ['14.1', '14.2.2', '14.3.1', '14.3.5'], None, [
             opened('client'), opened('device'), *registered_as(DEVICE, audience),
             to(1, '"x"', jwt(token), carried=bearer),
             *crosses(1, 2, '"x"', leg_b_presenting(2, '"x"', as_jwt(token))),
             to(3, '"y"', jwt(expired)), *crosses(3, 4, '"y"', leg_b_presenting(4, '"y"', as_jwt(expired)))]),
        ('a JWT whose aud holds a lone surrogate after its destination\'s audience, alone or in an array beside that audience, names nothing at a relay that does not verify: DESTINATION_UNREACHABLE',
         ['13.8', '14.3.5'], None, [
             opened('client'), opened('device'), *registered_as(DEVICE, audience),
             to(1, '"x"', jwt(lone)), refused_with(1, DESTINATION_UNREACHABLE, unreachable(DEVICE, ANOTHER_AUDIENCE)),
             to(3, '"y"', jwt(beside)), refused_with(3, DESTINATION_UNREACHABLE, unreachable(DEVICE, ANOTHER_AUDIENCE))]),
        ('a JWT whose claims set holds a number past the largest double, or nests 65 deep, does not read at a relay that does not verify: its aud names nothing, DESTINATION_UNREACHABLE',
         ['13.8.1', '14.3.5'], None, [
             opened('client'), opened('device'), *registered_as(DEVICE, audience),
             to(1, '"x"', jwt(past_a_double)), refused_with(1, DESTINATION_UNREACHABLE, unreachable(DEVICE, ANOTHER_AUDIENCE)),
             to(3, '"y"', jwt(too_deep)), refused_with(3, DESTINATION_UNREACHABLE, unreachable(DEVICE, ANOTHER_AUDIENCE))]),
        ('a JWT to a destination of another audience, or of none, is answered DESTINATION_UNREACHABLE: its credential may hold, and its route does not',
         ['14.1', '14.3.5'], None, [
             opened('client'), opened('device'), opened('other'),
             *registered_as(DEVICE, other), *registered_as(13, connection='other'),
             to(1, '"x"', jwt(token)), refused_with(1, DESTINATION_UNREACHABLE, unreachable(DEVICE, ANOTHER_AUDIENCE)),
             to(3, '"x"', jwt(token), destination=13), refused_with(3, DESTINATION_UNREACHABLE, unreachable(13, ANOTHER_AUDIENCE))]),
        ('a JWT passes the default admission of a relay that does not verify on its scheme alone: one whose aud does not read learns which destinations exist, and none takes it',
         ['14.3.1', '14.3.2', '14.3.5'], None, [
             opened('client'), opened('device'), *registered_as(DEVICE, audience),
             to(1, '"x"', unreadable, destination=99), refused_with(1, DESTINATION_UNKNOWN, no_destination(99)),
             to(3, '"x"', unreadable), refused_with(3, DESTINATION_UNREACHABLE, unreachable(DEVICE, ANOTHER_AUDIENCE))]),
        ('an ELSEWHERE its transport carried passes the default admission of a relay that does not verify on its scheme alone, and learns which destinations exist',
         ['14.3.1', '14.3.2'], None, [
             opened('client'), opened('device'), *registered_as(DEVICE, audience),
             to(1, '"x"', elsewhere, destination=99, carried='Interop fail=true'),
             refused_with(1, DESTINATION_UNKNOWN, no_destination(99))]),
        # a token is its receiver's: forwarded, it would authenticate leg B for every requester
        ('an authentication that names a destination is answered SERVICE_UNKNOWN by its relay, which forwards none and authenticates nothing', ['14.3'], None, [
            opened('client'), opened('device'), *registered_as(DEVICE, audience),
            on(authenticate(1, 'ada', flags=0x02, words=4, tail=word(DEVICE, 4)), 'client'),
            refused_with(1, SERVICE_UNKNOWN, no_service(0)),
            on(json_request(3, 'whoami', 'null'), 'client'), refused_with(3, SESSION_REQUIRED, CALL_IN_NO_SESSION)]),
        sharing_leg_b(('a relay that shares leg B admits a call in the session leg A authenticated, which crosses presenting none, and refuses it once that session ended',
         ['13.13.5', '14.2.1', '14.3.1', '14.7'], None, [
             opened('client'), opened('device'), *registered_as(DEVICE),
             on(authenticate(1, expiring(1)), 'client'), on(authenticated(1, 1000, 'ada'), 'client'),
             to(3, '"x"', opaque('<ada>')), *crosses(3, 2, '"x"', leg_b_presenting(2, '"x"')),
             on(json_request(5, 'slow', '{"milliseconds":1000}'), 'client'), armed(1000), advance(1000), on(result(5, '1000', ENDED), 'client'),
             to(7, '"y"', opaque('<ada>')), refused_with(7, SESSION_REQUIRED, DOES_NOT_HOLD)])),
        ('an ELSEWHERE its transport carried crosses a relay to a destination registered with an audience, its credential moved to leg B\'s transport as it came',
         ['14.2.3', '14.3.1', '14.3.5'], None, [
             opened('client'), opened('device'), *registered_as(DEVICE, audience),
             to(1, '"x"', elsewhere, carried=bearer),
             *crosses(1, 2, '"x"', leg_b_presenting(2, '"x"', as_elsewhere, carried=bearer))]),
        ('an ELSEWHERE over a leg B whose transport carries none, or to a destination registered with no audience, is answered DESTINATION_UNREACHABLE, where a JWT crosses in its block',
         ['14.2.2', '14.3.5'], None, [
             opened('client'), opened_as('device', carries=False), opened('other'),
             *registered_as(DEVICE, audience), *registered_as(13, connection='other'),
             to(1, '"x"', elsewhere, carried=bearer), refused_with(1, DESTINATION_UNREACHABLE, unreachable(DEVICE, TRANSPORT_CARRIES_NO_CREDENTIAL)),
             to(3, '"x"', elsewhere, destination=13, carried=bearer), refused_with(3, DESTINATION_UNREACHABLE, unreachable(13, NO_AUDIENCE)),
             to(5, '"y"', jwt(token)), *crosses(5, 2, '"y"', leg_b_presenting(2, '"y"', as_jwt(token)))]),
        sharing_leg_b(('a JWT or an ELSEWHERE to a leg B in the clear off the machine is answered DESTINATION_UNREACHABLE, nothing tried, where a call presenting none crosses',
         ['14.2.1', '14.3.5'], None, [
             opened('client'), opened_as('device', secure=False), *logged_in_as_ada(), *registered_as(DEVICE, audience),
             to(3, '"x"', jwt(token)), refused_with(3, DESTINATION_UNREACHABLE, unreachable(DEVICE, TRANSPORT_IN_CLEAR)),
             to(5, '"x"', elsewhere, carried=bearer), refused_with(5, DESTINATION_UNREACHABLE, unreachable(DEVICE, TRANSPORT_IN_CLEAR)),
             on(relayed(7, 'echo', '"y"'), 'client'), *crosses(7, 2, '"y"', leg_b_presenting(2, '"y"'))])),
        # 14.3, step 1: what the relay neither resolves nor forwards, before its destination is looked up
        ('a credential scheme to come is answered CREDENTIAL_UNSUPPORTED at a relay\'s first step, before its admission and its destination, its detail naming the schemes it takes',
         ['14.3.1'], None, [
             opened('client'), opened('device'), *logged_in_as_ada(), *registered_as(DEVICE, audience),
             to(3, '"x"', '00 04 00 00'), refused_with(3, CREDENTIAL_UNSUPPORTED, taken),
             to(5, '"x"', 'FF FF 00 02  01 02  00 00', destination=99), refused_with(5, CREDENTIAL_UNSUPPORTED, taken)]),
        ('an ELSEWHERE whose transport carried nothing is answered SESSION_REQUIRED at a relay\'s first step, whatever leg A\'s connection\'s session',
         ['14.3.1'], None, [
             opened('client'), opened('device'), *logged_in_as_ada(), *registered_as(DEVICE, audience),
             to(3, '"x"', elsewhere), refused_with(3, SESSION_REQUIRED, no_credential_came),
             to(5, '"x"', elsewhere, destination=99), refused_with(5, SESSION_REQUIRED, no_credential_came)]),
        # 14.3, step 6: a payload past the smaller of the two legs' limits, its route judged first. Leg
        # A's request comes whole, within chunkBytes (12.2), so its header, a destination longer than
        # leg B's, binds before leg B's ever does: leg B's header, counted call by call, is held by
        # the twins, whose legs' limits differ
        sharing_leg_b(('a payload past the smaller of the two legs\' limits is answered PAYLOAD_TOO_LARGE once its route holds, whatever it presents',
         ['14.3.5', '14.3.6', '14.5.3'],
         {'maximumEnvelopeBytes': 1024, 'chunkBytes': 1024, 'maximumTransfers': 0, 'maximumPayloadBytes': limit}, [
             opened('client'), opened('device'), opened('other'), *logged_in_as_ada(),
             *registered_as(DEVICE, audience), *registered_as(13, other, connection='other'),
             to(3, json_string(limit), jwt(token)),
             *crosses(3, 2, json_string(limit), leg_b_presenting(2, json_string(limit), as_jwt(token)), answer_value='"ok"'),
             to(5, json_string(limit + 1), jwt(token)), refused_with(5, PAYLOAD_TOO_LARGE, payload_past(limit, limit + 1)),
             on(relayed(7, 'echo', json_string(limit + 1)), 'client'), refused_with(7, PAYLOAD_TOO_LARGE, payload_past(limit, limit + 1)),
             to(9, json_string(limit + 1), jwt(token), destination=13), refused_with(9, DESTINATION_UNREACHABLE, unreachable(13, ANOTHER_AUDIENCE))])),
        # 14.3: a relay that verifies, at its first step, against its destinations' audiences
        with_relay({'verifies': True}, ('a relay that verifies answers a JWT that does not hold SESSION_REQUIRED at its first step, before its destination is looked up, and forwards one that holds',
         ['14.3.1'], None, [
             opened('client'), opened('device'), *registered_as(DEVICE, audience),
             to(1, '"x"', jwt(expired)), refused_with(1, SESSION_REQUIRED, does_not_hold),
             to(3, '"x"', unreadable, destination=99), refused_with(3, SESSION_REQUIRED, does_not_hold),
             to(5, '"y"', jwt(token)), *crosses(5, 2, '"y"', leg_b_presenting(2, '"y"', as_jwt(token)))])),
        with_relay({'verifies': True}, ('a relay that verifies answers a JWT that names none of its destinations\' audiences SESSION_REQUIRED, its server\'s own audience not among them until a destination holds it',
         ['13.8.11', '14.3.1'], None, [
             opened('client'), opened('device'), opened('other'), *registered_as(DEVICE, other),
             to(1, '"x"', jwt(token)), refused_with(1, SESSION_REQUIRED, does_not_hold),
             *registered_as(13, audience, connection='other'),
             to(3, '"y"', jwt(token), destination=13),
             *crosses(3, 2, '"y"', leg_b_presenting(2, '"y"', as_jwt(token), connection='other'), connection='other')])),
        with_relay({'verifies': True}, ('a relay that verifies holds the aud it verified to its destination\'s own audience: another is answered DESTINATION_UNREACHABLE',
         ['14.3.5'], None, [
             opened('client'), opened('device'), opened('other'),
             *registered_as(DEVICE, audience), *registered_as(13, other, connection='other'),
             to(1, '"x"', jwt(token), destination=13), refused_with(1, DESTINATION_UNREACHABLE, unreachable(13, ANOTHER_AUDIENCE)),
             to(3, '"y"', jwt(token)), *crosses(3, 2, '"y"', leg_b_presenting(2, '"y"', as_jwt(token)))])),
        with_relay({'verifies': True}, ('a relay that verifies asks its verifier for an ELSEWHERE its transport carried before its destination is looked up: a verifier that fails is answered PROCEDURE_FAILED and reported, one that does not hold SESSION_REQUIRED, and one that holds crosses as it came',
         ['14.2.3', '14.3.1'], None, [
             opened('client'), opened('device'), *registered_as(DEVICE, audience),
             to(1, '"x"', elsewhere, destination=99, carried='Interop fail=true'),
             refused_with(1, PROCEDURE_FAILED), on(report('exception'), 'client'),
             to(3, '"x"', elsewhere, destination=99, carried='Interop nobody'),
             refused_with(3, SESSION_REQUIRED, does_not_hold),
             to(5, '"y"', elsewhere, carried='Interop sub=carol'),
             *crosses(5, 2, '"y"', leg_b_presenting(2, '"y"', as_elsewhere, carried='Interop sub=carol'))])),
        # 14.3, step 1: the admission reads the call's session, which a relay that verifies resolves
        with_relay({'verifies': True, 'beforeRoute': 'requireSession'}, ('a relay that verifies hands its admission the credential\'s session: requireSession admits a JWT that holds, and refuses a call in none',
         ['14.3.1'], None, [
             opened('client'), opened('device'), *registered_as(DEVICE, audience),
             to(1, '"x"', jwt(token)), *crosses(1, 2, '"x"', leg_b_presenting(2, '"x"', as_jwt(token))),
             on(relayed(3, 'echo', '"y"'), 'client'), refused_with(3, SESSION_REQUIRED, CALL_IN_NO_SESSION)])),
        # 13.10: this side refuses the token its relay verified for the destination, whose role and
        # whose end would show in the tick and at the first token's end
        with_relay({'verifies': True}, ('a JWT a relay verified for its destination alone gives nothing to its session: its role reaches no subscription, and its end moves none',
         ['13.10', '14.3.1'], None, [
             opened('client'), opened('device'), *registered_as(DEVICE, other),
             on(subscribing(1, jwt(token)), 'client'), on(result(1, 'null'), 'client'),
             to(3, '"x"', jwt(theirs)), *crosses(3, 2, '"x"', leg_b_presenting(2, '"x"', as_jwt(theirs))),
             on(tick_role(5, 1, 'admin'), 'client'), on(result(5, 'null'), 'client'),
             armed(HOUR_END), advance(HOUR_END),
             on(failure(1, SESSION_REQUIRED, detail=CREDENTIAL_SESSION_ENDED), 'client')])),
        with_relay({'verifies': True}, ('a JWT a relay verified that names this side\'s audience too moves its session: its role reaches the subscription, which ends with it',
         ['13.10', '14.3.1'], None, [
             opened('client'), opened('device'), *registered_as(DEVICE, other),
             on(subscribing(1, jwt(both)), 'client'), on(result(1, 'null'), 'client'),
             to(3, '"x"', jwt(both_longer)), *crosses(3, 2, '"x"', leg_b_presenting(2, '"x"', as_jwt(both_longer))),
             on(tick_role(5, 1, 'admin'), 'client'), on(notification(1, '1'), 'client'), on(result(5, 'null'), 'client'),
             armed(HOUR_END + HOUR * 1000), advance(HOUR_END),
             on(json_request(7, 'echo', '"still"'), 'client'), on(result(7, '"still"'), 'client'),
             armed(HOUR * 1000), advance(HOUR * 1000),
             on(failure(1, SESSION_REQUIRED, detail=CREDENTIAL_SESSION_ENDED), 'client')])),
        # ACCESS_DENIED, never SESSION_REQUIRED, which would have the client withdraw a credential
        # that may hold (9.2, step 6)
        with_relay({'beforeRoute': 'requireSession'}, ('a relay whose admission is requireSession refuses every credential it forwards without verifying with ACCESS_DENIED, whatever leg A\'s connection\'s session',
         ['9.2.6', '13.5', '14.3.1'], None, [
             opened('client'), opened('device'), *logged_in_as_ada(), *registered_as(DEVICE, audience),
             to(3, '"x"', jwt(token)), refused_with(3, ACCESS_DENIED, CALL_IN_NO_SESSION),
             to(5, '"x"', elsewhere, carried=bearer), refused_with(5, ACCESS_DENIED, CALL_IN_NO_SESSION),
             to(7, '"y"', opaque('<ada>')), *crosses(7, 2, '"y"', leg_b_presenting(2, '"y"')),
             on(relayed(9, 'echo', '"z"'), 'client'), *crosses(9, 4, '"z"', leg_b_presenting(4, '"z"'))])),
    ]

    return relayed_conversations


conversations += credentials_through_a_relay()


def procedures_taken_conversations():
    """9.11: a server's transport that takes only the procedures its application names, each
    connection it draws answered at step 5 of 9.2, as one to no resolver, for any other."""

    def address(procedure):
        return SERVICE_ID, PROCEDURES[procedure]

    def at(connection, *steps):
        return [on(step, connection) for step in steps]

    # a scheme to come, and a JWT that does not read, a.b.c, which no key verifies
    to_come, unread = '00 04 00 00', '00 02 00 05  61 2E 62 2E 63  00 00 00'

    return [
        ('a request to a procedure its connection\'s transport does not take, of a service it takes another of, is answered PROCEDURE_UNKNOWN as one absent',
         ['9.2.5', '9.11'], None, [
             opened_as('client', [address('echo')]),
             *at('client', json_request(1, 'echo', '"x"'), result(1, '"x"'),
                 json_request(3, 'fail', 'null'), failure(3, PROCEDURE_UNKNOWN, detail=no_procedure(PROCEDURES['fail'])),
                 json_request(5, 99, '{}'), failure(5, PROCEDURE_UNKNOWN, detail=no_procedure(99)))]),
        ('a connection whose transport names no procedures reaches what another connection\'s transport does not take',
         ['9.11'], None, [
             opened_as('reader', [address('echo')]), opened('client'),
             *at('reader', json_request(1, 'fail', 'null'),
                 failure(1, PROCEDURE_UNKNOWN, detail=no_procedure(PROCEDURES['fail']))),
             *at('client', json_request(1, 'fail', 'null'), failure(1, ON_PURPOSE, APPLICATION, detail=FAILS_ON_PURPOSE))]),
        # a service is known on a connection by a resolver its transport takes, never by one it does not
        ('a request to a service its connection\'s transport takes no procedure of is answered SERVICE_UNKNOWN, as a service absent',
         ['9.2.5', '9.11'], None, [
             opened_as('stranger', [(2, 1)]),
             *at('stranger', json_request(1, 'echo', '"x"'), failure(1, SERVICE_UNKNOWN, detail=no_service(SERVICE_ID)),
                 json_request(3, 99, '{}'), failure(3, SERVICE_UNKNOWN, detail=no_service(SERVICE_ID)),
                 json_request(5, 1, '{}', service_id=9), failure(5, SERVICE_UNKNOWN, detail=no_service(9)))]),
        ('a transport that takes only procedures no resolver answers shows none of their service: a request to a resolver of it is answered SERVICE_UNKNOWN',
         ['9.2.5', '9.11'], None, [
             opened_as('client', [(SERVICE_ID, 99)]),
             *at('client', json_request(1, 'echo', '"x"'), failure(1, SERVICE_UNKNOWN, detail=no_service(SERVICE_ID)),
                 json_request(3, 99, '{}'), failure(3, SERVICE_UNKNOWN, detail=no_service(SERVICE_ID)))]),
        ('a transport given no procedure takes none: every request that names no destination is answered SERVICE_UNKNOWN',
         ['9.2.5', '9.11'], None, [
             opened_as('client', []),
             *at('client', json_request(1, 'echo', '"x"'), failure(1, SERVICE_UNKNOWN, detail=no_service(SERVICE_ID)),
                 json_request(3, 99, '{}'), failure(3, SERVICE_UNKNOWN, detail=no_service(SERVICE_ID)),
                 json_request(5, 1, '{}', service_id=9), failure(5, SERVICE_UNKNOWN, detail=no_service(9)))]),
        # whoami, whose credential step 6 would resolve, is answered at step 5 first: no scheme it
        # presents is named, and no JWT read
        ('a request its connection\'s transport does not take is answered before its credential: a scheme to come is answered PROCEDURE_UNKNOWN, never CREDENTIAL_UNSUPPORTED, and a JWT is not verified',
         ['9.2.5', '9.2.6', '9.11'], None, [
             opened_as('client', [address('echo')]),
             *at('client', presenting(1, 'whoami', 'null', to_come),
                 failure(1, PROCEDURE_UNKNOWN, detail=no_procedure(PROCEDURES['whoami'])),
                 presenting(3, 'whoami', 'null', unread),
                 failure(3, PROCEDURE_UNKNOWN, detail=no_procedure(PROCEDURES['whoami'])),
                 presenting(5, 'echo', '"x"', to_come), failure(5, CREDENTIAL_UNSUPPORTED, detail=SCHEMES_TAKEN))]),
        ('past the calls its connection has its server answer at once, a request its transport does not take is answered CAPACITY_EXCEEDED: the bound comes first',
         ['9.2.3', '9.2.5', '9.11'], {'maximumAnsweringCalls': 1}, [
             opened_as('client', [address('slow')]),
             *at('client', json_request(1, 'slow', SLOW),
                 json_request(3, 'fail', 'null'), failure(3, CAPACITY_EXCEEDED, detail=answered_at_once(1)), cancel(1),
                 json_request(5, 'fail', 'null'), failure(5, PROCEDURE_UNKNOWN, detail=no_procedure(PROCEDURES['fail'])))]),
        ('a request that names a destination, to a server that relays nothing, is answered DESTINATION_UNKNOWN whatever its connection\'s transport takes',
         ['9.2.4', '9.11'], None, [
             opened_as('client', [address('echo')]),
             *at('client', json_request(1, 'fail', 'null', flags=0x02, words=4, tail='00 00 00 05'),
                 failure(1, DESTINATION_UNKNOWN, detail=relays_nothing(5)))]),
        sharing_leg_b(('a request that names a destination crosses the relay whatever its connection\'s transport takes',
         ['9.11', '14.2'], None, [
             opened_as('client', [address('login')]), opened('device'), *logged_in(), *registered(),
             *at('client', json_request(3, 'echo', '"x"'),
                 failure(3, PROCEDURE_UNKNOWN, detail=no_procedure(PROCEDURES['echo'])),
                 relayed(5, 'echo', '"y"')),
             leg_b(2, 'echo', '"y"'), on(answer(2, '"y"'), 'device'), on(result(5, '"y"'), 'client')])),
        ('a request that opens a transfer to a procedure its connection\'s transport does not take is answered PROCEDURE_UNKNOWN, its transfer given no credit',
         ['9.2.5', '9.11', '12.3'], CHUNKED, [
             opened_as('client', [address('bytes')]),
             *at('client', opening(1, 'echo', LONG[:44], 300),
                 failure(1, PROCEDURE_UNKNOWN, detail=no_procedure(PROCEDURES['echo'])))]),
        ('a request to a procedure that notifies, which its connection\'s transport does not take, opens no subscription',
         ['9.2.5', '9.11', '11.2'], None, [
             opened_as('client', [address('tick')]),
             *at('client', subscribe(1), failure(1, PROCEDURE_UNKNOWN, detail=no_procedure(PROCEDURES['ticks'])),
                 tick(3, 1), result(3, 'null'))]),
    ]


conversations += procedures_taken_conversations()

# a token a send presents is one an earlier step named
for name, _, _, *rest in conversations:
    tokens = set()

    for step in rest[-1]:
        for token in re.findall(r'<([a-z][a-z0-9]*)>', step.get('send', '')):
            assert token in tokens, f'{name}: presents <{token}>, which no step before it named'

        tokens |= {step['token']} if 'token' in step else set()

# ! a request or a result, whole or an opening, past its chunkBytes is refused ENVELOPE_TOO_LARGE
# (12.2): one sent so is the conversation's point, its next expect on its connection that refusal, a
# request's failure on its call id, a result's cancel on its call id, or it would be refused in
# silence of its intent
for name, _, limits, *rest in conversations:
    chunk_bytes = (limits or {}).get('chunkBytes', 1_048_576)
    steps = rest[-1]

    for index, step in enumerate(steps):
        octets = step.get('send', '').replace('|', ' ').split()

        if len(octets) < 8 or octets[1] not in ('10', '11') or len(octets) <= chunk_bytes:
            continue

        call_id = int(''.join(octets[4:8]), 16)
        answer_ = next((later['expect'] for later in steps[index + 1:]
                        if 'expect' in later and later.get('on') == step.get('on')), None)

        if octets[1] == '10':
            assert answer_ is not None and answer_.get('callId') == call_id and \
                answer_.get('failure', {}).get('code') == TOO_LARGE, \
                f'{name}: sends a request of {len(octets)} bytes past its chunkBytes, {chunk_bytes}, refused in silence of its intent'
        else:
            assert answer_ is not None and answer_.get('callId') == call_id and answer_.get('kind') == CANCEL, \
                f'{name}: sends a result of {len(octets)} bytes past its chunkBytes, {chunk_bytes}, refused in silence of its intent'

document = {
    '$schema': 'schemas/conversations.schema.json',
    '$comment': [
        "Bead's conversations: what a server of the interop service (its blueprint, interop-blueprint.json, and what it does, interop-service.json) does with what its clients send, played by every implementation's tests against its own server.",
        'A step is what the test does, or what the server under test does next. send is what the client sends, in hexadecimal as vectors.json writes it; close closes the client\'s connection.',
        'carried, beside a send, is the credential the client\'s transport carried beside that envelope, as the transport hands it on: over HTTP, its Authorization\'s value, its surrounding whitespace removed; beside an expect of a request leg B sends to a destination\'s connection, what leg B\'s transport carried beside it. Absent, it carried none.',
        'token, beside an expect whose answer announced OPAQUE, names the token that answer carried, which is random; a later send of the conversation writes that token, its 16 bytes, as its name between angle brackets, <ada>.',
        'expect is the next envelope the server sends: its kind, its call id, and its payload or its failure; a request, its flags, its service and its procedure too, and credential, the CREDENTIAL block it presents, as vectors.json writes a header\'s, a JWT\'s token a character a byte; none, it presents none. A failure compares its code, its scope, the relays it crossed and its detail, the detail every side writes (spec 7.6). credential, on an answer, is the scheme of the CREDENTIAL block it carried, what it announced: OPAQUE for a session\'s token, which is random, NONE for its end; none, it carried no block. A result that opens a transfer gives its total too; a chunk, its offset, whether it is the last, and its payload; a credit, paced, whether it is PACED, and its end.',
        'report is the next thing the server reports to its application: a protocol code, or exception for an error that carries none. closed is the server closing that connection itself: nothing more comes on it, and the conversation\'s next steps name another connection, or none.',
        'A step may move time, on the clock the server is given (decision 0011): until timer waits, on the real clock and within a patience, for a timer armed on it, due exactly that many milliseconds from now; advance steps it that many milliseconds from due to due, as spec/clocks.json states and holds the test clocks of both sides to, and follows an until timer since the last send, expect or advance; wall moves the wall clock alone, forward or back. wallClock is where the wall clock starts.',
        'A conversation that opens its connections, open, plays them all at once: every other step names its connection, on, but a step that moves time, which is the server\'s, and each connection has its own expectations; one that opens none plays one connection, opened before its first step. twoWay false beside open declares a connection that carries nothing back, as an HTTP client that does not listen; carries false, one whose transport carries no credential beside an envelope it sends, as a WebSocket\'s toward its client or a listen\'s batch; secure false, one that reaches off the machine in the clear, neither over TLS nor within the machine. By default a connection carries a credential and is secure. procedures beside open declares the procedures that connection\'s transport takes, by service id and procedure id (section 9.11): absent, every one; empty, none. A connection closed and opened again is a new connection under the same name.',
        'Before each send, after close, and at the end, nothing more was sent or reported: what a conversation does not expect, a server does not do.',
        'limits, where given, are the server\'s limits, by the names section 12.2 gives them, in milliseconds for a time; any other is its default. pacing, where given, bounds the queues of its paced subscriptions. relay, where given, sets the options of the server\'s relay: verifies true has it verify what it forwards (decision 0010); beforeRoute names its admission, requireCredential by default, shareLegBSession or requireSession.',
        'listener, where given, is what the server\'s application does from within a telling: on the first telling of its kind on a connection, and once, it calls command, a command of the interop service\'s, on that connection, with the clock\'s question as its payload, and lets its answer go. telling report is a report it hears with that connection; read, its debug listener hearing an envelope read on it; activity, its sessions telling that a message moved the last activity of that connection\'s session (13.7).',
        'The server is given the interop service\'s credentials: credentials.jwt, its keys, its audience, and its key set with the issuers it answers for, which answers on the server\'s clock as its words say, and with maximumWaitingCalls, the most calls that wait for one issuer\'s deadline at once; and credentials.elsewhere, its verifier, which settles on the server\'s clock as its words say. A server whose limits hold chunkBytes or maximumEnvelopeBytes under 1,024 bytes is given no JWT key and no key set, which section 12.2 forbids beside them, and takes no JWT. A JWT a send presents is written as its characters\' bytes, as any header byte is.',
        'clauses are the units of spec.md an entry checks: a clause, 9.2; an item of its numbered list, 9.2.5; a row of its table, counted from 1, 15.6.8.',
    ],
    'specVersion': spec_version(),
    'wallClock': WALL_CLOCK,
    'conversations': [
        {'name': name, 'clauses': citing_no_detail(clauses, rest[-1]), **({'limits': limits} if limits else {}),
         **({'pacing': rest[0]} if len(rest) > 1 else {}), **({'relay': RELAY_OPTIONS[name]} if name in RELAY_OPTIONS else {}),
         **({'listener': LISTENERS[name]} if name in LISTENERS else {}),
         'steps': rest[-1]}
        for name, clauses, limits, *rest in conversations
    ],
}

# written when run, and not when make_metrics.py takes its steps from here
if __name__ == '__main__':
    write_json('conversations.json', document)

    print(len(conversations), 'conversations')
