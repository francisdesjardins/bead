//! A socket its owner readies to be reset while other tasks hold it, `SO_LINGER` 0 as it drops.

use core::pin::Pin;
use core::sync::atomic::{AtomicBool, Ordering};
use core::task::{Context, Poll};
use std::io;
use std::sync::Arc;

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;

#[cfg(test)]
mod tests;

/// A socket whose drop can reset its peer rather than end it.
pub(crate) trait ResetOnDrop {
    /// Readies its drop: once dropped, its peer is reset.
    fn ready_reset(&self);
}

impl ResetOnDrop for TcpStream {
    fn ready_reset(&self) {
        // a socket that takes no linger is dropped as it would be
        socket2::SockRef::from(self)
            .set_linger(Some(core::time::Duration::ZERO))
            .ok();
    }
}

/// What readies a [`Resettable`]'s socket to be reset as it drops.
#[derive(Debug, Clone, Default)]
pub(crate) struct Resetter(Arc<AtomicBool>);

impl Resetter {
    /// Its socket reset once it drops.
    pub(crate) fn ready(&self) {
        self.0.store(true, Ordering::SeqCst);
    }

    /// Whether its socket is to be reset once it drops.
    pub(crate) fn is_ready(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

/// A socket its [`Resetter`] can have reset as it drops.
// ! never a duplicate of its socket to set its linger by: on Windows a process started as one is made
// can inherit it, which holds the connection open until that process exits, then resets its peer
#[derive(Debug)]
pub(crate) struct Resettable<S: ResetOnDrop> {
    socket: S,
    resetter: Resetter,
}

impl<S: ResetOnDrop> Resettable<S> {
    pub(crate) fn new(socket: S) -> Self {
        Self {
            socket,
            resetter: Resetter::default(),
        }
    }

    pub(crate) fn resetter(&self) -> Resetter {
        self.resetter.clone()
    }
}

impl<S: ResetOnDrop> Drop for Resettable<S> {
    fn drop(&mut self) {
        if self.resetter.is_ready() {
            self.socket.ready_reset();
        }
    }
}

impl<S: ResetOnDrop + AsyncRead + Unpin> AsyncRead for Resettable<S> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.socket).poll_read(context, buffer)
    }
}

impl<S: ResetOnDrop + AsyncWrite + Unpin> AsyncWrite for Resettable<S> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        bytes: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.socket).poll_write(context, bytes)
    }

    fn poll_flush(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.socket).poll_flush(context)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.socket).poll_shutdown(context)
    }
}
