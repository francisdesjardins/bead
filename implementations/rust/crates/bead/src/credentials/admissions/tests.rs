//! Diagnostic labels of admissions, with their policies left uncalled.
use super::*;

#[test]
fn admission_diagnostics_name_the_policy_without_calling_it_or_printing_its_refusal() {
    let own = BeforeRequest::new(
        |_| panic!("formatting admits no request"),
        Some(
            Failure::protocol(ProtocolCode::ACCESS_DENIED, RouterSide::Server)
                .saying("private refusal"),
        ),
    );
    assert_eq!(format!("{own:?}"), "BeforeRequest { name: None, .. }");
    for (admission, name) in [
        (require_session(), "requireSession"),
        (require_credential(), "requireCredential"),
        (share_leg_b_session(), "shareLegBSession"),
    ] {
        assert_eq!(
            format!("{admission:?}"),
            format!("BeforeRequest {{ name: Some({name:?}), .. }}")
        );
    }
}
