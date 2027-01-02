#!/usr/bin/env node
// The projects `beadc init` writes, as a consumer gets them (decision 0058), over the rows of
// `tools/init-rows.json` that have landed. Each row is written from an empty folder through beadc on
// Node, held by `generate --check`, resolved once, and held by its language's gates under its lock.
// Then each row's client runs against each row's server on its contract, over each transport both
// hold, a row of both sides against itself among them. Each run checks what the client answers and
// what the server reports. On Linux each server is stopped by SIGTERM and exits 0 within 15 s.
// Windows gives a child no SIGTERM, so there the harness ends a server's process.
// Rows 1 to 3 also print the answer, failure and connect refusal of loopback fixtures (decision
// 0060), using row 1's generated contract to serve all three clients when it is selected.
//
// Each row of both sides over a WebSocket alone, rows 1 to 3, one a language, is then started against
// two peers that are no Bead server. One ends every connection: the project exits 1, its last line
// why. One never answers: on Linux, SIGTERM reaches the project amid its start, and it exits 0.
//
// A run starts its processes afresh: the server row's, then a row for each transport of the client
// that the server lacks, which the client connects to all the same, then the client's. Each broker
// kind of a run has one broker, which the compose.yaml of the first of its rows holding the kind
// runs, `up -d --wait` before the run and `down` after. That row's `.env` grants every other row of
// the run its own users, `r<n>-server` and `r<n>-client`, by `BEAD_<KIND>_MORE_SERVERS` and
// `_MORE_CLIENTS`. Each process takes its own `.env`, then its user and the server row's name. Docker
// runs the brokers. Every MQTT host also grants the user `stranger` as a client, and before a run's
// first process starts, the stranger asks the server row's name by each of its filters: its topic,
// its shared subscription, a wildcard over each, and `#`. Its broker must refuse each (spec 15.31).
//
// Bead's libraries come from the working tree, the release's way:
//
// - the TypeScript tarball, packed by `yarn pack`, at the release's address, which package.json
//   names: `tools/release-address.mjs` answers npm there, into an npm cache of the run's own. The
//   sha512 the project's lockfile then holds is the packed tarball's, or the row fails: a
//   substitution that is missed would install the last release's and pass;
// - the C# side's packages, each project of `implementations/dotnet/src` packed, those
//   the project names put in its `bead-release/`, where its restore then downloads none, into a NuGet
//   folder of the run's own, so a released package of the same version never shadows them. The
//   sha512 packages.lock.json then holds for each is the packed one's, or the row fails. Row 2's
//   clone downloads the same packages over HTTP and exercises the locked restore's refusals;
// - the Rust crates by the release's git tag, from a bare repository of the run's own that holds one
//   commit of the working tree under that tag. Git's `insteadOf` sends the tag's URL there for the
//   run alone, so Bead is never fetched from the network. Cargo keeps what it fetched under that URL
//   in its cache, which other projects share, so the run takes its tag and its checkout out of it.
//
// The first resolution is unlocked and dated:
//
// - npm takes no version published past the commit's date less Yarn's npmMinimalAgeGate, 3 days;
// - Cargo's lock is seeded from the Rust side's, and `cargo fetch` keeps each locked version the
//   manifest allows. If its cache holds a different commit of the tag, a precise update takes the
//   working tree's commit for the Bead crates;
// - NuGet's references are exact.
//
// Row 1, inited again with the same flags, writes nothing, and git sees no change. Rows 1 and 2,
// committed and cloned, install and build in the clone from an empty cache, as a teammate's does.
//
//   node tools/check-init.mjs [<row>…] [--work <folder>]   the rows named, or every row landed
//   node tools/check-init.mjs --rows                       the rows themselves, a 2-way covering set
//
// From the repository's root, once `builder/` and `implementations/typescript` are installed, with
// BEADC_PROTOC, and BEADC_PROTOC_GEN_BUFFA for a Rust row, in the environment, as builder/README.md's
// tools fetch them; the C# SDK and the Rust toolchain on the path for their rows. The projects go
// under `--work`, or a new folder of the system's temporary one, taken out once every row passed.
// Exit 1 on a failure, each named with the log it left; 2 on an argument it does not take.

import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { BEAD_RELEASES } from '../builder/src/init/versions.ts';
import { drawPassword } from './broker-fixture.mjs';
import { freePortOf, isPortTaken } from './free-port.mjs';
import {
  brokenOf,
  draw,
  isServed,
  readInput,
  ROWS_FILE,
  runsOf,
  uncoveredOf,
} from './init-rows.mjs';
import { nameFiltersOf, subackOf, subackProblemOf } from './mqtt-broker.mjs';

export const ROOT = resolve(import.meta.dirname, '..');

const WINDOWS = process.platform === 'win32';

// ── Rows ───────────────────────────────────────────────────────────────────────

// the name each contract's rows init: A's is init's own, B's hello's
export const NAMES = Object.freeze({ A: 'demo', B: 'hello' });

// what `some` selects on each contract, by 0048's selectors
export const SOME = Object.freeze({ A: ['Demo/echo'], B: ['Hello/sayHello', 'Hello/askName'] });

// the version contract B's own beadc.yaml states, which a service's source.contract takes
export const B_VERSION = '1.0.0';

// the row inited again with the same flags, which then writes nothing
export const AGAIN = 1;

// the rows committed and cloned, a language each whose libraries are no git dependency
const CLONED = [1, 2];

// ! init's own keys, builder/src/init/init.ts's KEYS: the key a transport of a kind takes in
// beadc.yaml, which names its variables and the line its address is printed on
export const KEYS = Object.freeze({
  websocket: 'webSocket',
  http: 'http',
  mqtt: 'mqtt',
  amqp: 'amqp',
});

const LANGUAGES = Object.freeze({ typescript: 'TypeScript', csharp: 'C#', rust: 'Rust' });

// a row in words, for its lines
export const titleOf = (row, number) => {
  return `row ${String(number)}, ${LANGUAGES[row.language]} ${row.side} over ${row.transports.join(', ')}, ${row.layout}, contract ${row.contract}`;
};

// the flags init takes for a row, after its name
export const flagsOf = (row) => {
  const kinds = row.transports.join(',');
  const flags = ['--language', row.language];

  if (row.side !== 'client') {
    flags.push('--server', kinds);
  }
  if (row.side !== 'server') {
    flags.push('--client', kinds);
  }
  if (row.gateway === 'yes') {
    flags.push('--gateway');
  }
  flags.push('--layout', row.layout);
  if (row.contract === 'B') {
    flags.push('--contract', 'contract');
  }
  if (row.subset === 'some') {
    for (const selector of SOME[row.contract]) {
      flags.push('--procedure', selector);
    }
  }

  return flags;
};

// the rows to run, by number: those asked, or every row landed; a row unknown or ahead refused
export const selectedOf = (input, asked) => {
  const numbers =
    asked.length > 0
      ? asked
      : input.rows.flatMap((row, index) => {
          return row.step <= input.landed ? [index + 1] : [];
        });

  for (const number of numbers) {
    const row = input.rows[number - 1];

    if (row === undefined) {
      throw new UsageError(`${ROWS_FILE} holds no row ${String(number)}`);
    }
    if (row.step > input.landed) {
      throw new UsageError(
        `row ${String(number)} lands at step ${String(row.step)}; the rows landed are step ${String(input.landed)}'s and those before`
      );
    }
  }

  return [...new Set(numbers)].sort((first, second) => {
    return first - second;
  });
};

// ── The rows themselves ────────────────────────────────────────────────────────

// what the committed rows lack: a constraint a row breaks, the seeds not first, a pair of two
// factors' levels no row covers, a client alone no row serves, or rows other than those drawn
export const rowProblemsOf = (input) => {
  const problems = [];

  input.rows.forEach((row, index) => {
    for (const broken of brokenOf(row, input)) {
      problems.push(`row ${String(index + 1)} breaks: ${broken}`);
    }
    if (!isServed(row, input.rows)) {
      problems.push(`row ${String(index + 1)}, a client alone, is served by no row`);
    }
  });
  input.seeds.forEach((seed, index) => {
    const row = input.rows[index];

    if (
      row === undefined ||
      Object.keys(input.factors).some((factor) => {
        return JSON.stringify(row[factor]) !== JSON.stringify(seed[factor]);
      })
    ) {
      problems.push(`row ${String(index + 1)} is not seed ${String(index + 1)}`);
    }
  });
  for (const pair of uncoveredOf(input.rows, input)) {
    problems.push(`no row covers ${pair}`);
  }
  if (problems.length === 0) {
    const drawn = draw(input);

    if (JSON.stringify(drawn) !== JSON.stringify(input.rows)) {
      problems.push('the rows are not the ones the input draws: node tools/init-rows.mjs');
    }
  }

  return problems;
};

// ── What a run shows ───────────────────────────────────────────────────────────

