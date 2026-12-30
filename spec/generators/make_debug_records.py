"""Writes spec/debug-records.json: the record a debugging point writes of an event, byte for byte
(spec/debugging.md, section 14; decision 0065). An envelope's event is the bytes of an entry of
spec/vectors.json, which each side reads by its own codec before it writes its record."""
import json
import os

from conformance import write_json
from spec_version import SPEC, debugging_version

with open(os.path.join(SPEC, 'vectors.json'), encoding='utf-8') as file:
    HEADERS = {entry['name']: entry for entry in json.load(file)['headers']}

# a record's members (14.3), beside its kind and its source
CALL = ('callId', 'connectionHandle', 'direction', 'type', 'serviceId', 'serviceRevision', 'procedureId',
        'procedureName', 'startedAt', 'duration', 'timeout', 'closeOnTimeout', 'destinationId', 'error')
PARTICIPANT = ('at', 'event', 'direction', 'topic', 'bytes', 'layout', 'parcelKind', 'flags', 'sequence', 'opener',
               'connection', 'connectionHandle', 'id', 'incarnation', 'bound', 'secure', 'status', 'carriedBytes',
               'more', 'hasCredential', 'answers', 'code', 'verdict', 'awaited', 'came', 'state', 'ended', 'name',
               'isHeld', 'group', 'report')

# an envelope's header's members (14.5)
HEADER = ('kind', 'callId', 'serviceId', 'procedureId', 'destinationId', 'opensSubscription', 'paced', 'total',
          'offset', 'isLast', 'creditEnd', 'credentialScheme')

SCHEMES = {'NONE': 0, 'OPAQUE': 1, 'JWT': 2, 'ELSEWHERE': 3}

STARTED = 1798761600000
SERVER = 'type=WS;ordinal=7;ip=192.0.2.1;port=50000'


def text_of(kind, members, values):
    """A record's JSON in its canonical form (spec.md 17.7): every name here is ASCII, so Python's order
    of them is that of their UTF-16 code units."""
    unknown = set(values) - set(members) - {'source'}
    assert not unknown, unknown

    return json.dumps({'kind': kind, **values}, ensure_ascii=False, separators=(',', ':'), sort_keys=True)


def cut(text):
    """A text cut at 1,024 bytes of UTF-8, back to the start of the character the cut fell in (14.4)."""
    return text.encode('utf-8')[:1024].decode('utf-8', 'ignore')


def cut_topic(levels):
    """A topic cut as a text is, a byte counted between two of its levels (14.4)."""
    return cut('\0'.join(levels)).split('\0')


def call(name, clauses, *, options=None, payloads=None, failure=None, message=None, outcome=None, **step):
    """A step of a call: its options, its payloads, which no record holds, what it failed with, and the
    outcome of the call that error ended, which the step that ends a call made tells alone."""
    options = options or {}
    event = {'kind': 'call', 'source': 1, 'serviceId': 7, 'serviceRevision': 2, 'procedureId': 1,
             'procedureName': 'getStatus', 'startedAt': STARTED, **step}
    record = {member: value for member, value in event.items() if member != 'kind'}
    record.update(options)

    if failure is not None:
        record['error'] = {'code': failure['code'], 'scope': failure['scope'],
                           **({'detail': cut(failure['detail'])} if failure['detail'] else {})}
    elif message is not None:
        record['error'] = {'message': cut(message)}

        if outcome is not None and step['direction'] == 'rx':
            record['error']['outcome'] = outcome

    if options:
        event['options'] = options
    if payloads:
        event.update(payloads)
    if failure is not None:
        event['failure'] = failure
    if message is not None:
        event['message'] = message
    if outcome is not None:
        event['outcome'] = outcome

    return {'name': name, 'clauses': clauses, 'event': event, 'record': text_of('call', CALL, record)}


