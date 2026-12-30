//! What a trace copies of a call's payloads: none of what goes out, and nothing while nobody
//! listens (`spec/debugging.md` 3.1).

use std::sync::atomic::{AtomicUsize, Ordering};

use super::*;

// a payload that counts its clones
#[derive(Debug)]
struct Counted(Arc<AtomicUsize>);

impl Clone for Counted {
    fn clone(&self) -> Self {
        self.0.fetch_add(1, Ordering::Relaxed);

        Self(Arc::clone(&self.0))
    }
}

// what reads and writes one, every value it reads counted alike
#[derive(Debug, Clone)]
struct CountedCodec(Arc<AtomicUsize>);

impl PayloadCodec for CountedCodec {
    type Value = Counted;

    fn decode(&self, _bytes: &Bytes) -> Result<Counted, CodecRefusal> {
        Ok(Counted(Arc::clone(&self.0)))
    }

    fn encode(&self, _value: &Counted) -> Result<Bytes, CodecRefusal> {
        Ok(Bytes::from_static(b"x"))
    }

    fn encoding(&self) -> &'static str {
        "counted"
    }
}

// the clones of a call's four payloads: on its client, then on its server
async fn copies_of(is_watched: bool) -> (usize, usize) {
    let pair = Pair::connected(january_first(), &PairOptions::default())
        .await
        .expect("a pair connected");
    let (asked, answered) = (CountedCodec(Arc::default()), CountedCodec(Arc::default()));

    if is_watched {
        pair.client.services().on_debug(Arc::new(|_, _| ()));
        pair.server.services().on_debug(Arc::new(|_, _| ()));
    }

    pair.server
        .services()
        .get_request_resolver(
            &echo(),
            RequestResolverDependencies::new(answered.clone(), answered.clone()),
        )
        .expect("echo resolved")
        .on(Arc::new(|request, response: Response<CountedCodec>| {
            response.answer(request.payload)
        }))
        .expect("echo registered");

    let call = pair
        .client
        .services()
        .get_request(
            &echo(),
            RequestDependencies::new(asked.clone(), asked.clone()),
        )
        .expect("echo asked")
        .call(Counted(Arc::clone(&asked.0)), &RequestOptions::default())
        .expect("a call");

    pair.settle().await;
    call.await.expect("an answer");

    (
        asked.0.load(Ordering::Relaxed),
        answered.0.load(Ordering::Relaxed),
    )
}

// debugging 3.1
#[tokio::test]
async fn copies_no_payload_of_a_call_while_nobody_listens() {
    assert_eq!(copies_of(false).await, (0, 0));
}

// debugging 4.1: what goes out is moved to its step; what comes in is its reader's, and its step's
#[tokio::test]
async fn a_watched_call_copies_what_comes_in_alone() {
    assert_eq!(copies_of(true).await, (1, 1));
}
