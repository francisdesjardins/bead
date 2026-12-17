"""Writes spec/limits.json: spec 12.2's ranges and refusal order, as a router, a facade and the HTTP
gateway judge them, the message bound's range (15.3), and whole-envelope limits (15.11)."""
import json

from conformance import unit_order, write_json
from spec_version import spec_version

RANGES = [
    ('bufferedBytesBudget', '12.2.5', 1, 9007199254740991),
    ('chunkBytes', '12.2.2', 64, 1073741823),
    ('maximumAnsweringCalls', '12.2.10', 1, 2147483647),
    ('maximumChunkRuns', '12.2.7', 1, 2147483647),
    ('maximumDetailBytes', '12.2.9', 0, 16777215),
    ('maximumEnvelopeBytes', '12.2.1', 64, 1073741823),
    ('maximumPayloadBytes', '12.2.4', 1, 1073741823),
    ('maximumTransfers', '12.2.6', 0, 2147483647),
    ('windowBytes', '12.2.3', 128, 2147483647),
]
ROWS = {name: row for name, row, _, _ in RANGES}
ROWS['transferInactivityTimeout'] = '12.2.8'
ROWS['maximumMessageBytes'] = '15.3'
RULES = ['chunkWithinEnvelope', 'windowOfTwoChunks', 'payloadWithinBudget']
# the message bound's ceiling, 12.2's largest envelope (15.3)
MESSAGE_BYTES = 1073741823
# the facades that take 15.11's whole envelope, the HTTP ones
OVER_HTTP = ('wholeEnvelope', 'httpServer', 'httpClient')
# the row of each option a builder is given beside its limits, and of each gauge's ceiling
BESIDE_ROWS = {'maximumWaitingExchanges': '15.12.3', 'exchangeTimeout': '15.12.8', 'maximumConnections': '15.12.1',
               'heartbeat': '15.3', 'maximumExchanges': 'transcoding:10.3'}
CEILING_ROWS = {'largestOutboxBytes': '15.12.6', 'largestUnsentBytes': '15.12.13'}
NOT_WHOLE = 'A limit that is not a whole number'
UNDER_ZERO = 'A limit under zero'
PAST_INT = 'A count past a C# `int`'
cases = []


def case(name, given, *, names=None, rule=None, held=None, builder='router', takes_jwt=False, message_bytes=None,
         beside=None, ceilings=None):
    """One build, its first refusal or the limits it holds, with each unplayable value's row."""
    clauses = {'12.2', *(ROWS[key] for key in given)}
    if names:
        clauses.add(ROWS[names])
    if builder in OVER_HTTP:
        clauses.add('15.11')
    if message_bytes is not None:
        clauses.add('15.3')
    for option in beside or {}:
        clauses.add(BESIDE_ROWS[option])
    for gauge in ceilings or {}:
        clauses.add(CEILING_ROWS[gauge])
    if builder == 'httpGateway':
        clauses.add('transcoding:10.2')
        if takes_jwt:
            clauses.add('transcoding:2.4')
    entry = {'name': name, 'clauses': sorted(clauses, key=unit_order), 'builder': builder}
    if takes_jwt:
        entry['takesJwt'] = True
    entry['given'] = given
    if message_bytes is not None:
        entry['messageBytes'] = message_bytes
    if beside:
        entry['beside'] = beside
    entry['outcome'] = 'refused' if names or rule else 'taken'
    if names:
        entry['names'] = names
    if rule:
        entry['rule'] = rule
    if held:
        entry['held'] = held
    if ceilings:
        entry['ceilings'] = ceilings
    differs = []
    values = list(given.items())
    if message_bytes is not None:
        values.append(('maximumMessageBytes', message_bytes))
    for limit, value in values:
        if isinstance(value, (dict, float)):
            differs.extend({'row': NOT_WHOLE, 'language': side} for side in ('C#', 'Rust'))
        elif value < 0:
            differs.append({'row': UNDER_ZERO, 'language': 'Rust'})
        elif limit in ('windowBytes', 'maximumAnsweringCalls', 'maximumTransfers', 'maximumChunkRuns') and value > 2147483647:
            differs.append({'row': PAST_INT, 'language': 'C#'})
    if differs:
        entry['differs'] = differs
    cases.append(entry)


