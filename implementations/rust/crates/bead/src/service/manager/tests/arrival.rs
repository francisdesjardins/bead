//! A received call's start includes its admission and decoding.

use core::sync::atomic::{AtomicU64, Ordering};
use core::time::Duration;
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use bytes::Bytes;

use super::{Recording, locked, props};
use crate::credentials::admissions::BeforeRequest;
use crate::debug::DebugDirection;
use crate::envelope::payloads::{CodecRefusal, PayloadCodec, TextCodec};
use crate::router::core::RequestResolverProps;
use crate::router::server::{RouterServer, RouterServerOptions};
use crate::router::types::RouterAnswer;
use crate::runtime::clock::{Clock, Schedule, SharedClock, Timer, TimerCallback};
use crate::service::manager::{
    RequestResolverDependencies, ServiceManager, ServiceManagerOptions, ServiceRouter,
};
use crate::testing::pair::echo;
use crate::testing::scripted::ScriptedServer;
use crate::testing::{SteppingClock, instants};

#[derive(Debug)]
struct ReadingClock {
    base: Arc<SteppingClock>,
    elapsed: AtomicU64,
}

impl ReadingClock {
    fn spend(&self, milliseconds: u64) {
        self.elapsed.fetch_add(milliseconds, Ordering::SeqCst);
    }
}

impl Clock for ReadingClock {
    fn monotonic(&self) -> Duration {
        self.base
            .monotonic()
            .saturating_add(Duration::from_millis(self.elapsed.load(Ordering::SeqCst)))
    }
    fn wall(&self) -> SystemTime {
        self.base
            .wall()
            .checked_add(Duration::from_millis(self.elapsed.load(Ordering::SeqCst)))
            .expect("a test instant within its range")
    }
    fn arm(
        &self,
        schedule: Schedule,
        callback: TimerCallback,
    ) -> Result<Arc<dyn Timer>, crate::failures::errors::ProgrammerError> {
        self.base.arm(schedule, callback)
    }
    fn activity(&self) -> Option<Arc<crate::testing::Activity>> {
        self.base.activity()
    }
}

#[derive(Debug)]
struct Decoding {
    clock: Arc<ReadingClock>,
    delay: u64,
}

impl PayloadCodec for Decoding {
    type Value = String;

    fn decode(&self, bytes: &Bytes) -> Result<Self::Value, CodecRefusal> {
        self.clock.spend(self.delay);
        TextCodec.decode(bytes)
    }

    fn encode(&self, value: &Self::Value) -> Result<Bytes, CodecRefusal> {
        TextCodec.encode(value)
    }
    fn encoding(&self) -> &'static str {
        "text"
    }
}

#[tokio::test]
async fn a_received_call_starts_as_it_arrives_its_admission_and_its_decoding_count_in_its_duration()
{
    for decoding in [0, 7] {
        let base = SteppingClock::new(instants::new_year());
        let clock = Arc::new(ReadingClock {
            base: Arc::clone(&base),
            elapsed: AtomicU64::new(0),
        });
        let shared: SharedClock = Arc::<ReadingClock>::clone(&clock);
        let transport = ScriptedServer::new(shared);
        let carried: Arc<dyn crate::transport::ServerTransport> =
            Arc::<ScriptedServer>::clone(&transport);
        let router = RouterServer::new(carried, &RouterServerOptions::default()).expect("a router");
        let manager = ServiceManager::new(
            ServiceRouter::Server(router.clone()),
            &ServiceManagerOptions::default(),
        )
        .expect("a manager");
        let seen = Arc::new(Mutex::new(Vec::new()));
        let seeing = Arc::clone(&seen);
        manager.on_debug(Arc::new(move |error, event| {
            assert!(error.is_none());
            locked(&seeing).push((event.direction, event.started_at, event.duration));
        }));
        let mut dependencies = RequestResolverDependencies::new(
            Decoding {
                clock: Arc::clone(&clock),
                delay: decoding,
            },
            TextCodec,
        );
        let admitting = Arc::clone(&clock);
        dependencies.before_request = Some(BeforeRequest::new(
            move |_| {
                admitting.spend(20);
                true
            },
            None,
        ));
        manager
            .get_request_resolver(&echo(), dependencies)
            .expect("a resolver")
            .on(Arc::new(move |request, response| {
                clock.spend(10);
                response.answer(request.payload)
            }))
            .expect("registered");
        let handler = router
            .owner()
            .run(|state| {
                Arc::clone(
                    locked(&state.core.resolvers)
                        .get(&(2, 1))
                        .expect("registered")
                        .handler
                        .as_ref()
                        .expect("held"),
                )
            })
            .await
            .expect("the registered resolver");
        let recording = Arc::new(Recording::default());
        (handler.resolve)(RequestResolverProps {
            caller_address: None,
            is_admitted: false,
            ..props(&recording, b"hi")
        })
        .await
        .expect("the resolver admits and answers its caller");
        assert_eq!(
            recording.answers(),
            [RouterAnswer::Result(Bytes::from_static(b"hi"))]
        );
        router.dispose().await.expect("disposed");
        assert_eq!(
            *locked(&seen),
            [
                (DebugDirection::Rx, 1_767_225_600_000, None),
                (
                    DebugDirection::Tx,
                    1_767_225_600_000,
                    Some(30_u64.saturating_add(decoding))
                ),
            ]
        );
    }
}
