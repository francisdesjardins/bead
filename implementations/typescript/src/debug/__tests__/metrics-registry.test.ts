import { ProtocolCode } from '../../envelope/constants';
import { expect, test } from '@playwright/test';
import { ProgrammerError } from '../../transport/errors';
import {
  attachedTo,
  CallEnding,
  createMetricsRegistry,
  type IMetricsRegistry,
  type IMetricsRegistryInternal,
  METRICS_REGISTRY_DEFAULTS,
  microsecondsOf,
} from '../metrics-registry';

// helpers

const echo = { procedureId: 1, procedureName: 'echo', serviceId: 2, serviceRevision: 3 };

/**
 * What an exposition writes of the calls a server answers, by each series' labels: its handled
 * counts summed, its `_count` and its started count.
 */
const answeredOf = (
  text: string
): Map<string, { count: number; handled: number; started: number }> => {
  const read = new Map<string, { count: number; handled: number; started: number }>();

  for (const line of text.split('\n')) {
    const sample =
      /^(?:bead_server_call_|rpc_server_call_)(handled_total|started_total|duration_seconds_count)\{(?:rpc_system_name="bead",)?(rpc_method="[^"]*")[^}]*\} (\d+)$/u.exec(
        line
      );

    if (sample !== null) {
      const [, family = '', labels = '', value = ''] = sample;
      const counts = read.get(labels) ?? { count: 0, handled: 0, started: 0 };
      const key =
        family === 'handled_total' ? 'handled' : family === 'started_total' ? 'started' : 'count';

      counts[key] += Number(value);
      read.set(labels, counts);
    }
  }

  return read;
};

// definition

test.describe('attachedTo', () => {
  test('refuses a registry that createMetricsRegistry did not make, and takes none', () => {
    const made = createMetricsRegistry();
    // @ts-expect-error -- its mark is missing, so a registry written by hand does not compile
    const wrapped: IMetricsRegistry = {
      exposition: () => {
        return made.exposition();
      },
    };

    // as a copy of the module in another bundle makes it: its methods alone, no symbol of this one
    const elsewhere = Object.fromEntries(Object.entries(made)) as unknown as IMetricsRegistry;

    expect(() => {
      attachedTo(wrapped);
    }).toThrow(new ProgrammerError('a metrics registry is what createMetricsRegistry makes'));
    expect(attachedTo(made)).toBeDefined();
    expect(attachedTo(elsewhere)).toBeDefined();
    expect(attachedTo(undefined)).toBeUndefined();
  });
});

