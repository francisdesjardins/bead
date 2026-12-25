// ── Calling ──────────────────────────────────────────────────────────────────

// HelloService's TypeScript client: it calls the server on 127.0.0.1, and writes what each call
// answered, a line each, which the C# client writes alike.

// dependencies

import { setTimeout } from 'node:timers/promises';
import {
  escapedOf,
  FailureError,
  FailureScope,
  ProtocolCode,
} from '@francisdesjardins/bead/client';
import { type IViolation, violationsOf } from '@francisdesjardins/bead/service';
import { createWebSocketClient } from '@francisdesjardins/bead/websocket-client';
import { HelloClient, HelloFailures } from '../generated/hello/v1/hello_bead.ts';
import { helloCommandsOf } from './commands/hello.ts';
import type { ICommandDependencies } from './dependencies.ts';

// constants

/** The one name it has for `askName`: the second time it is asked, it answers an empty one. */
const NAME = 'Ada';

/** How long each `countDown` callback holds itself, so ticks the window did not pace overlap. */
const HOLD_MS = 10;

// helpers

const say = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

// a violation as a line shows it: its field, its words, then its rule in parentheses, each escaped
// (spec 7.7); a map's key written `key of` its field, and a piece that is absent left out
const violationLineOf = ({ fieldPath, forKey, message, ruleId }: IViolation): string => {
  const path = fieldPath === undefined ? undefined : escapedOf(fieldPath);
  const field = forKey === true ? (path === undefined ? 'key' : `key of ${path}`) : path;
  const words = message === undefined ? undefined : escapedOf(message);
  const said = field === undefined ? words : words === undefined ? field : `${field}: ${words}`;
  const rule = ruleId === '' ? undefined : `(${escapedOf(ruleId)})`;

  return [said, rule]
    .filter((piece) => {
      return piece !== undefined;
    })
    .join(' ');
};

// a PAYLOAD_INVALID's violations as the reader of spec 18.7 gives them, joined, then the count of
// those it left out, or that its side stopped; its detail, escaped, where it gives none
const violationsLineOf = (error: FailureError): string => {
  const { more = 0, stopped = false, violations } = violationsOf(error);

  if (violations.length === 0) {
    return escapedOf(error.detail);
  }

  return [
    violations.map(violationLineOf).join('; '),
    more > 0 ? `, and ${String(more)} more` : '',
    stopped ? ', then stopped' : '',
  ].join('');
};

// what a refused or failed call answered: a failure of HelloService's catalogue by its name, an
// admission refused by its detail, a request its rules refused by its violations, each piece of the
// peer's text escaped; anything else is thrown again, as a catch has no type to filter by
const failureOf = (error: unknown): string => {
  if (HelloFailures.is(error, 'NAMELESS')) {
    return `NAMELESS, ${escapedOf(error.detail)}`;
  }

  if (error instanceof FailureError && error.scope === FailureScope.PROTOCOL) {
    if (error.code === ProtocolCode.ACCESS_DENIED) {
      return `ACCESS_DENIED, ${escapedOf(error.detail)}`;
    }

    if (error.code === ProtocolCode.PAYLOAD_INVALID) {
      return `PAYLOAD_INVALID, ${violationsLineOf(error)}`;
    }
  }

  throw error;
};

// definition

/** Calls HelloService on `port`, and writes what it answered. */
export const call = async (port: number): Promise<number> => {
  await using client = createWebSocketClient();
  // at a window of 1: each tick comes once the callback before it settled
  const hello = new HelloClient(client, { windows: { countDown: 1 } });
  const dependencies: ICommandDependencies = { names: [NAME] };

  hello.on('askName', helloCommandsOf(dependencies, hello).askName);

  await client.connect({ host: '127.0.0.1', port });

  try {
    await hello.countDown({ from: 3 });
  } catch (error) {
    say(`countDown before sayHello: ${failureOf(error)}`);
  }

  say(`sayHello Bead: ${escapedOf((await hello.sayHello({ name: 'Bead' })).greeting)}`);
  say(`sayHello, nameless: ${escapedOf((await hello.sayHello({ name: '' })).greeting)}`);

  try {
    await hello.countDown({ from: 11 });
  } catch (error) {
    say(`countDown from 11: ${failureOf(error)}`);
  }

  // * the callbacks counted while they run: at a window of 1, one at a time, by construction
  const ticks: number[] = [];
  let inFlight = 0;
  let most = 0;
  const counted = Promise.withResolvers<void>();
  const registration = await hello.notifications.countDown({ from: 3 }, async ({ remaining }) => {
    inFlight += 1;
    most = Math.max(most, inFlight);
    ticks.push(remaining);
    // a callback that takes its time: the window holds the next tick until it settles
    await setTimeout(HOLD_MS);
    inFlight -= 1;

    if (remaining === 0) {
      counted.resolve();
    }
  });

  await counted.promise;
  await registration.unregister();
  say(`countDown from 3: ${ticks.join(' ')}, ${most === 1 ? 'one' : String(most)} at a time`);

  try {
    await hello.sayHello({ name: '' });
  } catch (error) {
    say(`sayHello, nameless again: ${failureOf(error)}`);
  }

  await client.disconnect();

  return 0;
};
