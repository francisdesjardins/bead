#!/usr/bin/env node
// Each half of examples/hello as a client of each half as a server: the TypeScript, the C# and the
// Rust ones, nine pairs. A half is one program, which serves, calls itself and prints what each call
// gave, until a signal ends it. What a half prints of its calls, then a line for each answer its
// gateway gives, is tools/hello-transcript.txt, byte for byte. Node alone, no dependency: run from
// anywhere once the halves are built, the Rust half's binary under its target folder,
// CARGO_TARGET_DIR's where it is set. HELLO_RUST, set to anything but `built`, leaves the Rust half
// out: four pairs. A tool that has other halves to play imports `play` and `SIDES`, and adds its own.
//
//   node tools/hello-pairs.mjs
//
// Each half is started once as a server, on ports of its own, its client its own. Each half is then
// started against it, a process of its own whose client connects to that server's port. Its two
// address lines name the ports it was given, the lines of its calls are the transcript's, and its
// standard error is empty. The server's gateway is asked last, what a person asks with curl, and its
// standard error holds the line of its nameless call alone.
//
// Each of hello's own halves is started once more against a peer that cuts its client's connect, a
// remote client on its server: it exits 1, its last line why, and the remote client sees its connection
// closed, 1001. On Linux each process is stopped by SIGTERM and exits 0 within 15 s, and each of
// hello's own halves is started again against a peer that never answers, and stopped amid its start.
// Windows gives a child no SIGTERM, so there a process is ended, its exit unread.
//
// One line a pair and a start, `ok` or `FAIL`, what failed, and what the process wrote to its
// standard error indented under it. Two processes are alive at once. Exit 1 when any failed.

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { freePortOf, isPortTaken } from './free-port.mjs';

// ── Sides ─────────────────────────────────────────────────────────────────────

const HELLO = new URL('../examples/hello/', import.meta.url);
const WINDOWS = process.platform === 'win32';

// the document of the procedures a gateway takes, which beadc embeds in each half and each gateway
// serves byte for byte: read from the TypeScript half, for the three. generated/openapi.json is the whole
// contract's
const DOCUMENT = Buffer.from(
  JSON.parse(
    /^export const OPENAPI_DOCUMENT = (".*");$/mu.exec(
      readFileSync(new URL('typescript/generated/bead_http.ts', HELLO), 'utf8')
    )[1]
  )
);

// what a person asks the gateway with curl, in this order, each its own exchange and its own Bead
// connection (decision 0037): a greeting; one given no name, whose command the gateway's connection
// answers SERVICE_UNKNOWN, so its resolver fails; a count past its rule and one within it, which
// the hook refuses first, since no exchange's connection was greeted; the rpc beadc.yaml leaves
// out, which has no route; and the document
const ASKED = [
  ['POST', '/api/Hello/sayHello', '{"name":"Ada"}'],
  ['POST', '/api/Hello/sayHello', '{}'],
  ['POST', '/api/Hello/countDown', '{"from":11}'],
  ['POST', '/api/Hello/countDown', '{"from":3}'],
  ['POST', '/api/Hello/listGreeted', '{}'],
  ['GET', '/openapi.json'],
];

// ! the transcript's lines, a half's calls then an answer to each of ASKED: every half writes LF on
// every platform, and the root's `eol=lf` keeps the file so
const TRANSCRIPT = readFileSync(new URL('hello-transcript.txt', import.meta.url), 'utf8')
  .split('\n')
  .slice(0, -1);
const CALLS = TRANSCRIPT.slice(0, -ASKED.length);
const ANSWERS = TRANSCRIPT.slice(-ASKED.length);

// ! what the server writes as the nameless call's resolver fails, by its router's error event: its
// gateway's second exchange, its connection's handle the in-memory transport's second
const GATEWAY_STDERR =
  'type=MEMORY;ip=127.0.0.1;ordinal=2: client protocol failure 18 SERVICE_UNKNOWN: no service 1\n';

// a half's lines once started, and the end of one whose start failed
const LINES_MS = 30_000;

// a half's exit once SIGTERM reached it
const STOP_MS = 15_000;

// ! the ports this run gave, never given again
const TAKEN = new Set();