for limit, _, minimum, maximum in RANGES:
    for value in (minimum - 1, minimum, maximum, maximum + 1):
        given = {limit: value}
        if limit == 'chunkBytes':
            given.update(maximumEnvelopeBytes=max(64, min(value, maximum)),
                         windowBytes=2 * max(64, min(value, maximum)))
        elif limit == 'maximumEnvelopeBytes':
            given['chunkBytes'] = 64
        elif limit == 'windowBytes':
            given.update(chunkBytes=64, maximumEnvelopeBytes=64)
        elif limit == 'maximumPayloadBytes':
            given['bufferedBytesBudget'] = max(1, value)
        elif limit == 'bufferedBytesBudget':
            given['maximumPayloadBytes'] = 1
        case(f'{limit} {value}', given, names=limit if value < minimum or value > maximum else None,
             held={limit: value} if minimum <= value <= maximum else None)

case('chunkBytes -1', {'chunkBytes': -1}, names='chunkBytes')
for limit, text in (('chunkBytes', '64'), ('maximumTransfers', '4')):
    for value, written in ((1.5, '1.5'), ({'nan': True}, 'NaN'), ({'infinity': True}, 'Infinity'),
                           ({'json': text}, json.dumps(text)), ({'json': True}, 'true')):
        case(f'{limit} {written}', {limit: value}, names=limit)

case('chunkBytes 1073741824 beside maximumAnsweringCalls 0',
     {'chunkBytes': 1073741824, 'maximumAnsweringCalls': 0}, names='chunkBytes')
case('bufferedBytesBudget 9007199254740992 beside chunkBytes 0',
     {'bufferedBytesBudget': 9007199254740992, 'chunkBytes': 0}, names='bufferedBytesBudget')
case('maximumDetailBytes 16777216 beside a chunk past its envelope',
     {'maximumDetailBytes': 16777216, 'chunkBytes': 128, 'maximumEnvelopeBytes': 64}, names='maximumDetailBytes')
case('a chunk past its envelope beside a payload past its budget',
     {'chunkBytes': 128, 'maximumEnvelopeBytes': 64, 'maximumPayloadBytes': 2, 'bufferedBytesBudget': 1},
     rule='chunkWithinEnvelope')
case('maximumPayloadBytes 0 beside transferInactivityTimeout 0',
     {'maximumPayloadBytes': 0, 'transferInactivityTimeout': 0}, names='maximumPayloadBytes')
case('a payload past its budget beside transferInactivityTimeout 0',
     {'maximumPayloadBytes': 2, 'bufferedBytesBudget': 1, 'transferInactivityTimeout': 0}, rule='payloadWithinBudget')

for envelope in (1073741823, 1073741824, 63):
    case(f'whole envelope {envelope}', {'maximumEnvelopeBytes': envelope}, builder='wholeEnvelope',
         names=None if envelope == 1073741823 else 'maximumEnvelopeBytes',
         held={'chunkBytes': envelope, 'windowBytes': 2 * envelope} if envelope == 1073741823 else None)
case('whole envelope 1073741824 beside maximumTransfers 1',
     {'maximumEnvelopeBytes': 1073741824, 'maximumTransfers': 1}, builder='wholeEnvelope', names='maximumTransfers')
case('whole envelope 1073741824 beside bufferedBytesBudget 0',
     {'maximumEnvelopeBytes': 1073741824, 'bufferedBytesBudget': 0}, builder='wholeEnvelope', names='maximumEnvelopeBytes')
case('whole envelope 1024 beside chunkBytes 0 and windowBytes 0',
     {'maximumEnvelopeBytes': 1024, 'chunkBytes': 0, 'windowBytes': 0}, builder='wholeEnvelope',
     held={'chunkBytes': 1024, 'windowBytes': 2048})