// the lines a client writes against a server, each matched whole: on A, Echo answering the text
// bead its client sends it, so the text crossed both ways; on B, sayHello failing as a resolver not
// written yet does, and where the client calls countDown, the hook not written yet refusing it, or
// a server of a subset answering it as a procedure it does not take (spec 9.11)
export const answersOf = (client, server) => {
  if (client.contract === 'A') {
    return [/^echo: bead$/u];
  }

  return [
    /^sayHello: .*PROCEDURE_FAILED$/u,
    ...(client.subset === 'all'
      ? [
          server.subset === 'all'
            ? /^countDown: .*ACCESS_DENIED: the hook greeted is not written yet$/u
            : /^countDown: .*PROCEDURE_UNKNOWN: no procedure \d+ in service \d+$/u,
        ]
      : []),
  ];
};

// what a server reports of a run, on its standard error: on B, sayHello's resolver not written yet
export const reportsOf = (server) => {
  return server.contract === 'B' ? [/TODO: answer sayHello/u] : [];
};

// how many lines of `text` a report matches
export const reportsIn = (text, reports) => {
  return text.split(/\r?\n/u).filter((line) => {
    return reports.some((pattern) => {
      return pattern.test(line);
    });
  }).length;
};

// the line each call of a client prints, by its start, on every transport it calls over: on A,
// Echo; on B, sayHello, then on all countDown and its notifications, the last a transport prints
export const callsOf = (client) => {
  if (client.contract === 'A') {
    return ['echo: '];
  }

  return [
    'sayHello: ',
    ...(client.subset === 'all' ? ['countDown: ', 'countDown notifies: '] : []),
  ];
};

// whether a client's output holds its answers: each pattern on a line, the first, which every
// server of the contract gives, and each call's line, once for each transport the client calls
// over, so a transport a helper serves never stands in for one its server does
// ! every transport's last call awaited: a server stopped before then leaves its client's calls
// unanswered, and what a run holds is what they answer
export const answeredIn = (text, client, server) => {
  const answers = answersOf(client, server);
  const lines = text.split(/\r?\n/u);

  return (
    showsAll(text, answers) &&
    reportsIn(text, answers.slice(0, 1)) >= client.transports.length &&
    callsOf(client).every((start) => {
      return (
        lines.filter((line) => {
          return line.startsWith(start);
        }).length >= client.transports.length
      );
    })
  );
};

// the line a server prints once a transport of a kind listens
export const listeningOf = (kind) => {
  return new RegExp(`^${KEYS[kind]} listens at `, 'u');
};

// the line a server prints once its gateway listens
export const GATEWAY_LISTENING = /^gateway listens at /u;

// the kinds a broker carries, in kind order; the others listen on a port
export const BROKER_KINDS = Object.freeze(['mqtt', 'amqp']);

const isBroker = (kind) => {
  return BROKER_KINDS.includes(kind);
};

// the lines a row's process prints once it serves: one a transport that listens, then its gateway's
export const listensOf = (row) => {
  if (row.side === 'client') {
    return [];
  }

  return [
    ...row.transports
      .filter((kind) => {
        return !isBroker(kind);
      })
      .map((kind) => {
        return listeningOf(kind);
      }),
    ...(row.gateway === 'yes' ? [GATEWAY_LISTENING] : []),
  ];
};

// whether every pattern matches a line of `text`
export const showsAll = (text, patterns) => {
  const lines = text.split(/\r?\n/u);

  return patterns.every((pattern) => {
    return lines.some((line) => {
      return pattern.test(line);
    });
  });
};

// a key in upper snake case, as init names its variables: `webSocket` gives `WEB_SOCKET`
const upperOf = (key) => {
  return key.replace(/([a-z0-9])([A-Z])/gu, '$1_$2').toUpperCase();
};

// the variables a row's process takes: each server transport that listens on its port of `listen`,
// the gateway on `gateway`, and each client transport that connects to its port of `connect`, all
// on the loopback; a broker kind takes no port
export const variablesOf = (row, ports) => {
  const variables = {};
  const sockets = row.transports.filter((kind) => {
    return !isBroker(kind);
  });

  if (row.side !== 'client') {
    for (const kind of sockets) {
      const upper = upperOf(KEYS[kind]);

      variables[`BEAD_${upper}_LISTEN_HOST`] = '127.0.0.1';
      variables[`BEAD_${upper}_LISTEN_PORT`] = String(ports.listen[kind]);
    }
    if (row.gateway === 'yes') {
      if (ports.gateway === undefined) {
        throw new Error('no port for the gateway');
      }
      variables.BEAD_GATEWAY_LISTEN_HOST = '127.0.0.1';
      variables.BEAD_GATEWAY_LISTEN_PORT = String(ports.gateway);
    }
  }
  if (row.side !== 'server') {
    for (const kind of sockets) {
      const upper = upperOf(KEYS[kind]);

      if (ports.connect[kind] === undefined) {
        throw new Error(`no server port for the ${kind} client`);
      }
      variables[`BEAD_${upper}_HOST`] = '127.0.0.1';
      variables[`BEAD_${upper}_PORT`] = String(ports.connect[kind]);
    }
  }

  return variables;
};

// ── A run ──────────────────────────────────────────────────────────────────────

// the user every MQTT host grants as a client, which its broker lets write each name and read none
export const STRANGER = 'stranger';

// the port init's compose.yaml publishes Mosquitto on, on the loopback
const MQTT_PORT = 1883;

// the user a row's process links as on a broker another row's compose.yaml runs, a side each
export const guestOf = (number, side) => {
  return `r${String(number)}-${side}`;
};

// the sides of a kind a row holds, server first
const sidesOf = (row, kind) => {
  if (!row.transports.includes(kind)) {
    return [];
  }

  return [
    ...(row.side === 'client' ? [] : ['server']),
    ...(row.side === 'server' ? [] : ['client']),
  ];
};

// one run, row `run.client`'s client against row `run.server`'s server, among the rows `selected`
// gives, each `{ number, row }`. `helpers` names, for each transport of the client the server lacks,
// the row that serves it: the client's own where it holds a server, or else the first other row of
// its contract that serves it. `order` is the processes' start order: the server, each helper, then
// the client where it is another row. `hosts` names, for each broker kind, the first of them
// holding it, whose compose.yaml runs that kind's broker; `guests`, each other row's link to it.
// A transport no selected row serves is refused, named
export const planOf = (selected, run) => {
  const rowOf = (number) => {
    return selected.find((each) => {
      return each.number === number;
    }).row;
  };
  const client = rowOf(run.client);
  const server = rowOf(run.server);
  const helpers = {};

  for (const kind of client.transports) {
    if (server.transports.includes(kind)) {
      continue;
    }

    const helper =
      client.side === 'both'
        ? run.client
        : selected.find(({ number, row }) => {
            return (
              number !== run.server &&
              row.side !== 'client' &&
              row.contract === client.contract &&
              row.transports.includes(kind)
            );
          })?.number;

    if (helper === undefined) {
      throw new Error(
        `row ${String(run.client)}'s client calls over ${kind}, which no row run serves on contract ${client.contract}`
      );
    }
    helpers[kind] = helper;
  }

  const order = [
    run.server,
    ...new Set(
      Object.values(helpers).filter((number) => {
        return number !== run.server && number !== run.client;
      })
    ),
    ...(run.client === run.server ? [] : [run.client]),
  ];
  const rows = Object.fromEntries(
    order.map((number) => {
      return [number, rowOf(number)];
    })
  );
  const hosts = {};
  const guests = [];

  for (const kind of BROKER_KINDS) {
    const host = order.find((number) => {
      return rows[number].transports.includes(kind);
    });

    if (host === undefined) {
      continue;
    }
    hosts[kind] = host;
    for (const number of order) {
      if (number === host) {
        continue;
      }
      for (const side of sidesOf(rows[number], kind)) {
        guests.push({ host, kind, side, number });
      }
    }
  }

  return { client: run.client, server: run.server, helpers, order, rows, hosts, guests };
};

// the ports a process of a run connects to: the client's, each transport the server holds on the
// server's port and each other on its helper's; any other process's, its own server's
export const connectOf = (plan, number, listen) => {
  const row = plan.rows[number];

  if (row.side === 'server') {
    return {};
  }
  if (number !== plan.client || number === plan.server) {
    return listen[number];
  }

  return Object.fromEntries(
    row.transports
      .filter((kind) => {
        return !isBroker(kind);
      })
      .map((kind) => {
        return [kind, listen[plan.helpers[kind] ?? plan.server][kind]];
      })
  );
};

