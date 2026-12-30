"""Checks the conformance files beside the spec and its companion, past what regenerating them proves,
and reports which of them each implementation's tests read.

  python spec/check.py

Every spec/*.json has its schema in spec/schemas/, and every schema its file; each file follows its
schema, which follows JSON Schema 2020-12, and holds no key twice (RFC 7493); each repeats the
version of the document it belongs to, spec/spec.md's as its specVersion, spec/debugging.md's, the
companion's, as its debuggingVersion, or spec/transcoding.md's, the transcoding's, as its
transcodingVersion; no group holds two entries of one name, which a reader looking one up by name
would never reach, a transports' case looked up by its transport and its name; each group of vectors.json is named by a section of the spec, which names no
other, and each of a companion's files by a line of its own; every unit an entry cites is one of its
document's — a clause, an item of its numbered list, a row of its table — and spec/units.txt,
spec/debugging-units.txt and spec/transcoding-units.txt list every unit of each, its front matter and each
section's lead among them, cited or the reason none cites it, each reason held by its rule, with the
sha256 of its text, which moves only where --write-units names the unit; an advance follows a timer
armed, and in the transports' cases ends on its due at the latest; an exchange reads no response past
the requests written on it, and a behind writes on one a send opened, 65,536 octets at most, none of
that exchange's expects orLost or told null, its end read once each was answered; a debug filter keeps fixtures the
file has; an exit counts after a step its server takes; a PROCEDURE_FAILED of the protocol's that a
conversation, a transports' case or an exit expects gives the empty detail (9.0); a limits' case is
refused by the first step its builder judges in 12.2's order, 15.11's, the floor's, 15.3's message bound
and an option beside, or taken with the ceilings 15.12 gives, every pair of a builder's steps pinned by
a case each side plays, and the conversations' schema holds each limit to its range;
each exposition the metrics pin reads as 0.0.4, its families in the order of their names under the
companion's help and type, its buckets rising under the companion's bounds, each le OpenMetrics'
canonical number for its bound, each _count its last bucket, no call started below those that
ended; each implementation's tests read every group, the conversations, the transports' cases,
a case of which may name the row of docs/support.md it crosses, the clock cases, the debug filters, the
metrics, the codecs' payloads and values, the identities' names, ids, folds and procedure kinds, the
validations' verdicts and details, and the transcoding's groups,
an entry of either naming, where it crosses a row of docs/support.md, a row that names the file and
the entry; the encodings section 17 states are the codecs' schema's, each played, and spec.md or
transcoding.md names each .proto of spec/, and no other; the durations name each place by one id and each input by one
name, give every place an outcome for every input in their order, cite at each place only what it
observes, and name, where they cross a row of docs/support.md, a row that names the file and them;
each implementation plays them in one harness, which names every place, through one helper, which
alone reads the file; tools/durations.tsv holds a place or a way ahead for a side exactly where AHEAD
does, under its row, and the Rust harness's ahead_of AHEAD's ways of the places it plays; what a side does not play yet, AHEAD, each part a row of docs/support.md's
differences, open, which its steps and stages delete as they land, never a part the side plays, each
row of those differences holding as many cells as their header; and no file git lists outside spec/, the tests and the interop service names a
published test key, nor a key of the test PKI, each of spec/pki/'s keys holding its own; each blueprint of spec/ is in its form, RFC 8785's member order and string escapes,
integers alone, laid out two spaces with a final newline; and interop-service.json states the
interop blueprint's procedures, by name and in their order, what each admits where its admission is not
none and what it notifies where it notifies, and each code it names a failure of the blueprint's
catalogue that its procedure lists; a conversation's listener calls a command of that blueprint's;
the conversation of the name that holds an escape holds onTheSill, as text or as bytes, and no other
entry of a conformance file does;
and every count the tables of files of docs/support.md and of
spec/README.md state is what the files it counts hold, protobuf's conformance suite's tests the floor of its
runner, and no other number stands in a row of either, a unit cited and a code span aside; and the spec
and its companions name no language, no member in two sides' forms side by side, one name under
tools/check-names.mjs's case rules spelled apart, and no side's own type of tools/names.tsv.
Exit 1 on any of them.

  python spec/check.py --write-units [unit…]

writes spec/units.txt, spec/debugging-units.txt and spec/transcoding-units.txt: a unit the document
gained, with the status ?, which its author replaces; a unit renumbered, under its new key; no unit
the document lost; and the hash of each unit it names, 15.7 for spec.md's, debugging:4.2 for the
companion's, transcoding:5.2 for the transcoding's, and of no other,
printing what plays each. A unit whose text moved and that it does not name still fails.

  python spec/check.py --write-blueprints

writes each blueprint of spec/ in its form from its value, and nothing else.

  python spec/check.py --refused-by <schemas> <file>…

judges each file by the schema of its name in the folder <schemas>, <name>.json by
<name>.schema.json, under JSON Schema 2020-12, and prints one line of JSON for each file refused: the
file as given and the places of its refusals, JSON Pointers (RFC 6901), sorted, a document's version
aside. tools/check-versions.mjs gives it the schemas of a document's last release (decision 0008). It
loads nothing else and needs no git. Exit 1 on a schema or a file it cannot judge, with a line for
each, and 2 without a folder or a file.

It needs jsonschema, locked in spec/requirements.txt.
"""
import base64
import hashlib
import json
import os
import re
import subprocess
import sys
from decimal import Decimal

from jsonschema import Draft202012Validator
from referencing import Registry, Resource
from referencing.exceptions import CannotDetermineSpecification

from generators.conformance import BEHIND_BOUND, ESCAPED_NAME, PUT_IN, SILL, octets_of, octets_written
from generators.spec_version import debugging_version, spec_version, transcoding_version

SPEC = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(SPEC)
SCHEMAS = os.path.join(SPEC, 'schemas')

# the schemas the others take their definitions from, which describe no file of their own: what the
# conformance files share, and the builder's blueprint, which the interop's takes whole (0022)
SHARED = {'common', 'bead-blueprint'}

# the blueprints of spec/, each held to its form (0022)
BLUEPRINTS = ('interop-blueprint',)
WRITE_BLUEPRINTS = '--write-blueprints' in sys.argv[1:]

# what vectors.json holds beside its groups
META = {'$schema', '$comment', 'specVersion'}

# each document's ledger: every unit in its order, cited or why no entry cites it, and the sha256 of its
# text, which moves only as --write-units names the unit: the suspect link of requirements traceability
# (DO-178C §5.5 and §6.5, ISO 26262-8 clauses 6 and 8), a unit's text moved leaving every entry or test
# that plays it to be looked at again (0004)
LEDGERS = {
    'spec': (os.path.join(SPEC, 'units.txt'), 'spec/spec.md', ''),
    'debugging': (os.path.join(SPEC, 'debugging-units.txt'), 'spec/debugging.md', 'debugging:'),
    'transcoding': (os.path.join(SPEC, 'transcoding-units.txt'), 'spec/transcoding.md', 'transcoding:'),
}


def ledger_header(document):
    path, named, prefix = LEDGERS[document]
    return (f'# The units of {named}, in their order: each cited, or why no entry cites it, and the sha256 of\n'
            '# its text after its number, white space folded. spec/check.py fails when a unit\'s text or\n'
            f'# citation moved; --write-units {prefix}<unit>… acknowledges the units it names, and no other.\n'
            '# The reasons: lead, defines, twins, builder, open and owed, each held as spec/check.py says;\n'
            '# a new unit\'s ? until its author gives it one.\n')


# the units --write-units acknowledges, by their document: 15.7 is spec.md's, debugging:4.2 the
# companion's, transcoding:5.2 the transcoding's; None when it is not given, an empty set when it
# names none
WRITE_UNITS = None

if '--write-units' in sys.argv[1:]:
    WRITE_UNITS = {document: set() for document in LEDGERS}

    for argument in sys.argv[sys.argv.index('--write-units') + 1:]:
        if argument.startswith('--'):
            break

        document, _, unit = argument.rpartition(':')
        WRITE_UNITS.setdefault(document or 'spec', set()).add(unit)

# why no entry cites a unit, each held by a rule below: it leads its items or rows; it defines what the
# others use; each side's twin tests name it; beadc's tests name it; it is an open point; or nothing
# holds it yet, which the summary prints
REASONS = ('lead', 'defines', 'twins', 'builder', 'open', 'owed')

# the key words of BCP 14 (RFC 2119, RFC 8174), which bind only in capitals: a unit led or defining
# carries none, since it would state a requirement no entry plays
KEY_WORDS = re.compile(r'\b(?:MUST|SHALL|SHOULD|MAY|REQUIRED|RECOMMENDED|OPTIONAL)\b')

# how a test names a unit it holds, by its own number: spec 15.10, debugging 4.2 for the companion's,
# or transcoding 5.2 for the transcoding's; "spec 12.2, 12.6" names both. Never by its clause's
# number, and never by §, which the matrix keeps for an RFC's sections
UNIT_NUMBER = r'\d+(?:\.\d+)+(?!\.?\d)'
NAMING = re.compile(rf'\b(spec|debugging|transcoding) ({UNIT_NUMBER}(?:(?:,| and) {UNIT_NUMBER})*)')

# where a test names a unit: the line that declares it or its group — a call of test, it or describe
# on the TypeScript side and beadc's, a [Fact], a [Theory] or a public class, Task or void on the C#
# side, a #[test], a #[tokio::test], a fn or a trial's Trial::test( on the Rust side — the title a
# call opened on the line before, or a comment just above, its attributes between
DECLARATION = re.compile(r'\b(?:test|it|describe)(?:\.\w+)*\(|^\s*\[(?:Fact|Theory)\b|^\s*public\b.*\b(?:class|Task|void)\b'
                         r'|^\s*#\[(?:test|tokio::test)\b|^\s*(?:pub\s+)?(?:async\s+)?fn\s+\w+')
OPENED = re.compile(r'\b(?:test|it|describe)(?:\.\w+)*\(\s*$')
COMMENT = re.compile(r'\s*(?://|/\*|\*)')
# an attribute, C#'s [Theory] or Rust's #[tokio::test]
ATTRIBUTE = re.compile(r'\s*#?\[')



def ending(suffix):
    """The test files of a side whose tests a suffix tells: each a path from the root."""
    return lambda path: path.endswith(suffix)


def rust_tests(path):
    """The Rust side's test files, which no suffix tells from its sources, both being .rs (0044): a
    module's tests beside it, src/<module>/tests.rs; each file of a crate's tests/ folder, the
    conformance players among them; and the test kit, src/testing.rs and src/testing/. A doc comment
    on a source's item never stands for a twin."""
    parts = path.split('/')

    return parts[-1].endswith('.rs') and (parts[-1] in ('tests.rs', 'testing.rs') or 'tests' in parts[:-1]
                                          or 'testing' in parts[:-1])


RUST_TESTS = rust_tests

# beadc's tests, which hold what of the spec the builder alone does
BUILDER_TESTS = ('builder/src', ending('.test.ts'))

# the transcoding's groups (0037), each by its file's name before it, since vectors.json holds a group
# of failures of its own
TRANSCODING_GROUPS = tuple(f'transcoding/{group}' for group in ('templates', 'readings', 'writings', 'bindings',
                                                                 'failures', 'events', 'exchanges'))

# the files of entries each side's tests read whole, beside the groups of vectors, and their groups
WHOLE = {
    'conversations': ('conversations',),
    'transports': ('transports',),
    'clocks': ('clocks',),
    'limits': ('limits',),
    'debug-filters': ('filters', 'sources'),
    'metrics': ('expositions', 'exits', 'maximumProcedures'),
    'debug-records': ('records',),
    'codecs': ('payloads', 'values'),
    'identities': ('names', 'ids', 'folds', 'procedureKinds'),
    'validations': ('verdicts', 'details'),
    'transcoding': TRANSCODING_GROUPS,
}

# the companion's files, which repeat its version and cite its units, each named by a line of it, and
# the groups that cite them (0013)
COMPANION = {'debug-filters': 'Debug filters', 'metrics': 'Metrics', 'debug-records': 'Debug records'}
COMPANION_GROUPS = ('filters', 'sources', 'expositions', 'exits', 'maximumProcedures', 'records')

# the transcoding's file, which repeats its version and cites its units, named by a line of it (0037)
TRANSCODING = {'transcoding': 'Transcoding'}

# where each implementation's tests are, its language's files, its tests among them, how they name a
# group of vectors, and how they name a file they read whole: a language that joins adds its row.
# Rust's tests name each group they read, of vectors.json, since a group of it is ahead for them, and of
# validations.json, whose details and verdicts two crates play, bead's and bead-protobuf's (0051)
SIDES = {
    'TypeScript': ('implementations/typescript/src', '.ts', ending('.test.ts'), r'\bVECTORS\.(\w+)',
                   r"'[^']*\b{}\.json'"),
    'C#': ('implementations/dotnet/tests', '.cs', ending('.cs'), r'\bVectors\.(?:NamesOf|Of)\("(\w+)"',
           r'"{}\.json"'),
    'Rust': ('implementations/rust/crates', '.rs', RUST_TESTS, r'\b(?:vectors|validations)::of\("(\w+)"\)',
             r'"[^"]*\b{}\.json"'),
}

# what a side does not play yet, by the row of docs/support.md's differences, of kind open, that names
# the step or the stage bringing it (0004, 0044): each part a transport of transports.json, a group, a
# file read whole, an encoding of codecs.json, a unit of a document or a document whole, a durations
# place's owner, or a place's way. A step or a stage lands by deleting its row, and a part ahead that
# the side plays fails, so the table only shrinks
AHEAD = {
    'Rust': {
        "Rust's AMQP 1.0 binding": {
            'transports': ('amqp',),
            'groups': ('amqpMessages', 'amqpPublishBounds'),
            'places': ('amqpBrokerAdapter',),
            'units': (('spec', '15.37.2'),),
        },
    },
}

AHEAD_PARTS = ('transports', 'groups', 'files', 'encodings', 'units', 'documents', 'places', 'ways')


def ahead(side, part):
    """Every part of a kind AHEAD holds for a side, over all its rows."""
    return {each for row in AHEAD.get(side, {}).values() for each in row.get(part, ())}

# the harness each side plays spec/durations.json in, and the helper beside it that alone reads the
# file, for the harness and for the twins of its assertion: the harness names every place it plays, so
# that one gone, or one that plays fewer, fails here (0014)
DURATIONS_HARNESSES = {
    'TypeScript': ('implementations/typescript/src/__tests__/durations.test.ts',
                   'implementations/typescript/src/runtime/__tests__/durations.ts'),
    'C#': ('implementations/dotnet/tests/Bead.Transport.Http.Tests/DurationsTests.cs',
           'implementations/dotnet/tests/Shared/Durations.cs'),
    'Rust': ('implementations/rust/crates/bead/tests/durations.rs',
             'implementations/rust/crates/bead/src/testing/durations.rs'),
}

# the harnesses each side plays spec/limits.json in: its router's cases, then its facades' and its
# gateway's, in one file where the side keeps one
LIMITS_HARNESSES = {
    'TypeScript': ('implementations/typescript/src/router/__tests__/limits.test.ts',
                   'implementations/typescript/src/__tests__/limits.test.ts'),
    'C#': ('implementations/dotnet/tests/Bead.Core.Tests/Router/RouterLimitsTests.cs',
           'implementations/dotnet/tests/Bead.Transport.Http.Tests/LimitsTests.cs'),
    'Rust': ('implementations/rust/crates/bead/tests/limits.rs',),
}

# the matrix whose rows a case that crosses a platform's difference names
SUPPORT = os.path.join(ROOT, 'docs', 'support.md')

# the published test keys the JWT verdicts use, whose private halves anyone can read: a configuration
# that names one trusts every token its reader signs (0010). Each is found by the members that hold
# its material, as a JWK writes them, and by its RFC 7638 thumbprint
TEST_KEYS = {
    "RFC 7515's A.1, an HMAC key": {'kty': 'oct', 'k': 'AyM1SysPpbyDfgZld3umj1qzKObwVMkoqQ-EstJQLr_T-1qS0gZH75aKtMN3Yj0iPS4hcgUuTwjAzZr1Z9CAow'},
    "RFC 7515's A.3, a P-256 key": {'kty': 'EC', 'crv': 'P-256', 'x': 'f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU',
                                    'y': 'x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0',
                                    'd': 'jpsQnnGQmL-YBIffH1136cspYG6-0iY7X1fCE9-E9LI'},
    "RFC 7517's A.2, a P-256 encryption key": {'kty': 'EC', 'crv': 'P-256', 'x': 'MKBCTNIcKUSDii11ySs3526iDZ8AiTo7Tu6KPAqv7D4',
                                               'y': '4Etl6SRW2YiLUrN5vfvVHuhp7x8PxltmWWlbbM4IFyM',
                                               'd': '870MB6gfuTJ4HtUnUvYMyJpr5eUZNP4Bk43bVdj3eAE'},
    "RFC 7520's 3.5, an HMAC key": {'kty': 'oct', 'k': 'hJtXIZ2uSN5kbQfbtTNWbpdmhkV8FJG-Onbc6mxCcYg'},
}