test.describe('createMetricsRegistry', () => {
  test('shares notification counts across repeated declarations and keeps another procedure separate', () => {
    const registry = createMetricsRegistry() as IMetricsRegistryInternal;
    const procedure = { ...echo, serviceId: 1, serviceRevision: 1 };
    const first = registry.attach().declareResolver(procedure, { notifies: true }).notifying;
    const second = registry
      .attach()
      .declareResolver({ ...procedure, serviceRevision: 2 }, { notifies: true }).notifying;
    const other = registry
      .attach()
      .declareResolver(
        { ...procedure, procedureId: 2, procedureName: 'other' },
        { notifies: true }
      ).notifying;

    expect(first).toBeDefined();
    expect(second).toBe(first);
    expect(other).toBeDefined();
    expect(other).not.toBe(first);

    first?.sent();
    second?.sent();
    second?.failed();
    other?.failed();

    expect(
      registry
        .exposition()
        .text.split('\n')
        .filter((line) => {
          return line.startsWith('bead_notifications_sent_total{');
        })
    ).toEqual([
      'bead_notifications_sent_total{rpc_method="1/echo"} 2',
      'bead_notifications_sent_total{rpc_method="1/echo",error_type="error"} 1',
      'bead_notifications_sent_total{rpc_method="1/other"} 0',
      'bead_notifications_sent_total{rpc_method="1/other",error_type="error"} 1',
    ]);
  });

  test('writes a lone surrogate in a name as U+FFFD, as spec 7.4 writes a detail', () => {
    const registry = createMetricsRegistry() as IMetricsRegistryInternal;
    const client = registry.attach();

    client.declareNotification({ ...echo, procedureName: 'a\uD800b' });
    client.declareNotification({ ...echo, procedureId: 2, procedureName: 'c\uDC00' });
    client.declareNotification({ ...echo, procedureId: 3, procedureName: '😀' });

    expect(
      registry
        .exposition()
        .text.split('\n')
        .filter((line) => {
          return line.startsWith('bead_notifications_heard_total{');
        })
    ).toEqual([
      'bead_notifications_heard_total{rpc_method="2/a�b"} 0',
      'bead_notifications_heard_total{rpc_method="2/c�"} 0',
      'bead_notifications_heard_total{rpc_method="2/😀"} 0',
    ]);
  });

  // spec 16.7
  test('refuses a declaration as it is made, in sentences that name its address, its names and its reason, declaring nothing', () => {
    const registry = createMetricsRegistry({ maximumProcedures: 1 }) as IMetricsRegistryInternal;
    const metrics = registry.attach();

    metrics.declareResolver(echo, { notifies: false });

    const before = registry.exposition().text;

    expect(() => {
      return metrics.declareRequester({ ...echo, procedureName: 'other' });
    }).toThrow(
      new ProgrammerError(
        'the metrics registry holds 2/1 as "echo", and is given "other": another name at its address'
      )
    );
    expect(() => {
      return metrics.declareRequester({ ...echo, procedureId: 2 });
    }).toThrow(
      new ProgrammerError(
        'the metrics registry holds "echo" at 2/1, and is given "echo" at 2/2: its name at another address'
      )
    );
    expect(() => {
      return metrics.declareRequester({ ...echo, procedureId: 2, procedureName: 'ECHO' });
    }).toThrow(
      new ProgrammerError(
        'the metrics registry holds "echo" at 2/1, and is given "ECHO" at 2/2: its name at another address'
      )
    );
    expect(() => {
      return metrics.declareResolver(
        { ...echo, procedureId: 3, procedureName: 'slow' },
        { notifies: false }
      );
    }).toThrow(
      new ProgrammerError(
        "the metrics registry's server families name 1 procedures at most, and 2/3 is one more: past the ceiling"
      )
    );
    expect(registry.exposition().text).toBe(before);

    // refused, it declared nothing: its address is free for its own name, in other families
    metrics.declareRequester({ ...echo, procedureId: 3, procedureName: 'slow' });

    expect(registry.exposition().text.split('\n')).toContain(
      'bead_client_call_started_total{rpc_method="2/slow"} 0'
    );
  });

  // spec 16.7
  test('refuses a name its service holds at another address in another case, declaring nothing', () => {
    const registry = createMetricsRegistry() as IMetricsRegistryInternal;
    const metrics = registry.attach();

    metrics.declareResolver({ ...echo, procedureName: 'getHTTPStatus' }, { notifies: false });

    expect(() => {
      return metrics.declareRequester({ ...echo, procedureId: 2, procedureName: 'getHttpStatus' });
    }).toThrow(
      new ProgrammerError(
        'the metrics registry holds "getHTTPStatus" at 2/1, and is given "getHttpStatus" at 2/2: its name at another address'
      )
    );

    // refused, it declared nothing: the address takes another name, and another service holds
    // the name
    metrics.declareResolver(
      { ...echo, procedureId: 2, procedureName: 'fail' },
      { notifies: false }
    );
    metrics.declareResolver(
      { ...echo, procedureName: 'getHttpStatus', serviceId: 3 },
      { notifies: false }
    );

    expect(
      registry
        .exposition()
        .text.split('\n')
        .filter((line) => {
          return (
            line.startsWith('bead_server_call_started_total{rpc_method="') &&
            !line.includes('_OTHER')
          );
        })
    ).toEqual([
      'bead_server_call_started_total{rpc_method="2/getHTTPStatus"} 0',
      'bead_server_call_started_total{rpc_method="2/fail"} 0',
      'bead_server_call_started_total{rpc_method="3/getHttpStatus"} 0',
    ]);
  });

  // spec 16.7
  test('counts a service declared at a second revision into its series', () => {
    const registry = createMetricsRegistry() as IMetricsRegistryInternal;
    const metrics = registry.attach();
    const first = metrics.declareResolver(echo, { notifies: false }).calls;
    // another router of the same side, given the registry, its service at a second revision
    const second = registry
      .attach()
      .declareResolver({ ...echo, serviceRevision: 4 }, { notifies: false }).calls;
    const other = metrics.declareResolver(
      { ...echo, procedureId: 2, procedureName: 'fail', serviceRevision: 5 },
      { notifies: false }
    ).calls;

    for (const series of [first, second, other]) {
      series.start();
      series.end(CallEnding.RESULT, 10);
    }

    const answered = answeredOf(registry.exposition().text);

    expect(answered.get('rpc_method="2/echo"')).toEqual({
      count: 2,
      handled: 2,
      started: 2,
    });
    expect(answered.get('rpc_method="2/fail"')).toEqual({
      count: 1,
      handled: 1,
      started: 1,
    });
  });

  // debugging 8.5 and 11.2
  test('writes each series from one reading of its counts', () => {
    const registry = createMetricsRegistry() as IMetricsRegistryInternal;
    const metrics = registry.attach();
    const echoing = metrics.declareResolver(echo, { notifies: false }).calls;
    const failing = metrics.declareResolver(
      { ...echo, procedureId: 2, procedureName: 'fail' },
      { notifies: false }
    ).calls;

    // three echoes started, two ended; one failing call ended; one call of _OTHER under way
    for (const series of [echoing, echoing, echoing, failing, metrics.otherServer]) {
      series.start();
    }

    echoing.end(CallEnding.RESULT, 10);
    echoing.end(CallEnding.APPLICATION, 20);
    failing.end(CallEnding.TIMEOUT, 30);

    const { text } = registry.exposition();
    const answered = answeredOf(text);

    // * its `_count` the sum of its handled counts, and what is under way never below 0
    for (const [labels, { count, handled, started }] of answered) {
      expect(count, labels).toBe(handled);
      expect(started, labels).toBeGreaterThanOrEqual(handled);
    }

    expect(
      [...answered].map(([labels, { handled, started }]) => {
        return [labels, started - handled];
      })
    ).toEqual([
      ['rpc_method="2/echo"', 1],
      ['rpc_method="2/fail"', 0],
      ['rpc_method="_OTHER"', 1],
    ]);
    expect(text.indexOf('# HELP bead_server_call_handled_total')).toBeLessThan(
      text.indexOf('# HELP bead_server_call_started_total')
    );
  });

  test('writes every line at the default ceiling, each of its 1,000 procedures ended in every way', () => {
    const registry = createMetricsRegistry() as IMetricsRegistryInternal;
    const router = registry.attach();
    const endings = [
      CallEnding.RESULT,
      ProtocolCode.SERVICE_UNKNOWN,
      ProtocolCode.PROCEDURE_UNKNOWN,
      ProtocolCode.SUBSCRIPTION_UNSUPPORTED,
      ProtocolCode.SESSION_REQUIRED,
      ProtocolCode.ACCESS_DENIED,
      ProtocolCode.PAYLOAD_TOO_LARGE,
      ProtocolCode.CAPACITY_EXCEEDED,
      ProtocolCode.CREDENTIAL_UNSUPPORTED,
      ProtocolCode.CHUNK_INVALID,
      ProtocolCode.CREDIT_EXCEEDED,
      ProtocolCode.PAYLOAD_UNDECODABLE,
      ProtocolCode.TRANSFER_STALLED,
      ProtocolCode.PAYLOAD_INVALID,
      ProtocolCode.PROCEDURE_FAILED,
      CallEnding.APPLICATION,
      CallEnding.CANCELLED,
      CallEnding.CLOSED,
      CallEnding.ERROR,
    ];

    for (let procedureId = 1; procedureId <= 1_000; procedureId += 1) {
      const { calls } = router.declareResolver(
        { ...echo, procedureId, procedureName: `echo${String(procedureId)}` },
        { notifies: false }
      );

      for (const ending of endings) {
        calls.start();
        calls.end(ending, 0);
      }
    }

    const lines = registry.exposition().text.split('\n');
    expect(
      lines.filter((line) => {
        return line !== '' && !line.startsWith('#');
      })
    ).toHaveLength(419_103);
    expect(lines.at(-2)).toBe(
      'rpc_server_call_duration_seconds_count{rpc_system_name="bead",rpc_method="_OTHER",rpc_status_code="OK"} 0'
    );
  });

  // spec 16.7
  test('folds ASCII letters alone as it compares names, a name outside ASCII its own, and takes a name at its address exactly', () => {
    const metrics = (createMetricsRegistry() as IMetricsRegistryInternal).attach();
    const resolve = (procedureId: number, procedureName: string) => {
      return metrics.declareResolver({ ...echo, procedureId, procedureName }, { notifies: false });
    };

    resolve(1, 'caf\u00e9');
    resolve(2, 'caf\u00c9');
    resolve(3, 'key');
    resolve(4, '\u212aey');
    metrics.declareRequester({ ...echo, procedureName: 'caf\u00e9' });

    expect(() => {
      return metrics.declareRequester({ ...echo, procedureName: 'CAF\u00e9' });
    }).toThrow(
      new ProgrammerError(
        'the metrics registry holds 2/1 as "caf\u00e9", and is given "CAF\u00e9": another name at its address'
      )
    );
    expect(() => {
      return resolve(5, 'KEY');
    }).toThrow(
      new ProgrammerError(
        'the metrics registry holds "key" at 2/3, and is given "KEY" at 2/5: its name at another address'
      )
    );
  });

  test('refuses a ceiling that is not a whole number above 0, and names 1,000 procedures by default', () => {
    expect(METRICS_REGISTRY_DEFAULTS).toEqual({ maximumProcedures: 1_000 });

    for (const maximumProcedures of [0, -1, 1.5, Number.NaN, Infinity, 2_147_483_648]) {
      expect(() => {
        return createMetricsRegistry({ maximumProcedures });
      }, String(maximumProcedures)).toThrow(
        new ProgrammerError(
          `maximumProcedures is a whole number from 1 to 2147483647, not ${String(maximumProcedures)}`
        )
      );
    }

    // a count's ceiling in spec 12.2 holds (debugging 7.4)
    expect(() => {
      return createMetricsRegistry({ maximumProcedures: 2_147_483_647 });
    }).not.toThrow();
  });
});

test.describe('microsecondsOf', () => {
  // debugging 11.4
  test("holds a duration in whole microseconds, its fraction dropped, a reading's binary fraction losing none", () => {
    expect(
      [0, 0.03, 0.0309, 0.3 - 0.2, 1, 1_000.0004, 2.5].map((milliseconds) => {
        return microsecondsOf(milliseconds);
      })
    ).toEqual([0, 30, 30, 100, 1_000, 1_000_000, 2_500]);
  });
});

test('counts a protocol failure outside a resolvers family as procedure failed', () => {
  const registry = createMetricsRegistry() as IMetricsRegistryInternal;
  const series = registry
    .attach()
    .declareResolver({ ...echo, serviceId: 1, serviceRevision: 1 }, { notifies: false }).calls;
  series.start();
  series.end(ProtocolCode.ENVELOPE_MALFORMED, 7);
  expect(registry.exposition().text.split('\n')).toContain(
    'bead_server_call_handled_total{rpc_method="1/echo",error_type="PROCEDURE_FAILED",rpc_status_code="PROCEDURE_FAILED"} 1'
  );
});
