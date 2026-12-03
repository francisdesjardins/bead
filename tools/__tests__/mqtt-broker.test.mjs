import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import {
  DISCONNECT,
  INTEROP,
  aclOf,
  brokerOf,
  configurationOf,
  connackReasonOf,
  connectPacket,
  listenNatively,
  parseCommand,
  usersOf,
  variableByteInteger,
} from '../mqtt-broker.mjs';
import { freePortOf } from '../free-port.mjs';

// two real listeners, answering the fixture's readiness probes, with a bind error ending both
const NATIVE_LISTENERS = [
  "import { createServer } from 'node:net';",
  "import { readFileSync } from 'node:fs';",
  "const text = readFileSync(process.argv.at(-1), 'utf8');",
  'const ports = [...text.matchAll(/^listener (\\d+)/gm)].map((match) => Number(match[1]));',
  'for (const [index, port] of ports.entries()) {',
  '  const server = createServer((socket) => {',
  "    socket.on('error', () => {});",
  "    socket.once('data', () => {",
  '      socket.end(index === 0 ? Buffer.from([0x20, 3, 0, 0, 0])',
  "        : 'HTTP/1.1 101 Switching Protocols\\r\\n\\r\\n');",
  '    });',
  '  });',
  "  server.once('error', (error) => {",
  '    console.error(error.code + ": " + error.message);',
  '    process.exit(1);',
  '  });',
  "  server.listen(port, '127.0.0.1');",
  '}',
].join('\n');

// the native start's child boundary: a Node process binds from the configuration Mosquitto takes
const nativeFixture = (context, { source = NATIVE_LISTENERS } = {}) => {
  const folder = mkdtempSync(join(tmpdir(), 'bead-native-ports-test-'));
  const children = [];

  writeFileSync(join(folder, process.platform === 'win32' ? 'mosquitto.exe' : 'mosquitto'), '');
  context.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = new Promise((settle) => {
          child.once('close', settle);
        });

        child.kill();
        await closed;
      }
    }
    rmSync(folder, { recursive: true, force: true });
  });

  return {
    folder,
    native: folder,
    password: 'test-password',
    children,
    spawn: (_command, args, options) => {
      const child = spawn(
        process.execPath,
        ['--input-type=module', '-e', source, '--', args[1]],
        options
      );

      children.push(child);

      return child;
    },
  };
};

const BROKER = {
  maximumPacketSize: 4096,
  retainAvailable: false,
  users: ['peer', 'server'],
};

describe('the native broker’s drawn ports', () => {
  for (const [index, kind] of ['MQTT', 'WebSocket'].entries()) {
    test(`a ${kind} port taken between its probe and bind gets fresh listeners`, async (context) => {
      const fixture = nativeFixture(context);
      const taken = new Set();
      const ports = [await freePortOf(taken), await freePortOf(taken)];
      const occupied = createServer((socket) => {
        socket.destroy();
      });

      context.after(async () => {
        if (occupied.listening) {
          await new Promise((settle) => {
            occupied.close(settle);
          });
        }
      });
      await new Promise((settle, fail) => {
        occupied.once('error', fail);
        occupied.listen(ports[index], '127.0.0.1', settle);
      });

      let draws = 0;
      const result = await listenNatively(BROKER, {
        ...fixture,
        portOf: async (asked) => {
          const port = draws < 2 ? ports[draws] : await freePortOf(asked);

          draws += 1;
          asked.add(port);

          return port;
        },
      });

      assert.equal(draws, 4);
      assert.equal(fixture.children.length, 2);
      assert.equal(fixture.children[0].exitCode, 1);
      assert.ok(!ports.includes(result.mqttPort));
      assert.ok(!ports.includes(result.webSocketPort));
      assert.equal(result.broker, String(fixture.children[1].pid));
      assert.match(readFileSync(join(fixture.folder, 'broker.log'), 'utf8'), /EADDRINUSE/u);
      assert.equal(occupied.listening, true);
    });
  }

  test('a native broker stops after three bind failures and reports their diagnostic', async (context) => {
    const fixture = nativeFixture(context, {
      source: "console.error('Error: Address already in use'); process.exit(1);",
    });

    await assert.rejects(listenNatively(BROKER, fixture), /Address already in use/u);
    assert.equal(fixture.children.length, 3);
    assert.ok(
      fixture.children.every((child) => {
        return child.exitCode === 1;
      })
    );
    assert.equal(existsSync(join(fixture.folder, 'broker.pid')), false);
  });

  test('a native broker reports a failure other than a bind collision without another draw', async (context) => {
    const fixture = nativeFixture(context, {
      source: "console.error('Error: Unable to open pwfile'); process.exit(1);",
    });

    await assert.rejects(listenNatively(BROKER, fixture), /Unable to open pwfile/u);
    assert.equal(fixture.children.length, 1);
    assert.equal(fixture.children[0].exitCode, 1);
  });
});

