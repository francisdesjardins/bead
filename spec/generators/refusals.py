"""The refusals expected by the conversations, transports and metrics (spec 7.6)."""
import json
import re

from conformance import ROOT
from interop import SERVICE_ID

SERVICE = json.load(open(ROOT + 'interop-service.json', encoding='utf8'))


def details_of(procedure, member):
    """The details interop-service.json's prose gives a procedure's failures."""
    entry = next(each for each in SERVICE['procedures'] if each['procedureName'] == procedure)
    return re.findall(r'detail "([^"]*)"', entry[member])


def detail_of(procedure, member):
    """The one detail the prose gives a procedure's failure."""
    found = details_of(procedure, member)
    assert len(found) == 1, (procedure, member, found)
    return found[0]


FAILS_ON_PURPOSE = detail_of('fail', 'answers')
ADMITS_NOBODY = detail_of('denied', 'admits')
REGISTERED = detail_of('register', 'answers')
ENDS_NO_CONNECTIONS, CALL_IN_NO_SESSION = details_of('logout', 'admits')
assert CALL_IN_NO_SESSION == detail_of('whoami', 'admits')
assert FAILS_ON_PURPOSE == detail_of('ticks', 'answers')
GUARDED_NO_SESSION, KNOWS_NOBODY, WRITERS_ALONE = details_of('guarded', 'admits')
assert GUARDED_NO_SESSION == CALL_IN_NO_SESSION and ADMITS_NOBODY == detail_of('barred', 'admits')
CONNECTION_SESSION_ENDED = detail_of('logout', 'answers')
CREDENTIAL_SESSION_ENDED = detail_of('endSession', 'answers')
assert CREDENTIAL_SESSION_ENDED == detail_of('endSessionsOf', 'answers')

# the spec's words, 9.2 step 6
SCHEMES_TAKEN = 'OPAQUE, JWT, ELSEWHERE'
NO_CREDENTIAL = 'no credential came'
DOES_NOT_HOLD = 'the credential does not hold'
# the spec's words, 13.13
NOT_A_BEARER_TOKEN = 'not a bearer token'
AUTHENTICATED_AS_ANOTHER = 'the connection is authenticated as another'
APPLICATIONS_SESSION = 'the connection has a session its application gave it'
CREDENTIAL_ALONE, NAMED_SCHEMES, held, came, refused = re.findall(r'detail "([^"]*)"', SERVICE['relay']['admits'])
assert NAMED_SCHEMES == SCHEMES_TAKEN
assert held == DOES_NOT_HOLD and came == NO_CREDENTIAL and refused == CALL_IN_NO_SESSION

CARRIES_NO_REQUEST = 'its connection carries no request'
CONNECTION_CLOSED = 'its connection closed'
ANOTHER_AUDIENCE = 'it verifies another audience than the one the token names, or none'
NO_AUDIENCE = 'it was registered with no audience'
TRANSPORT_CARRIES_NO_CREDENTIAL = 'its transport does not carry the credential ELSEWHERE stands for beside an envelope: none, or another'
TRANSPORT_IN_CLEAR = 'its transport leaves the machine in the clear, which a bearer credential never crosses'
NO_RELAYED_SUBSCRIPTION = 'this relay carries no subscription'
NO_NOTIFICATION_BACK = 'this connection carries no notification back'
NO_TRANSFER = 'this peer takes no transfer'
TOTAL_NOT_ZERO = 'a transfer declares its total, not 0'
OFFSET_BELOW = "a chunk's offset is below 2⁵³"
NO_OPENING_BYTE = 'an opening carries one byte of its payload at least, not 0'


def byte_count(n):
    return '1 byte' if n == 1 else f'{n} bytes'


def no_service(service_id):
    return f'no service {service_id}'


def no_procedure(procedure_id, service_id=SERVICE_ID):
    return f'no procedure {procedure_id} in service {service_id}'


def off_chunks(offset, opening, full):
    return f"a chunk from {offset} is off its transfer's chunks, which start at {opening} and every {byte_count(full)} after"


def no_flag(kind, flag):
    return f'a 0x{kind:02X} envelope carries no flag 0x{flag:02X}'


def envelope_past(bound, size):
    return f'a request is {byte_count(bound)} at most, not {size}'


def cut(detail, maximum_envelope_bytes, maximum_detail_bytes=1024):
    """7.4's cut at a character's boundary, within both byte bounds."""
    return detail.encode('utf8')[:min(maximum_detail_bytes, maximum_envelope_bytes - 32)].decode('utf8', errors='ignore')


def relays_nothing(destination):
    return f'this peer relays nothing, to {destination} or elsewhere'


def no_destination(destination):
    return f'no destination {destination} behind this relay'


def unreachable(destination, why):
    return f'destination {destination} is unreachable: {why}'


def payload_past(limit, size):
    return f'a payload is {byte_count(limit)} at most, not {size}'


def queue_past(call_id):
    return f'the notifications queued for call {call_id} went past their bounds'


def issuer_waits(issuer):
    return f'as many calls as its key set lets wait for the deadline of {issuer} wait already'


def answered_at_once(n):
    return f'the calls a connection has answered at once are {n} at most'


def answered_and_outlived(n):
    return f'the calls a connection answers and those its resolvers outlive are {n} at most'


def transfers_at_once(n):
    return f'the transfers a connection receives at once are {n} at most'


def transfers_and_outlived(n):
    return f'the transfers a connection receives and those its resolvers outlive are {n} at most'


def budget_waited(total, ms):
    return f'a total of {byte_count(total)} waited {ms} milliseconds for the budget'


def not_full(full, n):
    return f'a chunk before the last carries {byte_count(full)}, not {n}'


def last_past_full(full, n):
    return f'a last chunk carries {byte_count(full)} at most, not {n}'


def says_more(offset):
    return f'a chunk from {offset} reaches the total, yet says more follow'


def overlaps(offset):
    return f'bytes from {offset} overlap bytes received in part'


def holds_whole(opening, total):
    return f'an opening of {byte_count(opening)} holds its whole total of {total}'


def opening_carries(expected, n):
    return f'an opening carries {byte_count(expected)} of its payload, not {n}'


def credit_past(offset, end):
    return f"bytes from {offset} run past the credit's end of {end}"


def nothing_came(ms):
    return f'nothing came for {ms} milliseconds'


def no_credit(ms):
    return f'no credit came for {ms} milliseconds'


def lost(destination):
    return f'destination {destination} was lost once handed the request: the procedure may have run'
