// ── Metrics ───────────────────────────────────────────────────────────────────

// Bead's metrics, `spec/metrics.json`, played against the TypeScript side: each exposition on a
// registry alone, through the surface its routers count with, each ceiling of procedures, and each
// exit on the interop service's server, as `conversations.test.ts` plays a conversation. The C#
// side plays the same file.

// dependencies

import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { ProgrammerError } from '../../transport/errors';
import { FailureScope, ProtocolCode } from '../../envelope/constants';
import {
  CallEnding,
  createMetricsRegistry,
  type IMetricFamily,
  type IMetricReading,
  type IMetricsRegistry,
  type IMetricsRegistryInternal,
  type IHearingSeries,
  type INotifyingSeries,
  type IProcedureSeriesInternal,
  type IRouterMetrics,
} from '../metrics-registry';
import type { RouterSide } from '../../router/types';
import { type IConversation, playConversation } from '../../router/__tests__/conversation-player';

// interfaces

interface IDeclaration {
  as: 'notification' | 'requester' | 'resolver';
  notifies?: true;
  procedureId: number;
  procedureName: string;
  refused?: string;
  router: number;
  serviceId: number;
  /** Its service's revision; 1 when the file leaves it out. */
  serviceRevision?: number;
}

/** A count, as the file writes one: a call, a notification, or a subscription dropped. */
interface ICount {
  call?: 'answered' | 'made';
  code?: string;
  dropped?: 'hears' | 'notifies';
  microseconds?: number;
  notification?: 'failed' | 'heard' | 'sent';
  outcome?: string;
  procedureId?: number;
  router: number;
  serviceId?: number;
}

/** A registry's ceiling of procedures, taken or refused as the registry is made (debugging 7.4). */
interface ICeiling {
  differs?: { language: string; row: string }[];
  name: string;
  outcome: 'refused' | 'taken';
  value: number;
}

/** A family the application declares, taken or refused (debugging 7.8). */
interface IFamily {
  as: 'counter' | 'gauge';
  help: string;
  labelNames?: string[];
  name: string;
  refused?: string;
}

/** What the application hands to the exposition: a value JSON has no number for by its name. */
interface IReading {
  family: string;
  samples: { labels?: Record<string, string>; value: number | string }[];
}

interface IExposition {
  counts: ICount[];
  declarations: IDeclaration[];
  exposition: string[];
  families?: IFamily[];
  maximumProcedures?: number;
  name: string;
  readings?: IReading[];
  routers: RouterSide[];
}

/** What one router's declarations gave, by what was declared and its address. */
interface IDeclared {
  hearing: Map<string, IHearingSeries>;
  made: Map<string, IProcedureSeriesInternal>;
  answered: Map<string, IProcedureSeriesInternal>;
  notifying: Map<string, INotifyingSeries>;
}

// constants

const {
  exits: EXITS,
  expositions: EXPOSITIONS,
  maximumProcedures: CEILINGS,
  mediaType: MEDIA_TYPE,
  wallClock: WALL_CLOCK,
} = JSON.parse(
  readFileSync(new URL('../../../../../spec/metrics.json', import.meta.url), 'utf8')
) as {
  exits: IConversation[];
  expositions: IExposition[];
  maximumProcedures: ICeiling[];
  mediaType: string;
  wallClock: string;
};

// each reason of the file, by how the TypeScript side's refusal ends
const REASONS: readonly string[] = [
  'another name at its address',
  'its name at another address',
  'past the ceiling',
  'not a family name',
  'a name kept',
  'a suffix of another type',
  'a name held',
  'no help',
  'not a label name',
  'a label named twice',
];

// the endings of a call besides a failure, by its outcome
const ENDINGS: Readonly<Record<string, number>> = Object.freeze({
  cancelled: CallEnding.CANCELLED,
  closed: CallEnding.CLOSED,
  error: CallEnding.ERROR,
  result: CallEnding.RESULT,
  timeout: CallEnding.TIMEOUT,
});

