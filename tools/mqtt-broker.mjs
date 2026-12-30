#!/usr/bin/env node
// A Mosquitto 2.1.4 of the run's own, which every MQTT 5 case, adapter suite and interop leg plays
// against (spec 15.25 to 15.31, decision 0041): the broker `spec/transports.json`'s `brokers.mqtt`
// describes, under its dynamic security plugin, its access control 15.31's for the cases' users and
// the interop's, a password drawn for the run, under a container name and loopback ports of its
// own, so that two runs on one machine share no broker. Docker runs the image by its digest; a
// native Mosquitto runs where `--native` names its folder, its plugin the library `--plugin` names,
// beside `mosquitto.exe` by default on Windows. A start checks that its broker refuses a name's
// subscriptions to a user it does not let read the name before it hands the broker on.
//
//   node tools/mqtt-broker.mjs start [--native <folder> [--plugin <file>]] [--github-env]
//   node tools/mqtt-broker.mjs stop [<broker>]
//   node tools/mqtt-broker.mjs run [--native <folder> [--plugin <file>]] -- <command…>
//
// start prints BEAD_MQTT_URL, BEAD_MQTT_WS_URL, BEAD_MQTT_PASSWORD and BEAD_MQTT_BROKER as
// PowerShell's `$env:` lines, or, with --github-env, appends them to $GITHUB_ENV, the password
// masked first. stop removes that broker and its folder, BEAD_MQTT_BROKER's by default. run starts a
// broker, runs the command with those variables set, and stops the broker whatever the command's
// end, its exit code the command's. Its files go to the run's temporary folder (TMP). Exit 1 on a
// broker that does not come up, 2 on a usage error. What is no broker's own, the container, the
// password, the folder and the command line, is `tools/broker-fixture.mjs`'s.

import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';

import { freePortOf } from './free-port.mjs';
import {
  INTEROP,
  READINESS_USER,
  containerNameOf,
  drawPassword,
  folderFor,
  foldersOf,
  isContainerOf,
  logsOf as containerLogsOf,
  parseCommand as parseFixtureCommand,
  pause,
  pullImage,
  removeContainer,
  runContainer,
  runFixture,
  transportsDocument,
} from './broker-fixture.mjs';

export { INTEROP };

// ! the image by its digest alone: a tag names whatever was pushed under it last
export const IMAGE =
  'eclipse-mosquitto:2.1.4-alpine@sha256:fa12172a051310efe5bcb7a6a11b77bd5faacb82cbacd7742aa758bf024fd8e4';

// the ports Mosquitto listens on inside its container, MQTT over TCP and over a WebSocket
const MQTT_PORT = 1883;
const WEBSOCKET_PORT = 9001;

// how long a broker has to answer an authenticated CONNECT once it runs
const READY_WITHIN = 30_000;

// the dynamic security plugin's library in the image, and its file's place there
const DOCKER_PLUGIN = '/usr/lib/mosquitto_dynamic_security.so';

// what the container's script writes in place of the run's hashed password
const ENCODED = '@encoded_password@';

// a broker's name, as start draws it: a container's, or a native process's id
const BROKER = /^(?:bead-mqtt-[0-9a-f]{8}|[0-9]+)$/;

// the kind of broker, which names its containers, its folders and its variables
const KIND = 'mqtt';

// ── The broker's files ────────────────────────────────────────────────────────

// the broker the cases play against, as spec/transports.json describes it
export const brokerOf = (document) => {
  const broker = document?.brokers?.mqtt;

  if (
    broker === undefined ||
    !Array.isArray(broker.users) ||
    !Array.isArray(broker.strangers) ||
    !Number.isInteger(broker.maximumPacketSize)
  ) {
    throw new Error(
      'spec/transports.json describes no brokers.mqtt, its users, its strangers and its maximumPacketSize'
    );
  }

  return broker;
};

// every user the broker authenticates: the cases', the interop's and the readiness check's
export const usersOf = (broker) => {
  return [
    ...new Set([
      ...broker.users,
      ...(broker.strangers ?? []),
      ...Object.keys(INTEROP.servers),
      ...INTEROP.clients,
      READINESS_USER,
    ]),
  ];
};

