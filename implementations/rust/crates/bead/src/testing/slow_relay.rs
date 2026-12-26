//! A relay on the loopback to a server, which reads what it writes at a rate until it is freed: the
//! socket of a client that reads all along, and slowly, or no more once it holds.
//!
//! As the C# side's `SlowRelay` and the TypeScript side's `slow-relay` are.

use core::sync::atomic::{AtomicBool, Ordering};
use core::time::Duration;
use std::io;
use std::sync::{Arc, Mutex, PoisonError};

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::tcp::{OwnedReadHalf, OwnedWriteHalf};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;

use crate::testing::{rest, spawn};

// how often it reads its share of a second, and how many shares a second holds
const READ: Duration = Duration::from_millis(50);
const SHARES: usize = 20;

// how it reads what its server writes: freely, or no more
#[derive(Debug, Default)]
struct Reading {
    is_free: AtomicBool,
    is_held: AtomicBool,
}

/// The relay: where a client connects, and what lets it read freely.
#[derive(Debug)]
pub struct SlowRelay {
    port: u16,
    reading: Arc<Reading>,
    accepting: JoinHandle<()>,
    links: Arc<Mutex<Vec<JoinHandle<()>>>>,
}

// what comes on `from`, written to `to` as it comes
async fn pass_on((mut from, mut to): (OwnedReadHalf, OwnedWriteHalf)) {
    tokio::io::copy(&mut from, &mut to).await.ok();
}

// what comes on `from`, read a share at a time until it is freed, none once it is held, written to
// `to`
async fn read_slowly(
    (mut from, mut to): (OwnedReadHalf, OwnedWriteHalf),
    (share, reading): (usize, Arc<Reading>),
) {
    let mut buffer = vec![0_u8; 65_536];

    loop {
        let is_slow = !reading.is_free.load(Ordering::SeqCst);
        let most = if is_slow { share } else { buffer.len() };
        let room = buffer.get_mut(..most).unwrap_or_default();
        let read = from.read(room).await.unwrap_or_default();
        let taken = buffer.get(..read).unwrap_or_default();

        if taken.is_empty() || to.write_all(taken).await.is_err() {
            return;
        }

        if reading.is_held.load(Ordering::SeqCst) {
            core::future::pending::<()>().await;
        }

        if is_slow {
            rest(READ).await;
        }
    }
}

impl SlowRelay {
    /// A relay on 127.0.0.1 to `port`, which reads what its server writes at `bytes_per_second`.
    ///
    /// # Errors
    ///
    /// Where it cannot listen.
    pub async fn to(port: u16, bytes_per_second: usize) -> io::Result<Self> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let local = listener.local_addr()?.port();
        let reading: Arc<Reading> = Arc::default();
        let read = Arc::clone(&reading);
        let share = bytes_per_second
            .checked_div(SHARES)
            .unwrap_or_default()
            .clamp(1, 65_536);
        let links: Arc<Mutex<Vec<JoinHandle<()>>>> = Arc::default();
        let held = Arc::clone(&links);
        let accepting = spawn(async move {
            while let Ok((near, _)) = listener.accept().await {
                let Ok(far) = TcpStream::connect(("127.0.0.1", port)).await else {
                    continue;
                };
                let (near_reading, near_writing) = near.into_split();
                let (far_reading, far_writing) = far.into_split();

                held.lock().unwrap_or_else(PoisonError::into_inner).extend([
                    spawn(pass_on((near_reading, far_writing))),
                    spawn(read_slowly(
                        (far_reading, near_writing),
                        (share, Arc::clone(&read)),
                    )),
                ]);
            }
        });

        Ok(Self {
            port: local,
            reading,
            accepting,
            links,
        })
    }

    /// The port a client connects to.
    #[must_use]
    pub const fn port(&self) -> u16 {
        self.port
    }

    /// From now on, reads as fast as its server writes.
    pub fn free(&self) {
        self.reading.is_free.store(true, Ordering::SeqCst);
    }

    /// From now on, reads nothing of what its server writes, but the read under way.
    pub fn hold(&self) {
        self.reading.is_held.store(true, Ordering::SeqCst);
    }
}

impl Drop for SlowRelay {
    fn drop(&mut self) {
        self.accepting.abort();

        for link in self
            .links
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .drain(..)
        {
            link.abort();
        }
    }
}