// the values JSON writes no number for, by the file's names
const VALUES: Readonly<Record<string, number>> = Object.freeze({
  '+Inf': Infinity,
  '-Inf': -Infinity,
  NaN: Number.NaN,
});

// a code section 8 names none of, which a failure may carry all the same
const UNNAMED_CODE = 99;

// helpers

/** The failure a count's code stands for: a protocol code by its name, the application's, or none. */
const failureOf = (code: string): { code: number; scope: FailureScope } => {
  if (code === 'application') {
    return { code: 7, scope: FailureScope.APPLICATION };
  }

  return {
    code: code === '_OTHER' ? UNNAMED_CODE : ProtocolCode[code as keyof typeof ProtocolCode],
    scope: FailureScope.PROTOCOL,
  };
};

/** How a counted call ended, by its outcome and its code. */
const endingOfCount = ({
  code,
  outcome,
}: {
  code: string | undefined;
  outcome: string | undefined;
}): number => {
  if (outcome !== 'failure') {
    const ending = ENDINGS[outcome ?? ''];

    if (ending === undefined) {
      throw new Error(`a count ends with an outcome no test reads: ${String(outcome)}`);
    }

    return ending;
  }

  const failure = failureOf(code ?? '');

  return failure.scope === FailureScope.APPLICATION
    ? CallEnding.APPLICATION
    : failure.code === UNNAMED_CODE
      ? CallEnding.OTHER
      : failure.code;
};

/**
 * The reason a declaration was refused for, read back from the TypeScript side's sentence; none
 * for no refusal, and what was thrown for any other, so it never reads as taken.
 */
const reasonOf = (error: unknown): unknown => {
  if (error === undefined) {
    return undefined;
  }

  return (
    (error instanceof ProgrammerError
      ? REASONS.find((reason) => {
          return error.message.endsWith(`: ${reason}`);
        })
      : undefined) ?? error
  );
};

/** The families the file declares, each refused as it says or held, by its name. */
const familiesOf = (
  registry: IMetricsRegistry,
  families: readonly IFamily[]
): Map<string, IMetricFamily> => {
  const held = new Map<string, IMetricFamily>();

  for (const { as, help, labelNames, name, refused } of families) {
    let thrown: unknown;

    try {
      const options = { help, labelNames };
      const family =
        as === 'gauge'
          ? registry.declareGauge(name, options)
          : registry.declareCounter(name, options);

      expect(family.name).toBe(name);
      held.set(name, family);
    } catch (error) {
      thrown = error;
    }

    expect(reasonOf(thrown), `${as} ${JSON.stringify(name)}: ${String(thrown)}`).toBe(refused);
  }

  return held;
};

const readingsOf = (
  readings: readonly IReading[],
  families: ReadonlyMap<string, IMetricFamily>
): IMetricReading[] => {
  return readings.map(({ family, samples }) => {
    return {
      family: families.get(family) as IMetricFamily,
      samples: samples.map(({ labels, value }) => {
        return { labels, value: typeof value === 'number' ? value : (VALUES[value] as number) };
      }),
    };
  });
};

