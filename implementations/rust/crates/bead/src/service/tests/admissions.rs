//! An admission of several rules, asked in the order written.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

use serde_json::Value;
use tokio_util::sync::CancellationToken;

use super::locked;
use super::server::{TextDescriptor, call, init, pair};
use crate::envelope::constants::ProtocolCode;
use crate::failures::errors::{CallError, ResolverError};
use crate::router::types::AccessRefusalStage;
use crate::service::{
    AdmissionHook, AdmissionRule, ListedAdmissionRule, ServiceProcedure, ServiceServer,
    ServiceServerOptions, request_of,
};
use crate::testing::pair::Pair;

const SESSION: ListedAdmissionRule = ListedAdmissionRule::Session;
const STAFF: ListedAdmissionRule = ListedAdmissionRule::Hook("staff");
const WRITER: ListedAdmissionRule = ListedAdmissionRule::Hook("writer");

/// Procedures of several rules, a session asked first by one and last by the other, and of one.
struct Several {
    login: TextDescriptor,
    edit: TextDescriptor,
    publish: TextDescriptor,
    write: TextDescriptor,
}

impl Several {
    fn new() -> Self {
        let made = |identity, admission| request_of(init(identity, admission)).expect("a request");

        Self {
            login: made((1, "login"), AdmissionRule::None),
            edit: made((2, "edit"), AdmissionRule::AllOf(&[SESSION, STAFF, WRITER])),
            publish: made((3, "publish"), AdmissionRule::AllOf(&[WRITER, SESSION])),
            write: made((4, "write"), AdmissionRule::Hook("writer")),
        }
    }

    // offered on the pair's server, each hook as given, `edit` answered the name its session holds
    fn offered(&self, pair: &Pair, hooks: BTreeMap<&'static str, AdmissionHook>) {
        let service = ServiceServer::new(
            [&self.login, &self.edit, &self.publish, &self.write]
                .map(ServiceProcedure::from)
                .to_vec(),
            &ServiceServerOptions {
                admissions: Some(hooks),
                ..ServiceServerOptions::default()
            },
        )
        .expect("the service");
        let sessions = pair.server.sessions().clone();

        service
            .on(
                &self.login,
                Arc::new(move |request, response| {
                    let mut session = sessions.create(request.connection_handle);

                    session.data = Some(Value::from(request.payload));

                    let stored = sessions.set(session).expect("a session");

                    Box::pin(async move {
                        stored.await.map_err(ResolverError::other)?;
                        response.answer("in".to_owned()).await
                    })
                }),
            )
            .expect("login registered");
        service
            .on(
                &self.edit,
                Arc::new(|request, response| {
                    let name = request
                        .session
                        .as_ref()
                        .and_then(|session| session.data.as_ref())
                        .and_then(Value::as_str)
                        .unwrap_or("nobody");

                    response.answer(format!("edited {} by {name}", request.payload))
                }),
            )
            .expect("edit registered");
        service
            .on(
                &self.publish,
                Arc::new(|request, response| {
                    response.answer(format!("published {}", request.payload))
                }),
            )
            .expect("publish registered");
        service
            .on(
                &self.write,
                Arc::new(|request, response| response.answer(format!("wrote {}", request.payload))),
            )
            .expect("write registered");
        service.offer(&pair.server).expect("offered");
    }
}

/// What the hooks were asked and what they answer: each refuses while `refusing` holds its name,
/// and breaks while `breaking` does.
#[derive(Default)]
struct Hooks {
    asked: Mutex<Vec<&'static str>>,
    refusing: Mutex<BTreeSet<&'static str>>,
    breaking: Mutex<BTreeSet<&'static str>>,
}

fn hook_of(hooks: &Arc<Hooks>, name: &'static str) -> AdmissionHook {
    let hooks = Arc::clone(hooks);
    let detail = if name == "staff" {
        "staff alone"
    } else {
        "writers alone"
    };

    AdmissionHook {
        admits: Arc::new(move |_| {
            locked(&hooks.asked).push(name);
            assert!(!locked(&hooks.breaking).contains(name), "{name} breaks");

            !locked(&hooks.refusing).contains(name)
        }),
        detail: Some(detail.to_owned()),
    }
}