// whether the Rust half's pairs are played: unless HELLO_RUST says otherwise, where it is not built
export const RUST = process.env.HELLO_RUST === undefined || process.env.HELLO_RUST === 'built';

// the Rust half's target folder: CARGO_TARGET_DIR where it is set, read from the Rust half's folder
// as cargo reads it there
export const RUST_TARGET = resolve(
  fileURLToPath(new URL('rust/', HELLO)),
  process.env.CARGO_TARGET_DIR || 'target'
);

// the path of a file of hello's, absolute: a half runs from any folder
const pathOf = (file) => {
  return fileURLToPath(new URL(file, HELLO));
};

// a Rust binary, as cargo builds it into RUST_TARGET
export const rustOf = (name) => {
  return resolve(RUST_TARGET, 'debug', WINDOWS ? `${name}.exe` : name);
};

// hello's own halves, as each one's build leaves it: its command and its arguments
export const SIDES = new Map([
  ['TypeScript', { command: 'node', args: [pathOf('typescript/dist/hello.mjs')] }],
  ['C#', { command: 'dotnet', args: [pathOf('dotnet/bin/Debug/net10.0/Hello.dll')] }],
  ...(RUST ? [['Rust', { command: rustOf('hello'), args: [] }]] : []),
]);

// ── Processes ─────────────────────────────────────────────────────────────────

// every process alive, ended on the way out whatever failed
const ALIVE = new Set();