# each adjacent pair of the router's steps, the nine ranges, the three rules, the timeout and the
# floor, pinned by a case that fails both and is refused by the first
case('maximumAnsweringCalls 0 beside maximumChunkRuns 0',
     {'maximumAnsweringCalls': 0, 'maximumChunkRuns': 0}, names='maximumAnsweringCalls')
case('maximumChunkRuns 0 beside maximumDetailBytes 16777216',
     {'maximumChunkRuns': 0, 'maximumDetailBytes': 16777216}, names='maximumChunkRuns')
case('maximumDetailBytes 16777216 beside maximumEnvelopeBytes 63',
     {'maximumDetailBytes': 16777216, 'maximumEnvelopeBytes': 63, 'chunkBytes': 64}, names='maximumDetailBytes')
case('maximumEnvelopeBytes 63 beside maximumPayloadBytes 0',
     {'maximumEnvelopeBytes': 63, 'chunkBytes': 64, 'maximumPayloadBytes': 0}, names='maximumEnvelopeBytes')
for transfers in (-1, 2147483648):
    case(f'maximumPayloadBytes 0 beside maximumTransfers {transfers}',
         {'maximumPayloadBytes': 0, 'maximumTransfers': transfers}, names='maximumPayloadBytes')
for transfers in (-1, 2147483648):
    case(f'maximumTransfers {transfers} beside windowBytes 127',
         {'maximumTransfers': transfers, 'windowBytes': 127, 'chunkBytes': 64, 'maximumEnvelopeBytes': 64},
         names='maximumTransfers')
case('windowBytes 127 beside a chunk past its envelope',
     {'windowBytes': 127, 'chunkBytes': 128, 'maximumEnvelopeBytes': 64}, names='windowBytes')
case('a chunk past its envelope beside a window under two chunks',
     {'chunkBytes': 128, 'maximumEnvelopeBytes': 64, 'windowBytes': 128}, rule='chunkWithinEnvelope')
case('a window under two chunks', {'chunkBytes': 128, 'maximumEnvelopeBytes': 128, 'windowBytes': 255},
     rule='windowOfTwoChunks')
case('a window of two chunks', {'chunkBytes': 128, 'maximumEnvelopeBytes': 128, 'windowBytes': 256},
     held={'windowBytes': 256})
case('a window under two chunks beside a payload past its budget',
     {'chunkBytes': 128, 'maximumEnvelopeBytes': 128, 'windowBytes': 255, 'maximumPayloadBytes': 2,
      'bufferedBytesBudget': 1}, rule='windowOfTwoChunks')
case("a JWT side's chunk and envelope 512 beside transferInactivityTimeout 0",
     {'chunkBytes': 512, 'maximumEnvelopeBytes': 512, 'windowBytes': 1024, 'transferInactivityTimeout': 0},
     takes_jwt=True, names='transferInactivityTimeout')
case("a JWT side's chunk 1023", {'chunkBytes': 1023, 'maximumEnvelopeBytes': 1024, 'windowBytes': 2046},
     takes_jwt=True, rule='jwtFloor')
case("a JWT side's chunk and envelope 1024", {'chunkBytes': 1024, 'maximumEnvelopeBytes': 1024, 'windowBytes': 2048},
     takes_jwt=True, held={'chunkBytes': 1024})
case("a JWT side's whole envelope 1023", {'maximumEnvelopeBytes': 1023}, builder='wholeEnvelope', takes_jwt=True,
     rule='jwtFloor')
case('whole envelope 1024 beside maximumTransfers -1', {'maximumEnvelopeBytes': 1024, 'maximumTransfers': -1},
     builder='wholeEnvelope', names='maximumTransfers')

