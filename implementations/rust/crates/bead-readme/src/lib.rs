//! The generated services and documentation examples that use them.

#[path = "../../../../../examples/hello/rust/src/generated/mod.rs"]
pub mod generated;

#[cfg(doctest)]
#[doc = include_str!("../../../README.md")]
mod rust_readme {}

#[cfg(doctest)]
#[doc = include_str!("../../../../../examples/hello/README.md")]
mod hello_readme {}

#[path = "../../../../../docs/guides/contracts/office/rust/mod.rs"]
pub mod office;

#[cfg(doctest)]
#[doc = include_str!(concat!(env!("OUT_DIR"), "/cookbook.md"))]
mod cookbook {}
