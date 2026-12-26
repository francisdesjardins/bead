//! Hello's calls, and the lines they print, which the TypeScript half prints alike.

use std::error::Error;
use std::io::{self, Write};
use std::sync::{Arc, Mutex};

use bead::{CallError, ProtocolCode, RegistrationOptions, RequestOptions, escaped_of};
use tokio::sync::Notify;

use crate::dependencies::locked;
use crate::generated::messages::hello::v1::{CountDownRequest, SayHelloRequest, Tick};
use crate::generated::services::hello::v1::{HelloClient, HelloFailures};

// a line on the standard output, LF as the TypeScript half writes it, on every platform
pub(crate) fn say(line: &str) -> io::Result<()> {
    writeln!(io::stdout().lock(), "{line}")
}

// a request of countDown, from `from`
fn from(from: i32) -> CountDownRequest {
    CountDownRequest {
        from,
        ..CountDownRequest::default()
    }
}

// a request of sayHello, for `name`
fn named(name: &str) -> SayHelloRequest {
    SayHelloRequest {
        name: name.to_owned(),
        ..SayHelloRequest::default()
    }
}

// countDown from 3 through its notification: the ticks, in the order they came
async fn counted_down(hello: &HelloClient) -> Result<String, Box<dyn Error + Send + Sync>> {
    let ticks = Arc::new(Mutex::new(Vec::new()));
    let counted = Arc::new(Notify::new());
    let heard = Arc::clone(&ticks);
    let ended = Arc::clone(&counted);
    let registration = hello
        .notifications()
        .count_down
        .register(
            from(3),
            Arc::new(move |tick: Tick| {
                locked(&heard).push(tick.remaining.to_string());

                if tick.remaining == 0 {
                    ended.notify_one();
                }

                Box::pin(async { Ok(()) })
            }),
            &RegistrationOptions::default(),
        )
        .await?;

    counted.notified().await;
    registration.unregister().await?;

    let ticks = locked(&ticks).join(" ");

    Ok(ticks)
}

/// Calls each procedure of Hello, and prints what each answered, a line each.
///
/// # Errors
///
/// A call answered otherwise than Hello answers it, or a line not written.
pub(crate) async fn call_hello(hello: &HelloClient) -> Result<(), Box<dyn Error + Send + Sync>> {
    let request = hello.request();
    let options = RequestOptions::default();

    // its hook admits it only once this connection said hello
    match request.count_down.call(from(3), &options)?.await {
        Err(CallError::Failure(failure))
            if failure.is_protocol_code(&[ProtocolCode::ACCESS_DENIED]) =>
        {
            say(&format!("countDown before sayHello: {failure}"))?;
        }
        answered => {
            answered?;
        }
    }

    let answer = request.say_hello.call(named("Bead"), &options)?.await?;

    say(&format!("sayHello Bead: {}", escaped_of(&answer.greeting)))?;

    // given no name, the server asks this client's by askName
    let answer = request.say_hello.call(named(""), &options)?.await?;

    say(&format!(
        "sayHello, nameless: {}",
        escaped_of(&answer.greeting)
    ))?;

    // the rule of its request refuses it: 10 at most
    match request.count_down.call(from(11), &options)?.await {
        Err(CallError::Failure(failure))
            if failure.is_protocol_code(&[ProtocolCode::PAYLOAD_INVALID]) =>
        {
            say(&format!("countDown from 11: {failure}"))?;
        }
        answered => {
            answered?;
        }
    }

    say(&format!("countDown from 3: {}", counted_down(hello).await?))?;

    // askName has no name left to answer: the service's own failure, by its name
    match request.say_hello.call(named(""), &options)?.await {
        Err(ref error @ CallError::Failure(ref failure))
            if HelloFailures::is(error, &HelloFailures::NAMELESS) =>
        {
            say(&format!(
                "sayHello, nameless again: NAMELESS, {}",
                escaped_of(failure.detail())
            ))?;
        }
        answered => {
            answered?;
        }
    }

    Ok(())
}