# a facade judges its limits first, the floor among them where it takes or presents a JWT, then its
# message bound, then its transport's options; the gateway its limits before its own options
FLOORED = {'chunkBytes': 1023, 'maximumEnvelopeBytes': 1024, 'windowBytes': 2046}
UNDER_FLOOR = {'chunkBytes': 63, 'maximumEnvelopeBytes': 1024, 'windowBytes': 2046}
TIMED_OUT = {**FLOORED, 'transferInactivityTimeout': 0}
NO_WAITING = {'maximumWaitingExchanges': 0}
NO_EXCHANGE_TIMEOUT = {'exchangeTimeout': 0}
NO_CONNECTIONS = {'maximumConnections': 0}
NO_HEARTBEAT = {'heartbeat': 0}
NO_EXCHANGES = {'maximumExchanges': 0}
PAST_ENVELOPE = {'maximumEnvelopeBytes': 1073741824}
UNDER_MESSAGE = {'maximumEnvelopeBytes': 1024, 'chunkBytes': 1024}

case("an HTTP server's maximumAnsweringCalls 0", {'maximumAnsweringCalls': 0}, builder='httpServer',
     names='maximumAnsweringCalls')
case("an HTTP server's maximumAnsweringCalls 0 beside bufferedBytesBudget 0",
     {'maximumAnsweringCalls': 0, 'bufferedBytesBudget': 0}, builder='httpServer', names='bufferedBytesBudget')
case("an HTTP server's maximumAnsweringCalls 0 beside maximumWaitingExchanges 0", {'maximumAnsweringCalls': 0},
     builder='httpServer', beside=NO_WAITING, names='maximumAnsweringCalls')
case("an HTTP server's maximumTransfers 1 beside maximumAnsweringCalls 0",
     {'maximumTransfers': 1, 'maximumAnsweringCalls': 0}, builder='httpServer', names='maximumTransfers')
case("an HTTP server's payload past its budget beside maximumWaitingExchanges 0",
     {'maximumPayloadBytes': 2, 'bufferedBytesBudget': 1}, builder='httpServer', beside=NO_WAITING,
     rule='payloadWithinBudget')
case("an HTTP server's transferInactivityTimeout 0 beside maximumWaitingExchanges 0",
     {'transferInactivityTimeout': 0}, builder='httpServer', beside=NO_WAITING, names='transferInactivityTimeout')
case("an HTTP server's envelope 67108864", {'maximumEnvelopeBytes': 67108864}, builder='httpServer',
     ceilings={'largestOutboxBytes': 134217728})
case("an HTTP client's maximumAnsweringCalls 0 beside exchangeTimeout 0", {'maximumAnsweringCalls': 0},
     builder='httpClient', beside=NO_EXCHANGE_TIMEOUT, names='maximumAnsweringCalls')
case("a JWT HTTP client's envelope 1023 beside exchangeTimeout 0", {'maximumEnvelopeBytes': 1023},
     builder='httpClient', takes_jwt=True, beside=NO_EXCHANGE_TIMEOUT, rule='jwtFloor')
case("a WebSocket server's chunk, envelope and counts at 2147483647",
     {limit: 2147483647 for limit in ('chunkBytes', 'maximumEnvelopeBytes', 'maximumAnsweringCalls',
                                      'maximumTransfers', 'windowBytes')},
     builder='webSocketServer', names='chunkBytes')
case("a WebSocket server's envelope 1073741824 beside a message bound of 1024", PAST_ENVELOPE,
     builder='webSocketServer', message_bytes=1024, names='maximumEnvelopeBytes')
case("a WebSocket server's message bound of 1023 beside an envelope of 1024", UNDER_MESSAGE,
     builder='webSocketServer', message_bytes=1023, names='maximumMessageBytes')
case("a WebSocket server's message bound of 1073741824", {}, builder='webSocketServer', message_bytes=1073741824,
     names='maximumMessageBytes')
case("a WebSocket server's maximumAnsweringCalls 0 beside maximumConnections 0", {'maximumAnsweringCalls': 0},
     builder='webSocketServer', beside=NO_CONNECTIONS, names='maximumAnsweringCalls')
case("a WebSocket server's window under two chunks beside a message bound of 63",
     {'chunkBytes': 128, 'maximumEnvelopeBytes': 128, 'windowBytes': 255}, builder='webSocketServer',
     message_bytes=63, rule='windowOfTwoChunks')