/** A count played on the routers' surfaces and their declarations. */
const countOn = (
  count: ICount,
  { declared, routers }: { declared: readonly IDeclared[]; routers: readonly IRouterMetrics[] }
): void => {
  const { call, code, dropped, microseconds, notification, outcome, procedureId, serviceId } =
    count;
  const at = `${String(serviceId)}/${String(procedureId)}`;
  const own = declared[count.router] as IDeclared;
  const router = routers[count.router] as IRouterMetrics;

  if (call !== undefined) {
    const series =
      serviceId === undefined
        ? call === 'answered'
          ? router.otherServer
          : router.otherClient
        : (own[call].get(at) as IProcedureSeriesInternal);

    series.start();

    if (outcome !== undefined) {
      series.end(endingOfCount({ code, outcome }), microseconds ?? 0);
    }

    return;
  }

  if (notification === 'heard') {
    return ((own.hearing.get(at) as IHearingSeries).heard(), undefined);
  }

  if (notification !== undefined) {
    const notifying = own.notifying.get(at) as INotifyingSeries;

    return (notification === 'sent' ? notifying.sent() : notifying.failed(), undefined);
  }

  const ending = code === undefined ? undefined : failureOf(code);

  // ! a count on an address no declaration took fails, rather than count nothing
  if (dropped === 'hears') {
    (own.hearing.get(at) as IHearingSeries).dropped(ending);
  } else {
    (own.notifying.get(at) as INotifyingSeries).dropped(ending);
  }
};

// definition

// debugging 1.1
test.describe('the expositions', () => {
  for (const {
    counts,
    declarations,
    exposition,
    families = [],
    maximumProcedures,
    name,
    readings = [],
    routers: sides,
  } of EXPOSITIONS) {
    test(name, () => {
      const registry = createMetricsRegistry({ maximumProcedures }) as IMetricsRegistryInternal;
      const routers = sides.map(() => {
        return registry.attach();
      });
      const declared = sides.map((): IDeclared => {
        return { answered: new Map(), hearing: new Map(), made: new Map(), notifying: new Map() };
      });

      for (const [index, given] of declarations.entries()) {
        const declaration = { ...given, serviceRevision: given.serviceRevision ?? 1 };
        const { as, notifies, procedureId, refused, router, serviceId } = declaration;
        const at = `${String(serviceId)}/${String(procedureId)}`;
        const metrics = routers[router] as IRouterMetrics;
        const own = declared[router] as IDeclared;
        let thrown: unknown;

        try {
          if (as === 'requester') {
            own.made.set(at, metrics.declareRequester(declaration));
          } else if (as === 'notification') {
            own.hearing.set(at, metrics.declareNotification(declaration));
          } else {
            const series = metrics.declareResolver(declaration, { notifies: notifies === true });

            own.answered.set(at, series.calls);

            if (series.notifying !== undefined) {
              own.notifying.set(at, series.notifying);
            }
          }
        } catch (error) {
          thrown = error;
        }

        expect(reasonOf(thrown), `declaration ${String(index + 1)}: ${String(thrown)}`).toBe(
          refused
        );
      }

      for (const count of counts) {
        countOn(count, { declared, routers });
      }

      const written = registry.exposition(readingsOf(readings, familiesOf(registry, families)));

      expect(written.contentType).toBe(MEDIA_TYPE);
      expect(written.text.split('\n').slice(0, -1)).toEqual(exposition);
      expect(written.text).toBe(exposition.length === 0 ? '' : `${exposition.join('\n')}\n`);
    });
  }
});

// debugging 7.4
test.describe('the ceilings of procedures', () => {
  for (const { differs = [], name, outcome, value } of CEILINGS) {
    const isExcused = differs.some(({ language }) => {
      return language === 'TypeScript';
    });

    test(name, () => {
      test.skip(isExcused, 'a row of the support matrix excuses this side');

      const making = () => {
        return createMetricsRegistry({ maximumProcedures: value });
      };

      if (outcome === 'taken') {
        expect(making).not.toThrow();
      } else {
        expect(making).toThrow(
          new ProgrammerError(
            `maximumProcedures is a whole number from 1 to 2147483647, not ${String(value)}`
          )
        );
      }
    });
  }
});

// debugging 1.1
test.describe('the exits', () => {
  // played once, as the C# side plays them: a retry would hide what fails there
  test.describe.configure({ retries: 0 });

  for (const exit of EXITS) {
    test(exit.name, async () => {
      await playConversation(exit, {
        metricsRegistry: createMetricsRegistry(),
        wallClock: WALL_CLOCK,
      });
    });
  }
});
