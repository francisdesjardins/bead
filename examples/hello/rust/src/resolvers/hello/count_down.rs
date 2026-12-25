//! The resolver of `countDown`.

use bead::{NotifyOptions, ResolverCall, ResolverError};
use bead_protobuf::ProtoCodec;

use super::Given;
use crate::generated::messages::hello::v1::{CountDownRequest, CountDownResponse, Tick};

/// Answers the ticks it will notify, then notifies them to its caller's connection alone. A count
/// past 10 never comes here: its request's rule refuses it first.
pub(crate) async fn answer(
    given: Given,
    call: ResolverCall<ProtoCodec<CountDownRequest>, ProtoCodec<CountDownResponse>>,
) -> Result<(), ResolverError> {
    let ResolverCall {
        request, response, ..
    } = call;
    let caller = given.hello.to(&request.connection_handle);
    let from = request.payload.from;

    response
        .answer(CountDownResponse {
            ticks: from.saturating_add(1),
            ..CountDownResponse::default()
        })
        .await?;

    for remaining in (0..=from).rev() {
        caller
            .notify()
            .count_down
            .notify(
                Tick {
                    remaining,
                    ..Tick::default()
                },
                &NotifyOptions::default(),
            )
            .await;
    }

    Ok(())
}