case("a JWT WebSocket server's chunk 1023 beside maximumConnections 0", FLOORED, builder='webSocketServer',
     takes_jwt=True, beside=NO_CONNECTIONS, rule='jwtFloor')
case("a WebSocket server's chunk 4194304 and window 8388608", {'chunkBytes': 4194304, 'windowBytes': 8388608},
     builder='webSocketServer', ceilings={'largestUnsentBytes': 603981824})
case("a WebSocket client's envelope 1073741824 beside a message bound of 1024", PAST_ENVELOPE,
     builder='webSocketClient', message_bytes=1024, names='maximumEnvelopeBytes')
case("a WebSocket client's message bound of 1023 beside an envelope of 1024", UNDER_MESSAGE,
     builder='webSocketClient', message_bytes=1023, names='maximumMessageBytes')
case("a WebSocket client's message bound of -1", {}, builder='webSocketClient', message_bytes=-1,
     names='maximumMessageBytes')
case('a WebSocket client\'s message bound "1024"', {}, builder='webSocketClient', message_bytes={'json': '1024'},
     names='maximumMessageBytes')
case("a WebSocket client's maximumAnsweringCalls 0 beside heartbeat 0", {'maximumAnsweringCalls': 0},
     builder='webSocketClient', beside=NO_HEARTBEAT, names='maximumAnsweringCalls')
case("a WebSocket client's transferInactivityTimeout 0 beside a message bound of 63",
     {'transferInactivityTimeout': 0}, builder='webSocketClient', message_bytes=63,
     names='transferInactivityTimeout')
case("a WebSocket client's message bound of 63 beside heartbeat 0", {}, builder='webSocketClient', message_bytes=63,
     beside=NO_HEARTBEAT, names='maximumMessageBytes')
case("a JWT WebSocket client's chunk 1023 beside a message bound of 63", FLOORED, builder='webSocketClient',
     takes_jwt=True, message_bytes=63, rule='jwtFloor')
for message_bytes in (MESSAGE_BYTES, MESSAGE_BYTES + 1):
    case(f"a WebSocket client's message bound of {message_bytes}", {}, builder='webSocketClient',
         message_bytes=message_bytes, names=None if message_bytes == MESSAGE_BYTES else 'maximumMessageBytes')
case("a JWT HTTP server's envelope 63", {'maximumEnvelopeBytes': 63}, builder='httpServer', takes_jwt=True,
     names='maximumEnvelopeBytes')
case("a JWT HTTP server's envelope 1023 beside transferInactivityTimeout 0",
     {'maximumEnvelopeBytes': 1023, 'transferInactivityTimeout': 0}, builder='httpServer', takes_jwt=True,
     names='transferInactivityTimeout')
case("a JWT HTTP server's envelope 1023 beside maximumWaitingExchanges 0", {'maximumEnvelopeBytes': 1023},
     builder='httpServer', takes_jwt=True, beside=NO_WAITING, rule='jwtFloor')
case("an HTTP client's transferInactivityTimeout 0 beside exchangeTimeout 0", {'transferInactivityTimeout': 0},
     builder='httpClient', beside=NO_EXCHANGE_TIMEOUT, names='transferInactivityTimeout')
case("a JWT HTTP client's envelope 63", {'maximumEnvelopeBytes': 63}, builder='httpClient', takes_jwt=True,
     names='maximumEnvelopeBytes')
case("a JWT HTTP client's envelope 1023 beside transferInactivityTimeout 0",
     {'maximumEnvelopeBytes': 1023, 'transferInactivityTimeout': 0}, builder='httpClient', takes_jwt=True,
     names='transferInactivityTimeout')
case("a JWT WebSocket server's chunk 63", UNDER_FLOOR, builder='webSocketServer', takes_jwt=True, names='chunkBytes')
case("a JWT WebSocket server's chunk 1023 beside transferInactivityTimeout 0", TIMED_OUT, builder='webSocketServer',
     takes_jwt=True, names='transferInactivityTimeout')