// a process's broker variables in a run: each kind's name, the server row's, and its user on a
// broker another row's compose.yaml runs, a side each
export const linksOf = (plan, number) => {
  const variables = {};
  const name = NAMES[plan.rows[plan.server].contract];

  for (const kind of BROKER_KINDS) {
    if (!plan.rows[number].transports.includes(kind)) {
      continue;
    }
    variables[`BEAD_${upperOf(KEYS[kind])}_NAME`] = name;
  }
  for (const guest of plan.guests) {
    if (guest.number === number) {
      variables[`BEAD_${guest.kind.toUpperCase()}_${guest.side.toUpperCase()}_USER`] = guestOf(
        number,
        guest.side
      );
    }
  }

  return variables;
};

// what each host's `.env` adds over every run, by the host's number: for each of its kinds and
// sides, the variable compose.yaml reads another process's users from, with its kind, its side and
// the rows whose users it grants, each once, in row order. Each MQTT host's clients' line is marked
// for the stranger, a line of its own where the host has no guest client
export const moreOf = (plans) => {
  const more = new Map();

  for (const plan of plans) {
    for (const guest of plan.guests) {
      const lines = more.get(guest.host) ?? new Map();
      const variable = `BEAD_${guest.kind.toUpperCase()}_MORE_${guest.side.toUpperCase()}S`;
      const line = lines.get(variable) ?? { kind: guest.kind, side: guest.side, numbers: [] };

      if (!line.numbers.includes(guest.number)) {
        line.numbers.push(guest.number);
        line.numbers.sort((first, second) => {
          return first - second;
        });
      }
      lines.set(variable, line);
      more.set(guest.host, lines);
    }

    if (plan.hosts.mqtt !== undefined) {
      const lines = more.get(plan.hosts.mqtt) ?? new Map();
      const line = lines.get('BEAD_MQTT_MORE_CLIENTS') ?? {
        kind: 'mqtt',
        side: 'client',
        numbers: [],
      };

      line.stranger = true;
      lines.set('BEAD_MQTT_MORE_CLIENTS', line);
      more.set(plan.hosts.mqtt, lines);
    }
  }

  return more;
};

// the lines a host's `.env` adds, each guest's user with the password its own `.env` holds for
// that side, `envs` giving each row's `.env` by its number, and the stranger last on a line marked
// for it
export const moreLinesOf = (lines, { envs, stranger }) => {
  return [...lines].map(([variable, { kind, side, numbers, stranger: isMarked }]) => {
    const pairs = numbers.map((number) => {
      const name = `BEAD_${kind.toUpperCase()}_${side.toUpperCase()}_PASSWORD`;
      const password = envs.get(number)?.[name];

      if (password === undefined || password === '') {
        throw new Error(`row ${String(number)}'s .env holds no ${name}`);
      }

      return `${guestOf(number, side)}:${password}`;
    });

    if (isMarked === true) {
      pairs.push(`${stranger.user}:${stranger.password}`);
    }

    return `${variable}=${pairs.join(' ')}`;
  });
};

// the runs among the rows `selected`: for each row that serves, in row order, each row of its
// contract whose client shares a transport with it, in row order, itself among them
export const pairsOf = (selected) => {
  return selected.flatMap((server) => {
    if (server.row.side === 'client') {
      return [];
    }

    return selected.flatMap((client) => {
      const shared = client.row.transports.some((kind) => {
        return server.row.transports.includes(kind);
      });

      return client.row.side !== 'server' && client.row.contract === server.row.contract && shared
        ? [{ client: client.number, server: server.number }]
        : [];
    });
  });
};

// the variables a `.env` sets, as Node's --env-file and Compose read the lines init writes:
// `NAME=value`, a comment or a blank line skipped
export const envOf = (text) => {
  return Object.fromEntries(
    text.split(/\r?\n/u).flatMap((line) => {
      const found = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u.exec(line);

      return found ? [[found[1], found[2]]] : [];
    })
  );
};

// ── Resolution ─────────────────────────────────────────────────────────────────

// ! the days npm's --before goes back: Yarn's npmMinimalAgeGate, which each side's .yarnrc.yml sets,
// so every floor init writes, each a side's own, has passed it; a test holds the two equal
export const COOLED_DAYS = 3;

// a date less COOLED_DAYS days, as npm's --before reads one
export const cooledOf = (date) => {
  return new Date(Date.parse(date) - COOLED_DAYS * 24 * 60 * 60 * 1000).toISOString();
};

// the `#<commit>` the lock's Bead crate is resolved at, or undefined where the lock holds none
export const lockedCommitOf = (lock) => {
  const block = lock.split(/\r?\n\[\[package\]\]\r?\n/u).find((each) => {
    return /^name = "francisdesjardins-bead"\r?$/mu.test(each);
  });
  const source = block && /^source = "git\+[^"#]*#([0-9a-f]+)"\r?$/mu.exec(block);

  return source ? source[1] : undefined;
};

// a file's Subresource Integrity (W3C), as npm's lockfile holds one
export const integrityOf = (bytes) => {
  return `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
};

// the integrity the lock holds for Bead's tarball, or undefined where it holds none
export const lockedIntegrityOf = (lock) => {
  return JSON.parse(lock).packages?.['node_modules/@francisdesjardins/bead']?.integrity;
};

// the packages of Bead's a C# project names, by their files' names
export const packagesOf = (project) => {
  return [
    ...project.matchAll(
      /<PackageReference Include="(FrancisDesjardins\.Bead\.[^"]+)" Version="([^"]+)"/gu
    ),
  ].map(([, name, version]) => {
    return `${name}.${version}.nupkg`;
  });
};

// the integrity NuGet's lock file holds for each package, by its file's name
export const lockedPackagesOf = (lock) => {
  return new Map(
    Object.values(JSON.parse(lock).dependencies).flatMap((framework) => {
      return Object.entries(framework).map(([name, { resolved, contentHash }]) => {
        return [`${name}.${resolved}.nupkg`, `sha512-${contentHash}`];
      });
    })
  );
};

// NuGet's lock file in a C# project
// ! a restore in locked mode that finds none writes one, and passes
export const nugetLockOf = (folder) => {
  const path = join(folder, 'packages.lock.json');

  if (!existsSync(path)) {
    throw new Error(`${folder} holds no packages.lock.json`);
  }

  return readFileSync(path, 'utf8');
};

// the version each part states: beadc's, which init writes, then each side's
export const versionsOf = (root) => {
  const json = (path) => {
    return JSON.parse(readFileSync(join(root, path), 'utf8')).version;
  };
  const props = readFileSync(join(root, 'implementations/dotnet/Directory.Build.props'), 'utf8');
  const cargo = readFileSync(join(root, 'implementations/rust/Cargo.toml'), 'utf8');

  return {
    beadc: json('builder/package.json'),
    typescript: json('implementations/typescript/package.json'),
    csharp: /<Version>([^<]+)<\/Version>/u.exec(props)?.[1],
    rust: /^\[workspace\.package\][^[]*?^version = "([^"]+)"/mu.exec(cargo)?.[1],
  };
};

// ── Commands ───────────────────────────────────────────────────────────────────

class UsageError extends Error {}

// a step that failed, with the log it left
class StepError extends Error {
  constructor(message, log) {
    super(message);
    this.log = log;
  }
}

const git = (cwd, args, env = process.env) => {
  const result = spawnSync('git', args, { cwd, env, encoding: 'utf8' });

  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')}: ${result.stderr.trim()}`);
  }

  return result.stdout;
};

// npm's own script, run by this Node: npm.cmd on Windows takes a shell
const npmOf = () => {
  const prefix = WINDOWS ? dirname(process.execPath) : join(dirname(process.execPath), '..', 'lib');
  const cli = join(prefix, 'node_modules', 'npm', 'bin', 'npm-cli.js');

  if (!existsSync(cli)) {
    throw new Error(`no npm beside this Node, at ${cli}`);
  }

  return [process.execPath, cli];
};

// npm's command and arguments, as runTo takes them
export const npmCommandOf = (args) => {
  const [node, cli] = npmOf();

  return [node, [cli, ...args]];
};

// a command run to its end, its output in `log`; it fails as a StepError
const runTo = (log, command, args, options) => {
  mkdirSync(dirname(log), { recursive: true });

  const descriptor = openSync(log, 'w');
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ['ignore', descriptor, descriptor],
  });

  closeSync(descriptor);
  if (result.error !== undefined) {
    throw new StepError(`${command} could not start: ${result.error.message}`, log);
  }
  if (result.status !== 0) {
    throw new StepError(`${[command, ...args].join(' ')} exited ${String(result.status)}`, log);
  }

  return readFileSync(log, 'utf8');
};

// the last lines of a log, indented
const tailOf = (log, count = 40) => {
  if (!existsSync(log)) {
    return '';
  }

  return readFileSync(log, 'utf8')
    .split(/\r?\n/u)
    .slice(-count)
    .map((line) => {
      return `    ${line}`;
    })
    .join('\n');
};

