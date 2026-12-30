//! Result-transfer diagnostics: counts and identities, without their payloads or callbacks.
use super::*;
use crate::envelope::RequestHeader;

#[test]
fn result_transfer_diagnostics_name_its_dispatch_and_its_unsettled_sends() {
    for is_last_gone in [false, true] {
        let settling = Settling::<()> {
            done: None,
            pending: 7,
            is_last_gone,
        };
        assert_eq!(
            format!("{settling:?}"),
            format!("Settling {{ pending: 7, is_last_gone: {is_last_gone}, .. }}")
        );
    }
    let dispatch = Arc::new(Dispatch {
        id: 41,
        connection_handle: Arc::from("a"),
        header: RequestHeader {
            call_id: 7,
            service_id: 2,
            procedure_id: 1,
            destination_id: None,
            opens_subscription: false,
            paced: false,
            total: None,
            credential: None,
        },
        handler: std::sync::Mutex::new(None),
        session: std::sync::Mutex::new(None),
        presented: std::sync::Mutex::new(None),
        answered: std::sync::Mutex::new(None),
        caller_address: None,
        origin: (None, None),
        run: crate::router::parts::ResolverRun::default(),
        is_failed_answered: core::sync::atomic::AtomicBool::new(false),
    });
    let sending = ResultSending::<()> {
        dispatch,
        timer: None,
        finished: tokio_util::sync::CancellationToken::new(),
        undo: None,
    };
    assert_eq!(format!("{sending:?}"), "ResultSending { dispatch: 41, .. }");
}
