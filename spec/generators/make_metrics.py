"""Writes spec/metrics.json: what a registry writes, byte for byte, for what it is given to count, and
what each exit of a call or a notification the interop service's server reaches counts, step by step
(spec/debugging.md, sections 7 to 12; decision 0013). The registry is written here a third time,
beside the two sides, by the companion's rules."""

import math
import re

import make_conversations as talk
from conformance import CODES, write_json
from details import es
from make_identities import folded
from spec_version import debugging_version

# ── The companion's tables ──────────────────────────────────────────────────────────────────────

APPLICATION, OTHER = 'application', '_OTHER'

# a code's place among a family's series: none first, then by number, application and _OTHER last
CODE_ORDER = {None: -1, **{name: number for number, name in CODES.items()}, APPLICATION: 1 << 16, OTHER: (1 << 16) + 1}

# 7.6: the codes a family's exits can end with
EVERY_CODE = [*CODES.values(), APPLICATION, OTHER]
SERVER_CODES = ['SERVICE_UNKNOWN', 'PROCEDURE_UNKNOWN', 'SESSION_REQUIRED', 'ACCESS_DENIED', 'PAYLOAD_TOO_LARGE', 'CAPACITY_EXCEEDED', 'CREDENTIAL_UNSUPPORTED',
                'SUBSCRIPTION_UNSUPPORTED', 'CHUNK_INVALID', 'CREDIT_EXCEEDED', 'PAYLOAD_UNDECODABLE', 'TRANSFER_STALLED',
                'PAYLOAD_INVALID', 'PROCEDURE_FAILED', APPLICATION]
assert len(EVERY_CODE) == 25 and len(SERVER_CODES) == 15

# 11.3: the conventions' bounds, in microseconds, each with its le, OpenMetrics' canonical number for it
BOUNDS = [
    (100, '0.0001'), (250, '0.00025'), (500, '0.0005'), (1_000, '0.001'), (2_500, '0.0025'), (5_000, '0.005'),
    (10_000, '0.01'), (25_000, '0.025'), (50_000, '0.05'), (100_000, '0.1'), (250_000, '0.25'), (500_000, '0.5'),
    (1_000_000, '1.0'), (2_500_000, '2.5'), (5_000_000, '5.0'), (10_000_000, '10.0'), (30_000_000, '30.0'),
    (60_000_000, '60.0'),
]
INFINITY = '+Inf'
assert len(BOUNDS) == 18

# 8.4 and 12.3: each role's outcomes, in their order
OUTCOMES = {
    'server': ['result', 'failure', 'cancelled', 'closed', 'error'],
    'client': ['result', 'failure', 'timeout', 'cancelled', 'closed', 'error'],
}
OUTCOME_ORDER = {name: index for index, name in enumerate(['result', 'failure', 'timeout', 'cancelled', 'closed',
                                                           'error'])}


# 8.4: the codes that are an error of the side that answers with them under _OTHER, where it may lack what
# is asked; on a procedure's own series, PROCEDURE_FAILED alone
SERVER_ERRORS = {'LAYOUT_UNSUPPORTED', 'KIND_UNSUPPORTED', 'DESTINATION_UNKNOWN', 'DESTINATION_UNREACHABLE', 'SERVICE_UNKNOWN',
                 'PROCEDURE_UNKNOWN', 'SUBSCRIPTION_UNSUPPORTED', 'PROCEDURE_FAILED', 'DESTINATION_LOST', OTHER}
assert SERVER_ERRORS <= set(EVERY_CODE) and len(SERVER_ERRORS) == 10


def ending(role, address, outcome, code):
    """The labels that say how a call, or a subscription, ended (8.4): its status, OK for a result, a
    failure's code, or the outcome's own name; and before it an error_type, the same, on every end of the
    client's role but a result, and in the server's where its side is at fault."""
    status = {'result': 'OK', 'failure': code}.get(outcome, outcome)
    faults = {'error', *(SERVER_ERRORS if address is None else ('PROCEDURE_FAILED',))}
    is_error = status != 'OK' if role == 'client' else status in faults
    return {**({'error_type': status} if is_error else {}), 'rpc_status_code': status}


# 8.1: the families, by name, each with its type and its help
FAMILIES = {
    'bead_client_call_handled_total': ('counter', 'Each call this side made, as it ended, by its outcome.'),
    'bead_client_call_started_total': ('counter', 'Each call this side made, as its router took it.'),
    'bead_client_subscriptions_dropped_total': ('counter', 'Each subscription this side opened, ended other than by its own cancel.'),
    'bead_exposition_samples_left_out': ('gauge', 'Samples handed for a family that this exposition leaves out.'),
    'bead_notifications_heard_total': ('counter', 'Each notification heard under a subscription this side holds.'),
    'bead_notifications_sent_total': ('counter', 'Each notification for one subscription, handed to its transport or not.'),
    'bead_server_call_handled_total': ('counter', 'Each call this side answered, as it ended, by its outcome.'),
    'bead_server_call_started_total': ('counter', 'Each call this side answered, as its request opened it.'),
    'bead_server_subscriptions_dropped_total': ('counter', 'Each subscription this side answered, ended other than by its client\'s cancel.'),
    'rpc_client_call_duration_seconds': ('histogram', 'Measures the duration of an outgoing Remote Procedure Call (RPC).'),
    'rpc_server_call_duration_seconds': ('histogram', 'Measures the duration of an incoming Remote Procedure Call (RPC).'),
}

LEFT_OUT = 'bead_exposition_samples_left_out'

MEDIA_TYPE = 'text/plain; version=0.0.4; charset=utf-8'

# ── The registry ────────────────────────────────────────────────────────────────────────────────


class Refused(Exception):
    pass


def escaped(value):
    """A label's value as 0.0.4 writes it (12.4): a backslash, a quote and a line feed escaped, a lone
    surrogate written U+FFFD."""
    value = ''.join('\ufffd' if 0xD800 <= ord(character) <= 0xDFFF else character for character in value)
    return value.replace('\\', '\\\\').replace('"', '\\"').replace('\n', '\\n')


def number(value):
    """An application's value as 12.5 writes it: a finite double by ECMAScript's Number::toString."""
    return es(value) if math.isfinite(value) else 'NaN' if math.isnan(value) else '+Inf' if value > 0 else '-Inf'


def helped(text):
    return text.replace('\\', '\\\\').replace('\n', '\\n')


def seconds(microseconds):
    """A _sum as 12.5 writes it: whole seconds, and the microseconds under one, their trailing zeros
    dropped, never an exponent."""
    whole, under = divmod(microseconds, 1_000_000)
    return f'{whole}.{under:06d}'.rstrip('0') if under else f'{whole}'