# the private keys of the test PKI every side's TLS tests read, spec/pki/, which spec/pki/make.sh
# writes and anyone can read, as the JWT verdicts' keys (0053): each found by the first full line of
# its PEM's base64 body, which holds the start of its own key, so that a renewed PKI moves its line here
TEST_PKI_KEYS = {
    'root': 'MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgsRak+uYPPVCkk4hQ',
    'intermediate': 'MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgf7LffQ5+fHg8iP3g',
    'client': 'MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgxN+W7DRp8tVX2M1r',
    'server': 'MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgGYzauOyX6LfrS3IX',
    'stranger-client': 'MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgz8kPNbq6bVk+GhMB',
    'stranger-server': 'MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg7i+G4pyEjsqU+LL4',
    'named-server': 'MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgaQFVtTFiDrocNNrJ',
    'addressed-server': 'MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgWn0ChiwAg0cruQKI',
}

# the folder of the test PKI, its keys spec/pki/<name>.key
PKI = os.path.join(SPEC, 'pki')

# the files that may name a test key, by their path from the root: the conformance files, each side's
# tests, and the interop service, whose credentials hold them
TESTS = re.compile(r'spec/|(.*/)?__tests__/|implementations/[^/]+/(tests|interop)/')

# the files that use every test key listed, so that a gate that matches nothing fails: the verdicts'
# keys, and the interop service's credentials, its key set's among them
KEYS_USED = ('spec/vectors.json', 'spec/interop-service.json')

problems = []


def unique(pairs):
    keys = [key for key, _ in pairs]
    twice = sorted({key for key in keys if keys.count(key) > 1})

    if twice:
        raise ValueError(f'the key(s) {", ".join(twice)} more than once')

    return dict(pairs)


def load(path):
    with open(path, encoding='utf-8') as file:
        return json.load(file, object_pairs_hook=unique)


def report_and_exit():
    print(f'spec: {len(problems)} problem(s):', file=sys.stderr)

    for problem in problems:
        print(f'  {problem}', file=sys.stderr)

    sys.exit(1)


# ── Files judged by another release's schemas ───────────────────────────────────────────────────

# the members that repeat a document's version, which a release moves and its last one's schemas may
# pin: a refusal at one is none
VERSION_PLACES = {'/specVersion', '/debuggingVersion', '/transcodingVersion'}


def pointer(path):
    """A place as a JSON Pointer (RFC 6901): each step after a /, ~ written ~0 and / written ~1, and the
    whole file the empty pointer."""
    return ''.join('/' + str(step).replace('~', '~0').replace('/', '~1') for step in path)


def refused_by(folder, judged):
    """Judges each file by the schema of its name in folder under JSON Schema 2020-12, printing one line
    of JSON for each file refused, with the places of its refusals, and exits; exits 1 when a schema or a
    file cannot be judged, after a line for each cause."""
    causes, schemas = [], {}

    try:
        listed = sorted(name for name in os.listdir(folder) if name.endswith('.schema.json'))
    except OSError as error:
        listed = []
        causes.append(f'{folder}: {error.strerror}')

    for name in listed:
        path = f'{folder}/{name}'

        try:
            schema = load(path)
            Draft202012Validator.check_schema(schema)
            schemas[name] = Resource.from_contents(schema)
        except CannotDetermineSpecification:
            causes.append(f'{path}: names no dialect in its $schema')
        except Exception as error:
            causes.append(f'{path}: {str(error).splitlines()[0][:300]}')

    registry = Registry().with_resources(schemas.items())
    lines = []

    for path in judged:
        name = os.path.basename(path)
        name = (name[:-len('.json')] if name.endswith('.json') else name) + '.schema.json'

        if name not in schemas:
            if name not in listed:
                causes.append(f'{path}: no {name} in {folder}')
            continue

        try:
            document = load(path)
        except json.JSONDecodeError as error:
            causes.append(f'{path}: not JSON: {error}')
            continue
        except (OSError, ValueError) as error:
            causes.append(f'{path}: {str(error).splitlines()[0][:300]}')
            continue

        try:
            validator = Draft202012Validator(schemas[name].contents, registry=registry)
            places = sorted({pointer(error.absolute_path) for error in validator.iter_errors(document)}
                            - VERSION_PLACES)
        except Exception as error:
            causes.append(f'{path}: {str(error).splitlines()[0][:300]}')
            continue

        if places:
            lines.append(json.dumps({'file': path, 'places': places}))

    for cause in causes:
        print(f'refused-by: {cause}', file=sys.stderr)

    if causes:
        sys.exit(1)

    for line in lines:
        print(line)

    sys.exit(0)


if sys.argv[1:2] == ['--refused-by']:
    if len(sys.argv) < 4:
        print('usage: python spec/check.py --refused-by <schemas> <file>...', file=sys.stderr)
        sys.exit(2)

    refused_by(sys.argv[2], sys.argv[3:])


# ── Each file and its schema ────────────────────────────────────────────────────────────────────

files = {name[:-len('.json')] for name in os.listdir(SPEC) if name.endswith('.json')}
schema_names = {name[:-len('.schema.json')] for name in os.listdir(SCHEMAS) if name.endswith('.schema.json')}

for name in sorted(files - schema_names):
    problems.append(f'{name}.json has no schema in spec/schemas/')

for name in sorted(schema_names - files - SHARED):
    problems.append(f'schemas/{name}.schema.json describes no file of spec/')

schemas = {}
documents = {}

for name in sorted(schema_names):
    try:
        schemas[name] = load(os.path.join(SCHEMAS, f'{name}.schema.json'))
        Draft202012Validator.check_schema(schemas[name])
    except Exception as error:
        problems.append(f'schemas/{name}.schema.json: {str(error).splitlines()[0][:300]}')

for name in sorted(files):
    try:
        documents[name] = load(os.path.join(SPEC, f'{name}.json'))
    except ValueError as error:
        problems.append(f'{name}.json: {error}')

if problems:
    report_and_exit()

# each schema found by the name the others give it in their $ref
registry = Registry().with_resources(
    (f'{name}.schema.json', Resource.from_contents(schema)) for name, schema in schemas.items())

for name, document in documents.items():
    validator = Draft202012Validator(schemas[name], registry=registry)

    for error in sorted(validator.iter_errors(document), key=lambda error: list(error.absolute_path)):
        place = '/'.join(str(part) for part in error.absolute_path) or '(root)'
        problems.append(f'{name}.json at {place}: {error.message[:300]}')

# what follows reads the files as their schemas describe them
if problems:
    report_and_exit()

# ── One version, one name ───────────────────────────────────────────────────────────────────────

version = spec_version()
companion_version = debugging_version()
transcoding = transcoding_version()

# each file repeats the version of the document it belongs to, and each companion's files its own
for name, document in documents.items():
    key, stated, by = (('debuggingVersion', companion_version, 'debugging.md') if name in COMPANION
                       else ('transcodingVersion', transcoding, 'transcoding.md') if name in TRANSCODING
                       else ('specVersion', version, 'spec.md'))

    if key not in document:
        problems.append(f'{name}.json: no {key}, the version of {by}, which it belongs to')
    elif document[key] != stated:
        problems.append(f'{name}.json: {key} {document[key]}, where {by} states {stated}')


def fraction(number):
    raise ValueError(f'the number {number} has a fraction or an exponent, which a blueprint never writes')


def surrogates(value, place=''):
    # every place of a value whose string, a member's name or its value, holds a surrogate alone
    if isinstance(value, dict):
        for key, member in value.items():
            yield from surrogates(key, place)
            yield from surrogates(member, f'{place}/{key}' if place else key)
    elif isinstance(value, list):
        for index, item in enumerate(value):
            yield from surrogates(item, f'{place}/{index}' if place else str(index))
    elif isinstance(value, str) and any(0xD800 <= ord(character) <= 0xDFFF for character in value):
        yield place or '(root)'


def arrays(blueprint):
    # each array the form sorts, by its place, with the key that sorts it: files by path, messages by
    # full name, services by id, procedures by id, failures by code, a procedure's failures in their
    # codes' order, ranges ascending, names in their code points' order
    names = lambda name: name
    ranges = lambda span: (span['first'], span['last'])
    yield 'requires', blueprint['requires'], names
    if 'proto' in blueprint:
        yield 'proto/files', blueprint['proto']['files'], lambda file: file['path']
        yield 'proto/messages', blueprint['proto']['messages'], lambda message: message['fullName']
    yield 'reservedServices/ids', blueprint['reservedServices']['ids'], ranges
    yield 'reservedServices/names', blueprint['reservedServices']['names'], names
    yield 'services', blueprint['services'], lambda service: service['serviceId']
    for index, service in enumerate(blueprint['services']):
        codes = {failure['failureName']: failure['code'] for failure in service['failures']}
        place = f'services/{index}'
        yield f'{place}/failures', service['failures'], lambda failure: failure['code']
        yield f'{place}/reserved/procedureIds', service['reserved']['procedureIds'], ranges
        yield f'{place}/reserved/procedureNames', service['reserved']['procedureNames'], names
        yield f'{place}/reserved/failureCodes', service['reserved']['failureCodes'], ranges
        yield f'{place}/procedures', service['procedures'], lambda procedure: procedure['procedureId']
        for at, procedure in enumerate(service['procedures']):
            # a name its catalogue lacks is beadc check's; here it sorts last, by its name
            yield (f'{place}/procedures/{at}/failures', procedure['failures'],
                   lambda name, codes=codes: (codes.get(name, 65536), name))


def sort(blueprint):
    for _, array, key in arrays(blueprint):
        array.sort(key=key)


# a blueprint is written in its form, which writing its value again gives: RFC 8785's member order and
# string escapes, integers alone, its arrays in their order, two spaces, a final newline. Its names are
# ASCII, where Python's order of code points is UTF-16's
for name in BLUEPRINTS:
    path = os.path.join(SPEC, f'{name}.json')

    with open(path, encoding='utf-8', newline='') as file:
        written = file.read()

    try:
        json.loads(written, parse_float=fraction)
    except ValueError as error:
        problems.append(f'{name}.json: {error}')
        continue

    # ! I-JSON (RFC 7493 §2.1), which RFC 8785 takes as its input, admits no surrogate alone, and UTF-8
    # cannot write one: the form is never written for such a file
    alone = list(surrogates(documents[name]))

    for place in alone:
        problems.append(f'{name}.json at {place}: a surrogate alone, which I-JSON forbids (RFC 7493 §2.1)')

    if alone:
        continue

    unsorted = [place for place, array, key in arrays(documents[name]) if array != sorted(array, key=key)]

    if not WRITE_BLUEPRINTS:
        for place in unsorted:
            problems.append(f'{name}.json at {place}: out of its order; --write-blueprints sorts it')

    # the form from a sorted copy: what follows reads the value as the file holds it
    value = json.loads(json.dumps(documents[name]))
    sort(value)
    form = json.dumps(value, ensure_ascii=False, sort_keys=True, indent=2) + '\n'

    if WRITE_BLUEPRINTS and written != form:
        # ! encoded whole first, then written beside the file and moved over it: a failure never
        # shortens the author's file
        data = form.encode('utf-8')
        temporary = f'{path}.tmp'
        with open(temporary, 'wb') as file:
            file.write(data)
        os.replace(temporary, path)
        documents[name] = value
    elif written != form and not unsorted:
        lines = zip(written.split('\n'), form.split('\n'))
        line = next((number for number, (one, other) in enumerate(lines, 1) if one != other), None)
        where = 'its last line ends with no newline' if line is None else f'line {line} is off its form'
        problems.append(f'{name}.json: {where}; --write-blueprints writes it in its form')

# the interop service's prose is its blueprint's procedures, by name and in their order: what each
# admits where its admission is not none, and what it notifies where its kind is notifies
api = documents['interop-blueprint']['services'][0]['procedures']
prose = documents['interop-service']['procedures']

if [entry['procedureName'] for entry in prose] != [entry['procedureName'] for entry in api]:
    problems.append('interop-service.json: its procedures are not interop-blueprint.json\'s, by name and in '
                    'their order')

for entry, declared in zip(prose, api):
    if ('admits' in entry) != (declared['admission'] != 'none'):
        problems.append(f'interop-service.json: {entry["procedureName"]!r} states what it admits where its '
                        f'admission is none, or does not where it is not')

    if ('notifies' in entry) != (declared['procedureKind'] == 'notifies'):
        problems.append(f'interop-service.json: {entry["procedureName"]!r} states what it notifies where '
                        f'its kind is not notifies, or does not where it is')

# each code the interop service's prose names is a failure of its blueprint's catalogue, which the
# conversations' generator takes by its name: one its procedure lists, where a procedure names it
catalogue = {failure['code']: failure['failureName'] for failure in documents['interop-blueprint']['services'][0]['failures']}


def prose_of(value):
    """Every string of a value, its members' and its items' among them."""
    if isinstance(value, dict):
        return [text for member in value.values() for text in prose_of(member)]

    if isinstance(value, list):
        return [text for item in value for text in prose_of(item)]

    return [value] if isinstance(value, str) else []


for entry, declared in zip(prose, api):
    for code in re.findall(r'\bcode (\d+)', ' '.join(prose_of(entry))):
        if catalogue.get(int(code)) not in declared['failures']:
            problems.append(f'interop-service.json: {entry["procedureName"]!r} names code {code}, which is no failure '
                            f'of interop-blueprint.json\'s catalogue that {entry["procedureName"]} lists')

for code in re.findall(r'\bcode (\d+)', ' '.join(prose_of({key: value for key, value in documents['interop-service'].items()
                                                         if key not in ('procedures', '$comment')}))):
    if int(code) not in catalogue:
        problems.append(f'interop-service.json names code {code}, which is no failure of interop-blueprint.json\'s '
                        'catalogue')

# the rejection both sides' tests read of the ELSEWHERE verifier is the error its words settle with
elsewhere = documents['interop-service']['credentials'].get('elsewhere', {})
rejection = documents['interop-service']['verifiers']['elsewhere']['rejection']

if f'its error "{rejection}"' not in elsewhere.get('settles', ''):
    problems.append(f'interop-service.json: verifiers.elsewhere rejects with {rejection!r}, which is not the error '
                    'credentials.elsewhere.settles states')

# the command a conversation's listener calls is a procedure of the interop blueprint's, of kind command
commands = {entry['procedureName'] for entry in api if entry['procedureKind'] == 'command'}

for conversation in documents['conversations']['conversations']:
    if 'listener' in conversation and conversation['listener']['command'] not in commands:
        problems.append(f'conversations: {conversation["name"]!r} has its listener call '
                        f'{conversation["listener"]["command"]!r}, which is no command of interop-blueprint.json\'s')

vectors = documents['vectors']
groups = [group for group in vectors if group not in META]
named = {group: vectors[group] for group in groups}
named['conversations'] = documents['conversations']['conversations']
named['transports'] = documents['transports']['cases']
named['clocks'] = documents['clocks']['cases']
named['limits'] = documents['limits']['cases']
named['filters'] = documents['debug-filters']['filters']
named['sources'] = documents['debug-filters']['sources']
named['expositions'] = documents['metrics']['expositions']
named['exits'] = documents['metrics']['exits']
named['maximumProcedures'] = documents['metrics']['maximumProcedures']
named['records'] = documents['debug-records']['records']
# the codecs' payloads and values, reads being a group of vectors.json already; the identities' groups
named['payloads'] = documents['codecs']['payloads']
named['values'] = documents['codecs']['values']
named['names'] = documents['identities']['names']
named['ids'] = documents['identities']['ids']
named['folds'] = documents['identities']['folds']
named['procedureKinds'] = documents['identities']['procedureKinds']
# the validations' verdicts and details (0035)
named['verdicts'] = documents['validations']['verdicts']
named['details'] = documents['validations']['details']
# the transcoding's groups (0037)
for group in TRANSCODING_GROUPS:
    named[group] = documents['transcoding'][group.split('/')[1]]

for group, entries in named.items():
    seen = set()

    for entry in entries:
        # a transports' case is looked up by its transport and its name: a broker case plays over the
        # in-memory broker and over MQTT 5 under one name
        key = (entry['transport'], entry['name']) if group == 'transports' else entry['name']

        if key in seen:
            problems.append(f'{group}: two entries named {entry["name"]!r}')
        seen.add(key)

responses = set()

for response in documents['transports']['responses']:
    if response['name'] in responses:
        problems.append(f'transports: two responses named {response["name"]!r}')
    responses.add(response['name'])


def failures_in(value):
    """Every failure a case's steps expect, however deep they hold it."""
    if isinstance(value, dict):
        if isinstance(value.get('failure'), dict):
            yield value['failure']

        for member in value.values():
            yield from failures_in(member)
    elif isinstance(value, list):
        for item in value:
            yield from failures_in(item)


# a PROCEDURE_FAILED of the protocol's carries no detail (9.0): each case that expects one gives its
# empty detail, which every side compares
for group in ('conversations', 'transports', 'exits'):
    for entry in named[group]:
        for failure in failures_in(entry['steps']):
            if failure.get('code') == 64 and failure.get('scope') == 0 and failure.get('detail') != '':
                problems.append(f"{group}: {entry['name']!r} expects a PROCEDURE_FAILED of the protocol's with "
                                f"the detail {failure.get('detail')!r}, where 9.0 has it carry none: ''")

# an entry that crosses a row of the matrix is named by that row, between backticks, as a word of its
# own: a name found inside another word, or inside the row's title, names nothing
with open(SUPPORT, encoding='utf-8') as file:
    rows = [line for line in file.read().splitlines() if line.startswith('| ')]