// mosquitto.conf, its paths those the broker reads them from, its plugin the library given, and its
// listeners on the ports given; global_plugin holds on both listeners (mosquitto.conf(5))
export const configurationOf = (broker, { folder, plugin, mqttPort, webSocketPort, bind }) => {
  return [
    'allow_anonymous false',
    `global_plugin ${plugin}`,
    `plugin_opt_config_file ${folder}/dynamic-security.json`,
    'persistence false',
    'log_dest stdout',
    'log_type error',
    'log_type warning',
    'log_type notice',
    'log_type information',
    // queues lifted (spec 15.31); Mosquitto 2.1.4 treats 65535 as 0 and warns on QoS 1 traffic.
    // The participant's CONNECT sets the broker's outbound quota.
    'max_queued_messages 0',
    'max_queued_bytes 0',
    'max_inflight_messages 65534',
    'queue_qos0_messages false',
    `max_packet_size ${broker.maximumPacketSize}`,
    `retain_available ${broker.retainAvailable === false ? 'false' : 'true'}`,
    'set_tcp_nodelay true',
    '',
    `listener ${mqttPort} ${bind}`,
    'protocol mqtt',
    // ! the Client Identifier tied to the user the broker authenticated (spec 15.31)
    'use_username_as_clientid true',
    '',
    `listener ${webSocketPort} ${bind}`,
    'protocol websockets',
    'use_username_as_clientid true',
    '',
  ].join('\n');
};

// a role's grant of a topic, as the dynamic security plugin reads it
const grant = (acltype, topic) => {
  return { acltype, topic, allow: true };
};

// the dynamic security plugin's file, spec 15.31's access control by the id each link
// authenticated, every user's password the one `encoded` hash: every subscription is judged as the
// SUBSCRIBE asks it, and granted only where its filter falls within a role's topic, `%u` the user's
// name. A participant subscribes its own inbox and any departure, writes any inbox and its own
// departure; each case user but a stranger subscribes every name, by its topic and by its shared
// subscription, and writes it, so that a peer plays an acceptor; a stranger writes every name and
// reads none; each interop server subscribes its own names by both forms, and its clients write them
// ! no read is granted at delivery: publishClientReceive is true by default and no role holds it, so
// a link reads what its subscriptions name, and every read is judged at the SUBSCRIBE
export const dynamicSecurityOf = (broker, encoded) => {
  const strangers = new Set(broker.strangers ?? []);
  const rolesOf = (user) => {
    return [
      'participant',
      ...(broker.users.includes(user) && !strangers.has(user) ? ['case'] : []),
      ...(strangers.has(user) ? ['stranger'] : []),
      ...(user in INTEROP.servers ? [user] : []),
      ...(INTEROP.clients.includes(user) ? ['client'] : []),
    ].map((rolename) => {
      return { rolename };
    });
  };

  const document = {
    defaultACLAccess: {
      publishClientSend: false,
      publishClientReceive: true,
      subscribe: false,
      unsubscribe: true,
    },
    clients: usersOf(broker).map((username) => {
      return { username, encoded_password: encoded, roles: rolesOf(username) };
    }),
    groups: [],
    roles: [
      {
        rolename: 'participant',
        acls: [
          grant('subscribePattern', 'bead/i/%u'),
          grant('subscribePattern', 'bead/d/+'),
          grant('publishClientSend', 'bead/i/+'),
          grant('publishClientSend', 'bead/d/%u'),
        ],
      },
      {
        rolename: 'case',
        acls: [
          grant('subscribePattern', 'bead/s/+'),
          grant('subscribePattern', '$share/+/bead/s/+'),
          grant('publishClientSend', 'bead/s/+'),
        ],
      },
      { rolename: 'stranger', acls: [grant('publishClientSend', 'bead/s/+')] },
      ...Object.entries(INTEROP.servers).map(([rolename, names]) => {
        return {
          rolename,
          acls: names.flatMap((name) => {
            return [
              grant('subscribeLiteral', `bead/s/${name}`),
              grant('subscribeLiteral', `$share/${name}/bead/s/${name}`),
            ];
          }),
        };
      }),
      {
        rolename: 'client',
        acls: INTEROP.names.map((name) => {
          return grant('publishClientSend', `bead/s/${name}`);
        }),
      },
    ],
  };

  return `${JSON.stringify(document, null, 2)}\n`;
};