class Registry:
    """A registry as spec/debugging.md states it: its declarations, its series made at 0, its counts,
    and its exposition."""

    def __init__(self, maximum=1000):
        self.maximum = maximum
        self.names = {}
        # the application's families, by name: its type, its help and its labels (7.8)
        self.own = {}
        # the addresses each group of families names, for its ceiling (7.4)
        self.declared = {'client': set(), 'server': set(), 'notification': set()}
        # (role, address) -> {'started', 'ended': {(outcome, code): {'buckets', 'sum'}}}
        self.calls = {}
        # the drops, by the role of their end: the side that hears is the client of a subscription's request
        self.sent, self.heard, self.dropped = {}, {}, {'client': {}, 'server': {}}

    def call_series(self, role, address, codes):
        series = self.calls.setdefault((role, address), {'started': 0, 'ended': {}})

        for outcome in OUTCOMES[role]:
            for code in codes if outcome == 'failure' else [None]:
                series['ended'].setdefault((outcome, code), {'buckets': [0] * (len(BOUNDS) + 1), 'sum': 0})

    def give(self):
        """The registry given to a router: its _OTHER series, in its call families (7.5)."""
        for role in ('client', 'server'):
            self.call_series(role, None, EVERY_CODE)

    def declare(self, way, address, name, notifies=False):
        """A procedure declared on a router (7.2), or Refused with its reason (7.3): its name
        at its address compared exactly, at another address of its service as spec 16.6 makes two names
        one. Its service's revision keys no series, so one declared at another revision takes the same."""
        if address in self.names and self.names[address] != name:
            raise Refused('another name at its address')

        if any(folded(held) == folded(name) and other[0] == address[0] and other != address
               for other, held in self.names.items()):
            raise Refused('its name at another address')

        groups = {'resolver': ['server'] + (['notification'] if notifies else []),
                  'requester': ['client'], 'notification': ['notification']}[way]

        if any(address not in self.declared[group] and len(self.declared[group]) >= self.maximum for group in groups):
            raise Refused('past the ceiling')

        self.names[address] = name

        for group in groups:
            self.declared[group].add(address)

        if way == 'resolver':
            self.call_series('server', address, SERVER_CODES)
        if way == 'requester':
            self.call_series('client', address, EVERY_CODE)
        if way == 'resolver' and notifies:
            self.sent.setdefault(address, {'sent': 0, 'failed': 0})
            self.dropped_series('server', address)
        if way == 'notification':
            self.heard.setdefault(address, 0)
            self.dropped_series('client', address)

    def declare_family(self, kind, name, text, labels):
        """A family of the application's own, or Refused for the first of 7.8's reasons that applies."""
        stem = name.removesuffix('_total')
        suffixes = ('_total', '_sum', '_count', '_bucket', '_created')

        if not re.fullmatch('[A-Za-z][A-Za-z0-9_]*', name):
            raise Refused('not a family name')

        if name == 'up' or name.startswith(('bead_', 'rpc_', 'scrape_')):
            raise Refused('a name kept')

        if not name.endswith('_total') if kind == 'counter' else name.endswith(suffixes):
            raise Refused('a suffix of another type')

        if stem in {held.removesuffix('_total') for held in self.own}:
            raise Refused('a name held')

        if not text.strip('\t '):
            raise Refused('no help')

        if not all(re.fullmatch('[A-Za-z_][A-Za-z0-9_]*', label) and not label.startswith('__')
                   and label not in ('le', 'quantile') for label in labels):
            raise Refused('not a label name')

        if len(set(labels)) != len(labels):
            raise Refused('a label named twice')

        self.own[name] = (kind, text, labels)

    def hand(self, readings):
        """What an application hands to one exposition (12.8): each family's samples, and how many each
        family handed has left out (12.9)."""
        handed, left_out = {}, {}

        for name, samples in readings:
            kind, _, labels = self.own[name]
            left_out.setdefault(name, 0)

            for value, given in samples:
                series = name + (self.labels({label: given[label] for label in labels}) if labels else '') \
                    if set(given) == set(labels) else None

                if series is None or kind == 'counter' and not value >= 0 or series in handed.get(name, {}):
                    left_out[name] += 1
                else:
                    handed.setdefault(name, {})[series] = value

        return handed, left_out

    def dropped_series(self, role, address):
        dropped = self.dropped[role].setdefault(address, {})

        for code in [*EVERY_CODE, None]:
            dropped.setdefault(code, 0)

    def started(self, role, address):
        self.calls[(role, address)]['started'] += 1

    def ended(self, role, address, outcome, code, microseconds):
        # a count never makes a series' counts (7.5): this finds them
        series = self.calls[(role, address)]['ended'][(outcome, code)]
        series['sum'] += microseconds

        for index, (bound, _) in enumerate(BOUNDS):
            if microseconds <= bound:
                series['buckets'][index] += 1

        series['buckets'][-1] += 1

    def notified(self, address, outcome):
        self.sent[address][outcome] += 1

    def notification_heard(self, address):
        self.heard[address] += 1

    def subscription_dropped(self, role, address, code):
        assert code in self.dropped[role][address], (role, address, code)
        self.dropped[role][address][code] += 1

    # the exposition

    def method(self, address):
        return OTHER if address is None else f'{address[0]}/{self.names[address]}'

    @staticmethod
    def labels(pairs):
        return '{' + ','.join(f'{key}="{escaped(value)}"' for key, value in pairs.items()) + '}'

    @staticmethod
    def address_order(address):
        return (1, 0, 0) if address is None else (0, *address)

    def families(self):
        """Each family's series, in their order (12.3), as (name, value) pairs."""
        families = {name: [] for name in FAMILIES}

        for (role, address), series in sorted(self.calls.items(), key=lambda item: (item[0][0], self.address_order(item[0][1]))):
            method, histogram = {'rpc_method': self.method(address)}, f'rpc_{role}_call_duration_seconds'
            families[f'bead_{role}_call_started_total'].append(
                (f'bead_{role}_call_started_total' + self.labels(method), series['started']))

            for (outcome, code), ended in sorted(series['ended'].items(),
                                                 key=lambda item: (OUTCOME_ORDER[item[0][0]], CODE_ORDER[item[0][1]])):
                how = ending(role, address, outcome, code)
                families[f'bead_{role}_call_handled_total'].append(
                    (f'bead_{role}_call_handled_total' + self.labels({**method, **how}), ended['buckets'][-1]))

                # 7.5: a result's histogram is written from 0, any other's from its first count
                if outcome != 'result' and ended['buckets'][-1] == 0:
                    continue

                labels = {'rpc_system_name': 'bead', **method, **how}
                families[histogram] += [
                    *((f'{histogram}_bucket' + self.labels({**labels, 'le': le}), value)
                      for (_, le), value in zip([*BOUNDS, (None, INFINITY)], ended['buckets'])),
                    (f'{histogram}_sum' + self.labels(labels), ended['sum']),
                    (f'{histogram}_count' + self.labels(labels), ended['buckets'][-1])]

        for address in sorted(self.heard, key=self.address_order):
            families['bead_notifications_heard_total'].append(
                ('bead_notifications_heard_total' + self.labels({'rpc_method': self.method(address)}), self.heard[address]))

        for address in sorted(self.sent, key=self.address_order):
            for outcome, more in (('sent', {}), ('failed', {'error_type': 'error'})):
                families['bead_notifications_sent_total'].append(
                    ('bead_notifications_sent_total' + self.labels({'rpc_method': self.method(address), **more}),
                     self.sent[address][outcome]))

        for role, dropped in self.dropped.items():
            for address in sorted(dropped, key=self.address_order):
                # a drop with no code is a connection's close, last
                for code in sorted(dropped[address], key=lambda code: (code is None, CODE_ORDER[code])):
                    how = ending(role, address, 'closed' if code is None else 'failure', code)
                    families[f'bead_{role}_subscriptions_dropped_total'].append(
                        (f'bead_{role}_subscriptions_dropped_total' + self.labels({'rpc_method': self.method(address), **how}),
                         dropped[address][code]))

        return families

    def samples(self):
        """Each series' line, keyed by the series, in the exposition's order."""
        return {series: f'{series} {seconds(value) if "_sum{" in series else value}'
                for name in sorted(FAMILIES) for series, value in self.families()[name]}

    def exposition(self, readings=()):
        """The text's lines, each to be ended by a line feed (12.2 to 12.6), with what an application
        hands (12.8)."""
        handed, left_out = self.hand(readings)
        groups = {name: (*FAMILIES[name], [f'{key} {seconds(value) if "_sum{" in key else value}' for key, value in series])
                  for name, series in self.families().items()}
        groups[LEFT_OUT] = (*FAMILIES[LEFT_OUT], [f'{LEFT_OUT}{self.labels({"family": name})} {left_out[name]}'
                                                  for name in sorted(left_out)])
        groups |= {name: (*self.own[name][:2], [f'{key} {number(value)}' for key, value in samples.items()])
                   for name, samples in handed.items()}
        return [line for name, (kind, text, series) in sorted(groups.items()) if series
                for line in (f'# HELP {name} {helped(text)}', f'# TYPE {name} {kind}', *series)]


def series_count(registry):
    return sum(len(series) for series in registry.families().values())


# 7.7's counts: 41 for a procedure answered and 52 for one made, 28 more as the side that notifies, 27 as the
# side that hears, and 51 and 52 for _OTHER, before any call; then 21 for each way its calls end with no result
for way, notifies, role, expected, most in (('resolver', False, 'server', 41, 419), ('requester', False, 'client', 52, 661),
                                            ('resolver', True, 'server', 41 + 28, 419 + 28), ('notification', False, None, 27, 27)):
    counted = Registry()
    counted.declare(way, (1, 1), 'p', notifies)
    assert series_count(counted) == expected, (way, series_count(counted))

    for outcome, code in counted.calls[(role, (1, 1))]['ended'] if role else ():
        counted.ended(role, (1, 1), outcome, code, 0)

    assert series_count(counted) == most, (way, series_count(counted))

# one registry given to both ends of a subscription holds each end's own
counted = Registry()
counted.declare('resolver', (1, 1), 'p', True)
counted.declare('notification', (1, 1), 'p')
assert series_count(counted) == 41 + 28 + 27

counted = Registry()
counted.give()
assert series_count(counted) == 51 + 52

for role, most in (('server', 639), ('client', 639 + 661)):
    for outcome, code in counted.calls[(role, None)]['ended']:
        counted.ended(role, None, outcome, code, 0)

    assert series_count(counted) == most + (52 if role == 'server' else 0), (role, series_count(counted))

# ── The expositions ─────────────────────────────────────────────────────────────────────────────

# the units of spec/debugging.md each entry checks
REGISTRY, DECLARED, DECLARED_REFUSED, CEILING, MADE_AHEAD, CODES_OF, SERIES_COUNTS = (
    '7.1', '7.2', '7.3', '7.4', '7.5', '7.6', '7.7')
ANOTHER_NAME, ANOTHER_ADDRESS, PAST_CEILING = '7.3.1', '7.3.2', '7.3.3'
NOTIFIER_DROPS = '10.3.5'
FAMILY_TABLE, ROLES, LABELED, OUTCOME, UNDER_WAY = '8.1', '8.2', '8.3', '8.4', '8.5'
DURATION, OBSERVED, BUCKETS = '11.1', '11.2', '11.3'
# the rows of a table an exposition writes whole: 7.2's items, a declaration's families by its role; 7.6's,
# the codes of a procedure's families; 8.1's, the families, their help and their type; 8.4's, the
# labels of each outcome; 11.3's, the buckets' bounds, each its le
AS_RESOLVER, AS_REQUESTER, AS_HEARER = '7.2.1', '7.2.2', '7.2.3'
CODES_SERVER, CODES_CLIENT, CODES_NOTIFIER, CODES_HEARER = '7.6.1', '7.6.2', '7.6.3', '7.6.4'
# 8.1's row of the exposition's own gauge, which a count never writes, and the ten a count does
LEFT_OUT_ROW = f'{FAMILY_TABLE}.4'
FAMILY_ROWS = [f'{FAMILY_TABLE}.{row}' for row in range(1, 12) if row != 4]
# 7.8's reasons, in their order, and 12.9's
FAMILY_DECLARED, KEEPS_NONE = '7.8', '7.9'
FAMILY_REASONS = [f'{FAMILY_DECLARED}.{row}' for row in range(1, 8)]
HANDED, LEAVES_OUT = '12.8', '12.9'
FAULTS = [f'{LEAVES_OUT}.{item}' for item in range(1, 4)]
BUCKET_ROWS = [f'{BUCKETS}.{row}' for row in range(1, 20)]
ENDING_ROWS = [f'{OUTCOME}.{row}' for row in range(1, 7)]
EXPOSED, GROUPED, ORDERED, LABELS, NUMBERS, LINES = '12.1', '12.2', '12.3', '12.4', '12.5', '12.6'


