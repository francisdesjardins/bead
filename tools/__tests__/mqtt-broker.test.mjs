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
  brokerOf,
  configurationOf,
  connackReasonOf,
  connectPacket,
  dynamicSecurityOf,
  listenNatively,
  nameFiltersOf,
  packetOf,
  parseCommand,
  pluginOf,
  subackProblemOf,
  subackReasonOf,
  subscribePacket,
  usersOf,
  variableByteInteger,
} from '../mqtt-broker.mjs';
import { freePortOf } from '../free-port.mjs';

// two real listeners, answering the fixture's readiness probes, with a bind error ending both: the
// MQTT one grants each CONNECT and refuses each SUBSCRIBE, SUBACK 0x87, as a broker under the
// dynamic security plugin refuses the readiness user a name
const NATIVE_LISTENERS = [
  "import { createServer } from 'node:net';",
  "import { readFileSync } from 'node:fs';",
  "const text = readFileSync(process.argv.at(-1), 'utf8');",
  'const ports = [...text.matchAll(/^listener (\\d+)/gm)].map((match) => Number(match[1]));',
  'for (const [index, port] of ports.entries()) {',
  '  const server = createServer((socket) => {',
  "    socket.on('error', () => {});",
  '    if (index !== 0) {',
  "      socket.once('data', () => {",
  "        socket.end('HTTP/1.1 101 Switching Protocols\\r\\n\\r\\n');",
  '      });',
  '      return;',
  '    }',
  '    let received = Buffer.alloc(0);',
  "    socket.on('data', (data) => {",
  '      received = Buffer.concat([received, data]);',
  '      while (received.length >= 2 && received.length >= 2 + received[1]) {',
  '        const [type, length] = received;',
  '        if (type === 0x10) {',
  '          socket.write(Buffer.from([0x20, 3, 0, 0, 0]));',
  '        } else if (type === 0x82) {',
  '          socket.write(Buffer.from([0x90, 4, received[2], received[3], 0, 0x87]));',
  '        }',
  '        received = received.subarray(2 + length);',
  '      }',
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
    plugin: join(folder, 'mosquitto_dynamic_security.dll'),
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
  users: ['peer', 'server', 'stranger'],
  strangers: ['stranger'],
};

