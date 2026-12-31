// ── AMQP management ───────────────────────────────────────────────────────────

// RabbitMQ 4's management over AMQP 1.0, on the connection it is asked on (spec 15.33; AMQP
// Request-Response Messaging with Link Pairing v1.0, HTTP over AMQP): each request a pair of its
// own, a sender then a receiver of one name, on a session that ends with the request.

// dependencies

import rhea, { type EventContext } from 'rhea';
import type { Connection, Receiver, Sender, Session } from './endpoints';
import { BrokerDeniedError } from '../broker/broker-denied-error';
import { GenericError, toCancelError } from '../transport/errors';
import { laterTask } from '../runtime/later-task';

// interfaces

/** A request of the management: its method, its path, and its body, where it has one. */
export interface IAmqpManagementRequest {
  readonly body?: unknown;
  readonly method: 'DELETE' | 'GET' | 'POST' | 'PUT';
  /**
   * Told what refuses it, its answer or its broker's end of its pair, as that is read: before the
   * end of its connection behind it.
   */
  readonly onRefused?: ((refusal: Error) => void) | undefined;
  readonly path: string;
  /**
   * What an answer refuses, which fails the request; none where it takes it. Given one, its broker's
   * end of the pair refuses it too.
   */
  readonly refusalOf?: ((answer: IAmqpManagementAnswer) => Error | undefined) | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** What names an inbox its management is asked for, and hears its refusal as it is read. */
interface IInboxRequest extends Pick<IAmqpManagementRequest, 'onRefused' | 'signal'> {
  readonly queue: string;
}

/** What the management answered: its status, the answer's subject, and its body. */
export interface IAmqpManagementAnswer {
  readonly body: unknown;
  readonly status: number;
}

// constants

/** The address of RabbitMQ 4's management node. */
export const MANAGEMENT_ADDRESS = '/management';

// the name of the pair, as RabbitMQ's own clients name it
const PAIR_NAME = 'management-link-pair';

// helpers

// the condition and description an ended endpoint carries, as a refusal names it
const conditionOf = (error: unknown): string => {
  const { condition, description } = (error ?? {}) as {
    condition?: unknown;
    description?: unknown;
  };

  if (typeof condition !== 'string') {
    return 'no error';
  }

  return typeof description === 'string' && description !== ''
    ? `${condition}, ${description}`
    : condition;
};

// ! a terminus an ATTACH left null, which rhea reads back as a typed null rather than as none
export const isNone = (terminus: unknown): boolean => {
  return (
    terminus === undefined ||
    terminus === null ||
    (typeof terminus === 'object' && 'value' in terminus && terminus.value === null)
  );
};

// the terminus its peer's ATTACH named for `link`: its source, or its target
export const terminusOf = (link: Receiver | Sender, end: 'source' | 'target'): unknown => {
  return (link as unknown as { remote: { attach: Record<string, unknown> } }).remote.attach[end];
};

/**
 * Answers at once the DETACH its peer sent `link`, as its close is heard: rhea answers one a turn
 * later, which would go after an END its session sent meanwhile, a frame on a channel that ended
 * (AMQP 1.0 §2.5.5).
 */
export const answerDetach = (link: Receiver | Sender | undefined): void => {
  link?.close();
};

/**
 * Ends `session` once its peer's BEGIN came, and nothing once its connection's CLOSE went: rhea,
 * answered BEGIN past its END, begins it again, a BEGIN its peer reads as another session's.
 */
export const endSession = (session: Session | undefined): void => {
  const { remote } = (session ?? {}) as { remote?: { begin?: unknown } };

  if (session !== undefined && remote?.begin === undefined) {
    session.once('session_open', () => {
      if (session.connection.is_open()) {
        endSession(session);
      }
    });

    return;
  }

  // ! its CLOSE is the last frame a connection writes (AMQP 1.0 §2.4.3)
  if (session?.connection.is_open() !== true) {
    return;
  }

  try {
    session.close();
  } catch {
    // its connection ended already
  }
};

// ! one session of the management at a time on a connection, the one channel its broker's channel-max
// keeps for it: each connection's last request, settled once rhea freed its session's channel
const channels = new WeakMap<Connection, Promise<void>>();

// each request's message-id, which its answer's correlation-id names: one counter for every pair
let requests = 0;

// definition

/**
 * One request of RabbitMQ's management over `connection`, answered by its status: on a session of
 * its own, its pair opened one link after the other, its request sent pre-settled, its answer the
 * one whose correlation-id names it, accepted, then its session ended. It fails as either link is
 * detached, its session ends, its connection ends, or its signal aborts, and no answer of an ended
 * pair is taken by another. Since rhea keys a session's links by their name alone, a receiver opened
 * beside its same-named sender would replace it in that index: so the sender's ATTACH is answered
 * before the receiver's goes, and the session ends after each request, no entry it evicted
 * outliving it. One session of it at a time on a connection: a request made while the last one's
 * channel is held waits for its broker's END, given up by its signal or its connection's end (spec
 * 15.34). Nothing is settled but `accepted`, since rhea batches adjacent dispositions of mixed
 * outcomes under the first.
 */
export const requestOf = (
  connection: Connection,
  request: IAmqpManagementRequest
): Promise<IAmqpManagementAnswer> => {
  const { body = null, method, onRefused, path, refusalOf, signal } = request;

  requests += 1;

  const messageId = `bead-${String(requests)}`;

  return new Promise<IAmqpManagementAnswer>((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(toCancelError(signal));

      return;
    }

    const former = channels.get(connection);
    const { promise: freed, resolve: free } = Promise.withResolvers<void>();

    channels.set(connection, freed);

    const common = {
      name: PAIR_NAME,
      properties: { paired: true },
      rcv_settle_mode: 0,
      snd_settle_mode: 1,
      source: { address: MANAGEMENT_ADDRESS },
      target: { address: MANAGEMENT_ADDRESS },
    };
    let isSettled = false;
    let refused: string | undefined;
    // its session, none while it waits for the last one's channel
    let current: Session | undefined;

    const detach = (): void => {
      connection.removeListener('disconnected', lost);
      connection.removeListener('connection_close', lost);
      signal?.removeEventListener('abort', abort);
    };
    // * the session ended, whatever came: what it held goes with it
    const end = (): void => {
      if (current === undefined) {
        // * given up before it began: the next waits for the one before it alone
        void former?.then(free);
      } else {
        endSession(current);
      }
    };
    const fail = (error: Error): void => {
      if (isSettled) {
        return;
      }

      isSettled = true;
      detach();
      end();
      reject(error);
    };
    const lost = (): void => {
      fail(new GenericError(`the management's connection ended as it asked ${method} ${path}`));
    };
    const abort = (): void => {
      fail(toCancelError(signal as AbortSignal));
    };
    const ended = (what: string) => {
      return (context: EventContext): void => {
        const link = context.receiver ?? context.sender;
        const error = (link ?? context.session)?.error;

        answerDetach(link);

        if (isSettled) {
          return;
        }

        const words =
          refused === what
            ? `its broker refused the management's ${what} as it asked ${method} ${path}: ${conditionOf(error)}`
            : `the management's ${what} ended as it asked ${method} ${path}: ${conditionOf(error)}`;

        if (refusalOf === undefined) {
          fail(new GenericError(words));

          return;
        }

        // ! what its broker's end refuses, told at once as its answer's is: a request its permissions
        // refuse is answered by no status (spec 15.33)
        const refusal = new BrokerDeniedError(words);

        fail(refusal);
        onRefused?.(refusal);
      };
    };
    // * an ATTACH that names no terminus of its own is a refusal, its DETACH to follow, whose
    // condition fails the request (AMQP 1.0 §2.6.3): nothing more goes on its pair
    const isRefused = (link: Receiver | Sender, what: 'receiver' | 'sender'): boolean => {
      if (!isNone(terminusOf(link, what === 'sender' ? 'target' : 'source'))) {
        return false;
      }

      refused = what;

      return true;
    };
    const begin = (): void => {
      if (isSettled) {
        return;
      }

      // ! no BEGIN behind its connection's CLOSE, which went as it waited
      if (!connection.is_open()) {
        lost();

        return;
      }

      const session: Session = connection.create_session();

      current = session;
      session.on('session_error', ended('session'));
      session.on('session_close', ended('session'));
      session.once('session_close', () => {
        // ! rhea frees its channel two ticks after it tells its END: a session made before then would
        // take the next one
        laterTask(free);
      });
      session.begin();

      const sender: Sender = session.open_sender(common);
      const send = (): void => {
        if (isSettled) {
          return;
        }

        sender.send({
          body,
          message_id: messageId,
          reply_to: '$me',
          subject: method,
          to: path,
        });
      };

      sender.on('sender_error', ended('sender'));
      sender.on('sender_close', ended('sender'));
      // * the receiver opened once the sender's ATTACH was answered, never beside it
      sender.once('sender_open', () => {
        if (isSettled || isRefused(sender, 'sender')) {
          return;
        }

        const receiver: Receiver = session.open_receiver({
          ...common,
          autoaccept: false,
          credit_window: 0,
        });

        // ! its credit granted with its ATTACH, before its request goes: rhea writes a session's
        // transfers before its links' FLOWs, and RabbitMQ ends a session asked with none
        receiver.add_credit(1);
        receiver.on('receiver_error', ended('receiver'));
        receiver.on('receiver_close', ended('receiver'));
        receiver.once('receiver_open', () => {
          if (isRefused(receiver, 'receiver')) {
            return;
          }

          if (sender.sendable()) {
            send();
          } else {
            sender.once('sendable', send);
          }
        });
        receiver.on('message', (context: EventContext) => {
          const { delivery, message } = context;
          const answered = message?.correlation_id;

          delivery?.accept();

          // ! an answer to another request is none of this one's
          if (isSettled || answered !== messageId) {
            receiver.add_credit(1);

            return;
          }

          isSettled = true;
          detach();
          end();

          const answer: IAmqpManagementAnswer = {
            body: message?.body,
            status: Number(message?.subject),
          };
          const refusal = refusalOf?.(answer);

          if (refusal === undefined) {
            resolve(answer);

            return;
          }

          // ! at once: this promise's own turn comes after a CLOSE read behind the answer (spec 15.24)
          onRefused?.(refusal);
          reject(refusal);
        });
      });
    };

    connection.on('disconnected', lost);
    connection.on('connection_close', lost);
    signal?.addEventListener('abort', abort, { once: true });

    if (former === undefined) {
      begin();
    } else {
      void former.then(begin);
    }
  });
};

