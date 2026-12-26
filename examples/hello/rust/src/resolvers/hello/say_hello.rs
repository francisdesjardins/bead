//! The resolver of `sayHello`.

use bead::{CommandOptions, ResolverCall, ResolverError};
use bead_protobuf::ProtoCodec;

use super::Given;
use crate::dependencies::locked;
use crate::generated::messages::hello::v1::{AskNameRequest, SayHelloRequest, SayHelloResponse};
use crate::generated::services::hello::v1::HelloFailures;

// what it asks a caller that gave no name
const QUESTION: &str = "What is your name?";

/// Greets a name, asking its caller's by `askName` when it is given none.
pub(crate) async fn answer(
    given: Given,
    call: ResolverCall<ProtoCodec<SayHelloRequest>, ProtoCodec<SayHelloResponse>>,
) -> Result<(), ResolverError> {
    let ResolverCall {
        request, response, ..
    } = call;
    let caller = given.hello.to(&request.connection_handle);
    let name = if request.payload.name.is_empty() {
        let asking = AskNameRequest {
            question: QUESTION.to_owned(),
            ..AskNameRequest::default()
        };

        caller
            .command()
            .ask_name
            .call(asking, &CommandOptions::default())
            .map_err(ResolverError::other)?
            .await
            .map_err(ResolverError::other)?
            .name
    } else {
        request.payload.name
    };

    if name.is_empty() {
        return response
            .fail(&HelloFailures::NAMELESS.of("nobody to greet"))
            .await;
    }

    locked(&given.dependencies.greeted).insert(request.connection_handle);

    response
        .answer(SayHelloResponse {
            greeting: format!("Hello, {name}!"),
            ..SayHelloResponse::default()
        })
        .await
}