def revised(revision):
    """A declaration's revision, written where it is not 1, which a declaration that gives none is at."""
    return {} if revision == 1 else {'serviceRevision': revision}


def resolver(router, service, procedure, name, notifies=False, refused=None, revision=1):
    return {'router': router, 'as': 'resolver', 'serviceId': service, 'procedureId': procedure, 'procedureName': name,
            **revised(revision), **({'notifies': True} if notifies else {}), **({'refused': refused} if refused else {})}


def requester(router, service, procedure, name, refused=None, revision=1):
    return {'router': router, 'as': 'requester', 'serviceId': service, 'procedureId': procedure, 'procedureName': name,
            **revised(revision), **({'refused': refused} if refused else {})}


def notification(router, service, procedure, name, refused=None, revision=1):
    return {'router': router, 'as': 'notification', 'serviceId': service, 'procedureId': procedure,
            'procedureName': name, **revised(revision), **({'refused': refused} if refused else {})}


def address_of(service=None, procedure=None):
    return {} if service is None else {'serviceId': service, 'procedureId': procedure}


def answered(router, outcome=None, code=None, microseconds=0, service=None, procedure=None):
    """A call a router answered, whole, or opened and under way when it has no outcome."""
    return {'router': router, 'call': 'answered', **address_of(service, procedure),
            **({'outcome': outcome, **({'code': code} if code else {}), 'microseconds': microseconds} if outcome else {})}


def made(router, outcome=None, code=None, microseconds=0, service=None, procedure=None):
    """A call a router made, whole, or started and under way when it has no outcome."""
    return {'router': router, 'call': 'made', **address_of(service, procedure),
            **({'outcome': outcome, **({'code': code} if code else {}), 'microseconds': microseconds} if outcome else {})}


def notified(router, outcome, service, procedure):
    return {'router': router, 'notification': outcome, 'serviceId': service, 'procedureId': procedure}


def dropped(router, end, service, procedure, code=None):
    return {'router': router, 'dropped': end, 'serviceId': service, 'procedureId': procedure,
            **({'code': code} if code else {})}


def family(way, name, text, labels=(), refused=None):
    return {'as': way, 'name': name, 'help': text, **({'labelNames': list(labels)} if labels else {}),
            **({'refused': refused} if refused else {})}


def sample(value, **labels):
    """A sample as the file writes it: a value JSON has no number for by its name in the text."""
    return {'value': float(value) if math.isfinite(value) else number(value), **({'labels': labels} if labels else {})}


def reading(name, *samples):
    return {'family': name, 'samples': list(samples)}


def play(routers, declarations, counts, maximum=None):
    registry = Registry(maximum or 1000)

    for _ in routers:
        registry.give()

    for declaration in declarations:
        try:
            registry.declare(declaration['as'], (declaration['serviceId'], declaration['procedureId']), declaration['procedureName'],
                             declaration.get('notifies', False))
        except Refused as refused:
            assert declaration.get('refused') == str(refused), (declaration, refused)
        else:
            assert 'refused' not in declaration, declaration

    for count in counts:
        address = (count['serviceId'], count['procedureId']) if 'serviceId' in count else None

        if 'call' in count:
            role = 'server' if count['call'] == 'answered' else 'client'
            registry.started(role, address)

            if 'outcome' in count:
                registry.ended(role, address, count['outcome'], count.get('code'), count['microseconds'])
        elif 'notification' in count and count['notification'] == 'heard':
            registry.notification_heard(address)
        elif 'notification' in count:
            registry.notified(address, count['notification'])
        else:
            registry.subscription_dropped('client' if count['dropped'] == 'hears' else 'server', address, count.get('code'))

    return registry


SERVER, CLIENT = 0, 1

