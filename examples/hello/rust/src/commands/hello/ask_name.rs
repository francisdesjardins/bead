//! The resolver of the command `askName`.

use bead::{ResolverCall, ResolverError};
use bead_protobuf::ProtoCodec;

use super::Given;
use crate::dependencies::locked;
use crate::generated::messages::hello::v1::{AskNameRequest, AskNameResponse};

/// Answers the next name it was given, an empty one once none is left.
pub(crate) async fn answer(
    given: Given,
    call: ResolverCall<ProtoCodec<AskNameRequest>, ProtoCodec<AskNameResponse>>,
) -> Result<(), ResolverError> {
    let name = locked(&given.dependencies.names)
        .pop_front()
        .unwrap_or_default();

    call.response
        .answer(AskNameResponse {
            name,
            ..AskNameResponse::default()
        })
        .await
}
