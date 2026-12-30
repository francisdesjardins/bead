// ── Broker ────────────────────────────────────────────────────────────────────

// The files init writes for a service that holds `mqtt` or `amqp` on either side (decision 0058):
// `compose.yaml`, one broker a kind, each by the digest the repository's tools pin, publishing on
// the loopback alone at its kind's port; each broker's configuration and its start script under
// `broker/`, the same text for every project, which derive its users, its grants (spec 15.31,
// 15.38) and its names from three variables before the broker starts, Mosquitto's under its
// dynamic security plugin, and stop the container with
// exit 2 on a user or a name that is no token (spec 15.16); `.env`, git-ignored, the one source of
// each password init draws, which both the brokers and main read; and `.env.example`, which names
// every variable without a value. Compose's interpolation builds the three variables from main's
// own, main's defaults written in, so one edit of `.env` reaches both.

// dependencies

import { randomBytes } from 'node:crypto';

import type { BrokerKind, IWiredTransport } from '../model/selection.ts';
import { BROKER_KINDS, isBrokerKind } from '../model/selection.ts';
import {
  brokerVariablesOf,
  clientVariablesOf,
  gatewayVariablesOf,
  type IVariable,
  nameVariableOf,
  serverVariablesOf,
} from './environment.ts';

// types

/** What the broker files and the variables are written of. */
export interface IBrokerProject {
  /** `init.name`, each default derived from it. */
  readonly name: string;
  readonly server?: readonly IWiredTransport[];
  readonly client?: readonly IWiredTransport[];
  readonly gateway: boolean;
}

// constants

/** The file of the brokers a service's compose runs. */
export const COMPOSE_FILE = 'compose.yaml';

/** The file of the passwords init draws, git-ignored; and the one naming every variable. */
export const ENV_FILE = '.env';
export const ENV_EXAMPLE_FILE = '.env.example';

/** The line `.gitattributes` holds for the start scripts, LF whatever `core.autocrlf` is. */
export const BROKER_SCRIPTS_ATTRIBUTES = 'broker/*.sh text eol=lf';

/**
 * Each broker's image, by the digest the repository's own tools pin (`tools/mqtt-broker.mjs`,
 * `tools/amqp-broker.mjs`); the builder's tests hold the two alike.
 */
export const BROKER_IMAGES: Readonly<Record<BrokerKind, string>> = Object.freeze({
  mqtt: 'eclipse-mosquitto:2.1.4-alpine@sha256:fa12172a051310efe5bcb7a6a11b77bd5faacb82cbacd7742aa758bf024fd8e4',
  amqp: 'rabbitmq:4.4.2-management@sha256:55a4d0c7057da93a9888eaba861745a673c863b6fd161e2bb01f0de4802c1df5',
});

// each broker's port, the one its kind's URL names by default
const PORTS: Readonly<Record<BrokerKind, number>> = Object.freeze({ mqtt: 1883, amqp: 5672 });

/**
 * Mosquitto's configuration, under its dynamic security plugin, whose file of clients, roles and
 * default access its start script writes. Mosquitto 2.1.4 treats 65535 as 0, which warns about the
 * receive quota on QoS 1 traffic. The participant's CONNECT sets the broker's outbound quota.
 */
export const MOSQUITTO_CONF = `allow_anonymous false
global_plugin /usr/lib/mosquitto_dynamic_security.so
plugin_opt_config_file /mosquitto/config/dynamic-security.json
persistence false
log_dest stdout
log_type error
log_type warning
log_type notice
log_type information
max_queued_messages 0
max_queued_bytes 0
max_inflight_messages 65534
queue_qos0_messages false
set_tcp_nodelay true

listener 1883 0.0.0.0
protocol mqtt
use_username_as_clientid true
`;

/**
 * Mosquitto's start script: its dynamic security plugin's file, its clients, their roles and its
 * default access, derived from the environment before it starts (spec 15.31), with no admin user.
 */