def envelope(name, clauses, vector, *, direction='rx', connection_handle=SERVER, at=STARTED):
    """An envelope, by the bytes of a header of vectors.json."""
    entry = HEADERS[vector]
    header = dict(entry['header'])
    credential = header.pop('credential', None)

    if credential is not None:
        scheme = credential['scheme']
        header['credentialScheme'] = SCHEMES.get(scheme, scheme)

    assert not set(header) - set(HEADER), header
    told = {member: value for member, value in header.items() if value is not False or member == 'isLast'}
    values = {'source': 1, 'at': at, 'connectionHandle': connection_handle, 'direction': direction}
    event = {'kind': 'envelope', **values, 'bytes': entry['bytes']}

    return {'name': name, 'clauses': clauses, 'event': event,
            'record': text_of('envelope', ('at', 'connectionHandle', 'direction', 'header'),
                              {**values, 'header': told})}


def connection(name, clauses, *, is_open, source=1, connection_handle=SERVER):
    values = {'source': source, 'at': STARTED + 5, 'connectionHandle': connection_handle, 'isOpen': is_open}

    return {'name': name, 'clauses': clauses, 'event': {'kind': 'connection', **values},
            'record': text_of('connection', ('at', 'connectionHandle', 'isOpen'), values)}


def participant(name, clauses, /, **fields):
    values = {'source': 3, 'at': STARTED + 9, **fields}

    return {'name': name, 'clauses': clauses, 'event': {'kind': 'participant', **values},
            'record': text_of('participant', PARTICIPANT, {
                **values,
                **({'report': cut(values['report'])} if 'report' in values else {}),
                **({'topic': cut_topic(values['topic'])} if 'topic' in values else {}),
            })}


RECORDS = [
    call('a request received: its call, its connection and its procedure, and no payload', ['14.3', '14.3.1', '14.4'],
         callId=5, connectionHandle=SERVER, direction='rx', type='request', payloads={'rx': 'a payload'}),
    call('the answer it sent, with how long it took', ['14.3.1'],
         callId=5, connectionHandle=SERVER, direction='tx', type='request', duration=12, payloads={'tx': 'a payload'}),
    call('a call made, by its options, its credential left out', ['14.3.1', '14.4'],
         callId=9, connectionHandle='server', direction='tx', type='request',
         options={'timeout': 5000, 'destinationId': 4}, payloads={'tx': 'a payload'}),
    call('a command that waits without end and closes its connection by its timeout', ['14.3.1', '14.4'],
         callId=2, connectionHandle=SERVER, direction='tx', type='command',
         options={'timeout': 'never', 'closeOnTimeout': True}),
    call('a call that keeps its connection past its timeout: a false member written', ['14.3', '14.3.1'],
         callId=4, connectionHandle=SERVER, direction='tx', type='command',
         options={'timeout': 250, 'closeOnTimeout': False}),
    call('a call refused before its id was drawn names no call', ['14.3', '14.4'],
         direction='rx', type='request', duration=0, options={'timeout': 5000},
         failure={'code': 32, 'scope': 0, 'detail': ''}),
    call("a failure by its code, its scope and its detail", ['14.4'],
         callId=5, connectionHandle=SERVER, direction='tx', type='request', duration=3,
         failure={'code': 7, 'scope': 1, 'detail': 'no "status" for café'}),
    call("what a resolver threw, by its message alone", ['14.4'],
         callId=5, connectionHandle=SERVER, direction='tx', type='request', duration=3,
         message='the sensor\n\tis "off" \\ away'),
    call('a call made that no answer came for in its time, by its outcome', ['14.4'],
         callId=9, connectionHandle='server', direction='rx', type='request', duration=100, options={'timeout': 100},
         message='no answer came in 100 milliseconds', outcome='timeout'),
    call('a call made that its caller cancelled, by its outcome', ['14.4'],
         callId=11, connectionHandle='server', direction='rx', type='request', duration=3, options={'timeout': 5000},
         message='call 11 was cancelled', outcome='cancelled'),
    call('a call made whose connection closed, by its outcome', ['14.4'],
         callId=2, connectionHandle=SERVER, direction='rx', type='command', duration=3, options={'timeout': 5000},
         message='the connection closed before the answer', outcome='closed'),
    call("a resolver's own call timed out: its error tells no outcome of the call it answers", ['14.4'],
         callId=5, connectionHandle=SERVER, direction='tx', type='request', duration=100, options={'timeout': 100},
         message='no answer came in 100 milliseconds', outcome='timeout'),
    call('a message cut at 1,024 bytes, back to the start of the character the cut fell in', ['14.4'],
         callId=5, connectionHandle=SERVER, direction='tx', type='request', duration=3,
         message='x' * 1023 + 'é' + 'y' * 40),
    call('a notification sent names no call', ['14.3.1'],
         direction='tx', type='notification', procedureId=2, procedureName='news', payloads={'tx': 'a payload'}),
    envelope('a request', ['14.3.2', '14.5'], 'a request'),
    connection('a connection opened', ['14.3.3', '14.6'], is_open=True),
    connection('a connection closed', ['14.3.3', '14.6'], is_open=False),
    connection("a client's connection closed", ['14.6'], is_open=False, source=2, connection_handle='server'),
    participant('a parcel sent, its kind under parcelKind and a false member written', ['14.3', '14.3.4'],
                event='parcel', direction='tx', topic=['bead', 'i', 'peer'], bytes=96, layout=177, parcelKind='DATA',
                flags=1, sequence=9007199254740991, opener='1112131415161718', connection=1,
                connectionHandle='type=BROKER;ordinal=1', carriedBytes=64, more=True, hasCredential=False),
    participant('a parcel judged a loss', ['14.3.4'],
                event='parcel', direction='rx', topic=['bead', 'i', 'peer'], bytes=32, layout=177, parcelKind='PING',
                flags=0, sequence=9, opener='1112131415161718', connection=1, verdict='loss', awaited=7, came=9),
    participant('an OPEN, by its participant, its incarnation and its bound', ['14.3.4'],
                event='parcel', direction='rx', topic=['bead', 's', 'greenhouse'], bytes=48, layout=177,
                parcelKind='OPEN', flags=4, sequence=1, opener='1112131415161718', id='peer',
                incarnation='3132333435363738393a3b3c3d3e3f40', bound=65536, secure=True, verdict='taken'),
    participant('a REFUSE, a PONG and a CLOSE by the member of each', ['14.3.4'],
                event='parcel', direction='tx', status=503, answers=3, code=1),
    participant('a report cut at 1,024 bytes', ['14.4'], event='report', report='r' * 1100),
    participant('a foreign topic cut at 1,024 bytes, in the level the cut fell in', ['14.4'],
                event='parcel', direction='rx', topic=['a', 'é' * 600, 'b'], bytes=4, verdict='off-topic'),
    participant('a foreign topic cut at 1,024 bytes, a byte counted between two of its levels', ['14.4'],
                event='parcel', direction='rx', topic=['l' * 340] * 5, bytes=4, verdict='off-topic'),
    participant('a link down, and the connections it ends', ['14.3.4'],
                event='link', incarnation='3132333435363738393a3b3c3d3e3f40', state='down', ended=[1, 2]),
    participant('a name held, with its group', ['14.3.4'],
                event='names', name='greenhouse', isHeld=True, group='sector'),
    participant('a report, in its own words', ['14.3.4'], event='report', connection=2, report='the link was lost'),
]

