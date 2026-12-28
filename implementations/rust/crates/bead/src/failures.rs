//! What a call, a payload or a call of the API fails with: the failures a peer or a side tells, the
//! errors an operation refuses with, and the violations a payload's rules list.

pub(crate) mod error_line;
pub(crate) mod errors;
pub(crate) mod escaped;
pub(crate) mod failure;
pub(crate) mod reports;
pub(crate) mod violations;