export const MOSQUITTO_START = `#!/bin/sh
# Mosquitto under its dynamic security plugin, its clients, their roles and its default access
# derived from the environment before it starts (spec 15.31): every SUBSCRIBE and every PUBLISH a
# role does not grant is refused, a SUBSCRIBE by SUBACK 0x87, and a filter is granted only within a
# role's own topic, so a link reads what its grants cover and nothing else; every participant
# subscribes its own inbox and any departure, writes any inbox and its own departure; each server
# user subscribes each name, by its topic and by its shared subscription, each client user writes
# each name; then the broker, in this script's place. No admin user is written, so nothing changes
# them at run time
set -eu
umask 077
mkdir -p /mosquitto/config
cp /bead/mosquitto.conf /mosquitto/config/
# ! each id and name a token, 64 characters at most (spec 15.16): a literal in JSON and in a
# filter, nothing to escape
token() {
  case $1 in
    '' | *[!A-Za-z0-9_-]*) echo "mosquitto-start.sh: '$1' is no token (spec 15.16)" >&2; exit 2 ;;
  esac
  [ \${#1} -le 64 ] || { echo "mosquitto-start.sh: '$1' is longer than 64 characters (spec 15.16)" >&2; exit 2; }
}
hashes=/mosquitto/config/hashes
: > "$hashes"
servers=" "
clients=" "
users=""
add() {
  user=\${1%%:*}
  password=\${1#*:}
  token "$user"
  [ -n "$password" ] || { echo "mosquitto-start.sh: $user has no password" >&2; exit 2; }
  mosquitto_passwd -b "$hashes" "$user" "$password" > /dev/null
  case " $users " in *" $user "*) ;; *) users="$users $user" ;; esac
}
for name in $BEAD_BROKER_NAMES; do token "$name"; done
for pair in $BEAD_BROKER_SERVERS; do add "$pair"; servers="$servers\${pair%%:*} "; done
for pair in $BEAD_BROKER_CLIENTS; do add "$pair"; clients="$clients\${pair%%:*} "; done
acl() {
  printf '%s{"acltype": "%s", "topic": "%s", "allow": true}' "$1" "$2" "$3"
}
serving=""
writing=""
for name in $BEAD_BROKER_NAMES; do
  serving="$serving$(acl , subscribeLiteral "bead/s/$name")$(acl , subscribeLiteral "\\$share/$name/bead/s/$name")"
  writing="$writing$(acl , publishClientSend "bead/s/$name")"
done
entries=""
for user in $users; do
  roles='{"rolename": "participant"}'
  case $servers in *" $user "*) roles="$roles, {\\"rolename\\": \\"server\\"}" ;; esac
  case $clients in *" $user "*) roles="$roles, {\\"rolename\\": \\"client\\"}" ;; esac
  encoded=$(grep "^$user:" "$hashes" | cut -d: -f2-)
  entries="$entries\${entries:+,
}{\\"username\\": \\"$user\\", \\"encoded_password\\": \\"$encoded\\", \\"roles\\": [$roles]}"
done
rm -f "$hashes"
cat > /mosquitto/config/dynamic-security.json <<JSON
{
"defaultACLAccess": {"publishClientSend": false, "publishClientReceive": true, "subscribe": false, "unsubscribe": true},
"clients": [
$entries
],
"groups": [],
"roles": [
{"rolename": "participant", "acls": [$(acl '' subscribePattern 'bead/i/%u')$(acl , subscribePattern 'bead/d/+')$(acl , publishClientSend 'bead/i/+')$(acl , publishClientSend 'bead/d/%u')]},
{"rolename": "server", "acls": [\${serving#,}]},
{"rolename": "client", "acls": [\${writing#,}]}
]
}
JSON
chown mosquitto:mosquitto /mosquitto/config/dynamic-security.json
chmod 0600 /mosquitto/config/dynamic-security.json
unset BEAD_BROKER_SERVERS BEAD_BROKER_CLIENTS
exec mosquitto -c /mosquitto/config/mosquitto.conf
`;

/** RabbitMQ's configuration: the definitions its start script writes, imported at boot. */
export const RABBITMQ_CONF = `listeners.tcp.default = 5672
heartbeat = 10
definitions.import_backend = local_filesystem
definitions.local.path = /tmp/bead/definitions.json
log.console = true
`;

/**
 * RabbitMQ's start script: its definitions derived from the environment before it boots, each user
 * with its grants (spec 15.38).
 */
