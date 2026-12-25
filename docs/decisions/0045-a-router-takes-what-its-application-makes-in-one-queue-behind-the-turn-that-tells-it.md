# 0045 — A router takes what its application makes in one queue, behind the turn that tells it

- **Status**: accepted
- **Scope**: the protocol, and every side's routers: what an application does with its side from
  within a telling, in section 9.0 of [`spec/spec.md`](../../spec/spec.md), a call made before a
  dispose and one made after, in 9.1, and the order a publisher's messages keep in the in-memory
  broker, in 15.24; each side's queue of turns, the deferral at its public surface, a dispose's two
  marks, a client's dispose, which awaits its router's ([0059](0059-a-clients-dispose-lets-its-router-finish-then-ends-its-transport-for-good.md)), and the conversations of `spec/conversations.json` that carry a `listener`. The Rust
  side's owner, its jobs, its panic and its handles are
  [0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md)'s; the
  in-memory transport's later turn
  [0036](0036-an-in-memory-transport-connects-two-routers-of-one-process.md)'s;
  a broker adapter's offer
  [0040](0040-a-brokers-adapter-offers-bytes-at-topics-and-bead-keeps-its-own-credit-credential-and-heartbeat.md)'s;
  a debug listener's guard and its error
  [0013](0013-every-language-debugs-alike-at-no-cost-when-off.md)'s; the C# side's types and
  parameters [0007](0007-csharp-interfaces-blocks-two-parameters-no-warning.md)'s.

## Context

**A side tells its application things within a turn, and the application answers within the
telling.** A router reports an error with its connection (spec 9.0), traces each envelope it reads
and sends to a debug listener (`debugging.md` 2), and asks its client's application of a failure
that pairs no call. Within each, the application may use the side: call a command, notify, cancel,
dispose. Each side runs a router's turns one at a time, so a telling sits inside a turn that has
not finished, and what the application makes there must go somewhere relative to what that turn
sends and to what it defers.

**Three orders are at stake, and each is observable on the wire:**

- **The report case.** A resolver throws; the turn answers `PROCEDURE_FAILED` and reports the
  error; the report listener calls a command on the same connection. The command goes before the
  failure, or after it.
- **The read case.** A turn tells its debug listener that it read an `ELSEWHERE` whose transport
  carried nothing, and defers that request's `SESSION_REQUIRED` to a later turn (spec 15.1); the
  listener calls a command on the same connection. The command goes before the deferred refusal, or
  after it.
- **A dispose within a telling, or just after a call.** A call made before a dispose either goes or
  fails unsent, and a turn whose listener disposes of the router either sends its own answer or
  does not.

The in-memory broker meets the same question from the other side: a listener that publishes within
the broker's turn, after its publisher queued an earlier publish, either keeps 15.24's order "in
the order its publisher published it to that topic" or overtakes it.

**The standards point one way.**

