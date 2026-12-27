//! The first failure of a declared procedure counts without allocating.

use std::alloc::System;

use bead::internal::{CallEnding, router_metrics_of};
use bead::testing::pair::echo;
use bead::{MetricsRegistry, MetricsRegistryOptions, ProtocolCode};
use stats_alloc::{INSTRUMENTED_SYSTEM, Region, StatsAlloc};

#[global_allocator]
static GLOBAL: &StatsAlloc<System> = &INSTRUMENTED_SYSTEM;

#[test]
fn counts_the_first_failure_of_a_procedure_allocating_nothing() {
    let registry = MetricsRegistry::new(&MetricsRegistryOptions::default()).expect("a registry");
    let router = router_metrics_of(&registry);
    let mut procedure = echo();
    let warm = router
        .declare_resolver(&procedure, false)
        .expect("a procedure")
        .calls;
    procedure.procedure_id = 2;
    procedure.procedure_name = "measured".to_owned();
    let measured = router
        .declare_resolver(&procedure, false)
        .expect("a procedure")
        .calls;
    let failed = CallEnding::Failure(ProtocolCode::PROCEDURE_FAILED);

    warm.start();
    warm.end(failed, 0);

    let region = Region::new(GLOBAL);
    measured.start();
    measured.end(failed, 0);
    let change = region.change();

    assert_eq!(change.allocations, 0);
    assert_eq!(change.reallocations, 0);
}