async fn several_of(pair: &Pair) -> (Several, Arc<Hooks>) {
    let several = Several::new();
    let hooks = Arc::<Hooks>::default();

    several.offered(
        pair,
        ["staff", "writer"]
            .map(|name| (name, hook_of(&hooks, name)))
            .into(),
    );
    pair.settle().await;

    (several, hooks)
}

// the code and the detail a call fails with
async fn failure_of(pair: &Pair, descriptor: &TextDescriptor) -> (ProtocolCode, String) {
    let error = call(pair, (descriptor, "a"))
        .await
        .expect_err("a call refused");
    let CallError::Failure(failure) = error else {
        panic!("a failure: {error:?}")
    };

    (
        failure.protocol_code().expect("a protocol failure"),
        failure.detail().to_owned(),
    )
}

#[tokio::test]
async fn asks_the_rules_of_an_admission_in_the_order_written_and_answers_with_the_first_that_refuses_its_code_and_its_detail()
 {
    let pair = pair().await;
    let (several, hooks) = several_of(&pair).await;
    let refused = |code, detail: &str| (code, detail.to_owned());

    // * in no session: the session is asked first by one, last by the other
    assert_eq!(
        failure_of(&pair, &several.edit).await,
        refused(
            ProtocolCode::SESSION_REQUIRED,
            "the call runs in no session"
        )
    );
    locked(&hooks.refusing).insert("writer");
    assert_eq!(
        failure_of(&pair, &several.publish).await,
        refused(ProtocolCode::ACCESS_DENIED, "writers alone")
    );
    assert_eq!(*locked(&hooks.asked), ["writer"]);

    // in one: the first hook written that refuses answers, though both would
    call(&pair, (&several.login, "ada"))
        .await
        .expect("logged in");
    locked(&hooks.refusing).insert("staff");
    locked(&hooks.asked).clear();
    assert_eq!(
        failure_of(&pair, &several.edit).await,
        refused(ProtocolCode::ACCESS_DENIED, "staff alone")
    );
    locked(&hooks.refusing).remove("staff");
    assert_eq!(
        failure_of(&pair, &several.edit).await,
        refused(ProtocolCode::ACCESS_DENIED, "writers alone")
    );
    assert_eq!(*locked(&hooks.asked), ["staff", "staff", "writer"]);

    // and none of them refusing, the call reaches its resolver
    locked(&hooks.refusing).clear();
    assert_eq!(
        call(&pair, (&several.edit, "a")).await.expect("answered"),
        "edited a by ada"
    );
    assert_eq!(
        call(&pair, (&several.publish, "a"))
            .await
            .expect("answered"),
        "published a"
    );
}

#[tokio::test]
async fn asks_no_rule_after_the_one_that_refuses_nor_after_one_that_throws() {
    let pair = pair().await;
    let (several, hooks) = several_of(&pair).await;

    call(&pair, (&several.login, "ada"))
        .await
        .expect("logged in");

    // * the rules are asked in one turn, which ends before its answer goes: a rule asked wrongly is
    // in the list once the caller holds that answer
    locked(&hooks.refusing).insert("staff");
    assert_eq!(
        failure_of(&pair, &several.edit).await,
        (ProtocolCode::ACCESS_DENIED, "staff alone".to_owned())
    );
    assert_eq!(*locked(&hooks.asked), ["staff"]);

    locked(&hooks.refusing).clear();
    locked(&hooks.breaking).insert("staff");
    assert_eq!(
        failure_of(&pair, &several.edit).await,
        (ProtocolCode::PROCEDURE_FAILED, String::new())
    );
    assert_eq!(*locked(&hooks.asked), ["staff", "staff"]);
    pair.settle().await;

    let reported: Vec<String> = locked(&pair.server_reports)
        .iter()
        .map(|(error, _)| error.to_string())
        .collect();

    assert_eq!(reported.len(), 1, "reported once: {reported:?}");
    assert!(
        reported.iter().all(|error| error.contains("staff breaks")),
        "{reported:?}"
    );
}

