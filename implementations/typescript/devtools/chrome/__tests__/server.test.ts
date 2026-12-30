import { expect, test } from '@playwright/test';
import {
  createDebuggingPoint,
  createDebugSources,
  serverDebugSourceOf,
} from '../../../src/debug/debugging-point';
import { PAYLOAD_CODECS } from '../../../src/envelope/payloads';
import { createServiceClient } from '../../../src/service/client';
import { requestOf } from '../../../src/service/descriptors';
import { createServiceServer } from '../../../src/service/server';
import { createWebSocketClient } from '../../../src/websocket/websocket-client';
import { createWebSocketServer } from '../../../src/websocket/websocket-server';
import { launchExtension } from '../../__tests__/fixtures';

// constants

const TOKEN = 'a-token-that-only-this-test-knows';

const Greeter = Object.freeze({
  greet: requestOf({
    admission: 'none',
    failures: {},
    procedure: { procedureId: 1, procedureName: 'greet', serviceId: 7, serviceRevision: 2 },
    request: PAYLOAD_CODECS.text,
    result: PAYLOAD_CODECS.text,
  }),
});

// definition

test("the extension's panel, turned to a server by its port and its token, shows the calls it answers, then turns back to its page", async () => {
  const application = createWebSocketServer();
  const greeter = createServiceServer(Greeter);

  greeter.on('greet', ({ payload }, response) => {
    return response(`hello, ${payload}`);
  });
  greeter.offer(application);
  await application.transport.start({ port: 0 });

  const { context, extensionId } = await launchExtension();
  const sources = createDebugSources();

  sources.register(serverDebugSourceOf(application, { name: 'greeter' }));

  // the extension loaded unpacked has an origin of its own, which the application names
  const point = createDebuggingPoint(sources, {
    origins: [`chrome-extension://${extensionId}`],
    token: TOKEN,
  });

  await point.transport.start({ port: 0 });

  const caller = createWebSocketClient();

  try {
    await caller.connect({ host: '127.0.0.1', port: application.transport.port });

    const panel = await context.newPage();

    await panel.goto(`chrome-extension://${extensionId}/panel.html?tabId=1`);
    await panel.locator('#server summary').click();
    await panel.locator('#server-port').fill(String(point.transport.port));
    await panel.locator('#server-token').fill(TOKEN);
    await panel.getByRole('button', { name: 'Connect' }).click();
    await expect(panel.locator('#status')).toHaveText('connected to the server');
    await expect(panel.locator('#source')).toContainText('greeter');
    // the panel keeps the token in its memory alone
    await expect(panel.locator('#server-token')).toHaveValue('');

    await createServiceClient(Greeter, caller).request.greet('you');
    await expect(panel.locator('#calls')).toContainText('greet');
    await expect(panel.locator('#calls')).toContainText('answered');

    await panel.locator('#server summary').click();
    await panel.getByRole('button', { name: 'Back to the page' }).click();
    await expect(panel.locator('#calls')).not.toContainText('greet');
    await expect
      .poll(() => {
        return application.services.isDebugging;
      })
      .toBe(false);
  } finally {
    await context.close();
    await caller[Symbol.asyncDispose]();
    await point[Symbol.asyncDispose]();
    await application[Symbol.asyncDispose]();
  }
});
