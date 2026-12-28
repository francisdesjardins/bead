// ── The cases of `check-listeners.mjs` ───────────────────────────────────────
// A line for each verdict: a line it refuses follows a comment of its own, `// refused:` and why,
// and every other line is one it accepts. `check-listeners.mjs --cases` reads this file alone,
// through `listeners.cases.tsconfig.json`. The package's own lint and `tsconfig` leave it out.

import type { EventEmitter } from 'node:events';
import type { ClientHttp2Session } from 'node:http2';
import type { Server } from 'node:http';
import type { Socket } from 'node:net';
import type { MqttClient } from 'mqtt';
import type { Connection as RheaConnection } from 'rhea';
import type { WebSocket } from 'ws';
import type { Connection } from '../src/amqp/endpoints';
import { createEmitter } from '../src/runtime/emitter';
import type { Listened } from '../src/runtime/listened';

declare const bare: EventEmitter;
declare const client: MqttClient;
declare const endpoint: Connection;
declare const raw: RheaConnection;
declare const server: Server;
declare const session: ClientHttp2Session;
declare const signal: AbortSignal;
declare const socket: Socket;
declare const typed: Listened<Socket, { data: [chunk: Uint8Array]; error: [error: Error] }>;
declare const webSocket: WebSocket;

const noop = (): void => {
  // nothing hears
};

// refused: an emitter of no named event takes any
bare.on('close', noop);
// refused: rhea's own types name no event
raw.once('connection_close', noop);
endpoint.once('connection_close', noop);
endpoint.removeListener('disconnected', noop);

// refused: Node's server takes a name misspelled by its last overload
server.on('conection', noop);
server.on('connection', noop);
// refused: a session of HTTP/2 too
session.on('orgin', noop);
session.on('origin', noop);
// refused: `ws`'s socket too
webSocket.on('pongs', noop);
webSocket.on('pong', noop);
// refused: a socket too
socket.on('dat', noop);
socket.on('data', noop);
typed.on('data', noop);
// refused: a target's types take any name after those they list
signal.addEventListener('aborted', noop, { once: true });
signal.addEventListener('abort', noop, { once: true });

client.on('connect', noop);
createEmitter<{ close: [] }>().on('close', noop);