# each row and name told once, however many entries cross it so
told = set()


def check_crossing(entry, crossings, *names):
    for crossed in crossings:
        row = next((line for line in rows if line.split('|')[1].strip() == crossed['row']), None)

        if row is None and crossed['row'] not in told:
            told.add(crossed['row'])
            problems.append(f'{entry} crosses the row {crossed["row"]!r}, which docs/support.md does not have')

        for name in names if row is not None else ():
            if f'`{name}`' not in row and (crossed['row'], name) not in told:
                told.add((crossed['row'], name))
                problems.append(f'{entry} crosses the row {crossed["row"]!r}, which does not name `{name}`')


for case in named['transports']:
    check_crossing(f'transports: {case["name"]!r}', case.get('differs', []), case['name'])

# a connect's targets, read and refused, name each row they cross, as the transports' cases do
for group in ('connectTargets', 'connectTargetRefusals'):
    for entry in named[group]:
        check_crossing(f'vectors: {group}, {entry["name"]!r},', entry.get('differs', []), entry['name'])

# the codecs' and the identities' entries name their file beside themselves, as the durations' inputs do
for whole in ('codecs', 'identities'):
    for group in WHOLE[whole]:
        for entry in named[group]:
            check_crossing(f'{whole}: {group}, {entry["name"]!r},', entry.get('differs', []), f'spec/{whole}.json',
                           entry['name'])

# the transcoding's exchanges name their file beside themselves, as the codecs' entries do
for entry in named['transcoding/exchanges']:
    check_crossing(f'transcoding: exchanges, {entry["name"]!r},', entry.get('differs', []), 'spec/transcoding.json',
                   entry['name'])

# the limits name every platform crossing, just as the durations do
limits = documents['limits']
limit_names = [entry['limit'] for entry in limits['ranges']]
expected_limits = ['bufferedBytesBudget', 'chunkBytes', 'maximumAnsweringCalls', 'maximumChunkRuns',
                   'maximumDetailBytes', 'maximumEnvelopeBytes', 'maximumPayloadBytes',
                   'maximumTransfers', 'windowBytes']
if limit_names != expected_limits:
    problems.append('limits: the ranges are not the nine limits in their validation order')
if limits['rules'] != ['chunkWithinEnvelope', 'windowOfTwoChunks', 'payloadWithinBudget']:
    problems.append('limits: the rules are not the three relations in their order')
# the builders that take a message bound, and the option each builder may be given beside its
# limits and the gauge whose ceiling each reads back
MESSAGE_BUILDERS = ('webSocketServer', 'webSocketClient')
BESIDE_OPTIONS = {'httpServer': 'maximumWaitingExchanges', 'httpClient': 'exchangeTimeout',
                  'webSocketServer': 'maximumConnections', 'webSocketClient': 'heartbeat',
                  'httpGateway': 'maximumExchanges'}
CEILING_GAUGES = {'httpServer': 'largestOutboxBytes', 'webSocketServer': 'largestUnsentBytes'}
for case in named['limits']:
    builder = case['builder']
    if 'names' in case and case['names'] not in (*limit_names, 'transferInactivityTimeout',
                                                 *(('maximumMessageBytes',) if builder in MESSAGE_BUILDERS else ())):
        problems.append(f'limits: {case["name"]!r} names no limit its builder judges')
    if 'rule' in case and case['rule'] not in (*limits['rules'], *(('jwtFloor',) if case.get('takesJwt') else ())):
        problems.append(f'limits: {case["name"]!r} names no rule its builder judges')
    if 'messageBytes' in case and builder not in MESSAGE_BUILDERS:
        problems.append(f'limits: {case["name"]!r} gives a message bound to {builder}, which takes none')
    for option in case.get('beside', {}):
        if BESIDE_OPTIONS.get(builder) != option:
            problems.append(f'limits: {case["name"]!r} gives {option} beside {builder}, which takes it not')
    for gauge in case.get('ceilings', {}):
        if CEILING_GAUGES.get(builder) != gauge or case['outcome'] != 'taken':
            problems.append(f'limits: {case["name"]!r} reads {gauge} back, which {builder} does not show taken')
    check_crossing(f'limits: {case["name"]!r}', case.get('differs', []), 'spec/limits.json', case['name'])

# the registry's ceilings name every platform crossing, as the limits do
for entry in named['maximumProcedures']:
    check_crossing(f'metrics: maximumProcedures, {entry["name"]!r},', entry.get('differs', []), 'spec/metrics.json',
                   entry['name'])

# ── The durations ───────────────────────────────────────────────────────────────────────────────

durations = documents['durations']
inputs = [entry['name'] for entry in durations['inputs']]
places = durations['places']

for twice in sorted({name for name in inputs if inputs.count(name) > 1}):
    problems.append(f'durations: two inputs named {twice!r}')

# a place is keyed by its id, which both harnesses' tables name
ids = [place['id'] for place in places]

for twice in sorted({each for each in ids if ids.count(each) > 1}):
    problems.append(f'durations: two places of the id {twice}')

for entry in durations['inputs']:
    check_crossing(f'durations: the input {entry["name"]!r}', entry.get('differs', []), 'spec/durations.json',
                   entry['name'])

for place in places:
    ways = [way['id'] for way in place['ways']]

    for twice in sorted({way for way in ways if ways.count(way) > 1}):
        problems.append(f'durations: {place["id"]} has two ways of the id {twice}')

    for way in place['ways']:
        check_crossing(f'durations: {place["id"]}, its way {way["id"]},', way.get('differs', []),
                       'spec/durations.json', place['id'], way['id'])

    if [outcome['input'] for outcome in place['outcomes']] != inputs:
        problems.append(f'durations: {place["id"]} has not one outcome for each input, in the inputs\' order')

    for outcome in place['outcomes']:
        check_crossing(f'durations: {place["id"]}, at {outcome["input"]!r},', outcome.get('differs', []),
                       'spec/durations.json', outcome['input'])

    # a place cites a unit only for what it observes of it: 1.4, which holds and refuses its durations,
    # the clause that says whether it may be without end, and the clause that states its default
    default = place.get('default')
    observed = {'1.4', place.get('neverClause', '1.4'), default['clause'] if default else '1.4'}

    if set(place['clauses']) != observed:
        problems.append(f'durations: {place["id"]} cites {", ".join(place["clauses"])}, where it observes '
                        f'{", ".join(sorted(observed))}: 1.4, its neverClause and its default\'s clause')

    # a default is read by building a way with nothing given, which a way that cannot leave its
    # duration out never is
    for way in default['ways'] if default else ():
        if way not in ways:
            problems.append(f'durations: {place["id"]} reads its default by the way {way}, which it does not have')
        elif any(other['id'] == way and other.get('required') for other in place['ways']):
            problems.append(f'durations: {place["id"]} reads its default by the way {way}, which cannot leave its '
                            'duration out')

# an advance follows a timer armed on the side's clock, since the last send, behind, expect or advance,
# so the timer it steps to is armed before the clock moves (0011)
# ! over a socket, an advance goes no further than the due its until named: what a timer fired leads
# to, on the platform's threads, reads the clock, which must not have run past it
for group in ('conversations', 'transports', 'exits'):
    for entry in named[group]:
        armed = None

        for number, step in enumerate(entry['steps'], 1):
            if 'advance' in step and armed is None:
                problems.append(f'{group}: {entry["name"]!r}, step {number}, advances with no timer armed since its '
                                'last send, behind, expect or advance: an until timer comes first')
            elif 'advance' in step and group == 'transports' and step['advance'] > armed:
                problems.append(f'{group}: {entry["name"]!r}, step {number}, advances {step["advance"]} ms, past the '
                                f'timer its until named, due in {armed}: an advance ends on that due at the latest')

            if 'until' in step and 'timer' in step['until']:
                armed = step['until']['timer']
            elif {'send', 'behind', 'expect', 'advance', 'publish', 'connect', 'transportSend'} & set(step):
                armed = None

# a wait runs on the real clock, so only an entry marked realTime holds one
for group, entries in (('transports', named['transports']), ('transcoding: exchanges', named['transcoding/exchanges'])):
    for entry in entries:
        for number, step in enumerate(entry['steps'], 1):
            if 'wait' in step and not entry.get('realTime'):
                problems.append(f'{group}: {entry["name"]!r}, step {number}, waits on the real clock, in an entry '
                                'not marked realTime')

# each expect of a status reads the next response on its exchange's socket, so none reads past the
# requests written on it; a behind writes on the socket of an exchange a send opened before it,
# BEHIND_BOUND octets at most, each value put in counted as PUT_IN, within what a host's socket takes;
# and on an exchange it wrote on, no expect is orLost or told null, which no response could be matched
# to, and an end comes once each request was answered.
# A send of body alone writes on an exchange a send with a head opened, exactly the rest of the body
# that head declared in its one content-length of digits, once for that head. An expect of 100 reads
# an interim response, which answers no request, so it does not count against the requests written,
# and its exchange reads a final status, orLost among them, or its end after it (RFC 9110 §15.2)
INTERIM = 100

for group, entries in (('transports', named['transports']), ('transcoding: exchanges', named['transcoding/exchanges'])):
    for entry in entries:
        steps = entry['steps']
        behind = {step['on'] for step in steps if 'behind' in step}
        written, read = {}, {}
        # per exchange, the length its last head declared, as its digits, what its send wrote of that body
        # and whether a send of body alone wrote the rest; and the step of a 100 no final status followed yet
        declared, rested, interim = {}, {}, {}

        for number, step in enumerate(steps, 1):
            on, where = step.get('on'), f'{group}: {entry["name"]!r}, step {number},'
            expectation = step.get('expect') if isinstance(step.get('expect'), dict) else {}
            sent = step.get('send') if isinstance(step.get('send'), dict) else {}

            if 'pong' in expectation and entry.get('transport') != 'websocket':
                problems.append(f'{where} expects a pong away from a WebSocket')

            if 'body' in sent and 'head' not in sent:
                octets = octets_of(sent['body'])

                if not written.get(on):
                    problems.append(f'{where} sends the rest of a body on {on!r}, which no send with a head opened '
                                    'before it')
                elif declared.get(on) is None:
                    problems.append(f'{where} sends the rest of a body on {on!r}, whose last head declares no one '
                                    'content-length of digits')
                elif rested.get(on):
                    problems.append(f'{where} sends the rest of a body on {on!r} a second time for the same head')
                elif str(declared[on][1] + octets) != declared[on][0]:
                    problems.append(f'{where} sends {octets} octets of a body on {on!r}, where its head declared '
                                    f'{declared[on][0]} and its send wrote {declared[on][1]}')

                rested[on] = True
            elif 'head' in sent:
                written[on] = written.get(on, 0) + 1
                lengths = [line.split(':', 1)[1].strip(' \t') for line in sent['head'].split('\r\n')[1:]
                           if line.lower().startswith('content-length:')]
                body = octets_of(sent.get('body', ''))
                # a content-length is 1*DIGIT, ASCII's digits alone (RFC 9110 §8.6), kept as its digits with
                # leading zeros aside and compared as text, never through int(), which refuses past 4,300
                declared[on] = ((lengths[0].lstrip('0') or '0', body)
                                if len(lengths) == 1 and re.fullmatch(r'[0-9]+', lengths[0]) else None)
                rested[on] = False
            elif 'behind' in step:
                octets = octets_written(step['behind'], put_in=PUT_IN)

                if not written.get(on):
                    problems.append(f'{where} writes behind {on!r}, which no send opened before it')
                if octets > BEHIND_BOUND:
                    problems.append(f'{where} writes {octets} octets behind {on!r}, each value put in counted as '
                                    f'{PUT_IN}, past {BEHIND_BOUND}')

                written[on] = written.get(on, 0) + len(step['behind'])
                declared[on] = None
            elif expectation.get('status') == INTERIM:
                interim.setdefault(on, number)
            elif 'status' in expectation:
                interim.pop(on, None)
                read[on] = read.get(on, 0) + 1

                if read[on] > written.get(on, 0):
                    problems.append(f'{where} reads a response on {on!r} past the {written.get(on, 0)} requests '
                                    'written on it')
                if on in behind and (expectation.get('orLost') or ('told' in expectation and expectation['told'] is None)):
                    problems.append(f'{where} expects on {on!r}, which a behind writes on, a response orLost or told '
                                    'null, which no response could be matched to')
            elif expectation.get('end'):
                interim.pop(on, None)

                if on in behind and read.get(on, 0) != written.get(on, 0):
                    problems.append(f'{where} reads the end of {on!r} once {read.get(on, 0)} of the '
                                    f'{written.get(on, 0)} requests written on it were answered')

        for on, number in interim.items():
            problems.append(f'{group}: {entry["name"]!r}, step {number}, reads a 100 on {on!r}, which no later '
                            'expect of a final status, orLost or end follows')

# reported reads what a WebSocket's or a broker's transport reported of its own; no player of a case
# over HTTP reads it
for case in named['transports']:
    for number, step in enumerate(case['steps'], 1):
        if case['transport'] == 'http' and 'reported' in step:
            problems.append(f'transports: {case["name"]!r}, step {number}, reads reported, which a case over HTTP '
                            'never does: a WebSocket\'s or a broker\'s transport reports of its own')

# a conversation that opens its connections names one, opened already, on every other step but those
# that move the server's clock, which are no connection's; one that opens none plays the one connection
# opened before its first step, and names none. An exit's are a conversation's, and what it counted,
# the server's whole registry, is no connection's either
for group in ('conversations', 'exits'):
    for conversation in named[group]:
        steps = conversation['steps']
        opened = set()

        for number, step in enumerate(steps, 1):
            if 'open' in step:
                opened.add(step['open'])
            elif {'until', 'advance', 'wall', 'counted'} & set(step):
                if 'on' in step:
                    problems.append(f'{group}: {conversation["name"]!r}, step {number}, names a connection, '
                                    'where it moves the server\'s clock')
            elif any('open' in other for other in steps) and step.get('on') not in opened:
                problems.append(f'{group}: {conversation["name"]!r}, step {number}, names no connection opened '
                                f'before it: {step.get("on")!r}')
            elif not any('open' in other for other in steps) and 'on' in step:
                problems.append(f'{group}: {conversation["name"]!r}, step {number}, names a connection, '
                                'where the conversation opens none')

# an exit counts once the server took a step, which settles before its player reads the exposition:
# an expect, a report, an advance or a close, never a send alone, which the server may not have read
for entry in named['exits']:
    steps = entry['steps']

    for number, step in enumerate(steps, 1):
        if 'counted' in step and (number == 1 or not {'expect', 'report', 'advance', 'close'} & set(steps[number - 2])):
            problems.append(f'exits: {entry["name"]!r}, step {number}, counts after no step the server takes: '
                            'an expect, a report, an advance or a close comes first')

    if not any('counted' in step for step in steps):
        problems.append(f'exits: {entry["name"]!r} counts nothing')

# a debug filter keeps, and a source's event names, fixtures the file has
fixtures = {'call': len(documents['debug-filters']['calls']), 'envelope': len(documents['debug-filters']['envelopes'])}

for entry in named['filters']:
    for listener, kept in entry.get('keeps', {}).items():
        if any(index >= fixtures[listener[:-1]] for index in kept):
            problems.append(f'filters: {entry["name"]!r} keeps a fixture of its {listener} the file does not have')

for entry in named['sources']:
    if any(step['event'] >= fixtures[entry['listener']] for step in entry['steps'] if 'event' in step):
        problems.append(f'sources: {entry["name"]!r} names a fixture of its {entry["listener"]}s the file does not have')

# ── The escaped name's payload, in its one conversation ─────────────────────────────────────────

# * the conversation of an escaped name proves a reader only while no other payload a side's process
# reads holds its shape: no entry of any conformance file but it names SILL, as text or as bytes. An
# entry is named by its name, or by its group and its place in it


def holders(value, where):
    if isinstance(value, dict):
        return {holder for each in value.values() for holder in holders(each, where)}

    if isinstance(value, list):
        return {holder for each in value for holder in holders(each, where)}

    if not isinstance(value, str):
        return set()

    digits = value.replace('|', ' ').replace(' ', '')
    decoded = bytes.fromhex(digits) if re.fullmatch(r'(?:[0-9A-Fa-f]{2})+', digits) else b''
    return {where} if SILL in value or SILL.encode('ascii') in decoded else set()


sill_holders = set()

for name, document in sorted(documents.items()):
    for key, entries in document.items():
        for index, entry in enumerate(entries if isinstance(entries, list) else [entries]):
            sill_holders |= holders(entry, (f'{name}.json', entry.get('name', f'{key}[{index}]')
                                            if isinstance(entry, dict) else f'{key}[{index}]'))

for file, entry in sorted(sill_holders - {('conversations.json', ESCAPED_NAME)}):
    problems.append(f'an entry of {file}, {entry}, holds {SILL}, which only conversations.json\'s '
                    f'{ESCAPED_NAME!r} may hold')

if ('conversations.json', ESCAPED_NAME) not in sill_holders:
    problems.append(f'conversations.json\'s {ESCAPED_NAME!r} no longer holds {SILL}, the mark of the payload it reads '
                    'on two connections')

# ── The spec's sections and the groups of vectors name each other ───────────────────────────────