// what a failure says: its message and, for a step's, its log and the log's last lines
const saidOf = (error) => {
  return error instanceof StepError
    ? `${error.message}, ${error.log}:\n${tailOf(error.log)}`
    : error.message;
};

// ── Release ────────────────────────────────────────────────────────────────────

// the C# SDK's environment: no MSBuild node, MSBuild server or compiler server left running after a
// command, MSBuild reading the environment as its properties
const DOTNET_ENV = {
  ...process.env,
  MSBUILDDISABLENODEREUSE: '1',
  DOTNET_CLI_USE_MSBUILD_SERVER: '0',
  UseSharedCompilation: 'false',
};

// every C# row of one run takes the packages packed by that run, under its work folder
export const csharpEnvOf = (work) => {
  return { ...DOTNET_ENV, NUGET_PACKAGES: mkdtempSync(join(work, 'nuget-packages-')) };
};

// ! every TypeScript row of one run takes the tarball packed by that run: npm keeps what an address
// answered in its cache
export const typescriptEnvOf = (work) => {
  return { ...process.env, npm_config_cache: mkdtempSync(join(work, 'npm-cache-')) };
};

// the TypeScript tarball, as a release packs it, under `release`
const packTypeScript = (root, release, version, logs) => {
  const folder = join(root, 'implementations/typescript');
  const manager = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')).packageManager;
  const yarn = join(folder, '.yarn', 'releases', `yarn-${manager.split('@')[1]}.cjs`);
  const tarball = join(release, `francisdesjardins-bead-${version}.tgz`);

  if (!existsSync(join(folder, 'node_modules'))) {
    throw new Error('implementations/typescript is not installed: yarn install --immutable there');
  }
  runTo(join(logs, 'pack-typescript.log'), process.execPath, [yarn, 'pack', '--out', tarball], {
    cwd: folder,
    env: process.env,
  });

  return tarball;
};

// each C# package, as a release packs it, under `release`
const packCSharp = (root, release, logs) => {
  const folder = join(root, 'implementations/dotnet');
  const out = join(release, 'nupkg');
  const projects = readdirSync(join(folder, 'src'), { withFileTypes: true }).flatMap((entry) => {
    const project = join('src', entry.name, `${entry.name}.csproj`);

    return entry.isDirectory() && existsSync(join(folder, project)) ? [project] : [];
  });

  for (const project of projects) {
    runTo(
      join(logs, `pack-${project.split(/[\\/]/u)[1]}.log`),
      'dotnet',
      ['pack', project, '-c', 'Release', '-o', out, '-p:RestoreLockedMode=true', '-nologo'],
      { cwd: folder, env: DOTNET_ENV }
    );
  }

  return out;
};

// a bare repository of the run's own holding one commit of the working tree, every file git does
// not ignore, under the release's tag. Its objects are written into it alone, the repository's own
// read through git's alternates, and the commit is made through an index of its own: the
// repository's index, refs and objects stay as they were
const mirrorRust = (root, work, version) => {
  const mirror = join(work, 'bead.git');
  const objects = git(root, [
    'rev-parse',
    '--path-format=absolute',
    '--git-path',
    'objects',
  ]).trim();

  git(work, ['init', '--bare', '--quiet', mirror]);
  writeFileSync(join(mirror, 'objects', 'info', 'alternates'), `${objects}\n`);

  const env = {
    ...process.env,
    GIT_INDEX_FILE: join(work, 'bead.index'),
    GIT_OBJECT_DIRECTORY: join(mirror, 'objects'),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: objects,
    GIT_AUTHOR_NAME: 'check-init',
    GIT_AUTHOR_EMAIL: 'check-init@localhost',
    GIT_COMMITTER_NAME: 'check-init',
    GIT_COMMITTER_EMAIL: 'check-init@localhost',
  };

  git(root, ['read-tree', 'HEAD'], env);
  git(root, ['add', '--all'], env);

  const tree = git(root, ['write-tree'], env).trim();
  const commit = git(
    root,
    ['commit-tree', tree, '-m', `the working tree, as Bead v${version}'s tag`],
    env
  ).trim();

  git(work, ['--git-dir', mirror, 'update-ref', `refs/tags/v${version}`, commit]);

  return { url: pathToFileURL(mirror).href, commit };
};

// the folders Cargo's git cache keeps for Bead, of `kind`: `db` or `checkouts`
const cargoFoldersOf = (cache, kind) => {
  const folder = join(cache, 'git', kind);

  return !existsSync(folder)
    ? []
    : readdirSync(folder)
        .filter((name) => {
          return name.startsWith('bead-');
        })
        .map((name) => {
          return join(folder, name);
        });
};

const cargoTagOf = (version) => {
  return `refs/remotes/origin/tags/v${version}`;
};

// the commit each of those databases holds under the version's tag, '' where it holds none
export const tagsHeldByCargo = (cache, version) => {
  return new Map(
    cargoFoldersOf(cache, 'db').map((folder) => {
      const held = spawnSync(
        'git',
        ['--git-dir', folder, 'rev-parse', '--verify', '--quiet', cargoTagOf(version)],
        { encoding: 'utf8' }
      );

      return [folder, held.stdout.trim()];
    })
  );
};

// the run's tag and its checkout taken out of Cargo's git cache, which the machine's projects share,
// and the tag the run found there, `before`, put back
// ! a tag left on the run's commit would be taken for the release's by a later build
export const forgottenByCargo = (cache, { before, commit, version }) => {
  const ref = cargoTagOf(version);

  for (const [folder, held] of tagsHeldByCargo(cache, version)) {
    const found = before.get(folder) ?? '';

    if (held !== commit || found === commit) {
      continue;
    }
    git(
      folder,
      found === ''
        ? ['--git-dir', folder, 'update-ref', '-d', ref, commit]
        : ['--git-dir', folder, 'update-ref', ref, found, commit]
    );
  }
  for (const folder of cargoFoldersOf(cache, 'checkouts')) {
    for (const name of readdirSync(folder)) {
      if (commit.startsWith(name)) {
        rmSync(join(folder, name), { recursive: true, force: true });
      }
    }
  }
};

// where init's Rust manifests take Bead from, builder/src/init/versions.ts's BEAD_GIT
const beadGitOf = (root) => {
  const text = readFileSync(join(root, 'builder/src/init/versions.ts'), 'utf8');
  const found = /export const BEAD_GIT = '([^']+)'/u.exec(text);

  if (!found) {
    throw new Error('builder/src/init/versions.ts states no BEAD_GIT');
  }

  return found[1];
};

// the Rust toolchain the side pins, unless the caller names one
const toolchainOf = (root) => {
  const text = readFileSync(join(root, 'implementations/rust/rust-toolchain.toml'), 'utf8');

  return /^channel = "([^"]+)"$/mu.exec(text)?.[1];
};

// ── Projects ───────────────────────────────────────────────────────────────────

// contract B brought in as a team brings one: hello's .proto under contract/proto, and the
// beadc.yaml the contract's init writes, at B_VERSION
const contractOf = (root, folder, version) => {
  cpSync(join(root, 'examples/hello/proto'), join(folder, 'contract', 'proto'), {
    recursive: true,
  });
  writeFileSync(
    join(folder, 'contract', 'beadc.yaml'),
    [
      'version: 1',
      'init:',
      `  beadc: ${version}`,
      `  name: ${NAMES.B}`,
      'contract:',
      `  version: ${B_VERSION}`,
      'source:',
      '  proto: [proto]',
      `blueprint: generated/${NAMES.B}.blueprint.json`,
      'clean: true',
      '',
    ].join('\n')
  );
};

// the command that runs a row's built project
const commandOf = (row, folder) => {
  if (row.language === 'typescript') {
    return [process.execPath, ['--env-file-if-exists=.env', 'src/main.ts']];
  }
  if (row.language === 'csharp') {
    const project = readdirSync(folder).find((name) => {
      return name.endsWith('.csproj');
    });
    const debug = join(folder, 'bin', 'Debug');
    const framework = readdirSync(debug)[0];

    return ['dotnet', [join(debug, framework, `${project.slice(0, -'.csproj'.length)}.dll`)]];
  }

  return [join(folder, 'target', 'debug', `${NAMES[row.contract]}${WINDOWS ? '.exe' : ''}`), []];
};

// npm run in a project, Bead's address answered from the folder of the commit's tarball
const npmAt = (context, args) => {
  const [node, cli] = npmOf();

  return [
    join(context.root, 'tools', 'release-address.mjs'),
    dirname(context.tarball()),
    context.version,
    '--',
    node,
    cli,
    ...args,
    '--no-audit',
    '--no-fund',
  ];
};

// the commit's packages a C# project names, where its restore looks before it downloads
const packagesInto = (context, folder) => {
  const [project] = readdirSync(folder).filter((name) => {
    return name.endsWith('.csproj');
  });

  const named = packagesOf(readFileSync(join(folder, project), 'utf8'));

  mkdirSync(join(folder, 'bead-release'), { recursive: true });
  for (const each of named) {
    cpSync(join(context.nupkg(), each), join(folder, 'bead-release', each));
  }

  return named;
};