// ── MQTT 5, by hand ───────────────────────────────────────────────────────────

// a Variable Byte Integer (MQTT 5.0 §1.5.5)
export const variableByteInteger = (value) => {
  const bytes = [];
  let left = value;

  do {
    const byte = left % 128;
    left = Math.floor(left / 128);
    bytes.push(left > 0 ? byte | 0x80 : byte);
  } while (left > 0);

  return Buffer.from(bytes);
};

// a UTF-8 Encoded String or Binary Data: its length on two bytes, then its bytes (MQTT 5.0 §1.5.4)
const lengthPrefixed = (data) => {
  const bytes = Buffer.from(data);
  const length = Buffer.alloc(2);
  length.writeUInt16BE(bytes.length);
  return Buffer.concat([length, bytes]);
};

// an MQTT 5 CONNECT of Clean Start 1, its User Name and Password given, its Client Identifier the
// user's, its Keep Alive in seconds, and no property (MQTT 5.0 §3.1)
export const connectPacket = ({ user, password, keepAlive }) => {
  const keep = Buffer.alloc(2);
  keep.writeUInt16BE(keepAlive);
  const variable = Buffer.concat([
    lengthPrefixed('MQTT'),
    Buffer.from([5, 0xc2]),
    keep,
    Buffer.from([0]),
  ]);
  const payload = Buffer.concat([
    lengthPrefixed(user),
    lengthPrefixed(user),
    lengthPrefixed(password),
  ]);
  const rest = Buffer.concat([variable, payload]);
  return Buffer.concat([Buffer.from([0x10]), variableByteInteger(rest.length), rest]);
};

// a DISCONNECT of Reason Code 0x00, so that no will goes (MQTT 5.0 §3.14)
export const DISCONNECT = Buffer.from([0xe0, 0x00]);

// a SUBSCRIBE of one filter at QoS 1, its options byte 0x01, and no property (MQTT 5.0 §3.8)
export const subscribePacket = ({ packetId, filter }) => {
  const id = Buffer.alloc(2);
  id.writeUInt16BE(packetId);
  const rest = Buffer.concat([id, Buffer.from([0]), lengthPrefixed(filter), Buffer.from([0x01])]);
  return Buffer.concat([Buffer.from([0x82]), variableByteInteger(rest.length), rest]);
};

// the packet at the head of what a broker sent, framed by its fixed header's Remaining Length:
// its type, its body and its size, fixed header and body together; undefined while it is not
// whole, null where its Remaining Length runs past four bytes (MQTT 5.0 §2.1.4)
export const packetOf = (received) => {
  let length = 0;
  let at = 1;

  for (let multiplier = 1; ; multiplier *= 128, at += 1) {
    if (at >= received.length) {
      return undefined;
    }

    length += (received[at] & 0x7f) * multiplier;

    if ((received[at] & 0x80) === 0) {
      break;
    }

    if (at === 4) {
      return null;
    }
  }

  const size = at + 1 + length;

  if (received.length < size) {
    return undefined;
  }

  return { type: received[0] >> 4, body: received.subarray(at + 1, size), size };
};

// the first Reason Code of one SUBACK's body, after its packet id and its properties; null where
// the body holds none (MQTT 5.0 §3.9)
export const subackReasonOf = (body) => {
  let length = 0;
  let at = 2;

  for (let multiplier = 1; ; multiplier *= 128, at += 1) {
    if (at >= body.length || at === 6) {
      return null;
    }

    length += (body[at] & 0x7f) * multiplier;

    if ((body[at] & 0x80) === 0) {
      break;
    }
  }

  const code = at + 1 + length;

  return code < body.length ? body[code] : null;
};

// the filters a name is asked by: its topic, its shared subscription, a wildcard over each, and #
// (spec 15.25, 15.31; MQTT 5.0 §4.7.1, §4.8.2)
export const nameFiltersOf = (name) => {
  return [
    `bead/s/${name}`,
    `$share/${name}/bead/s/${name}`,
    'bead/s/+',
    `$share/${name}/bead/s/+`,
    '#',
  ];
};