with open(os.path.join(SPEC, 'spec.md'), encoding='utf-8') as file:
    text = file.read()

cited = set()

for line in re.findall(r'^_Vectors:.*$', text, re.MULTILINE):
    found = re.fullmatch(r'_Vectors: (.*)\._', line)

    if found is None:
        problems.append(f'spec.md: {line!r} is no citation of groups: "_Vectors: `a`, `b`._" on one line')
        continue

    for part in found.group(1).split(', '):
        group = re.fullmatch(r'`(\w+)`', part)

        # "every refusal" gathers the refusal groups, each of which a section names in full
        if group is not None:
            cited.add(group.group(1))
        elif part != 'every refusal':
            problems.append(f'spec.md: "{line}" names {part!r}, no group')

for line in re.findall(r'^_(?:Conversations|Transports|Durations|Limits|Identities|Codecs|Validations):.*$', text, re.MULTILINE):
    found = re.fullmatch(r'_(?:Conversations|Transports|Durations|Limits|Identities|Codecs|Validations): `spec/(\S+)\.json`\._', line)

    if found is None or found.group(1) not in documents:
        problems.append(f'spec.md: {line!r} names no file of spec/')

for group in sorted(cited - set(groups)):
    problems.append(f'spec.md names the group {group}, which vectors.json does not hold')

for group in sorted(set(groups) - cited):
    problems.append(f'vectors.json holds the group {group}, which no section of spec.md names')

# the companion names each of its files by a line of its own, as spec.md names its conversations
with open(os.path.join(SPEC, 'debugging.md'), encoding='utf-8') as file:
    companion = file.read()

companion_named = set()

for line in re.findall(r'^_(?:Debug filters|Metrics|Debug records):.*$', companion, re.MULTILINE):
    found = re.fullmatch(r'_(Debug filters|Metrics|Debug records): `spec/(\S+)\.json`\._', line)

    if found is None or COMPANION.get(found.group(2)) != found.group(1):
        problems.append(f'debugging.md: {line!r} names no file of the companion\'s in spec/')
    else:
        companion_named.add(found.group(2))

for name in sorted(set(COMPANION) - companion_named):
    problems.append(f'{name}.json is named by no "_{COMPANION[name]}:" line of debugging.md')

# the transcoding names its file by a line of its own, as the companion names each of its own
with open(os.path.join(SPEC, 'transcoding.md'), encoding='utf-8') as file:
    transcoding_text = file.read()

transcoding_named = set()

for line in re.findall(r'^_Transcoding:.*$', transcoding_text, re.MULTILINE):
    found = re.fullmatch(r'_(Transcoding): `spec/(\S+)\.json`\._', line)

    if found is None or TRANSCODING.get(found.group(2)) != found.group(1):
        problems.append(f'transcoding.md: {line!r} names no file of the transcoding' + "'" + 's in spec/')
    else:
        transcoding_named.add(found.group(2))

for name in sorted(set(TRANSCODING) - transcoding_named):
    problems.append(f'{name}.json is named by no "_{TRANSCODING[name]}:" line of transcoding.md')

# a .proto of spec/ holds the messages a file of entries reads, which the spec or the transcoding names,
# between backticks, as each names its files; and neither names one that spec/ does not hold
protos = {name for name in os.listdir(SPEC) if name.endswith('.proto')}
protos_named = {name for document_text in (text, transcoding_text)
                for name in re.findall(r'`spec/([\w-]+\.proto)`', document_text)}

for name in sorted(protos - protos_named):
    problems.append(f'spec/{name} is named by no line of spec.md or transcoding.md')

for name in sorted(protos_named - protos):
    problems.append(f'spec.md or transcoding.md names spec/{name}, which spec/ does not hold')

# the encodings section 17 states, each a clause of its own, "17.n. `name`:", are those the codecs'
# schema holds, and the codecs' entries play each of them
stated = re.findall(r'^17\.\d+\. `(\w+)`:', text, re.MULTILINE)
schema_encodings = schemas['codecs']['$defs']['encoding']['enum']
played = {entry['encoding'] for group in WHOLE['codecs'] for entry in named[group]}

if sorted(stated) != sorted(schema_encodings):
    problems.append(f'spec.md section 17 states the encodings {", ".join(stated)}, where the codecs\' schema holds '
                    f'{", ".join(schema_encodings)}')

for encoding in sorted(set(schema_encodings) - played):
    problems.append(f'codecs: no entry plays the encoding {encoding}')

# ── The units of each document, what plays each, and its ledger ──────────────────────────────────


def units_of(document):
    """The units of a document in their order, each with its text: unit 0, its front matter, every
    line before its first section; N.0, a section's lead, its heading and its lines outside every
    clause, the line naming its file among them, which a clause numbered N.0 takes into its own; each
    clause, N.M; each item of a clause's numbered list, N.M.K, and each row of its table, counted from
    1. A clause holds its paragraphs, its table's header and its blocks of code, an item its line and
    the lines indented under it, a row its line. A unit's text is its lines after its own number, a
    table's rule left out, since its width follows its widest cell, with white space folded."""
    units = {}
    clause = item = None
    items = rows = 0
    under_header = in_code = False

    def unit(key, kind):
        units[key] = {'kind': kind, 'lines': [], 'children': [], 'follows': False}
        return key

    lead = code_owner = unit('0', 'front')

    def clause_line(line):
        # a line of a clause's own text after its items or rows began is a sentence that follows them
        if units[clause]['children'] and line.strip():
            units[clause]['follows'] = True

        units[clause]['lines'].append(line)

    for line in document.splitlines():
        if line.startswith('```'):
            if not in_code:
                item = None
                code_owner = clause or lead

                if clause is not None and units[clause]['children']:
                    units[clause]['follows'] = True

            units[code_owner]['lines'].append(line)
            in_code = not in_code
        elif in_code:
            units[code_owner]['lines'].append(line)
        elif found := re.match(r'## (\d+)\. ', line):
            lead = unit(f'{found.group(1)}.0', 'lead')
            clause = item = None
            units[lead]['lines'].append('## ' + line[found.end():])
        elif line.startswith('#'):
            # the title, or a heading within a section, which its lead holds
            clause = item = None
            units[lead]['lines'].append(line)
        elif found := re.match(r'(\d+)\.(\d+)\. ', line):
            clause = f'{found.group(1)}.{found.group(2)}'

            if clause == lead:
                units[clause]['kind'] = 'clause'
            else:
                unit(clause, 'clause')

            item = None
            items = rows = 0
            under_header = False
            units[clause]['lines'].append(line[found.end():])
        elif clause is None:
            units[lead]['lines'].append(line)
        elif found := re.match(r'(\d+)\. ', line):
            items += 1
            item = unit(f'{clause}.{items}', 'item')
            units[clause]['children'].append(item)
            units[item]['lines'].append(line[found.end():])
        elif re.match(r'\|[\s|:-]+\|\s*$', line):
            under_header = True
            item = None
        elif line.startswith('|') and under_header:
            rows += 1
            row = unit(f'{clause}.{rows}', 'row')
            units[clause]['children'].append(row)
            units[row]['lines'].append(line)
            item = None
        elif item is not None and (line.startswith(' ') or not line.strip()):
            units[item]['lines'].append(line)
        else:
            item = None
            clause_line(line)

    for each in units.values():
        each['text'] = ' '.join(' '.join(each['lines']).split())

    return units


# each document's units, which the files that belong to it cite: a clause, an item or a row, never a
# front matter or a lead
units = {'spec': units_of(text), 'debugging': units_of(companion), 'transcoding': units_of(transcoding_text)}

# each companion names its own sections bare and spec.md's after that document's name (each one's
# 1.3), and every reference is read in its unit's text, its white space folded, so a reference a
# line or a list's indent cuts reads whole:
# - a bare "section N", or a bare number in parentheses, "(3.5)", names a unit of the companion;
# - one that names spec.md, "section N of `spec.md`", "`spec.md` section N", "`spec.md` N.M" or
#   "`spec.md`'s N.M", names a unit of spec.md.
# ! a number both documents hold passes, whichever it means: only a reader tells a collision
REFERENCE_NUMBER = r'\d+(?:\.\d+)*'
CLAUSE_NUMBER = r'\d+(?:\.\d+)+'
RECORD_NUMBER = re.compile(r'0\d{3}')
LISTED = r'(?:,| and|, and| or| to)'
# the steps, items or rows a reference names after its number: "section 11.7, item 3, of `spec.md`"
PARTS = r'(?:,? (?:steps?|items?|rows?) \d+(?:(?:,| and|, and) \d+)*)'
BARE_SECTION = re.compile(rf'\b[Ss]ections? ({REFERENCE_NUMBER}(?:{LISTED} {REFERENCE_NUMBER})*)')
BARE_COMPACT = re.compile(rf'\(({CLAUSE_NUMBER}(?:{LISTED} {CLAUSE_NUMBER})*){PARTS}?\)')
OF_SPEC = re.compile(rf"(?:'s)?{PARTS}?,? of `spec\.md`")
SPEC_BEFORE = re.compile(r"`spec\.md`(?:'s)? (?:sections? )?$")
OF_SPEC_REFERENCE = re.compile(rf'\b[Ss]ections? ({REFERENCE_NUMBER}(?:{LISTED} {REFERENCE_NUMBER})*){PARTS}?,? of `spec\.md`')
SPEC_REFERENCE = re.compile(rf"`spec\.md`(?:'s)? (?:(sections?) )?({REFERENCE_NUMBER}(?:{LISTED} {REFERENCE_NUMBER})*)")
# the tables whose lead names their sections spec.md's: their rows' bare numbers are spec.md's,
# and this document's own are written "section N"
SPEC_SCOPED = {'debugging': ('9.4.', '9.6.')}
# ! the forms neither companion writes, refused before a number wherever they stand: "spec 15.21",
# spec.md without its backticks, and a link to it
STRAY_SPEC_REFERENCE = re.compile(rf"(?:\bspec|(?<!`)\bspec\.md(?!`)|\[`spec\.md`\]\([^)]*\))(?:'s)? "
                                  rf"(?:sections? )?({REFERENCE_NUMBER})")
# a version, "0.19.0", names no section: no section of spec.md is numbered 0
VERSION_NUMBER = re.compile(r'0\.\d+(?:\.\d+)*')
# how each companion writes a section of spec.md, a whole one and a clause
SPEC_FORMS = {'debugging': ('`spec.md` section {}', '`spec.md` {}'),
              'transcoding': ('section {} of `spec.md`', 'section {} of `spec.md`')}


def unit_key(number):
    """A section's number as a unit's key: a whole section, N, is its lead, N.0."""
    return number if '.' in number else f'{number}.0'


for document in ('debugging', 'transcoding'):
    whole_form, clause_form = SPEC_FORMS[document]

    for key, each in units[document].items():
        folded = each['text']
        own = []

        for reference in BARE_SECTION.finditer(folded):
            if (not OF_SPEC.match(folded, reference.end())
                    and not SPEC_BEFORE.search(folded[max(0, reference.start() - 20):reference.start()])):
                own.append(reference)

        if not key.startswith(SPEC_SCOPED.get(document, ())):
            own.extend(BARE_COMPACT.finditer(folded))
        else:
            # * a row whose lead names its sections spec.md's: each bare number is one of spec.md's
            for reference in BARE_COMPACT.finditer(folded):
                for number in re.findall(REFERENCE_NUMBER, reference.group(1)):
                    if unit_key(number) not in units['spec']:
                        problems.append(f'{document}.md {key}: "{reference.group(0)}" names {number} of spec.md, '
                                        f'which spec.md does not have')

        for reference in own:
            for number in re.findall(REFERENCE_NUMBER, reference.group(1)):
                if unit_key(number) not in units[document]:
                    form = clause_form if '.' in number else whole_form
                    problems.append(f'{document}.md {key}: "{reference.group(0)}" names a section it does not '
                                    f'have; one of spec.md is written {form.format(number)}')

        # each companion keeps its own form: the other's, read the same, is refused
        for match in (SPEC_REFERENCE if document == 'transcoding' else OF_SPEC_REFERENCE).finditer(folded):
            problems.append(f'{document}.md {key}: "{match.group(0)}" is the form of the other companion; this one '
                            f'writes {clause_form.format("N")}')

        for match in STRAY_SPEC_REFERENCE.finditer(folded):
            if not VERSION_NUMBER.fullmatch(match.group(1)):
                problems.append(f'{document}.md {key}: "{match.group(0)}" is a form neither companion writes; '
                                f'this one writes {clause_form.format("N")}')

        qualified = [match.group(1) for match in OF_SPEC_REFERENCE.finditer(folded)]
        qualified += [match.group(2) for match in SPEC_REFERENCE.finditer(folded)]

        # a record's number among them, "(`spec.md` 15.18, 0025)", names no section
        for listed in qualified:
            for number in re.findall(REFERENCE_NUMBER, listed):
                if (not RECORD_NUMBER.fullmatch(number) and not VERSION_NUMBER.fullmatch(number)
                        and unit_key(number) not in units['spec']):
                    problems.append(f'{document}.md {key}: names {number} of spec.md, which spec.md does not have')


# spec.md names a companion's section after that companion's name, "`debugging.md` 9.3", or before
# it, "section 9.2 of `transcoding.md`": each is a unit that companion has
COMPANION_BEFORE = re.compile(rf"`(debugging|transcoding)\.md`(?:'s)? (?:sections? )?"
                              rf"({REFERENCE_NUMBER}(?:{LISTED} {REFERENCE_NUMBER})*)")
COMPANION_AFTER = re.compile(rf'\b[Ss]ections? ({REFERENCE_NUMBER}(?:{LISTED} {REFERENCE_NUMBER})*){PARTS}?,? '
                             rf'of `(debugging|transcoding)\.md`')

for key, each in units['spec'].items():
    folded = each['text']
    toward = [(match.group(1), match.group(2)) for match in COMPANION_BEFORE.finditer(folded)]
    toward += [(match.group(2), match.group(1)) for match in COMPANION_AFTER.finditer(folded)]

    for named_companion, listed in toward:
        for number in re.findall(REFERENCE_NUMBER, listed):
            if not RECORD_NUMBER.fullmatch(number) and unit_key(number) not in units[named_companion]:
                problems.append(f'spec.md {key}: names {number} of {named_companion}.md, which {named_companion}.md does not have')

citeable = {document: {key for key, each in found.items() if each['kind'] in ('clause', 'item', 'row')}
            for document, found in units.items()}
# what cites each unit, by its group and its name, or a place of durations by its id
citing = {document: {} for document in LEDGERS}

# the clock cases cite none: they hold the test clocks to one meaning of advance, which the spec does
# not state; each companion's groups cite its units, and every other group the spec's; a transcoding
# entry cites the spec's behind spec:, the core's step a gateway's client plays (0037)
for group, entries in named.items():
    own = ('debugging' if group in COMPANION_GROUPS else 'transcoding' if group in TRANSCODING_GROUPS
           else 'spec')

    for entry in entries if group != 'clocks' else ():
        for cited_unit in entry['clauses']:
            document, _, unit = cited_unit.rpartition(':')
            document = document or own

            if unit not in citeable.get(document, ()):
                problems.append(f'{group}: {entry["name"]!r} cites {cited_unit}, which {document}.md does not have')

            citing.setdefault(document, {}).setdefault(unit, []).append(f'{group} {entry["name"]!r}')

# a place cites the spec's units, and a gateway's the transcoding's behind transcoding: (0037)
for place in places:
    for cited_unit in place['clauses']:
        document, _, unit = cited_unit.rpartition(':')
        document = document or 'spec'

        if unit not in citeable.get(document, ()):
            problems.append(f'durations: {place["id"]} cites {cited_unit}, which {document}.md does not have')

        citing.setdefault(document, {}).setdefault(unit, []).append(f'durations {place["id"]}')


def digest(key, text):
    """The sha256 of a unit's text: the front matter's with its version's number folded out, which
    tools/check-versions.mjs holds and every release moves."""
    if key == '0':
        text = re.sub(r'\*\*Version: [^*]+\*\*', '**Version: x.y.z**', text)

    return hashlib.sha256(text.encode('utf-8')).hexdigest()


def key_words(key, text):
    """The BCP 14 key words a unit's text carries; the front matter's own sentence that names them is
    exempt by its place."""
    if key == '0':
        text = re.sub(r'The key words .*?\.(?= |$)', '', text, count=1)

    return sorted(set(KEY_WORDS.findall(text)))


def beside_a_declaration(lines, index):
    """Whether a line is a test's declaration, its title, or a comment beside one: on the line that
    declares a test or a group of them, on the title a call opened on the line before, or on the
    comments just above a declaration, its attributes between them."""
    if DECLARATION.search(lines[index]):
        return True

    if index > 0 and OPENED.search(lines[index - 1]):
        return True

    if not COMMENT.match(lines[index]):
        return False

    below = index + 1

    while below < len(lines) and (COMMENT.match(lines[below]) or ATTRIBUTE.match(lines[below])):
        below += 1

    return below < len(lines) and DECLARATION.search(lines[below]) is not None


# what a walk of a side's folder leaves out: what its builds write and its packages
BUILT = ('bin', 'obj', 'node_modules', 'target')