// The release under development has no published assets. Redirect only the address in the clone
// to a loopback HTTP server of the run's own, which serves the packages built from the checkout.
export const restoreCSharpClone = async (context, folder) => {
  const project = readdirSync(folder).find((name) => {
    return name.endsWith('.csproj');
  });
  const manifest = readFileSync(join(folder, project), 'utf8');
  const lock = nugetLockOf(folder);
  const hashes = lockedPackagesOf(lock);
  const named = packagesOf(manifest);
  const archives = new Map(
    named.map((name) => {
      return [`/v${context.version}/${name}`, readFileSync(join(context.nupkg(), name))];
    })
  );
  const first = named[0];
  const target = `/v${context.version}/${first}`;
  const id = first.slice(0, -`.${context.version}.nupkg`.length);
  const seen = new Set();
  let scenario = 'download';
  const server = createHttpServer((request, response) => {
    const bytes = archives.get(request.url);

    seen.add(request.url);
    if (bytes === undefined || (scenario === 'missing' && request.url === target)) {
      response.writeHead(404).end();
      return;
    }
    const body =
      scenario === 'hash' && request.url === target
        ? Buffer.concat([bytes, Buffer.from([0])])
        : bytes;

    response.writeHead(200, { 'content-length': body.length }).end(body);
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = `http://127.0.0.1:${String(server.address().port)}`;

  const restore = async (name, place, diagnostic) => {
    scenario = name;
    seen.clear();
    const noProxy = [process.env.no_proxy ?? process.env.NO_PROXY, '127.0.0.1']
      .filter(Boolean)
      .join(',');
    const env = { ...csharpEnvOf(context.work), NO_PROXY: noProxy, no_proxy: noProxy };
    const log = join(context.logs, `row-2-restore-${name}.log`);
    const redirected = manifest.replace(`SourceUrl="${BEAD_RELEASES}/`, `SourceUrl="${address}/`);

    if (redirected === manifest || existsSync(join(place, 'bead-release'))) {
      throw new StepError('restore needs the generated release URL and an empty local source', log);
    }
    writeFileSync(join(place, project), redirected);
    const descriptor = openSync(log, 'w');
    let child;
    try {
      child = spawn('dotnet', ['restore', '--locked-mode', '--no-http-cache'], {
        cwd: place,
        env,
        stdio: ['ignore', descriptor, descriptor],
      });
    } finally {
      closeSync(descriptor);
    }
    const [status] = await once(child, 'close');
    const output = readFileSync(log, 'utf8');
    if (diagnostic === undefined) {
      if (
        status !== 0 ||
        named.some((each) => {
          const path = join(place, 'bead-release', each);
          return (
            !seen.has(`/v${context.version}/${each}`) ||
            !existsSync(path) ||
            integrityOf(readFileSync(path)) !== hashes.get(each)
          );
        })
      ) {
        throw new StepError('locked restore did not download each package at its locked hash', log);
      }
    } else if (
      status === 0 ||
      !output.split(/\r?\n/u).some((line) => {
        return diagnostic.test(line) && line.includes(id);
      }) ||
      (name !== 'offline' && !seen.has(target))
    ) {
      throw new StepError(`expected ${diagnostic} for ${id}`, log);
    }

    return env;
  };

  const refusal = (name, code) => {
    const place = join(context.work, `row-2-restore-${name}`);
    mkdirSync(place);
    cpSync(join(folder, 'nuget.config'), join(place, 'nuget.config'));
    writeFileSync(join(place, 'packages.lock.json'), lock);

    return restore(name, place, code);
  };

  try {
    const env = await restore('download', folder);
    writeFileSync(join(folder, project), manifest);
    runTo(join(context.logs, 'row-2-clone.log'), 'dotnet', ['build', '--no-restore', '-nologo'], {
      cwd: folder,
      env,
    });
    await refusal('hash', /error NU1403:/u);
    await refusal('missing', /error MSB3923:.*\b404\b/u);
  } finally {
    server.close();
    await once(server, 'close');
  }
  await refusal('offline', /error MSB3923:/u);
};

// the project committed, in a repository of its own
const committed = (folder) => {
  git(folder, ['-c', 'init.defaultBranch=main', 'init', '--quiet']);
  git(folder, ['add', '--all']);
  git(folder, [
    ...['-c', 'user.name=check-init', '-c', 'user.email=check-init@localhost'],
    ...['-c', 'commit.gpgsign=false', 'commit', '--quiet', '--message', 'init'],
  ]);
};

// a row from an empty folder to a project its gates passed: init, generate --check, Bead's
// libraries, the first resolution, the gates; row AGAIN inited a second time
const prepare = async (context, row, number) => {
  const { root, work, version, logs } = context;
  const folder = join(work, `row-${String(number)}`);
  const cli = join(root, 'builder', 'src', 'cli.ts');
  const name = NAMES[row.contract];
  const log = (step) => {
    return join(logs, `row-${String(number)}-${step}.log`);
  };
  const say = (step, started) => {
    console.log(
      `init: row ${String(number)}: ${step}, ${((Date.now() - started) / 1000).toFixed(1)} s`
    );
  };
  const timed = (step, action) => {
    const started = Date.now();
    const result = action();

    say(step, started);

    return result;
  };
  const env = context.envOf(row);

  mkdirSync(folder, { recursive: true });
  if (row.contract === 'B') {
    contractOf(root, folder, version);
  }
  if (row.language === 'csharp') {
    // ! what `dotnet new gitignore` writes, which leaves every package out of git
    writeFileSync(join(folder, '.gitignore'), '*.nupkg\n');
  }
  timed('init', () => {
    return runTo(log('init'), process.execPath, [cli, 'init', name, ...flagsOf(row)], {
      cwd: folder,
      env,
    });
  });
  timed('generate --check', () => {
    return runTo(log('generate'), process.execPath, [cli, 'generate', '--check'], {
      cwd: folder,
      env,
    });
  });
  if (row.language === 'typescript') {
    timed('npm install, dated', () => {
      return runTo(
        log('resolve'),
        process.execPath,
        npmAt(context, ['install', `--before=${context.before}`]),
        { cwd: folder, env }
      );
    });

    const packed = integrityOf(readFileSync(context.tarball()));
    const locked = lockedIntegrityOf(readFileSync(join(folder, 'package-lock.json'), 'utf8'));

    if (locked !== packed) {
      throw new StepError(
        `package-lock.json takes Bead at ${locked ?? 'no integrity'}, not the working tree's ${packed}`,
        log('resolve')
      );
    }
    timed('tsc --noEmit', () => {
      return runTo(log('gates'), ...npmCommandOf(['run', 'check']), { cwd: folder, env });
    });
  } else if (row.language === 'csharp') {
    const named = packagesInto(context, folder);

    timed('dotnet build', () => {
      return runTo(log('gates'), 'dotnet', ['build', '-nologo'], { cwd: folder, env });
    });

    const locks = lockedPackagesOf(nugetLockOf(folder));

    for (const each of named) {
      const packed = integrityOf(readFileSync(join(context.nupkg(), each)));
      const locked = locks.get(each);

      if (locked !== packed) {
        throw new StepError(
          `packages.lock.json takes ${each} at ${locked ?? 'no hash'}, not the working tree's ${packed}`,
          log('gates')
        );
      }
    }
  } else {
    const mirror = context.mirror();

    const lock = join(folder, 'Cargo.lock');

    cpSync(join(root, 'implementations/rust/Cargo.lock'), lock);
    timed('cargo fetch, seeded', () => {
      return runTo(log('resolve'), 'cargo', ['fetch'], { cwd: folder, env });
    });

    if (lockedCommitOf(readFileSync(lock, 'utf8')) !== mirror.commit) {
      // Cargo can resolve a tag from its shared cache before Git sees the URL rewrite.
      // Pin this row's lock to the mirror's commit without removing the cached tag.
      timed('cargo update Bead to the working tree', () => {
        return runTo(
          log('pin'),
          'cargo',
          ['update', '--package', 'francisdesjardins-bead', '--precise', mirror.commit],
          { cwd: folder, env }
        );
      });

      const locked = lockedCommitOf(readFileSync(lock, 'utf8'));

      if (locked !== mirror.commit) {
        throw new StepError(
          `Cargo.lock takes Bead at ${locked ?? 'no commit'}, not the working tree's ${mirror.commit}`,
          log('pin')
        );
      }
    }
    timed('cargo clippy, locked', () => {
      return runTo(
        log('gates'),
        'cargo',
        ['clippy', '--all-targets', '--locked', '--', '-D', 'warnings'],
        { cwd: folder, env }
      );
    });
    timed('cargo build, locked', () => {
      return runTo(log('build'), 'cargo', ['build', '--locked'], { cwd: folder, env });
    });

    // ! the Rust rows share one target, where rows of one contract write the same binary
    const binary = join('debug', `${NAMES[row.contract]}${WINDOWS ? '.exe' : ''}`);

    mkdirSync(join(folder, 'target', 'debug'), { recursive: true });
    cpSync(join(env.CARGO_TARGET_DIR, binary), join(folder, 'target', binary));
  }
  if (number === AGAIN || CLONED.includes(number)) {
    committed(folder);
  }
  if (number === AGAIN) {
    timed('init again, nothing to add', () => {
      const again = runTo(log('again'), process.execPath, [cli, 'init', name, ...flagsOf(row)], {
        cwd: folder,
        env,
      });
      const status = git(folder, ['status', '--porcelain']);

      if (!/^nothing to add$/mu.test(again)) {
        throw new StepError(
          'a second init with the same flags did not say nothing to add',
          log('again')
        );
      }
      if (status !== '') {
        throw new StepError(`a second init with the same flags changed:\n${status}`, log('again'));
      }
    });
  }
  if (CLONED.includes(number)) {
    const clone = join(work, `row-${String(number)}-clone`);
    const place = { cwd: clone, env: context.freshEnvOf(row) };

    git(work, ['clone', '--quiet', folder, clone]);
    if (row.language === 'typescript') {
      timed('a clone, from an empty cache', () => {
        runTo(log('clone'), process.execPath, npmAt(context, ['ci']), place);
        runTo(log('clone-gates'), ...npmCommandOf(['run', 'check']), place);
      });
    } else {
      const started = Date.now();
      await restoreCSharpClone(context, clone);
      say(
        'a clone downloads from HTTP into an empty cache and refuses a wrong hash, missing file or unreachable address',
        started
      );
    }
  }

  return { row, number, folder, env, command: commandOf(row, folder) };
};

// ── Processes ──────────────────────────────────────────────────────────────────

// a process's start up to its addresses, or a client's up to its answers
export const START_MS = 60_000;

// each answer once its client started: past it, a call has outlived its timeout
export const ANSWER_MS = 30_000;

// a server's exit once SIGTERM reached it
export const STOP_MS = 15_000;

// ! the ports a run of this process gave, never given again, even after their processes stopped
const TAKEN = new Set();

// a project's process, its output kept: `until` waits for a test of it, `ended` its end
const launch = (project, variables) => {
  const [command, args] = project.command;
  const child = spawn(command, args, {
    cwd: project.folder,
    env: { ...project.env, ...variables },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output = { stdout: '', stderr: '' };
  const listeners = new Set();
  const notify = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    output.stdout += chunk;
    notify();
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    output.stderr += chunk;
    notify();
  });

  const ended = new Promise((resolveEnd) => {
    child.on('error', (error) => {
      resolveEnd({ code: null, signal: null, error });
    });
    child.on('close', (code, signal) => {
      resolveEnd({ code, signal });
    });
  });
  let done = false;

  void ended.then(() => {
    done = true;
    notify();
  });

  // whether `test` holds of the output within `ms`; false once the process ended without
  const until = (test, ms) => {
    return new Promise((resolveUntil) => {
      const check = () => {
        if (test(output)) {
          finish(true);
        } else if (done) {
          finish(false);
        }
      };
      const timer = setTimeout(() => {
        finish(false);
      }, ms);
      const finish = (held) => {
        clearTimeout(timer);
        listeners.delete(check);
        resolveUntil(held);
      };

      listeners.add(check);
      check();
    });
  };

  // within `ms`, its end; undefined past it
  const endedWithin = (ms) => {
    let timer;

    return Promise.race([
      ended,
      new Promise((resolveLimit) => {
        timer = setTimeout(resolveLimit, ms, undefined);
      }),
    ]).finally(() => {
      clearTimeout(timer);
    });
  };

  return { child, output, until, endedWithin, isDone: () => done };
};

// a serving process stopped: on Linux by SIGTERM, exit 0 within STOP_MS; on Windows its process
// ended. What went wrong, or undefined
export const stopped = async (process_, { windows = WINDOWS } = {}) => {
  if (process_.isDone()) {
    return 'it had ended before its stop';
  }
  if (windows) {
    process_.child.kill();

    const end = await process_.endedWithin(STOP_MS);

    return end === undefined
      ? `it did not exit within ${String(STOP_MS / 1000)} s of its kill`
      : undefined;
  }
  process_.child.kill('SIGTERM');

  const end = await process_.endedWithin(STOP_MS);

  if (end === undefined) {
    process_.child.kill('SIGKILL');

    return `it did not exit within ${String(STOP_MS / 1000)} s of SIGTERM`;
  }

  return end.code === 0 ? undefined : `it exited ${String(end.code ?? end.signal)} after SIGTERM`;
};

// a listener that is no Bead server: `answer` is given each connection, and `reached` the first
const peerOf = async (answer) => {
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    answer(socket);
  });
  server.listen({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const reached = once(server, 'connection');

  return {
    port: server.address().port,
    reached,
    isReached: () => {
      return sockets.size > 0;
    },
    end: () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      return new Promise((closed) => {
        server.close(closed);
      });
    },
  };
};

// a loopback peer answering Demo/Echo through the project's generated service
const echoPeerOf = async (project, answer) => {
  const { createWiring } = await import(
    pathToFileURL(join(project.folder, 'generated/bead_wiring.ts')).href
  );
  const port = await freePortOf(TAKEN);
  const wiring = createWiring({
    services: {
      demo: {
        server: () => {
          return {
            resolvers: () => {
              return { echo: answer };
            },
          };
        },
      },
    },
    transports: {
      server: { webSocket: { start: { address: '127.0.0.1', port } } },
      client: { webSocket: { connect: { host: '127.0.0.1', port } } },
    },
  });

  try {
    await wiring.start();
  } catch (error) {
    await wiring.stop();
    throw error;
  }

  return { port, end: wiring.stop };
};

/** The prepared row 1 peer for a project of both sides over a WebSocket, on Demo's contract. */
export const loopbackFixtureOf = ({ row }, fixture) => {
  return row.contract === 'A' &&
    row.side === 'both' &&
    row.gateway === 'no' &&
    row.transports.join() === 'websocket'
    ? fixture
    : undefined;
};

// a project of both sides over a WebSocket alone, with a failed and interrupted start and, when
// the Demo fixture is available, a peer's answer, application failure and refused connect
const endsOf = async (project, fixture) => {
  const problems = [];
  const playing = async (open, play, attempt = 1) => {
    const listen = await freePortOf(TAKEN);
    const peer = await open();
    let again = false;
    const process_ = launch(
      project,
      variablesOf(project.row, {
        listen: { websocket: listen },
        connect: { websocket: peer.port },
      })
    );

    try {
      const problem = await play(process_, peer);

      // a port drawn and taken since is a start that fails too, and tells nothing of the peer
      again = problem !== undefined && attempt < 3 && isPortTaken(process_.output.stderr);
      if (problem !== undefined && !again) {
        problems.push(
          `${problem}\n${outputOf(`row ${String(project.number)}'s process`, process_)}`
        );
      }
    } finally {
      if (!process_.isDone()) {
        process_.child.kill('SIGKILL');
      }
      await peer.end();
      if ((await process_.endedWithin(STOP_MS)) === undefined) {
        problems.push('the client did not exit after SIGKILL');
      }
    }
    if (again) {
      await playing(open, play, attempt + 1);
    }
  };

  await playing(
    () => {
      return peerOf((socket) => {
        socket.destroy();
      });
    },
    async (process_, peer) => {
      const end = await process_.endedWithin(START_MS);
      const last = process_.output.stderr.trimEnd().split(/\r?\n/u).at(-1);

      return end?.code === 1 &&
        peer.isReached() &&
        last.startsWith(`${NAMES[project.row.contract]}: `)
        ? undefined
        : 'its peer cut its connect, and it did not exit 1 on a line that says why';
    }
  );
  if (!WINDOWS) {
    await playing(
      () => {
        return peerOf(() => {});
      },
      async (process_, peer) => {
        await Promise.race([peer.reached, process_.endedWithin(START_MS)]);

        const problem = await stopped(process_);

        return problem === undefined ? undefined : `amid its start, ${problem}`;
      }
    );
  }
  const fixturesStarted = performance.now();
  if (fixture !== undefined) {
    for (const { answer, printed } of [
      {
        answer: async (_request, response) => {
          await response('{\n"text":"first\u202e\u2066"\n}');
        },
        printed: String.raw`echo: {\n\"text\":\"first\u202e\u2066\"\n}`,
      },
      {
        answer: async (_request, response) => {
          await response(null, { code: 1, detail: 'first\u202e\u2066\nsecond' });
        },
        printed: String.raw`echo: server application failure 1 (service 1, procedure 1): first\u202e\u2066\nsecond`,
      },
    ]) {
      await playing(
        () => {
          return echoPeerOf(fixture, answer);
        },
        async (process_) => {
          const answered = await process_.until(({ stdout }) => {
            return /\necho: [^\n]*\n/u.test(stdout);
          }, ANSWER_MS);
          const problem = await stopped(process_);
          const lines = process_.output.stdout.trimEnd().split(/\r?\n/u).slice(1);

          return answered && lines.length === 1 && lines[0] === printed
            ? problem
            : `the client must print one line, ${printed}`;
        }
      );
    }
    await playing(
      () => {
        return peerOf((socket) => {
          socket.once('data', () => {
            socket.end(
              'HTTP/1.1 503 Service Unavailable\r\nBead-Refusal: busy\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'
            );
          });
        });
      },
      async (process_) => {
        const end = await process_.endedWithin(START_MS);
        const last = process_.output.stderr.trimEnd().split(/\r?\n/u).at(-1);

        return end?.code === 1 && /^demo: .*\bbusy\b/u.test(last)
          ? undefined
          : 'the client must print the connect refusal mark';
      }
    );
  }
  if (problems.length > 0) {
    return `row ${String(project.number)}, loopback fixtures: ${problems.join('; ')}`;
  }
  if (fixture !== undefined) {
    const seconds = ((performance.now() - fixturesStarted) / 1000).toFixed(2);
    console.log(
      `init: row ${String(project.number)}, the peer answer, failure and refused connect: ok (${seconds} s)`
    );
  }
  console.log(
    `init: row ${String(project.number)}, a start that does not come: ok, exit 1 where it failed${WINDOWS ? '' : ', exit 0 by SIGTERM amid it'}`
  );

  return undefined;
};

// what a process wrote, indented, for a failure's line
const outputOf = (label, process_) => {
  return [
    `  ${label}'s standard output:`,
    ...process_.output.stdout.split(/\r?\n/u).map((line) => {
      return `    ${line}`;
    }),
    `  ${label}'s standard error:`,
    ...process_.output.stderr.split(/\r?\n/u).map((line) => {
      return `    ${line}`;
    }),
  ].join('\n');
};

// a process started and waited for until each of its server transports and its gateway listen;
// a port taken between its draw and its bind gets at most two fresh draws, once the child ends
export const started = async (project, { variablesOf, redraw }) => {
  for (let attempt = 1; ; attempt += 1) {
    const process_ = launch(project, variablesOf());
    const held = await process_.until(({ stdout }) => {
      return showsAll(stdout, listensOf(project.row));
    }, START_MS);

    if (held || attempt === 3 || !process_.isDone() || !isPortTaken(process_.output.stderr)) {
      return { process_, held };
    }
    await redraw();
  }
};

// a host's images, those the machine lacks: the registry is asked three times, since it refuses or
// drops a pull now and then, and the third failure is the run's
const pulled = (log, { kinds, place }) => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      runTo(log, 'docker', ['compose', 'pull', '--policy', 'missing', ...kinds], place);

      return;
    } catch (error) {
      if (attempt === 3) {
        throw error;
      }
      console.log(`init: a pull failed, asked again: ${log}:\n${tailOf(log)}`);
    }
  }
};