export const RABBITMQ_START = `#!/bin/sh
# RabbitMQ, its definitions derived from the environment before it boots: each user, its grants
# (spec 15.38), any token's inbox written by one pattern, never a list of users, each dot of a
# pattern written [.] so that JSON escapes nothing, each name's queue; then the image's own
# entrypoint, in this script's place
set -eu
umask 077
mkdir -p /tmp/bead
cd /tmp/bead
# ! each id and name a token, 64 characters at most (spec 15.16): a literal in a pattern and in
# JSON, nothing to escape
token() {
  case $1 in
    '' | *[!A-Za-z0-9_-]*) echo "rabbitmq-start.sh: '$1' is no token (spec 15.16)" >&2; exit 2 ;;
  esac
  [ \${#1} -le 64 ] || { echo "rabbitmq-start.sh: '$1' is longer than 64 characters (spec 15.16)" >&2; exit 2; }
}
# a password as RabbitMQ keeps it: four bytes of salt, the SHA-256 of the salt and the password
hash() {
  openssl rand -out salt 4
  { cat salt; printf '%s' "$1"; } | openssl dgst -sha256 -binary > digest
  cat salt digest | base64 -w0
  rm -f salt digest
}
queues=""
for name in $BEAD_BROKER_NAMES; do token "$name"; queues="$queues\${queues:+|}bead[.]s[.]$name"; done
for pair in $BEAD_BROKER_SERVERS $BEAD_BROKER_CLIENTS; do
  user=\${pair%%:*}
  token "$user"
  [ -n "\${pair#*:}" ] || { echo "rabbitmq-start.sh: $user has no password" >&2; exit 2; }
done
users=""
permissions=""
topics=""
for pair in $BEAD_BROKER_SERVERS; do
  user=\${pair%%:*}
  users="$users\${users:+,
}{\\"name\\": \\"$user\\", \\"password_hash\\": \\"$(hash "\${pair#*:}")\\", \\"hashing_algorithm\\": \\"rabbit_password_hashing_sha256\\", \\"tags\\": []}"
  permissions="$permissions\${permissions:+,
}{\\"user\\": \\"$user\\", \\"vhost\\": \\"/\\", \\"configure\\": \\"^bead[.]i[.]$user\\$\\", \\"write\\": \\"^(bead|bead[.]i[.]$user)\\$\\", \\"read\\": \\"^(bead|bead[.]i[.]$user|$queues)\\$\\"}"
  topics="$topics\${topics:+,
}{\\"user\\": \\"$user\\", \\"vhost\\": \\"/\\", \\"exchange\\": \\"bead\\", \\"write\\": \\"^bead[.]i[.][A-Za-z0-9_-]+\\$\\", \\"read\\": \\"^bead[.]i[.]$user\\$\\"}"
done
for pair in $BEAD_BROKER_CLIENTS; do
  user=\${pair%%:*}
  users="$users\${users:+,
}{\\"name\\": \\"$user\\", \\"password_hash\\": \\"$(hash "\${pair#*:}")\\", \\"hashing_algorithm\\": \\"rabbit_password_hashing_sha256\\", \\"tags\\": []}"
  permissions="$permissions\${permissions:+,
}{\\"user\\": \\"$user\\", \\"vhost\\": \\"/\\", \\"configure\\": \\"^bead[.]i[.]$user\\$\\", \\"write\\": \\"^(bead|bead[.]i[.]$user)\\$\\", \\"read\\": \\"^(bead|bead[.]i[.]$user)\\$\\"}"
  topics="$topics\${topics:+,
}{\\"user\\": \\"$user\\", \\"vhost\\": \\"/\\", \\"exchange\\": \\"bead\\", \\"write\\": \\"^bead[.]i[.][A-Za-z0-9_-]+\\$|^($queues)\\$\\", \\"read\\": \\"^bead[.]i[.]$user\\$\\"}"
done
declared=""
bindings=""
for name in $BEAD_BROKER_NAMES; do
  declared="$declared\${declared:+,
}{\\"name\\": \\"bead.s.$name\\", \\"vhost\\": \\"/\\", \\"durable\\": true, \\"auto_delete\\": false, \\"arguments\\": {\\"x-queue-type\\": \\"classic\\"}}"
  bindings="$bindings\${bindings:+,
}{\\"source\\": \\"bead\\", \\"vhost\\": \\"/\\", \\"destination\\": \\"bead.s.$name\\", \\"destination_type\\": \\"queue\\", \\"routing_key\\": \\"bead.s.$name\\", \\"arguments\\": {}}"
done
cat > definitions.json <<JSON
{
"users": [
$users
],
"vhosts": [{"name": "/"}],
"permissions": [
$permissions
],
"topic_permissions": [
$topics
],
"exchanges": [{"name": "bead", "vhost": "/", "type": "topic", "durable": true, "auto_delete": false, "internal": false, "arguments": {}}],
"queues": [
$declared
],
"bindings": [
$bindings
]
}
JSON
chown -R rabbitmq:rabbitmq /tmp/bead
unset BEAD_BROKER_SERVERS BEAD_BROKER_CLIENTS
exec docker-entrypoint.sh rabbitmq-server
`;

