// ── name control ──────────────────────────────────────────────────────────────

// An adapter's seam over a server's names, which the participant's suites hold: each subscription
// and unsubscription of a name its participant asks, in order, and the answers the test gives, so
// that a twin orders a broker's words against a stop, a capacity and a link's loss as it chooses.

// dependencies

import type { BrokerTopic, IBrokerAdapter } from '../../transport/types';

// interfaces

/** An answer the test holds of what its participant asked of a name. */
export interface IHeldAnswer {
  /** Gives the answer alone, handing nothing to the adapter beneath: a lost link's word. */
  answer(): void;
  /** Its broker's word: an unsubscription handed to the adapter beneath, then its answer given. */
  grant(): void;
  /** Fails it with `error`, as its broker's refusal or its adapter's bound past. */
  refuse(error?: Error): void;
}

/** What the test holds of an adapter's subscriptions and unsubscriptions of a name. */
export interface INameControl {
  /** What its participant asked of a name, in its order, each `subscribe` or `unsubscribe`. */
  readonly asked: string[];
  /**
   * The error its adapter's stop fails each held, unanswered subscription with, as a real adapter's
   * stop fails what its link still awaited. Left undefined, those subscriptions stay pending.
   */
  failingAtStop: Error | undefined;
  /** Called once inside the next unsubscription of a name, as a link lost in that call. */
  inCall: (() => void) | undefined;
  /** Each subscription of a name handed on as it is asked, its answer held for the test. */
  isHoldingSubscribes: boolean;
  /** Each unsubscription of a name held for the test, handed on once granted. */
  isHoldingUnsubscribes: boolean;
  /** Each unsubscription not held answered at once, as an adapter that lets a name go at once. */
  isLettingGoAtOnce: boolean;
  /** Each unsubscription not held refused at once with this, as a broker that keeps a name. */
  refusing: Error | undefined;
  /** What its adapter's stop awaits before it stops the adapter beneath: a stop held open. */
  stopping: Promise<void> | undefined;
  readonly subscribes: IHeldAnswer[];
  readonly unsubscribes: IHeldAnswer[];
  /** The adapter its participant is built over, `adapter` beneath it. */
  wrap(adapter: IBrokerAdapter): IBrokerAdapter;
}

// constants

/** What a held operation fails with unless the test names another. */
export const REFUSED = new Error('the broker refuses');

// helpers

/** The count of `what` in `control`'s asks. */
export const askedOf = (control: INameControl, what: 'subscribe' | 'unsubscribe'): number => {
  return control.asked.filter((each) => {
    return each === what;
  }).length;
};

/** Holds and refuses nothing more of what `control` is asked, so that a stop meets its broker. */
export const passAll = (control: INameControl): void => {
  control.failingAtStop = undefined;
  control.inCall = undefined;
  control.isHoldingSubscribes = false;
  control.isHoldingUnsubscribes = false;
  control.refusing = undefined;
  control.stopping = undefined;
};

/** Waits, a millisecond at a time, until `condition` holds: bounded by its test's timeout alone. */
export const untilHolds = async (condition: () => boolean): Promise<void> => {
  while (!condition()) {
    await new Promise((resolve) => {
      setTimeout(resolve, 1);
    });
  }
};

// main

export const createNameControl = (): INameControl => {
  // the held subscriptions not answered yet, each failed by its adapter's stop in that mode
  const unanswered = new Set<(error: Error) => void>();
  const control: INameControl = {
    asked: [],
    failingAtStop: undefined,
    inCall: undefined,
    isHoldingSubscribes: false,
    isHoldingUnsubscribes: false,
    isLettingGoAtOnce: false,
    refusing: undefined,
    stopping: undefined,
    subscribes: [],
    unsubscribes: [],
    wrap: (adapter) => {
      return Object.assign(Object.create(adapter) as IBrokerAdapter, {
        subscribe: (topic: BrokerTopic, options?: Parameters<IBrokerAdapter['subscribe']>[1]) => {
          if (topic[1] !== 's') {
            return adapter.subscribe(topic, options);
          }

          control.asked.push('subscribe');

          // * handed on at once, as a broker installs a subscription as it reads it, its answer held
          const subscribing = adapter.subscribe(topic, options);

          if (!control.isHoldingSubscribes) {
            return subscribing;
          }

          subscribing.catch(() => {});

          return new Promise<void>((resolve, reject) => {
            const failed = (error: Error): void => {
              unanswered.delete(failed);
              reject(error);
            };
            const given = (): void => {
              unanswered.delete(failed);
              subscribing.then(resolve, reject);
            };

            unanswered.add(failed);
            control.subscribes.push({
              answer: given,
              grant: given,
              refuse: (error = REFUSED) => {
                // its broker holds nothing of a subscription it refused
                adapter.unsubscribe(topic).catch(() => {});
                failed(error);
              },
            });
          });
        },
        stop: async () => {
          const { failingAtStop, stopping } = control;

          if (failingAtStop !== undefined) {
            for (const failed of unanswered) {
              failed(failingAtStop);
            }
          }

          if (stopping !== undefined) {
            await stopping;
          }

          await adapter.stop();
        },
        unsubscribe: (topic: BrokerTopic) => {
          if (topic[1] !== 's') {
            return adapter.unsubscribe(topic);
          }

          control.asked.push('unsubscribe');

          const { inCall } = control;

          control.inCall = undefined;

          if (control.isHoldingUnsubscribes) {
            inCall?.();

            return new Promise<void>((resolve, reject) => {
              control.unsubscribes.push({
                answer: () => {
                  resolve();
                },
                grant: () => {
                  adapter.unsubscribe(topic).then(resolve, reject);
                },
                refuse: (error = REFUSED) => {
                  reject(error);
                },
              });
            });
          }

          if (control.refusing !== undefined) {
            inCall?.();

            return Promise.reject(control.refusing);
          }

          const leaving = adapter.unsubscribe(topic);

          inCall?.();

          if (control.isLettingGoAtOnce) {
            leaving.catch(() => {});

            return Promise.resolve();
          }

          return leaving;
        },
      });
    },
  };

  return control;
};
