//! A service's offer, whole or not at all: what one its server refuses leaves on that server and in
//! its registry, what its service takes after it, and what is given while it is under way.
#![expect(
    clippy::disallowed_methods,
    reason = "threads that offer and register at once, as an application's may"
)]

use std::collections::BTreeMap;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::{Arc, Barrier, Mutex, mpsc};
use std::time::Duration;

use bytes::Bytes;

use super::locked;
use super::server::{answer, call, init, pair};
use crate::debug::metrics::{MetricsRegistry, MetricsRegistryOptions};
use crate::envelope::constants::ProtocolCode;
use crate::envelope::payloads::{CodecRefusal, PayloadCodec, TextCodec};
use crate::failures::errors::CallError;
use crate::server::ServerOptions;
use crate::service::manager::{CommandOptions, RequestResolverDependencies};
use crate::service::{
    AdmissionRule, Bound, Descriptor, DescriptorInit, ServiceProcedure, ServiceServer,
    ServiceServerOptions, admission_of, command_of, notifying_of, request_of,
};
use crate::testing::pair::{Pair, PairOptions};

type TextDescriptor = Descriptor<TextCodec, TextCodec>;

fn described(id: u16, name: &str) -> TextDescriptor {
    request_of(init((id, name), AdmissionRule::None)).expect("a request")
}

// the server side of `all`, its resolvers all given
fn service_of(all: &[TextDescriptor]) -> ServiceServer {
    let service = ServiceServer::new(
        all.iter().map(ServiceProcedure::from).collect(),
        &ServiceServerOptions::default(),
    )
    .expect("a service");

    for descriptor in all {
        service.on(descriptor, answer()).expect("its resolver");
    }

    service
}

fn refusal_of(service: &ServiceServer, pair: &Pair) -> String {
    service
        .offer(&pair.server)
        .expect_err("refused")
        .message()
        .to_owned()
}

fn registry_of(maximum_procedures: usize) -> MetricsRegistry {
    MetricsRegistry::new(&MetricsRegistryOptions {
        maximum_procedures: Some(maximum_procedures),
    })
    .expect("a registry")
}

// whether the server holds a resolver of `descriptor`'s procedure, which one given by hand is
// refused for
fn is_held(pair: &Pair, descriptor: &TextDescriptor) -> bool {
    pair.server
        .services()
        .get_request_resolver(
            descriptor.procedure(),
            RequestResolverDependencies::new(TextCodec, TextCodec),
        )
        .expect("a resolver")
        .on(answer())
        .is_err()
}

async fn counted(registry: &MetricsRegistry) -> Pair {
    Pair::connected(
        crate::testing::instants::new_year(),
        &PairOptions {
            server: Some(ServerOptions {
                metrics_registry: Some(registry.clone()),
                ..ServerOptions::default()
            }),
            ..PairOptions::default()
        },
    )
    .await
    .expect("a pair that counts")
}

// the failure a call of `descriptor` is answered with, or none for one answered
async fn failure_of(pair: &Pair, descriptor: &TextDescriptor) -> Option<ProtocolCode> {
    match call(pair, (descriptor, "asked")).await {
        Ok(answered) => {
            assert_eq!(answered, "asked");

            None
        }
        Err(CallError::Failure(failure)) => failure.protocol_code(),
        Err(error) => panic!("no failure: {error}"),
    }
}

#[tokio::test]
async fn an_offer_its_server_refuses_registers_nothing_of_its_service_and_leaves_its_registry_as_it_was()
 {
    let registry = registry_of(10);
    let pair = counted(&registry).await;
    let all = [
        described(1, "first"),
        described(2, "second"),
        described(3, "third"),
    ];
    let ask = command_of(init((9, "ask"), AdmissionRule::None)).expect("a command");
    let service = ServiceServer::new(
        all.iter()
            .chain([&ask])
            .map(ServiceProcedure::from)
            .collect(),
        &ServiceServerOptions::default(),
    )
    .expect("a service");

    for descriptor in &all {
        service.on(descriptor, answer()).expect("its resolver");
    }

    service_of(&all[1..2]).offer(&pair.server).expect("offered");

    let before = registry.exposition().text;

    assert_eq!(
        refusal_of(&service, &pair),
        "second is already a registered resolver"
    );
    assert_eq!(registry.exposition().text, before, "nothing declared");

    // * its command is none that was made
    assert_eq!(
        service
            .command_of(&ask)
            .expect("its command")
            .to(&pair.connection_handle)
            .call("now".to_owned(), &CommandOptions::default())
            .expect_err("never made")
            .message(),
        "ask is a command made as its service is offered, not before"
    );

    for (descriptor, expected) in all.iter().zip([
        Some(ProtocolCode::PROCEDURE_UNKNOWN),
        None,
        Some(ProtocolCode::PROCEDURE_UNKNOWN),
    ]) {
        assert_eq!(
            failure_of(&pair, descriptor).await,
            expected,
            "{}",
            descriptor.procedure().procedure_name
        );
    }
}