describe("the native broker's drawn ports", () => {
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

  test("authenticates the cases' users, the interop's and its own check's, each once", () => {
    const users = usersOf({ ...BROKER, users: ['peer', 'ts-server'] });

    assert.deepEqual(users, [
      'peer',
      'ts-server',
      'stranger',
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
      plugin: '/usr/lib/mosquitto_dynamic_security.so',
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
      'max_inflight_messages 65534',
      'listener 1883 0.0.0.0',
      'listener 9001 0.0.0.0',
      'protocol websockets',
      'global_plugin /usr/lib/mosquitto_dynamic_security.so',
      'plugin_opt_config_file /c/dynamic-security.json',
    ]) {
      assert.ok(text.split('\n').includes(line), line);
    }

    assert.ok(
      !text.split('\n').some((line) => {
        return line.startsWith('password_file') || line.startsWith('acl_file');
      })
    );

    assert.equal(
      text.split('\n').filter((line) => line === 'use_username_as_clientid true').length,
      2
    );
  });

  test("the dynamic security file grants spec 15.31's access control: every user a participant's, each case user every name, each interop server its names by both forms, each stranger every name's write and no read, and the four default accesses written out", () => {
    const file = JSON.parse(dynamicSecurityOf(BROKER, '$7$101$hash'));
    const rolesOf = (user) => {
      return file.clients
        .find((client) => {
          return client.username === user;
        })
        .roles.map((role) => {
          return role.rolename;
        });
    };
    const aclsOf = (rolename) => {
      return file.roles
        .find((role) => {
          return role.rolename === rolename;
        })
        .acls.map((acl) => {
          assert.equal(acl.allow, true);
          return `${acl.acltype} ${acl.topic}`;
        });
    };

    assert.deepEqual(file.defaultACLAccess, {
      publishClientSend: false,
      publishClientReceive: true,
      subscribe: false,
      unsubscribe: true,
    });
    assert.deepEqual(
      file.clients.map((client) => {
        return client.username;
      }),
      usersOf(BROKER)
    );
    assert.ok(
      file.clients.every((client) => {
        return (
          client.encoded_password === '$7$101$hash' && client.roles[0].rolename === 'participant'
        );
      })
    );
    assert.deepEqual(rolesOf('peer'), ['participant', 'case']);
    assert.deepEqual(rolesOf('stranger'), ['participant', 'stranger']);
    assert.deepEqual(rolesOf('ts-server'), ['participant', 'ts-server']);
    assert.deepEqual(rolesOf('ts-client'), ['participant', 'client']);
    assert.deepEqual(rolesOf('fixture'), ['participant']);
    assert.deepEqual(aclsOf('participant'), [
      'subscribePattern bead/i/%u',
      'subscribePattern bead/d/+',
      'publishClientSend bead/i/+',
      'publishClientSend bead/d/%u',
    ]);
    assert.deepEqual(aclsOf('case'), [
      'subscribePattern bead/s/+',
      'subscribePattern $share/+/bead/s/+',
      'publishClientSend bead/s/+',
    ]);
    assert.deepEqual(aclsOf('stranger'), ['publishClientSend bead/s/+']);
    assert.deepEqual(
      aclsOf('ts-server'),
      INTEROP.servers['ts-server'].flatMap((name) => {
        return [
          `subscribeLiteral bead/s/${name}`,
          `subscribeLiteral $share/${name}/bead/s/${name}`,
        ];
      })
    );
    assert.deepEqual(
      aclsOf('client'),
      INTEROP.names.map((name) => {
        return `publishClientSend bead/s/${name}`;
      })
    );
    assert.deepEqual(file.groups, []);

    // ! a read granted at delivery would let a member of a group take OPENs it may not read
    assert.ok(
      file.roles.every((role) => {
        return (
          !('allowwildcardsubs' in role) &&
          role.acls.every((acl) => {
            return acl.acltype !== 'publishClientReceive';
          })
        );
      })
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

  test("a SUBSCRIBE of one filter is MQTT 5's, and packets are framed by their Remaining Length, a CONNACK and two SUBACKs read from one buffer", () => {
    assert.deepEqual(
      [...subscribePacket({ packetId: 2, filter: 'a/b' })],
      [0x82, 9, 0, 2, 0, 0, 3, 0x61, 0x2f, 0x62, 0x01]
    );

    const connack = [0x20, 3, 0, 0, 0];
    const granted = [0x90, 4, 0, 1, 0, 0x01];
    const refused = [0x90, 7, 0, 2, 3, 0x1f, 0, 0, 0x87];
    const received = Buffer.from([...connack, ...granted, ...refused]);

    for (let length = 0; length < connack.length; length += 1) {
      assert.equal(packetOf(received.subarray(0, length)), undefined, `${length} bytes`);
    }

    const packets = [];

    for (let rest = received; rest.length > 0;) {
      const packet = packetOf(rest);

      packets.push(packet);
      rest = rest.subarray(packet.size);
    }

    assert.deepEqual(
      packets.map((packet) => {
        return [packet.type, packet.size];
      }),
      [
        [2, 5],
        [9, 6],
        [9, 9],
      ]
    );
    assert.equal(subackReasonOf(packets[1].body), 0x01);
    assert.equal(subackReasonOf(packets[2].body), 0x87);
    assert.equal(subackReasonOf(Buffer.from([0, 1, 0])), null);
    assert.equal(packetOf(Buffer.from([0x90, 0x80, 0x80, 0x80, 0x80, 0x01])), null);
    assert.equal(packetOf(Buffer.from([0x90, 0x80, 0x01, ...Buffer.alloc(127)])), undefined);
  });

  test('the filters asked of a name are its topic, its shared subscription, their wildcards and #', () => {
    assert.deepEqual(nameFiltersOf('hello'), [
      'bead/s/hello',
      '$share/hello/bead/s/hello',
      'bead/s/+',
      '$share/hello/bead/s/+',
      '#',
    ]);
  });

  test('a user refused each filter is no problem; a CONNACK missing or refused, a SUBACK missing or granting, each is', () => {
    const asked = { user: 'stranger', filters: ['a', 'b'], broker: 'the MQTT broker' };

    assert.equal(subackProblemOf({ connack: 0, codes: [0x87, 0x80] }, asked), null);
    assert.equal(
      subackProblemOf({ connack: null, codes: [] }, asked),
      'the MQTT broker answered no CONNECT of stranger within 2 s'
    );
    assert.equal(
      subackProblemOf({ connack: 0x87, codes: [] }, asked),
      "the MQTT broker refused stranger's CONNECT, CONNACK 0x87"
    );
    assert.equal(
      subackProblemOf({ connack: 0, codes: [0x87] }, asked),
      "no SUBACK came for stranger's b within 2 s"
    );
    assert.equal(
      subackProblemOf({ connack: 0, codes: [0x87, 0x01] }, asked),
      'the MQTT broker granted stranger b, SUBACK 0x01 (spec 15.31)'
    );
  });

  test("reads a CONNACK's Reason Code once it is whole, and no CONNACK as none", () => {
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
      plugin: undefined,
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

  test('--native takes the plugin from --plugin, or from beside mosquitto.exe on Windows, and is refused without it elsewhere', () => {
    assert.deepEqual(parseCommand(['start', '--native', '/m', '--plugin', '/p.so']), {
      action: 'start',
      githubEnv: false,
      native: '/m',
      plugin: '/p.so',
      broker: undefined,
      command: [],
    });
    assert.equal(pluginOf({ native: '/m', plugin: '/p.so' }, 'linux'), '/p.so');
    assert.equal(pluginOf({ native: '/m', plugin: 'C:/p.dll' }, 'win32'), 'C:/p.dll');
    assert.equal(
      pluginOf({ native: 'C:/m' }, 'win32'),
      join('C:/m', 'mosquitto_dynamic_security.dll')
    );
    assert.throws(() => {
      pluginOf({ native: '/m' }, 'linux');
    }, /--plugin/u);
  });

  test('refuses what is no usage, naming it', () => {
    assert.match(parseCommand([]).problem, /no action/);
    assert.match(parseCommand(['run']).problem, /after --/);
    assert.match(parseCommand(['stop', 'somebody']).problem, /somebody/);
    assert.match(parseCommand(['start', '--', 'x']).problem, /takes no command/);
    assert.match(parseCommand(['stop', '--github-env']).problem, /--github-env/);
  });
});
