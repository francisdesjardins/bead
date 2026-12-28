//! beadc's Rust goldens, `builder/test/golden/rust`, compiled as an application mounts them
//! (decision 0051): each output's `mod.rs` whole and once, under the workspace's whole lint table,
//! so that its clippy and its doc runs hold what beadc writes; the twin of the C# side's
//! `Bead.Goldens`. The builder's tests write the goldens and hold them to beadc's output; this crate
//! holds them to the compiler. An output of `messages: external` takes its messages from the build
//! script, as its application's build writes them. A root mounted by its path is no `mod.rs` to
//! clippy's `mod_module_files`, which an application's `mod generated;` expects.

#[path = "../../../../../builder/test/golden/rust/comments/mod.rs"]
pub mod comments;

#[path = "../../../../../builder/test/golden/rust/deprecations/mod.rs"]
pub mod deprecations;

#[path = "../../../../../builder/test/golden/rust/keywords/mod.rs"]
pub mod keywords;

#[path = "../../../../../builder/test/golden/rust/messages/mod.rs"]
pub mod messages;

#[path = "../../../../../builder/test/golden/rust/selected-procedure/mod.rs"]
pub mod selected_procedure;

#[path = "../../../../../builder/test/golden/rust/selected-service/mod.rs"]
pub mod selected_service;

#[path = "../../../../../builder/test/golden/rust/subsets/mod.rs"]
pub mod subsets;

#[path = "../../../../../builder/test/golden/rust/transcoding/mod.rs"]
pub mod transcoding;

#[path = "../../../../../builder/test/golden/rust/validations/mod.rs"]
pub mod validations;

#[path = "../../../../../builder/test/golden/rust/wiring/mod.rs"]
pub mod wiring;

#[path = "../../../../../builder/test/golden/rust/keyword-wiring/mod.rs"]
pub mod keyword_wiring;

#[path = "../../../../../examples/hello/rust/src/generated/mod.rs"]
pub mod generated;

// This crate enables the WebSocket and gateway features the READMEs use.
#[cfg(doctest)]
#[doc = include_str!("../../../README.md")]
mod rust_readme {}

#[cfg(doctest)]
#[doc = include_str!("../../../../../examples/hello/README.md")]
mod hello_readme {}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::{selected_procedure, selected_service};

    #[test]
    fn each_output_loads_its_own_definitions_of_the_shared_message() {
        let procedure = selected_procedure::messages::selection::v1::descriptor_pool();
        let service = selected_service::messages::selection::v1::descriptor_pool();

        assert!(!Arc::ptr_eq(procedure, service));
        assert!(procedure.message_by_name("selection.v1.Record").is_some());
        assert!(service.message_by_name("selection.v1.Record").is_some());
        assert!(procedure.message_by_name("selection.v1.Update").is_none());
        assert!(service.message_by_name("selection.v1.Update").is_some());
    }
}