EXPOSITIONS = [
    ('a registry given to no router, and declared nothing, writes nothing', [REGISTRY, GROUPED], None, [], [], []),
    ('a registry given to a server\'s router writes its _OTHER series at 0, a result\'s alone in its histograms',
     [MADE_AHEAD, CODES_OF, SERIES_COUNTS, ROLES, LABELED, BUCKETS, EXPOSED, GROUPED, ORDERED, LABELS, NUMBERS, LINES],
     None, ['server'], [], []),
    ('a registry given to a client\'s router writes the series one given to a server\'s writes',
     [MADE_AHEAD, ROLES, LABELED, ORDERED], None, ['client'], [], []),
    ('a resolver declared writes its 41 series at 0, and one whose procedure notifies 28 more, as the side that notifies',
     [DECLARED, AS_RESOLVER, MADE_AHEAD, CODES_OF, CODES_SERVER, CODES_NOTIFIER, SERIES_COUNTS, GROUPED, ORDERED], None,
     ['server'], [resolver(SERVER, 1, 1, 'echo'), resolver(SERVER, 1, 10, 'ticks', notifies=True)], []),
    ('a requester declared writes its 52 series at 0, and a notification registered 27, as the side that hears',
     [DECLARED, AS_REQUESTER, AS_HEARER, MADE_AHEAD, CODES_OF, CODES_CLIENT, CODES_HEARER, SERIES_COUNTS, ORDERED], None,
     ['client'], [requester(SERVER, 1, 1, 'echo'), notification(SERVER, 1, 10, 'ticks')], []),
    ('a resolver declared on a client\'s router counts its commands, and a requester on a server\'s router the commands it makes',
     [DECLARED, ROLES], None, ['client', 'server'],
     [resolver(0, 1, 9, 'clock'), requester(1, 1, 9, 'clock')],
     [answered(0, 'result', service=1, procedure=9), made(1, 'result', service=1, procedure=9)]),
    ('series come by service id, then procedure id, as numbers, _OTHER last, and a procedure named _OTHER keeps series of its own',
     [LABELED, ORDERED], None, ['server'],
     [resolver(SERVER, 10, 2, 'later'), resolver(SERVER, 2, 10, 'tenth'), resolver(SERVER, 2, 9, '_OTHER')],
     [answered(SERVER, 'result', service=2, procedure=9), answered(SERVER, 'result')]),
    ('a label\'s value escapes a backslash, a quote and a line feed, and a name outside ASCII is written as it is',
     [LABELS], None, ['client'],
     [notification(SERVER, 1, 1, 'a\\b'), notification(SERVER, 1, 2, 'say "hi"'), notification(SERVER, 1, 3, 'two\nlines'),
      notification(SERVER, 1, 4, 'caf\u00e9')],
     [notified(SERVER, 'heard', 1, 1), notified(SERVER, 'heard', 1, 3), dropped(SERVER, 'hears', 1, 4, 'application')]),
    ('a call answered counts by its outcome and its code, an error_type on its side\'s own errors alone, each histogram but a result\'s written from its first count, in their order whatever the order counted, and one under way started alone',
     [MADE_AHEAD, OUTCOME, *ENDING_ROWS[:2], *ENDING_ROWS[3:], OBSERVED, UNDER_WAY, ORDERED, NUMBERS], None, ['server'], [resolver(SERVER, 1, 1, 'echo')],
     [answered(SERVER, 'error', service=1, procedure=1), answered(SERVER, 'failure', 'application', service=1, procedure=1),
      answered(SERVER, 'closed', service=1, procedure=1), answered(SERVER, 'failure', 'SESSION_REQUIRED', service=1, procedure=1),
      answered(SERVER, 'cancelled', service=1, procedure=1), answered(SERVER, 'result', service=1, procedure=1),
      answered(SERVER, 'failure', 'PROCEDURE_FAILED', service=1, procedure=1), answered(SERVER, 'result', service=1, procedure=1),
      answered(SERVER, 'failure', 'SERVICE_UNKNOWN'), answered(SERVER, 'failure', 'ENVELOPE_MALFORMED'),
      answered(SERVER, service=1, procedure=1), answered(SERVER)]),
    ('a call made counts by its outcome and its code, an error_type on every end but OK, a result\'s: timeout a call made\'s alone, a code section 8 names none of _OTHER',
     [OUTCOME, *ENDING_ROWS, CODES_OF, ORDERED], None, ['client'], [requester(SERVER, 1, 1, 'echo')],
     [made(SERVER, 'error', service=1, procedure=1), made(SERVER, 'closed', service=1, procedure=1), made(SERVER, 'cancelled', service=1, procedure=1),
      made(SERVER, 'timeout', service=1, procedure=1), made(SERVER, 'failure', OTHER, service=1, procedure=1),
      made(SERVER, 'failure', 'DESTINATION_LOST', service=1, procedure=1), made(SERVER, 'failure', 'ENVELOPE_MALFORMED', service=1, procedure=1),
      made(SERVER, 'failure', APPLICATION, service=1, procedure=1), made(SERVER, 'result', service=1, procedure=1),
      made(SERVER, 'failure', OTHER)]),
    ('a duration falls in every bucket whose bound is it or more: 0 in every one, each edge in its own, and one past the last in +Inf alone',
     [DURATION, OBSERVED, BUCKETS, *BUCKET_ROWS], None, ['server'], [resolver(SERVER, 1, 1, 'echo')],
     [answered(SERVER, 'result', microseconds=microseconds, service=1, procedure=1)
      for microseconds in (0, 100, 101, 999_999, 1_000_000, 1_000_001, 60_000_000, 60_000_001)]),
    ('a _sum is whole seconds and the microseconds under one, their trailing zeros dropped, never an exponent, held exactly past 2^53',
     [NUMBERS], None, ['server'],
     [resolver(SERVER, 1, 1, 'tens'), resolver(SERVER, 1, 2, 'halves'), requester(SERVER, 1, 3, 'threes'),
      resolver(SERVER, 1, 4, 'ages')],
     [answered(SERVER, 'result', microseconds=10, service=1, procedure=1),
      answered(SERVER, 'result', microseconds=1_250_000, service=1, procedure=2),
      answered(SERVER, 'result', microseconds=1_250_000, service=1, procedure=2),
      made(SERVER, 'result', microseconds=3_000_000, service=1, procedure=3),
      *[answered(SERVER, 'result', microseconds=(1 << 52) + 1, service=1, procedure=4)] * 3]),
    ('notifications count by role: sent and failed at the side that notifies, heard at the side that hears, dropped in the family of its end\'s role, by its code, closed where a connection\'s close ends one',
     [DECLARED, MADE_AHEAD, CODES_OF, FAMILY_TABLE, *FAMILY_ROWS, ORDERED], None, ['client', 'server'],
     [resolver(1, 1, 10, 'ticks', notifies=True), notification(0, 1, 10, 'ticks')],
     [notified(1, 'sent', 1, 10), notified(1, 'sent', 1, 10), notified(1, 'failed', 1, 10), notified(0, 'heard', 1, 10),
      dropped(1, 'notifies', 1, 10, 'CAPACITY_EXCEEDED'), dropped(0, 'hears', 1, 10, 'CAPACITY_EXCEEDED'),
      dropped(0, 'hears', 1, 10)]),
    ('a subscription the side that notifies drops counts under the code of the failure that ends it: a protocol code by its name, a procedure\'s own application, a code section 8 names none of _OTHER',
     [MADE_AHEAD, CODES_OF, OUTCOME, NOTIFIER_DROPS], None, ['server'],
     [resolver(SERVER, 1, 10, 'ticks', notifies=True)],
     [dropped(SERVER, 'notifies', 1, 10, 'ACCESS_DENIED'), dropped(SERVER, 'notifies', 1, 10, APPLICATION),
      dropped(SERVER, 'notifies', 1, 10, OTHER), dropped(SERVER, 'notifies', 1, 10)]),
    ('one registry given to two routers sums them, a declaration of an address it holds under its name taking the same series',
     [REGISTRY, DECLARED_REFUSED], None, ['server', 'server'],
     [resolver(0, 1, 1, 'echo'), resolver(1, 1, 1, 'echo')],
     [answered(0, 'result', service=1, procedure=1), answered(1, 'result', microseconds=20, service=1, procedure=1),
      answered(0, 'failure', 'SERVICE_UNKNOWN'), answered(1, 'failure', 'SERVICE_UNKNOWN')]),
    ('a declaration of an address the registry holds under another name is refused, and declares nothing',
     [DECLARED_REFUSED, ANOTHER_NAME], None, ['server'],
     [resolver(SERVER, 1, 1, 'echo'), requester(SERVER, 1, 1, 'other', refused='another name at its address')], []),
    ('a declaration of an address the registry holds under another spelling of its name is refused: an address keeps its name as written',
     [DECLARED_REFUSED, ANOTHER_NAME], None, ['server'],
     [resolver(SERVER, 1, 1, 'getHTTPStatus'), requester(SERVER, 1, 1, 'getHttpStatus', refused='another name at its address')], []),
    ('a declaration of a name its service holds at another address is refused; another service may hold it',
     [DECLARED_REFUSED, ANOTHER_ADDRESS], None, ['server'],
     [resolver(SERVER, 1, 1, 'echo'), resolver(SERVER, 1, 2, 'echo', refused='its name at another address'),
      resolver(SERVER, 2, 1, 'echo')], []),
    ('a declaration of a name its service holds at another address in another case is refused: an ASCII letter is one in either case',
     [DECLARED_REFUSED, ANOTHER_ADDRESS], None, ['server'],
     [resolver(SERVER, 1, 1, 'getHTTPStatus'), requester(SERVER, 1, 2, 'getHttpStatus', refused='its name at another address'),
      resolver(SERVER, 1, 3, 'gethttpstatus', refused='its name at another address'), resolver(SERVER, 2, 1, 'getHttpStatus')],
     []),
    ('names apart outside ASCII are two names, each at an address of its own',
     [DECLARED_REFUSED, ANOTHER_ADDRESS], None, ['client'],
     [notification(SERVER, 1, 1, 'caf' + chr(0xE9)), notification(SERVER, 1, 2, 'caf' + chr(0xC9))], []),
    ('a service declared at a second revision counts into its series: an address the registry holds takes the same series, whatever its router, and another address series of its own',
     [REGISTRY, DECLARED_REFUSED], None, ['client', 'server', 'server'],
     [resolver(1, 1, 1, 'echo'), resolver(2, 1, 1, 'echo', revision=2), resolver(2, 1, 2, 'fail', revision=2),
      requester(0, 1, 2, 'fail', revision=3)],
     [answered(1, 'result', service=1, procedure=1), answered(2, 'result', microseconds=20, service=1, procedure=1),
      answered(2, 'failure', APPLICATION, service=1, procedure=2), made(0, 'result', service=1, procedure=2)]),
    ('a declaration past its families\' ceiling is refused; one of a procedure they name already, or of other families, is not',
     [DECLARED_REFUSED, PAST_CEILING, CEILING], 2, ['server'],
     [resolver(SERVER, 1, 1, 'echo'), resolver(SERVER, 1, 2, 'fail'), resolver(SERVER, 1, 3, 'slow', refused='past the ceiling'),
      resolver(SERVER, 1, 1, 'echo'), requester(SERVER, 1, 3, 'slow')],
     [answered(SERVER, 'failure', 'PROCEDURE_UNKNOWN')]),
    ('a declaration that several reasons refuse is refused for the first that applies, in the order of their table',
     [DECLARED_REFUSED, ANOTHER_NAME, ANOTHER_ADDRESS, PAST_CEILING], 2, ['server'],
     [resolver(SERVER, 1, 1, 'echo'), resolver(SERVER, 1, 2, 'fail'),
      resolver(SERVER, 1, 1, 'other', refused='another name at its address', revision=2),
      resolver(SERVER, 1, 3, 'ECHO', refused='its name at another address', revision=2),
      resolver(SERVER, 1, 3, 'slow', refused='past the ceiling', revision=2)], []),
    ('a resolver whose procedure notifies counts against the notification families\' ceiling too',
     [PAST_CEILING, CEILING], 1, ['client', 'server'],
     [notification(0, 1, 10, 'ticks'), resolver(1, 1, 11, 'tick', notifies=True, refused='past the ceiling'),
      resolver(1, 1, 12, 'login')], []),
    ('an application\'s families are written with Bead\'s, by their names, two of them from one reading',
     [REGISTRY, FAMILY_DECLARED, FAMILY_TABLE, GROUPED, ORDERED, LABELS, NUMBERS, LINES, HANDED], None, ['server'],
     [resolver(SERVER, 1, 1, 'echo')], [answered(SERVER, 'result', microseconds=20, service=1, procedure=1)],
     [family('gauge', 'sector_reachable', 'Whether the sector answers.', ['sector']),
      family('counter', 'commands_ended_total', 'The commands, by how they ended.', ['command', 'outcome']),
      family('gauge', 'app_waiting', 'How many entries wait.'),
      family('gauge', 'sector_humidity_ratio', 'The humidity the sector reads.', ['sector'])],
     [reading('sector_reachable', sample(1, sector='south'), sample(0, sector='north')),
      reading('sector_humidity_ratio', sample(0.625, sector='south')),
      reading('app_waiting', sample(3)),
      reading('commands_ended_total', sample(7, command='open', outcome='done'), sample(0, command='open', outcome='refused'))]),
    ('a family declared and handed no sample is not written, and two readings of one family are one group, in their order',
     [FAMILY_DECLARED, GROUPED, ORDERED, HANDED, LEAVES_OUT], None, [], [], [],
     [family('gauge', 'app_idle', 'Never handed.'), family('gauge', 'app_empty', 'Handed no sample.'),
      family('gauge', 'app_waiting', 'How many entries wait.', ['queue'])],
     [reading('app_waiting', sample(2, queue='second')), reading('app_empty'), reading('app_waiting', sample(1, queue='first'))]),
    ('an application\'s labels are written in the order its family declares them, whatever order a sample gives, their values and the help escaped',
     [LABELS, HANDED], None, [], [], [],
     [family('gauge', 'app_reading', 'A back\\slash, a "quote" and\na line feed.', ['zone', 'device'])],
     [reading('app_reading', sample(1, device='a\\b', zone='say "hi"'), sample(2, zone='two\nlines', device='caf\u00e9'),
              sample(3, zone='', device=''), sample(4, zone='say "hi"', device='a\\b'))]),
    ('an application\'s value is written as ECMAScript writes its double, and one that is not finite as NaN, +Inf or -Inf',
     [NUMBERS], None, [], [], [],
     [family('gauge', 'app_value', 'A value.', ['at']), family('counter', 'app_grown_total', 'A count.')],
     [reading('app_value', *(sample(value, at=str(at)) for at, value in enumerate((
         0.1, -2.5, -0.0, 1e20, 1e21, 123456789012345680000.0, 1e-6, 1e-7, 5e-324, 1.7976931348623157e308, 9007199254740993.0,
         math.nan, math.inf, -math.inf)))),
      reading('app_grown_total', sample(math.inf))]),
    ('a sample at fault is left out alone and counted under its family: a label not its family\'s, one of them missing, a counter\'s value NaN or under 0, or a series its family holds',
     [FAMILY_TABLE, LEFT_OUT_ROW, HANDED, LEAVES_OUT, *FAULTS], None, [], [], [],
     [family('gauge', 'sector_reachable', 'Whether the sector answers.', ['sector']),
      family('counter', 'app_lost_total', 'What found no room.', ['queue']), family('gauge', 'app_waiting', 'How many entries wait.'),
      family('gauge', 'app_misnamed', 'Every sample at fault.', ['queue'])],
     [reading('sector_reachable', sample(1, sector='north'), sample(0, sector='north'), sample(1, sector='south'),
              sample(1, zone='east'), sample(1), sample(1, sector='west', zone='west')),
      reading('app_lost_total', sample(math.nan, queue='a'), sample(-1, queue='b'), sample(4, queue='c'), sample(-0.0, queue='d'),
              sample(2, queue='a')),
      reading('app_waiting', sample(math.nan), sample(7)), reading('app_waiting', sample(5)),
      reading('app_misnamed', sample(1, Queue='a'))]),
    ('an application\'s family is refused as it is declared, for the first reason that applies, and declares nothing',
     [FAMILY_DECLARED, *FAMILY_REASONS], None, ['server', 'client'], [], [],
     [family(way, name, text, labels, refused) for way, name, text, labels, refused in [
         ('gauge', '', 'Read.', [], 'not a family name'), ('gauge', '1st', 'Read.', [], 'not a family name'),
         ('gauge', '_waiting', 'Read.', [], 'not a family name'), ('gauge', 'app:waiting', 'Read.', [], 'not a family name'),
         ('gauge', 'app_caf\u00e9', 'Read.', [], 'not a family name'), ('gauge', 'app_waiting\n', 'Read.', [], 'not a family name'),
         ('gauge', 'bead_caf\u00e9', 'Read.', [], 'not a family name'),
         ('counter', 'bead_waiting', '', [], 'a name kept'), ('gauge', 'rpc_waiting', 'Read.', [], 'a name kept'),
         ('gauge', 'scrape_waiting', 'Read.', [], 'a name kept'), ('gauge', 'up', 'Read.', [], 'a name kept'),
         ('counter', 'app_waiting', '', [], 'a suffix of another type'),
         *(('gauge', f'app_waiting_{suffix}', 'Read.', [], 'a suffix of another type') for suffix in ('total', 'sum', 'count', 'bucket', 'created')),
         ('gauge', 'app_waiting', '', [], 'no help'), ('gauge', 'app_waiting', ' \t ', [], 'no help'), ('gauge', 'app_waiting', '', ['le'], 'no help'),
         *(('gauge', 'app_waiting', 'Read.', labels, 'not a label name') for labels in (
             ['le', 'le'], ['quantile'], ['__name__'], ['1st'], [''], ['caf\u00e9'], ['a:b'])),
         ('gauge', 'app_waiting', 'Read.', ['queue', 'at', 'queue'], 'a label named twice'),
         ('gauge', 'app_waiting', 'How many entries wait.', ['queue', '_at', 'Queue'], None),
         ('gauge', 'app_waiting', '', [], 'a name held'), ('counter', 'app_waiting_total', 'Read.', [], 'a name held'),
         ('counter', 'app_waiting', 'Read.', [], 'a suffix of another type'),
         ('counter', 'upper_total', 'Read.', [], None), ('gauge', 'upper', 'Read.', [], 'a name held'),
         ('gauge', 'App_waiting', 'In another case.', [], None), ('gauge', 'app_info', 'Of a type 0.0.4 has not.', [], None)]],
     [reading('app_waiting', sample(1, queue='a', _at='b', Queue='c')), reading('App_waiting', sample(2))]),
]