// a user's SUBSCRIBEs of each filter in turn, on one link to the broker on that port: each goes
// once the SUBACK of the one before came, every read framed by its Remaining Length. It settles
// with the CONNACK's Reason Code, null where none came, and each SUBACK's first Reason Code in the
// filters' order, fewer where one did not come: at once on a CONNACK other than 0x00, on the
// link's end, or once no byte came for 2 s; after the last SUBACK, a DISCONNECT of 0x00 goes, so
// that no will goes
export const subackOf = (port, { user, password, filters }) => {
  return new Promise((settle) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const codes = [];
    let received = Buffer.alloc(0);
    let connack = null;
    let settled = false;

    const end = (isClean) => {
      if (settled) {
        return;
      }

      settled = true;

      if (isClean) {
        socket.end(DISCONNECT);
      } else {
        socket.destroy();
      }

      settle({ connack, codes });
    };

    const next = () => {
      if (codes.length === filters.length) {
        end(true);
        return;
      }

      socket.write(subscribePacket({ packetId: codes.length + 1, filter: filters[codes.length] }));
    };

    socket.setTimeout(2_000, () => {
      end(false);
    });
    socket.on('connect', () => {
      socket.write(connectPacket({ user, password, keepAlive: 10 }));
    });
    socket.on('data', (data) => {
      received = Buffer.concat([received, data]);

      for (let packet = packetOf(received); !settled; packet = packetOf(received)) {
        if (packet === undefined) {
          return;
        }

        if (packet === null) {
          end(false);
          return;
        }

        received = received.subarray(packet.size);

        if (connack === null) {
          connack = packet.type === 2 && packet.body.length >= 2 ? packet.body[1] : -1;

          if (connack !== 0) {
            end(false);
            return;
          }

          next();
        } else if (packet.type === 9) {
          codes.push(subackReasonOf(packet.body));
          next();
        }
      }
    });
    socket.on('error', () => {
      end(false);
    });
    socket.on('close', () => {
      end(false);
    });
  });
};

// why the SUBACKs a broker answered a user's filters do not show each refused (spec 15.31), or
// null where each is: its CONNACK missing or refused, a SUBACK that did not come, or one that
// granted its filter, a Reason Code under 0x80
export const subackProblemOf = ({ connack, codes }, { user, filters, broker = 'the broker' }) => {
  const hex = (code) => {
    return `0x${code.toString(16).padStart(2, '0')}`;
  };

  if (connack === null) {
    return `${broker} answered no CONNECT of ${user} within 2 s`;
  }

  if (connack !== 0) {
    return `${broker} refused ${user}'s CONNECT, CONNACK ${connack < 0 ? 'none' : hex(connack)}`;
  }

  for (const [index, filter] of filters.entries()) {
    const code = codes[index];

    if (code === undefined || code === null) {
      return `no SUBACK came for ${user}'s ${filter} within 2 s`;
    }

    if (code < 0x80) {
      return `${broker} granted ${user} ${filter}, SUBACK ${hex(code)} (spec 15.31)`;
    }
  }

  return null;
};

// the Reason Code of the CONNACK at the head of what a broker sent: undefined while it is not whole,
// null where what came is no CONNACK (MQTT 5.0 §3.2)
export const connackReasonOf = (received) => {
  if (received.length < 2) {
    return undefined;
  }

  if (received[0] !== 0x20) {
    return null;
  }

  let length = 0;
  let at = 1;

  for (let multiplier = 1; ; multiplier *= 128, at += 1) {
    if (at >= received.length) {
      return undefined;
    }

    length += (received[at] & 0x7f) * multiplier;

    if ((received[at] & 0x80) === 0) {
      break;
    }

    if (at === 4) {
      return null;
    }
  }

  if (received.length < at + 1 + length) {
    return undefined;
  }

  return length >= 2 ? received[at + 2] : null;
};