#[tokio::test]
async fn an_offer_its_registry_refuses_keeps_none_of_its_names_nor_its_places_under_the_ceiling() {
    let registry = registry_of(3);
    let (pair, other) = (counted(&registry).await, counted(&registry).await);

    service_of(&[described(6, "getHTTPStatus")])
        .offer(&pair.server)
        .expect("offered");

    let before = registry.exposition().text;

    // the name another service holds, after one of the offer's own
    assert_eq!(
        refusal_of(
            &service_of(&[described(1, "first"), described(2, "getHttpStatus")]),
            &pair
        ),
        "the metrics registry holds \"getHTTPStatus\" at 7/6, and is given \"getHttpStatus\" at 7/2: its name at another address"
    );
    assert_eq!(registry.exposition().text, before, "no name kept");

    assert_eq!(
        refusal_of(
            &service_of(&[
                described(1, "first"),
                described(2, "second"),
                described(3, "third"),
            ]),
            &pair
        ),
        "the metrics registry's server families name 3 procedures at most, and 7/3 is one more: past the ceiling"
    );
    assert_eq!(registry.exposition().text, before, "no place kept");

    // the names and the places both refused offers asked for are there to take
    service_of(&[described(4, "first"), described(5, "third")])
        .offer(&other.server)
        .expect("offered on another server of the registry");
}

#[tokio::test]
async fn a_service_whose_offer_was_refused_takes_no_other_resolver_and_is_offered_no_more() {
    let (pair, other) = (pair().await, pair().await);
    let (first, late) = (described(1, "first"), described(2, "late"));
    let service = ServiceServer::new(
        vec![
            ServiceProcedure::from(&first),
            ServiceProcedure::from(&late),
        ],
        &ServiceServerOptions::default(),
    )
    .expect("a service");

    service.on(&first, answer()).expect("its resolver");
    service_of(core::slice::from_ref(&first))
        .offer(&pair.server)
        .expect("offered");
    assert_eq!(
        refusal_of(&service, &pair),
        "first is already a registered resolver"
    );

    for descriptor in [&late, &first] {
        let name = &descriptor.procedure().procedure_name;

        assert_eq!(
            service
                .on(descriptor, answer())
                .expect_err("refused")
                .message(),
            format!("{name} is given to a service whose offer was refused")
        );
    }

    for server in [&pair, &other] {
        assert_eq!(
            refusal_of(&service, server),
            "a service is offered on one server, once"
        );
    }

    assert_eq!(
        failure_of(&pair, &late).await,
        Some(ProtocolCode::PROCEDURE_UNKNOWN)
    );
    assert_eq!(
        failure_of(&other, &first).await,
        Some(ProtocolCode::SERVICE_UNKNOWN)
    );
}