// a run's brokers, each host's kinds by `docker compose up -d --wait` in its project; the hosts
// asked, pushed onto `up` before each is asked, so a host that failed half way is taken down too
const brokersUp = (plan, options) => {
  const kinds = new Map();

  for (const [kind, host] of Object.entries(plan.hosts)) {
    kinds.set(host, [...(kinds.get(host) ?? []), kind]);
  }
  for (const [host, each] of kinds) {
    const place = { cwd: options.projectOf(host).folder, env: process.env };

    pulled(options.log(`pull-${String(host)}`), { kinds: each, place });
    options.up.push(host);
    try {
      runTo(
        options.log(`up-${String(host)}`),
        'docker',
        ['compose', 'up', '-d', '--wait', ...each],
        place
      );
    } catch (error) {
      // ! before its brokers go down, and with them what they said: compose tells an exit's code alone
      const said = options.log(`said-${String(host)}`);

      runTo(said, 'docker', ['compose', 'logs', '--no-color', '--tail', '40', ...each], place);

      throw new Error(`${saidOf(error)}\nits brokers said, ${said}:\n${tailOf(said, 90)}`);
    }
  }
};

// the ports of a run's processes, by their numbers: each transport that listens, and the gateway
const portsOf = async (plan, numbers = plan.order) => {
  const listen = {};
  const gateways = {};

  for (const number of numbers) {
    const row = plan.rows[number];

    listen[number] = {};
    if (row.side === 'client') {
      continue;
    }
    for (const kind of row.transports) {
      if (!isBroker(kind)) {
        listen[number][kind] = await freePortOf(TAKEN);
      }
    }
    if (row.gateway === 'yes') {
      gateways[number] = await freePortOf(TAKEN);
    }
  }

  return { listen, gateways };
};