// one authenticated CONNECT to the broker on that port, settled with its CONNACK's Reason Code, or
// null where no CONNACK came; a CONNACK of 0x00 is answered by a DISCONNECT of 0x00
const connackOf = (port, password) => {
  return new Promise((settle) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    let received = Buffer.alloc(0);
    let settled = false;

    const end = (reason) => {
      if (settled) {
        return;
      }

      settled = true;

      if (reason === 0) {
        socket.end(DISCONNECT);
      } else {
        socket.destroy();
      }

      settle(reason);
    };

    socket.setTimeout(2_000, () => {
      end(null);
    });
    socket.on('connect', () => {
      socket.write(connectPacket({ user: READINESS_USER, password, keepAlive: 10 }));
    });
    socket.on('data', (data) => {
      received = Buffer.concat([received, data]);
      const reason = connackReasonOf(received);

      if (reason !== undefined) {
        end(reason);
      }
    });
    socket.on('error', () => {
      end(null);
    });
    socket.on('close', () => {
      end(null);
    });
  });
};

// whether the WebSocket listener on that port answers an upgrade of subprotocol mqtt with a 101
// (RFC 6455 §4.1, MQTT 5.0 §6)
const upgradeOf = (port) => {
  return new Promise((settle) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    let received = '';

    const end = (upgraded) => {
      socket.destroy();
      settle(upgraded);
    };

    socket.setTimeout(2_000, () => {
      end(false);
    });
    socket.on('connect', () => {
      socket.write(
        `GET /mqtt HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n` +
          'Sec-WebSocket-Protocol: mqtt\r\n\r\n'
      );
    });
    socket.on('data', (data) => {
      received += data.toString('latin1');

      if (received.includes('\r\n')) {
        end(/^HTTP\/1\.1 101 /.test(received));
      }
    });
    socket.on('error', () => {
      end(false);
    });
  });
};

// ! an open port alone proves nothing: Docker's proxy takes a connection before Mosquitto listens,
// so the broker is up once it answers an authenticated CONNECT with CONNACK 0x00; it is then asked
// once, with no retry, each of a name's filters for the readiness user, a participant granted no
// name, and each must be refused (spec 15.31), so that no run plays against a broker that grants a
// subscription it judges only as it delivers
const awaitReady = async ({ mqttPort, webSocketPort, password, isDone = () => false }) => {
  const deadline = Date.now() + READY_WITHIN;
  let reason = null;

  while (Date.now() < deadline) {
    if (isDone()) {
      throw new Error('the native broker ends before its listeners answer');
    }
    reason = await connackOf(mqttPort, password);

    if (reason === 0 && (await upgradeOf(webSocketPort))) {
      const asked = { user: READINESS_USER, password, filters: nameFiltersOf('interop-both') };
      const problem = subackProblemOf(await subackOf(mqttPort, asked), asked);

      if (problem !== null) {
        throw new Error(problem);
      }

      return;
    }

    await pause(200);
  }

  throw new Error(
    reason === null
      ? `no broker answered a CONNECT on 127.0.0.1:${mqttPort} within ${READY_WITHIN / 1000} s`
      : `the broker answered its CONNECT with CONNACK 0x${reason.toString(16).padStart(2, '0')}`
  );
};

// ── Docker ────────────────────────────────────────────────────────────────────

// the script the container runs: its configuration copied out of the read-only mount, the run's
// password hashed once by the image's own mosquitto_passwd, its `$7$` line put in the plugin's file
// in place of the marker, `|` its delimiter since the hash's base64 holds `/` and `+`, the file owned
// by mosquitto, then the broker
// ! a file its user cannot read stops Mosquitto, and a file of a bind mount from Windows keeps the
// host's owner whatever chown says, so the broker reads its own copies
const CONTAINER_SCRIPT = [
  'umask 077',
  'mkdir -p /mosquitto/config',
  'cp /bead/mosquitto.conf /mosquitto/config/',
  'mosquitto_passwd -c -b /mosquitto/config/hash fixture "$(cat /bead/password)"',
  'encoded="$(cut -d: -f2- /mosquitto/config/hash)"',
  'rm -f /mosquitto/config/hash',
  `sed "s|${ENCODED}|$encoded|" /bead/dynamic-security.json > /mosquitto/config/dynamic-security.json`,
  'chown mosquitto:mosquitto /mosquitto/config/dynamic-security.json',
  'chmod 0600 /mosquitto/config/dynamic-security.json',
  'exec mosquitto -c /mosquitto/config/mosquitto.conf',
].join('\n');

