// ── Calls ────────────────────────────────────────────────────────────────────

// dependencies

import { escapedOf, FailureError, ProtocolCode } from '@francisdesjardins/bead/client';
import { type HelloClient, HelloFailures } from '../generated/hello/v1/hello_bead.ts';

// helpers

const say = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

// definition

/** Calls each procedure of Hello, and prints what each answered, a line each. */
export const callHello = async (hello: HelloClient): Promise<void> => {
  // its hook admits it only once this connection said hello
  try {
    await hello.countDown({ from: 3 });
  } catch (error) {
    if (!(error instanceof FailureError && error.isProtocol(ProtocolCode.ACCESS_DENIED))) {
      throw error;
    }

    say(`countDown before sayHello: ${error.message}`);
  }

  say(`sayHello Bead: ${escapedOf((await hello.sayHello({ name: 'Bead' })).greeting)}`);
  // given no name, the server asks this client's by askName
  say(`sayHello, nameless: ${escapedOf((await hello.sayHello({ name: '' })).greeting)}`);

  // the rule of its request refuses it: 10 at most
  try {
    await hello.countDown({ from: 11 });
  } catch (error) {
    if (!(error instanceof FailureError && error.isProtocol(ProtocolCode.PAYLOAD_INVALID))) {
      throw error;
    }

    say(`countDown from 11: ${error.message}`);
  }

  const ticks: number[] = [];
  const counted = Promise.withResolvers<void>();
  const registration = await hello.notifications.countDown({ from: 3 }, ({ remaining }) => {
    ticks.push(remaining);

    if (remaining === 0) {
      counted.resolve();
    }
  });

  await counted.promise;
  await registration.unregister();
  say(`countDown from 3: ${ticks.join(' ')}`);

  // askName has no name left to answer: the service's own failure, by its name
  try {
    await hello.sayHello({ name: '' });
  } catch (error) {
    if (!HelloFailures.is(error, 'NAMELESS')) {
      throw error;
    }

    say(`sayHello, nameless again: NAMELESS, ${escapedOf(error.detail)}`);
  }
};