// a run in words: its client, its server, the transports they share, and each helper
const runTitleOf = (plan) => {
  const { client, server } = plan;
  const transports = plan.rows[client].transports.filter((kind) => {
    return plan.rows[server].transports.includes(kind);
  });
  const helped = Object.entries(plan.helpers)
    .filter(([, number]) => {
      return number !== client;
    })
    .map(([kind, number]) => {
      return `, ${kind} served by row ${String(number)}`;
    })
    .join('');

  return `row ${String(client)}'s client against row ${String(server)}'s server over ${transports.join(', ')}${helped}`;
};

// the client's answers and the server's reports of a run whose processes serve. What went wrong
const heardOf = async (plan, processes) => {
  const { client, server } = plan;
  const problems = [];
  const calling = processes.get(client);
  const answered = await calling.until(({ stdout }) => {
    return answeredIn(stdout, plan.rows[client], plan.rows[server]);
  }, ANSWER_MS);
  const reports = reportsOf(plan.rows[server]);
  const seen =
    reports.length === 0 ||
    (await processes.get(server).until(({ stderr }) => {
      return reportsIn(stderr, reports) > 0;
    }, ANSWER_MS));

  if (!answered) {
    problems.push(`the client's answers did not come within ${String(ANSWER_MS / 1000)} s`);
  }
  if (!seen) {
    problems.push('the server did not report the resolver not written yet');
  }
  if (client !== server && plan.rows[client].side === 'client') {
    const end = await calling.endedWithin(STOP_MS);

    if (end === undefined || end.code !== 0) {
      problems.push('the client alone did not exit 0 after its calls');
    }
  }

  return problems;
};

// each process of a run stopped, in reverse order, a client alone ended; then its brokers down.
// What went wrong
const tornDown = async (plan, options) => {
  const problems = [];

  for (const number of [...options.processes.keys()].reverse()) {
    const process_ = options.processes.get(number);

    if (number === plan.client && plan.rows[number].side === 'client') {
      if (!process_.isDone()) {
        process_.child.kill();
      }
      continue;
    }

    const stop = await stopped(process_);

    if (stop !== undefined) {
      problems.push(`row ${String(number)}'s process: ${stop}`);
    }
  }
  for (const host of [...options.up].reverse()) {
    try {
      runTo(options.log(`down-${String(host)}`), 'docker', ['compose', 'down', '--volumes'], {
        cwd: options.projectOf(host).folder,
        env: process.env,
      });
    } catch (error) {
      problems.push(saidOf(error));
    }
  }

  return problems;
};