const startInDocker = (broker, { folder, password }) => {
  const name = containerNameOf(KIND);
  const configuration = { mqttPort: MQTT_PORT, webSocketPort: WEBSOCKET_PORT, bind: '0.0.0.0' };

  writeFileSync(
    join(folder, 'mosquitto.conf'),
    configurationOf(broker, {
      folder: '/mosquitto/config',
      plugin: DOCKER_PLUGIN,
      ...configuration,
    })
  );
  writeFileSync(join(folder, 'dynamic-security.json'), dynamicSecurityOf(broker, ENCODED));
  writeFileSync(join(folder, 'password'), password, { mode: 0o600 });

  pullImage(IMAGE);

  const ports = runContainer(KIND, {
    name,
    folder,
    image: IMAGE,
    ports: [MQTT_PORT, WEBSOCKET_PORT],
    args: ['--mount', `type=bind,source=${folder},target=/bead,readonly`, '--entrypoint', 'sh'],
    command: ['-ec', CONTAINER_SCRIPT],
  });

  return { broker: name, mqttPort: ports[MQTT_PORT], webSocketPort: ports[WEBSOCKET_PORT] };
};

// ── Natively ──────────────────────────────────────────────────────────────────

const executableIn = (native, name) => {
  const path = join(native, process.platform === 'win32' ? `${name}.exe` : name);

  if (!existsSync(path)) {
    throw new Error(
      `${path} is not there: --native names the folder Mosquitto 2.1.4 is installed in`
    );
  }

  return path;
};

// the dynamic security plugin's library a native broker loads: the one --plugin names, or, on
// Windows, the one Mosquitto 2.1.4's installer puts beside mosquitto.exe; elsewhere its place
// varies, so --native takes --plugin
export const pluginOf = ({ native, plugin }, platform = process.platform) => {
  if (plugin !== undefined) {
    return plugin;
  }

  if (platform === 'win32') {
    return join(native, 'mosquitto_dynamic_security.dll');
  }

  throw new Error(
    "--native takes --plugin <file> off Windows: the dynamic security plugin's library"
  );
};

const startNatively = async (broker, { folder, password, native, plugin }) => {
  const hash = join(folder, 'hash');

  execFileSync(executableIn(native, 'mosquitto_passwd'), ['-c', '-b', hash, 'fixture', password], {
    stdio: 'ignore',
  });

  const line = readFileSync(hash, 'utf8').trim();
  rmSync(hash, { force: true });
  writeFileSync(
    join(folder, 'dynamic-security.json'),
    dynamicSecurityOf(broker, line.slice(line.indexOf(':') + 1)),
    { mode: 0o600 }
  );

  return listenNatively(broker, { folder, password, native, plugin });
};

// a native broker's listeners up: a port taken after its probe gets two fresh draws at most;
// each failed process ends before another starts, its diagnostic kept in the run's folder
export const listenNatively = async (
  broker,
  { folder, password, native, plugin, portOf = freePortOf, spawn: spawnChild = spawn }
) => {
  const taken = new Set();

  for (let attempt = 1; ; attempt += 1) {
    const configuration = {
      mqttPort: await portOf(taken),
      webSocketPort: await portOf(taken),
      bind: '127.0.0.1',
    };

    writeFileSync(
      join(folder, 'mosquitto.conf'),
      configurationOf(broker, {
        folder: folder.replaceAll('\\', '/'),
        plugin: plugin.replaceAll('\\', '/'),
        ...configuration,
      })
    );

    const log = join(folder, 'broker.log');
    const offset = existsSync(log) ? readFileSync(log, 'utf8').length : 0;
    const descriptor = openSync(log, 'a');
    let child;

    try {
      child = spawnChild(
        executableIn(native, 'mosquitto'),
        ['-c', join(folder, 'mosquitto.conf')],
        {
          detached: true,
          stdio: ['ignore', descriptor, descriptor],
          windowsHide: true,
        }
      );
    } finally {
      closeSync(descriptor);
    }

    let done = false;
    let spawnError;
    const closed = new Promise((settle) => {
      child.once('error', (error) => {
        spawnError = error;
        done = true;
        settle();
      });
      child.once('close', () => {
        done = true;
        settle();
      });
    });

    child.unref();
    try {
      await awaitReady({ ...configuration, password, isDone: () => done });
    } catch (error) {
      if (!done) {
        child.kill();
        let timer;

        await Promise.race([
          closed,
          new Promise((settle) => {
            timer = setTimeout(settle, 5_000);
          }),
        ]).finally(() => {
          clearTimeout(timer);
        });
      }

      const text = readFileSync(log, 'utf8').slice(offset);

      if (
        done &&
        spawnError === undefined &&
        attempt < 3 &&
        /\bEADDRINUSE\b|\bAddress already in use\b|Only one usage of each socket address/iu.test(
          text
        )
      ) {
        continue;
      }
      throw new Error(`${spawnError?.message ?? error.message}\n${text}`);
    }

    writeFileSync(join(folder, 'broker.pid'), String(child.pid));

    return {
      broker: String(child.pid),
      mqttPort: configuration.mqttPort,
      webSocketPort: configuration.webSocketPort,
    };
  }
};