#[tokio::test]
async fn of_two_offers_at_once_that_share_an_address_one_is_registered_whole_and_the_other_not_at_all()
 {
    const OWN: u16 = 40;
    const SHARED: u16 = 999;

    for round in 0..50 {
        let pair = pair().await;
        let starting = Arc::new(Barrier::new(2));
        let offering: Vec<_> = [1, 101]
            .into_iter()
            .map(|from| {
                let all: Vec<_> = (from..from + OWN)
                    .chain([SHARED])
                    .map(|id| described(id, &format!("p{id}")))
                    .collect();
                let service = service_of(&all);
                let (server, starting) = (pair.server.clone(), Arc::clone(&starting));

                std::thread::spawn(move || {
                    starting.wait();

                    (service.offer(&server), all)
                })
            })
            .collect();
        let mut taken = 0;

        for offered in offering {
            let (outcome, all) = offered.join().expect("no panic");
            let held = all
                .iter()
                .take(usize::from(OWN))
                .filter(|descriptor| is_held(&pair, descriptor))
                .count();

            if let Err(refused) = outcome {
                assert_eq!(
                    refused.message(),
                    "p999 is already a registered resolver",
                    "round {round}"
                );
                assert_eq!(held, 0, "none of the one refused, round {round}");
            } else {
                taken += 1;
                assert_eq!(held, usize::from(OWN), "all of the other, round {round}");
            }
        }

        assert_eq!(taken, 1, "round {round}");
    }
}

// what an offer calls as it copies a codec, once
type Called = Arc<Mutex<Option<Box<dyn FnOnce() + Send>>>>;

// a text codec of the application's, which an offer copies: its copy is the application's code
#[derive(Debug, Default)]
struct Copied(Calling);

#[derive(Default)]
struct Calling(Called);

impl core::fmt::Debug for Calling {
    fn fmt(&self, formatter: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        formatter.debug_struct("Calling").finish_non_exhaustive()
    }
}

impl Clone for Copied {
    fn clone(&self) -> Self {
        let called = locked(&self.0.0).take();

        if let Some(call) = called {
            call();
        }

        Self(Calling(Arc::clone(&self.0.0)))
    }
}

impl PayloadCodec for Copied {
    type Value = String;

    fn decode(&self, bytes: &Bytes) -> Result<String, CodecRefusal> {
        TextCodec.decode(bytes)
    }

    fn encode(&self, value: &String) -> Result<Bytes, CodecRefusal> {
        TextCodec.encode(value)
    }

    fn encoding(&self) -> &'static str {
        TextCodec.encoding()
    }
}

#[tokio::test]
async fn a_resolver_given_as_its_service_is_being_offered_joins_the_offer() {
    for is_refused in [false, true] {
        let pair = pair().await;
        let called = Called::default();
        let DescriptorInit {
            procedure, result, ..
        } = init((1, "first"), AdmissionRule::None);
        let first = request_of(DescriptorInit {
            procedure,
            admission: AdmissionRule::None,
            failures: vec![],
            request: Copied(Calling(Arc::clone(&called))),
            result,
            validate: None,
        })
        .expect("a request");
        let (late, taken) = (described(2, "late"), described(3, "taken"));
        let service = ServiceServer::new(
            vec![
                ServiceProcedure::from(&first),
                ServiceProcedure::from(&late),
                ServiceProcedure::from(&taken),
            ],
            &ServiceServerOptions::default(),
        )
        .expect("a service");

        service
            .on(
                &first,
                Arc::new(|request, response| response.answer(request.payload)),
            )
            .expect("its resolver");

        if is_refused {
            service_of(core::slice::from_ref(&taken))
                .offer(&pair.server)
                .expect("offered");
            service.on(&taken, answer()).expect("its resolver");
        }

        let given = Arc::new(Mutex::new(None));
        let (giving, told, joining) = (service.clone(), Arc::clone(&given), late.clone());

        *locked(&called) = Some(Box::new(move || {
            *locked(&told) = Some(giving.on(&joining, answer()));
        }));

        let offered = service.offer(&pair.server);

        assert_eq!(
            *locked(&given),
            Some(Ok(())),
            "taken as one given before the offer"
        );
        assert_eq!(offered.is_err(), is_refused);
        assert_eq!(
            failure_of(&pair, &late).await,
            is_refused.then_some(ProtocolCode::PROCEDURE_UNKNOWN)
        );
    }
}

// a request of the application's own codec, whose copy, as it is offered, calls `called`
fn copied(called: &Called) -> Descriptor<Copied, TextCodec> {
    let DescriptorInit {
        procedure, result, ..
    } = init((1, "first"), AdmissionRule::None);

    request_of(DescriptorInit {
        procedure,
        admission: AdmissionRule::None,
        failures: vec![],
        request: Copied(Calling(Arc::clone(called))),
        result,
        validate: None,
    })
    .expect("a request")
}