// helpers

// the kinds of brokers a side holds, in kind order
const kindsOf = (transports: readonly IWiredTransport[] | undefined): BrokerKind[] => {
  return BROKER_KINDS.filter((kind) => {
    return (transports ?? []).some((transport) => {
      return transport.kind === kind;
    });
  });
};

// the keys of a kind, on either side, each once
const keysOf = (project: IBrokerProject, kind: BrokerKind): string[] => {
  return [
    ...new Set(
      [...(project.server ?? []), ...(project.client ?? [])]
        .filter((transport) => {
          return transport.kind === kind;
        })
        .map((transport) => {
          return transport.key;
        })
    ),
  ];
};

// a password: 18 random bytes in base64url, so no `:` and no space
const drawn = (): string => {
  return randomBytes(18).toString('base64url');
};

// definition

/** The broker kinds a service holds on either side, in kind order. */
export const brokerKindsOf = (project: IBrokerProject): BrokerKind[] => {
  return BROKER_KINDS.filter((kind) => {
    return [...kindsOf(project.server), ...kindsOf(project.client)].includes(kind);
  });
};

/** Every variable main reads, and compose besides, in the order `.env.example` names them. */
export const variablesOf = (project: IBrokerProject): IVariable[] => {
  const servers = kindsOf(project.server);
  const clients = kindsOf(project.client);

  return [
    ...(project.server ?? [])
      .filter((transport) => {
        return !isBrokerKind(transport.kind);
      })
      .flatMap((transport) => {
        const { host, port } = serverVariablesOf(transport.key, transport.kind);

        return [host, port];
      }),
    ...(project.gateway ? [gatewayVariablesOf().host, gatewayVariablesOf().port] : []),
    ...(project.client ?? [])
      .filter((transport) => {
        return !isBrokerKind(transport.kind);
      })
      .flatMap((transport) => {
        const { host, port } = clientVariablesOf(transport.key, transport.kind);

        return [host, port];
      }),
    ...brokerKindsOf(project).flatMap((kind) => {
      const variables = brokerVariablesOf(kind, project.name);

      return [
        variables.broker,
        ...keysOf(project, kind).map((key) => {
          return nameVariableOf(key, project.name);
        }),
        ...(servers.includes(kind) ? [variables.server.user, variables.server.password] : []),
        ...(clients.includes(kind) ? [variables.client.user, variables.client.password] : []),
      ];
    }),
  ];
};

/**
 * Where a service of both sides points each client that connects by host and port: each defaults
 * to its own server. None for a service of one side.
 */
export const ownServerVariablesOf = (project: IBrokerProject): IVariable[] => {
  if ((project.server ?? []).length === 0) {
    return [];
  }

  return (project.client ?? [])
    .filter((transport) => {
      return !isBrokerKind(transport.kind);
    })
    .flatMap((transport) => {
      const { host, port } = clientVariablesOf(transport.key, transport.kind);

      return [host, port];
    });
};

/** The passwords `.env` holds, one a side and broker kind the service holds, each drawn anew. */
export const passwordsOf = (project: IBrokerProject): readonly IVariable[] => {
  return variablesOf(project).filter((variable) => {
    return variable.fallback === undefined;
  });
};

/** `.env`'s lines: each password drawn, after the file's comment. */
export const envLinesOf = (passwords: readonly IVariable[]): string[] => {
  return passwords.map((variable) => {
    return `${variable.name}=${drawn()}`;
  });
};

/** The comment `.env` opens with. */
export const ENV_HEAD = [
  "# The passwords beadc init drew, the one source of each, which main and compose.yaml's brokers",
  '# read. Git ignores this file. After an edit: docker compose up -d --force-recreate --wait',
];