def tests_naming(folder, tests):
    """Where each unit is named by the tests under a folder, spec 15.10 or debugging 4.2, by its
    document and its number, in a test's title or a comment beside its declaration: each place a file
    and a line."""
    found = {}

    for directory, children, names in os.walk(os.path.join(ROOT, folder)):
        children[:] = [child for child in children if child not in BUILT]

        for name in sorted(names):
            path = os.path.relpath(os.path.join(directory, name), ROOT).replace(os.sep, '/')

            if not tests(path):
                continue

            with open(os.path.join(directory, name), encoding='utf-8') as file:
                lines = file.read().splitlines()

            for index, line in enumerate(lines):
                for match in NAMING.finditer(line):
                    if not beside_a_declaration(lines, index):
                        continue

                    for unit in re.findall(UNIT_NUMBER, match.group(2)):
                        found.setdefault((match.group(1), unit), []).append(f'{path}:{index + 1}')

    return found


# the tests of each side, and beadc's, by the units they name
naming = {side: tests_naming(folder, tests) for side, (folder, _, tests, *_) in SIDES.items()}
naming['beadc'] = tests_naming(*BUILDER_TESTS)


def plays(document, key, status):
    """What plays a unit, which a change of its text leaves to be looked at again."""
    if status == 'cited':
        return 'cited by ' + ', '.join(citing[document].get(key, []))

    if status == 'lead':
        children = units[document][key]['children']
        return (f'leading {", ".join(children)}, cited by ' +
                ', '.join(dict.fromkeys(label for child in children for label in citing[document].get(child, []))))

    if status == 'defines' and key == '0':
        return 'defining what every entry plays'

    if status == 'defines':
        section = key.split('.')[0]
        return (f'defining what section {section} states, cited by ' +
                ', '.join(dict.fromkeys(label for unit, labels in citing[document].items()
                                        if unit.split('.')[0] == section for label in labels)))

    if status in ('twins', 'builder'):
        sides = SIDES if status == 'twins' else ('beadc',)
        return 'named by ' + ', '.join(place for side in sides for place in naming[side].get((document, key), []))

    return f'nothing plays it: it is {status}'


def ledger_of(path, listing):
    """A ledger's units, each with its status and its hash."""
    kept = {}

    if not os.path.exists(path):
        return kept

    with open(path, encoding='utf-8') as file:
        for number, line in enumerate(file, 1):
            if not line.strip() or line.startswith('#'):
                continue

            parts = line.split()

            if len(parts) != 3 or not re.fullmatch(r'[0-9a-f]{64}', parts[2]):
                problems.append(f'{listing}, line {number}: {line.strip()!r} is no unit, its status and its hash')
            elif parts[0] in kept:
                problems.append(f'{listing} lists {parts[0]} twice')
            else:
                kept[parts[0]] = (parts[1], parts[2])

    return kept


owed = {document: [] for document in LEDGERS}
reasoned = {document: {} for document in LEDGERS}


def is_unit_ahead(side, document, key):
    """Whether a unit is ahead for a side: named by AHEAD, or of a document AHEAD holds whole."""
    return (document, key) in ahead(side, 'units') or document in ahead(side, 'documents')

for document in sorted(set(WRITE_UNITS or ()) - set(LEDGERS)):
    problems.append(f'--write-units names {", ".join(sorted(WRITE_UNITS[document]))} of {document}, which is no '
                    'document: debugging:4.2 is the companion\'s, 15.7 the spec\'s')

for document, (path, _, prefix) in LEDGERS.items():
    listing = os.path.basename(path)
    found = units[document]
    hashes = {key: digest(key, each['text']) for key, each in found.items()}
    kept = ledger_of(path, listing)

    # a unit renumbered: its text kept under a key whose own text it no longer is, which the ledger
    # follows to the new key alone, the number never being hashed
    stale = {}

    for key, (_, hashed) in kept.items():
        if hashes.get(key) != hashed:
            stale.setdefault(hashed, []).append(key)

    moved = [key for key in found if kept.get(key, (None, None))[1] != hashes[key]]
    # ! a text two units hold alike names neither: one key is followed only to one other
    renumbered = {key: stale[hashes[key]][0] for key in moved if len(stale.get(hashes[key], [])) == 1
                  and sum(hashes[other] == hashes[key] for other in moved) == 1}
    followed = set(renumbered.values())

    if WRITE_UNITS is not None:
        acknowledged = WRITE_UNITS.get(document, set())

        for key in sorted(acknowledged - set(found)):
            problems.append(f'--write-units names {prefix}{key}, which {document}.md does not have')

        written = {}

        for key in found:
            if key in kept and kept[key][1] == hashes[key]:
                written[key] = kept[key]
            elif key in renumbered:
                written[key] = (kept[renumbered[key]][0], hashes[key])
                print(f'{document}.md {renumbered[key]} is now {key}')
            elif key in kept and key not in followed:
                status = kept[key][0]
                written[key] = (status, hashes[key] if key in acknowledged else kept[key][1])

                if key in acknowledged:
                    print(f'{document}.md {key}: its text acknowledged, {plays(document, key, status)}')
            else:
                written[key] = ('?', hashes[key])
                print(f'{document}.md {key}: a unit {listing} did not list, ? until its author gives its status')

        for key in kept:
            if key not in found and key not in followed:
                print(f'{document}.md {key}: gone, and dropped from {listing}')

        with open(path, 'w', encoding='utf-8', newline='\n') as file:
            file.write(ledger_header(document) + ''.join(f'{key} {status} {hashed}\n'
                                                         for key, (status, hashed) in written.items()))

        kept, renumbered, followed = written, {}, set()

    if not kept:
        problems.append(f'{listing} is missing: python spec/check.py --write-units writes it')
        continue

    for key, each in found.items():
        if key in renumbered and key not in kept:
            problems.append(f'{document}.md {key}: {listing} keeps its text under {renumbered[key]}; --write-units '
                            'follows it to its new number')
            continue

        if key not in kept:
            problems.append(f'{document}.md {key}: {listing} does not list it; --write-units writes it, ? for its '
                            'status')
            continue

        status, hashed = kept[key]
        cited = key in citing[document]

        if status == '?':
            problems.append(f'{document}.md {key}: a new unit, ? in {listing}: cited, or a reason of '
                            f'{", ".join(REASONS)}')
        elif status == 'cited' and not cited:
            problems.append(f'{document}.md {key}: {listing} says an entry cites it, and none does: give the reason '
                            'none does')
        elif status != 'cited' and status not in REASONS:
            problems.append(f'{listing}: {key} is {status}, which is no status: cited, or a reason of '
                            f'{", ".join(REASONS)}')
        elif status != 'cited' and cited:
            problems.append(f'{document}.md {key}: an entry cites it, and {listing} gives it the reason {status}: '
                            'its status is cited')
        elif status != 'cited':
            reasoned[document][key] = status
            words = key_words(key, each['text'])

            if status == 'owed':
                owed[document].append(key)

            if status in ('lead', 'defines') and words:
                problems.append(f'{document}.md {key}: {status}, and it carries {", ".join(words)}, which a unit '
                                'that states no requirement of its own never does: cited, twins or owed')

            if status == 'lead' and not each['children']:
                problems.append(f'{document}.md {key}: lead, and it has no item or row to lead')

            if status == 'lead' and each['follows']:
                problems.append(f'{document}.md {key}: lead, and a sentence follows its last item or row, which none '
                                'of them holds: cited, twins or owed')

            for child in each['children'] if status == 'lead' else ():
                if child not in citing[document] and kept.get(child, ('?',))[0] not in REASONS[:-1]:
                    problems.append(f'{document}.md {key}: lead, and its {child} is neither cited nor held by a '
                                    'reason other than owed')

            sides = SIDES if status == 'twins' else ('beadc',) if status == 'builder' else ()

            for side in sides:
                if side in SIDES and is_unit_ahead(side, document, key):
                    continue

                if (document, key) not in naming[side]:
                    folder = SIDES[side][0] if side in SIDES else BUILDER_TESTS[0]
                    problems.append(f'{document}.md {key}: {status}, and no test of {side} names it: '
                                    f'"{document} {key}" in a test\'s title, or in a comment just above its '
                                    f'declaration, under {folder}')

            if status == 'open':
                state = re.search(r'\*\*Status: (.*?)\*\*', found['0']['text'])

                if state is None or not re.search(rf'(?<![\d.]){re.escape(key)}(?!\.?\d)', state.group(1)):
                    problems.append(f'{document}.md {key}: open, and the status line of {document}.md does not name '
                                    'it')

        if hashed != hashes[key] and key in renumbered:
            problems.append(f'{document}.md {key}: its text is the one {listing} keeps under {renumbered[key]}; '
                            '--write-units follows it to its new number')
        elif hashed != hashes[key] and key in followed:
            problems.append(f'{document}.md {key}: a unit {listing} does not list, the text it keeps under {key} '
                            'having moved to another number; --write-units follows that one, and writes this one ?')
        elif hashed != hashes[key]:
            problems.append(f'{document}.md {key}: its text moved since {listing} was written; '
                            f'{plays(document, key, status)}; --write-units {prefix}{key} acknowledges it')

    for key in kept:
        if key not in found and key not in followed:
            problems.append(f'{listing} lists {key}, which {document}.md does not have; --write-units drops it')

# ── The expositions read as 0.0.4, under the companion's families and bounds ────────────────────


def table_of(document, clause):
    """The rows of the first table under a clause of a document, each a list of its cells."""
    lines = document.splitlines()
    start = next(index for index, line in enumerate(lines) if line.startswith(f'{clause}. '))
    rows, seen_rule = [], False

    for line in lines[start + 1:]:
        if re.match(r'\d+\.\d+\. |#', line):
            break
        if re.match(r'\|[\s|:-]+\|\s*$', line):
            seen_rule = True
        elif line.startswith('|') and seen_rule:
            rows.append([cell.strip() for cell in line.strip()[1:-1].split(' | ')])
        elif seen_rule and not line.startswith('|'):
            break

    return rows


# each range is the Range column of its row of spec 12.2
limit_rows = table_of(text, '12.2')
for entry in limits['ranges']:
    index = int(entry['row'].rsplit('.', 1)[1]) - 1
    row = limit_rows[index] if index < len(limit_rows) else []
    expected = f"{entry['minimum']} to {entry['maximum']}"
    if len(row) != 4 or row[0].strip('`') != entry['limit'] or row[2].replace(',', '') != expected:
        problems.append(f"limits: {entry['limit']} differs from {entry['row']}'s range")

# ── The limits' first refusals, and the order each builder judges them in ──────────────────────

# each limit's default, read from 12.2's "By default" column; a duration's in milliseconds
LIMIT_DEFAULTS = {}
for row in limit_rows:
    if len(row) == 4:
        written = row[1].replace(',', '')
        LIMIT_DEFAULTS[row[0].strip('`')] = (int(written[:-2]) * 1000 if written.endswith(' s')
                                             else int(written) if written.isdigit() else None)
LIMIT_RANGES = {entry['limit']: (entry['minimum'], entry['maximum']) for entry in limits['ranges']}
# the builders that take 15.11's whole envelope, the HTTP facades among them
WHOLE_ENVELOPE_BUILDERS = ('wholeEnvelope', 'httpServer', 'httpClient')
# the builders whose own steps the order gate pins, each its own code
FACADE_BUILDERS = ('httpServer', 'httpClient', 'webSocketServer', 'webSocketClient', 'httpGateway')
# 1.4's longest duration, in milliseconds
LONGEST_DURATION = 2147483647
# the floor a side that takes or presents a JWT holds chunkBytes and maximumEnvelopeBytes to (12.2)
JWT_FLOOR = 1024
# section 1.2's largest count, which a gauge's ceiling stops at
LARGEST_COUNT = 2 ** 53 - 1


def is_whole(value):
    """Whether a value a case gives is a whole number: never a float, a bool, or a form JSON numbers
    cannot carry."""
    return isinstance(value, int) and not isinstance(value, bool)


def steps_of(case):
    """Every step a case's builder judges, in its order, each its kind, the name a refusal gives it and
    whether it fails: 15.11's for a whole envelope, the nine ranges, the three rules, the timeout by
    1.4, the floor with takesJwt, the message bound on a WebSocket builder, then the option beside."""
    given = case['given']
    held = {limit: given.get(limit, LIMIT_DEFAULTS.get(limit)) for limit in LIMIT_RANGES}
    steps = []

    if case['builder'] in WHOLE_ENVELOPE_BUILDERS:
        steps.append(('range', 'maximumTransfers', 'maximumTransfers' in given and given['maximumTransfers'] != 0))
        envelope = held['maximumEnvelopeBytes']
        minimum, maximum = LIMIT_RANGES['maximumEnvelopeBytes']
        steps.append(('range', 'maximumEnvelopeBytes', not is_whole(envelope) or not minimum <= envelope <= maximum))
        held.update(chunkBytes=envelope, windowBytes=2 * envelope if is_whole(envelope) else envelope,
                    maximumTransfers=0)

    for limit, (minimum, maximum) in LIMIT_RANGES.items():
        steps.append(('range', limit, not is_whole(held[limit]) or not minimum <= held[limit] <= maximum))

    whole = all(is_whole(value) for value in held.values())
    chunk, envelope, window = held['chunkBytes'], held['maximumEnvelopeBytes'], held['windowBytes']
    steps.append(('rule', 'chunkWithinEnvelope', whole and chunk > envelope))
    steps.append(('rule', 'windowOfTwoChunks', whole and window < 2 * chunk))
    steps.append(('rule', 'payloadWithinBudget', whole and held['maximumPayloadBytes'] > held['bufferedBytesBudget']))

    timeout = given.get('transferInactivityTimeout')
    steps.append(('timeout', 'transferInactivityTimeout',
                  timeout is not None and (not is_whole(timeout) or not 1 <= timeout <= LONGEST_DURATION)))

    if case.get('takesJwt'):
        steps.append(('floor', 'jwtFloor', whole and min(chunk, envelope) < JWT_FLOOR))

    if case['builder'] in MESSAGE_BUILDERS:
        bound = case.get('messageBytes')
        steps.append(('message', 'maximumMessageBytes',
                      bound is not None and (not is_whole(bound) or not is_whole(envelope)
                                             or not envelope <= bound <= limits['messageBytes']['maximum'])))

    for option, value in case.get('beside', {}).items():
        steps.append(('beside', option, value < 1))

    return steps, held


# each case's first refusal is the first step that fails; a taken case's ceilings are the formulas of
# 15.12's rows, the outbox twice the envelope, the unsent bytes the sum, up to 2⁵³ − 1
failed_steps = {}
for case in named['limits']:
    steps, held = steps_of(case)
    failed_steps[case['name']] = [(kind, name) for kind, name, fails in steps if fails]
    first = failed_steps[case['name']][0] if failed_steps[case['name']] else None
    answered = {'outcome': 'refused' if first else 'taken'}

    if first and first[0] == 'beside':
        problems.append(f'limits: {case["name"]!r} is refused by {first[1]}, given beside its limits, which never '
                        'refuses a case')
    elif first:
        answered['rule' if first[0] in ('rule', 'floor') else 'names'] = first[1]

    if {key: case[key] for key in ('outcome', 'names', 'rule') if key in case} != answered:
        problems.append(f'limits: {case["name"]!r} is {case["outcome"]} by {case.get("names") or case.get("rule")}, '
                        f'where 12.2\'s order gives {answered}')

    for gauge, value in case.get('ceilings', {}).items():
        unsent = (2 * held['maximumAnsweringCalls'] * held['chunkBytes'] + held['maximumTransfers'] * held['windowBytes']
                  + 2 * held['maximumEnvelopeBytes'])
        expected = min(2 * held['maximumEnvelopeBytes'] if gauge == 'largestOutboxBytes' else unsent, LARGEST_COUNT)
        if value != expected:
            problems.append(f'limits: {case["name"]!r} reads {gauge} back as {value}, where 15.12 gives {expected}')


def pins(cases, first, then):
    """Whether a case fails a step of the kind or name first and one of then, and is refused by the
    first: the pair it pins. A step matches by its kind or by its name."""
    return any(first in failed_steps[case['name']][0] and any(then in step for step in failed_steps[case['name']][1:])
               for case in cases if failed_steps[case['name']])


# the router's fourteen steps, and each facade's and the gateway's own: a range and the timeout before
# the first step of its tail, then each adjacent pair of it, with takesJwt and without it
ROUTER_STEPS = [*LIMIT_RANGES, *limits['rules'], 'transferInactivityTimeout', 'jwtFloor']
for side in SIDES:
    # what the side plays: every case its differs does not excuse
    played = [case for case in named['limits']
              if not any(crossed['language'] == side for crossed in case.get('differs', []))]
    routers = [case for case in played if case['builder'] == 'router']

    for first, then in zip(ROUTER_STEPS, ROUTER_STEPS[1:]):
        if not pins(routers, first, then):
            problems.append(f'limits: no router case {side} plays pins {first} before {then}')

    for builder in FACADE_BUILDERS:
        for takes_jwt in (False, True):
            tail = [*(('floor',) if takes_jwt else ()), *(('message',) if builder in MESSAGE_BUILDERS else ()),
                    'beside']
            cases = [case for case in played if case['builder'] == builder and bool(case.get('takesJwt')) == takes_jwt]
            pairs = [('range', tail[0]), ('timeout', tail[0]), *zip(tail, tail[1:])]

            for first, then in pairs:
                if not pins(cases, first, then):
                    problems.append(f'limits: no {builder} case{" with takesJwt" if takes_jwt else ""} {side} '
                                    f'plays pins {first} before {then}')