def exposition_entry(name, clauses, maximum, routers, declarations, counts, families=(), readings=()):
    registry = play(routers, declarations, counts, maximum)

    for declared in families:
        try:
            registry.declare_family(declared['as'], declared['name'], declared['help'], declared.get('labelNames', []))
        except Refused as refused:
            assert declared.get('refused') == str(refused), (declared, refused)
        else:
            assert 'refused' not in declared, declared

    handed = [(each['family'], [(float(given['value']), given.get('labels', {})) for given in each['samples']]) for each in readings]
    return {'name': name, 'clauses': clauses, **({'maximumProcedures': maximum} if maximum else {}),
            'routers': routers, 'declarations': declarations, 'counts': counts,
            **({'families': list(families), 'readings': list(readings)} if families else {}),
            'exposition': registry.exposition(handed)}


# ── The exits ───────────────────────────────────────────────────────────────────────────────────

SERVICE = talk.SERVICE_ID
PROCEDURES = talk.PROCEDURES
CONVERSATIONS = {conversation['name']: conversation for conversation in talk.document['conversations']}


def interop_registry():
    """A registry given to the interop service's server, as its router is built (7.1): each procedure
    the server offers declared as a resolver, ticks as one that notifies, and clock, the command it
    calls, as a requester."""
    registry = Registry()
    registry.give()

    for procedure in talk.API['procedures']:
        address = (SERVICE, procedure['procedureId'])

        if procedure['procedureKind'] == 'command':
            registry.declare('requester', address, procedure['procedureName'])
        else:
            registry.declare('resolver', address, procedure['procedureName'],
                             procedure['procedureKind'] == 'notifies')

    return registry


def at(name):
    return None if name is None else (SERVICE, PROCEDURES[name])


def opened(name=None):
    """A call the server answers opened, as its request opens it (9.1, its first gate)."""
    return lambda registry: registry.started('server', at(name))


def ended(name, outcome, code=None, microseconds=0):
    """A call the server answers ended, at its second gate, that long after its request's arrival."""
    return lambda registry: registry.ended('server', at(name), outcome, code, microseconds)


def answered_whole(name, outcome, code=None, microseconds=0):
    return [opened(name), ended(name, outcome, code, microseconds)]


def commanded(name=None):
    """A call the server makes, as its router's request takes it (9.1, its third gate)."""
    return lambda registry: registry.started('client', at(name))


def settled(name, outcome, code=None, microseconds=0):
    """A call the server makes settled, at its fourth gate."""
    return lambda registry: registry.ended('client', at(name), outcome, code, microseconds)


def sent(name):
    return lambda registry: registry.notified(at(name), 'sent')


def subscription_dropped(name, code=None):
    return lambda registry: registry.subscription_dropped('server', at(name), code)


def flat(events):
    """The events a counted step follows, given as one or as a list of them."""
    return events if isinstance(events, list) else [events]


SECOND = 1_000_000

# the units of spec/debugging.md the exits check: the gates, then the rows of the tables of exits
SERVER_STARTS, SERVER_ENDS, CLIENT_STARTS, CLIENT_ENDS, GOES, HEARD, DROPPED = (
    '9.1.1', '9.1.2', '9.1.3', '9.1.4', '9.1.5', '9.1.6', '9.1.7')
PAST_ANSWERING, ROUTE, CREDENTIAL, ADMISSION, SUBSCRIPTION, TOO_LARGE, OPENING_REFUSED, OPENING_PAST, \
    REQUEST_TRANSFER, UNREADABLE, UNDECODABLE, INVALID, RESOLVER_FAILS, OWN_FAILURE, QUEUE_PAST, RESULT_STALLED, RELAYED, \
    CANCELLED, CLOSED = (
        '9.4.2', '9.4.3', '9.4.4', '9.4.5', '9.4.6', '9.4.7', '9.4.8', '9.4.9', '9.4.10', '9.4.11', '9.4.12', '9.4.13',
        '9.4.14', '9.4.15', '9.4.16', '9.4.17', '9.4.18', '9.4.19', '9.4.20')
ANSWERED_RESULT = '9.4.1'
MADE_RESULT, MADE_FAILURE, MADE_ENDED, MADE_TIMEOUT, MADE_CANCELLED, MADE_CLOSED = (
    '9.6.6', '9.6.7', '9.6.8', '9.6.9', '9.6.10', '9.6.11')
LAST_CHUNK, WIRE = '9.5', '9.8'
NOTIFICATION_SENT, QUEUE_DROPPED, SESSION_DROPPED, CLOSE_DROPPED, CANCEL_DROPS_NOTHING = (
    '10.1', '10.3.1', '10.3.2', '10.3.4', '10.4')


def steps_of(name, last=None):
    return CONVERSATIONS[name]['steps'][:last]


def exit_entry(name, clauses, conversation, counted, extra=(), last=None):
    """An exit: the steps of a conversation, its first `last` alone when given, then `extra`, with a
    counted step after each step number `counted` names, listing the lines of the series that moved
    since the last, by the companion's registry."""
    source = CONVERSATIONS[conversation]
    steps = [*steps_of(conversation, last), *extra]
    registry = interop_registry()
    before = registry.samples()
    played = []

    assert set(counted) <= set(range(1, len(steps) + 1)), name

    for number, step in enumerate(steps, 1):
        played.append(step)

        if number in counted:
            # a counted step follows a step the server takes, never a send alone (check.py holds it)
            assert {'expect', 'report', 'advance', 'close'} & set(step), (name, number)

            for event in flat(counted[number]):
                event(registry)

            after = registry.samples()
            # no series goes, and one a count writes for the first time is a histogram's of an end with no result (7.5)
            assert before.keys() <= after.keys() and all(
                series.startswith('rpc_') and 'rpc_status_code="OK"' not in series
                for series in after.keys() - before.keys()), name
            played.append({'counted': [line for series, line in after.items() if before.get(series) != line]})
            before = after

    return {'name': name, 'clauses': clauses,
            **{key: source[key] for key in ('limits', 'pacing', 'relay') if key in source},
            'steps': played}


def close():
    return {'close': True}


def echo_again(call_id, value):
    return [talk.json_request(call_id, 'echo', value), talk.result(call_id, value)]