// one run of a plan: its brokers up, its processes started in order, the client's answers and the
// server's reports read, each process stopped in reverse order, its brokers down. Its failure, in
// words, or undefined
const runOne = async (context, plan) => {
  const { client, server } = plan;
  const log = (step) => {
    return join(context.logs, `run-${String(client)}-${String(server)}-${step}.log`);
  };
  const problems = [];
  const processes = new Map();
  const up = [];

  try {
    brokersUp(plan, { projectOf: context.projectOf, log, up });

    // ! the stranger is refused each of the name's filters before any process links: a broker that
    // grants one judges the read only as it delivers (spec 15.31)
    if (plan.hosts.mqtt !== undefined) {
      const asked = {
        ...context.stranger,
        filters: nameFiltersOf(NAMES[plan.rows[plan.server].contract]),
        broker: 'the MQTT broker',
      };
      const problem = subackProblemOf(await subackOf(MQTT_PORT, asked), asked);

      if (problem !== null) {
        throw new Error(problem);
      }
    }

    const { listen, gateways } = await portsOf(plan);

    for (const number of plan.order) {
      const project = context.projectOf(number);
      const { process_, held } = await started(project, {
        variablesOf: () => {
          return {
            ...project.dotenv,
            ...variablesOf(project.row, {
              listen: listen[number],
              connect: connectOf(plan, number, listen),
              gateway: gateways[number],
            }),
            ...linksOf(plan, number),
          };
        },
        redraw: async () => {
          const fresh = await portsOf(plan, [number]);

          Object.assign(listen, fresh.listen);
          Object.assign(gateways, fresh.gateways);
        },
      });

      processes.set(number, process_);
      if (!held) {
        problems.push(
          `row ${String(number)}'s process did not serve within ${String(START_MS / 1000)} s`
        );
        break;
      }
    }
    if (problems.length === 0) {
      problems.push(...(await heardOf(plan, processes)));
    }
  } catch (error) {
    problems.push(saidOf(error));
  } finally {
    problems.push(...(await tornDown(plan, { projectOf: context.projectOf, log, processes, up })));
  }
  if (problems.length > 0) {
    return `${runTitleOf(plan)}: ${problems.join('; ')}\n${[...processes]
      .map(([number, process_]) => {
        return outputOf(`row ${String(number)}'s process`, process_);
      })
      .join('\n')}`;
  }
  console.log(
    `init: ${runTitleOf(plan)}: ok, ${WINDOWS ? 'each server ended' : 'each server stopped by SIGTERM, exit 0'}`
  );

  return undefined;
};

// each row's client against each row's server on its contract, each run afresh: the plans first,
// each host's `.env` given every guest's user and the stranger, then each run. The failures, in
// words
const runAll = async (context, projects) => {
  const failures = [];
  const stranger = { user: STRANGER, password: drawPassword() };
  const projectOf = (number) => {
    return projects.find((project) => {
      return project.number === number;
    });
  };
  const pairs = pairsOf(projects);
  const plans = [];

  for (const project of projects) {
    const file = join(project.folder, '.env');

    project.dotenv = existsSync(file) ? envOf(readFileSync(file, 'utf8')) : {};
    if (
      project.row.side === 'client' &&
      !pairs.some(({ client }) => {
        return client === project.number;
      })
    ) {
      failures.push(`row ${String(project.number)}'s client has no server among the rows run`);
    }
  }
  for (const pair of pairs) {
    try {
      plans.push(planOf(projects, pair));
    } catch (error) {
      failures.push(error.message);
    }
  }

  const envs = new Map(
    projects.map((project) => {
      return [project.number, project.dotenv];
    })
  );

  for (const [host, lines] of moreOf(plans)) {
    const file = join(projectOf(host).folder, '.env');
    const text = readFileSync(file, 'utf8');

    appendFileSync(
      file,
      [
        ...(text === '' || text.endsWith('\n') ? [] : ['']),
        "# check-init: the other rows' users on this project's brokers",
        ...moreLinesOf(lines, { envs, stranger }),
        '',
      ].join('\n')
    );
  }
  for (const plan of plans) {
    const failure = await runOne({ ...context, projectOf, stranger }, plan);

    if (failure !== undefined) {
      failures.push(failure);
    }
  }
  const fixture = projects.find(({ number }) => {
    return number === AGAIN;
  });
  for (const project of projects) {
    const { gateway, side, transports } = project.row;

    if (side === 'both' && gateway === 'no' && transports.join() === 'websocket') {
      const failure = await endsOf(project, loopbackFixtureOf(project, fixture));

      if (failure !== undefined) {
        failures.push(failure);
      }
    }
  }

  return failures;
};

// ── Command line ───────────────────────────────────────────────────────────────

// a count and its noun, in the plural but for one
const countOf = (count, noun) => {
  return `${String(count)} ${noun}${count === 1 ? '' : 's'}`;
};

// the arguments: the rows asked, the work folder, or --rows
export const argumentsOf = (args) => {
  const asked = [];
  let work;
  let rows = false;

  for (let index = 0; index < args.length; index += 1) {
    const each = args[index];

    if (each === '--rows') {
      rows = true;
    } else if (each === '--work') {
      work = args[index + 1];
      index += 1;
      if (work === undefined) {
        throw new UsageError('--work names a folder');
      }
    } else if (/^[1-9][0-9]*$/u.test(each)) {
      asked.push(Number(each));
    } else {
      throw new UsageError(`check-init takes row numbers, --work <folder> or --rows, not ${each}`);
    }
  }
  if (rows && (asked.length > 0 || work !== undefined)) {
    throw new UsageError('--rows takes nothing beside it');
  }

  return { asked, work, rows };
};

const main = async () => {
  const input = readInput(ROOT);
  const { asked, work: given, rows } = argumentsOf(process.argv.slice(2));

  if (rows) {
    const problems = rowProblemsOf(input);

    for (const problem of problems) {
      console.error(`init: ${problem}`);
    }
    if (problems.length > 0) {
      return 1;
    }
    const runs = runsOf(
      input.rows,
      input.rows.map((_, index) => {
        return index + 1;
      })
    );

    console.log(
      `init: ${String(input.rows.length)} rows cover every pair of two factors' levels, ${countOf(runs.length, 'run')}`
    );

    return 0;
  }

  const numbers = selectedOf(input, asked);
  const versions = versionsOf(ROOT);
  const differing = Object.entries(versions).filter(([, version]) => {
    return version !== versions.beadc;
  });

  if (differing.length > 0) {
    throw new Error(
      `beadc is ${versions.beadc}; ${differing
        .map(([part, version]) => {
          return `${part} is ${String(version)}`;
        })
        .join(', ')}`
    );
  }

  const version = versions.beadc;
  const work = given === undefined ? mkdtempSync(join(tmpdir(), 'bead-init-')) : resolve(given);
  const logs = join(work, 'logs');
  const release = join(work, 'release');

  mkdirSync(release, { recursive: true });
  console.log(`init: rows ${numbers.join(', ')} under ${work}`);

  const once = (make) => {
    let made;

    return () => {
      made ??= make();

      return made;
    };
  };
  const mirror = once(() => {
    return mirrorRust(ROOT, work, version);
  });
  const toolchain = process.env.RUSTUP_TOOLCHAIN ?? toolchainOf(ROOT);
  const csharpEnv = once(() => {
    return csharpEnvOf(work);
  });
  const typescriptEnv = once(() => {
    return typescriptEnvOf(work);
  });
  const context = {
    root: ROOT,
    work,
    version,
    logs,
    before: cooledOf(git(ROOT, ['log', '-1', '--format=%cI', 'HEAD']).trim()),
    tarball: once(() => {
      return packTypeScript(ROOT, release, version, logs);
    }),
    nupkg: once(() => {
      return packCSharp(ROOT, release, logs);
    }),
    mirror,
    envOf: (row) => {
      if (row.language === 'csharp') {
        return csharpEnv();
      }
      if (row.language === 'rust') {
        const { url } = mirror();

        return {
          ...process.env,
          RUSTUP_TOOLCHAIN: toolchain,
          CARGO_TARGET_DIR: resolve(process.env.CARGO_TARGET_DIR ?? join(work, 'target')),
          CARGO_NET_GIT_FETCH_WITH_CLI: 'true',
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: `url.${url}.insteadOf`,
          GIT_CONFIG_VALUE_0: beadGitOf(ROOT),
        };
      }

      return typescriptEnv();
    },
    freshEnvOf: (row) => {
      return row.language === 'csharp' ? csharpEnvOf(work) : typescriptEnvOf(work);
    },
  };
  const projects = [];
  const failures = [];
  const cargo = process.env.CARGO_HOME ?? join(homedir(), '.cargo');
  const before = tagsHeldByCargo(cargo, version);

  try {
    for (const number of numbers) {
      const row = input.rows[number - 1];

      console.log(`init: ${titleOf(row, number)}`);
      try {
        projects.push(await prepare(context, row, number));
      } catch (error) {
        failures.push(`${titleOf(row, number)}: ${saidOf(error)}`);
      }
    }
  } finally {
    // * nothing fetches once the projects are built
    if (
      numbers.some((number) => {
        return input.rows[number - 1].language === 'rust';
      })
    ) {
      forgottenByCargo(cargo, { before, commit: mirror().commit, version });
    }
  }
  failures.push(...(await runAll(context, projects)));
  for (const failure of failures) {
    console.error(`init: FAIL ${failure}`);
  }
  if (failures.length > 0) {
    console.error(
      `init: ${countOf(failures.length, 'failure')}; the projects and logs are under ${work}`
    );

    return 1;
  }
  const runs = runsOf(
    numbers.map((number) => {
      return input.rows[number - 1];
    }),
    numbers
  );

  console.log(
    `init: ${countOf(numbers.length, 'row')} written, held, resolved, gated and run, ${numbers.join(', ')}; ${countOf(runs.length, 'run')}`
  );
  if (given === undefined) {
    try {
      rmSync(work, { recursive: true, force: true });
    } catch (error) {
      console.error(`init: ${work} not taken out: ${error.message}`);
    }
  }

  return 0;
};

if (import.meta.main) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(`init: ${error.message}`);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  }
}