#[tokio::test]
async fn an_offer_made_as_another_is_under_way_stands_whatever_the_other_s_end() {
    for is_refused in [false, true] {
        let registry = registry_of(10);
        let (pair, elsewhere) = (counted(&registry).await, counted(&registry).await);
        let called = Called::default();
        let (first, after) = (copied(&called), described(2, "after"));
        let (mine, other) = (described(3, "mine"), described(4, "other"));
        let service = ServiceServer::new(
            vec![
                ServiceProcedure::from(&first),
                ServiceProcedure::from(&after),
            ],
            &ServiceServerOptions::default(),
        )
        .expect("a service");

        service
            .on(
                &first,
                Arc::new(|request, response| response.answer(request.payload)),
            )
            .expect("its resolver");
        service.on(&after, answer()).expect("its resolver");

        if is_refused {
            service_of(core::slice::from_ref(&after))
                .offer(&pair.server)
                .expect("offered");
        }

        let (servers, all) = (
            [pair.server.clone(), elsewhere.server.clone()],
            [mine.clone(), other.clone()],
        );

        *locked(&called) = Some(Box::new(move || {
            for (server, descriptor) in servers.iter().zip(&all) {
                service_of(core::slice::from_ref(descriptor))
                    .offer(server)
                    .expect("offered within the other");
            }
        }));

        assert_eq!(service.offer(&pair.server).is_err(), is_refused);
        assert_eq!(failure_of(&pair, &mine).await, None);
        assert_eq!(failure_of(&elsewhere, &other).await, None);

        // counted, on either server
        for name in ["7/mine", "7/other"] {
            assert!(
                registry.exposition().text.contains(&format!(
                    "bead_server_call_started_total{{rpc_method=\"{name}\"}} 1"
                )),
                "{name}"
            );
        }
    }
}

#[tokio::test]
async fn a_resolver_another_thread_gives_as_its_service_is_being_offered_joins_the_offer_which_may_wait_for_it()
 {
    let pair = pair().await;
    let called = Called::default();
    let (first, late) = (copied(&called), described(2, "late"));
    let service = ServiceServer::new(
        vec![
            ServiceProcedure::from(&first),
            ServiceProcedure::from(&late),
        ],
        &ServiceServerOptions::default(),
    )
    .expect("a service");

    service
        .on(
            &first,
            Arc::new(|request, response| response.answer(request.payload)),
        )
        .expect("its resolver");

    let (giving, joining) = (service.clone(), late.clone());

    *locked(&called) = Some(Box::new(move || {
        std::thread::spawn(move || giving.on(&joining, answer()))
            .join()
            .expect("no panic")
            .expect("its resolver");
    }));

    service.offer(&pair.server).expect("offered");
    assert_eq!(failure_of(&pair, &late).await, None);
}

#[tokio::test]
async fn an_offer_whose_application_s_code_fails_spends_its_service() {
    let pair = pair().await;
    let called = Called::default();
    let (first, late) = (copied(&called), described(2, "late"));
    let service = ServiceServer::new(
        vec![
            ServiceProcedure::from(&first),
            ServiceProcedure::from(&late),
        ],
        &ServiceServerOptions::default(),
    )
    .expect("a service");

    service
        .on(
            &first,
            Arc::new(|request, response| response.answer(request.payload)),
        )
        .expect("its resolver");

    // one given as it is under way, which holds its service, as one that notifies does
    let (giving, joining) = (service.clone(), late.clone());

    *locked(&called) = Some(Box::new(move || {
        let held = giving.clone();

        giving
            .on(
                &joining,
                Arc::new(move |_request, response| {
                    response.answer(held.procedures_without_resolver().len().to_string())
                }),
            )
            .expect("its resolver");

        panic!("it fails");
    }));

    catch_unwind(AssertUnwindSafe(|| service.offer(&pair.server))).expect_err("a panic");

    assert_eq!(
        service.on(&late, answer()).expect_err("refused").message(),
        "late is given to a service whose offer was refused"
    );
    assert_eq!(
        failure_of(&pair, &late).await,
        Some(ProtocolCode::SERVICE_UNKNOWN)
    );

    // * nothing it was given holds it once its owner let it go
    let inner = Arc::downgrade(&service.inner);

    drop(service);
    assert!(inner.upgrade().is_none(), "the service let go of");
}

