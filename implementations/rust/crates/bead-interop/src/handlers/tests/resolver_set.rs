//! A service's whole set of resolvers registered at once, over the interop's generated code.

use std::sync::Arc;
use std::time::SystemTime;

use bead::testing::pair::{Pair, PairOptions};
use bead::{AdmissionHook, CommandOptions, JsonCodec, RequestOptions, ResolverCallback};
use serde_json::json;

use crate::generated::services::{
    InteropAdmissions, InteropClient, InteropClientOptions, InteropCommandResolvers,
    InteropResolvers, InteropServer, InteropServerOptions,
};

fn closed() -> AdmissionHook {
    AdmissionHook {
        admits: Arc::new(|_request| false),
        detail: None,
    }
}

fn unoffered() -> InteropServer {
    InteropServer::new(&InteropServerOptions::new(InteropAdmissions {
        known: closed(),
        nobody: closed(),
        writer: closed(),
    }))
    .expect("the service")
}

fn echo() -> ResolverCallback<JsonCodec, JsonCodec> {
    Arc::new(|request, response| Box::pin(async move { response.answer(request.payload).await }))
}

fn resolvers() -> InteropResolvers {
    InteropResolvers {
        echo: echo(),
        fail: echo(),
        slow: echo(),
        cancellations: echo(),
        denied: echo(),
        broken: echo(),
        bytes: echo(),
        ask: echo(),
        ticks: echo(),
        tick: echo(),
        login: echo(),
        logout: echo(),
        whoami: echo(),
        register: echo(),
        unregister: echo(),
        end_session: echo(),
        end_sessions_of: echo(),
        checked: echo(),
        guarded: echo(),
        barred: echo(),
    }
}

async fn connected() -> Pair {
    Pair::connected(SystemTime::UNIX_EPOCH, &PairOptions::default())
        .await
        .expect("a pair")
}

#[tokio::test]
async fn registers_every_resolver_of_a_set_before_its_offer_and_after_it() {
    for offered_first in [false, true] {
        let pair = connected().await;
        let service = unoffered();

        if offered_first {
            service.offer(&pair.server).expect("offered");
            service.on(resolvers()).expect("registered");
        } else {
            service.on(resolvers()).expect("registered");
            service.offer(&pair.server).expect("offered");
        }

        assert_eq!(service.procedures_without_resolver(), []);

        let client =
            InteropClient::new(&pair.client, &InteropClientOptions::default()).expect("the client");
        let answered = client
            .request()
            .echo
            .call(json!("Bead"), &RequestOptions::default())
            .expect("sent")
            .await
            .expect("answered");

        assert_eq!(answered, json!("Bead"));
    }
}

#[test]
fn refuses_a_set_that_holds_a_procedure_registered_already_those_before_it_in_the_contract_s_order_kept()
 {
    let service = unoffered();

    service
        .on_slow(|request, response| async move { response.answer(request.payload).await })
        .expect("registered");

    let refused = service.on(resolvers()).expect_err("slow is registered");
    let left = service.procedures_without_resolver();

    assert_eq!(refused.message(), "slow is already a registered resolver");
    assert_eq!(left.len(), 17);
    assert!(
        !left
            .iter()
            .any(|procedure| ["echo", "fail", "slow"].contains(&procedure.procedure_name.as_str())),
        "those before it stay registered"
    );
}

#[tokio::test]
async fn registers_every_command_s_resolver_of_a_set() {
    let pair = connected().await;
    let service = unoffered();

    InteropClient::new(&pair.client, &InteropClientOptions::default())
        .expect("the client")
        .on(InteropCommandResolvers { clock: echo() })
        .expect("registered");
    service.offer(&pair.server).expect("offered");

    let answered = service
        .to(&pair.connection_handle)
        .command()
        .clock
        .call(json!("noon"), &CommandOptions::default())
        .expect("sent")
        .await
        .expect("answered");

    assert_eq!(answered, json!("noon"));
}
