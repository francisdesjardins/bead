"""Writes spec/limits.json: spec 12.2's ranges, refusal order and whole-envelope limits (15.11)."""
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
RULES = ['chunkWithinEnvelope', 'windowOfTwoChunks', 'payloadWithinBudget']
NOT_WHOLE = 'A limit that is not a whole number'
UNDER_ZERO = 'A limit under zero'
PAST_INT = 'A count past a C# `int`'
cases = []


def case(name, given, *, names=None, rule=None, held=None, whole=False):
    """One build, its first refusal or the limits it holds, with each unplayable value's row."""
    clauses = {'12.2', *(ROWS[key] for key in given)}
    if names:
        clauses.add(ROWS[names])
    if whole:
        clauses.add('15.11')
    entry = {'name': name, 'clauses': sorted(clauses, key=unit_order),
             'builder': 'wholeEnvelope' if whole else 'router', 'given': given,
             'outcome': 'refused' if names or rule else 'taken'}
    if names:
        entry['names'] = names
    if rule:
        entry['rule'] = rule
    if held:
        entry['held'] = held
    differs = []
    for limit, value in given.items():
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
    case(f'whole envelope {envelope}', {'maximumEnvelopeBytes': envelope}, whole=True,
         names=None if envelope == 1073741823 else 'maximumEnvelopeBytes',
         held={'chunkBytes': envelope, 'windowBytes': 2 * envelope} if envelope == 1073741823 else None)
case('whole envelope 1073741824 beside maximumTransfers 1',
     {'maximumEnvelopeBytes': 1073741824, 'maximumTransfers': 1}, whole=True, names='maximumTransfers')
case('whole envelope 1073741824 beside bufferedBytesBudget 0',
     {'maximumEnvelopeBytes': 1073741824, 'bufferedBytesBudget': 0}, whole=True, names='maximumEnvelopeBytes')
case('whole envelope 1024 beside chunkBytes 0 and windowBytes 0',
     {'maximumEnvelopeBytes': 1024, 'chunkBytes': 0, 'windowBytes': 0}, whole=True,
     held={'chunkBytes': 1024, 'windowBytes': 2048})

write_json('limits.json', {
    '$schema': 'schemas/limits.schema.json',
    '$comment': ["The router's limit ranges and first refusal, spec 12.2, and whole-envelope limits, spec 15.11.",
                 'given holds each option as supplied; nan, infinity and json carry values JSON numbers cannot.',
                 'taken reads held from the built limits; refused names the first limit or rule that fails.'],
    'specVersion': spec_version(),
    'ranges': [{'limit': limit, 'row': row, 'minimum': minimum, 'maximum': maximum}
               for limit, row, minimum, maximum in RANGES],
    'rules': RULES,
    'cases': cases,
})
print(len(RANGES), 'limit ranges and', len(cases), 'cases')
