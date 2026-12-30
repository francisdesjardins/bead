// The application context a guide's TypeScript fragment assumes, supplied only to the checker.

const HELLO = '../../../../../examples/hello/typescript';
const BEAD = '@francisdesjardins/bead';
// What beadc writes for the guides' own contracts, which `generate --check` holds.
const GUIDES = '../../../../../docs/guides/contracts';
const OFFICE = `${GUIDES}/office/typescript/office/v1/office_bead.ts`;
const OFFICE_MESSAGES = `${GUIDES}/office/typescript/office/v1/office_pb.ts`;

const AUTHENTICATION = `
import { createClient } from '${BEAD}/client';
import { createServer } from '${BEAD}/server';
import type { ITransportClient } from '${BEAD}/transport-client';
import type { ITransportServer } from '${BEAD}/transport-server';
declare const clientTransport: ITransportClient;
declare const serverTransport: ITransportServer;
declare const audience: string;
declare const issuer: string;
declare const keys: JsonWebKey;
declare const refused: readonly (new () => Error)[];
declare const tokens: {
  current(options: { refresh: boolean; signal: AbortSignal }): Promise<string>;
};
declare function jwtVerify(
  token: string, keys: JsonWebKey, options: { audience: string; issuer: string }
): Promise<{ payload: Readonly<Record<string, unknown>> }>;
`;

const DEPENDENCIES = `
import type { ISessionManager } from '${BEAD}/server';
interface IAccount { readonly name: string }
interface IAccounts {
  find(name: string, password: string): Promise<IAccount | undefined>;
}
interface IDependencies {
  readonly accounts: IAccounts;
  readonly sessions: ISessionManager<IAccount>;
}
`;

const WITHDRAWAL = `
import type { IServer } from '${BEAD}/server';
declare const server: IServer;
declare function withdraw(id: string): void;
declare const jti: string;
declare const issuer: string;
declare const sub: string;
declare const ticket: { readonly id: string };
`;

const OUTBOUND = `
import type { OfficeOutbound } from '${OFFICE}';
import type { Message, Order } from '${OFFICE_MESSAGES}';
import type { TransportServerConnectionHandle } from '${BEAD}/router-server';
import type { ICallSession } from '${BEAD}/server';
declare const { notify, to, toEach, toOthers }: OfficeOutbound;
declare const message: Message;
declare const order: Order;
declare const connectionHandle: TransportServerConnectionHandle;
declare const handles: Map<string, TransportServerConnectionHandle>;
declare const room: { readonly handles: readonly TransportServerConnectionHandle[] };
declare function isAdmin(subscriber: { readonly session?: ICallSession | undefined }): boolean;
`;

const HELLO_OUTBOUND = `
import type { HelloOutbound, HelloServer } from '${HELLO}/generated/hello/v1/hello_bead.ts';
import type { IDependencies } from '${HELLO}/src/dependencies.ts';
import { sayHello } from '${HELLO}/src/resolvers/hello/say-hello.ts';
declare const hello: HelloServer;
declare const dependencies: IDependencies;
`;

const GREETER = `
import type { IRequestOptions } from '${BEAD}/service-manager';
declare const greeter: {
  greet(payload: { name: string }, options?: IRequestOptions): Promise<{ greeting: string }>;
};
declare function say(line: string): void;
import { errorLineOf, escapedOf } from '${BEAD}/client';
`;

const DEBUGGED = `
import { createMetricsRegistry, type IServer } from '${BEAD}/server';
declare const server: IServer;
declare const token: string;
const metrics = createMetricsRegistry();
`;

const OUTWARDS = `
import { randomBytes } from 'node:crypto';
import { errorLineOf, type IServer } from '${BEAD}/server';
declare const collector: string;
declare const server: IServer;
`;