# every rule refuses a case, the floor among them
for rule in (*limits['rules'], 'jwtFloor'):
    if not any(case.get('rule') == rule for case in named['limits']):
        problems.append(f'limits: no case is refused by {rule}')

# the message bound's ceiling is 15.3's, and 12.2's largest envelope
message_maximum = limits['messageBytes']['maximum']
if f'up to {message_maximum:,}' not in units['spec'].get(limits['messageBytes']['clause'], {}).get('text', ''):
    problems.append(f"limits: the message bound's maximum, {message_maximum}, is not 15.3's")
if message_maximum != LIMIT_RANGES['maximumEnvelopeBytes'][1]:
    problems.append(f"limits: the message bound's maximum, {message_maximum}, is not 12.2's largest envelope")

# a conversation's limits hold each to its range
with open(os.path.join(SCHEMAS, 'conversations.schema.json'), encoding='utf-8') as file:
    conversation_limits = json.load(file)['$defs']['limits']['properties']
for limit, (minimum, maximum) in LIMIT_RANGES.items():
    held_range = conversation_limits.get(limit, {})
    if (held_range.get('minimum'), held_range.get('maximum')) != (minimum, maximum):
        problems.append(f"conversations.schema.json: its limits hold {limit} to "
                        f"{held_range.get('minimum')} to {held_range.get('maximum')}, where 12.2 gives {minimum} to "
                        f'{maximum}')


def canonical(microseconds):
    """OpenMetrics' canonical number for a bound in microseconds, as seconds: Go's %g of the float's
    shortest digits, with an exponent below 1e-4 or from 1e6, then .0 where it holds no point and no
    exponent."""
    if microseconds == 0:
        return '0.0'

    shortest = Decimal(repr(microseconds / 1_000_000)).normalize()
    _, digits, power = shortest.as_tuple()
    exponent = len(digits) + power - 1
    mantissa = ''.join(map(str, digits))

    if exponent < -4 or exponent >= 6:
        written = mantissa[0] + ('.' + mantissa[1:] if len(mantissa) > 1 else '') + \
            f'e{"-" if exponent < 0 else "+"}{abs(exponent):02d}'
    else:
        written = format(shortest, 'f')

    return written if '.' in written or 'e' in written else written + '.0'


# 11.3's table: each bound in microseconds and its le, +Inf last
bounds = []

for bound, le in table_of(companion, '11.3'):
    bounds.append((int(bound.replace(',', '')) if bound else None, le.strip('`')))

for bound, le in bounds:
    if bound is not None and le != canonical(bound):
        problems.append(f'debugging.md 11.3: the bound of {bound} µs is written {le}, where OpenMetrics\' canonical '
                        f'number for it is {canonical(bound)}')

rising = [bound for bound, _ in bounds[:-1]]

if len(bounds) != 19 or bounds[-1] != (None, '+Inf') or None in rising or rising != sorted(set(rising)):
    problems.append('debugging.md 11.3: its bounds are not 18 rising, then +Inf')

LE = [le for _, le in bounds]

# 8.1's table: each family, its type, its unit, its labels and its help
families = {row[0].strip('`'): (row[1], [label.strip('`') for label in row[3].split(', ')], row[4])
            for row in table_of(companion, '8.1')}
LABEL_ORDER = ['rpc_system_name', 'rpc_method', 'error_type', 'rpc_status_code', 'le']
# 8.4's codes that are an error of the side that answers with them, as its text lists them
listed = re.search(r'the ten codes that are one there are ([^.]*)\.', ' '.join(companion.split()))
SERVER_ERRORS = set(re.findall(r'`([A-Z_]+)`', listed.group(1))) if listed else set()

if len(SERVER_ERRORS) != 10:
    problems.append('debugging.md 8.4: it lists not the ten codes that are an error of the side that answers')

SAMPLE = re.compile(r'([a-z_]+)\{((?:[a-z_]+="(?:[^"\\\n]|\\[\\"n])*",?)*)\} (\S+)')
PAIR = re.compile(r'([a-z_]+)="((?:[^"\\\n]|\\[\\"n])*)"')
COUNT = re.compile(r'0|[1-9][0-9]*')
SUM = re.compile(r'(0|[1-9][0-9]*)(\.[0-9]{0,5}[1-9])?')


def error_of(role, labels):
    """The error_type 8.4 gives an end by its role, its method and its status: the status, where it is an
    error there, on a procedure's own series PROCEDURE_FAILED and error alone, and none otherwise."""
    status = labels.get('rpc_status_code')

    if role == 'client':
        return None if status == 'OK' else status

    faults = SERVER_ERRORS if labels.get('rpc_method') == '_OTHER' else {'PROCEDURE_FAILED'}
    return status if status == 'error' or status in faults else None


def sample_of(line, where):
    """A sample's family, its name, its labels, in their order, and its value, or None once told."""
    found = SAMPLE.fullmatch(line)

    if found is None:
        problems.append(f'{where}: {line!r} is no sample of 0.0.4, name{{labels}} value')
        return None

    name, labels, value = found.groups()
    pairs = PAIR.findall(labels)
    family = next((family for family in families if name == family or (families[family][0] == 'histogram' and name in (
        f'{family}_bucket', f'{family}_sum', f'{family}_count'))), None)

    if family is None:
        problems.append(f'{where}: {line!r} is of no family of debugging.md 8.1')
        return None

    keys = [key for key, _ in pairs]
    allowed = families[family][1] + (['le'] if name.endswith('_bucket') else [])
    # what 8.4 leaves out of an end that is no error; every other label of the family is written
    needed = set(allowed) - {'error_type'}

    if keys != [key for key in LABEL_ORDER if key in keys] or not needed <= set(keys) <= set(allowed):
        problems.append(f'{where}: {line!r} holds its labels out of 12.4\'s order, or labels its family has not')
    elif 'rpc_status_code' in allowed and dict(pairs).get('error_type') != error_of(
            'client' if '_client_' in family else 'server', dict(pairs)):
        problems.append(f'{where}: {line!r} holds an error_type its rpc_status_code does not give its role (8.4)')
    elif name.endswith('_bucket') and dict(pairs)['le'] not in LE:
        problems.append(f'{where}: {line!r} has a le none of debugging.md 11.3\'s constants')
    elif not (SUM if name.endswith('_sum') else COUNT).fullmatch(value):
        problems.append(f'{where}: {line!r} writes its value as 12.5 does not')

    return family, name, dict(pairs), value


# the exposition's own gauge (8.1), and a value as 12.5 writes an application's
LEFT_OUT = 'bead_exposition_samples_left_out'
VALUE = re.compile(r'NaN|[+-]Inf|0|-?(?:[1-9][0-9]*(?:\.[0-9]*[1-9])?|0\.[0-9]*[1-9])(?:e[+-][1-9][0-9]*)?')


def own_series_of(line, where, family):
    """The series of a line whose labels are its family's own, in the order they are declared: an
    application's, or the exposition's own gauge."""
    name, kind, labels = family
    pairs = ','.join(rf'{label}="(?:[^"\\\n]|\\[\\"n])*"' for label in labels)
    found = re.fullmatch(rf'({name}{chr(92) + "{" + pairs + chr(92) + "}" if labels else ""}) (\S+)', line)

    if found is None or VALUE.fullmatch(found.group(2)) is None:
        problems.append(f'{where}: {line!r} is not {name}, its labels {labels} and a value 12.5 writes')
        return line

    if kind == 'counter' and found.group(2).startswith(('NaN', '-')):
        problems.append(f'{where}: {line!r} is a counter\'s, NaN or under 0 (12.9)')

    return found.group(1)


def check_exposition(lines, where, own=()):
    """An exposition read as 0.0.4: its families in the order of their names, each one group under the
    companion's help and type, or those the application declared it with, and holding a series; each histogram's buckets rising to +Inf under the
    companion's bounds, then its _sum and its _count, their last, its handled count's; one of a call ended
    with no result written once it counted (7.5); no started count below its calls that ended."""
    written, index = [], 0
    histograms, handled, started = {}, {}, {}
    declared = {each['name']: each for each in own if 'refused' not in each}
    known = {**families, **{name: (each['as'], each.get('labelNames', []), each['help'].replace('\\', '\\\\').replace('\n', '\\n'))
                            for name, each in declared.items()}}

    while index < len(lines):
        found = re.fullmatch(r'# HELP (\S+) (.*)', lines[index])

        if found is None or index + 1 >= len(lines) or lines[index + 1] != f'# TYPE {found.group(1)} ' \
                f'{known.get(found.group(1), ("?",))[0]}' or found.group(1) not in known:
            problems.append(f'{where}: line {index + 1} opens no family of debugging.md 8.1, nor of the application\'s, with its '
                            '# HELP and its # TYPE')
            return

        family = found.group(1)
        written.append(family)

        if found.group(2) != known[family][2]:
            problems.append(f'{where}: {family}\'s help is not the one it is declared with')

        index += 2

        # a family that holds no series is not written (12.2)
        if index >= len(lines) or lines[index].startswith('#'):
            problems.append(f'{where}: {family} is written with no series')

        if family in declared or family == LEFT_OUT:
            series = []

            while index < len(lines) and not lines[index].startswith('#'):
                series.append(own_series_of(lines[index], where, (family, *known[family][:2])))
                index += 1

            if len(set(series)) != len(series):
                problems.append(f'{where}: {family} writes one series twice (12.9)')

            continue

        while index < len(lines) and not lines[index].startswith('#'):
            sample = sample_of(lines[index], where)
            index += 1

            if sample is None or sample[0] != family:
                if sample is not None:
                    problems.append(f'{where}: {lines[index - 1]!r} is not of {family}, the family it is written in')
                continue

            _, name, labels, value = sample
            called = ('client' if '_client_' in family else 'server', labels['rpc_method'])
            series = (*called, labels.get('error_type'), labels.get('rpc_status_code'))

            if name.endswith('_bucket'):
                histograms.setdefault(series, {'le': [], 'buckets': []})
                histograms[series]['le'].append(labels['le'])
                histograms[series]['buckets'].append(int(value))
            elif name.endswith('_count'):
                histograms.setdefault(series, {'le': [], 'buckets': []})['count'] = int(value)
            elif family.endswith('_call_handled_total'):
                handled[series] = int(value)
            elif family.endswith('_call_started_total'):
                started[called] = int(value)

    if written != sorted(set(written)):
        problems.append(f'{where}: its families are not each one group, in the order of their names')

    for series, histogram in histograms.items():
        if histogram['le'] != LE or histogram['buckets'] != sorted(histogram['buckets']) \
                or histogram.get('count') != histogram['buckets'][-1]:
            problems.append(f'{where}: {series[0]}\'s {series[1:]} has not its 19 buckets rising to +Inf, its _count '
                            'their last')
        elif histogram['count'] == 0 and series[2:] != (None, 'OK'):
            problems.append(f'{where}: {series[0]}\'s {series[1:]} is written before it counts (7.5)')

    for series, count in handled.items():
        if count != histograms.get(series, {}).get('count', 0):
            problems.append(f'{where}: {series[0]}\'s {series[1:]} handled {count}, which is not its histogram\'s _count (11.2)')

    for called, count in started.items():
        ended = sum(count for series, count in handled.items() if series[:2] == called)

        if count < ended:
            problems.append(f'{where}: {called[0]}\'s {called[1]} started {count}, below the {ended} that ended')


for entry in named['expositions']:
    check_exposition(entry['exposition'], f'expositions: {entry["name"]!r}', entry.get('families', []))

for entry in named['exits']:
    for number, step in enumerate(entry['steps'], 1):
        for line in step.get('counted', ()):
            sample_of(line, f'exits: {entry["name"]!r}, step {number}')

# ── The spec and its companions name no language ────────────────────────────────────────────────

# a normative text states the rule, not each implementation's form (RFC 2119 §6, WHATWG Infra §2,
# 0004): the spec and its companions name a member once, in its platform's form or case, and no
# language, each side's own type left to docs/support.md
SIDE_NAME = re.compile(r'(?<![\w#])(?:TypeScript|C#|Rust)(?![\w#])')

# two backticked names side by side, `a`, `A`, `a` or `A`, `a` and `A`, a call's arguments aside
NAME = r'`([A-Za-z_][A-Za-z0-9_:<>]*)(?:\([^`]*\))?`'
PAIR = re.compile(rf'{NAME}(?:,|,? or|,? and) (?={NAME})')

# a cell of tools/names.tsv, read as tools/check-names.mjs reads it: names split at ', ', each
# `name [kind]`
NAMES_CELL = re.compile(r'^(\S+) \[([a-z ]+)\]$')


def name_key(name):
    """A name's key under tools/check-names.mjs's case rules: a Rust path by its last segment, a C#
    arity and an interface's I dropped, its underscores and its case, and a trailing Error,
    Exception or Async, one member's three forms keying alike."""
    name = re.sub(r'<,*>$', '', name.split('::')[-1])
    name = re.sub(r'^I(?=[A-Z])', '', name).replace('_', '').lower()
    return re.sub(r'(?<=.)(?:error|exception|async)$', '', name)


def side_types():
    """Each name tools/names.tsv holds in a side's cell of a row whose names are not one under the
    case rules, its concept and its class beside it: a side's own form, or one rendered from
    another's."""
    types = {}

    with open(os.path.join(ROOT, 'tools', 'names.tsv'), encoding='utf-8') as file:
        for row in file.read().splitlines():
            if row.startswith('#') or not row.strip():
                continue

            concept, *cells, row_class = row.split('\t')

            if row_class == 'same':
                continue

            for cell in cells:
                for part in cell.split(', ') if cell != '-' else ():
                    found = NAMES_CELL.match(part)
                    types[found.group(1) if found else part] = f'{concept}, {row_class.split(" (")[0]}'

    return types


def languages_named(text, types):
    """Where a document names a language: each paragraph read with its white space folded, so a name
    across a line break is read whole, and each finding at the line its name starts on: a side's
    name, a member in two sides' forms side by side, or a side's type of tools/names.tsv."""
    findings = []
    lines = text.splitlines()
    index = 0

    while index < len(lines):
        if not lines[index].strip():
            index += 1
            continue

        starts, words = [], []

        while index < len(lines) and lines[index].strip():
            starts.append((sum(len(word) + 1 for word in words), index + 1))
            words.append(' '.join(lines[index].split()))
            index += 1

        folded = ' '.join(words)

        def line_at(offset):
            return max(line for start, line in starts if start <= offset)

        for found in SIDE_NAME.finditer(folded):
            findings.append((line_at(found.start()), f'names {found.group(0)}, a language'))

        for found in PAIR.finditer(folded):
            first, second = found.group(1), found.group(2)

            # a side's form moves the first letter's case, an underscore, an interface's I or an
            # error's suffix: two names apart only in a later letter's case, `getHTTPStatus` and
            # `getHttpStatus`, are one form, as spec.md section 16.6 sets them side by side
            inner = first[0] == second[0] and first.lower() == second.lower()

            if not inner and name_key(first) == name_key(second):
                findings.append((line_at(found.start()), f'names `{first}` and `{second}`, one member in two '
                                 'sides\' forms'))

        for found in re.finditer(r'`([^`]+)`', folded):
            name = re.sub(r'\(.*\)$', '', found.group(1))

            if name in types:
                findings.append((line_at(found.start()), f'names `{name}`, a side\'s own form in tools/names.tsv '
                                 f'({types[name]})'))

    return sorted(set(findings))


named_types = side_types()

for _, document, _ in LEDGERS.values():
    with open(os.path.join(ROOT, document), encoding='utf-8') as file:
        for line, finding in languages_named(file.read(), named_types):
            problems.append(f'{document}:{line}: {finding}: the spec and its companions state a rule once, a '
                            'member in its platform\'s form or case, and name no language; each side\'s type is '
                            'docs/support.md\'s (0004)')

# ── The published test keys stay in spec/ and the tests ─────────────────────────────────────────


def thumbprint(jwk):
    """A JWK's thumbprint (RFC 7638): SHA-256 over its required members, in their order, no space."""
    required = ('crv', 'kty', 'x', 'y') if jwk['kty'] == 'EC' else ('k', 'kty')
    canonical = json.dumps({name: jwk[name] for name in required}, separators=(',', ':')).encode('ascii')
    return base64.urlsafe_b64encode(hashlib.sha256(canonical).digest()).rstrip(b'=').decode('ascii')


needles = {name: {**{member: jwk[member] for member in ('k', 'd', 'x', 'y') if member in jwk}, 'thumbprint': thumbprint(jwk)}
           for name, jwk in TEST_KEYS.items()}
tracked = [path for path in subprocess.run(['git', 'ls-files', '-z'], cwd=ROOT, capture_output=True,
                                           check=True).stdout.decode('utf-8').split('\0') if path]
used = set()

for path in tracked:
    if not os.path.isfile(os.path.join(ROOT, path)):
        continue

    with open(os.path.join(ROOT, path), 'rb') as file:
        content = file.read()

    for name, members in needles.items():
        for member, value in members.items():
            if value.encode('ascii') not in content:
                continue

            if path in KEYS_USED:
                used.add(name)
            elif not TESTS.match(path):
                problems.append(f'{path}: names {name}, a published test key, by its {member}: only spec/, the tests and the '
                                'interop service name one')