// ── Start and stop ────────────────────────────────────────────────────────────

// a broker of the run's own, up: its variables, the URLs its clients link to
export const start = async ({ native, plugin } = {}) => {
  if (native === undefined && plugin !== undefined) {
    throw new Error("--plugin names a native broker's plugin, and takes --native");
  }

  const broker = brokerOf(transportsDocument());
  const library = native === undefined ? undefined : pluginOf({ native, plugin });
  const password = drawPassword();
  const folder = folderFor(KIND);
  let started;

  try {
    started =
      native === undefined
        ? startInDocker(broker, { folder, password })
        : await startNatively(broker, { folder, password, native, plugin: library });
    if (native === undefined) {
      await awaitReady({ ...started, password });
    }
  } catch (error) {
    if (started !== undefined) {
      process.stderr.write(logsOf(started.broker));
      stop(started.broker);
    } else {
      rmSync(folder, { recursive: true, force: true });
    }

    throw error;
  }

  return {
    BEAD_MQTT_URL: `mqtt://127.0.0.1:${started.mqttPort}`,
    BEAD_MQTT_WS_URL: `ws://127.0.0.1:${started.webSocketPort}/mqtt`,
    BEAD_MQTT_PASSWORD: password,
    BEAD_MQTT_BROKER: started.broker,
  };
};

// what a container logged, for a broker that did not come up
const logsOf = (broker) => {
  return isContainerOf(KIND, broker) ? containerLogsOf(broker) : '';
};

// the folder of a native broker by its process's id
const nativeFolderOf = (pid) => {
  const folders = foldersOf(KIND);

  if (!existsSync(folders)) {
    return null;
  }

  for (const name of readdirSync(folders)) {
    const file = join(folders, name, 'broker.pid');

    if (existsSync(file) && readFileSync(file, 'utf8').trim() === pid) {
      return join(folders, name);
    }
  }

  return null;
};

// a broker removed, and its folder: a container, or a native process
export const stop = (broker) => {
  if (isContainerOf(KIND, broker)) {
    removeContainer(KIND, broker);
    return;
  }

  const folder = nativeFolderOf(broker);

  try {
    process.kill(Number(broker));
  } catch {
    // a process already ended has nothing left to end
  }

  if (folder !== null) {
    rmSync(folder, { recursive: true, force: true });
  }
};

// ── The command line ──────────────────────────────────────────────────────────

const USAGE = [
  'usage: node tools/mqtt-broker.mjs start [--native <folder> [--plugin <file>]] [--github-env]',
  '       node tools/mqtt-broker.mjs stop [<broker>]',
  '       node tools/mqtt-broker.mjs run [--native <folder> [--plugin <file>]] -- <command…>',
];

// what the command line asks, or the reason it is no usage
export const parseCommand = (args) => {
  return parseFixtureCommand(args, { brokers: BROKER, options: ['--native', '--plugin'] });
};

if (import.meta.main) {
  runFixture({
    broker: KIND,
    usage: USAGE,
    brokers: BROKER,
    options: ['--native', '--plugin'],
    start,
    stop,
  });
}
