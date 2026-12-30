//! What `spec/debug-records.json` leaves to the twins: an error's words, however a layer carries
//! it. The file itself is played by `tests/debug_records.rs`.

use std::sync::Arc;

use serde_json::{Value, json};

use super::{DebugTold, debug_record_of};
use crate::debug::{DebugDirection, DebugType};
use crate::envelope::constants::{ProtocolCode, RouterSide};
use crate::failures::errors::{CallError, ResolverError};
use crate::failures::failure::Failure;
use crate::router::types::RouterError;
use crate::service::manager::{DebugEvent, TracedError};

fn step() -> DebugEvent {
    DebugEvent {
        call_id: Some(1),
        connection_handle: Some(Arc::from("server")),
        direction: DebugDirection::Rx,
        duration: None,
        options: None,
        procedure_id: 1,
        procedure_name: "echo".to_owned(),
        rx: None,
        service_id: 1,
        service_revision: 1,
        started_at: 0,
        tx: None,
        call_type: DebugType::Request,
    }
}

fn error_of(error: Option<&TracedError>) -> Option<Value> {
    debug_record_of(
        1,
        DebugTold::Call {
            error,
            event: &step(),
        },
    )
    .get("error")
    .cloned()
}

// debugging 14.4
#[test]
fn what_a_resolver_threw_that_is_no_error_is_told_by_its_text_or_as_none() {
    let text: TracedError = Arc::from(Box::<dyn std::error::Error + Send + Sync>::from("a text"));

    assert_eq!(
        error_of(Some(&text)),
        Some(json!({ "message": "a text" })),
        "a text, which an error is made of"
    );
    assert_eq!(error_of(None), None, "none");
}

// debugging 14.4: this side's layers carry a failure within an error of their own
#[test]
fn a_failure_is_told_by_its_code_whichever_error_carries_it() {
    let failure = Failure::protocol(ProtocolCode::ACCESS_DENIED, RouterSide::Server).saying("no");
    let expected = Some(json!({ "code": failure.code().get(), "detail": "no", "scope": 0 }));
    let carried: [TracedError; 4] = [
        Arc::new(failure.clone()),
        Arc::new(CallError::Failure(failure.clone())),
        Arc::new(RouterError::Failure(failure.clone())),
        Arc::new(ResolverError::other(failure)),
    ];

    for error in &carried {
        assert_eq!(error_of(Some(error)), expected, "{error:?}");
    }
}