#[tokio::test]
async fn hands_every_rule_of_an_admission_the_session_its_call_resolved_to_though_one_of_them_ended_it()
 {
    let pair = pair().await;
    let several = Several::new();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let sessions = pair.server.sessions().clone();
    let seeing = |ending: bool| {
        let seen = Arc::clone(&seen);
        let sessions = sessions.clone();

        AdmissionHook {
            admits: Arc::new(move |request| {
                locked(&seen).push(
                    request
                        .session
                        .as_ref()
                        .and_then(|session| session.data.clone()),
                );

                if ending {
                    // * ended as it is made, its future only what tells it
                    drop(sessions.delete(Arc::clone(&request.connection_handle)));
                }

                true
            }),
            detail: None,
        }
    };

    several.offered(
        &pair,
        [("staff", seeing(true)), ("writer", seeing(false))].into(),
    );
    call(&pair, (&several.login, "ada"))
        .await
        .expect("logged in");

    assert_eq!(
        call(&pair, (&several.edit, "a")).await.expect("answered"),
        "edited a by ada"
    );
    assert_eq!(
        *locked(&seen),
        [Some(Value::from("ada")), Some(Value::from("ada"))]
    );
    assert!(
        !sessions.has(Arc::clone(&pair.connection_handle)).await,
        "the session ended"
    );
}

#[tokio::test]
async fn tells_the_hook_that_refused_a_call_by_the_name_its_contract_gives_it_and_no_reason_and_tells_none_that_throws()
 {
    let pair = pair().await;
    let (several, hooks) = several_of(&pair).await;
    let told = Arc::new(Mutex::new(Vec::new()));
    let telling = Arc::clone(&told);

    pair.server
        .router()
        .on_access_refused(Arc::new(move |refusal| {
            locked(&telling).push(refusal.clone());
        }));

    // * the call whose hook breaks first, then those refused: each is told in its call's own turn, so
    // the first, told wrongly, would stand before the others
    locked(&hooks.breaking).insert("writer");
    assert_eq!(
        failure_of(&pair, &several.publish).await,
        (ProtocolCode::PROCEDURE_FAILED, String::new())
    );
    locked(&hooks.breaking).clear();
    locked(&hooks.refusing).insert("writer");

    // a hook alone, the last, is told as one of several is
    for refused in [&several.publish, &several.edit, &several.write] {
        failure_of(&pair, refused).await;
    }

    pair.settle().await;

    let told: Vec<_> = locked(&told)
        .iter()
        .map(|refusal| {
            assert_eq!(refusal.stage, AccessRefusalStage::Admission);

            (
                refusal.code,
                refusal.procedure_id,
                refusal.hook.clone(),
                refusal.reason.clone(),
            )
        })
        .collect();
    let denied = ProtocolCode::ACCESS_DENIED.get().get();
    let required = ProtocolCode::SESSION_REQUIRED.get().get();

    assert_eq!(
        told,
        [
            (denied, 3, Some("writer".to_owned()), None),
            (required, 2, None, Some("requireSession".to_owned())),
            (denied, 4, Some("writer".to_owned()), None),
        ]
    );
}

// * on one thread: on several, the resolver's task may be polled before the dispose ends it
#[tokio::test]
async fn runs_no_resolver_for_a_call_whose_admission_disposed_of_its_server() {
    let pair = Arc::new(pair().await);
    let several = Several::new();
    let (disposed, mut disposing) = tokio::sync::mpsc::unbounded_channel();
    let hook = AdmissionHook {
        admits: {
            let pair = Arc::downgrade(&pair);

            Arc::new(move |_| {
                if let Some(pair) = pair.upgrade() {
                    disposed.send(pair.server.dispose()).expect("received");
                }

                true
            })
        },
        detail: None,
    };
    let service = ServiceServer::new(
        vec![ServiceProcedure::from(&several.write)],
        &ServiceServerOptions {
            admissions: Some(BTreeMap::from([("writer", hook)])),
            ..ServiceServerOptions::default()
        },
    )
    .expect("the service");
    let ran = CancellationToken::new();

    service
        .on(&several.write, {
            let ran = ran.clone();

            Arc::new(move |_, response| {
                ran.cancel();
                response.answer("wrote".to_owned())
            })
        })
        .expect("write registered");
    service.offer(&pair.server).expect("offered");

    // * docs/support.md, Differences: the C# side runs it
    let refused = call(&pair, (&several.write, "a")).await;

    assert!(
        matches!(refused, Err(CallError::Disconnected(_))),
        "the connection closed: {refused:?}"
    );
    disposing
        .recv()
        .await
        .expect("the server disposed of")
        .await
        .expect("disposed");
    assert!(!ran.is_cancelled(), "the resolver ran");
}
