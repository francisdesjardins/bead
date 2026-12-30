// ── Client ────────────────────────────────────────────────────────────────────

// dependencies

import { createRouterClient, DisconnectError } from './router/router-client';
import { createServiceManager } from './service/service-manager';
import { clockOf } from './runtime/clock';
import { ProgrammerError } from './transport/errors';
import { announceToDevtools } from './debug/devtools-hook';
import type { IClient, IClientLayers, IClientOptions, IClientTransportLike } from './client-types';

export {
  CLIENT_FAILURES,
  CredentialScheme,
  DisconnectError,
  errorLineOf,
  escapedOf,
  FailureError,
  FailureScope,
  INTAKE_DEFAULTS,
  LIMIT_DEFAULTS,
  ProtocolCode,
  SERVER_FAILURES,
} from './router/router-client';
export { reporterOf } from './failures/reports';
export type { IPartReport } from './failures/reports';
export { LONGEST_TIMER, PLATFORM_CLOCK } from './runtime/clock';
export type { IClock, TimeoutId } from './runtime/clock';
export {
  CancelError,
  ConnectError,
  GenericError,
  ProgrammerError,
  ReadyStateError,
  ReconnectError,
  TimeoutError,
} from './transport/errors';
export type { IClient, IClientOptions, IClientTransportLike } from './client-types';
export { DEVTOOLS_HOOK_KEY } from './debug/devtools-hook';
export type { IDevtoolsHook, IDevtoolsListeners, IDevtoolsSource } from './debug/devtools-hook';
export {
  createMetricsRegistry,
  METRICS_CONTENT_TYPE,
  METRICS_REGISTRY_DEFAULTS,
} from './router/router-client';
export type {
  IMetricFamily,
  IMetricFamilyOptions,
  IMetricReading,
  IMetricSample,
  IMetricsExposition,
  IMetricsRegistry,
  IMetricsRegistryOptions,
} from './router/router-client';
export type {
  AccessTokenProvider,
  IAccessTokenAsk,
  ICallSession,
  IIntakeLimits,
  IntakeLimitsOptions,
  IRouterClientOptions,
  IRouterLimits,
  RequestCredential,
  RouterLimitsOptions,
} from './router/router-client';

// definition

/**
 * A client over a transport: the router built on it, the services built on the router. Debugging is
 * each layer's own — `client.router.on('debug', …)` for the envelopes, `client.services.on('debug', …)`
 * for the calls. Every layer runs on the transport's clock.
 *
 * @example
 * import { createClient } from '@francisdesjardins/bead/client';
 * import { createWebSocketTransportClient } from '@francisdesjardins/bead/websocket-transport-client';
 *
 * const client = createClient({ transport: createWebSocketTransportClient() });
 *
 * client.services.on('debug', (error, info) => {
 *   console.log(info.direction, info.procedureName, error);
 * });
 * await client.connect({ host, port });
 */
export const createClient = <Transport extends IClientTransportLike>(
  layers: Pick<IClient<Transport>, 'transport'>,
  options?: IClientOptions
): IClient<Transport> => {
  const {
    router: createRouter = createRouterClient,
    services: createServices = createServiceManager,
    transport,
  }: IClientLayers<Transport> = layers;
  const { clock } = transport;
  const router = createRouter(transport, {
    accessToken: options?.accessToken,
    clock,
    credential: options?.credential,
    credentials: options?.credentials,
    intake: options?.intake,
    limits: options?.limits,
    metricsRegistry: options?.metricsRegistry,
  });

  // a router a builder made on another clock comes apart, refused
  try {
    clockOf(
      { beneath: clock, given: router.clock },
      { below: 'its transport', layer: "a client's router" }
    );
  } catch (reason) {
    router[Symbol.dispose]();

    throw reason;
  }

  const services = createServices(router);
  // ends with the client: a reconnection it started must not outlive it
  const lifetime = new AbortController();
  // what the page's DevTools hook was handed, withdrawn with the client
  const withdraw =
    options?.devtools === false
      ? undefined
      : announceToDevtools({
          metricsRegistry: options?.metricsRegistry,
          router,
          services,
          transport,
        });
  // what its dispose gives, kept for a second
  let disposed: Promise<void> | undefined;

  const dispose = async (): Promise<void> => {
    lifetime.abort(new DisconnectError('the client was disposed'));
    withdraw?.();

    const holds = transport.isOpen() || transport.isClosing();

    const endRouter = async (): Promise<void> => {
      await router[Symbol.asyncDispose]();
    };
    const endTransport = async (): Promise<void> => {
      await transport[Symbol.asyncDispose]();
    };

    const ending = endRouter();
    if (holds) {
      // * a held connection stays available for calls made before the router's dispose (spec 9.1)
      try {
        await ending;
      } catch (reason) {
        await Promise.allSettled([endTransport()]);
        throw reason;
      }
      await endTransport();
      return;
    }

    // * end a connect under way within the call, then wait for both layers (spec 15.15)
    const ended = endTransport();
    await Promise.allSettled([ending, ended]);
    await ending;
    await ended;
  };

  const refused = (): Promise<never> => {
    return Promise.reject(new ProgrammerError('the client is disposed'));
  };

  return {
    router,
    services,
    transport,

    connect: (...[options]) => {
      return disposed === undefined ? transport.connect(options) : refused();
    },
    disconnect: (options) => {
      return transport.disconnect(options);
    },
    reconnect: (options) => {
      if (disposed !== undefined) {
        return refused();
      }

      const signal = options?.signal;

      return transport.reconnect({
        ...options,
        signal: signal === undefined ? lifetime.signal : AbortSignal.any([lifetime.signal, signal]),
      });
    },
    [Symbol.asyncDispose]: () => {
      // kept before anything moves, so a dispose made meanwhile settles with this one
      if (disposed === undefined) {
        const { promise, reject, resolve } = Promise.withResolvers<void>();

        disposed = promise;
        dispose().then(resolve, reject);
      }

      return disposed;
    },
  };
};
