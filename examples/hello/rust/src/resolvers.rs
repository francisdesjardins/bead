//! `HelloService`'s resolvers and its hook, as the Rust side answers them: the only code its server
//! writes, beside the generated `HelloServer`.

use std::collections::BTreeSet;
use std::io::{self, Write};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use bead::{
    AdmissionHook, CommandOptions, ConnectionHandle, NotifyOptions, ProgrammerError, ResolverCall,
    ResolverError, RouterError, Server, ServerListener, TransportServerRefusal, resolver_of,
};
use bead_protobuf::ProtoCodec;

use crate::generated::messages::hello::v1::{
    AskNameRequest, CountDownRequest, CountDownResponse, SayHelloRequest, SayHelloResponse, Tick,
};
use crate::generated::services::hello::v1::{
    HelloAdmissions, HelloFailures, HelloOutbound, HelloServer, HelloServerOptions,
};
use crate::run::line_of;

// what sayHello asks a caller that gave no name
const QUESTION: &str = "What is your name?";

// the application's own: the connections sayHello greeted, each until it closes
struct Dependencies {
    greeted: Mutex<BTreeSet<ConnectionHandle>>,
}

// what each resolver is given: the application's dependencies, and what the service sends
#[derive(Clone)]
struct Given {
    dependencies: Arc<Dependencies>,
    hello: HelloOutbound,
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

// what the server's transport tells: a connection closed, forgotten by the hook; what went wrong on
// a socket or in a listener, and each request it refused of its own, which no router forwards, on
// the standard error, as the C# server writes them
struct Watching {
    dependencies: Arc<Dependencies>,
}

impl ServerListener for Watching {
    fn on_close(&self, _was_clean: bool, connection_handle: &ConnectionHandle) {
        locked(&self.dependencies.greeted).remove(connection_handle);
    }

    fn on_refusal(&self, refusal: &TransportServerRefusal) {
        writeln!(
            io::stderr().lock(),
            "refused {} {}",
            refusal.status,
            refusal.reason
        )
        .ok();
    }

    fn on_error(&self, error: &RouterError, connection_handle: Option<&ConnectionHandle>) {
        let handle = connection_handle.map_or("no connection", |handle| &**handle);

        writeln!(io::stderr().lock(), "{handle}: {}", line_of(error)).ok();
    }
}

// greets a name, asking its caller's by `askName` when it is given none
async fn say_hello(
    given: Given,
    call: ResolverCall<ProtoCodec<SayHelloRequest>, ProtoCodec<SayHelloResponse>>,
) -> Result<(), ResolverError> {
    let ResolverCall {
        request, response, ..
    } = call;
    let connection_handle = request.connection_handle;
    let name = if request.payload.name.is_empty() {
        let asking = AskNameRequest {
            question: QUESTION.to_owned(),
            ..AskNameRequest::default()
        };

        given
            .hello
            .to(&connection_handle)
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

    locked(&given.dependencies.greeted).insert(connection_handle);

    response
        .answer(SayHelloResponse {
            greeting: format!("Hello, {name}!"),
            ..SayHelloResponse::default()
        })
        .await
}

// answers the ticks it will notify, then notifies them to its caller's connection alone
async fn count_down(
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

/// `HelloService`, offered on `server`: its hook admits to `countDown` a connection that `sayHello`
/// greeted. A count past 10 never reaches its resolver: its request's rule refuses it first.
///
/// # Errors
///
/// A [`ProgrammerError`] its service layer refuses the service with.
pub(crate) fn offer_hello(server: &Server) -> Result<HelloServer, ProgrammerError> {
    let dependencies = Arc::new(Dependencies {
        greeted: Mutex::new(BTreeSet::new()),
    });
    let admitted = Arc::clone(&dependencies);
    let hello = HelloServer::new(&HelloServerOptions::new(HelloAdmissions {
        greeted: AdmissionHook {
            admits: Arc::new(move |request| {
                locked(&admitted.greeted).contains(&request.connection_handle)
            }),
            detail: Some("say hello first".to_owned()),
        },
    }))?;

    server.transport().listen(Arc::new(Watching {
        dependencies: Arc::clone(&dependencies),
    }));

    let given = Given {
        dependencies,
        hello: hello.outbound(),
    };
    let say_hello = resolver_of(&given, say_hello);
    let count_down = resolver_of(&given, count_down);

    hello.on_say_hello(move |request, response| say_hello(request, response))?;
    hello.on_count_down(move |request, response| count_down(request, response))?;
    hello.offer(server)?;

    Ok(hello)
}