// a half started on ports of its own, its client's port `connect`, or its own server's
const launch = async ({ args, command }, { connect } = {}) => {
  const listen = await freePortOf(TAKEN);
  const gateway = await freePortOf(TAKEN);
  const child = spawn(command, args, {
    cwd: HELLO,
    env: {
      ...process.env,
      BEAD_WEB_SOCKET_LISTEN_PORT: String(listen),
      BEAD_WEB_SOCKET_PORT: String(connect ?? listen),
      BEAD_GATEWAY_LISTEN_PORT: String(gateway),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const listeners = new Set();
  const notify = () => {
    for (const listener of listeners) {
      listener();
    }
  };
  const half = { gateway, listen, notify, stderr: '', stdout: '' };

  ALIVE.add(child);
  for (const stream of ['stdout', 'stderr']) {
    child[stream].setEncoding('utf8').on('data', (chunk) => {
      half[stream] += chunk;
      notify();
    });
  }

  const endedAs = (end) => {
    ALIVE.delete(child);
    half.end = end;
    notify();
  };

  child.on('error', (error) => {
    endedAs(`could not start: ${error.message}`);
  });
  child.on('close', (status, signal) => {
    endedAs(signal === null ? `exit ${String(status)}` : `killed by ${signal}`);
  });

  // waits until `test` holds, false past `ms`
  half.until = (test, ms) => {
    return new Promise((settle) => {
      const finish = (held) => {
        clearTimeout(timer);
        listeners.delete(check);
        settle(held);
      };
      const check = () => {
        if (test()) {
          finish(true);
        }
      };
      const timer = setTimeout(finish, ms, false);

      listeners.add(check);
      check();
    });
  };
  half.ended = (ms) => {
    return half.until(() => {
      return half.end !== undefined;
    }, ms);
  };
  half.kill = (signal) => {
    child.kill(signal);
  };

  return half;
};

// a half started and heard from, its first line written, `peer` reached or its end: started again,
// on other ports, where another process took one of its own meanwhile
// ! the peer tells the half's listeners: a half amid its start writes nothing, and its own connect
// ends after 30 s
const launched = async (side, { connect, peer } = {}) => {
  for (let attempt = 1; ; attempt += 1) {
    const half = await launch(side, { connect });

    peer?.told.add(half.notify);
    await half.until(() => {
      return half.end !== undefined || half.stdout !== '' || peer?.isReached() === true;
    }, LINES_MS);

    if (half.end === undefined || attempt === 3 || !isPortTaken(half.stderr)) {
      return half;
    }
  }
};

// the lines of `half` once it made its calls: its two addresses, then CALLS
const linesOf = async (half) => {
  const count = CALLS.length + 2;

  await half.until(() => {
    return half.end !== undefined || half.stdout.split('\n').length > count;
  }, LINES_MS);

  if (half.end !== undefined) {
    throw new Error(`it ended before its calls were made, ${half.end}`);
  }

  const lines = half.stdout.split('\n').slice(0, -1);

  if (lines.length < count) {
    throw new Error(
      `it still ran after ${String(LINES_MS / 1000)} s, its last line ${JSON.stringify(lines.at(-1) ?? '')}`
    );
  }

  return lines;
};

// where `written` first parts from what was `owed`, in words; undefined where it does not
const differenceOf = (written, owed) => {
  const at = Array.from({ length: Math.max(written.length, owed.length) }).findIndex((_, index) => {
    return written[index] !== owed[index];
  });

  return at === -1
    ? undefined
    : `${JSON.stringify(written[at] ?? 'nothing')} where ${JSON.stringify(owed[at] ?? 'nothing')} was owed`;
};

// what a half printed, held to the ports it was given and to the transcript
const requireLines = (half, lines) => {
  const difference = differenceOf(lines, [
    `webSocket listens at 127.0.0.1:${String(half.listen)}`,
    `gateway listens at 127.0.0.1:${String(half.gateway)}`,
    ...CALLS,
  ]);

  if (difference !== undefined) {
    throw new Error(`it printed ${difference}`);
  }
};

// `half` stopped: on Linux by SIGTERM, exit 0 within STOP_MS; on Windows ended
const stop = async (half) => {
  half.kill('SIGTERM');

  if (!(await half.ended(STOP_MS))) {
    throw new Error(`it did not exit within ${String(STOP_MS / 1000)} s of its stop`);
  }
  if (!WINDOWS && half.end !== 'exit 0') {
    throw new Error(`${half.end} after SIGTERM`);
  }
};

const requireStderr = (half, owed) => {
  if (half.stderr !== owed) {
    throw new Error(
      owed === ''
        ? 'it wrote to its standard error'
        : "it wrote to its standard error other than its nameless gateway call's line"
    );
  }
};

// a listener that is no Bead server, its connections kept, which it never answers; `told` hears of each
const peerOf = async () => {
  const sockets = new Set();
  const told = new Set();
  let isCut = false;
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    if (isCut) {
      socket.destroy();
    }
    for (const tell of told) {
      tell();
    }
  });

  server.listen({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');

  return {
    // each connection cut, and each new one
    // ! .NET asks again on a new connection where its first is cut before its request came
    cut: () => {
      isCut = true;
      for (const socket of sockets) {
        socket.destroy();
      }
    },
    end: () => {
      server.close();
    },
    isReached: () => {
      return sockets.size > 0;
    },
    port: server.address().port,
    told,
  };
};

// ── Gateway ───────────────────────────────────────────────────────────────────

// the gateway on `port` asked each of ASKED, a line for each answer: its status, its type and its
// body, or, for the document, whether it is beadc's byte for byte
const answersOf = async (port) => {
  const lines = [];

  for (const [method, path, body] of ASKED) {
    const response = await fetch(`http://127.0.0.1:${String(port)}${path}`, {
      method,
      signal: AbortSignal.timeout(LINES_MS),
      ...(body === undefined ? {} : { body, headers: { 'content-type': 'application/json' } }),
    });
    const content = Buffer.from(await response.arrayBuffer());
    const asked = body === undefined ? `${method} ${path}` : `${method} ${path} ${body}`;
    const answer =
      path === '/openapi.json'
        ? content.equals(DOCUMENT)
          ? "beadc's, byte for byte"
          : `other than beadc's, ${String(content.length)} bytes`
        : content.toString('utf8');

    lines.push(
      `${asked}: ${String(response.status)} ${response.headers.get('content-type') ?? 'no type'}, ${answer}`
    );
  }

  return lines;
};

// ── Plays ─────────────────────────────────────────────────────────────────────

// one play of a half, `ok` or `FAIL` on its line: whether it held. The half is ended with it
const played = async (title, { half, play }) => {
  try {
    await play(half);
    console.log(`ok   ${title}`);

    return true;
  } catch (error) {
    console.log(`FAIL ${title}: ${error instanceof Error ? error.message : String(error)}`);
    if (half.stderr !== '') {
      console.log('  its standard error:');
      console.log(half.stderr.trimEnd().replace(/^/gmu, '    '));
    }

    return false;
  }
};

// a half as a server, then each of `sides` as its client: how many plays failed
const servedBy = async (sides, [name, side]) => {
  const server = await launched(side);
  let failures = 0;
  const count = (held) => {
    failures += held ? 0 : 1;
  };
  const isServing = await played(`${name} server, its own client`, {
    half: server,
    play: async () => {
      requireLines(server, await linesOf(server));
    },
  });

  count(isServing);

  for (const [clientName, client] of isServing ? sides : []) {
    const half = await launched(client, { connect: server.listen });

    count(
      await played(`${clientName} client, ${name} server`, {
        half,
        play: async () => {
          requireLines(half, await linesOf(half));
          await stop(half);
          requireStderr(half, '');
        },
      })
    );
    half.kill('SIGKILL');
  }

  if (isServing) {
    count(
      await played(`${name} server, its gateway and its stop`, {
        half: server,
        play: async () => {
          const difference = differenceOf(await answersOf(server.gateway), ANSWERS);

          if (difference !== undefined) {
            throw new Error(`its gateway answered ${difference}`);
          }

          await stop(server);
          requireStderr(server, GATEWAY_STDERR);
        },
      })
    );
  }
  server.kill('SIGKILL');

  return failures;
};

// a half whose client is connecting to a peer that never answers, its server listening: `play` given
// both. How many plays failed
const amidStart = async ([name, side], { play, what }) => {
  const peer = await peerOf();
  const half = await launched(side, { connect: peer.port, peer });
  const held = await played(`${name}, ${what}`, {
    half,
    play: async () => {
      if (!(await half.until(peer.isReached, LINES_MS))) {
        throw new Error('its client reached no peer');
      }

      await play(half, peer);
    },
  });

  half.kill('SIGKILL');
  peer.cut();
  peer.end();

  return held ? 0 : 1;
};

// its client's connect failed with a remote client on its server: exit 1, its last line why, and the
// remote client's connection closed, 1001
const failStart = async (half, peer) => {
  const remote = new WebSocket(`ws://127.0.0.1:${String(half.listen)}/`);
  const closed = new Promise((settle) => {
    remote.addEventListener('close', settle);
  });
  const isOpen = () => {
    return remote.readyState === WebSocket.OPEN;
  };

  remote.addEventListener('open', half.notify);
  if (!(await half.until(isOpen, LINES_MS))) {
    throw new Error('its server took no remote client');
  }

  peer.cut();

  if (!(await half.ended(STOP_MS))) {
    throw new Error(`it still ran ${String(STOP_MS / 1000)} s after its start failed`);
  }

  const last = half.stderr.trimEnd().split('\n').at(-1);

  if (half.end !== 'exit 1' || !last.startsWith('hello: ')) {
    throw new Error(`${half.end}, its last line ${JSON.stringify(last)}`);
  }

  const { code, wasClean } = await closed;

  if (code !== 1001 || !wasClean) {
    throw new Error(`its remote client saw close ${String(code)}, not 1001`);
  }
};

// ── Main ──────────────────────────────────────────────────────────────────────

// each side of `sides`, a map of a name to its command, its client against each one's server, then
// what each of hello's own halves does of a start that does not come: how many plays failed
export const play = async (sides) => {
  let failures = 0;

  if (!RUST) {
    console.log(`the Rust half left out: HELLO_RUST is ${JSON.stringify(process.env.HELLO_RUST)}`);
  }

  try {
    for (const side of sides) {
      failures += await servedBy(sides, side);
    }
    for (const side of SIDES) {
      failures += await amidStart(side, { play: failStart, what: 'its start failed' });
      failures += WINDOWS
        ? 0
        : await amidStart(side, { play: stop, what: 'stopped amid its start' });
    }
  } finally {
    for (const child of ALIVE) {
      child.kill('SIGKILL');
    }
  }

  return failures;
};

if (import.meta.main) {
  process.exit((await play(SIDES)) === 0 ? 0 : 1);
}