// a text codec of the application's, whose drop asks something once it is armed
#[derive(Clone)]
struct Asking(Called);

impl core::fmt::Debug for Asking {
    fn fmt(&self, formatter: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        formatter.debug_struct("Asking").finish_non_exhaustive()
    }
}

impl Drop for Asking {
    fn drop(&mut self) {
        let called = locked(&self.0).take();

        if let Some(call) = called {
            call();
        }
    }
}

impl PayloadCodec for Asking {
    type Value = String;

    fn decode(&self, bytes: &Bytes) -> Result<String, CodecRefusal> {
        TextCodec.decode(bytes)
    }

    fn encode(&self, value: &String) -> Result<Bytes, CodecRefusal> {
        TextCodec.encode(value)
    }

    fn encoding(&self) -> &'static str {
        TextCodec.encoding()
    }
}

#[test]
fn a_codec_that_asks_its_service_as_it_drops_waits_on_no_lock_when_its_resolver_is_refused() {
    let (ended, ending) = mpsc::channel();

    std::thread::spawn(move || {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("a runtime")
            .block_on(async {
                let pair = pair().await;
                let called = Called::default();
                let news = notifying_of(
                    init((1, "news"), AdmissionRule::None),
                    Asking(Arc::clone(&called)),
                )
                .expect("a procedure that notifies");
                let service = ServiceServer::new(
                    vec![ServiceProcedure::from(&news)],
                    &ServiceServerOptions::default(),
                )
                .expect("a service");

                service_of(&[described(1, "taken")])
                    .offer(&pair.server)
                    .expect("offered");
                service.offer(&pair.server).expect("offered");

                let (asked, told) = (service.clone(), ended.clone());

                *locked(&called) = Some(Box::new(move || {
                    told.send(asked.procedures_without_resolver().len()).ok();
                }));
                service
                    .on_notifying(
                        &news,
                        Arc::new(|request, response| response.answer(request.payload)),
                    )
                    .expect_err("its address is taken");
            });
    });

    assert_eq!(
        ending.recv_timeout(Duration::from_secs(10)),
        Ok(1),
        "asked as it dropped, the lock let go of"
    );
}

#[tokio::test]
async fn a_resolver_given_from_another_thread_as_its_offer_is_refused_is_registered_by_neither() {
    for round in 0..50_u32 {
        let pair = pair().await;
        let all: Vec<_> = (1..=40)
            .map(|id| described(id, &format!("p{id}")))
            .collect();
        let late = described(100, "late");
        let service = ServiceServer::new(
            all.iter()
                .chain([&late])
                .map(ServiceProcedure::from)
                .collect(),
            &ServiceServerOptions::default(),
        )
        .expect("a service");

        for descriptor in &all {
            service.on(descriptor, answer()).expect("its resolver");
        }

        service_of(&all[39..]).offer(&pair.server).expect("offered");

        let starting = Arc::new(Barrier::new(2));
        let (giving, begun, joining) = (service.clone(), Arc::clone(&starting), late.clone());
        let given = std::thread::spawn(move || {
            begun.wait();
            // each round gives it a little later, so that it meets the offer at every point
            (0..round * 200).for_each(|_| core::hint::spin_loop());

            giving.on(&joining, answer())
        });

        starting.wait();

        assert_eq!(
            refusal_of(&service, &pair),
            "p40 is already a registered resolver"
        );

        if let Err(refused) = given.join().expect("no panic") {
            assert_eq!(
                refused.message(),
                "late is given to a service whose offer was refused"
            );
        }

        assert!(!is_held(&pair, &late), "round {round}");
        assert!(!is_held(&pair, &all[0]), "round {round}");
    }
}

#[test]
fn a_hook_its_service_let_go_of_refuses_its_procedure_s_resolver_and_leaves_it_open_to_nobody() {
    let bound = Bound {
        hooks: BTreeMap::new(),
        fail_fast: false,
    };

    assert_eq!(
        admission_of(AdmissionRule::Hook("writer"), &bound)
            .expect_err("no rule passed over")
            .message(),
        "the hook writer is not its service's to ask"
    );
}
