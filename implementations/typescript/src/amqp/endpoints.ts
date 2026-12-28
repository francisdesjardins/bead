// ── AMQP endpoints ────────────────────────────────────────────────────────────

// rhea's endpoints, each listened to by the events rhea's own enums name for it: its types take any
// string, so a name misspelled would compile and its listener never be called.

// dependencies

import type {
  Connection as RheaConnection,
  ConnectionEvents,
  Container as RheaContainer,
  EventContext,
  Receiver as RheaReceiver,
  ReceiverEvents,
  Sender as RheaSender,
  SenderEvents,
  Session as RheaSession,
  SessionEvents,
} from 'rhea';
import type { Listened } from '../runtime/listened';

// types

type EventsOf<Name extends string> = { [Event in Name]: [context: EventContext] };
type SenderEvent = `${SenderEvents}`;
type ReceiverEvent = `${ReceiverEvents}`;
// * what an endpoint has no listener for comes to the one above it: a link's to its session, then to
// its connection, then to the container
type SessionEvent = ReceiverEvent | SenderEvent | `${SessionEvents}`;
type ConnectionEvent = SessionEvent | `${ConnectionEvents}`;

/** A sender of rhea's, by the events it tells. */
export type Sender = Listened<RheaSender, EventsOf<SenderEvent>>;

/** A receiver of rhea's, by the events it tells. */
export type Receiver = Listened<RheaReceiver, EventsOf<ReceiverEvent>>;

/** A session of rhea's, by the events it tells. */
export type Session = Listened<RheaSession, EventsOf<SessionEvent>>;

/** A connection of rhea's, by the events it tells. */
export type Connection = Listened<RheaConnection, EventsOf<ConnectionEvent>>;

/** A container of rhea's, by the events it tells. */
export type Container = Listened<RheaContainer, EventsOf<ConnectionEvent>>;