for name in sorted(set(TEST_KEYS) - used):
    problems.append(f'neither {" nor ".join(KEYS_USED)} uses {name}: the test keys\' gate would match nothing of it')

# the test PKI's keys stay in spec/ and the tests as the JWT verdicts' do, each key's file holding its
# own line, read from the folder, so that a gate matching nothing fails before the key is committed
pki_keys = sorted(name[:-len('.key')] for name in os.listdir(PKI) if name.endswith('.key')) if os.path.isdir(PKI) else []

for name in sorted(set(pki_keys) ^ set(TEST_PKI_KEYS)):
    problems.append(f'spec/pki/{name}.key is a key TEST_PKI_KEYS does not name: the gate holds every key of the test PKI'
                    if name in pki_keys else f'TEST_PKI_KEYS names {name}, and spec/pki/{name}.key is missing')

for name, line in TEST_PKI_KEYS.items():
    if name not in pki_keys:
        continue

    with open(os.path.join(PKI, f'{name}.key'), 'rb') as file:
        if line.encode('ascii') not in file.read().splitlines():
            problems.append(f'spec/pki/{name}.key does not hold its line of TEST_PKI_KEYS: the test PKI\'s gate would '
                            'match nothing of it; a renewed PKI moves its line')

for path in tracked:
    if TESTS.match(path) or not os.path.isfile(os.path.join(ROOT, path)):
        continue

    with open(os.path.join(ROOT, path), 'rb') as file:
        content = file.read()

    for name, line in TEST_PKI_KEYS.items():
        if line.encode('ascii') in content:
            problems.append(f'{path}: names spec/pki/{name}.key, a key of the test PKI: only spec/, the tests and the '
                            'interop service name one')

# ── What each implementation's tests read ───────────────────────────────────────────────────────

# ── What each side does not play yet ────────────────────────────────────────────────────────────

# each row of AHEAD names only what the files, the documents and the durations hold, and is a row of
# docs/support.md's differences, of kind open, whose cell for its side says it is ahead
encodings = set(schemas['codecs']['$defs']['encoding']['enum'])
owners = {place['id'].split('.')[0] for place in places}
place_ways = {(place['id'], way['id']) for place in places for way in place['ways']}
transports_of = {case['transport'] for case in named['transports']}


def differences_table():
    """The matrix's differences, each row by its title, with its cells by their column's heading."""
    with open(SUPPORT, encoding='utf-8') as file:
        lines = file.read().splitlines()

    start = lines.index('## Differences') if '## Differences' in lines else len(lines)
    header, table = None, {}

    for line in lines[start + 1:]:
        if line.startswith('#'):
            break

        if not line.startswith('| ') or set(line) <= set('|- '):
            continue

        # ! a pipe a cell escapes, `\|`, splits no cell
        cells = [cell.strip() for cell in re.split(r'(?<!\\)\|', line)[1:-1]]

        if header is None:
            header = cells
        else:
            # ! a row short of a cell would zip silently, its last column read as empty
            if len(cells) != len(header):
                problems.append(f'docs/support.md\'s differences: the row {cells[0]!r} has {len(cells)} cells, '
                                f'where its header has {len(header)}')

            table[cells[0]] = dict(zip(header, cells))

    return table


differences = differences_table()

for side, its_rows in AHEAD.items():
    if side not in SIDES:
        problems.append(f'AHEAD holds {side}, which is no side of SIDES')

    for row, parts in its_rows.items():
        where = f'AHEAD, {side}, {row!r}'
        known = {
            'transports': lambda part: part in transports_of,
            'groups': lambda part: part in named,
            'files': lambda part: part in WHOLE,
            'encodings': lambda part: part in encodings,
            'units': lambda part: part[1] in units.get(part[0], {}),
            'documents': lambda part: part in LEDGERS,
            'places': lambda part: part in owners,
            'ways': lambda part: part in place_ways,
        }

        for part in sorted(set(parts) - set(AHEAD_PARTS)):
            problems.append(f'{where}: holds {part}, which is no part AHEAD knows: {", ".join(AHEAD_PARTS)}')

        for kind, its_parts in parts.items():
            for part in its_parts if kind in known else ():
                if not known[kind](part):
                    problems.append(f'{where}: holds the {kind[:-1]} {part}, which the files and documents do not')

        difference = differences.get(row)

        if difference is None:
            problems.append(f'{where}: docs/support.md\'s differences have no row {row!r}, of kind open')
        elif difference.get('Kind') != 'open':
            problems.append(f'{where}: the row of docs/support.md is of kind {difference.get("Kind")}, where a part '
                            'ahead is open')
        elif not difference.get(side, '').startswith('ahead'):
            problems.append(f'{where}: the row\'s cell for {side} in docs/support.md does not say it is ahead')


def is_ahead(side, group, entry):
    """Whether an entry of a group is ahead for a side: its group, its file, its transport or its
    encoding."""
    if group in ahead(side, 'groups') or any(group in WHOLE[whole] for whole in ahead(side, 'files')):
        return True

    if group == 'transports':
        return entry['transport'] in ahead(side, 'transports')

    if group in WHOLE['codecs']:
        return entry['encoding'] in ahead(side, 'encodings')

    return False


def is_excused(side, entry):
    """Whether a differs of an entry excuses a side from it."""
    return any(crossed['language'] == side for crossed in entry.get('differs', []))


def groups_ahead(side):
    """The groups a side plays no entry of, each entry being ahead."""
    return {group for group, entries in named.items() if entries and all(is_ahead(side, group, entry)
                                                                          for entry in entries)}


def places_ahead(side):
    """The ids of the durations' places a side plays not yet, by their owner."""
    return {place['id'] for place in places if place['id'].split('.')[0] in ahead(side, 'places')}


# ── What each implementation's tests read ───────────────────────────────────────────────────────

read = {}

for side, (folder, language, tests, group_pattern, file_pattern) in SIDES.items():
    sources = ''

    for directory, children, names in os.walk(os.path.join(ROOT, folder)):
        children[:] = [child for child in children if child not in BUILT]

        for name in sorted(names):
            if tests(os.path.relpath(os.path.join(directory, name), ROOT).replace(os.sep, '/')):
                with open(os.path.join(directory, name), encoding='utf-8') as file:
                    sources += file.read() + '\n'

    if not sources:
        problems.append(f'{side}: no test file under {folder}')

    read[side] = set(re.findall(group_pattern, sources))
    unplayed = groups_ahead(side)

    # a file read whole reads each of its groups, but where a group of it is ahead for the side, which
    # names each group it reads; a file wholly ahead the side reads not
    for whole, its_groups in WHOLE.items():
        if not re.search(file_pattern.format(whole), sources):
            continue

        if set(its_groups) <= unplayed:
            problems.append(f'{side}: its tests read {whole}.json, which AHEAD holds ahead: take it out of AHEAD')
        elif not set(its_groups) & unplayed:
            read[side] |= set(its_groups)

    for group in sorted(read[side] - set(named)):
        problems.append(f'{side}: its tests read a group, {group}, which vectors.json does not hold')

    for group in sorted(read[side] & unplayed):
        problems.append(f'{side}: its tests read {group}, which AHEAD holds ahead: take it out of AHEAD')

    for document, key in sorted(naming[side]):
        if is_unit_ahead(side, document, key):
            problems.append(f'{side} names {document} {key}, which AHEAD holds ahead: take it out of AHEAD')

    unread = set(named) - read[side] - unplayed

    for whole, its_groups in WHOLE.items():
        if set(its_groups) <= unread:
            problems.append(f'{side}: its tests read no {whole}')
            unread -= set(its_groups)

    for group in sorted(unread):
        problems.append(f'{side}: its tests read no {group}')

    for limit_harness in LIMITS_HARNESSES[side]:
        limit_path = os.path.join(ROOT, limit_harness)
        if not os.path.isfile(limit_path):
            problems.append(f'{side}: its limits harness, {limit_harness}, is missing')
        else:
            with open(limit_path, encoding='utf-8') as file:
                if not re.search(file_pattern.format('limits'), file.read()):
                    problems.append(f'{side}: {limit_harness} does not read limits.json')

    # the durations, read by one helper alone and played by one harness, which names every place
    harness, helper = DURATIONS_HARNESSES[side]
    pattern = file_pattern.format('durations')
    # the language's own files, never a project's
    for directory, children, names in os.walk(os.path.join(ROOT, folder)):
        children[:] = [child for child in children if child not in BUILT]

        for name in sorted(names):
            path = os.path.relpath(os.path.join(directory, name), ROOT).replace(os.sep, '/')

            if name.endswith(language) and path != helper:
                with open(os.path.join(directory, name), encoding='utf-8') as file:
                    if re.search(pattern, file.read()):
                        problems.append(f'{side}: {path} reads durations.json, which its helper, {helper}, alone '
                                        'reads')

    if not os.path.isfile(os.path.join(ROOT, helper)):
        problems.append(f'{side}: its tests read no durations: {helper}, the helper that reads them, is missing')
    else:
        with open(os.path.join(ROOT, helper), encoding='utf-8') as file:
            if not re.search(pattern, file.read()):
                problems.append(f'{side}: {helper} does not read durations.json')

    if not os.path.isfile(os.path.join(ROOT, harness)):
        problems.append(f'{side}: its tests play no durations: {harness}, the harness, is missing')
    else:
        with open(os.path.join(ROOT, harness), encoding='utf-8') as file:
            played = file.read()

        for place in places:
            named_there = f"'{place['id']}'" in played or f'"{place["id"]}"' in played

            if place['id'] in places_ahead(side) and named_there:
                problems.append(f'{side}: its harness, {harness}, plays {place["id"]}, which AHEAD holds ahead: take '
                                'it out of AHEAD')
            elif place['id'] not in places_ahead(side) and not named_there:
                problems.append(f'{side}: its harness, {harness}, plays no {place["id"]}')

# ── The durations' members, ahead ───────────────────────────────────────────────────────────────

# tools/durations.tsv names the member of each side's surface that takes each place by each way, or the
# row that holds it ahead, which AHEAD owns: a cell is `- ahead: <title>` exactly where AHEAD holds the
# place or the way for its side, under that title (0014). tools/check-durations.mjs holds the rest of
# the table; the Rust harness's `ahead_of`, the ways ahead of the places it plays, is AHEAD's own
MEMBERS = os.path.join(ROOT, 'tools', 'durations.tsv')
MEMBER_COLUMNS = {'TypeScript': 2, 'C#': 3, 'Rust': 4}


def ahead_title(side, place_id, way_id):
    """The row of AHEAD that holds a place by a way ahead for a side: the row that holds the way, or else
    the row that holds its place's owner; None where none does."""
    rows = AHEAD.get(side, {})

    for title, parts in rows.items():
        if (place_id, way_id) in parts.get('ways', ()):
            return title

    for title, parts in rows.items():
        if place_id.split('.')[0] in parts.get('places', ()):
            return title

    return None


if not os.path.isfile(MEMBERS):
    problems.append('tools/durations.tsv, the durations\' members, is missing')
else:
    with open(MEMBERS, encoding='utf-8') as file:
        member_rows = [line.split('\t') for line in file.read().splitlines()
                       if line and not line.startswith('#')]

    held = {(fields[0], fields[1]): fields for fields in member_rows if len(fields) == 5}

    for side, column in MEMBER_COLUMNS.items():
        for place_id, way_id in sorted(place_ways):
            fields = held.get((place_id, way_id))

            if fields is None:
                continue

            cell = fields[column].strip()
            written = cell[len('- ahead: '):].strip() if cell.startswith('- ahead: ') else None
            title = ahead_title(side, place_id, way_id)

            if written is not None and written != title:
                problems.append(f'{side}: tools/durations.tsv holds {place_id} by {way_id} ahead under {written}, '
                                f'which AHEAD does not' + (f': AHEAD holds it under {title}' if title else ''))
            elif written is None and title is not None:
                problems.append(f'{side}: AHEAD holds {place_id} by {way_id} ahead under {title}, which '
                                'tools/durations.tsv does not')

        for (place_id, way_id) in sorted(set(held) - place_ways):
            if place_id != 'no place' and held[(place_id, way_id)][column].strip().startswith('- ahead: '):
                problems.append(f'{side}: tools/durations.tsv holds {place_id} by {way_id} ahead, which '
                                'spec/durations.json does not hold')

# the Rust harness's ways ahead of the places it plays, by their quoted ids, are AHEAD's
rust_harness = os.path.join(ROOT, DURATIONS_HARNESSES['Rust'][0])

if os.path.isfile(rust_harness):
    with open(rust_harness, encoding='utf-8') as file:
        found = re.search(r'\nfn ahead_of\(.*?\n\}', file.read(), re.S)

    if found is None:
        problems.append(f'Rust: its harness, {DURATIONS_HARNESSES["Rust"][0]}, has no ahead_of')
    else:
        harness_ahead = {(place_id, way_id)
                         for arm in re.finditer(r'((?:"[^"]+"\s*\|?\s*)+)=>\s*&\[([^\]]*)\]', found.group(0))
                         for place_id in re.findall(r'"([^"]+)"', arm.group(1))
                         for way_id in re.findall(r'"([^"]+)"', arm.group(2))}
        ahead_ways = {(place_id, way_id) for place_id, way_id in ahead('Rust', 'ways')
                      if place_id not in places_ahead('Rust')}

        for place_id, way_id in sorted(harness_ahead - ahead_ways):
            problems.append(f'Rust: its harness\'s ahead_of holds {place_id} by {way_id} ahead, which AHEAD does '
                            'not')

        for place_id, way_id in sorted(ahead_ways - harness_ahead):
            problems.append(f'Rust: AHEAD holds {place_id} by {way_id} ahead, which its harness\'s ahead_of does '
                            'not')

# ── The counts the tables of files state ────────────────────────────────────────────────────────

# a count written by hand is held to the files it counts: docs/support.md's table of files and
# spec/README.md's, where a change that adds entries moves its totals (0004), each row by what it states
README = os.path.join(SPEC, 'README.md')
TABLES = (('docs/support.md', SUPPORT, '### The conformance files'),
          ('spec/README.md', README, '## The conformance files'))
COLUMNS = ('File', 'What it holds', *SIDES)

# protobuf's conformance suite counts its own tests: its row is held to the floor of its runner, which
# tools/protobuf-conformance.mjs holds each side to, and states the suite's other counts as its own
SUITE = "protobuf's conformance suite"
RUNNER = os.path.join(ROOT, 'tools', 'protobuf-conformance', 'runner.json')

# a count is written in digits, a thousand set apart by a comma, or in a word
NUMBER_WORDS = ('one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
                'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty')
NUMBER = rf'\b(\d{{1,3}}(?:,\d{{3}})+|\d+|{"|".join(NUMBER_WORDS)})\b'

# what a row cites, which counts nothing: a code span, a link's target, a unit of the spec or the companion,
# or a protocol named by its version, MQTT 5 or AMQP 1.0
CITED = re.compile(r'`[^`]*`|\]\([^)]*\)|§\s*[\d.]+(?:[–-][\d.]+)?|\b(?:spec|debugging) \d+(?:\.\d+)+|\bMQTT 5\b'
                   r'|\bAMQP 1\.0\b')

# the transports a case is played over, each by the name a row gives it
TRANSPORT_NAMES = {'http': 'HTTP', 'websocket': 'WebSocket', 'broker': 'the in-memory broker', 'mqtt': 'MQTT 5',
                   'amqp': 'AMQP 1.0'}
# the real brokers a binding's cases play over, by their transport, each counted by its roles
REAL_BROKERS = {transport: TRANSPORT_NAMES[transport] for transport in ('mqtt', 'amqp')}


def number_of(written):
    return NUMBER_WORDS.index(written) + 1 if written in NUMBER_WORDS else int(written.replace(',', ''))


def written_as(count, written):
    """A count written as the row writes the one it replaces: a word for a word, a comma for a comma."""
    if written in NUMBER_WORDS and 0 < count <= len(NUMBER_WORDS):
        return NUMBER_WORDS[count - 1]

    return f'{count:,}' if ',' in written else str(count)


def table_of_files(path, heading):
    """The rows of the first table under a heading, each by the file its first cell names, and its cells."""
    with open(path, encoding='utf-8') as file:
        lines = file.read().splitlines()

    if heading not in lines:
        problems.append(f'{os.path.relpath(path, ROOT)} has no heading {heading!r}, above its table of files')
        return {}

    folder = os.path.relpath(os.path.dirname(path), ROOT).replace(os.sep, '/')
    table = {}

    for line in lines[lines.index(heading) + 1:]:
        if line.startswith('#') or (table and not line.startswith('|')):
            break

        if not line.startswith('| ') or set(line) <= set('|- '):
            continue

        cells = [cell.strip() for cell in line.split('|')[1:-1]]
        target = re.search(r'\]\(([^)]+)\)', cells[0])
        table[f'{folder}/{target.group(1)}' if target else cells[0].strip('`')] = cells

    table.pop('File', None)
    return table


counted = 0