/** The files of a service's brokers, by their paths from its folder; none without a broker kind. */
export const brokerFilesOf = (project: IBrokerProject): ReadonlyMap<string, string> => {
  const files = new Map<string, string>();
  const kinds = brokerKindsOf(project);

  if (kinds.length === 0) {
    return files;
  }

  const servers = kindsOf(project.server);
  const clients = kindsOf(project.client);
  // a side's users on a kind's broker: this service's own where it holds the side, then another
  // process's, which `.env` names
  const usersOf = (kind: BrokerKind, side: 'server' | 'client'): string => {
    const variables = brokerVariablesOf(kind, project.name)[side];
    const more = `\${BEAD_${kind.toUpperCase()}_MORE_${side.toUpperCase()}S:-}`;

    return (side === 'server' ? servers : clients).includes(kind)
      ? `\${${variables.user.name}:-${String(variables.user.fallback)}}:\${${variables.password.name}:?the ${side}'s password, in .env} ${more}`
      : more;
  };

  files.set(
    COMPOSE_FILE,
    [
      `# The brokers ${project.name} talks through, which beadc init wrote: each derives its users, its`,
      "# grants and its names from the variables below before it starts, built from main's own, so .env",
      '# is the one source of each password. `docker compose up -d --wait` starts them; after an edit of',
      '# .env, `docker compose up -d --force-recreate --wait`.',
      'services:',
      ...kinds.flatMap((kind) => {
        const script = kind === 'mqtt' ? 'mosquitto' : 'rabbitmq';
        const names = keysOf(project, kind)
          .map((key) => {
            const variable = nameVariableOf(key, project.name);

            return `\${${variable.name}:-${String(variable.fallback)}}`;
          })
          .join(' ');

        return [
          `  ${kind}:`,
          `    image: ${BROKER_IMAGES[kind]}`,
          `    ports: ["127.0.0.1:${String(PORTS[kind])}:${String(PORTS[kind])}"]`,
          ...(kind === 'amqp'
            ? ['    tmpfs: ["/var/lib/rabbitmq:uid=999,gid=999,mode=0700"]']
            : []),
          '    entrypoint: ["sh", "/bead/start.sh"]',
          '    environment:',
          `      BEAD_BROKER_SERVERS: ${usersOf(kind, 'server')}`,
          `      BEAD_BROKER_CLIENTS: ${usersOf(kind, 'client')}`,
          `      BEAD_BROKER_NAMES: ${names}`,
          '    volumes:',
          kind === 'mqtt'
            ? '      - ./broker/mosquitto.conf:/bead/mosquitto.conf:ro'
            : '      - ./broker/rabbitmq.conf:/etc/rabbitmq/rabbitmq.conf:ro',
          `      - ./broker/${script}-start.sh:/bead/start.sh:ro`,
          '    healthcheck:',
          // ! never one of RabbitMQ's commands: run as root ahead of the server, it makes the Erlang
          // cookie its own, which the server cannot read, so the broker exits as it starts
          kind === 'mqtt'
            ? '      test: ["CMD", "nc", "-z", "127.0.0.1", "1883"]'
            : '      test: ["CMD", "bash", "-c", "</dev/tcp/127.0.0.1/5672"]',
          '      interval: 2s',
          '      timeout: 10s',
          '      retries: 60',
        ];
      }),
      '',
    ].join('\n')
  );

  if (kinds.includes('mqtt')) {
    files.set('broker/mosquitto.conf', MOSQUITTO_CONF);
    files.set('broker/mosquitto-start.sh', MOSQUITTO_START);
  }

  if (kinds.includes('amqp')) {
    files.set('broker/rabbitmq.conf', RABBITMQ_CONF);
    files.set('broker/rabbitmq-start.sh', RABBITMQ_START);
  }

  files.set(
    ENV_EXAMPLE_FILE,
    [
      '# Every variable main and compose.yaml read, commented: .env holds the passwords init draws.',
      "# Uncomment a line only with its value filled in; a variable left out takes main's default.",
      "# Another process's users on this service's brokers are user:password pairs parted by a space.",
      ...variablesOf(project).map((variable) => {
        return `# ${variable.name}=`;
      }),
      ...kinds.flatMap((kind) => {
        return [
          `# BEAD_${kind.toUpperCase()}_MORE_SERVERS=`,
          `# BEAD_${kind.toUpperCase()}_MORE_CLIENTS=`,
        ];
      }),
      '',
    ].join('\n')
  );

  return files;
};
