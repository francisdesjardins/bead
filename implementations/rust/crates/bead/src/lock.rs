//! A mutex's lock, taken whatever a panic left behind.

use std::sync::{Mutex, MutexGuard, PoisonError};

/// The lock of `mutex`, one that a panic poisoned included.
pub(crate) fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}