def hold(place, cells, holds):
    """Holds each count a row states to the count of its files, and gives back its cells with those counts
    blanked out, for what is left to name no other."""
    global counted
    left = [list(cell) for cell in cells]

    for column, pattern, count, what in holds:
        where = place + (f', its column {COLUMNS[column]}' if column > 1 else '')
        found = re.search(pattern.replace('{n}', NUMBER), cells[column])

        if found is None:
            problems.append(f'{where}: states no count of {what}, which its files hold at {count}')
            continue

        counted += 1
        start, end = found.span(1)
        left[column][start:end] = ' ' * (end - start)

        if number_of(found.group(1)) != count:
            phrase = found.group(0)
            fixed = (phrase[:start - found.start()] + written_as(count, found.group(1))
                     + phrase[end - found.start():])
            problems.append(f'{where}: "{phrase}" should read "{fixed}", the count of {what}')

    return [''.join(cell) for cell in left]


transport_counts = {}

for case in named['transports']:
    transport_counts[case['transport']] = transport_counts.get(case['transport'], 0) + 1

for transport in sorted(set(transport_counts) - set(TRANSPORT_NAMES)):
    problems.append(f'transports: cases over {transport}, which TRANSPORT_NAMES does not name, so no row counts them')

# the entries of codecs.json a side does not play, each excused by a row of docs/support.md
unplayed = {side: sum(is_excused(side, entry) for group in WHOLE['codecs'] for entry in named[group])
            for side in SIDES}

# the files whose rows count what each side plays, by the groups they hold, vectors.json's every group
FILE_GROUPS = {'spec/vectors.json': tuple(groups), **{f'spec/{whole}.json': its_groups for whole, its_groups in WHOLE.items()}}


def entries_played(side, file):
    """What a side plays of a file, and of how many: every entry neither ahead nor excused, or every
    place of the durations whose owner is not ahead."""
    if file == 'spec/durations.json':
        return len(places) - len(places_ahead(side)), len(places)

    entries = [(group, entry) for group in FILE_GROUPS[file] for entry in named[group]]

    return sum(not is_ahead(side, group, entry) and not is_excused(side, entry) for group, entry in entries), len(entries)


def has_ahead(side, file):
    """Whether part of a file is ahead for a side."""
    if file == 'spec/durations.json':
        return bool(places_ahead(side))

    return any(is_ahead(side, group, entry) for group in FILE_GROUPS[file] for entry in named[group])


def partly(file, column, side):
    """The counts of a side's cell where part of a file is ahead for it: what it plays, of how many."""
    played, total = entries_played(side, file)

    return [(column, r'^{n} of [\d,]+\b', played, f'entries the {side} side plays, the rest ahead or excused'),
            (column, r'^[\d,]+ of {n}\b', total, f'entries of the file the {side} side plays part of')]

vectors_total = sum(len(vectors[group]) for group in groups)
ways_total = sum(len(place['ways']) for place in places)


# the transcoding's groups, each counted by its name where a row states it (0037)
TRANSCODING_COUNTS = [(1, rf'(?:^|\b){{n}} {group.split("/")[1]}\b', len(named[group]), f'the transcoding\'s {group.split("/")[1]}')
                      for group in TRANSCODING_GROUPS]


def played_by_each(count, file):
    """The cells that say each side plays every entry of a file, by its count, or, where part of it is
    ahead for a side, what it plays of how many."""
    return [hold for column, side in enumerate(SIDES, 2)
            for hold in (partly(file, column, side) if has_ahead(side, file)
                         else [(column, r'^all {n}\b', count, f'entries the {side} side plays')])]


def played_but(file):
    """The cells of each side that plays a file but the entries each excuses it from, or, where part of
    it is ahead for a side, what it plays of how many."""
    return [hold for column, side in enumerate(SIDES, 2)
            for hold in (partly(file, column, side) if has_ahead(side, file)
                         else [(column, r'^all but {n}\b', unplayed[side],
                                f'entries the {side} side does not play, each by its row')])]


def played_or_excused(file):
    """The cells of each side that plays every entry of a file, by its count, or, where a side is
    excused from an entry or part of the file is ahead for it, what it plays of how many."""
    return [hold for column, side in enumerate(SIDES, 2)
            for hold in (partly(file, column, side) if entries_played(side, file)[0] < entries_played(side, file)[1]
                         else [(column, r'^all {n}\b', entries_played(side, file)[1], f'entries the {side} side plays')])]


def played_where_ahead(file):
    """The cells of each side where part of a file is ahead for it, what it plays of how many; the
    others' cells state no count."""
    return [hold for column, side in enumerate(SIDES, 2) if has_ahead(side, file) for hold in partly(file, column, side)]


COUNTS = {
    'docs/support.md': {
        'spec/vectors.json': [
            (1, r'^{n} vectors in', vectors_total, 'vectors'),
            (1, r'\bin {n} groups', len(groups), 'groups of vectors'),
            # each group by its name, its words apart and in any case: jwtVerdicts, JWT verdicts
            *[(1, rf'(?i:\b{re.escape(re.sub(r"(?<=[a-z])(?=[A-Z])", " ", group))}) {{n}}(?:,|$)',
               len(vectors[group]), f'the vectors of {group}') for group in groups],
            *played_where_ahead('spec/vectors.json'),
        ],
        'spec/conversations.json': [
            (1, r'^{n} conversations', len(named['conversations']), 'conversations'),
            *played_by_each(len(named['conversations']), 'spec/conversations.json'),
        ],
        'spec/transports.json': [
            (1, r'^{n} cases', len(named['transports']), "transports' cases"),
            *[(1, rf'\b{{n}} over {name}\b', transport_counts.get(transport, 0), f'cases over {name}')
              for transport, name in TRANSPORT_NAMES.items()],
            # over a broker, the cases of each role, the server's unless a case says client, in memory
            # and over each real broker
            *[(1, rf'\b{{n}} of a {role}\b', sum(case['transport'] == 'broker' and case.get('role', 'server') == role
                                              for case in named['transports']), f'broker cases of the {role} role')
              for role in ('server', 'client')],
            *[(1, pattern.replace('{name}', re.escape(name)),
               sum(case['transport'] == transport and case.get('role', 'server') == role for case in named['transports']),
               f'cases of the {role} role over {name}')
              for transport, name in REAL_BROKERS.items()
              for role, pattern in (('server', r'over {name} \({n} and'), ('client', r'over {name} \([\d,]+ and {n}\)'))],
            (1, r'\b{n} of them on the real clock', sum(bool(case.get('realTime')) for case in named['transports']),
             'cases marked realTime'),
            (1, r'\b{n} on the clock the server is given, advanced',
             sum(any('advance' in step for step in case['steps']) for case in named['transports']),
             'cases that advance the clock the server is given'),
            (1, r'\b{n} responses cut across reads', len(responses), 'responses cut across reads'),
            *played_by_each(len(named['transports']), 'spec/transports.json'),
        ],
        'spec/clocks.json': [
            (1, r'^{n} clock cases', len(named['clocks']), 'clock cases'),
            *played_by_each(len(named['clocks']), 'spec/clocks.json'),
        ],
        'spec/limits.json': [
            (1, r'^{n} limits', len(limits['ranges']), 'limit ranges'),
            (1, r'\b{n} cases', len(named['limits']), 'limit cases'),
            *[(column, r'^{n} of [\d,]+ cases', sum(not is_excused(side, entry) for entry in named['limits']), f'limit cases played by {side}') for column, side in enumerate(SIDES, 2)],
            *[(column, r'^[\d,]+ of {n} cases', len(named['limits']), f'limit cases available to {side}') for column, side in enumerate(SIDES, 2)],
        ],
        'spec/durations.json': [
            (1, r'^{n} places', len(places), 'places of durations'),
            (1, r'\bby {n} ways', ways_total, "the places' ways"),
            (1, r'\beach of {n} inputs', len(inputs), "the durations' inputs"),
            *played_by_each(len(places), 'spec/durations.json'),
        ],
        'spec/identities.json': [
            (1, r'^{n} procedure names', len(named['names']), 'names'),
            (1, r'\b{n} ids and revisions', len(named['ids']), 'ids and revisions'),
            (1, r'\b{n} procedure kinds', len(named['procedureKinds']), 'procedure kinds'),
            (1, r'\bdeclared {n} ways', len(documents['identities']['ways']), 'the ways a procedure is declared'),
            (1, r'\b{n} folds', len(named['folds']), 'folds'),
        ],
        'spec/codecs.json': [
            (1, r'^{n} payloads read', len(named['payloads']), 'payloads'),
            (1, r'\b{n} values written', len(named['values']), 'values'),
            *played_but('spec/codecs.json'),
        ],
        'spec/debug-filters.json': [
            (1, r'^{n} debug filters', len(named['filters']), 'debug filters'),
            (1, r'\bof {n} calls', fixtures['call'], "the filters' calls"),
            (1, r'\b{n} envelopes it keeps', fixtures['envelope'], "the filters' envelopes"),
            (1, r'\b{n} filters given as functions', len(named['sources']), 'filters given as functions'),
            *played_by_each(len(named['filters']) + len(named['sources']), 'spec/debug-filters.json'),
        ],
        'spec/metrics.json': [
            (1, r'^{n} expositions', len(named['expositions']), 'expositions'),
            (1, r'\b{n} exits', len(named['exits']), 'exits'),
            (1, r'\b{n} ceilings', len(named['maximumProcedures']), "the registry's ceilings"),
            *played_or_excused('spec/metrics.json'),
        ],
        'spec/debug-records.json': [
            (1, r'^{n} records', len(named['records']), 'records'),
            *played_by_each(len(named['records']), 'spec/debug-records.json'),
        ],
        'spec/validations.json': [
            (1, r'^{n} verdicts', len(named['verdicts']), 'verdicts'),
            (1, r'\b{n} details', len(named['details']), 'details'),
            *played_by_each(len(named['verdicts']) + len(named['details']), 'spec/validations.json'),
        ],
        'spec/transcoding.json': [
            *TRANSCODING_COUNTS,
            *played_by_each(sum(len(named[group]) for group in TRANSCODING_GROUPS), 'spec/transcoding.json'),
        ],
    },
    'spec/README.md': {
        'spec/vectors.json': [
            (1, r'^{n} named vectors', vectors_total, 'vectors'),
            (1, r'\bin {n} groups', len(groups), 'groups of vectors'),
        ],
        'spec/transports.json': [(1, r'^{n} cases', len(named['transports']), "transports' cases")],
        'spec/clocks.json': [(1, r'^{n} clock cases', len(named['clocks']), 'clock cases')],
        'spec/limits.json': [
            (1, r'^{n} limits', len(limits['ranges']), 'limit ranges'),
            (1, r'\b{n} cases', len(named['limits']), 'limit cases'),
        ],
        'spec/durations.json': [
            (1, r'^{n} places', len(places), 'places of durations'),
            (1, r'\bby {n} ways', ways_total, "the places' ways"),
            (1, r'\beach of {n} inputs', len(inputs), "the durations' inputs"),
        ],
        'spec/identities.json': [
            (1, r'^{n} procedure names', len(named['names']), 'names'),
            (1, r'\b{n} ids and revisions', len(named['ids']), 'ids and revisions'),
            (1, r'\b{n} procedure kinds', len(named['procedureKinds']), 'procedure kinds'),
            (1, r'\bdeclared the {n} ways', len(documents['identities']['ways']), 'the ways a procedure is declared'),
            (1, r'\b{n} pairs of names', len(named['folds']), 'folds'),
        ],
        'spec/debug-filters.json': [
            (1, r'^{n} debug filters', len(named['filters']), 'debug filters'),
            (1, r'\b{n} filters given as functions', len(named['sources']), 'filters given as functions'),
        ],
        'spec/metrics.json': [
            (1, r'^{n} expositions', len(named['expositions']), 'expositions'),
            (1, r'\b{n} exits', len(named['exits']), 'exits'),
            (1, r'\b{n} ceilings', len(named['maximumProcedures']), "the registry's ceilings"),
        ],
        'spec/debug-records.json': [(1, r'^{n} records', len(named['records']), 'records')],
        'spec/validations.json': [
            (1, r'^{n} verdicts', len(named['verdicts']), 'verdicts'),
            (1, r'\b{n} details', len(named['details']), 'details'),
        ],
        'spec/transcoding.json': TRANSCODING_COUNTS,
        'spec/interop-blueprint.json': [
            (1, r'\bits {n} service\b', len(documents['interop-blueprint']['services']), "the blueprint's services"),
            (1, r'\bits {n} procedures', len(api), "the blueprint's procedures"),
        ],
    },
}

floor = next((suite['tests'] for suite in load(RUNNER)['floor'] if suite['suite'] == 'binary and JSON'), None)

if floor is None:
    problems.append("tools/protobuf-conformance/runner.json: its floor has no suite 'binary and JSON', which "
                    "docs/support.md's row of the suite counts")

for document, path, heading in TABLES:
    table = table_of_files(path, heading)

    # ! a row gone from a table fails, so that no count goes unheld for want of its row, or of its table
    for row in sorted(set(COUNTS[document]) - set(table)):
        problems.append(f'{document}: its table of files has no row {row}, whose counts spec/check.py holds')

    for row, cells in table.items():
        if len(cells) < 2:
            problems.append(f'{document}, the row {row}: no cell of what it holds')
        elif row.startswith(SUITE):
            tests = (1, r'^{n} tests, binary', floor, "the suite's tests, runner.json's floor")
            hold(f'{document}, the row {row}', cells, [tests] if floor is not None else [])
        else:
            # a number a row states that no count holds is one a change would leave behind
            for column, cell in enumerate(hold(f'{document}, the row {row}', cells, COUNTS[document].get(row, []))):
                where = f'{document}, the row {row}' + (f', its column {COLUMNS[column]}' if column > 1 else '')

                for number in re.findall(r'\d[\d,]*\d|\d', CITED.sub(' ', cell)) if column else ():
                    problems.append(f'{where}: states {number}, which no count of spec/check.py holds: hold it, or '
                                    'write no count')

    if document == 'docs/support.md' and not any(row.startswith(SUITE) for row in table):
        problems.append(f"docs/support.md: its table of files has no row of {SUITE}, which runner.json's floor holds")

if problems:
    report_and_exit()


def reasons_of(document):
    """How many units of a document each reason holds, in the reasons' order."""
    return ', '.join(f'{sum(status == reason for status in reasoned[document].values())} {reason}'
                     for reason in REASONS)


print(f'spec: {version}, its companion {companion_version}, its transcoding {transcoding}; {len(documents)} files, '
      'each under its schema; '
      f'{sum(len(vectors[group]) for group in groups)} vectors in {len(groups)} groups, each named by '
      f'the spec; {len(named["conversations"])} conversations; {len(named["transports"])} transports\' '
      f'cases; {len(named["clocks"])} clock cases; {len(places)} places of durations, by '
      f'{sum(len(place["ways"]) for place in places)} ways, each with an outcome for each of {len(inputs)} inputs; '
      f'{len(named["filters"])} debug filters and {len(named["sources"])} given as functions; '
      f'{len(named["expositions"])} expositions and {len(named["exits"])} exits, each read as 0.0.4; '
      f'{len(named["payloads"])} payloads read and {len(named["values"])} values written, in '
      f'{len(stated)} encodings; {len(named["names"])} names, {len(named["ids"])} ids and revisions and '
      f'{len(named["procedureKinds"])} procedure kinds, each declared '
      f'{len(documents["identities"]["ways"])} ways, and '
      f'{len(named["folds"])} folds; {len(named["verdicts"])} verdicts and {len(named["details"])} details; '
      f'{len(units["spec"])} units of the spec, {len(citing["spec"])} cited and {reasons_of("spec")}, in '
      f'units.txt; {len(units["debugging"])} of the companion, {len(citing["debugging"])} cited and '
      f'{reasons_of("debugging")}, in debugging-units.txt; {len(units["transcoding"])} of the transcoding, '
      f'{len(citing["transcoding"])} cited and {reasons_of("transcoding")}, in transcoding-units.txt; '
      f'{", ".join(f"{len(named[group])} {group.split(chr(47))[1]}" for group in TRANSCODING_GROUPS)} of the '
      f'transcoding; {counted} counts of the tables of files of '
      f'docs/support.md and spec/README.md, each as its files hold it; {len(TEST_KEYS)} published test keys and '
      f'{len(TEST_PKI_KEYS)} of the test PKI, which none of '
      f'the {len(tracked)} files git lists names outside spec/, the tests and the interop service.')

width = max(len(f'{group} ({len(entries)})') for group, entries in named.items())

for group, entries in named.items():
    readers = [side for side in SIDES if group not in groups_ahead(side)]
    later = [side for side in SIDES if group in groups_ahead(side)]
    print(f'  {f"{group} ({len(entries)})":<{width}}  read by {", ".join(readers)}'
          + (f'; ahead for {", ".join(later)}' if later else ''))

print(f'  {f"durations ({len(places)})":<{width}}  played by {", ".join(SIDES)}, each in its harness'
      + ''.join(f'; {len(places_ahead(side))} places ahead for {side}' for side in SIDES if places_ahead(side)))

# what each side does not play yet, each row on a line of its own, so a part ahead is never silent
for side, its_rows in AHEAD.items():
    for row in its_rows:
        print(f'  ahead for {side}: {row}, a row of docs/support.md')

# a unit nothing holds yet, each on a line of its own, so a gap is never silent
for document, keys in owed.items():
    for key in keys:
        print(f'  owed: {document}.md {key}, which no entry cites and no test names')