/** A queue's path, its name percent-encoded as one segment (RFC 3986 §2.1). */
export const queuePathOf = (queue: string): string => {
  return `/queues/${encodeURIComponent(queue)}`;
};

/**
 * Declares `queue` an inbox on `connection`: exclusive to it, classic and not durable, so that it
 * ends with it; answered 200 or 201 (spec 15.33).
 */
export const declareInbox = async (
  connection: Connection,
  { onRefused, queue, signal }: IInboxRequest
): Promise<void> => {
  await requestOf(connection, {
    body: rhea.types.wrap_map({
      arguments: rhea.types.wrap_map({ 'x-queue-type': 'classic' }),
      auto_delete: false,
      durable: false,
      exclusive: true,
    }),
    method: 'PUT',
    onRefused,
    path: queuePathOf(queue),
    refusalOf: ({ body, status }) => {
      return status === 200 || status === 201
        ? undefined
        : new BrokerDeniedError(
            `its broker answered the declaration of ${queue} ${answerOf(status, body)}`
          );
    },
    signal,
  });
};

/** Binds `queue` to the topic exchange `exchange` by its own name; answered 204 (spec 15.33). */
export const bindInbox = async (
  connection: Connection,
  { exchange, onRefused, queue, signal }: IInboxRequest & { readonly exchange: string }
): Promise<void> => {
  await requestOf(connection, {
    body: rhea.types.wrap_map({
      arguments: rhea.types.wrap_map({}),
      binding_key: queue,
      destination_queue: queue,
      source: exchange,
    }),
    method: 'POST',
    onRefused,
    path: '/bindings',
    refusalOf: ({ body, status }) => {
      return status === 204
        ? undefined
        : new BrokerDeniedError(
            `its broker answered the binding of ${queue} ${answerOf(status, body)}`
          );
    },
    signal,
  });
};

/** Deletes `queue`, an inbox let go; answered 200 (spec 15.34). */
export const deleteInbox = async (
  connection: Connection,
  { queue, signal }: { queue: string; signal?: AbortSignal | undefined }
): Promise<void> => {
  const { body, status } = await requestOf(connection, {
    method: 'DELETE',
    path: queuePathOf(queue),
    signal,
  });

  if (status !== 200) {
    throw new GenericError(
      `its broker answered the deletion of ${queue} ${answerOf(status, body)}`
    );
  }
};

/** A status as a refusal names it, with what its body says where it says something. */
export const answerOf = (status: number, body: unknown): string => {
  return typeof body === 'string' && body !== '' ? `${String(status)}: ${body}` : String(status);
};
