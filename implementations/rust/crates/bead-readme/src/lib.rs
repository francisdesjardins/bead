//! The generated Hello service and the READMEs that use it.

#[path = "../../../../../examples/hello/rust/src/generated/mod.rs"]
pub mod generated;

#[cfg(doctest)]
#[doc = include_str!("../../../README.md")]
mod rust_readme {}

#[cfg(doctest)]
#[doc = include_str!("../../../../../examples/hello/README.md")]
mod hello_readme {}