case("a JWT WebSocket server's chunk 1023 beside a message bound of 63", FLOORED, builder='webSocketServer',
     takes_jwt=True, message_bytes=63, rule='jwtFloor')
case("a WebSocket server's transferInactivityTimeout 0 beside a message bound of 63",
     {'transferInactivityTimeout': 0}, builder='webSocketServer', message_bytes=63,
     names='transferInactivityTimeout')
case("a WebSocket server's message bound of 63 beside maximumConnections 0", {}, builder='webSocketServer',
     message_bytes=63, beside=NO_CONNECTIONS, names='maximumMessageBytes')
case("a JWT WebSocket client's chunk 63", UNDER_FLOOR, builder='webSocketClient', takes_jwt=True, names='chunkBytes')
case("a JWT WebSocket client's chunk 1023 beside transferInactivityTimeout 0", TIMED_OUT, builder='webSocketClient',
     takes_jwt=True, names='transferInactivityTimeout')
case("a JWT WebSocket server's message bound of 63 beside maximumConnections 0", {}, builder='webSocketServer',
     takes_jwt=True, message_bytes=63, beside=NO_CONNECTIONS, names='maximumMessageBytes')
case("a JWT WebSocket client's message bound of 63 beside heartbeat 0", {}, builder='webSocketClient',
     takes_jwt=True, message_bytes=63, beside=NO_HEARTBEAT, names='maximumMessageBytes')
case("a gateway's maximumAnsweringCalls 0 beside maximumExchanges 0", {'maximumAnsweringCalls': 0},
     builder='httpGateway', beside=NO_EXCHANGES, names='maximumAnsweringCalls')
case("a gateway's payload past its budget beside maximumExchanges 0",
     {'maximumPayloadBytes': 2, 'bufferedBytesBudget': 1}, builder='httpGateway', beside=NO_EXCHANGES,
     rule='payloadWithinBudget')
case("a gateway's transferInactivityTimeout 0 beside maximumExchanges 0", {'transferInactivityTimeout': 0},
     builder='httpGateway', beside=NO_EXCHANGES, names='transferInactivityTimeout')
case("a gateway's chunk 0", {'chunkBytes': 0}, builder='httpGateway', names='chunkBytes')
case("a bearer-jwt gateway's chunk 63", UNDER_FLOOR, builder='httpGateway', takes_jwt=True, names='chunkBytes')
case("a bearer-jwt gateway's chunk 1023 beside transferInactivityTimeout 0", TIMED_OUT, builder='httpGateway',
     takes_jwt=True, names='transferInactivityTimeout')
case("a bearer-jwt gateway's chunk 1023 beside maximumExchanges 0", FLOORED, builder='httpGateway', takes_jwt=True,
     beside=NO_EXCHANGES, rule='jwtFloor')

write_json('limits.json', {
    '$schema': 'schemas/limits.schema.json',
    '$comment': ["The limits' ranges and first refusal, spec 12.2, as a router, a facade and the HTTP gateway judge them,"
                 ' the message bound, spec 15.3, and whole-envelope limits, spec 15.11.',
                 'given holds each option as supplied; nan, infinity and json carry values JSON numbers cannot.',
                 'taken reads held from the built limits; refused names the first limit or rule that fails.',
                 'takesJwt builds the side with a JWT to take or present, a gateway under bearer-jwt among them, so'
                 " 12.2's floor applies; messageBytes is the message bound a WebSocket facade is given (15.3); beside"
                 " gives one option of a facade's transport, or of a gateway's own, which its limits come before;"
                 " ceilings are the transport's gauges' ceilings, read back unstarted on a taken facade case."],
    'specVersion': spec_version(),
    'ranges': [{'limit': limit, 'row': row, 'minimum': minimum, 'maximum': maximum}
               for limit, row, minimum, maximum in RANGES],
    'rules': RULES,
    'messageBytes': {'clause': '15.3', 'maximum': MESSAGE_BYTES},
    'cases': cases,
})
print(len(RANGES), 'limit ranges and', len(cases), 'cases')