- **One FIFO of jobs.** ECMAScript runs a job to completion before the next starts, from a FIFO
  queue ([ECMA-262, Jobs](https://tc39.es/ecma262/#sec-jobs)); HTML drains one microtask queue in
  order at each checkpoint
  ([HTML, "perform a microtask checkpoint"](https://html.spec.whatwg.org/multipage/webappapis.html#perform-a-microtask-checkpoint)).
  The TypeScript side's later turns are microtasks, and so are its in-memory transport's hand-offs;
  a promise reaction queues at the tail of that same queue, behind a hand-off already there. No
  microtask jumps one queued before it.
- **The actor's mailbox.** An actor takes one message at a time from one mailbox, and a message it
  sends itself goes to that mailbox's tail. The order guaranteed is per sender and receiver
  ([Erlang/OTP Reference Manual, "Processes"](https://www.erlang.org/doc/system/ref_man_processes.html):
  "if an entity sends multiple signals to the same destination entity, the order is preserved";
  [Akka, "Message Delivery Reliability"](https://doc.akka.io/docs/akka/current/general/message-delivery-reliability.html):
  "for a given pair of actors", "not transitive"). The owner of
  [0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md) is that
  actor, and its queue the mailbox.
- **Linearizability.** One FIFO whose post is atomic orders two operations by their posts: where
  one happens before the other (Lamport, "Time, Clocks, and the Ordering of Events in a Distributed
  System", CACM 21(7), 1978), it goes first, and the queue is linearizable (Herlihy & Wing,
  "Linearizability", ACM TOPLAS 12(3), 1990). No conversation can tell it, so the spec does not
  state it.
- **A stop that is an ordinary message.** Akka's `PoisonPill` "is enqueued as an ordinary message
  and will be handled after messages that were already queued in the mailbox", and what is sent
  after it goes to dead letters
  ([Akka, "Actors"](https://doc.akka.io/docs/akka/current/actors.html#poisonpill)).
- **A dispose at once, for its caller.** After `Dispose`, a member throws `ObjectDisposedException`
  (.NET's Dispose pattern), and `[Symbol.dispose]` is synchronous
  ([TC39 Explicit Resource Management](https://github.com/tc39/proposal-explicit-resource-management)).
  Both ask that what is made after the dispose fail; neither asks that what was made before it be
  dropped.
- **Not TCP.** RFC 9293's CLOSE is graceful, and its ABORT (§3.10.5) gives queued SENDs "connection
  reset" and flushes them. Bead's dispose rejects every pending call at once and lets what was made
  before it go: it is neither, and neither is cited for it.

**The options weighed:**

- **F, one FIFO of turns per router**, what the application makes from within a telling joining its
  tail: the decision below.
- **L, a lane of the turn's own for everyone**: what a turn defers and what its application makes
  within it run as that turn ends, ahead of the queue. It lets a publish made within the broker's
  turn overtake one its publisher made before it, against 15.24; it lets a call made later by
  happens-before overtake one made earlier, against 0044's "draws the call id and sends in the order
  calls are made"; and it is not the TypeScript side's queue, where no microtask jumps one before
  it. Mending it takes a sequence drawn at each call and a reorder buffer on two sides.
- **Two queues on the Rust side**: the application's operations at the tail and the router's own
  continuations on the lane. In the read case, the Rust side alone would then send the refusal
  before the listener's call, where the TypeScript and C# sides, each one FIFO, send the call first.
- **K, a dispose at once with a permit per call**: one mark set at once, and each call made before
  the dispose carrying its right to go. The turn's own answer is made after the listener returns,
  so it carries no permit, and K still refuses it, against spec 9.0's "a report never changes what
  its turn answers". A permit is needed on every kind of job — an answer, a notification, a cancel,
  an inbound refusal, a timer's — which is a sequence by another name.
- **A call made before a dispose does not go**, as ABORT flushes. The TypeScript side would need a
  queue outside any turn to hold its hand-off, or keep a row of the matrix open for good, and the
  certainty bought, that a call never ran, covers only calls not yet sent: a call already sent when
  a dispose comes is as uncertain on every side.
- **Defer the telling instead of the operations**, as WHATWG's WebSocket fires its events from
  queued tasks. Some tellings are asked, not told: a client's unpaired failure is read for its
  return within the turn, on every side, and cannot come later. The design would split listeners
  into told later and asked now, the classification it meant to avoid; it changes spec 9.0's first
  half for every listener, costs a queued job per traced envelope while someone listens, and loses
  the turn a trace was raised in, which the debug trace and DevTools read. WHATWG queues `onclose`
  because nothing reads its return; Node's `EventEmitter`, whose listeners run synchronously, is the
  model of Bead's tellings.
- **Calls inline on every side**: a Rust turn borrows its state and cannot run a call within it,
  and a report would change what its turn sends first.

## Decision

**F: one FIFO of turns per router, on every side.** Spec 9.0 states the rule, the conversations
under `listener` and the twins below hold it. Each side keeps four rules.

1. **One FIFO.** A router runs its turns one at a time, from one queue, in the order they were
   queued: on the Rust side, the owner's queue alone, with no lane; on the C# side, the
   `SerialScheduler`'s queue, which `Post`, a posted continuation and the deferral below all join;
   on the TypeScript side, the microtask queue, which its later turns, its in-memory transport's
   hand-offs and the deferral below all join.
2. **From within a telling.** What the application makes from within a telling never runs within
   the turn that tells. It joins the FIFO's tail when it is made: behind what that turn sends at
   once, and in its place among what that turn and others defer. This is run to completion as
   ECMA-262's jobs define it, and a self-send as the actor model defines it. The order is defined
   by what each side takes, not by when the application asks. An envelope a transport hands within
   a telling is deferred alike, and
   [0046](0046-a-router-paces-each-connections-reads-by-what-it-has-not-taken.md)
   counts it as it is handed and releases it by the deferred turn that takes it.
3. **From outside.** An operation made from outside any turn takes effect when it is made, as 0044
   has it: on the Rust and C# sides it is posted to the FIFO at the call; on the TypeScript side it
   runs at once, since no turn runs then. What a transport hands its side enters where its platform
   hands it over, paced by
   [0046](0046-a-router-paces-each-connections-reads-by-what-it-has-not-taken.md):
   on the TypeScript side a WebSocket's message and a timer are HTML tasks, and enter when their
   task runs, those platform queues being outside the side as HTML's task queue is outside a
   script.
4. **A dispose, in two steps.** The handle's mark is set at once, so an operation made after it
   fails unsent — a `DisconnectError`, a `DisconnectException`, a `CallError::Disconnected` — "the
   router was disposed", a reason kept apart from "the router was disposed before the answer". A
   server's dispose sets it before anything else, a later one's too, since another thread may have
   made the first. The state's mark is set by the dispose's own job in the FIFO, the first thing
   that job does, with the pending calls rejected. What came before the dispose goes, the turn it
   was made in included. A client's dispose keeps this order for its transport: it awaits its
   router's dispose, the job's end and not the mark, before it disposes its transport, so what came
   before it goes on a transport still open
   ([0059](0059-a-clients-dispose-lets-its-router-finish-then-ends-its-transport-for-good.md)).

**The outcomes.**

- **The report case** sends `[FAILURE call 1 PROCEDURE_FAILED, REQUEST call 2]`: the call goes
  behind what the turn answers.
- **The read case** sends `[REQUEST call 2, FAILURE call 1 SESSION_REQUIRED]`: the call goes in the
  order deferred, ahead of the refusal its turn deferred after the telling.
- **The in-memory broker** routes a publish made within its turn to the FIFO's tail, behind one its
  publisher made before it, as 15.24 says: `["P1", "P2"]` on every side. The Rust broker's `run`
  posts to the tail; the C# broker's public adapter operations queue behind; the TypeScript broker
  routes a publish at the call into each link's FIFO, which keeps the order.
- **A call made before a dispose goes**, on every side and in every turn, and one made after fails
  unsent. A dispose made within a telling lets that turn send its answer: a report listener that
  disposes of its router as it hears a failed resolver sees the turn's `PROCEDURE_FAILED` go, and
  no second report "the router was disposed".
- **Across threads**, on the Rust and C# sides, two operations made on two threads go in the order
  of their posts: where one happens before the other, it goes first. The spec says nothing of
  threads.

**Where the deferral sits.** On the Rust side, nowhere: the FIFO alone orders every caller, with no
count of tellings and no classification. A listener's `request` posts to the tail as any caller's
does, and the facade's own steps on the state stay inline. On the TypeScript and C# sides, the
deferral sits at the public surface the application calls, one hop:

- **TypeScript.** One telling scope, `createTelling()`, which the core and its facades share, wraps
  every emit to an application listener: each facade's emitter whole, so the core's callbacks, the
  facade's own events and what the service layer emits through it all run within it, as the Rust
  side's `Listened::each` and the C# side's `ListenerGuard` sit at the facade; `isTelling()`
  reads it. The emitter a service manager has of its own is outside the scope. The facades' public operations — the server's `request`, `respond`, `notify`,
  `dropSubscriptions`, `endSession` and `endSessionsOf`, the client's `request`, `respond`,
  `registerNotification` and `unregisterNotification`, and each one's dispose — check their
  arguments at once, then, within a telling, run the rest in a later microtask, a reaction job at
  the queue's tail. That job runs outside any telling, so a public method it calls runs at once.
  The service layer adds no deferral of its own: it reaches its router through those methods, one
  hop. `subscribe`, `unsubscribe` and `gauges` stay at once.
- **C#.** `SerialScheduler` holds `RunBehind<T>(Func<Task<T>>)` and `RunBehind(Func<Task>)`, which
  always queue and never run inline, the FIFO `Post` joins. The public operations of `RouterServer`
  — `Request`, `Respond`, `Notify`, `DropSubscriptions`, `EndSession` and `EndSessionsOf` — and of
  `RouterClient` — `Request`, `Respond`, `RegisterNotification` and `UnregisterNotification` — and
  the in-memory broker's turn check their arguments at once, then call `RunBehind`, and each
  facade's dispose queues its job on the same FIFO; the router's own calls reach the internal `…OnLoop` form, so there is never a
  `RunBehind` within a `RunBehind`. `ServiceServer` and `ServiceClient` add none of their own: they
  reach their router through those methods, one hop. `Subscribe`, `Unsubscribe` and `Gauges` stay
  on `Run`, as the TypeScript side's stay at once. `Run` stays, inline when current, for the
  router's own calls. A turn hands over its own answer before an await that yields, so that no
  queued job runs between the turn and its answer.

**Told outside any turn.** A service manager tells its `deprecated` and its `debug` itself, in no
turn of its router, and rule 3 orders what their listeners do. `deprecated` is told once its call is
handed to the router, so a call its listener makes goes behind that one, and a dispose its listener
makes lets it go. A deprecated call made from within a telling is deferred by rule 2, and what its
listener makes is deferred behind it.

**The router's own calls stay inline.** A facade's handler of its core's callbacks, and its own
steps within a turn, call the core directly and never defer; what a transport's event hands the
core is taken in a later turn when it comes within a telling, as spec 9.0 has it:

| Side       | Site                                                                                                     | Stays                                                           |
| ---------- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| C#         | `RouterClient.UnregisterNotification`'s job cancels or reserves an unbound subscription's call           | `RouterCore.Cancel` and `Reserve`, inline                       |
| C#         | `RouterClient.OnCallId` cancels the call bound before, ahead of its send                                 | inline: CANCEL before REQUEST, as on the other sides            |
| C#         | `RouterClient.Renew` sends its credit                                                                    | `RouterCore.Send`, inline                                       |
| C#         | `RouterClient.OnUnpairedFailure` reserves the call its server ended                                      | `RouterCore.Reserve`, inline                                    |
| C#         | `RouterServer.SendNotification` sends what a fan-out offers                                              | `RouterCore.SendNotification`, inline                           |
| C#         | `RouterServer.EndSubscription` sends its failure                                                         | `RouterCore.Send`, inline                                       |
| C#         | `RouterServer.Exceed` answers its failure                                                                | `RouterCore.Respond`, inline                                    |
| C#         | the relay's leg B, and its answers on leg A                                                              | `RouterServer.RequestOnLoop` and `RouterCore.Respond`, inline   |
| C#         | `RegisterResolver`, on each facade                                                                       | `RouterCore.RegisterResolver`, at once                          |
| TypeScript | `router-client.ts`'s `onUnpairedFailure` reserves, its return read in turn                               | `core.reserve`, inline                                          |
| TypeScript | `router-client.ts`'s `onCallId` cancels the call bound before                                            | `core.cancel`, inline                                           |
| TypeScript | `router-client.ts`'s `renew` sends its credit                                                            | `core.send`, inline                                             |
| TypeScript | `router-server.ts`'s `sendNotification`, `endSubscription` and `exceed`                                  | `core.sendNotification`, `core.send` and `core.respond`, inline |
| TypeScript | the relay's leg B, and its answers on leg A                                                              | the router's own `request` and `core.respond`, inline           |
| TypeScript | `registerResolver`, on each facade                                                                       | `core.registerResolver`, at once                                |
| Rust       | `router/client.rs` binds a subscription's call as its call id is drawn, cancelling the call bound before | inline, ahead of its `REQUEST`, as on the other sides           |

**The dispose's two marks.** The handle's mark is read only where an operation enters from the
application and where a transport's telling enters the router, and once, at the call: the deferred
remainder of an operation, the TypeScript side's microtask, the C# side's `RunBehind` job and the
Rust side's posted job, reads only the state's. The skip of an answer to a call no longer answering
and the send gate read the same mark, the state's, so the two always agree, and no `RESULT` goes on
a cancelled call between a dispose and its job. A call made after the dispose is refused before it
starts, on every side: it draws no call id and is never counted. On the Rust side it fails in its
future, `Err(CallError::Disconnected("the router was disposed"))`, `request`'s own `Result`
unchanged.

| Site                                   | Rust                                                                                                                                                                                                                                                     | TypeScript                                                                                                                                                                                                    | C#                                                                                                                                                                                    | Mark                          |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| an operation made, at its entry        | each handle method that acts: a call, a cancel, an unregistration, a notification, a session ended                                                                                                                                                       | `request` and `respond`; the rest runs behind the dispose's job                                                                                                                                               | `Request` and `Respond`; the rest runs behind the dispose's job                                                                                                                       | handle                        |
| a transport's telling dropped          | the client's bridge; the server's, for its router's part of a message and of a close, the server's own part heard until the server's dispose; `on_connection` and `on_message` of `router/server.rs`, in their job; the core's `receive`, in a message's | `router-server.ts` takes its listeners off at once, and `onConnection` and `onMessage` read the mark, for the event under way; `take` of `router-core.ts` reads the state's, in the turn that takes a message | `RouterServer.Dispose` unsubscribes; `OnMessage` reads the mark, for the event under way; `Follow`, the core's `ReceiveOnLoop` and the job that refuses a text frame read the state's | handle, then state in the job |
| the public "is disposed"               | `Core`'s `Debug`                                                                                                                                                                                                                                         | the core's `isDisposed` getter                                                                                                                                                                                | `RouterCore.IsDisposed`                                                                                                                                                               | handle                        |
| the core's own reading                 | `Core::is_disposed`                                                                                                                                                                                                                                      | the core's own                                                                                                                                                                                                | the core's own                                                                                                                                                                        | state                         |
| an answer skipped, or going on to fail | `respond`'s check                                                                                                                                                                                                                                        | the core's answer                                                                                                                                                                                             | `RespondOnLoop`                                                                                                                                                                       | state                         |
| an answer refused                      | through the gate                                                                                                                                                                                                                                         | the core's answer                                                                                                                                                                                             | through the gate                                                                                                                                                                      | state                         |
| the writer's gate                      | `deliver`                                                                                                                                                                                                                                                | `router-writer.ts`                                                                                                                                                                                            | the writer's `HandOver`                                                                                                                                                               | state                         |
| a cancel sent                          | the requester's cancel                                                                                                                                                                                                                                   | `router-requester.ts`'s cancel                                                                                                                                                                                | `RouterCore.Requester.cs`'s cancel                                                                                                                                                    | state                         |
| a resolution still its call's          | through `is_answering`                                                                                                                                                                                                                                   | through the signal                                                                                                                                                                                            | `IsResolving`                                                                                                                                                                         | state                         |
| a rejection's reason                   | —                                                                                                                                                                                                                                                        | —                                                                                                                                                                                                             | `RouterCore.Requester.cs`'s rejection                                                                                                                                                 | state                         |

The state's mark is read again in the job that adds a connection and in the one that takes a
message, a client's router's too: a thread may have read the handle's ahead of a dispose whose job
is queued first.

On the Rust side, `Disposal` is the handle's mark, set at once by `dispose`, and the state holds its
own, set first by the dispose's job and by `end`. The ending state's own deferrals, once its owner
panics, go to a buffer of the state's own that the owner runs next, each job within a guard, the
owner having closed its queue and counted what it held as unrun; what a listener makes while the
router ends meets the closed queue and fails `Disconnected`. On the TypeScript side the core holds
both: the handle's, set at once by its `[Symbol.dispose]` and given by its `isDisposed` getter, and
the state's, set at once outside a telling and within one in the dispose's later turn, with
`rejectPending`; each facade holds a handle's mark of its own, set at once by its
`[Symbol.dispose]` and read by its `request` and `respond`. On the C# side `_isDisposed` is the
handle's mark, set at once, and the state's is set first in the job the dispose queues, with
`RejectPending`.

**The conformance.** Two conversations of `spec/conversations.json` carry a `listener`,
`{"telling": "report" | "read", "command": "clock"}`, the corpus's scripted listeners: the
application, on the first telling of its kind on a connection and once, calls the interop service's
`clock` on that connection and lets its answer go. The report case is held by
`a call the report listener makes goes behind what the reporting turn answers`, and the read case
by `a call made as a request is read goes before the refusal its turn defers`. Each player
compares what goes out per connection. The read case tells the two orders apart on every side. The
report case, played through the interop service, holds the outcome; where a service answers
`PROCEDURE_FAILED` before it reports, its order is the same either way, and the twin on the router,
a resolver registered on the router itself, tells the two orders apart. `spec/check.py` holds
the key by its schema, and its command a procedure of kind `command` of the interop blueprint.

The twins, named alike on every side, hold what a conversation cannot reach — the client's side,
threads, the dispose and the broker, each cited by the matrix's row of these behaviours:

- a call its report listener makes goes behind what that turn answers;
- a call a listener makes goes among what its turn defers, in the order deferred;
- a call a listener makes within a turn goes behind every call made before it, on the TypeScript
  side one made before the turn, on the C# side one another thread makes while the listener
  waits;
- a call made before its router's dispose goes, and one made after it fails unsent;
- a call then a dispose its report listener makes go behind that turn's answer, the call before
  the dispose;
- lets its connections go after the turn its report listener disposes it in, behind the failed
  resolver's answer;
- an answer its resolver gives after a dispose queued behind it sends nothing on a cancelled call;
- a subscription's call cancels the one bound before it ahead of its own request;
- a publish a listener makes within the broker's turn comes behind one its publisher made before
  it;
- a call a deprecated listener makes goes behind the deprecated call it was told of;
- a call a deprecated listener makes goes behind the deprecated call it was told of, one made within
  a telling;
- a deprecated call whose listener disposes of its router goes;
- a deprecated call refused as it is made is told deprecated once.

## Consequences

- **One order on every side**, and no row of the matrix for it: a call from within a telling, a
  call made before a dispose and a publish within the broker's turn each behave alike, as the
  conversations and the twins show. Nothing is leveled down: a FIFO is the standard chosen, and
  every side reaches it.
- **The Rust side's continuations run behind what was queued before them**, as a microtask does
  on the TypeScript side and a posted continuation on the C# side: about 80 call lines of `post`,
  `offer`, `run` and `Core::later` take that meaning within a turn, each held to assume nothing of
  the state between its turn and itself — `held` in the server, `deliver`'s `then`, `respond`'s
  `done`, the resolutions, a participant's and the in-memory transport's later jobs.
- **Two marks kept coherent on three sides**, by the table above, which every change to a dispose
  answers to.
- **A dispose within a fan-out completes it**: a listener that disposes of its router as a notify
  goes to N subscriptions still sees the whole fan-out go. It is run to completion's price, the
  turn completing.
- **At the peer**, a call queued before the dispose reaches it, and its resolver runs, while the
  requester hears "the router was disposed before the answer" and cannot tell whether it ran, as
  for every call already sent when a dispose comes. The call made after the dispose is the one that
  cannot have run, and its reason says so.
- **A queued job per deferred operation** on the TypeScript and C# sides, a microtask or a
  scheduler's job, paid only within a telling.
- **What the spec does not state**: the order across threads and its linearizability, which no
  conversation can tell, are this record's and the twins'.
- **Not a row**: the TypeScript platform's HTML tasks, a WebSocket's messages and timers, enter the
  side when their task runs, rule 3, as each side's transport enters where its platform hands it
  over; the router behaves the same once they are in.

**Its gates**: the two conversations under `listener`, played by every side; `spec/check.py`, which
holds the key and its command; and the twins above, on every side.

## The Tenth Man

The decision met the Tenth Man ([0009](0009-conventional-commits-git-flow-and-the-tenth-man.md)) at
xhigh effort: eight objections, each checked against its probe or the code before it was answered.
Five were accepted, two in part and one refused.

| Objection                                                                                                                                                                                                                                                                                                                                                                                                             | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The draft's Rust kept two queues: the application's operations at the tail, the router's own continuations on the turn-end lane. The TypeScript and C# sides each keep one FIFO, so in a turn that tells its debug listener of a read request and then defers an `ELSEWHERE`'s `SESSION_REQUIRED`, the Rust side alone would send the refusal before the listener's call (probed, 3 of 3); "no row opened" was false. | **Accepted, its first remedy.** Verified: the probe stands, the TypeScript side sends `[REQUEST, FAILURE]` with the call made inline and deferred alike, and the C# side's `Post` and `Run` share one queue. The lane goes: `post`, `offer` and `run` queue at the tail, the turn's guard goes, and the broker's order is mended with it. The TypeScript side's microtask queue is one FIFO that its in-memory transport's hand-offs share, so the lane was never its shape. The cost is stated: about 80 call lines change meaning within a turn, the router's continuations are rechecked, every twin of the lane rechecked, the corpus rerun. The panic path, which ran from the lane, gets a buffer of the ending state's own. A second conversation pins the read case under the key `listener: {telling, command}`. |
| The draft justified the tail by "the actor model's per-sender order", and wrote "whatever thread or turn it asks from" into 9.1; A and B come from two senders, and Erlang and Akka order only per pair. What it wants is linearizability, which no conversation can test, and the sentence is false on the TypeScript side, where a debug listener's deferred call goes after one the application made later inline. | **Accepted.** The spec states only what a conversation can tell: behind what the turn sends, in the order deferred, defined by what the side takes. The 9.1 sentence goes. The record names the queue linearizable under happens-before (Herlihy & Wing 1990, Lamport 1978), and cites Erlang and Akka only for the mailbox and the per-pair order.                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| The draft cut at the core. The C# side's `RouterCore` is internal and called by its facades within their turns, and the TypeScript side counts every port callback of its core; the cut would defer the router's own calls, and flip the C# side's CANCEL-then-REQUEST of a subscription's call bound before.                                                                                                         | **Accepted.** Verified at every cited site. The deferral sits at the public surface alone: the TypeScript side's facades and service layer through `isTelling()`, the C# side's through `RunBehind`, each public method calling another's internal form, so one hop. The Rust side needs no cut: its FIFO orders every caller. The internal sites are tabled with their class, the table completed from every call a facade makes into its core.                                                                                                                                                                                                                                                                                                                                                                          |
| Each side reads one mark in two roles, the skip of an answer to a call no longer answering and the send gate; the draft moves the gate alone to a second mark on the C# and TypeScript sides. On the C# side that sends a `RESULT` on a cancelled call between the dispose and its job; on the TypeScript side the answer's refusal refuses the twin's answer.                                                        | **Accepted.** Verified on both sides. The record holds a table of every site on each side with its mark, under one invariant: the skip and the gate read the state's mark, and the handle's mark is read only at entry. Walked through the C# side's window, no `RESULT` goes. A twin pins it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| RFC 9293's CLOSE is graceful, and Bead's dispose rejects every pending call at once, an ABORT, whose queued SENDs are flushed: the standard backs the other option, and under the draft a call reaches the peer while its requester hears "before the answer".                                                                                                                                                        | **In part.** The citation goes, since ABORT is the closer reading and the dispose is neither. The reasons are kept apart: "the router was disposed", unsent, for a call made after; "… before the answer" for one that went. The cost at the peer is stated, the same as for every call sent before a dispose on every side. The option that the call does not go is weighed and set aside: the TypeScript side would need a queue outside any turn, and the certainty it buys covers only unsent calls. "Goes" rests on 0044's "an operation takes effect when it is made", and on a stop taken as an ordinary message (Akka's `PoisonPill`).                                                                                                                                                                            |
| The draft chose two marks over K without weighing a smaller K: one mark at once and a permit per call, which also sends a call made before the dispose, keeps three twins, and needs no table. Under two marks, a listener that disposes in a fan-out still sends it whole.                                                                                                                                           | **In part.** K with a permit is weighed in the record and set aside. The turn's own answer is made after the listener returns and carries no permit, so K still refuses it, against spec 9.0's "a report never changes what its turn answers". A permit is needed on every kind of job, a sequence by another name. The preconditions are taken: the table of marks, the parity argument for inbound refusals and timer cancels queued before the dispose, and the fan-out stated as run to completion's price.                                                                                                                                                                                                                                                                                                           |
| A simpler design: defer the telling, not the operations, so that no application code runs within a turn, as WHATWG fires a WebSocket's events from queued tasks.                                                                                                                                                                                                                                                      | **Refused.** Some tellings are asked: a client's unpaired failure is read for its return within the turn, on every side, and cannot come later. The design would split listeners into told later and asked now, the classification it meant to avoid. It also changes spec 9.0's first half for every listener, costs a queued job per traced envelope, and loses the turn a trace was raised in. It is weighed in the record with these costs. Node's `EventEmitter`, synchronous, is the model of Bead's tellings, and WHATWG's queuing serves events nothing answers.                                                                                                                                                                                                                                                  |
| MQTT 5.0 §4.6 orders at the server's reception and does not support the broker's fix; "no operation of the application's runs inline" is overstated, since the TypeScript side's broker routes a publish at the call within a delivery.                                                                                                                                                                               | **Accepted.** The broker's order stands on spec 15.24's own words and [0040](0040-a-brokers-adapter-offers-bytes-at-topics-and-bead-keeps-its-own-credit-credential-and-heartbeat.md), with no MQTT citation, and 15.24's text is unchanged. Rule 2 is restated as the second objection has it, defined by what the side sends and defers. The TypeScript side's broker appends a publish to each link's FIFO, which keeps the order, so it needs no exemption.                                                                                                                                                                                                                                                                                                                                                           |

### On a server disposed once, and a Rust server whose router alone was disposed, a fourth round

| Objection                                                                                                                                                                                                         | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| V1 (revises round 2, N3, and round 3, U1). On TypeScript and C#, a server disposed as its transport tells it a connection or a message still keeps that connection in its router, whose own handlers read no mark | Accepted, and further than asked. On TypeScript the router's two handlers read their mark. On C# and Rust, reading the handle's mark is not enough: a thread reads it, then posts behind the dispose's job, and the C# router still kept a connection in 36 rounds of 2,000, the Rust one in 15 of 4,000. The state's mark is read in the job that adds the connection: 0 on both. On C# that job also takes back what was marked open for the relay. The answer of round 2, that on Rust "the bridge drops the event", holds on one thread alone. The twin reads the router's connections and the server's health |
| V2 (revises round 3, U1). On TypeScript, `wait` does not read the mark, so a server disposed as a session's end ends its subscription arms a timer                                                                | Accepted. `wait` returns first once the server is disposed, as C#'s does. A twin on the three sides disposes of the server from a `debug` listener as the subscription ends                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| V3 (revises round 3, U1). On C# and Rust, a second dispose on another thread can return before the router is marked, so a call made after it goes out                                                             | Accepted. Every dispose marks the router ahead of the kept promise: 0 disposes of 8,000 returned with the router unmarked on either side, where 3,637 to 3,879 did on C# and 56 to 405 on Rust. TypeScript has one thread, but its transport's `off` runs within the first dispose: its router is now disposed first. A twin on the three sides makes a second dispose there, then a call, which fails unsent                                                                                                                                                                                                      |
| V4. On TypeScript and C#, a step that throws ahead of the transport's dispose leaves the transport up for good, since no later dispose runs it                                                                    | Accepted, in the fuller form. Every step runs whatever one before it threw, the router's own teardown among them, and every dispose gives the first failure. The Rust side disposed of the transport but settled as if nothing had failed: what its transport panics with as it is let go of is now that failure. A twin on the three sides has a transport that throws each time, a session stored and a call waiting                                                                                                                                                                                             |
| V5. `router-alone-closed` takes away the direct way a Rust server lets go of a transport that lives on, and tells its cost in part                                                                                | Accepted. The part stays, since spec 13.7 closes a connection "silent past the server's own connection timeout". Aligning the two other sides on Rust is weighed and set aside for that reason. The CHANGELOG and the doc comment of the Rust router's dispose say that such a server goes on, and that it closes another server's connections. The CHANGELOG gives the way to keep a transport for another server                                                                                                                                                                                                 |
| V6. On Rust, the kept dispose is a third copy of the body of two others                                                                                                                                           | Accepted. One private function keeps what a dispose settles with, and the server's, the transport server's and the transport client's use it. Clippy passes over it. The ban on touching the client's life went with the change that owned that file, which has landed                                                                                                                                                                                                                                                                                                                                             |

Judged: the design of the listeners' turns, its parts on a server's dispose and on a server whose
router alone was disposed, with the design of the server stopped as it starts, `spec/spec.md`,
records 0003, 0044 and 0045, `server/server.ts`, `client/client.ts`, `router-server.ts`,
`Server.cs`, `Client.cs`, `RouterServer.cs`, `RouterCore.cs`, `RouterCoreTests.cs`,
`RouterCoreTests.ProceduresTaken.cs`, `server.rs`, `client.rs`, `life.rs`, `router/server.rs`,
`testing/scripted.rs` and their tests, on `develop` at `4f6c9b517`; dissent by claude-opus-5-6 at
xhigh effort.

### On a server disposed once, and a Rust server whose router alone was disposed, a fifth round

| Objection                                                                                                                                                                                                  | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| W1 (revises round 4, V1). On TypeScript and C#, a message handed ahead of a server's dispose and taken behind it still opens a call, which the router keeps for good now that a later dispose does nothing | Accepted, and further than asked. The turn that takes a message reads the state's mark, in the core that a server's and a client's routers share. The fourth round had the Rust server's job read it, and the Rust client's router still kept the call: the reading is now in that core too. Raced on C#, no call was kept in 2,000 rounds, where 6 and 8 were. Two twins dispose of a server, then of a client's router, as the transport is paused, and read that no call is open and no resolver ran                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| W2. With a clock that throws as a timer is cleared, calls that wait never settle, where they did before; the design's cost says "as today"                                                                 | Accepted in part. "As today" was wrong: the cost now says that such a caller may wait for ever, and record 0011 says that no side guards such a clock. The order written for the server's own timers alone goes, since it answered half of the case. Checking it showed a Rust fault of the design's own: a server whose turn panicked stayed on its transport for good. It is let go of as its owner ends, held by a Rust test. Refused: a guard on each clear. HTML's `clearTimeout` steps are only "to remove this's map of setTimeout and setInterval IDs[id]", and .NET's CA1065, "Dispose methods", says that a `Dispose` "should not throw an exception". The calls of a connection that closes are lost the same way (`router-server.ts:588`), with no dispose at all. Refused too: a Rust dispose that fails with that panic. Record 0044 names the case, "a custom clock's, say", and has "the panic reported": `error` hears one such panic already. When every cancel panics, `error` hears nothing, the dispose gives `Ok` and the listener stays, as before this change. That case is left with the clock no side guards |
| W3. On Rust, what a transport panics with as a server's dispose resumes a paused connection is told to no one, where the two other sides report it                                                         | Accepted, on the client's router too, which dropped it the same way. Record 0046 has what a transport throws or panics with as it resumes "reported as its router's error, with the connection". Each panic is reported once the count's lock is let go of, and the dispose settles. Two twins hold it, a server's and a client's                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

Judged: the fourth round's revised design, with the design of the server stopped as it starts,
records 0003, 0011, 0044, 0045 and 0046, `server.ts`, `router-server.ts`, `router-core.ts`,
`pending-calls.ts`, `router-requester.ts`, `session-manager.ts`, `Server.cs`, `RouterServer.cs`,
`RouterCore.cs`, `PendingCalls.cs`, `SessionManager.cs`, `server.rs`, `life.rs`, `router/server.rs`
and their tests, on `develop` at `750f42a58`; dissent by claude-opus-5-6 at xhigh effort.

### On a server disposed once, and a Rust server whose router alone was disposed, a sixth round

| Objection                                                                                                                                                                                                                  | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| X1 (revises round 5, W2). The refusal to guard a clock whose clear throws rests on reasons that do not hold. One guard where the clock enters the router's core has every waiting call settle, on every path               | Accepted in part. The refusal goes. The passage it cited has its twin on the same page, CA1065's "An event should not throw an exception when you try to add or remove an event handler", and the design guards that one. The cost was wrong too: a clock that goes on throwing loses every one of those calls on `develop` as well, at an answer, a timeout, a close or a dispose. A guard now reports what a clear throws on the router's `error`, and the call settles. Refused: that the core's guard is enough "on every path, a closing connection included". A server clears its own silence timer first, outside the core: `clock.clearTimeout(idle.get(connectionHandle))` (`server.ts:196`), called by `forgetConnection` ahead of `sessions.delete(connectionHandle)`. With the core's guard alone, the server kept that timer, or the session, and its dispose failed. The guard is on each clock that a router, its server and its sessions take, and both came clean on TypeScript and C#. A client's router has it too. Rust keeps none: record 0044 ends the owner on "a custom clock's, say", and each call settles there. Two twins, a server's and a client's |
| X2. On TypeScript and C#, a client whose transport throws as its listeners are taken off never settles a later dispose, leaves its call to its timeout and never disposes of its transport, against rule 1 and record 0003 | Accepted, on the three sides. A client's router tears itself down whatever its transport threw, and every dispose gives that throw. A whole client disposes of its transport all the same, and gives the first failure. The `finally` of the code tried would have given the last. That code also left the synchronous dispose of a TypeScript router with a promise that rejects unheard, which ends a Node process: the synchronous form throws to its caller, as a server's router does. On Rust the panic ended the client's owner and the dispose gave `Ok`: it is caught, a whole client's dispose gives it, and a router alone reports it. Two twins, a whole client's and a router's                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| X3 (revises round 5, W2). On Rust, a turn that panics is told to no one, and the server's listener stays, when a cancel panics as the owner ends. This comes only from the order within `ended`                            | Accepted, on the client's router too. The two marks come first, then the panic's report, the paused connections resumed, the transport let go of, and the calls failed last. The resume is added: with the order tried, a connection paused stayed so for good when a cancel panicked. One limit stays, now written in record 0044: with such a clock the calls fail as "the router was disposed", not with the first panic. Two Rust tests                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| X4 (revises round 5, W1). A text frame handed ahead of the dispose and taken behind it is still reported on C#, where TypeScript and Rust drop it                                                                          | Accepted. The two jobs that refuse a text frame read the state's mark, and release the count as before. The twins on a message taken behind a dispose play a text frame too, on the three sides                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| X5 (revises round 5, W3). On Rust, what a transport panics with as it pauses is told to no one when a dispose marks the handle meanwhile                                                                                   | Accepted. Record 0046 has what a transport throws "as it pauses or resumes" reported. Both routers post that report to the owner whatever the handle's mark. The server's `offer`, left with no caller, goes. Two twins, a server's and a client's                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

Judged: the fifth round's revised design, with the design of the server stopped as it starts,
`spec/spec.md`, records 0003, 0011, 0044, 0045 and 0046, `server.ts`, `client.ts`,
`router-server.ts`, `router-client.ts`, `router-core.ts`, `pending-calls.ts`, `Server.cs`,
`Client.cs`, `RouterServer.cs`, `RouterClient.cs`, `RouterCore.cs`, `PendingCalls.cs`, `server.rs`,
`client.rs`, `owner.rs`, `router/server.rs`, `router/client.rs`, `router/core.rs` and their tests,
on `develop` at `16ec47c7b`; dissent by claude-opus-5-6 at xhigh effort.

### On a server disposed once, and a Rust server whose router alone was disposed, a seventh round

| Objection                                                                                                                                                                                                                                                        | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Y1 (revises round 6, X1). On TypeScript, the guarded clock turns one refused clear into a live transfer cut short: the timer is forgotten while it is still armed, and it fails a call whose pieces still arrive. The call settled before, and it does on C#     | Accepted. The guard keeps the timers it armed. One let go of leaves that set before the clock is asked, and its callback then does nothing. The session manager armed a session's timers on the raw clock and cleared them on the guard: it arms on the guard too. A twin on the TypeScript and C# sides plays an answer in pieces, with one clear refused, then each. On Rust the router ends there (record 0044)                                                                                                                                                                                 |
| Y2 (revises round 6, X1). A server disposed still asks its transport to close a connection when its clock did not clear a silence timer, against rule 4. With no dispose at all, a connection that speaks is closed the same way                                 | Accepted. On TypeScript, the set of the guard answers it. On C#, the silence timer's callback reads that it is still the one kept for its connection, as every other callback of the routers, the server and the sessions does. Reading the disposed mark there would have left the case with no dispose. Record 0011 now says that such a timer does nothing. The twin on a server's clock plays both cases, and a connection truly silent is still closed once                                                                                                                                   |
| Y3 (revises round 6, X2). On Rust, what the transport panicked with is lost when a clock panics in the same dispose: every dispose gives `Ok`, and `error` hears the clock alone                                                                                 | Accepted, and further than asked. The panic is kept as it comes, in the mark the state and the handle share, and each dispose reads it there. The remedy left one case, a server with a timed connection, whose clock panics ahead of the transport's `unlisten`: that server now lets go of its transport first, in the order rule 3 states, and gives the panic too. The twins on a transport that throws play a clock that panics as well                                                                                                                                                       |
| Y4 (revises round 6, X2, and round 4, V4). On TypeScript and C#, one removal that throws leaves every other listener on the transport for good. For a server it is a regression, since a second dispose took them off                                            | Accepted. Each removal is a step of its own, by one small function on each side, which a server, its router and a client's router use. Only the listener whose removal threw stays. Two twins read the transport's listeners                                                                                                                                                                                                                                                                                                                                                                       |
| Y5. The Rust router's dispose that gives a `Result` is sound, but not on the ground given. A server's router on TypeScript and C# does not keep its failure, and a server's own router disposed first gives nothing on Rust, so the row of Differences cannot go | Accepted. A server's router on TypeScript and C# keeps what its first dispose threw and gives it on each. Kept without more, a listener whose removal threw once would have stayed: a later dispose tries it again. A server whose router was disposed first then fails its own dispose too, as Rust's does. The row now says the one difference left, that such a router gives nothing on Rust, since it shares its server's listener. The CHANGELOG says that a dispose whose future is dropped tells the panic nowhere. Two twins, a router with no server and a server whose router went first |
| Y6. On TypeScript, the guard reports from within the clear. A listener of `error` that disposes of the server there has it record a timer once disposed, against rule 4                                                                                          | Accepted. The report has a turn of its own, as on C#. A twin has such a listener, and reads that the server holds nothing                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Y7. On C#, a client's router disposed by `Dispose()` leaves a faulted task that nobody awaits, though its caller had the throw                                                                                                                                   | Accepted. The task is observed before it is faulted, as the TypeScript promise has its `catch`. The C# twin reads that `TaskScheduler.UnobservedTaskException` hears nothing                                                                                                                                                                                                                                                                                                                                                                                                                       |

Judged: the sixth round's revised design, with a Rust router's dispose that gives a `Result`, the
design of the server stopped as it starts, records 0003, 0011, 0044, 0045, 0046 and 0059,
`docs/support.md`, `server.ts`, `client.ts`, `router-server.ts`, `router-client.ts`,
`session-manager.ts`, `clock.ts`, `Server.cs`, `Client.cs`, `RouterServer.cs`, `RouterClient.cs`,
`RouterCore.cs`, `SessionManager.cs`, `server.rs`, `client.rs`, `life.rs`, `owner.rs`,
`router/server.rs`, `router/client.rs`, `router/core.rs` and their tests, on `develop` at
`582e6686b`; dissent by claude-opus-5-6 at xhigh effort.