ECHO_ANSWERS = 'echo answers with its request\'s payload'

EXITS = [
    # a result, and each refusal of a call the server answers
    ('a result handed to its transport ends its call, its duration in every bucket', [SERVER_STARTS, SERVER_ENDS, ANSWERED_RESULT, BUCKETS],
     ECHO_ANSWERS, {2: answered_whole('echo', 'result')}),
    ('a procedure\'s own failure counts application', [OWN_FAILURE, OUTCOME],
     'fail answers with its own failure, of the application', {2: answered_whole('fail', 'failure', APPLICATION)}),
    ('a service unknown counts under _OTHER', [LABELED, ROUTE],
     'a service unknown is answered SERVICE_UNKNOWN', {2: answered_whole(None, 'failure', 'SERVICE_UNKNOWN')}),
    ('a procedure unknown counts under _OTHER', [LABELED, ROUTE],
     'a procedure unknown, in a service known, is answered PROCEDURE_UNKNOWN', {2: answered_whole(None, 'failure', 'PROCEDURE_UNKNOWN')}),
    # the conversation's first step opens its connection, whose transport takes echo alone
    ('a request its connection\'s transport does not take counts PROCEDURE_UNKNOWN under its procedure, a procedure absent under _OTHER',
     [LABELED, ROUTE],
     'a request to a procedure its connection\'s transport does not take, of a service it takes another of, is answered PROCEDURE_UNKNOWN as one absent',
     {3: answered_whole('echo', 'result'), 5: answered_whole('fail', 'failure', 'PROCEDURE_UNKNOWN'),
      7: answered_whole(None, 'failure', 'PROCEDURE_UNKNOWN')}),
    ('a request that names a destination, to a server that relays nothing, counts under _OTHER', [LABELED, ROUTE],
     'a request with a destination, to a server that relays nothing, is answered DESTINATION_UNKNOWN',
     {2: answered_whole(None, 'failure', 'DESTINATION_UNKNOWN')}),
    ('a request past the calls its connection has it answer at once counts CAPACITY_EXCEEDED under its procedure, started and ended in one turn',
     [PAST_ANSWERING, SERVER_STARTS], 'a cancel frees its call\'s place at once',
     {4: [opened('slow'), opened('slow'), *answered_whole('echo', 'failure', 'CAPACITY_EXCEEDED')],
      7: [ended('slow', 'cancelled'), *answered_whole('echo', 'result')]}),
    # each slow is deaf to its signal: its call ends at its cancel, and its resolver, which outlives it,
    # counts nothing as it settles at the advance
    ('a request past the calls its connection answers and those its resolvers outlive counts CAPACITY_EXCEEDED under its procedure, each call cancelled ended at its cancel',
     [PAST_ANSWERING, CANCELLED],
     'a connection refused twice maximumAnsweringCalls requests in a row past the resolvers that outlive its calls is closed, and the close reported',
     {8: [opened('slow'), ended('slow', 'cancelled'), opened('slow'), ended('slow', 'cancelled'),
          *answered_whole('echo', 'failure', 'CAPACITY_EXCEEDED')],
      10: []}, [talk.armed(1000), talk.advance(1000)], 8),
    ('a credential scheme to come counts its procedure\'s CREDENTIAL_UNSUPPORTED, and a procedure unknown _OTHER\'s', [CREDENTIAL, ROUTE],
     'a credential scheme to come is answered CREDENTIAL_UNSUPPORTED, its detail naming the schemes the server takes, before its admission',
     {2: answered_whole('echo', 'failure', 'CREDENTIAL_UNSUPPORTED'), 4: answered_whole('whoami', 'failure', 'CREDENTIAL_UNSUPPORTED'),
      6: answered_whole(None, 'failure', 'PROCEDURE_UNKNOWN')}),
    ('a credential that does not resolve counts SESSION_REQUIRED', [CREDENTIAL],
     'a JWT that does not verify is refused SESSION_REQUIRED, whatever its procedure requires, its detail saying one came and did not hold',
     {2: answered_whole('echo', 'failure', 'SESSION_REQUIRED')}),
    ('a verifier that fails counts PROCEDURE_FAILED', [CREDENTIAL],
     'an ELSEWHERE whose verifier fails is answered PROCEDURE_FAILED, and reported, never SESSION_REQUIRED',
     {3: answered_whole('whoami', 'failure', 'PROCEDURE_FAILED')}),
    ('calls past those let wait for an issuer count CAPACITY_EXCEEDED, each timed from its arrival through its credential\'s wait',
     [SERVER_STARTS, CREDENTIAL, CANCELLED, BUCKETS],
     'a key set lets maximumWaitingCalls calls wait for an issuer\'s deadline at once, a call that waits on its ask never counted: however many wait on an ask, none is refused; one more for the deadline is refused CAPACITY_EXCEEDED at once, and one an answer moves onto a deadline that holds them as it moves, neither reported, while a call whose key serves and a call that comes once one left are not',
     {13: [*answered_whole('whoami', 'result', microseconds=SECOND)] * 3,
      18: [opened('echo'), opened('echo'), *answered_whole('echo', 'failure', 'CAPACITY_EXCEEDED')],
      20: answered_whole('whoami', 'result'),
      35: [ended('echo', 'cancelled'), opened('echo'), opened('echo'), opened('echo'), opened('echo'),
           ended('echo', 'failure', 'SESSION_REQUIRED', 60 * SECOND), ended('echo', 'failure', 'SESSION_REQUIRED', 60 * SECOND),
           ended('echo', 'failure', 'CAPACITY_EXCEEDED', SECOND), *answered_whole('echo', 'failure', 'CAPACITY_EXCEEDED')],
      41: [ended('echo', 'failure', 'SESSION_REQUIRED', 61 * SECOND), ended('echo', 'failure', 'SESSION_REQUIRED', 61 * SECOND)]}),
    ('an admission that refuses counts its refusal', [ADMISSION],
     'an admission that refuses is answered with its refusal', {2: answered_whole('denied', 'failure', 'ACCESS_DENIED')}),
    ('an admission that refuses a call in no session counts SESSION_REQUIRED', [ADMISSION],
     'a procedure that requires a session refuses a call in none with SESSION_REQUIRED', {2: answered_whole('whoami', 'failure', 'SESSION_REQUIRED')}),
    ('an admission of several rules counts the refusal of the one that refused', [ADMISSION],
     'an admission of several rules is asked in the order written: the first that refuses answers, with its own code and detail',
     {6: answered_whole('guarded', 'failure', 'SESSION_REQUIRED'), 8: answered_whole('login', 'result'),
      10: answered_whole('guarded', 'failure', 'ACCESS_DENIED'), 12: answered_whole('login', 'result'),
      14: answered_whole('guarded', 'failure', 'ACCESS_DENIED'), 16: answered_whole('login', 'result'),
      18: answered_whole('guarded', 'result')}),
    ('a transfer its side takes none of counts PAYLOAD_TOO_LARGE', [TOO_LARGE],
     'a request that opens a transfer, to a server that takes none, is answered PAYLOAD_TOO_LARGE',
     {2: answered_whole('echo', 'failure', 'PAYLOAD_TOO_LARGE')}),
    ('a transfer\'s opening that holds its whole total counts CHUNK_INVALID', [OPENING_REFUSED],
     'an opening that holds its whole total is answered CHUNK_INVALID', {2: answered_whole('echo', 'failure', 'CHUNK_INVALID')}),
    ('a transfer\'s opening that carries other than its sender places in it counts CHUNK_INVALID', [OPENING_REFUSED],
     'an opening that carries other than its sender places in it is answered CHUNK_INVALID',
     {2: answered_whole('echo', 'failure', 'CHUNK_INVALID'), 4: opened('echo')}),
    ('a transfer\'s opening past those its connection receives counts CAPACITY_EXCEEDED, and the transfer under way stays started',
     [OPENING_PAST, UNDER_WAY], 'a transfer past those a connection receives at once is answered CAPACITY_EXCEEDED',
     {4: [opened('echo'), *answered_whole('echo', 'failure', 'CAPACITY_EXCEEDED')]}),
    # each slow is deaf to its signal: its call ends at its cancel, and its resolver, which outlives it,
    # keeps its transfer's place until it settles at the advance, counting nothing then
    ('a transfer\'s opening past twice maximumTransfers with those its resolvers outlive counts CAPACITY_EXCEEDED',
     [OPENING_PAST, CANCELLED],
     'a transfer received for a call whose resolver outlives it keeps a place among twice maximumTransfers until it settles',
     {2: opened('slow'), 8: [ended('slow', 'cancelled'), opened('echo')], 14: ended('echo', 'result'), 16: opened('slow'),
      22: [ended('slow', 'cancelled'), *answered_whole('echo', 'failure', 'CAPACITY_EXCEEDED')], 24: [], 26: opened('echo')}),
    ('a transfer\'s opening still waiting for the budget at half its inactivity counts CAPACITY_EXCEEDED, timed from its arrival',
     [OPENING_PAST],
     'an opening still waiting for the budget at half the transfer\'s inactivity is answered CAPACITY_EXCEEDED, and the one behind it is admitted',
     {2: opened('echo'), 5: opened('echo'), 8: [opened('echo'), ended('echo', 'failure', 'CAPACITY_EXCEEDED', 10 * SECOND)], 10: []}),
    ('a chunk refused ends its request\'s transfer, CHUNK_INVALID', [REQUEST_TRANSFER],
     'a chunk before the last that is not full is answered CHUNK_INVALID', {4: answered_whole('echo', 'failure', 'CHUNK_INVALID')}),
    ('a chunk that does not read ends its request\'s transfer, CHUNK_INVALID', [REQUEST_TRANSFER],
     'a chunk that does not read ends its transfer as CHUNK_INVALID',
     {2: opened('echo'), 4: ended('echo', 'failure', 'CHUNK_INVALID')}),
    ('a chunk past its credit ends its request\'s transfer, CREDIT_EXCEEDED, and a late one counts nothing', [REQUEST_TRANSFER],
     'a chunk past its credit is answered CREDIT_EXCEEDED, and a late one under it is dropped in silence',
     {4: answered_whole('echo', 'failure', 'CREDIT_EXCEEDED'), 7: []}),
    ('a request\'s transfer gone silent counts TRANSFER_STALLED, timed from its arrival', [SERVER_STARTS, REQUEST_TRANSFER, BUCKETS],
     'a request whose transfer goes silent is answered TRANSFER_STALLED, each chunk placed setting it going again, its call then held abandoned as long',
     {2: opened('echo'), 9: answered_whole('echo', 'result'), 12: ended('echo', 'failure', 'TRANSFER_STALLED', 50 * SECOND), 17: []}),
    ('a request whose header does not read, of a layout to come, is answered and counts under _OTHER', [UNREADABLE, LABELED],
     'a request of a layout to come is answered LAYOUT_UNSUPPORTED, on its call id', {2: answered_whole(None, 'failure', 'LAYOUT_UNSUPPORTED')}),
    ('a malformed request is answered and counts under _OTHER', [UNREADABLE, LABELED],
     'a malformed request is answered ENVELOPE_MALFORMED, on its call id', {2: answered_whole(None, 'failure', 'ENVELOPE_MALFORMED')}),
    ('a request past the envelope\'s bound is answered and counts under _OTHER', [UNREADABLE, LABELED],
     'a request past the envelope\'s bound is answered ENVELOPE_TOO_LARGE, on its call id', {2: answered_whole(None, 'failure', 'ENVELOPE_TOO_LARGE')}),
    ('a request on the server\'s own parity opens no call, and counts nothing', [SERVER_STARTS],
     'a request on the server\'s own parity is reported, never answered', {2: []}),
    ('a request on a call id a subscription holds opens no call, and counts nothing', [SERVER_STARTS, NOTIFICATION_SENT],
     'a call id a subscription holds is in use: a request on it is reported, never answered',
     {2: answered_whole('ticks', 'result'), 4: [], 7: [*answered_whole('tick', 'result'), sent('ticks')]}),
    ('a payload its procedure cannot read counts PAYLOAD_UNDECODABLE', [UNDECODABLE],
     'a payload that is not JSON is answered PAYLOAD_UNDECODABLE', {2: answered_whole('echo', 'failure', 'PAYLOAD_UNDECODABLE')}),
    ('a payload its rules refuse counts PAYLOAD_INVALID', [INVALID],
     'a request its rules refuse is answered PAYLOAD_INVALID, its violations in its detail',
     {2: answered_whole('checked', 'failure', 'PAYLOAD_INVALID')}),
    ('a resolver that fails before it answers counts PROCEDURE_FAILED', [RESOLVER_FAILS],
     'a resolver that throws before it answers is answered PROCEDURE_FAILED, and reported',
     {3: answered_whole('broken', 'failure', 'PROCEDURE_FAILED')}),
    ('a result its side cannot send counts PROCEDURE_FAILED', [RESOLVER_FAILS],
     'an answer too large for one envelope, from a server that sends no transfer, is answered PROCEDURE_FAILED, and reported PAYLOAD_TOO_LARGE',
     {3: answered_whole('bytes', 'failure', 'PROCEDURE_FAILED')}),
    ('a subscription refused in its own answer is its call\'s failure, and drops no subscription', [QUEUE_PAST, LAST_CHUNK, UNDER_WAY, NOTIFICATION_SENT],
     'a queue past its bounds while its call is unanswered is that call\'s answer',
     {4: [opened('ticks'), sent('ticks'), *answered_whole('tick', 'result')],
      11: [ended('ticks', 'failure', 'CAPACITY_EXCEEDED'), *answered_whole('tick', 'result'), *answered_whole('tick', 'result'),
           *answered_whole('tick', 'result')]}),
    # a transfer's answers
    ('a result sent as a transfer ends its call at its last chunk', [SERVER_ENDS, ANSWERED_RESULT, LAST_CHUNK],
     'a request that comes as a transfer is credited to its total, then answered by a transfer its client credits',
     {2: opened('echo'), 5: [], 8: ended('echo', 'result')}),
    ('a result\'s transfer stalled before its last chunk counts TRANSFER_STALLED, timed to its failure', [RESULT_STALLED, LAST_CHUNK, BUCKETS],
     'a result that gets no credit is ended TRANSFER_STALLED, a credit that grants setting it going again, one that grants nothing not',
     {2: opened('bytes'), 6: [], 12: ended('bytes', 'failure', 'TRANSFER_STALLED', 20 * SECOND)}),
    ('a result\'s transfer cancelled before its last chunk counts cancelled', [CANCELLED, LAST_CHUNK],
     'a cancel ends the transfer of a result, and a credit after it is dropped in silence',
     {2: opened('bytes'), 6: [ended('bytes', 'cancelled'), *answered_whole('echo', 'result')]}, echo_again(3, '"y"')),
    ('a result\'s transfer closed before its last chunk counts closed', [CLOSED, LAST_CHUNK],
     'a cancel ends the transfer of a result, and a credit after it is dropped in silence',
     {2: opened('bytes'), 3: ended('bytes', 'closed')}, [close()], 2),
    # a cancel and a close
    ('a call its requester cancels counts cancelled', [CANCELLED],
     'a cancel ends its call, and the answer its resolver gives after goes nowhere',
     {4: [*answered_whole('slow', 'cancelled'), *answered_whole('cancellations', 'result')]}),
    ('a call whose connection closes counts closed', [CLOSED],
     'a connection that closes ends its calls, and their answers go nowhere', {2: answered_whole('slow', 'closed')}),
    ('a call awaiting its command as their connection closes counts closed, and the command closed, each once', [CLOSED, MADE_CLOSED],
     'the server asks its client a command, and answers with what the client answered',
     {2: [opened('ask'), commanded('clock')], 3: [ended('ask', 'closed'), settled('clock', 'closed')]}, [close()], 2),
    # the commands the server makes
    ('a command answered counts among the client families, beside the call that made it', [CLIENT_STARTS, CLIENT_ENDS, MADE_RESULT, ROLES],
     'the server asks its client a command, and answers with what the client answered',
     {2: [opened('ask'), commanded('clock')], 4: [settled('clock', 'result'), ended('ask', 'result')]}),
    ('a command its client fails counts the failure\'s code', [MADE_FAILURE],
     'a command the client fails fails the call that asked it, which is reported',
     {2: [opened('ask'), commanded('clock')], 5: [settled('clock', 'failure', APPLICATION), ended('ask', 'failure', 'PROCEDURE_FAILED')]}),
    ('a command whose answer does not read counts the failure that refused it', [MADE_ENDED],
     'an answer to a command that does not read ends the command and cancels it, and a late one is dropped in silence',
     {6: [opened('ask'), commanded('clock'), settled('clock', 'failure', 'ENVELOPE_MALFORMED'), ended('ask', 'failure', 'PROCEDURE_FAILED')]}),
    ('a command whose result\'s opening waits for the budget past its bound counts CAPACITY_EXCEEDED', [MADE_ENDED],
     'a result\'s opening that waits for the budget past half its call\'s inactivity ends the command CAPACITY_EXCEEDED, and cancels it',
     {2: opened('echo'), 4: [opened('ask'), commanded('clock')],
      7: [settled('clock', 'failure', 'CAPACITY_EXCEEDED', 15 * SECOND), ended('ask', 'failure', 'PROCEDURE_FAILED', 15 * SECOND)], 9: []}),
    ('a command whose result\'s chunk does not read counts CHUNK_INVALID', [MADE_ENDED],
     'a result\'s chunk that does not read ends the command CHUNK_INVALID, and cancels it',
     {2: [opened('ask'), commanded('clock')], 7: [settled('clock', 'failure', 'CHUNK_INVALID'), ended('ask', 'failure', 'PROCEDURE_FAILED')]}),
    ('a command past its time counts timeout, timed to it', [MADE_TIMEOUT, BUCKETS],
     'a command past its time is cancelled and its call id reserved as long: an answer within is dropped in silence, one after is reported CALL_UNKNOWN',
     {2: [opened('ask'), commanded('clock')],
      7: [settled('clock', 'timeout', microseconds=10 * SECOND), ended('ask', 'failure', 'PROCEDURE_FAILED', 10 * SECOND)], 12: []}),
    ('a command whose result\'s transfer goes silent counts timeout', [MADE_TIMEOUT, BUCKETS],
     'a command whose result comes as a transfer waits on the transfer\'s inactivity, not its own time; gone silent it ends as timed out, its call id reserved as long',
     {4: [opened('ask'), commanded('clock')],
      12: [settled('clock', 'timeout', microseconds=30 * SECOND), ended('ask', 'failure', 'PROCEDURE_FAILED', 30 * SECOND)], 18: []}),
    # a relayed call, at both of the relay's gates
    ('a relayed call counts under _OTHER in the server families, and its leg B under _OTHER in the client families',
     [LABELED, RELAYED, MADE_RESULT],
     'a destination registered on the wire takes a request relayed, and its result crosses back',
     {4: answered_whole('login', 'result'), 6: answered_whole('register', 'result'), 8: [opened(), commanded()],
      10: [settled(None, 'result'), ended(None, 'result')]}),
    ('a destination\'s failure counts as answered at both of the relay\'s gates', [RELAYED, MADE_FAILURE],
     'a failure of the destination\'s crosses one relay more',
     {4: answered_whole('login', 'result'), 6: answered_whole('register', 'result'),
      10: [opened(), commanded(), settled(None, 'failure', APPLICATION), ended(None, 'failure', APPLICATION)]}),
    ('a relay\'s own failure counts under _OTHER, and no leg B', [RELAYED],
     'a server\'s relay admits by default a credential it forwards alone: a call presenting none or OPAQUE is refused ACCESS_DENIED, its detail naming the default, in leg A\'s connection\'s session or in none, before its destination is looked up, and its own failure crosses no relay',
     {4: answered_whole('register', 'result'), 6: answered_whole(None, 'failure', 'ACCESS_DENIED'),
      8: answered_whole('login', 'result'), 10: answered_whole(None, 'failure', 'ACCESS_DENIED'),
      12: answered_whole(None, 'failure', 'ACCESS_DENIED'), 14: answered_whole(None, 'failure', 'ACCESS_DENIED')}),
    ('a subscription through a relay counts the relay\'s SUBSCRIPTION_UNSUPPORTED under _OTHER', [RELAYED, LABELED],
     'a request that opens a subscription through a relay is answered SUBSCRIPTION_UNSUPPORTED',
     {4: answered_whole('login', 'result'), 6: answered_whole('register', 'result'),
      8: answered_whole(None, 'failure', 'SUBSCRIPTION_UNSUPPORTED')}),
    ('a leg B past its destination\'s timeout counts timeout, and its leg A the relay\'s DESTINATION_LOST', [RELAYED, MADE_TIMEOUT],
     'leg B past its destination\'s timeout is cancelled, and leg A answered DESTINATION_LOST',
     {8: [*answered_whole('login', 'result'), *answered_whole('register', 'result'), opened(), commanded()],
      13: [settled(None, 'timeout', microseconds=2 * SECOND), ended(None, 'failure', 'DESTINATION_LOST', 2 * SECOND)]}),
    ('a leg B whose connection goes counts closed, and its leg A the relay\'s DESTINATION_LOST', [RELAYED, MADE_CLOSED],
     'leg B\'s connection gone once it had the request is answered DESTINATION_LOST, and reported with leg A\'s connection',
     {8: [*answered_whole('login', 'result'), *answered_whole('register', 'result'), opened(), commanded()],
      11: [settled(None, 'closed'), ended(None, 'failure', 'DESTINATION_LOST')]}),
    ('a cancel on leg A counts cancelled at both of the relay\'s gates', [RELAYED, CANCELLED, MADE_CANCELLED],
     'a cancel on leg A cancels leg B, and leg A is answered nothing',
     {8: [*answered_whole('login', 'result'), *answered_whole('register', 'result'), opened(), commanded()],
      10: [ended(None, 'cancelled'), settled(None, 'cancelled')]}),
    # the notifications the server sends, and its subscriptions dropped
    ('a notification handed to its transport counts sent, under the procedure its subscription went to', [GOES, NOTIFICATION_SENT, WIRE],
     'a request that opens a subscription to ticks is answered, and each tick notifies it on its call id',
     {2: answered_whole('ticks', 'result'), 5: [*answered_whole('tick', 'result'), sent('ticks')]}),
    ('a notification a credit lets go from its queue counts sent as it goes, and one queued counts nothing', [GOES, NOTIFICATION_SENT],
     'a paced subscription is sent a notification per credit, the first credited by its request',
     {2: answered_whole('ticks', 'result'), 5: [*answered_whole('tick', 'result'), sent('ticks')],
      7: answered_whole('tick', 'result'), 9: sent('ticks')}),
    ('a client\'s cancel drops no subscription', [CANCEL_DROPS_NOTHING],
     'a cancel ends a subscription, and nothing more goes on its call id',
     {2: answered_whole('ticks', 'result'), 5: answered_whole('tick', 'result')}),
    ('a queue past its bounds once answered drops its subscription, CAPACITY_EXCEEDED, its notifications queued neither sent nor failed',
     [DROPPED, QUEUE_DROPPED, CANCEL_DROPS_NOTHING],
     'a queue past its bounds ends an answered subscription with a failure on its call id',
     {2: answered_whole('ticks', 'result'), 5: [*answered_whole('tick', 'result'), sent('ticks')],
      12: [*answered_whole('tick', 'result'), *answered_whole('tick', 'result'), subscription_dropped('ticks', 'CAPACITY_EXCEEDED'),
           *answered_whole('tick', 'result')],
      14: answered_whole('tick', 'result')}),
    ('a session that ends drops its subscriptions, SESSION_REQUIRED', [DROPPED, SESSION_DROPPED],
     'a session that ends ends its connection\'s subscriptions, the first answer to go out announcing it',
     {2: answered_whole('login', 'result'), 4: answered_whole('ticks', 'result'),
      7: [subscription_dropped('ticks', 'SESSION_REQUIRED'), *answered_whole('logout', 'result')], 9: answered_whole('tick', 'result')}),
    ('a connection that closes drops its subscriptions, each counted closed', [DROPPED, CLOSE_DROPPED],
     'a request that opens a subscription to ticks is answered, and each tick notifies it on its call id',
     {2: answered_whole('ticks', 'result'), 3: subscription_dropped('ticks')}, [close()], 2),
]