describe('the broker the cases play against', () => {
  test('is read from spec/transports.json, its users each case names', () => {
    const broker = brokerOf(
      JSON.parse(readFileSync(new URL('../../spec/transports.json', import.meta.url), 'utf8'))
    );

    assert.equal(broker.maximumPacketSize, 4096);
    assert.ok(
      broker.users.includes('server') &&
        broker.users.includes('client') &&
        broker.users.includes('peer')
    );
  });

  test('refuses a file that describes none', () => {
    assert.throws(() => {
      brokerOf({ brokers: {} });
    }, /brokers\.mqtt/);
  });

  test('authenticates the cases’ users, the interop’s and its own check’s, each once', () => {
    const users = usersOf({ ...BROKER, users: ['peer', 'ts-server'] });

    assert.deepEqual(users, [
      'peer',
      'ts-server',
      'cs-server',
      'rs-server',
      'ts-client',
      'cs-client',
      'rs-client',
      'fixture',
    ]);
  });

  test('bounds its packets, refuses retained messages, lifts its queues and ties a Client Identifier to its user', () => {
    const text = configurationOf(BROKER, {
      folder: '/c',
      mqttPort: 1883,
      webSocketPort: 9001,
      bind: '0.0.0.0',
    });

    for (const line of [
      'allow_anonymous false',
      'persistence false',
      'max_packet_size 4096',
      'retain_available false',
      'max_queued_messages 0',
      'max_inflight_messages 0',
      'listener 1883 0.0.0.0',
      'listener 9001 0.0.0.0',
      'protocol websockets',
    ]) {
      assert.ok(text.split('\n').includes(line), line);
    }

    assert.equal(
      text.split('\n').filter((line) => line === 'use_username_as_clientid true').length,
      2
    );
  });

  test('grants spec 15.31’s access: each name on its own topic, the interop’s servers their names alone', () => {
    const lines = aclOf(BROKER).split('\n');

    assert.deepEqual(lines.slice(0, 4), [
      'pattern read bead/i/%u',
      'pattern write bead/d/%u',
      'pattern write bead/i/+',
      'pattern read bead/d/+',
    ]);
    assert.ok(!lines.some((line) => line.includes('$share')));

    const tsServer = lines.slice(
      lines.indexOf('user ts-server') + 1,
      lines.indexOf('user cs-server') - 1
    );
    assert.deepEqual(
      tsServer,
      INTEROP.servers['ts-server'].map((name) => `topic read bead/s/${name}`)
    );
  });
});

describe('MQTT 5, by hand', () => {
  test('writes a Variable Byte Integer at each width', () => {
    assert.deepEqual([...variableByteInteger(127)], [0x7f]);
    assert.deepEqual([...variableByteInteger(128)], [0x80, 0x01]);
    assert.deepEqual([...variableByteInteger(16_384)], [0x80, 0x80, 0x01]);
    assert.deepEqual([...variableByteInteger(268_435_455)], [0xff, 0xff, 0xff, 0x7f]);
  });

  test('writes a CONNECT of version 5 and Clean Start 1, its user its Client Identifier and its User Name', () => {
    const packet = connectPacket({ user: 'u', password: 'p', keepAlive: 10 });

    assert.deepEqual(
      [...packet],
      [
        0x10, 20, 0, 4, 0x4d, 0x51, 0x54, 0x54, 5, 0xc2, 0, 10, 0, 0, 1, 0x75, 0, 1, 0x75, 0, 1,
        0x70,
      ]
    );
    assert.deepEqual([...DISCONNECT], [0xe0, 0x00]);
  });

  test('reads a CONNACK’s Reason Code once it is whole, and no CONNACK as none', () => {
    assert.equal(connackReasonOf(Buffer.from([0x20])), undefined);
    assert.equal(connackReasonOf(Buffer.from([0x20, 3, 0, 0])), undefined);
    assert.equal(connackReasonOf(Buffer.from([0x20, 3, 0, 0, 0])), 0);
    assert.equal(connackReasonOf(Buffer.from([0x20, 3, 0, 0x87, 0])), 0x87);
    assert.equal(connackReasonOf(Buffer.from([0x30, 0])), null);
  });
});

describe('the command line', () => {
  test('takes start, stop and run, and run its command after --', () => {
    assert.deepEqual(parseCommand(['start', '--github-env']), {
      action: 'start',
      githubEnv: true,
      native: undefined,
      broker: undefined,
      command: [],
    });
    assert.equal(parseCommand(['stop', 'bead-mqtt-0a1b2c3d']).broker, 'bead-mqtt-0a1b2c3d');
    assert.deepEqual(parseCommand(['run', '--native', 'C:/m', '--', 'yarn', 'test:mqtt']).command, [
      'yarn',
      'test:mqtt',
    ]);
    assert.equal(parseCommand(['run', '--native', 'C:/m', '--', 'yarn']).native, 'C:/m');
  });

  test('refuses what is no usage, naming it', () => {
    assert.match(parseCommand([]).problem, /no action/);
    assert.match(parseCommand(['run']).problem, /after --/);
    assert.match(parseCommand(['stop', 'somebody']).problem, /somebody/);
    assert.match(parseCommand(['start', '--', 'x']).problem, /takes no command/);
    assert.match(parseCommand(['stop', '--github-env']).problem, /--github-env/);
  });
});
