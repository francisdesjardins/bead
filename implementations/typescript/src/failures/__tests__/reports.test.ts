import { expect, test } from '@playwright/test';
import { createBrokerParticipant } from '../../broker/broker-participant';
import { createMemoryBroker } from '../../broker/memory-broker';
import { createMemoryTransportClient } from '../../memory/memory-transport-client';
import { createMemoryTransportServer } from '../../memory/memory-transport-server';
import { createServer } from '../../server';
import { attachReporter, type IReport, reporterOf } from '../reports';

// definition

test.describe('a report', () => {
  test("gives one function a server's reports under their connection, and a part's under its name", async () => {
    const told: IReport[] = [];
    const report = (each: IReport): void => {
      told.push(each);
    };
    const thrown = new Error('one line\nand another');

    await using server = createServer({ transport: createMemoryTransportServer() });
    await using client = createMemoryTransportClient();

    attachReporter(server, report);
    server.transport.on('connection', () => {
      throw thrown;
    });
    await server.transport.start();
    await client.connect({ server: server.transport });

    const connectionHandle = server.transport.clients[0]?.connectionHandle;

    reporterOf('gateway', report)(thrown);

    expect(told).toEqual([
      {
        line: `${String(connectionHandle)}: one line\\nand another`,
        part: 'server',
        error: thrown,
        connectionHandle,
      },
      { line: 'gateway: one line\\nand another', part: 'gateway', error: thrown },
    ]);
  });

  // spec 15.1: a wiring listens to no server's participant of its own
  test("hears once, through its server's transport, what a broker's participant reports", async () => {
    const told: IReport[] = [];
    const broker = createMemoryBroker();
    const peer = broker.adapter({ id: 'peer' });
    const participant = createBrokerParticipant({ adapter: broker.adapter({ id: 'ada' }) });

    await using server = createServer({ transport: participant.server({ names: ['interop'] }) });

    attachReporter(server, (report) => {
      told.push(report);
    });
    await server.transport.start();
    await peer.start();
    // * a message that is no parcel
    await peer.publish({ payload: Uint8Array.of(0xb1), topic: ['bead', 'i', 'ada'] });
    await expect
      .poll(() => {
        return told.length;
      })
      .toBeGreaterThan(0);
    await peer.stop();
    await participant.stop();

    expect(
      told.map(({ line, part }) => {
        return [line, part];
      })
    ).toEqual([
      [
        "no connection: a message to the inbox of ada is no parcel: 1 byte, under a parcel's 28",
        'server',
      ],
    ]);
  });
});