exits = [exit_entry(name, clauses, conversation, counted, *rest) for name, clauses, conversation, counted, *rest in EXITS]

# the registry's ceiling, a whole number from 1 to 2,147,483,647 (7.4), each value with the row of
# docs/support.md that excuses a side unable to hold it
UNDER_ZERO = 'A limit under zero'
PAST_INT = 'A count past a C# `int`'
CEILINGS = [(0, None), (1, None), (2147483647, None), (2147483648, ('C#', PAST_INT)), (-1, ('Rust', UNDER_ZERO))]


def ceiling_entry(value, excused):
    entry = {'name': f'maximumProcedures {value}', 'clauses': ['7.4'], 'value': value,
             'outcome': 'taken' if 1 <= value <= 2147483647 else 'refused'}
    if excused:
        language, row = excused
        entry['differs'] = [{'row': row, 'language': language}]
    return entry


maximum_procedures = [ceiling_entry(value, excused) for value, excused in CEILINGS]

document = {
    '$schema': 'schemas/metrics.schema.json',
    '$comment': [
        "Bead's metrics: what a registry writes, byte for byte, for what it is given to count, and what each exit of a call or a notification the interop service's server reaches counts, step by step (spec/debugging.md, sections 7 to 12; decision 0013).",
        'mediaType is the media type an exposition is given with (12.1).',
        'An exposition is a registry played on its own. maximumProcedures, where given, is its ceiling (7.4), else its default. routers are the routers it is given, each by its side, client or server, in their order; a declaration or a count names its router by its index among them.',
        'declarations are made in their order (7.2): as is how the procedure is declared, resolver, its resolver registered, notifies true when its procedure notifies; requester, a requester made; notification, a notification registered, on the side that hears. refused, where given, is the reason the declaration is refused (7.3), which declares nothing. serviceRevision, where given, is its service\'s revision; left out, it is 1.',
        'counts are counted in their order, each on its router. A call, answered or made, is counted whole, from its start to its end, by its outcome, its code when it has one, which 8.4 writes as its rpc_status_code, and as its error_type where its role makes it an error, and its microseconds; one with no outcome started, and is under way. A notification sent or failed counts at the side that notifies, heard at the side that hears; dropped is a subscription dropped at that end, notifies or hears, in the family of its role, by its code when it has one. A count with no serviceId and procedureId is _OTHER\'s.',
        'families, where given, are the families the application declares on the registry (7.8), in their order: as is gauge or counter, through declareGauge or declareCounter; labelNames, left out, is none; refused, where given, is the reason the declaration is refused, which declares nothing. readings are what it hands to the exposition (12.8), in their order: the family by its name and its samples, each its value, NaN, +Inf or -Inf as a string, and its labels, left out where it has none.',
        'exposition is the text the registry writes then: these lines, each ended by a line feed.',
        'An exit is a conversation of the interop service\'s server (conversations.json), played as it is, its steps, its limits, its pacing and its relay those of conversations.json, its server given a registry of its own, with its default ceiling, through the option its router takes, metricsRegistry, MetricsRegistry. The server declares to it as it is built: each procedure it offers as a resolver, ticks as one that notifies, and clock, the command it calls, as a requester.',
        'counted is the series that moved since the case began, or since the last counted, and those a histogram\'s first count writes: each by the line the exposition writes for it, with its value, in the exposition\'s order; every other series is unmoved, and none is gone. It follows a step the server takes, an expect, a report, an advance or a close, and a player reads the exposition on its core\'s scheduler once the step before it settled. As the case begins, once the server is built, every series written is at 0.',
        'A duration is timed on the clock the server is given, which only an advance moves: a call that starts and ends between two advances takes 0 microseconds.',
        'clauses are the units of spec/debugging.md an entry checks: a clause, 7.3; a row of its table, counted from 1, 9.4.2.',
        'maximumProcedures are the ceilings a registry is made with (7.4): value is given as it is, and outcome says whether the registry takes it or refuses it, naming maximumProcedures, its range and the value.',
    ],
    'debuggingVersion': debugging_version(),
    'mediaType': MEDIA_TYPE,
    'wallClock': talk.WALL_CLOCK,
    'expositions': [exposition_entry(*each) for each in EXPOSITIONS],
    'exits': exits,
    'maximumProcedures': maximum_procedures,
}

write_json('metrics.json', document)

print(len(EXPOSITIONS), 'expositions,', len(exits), 'exits and', len(maximum_procedures), 'ceilings')