# one record a header of vectors.json that its codec both reads and writes, whichever its kind
RECORDS[14:14] = [envelope(f'an envelope: {name}', ['14.5'], name, direction='tx') for name in HEADERS
                  if name != 'a request']

document = {
    '$schema': 'schemas/debug-records.schema.json',
    '$comment': [
        'The records a debugging point writes: an event a source told, and the JSON of its record, byte for byte (spec/debugging.md, section 14; decision 0065).',
        "event is what the source told, by its kind, with the number of its source. A call's is a step (4.1): options are its options, their timeout in milliseconds or never; rx and tx are its payloads, texts, which no record holds; failure is the failure it ended by, its scope by its number, message what any other error says, and outcome what that error is, for one of a call a side made that ended with no answer (9.6). An envelope's is its bytes, which a side reads by its own codec and traces as its router does, its credential by its scheme alone. A connection's says whether it opened or closed. A participant's holds the fields of section 13, its kind under parcelKind.",
        'record is the text the side writes of it.',
        'clauses are the units of spec/debugging.md an entry checks: a clause, 14.5; a row of its table, counted from 1, 14.3.2.',
    ],
    'debuggingVersion': debugging_version(),
    'records': RECORDS,
}

names = [entry['name'] for entry in RECORDS]
assert len(set(names)) == len(names)

write_json('debug-records.json', document)

print(len(RECORDS), 'debug records')