function context(code) {
  const start = code.trimStart();
  if (start.startsWith('const server = createServer(')) {
    return [AUTHENTICATION, ''];
  }
  if (start.startsWith('const client = createWebSocketClient(')) {
    return [
      `
import { createWebSocketClient } from '${BEAD}/websocket-client';
import { CredentialScheme } from '${BEAD}/client';
declare const token: string;
import type { IRequestOptions } from '${BEAD}/service-manager';
declare function signIn(options?: IRequestOptions): Promise<string>;
`,
      '',
    ];
  }
  if (start.startsWith('// src/dependencies.ts')) {
    return [
      'interface IAccount { readonly name: string }\ninterface IAccounts { find(name: string, password: string): Promise<IAccount | undefined>; }',
      '',
    ];
  }
  if (start.startsWith('// src/main.ts, in the wiring')) {
    return [
      `${DEPENDENCIES}
import type { IServer } from '${BEAD}/server';
import type { OfficeOutbound, OfficeResolvers, OfficeServerOptions } from '${OFFICE}';
declare const accounts: IAccounts;
declare function officeServerOptionsOf(dependencies: IDependencies): OfficeServerOptions;
declare function officeResolversOf(dependencies: IDependencies, office: OfficeOutbound): OfficeResolvers;
const services: {
  office: {
    server(server: Pick<IServer, 'sessions'> & { sessions: ISessionManager<IAccount> }): { options: OfficeServerOptions; resolvers(office: OfficeOutbound): OfficeResolvers };
  };
} = {
`,
      '};',
    ];
  }
  if (start.startsWith('// src/resolvers/office/sign-')) {
    return [DEPENDENCIES, ''];
  }
  if (start.startsWith('await notify.') || start.startsWith('const ada =')) {
    return start.startsWith('const ada =')
      ? [`${OUTBOUND}\nasync function notifyAda() {`, '}']
      : [OUTBOUND, ''];
  }
  if (start.startsWith('// src/resolvers/office.ts:')) {
    return [
      `${DEPENDENCIES}
import type { OfficeServerOptions } from '${OFFICE}';
import type { ICallSession } from '${BEAD}/server';
declare function isAdmin(request: { readonly session?: ICallSession | undefined }): boolean;
`,
      '',
    ];
  }
  if (start.startsWith('withdraw(')) {
    return [WITHDRAWAL, ''];
  }
  if (start.startsWith('// src/tickets.ts:')) {
    return [
      `
import type { ICredentials } from '${BEAD}/server';
declare function isWithdrawn(id: unknown): boolean;
interface ITickets {
  find(carried: string, signal: AbortSignal): Promise<{
    id: string; end: number; roles: readonly string[]
  } | undefined>;
}
`,
      '',
    ];
  }
  if (start.startsWith('const notify: HelloOutbound')) {
    return [HELLO_OUTBOUND, ''];
  }
  if (start.startsWith('greet: async')) {
    return [
      `
const resolvers: {
  greet(request: { payload: { name: string } }, response: (payload: { greeting: string }) => Promise<void>): Promise<void>;
} = {
`,
      '};',
    ];
  }
  if (start.startsWith('try {')) {
    return [`${GREETER}\nconst callGreeter = async () => {`, ''];
  }
  if (start.includes(`from '${BEAD}/debugging-point'`)) {
    return [DEBUGGED, ''];
  }
  if (start.startsWith('const spans: object[] = [];')) {
    return [OUTWARDS, ''];
  }
  return ['', ''];
}

export function guideModule(example) {
  const code = example.code
    .replaceAll(
      /(?:\.\.\/)+generated\/station\/v1\/station_bead\.ts/g,
      `${GUIDES}/station/typescript/station/v1/station_bead.ts`
    )
    .replaceAll(/(?:\.\.\/)+generated\/office\/v1\/office_bead\.ts/g, OFFICE)
    .replaceAll(
      /(?:\.\.\/)+generated\/hello\/v1\/hello_bead\.ts/g,
      `${HELLO}/generated/hello/v1/hello_bead.ts`
    )
    .replaceAll(/(?:\.\.\/)+dependencies\.ts/g, `${HELLO}/src/dependencies.ts`)
    .replaceAll(/(?:\.\.\/)+hello\.ts/g, `${HELLO}/src/resolvers/hello.ts`)
    .replaceAll(/(?:\.\.\/)+say-hello\.ts/g, `${HELLO}/src/resolvers/hello/say-hello.ts`);
  const guideCode = code.startsWith('// src/resolvers/office/sign-')
    ? code.replace(/^import type \{ IDependencies \} from .*;\r?\n/m, '')
    : code;
  const [before, after] = context(guideCode);
  const contextualCode = guideCode.startsWith('// src/dependencies.ts')
    ? guideCode.replace(/^import type \{ IAccount, IAccounts \} from .*;\r?\n/m, '')
    : guideCode;
  return [before, contextualCode, after, ''].join('\n');
}
